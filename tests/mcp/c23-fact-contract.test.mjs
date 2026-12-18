// C2.3 fact_conflict contract tests: marker shape/full (r18 done-only/internal/legacy-note),
// strict resolver marker writer / partial CAS / legacy migrations / bounded state files,
// additive relationEvidence & conflictScan (side-limit, hot maxInputSides, clear/no_op, legacy note).

import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ReconcileJobStore,
  jobDedupeKey,
  jobIdOf,
  conflictPath,
  readConflictMarker,
} from '../../packages/mcp/src/reconcile-jobs.mjs';
import {
  buildFactConflictMarker,
  factConflictSideIdsHash,
  FACT_CONFLICT_MARKER_REASON,
} from '../../packages/mcp/src/fact-conflict-contract.mjs';
import { isFactConflictMarkerShape } from '../../packages/mcp/src/fact-conflict-shape.mjs';
import { isFactConflictMarkerFull, factConflictEvidenceHash } from '../../packages/mcp/src/fact-conflict-full.mjs';
import { factConflictIdFor, factConflictKeyHash } from '../../packages/mcp/src/fact-resolve.mjs';
import { factIndexObjectHash } from '../../packages/mcp/src/fact-index.mjs';
import { createFactRuntime } from '../../packages/mcp/src/fact-runtime.mjs';
import { processFactConflictJobAttempt } from '../../packages/mcp/src/reconcile-fact-attempt.mjs';
import {
  canonicalJson,
  sha256Hex,
} from '../../packages/mcp/src/reconcile-safe-lock.mjs';
import {
  recordPendingMarkerRepair,
  loadPendingMarkerRepair,
  loadConflictScanCursor,
  saveConflictScanCursor,
  savePhaseQState,
  loadPhaseQState,
  pendingMarkerRepairPath,
} from '../../packages/mcp/src/reconcile-c23-state.mjs';

const cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
});

