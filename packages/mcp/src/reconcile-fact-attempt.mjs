// C2.3 fact_conflict single-attempt runner (same lease/fencingToken across decide/apply).
//
// Flow per r14:
//   legacy null identity migration cancel -> post-lease budget -> legacy policy CAS upgrade
//   -> relationEvidence(mode deterministic|planner) decide (read only) -> planner advisory
//   (compact in_progress/terminal audit; non-fencing audit failures degrade, never abort)
//   -> fresh relationEvidence (planner two legal shapes incl hot-maxInputSides side-limit)
//   -> fresh resolver only writes strict C2.2 marker -> finish.
// Fence/lease loss and barrier corruption fail closed with zero marker/fresh apply.

import {
  canonicalJson,
  sha256Hex,
} from './reconcile-safe-lock.mjs';
import { mapPlannerAdvisory, RECONCILE_FALLBACK_REASONS } from './reconcile-planner.mjs';
import { validateReconcilePlanInput } from '@mebular/memory-runtime';
import {
  FACT_CONFLICT_ID_RE,
  FACT_CONFLICT_MARKER_REASON,
  FACT_CONFLICT_SIDE_ID_RE,
  factConflictSideIdsHash,
} from './fact-conflict-contract.mjs';
import { isFactConflictMarkerShape } from './fact-conflict-shape.mjs';

const HEX64 = /^[0-9a-f]{64}$/;
export const FACT_TERMINAL_PROVENANCE = Symbol('mebular.factTerminalProvenance');
const JOB_ID_RE = /^rj_[0-9a-f]{32}$/;
const FALLBACK_ACTIONS = new Set([
  'mark_conflict_pending', 'mark_conflict_terminal', 'clear_conflict_marker', 'no_op',
]);

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function backoffMsFor(attempts) {
  return Math.min(300_000, 2000 * (2 ** Math.max(0, Number(attempts) || 0)));
}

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

export function attemptKeyHashFor(job) {
  return sha256Hex(canonicalJson({
    v: 1,
    jobId: job.jobId,
    attempts: job.attempts,
    evidenceHash: job.evidenceHash,
  }));
}

export function resolverShapeValid(resolver, { allowEmptySides = false } = {}) {
  if (!isObject(resolver)) return false;
  if (resolver.version !== 1) return false;
  if (!FALLBACK_ACTIONS.has(resolver.action)) return false;
  if (!['pending', 'terminal', 'none'].includes(resolver.markerState)) return false;
  if (!['functional', 'multi', 'unknown'].includes(resolver.cardinality)) return false;
  if (resolver.action === 'mark_conflict_pending' && resolver.markerState !== 'pending') return false;
  if (resolver.action === 'mark_conflict_terminal' && resolver.markerState !== 'terminal') return false;
  if ((resolver.action === 'clear_conflict_marker' || resolver.action === 'no_op')
    && resolver.markerState !== 'none') return false;
  if (typeof resolver.keyHash !== 'string' || !HEX64.test(resolver.keyHash)) return false;
  if (typeof resolver.decisionHash !== 'string' || !HEX64.test(resolver.decisionHash)) return false;
  if (!Array.isArray(resolver.sideIds)) return false;
  if (resolver.action === 'mark_conflict_pending' || resolver.action === 'mark_conflict_terminal') {
    if (resolver.conflictId === null || typeof resolver.conflictId !== 'string'
      || !FACT_CONFLICT_ID_RE.test(resolver.conflictId)) return false;
    if (resolver.sideIds.length < 2 || resolver.sideIds.length > 64) return false;
    if (!Number.isInteger(resolver.sideCount) || resolver.sideCount < 2 || resolver.sideCount > 64) return false;
    if (resolver.truncated !== (resolver.sideCount > resolver.sideIds.length)) return false;
    if (resolver.sideIdsHash !== factConflictSideIdsHash(resolver.sideIds)) return false;
    let prev = null;
    for (const id of resolver.sideIds) {
      if (typeof id !== 'string' || !FACT_CONFLICT_SIDE_ID_RE.test(id)) return false;
      if (prev !== null && !(prev < id)) return false;
      prev = id;
    }
    if (resolver.truncated === true) {
      if (typeof resolver.nextSideId !== 'string' || !FACT_CONFLICT_SIDE_ID_RE.test(resolver.nextSideId)
        || resolver.nextSideId.startsWith('ob_') || !(prev < resolver.nextSideId)) return false;
    }
  } else {
    if (!allowEmptySides && resolver.action === 'clear_conflict_marker') {
      if (typeof resolver.conflictId !== 'string' || !FACT_CONFLICT_ID_RE.test(resolver.conflictId)) return false;
    } else if (resolver.action === 'no_op') {
      if (resolver.conflictId !== null) return false;
    }
    if (resolver.sideIds.length !== 0) return false;
    if (resolver.sideCount !== 0) return false;
    if (resolver.truncated !== false) return false;
    if (resolver.sideIdsHash !== factConflictSideIdsHash([])) return false;
  }
  return true;
}

