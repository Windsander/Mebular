// C2.3 Phase J single-attempt tests: planner advisory audit, static/hot side-limit,
// clear/no_op deterministic, fence/barrier fail-closed, quiesce classifier.

import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReconcileJobStore, readConflictMarker } from '../../packages/mcp/src/reconcile-jobs.mjs';
import { processFactConflictJobAttempt, expectedResolverDecisionHash } from '../../packages/mcp/src/reconcile-fact-attempt.mjs';
import { buildFactConflictMarker, factConflictSideIdsHash } from '../../packages/mcp/src/fact-conflict-contract.mjs';
import { factConflictIdFor, factConflictKeyHash } from '../../packages/mcp/src/fact-resolve.mjs';
import {
  classifyQuiescePage,
  isAcceptedRotationIntent,
  rotationRecoveryEvidenceHash,
} from '../../packages/mcp/src/reconcile-quiesce-classifier.mjs';

const cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
});

async function tempDir(prefix = 'c23-phasej-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const KEY = factConflictKeyHash('default', 'team', 'timezone');
const BASE_SIDES = ['01ARZ3NDEKTSV4RRFFQ69G5FAV', '01BX5ZZKBKACTAV9WEVGEMMVRZ'];
const HEX64 = 'c'.repeat(64);
const DIGEST = 'a'.repeat(64);

function makeInput(sideIds) {
  return {
    version: 1,
    relation: 'same_subject_predicate_conflict',
    cardinality: 'functional',
    sideCount: sideIds.length,
    sides: sideIds.map((_, i) => ({
      role: i === 0 ? 'left' : 'right',
      objectLabel: `eq_${String(i + 1).padStart(2, '0').repeat(16)}`,
      validFromBucket: 'unknown',
      provenanceClass: 'unknown',
      lifecycle: 'active',
    })).slice(0, 16).sort((a, b) => a.objectLabel.localeCompare(b.objectLabel)),
    evidenceKind: 'fact_conflict',
  };
}

async function setupAttempt({ sideIds = BASE_SIDES, now = 1_000_000 } = {}) {
  const dir = await tempDir();
  const store = new ReconcileJobStore({ dataDir: dir, now: () => now });
  await store.init();
  const cid = factConflictIdFor(KEY, sideIds);
  const created = await store.createOrGetJob({
    kind: 'fact_conflict', scopeHash: KEY, conflictId: cid, evidenceHash: HEX64,
    reopenCondition: 'evidence_changed',
  });
  const session = {
    ownerToken: 'o1', epoch: 1, sessionId: 's1', pid: process.pid,
    processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
    workerTokenHash: 'd'.repeat(64),
  };
  const lease = await store.leaseJob({
    jobId: created.job.jobId, owner: 'c', ownerToken: session.ownerToken, pid: session.pid,
    processStartTime: session.processStartTime, now,
  });
  const marker = buildFactConflictMarker({
    conflictId: cid, keyHash: KEY, jobId: created.job.jobId, sideIds,
    createdAt: now, updatedAt: now,
  });
  const resolver = {
    version: 1, action: 'mark_conflict_terminal', markerState: 'terminal',
    conflictId: cid, keyHash: KEY, sideIds: marker.sideIds, sideIdsHash: marker.sideIdsHash,
    sideCount: marker.sideCount, truncated: marker.truncated, cardinality: 'functional',
    decisionHash: '',
    ...(marker.truncated ? {
      nextSideId: [...sideIds].sort()[marker.sideIds.length],
      fullSideIds: [...sideIds].sort(),
    } : {}),
  };
  resolver.decisionHash = expectedResolverDecisionHash(resolver, created.job, HEX64);
  return { dir, store, cid, session, lease, resolver, now };
}

describe('C2.3 Phase J fact_conflict attempt', () => {
  it('hot maxInputSides 16→8 fresh-only side-limit: no in_progress -> calls=0 no audit; with in_progress -> gate_changed fallback calls=1; core authority matches deterministic', async () => {
    const sideIds = Array.from({ length: 9 }, (_, i) => `SIDE_${String(i).padStart(3, '0')}_${'x'.repeat(60)}`);
    const baseline = await setupAttempt({ sideIds });
    const baselineRes = await processFactConflictJobAttempt({
      job: baseline.lease.job, store: baseline.store, session: baseline.session, lease: baseline.lease,
      callIpc: async (_method, _payload) => ({
        v: 1, available: true, stale: false, evidenceHash: HEX64,
        snapshotToken: { v: 1, epoch: 1, asOfHash: null, digest: 'f'.repeat(64) },
        resolver: baseline.resolver,
      }),
      fenceAssert: async () => undefined, now: () => baseline.now,
      gateSnapshot: { gate: 'off', configFingerprint: null, timeoutMs: 750, maxInputSides: 16 },
      gateAvailable: false, postLeaseBudgetOk: true, reservedPlannerDeadlineAt: null,
      planner: null, maxInputSides: 16,
    });
    expect(baselineRes.status).toBe('conflict_terminal');
    const baselineMarker = await readConflictMarker(baseline.dir, baseline.cid);
    const baselineJob = await baseline.store.readJob(baseline.lease.job.jobId);

    // With planner in_progress, then hot fresh side-limit.
    const hot = await setupAttempt({ sideIds });
    const input = makeInput(sideIds);
    const modeSequence = [];
    let plannerCalls = 0;
    const hotRes = await processFactConflictJobAttempt({
      job: hot.lease.job, store: hot.store, session: hot.session, lease: hot.lease,
      callIpc: async (method, payload) => {
        modeSequence.push({ mode: payload.mode, expectedInputDigest: payload.expectedInputDigest });
        if (payload.mode === 'deterministic') {
          return {
            v: 1, available: true, stale: false, evidenceHash: HEX64,
            snapshotToken: { v: 1, epoch: 1, asOfHash: null, digest: 'f'.repeat(64) },
            resolver: hot.resolver,
          };
        }
        if (payload.expectedInputDigest === null) {
          return {
            v: 1, available: true, stale: false, evidenceHash: HEX64,
            snapshotToken: { v: 1, epoch: 1, asOfHash: null, digest: 'f'.repeat(64) },
            resolver: hot.resolver, input, inputDigest: DIGEST,
          };
        }
        return {
          v: 1, available: true, stale: false, evidenceHash: HEX64,
          snapshotToken: { v: 1, epoch: 1, asOfHash: null, digest: 'f'.repeat(64) },
          resolver: hot.resolver, plannerInputSkipped: 'side_limit_exceeded',
        };
      },
      fenceAssert: async () => undefined, now: () => hot.now,
      gateSnapshot: { gate: 'heuristic', configFingerprint: null, timeoutMs: 750, maxInputSides: 16 },
      gateAvailable: true, postLeaseBudgetOk: true, reservedPlannerDeadlineAt: hot.now + 500,
      planner: {
        plan: async () => {
          plannerCalls += 1;
          return {
            status: 'completed', gate: 'heuristic',
            output: { version: 1, relation: 'contradictory', confidence: 'medium', rationaleCode: 'functional_multi' },
            source: 'heuristic', calls: 1, queueWaitMs: 0, latencyMs: 3,
          };
        },
      },
      maxInputSides: 16, plannerSelected: true,
    });
    expect(hotRes.status).toBe('conflict_terminal');
    expect(modeSequence.map((s) => s.mode)).toEqual(['planner', 'planner']);
    expect(modeSequence[1].expectedInputDigest).toBe(DIGEST);
    expect(plannerCalls).toBe(1);
    const hotMarker = await readConflictMarker(hot.dir, hot.cid);
    const hotJob = await hot.store.readJob(hot.lease.job.jobId);
    expect(hotJob.status).toBe(baselineJob.status);
    expect(hotJob.outcome).toBe(baselineJob.outcome);
    expect(hotJob.result).toEqual(baselineJob.result);
    expect(hotMarker).toMatchObject({
      state: baselineMarker.state, reason: baselineMarker.reason,
      sideIds: baselineMarker.sideIds, sideCount: baselineMarker.sideCount,
      truncated: baselineMarker.truncated, sideIdsHash: baselineMarker.sideIdsHash,
    });
    expect(hotJob.planner).toMatchObject({ status: 'fallback', reason: 'gate_changed', calls: 1 });

    // Without in_progress (dispatch budget < 50) -> calls=0, no planner audit.
    const hotNoAudit = await setupAttempt({ sideIds });
    const noAuditInput = makeInput(BASE_SIDES);
    let plannerCalls2 = 0;
    await processFactConflictJobAttempt({
      job: hotNoAudit.lease.job, store: hotNoAudit.store, session: hotNoAudit.session, lease: hotNoAudit.lease,
      callIpc: async (method, payload) => {
        if (payload.mode === 'deterministic' || payload.expectedInputDigest !== null) {
          return {
            v: 1, available: true, stale: false, evidenceHash: HEX64,
            snapshotToken: { v: 1, epoch: 1, asOfHash: null, digest: 'f'.repeat(64) },
            resolver: hotNoAudit.resolver,
            ...(payload.mode === 'planner' && payload.expectedInputDigest !== null
              ? (payload.expectedInputDigest === null ? {} : { plannerInputSkipped: 'side_limit_exceeded' })
              : {}),
          };
        }
        return {
          v: 1, available: true, stale: false, evidenceHash: HEX64,
          snapshotToken: { v: 1, epoch: 1, asOfHash: null, digest: 'f'.repeat(64) },
          resolver: hotNoAudit.resolver, input: noAuditInput, inputDigest: DIGEST,
        };
      },
      fenceAssert: async () => undefined, now: () => hotNoAudit.now,
      gateSnapshot: { gate: 'heuristic', configFingerprint: null, timeoutMs: 750, maxInputSides: 16 },
      gateAvailable: true, postLeaseBudgetOk: true, reservedPlannerDeadlineAt: hotNoAudit.now + 40,
      planner: { plan: async () => { plannerCalls2 += 1; return { status: 'fallback', reason: 'deadline', gate: 'heuristic', source: 'heuristic', calls: 1, queueWaitMs: 0, latencyMs: 0 }; } },
      maxInputSides: 16, plannerSelected: true,
    });
    expect(plannerCalls2).toBe(0);
    const noAuditJob = await hotNoAudit.store.readJob(hotNoAudit.lease.job.jobId);
    expect(noAuditJob.status).toBe('conflict_terminal');
    expect(noAuditJob.planner).toBeUndefined();
    expect(await readConflictMarker(hotNoAudit.dir, hotNoAudit.cid)).toMatchObject({ state: 'conflict_terminal' });
  });

  it('static decide side-limit and planner clear/no_op: deterministic calls=0, no in_progress/audit, no planner call', async () => {
    for (const scenario of ['side_limit', 'clear_noop']) {
      const setup = await setupAttempt({ sideIds: scenario === 'side_limit' ? Array.from({ length: 17 }, (_, i) => `S_${String(i).padStart(3, '0')}_${'y'.repeat(60)}`) : BASE_SIDES });
      let plannerCalls = 0;
      const modes = [];
      const clearResolver = {
        ...setup.resolver,
        action: 'clear_conflict_marker',
        markerState: 'none',
        conflictId: setup.resolver.conflictId,
        sideIds: [],
        sideIdsHash: factConflictSideIdsHash([]),
        sideCount: 0,
        truncated: false,
        decisionHash: '',
      };
      clearResolver.decisionHash = expectedResolverDecisionHash(clearResolver, setup.lease.job, HEX64);
      const res = await processFactConflictJobAttempt({
        job: setup.lease.job, store: setup.store, session: setup.session, lease: setup.lease,
        callIpc: async (_method, payload) => {
          modes.push(payload.mode);
          const base = {
            v: 1, available: true, stale: false, evidenceHash: HEX64,
            snapshotToken: { v: 1, epoch: 1, asOfHash: null, digest: 'f'.repeat(64) },
          };
          if (scenario === 'side_limit') {
            return payload.mode === 'planner' && payload.expectedInputDigest === null
              ? { ...base, resolver: setup.resolver, plannerInputSkipped: 'side_limit_exceeded' }
              : { ...base, resolver: setup.resolver };
          }
          return {
            ...base,
            resolver: clearResolver,
            ...(payload.mode === 'planner' ? {} : {}),
          };
        },
        fenceAssert: async () => undefined, now: () => setup.now,
        gateSnapshot: { gate: 'model', configFingerprint: 'b'.repeat(64), timeoutMs: 750, maxInputSides: 16 },
        gateAvailable: true, postLeaseBudgetOk: true, reservedPlannerDeadlineAt: setup.now + 500,
        planner: { plan: async () => { plannerCalls += 1; throw new Error('must not call planner'); } },
        maxInputSides: 16, plannerSelected: true,
      });
      expect(plannerCalls).toBe(0);
      expect(modes).toEqual(['planner', 'deterministic']);
      const job = await setup.store.readJob(setup.lease.job.jobId);
      expect(job.planner).toBeUndefined();
      if (scenario === 'side_limit') {
        expect(res.status).toBe('conflict_terminal');
        expect(job.status).toBe('conflict_terminal');
        expect(await readConflictMarker(setup.dir, setup.cid)).toMatchObject({ state: 'conflict_terminal' });
      } else {
        expect(res.status).toBe('done');
        expect(job.status).toBe('done');
      }
    }
  });

  it('fence loss and barrier corruption fail closed with zero marker/fresh apply', async () => {
    const setup = await setupAttempt();
    let calls = 0;
    const res = await processFactConflictJobAttempt({
      job: setup.lease.job, store: setup.store, session: setup.session, lease: setup.lease,
      callIpc: async () => { calls += 1; return {}; },
      fenceAssert: async () => { throw Object.assign(new Error('fence'), { code: 'maintenance_fence_failed' }); },
      now: () => setup.now,
      gateSnapshot: { gate: 'off', configFingerprint: null, timeoutMs: 750, maxInputSides: 16 },
      gateAvailable: false, postLeaseBudgetOk: true, reservedPlannerDeadlineAt: null, planner: null,
    });
    expect(res).toMatchObject({ status: 'skipped', reason: 'maintenance_fence_failed' });
    expect(calls).toBe(0);
    expect(await readConflictMarker(setup.dir, setup.cid)).toBeNull();

    const setup2 = await setupAttempt();
    let freshCalls = 0;
    await expect(processFactConflictJobAttempt({
      job: setup2.lease.job, store: setup2.store, session: setup2.session, lease: setup2.lease,
      callIpc: async (_method, _payload) => {
        freshCalls += 1;
        if (freshCalls === 1) {
          return {
            v: 1, available: true, stale: false, evidenceHash: HEX64,
            snapshotToken: { v: 1, epoch: 1, asOfHash: null, digest: 'f'.repeat(64) },
            resolver: setup2.resolver,
          };
        }
        throw Object.assign(new Error('barrier'), { code: 'barrier_corrupt', retryable: true });
      },
      fenceAssert: async () => undefined, now: () => setup2.now,
      gateSnapshot: { gate: 'off', configFingerprint: null, timeoutMs: 750, maxInputSides: 16 },
      gateAvailable: false, postLeaseBudgetOk: true, reservedPlannerDeadlineAt: null, planner: null,
    })).rejects.toMatchObject({ code: 'barrier_corrupt' });
    expect(freshCalls).toBe(2);
    expect(await readConflictMarker(setup2.dir, setup2.cid)).toBeNull();
  });
});

describe('C2.3 quiesce classifier', () => {
  it('accepted rotationIntent creates quiesce job; unaccepted/no intent ignored; existing old job option CAS upgraded', async () => {
    const dataDir = await tempDir();
    const store = new ReconcileJobStore({ dataDir, now: () => 1000 });
    await store.init();
    const outboxRoot = join(dataDir, 'outbox');
    await mkdir(outboxRoot, { recursive: true });
    await mkdir(join(outboxRoot, 'replaced'), { recursive: true });
    const child = {
      id: 'ob_child',
      requestId: 'req_child',
      endpoint: '/write', method: 'POST', body: {}, createdAt: 1000,
      expiresAt: 1000 + 30 * 24 * 60 * 60 * 1000, attempts: 0, lastAttemptAt: null,
      lastError: null, lineageRootId: 'ob_parent', generation: 1, splitDepth: 0,
      parentId: 'ob_parent', state: 'active',
    };
    const intent = {
      version: 1, accepted: true, reason: 'body_changed', createdAt: 1000, owner: 'op',
      parentId: 'ob_parent', lineageRootId: 'ob_parent', generation: 1,
      childBodyHash: 'b'.repeat(64), childRequestId: 'req_child', child,
    };
    expect(isAcceptedRotationIntent(intent)).toBe(true);
    expect(isAcceptedRotationIntent({ ...intent, accepted: false })).toBe(false);
    const parent = {
      version: 1, id: 'ob_parent', requestId: 'req_parent', endpoint: '/write', method: 'POST',
      body: {}, createdAt: 1000, expiresAt: 1000 + 30 * 24 * 60 * 60 * 1000, attempts: 0,
      lastAttemptAt: null, lastError: null, lineageRootId: 'ob_parent', generation: 0,
      splitDepth: 0, parentId: null, state: 'active', rotationIntent: intent,
    };
    await writeFile(join(outboxRoot, 'ob_parent.json'), JSON.stringify(parent), { mode: 0o600 });
    await writeFile(join(outboxRoot, 'ob_plain.json'), JSON.stringify({ ...parent, id: 'ob_plain', rotationIntent: { ...intent, accepted: false } }), { mode: 0o600 });

    const first = await classifyQuiescePage({ dataDir, store, cursor: null, now: () => 2000, allowNewJobs: true });
    expect(first.created).toHaveLength(1);
    const jobs = await store.listJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      kind: 'legacy_outbox',
      lineageRootId: 'ob_parent',
      conflictId: null,
      evidenceHash: rotationRecoveryEvidenceHash(intent, 'ob_parent', 'ob_parent'),
      options: { quiesceWindow: 'c1_rotation_legacy', allowPlanner: false },
      status: 'pending',
    });
    // Existing pending old legacy job without quiesceWindow -> one-time option CAS upgrade.
    const dataDir2 = await tempDir();
    const store2 = new ReconcileJobStore({ dataDir: dataDir2, now: () => 1000 });
    await store2.init();
    await mkdir(join(dataDir2, 'outbox'), { recursive: true });
    await writeFile(join(dataDir2, 'outbox', 'ob_parent.json'), JSON.stringify(parent), { mode: 0o600 });
    await store2.createOrGetJob({
      kind: 'legacy_outbox', lineageRootId: 'ob_parent',
      evidenceHash: rotationRecoveryEvidenceHash(intent, 'ob_parent', 'ob_parent'),
      options: { pageSize: 100 },
    });
    const upgraded = await classifyQuiescePage({ dataDir: dataDir2, store: store2, cursor: null, now: () => 2000, allowNewJobs: true });
    expect(upgraded.upgraded).toHaveLength(1);
    const upgradedJob = (await store2.listJobs())[0];
    expect(upgradedJob.options).toMatchObject({ quiesceWindow: 'c1_rotation_legacy', pageSize: 100 });
    // backpressure blocks new job creation
    const dataDir3 = await tempDir();
    const store3 = new ReconcileJobStore({ dataDir: dataDir3, now: () => 1000 });
    await store3.init();
    await mkdir(join(dataDir3, 'outbox'), { recursive: true });
    await writeFile(join(dataDir3, 'outbox', 'ob_parent.json'), JSON.stringify(parent), { mode: 0o600 });
    const blocked = await classifyQuiescePage({ dataDir: dataDir3, store: store3, cursor: null, now: () => 2000, allowNewJobs: false });
    expect(blocked.created).toHaveLength(0);
    expect(blocked.paused).toBe(true);
    expect(await store3.listJobs()).toHaveLength(0);
  });
});
