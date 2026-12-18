// C2.3 Phase S: conflictScan v1 dual-stream keyset scan + canonical job creation/repair.
// No lease/attempts/planner options upgrade; respects archiveBackpressure (capacityFull || markerPresent)
// by pausing new non-terminal job creation while preserving active stream cursor.

import {
  loadConflictScanCursor,
  saveConflictScanCursor,
  recordPendingMarkerRepair,
} from './reconcile-c23-state.mjs';
import { jobDedupeKey, jobIdOf } from './reconcile-jobs.mjs';
import { FACT_CONFLICT_HEX64_RE, FACT_CONFLICT_ID_RE } from './fact-conflict-contract.mjs';
import { isFactConflictMarkerShape } from './fact-conflict-shape.mjs';

const HEX64 = /^[0-9a-f]{64}$/;

function scopeFields(session) {
  return {
    ownerToken: session.ownerToken,
    epoch: session.epoch,
    workerSession: session.sessionId,
    workerPid: session.pid,
    workerStartTime: session.processStartTime,
    workerTokenHash: session.workerTokenHash,
    fence: { ownerToken: session.ownerToken, epoch: session.epoch },
  };
}

function otherStream(stream) {
  return stream === 'active' ? 'resolved_marker' : 'active';
}

function streamKey(stream) {
  return stream === 'active' ? 'active' : 'resolved';
}

function legalDonePair(done) {
  return (done.status === 'done' && done.outcome === 'completed')
    || (done.status === 'conflict_terminal' && done.outcome === 'conflict_terminal')
    || (done.status === 'cancelled' && done.outcome === 'cancelled');
}

function doneBindsTerminalMarker({ done, markerJobId, keyHash, conflictId, evidenceHash }) {
  if (!done || typeof done !== 'object' || typeof markerJobId !== 'string') return false;
  if (!/^rj_[0-9a-f]{32}$/.test(markerJobId)) return false;
  if (done.version !== 1 || done.kind !== 'reconcile_job_done' || done.kindOfJob !== 'fact_conflict') return false;
  if (!legalDonePair(done)) return false;
  if (done.jobId !== markerJobId) return false;
  if (typeof done.evidenceHash !== 'string' || done.evidenceHash !== evidenceHash) return false;
  if (typeof done.dedupeKey !== 'string' || !HEX64.test(done.dedupeKey)) return false;
  if (done.jobId !== jobIdOf(done.dedupeKey)) return false;
  if (done.reopenCondition !== undefined && done.reopenCondition !== null
    && done.reopenCondition !== 'evidence_changed') return false;
  let recomputed;
  try {
    recomputed = jobDedupeKey({
      v: 1, kind: 'fact_conflict', scopeHash: keyHash, lineageRootId: null,
      conflictId, evidenceHash: done.evidenceHash,
    });
  } catch {
    return false;
  }
  return recomputed === done.dedupeKey;
}