async function tempDir(prefix = 'c23-fact-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const KEY = factConflictKeyHash('default', 'team', 'timezone');
const SIDES = ['01ARZ3NDEKTSV4RRFFQ69G5FAV', '01BX5ZZKBKACTAV9WEVGEMMVRZ'];
const CID = factConflictIdFor(KEY, SIDES);
const HEX64 = 'c'.repeat(64);
const nowRef = { value: 100_000 };

function doneFor({ jobId, dedupeKey, status, outcome, evidenceHash = HEX64, kindOfJob = 'fact_conflict' }) {
  return {
    version: 1,
    kind: 'reconcile_job_done',
    jobId,
    dedupeKey,
    kindOfJob,
    status,
    outcome,
    result: { outcome, reason: status === 'cancelled' ? null : 'functional_multiple_values' },
    evidenceHash,
    reopenCondition: null,
    finishedAt: nowRef.value,
    createdAt: nowRef.value,
    updatedAt: nowRef.value,
    expiresAt: nowRef.value + 24 * 60 * 60 * 1000,
  };
}

describe('C2.3 fact_conflict marker shape/full predicates', () => {
  it('shape normal 2..64 + zero-side terminal 3-reason branch; rejects legacy39/missing fields/bad reason', () => {
    const normal = buildFactConflictMarker({
      conflictId: CID, keyHash: KEY, jobId: 'rj_' + 'a'.repeat(32), sideIds: SIDES,
      createdAt: 1, updatedAt: 2,
    });
    expect(isFactConflictMarkerShape(normal)).toBe(true);
    expect(isFactConflictMarkerShape({ ...normal, sideIds: [`ob_${'a'.repeat(36)}`] })).toBe(false);
    expect(isFactConflictMarkerShape({ ...normal, sideCount: 1, sideIds: ['node_a'] })).toBe(false);
    expect(isFactConflictMarkerShape({ ...normal, sideIdsHash: 'd'.repeat(64) })).toBe(false);
    expect(isFactConflictMarkerShape({ ...normal, reason: 'bad reason!' })).toBe(false);
    const zero = buildFactConflictMarker({
      conflictId: CID, keyHash: KEY, jobId: 'rj_' + 'a'.repeat(32), sideIds: [],
      state: 'conflict_terminal', reason: 'fact_job_limits_exhausted', createdAt: 1, updatedAt: 2,
    });
    expect(isFactConflictMarkerShape(zero)).toBe(true);
    expect(zero.sideIds).toEqual([]);
    expect(zero.sideIdsHash).toBe(factConflictSideIdsHash([]));
    expect(isFactConflictMarkerShape({ ...zero, reason: 'fact_key_hash_invalid' })).toBe(false);
    expect(isFactConflictMarkerShape({ ...zero, reason: 'functional_multiple_values' })).toBe(false);
    expect(isFactConflictMarkerShape({ ...zero, state: 'reconcile_pending' })).toBe(false);
    const legacy39 = {
      version: 1, conflictId: CID, keyHash: KEY, sideIds: [`ob_${'a'.repeat(36)}`],
      state: 'reconcile_pending', reason: 'budget_exhausted', jobId: null, createdAt: 1, updatedAt: 2,
    };
    expect(isFactConflictMarkerShape(legacy39)).toBe(false);
  });

  it('full predicate: active canonical proof + truncated prefix; forged shape without binding false', async () => {
    const marker = buildFactConflictMarker({
      conflictId: CID, keyHash: KEY, jobId: null, sideIds: SIDES, createdAt: 1, updatedAt: 2,
    });
    const group = {
      keyHash: KEY, conflictId: CID, sideIds: SIDES, sideCount: 2, cardinality: 'functional',
      objectHashes: ['x'], evidenceHash: factConflictEvidenceHash({
        keyHash: KEY, conflictId: CID, sideIds: SIDES, objectHashes: ['x'],
      }),
    };
    expect(await isFactConflictMarkerFull(marker, {
      actualUserId: 'user', activeGroupFor: async () => group,
    })).toBe(true);
    // Wrong conflictId active group + no job/done binding -> false (fail-closed).
    expect(await isFactConflictMarkerFull({ ...marker, conflictId: factConflictIdFor(KEY, ['x']) }, {
      actualUserId: 'user', activeGroupFor: async () => group,
    })).toBe(false);
    // Truncated marker requires job/done binding even if prefix matches active group.
    const many = Array.from({ length: 17 }, (_, i) => `SIDE_${String(i).padStart(3, '0')}_${'x'.repeat(60)}`);
    const cidMany = factConflictIdFor(KEY, many);
    const truncated = buildFactConflictMarker({
      conflictId: cidMany, keyHash: KEY, jobId: 'rj_' + 'b'.repeat(32), sideIds: many,
      createdAt: 1, updatedAt: 2,
    });
    expect(truncated.truncated).toBe(true);
    const groupMany = {
      keyHash: KEY, conflictId: cidMany, sideIds: many, sideCount: many.length, cardinality: 'functional',
      objectHashes: [], evidenceHash: 'e'.repeat(64),
    };
    expect(await isFactConflictMarkerFull(truncated, {
      actualUserId: 'user', activeGroupFor: async () => groupMany,
      readNode: async () => null,
    })).toBe(false);
    const dk = jobDedupeKey({ v: 1, kind: 'fact_conflict', scopeHash: KEY, lineageRootId: null, conflictId: cidMany, evidenceHash: 'e'.repeat(64) });
    const jid = jobIdOf(dk);
    const truncatedBound = { ...truncated, jobId: jid };
    expect(await isFactConflictMarkerFull(truncatedBound, {
      actualUserId: 'user', activeGroupFor: async () => groupMany,
      jobs: [{ jobId: jid, kind: 'fact_conflict', conflictId: cidMany, scopeHash: KEY, evidenceHash: 'e'.repeat(64), status: 'conflict_terminal' }],
    })).toBe(true);
  });

  it('r18 done-only fallback: legal three status/outcome pairs only; bad pair/outcome/jobId/filename/dedupe rejected', async () => {
    const dk = jobDedupeKey({
      v: 1, kind: 'fact_conflict', scopeHash: KEY, lineageRootId: null, conflictId: CID, evidenceHash: HEX64,
    });
    const jid = jobIdOf(dk);
    const marker = buildFactConflictMarker({
      conflictId: CID, keyHash: KEY, jobId: jid, sideIds: SIDES, createdAt: 1, updatedAt: 2,
    });
    const goodName = `rj_${jid}.json`;
    const done = doneFor({ jobId: jid, dedupeKey: dk, status: 'conflict_terminal', outcome: 'conflict_terminal' });
    expect(await isFactConflictMarkerFull(marker, {
      actualUserId: 'user', dones: [{ done, filename: goodName }],
    })).toBe(true);
    // done-only requires filename and fails closed when retained job + inconsistent done coexist.
    expect(await isFactConflictMarkerFull(marker, {
      actualUserId: 'user', dones: [{ done }],
    })).toBe(false);
    const retainedJob = {
      jobId: jid, kind: 'fact_conflict', conflictId: CID, scopeHash: KEY,
      evidenceHash: HEX64, status: 'conflict_terminal',
    };
    expect(await isFactConflictMarkerFull(marker, {
      actualUserId: 'user',
      jobs: [retainedJob],
      dones: [{ done: { ...done, kindOfJob: 'other' }, filename: goodName }],
    })).toBe(false);
    expect(await isFactConflictMarkerFull(marker, {
      actualUserId: 'user', jobs: [retainedJob],
    })).toBe(true);

    // pending marker + done/completed (clear/partial evolution compatible)
    const pendingMarker = buildFactConflictMarker({
      conflictId: CID, keyHash: KEY, jobId: jid, sideIds: SIDES, state: 'reconcile_pending',
      reason: 'fact_conflict', createdAt: 1, updatedAt: 2,
    });
    const doneCompleted = doneFor({ jobId: jid, dedupeKey: dk, status: 'done', outcome: 'completed' });
    expect(await isFactConflictMarkerFull(pendingMarker, {
      actualUserId: 'user', dones: [{ done: doneCompleted, filename: goodName }],
    })).toBe(true);
    const doneCancelled = doneFor({ jobId: jid, dedupeKey: dk, status: 'cancelled', outcome: 'cancelled' });
    expect(await isFactConflictMarkerFull(pendingMarker, {
      actualUserId: 'user', dones: [{ done: doneCancelled, filename: goodName }],
    })).toBe(true);
    // Same done remains valid after marker becomes conflict_terminal (clear/partial without done rewrite).
    expect(await isFactConflictMarkerFull(marker, {
      actualUserId: 'user', dones: [{ done: doneCompleted, filename: goodName }],
    })).toBe(true);

    const badPairs = [
      ['done', 'conflict_terminal'], ['cancelled', 'conflict_terminal'],
      ['done', 'cancelled'], ['conflict_terminal', 'completed'], ['conflict_terminal', 'cancelled'],
      ['cancelled', 'completed'], [undefined, 'completed'], ['done', undefined],
    ];
    for (const [status, outcome] of badPairs) {
      const bad = { ...done, status, outcome };
      expect(await isFactConflictMarkerFull(marker, {
        actualUserId: 'user', dones: [{ done: bad, filename: goodName }],
      })).toBe(false);
    }
    // bad filename / bad jobId derivation / wrong dedupe / missing version
    expect(await isFactConflictMarkerFull(marker, {
      actualUserId: 'user', dones: [{ done, filename: `${jid}.json` }],
    })).toBe(false);
    expect(await isFactConflictMarkerFull(marker, {
      actualUserId: 'user', dones: [{ done, filename: 'wrong-name.json' }],
    })).toBe(false);
    expect(await isFactConflictMarkerFull(marker, {
      actualUserId: 'user', dones: [{ done: { ...done, jobId: 'rj_' + 'f'.repeat(32) }, filename: 'rj_' + 'f'.repeat(32) + '.json' }],
    })).toBe(false);
    expect(await isFactConflictMarkerFull(marker, {
      actualUserId: 'user', dones: [{ done: { ...done, version: 2 }, filename: goodName }],
    })).toBe(false);
    expect(await isFactConflictMarkerFull(marker, {
      actualUserId: 'user', dones: [{ done: { ...done, dedupeKey: 'd'.repeat(64) }, filename: goodName }],
    })).toBe(false);
    const otherDk = jobDedupeKey({ v: 1, kind: 'fact_conflict', scopeHash: KEY, lineageRootId: null, conflictId: CID, evidenceHash: 'd'.repeat(64) });
    expect(await isFactConflictMarkerFull(marker, {
      actualUserId: 'user', dones: [{ done: { ...doneFor({ jobId: jid, dedupeKey: otherDk, status: 'done', outcome: 'completed' }), dedupeKey: otherDk }, filename: goodName }],
    })).toBe(false);
    // marker.jobId null + done-only self-consistent dedupe accepted
    const markerNull = { ...marker, jobId: null };
    expect(await isFactConflictMarkerFull(markerNull, {
      actualUserId: 'user', dones: [{ done, filename: goodName }],
    })).toBe(true);
  });

  it('full predicate readable-side proof rejects internal first, legacy note -> binding, mixed/mismatch false', async () => {
    const marker = buildFactConflictMarker({
      conflictId: CID, keyHash: KEY, jobId: null, sideIds: SIDES, createdAt: 1, updatedAt: 2,
    });
    const node = (id, object, extra = {}) => ({
      id, type: 'fact', namespace: 'default',
      content: { subject: 'team', predicate: 'timezone', object },
      metadata: {}, ...extra,
    });
    const nodes = {
      [SIDES[0]]: node(SIDES[0], 'UTC'),
      [SIDES[1]]: node(SIDES[1], 'CET'),
    };
    expect(await isFactConflictMarkerFull(marker, {
      actualUserId: 'user', readNode: async (id) => nodes[id],
    })).toBe(true);
    // internal side short-circuits false even if legacy mix
    const legacyNode = {
      id: SIDES[0], type: 'fact', namespace: 'default',
      content: { subject: 'user', predicate: 'note', object: 'x' }, metadata: {},
    };
    expect(await isFactConflictMarkerFull(marker, {
      actualUserId: 'user', readNode: async (id) => (id === SIDES[0] ? { ...legacyNode, metadata: { internal: true } } : nodes[id]),
    })).toBe(false);
    // mixed legacy + non-legacy readable side must not pass ②; no binding -> false
    expect(await isFactConflictMarkerFull(marker, {
      actualUserId: 'user', readNode: async (id) => (id === SIDES[0] ? legacyNode : nodes[id]),
    })).toBe(false);
    // wrong keyHash -> false
    expect(await isFactConflictMarkerFull(marker, {
      actualUserId: 'user', readNode: async (id) => ({ ...nodes[id], content: { ...nodes[id].content, predicate: 'locale' } }),
    })).toBe(false);
  });
});

describe('C2.3 job store resolver markers / partial CAS / migrations / state', () => {
  it('strict resolver marker write idempotent + partial CAS preserves fields + clear strict', async () => {
    const dataDir = await tempDir();
    nowRef.value = 10_000;
    const store = new ReconcileJobStore({ dataDir, now: () => nowRef.value });
    await store.init();
    const created = await store.createOrGetJob({
      kind: 'fact_conflict', scopeHash: KEY, conflictId: CID, evidenceHash: HEX64,
      options: { plannerPolicyVersion: 1, allowPlanner: true }, reopenCondition: 'evidence_changed',
    });
    expect(created.job.options).toMatchObject({ allowPlanner: true, plannerPolicyVersion: 1 });
    const lease = await store.leaseJob({
      jobId: created.job.jobId, owner: 'c', ownerToken: 'o1', pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000), now: nowRef.value,
    });
    const marker = buildFactConflictMarker({
      conflictId: CID, keyHash: KEY, jobId: created.job.jobId, reason: FACT_CONFLICT_MARKER_REASON,
      state: 'conflict_terminal', sideIds: SIDES, createdAt: nowRef.value, updatedAt: nowRef.value,
    });
    const resolver = {
      version: 1, action: 'mark_conflict_terminal', markerState: 'terminal', conflictId: CID,
      keyHash: KEY, sideIds: marker.sideIds, sideIdsHash: marker.sideIdsHash,
      sideCount: marker.sideCount, truncated: marker.truncated, cardinality: 'functional',
      decisionHash: 'e'.repeat(64),
    };
    const leaseRef = { jobId: created.job.jobId, ownerToken: 'o1', fencingToken: lease.fencingToken };
    const r1 = await store.writeConflictResolverMarker({ resolver, jobId: created.job.jobId, lease: leaseRef, now: nowRef.value });
    expect(r1.changed).toBe(true);
    expect(await readConflictMarker(dataDir, CID)).toMatchObject({
      state: 'conflict_terminal', reason: 'functional_multiple_values', jobId: created.job.jobId,
      sideCount: 2, truncated: false,
    });
    nowRef.value += 10;
    const r2 = await store.writeConflictResolverMarker({ resolver, jobId: created.job.jobId, lease: leaseRef, now: nowRef.value });
    expect(r2.changed).toBe(false);
    expect((await readConflictMarker(dataDir, CID)).updatedAt).toBe(10_000);
    // partial CAS on pending marker preserves original fields/jobId null
    const cid2 = factConflictIdFor(KEY, [SIDES[0], 'OTHER_SIDE']);
    const pending = buildFactConflictMarker({
      conflictId: cid2, keyHash: KEY, jobId: null, sideIds: [SIDES[0], 'OTHER_SIDE'],
      state: 'reconcile_pending', reason: 'fact_conflict', createdAt: 5, updatedAt: 5,
    });
    await store.writeConflict({ ...pending, now: 5 });
    const cas = await store.updateConflictMarkerState({ conflictId: cid2, now: 30 });
    expect(cas.changed).toBe(true);
    expect(cas.marker).toMatchObject({
      state: 'conflict_terminal', reason: 'conflict_resolved', jobId: null, createdAt: 5, updatedAt: 30,
      keyHash: KEY, sideCount: pending.sideCount, sideIdsHash: pending.sideIdsHash,
    });
    const cas2 = await store.updateConflictMarkerState({ conflictId: cid2, now: 99 });
    expect(cas2.changed).toBe(false);
    expect((await readConflictMarker(dataDir, cid2)).updatedAt).toBe(30);
    // legacy39 excluded zero write
    const legacyId = `cf_${'9'.repeat(32)}`;
    await writeFile(conflictPath(dataDir, legacyId), JSON.stringify({
      version: 1, conflictId: legacyId, keyHash: KEY, sideIds: [`ob_${'a'.repeat(36)}`],
      state: 'reconcile_pending', reason: 'old', jobId: null, createdAt: 1, updatedAt: 1,
    }), { mode: 0o600 });
    const legacyRes = await store.updateConflictMarkerState({ conflictId: legacyId, now: 50 });
    expect(legacyRes.changed).toBe(false);
    expect(legacyRes.warning).toBe('legacy_conflict_marker_ignored');
    expect(JSON.parse(await readFile(conflictPath(dataDir, legacyId), 'utf8')).updatedAt).toBe(1);
    await expect(store.writeConflictResolverMarker({
      resolver: { ...resolver, action: 'clear_conflict_marker', markerState: 'none', conflictId: legacyId, sideIds: [], sideCount: 0, truncated: false, sideIdsHash: factConflictSideIdsHash([]) },
      jobId: created.job.jobId, lease: leaseRef, now: nowRef.value,
    })).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('cleanup retains fact_conflict terminal job/done while C2.2 terminal marker exists; removes after marker 30d', async () => {
    const dataDir = await tempDir();
    let now = 20_000;
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const cid = factConflictIdFor(KEY, SIDES);
    const created = await store.createOrGetJob({ kind: 'fact_conflict', scopeHash: KEY, conflictId: cid, evidenceHash: HEX64 });
    const lease = await store.leaseJob({
      jobId: created.job.jobId, owner: 'c', ownerToken: 'o', pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000), now,
    });
    const marker = buildFactConflictMarker({
      conflictId: cid, keyHash: KEY, jobId: created.job.jobId, sideIds: SIDES,
      createdAt: now, updatedAt: now,
    });
    await store.writeConflict({ ...marker, now });
    await store.finishJob({
      jobId: created.job.jobId, ownerToken: 'o', fencingToken: lease.fencingToken,
      status: 'conflict_terminal', outcome: 'conflict_terminal', conflictTerminal: true,
      result: { outcome: 'conflict_terminal', reason: 'functional_multiple_values' }, now,
    });
    now += 25 * 60 * 60 * 1000;
    expect((await store.cleanup(now)).removed).toBe(0);
    expect(await store.readJob(created.job.jobId)).not.toBeNull();
    expect(await store.readDone(created.job.jobId)).not.toBeNull();
    now += 30 * 24 * 60 * 60 * 1000;
    const cleaned = await store.cleanup(now);
    expect(cleaned.removed).toBeGreaterThanOrEqual(1);
    // marker removed in same cleanup, job/done on next cleanup
    await store.cleanup(now + 1000);
    expect(await store.readJob(created.job.jobId)).toBeNull();
    expect(await store.readDone(created.job.jobId)).toBeNull();
  });

  it('updateJobOptions/updateJobPlanner freeze 512B audit/4096 job/2048 done and clear in_progress', async () => {
    const dataDir = await tempDir();
    let now = 30_000;
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const created = await store.createOrGetJob({
      kind: 'fact_conflict', scopeHash: KEY, conflictId: CID, evidenceHash: HEX64,
      options: { allowPlanner: false }, legacyFactPolicy: true,
    });
    expect(created.job.options).toMatchObject({ allowPlanner: false, pageSize: 100 });
    const lease = await store.leaseJob({
      jobId: created.job.jobId, owner: 'c', ownerToken: 'o', pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000), now,
    });
    const upgraded = await store.updateJobOptions({
      jobId: created.job.jobId, ownerToken: 'o', fencingToken: lease.fencingToken,
      patch: { plannerPolicyVersion: 1, allowPlanner: true }, now,
    });
    expect(upgraded.ok).toBe(true);
    expect(upgraded.job.options).toMatchObject({ allowPlanner: true, plannerPolicyVersion: 1, pageSize: 100 });
    expect(upgraded.job.attempts).toBe(1);
    const audit = {
      v: 1, gate: 'heuristic', status: 'in_progress', attemptKeyHash: 'a'.repeat(64),
      source: 'heuristic', calls: 1, queueWaitMs: 0, latencyMs: 0, at: now,
    };
    await store.updateJobPlanner({
      jobId: created.job.jobId, ownerToken: 'o', fencingToken: lease.fencingToken, planner: audit, now,
    });
    expect((await store.readJob(created.job.jobId)).planner.status).toBe('in_progress');
    // renew heartbeat between planner writes does not falsify CAS
    await store.renewJobLease({ jobId: created.job.jobId, ownerToken: 'o', fencingToken: lease.fencingToken, now: now + 10 });
    const finalAudit = {
      v: 1, gate: 'heuristic', status: 'completed', attemptKeyHash: 'a'.repeat(64),
      source: 'heuristic', relation: 'same_subject_predicate_conflict', result: 'contradictory',
      confidence: 'medium', rationale: 'functional_multi', calls: 1, queueWaitMs: 1, latencyMs: 2, at: now + 20,
    };
    await store.updateJobPlanner({
      jobId: created.job.jobId, ownerToken: 'o', fencingToken: lease.fencingToken, planner: finalAudit, now: now + 20,
    });
    const done = await store.finishJob({
      jobId: created.job.jobId, ownerToken: 'o', fencingToken: lease.fencingToken,
      status: 'conflict_terminal', outcome: 'conflict_terminal', conflictTerminal: true,
      result: { outcome: 'conflict_terminal', reason: 'functional_multiple_values' }, now: now + 30,
    });
    expect(done.job.planner.status).toBe('completed');
    const doneFile = await store.readDone(created.job.jobId);
    expect(doneFile.planner.status).toBe('completed');
    expect(Buffer.byteLength(canonicalJson(doneFile), 'utf8')).toBeLessThanOrEqual(2048);
    // reschedule removes in_progress planner
    const created2 = await store.createOrGetJob({
      kind: 'fact_conflict', scopeHash: KEY, conflictId: factConflictIdFor(KEY, [SIDES[0], 'S2']), evidenceHash: 'd'.repeat(64),
    });
    const lease2 = await store.leaseJob({
      jobId: created2.job.jobId, owner: 'c', ownerToken: 'o', pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000), now,
    });
    await store.updateJobPlanner({
      jobId: created2.job.jobId, ownerToken: 'o', fencingToken: lease2.fencingToken, planner: audit, now,
    });
    await store.rescheduleJob({
      jobId: created2.job.jobId, ownerToken: 'o', fencingToken: lease2.fencingToken,
      code: 'index_stale', retryable: true, now,
    });
    expect((await store.readJob(created2.job.jobId)).planner).toBeUndefined();
    // oversized planner audit rejected
    await expect(store.updateJobPlanner({
      jobId: created2.job.jobId, ownerToken: 'o', fencingToken: lease2.fencingToken,
      planner: { ...finalAudit, at: 9999999999999, latencyMs: 123456789, queueWaitMs: 123456789, unknown: 'x' }, now,
    })).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('migrateLegacyFactConflictJob cancels legacy null/old formula non-live and creates canonical job; live lease defers', async () => {
    const dataDir = await tempDir();
    let now = 40_000;
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const dk = jobDedupeKey({ v: 1, kind: 'fact_conflict', scopeHash: KEY, lineageRootId: null, conflictId: CID, evidenceHash: null });
    const legacyJobId = jobIdOf(dk);
    const processStartTime = Math.floor(Date.now() - process.uptime() * 1000);
    await writeFile(join(dataDir, 'reconcile', 'jobs', `${legacyJobId}.json`), JSON.stringify({
      version: 1, revision: 1, jobId: legacyJobId, dedupeKey: dk, kind: 'fact_conflict', scopeHash: KEY,
      lineageRootId: null, conflictId: CID, evidenceHash: null, status: 'pending', phase: 'scan',
      cursor: { afterId: null, pageIndex: 0, scanned: 0, matched: 0 }, lease: null, attempts: 0, maxAttempts: 8,
      notBefore: 0, createdAt: now, updatedAt: now, expiresAt: now + 24 * 60 * 60 * 1000,
      options: { allowPlanner: false, pageSize: 100 }, lastError: null, outcome: null, result: null, reopenCondition: null,
    }), { mode: 0o600 });
    const migrated = await store.migrateLegacyFactConflictJob({
      lineageKey: { scopeHash: KEY, lineageRootId: null },
      activeConflictId: CID,
      currentEvidenceHash: HEX64,
      newJobInput: { kind: 'fact_conflict', scopeHash: KEY, lineageRootId: null, conflictId: CID, evidenceHash: HEX64, options: { pageSize: 100 } },
      now,
    });
    expect(migrated.deferred).toBe(false);
    expect(migrated.cancelled).toEqual([{ jobId: legacyJobId, reason: 'legacy_evidence_migrated' }]);
    expect(migrated.job).toMatchObject({ kind: 'fact_conflict', conflictId: CID, evidenceHash: HEX64, options: { allowPlanner: true, plannerPolicyVersion: 1 } });
    const oldDone = await store.readDone(legacyJobId);
    expect(oldDone).toMatchObject({ status: 'cancelled', result: { reason: 'legacy_evidence_migrated', currentEvidenceHash: HEX64 } });
    // live lease defer for old non-null H mismatch
    const oldDk = jobDedupeKey({ v: 1, kind: 'fact_conflict', scopeHash: KEY, lineageRootId: null, conflictId: CID, evidenceHash: '9'.repeat(64) });
    const oldId = jobIdOf(oldDk);
    await store.createOrGetJob({ kind: 'fact_conflict', scopeHash: KEY, conflictId: CID, evidenceHash: '9'.repeat(64) });
    await store.leaseJob({ jobId: oldId, owner: 'c', ownerToken: 'live', pid: process.pid, processStartTime, now, leaseMs: 30_000 });
    const deferred = await store.migrateLegacyFactConflictJob({
      lineageKey: { scopeHash: KEY, lineageRootId: null }, activeConflictId: CID, currentEvidenceHash: HEX64,
      newJobInput: { kind: 'fact_conflict', scopeHash: KEY, lineageRootId: null, conflictId: CID, evidenceHash: HEX64 },
      now: now + 10,
    });
    expect(deferred.deferred).toBe(true);
    // expired/dead lease can be atomically cancelled without fencing
    const cancelled = await store.cancelLegacyFactConflictJob({
      jobId: oldId, reason: 'legacy_evidence_hash_migrated', currentEvidenceHash: HEX64, now: now + 40_000,
    });
    expect(cancelled.cancelled).toBe(true);
    expect((await store.readDone(oldId)).result.reason).toBe('legacy_evidence_hash_migrated');
  });

  it('bounded state files: repair store fixed 8 no eviction/reject 4th; phase-q/cursor size caps', async () => {
    const dataDir = await tempDir();
    const now = 100_000;
    const mk = (i) => ({
      jobId: `rj_${String(i).padStart(32, '0')}`, conflictId: CID, scopeHash: KEY, evidenceHash: String(i).padStart(64, '0'),
    });
    for (let i = 0; i < 8; i += 1) {
      const res = await recordPendingMarkerRepair(dataDir, mk(i), now);
      expect(res.allowed).toBe(true);
    }
    const ninth = await recordPendingMarkerRepair(dataDir, mk(9), now);
    expect(ninth).toMatchObject({ allowed: false, warning: 'pending_marker_repair_store_full' });
    expect((await loadPendingMarkerRepair(dataDir, now)).entries).toHaveLength(8);
    for (let i = 0; i < 2; i += 1) {
      expect((await recordPendingMarkerRepair(dataDir, mk(0), now + i + 1)).allowed).toBe(true);
    }
    const fourth = await recordPendingMarkerRepair(dataDir, mk(0), now + 10);
    expect(fourth).toMatchObject({ allowed: false, warning: 'pending_marker_repair_exhausted' });
    // after 24h prune, new key accepted
    const later = now + 24 * 60 * 60 * 1000 + 1000;
    expect((await recordPendingMarkerRepair(dataDir, mk(9), later)).allowed).toBe(true);
    const raw = await readFile(pendingMarkerRepairPath(dataDir), 'utf8');
    expect(Buffer.byteLength(canonicalJson(JSON.parse(raw)), 'utf8')).toBeLessThanOrEqual(1024);
    // cursor file shape no repairCounters
    const cursor = await loadConflictScanCursor(dataDir);
    expect(cursor.active).toMatchObject({ after: null, epoch: null, pageSize: 100, timeoutFailures: 0, backoffUntil: 0 });
    expect(cursor).not.toHaveProperty('repairCounters');
    cursor.nextStream = 'resolved_marker';
    await saveConflictScanCursor(dataDir, cursor);
    expect(Buffer.byteLength(canonicalJson(JSON.parse(await readFile(join(dataDir, 'reconcile', 'conflict-scan-cursor.json'), 'utf8'))), 'utf8')).toBeLessThanOrEqual(1024);
    await savePhaseQState(dataDir, { nextAttemptAt: 1, noProgressCount: 1, lastAttemptAt: 1, lastOutcome: 'still_full', updatedAt: 1 });
    expect(await loadPhaseQState(dataDir)).toMatchObject({ lastOutcome: 'still_full', noProgressCount: 1 });
  });
});

// ---------------- relationEvidence / conflictScan with fake consistent-read storage ----------------

function makeNode({ id, subject, predicate, object, namespace = 'default', metadata = {}, type = 'fact', validFrom = 1000, validTo = 9_999_999_999_999 }) {
  return {
    id, type, namespace,
    content: { subject, predicate, object },
    metadata,
    validFrom, validTo,
    createdAt: validFrom, updatedAt: validFrom,
  };
}

function makeStorage(nodes) {
  return {
    beginConsistentRead: async () => ({
      frozenEpoch: 7,
      async listNodes({ limit = 1000, offset = 0 } = {}) {
        return nodes.slice(offset, offset + limit);
      },
      async getNode(id) {
        return nodes.find((node) => node.id === id) ?? null;
      },
      async end() {
        return { consistent: true, epoch: 7 };
      },
    }),
  };
}

function triggerPayload(jobId, overrides = {}) {
  return {
    v: 1, mode: 'deterministic', jobId, kind: 'fact_conflict', scopeHash: KEY,
    lineageRootId: null, conflictId: null, expectedEvidenceHash: null, expectedInputDigest: null,
    legacyEvidenceUpgrade: true, ownerToken: 'o', epoch: 1, workerSession: 's', workerPid: 1,
    workerStartTime: 0, workerTokenHash: 'a'.repeat(64), fence: { ownerToken: 'o', epoch: 1 },
    ...overrides,
  };
}

describe('C2.3 relationEvidence + conflictScan additive read-only endpoints', () => {
  it('deterministic/planner input, side-limit, hot maxInputSides, clear/no_op, legacy freeform note filtering', async () => {
    const nodes = [
      makeNode({ id: SIDES[0], subject: 'team', predicate: 'timezone', object: 'UTC', metadata: { provenance: { writerType: 'user' } } }),
      makeNode({ id: SIDES[1], subject: 'team', predicate: 'timezone', object: 'CET', metadata: { provenance: { writerType: 'agent' } } }),
    ];
    const config = { memoryRuntime: { reconcilePlanner: { maxInputSides: 16 }, factCardinality: { note: 'functional' } } };
    const runtime = createFactRuntime({
      home: tmpdir(), env: {}, getConfig: () => config,
      getApp: () => ({ storage: makeStorage(nodes) }),
      getService: () => ({}), getIdentity: () => ({ userId: 'user' }), now: () => 50_000,
    });
    const jobId = 'rj_' + '1'.repeat(32);
    const sideIds = [...SIDES].sort();
    const cid = factConflictIdFor(KEY, sideIds);
    const objectHashes = [...new Set(nodes.map((n) => factIndexObjectHash(n.content.object)))].sort();
    const H = factConflictEvidenceHash({ keyHash: KEY, conflictId: cid, sideIds, objectHashes });
    const det = await runtime.relationEvidence(triggerPayload(jobId, {
      legacyEvidenceUpgrade: false, expectedEvidenceHash: H, conflictId: cid,
    }));
    expect(det).toMatchObject({
      v: 1, available: true, stale: false, reason: null, evidenceHash: H,
    });
    expect(det).not.toHaveProperty('input');
    expect(det).not.toHaveProperty('inputDigest');
    expect(det.resolver).toMatchObject({
      version: 1, action: 'mark_conflict_terminal', markerState: 'terminal', conflictId: cid,
      keyHash: KEY, sideIds, sideCount: 2, truncated: false,
      sideIdsHash: factConflictSideIdsHash(sideIds), cardinality: 'functional',
    });
    expect(det.resolver.decisionHash).toMatch(/^[0-9a-f]{64}$/);
    expect(det.snapshotToken).toMatchObject({ v: 1, epoch: 7, asOfHash: null });
    const expectedDigest = sha256Hex(`mebular-reconcile-snapshot-v1\n${canonicalJson({
      v: 1, epoch: 7, asOfHash: null, evidenceHash: H,
    })}`);
    expect(det.snapshotToken.digest).toBe(expectedDigest);

    const planner = await runtime.relationEvidence(triggerPayload(jobId, {
      mode: 'planner', legacyEvidenceUpgrade: false, expectedEvidenceHash: H, conflictId: cid,
    }));
    expect(planner).toMatchObject({ available: true, evidenceHash: H });
    expect(planner.input).toMatchObject({
      version: 1, relation: 'same_subject_predicate_conflict', cardinality: 'functional', sideCount: 2,
      evidenceKind: 'fact_conflict',
    });
    expect(planner.input.sides.every((s) => /^eq_[0-9a-f]{32}$/.test(s.objectLabel))).toBe(true);
    expect(canonicalJson(planner)).not.toContain('UTC');
    expect(canonicalJson(planner)).not.toContain('CET');
    expect(planner.inputDigest).toBe(sha256Hex(`mebular-reconcile-input-v1\n${canonicalJson(planner.input)}`));
    // expectedInputDigest only allowed in planner mode
    await expect(runtime.relationEvidence(triggerPayload(jobId, {
      mode: 'deterministic', legacyEvidenceUpgrade: false, expectedEvidenceHash: H,
      expectedInputDigest: planner.inputDigest,
    }))).rejects.toMatchObject({ code: 'validation_error' });
    const plannerExpected = await runtime.relationEvidence(triggerPayload(jobId, {
      mode: 'planner', legacyEvidenceUpgrade: false, expectedEvidenceHash: H, conflictId: cid,
      expectedInputDigest: planner.inputDigest,
    }));
    expect(plannerExpected.inputDigestMatch).toBe(true);

    // clear/no_op: non-existent conflict id with empty-sides H -> no_op no input/digest/skip
    const keyNobody = factConflictKeyHash('default', 'nobody', 'timezone');
    const emptyCid = factConflictIdFor(keyNobody, []);
    const emptyH = factConflictEvidenceHash({ keyHash: keyNobody, conflictId: emptyCid, sideIds: [], objectHashes: [] });
    const noop = await runtime.relationEvidence(triggerPayload(jobId, {
      mode: 'planner', scopeHash: keyNobody,
      legacyEvidenceUpgrade: false, expectedEvidenceHash: emptyH, conflictId: null,
    }));
    expect(noop).toMatchObject({
      available: true, stale: false, reason: null, evidenceHash: emptyH,
      resolver: { action: 'no_op', markerState: 'none', conflictId: null, sideCount: 0, sideIds: [], truncated: false,
        sideIdsHash: factConflictSideIdsHash([]) },
    });
    expect(noop).not.toHaveProperty('input');
    expect(noop).not.toHaveProperty('inputDigest');
    expect(noop).not.toHaveProperty('plannerInputSkipped');

    // legacy freeform notes are filtered: note=functional two legacy notes produce no active conflict
    const legacyNodes = [
      makeNode({ id: 'LEGACY_NOTE_A', subject: 'user', predicate: 'note', object: 'alpha' }),
      makeNode({ id: 'LEGACY_NOTE_B', subject: 'user', predicate: 'note', object: 'beta' }),
    ];
    const keyNote = factConflictKeyHash('default', 'user', 'note');
    const emptyNoteCid = factConflictIdFor(keyNote, []);
    const emptyNoteH = factConflictEvidenceHash({ keyHash: keyNote, conflictId: emptyNoteCid, sideIds: [], objectHashes: [] });
    const legacyRuntime = createFactRuntime({
      home: tmpdir(), env: {}, getConfig: () => config,
      getApp: () => ({ storage: makeStorage(legacyNodes) }),
      getService: () => ({}), getIdentity: () => ({ userId: 'user' }), now: () => 50_000,
    });
    const legacyRes = await legacyRuntime.relationEvidence(triggerPayload(jobId, {
      mode: 'planner', scopeHash: keyNote, legacyEvidenceUpgrade: false,
      expectedEvidenceHash: emptyNoteH, conflictId: null,
    }));
    expect(legacyRes).toMatchObject({
      available: true, stale: false, resolver: { action: 'no_op', conflictId: null, sideCount: 0 },
      evidenceHash: emptyNoteH,
    });
    expect(legacyRes).not.toHaveProperty('plannerInputSkipped');

    // structured-record-v1 fact(note) groups normally; legacy filtered; preference(note) groups
    const structuredNodes = [
      makeNode({ id: 'STRUCT_NOTE_A', subject: 'user', predicate: 'note', object: 'one', metadata: { mebularEnvelope: 'structured-record-v1' } }),
      makeNode({ id: 'STRUCT_NOTE_B', subject: 'user', predicate: 'note', object: 'two', metadata: { mebularEnvelope: 'structured-record-v1' } }),
    ];
    const structKey = factConflictKeyHash('default', 'user', 'note');
    const structSides = ['STRUCT_NOTE_A', 'STRUCT_NOTE_B'].sort();
    const structCid = factConflictIdFor(structKey, structSides);
    const structH = factConflictEvidenceHash({
      keyHash: structKey, conflictId: structCid, sideIds: structSides,
      objectHashes: [...new Set(structuredNodes.map((n) => factIndexObjectHash(n.content.object)))].sort(),
    });
    const structRuntime = createFactRuntime({
      home: tmpdir(), env: {}, getConfig: () => config,
      getApp: () => ({ storage: makeStorage(structuredNodes) }),
      getService: () => ({}), getIdentity: () => ({ userId: 'user' }), now: () => 50_000,
    });
    const structRes = await structRuntime.relationEvidence(triggerPayload(jobId, {
      mode: 'planner', scopeHash: structKey, legacyEvidenceUpgrade: false,
      expectedEvidenceHash: structH, conflictId: structCid,
    }));
    expect(structRes).toMatchObject({
      available: true, evidenceHash: structH,
      resolver: { action: 'mark_conflict_terminal', conflictId: structCid, sideCount: 2 },
    });
    expect(structRes).toHaveProperty('input');
  });

  it('planner side-limit static 17 sides and hot maxInputSides 16→8 fresh-only shape + conflictScan dual streams', async () => {
    const many = Array.from({ length: 17 }, (_, i) => `SIDE_${String(i).padStart(3, '0')}_${'x'.repeat(60)}`);
    const nodes = many.map((id, i) => makeNode({
      id, subject: 'team', predicate: 'timezone', object: `O${i}`,
    }));
    const config = { memoryRuntime: { reconcilePlanner: { maxInputSides: 16 } } };
    const runtime = createFactRuntime({
      home: tmpdir(), env: {}, getConfig: () => config,
      getApp: () => ({ storage: makeStorage(nodes) }),
      getService: () => ({}), getIdentity: () => ({ userId: 'user' }), now: () => 50_000,
    });
    const jobId = 'rj_' + '2'.repeat(32);
    const cid = factConflictIdFor(KEY, many);
    const H = factConflictEvidenceHash({
      keyHash: KEY, conflictId: cid, sideIds: many,
      objectHashes: [...new Set(nodes.map((n) => factIndexObjectHash(n.content.object)))].sort(),
    });
    const skipped = await runtime.relationEvidence(triggerPayload(jobId, {
      mode: 'planner', legacyEvidenceUpgrade: false, expectedEvidenceHash: H, conflictId: cid,
    }));
    expect(skipped).toMatchObject({
      available: true, stale: false, evidenceHash: H, plannerInputSkipped: 'side_limit_exceeded',
    });
    expect(skipped).not.toHaveProperty('input');
    expect(skipped).not.toHaveProperty('inputDigest');
    expect(skipped).not.toHaveProperty('inputDigestMatch');
    expect(skipped.resolver).toMatchObject({ sideCount: 17, truncated: true, conflictId: cid });
    expect(skipped.resolver.sideIds.length).toBeLessThan(17);

    // 9 sides under max 16 -> normal input; lower max to 8 -> fresh returns side-limit resolver-only
    const nine = many.slice(0, 9);
    const nodes9 = nodes.slice(0, 9);
    const cid9 = factConflictIdFor(KEY, nine);
    const H9 = factConflictEvidenceHash({
      keyHash: KEY, conflictId: cid9, sideIds: nine,
      objectHashes: [...new Set(nodes9.map((n) => factIndexObjectHash(n.content.object)))].sort(),
    });
    const runtime9 = createFactRuntime({
      home: tmpdir(), env: {}, getConfig: () => config,
      getApp: () => ({ storage: makeStorage(nodes9) }),
      getService: () => ({}), getIdentity: () => ({ userId: 'user' }), now: () => 50_000,
    });
    const normal = await runtime9.relationEvidence(triggerPayload(jobId, {
      mode: 'planner', legacyEvidenceUpgrade: false, expectedEvidenceHash: H9, conflictId: cid9,
    }));
    expect(normal).toHaveProperty('input');
    expect(normal.input.sides).toHaveLength(9);
    config.memoryRuntime.reconcilePlanner.maxInputSides = 8;
    const hot = await runtime9.relationEvidence(triggerPayload(jobId, {
      mode: 'planner', legacyEvidenceUpgrade: false, expectedEvidenceHash: H9, conflictId: cid9,
      expectedInputDigest: normal.inputDigest,
    }));
    expect(hot).toMatchObject({
      available: true, stale: false, evidenceHash: H9, plannerInputSkipped: 'side_limit_exceeded',
    });
    expect(hot).not.toHaveProperty('input');
    expect(hot).not.toHaveProperty('inputDigest');
    expect(hot).not.toHaveProperty('inputDigestMatch');
    expect(hot.resolver.decisionHash).toBe(normal.resolver.decisionHash);
    expect(hot.snapshotToken.digest).not.toBe(normal.snapshotToken.digest);

    // conflictScan active + resolved_marker dual stream shapes
    config.memoryRuntime.reconcilePlanner.maxInputSides = 16;
    const active = await runtime.relationEvidence(triggerPayload(jobId, {
      mode: 'deterministic', legacyEvidenceUpgrade: false, expectedEvidenceHash: H, conflictId: cid,
    }));
    expect(active.available).toBe(true);
    const tempHome = await tempDir();
    const dataDir = join(tempHome, 'memory-runtime');
    const store = new ReconcileJobStore({ dataDir, now: () => 50_000 });
    await store.init();
    await store.createOrGetJob({
      kind: 'fact_conflict', scopeHash: KEY, conflictId: cid, evidenceHash: H,
      options: { plannerPolicyVersion: 1, allowPlanner: true },
    });
    const marker = buildFactConflictMarker({
      conflictId: cid, keyHash: KEY, jobId: (await store.listJobs())[0].jobId, sideIds: many,
      createdAt: 50_000, updatedAt: 50_000,
    });
    await store.writeConflict({ ...marker, now: 50_000 });
    const scanRuntime = createFactRuntime({
      home: tempHome, env: {}, getConfig: () => config,
      getApp: () => ({ storage: makeStorage(nodes) }),
      getService: () => ({}), getIdentity: () => ({ userId: 'user' }), now: () => 50_000,
    });
    const scanPayload = {
      v: 1, stream: 'active', after: null, expectedEpoch: 7, pageSize: 100,
      ownerToken: 'o', epoch: 1, workerSession: 's', workerPid: 1, workerStartTime: 0,
      workerTokenHash: 'a'.repeat(64), fence: { ownerToken: 'o', epoch: 1 }, deadlineAt: 50_200,
    };
    const activeScan = await scanRuntime.conflictScan(scanPayload);
    expect(activeScan).toMatchObject({
      v: 1, available: true, stale: false, stream: 'active', epoch: 7,
      hasMore: false, streamDone: true, nextAfter: { keyHash: KEY, conflictId: cid, scopeHash: KEY },
    });
    expect(activeScan.items[0]).toMatchObject({
      kind: 'active', conflictId: cid, scopeHash: KEY, keyHash: KEY, lineageRootId: null,
      sideCount: 17, truncated: false, markerState: 'conflict_terminal', markerJobId: marker.jobId,
      action: 'mark_conflict_terminal',
    });
    const staleScan = await scanRuntime.conflictScan({ ...scanPayload, expectedEpoch: 6 });
    expect(staleScan).toMatchObject({ available: false, stale: true, reason: 'index_stale' });
    expect(staleScan.items).toEqual([]);
    // resolved marker stream includes full-proven marker only when job/done binding valid
    const resolvedScan = await scanRuntime.conflictScan({ ...scanPayload, stream: 'resolved_marker' });
    expect(resolvedScan.available).toBe(true);
    // marker huge many sides truncated; binding job same H; readNode available for prefix only -> not full (missing sides) without done-only? has job binding so full true via ③
    expect(resolvedScan.items.length).toBe(1);
    expect(resolvedScan.items[0]).toMatchObject({
      kind: 'resolved_marker', conflictId: cid, markerState: 'conflict_terminal',
    });
  });
});

describe('C2.3 compact sideProof full chain (relationEvidence -> worker attempt -> writer)', () => {
  it('64x128B legal conflict uses compact sideProof + top-level nextSideId and writes marker end-to-end', async () => {
    const now = 50_000;
    const sideIds = Array.from({ length: 64 }, (_, i) => `A${String(i).padStart(2, '0')}_${'z'.repeat(124)}`).sort();
    expect(Buffer.byteLength(JSON.stringify(sideIds), 'utf8')).toBeGreaterThan(8192);
    const nodes = sideIds.map((id, i) => makeNode({ id, subject: 'team', predicate: 'timezone', object: `O${i}` }));
    const objectHashes = [...new Set(nodes.map((n) => factIndexObjectHash(n.content.object)))].sort();
    const cid = factConflictIdFor(KEY, sideIds);
    const H = factConflictEvidenceHash({ keyHash: KEY, conflictId: cid, sideIds, objectHashes });
    const tempHome = await tempDir();
    const dataDir = join(tempHome, 'memory-runtime');
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const created = await store.createOrGetJob({
      kind: 'fact_conflict', scopeHash: KEY, lineageRootId: null,
      conflictId: cid, evidenceHash: H, reopenCondition: 'evidence_changed',
    });
    const session = {
      ownerToken: 'o', epoch: 1, sessionId: 'rws_compact', pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
      workerTokenHash: 'a'.repeat(64),
    };
    const lease = await store.leaseJob({
      jobId: created.job.jobId, owner: 'c', ownerToken: session.ownerToken,
      pid: session.pid, processStartTime: session.processStartTime, now,
    });
    const runtime = createFactRuntime({
      home: tempHome, env: {}, getConfig: () => ({ memoryRuntime: { reconcilePlanner: { maxInputSides: 16 } } }),
      getApp: () => ({ storage: makeStorage(nodes) }),
      getService: () => ({}), getIdentity: () => ({ userId: 'user' }), now: () => now,
    });
    const seen = [];
    const res = await processFactConflictJobAttempt({
      job: lease.job, store, session, lease,
      callIpc: async (method, payload) => {
        expect(method).toBe('capability.relationEvidence');
        const response = await runtime.relationEvidence(payload);
        seen.push(response);
        return response;
      },
      fenceAssert: async () => undefined, now: () => now,
      gateSnapshot: { gate: 'off', configFingerprint: null, timeoutMs: 750, maxInputSides: 16 },
      gateAvailable: false, postLeaseBudgetOk: true, reservedPlannerDeadlineAt: null, planner: null,
    });
    expect(res.status).toBe('conflict_terminal');
    expect(seen.length).toBeGreaterThanOrEqual(1);
    expect(seen[0]).toMatchObject({ available: true, evidenceHash: H });
    expect(seen[0].resolver).toMatchObject({ truncated: true, nextSideId: sideIds[seen[0].resolver.sideIds.length] });
    expect(seen[0].resolver.fullSideIds).toBeUndefined();
    expect(seen[0].resolver.sideProof).toBeTruthy();
    expect(Buffer.byteLength(canonicalJson(seen[0]), 'utf8')).toBeLessThanOrEqual(8192);
    const marker = await readConflictMarker(dataDir, cid);
    expect(marker).toMatchObject({ conflictId: cid, sideCount: 64, truncated: true, reason: FACT_CONFLICT_MARKER_REASON });
    expect(JSON.stringify(marker)).not.toContain('sideProof');
    expect(JSON.stringify(marker)).not.toContain('nextSideId');
    expect(JSON.stringify(marker)).not.toContain('fullSideIds');
    expect((await store.readJob(created.job.jobId)).status).toBe('conflict_terminal');
  });
});
