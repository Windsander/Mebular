// C2.3 merged review P1/P2 regressions: resolver job binding & decisionHash, fresh/decide nuance,
// maxAttempts closure, Phase S deferred/done-only, fact catch marker trust, full predicate
// objectHashes/tombstone, truncated maximal-prefix writer, dispatch recheck, stale/digest.

import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdtemp, rm, writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReconcileJobStore, readConflictMarker, jobDedupeKey, jobIdOf } from '../../packages/mcp/src/reconcile-jobs.mjs';
import {
  processFactConflictJobAttempt,
  expectedResolverDecisionHash,
} from '../../packages/mcp/src/reconcile-fact-attempt.mjs';
import { buildFactConflictMarker, factConflictSideIdsHash } from '../../packages/mcp/src/fact-conflict-contract.mjs';
import { factConflictIdFor, factConflictKeyHash } from '../../packages/mcp/src/fact-resolve.mjs';
import { factConflictEvidenceHash, isFactConflictMarkerFull } from '../../packages/mcp/src/fact-conflict-full.mjs';
import { factIndexObjectHash } from '../../packages/mcp/src/fact-index.mjs';
import { runFactConflictScanPhase } from '../../packages/mcp/src/reconcile-fact-phase-s.mjs';
import { loadConflictScanCursor, loadPendingMarkerRepair } from '../../packages/mcp/src/reconcile-c23-state.mjs';
import { computeReconcileInputDigest, normalizeReconcilePlanInput } from '../../packages/memory-runtime/src/planner/index.ts';

const cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
});
async function tempDir(prefix = 'c23-review-fact-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const KEY = factConflictKeyHash('default', 'team', 'timezone');
const SIDES = ['01ARZ3NDEKTSV4RRFFQ69G5FAV', '01BX5ZZKBKACTAV9WEVGEMMVRZ'];
const CID = factConflictIdFor(KEY, SIDES);
const H = 'c'.repeat(64);
const SNAP = { v: 1, epoch: 1, asOfHash: null, digest: 'f'.repeat(64) };

function planInput(sideIds = SIDES) {
  const sides = sideIds.map((_, i) => ({
    role: i === 0 ? 'left' : 'right',
    objectLabel: `eq_${String(i + 1).padStart(2, '0').repeat(16)}`,
    validFromBucket: 'unknown', provenanceClass: 'unknown', lifecycle: 'active',
  }));
  const normalized = normalizeReconcilePlanInput({
    version: 1, relation: 'same_subject_predicate_conflict', cardinality: 'functional',
    sideCount: sides.length, sides, evidenceKind: 'fact_conflict',
  });
  return { input: normalized, inputDigest: computeReconcileInputDigest(normalized) };
}

async function setup({ sideIds = SIDES, nowRef = { value: 1_000_000 }, maxAttempts = 8, prefix = 'c23-rf-' } = {}) {
  const dir = await tempDir(prefix);
  const store = new ReconcileJobStore({ dataDir: dir, now: () => nowRef.value });
  await store.init();
  const cid = factConflictIdFor(KEY, sideIds);
  const created = await store.createOrGetJob({
    kind: 'fact_conflict', scopeHash: KEY, conflictId: cid, evidenceHash: H,
    reopenCondition: 'evidence_changed', maxAttempts,
  });
  const session = {
    ownerToken: 'o1', epoch: 1, sessionId: 's1', pid: process.pid,
    processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
    workerTokenHash: 'd'.repeat(64),
  };
  const lease = await store.leaseJob({
    jobId: created.job.jobId, owner: 'c', ownerToken: session.ownerToken, pid: session.pid,
    processStartTime: session.processStartTime, now: nowRef.value,
  });
  const marker = buildFactConflictMarker({
    conflictId: cid, keyHash: KEY, jobId: created.job.jobId, sideIds,
    createdAt: nowRef.value, updatedAt: nowRef.value,
  });
  return { dir, store, cid, session, lease, marker, nowRef, job: lease.job };
}

function resolverFor(job, {
  keyHash = KEY, conflictId = undefined, action = 'mark_conflict_terminal',
  markerState = 'terminal', sideIds = SIDES, cardinality = 'functional', marker = null,
} = {}) {
  const cid = conflictId === undefined ? job.conflictId : conflictId;
  const m = marker ?? buildFactConflictMarker({
    conflictId: cid ?? factConflictIdFor(keyHash, sideIds), keyHash, jobId: job.jobId,
    sideIds, state: markerState === 'terminal' ? 'conflict_terminal' : 'reconcile_pending',
    reason: markerState === 'terminal' ? 'functional_multiple_values' : 'fact_conflict',
    createdAt: 1, updatedAt: 1,
  });
  const resolver = {
    version: 1, action, markerState, conflictId: cid, keyHash,
    sideIds: m.sideIds, sideIdsHash: m.sideIdsHash, sideCount: m.sideCount,
    truncated: m.truncated, cardinality, decisionHash: '',
    ...(m.truncated ? {
      nextSideId: [...sideIds].sort()[m.sideIds.length],
      fullSideIds: [...sideIds].sort(),
    } : {}),
  };
  resolver.decisionHash = expectedResolverDecisionHash(resolver, job, H);
  return resolver;
}

function evidenceResp(resolver, overrides = {}) {
  return {
    v: 1, available: true, stale: false, reason: null, evidenceHash: H,
    snapshotToken: SNAP, resolver, ...overrides,
  };
}

describe('C2.3 review resolver binding / nuance / decisionHash', () => {
  it('probe A: team/timezone job rejects team/locale marker resolver; zero marker, job cancelled', async () => {
    const s = await setup();
    const otherKey = factConflictKeyHash('default', 'team', 'locale');
    const otherCid = factConflictIdFor(otherKey, SIDES);
    const wrong = resolverFor(s.job, { keyHash: otherKey, conflictId: otherCid });
    await processFactConflictJobAttempt({
      job: s.job, store: s.store, session: s.session, lease: s.lease,
      callIpc: async () => evidenceResp(wrong),
      fenceAssert: async () => undefined, now: () => s.nowRef.value,
      gateSnapshot: { gate: 'off', configFingerprint: null, timeoutMs: 750, maxInputSides: 16 },
      gateAvailable: false, postLeaseBudgetOk: true, reservedPlannerDeadlineAt: null, planner: null,
    });
    expect((await s.store.readJob(s.job.jobId)).status).toBe('cancelled');
    expect(await readConflictMarker(s.dir, otherCid)).toBeNull();
    expect(await readConflictMarker(s.dir, s.cid)).toBeNull();
  });

  it('probe B: hot fresh side-limit resolver with different conflictId rejected before marker', async () => {
    const s = await setup();
    const sideB = [...SIDES];
    const sideC = [SIDES[0], '01CX5ZZKBKACTAV9WEVGEMMVRZ'];
    const cidAB = factConflictIdFor(KEY, sideB);
    const cidAC = factConflictIdFor(KEY, sideC);
    const ab = resolverFor(s.job, { conflictId: cidAB, sideIds: sideB });
    const ac = resolverFor(s.job, { conflictId: cidAC, sideIds: sideC });
    const { input, inputDigest } = planInput(sideB);
    let calls = 0;
    await processFactConflictJobAttempt({
      job: s.job, store: s.store, session: s.session, lease: s.lease,
      callIpc: async (_method, payload) => {
        calls += 1;
        if (calls === 1) return evidenceResp(ab, { input, inputDigest });
        expect(payload.expectedInputDigest).toBe(inputDigest);
        return evidenceResp(ac, { plannerInputSkipped: 'side_limit_exceeded' });
      },
      fenceAssert: async () => undefined, now: () => s.nowRef.value,
      gateSnapshot: { gate: 'heuristic', configFingerprint: null, timeoutMs: 750, maxInputSides: 16 },
      gateAvailable: true, postLeaseBudgetOk: true, reservedPlannerDeadlineAt: s.nowRef.value + 500,
      planner: { plan: async () => ({ status: 'fallback', gate: 'heuristic', reason: 'deadline', source: 'heuristic', calls: 1 }) },
      maxInputSides: 16, plannerSelected: true,
    });
    expect((await s.store.readJob(s.job.jobId)).status).toBe('cancelled');
    expect(await readConflictMarker(s.dir, cidAB)).toBeNull();
    expect(await readConflictMarker(s.dir, cidAC)).toBeNull();
  });

  it('fresh resolver with different action but same evidenceHash/job binding is accepted (fresh authoritative nuance)', async () => {
    const s = await setup();
    const terminal = resolverFor(s.job, { markerState: 'terminal' });
    const pending = resolverFor(s.job, { action: 'mark_conflict_pending', markerState: 'pending' });
    const res = await processFactConflictJobAttempt({
      job: s.job, store: s.store, session: s.session, lease: s.lease,
      callIpc: async () => evidenceResp(pending),
      fenceAssert: async () => undefined, now: () => s.nowRef.value,
      gateSnapshot: { gate: 'off', configFingerprint: null, timeoutMs: 750, maxInputSides: 16 },
      gateAvailable: false, postLeaseBudgetOk: true, reservedPlannerDeadlineAt: null, planner: null,
    });
    expect(res.status).toBe('done');
    expect(await readConflictMarker(s.dir, s.cid)).toMatchObject({ state: 'reconcile_pending', reason: 'fact_conflict' });
    expect(terminal.action).toBe('mark_conflict_terminal');
  });

  it('decisionHash mismatch and invalid cardinality fail closed zero marker', async () => {
    for (const mutate of [
      (r) => ({ ...r, decisionHash: 'a'.repeat(64) }),
      (r) => ({ ...r, cardinality: 'bogus' }),
      (r) => ({ ...r, cardinality: undefined }),
    ]) {
      const s = await setup({ prefix: 'c23-rf-bad-' });
      const bad = mutate(resolverFor(s.job));
      await processFactConflictJobAttempt({
        job: s.job, store: s.store, session: s.session, lease: s.lease,
        callIpc: async () => evidenceResp(bad),
        fenceAssert: async () => undefined, now: () => s.nowRef.value,
        gateSnapshot: { gate: 'off', configFingerprint: null, timeoutMs: 750, maxInputSides: 16 },
        gateAvailable: false, postLeaseBudgetOk: true, reservedPlannerDeadlineAt: null, planner: null,
      });
      expect((await s.store.readJob(s.job.jobId)).status).toBe('cancelled');
      expect(await readConflictMarker(s.dir, s.cid)).toBeNull();
    }
  });

  it('stale:true non-evidence_changed and fresh bad snapshot digest fail closed', async () => {
    const s1 = await setup({ prefix: 'c23-rf-stale-' });
    const r1 = resolverFor(s1.job);
    await processFactConflictJobAttempt({
      job: s1.job, store: s1.store, session: s1.session, lease: s1.lease,
      callIpc: async () => evidenceResp(r1, { stale: true, reason: 'index_stale' }),
      fenceAssert: async () => undefined, now: () => s1.nowRef.value,
      gateSnapshot: { gate: 'off', configFingerprint: null, timeoutMs: 750, maxInputSides: 16 },
      gateAvailable: false, postLeaseBudgetOk: true, reservedPlannerDeadlineAt: null, planner: null,
    });
    expect((await s1.store.readJob(s1.job.jobId)).status).toBe('cancelled');
    expect(await readConflictMarker(s1.dir, s1.cid)).toBeNull();
    const s2 = await setup({ prefix: 'c23-rf-digest-' });
    const r2 = resolverFor(s2.job);
    let calls = 0;
    await processFactConflictJobAttempt({
      job: s2.job, store: s2.store, session: s2.session, lease: s2.lease,
      callIpc: async () => {
        calls += 1;
        return calls === 1 ? evidenceResp(r2) : evidenceResp(r2, { snapshotToken: { v: 1, epoch: 1, digest: 'bad' } });
      },
      fenceAssert: async () => undefined, now: () => s2.nowRef.value,
      gateSnapshot: { gate: 'off', configFingerprint: null, timeoutMs: 750, maxInputSides: 16 },
      gateAvailable: false, postLeaseBudgetOk: true, reservedPlannerDeadlineAt: null, planner: null,
    });
    expect((await s2.store.readJob(s2.job.jobId)).status).toBe('cancelled');
    expect(await readConflictMarker(s2.dir, s2.cid)).toBeNull();
  });
});

describe('C2.3 review maxAttempts / marker trust / dispatch budget', () => {
  it('maxAttempts=1 with persistent ipc_unavailable terminates cancelled (no second lease/retry loop)', async () => {
    const s = await setup({ maxAttempts: 1, prefix: 'c23-rf-max-' });
    await processFactConflictJobAttempt({
      job: s.job, store: s.store, session: s.session, lease: s.lease,
      callIpc: async () => { throw Object.assign(new Error('ipc unavailable'), { code: 'ipc_unavailable' }); },
      fenceAssert: async () => undefined, now: () => s.nowRef.value,
      gateSnapshot: { gate: 'off', configFingerprint: null, timeoutMs: 750, maxInputSides: 16 },
      gateAvailable: false, postLeaseBudgetOk: true, reservedPlannerDeadlineAt: null, planner: null,
    });
    const job = await s.store.readJob(s.job.jobId);
    expect(job.status).toBe('cancelled');
    expect(job.result.reason).toBe('job_terminal_error');
    await expect(s.store.leaseJob({
      jobId: s.job.jobId, owner: 'c', ownerToken: s.session.ownerToken, pid: s.session.pid,
      processStartTime: s.session.processStartTime, now: s.nowRef.value + 10,
    })).resolves.toMatchObject({ ok: false, reason: 'terminal' });
  });

  it('preexisting conflict_resolved marker + available:false cancels job and leaves marker untouched', async () => {
    const s = await setup({ prefix: 'c23-rf-trust-' });
    const prefilled = buildFactConflictMarker({
      conflictId: s.cid, keyHash: KEY, jobId: 'rj_' + '9'.repeat(32), sideIds: SIDES,
      state: 'conflict_terminal', reason: 'conflict_resolved', createdAt: 5, updatedAt: 5,
    });
    await s.store.writeConflict({ ...prefilled, now: 5 });
    await processFactConflictJobAttempt({
      job: s.job, store: s.store, session: s.session, lease: s.lease,
      callIpc: async () => ({ v: 1, available: false, stale: false, reason: 'conflict_evidence_corrupt' }),
      fenceAssert: async () => undefined, now: () => s.nowRef.value,
      gateSnapshot: { gate: 'off', configFingerprint: null, timeoutMs: 750, maxInputSides: 16 },
      gateAvailable: false, postLeaseBudgetOk: true, reservedPlannerDeadlineAt: null, planner: null,
    });
    expect((await s.store.readJob(s.job.jobId)).status).toBe('cancelled');
    expect(await readConflictMarker(s.dir, s.cid)).toMatchObject({
      reason: 'conflict_resolved', jobId: 'rj_' + '9'.repeat(32), updatedAt: 5,
    });
  });

  it('dispatch rechecks 50ms budget after in_progress audit write -> fallback deadline calls=1, no planner.plan', async () => {
    const s = await setup({ prefix: 'c23-rf-budget-' });
    const r = resolverFor(s.job);
    const { input, inputDigest } = planInput();
    let plannerCalls = 0;
    const origUpdatePlanner = s.store.updateJobPlanner.bind(s.store);
    s.store.updateJobPlanner = async (args) => {
      const out = await origUpdatePlanner(args);
      s.nowRef.value += 80;
      return out;
    };
    const res = await processFactConflictJobAttempt({
      job: s.job, store: s.store, session: s.session, lease: s.lease,
      callIpc: async (_m, payload) => evidenceResp(r, {
        input, inputDigest, ...(payload.mode === 'planner' && payload.expectedInputDigest !== null
          ? { inputDigestMatch: true } : {}),
      }),
      fenceAssert: async () => undefined, now: () => s.nowRef.value,
      gateSnapshot: { gate: 'heuristic', configFingerprint: null, timeoutMs: 750, maxInputSides: 16 },
      gateAvailable: true, postLeaseBudgetOk: true, reservedPlannerDeadlineAt: 1_000_100,
      planner: { plan: async () => { plannerCalls += 1; return { status: 'completed', gate: 'heuristic', source: 'heuristic', calls: 1 }; } },
      maxInputSides: 16, plannerSelected: true,
    });
    expect(res.status).toBe('conflict_terminal');
    expect(plannerCalls).toBe(0);
    const job = await s.store.readJob(s.job.jobId);
    expect(job.planner).toMatchObject({ status: 'fallback', reason: 'deadline', calls: 1 });
  });
});

describe('C2.3 review Phase S deferred / done-only', () => {
  const session = {
    ownerToken: 'owner', epoch: 1, sessionId: 'rws_test', pid: process.pid,
    processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
    workerTokenHash: 'd'.repeat(64),
  };
  const activeItem = (keyHash, conflictId, evidenceHash) => ({
    kind: 'active', itemCursor: { keyHash, conflictId, scopeHash: keyHash },
    keyHash, conflictId, scopeHash: keyHash, lineageRootId: null,
    evidenceHash, sideCount: 2, truncated: false, markerState: 'reconcile_pending', action: 'mark_conflict_terminal',
  });
  const activeResp = (item) => ({
    v: 1, available: true, stale: false, stream: 'active', epoch: 7,
    items: [item], nextAfter: item.itemCursor, hasMore: true, streamDone: false, pagePartial: false, warningCodes: [],
  });

  it('live-lease legacy migration defer keeps cursor before item and creates no canonical job', async () => {
    const dataDir = await tempDir();
    const now = 500_000;
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const legacy = await store.createOrGetJob({
      kind: 'fact_conflict', scopeHash: KEY, conflictId: null, evidenceHash: null, legacyFactPolicy: true,
    });
    await store.leaseJob({
      jobId: legacy.job.jobId, owner: 'other', ownerToken: 'live', pid: process.pid,
      processStartTime: session.processStartTime, now, leaseMs: 60_000,
    });
    const summary = await runFactConflictScanPhase({
      store, dataDir, session, callIpc: async () => activeResp(activeItem(KEY, CID, H)),
      now: () => now, deadlineAt: now + 5000, archiveBackpressure: false,
    });
    expect(summary).toMatchObject({ created: 0, skipReason: 'item_deferred' });
    expect(summary.deferred).toBe(1);
    expect(await store.readJob(jobIdOf(jobDedupeKey({
      kind: 'fact_conflict', scopeHash: KEY, lineageRootId: null, conflictId: CID, evidenceHash: H,
    })))).toBeNull();
    const cursor = await loadConflictScanCursor(dataDir);
    expect(cursor.active.after).toBeNull();
  });

  it('terminal done-only (job expired/deleted; conflict_resolved + done/completed & cancelled/cancelled) skips without repair; forged done not skipped', async () => {
    const cases = [
      { markerReason: 'functional_multiple_values', status: 'conflict_terminal', outcome: 'conflict_terminal' },
      { markerReason: 'conflict_resolved', status: 'done', outcome: 'completed' },
      { markerReason: 'conflict_resolved', status: 'cancelled', outcome: 'cancelled' },
    ];
    for (const c of cases) {
      const dataDir = await tempDir();
      const now = 600_000;
      const store = new ReconcileJobStore({ dataDir, now: () => now });
      await store.init();
      const jobId = jobIdOf(jobDedupeKey({
        kind: 'fact_conflict', scopeHash: KEY, lineageRootId: null, conflictId: CID, evidenceHash: H,
      }));
      const marker = buildFactConflictMarker({
        conflictId: CID, keyHash: KEY, jobId, sideIds: SIDES,
        state: 'conflict_terminal', reason: c.markerReason, createdAt: now, updatedAt: now,
      });
      await store.writeConflict({ ...marker, now });
      await writeFile(join(dataDir, 'reconcile', 'done', `rj_${jobId}.json`), JSON.stringify({
        version: 1, kind: 'reconcile_job_done', jobId,
        dedupeKey: jobDedupeKey({
          kind: 'fact_conflict', scopeHash: KEY, lineageRootId: null, conflictId: CID, evidenceHash: H,
        }),
        kindOfJob: 'fact_conflict', status: c.status, outcome: c.outcome,
        evidenceHash: H, result: { outcome: c.outcome, reason: 'done' },
        reopenCondition: 'evidence_changed', finishedAt: now, createdAt: now, updatedAt: now,
        expiresAt: now + 1000,
      }), { mode: 0o600 });
      const summary = await runFactConflictScanPhase({
        store, dataDir, session, callIpc: async () => activeResp(activeItem(KEY, CID, H)),
        now: () => now, deadlineAt: now + 5000, archiveBackpressure: false,
      });
      expect(summary).toMatchObject({ created: 0, items: 1 });
      expect((await loadPendingMarkerRepair(dataDir, now)).entries).toHaveLength(0);
    }
    // forged done (wrong dedupeKey) must not be terminal satisfied -> repair cap consumed / repair job created
    const dataDir = await tempDir();
    const now = 610_000;
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const jobId = jobIdOf(jobDedupeKey({
      kind: 'fact_conflict', scopeHash: KEY, lineageRootId: null, conflictId: CID, evidenceHash: H,
    }));
    const marker = buildFactConflictMarker({
      conflictId: CID, keyHash: KEY, jobId, sideIds: SIDES,
      state: 'conflict_terminal', reason: 'conflict_resolved', createdAt: now, updatedAt: now,
    });
    await store.writeConflict({ ...marker, now });
    await writeFile(join(dataDir, 'reconcile', 'done', `rj_${jobId}.json`), JSON.stringify({
      version: 1, kind: 'reconcile_job_done', jobId, dedupeKey: 'd'.repeat(64),
      kindOfJob: 'fact_conflict', status: 'done', outcome: 'completed',
      evidenceHash: H, finishedAt: now, createdAt: now, updatedAt: now, expiresAt: now + 1000,
    }), { mode: 0o600 });
    const summary = await runFactConflictScanPhase({
      store, dataDir, session, callIpc: async () => activeResp(activeItem(KEY, CID, H)),
      now: () => now, deadlineAt: now + 5000, archiveBackpressure: false,
    });
    expect(summary.created).toBe(1);
    expect((await loadPendingMarkerRepair(dataDir, now)).entries).toHaveLength(1);
  });
});

describe('C2.3 review full predicateobjectHashes/tombstone + writer maximal prefix', () => {
  it('same conflictId/sideIds but changed objectHashes does not refute historical H (full=true); tombstone deletedAt jobId=null false, binding true', async () => {
    const marker = buildFactConflictMarker({
      conflictId: CID, keyHash: KEY, jobId: 'rj_' + 'a'.repeat(32), sideIds: SIDES,
      createdAt: 1, updatedAt: 1,
    });
    const oldObjects = [factIndexObjectHash('UTC'), factIndexObjectHash('CET')].sort();
    const newObjects = [factIndexObjectHash('UTC'), factIndexObjectHash('PST')].sort();
    const oldH = factConflictEvidenceHash({ keyHash: KEY, conflictId: CID, sideIds: SIDES, objectHashes: oldObjects });
    const newH = factConflictEvidenceHash({ keyHash: KEY, conflictId: CID, sideIds: SIDES, objectHashes: newObjects });
    const markerOld = { ...marker };
    const job = {
      jobId: markerOld.jobId, kind: 'fact_conflict', conflictId: CID, scopeHash: KEY,
      evidenceHash: oldH, status: 'conflict_terminal',
    };
    const group = {
      keyHash: KEY, conflictId: CID, sideIds: SIDES, sideCount: 2, cardinality: 'functional',
      objectHashes: newObjects, evidenceHash: newH,
    };
    expect(await isFactConflictMarkerFull(markerOld, {
      actualUserId: 'user', activeGroupFor: async () => group, jobs: [job],
    })).toBe(true);

    const tombMarker = buildFactConflictMarker({
      conflictId: CID, keyHash: KEY, jobId: null, sideIds: SIDES, createdAt: 1, updatedAt: 1,
    });
    const node = (id, object) => ({
      id, type: 'fact', namespace: 'default', deletedAt: 123,
      content: { subject: 'team', predicate: 'timezone', object }, metadata: {},
    });
    const nodes = { [SIDES[0]]: node(SIDES[0], 'UTC'), [SIDES[1]]: node(SIDES[1], 'CET') };
    expect(await isFactConflictMarkerFull(tombMarker, {
      actualUserId: 'user', readNode: async (id) => nodes[id],
    })).toBe(false);
    expect(await isFactConflictMarkerFull(tombMarker, {
      actualUserId: 'user', readNode: async (id) => nodes[id],
      jobs: [{ ...job, jobId: 'rj_' + 'b'.repeat(32), evidenceHash: H }],
    })).toBe(true);

    // Production readNode returns CURRENT objects (UTC/PST) while job/marker carry historical
    // oldH (UTC/CET); active group current H must not refute legitimate oldH.
    const evolvedNodes = {
      [SIDES[0]]: { id: SIDES[0], type: 'fact', namespace: 'default', content: { subject: 'team', predicate: 'timezone', object: 'UTC' }, metadata: {} },
      [SIDES[1]]: { id: SIDES[1], type: 'fact', namespace: 'default', content: { subject: 'team', predicate: 'timezone', object: 'PST' }, metadata: {} },
    };
    const forgedOldJob = {
      jobId: markerOld.jobId, kind: 'fact_conflict', conflictId: CID, scopeHash: KEY,
      evidenceHash: oldH, status: 'conflict_terminal',
    };
    // Current readable objects prove a different H: arbitrary old H is rejected unless an
    // explicit verifiable historical evidence proof is supplied.
    expect(await isFactConflictMarkerFull(markerOld, {
      actualUserId: 'user', readNode: async (id) => evolvedNodes[id],
      activeGroupFor: async () => group, jobs: [forgedOldJob],
    })).toBe(false);
    expect(await isFactConflictMarkerFull(markerOld, {
      actualUserId: 'user', readNode: async (id) => evolvedNodes[id],
      activeGroupFor: async () => group, historicalEvidenceHash: oldH, jobs: [forgedOldJob],
    })).toBe(true);
    expect(await isFactConflictMarkerFull(markerOld, {
      actualUserId: 'user', readNode: async (id) => evolvedNodes[id],
      activeGroupFor: async () => group, historicalEvidenceHash: oldH,
      jobs: [{ ...forgedOldJob, evidenceHash: 'f'.repeat(64) }],
    })).toBe(false);
    const groupOld = {
      keyHash: KEY, conflictId: CID, sideIds: SIDES, sideCount: 2, cardinality: 'functional',
      objectHashes: oldObjects, evidenceHash: oldH,
    };
    const oldNodes = {
      [SIDES[0]]: { id: SIDES[0], type: 'fact', namespace: 'default', content: { subject: 'team', predicate: 'timezone', object: 'UTC' }, metadata: {} },
      [SIDES[1]]: { id: SIDES[1], type: 'fact', namespace: 'default', content: { subject: 'team', predicate: 'timezone', object: 'CET' }, metadata: {} },
    };
    for (const g of [groupOld, group]) {
      expect(await isFactConflictMarkerFull(markerOld, {
        actualUserId: 'user', readNode: async (id) => evolvedNodes[id],
        activeGroupFor: async () => g, jobs: [{ ...forgedOldJob, evidenceHash: 'f'.repeat(64) }],
      })).toBe(false);
    }
    expect(await isFactConflictMarkerFull(markerOld, {
      actualUserId: 'user', readNode: async (id) => oldNodes[id],
      activeGroupFor: async () => groupOld, jobs: [forgedOldJob],
    })).toBe(true);

    // Normal untruncated readable full sides: recomputed historical H must match job/done H.
    const readable = (id, object) => ({
      id, type: 'fact', namespace: 'default',
      content: { subject: 'team', predicate: 'timezone', object }, metadata: {},
    });
    const goodNodes = { [SIDES[0]]: readable(SIDES[0], 'UTC'), [SIDES[1]]: readable(SIDES[1], 'CET') };
    const histH = factConflictEvidenceHash({ keyHash: KEY, conflictId: CID, sideIds: SIDES, objectHashes: oldObjects });
    const readableMarker = buildFactConflictMarker({
      conflictId: CID, keyHash: KEY, jobId: 'rj_' + 'c'.repeat(32), sideIds: SIDES, createdAt: 1, updatedAt: 1,
    });
    const forgedJob = {
      jobId: readableMarker.jobId, kind: 'fact_conflict', conflictId: CID, scopeHash: KEY,
      evidenceHash: 'f'.repeat(64), status: 'conflict_terminal',
    };
    expect(await isFactConflictMarkerFull(readableMarker, {
      actualUserId: 'user', readNode: async (id) => goodNodes[id], jobs: [forgedJob],
    })).toBe(false);
    expect(await isFactConflictMarkerFull(readableMarker, {
      actualUserId: 'user', readNode: async (id) => goodNodes[id],
      jobs: [{ ...forgedJob, evidenceHash: histH }],
    })).toBe(true);
  });

  it('compact sideProof MAC path accepts 64x128B maximal prefix without full list and rejects forged proof', async () => {
    const dataDir = await tempDir();
    const now = 720_000;
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const sideIds = Array.from({ length: 64 }, (_, i) => `A${String(i).padStart(2, '0')}_${'z'.repeat(124)}`).sort();
    expect(sideIds[0].length).toBe(128);
    const keyHash = factConflictKeyHash('default', 'team', 'compact64');
    const cid = factConflictIdFor(keyHash, sideIds);
    const created = await store.createOrGetJob({ kind: 'fact_conflict', scopeHash: keyHash, conflictId: cid, evidenceHash: H });
    const lease = await store.leaseJob({ jobId: created.job.jobId, owner: 'c', ownerToken: 'o', pid: process.pid, processStartTime: Math.floor(Date.now() - process.uptime() * 1000), now });
    const marker = buildFactConflictMarker({ conflictId: cid, keyHash, jobId: created.job.jobId, sideIds, createdAt: now, updatedAt: now });
    expect(marker.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(sideIds), 'utf8')).toBeGreaterThan(8192);
    const nextSideId = sideIds[marker.sideIds.length];
    const { createHmac } = await import('node:crypto');
    const proofKey = 'e'.repeat(64);
    const canonicalJsonLocal = (await import('../../packages/mcp/src/reconcile-safe-lock.mjs')).canonicalJson;
    const sha256Local = (await import('../../packages/mcp/src/reconcile-safe-lock.mjs')).sha256Hex;
    const proofPayload = {
      v: 1, keyHash, conflictId: cid, sideCount: 64, prefixSideIdsHash: marker.sideIdsHash,
      nextSideId, fullSideIdsHash: sha256Local(canonicalJsonLocal(sideIds)),
    };
    const mac = createHmac('sha256', proofKey).update(canonicalJsonLocal(proofPayload), 'utf8').digest('hex');
    const resolver = {
      version: 1, action: 'mark_conflict_terminal', markerState: 'terminal', conflictId: cid, keyHash,
      sideIds: marker.sideIds, sideIdsHash: marker.sideIdsHash, sideCount: marker.sideCount,
      truncated: true, cardinality: 'functional', decisionHash: 'e'.repeat(64),
      sideProof: { ...proofPayload, mac },
    };
    const leaseRef = { jobId: created.job.jobId, ownerToken: 'o', fencingToken: lease.fencingToken };
    await expect(store.writeConflictResolverMarker({
      resolver: { ...resolver, sideProof: { ...resolver.sideProof, mac: '0'.repeat(64) } },
      jobId: created.job.jobId, lease: leaseRef, sideProofKey: proofKey,
      action: 'mark_conflict_terminal', markerState: 'terminal', now,
    })).rejects.toMatchObject({ code: 'validation_error' });
    await expect(store.writeConflictResolverMarker({
      resolver: { ...resolver, sideProofKey: proofKey }, jobId: created.job.jobId, lease: leaseRef,
      action: 'mark_conflict_terminal', markerState: 'terminal', now,
    })).rejects.toMatchObject({ code: 'validation_error' });
    const ok = await store.writeConflictResolverMarker({
      resolver, jobId: created.job.jobId, lease: leaseRef, sideProofKey: proofKey,
      action: 'mark_conflict_terminal', markerState: 'terminal', now,
    });
    expect(ok.changed).toBe(true);
    expect(await readConflictMarker(dataDir, cid)).toMatchObject({ conflictId: cid, sideCount: 64, truncated: true });
  });

  it('strict resolver writer rejects short truncated prefixes for 17/33/64 long IDs and accepts real builder max prefix', async () => {
    for (const total of [17, 33, 64]) {
      const dataDir = await tempDir();
      const now = 700_000;
      const store = new ReconcileJobStore({ dataDir, now: () => now });
      await store.init();
      const sideIds = Array.from({ length: total }, (_, i) => `SIDE_${String(i).padStart(3, '0')}_${'x'.repeat(72)}`);
      const keyHash = factConflictKeyHash('default', 'team', `p${total}`);
      const cid = factConflictIdFor(keyHash, sideIds);
      const created = await store.createOrGetJob({
        kind: 'fact_conflict', scopeHash: keyHash, conflictId: cid, evidenceHash: H,
      });
      const lease = await store.leaseJob({
        jobId: created.job.jobId, owner: 'c', ownerToken: 'o', pid: process.pid,
        processStartTime: Math.floor(Date.now() - process.uptime() * 1000), now,
      });
      const marker = buildFactConflictMarker({
        conflictId: cid, keyHash, jobId: created.job.jobId, sideIds,
        createdAt: now, updatedAt: now,
      });
      expect(marker.truncated).toBe(true);
      expect(marker.sideIds.length).toBeGreaterThan(2);
      const sortedSideIds = [...sideIds].sort();
      const resolver = {
        version: 1, action: 'mark_conflict_terminal', markerState: 'terminal',
        conflictId: cid, keyHash, sideIds: marker.sideIds, sideIdsHash: marker.sideIdsHash,
        sideCount: marker.sideCount, truncated: marker.truncated, cardinality: 'functional',
        decisionHash: 'e'.repeat(64),
        nextSideId: sortedSideIds[marker.sideIds.length],
        fullSideIds: sortedSideIds,
      };
      const leaseRef = { jobId: created.job.jobId, ownerToken: 'o', fencingToken: lease.fencingToken };
      const good = await store.writeConflictResolverMarker({
        resolver, jobId: created.job.jobId, lease: leaseRef, action: 'mark_conflict_terminal',
        markerState: 'terminal', now,
      });
      expect(good.changed).toBe(true);
      // Reset marker then try short prefix.
      await unlink(join(dataDir, 'reconcile', 'conflicts', `${cid}.json`)).catch(() => undefined);
      const short = {
        ...resolver, sideIds: marker.sideIds.slice(0, 2), nextSideId: sortedSideIds[2],
        fullSideIds: sortedSideIds,
      };
      short.sideIdsHash = factConflictSideIdsHash(short.sideIds);
      await expect(store.writeConflictResolverMarker({
        resolver: short, jobId: created.job.jobId, lease: leaseRef,
        action: 'mark_conflict_terminal', markerState: 'terminal', now: now + 1,
      })).rejects.toMatchObject({ code: 'validation_error' });
      expect(await readConflictMarker(dataDir, cid)).toBeNull();
    }
    // Mixed length: 1x5B + 18x24B prefix + 1x128B omitted -> C2.2 builder prefix 19 accepted.
    const dataDir = await tempDir();
    const now = 710_000;
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const mixed = [
      'AAAAA',
      ...Array.from({ length: 18 }, (_, i) => `B${String(i).padStart(23, '0')}`),
      `C${'z'.repeat(127)}`,
    ].sort();
    const mk = factConflictKeyHash('default', 'team', 'mixed');
    const mcid = factConflictIdFor(mk, mixed);
    const created = await store.createOrGetJob({
      kind: 'fact_conflict', scopeHash: mk, conflictId: mcid, evidenceHash: H,
    });
    const lease = await store.leaseJob({
      jobId: created.job.jobId, owner: 'c', ownerToken: 'o', pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000), now,
    });
    const marker = buildFactConflictMarker({
      conflictId: mcid, keyHash: mk, jobId: created.job.jobId, sideIds: mixed,
      createdAt: now, updatedAt: now,
    });
    expect(marker).toMatchObject({ sideCount: 20, truncated: true });
    expect(marker.sideIds).toHaveLength(19);
    const resolver = {
      version: 1, action: 'mark_conflict_terminal', markerState: 'terminal',
      conflictId: mcid, keyHash: mk, sideIds: marker.sideIds, sideIdsHash: marker.sideIdsHash,
      sideCount: marker.sideCount, truncated: true, cardinality: 'functional',
      decisionHash: 'e'.repeat(64), nextSideId: mixed[marker.sideIds.length],
      fullSideIds: mixed,
    };
    const written = await store.writeConflictResolverMarker({
      resolver, jobId: created.job.jobId,
      lease: { jobId: created.job.jobId, ownerToken: 'o', fencingToken: lease.fencingToken },
      action: 'mark_conflict_terminal', markerState: 'terminal', now,
    });
    expect(written.changed).toBe(true);
    expect(await readConflictMarker(dataDir, mcid)).toMatchObject({ sideCount: 20, truncated: true });
    expect((await readConflictMarker(dataDir, mcid)).sideIds).toHaveLength(19);
    const badDir = await tempDir();
    const bstore = new ReconcileJobStore({ dataDir: badDir, now: () => now });
    await bstore.init();
    const badSides = [
      ...Array.from({ length: 18 }, (_, i) => `B${String(i).padStart(23, '0')}`),
      'CAAAA', `D${'z'.repeat(127)}`,
    ].sort();
    const bkey = factConflictKeyHash('default', 'team', 'mixedbad');
    const bcid = factConflictIdFor(bkey, badSides);
    const bcreated = await bstore.createOrGetJob({ kind: 'fact_conflict', scopeHash: bkey, conflictId: bcid, evidenceHash: H });
    const blelease = await bstore.leaseJob({ jobId: bcreated.job.jobId, owner: 'c', ownerToken: 'o', pid: process.pid, processStartTime: Math.floor(Date.now() - process.uptime() * 1000), now });
    const bmarker = buildFactConflictMarker({ conflictId: bcid, keyHash: bkey, jobId: bcreated.job.jobId, sideIds: badSides, createdAt: now, updatedAt: now });
    expect(bmarker.sideIds).toHaveLength(19);
    const bshort = {
      version: 1, action: 'mark_conflict_terminal', markerState: 'terminal',
      conflictId: bcid, keyHash: bkey, sideIds: bmarker.sideIds.slice(0, 18),
      sideIdsHash: factConflictSideIdsHash(bmarker.sideIds.slice(0, 18)),
      sideCount: 20, truncated: true, cardinality: 'functional', decisionHash: 'e'.repeat(64),
      nextSideId: badSides[18], fullSideIds: badSides,
    };
    await expect(bstore.writeConflictResolverMarker({
      resolver: bshort, jobId: bcreated.job.jobId,
      lease: { jobId: bcreated.job.jobId, ownerToken: 'o', fencingToken: blelease.fencingToken },
      action: 'mark_conflict_terminal', markerState: 'terminal', now,
    })).rejects.toMatchObject({ code: 'validation_error' });
    expect(await readConflictMarker(badDir, bcid)).toBeNull();
    await expect(bstore.writeConflictResolverMarker({
      resolver: { ...bshort, nextSideId: undefined, fullSideIds: undefined }, jobId: bcreated.job.jobId,
      lease: { jobId: bcreated.job.jobId, ownerToken: 'o', fencingToken: blelease.fencingToken },
      action: 'mark_conflict_terminal', markerState: 'terminal', now,
    })).rejects.toMatchObject({ code: 'validation_error' });
    // Forged non-successor proof: declare 128B last ID as next while fullSideIds says actual short CAAAA.
    await expect(bstore.writeConflictResolverMarker({
      resolver: { ...bshort, nextSideId: badSides[19], fullSideIds: badSides }, jobId: bcreated.job.jobId,
      lease: { jobId: bcreated.job.jobId, ownerToken: 'o', fencingToken: blelease.fencingToken },
      action: 'mark_conflict_terminal', markerState: 'terminal', now,
    })).rejects.toMatchObject({ code: 'validation_error' });
    // Forged fullSideIds: prefix matches builder max but tail changes canonical conflictId.
    const forgedTail = `E${'q'.repeat(127)}`;
    const forgedFull = [...bmarker.sideIds, forgedTail].sort();
    const forgedResolver = {
      ...bshort,
      sideIds: bmarker.sideIds,
      sideIdsHash: bmarker.sideIdsHash,
      fullSideIds: forgedFull,
      nextSideId: forgedTail,
    };
    await expect(bstore.writeConflictResolverMarker({
      resolver: forgedResolver, jobId: bcreated.job.jobId,
      lease: { jobId: bcreated.job.jobId, ownerToken: 'o', fencingToken: blelease.fencingToken },
      action: 'mark_conflict_terminal', markerState: 'terminal', now,
    })).rejects.toMatchObject({ code: 'validation_error' });
  });
});