export async function runFactConflictScanPhase({
  store,
  dataDir,
  session,
  callIpc,
  now = () => Date.now(),
  deadlineAt,
  archiveBackpressure = false,
}) {
  const cursor = await loadConflictScanCursor(dataDir);
  const at = now();
  const warnings = [];
  let stream = cursor.nextStream === 'resolved_marker' ? 'resolved_marker' : 'active';
  const other = otherStream(stream);
  const streamState = () => cursor[streamKey(stream)];
  const otherState = () => cursor[streamKey(other)];
  // Backoff selector: serve the other stream when chosen stream is backing off and other is not.
  if (streamState().backoffUntil > at && otherState().backoffUntil <= at) {
    stream = other;
  } else if (archiveBackpressure === true && stream === 'active'
    && otherState().backoffUntil <= at) {
    // Under terminal archive backpressure active stream cannot create new jobs; service
    // resolved_marker partial cleanup meanwhile without advancing active cursor.
    stream = 'resolved_marker';
  }
  const state = cursor[streamKey(stream)];
  const summary = {
    stream,
    items: 0,
    created: 0,
    cancelled: 0,
    updatedMarkers: 0,
    warnings,
    backpressure: archiveBackpressure === true,
    skipReason: null,
  };
  const persist = async () => {
    cursor.updatedAt = now();
    await saveConflictScanCursor(dataDir, cursor).catch(() => undefined);
  };
  const effectiveDeadline = Math.min(
    typeof deadlineAt === 'number' ? deadlineAt : now() + 200,
    now() + 200,
  );
  if (state.backoffUntil > now()) {
    summary.skipReason = 'backoff';
    return summary;
  }
  let response;
  try {
    response = await callIpc('capability.conflictScan', {
      v: 1,
      stream,
      after: state.after ?? null,
      expectedEpoch: state.epoch ?? null,
      pageSize: state.pageSize,
      deadlineAt: effectiveDeadline,
      ...scopeFields(session),
    });
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'conflict_scan_failed';
    state.backoffUntil = now() + 250;
    await persist();
    return { ...summary, error: code };
  }
  if (!response || typeof response !== 'object') {
    state.backoffUntil = now() + 250;
    await persist();
    return { ...summary, error: 'conflict_scan_failed' };
  }
  if (response.available !== true) {
    if (response.stale === true) {
      state.after = null;
      state.epoch = null;
      state.pageSize = 100;
      state.timeoutFailures = 0;
      state.backoffUntil = 0;
      await persist();
      return { ...summary, staleReset: true };
    }
    if (response.reason === 'scan_timeout') {
      state.pageSize = Math.max(1, Math.floor(state.pageSize / 2));
      state.timeoutFailures += 1;
      state.backoffUntil = now() + Math.min(30_000, 250 * (2 ** Math.min(state.timeoutFailures, 7)));
      if (state.pageSize === 1 && state.timeoutFailures >= 2) {
        warnings.push('conflict_scan_timeout_persistent');
      }
      await persist();
      return { ...summary, timeout: true };
    }
    // Ordinary unavailable: preserve cursor, short backoff retry same page.
    state.backoffUntil = now() + 250;
    await persist();
    return { ...summary, unavailable: typeof response.reason === 'string' ? response.reason : 'unavailable' };
  }
  const items = Array.isArray(response.items) ? response.items : [];
  const responseEpoch = Number.isInteger(response.epoch) ? response.epoch : state.epoch;
  let processedAll = true;
  let midPageBudgetStop = false;
  for (const item of items) {
    if (typeof deadlineAt === 'number' && now() > deadlineAt) {
      processedAll = false;
      midPageBudgetStop = true;
      break;
    }
    if (stream === 'active' && archiveBackpressure === true) {
      // Pause new non-terminal job creation under terminal archive backpressure; keep cursor.
      processedAll = false;
      summary.skipReason = 'terminal_archive_backpressure';
      break;
    }
    if (stream === 'active') {
      const itemCursor = item?.itemCursor;
      if (!itemCursor || typeof item.keyHash !== 'string' || !HEX64.test(item.keyHash)
        || typeof item.conflictId !== 'string' || !FACT_CONFLICT_ID_RE.test(item.conflictId)
        || itemCursor.keyHash !== item.keyHash || itemCursor.conflictId !== item.conflictId
        || itemCursor.scopeHash !== item.keyHash
        || typeof item.evidenceHash !== 'string' || !FACT_CONFLICT_HEX64_RE.test(item.evidenceHash)
        || item.scopeHash !== item.keyHash || (item.lineageRootId ?? null) !== null) {
        state.after = itemCursor ?? state.after;
        state.epoch = responseEpoch;
        continue;
      }
      const keyHash = item.keyHash;
      const conflictId = item.conflictId;
      const evidenceHash = item.evidenceHash;
      const dedupe = jobDedupeKey({
        kind: 'fact_conflict',
        scopeHash: keyHash,
        lineageRootId: null,
        conflictId,
        evidenceHash,
      });
      const canonicalJobId = jobIdOf(dedupe);
      // Terminal marker with matching job/done binding -> stable skip (no churn).
      let marker = null;
      try { marker = await store.readConflict(conflictId); } catch { marker = null; }
      let terminalSatisfied = false;
      let markerShapeMatch = false;
      let markerState = null;
      let markerJobId = null;
      if (marker && isFactConflictMarkerShape(marker) && marker.conflictId === conflictId) {
        markerShapeMatch = true;
        markerState = marker.state;
        markerJobId = typeof marker.jobId === 'string' ? marker.jobId : null;
        if (marker.state === 'conflict_terminal') {
          if (markerJobId) {
            const mJob = await store.readJob(markerJobId).catch(() => null);
            const mDone = await store.readDone(markerJobId).catch(() => null);
            const jobMatches = Boolean(mJob && mJob.kind === 'fact_conflict' && mJob.conflictId === conflictId
              && mJob.scopeHash === keyHash && mJob.evidenceHash === evidenceHash
              && mJob.jobId === markerJobId
              && ['conflict_terminal', 'done', 'cancelled'].includes(mJob.status));
            const doneValid = doneBindsTerminalMarker({
              done: mDone,
              markerJobId,
              keyHash,
              conflictId,
              evidenceHash,
            });
            if (mJob) {
              // Retained job + done both present must be consistent (matches full predicate fail-closed).
              terminalSatisfied = Boolean(jobMatches && (mDone ? doneValid : true));
            } else {
              terminalSatisfied = doneValid;
            }
          } else {
            // marker.jobId=null: done-only self-consistent binding via canonical jobId derived
            // from marker conflictId/keyHash/evidenceHash dedupeKey.
            const markerNullDone = await store.readDone(canonicalJobId).catch(() => null);
            terminalSatisfied = doneBindsTerminalMarker({
              done: markerNullDone,
              markerJobId: canonicalJobId,
              keyHash,
              conflictId,
              evidenceHash,
            });
          }
        }
      }
      if (terminalSatisfied) {
        summary.items += 1;
        state.after = item.itemCursor;
        state.epoch = responseEpoch;
        await persist();
        continue;
      }
      const existingJob = await store.readJob(canonicalJobId).catch(() => null);
      const existingDone = await store.readDone(canonicalJobId).catch(() => null);
      const hasOpenJob = Boolean(existingJob
        && ['pending', 'leased', 'blocked'].includes(existingJob.status));
      const existingTerminal = Boolean(existingJob
        && ['done', 'cancelled', 'conflict_terminal'].includes(existingJob.status));
      const markerMismatchTerminal = markerShapeMatch && markerState === 'conflict_terminal';
      const markerPending = markerShapeMatch && markerState === 'reconcile_pending';
      const markerAbsent = !markerShapeMatch;
      const repairNeeded = !terminalSatisfied && !hasOpenJob && (
        markerMismatchTerminal
        || markerPending
        || (markerAbsent && Boolean(existingDone))
        || existingTerminal
      );
      if (repairNeeded) {
        const cap = await recordPendingMarkerRepair(dataDir, {
          jobId: canonicalJobId,
          conflictId,
          scopeHash: keyHash,
          evidenceHash,
        }, now());
        if (!cap.allowed) {
          if (cap.warning) warnings.push(cap.warning);
          summary.items += 1;
          state.after = item.itemCursor;
          state.epoch = responseEpoch;
          await persist();
          continue;
        }
      }
      try {
        const migrated = await store.migrateLegacyFactConflictJob({
          lineageKey: { scopeHash: keyHash, lineageRootId: null },
          activeConflictId: conflictId,
          currentEvidenceHash: evidenceHash,
          newJobInput: {
            kind: 'fact_conflict',
            scopeHash: keyHash,
            lineageRootId: null,
            conflictId,
            evidenceHash,
            options: { pageSize: 100 },
            reopenCondition: 'evidence_changed',
            ...(repairNeeded ? { forceRepair: true } : {}),
          },
          now: now(),
        });
        if (migrated?.warning) warnings.push(migrated.warning);
        if (migrated?.cancelled?.length) summary.cancelled += migrated.cancelled.length;
        if (migrated?.reused) summary.reused = (summary.reused ?? 0) + 1;
        else if (migrated?.job) summary.created += 1;
        if (migrated?.deferred === true) {
          // Live lease / ambiguous migration defer: keep the item cursor unadvanced and
          // stop this page here so next tick retries the same item (never skip/deferred-loss).
          processedAll = false;
          summary.skipReason = 'item_deferred';
          summary.deferred = (summary.deferred ?? 0) + 1;
          await persist();
          break;
        }
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : 'phase_s_failed';
        if (code === 'reconcile_jobs_full') {
          summary.full = true;
          processedAll = false;
          break;
        }
        warnings.push('conflict_scan_item_failed');
        await persist();
        continue;
      }
      summary.items += 1;
      state.after = item.itemCursor;
      state.epoch = responseEpoch;
      await persist();
    } else {
      const itemCursor = item?.itemCursor;
      if (!itemCursor || typeof itemCursor.conflictId !== 'string' || !FACT_CONFLICT_ID_RE.test(itemCursor.conflictId)) {
        state.after = itemCursor ?? state.after;
        state.epoch = responseEpoch;
        await persist();
        continue;
      }
      try {
        const updated = await store.updateConflictMarkerState({
          conflictId: itemCursor.conflictId,
          fromState: 'reconcile_pending',
          toState: 'conflict_terminal',
          reason: 'conflict_resolved',
          now: now(),
        });
        if (updated.warning) warnings.push(updated.warning);
        if (updated.changed) summary.updatedMarkers += 1;
      } catch {
        warnings.push('conflict_marker_partial_failed');
      }
      summary.items += 1;
      state.after = itemCursor;
      state.epoch = responseEpoch;
      await persist();
    }
  }
  // Clear success backoff/failures for this stream.
  state.backoffUntil = 0;
  state.timeoutFailures = 0;
  if (processedAll) {
    const pagePartial = response.pagePartial === true;
    if (Array.isArray(response.warningCodes)) {
      for (const warning of response.warningCodes) {
        if (typeof warning === 'string' && !warnings.includes(warning)) warnings.push(warning);
      }
    }
    if (pagePartial) {
      // Keep same stream next tick; cursor already advanced per item or unchanged on zero.
      state.pageSize = Math.max(1, state.pageSize);
      if (items.length === 0 && typeof response.nextAfter === 'object' && response.nextAfter) {
        state.after = response.nextAfter;
        state.epoch = responseEpoch;
      }
    } else if (response.hasMore === true || response.streamDone !== true) {
      if (response.nextAfter) {
        state.after = response.nextAfter;
        state.epoch = responseEpoch;
      }
      cursor.nextStream = other;
      state.pageSize = Math.min(100, Math.max(1, state.pageSize * 2));
    }
    if (response.hasMore === false && response.streamDone === true) {
      // Full round complete for this stream.
      state.after = null;
      state.epoch = null;
      state.pageSize = 100;
      state.timeoutFailures = 0;
      state.backoffUntil = 0;
      cursor.nextStream = other;
    }
  } else if (midPageBudgetStop) {
    // mid-page budget stop: keep nextStream unchanged, cursor persisted per completed item.
    summary.midPageBudgetStop = true;
  }
  await persist();
  return summary;
}