export function resolverBoundToJob(resolver, job) {
  if (!isObject(resolver) || !isObject(job)) return false;
  if (typeof job.scopeHash !== 'string' || !HEX64.test(job.scopeHash)) return false;
  if (resolver.keyHash !== job.scopeHash) return false;
  if (resolver.action === 'mark_conflict_pending' || resolver.action === 'mark_conflict_terminal') {
    return typeof job.conflictId === 'string' && resolver.conflictId === job.conflictId;
  }
  if (resolver.action === 'clear_conflict_marker') {
    if (typeof job.conflictId === 'string' && resolver.conflictId !== job.conflictId) return false;
    return true;
  }
  if (resolver.action === 'no_op') return true;
  return false;
}

export function expectedResolverDecisionHash(resolver, job, evidenceHash = job?.evidenceHash) {
  if (!isObject(resolver) || !isObject(job)) return null;
  if (typeof job.scopeHash !== 'string' || typeof job.evidenceHash !== 'string') return null;
  return sha256Hex(`mebular-reconcile-decision-v1\n${canonicalJson({
    v: 1,
    jobId: job.jobId,
    kind: 'fact_conflict',
    scopeHash: job.scopeHash,
    lineageRootId: job.lineageRootId ?? null,
    evidenceHash,
    action: resolver.action,
    markerState: resolver.markerState,
    conflictId: resolver.conflictId ?? null,
    resolverVersion: 1,
  })}`);
}

function resolverDecisionValid(resolver, job, evidenceHash) {
  const expected = expectedResolverDecisionHash(resolver, job, evidenceHash);
  return typeof expected === 'string' && resolver.decisionHash === expected;
}

function resolverRelationClass(resolver) {
  if (resolver.action === 'mark_conflict_terminal' || resolver.action === 'mark_conflict_pending') {
    return resolver.cardinality === 'functional' ? 'contradictory' : 'coexist';
  }
  if (resolver.action === 'clear_conflict_marker' || resolver.action === 'no_op') return 'coexist';
  return null;
}

function evidenceRequest(job, session, mode, { expectedInputDigest = null, legacyEvidenceUpgrade = false } = {}) {
  return {
    v: 1,
    mode,
    jobId: job.jobId,
    kind: 'fact_conflict',
    scopeHash: job.scopeHash,
    lineageRootId: job.lineageRootId ?? null,
    conflictId: job.conflictId ?? null,
    expectedEvidenceHash: legacyEvidenceUpgrade ? null : job.evidenceHash,
    expectedInputDigest,
    legacyEvidenceUpgrade,
    ...scopeFields(session),
  };
}

export async function processFactConflictJobAttempt({
  job: initialJob,
  store,
  session,
  lease,
  callIpc,
  fenceAssert,
  now = () => Date.now(),
  gateSnapshot = null,
  gateAvailable = false,
  postLeaseBudgetOk = true,
  reservedPlannerDeadlineAt = null,
  planner = null,
  maxInputSides = 16,
  plannerSelected = false,
  signal,
}) {
  const fencingToken = lease?.fencingToken;
  const ownerToken = session.ownerToken;
  if (!JOB_ID_RE.test(String(initialJob?.jobId ?? '')) || typeof fencingToken !== 'number') {
    return { status: 'skipped', reason: 'invalid_job' };
  }
  let current = initialJob;
  const attempt = {
    mode: 'deterministic',
    inputDigest: null,
    plannerDisallowed: false,
    plannerEligiblePostLease: false,
    plannerInputSkipped: null,
    plannerInProgress: false,
    plannerOutcome: null,
    plannerAuditFailed: false,
    plannerGateChanged: false,
    calls: 0,
    snapshotEpoch: null,
    resolve: null,
  };
  const attemptKeyHash = attemptKeyHashFor(initialJob);
  const fenceOk = async () => {
    if (typeof fenceAssert !== 'function') return true;
    try {
      await fenceAssert();
      return true;
    } catch {
      return false;
    }
  };
  const freshLeaseValid = async () => {
    const fresh = await store.readJob(current.jobId);
    if (!fresh || !fresh.lease || !['leased', 'blocked'].includes(fresh.status)) return null;
    if (fresh.lease.ownerToken !== ownerToken || fresh.lease.fencingToken !== fencingToken) return null;
    if (!(now() < fresh.lease.leaseUntil)) return null;
    if (!store.leaseLive(fresh, now())) return null;
    if (fresh.evidenceHash !== current.evidenceHash || fresh.attempts !== current.attempts) return null;
    return fresh;
  };
  const reschedule = async (code, { notBefore, retryable = true } = {}) => {
    if (!(await fenceOk())) return { status: 'skipped', jobId: current.jobId, reason: 'maintenance_fence_failed' };
    if (!(await freshLeaseValid())) return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
    if (retryable && typeof current.maxAttempts === 'number'
      && current.attempts >= current.maxAttempts) {
      return finishNonRetryable(code);
    }
    const at = now();
    try {
      await store.rescheduleJob({
        jobId: current.jobId,
        ownerToken,
        fencingToken,
        code,
        retryable,
        notBefore: typeof notBefore === 'number' ? notBefore : at,
        now: at,
        plannerAuditFailed: attempt.plannerAuditFailed,
      });
    } catch (error) {
      if (error?.code === 'stale_generation') {
        return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
      }
      throw error;
    }
    return { status: 'retry', jobId: current.jobId, code, notBefore: notBefore ?? at };
  };
  let appliedMarkerState = 'none';
  const finishJob = async ({ status, outcome, conflictTerminal = false, result, reopenCondition, plannerAudit = undefined }) => {
    if (!(await fenceOk())) return { status: 'skipped', jobId: current.jobId, reason: 'maintenance_fence_failed' };
    const fresh = await freshLeaseValid();
    if (!fresh) return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
    const at = now();
    if (plannerAudit && !attempt.plannerAuditFailed) {
      try {
        await store.updateJobPlanner({
          jobId: current.jobId,
          ownerToken,
          fencingToken,
          planner: plannerAudit,
          now: attempt.plannerTerminalAt ?? at,
        });
        current = (await store.readJob(current.jobId)) ?? current;
      } catch (error) {
        if (error?.code === 'stale_generation') {
          return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
        }
        attempt.plannerAuditFailed = true;
      }
    }
    try {
      await store.finishJob({
        jobId: current.jobId,
        ownerToken,
        fencingToken,
        status,
        outcome,
        conflictTerminal,
        result,
        ...(reopenCondition !== undefined ? { reopenCondition } : {}),
        plannerAuditFailed: attempt.plannerAuditFailed,
        now: at,
      });
    } catch (error) {
      if (error?.code === 'stale_generation') {
        return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
      }
      const wrapped = Object.assign(new Error(`fact_finish_failed:${error?.code ?? 'failed'}`), {
        code: error?.code ?? 'fact_finish_failed',
        retryable: error?.retryable === true,
        factAppliedMarkerState: appliedMarkerState,
        factJobId: current.jobId,
        factEvidenceHash: current.evidenceHash,
      });
      wrapped[FACT_TERMINAL_PROVENANCE] = Object.freeze({
        jobId: current.jobId,
        evidenceHash: current.evidenceHash ?? null,
        conflictId: current.conflictId ?? null,
        attempts: current.attempts,
        attemptKeyHash,
        markerState: appliedMarkerState,
        decisionHash: attempt.freshDecisionHash ?? null,
      });
      throw wrapped;
    }
    return { status: status === 'conflict_terminal' ? 'conflict_terminal' : 'done', jobId: current.jobId, ...result };
  };
  const cancelZeroMarker = async (reason, extra = {}) => {
    return finishJob({
      status: 'cancelled',
      outcome: 'cancelled',
      result: { outcome: 'cancelled', reason, ...extra },
      reopenCondition: null,
      plannerAudit: undefined,
    });
  };
  const finishNonRetryable = async (code) => {
    if (!(await fenceOk())) return { status: 'skipped', jobId: current.jobId, reason: 'maintenance_fence_failed' };
    // Terminal sink only trusts marker state actually applied by THIS attempt's fresh resolver
    // (never arbitrary pre-existing terminal markers, other jobs, or conflict_resolved markers).
    if (appliedMarkerState === 'terminal') {
      return finishJob({
        status: 'conflict_terminal',
        outcome: 'conflict_terminal',
        conflictTerminal: true,
        result: { outcome: 'conflict_terminal', outboxId: null, reason: code },
        reopenCondition: current.reopenCondition ?? 'evidence_changed',
        plannerAudit: await terminalPlannerAuditIfPending('failed'),
      });
    }
    if (appliedMarkerState === 'pending') {
      return finishJob({
        status: 'cancelled',
        outcome: 'cancelled',
        result: {
          outcome: 'cancelled',
          reason: 'pending_marker_reconcile_required',
          code,
          currentEvidenceHash: current.evidenceHash ?? null,
        },
        reopenCondition: null,
        plannerAudit: await terminalPlannerAuditIfPending('failed'),
      });
    }
    return finishJob({
      status: 'cancelled',
      outcome: 'cancelled',
      result: {
        outcome: 'cancelled',
        reason: 'job_terminal_error',
        code,
        currentEvidenceHash: current.evidenceHash ?? null,
      },
      reopenCondition: null,
      plannerAudit: await terminalPlannerAuditIfPending('failed'),
    });
  };
  const terminalPlannerAuditIfPending = async (forcedReason = null) => {
    if (!attempt.plannerInProgress && !attempt.plannerOutcome) return undefined;
    if (!attempt.plannerInProgress && !attempt.calls) return undefined;
    const gate = gateSnapshot?.gate === 'model' ? 'model' : 'heuristic';
    const outcome = attempt.plannerOutcome;
    const base = {
      v: 1,
      gate,
      attemptKeyHash,
      calls: attempt.calls > 0 ? 1 : 0,
      queueWaitMs: typeof outcome?.queueWaitMs === 'number' ? outcome.queueWaitMs : 0,
      latencyMs: typeof outcome?.latencyMs === 'number' ? outcome.latencyMs : 0,
      at: now(),
    };
    if (forcedReason) {
      return {
        ...base,
        status: 'fallback',
        reason: forcedReason,
        source: outcome?.source && ['none', 'heuristic', 'local', 'api', 'host'].includes(outcome.source)
          ? outcome.source : (gate === 'heuristic' ? 'heuristic' : 'local'),
      };
    }
    if (attempt.plannerGateChanged) {
      return {
        ...base,
        status: 'fallback',
        reason: 'gate_changed',
        source: outcome?.source && ['none', 'heuristic', 'local', 'api', 'host'].includes(outcome.source)
          ? outcome.source : (gate === 'heuristic' ? 'heuristic' : 'local'),
      };
    }
    if (outcome && outcome.status === 'completed' && outcome.output) {
      const inputRelation = isObject(attempt.resolve?.input) ? attempt.resolve.input.relation : undefined;
      const output = outcome.output;
      const mismatch = mapPlannerAdvisory(output) !== null
        && mapPlannerAdvisory(output) !== resolverRelationClass(attempt.resolve?.resolver ?? {});
      return {
        ...base,
        status: 'completed',
        source: ['heuristic', 'local', 'api', 'host'].includes(outcome.source) ? outcome.source : (gate === 'heuristic' ? 'heuristic' : 'local'),
        ...(inputRelation ? { relation: inputRelation } : {}),
        result: output.relation,
        confidence: output.confidence,
        rationale: output.rationaleCode,
        ...(mismatch ? { advisoryMismatch: true } : {}),
      };
    }
    const reason = outcome?.reason && typeof outcome.reason === 'string' ? outcome.reason : 'failed';
    return {
      ...base,
      status: 'fallback',
      reason: RECONCILE_FALLBACK_REASONS.includes(reason) ? reason : 'failed',
      source: outcome?.source && ['none', 'heuristic', 'local', 'api', 'host'].includes(outcome.source)
        ? outcome.source : (gate === 'heuristic' ? 'heuristic' : 'local'),
    };
  };

  const closePlannerForBarrier = async (code) => {
    if (!attempt.plannerInProgress && !(attempt.calls > 0)) return;
    const audit = await terminalPlannerAuditIfPending(code);
    if (!audit) return;
    try {
      await store.updateJobPlanner({
        jobId: current.jobId,
        ownerToken,
        fencingToken,
        planner: audit,
        now: attempt.plannerTerminalAt ?? now(),
      });
    } catch { /* lease lost/fence failure: leave cleanup to caller; still fail closed */ }
  };

  // 0) invalid identity / legacy null job migration cancel.
  if (current.kind !== 'fact_conflict') {
    return { status: 'skipped', jobId: current.jobId, reason: 'kind_mismatch' };
  }
  if (current.evidenceHash !== null && typeof current.evidenceHash !== 'string') {
    return { status: 'skipped', jobId: current.jobId, reason: 'invalid_evidence_hash' };
  }
  if (current.evidenceHash !== null && current.conflictId === null) {
    return cancelZeroMarker('legacy_conflict_identity_invalid');
  }
  if (current.evidenceHash === null) {
    // Legacy null A: never planner/never marker/never in-place backfill; mandatory deterministic migration cancel.
    let resp;
    try {
      resp = await callIpc('capability.relationEvidence', evidenceRequest(current, session, 'deterministic', {
        legacyEvidenceUpgrade: true,
      }));
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'relation_evidence_failed';
      if (['maintenance_fence_failed', 'maintenance_fence_required', 'worker_fence_failed', 'ipc_unauthorized',
        'stale_generation'].includes(code)) {
        return { status: 'skipped', jobId: current.jobId, reason: code };
      }
      if (code === 'barrier_corrupt' || code === 'planner_paused') throw error;
      return reschedule(code, { notBefore: now() + backoffMsFor(current.attempts) });
    }
    if (!isObject(resp) || resp.available !== true || resp.legacyEvidenceUpgradeApplied !== true
      || typeof resp.currentEvidenceHash !== 'string' || !HEX64.test(resp.currentEvidenceHash)) {
      const code = typeof resp?.reason === 'string' ? resp.reason
        : 'legacy_evidence_upgrade_failed';
      if (code === 'index_building' || code === 'index_stale' || code === 'authority_unavailable') {
        return reschedule(code, { notBefore: now() + backoffMsFor(current.attempts) });
      }
      return finishNonRetryable(code);
    }
    return cancelZeroMarker('legacy_evidence_migrated', { currentEvidenceHash: resp.currentEvidenceHash });
  }
  if (typeof current.scopeHash !== 'string' || !HEX64.test(current.scopeHash)) {
    return finishNonRetryable('conflict_evidence_corrupt');
  }

  // 1) post-lease budget re-check (same reserved deadline, never extended): <50ms -> deterministic
  // without options upgrade / planner / in_progress / audit; no reschedule/abort/extra attempts.
  let postLeaseBudgetOkEffective = postLeaseBudgetOk !== false;
  if (postLeaseBudgetOkEffective && typeof reservedPlannerDeadlineAt === 'number'
    && reservedPlannerDeadlineAt - now() < 50) {
    postLeaseBudgetOkEffective = false;
  }
  if (!postLeaseBudgetOkEffective) {
    attempt.plannerDisallowed = true;
  }

  // 2) legacy policyVersion one-time CAS upgrade (only post-lease, before relationEvidence).
  const policyVersion = current.options?.plannerPolicyVersion;
  const isLegacyPolicy = policyVersion === undefined || policyVersion === null || !(Number(policyVersion) >= 1);
  const isAdvisoryKind = current.kind === 'fact_conflict';
  const allowPlanner = current.options?.allowPlanner === true;
  if (isLegacyPolicy && isAdvisoryKind && gateAvailable && postLeaseBudgetOkEffective && plannerSelected) {
    try {
      const upgraded = await store.updateJobOptions({
        jobId: current.jobId,
        ownerToken,
        fencingToken,
        patch: { plannerPolicyVersion: 1, allowPlanner: true },
        now: now(),
      });
      if (upgraded.ok) {
        current = upgraded.job;
        attempt.plannerEligiblePostLease = upgraded.job.options?.allowPlanner === true
          && upgraded.job.options?.plannerPolicyVersion === 1
          && upgraded.job.status === 'leased'
          && upgraded.job.lease?.ownerToken === ownerToken
          && upgraded.job.lease?.fencingToken === fencingToken
          && now() < (upgraded.job.lease?.leaseUntil ?? 0);
      } else {
        attempt.plannerDisallowed = true;
      }
    } catch (error) {
      if (error?.code === 'stale_generation' || error?.code === 'maintenance_fence_failed'
        || error?.code === 'ipc_unauthorized') {
        return { status: 'skipped', jobId: current.jobId, reason: error.code };
      }
      attempt.plannerDisallowed = true;
    }
  } else if (!isLegacyPolicy && allowPlanner && isAdvisoryKind) {
    attempt.plannerEligiblePostLease = current.status === 'leased'
      && current.lease?.ownerToken === ownerToken
      && current.lease?.fencingToken === fencingToken
      && now() < (current.lease?.leaseUntil ?? 0);
  }
  const mode = (attempt.plannerEligiblePostLease === true && gateAvailable === true
    && postLeaseBudgetOkEffective === true && attempt.plannerDisallowed !== true) ? 'planner' : 'deterministic';

  // Fence/lease fail-closed before any relationEvidence/planner read or job write.
  if (!(await fenceOk())) {
    return { status: 'skipped', jobId: current.jobId, reason: 'maintenance_fence_failed' };
  }
  if (!(await freshLeaseValid())) {
    return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
  }
  // 3) deterministic/planner relationEvidence decide (read-only, saves resolver).
  let decideResp;
  try {
    decideResp = await callIpc('capability.relationEvidence', evidenceRequest(current, session, mode));
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'relation_evidence_failed';
    if (['maintenance_fence_failed', 'maintenance_fence_required', 'worker_fence_failed',
      'ipc_unauthorized', 'stale_generation'].includes(code)) {
      return { status: 'skipped', jobId: current.jobId, reason: code };
    }
    if (code === 'barrier_corrupt' || code === 'planner_paused') {
      await closePlannerForBarrier(code);
      throw Object.assign(new Error(code), { code, retryable: true, barrierRepairRequired: true });
    }
    if (code === 'ipc_unavailable') {
      return reschedule(code, { notBefore: now() + backoffMsFor(current.attempts) });
    }
    return reschedule(code, { notBefore: now() + backoffMsFor(current.attempts) });
  }
  if (!isObject(decideResp)) {
    return reschedule('fact_inspect_invalid', { notBefore: now() + backoffMsFor(current.attempts) });
  }
  if (decideResp.stale === true) {
    if (decideResp.reason !== 'evidence_changed') {
      return finishNonRetryable('conflict_evidence_corrupt');
    }
    return cancelZeroMarker('evidence_changed', {
      currentEvidenceHash: decideResp.currentEvidenceHash ?? null,
    });
  }
  if (decideResp.available !== true) {
    const code = typeof decideResp.reason === 'string' ? decideResp.reason : 'authority_unavailable';
    if (code === 'index_building' || code === 'index_stale' || code === 'authority_unavailable') {
      if (current.attempts >= current.maxAttempts && code === 'authority_unavailable') {
        return finishNonRetryable(code);
      }
      return reschedule(code, { notBefore: now() + backoffMsFor(current.attempts) });
    }
    return finishNonRetryable(code);
  }
  if (typeof decideResp.evidenceHash !== 'string' || decideResp.evidenceHash !== current.evidenceHash
    || !isObject(decideResp.resolver)
    || !isObject(decideResp.snapshotToken)
    || !Number.isInteger(decideResp.snapshotToken.epoch)
    || typeof decideResp.snapshotToken.digest !== 'string'
    || !HEX64.test(decideResp.snapshotToken.digest)) {
    return finishNonRetryable('conflict_evidence_corrupt');
  }
  if (!resolverShapeValid(decideResp.resolver)
    || !resolverBoundToJob(decideResp.resolver, current)
    || !resolverDecisionValid(decideResp.resolver, current, decideResp.evidenceHash)) {
    return finishNonRetryable('conflict_evidence_corrupt');
  }
  attempt.resolve = decideResp;
  attempt.snapshotEpoch = decideResp.snapshotToken.epoch;
  const resolverAction = decideResp.resolver.action;
  const isMarkAction = resolverAction === 'mark_conflict_pending' || resolverAction === 'mark_conflict_terminal';
  if (mode === 'planner') {
    const skipped = decideResp.plannerInputSkipped === 'side_limit_exceeded';
    if (skipped) {
      attempt.mode = 'deterministic';
      attempt.inputDigest = null;
      attempt.plannerDisallowed = true;
      attempt.plannerInputSkipped = 'side_limit_exceeded';
    } else if (!isMarkAction) {
      // clear/no_op: planner mode returns resolver-only without input/digest/skip.
      attempt.mode = 'deterministic';
      attempt.inputDigest = null;
      attempt.plannerDisallowed = true;
    } else if (!isObject(decideResp.input) || typeof decideResp.inputDigest !== 'string'
      || !HEX64.test(decideResp.inputDigest)) {
      attempt.mode = 'deterministic';
      attempt.inputDigest = null;
      attempt.plannerDisallowed = true;
      attempt.plannerGateChanged = true;
    } else {
      const validatedInput = validateReconcilePlanInput(decideResp.input, { maxInputSides });
      if (!validatedInput.ok) {
        // input/config compatibility precheck failure -> deterministic calls=0 continue.
        attempt.mode = 'deterministic';
        attempt.inputDigest = null;
        attempt.plannerDisallowed = true;
      } else if (validatedInput.input.sideCount > (gateSnapshot?.maxInputSides ?? 16)) {
        attempt.mode = 'deterministic';
        attempt.inputDigest = null;
        attempt.plannerDisallowed = true;
        attempt.plannerGateChanged = true;
      } else if (decideResp.input.sideCount > maxInputSides) {
        attempt.mode = 'deterministic';
        attempt.inputDigest = null;
        attempt.plannerDisallowed = true;
        attempt.plannerGateChanged = true;
      } else {
        attempt.mode = 'planner';
        attempt.inputDigest = decideResp.inputDigest;
        attempt.canonicalInput = validatedInput.input;
      }
    }
  } else {
    attempt.mode = 'deterministic';
    attempt.inputDigest = null;
  }

  // 4) planner advisory (only planner mode + active mark action + dispatch budget >=50ms).
  if (attempt.mode === 'planner' && !attempt.plannerDisallowed && isMarkAction
    && gateAvailable && (gateSnapshot?.gate === 'heuristic' || gateSnapshot?.gate === 'model')
    && planner && typeof planner.plan === 'function') {
    const dispatchNow = now();
    const remainingBudget = typeof reservedPlannerDeadlineAt === 'number'
      ? reservedPlannerDeadlineAt - dispatchNow : 0;
    if (remainingBudget >= 50 && !(signal?.aborted === true)) {
      const inProgressAudit = {
        v: 1,
        gate: gateSnapshot.gate,
        status: 'in_progress',
        attemptKeyHash,
        source: gateSnapshot.gate === 'heuristic' ? 'heuristic' : 'none',
        calls: 1,
        queueWaitMs: 0,
        latencyMs: 0,
        at: dispatchNow,
      };
      let auditWritten = false;
      if (await fenceOk()) {
        try {
          await store.updateJobPlanner({
            jobId: current.jobId,
            ownerToken,
            fencingToken,
            planner: inProgressAudit,
            now: dispatchNow,
          });
          attempt.plannerInProgress = true;
          attempt.calls = 1;
          auditWritten = true;
        } catch (error) {
          if (error?.code === 'stale_generation') {
            return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
          }
          attempt.plannerAuditFailed = true;
        }
      }
      if (auditWritten) {
        const auditNow = now();
        const remainingAfterAudit = typeof reservedPlannerDeadlineAt === 'number'
          ? reservedPlannerDeadlineAt - auditNow : 0;
        if (remainingAfterAudit < 50 || signal?.aborted === true) {
          attempt.plannerOutcome = {
            status: 'fallback',
            gate: gateSnapshot.gate,
            reason: remainingAfterAudit < 50 ? 'deadline' : 'cancelled',
            source: gateSnapshot.gate === 'heuristic'
              ? 'heuristic'
              : (['local', 'api', 'host'].includes(gateSnapshot.source) ? gateSnapshot.source : 'none'),
            calls: 1,
            queueWaitMs: 0,
            latencyMs: Math.max(0, auditNow - dispatchNow),
          };
          attempt.plannerTerminalAt = auditNow;
        } else {
          try {
            const outcome = await planner.plan(attempt.canonicalInput, {
              deadlineAt: reservedPlannerDeadlineAt,
              enqueuedAt: dispatchNow,
              attemptKeyHash,
              gateSnapshot,
              ...(signal ? { signal } : {}),
            });
            attempt.plannerOutcome = outcome;
            attempt.plannerTerminalAt = now();
          } catch (error) {
            attempt.plannerOutcome = {
              status: 'fallback',
              gate: gateSnapshot.gate,
              reason: 'failed',
              source: gateSnapshot.gate === 'heuristic'
                ? 'heuristic'
                : (['local', 'api', 'host'].includes(gateSnapshot.source) ? gateSnapshot.source : 'none'),
              calls: 1,
              queueWaitMs: 0,
              latencyMs: Math.max(0, now() - dispatchNow),
            };
            attempt.plannerTerminalAt = now();
            void error;
          }
        }
      }
    }
  }

  // 5) fresh re-read before any marker write.
  if (!(await fenceOk())) {
    return { status: 'skipped', jobId: current.jobId, reason: 'maintenance_fence_failed' };
  }
  if (!(await freshLeaseValid())) {
    return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
  }
  const applyReadMode = (attempt.mode === 'planner' && attempt.inputDigest !== null
    && gateAvailable === true && attempt.plannerEligiblePostLease === true
    && postLeaseBudgetOkEffective === true && attempt.plannerDisallowed !== true)
    ? 'planner' : 'deterministic';
  let fresh;
  try {
    fresh = await callIpc('capability.relationEvidence', evidenceRequest(current, session, applyReadMode, {
      expectedInputDigest: applyReadMode === 'planner' ? attempt.inputDigest : null,
    }));
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'relation_evidence_failed';
    if (['maintenance_fence_failed', 'maintenance_fence_required', 'worker_fence_failed',
      'ipc_unauthorized', 'stale_generation'].includes(code)) {
      return { status: 'skipped', jobId: current.jobId, reason: code };
    }
    if (code === 'barrier_corrupt' || code === 'planner_paused') {
      await closePlannerForBarrier(code);
      throw Object.assign(new Error(code), { code, retryable: true, barrierRepairRequired: true });
    }
    return reschedule(code, { notBefore: now() + backoffMsFor(current.attempts) });
  }
  if (!isObject(fresh)) {
    return reschedule('fact_recheck_invalid', { notBefore: now() + backoffMsFor(current.attempts) });
  }
  if (fresh.stale === true) {
    if (fresh.reason !== 'evidence_changed') {
      return finishNonRetryable('conflict_evidence_corrupt');
    }
    return cancelZeroMarker('evidence_changed', {
      currentEvidenceHash: fresh.currentEvidenceHash ?? null,
    });
  }
  if (fresh.available !== true) {
    const code = typeof fresh.reason === 'string' ? fresh.reason : 'authority_unavailable';
    if (code === 'index_building' || code === 'index_stale' || code === 'authority_unavailable') {
      if (current.attempts >= current.maxAttempts && code === 'authority_unavailable') {
        return finishNonRetryable(code);
      }
      return reschedule(code, { notBefore: now() + backoffMsFor(current.attempts) });
    }
    return finishNonRetryable(code);
  }
  if (typeof fresh.evidenceHash !== 'string' || fresh.evidenceHash !== current.evidenceHash
    || !isObject(fresh.resolver) || !resolverShapeValid(fresh.resolver)
    || !resolverBoundToJob(fresh.resolver, current)
    || !resolverDecisionValid(fresh.resolver, current, fresh.evidenceHash)
    || !isObject(fresh.snapshotToken)
    || !Number.isInteger(fresh.snapshotToken.epoch)
    || typeof fresh.snapshotToken.digest !== 'string' || !HEX64.test(fresh.snapshotToken.digest)) {
    return finishNonRetryable('conflict_evidence_corrupt');
  }
  if (fresh.snapshotToken.epoch < attempt.snapshotEpoch) {
    return reschedule('index_stale', { notBefore: now() + backoffMsFor(current.attempts) });
  }
  let forcedGateChanged = false;
  if (applyReadMode === 'planner') {
    const hotSideLimit = fresh.plannerInputSkipped === 'side_limit_exceeded';
    if (hotSideLimit) {
      // Valid deterministic fresh shape (no input/digest/match required).
      forcedGateChanged = true;
    } else if (!isObject(fresh.input) || typeof fresh.inputDigest !== 'string'
      || typeof fresh.inputDigestMatch !== 'boolean') {
      // Input/config compatibility precheck mismatch -> deterministic fresh with same resolver.
      forcedGateChanged = true;
    } else if (fresh.inputDigestMatch !== true || fresh.inputDigest !== attempt.inputDigest) {
      forcedGateChanged = true;
    }
  } else if (attempt.plannerInProgress) {
    // Previous planner advisory exists while deterministic fresh is used -> close as gate_changed calls=1.
    if (!attempt.plannerGateChanged) forcedGateChanged = true;
  }
  if (attempt.plannerInProgress && (forcedGateChanged || attempt.plannerGateChanged)) {
    attempt.plannerGateChanged = true;
    attempt.plannerDisallowed = true;
  }
  // Fresh resolver is the sole marker authority.
  const resolver = fresh.resolver;
  attempt.freshDecisionHash = resolver.decisionHash ?? null;
  const action = resolver.action;
  const finalAudit = (attempt.plannerInProgress || attempt.calls > 0)
    ? await terminalPlannerAuditIfPending(attempt.plannerGateChanged || forcedGateChanged ? 'gate_changed' : null)
    : undefined;

  // 6) deterministic marker application (fresh resolver only).
  if (action === 'mark_conflict_pending' || action === 'mark_conflict_terminal') {
    if (!(await fenceOk())) {
      return { status: 'skipped', jobId: current.jobId, reason: 'maintenance_fence_failed' };
    }
    let writeResult;
    try {
      writeResult = await store.writeConflictResolverMarker({
        resolver,
        jobId: current.jobId,
        lease: { jobId: current.jobId, ownerToken, fencingToken },
        action,
        markerState: resolver.markerState,
        sideProofKey: session.workerTokenHash,
        now: now(),
      });
    } catch (error) {
      if (error?.code === 'stale_generation') {
        return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
      }
      const code = error?.code === 'validation_error' ? 'marker_write_failed'
        : (typeof error?.code === 'string' ? error.code : 'marker_write_failed');
      if (current.attempts >= current.maxAttempts) {
        return finishNonRetryable(code);
      }
      return reschedule(code, { notBefore: now() + backoffMsFor(current.attempts) });
    }
    const written = writeResult?.marker ?? await store.readConflict(resolver.conflictId).catch(() => null);
    const expectedState = action === 'mark_conflict_terminal' ? 'conflict_terminal' : 'reconcile_pending';
    const expectedReason = action === 'mark_conflict_terminal'
      ? (resolver.action === 'mark_conflict_terminal' ? FACT_CONFLICT_MARKER_REASON : 'fact_conflict')
      : 'fact_conflict';
    if (!written || !isFactConflictMarkerShape(written)
      || written.conflictId !== resolver.conflictId
      || written.keyHash !== resolver.keyHash
      || written.state !== expectedState
      || !Array.isArray(written.sideIds) || written.sideIds.length !== resolver.sideIds.length
      || written.sideIds.some((id, index) => id !== resolver.sideIds[index])
      || written.sideCount !== resolver.sideCount
      || written.truncated !== resolver.truncated
      || written.sideIdsHash !== resolver.sideIdsHash) {
      if (current.attempts >= current.maxAttempts) return finishNonRetryable('fact_marker_verify_failed');
      return reschedule('fact_marker_verify_failed', { notBefore: now() + backoffMsFor(current.attempts) });
    }
    void expectedReason;
    if (action === 'mark_conflict_terminal') {
      appliedMarkerState = 'terminal';
      return finishJob({
        status: 'conflict_terminal',
        outcome: 'conflict_terminal',
        conflictTerminal: true,
        result: { outcome: 'conflict_terminal', outboxId: null, reason: FACT_CONFLICT_MARKER_REASON },
        reopenCondition: current.reopenCondition ?? 'evidence_changed',
        plannerAudit: finalAudit,
      });
    }
    appliedMarkerState = 'pending';
    return finishJob({
      status: 'done',
      outcome: 'completed',
      result: { outcome: 'settled', outboxId: null, reason: 'conflict_marker_pending' },
      plannerAudit: finalAudit,
    });
  }
  if (action === 'clear_conflict_marker') {
    try {
      await store.writeConflictResolverMarker({
        resolver,
        jobId: current.jobId,
        lease: { jobId: current.jobId, ownerToken, fencingToken },
        action,
        markerState: 'none',
        now: now(),
      });
    } catch (error) {
      if (error?.code === 'stale_generation') {
        return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
      }
      if (current.attempts >= current.maxAttempts) {
        return finishNonRetryable(error?.code === 'validation_error' ? 'marker_write_failed' : (error?.code ?? 'marker_write_failed'));
      }
      return reschedule('marker_write_failed', { notBefore: now() + backoffMsFor(current.attempts) });
    }
    appliedMarkerState = 'none';
    return finishJob({
      status: 'done',
      outcome: 'completed',
      result: { outcome: 'settled', outboxId: null, reason: 'conflict_resolved' },
      plannerAudit: finalAudit,
    });
  }
  // no_op
  appliedMarkerState = 'none';
  return finishJob({
    status: 'done',
    outcome: 'completed',
    result: { outcome: 'settled', outboxId: null, reason: 'no_op' },
    plannerAudit: finalAudit,
  });
}
