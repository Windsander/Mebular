// C2.3 planner core unit tests: BoundedPlannerQueue, shared relation contract,
// ModelCallAdmission, PlannerCircuit, MemoryReconcilePlanner fallback/gate contract.

import { describe, it, expect } from '@jest/globals';
import {
  BoundedPlannerQueue,
  ModelCallAdmission,
  PlannerCircuit,
  RECONCILE_EVIDENCE_KINDS,
  RECONCILE_FALLBACK_REASONS,
  RECONCILE_INPUT_RELATIONS,
  RECONCILE_OUTPUT_RELATIONS,
  RECONCILE_RATIONALE_CODES,
  canonicalJson,
  normalizeReconcilePlanInput,
  validateReconcilePlanInput,
  validateReconcilePlanOutput,
  computeReconcileInputDigest,
  heuristicReconcilePlan,
  mapPlannerAdvisory,
} from '../../packages/memory-runtime/src/planner/index.ts';
import { InterventionPlannerQueue } from '../../packages/memory-runtime/src/sidecar/intervention-queue.ts';
import {
  MemoryReconcilePlanner,
  validatePlannerGatePayload,
  validatePlannerPlanPayload,
  mapWireErrorToFallbackReason,
} from '../../packages/mcp/src/reconcile-planner.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const label = (n) => `eq_${String(n).repeat(32).slice(0, 32)}`;

function input(overrides = {}) {
  return {
    version: 1,
    relation: 'same_subject_predicate_conflict',
    cardinality: 'functional',
    sideCount: 2,
    sides: [
      { role: 'left', objectLabel: label(1), validFromBucket: 'unknown', provenanceClass: 'user', lifecycle: 'active' },
      { role: 'right', objectLabel: label(2), validFromBucket: 'd1_7d', provenanceClass: 'agent', lifecycle: 'active' },
    ],
    evidenceKind: 'fact_conflict',
    ...overrides,
  };
}

describe('C2.3 BoundedPlannerQueue', () => {
  it('reconcile lane 1/2/reject-new: third pending rejected overflow without dropping waiters', async () => {
    const queue = new BoundedPlannerQueue({
      lane: 'reconcile', concurrency: 1, maxQueue: 2, priority: 'low', overflow: 'reject-new',
    });
    const gate = Promise.withResolvers();
    const first = queue.enqueue(async () => { await gate.promise; return 1; });
    const second = queue.enqueue(async () => 2);
    const third = queue.enqueue(async () => 3);
    const fourth = queue.enqueue(async () => 4);
    await expect(fourth).resolves.toEqual({ status: 'overflow' });
    expect(queue.metrics()).toMatchObject({
      lane: 'reconcile', queued: 2, running: 1, overflowPolicy: 'reject-new', overflow: 1,
    });
    gate.resolve();
    await expect(first).resolves.toEqual({ status: 'completed', value: 1 });
    await expect(second).resolves.toEqual({ status: 'completed', value: 2 });
    await expect(third).resolves.toEqual({ status: 'completed', value: 3 });
    expect(queue.metrics()).toMatchObject({ queued: 0, running: 0, completed: 3, overflow: 1 });
    expect(typeof queue.metrics().avgMs).toBe('number');
    expect(typeof queue.metrics().p95Ms).toBe('number');
  });

  it('formulas: timeoutMs/deadlineAt互推, enqueuedAt only no timer, reserveMs startBy, startBy timeout', async () => {
    const queue = new BoundedPlannerQueue({
      lane: 'test', concurrency: 1, maxQueue: 2, priority: 'normal', overflow: 'drop-oldest', now: () => 1000,
    });
    let seenDeadline = null;
    const onlyEnqueued = queue.enqueue(async (ctx) => { seenDeadline = ctx.deadlineAt; return 1; }, { enqueuedAt: 1000 });
    expect(seenDeadline).toBe(Number.POSITIVE_INFINITY);
    await expect(onlyEnqueued).resolves.toEqual({ status: 'completed', value: 1 });

    const gate = Promise.withResolvers();
    const running = queue.enqueue(async () => { await gate.promise; }, { timeoutMs: 10_000 });
    let started = false;
    const expired = queue.enqueue(async () => { started = true; }, { deadlineAt: 1000, reserveMs: 0 });
    // startBy = deadlineAt => immediate timeout when dequeued/timer.
    await sleep(5);
    expect(started).toBe(false);
    const res = await Promise.race([expired, sleep(50).then(() => 'pending')]);
    expect(res).toEqual({ status: 'timeout' });
    gate.resolve();
    await running;
    expect(queue.metrics().timeout).toBe(1);
  });

  it('running timeout aborts signal, caller settles timeout immediately, slot held until task settle, late result ignored', async () => {
    const queue = new BoundedPlannerQueue({
      lane: 'reconcile', concurrency: 1, maxQueue: 1, priority: 'low', overflow: 'reject-new', now: () => 5000,
    });
    const gate = Promise.withResolvers();
    let aborted = null;
    const task = queue.enqueue(async (ctx) => {
      ctx.signal.addEventListener('abort', () => { aborted = ctx.signal.reason; });
      await gate.promise;
      return 'late';
    }, { timeoutMs: 20 });
    await expect(task).resolves.toEqual({ status: 'timeout' });
    expect(aborted).toBe('timeout');
    expect(queue.metrics()).toMatchObject({ timeout: 1, running: 1, completed: 0 });
    // New task cannot run while old underlying promise is unsettled.
    let ranSecond = false;
    const second = queue.enqueue(async () => { ranSecond = true; return 2; }, { timeoutMs: 500 });
    await sleep(10);
    expect(ranSecond).toBe(false);
    expect(queue.metrics().queued).toBe(1);
    gate.resolve();
    await expect(second).resolves.toEqual({ status: 'completed', value: 2 });
    expect(ranSecond).toBe(true);
    expect(queue.metrics()).toMatchObject({ timeout: 1, completed: 1, lateIgnored: 1, running: 0 });
  });

  it('cancelPending / abortRunning / external AbortSignal / late rejection swallowed', async () => {
    const queue = new BoundedPlannerQueue({
      lane: 'test', concurrency: 1, maxQueue: 4, priority: 'normal', overflow: 'reject-new',
    });
    const gate = Promise.withResolvers();
    const running = queue.enqueue(async (_ctx) => {
      await gate.promise;
      throw new Error('late failure');
    }, { timeoutMs: 5000 });
    const pendingA = queue.enqueue(async () => 'a', { timeoutMs: 5000 });
    const pendingB = queue.enqueue(async () => 'b', { timeoutMs: 5000 });
    await sleep(5);
    expect(queue.cancelPending()).toBe(2);
    await expect(pendingA).resolves.toEqual({ status: 'cancelled' });
    await expect(pendingB).resolves.toEqual({ status: 'cancelled' });
    expect(queue.abortRunning('stop')).toBe(1);
    await expect(running).resolves.toEqual({ status: 'cancelled' });
    gate.resolve();
    await sleep(10);
    expect(queue.metrics()).toMatchObject({ cancelled: 3, running: 0 });
    // External abort while queued
    const hold = queue.enqueue(async () => { await Promise.resolve(); }, { timeoutMs: 5000 });
    const controller = new AbortController();
    const ext = queue.enqueue(async () => 'never', { timeoutMs: 5000, signal: controller.signal });
    controller.abort('caller');
    await expect(ext).resolves.toEqual({ status: 'cancelled' });
    await hold;
  });

  it('InterventionPlannerQueue adapter keeps legacy shape/drop-oldest/late completed mapping', async () => {
    const queue = new InterventionPlannerQueue({ concurrency: 1, maxQueue: 1 });
    const gate = Promise.withResolvers();
    const first = queue.enqueue(async () => { await gate.promise; return 1; }, { deadlineAt: Date.now() + 20 });
    const second = queue.enqueue(async () => 2, { deadlineAt: Date.now() + 500 });
    const third = queue.enqueue(async () => 3, { deadlineAt: Date.now() + 500 });
    await expect(first).resolves.toEqual({ status: 'timeout' });
    expect(queue.metrics()).toMatchObject({ timeout: 1, running: 1 });
    gate.resolve();
    await sleep(5);
    expect(queue.metrics()).toMatchObject({ running: 0, completed: 2, overflow: 1 });
    await expect(second).resolves.toEqual({ status: 'overflow' });
    await expect(third).resolves.toEqual({ status: 'completed', value: 3 });
  });
});

describe('C2.3 shared reconcile relation contract', () => {
  it('constants closed sets: no authority/outbox evidence kinds; canonical validation/defaults/sorting/roles', () => {
    expect(RECONCILE_EVIDENCE_KINDS).toEqual([
      'fact_conflict', 'same_subject_predicate_conflict', 'duplicate_triple', 'ambiguous_write_key',
    ]);
    expect(RECONCILE_INPUT_RELATIONS).toEqual([
      'same_subject_predicate_conflict', 'duplicate_triple', 'ambiguous_write_key',
    ]);
    expect(RECONCILE_OUTPUT_RELATIONS).toEqual(['contradictory', 'coexist', 'duplicate', 'insufficient_evidence']);
    expect(RECONCILE_RATIONALE_CODES).toEqual([
      'dup_same_hash', 'functional_multi', 'multi_allowed', 'ambig_authority', 'insufficient', 'model_unspecified',
    ]);
    expect(RECONCILE_FALLBACK_REASONS).toContain('gate_changed');
    expect(RECONCILE_FALLBACK_REASONS).toContain('worker_fence_failed');

    const normalized = normalizeReconcilePlanInput({
      version: 1,
      relation: 'same_subject_predicate_conflict',
      cardinality: 'functional',
      sideCount: 3,
      sides: [
        { role: 'right', objectLabel: label(2) },
        { role: 'left', objectLabel: label(1), validFromBucket: 'lt_1d', provenanceClass: 'agent', lifecycle: 'active' },
        { role: 'right', objectLabel: label(3) },
      ],
      evidenceKind: 'fact_conflict',
    });
    expect(normalized.sides).toHaveLength(3);
    expect(normalized.sides.every((side) => side.lifecycle === 'active')).toBe(true);
    expect(normalized.sides.map((s) => s.objectLabel)).toEqual([label(1), label(2), label(3)]);
    expect(computeReconcileInputDigest(normalized)).toMatch(/^[0-9a-f]{64}$/);
    expect(canonicalJson(normalized).length).toBeLessThan(4096);
  });

  it('rejects unknown/forbidden fields, bad enums/labels/sideCount/maxInputSides/bytes', () => {
    expect(validateReconcilePlanInput(input({ sides: input().sides, extra: 1 })).ok).toBe(false);
    expect(validateReconcilePlanInput(input({ sides: [{ role: 'left', objectLabel: label(1), subject: 'x' }, input().sides[1]] })).ok).toBe(false);
    expect(validateReconcilePlanInput(input({ evidenceKind: 'idempotency_unknown' })).ok).toBe(false);
    expect(validateReconcilePlanInput(input({ sideCount: 3 })).ok).toBe(false);
    expect(validateReconcilePlanInput(input({ sides: [{ role: 'left', objectLabel: 'sha256:abc' }, input().sides[1]] })).ok).toBe(false);
    expect(validateReconcilePlanInput({
      ...input(),
      sides: Array.from({ length: 17 }, (_, i) => ({ role: 'left', objectLabel: label(i + 1) })),
      sideCount: 17,
    }, { maxInputSides: 16 }).ok).toBe(false);
    expect(validateReconcilePlanInput({
      ...input(),
      sides: Array.from({ length: 3 }, (_, i) => ({ role: 'left', objectLabel: label(i + 1) })),
      sideCount: 3,
    }, { maxInputSides: 2 }).ok).toBe(false);
  });

  it('output closed validation, heuristic truth table, advisory mapping', () => {
    expect(validateReconcilePlanOutput({ version: 1, relation: 'coexist', confidence: 'low', rationaleCode: 'multi_allowed' }).ok).toBe(true);
    expect(validateReconcilePlanOutput({ version: 1, relation: 'coexist', confidence: 'low', rationaleCode: 'multi_allowed', free: 'x' }).ok).toBe(false);
    expect(validateReconcilePlanOutput({ version: 1, relation: 'coexist', confidence: 'low', rationaleCode: 'whatever' }).ok).toBe(false);
    const dup = heuristicReconcilePlan(normalizeReconcilePlanInput(input({
      relation: 'duplicate_triple',
      sides: [
        { role: 'left', objectLabel: label(5) },
        { role: 'right', objectLabel: label(5) },
      ],
    })));
    expect(dup).toEqual({ version: 1, relation: 'duplicate', confidence: 'medium', rationaleCode: 'dup_same_hash' });
    const conflict = heuristicReconcilePlan(normalizeReconcilePlanInput(input()));
    expect(conflict).toEqual({ version: 1, relation: 'contradictory', confidence: 'medium', rationaleCode: 'functional_multi' });
    const multi = heuristicReconcilePlan(normalizeReconcilePlanInput(input({ cardinality: 'multi' })));
    expect(multi.relation).toBe('coexist');
    const ambig = heuristicReconcilePlan(normalizeReconcilePlanInput(input({ relation: 'ambiguous_write_key' })));
    expect(ambig).toMatchObject({ relation: 'insufficient_evidence', rationaleCode: 'ambig_authority' });
    expect(mapPlannerAdvisory({ version: 1, relation: 'contradictory', confidence: 'high', rationaleCode: 'functional_multi' })).toBe('contradictory');
    expect(mapPlannerAdvisory({ version: 1, relation: 'insufficient_evidence', confidence: 'low', rationaleCode: 'insufficient' })).toBeNull();
  });

  it('gate payloads: gate ≤1024 caps and plan payload strict validation', () => {
    const now = Date.now();
    const gate = {
      v: 1, requestId: 'req_1', deadlineAt: now + 100, tickStartAt: now, remainingTickBudgetMs: 1000,
      timeoutMs: 100, ownerToken: 'o'.repeat(64), epoch: 1, workerSession: 's'.repeat(64),
      workerPid: 1234, workerStartTime: 0, workerTokenHash: 'a'.repeat(64),
      fence: { ownerToken: 'o'.repeat(64), epoch: 1 },
    };
    expect(() => validatePlannerGatePayload(gate, { now: () => now })).not.toThrow();
    expect(() => validatePlannerGatePayload({ ...gate, extra: 1 }, { now: () => now })).toThrow();
    expect(() => validatePlannerGatePayload({ ...gate, requestId: 'x'.repeat(65) }, { now: () => now })).toThrow();
    const plan = {
      v: 1, requestId: 'req_1', jobIdHash: 'b'.repeat(64), attemptKeyHash: 'c'.repeat(64),
      expectedGateFingerprint: 'd'.repeat(64), timeoutMs: 200, deadlineAt: now + 200,
      input: input(), ownerToken: 'o', epoch: 1, workerSession: 's', workerPid: 1,
      workerStartTime: 0, workerTokenHash: 'a'.repeat(64), fence: { ownerToken: 'o', epoch: 1 },
    };
    expect(() => validatePlannerPlanPayload(plan, { now: () => now })).not.toThrow();
    expect(() => validatePlannerPlanPayload({ ...plan, model: 'evil' }, { now: () => now })).toThrow();
    expect(mapWireErrorToFallbackReason('model_not_configured')).toBe('model_unavailable');
    expect(mapWireErrorToFallbackReason('payload_too_large')).toBe('invalid_input');
    expect(mapWireErrorToFallbackReason('planner_unavailable')).toBe('model_unavailable');
  });
});

describe('C2.3 MemoryReconcilePlanner gate/heuristic/model advisory', () => {
  it('gate off returns fallback gate_off calls=0 with no queue/model I/O', async () => {
    let invoked = 0;
    const planner = new MemoryReconcilePlanner({ invokePlan: async () => { invoked += 1; return { ok: true }; } });
    const out = await planner.plan(input(), {
      deadlineAt: Date.now() + 500,
      attemptKeyHash: 'a'.repeat(64),
      gateSnapshot: { gate: 'off', source: 'none', sourcePresent: false, configFingerprint: null, timeoutMs: 750, maxInputSides: 16 },
    });
    expect(out).toMatchObject({ status: 'fallback', gate: 'off', reason: 'gate_off', calls: 0, source: 'none' });
    expect(invoked).toBe(0);
    expect(planner.getQueueMetrics().queued).toBe(0);
  });

  it('heuristic pure local rules calls=1; model uses injected broker and validates strict output', async () => {
    const planner = new MemoryReconcilePlanner({
      invokePlan: async () => ({
        ok: true,
        plan: { version: 1, relation: 'contradictory', confidence: 'high', rationaleCode: 'functional_multi' },
        meta: { sourceClass: 'local', latencyMs: 4 },
      }),
    });
    const h = await planner.plan(input(), {
      deadlineAt: Date.now() + 500,
      attemptKeyHash: 'b'.repeat(64),
      gateSnapshot: { gate: 'heuristic', source: 'heuristic', sourcePresent: true, configFingerprint: null, timeoutMs: 750, maxInputSides: 16 },
    });
    expect(h).toMatchObject({ status: 'completed', gate: 'heuristic', calls: 1, source: 'heuristic' });
    expect(h.output).toMatchObject({ relation: 'contradictory', rationaleCode: 'functional_multi' });

    const m = await planner.plan(input(), {
      deadlineAt: Date.now() + 500,
      attemptKeyHash: 'c'.repeat(64),
      gateSnapshot: { gate: 'model', source: 'local', sourcePresent: true, configFingerprint: 'e'.repeat(64), timeoutMs: 750, maxInputSides: 16 },
    });
    expect(m).toMatchObject({ status: 'completed', gate: 'model', calls: 1, source: 'local' });

    const bad = new MemoryReconcilePlanner({
      invokePlan: async () => ({ ok: true, plan: { version: 1, relation: 'bogus', confidence: 'low', rationaleCode: 'insufficient' } }),
    });
    const badOut = await bad.plan(input(), {
      deadlineAt: Date.now() + 500,
      attemptKeyHash: 'd'.repeat(64),
      gateSnapshot: { gate: 'model', source: 'api', sourcePresent: true, configFingerprint: 'f'.repeat(64), timeoutMs: 750, maxInputSides: 16 },
    });
    expect(badOut).toMatchObject({ status: 'fallback', reason: 'invalid_output', calls: 1 });
    expect(bad.getQueueMetrics().invalidOutput).toBeGreaterThanOrEqual(1);
  });
});

describe('C2.3 ModelCallAdmission + PlannerCircuit isolation', () => {
  it('existing concurrency preserved; reconcile exclusive and preempted by high/normal with bounded waiters', async () => {
    const admission = new ModelCallAdmission({ abortSettleGraceMs: 50 });
    const a = await admission.acquireExisting({ kind: 'extraction', priority: 'normal', deadlineAt: Date.now() + 1000 });
    const b = await admission.acquireExisting({ kind: 'summary', priority: 'normal', deadlineAt: Date.now() + 1000 });
    expect(a.ok && b.ok).toBe(true);
    expect(admission.snapshot().existingActive).toBe(2);
    // reconcile busy_priority while existing active
    const blocked = admission.tryAcquireReconcile({
      deadlineAt: Date.now() + 500, configFingerprint: 'a'.repeat(64), generation: 1,
    });
    expect(blocked).toEqual({ ok: false, reason: 'planner_busy_priority' });
    if (a.ok) a.lease.release();
    if (b.ok) b.lease.release();
    // grant reconcile
    const rec = admission.tryAcquireReconcile({
      deadlineAt: Date.now() + 500, configFingerprint: 'a'.repeat(64), generation: 1,
    });
    expect(rec.ok).toBe(true);
    const second = admission.tryAcquireReconcile({
      deadlineAt: Date.now() + 500, configFingerprint: 'a'.repeat(64), generation: 1,
    });
    expect(second).toEqual({ ok: false, reason: 'planner_busy' });
    // high arrives -> preempts reconcile and waits for true settle
    const waiterPromise = admission.acquireExisting({
      kind: 'intervention', priority: 'high', deadlineAt: Date.now() + 1000,
    });
    expect(rec.ok && rec.lease.signal.aborted).toBe(true);
    expect(rec.ok && rec.lease.signal.reason).toBe('priority_preempt');
    expect(admission.snapshot()).toMatchObject({ existingWaiting: 1, reconcileActive: true });
    if (rec.ok) rec.lease.release();
    const waiter = await waiterPromise;
    expect(waiter.ok).toBe(true);
    if (waiter.ok) waiter.lease.release();
    expect(admission.snapshot()).toMatchObject({
      existingActive: 0, existingWaiting: 0, reconcileActive: false, reconcileProviderInFlight: false,
    });
  });

  it('waiter overflow at 32, deadline cleanup, prefetch try-only mutual exclusion, stuck fail-fast + settle recovery', async () => {
    const admission = new ModelCallAdmission({ abortSettleGraceMs: 30 });
    const rec = admission.tryAcquireReconcile({
      deadlineAt: Date.now() + 5000, configFingerprint: 'a'.repeat(64), generation: 1,
    });
    expect(rec.ok).toBe(true);
    const waiters = [];
    for (let i = 0; i < 32; i += 1) {
      waiters.push(admission.acquireExisting({
        kind: 'extraction', priority: 'normal', deadlineAt: Date.now() + 200,
      }));
    }
    const overflow = await admission.acquireExisting({
      kind: 'extraction', priority: 'normal', deadlineAt: Date.now() + 200,
    });
    expect(overflow).toEqual({ ok: false, reason: 'overflow' });
    // Wait for grace -> stuck; all waiters fail-fast unavailable (before their deadline maybe).
    await sleep(60);
    expect(admission.snapshot().plannerProviderStuck).toBe(true);
    const results = await Promise.all(waiters);
    expect(results.every((r) => r.ok === false)).toBe(true);
    const failFast = await admission.acquireExisting({
      kind: 'extraction', priority: 'normal', deadlineAt: Date.now() + 500,
    });
    expect(failFast).toEqual({ ok: false, reason: 'unavailable' });
    const bg = admission.tryAcquireBackground({ kind: 'prefetch', deadlineAt: Date.now() + 500 });
    expect(bg).toEqual({ ok: false, reason: 'unavailable' });
    // provider settles -> stuck clears, existing works again
    if (rec.ok) rec.lease.release();
    expect(admission.snapshot().plannerProviderStuck).toBe(false);
    const after = await admission.acquireExisting({
      kind: 'extraction', priority: 'normal', deadlineAt: Date.now() + 500,
    });
    expect(after.ok).toBe(true);
    if (after.ok) after.lease.release();
    // prefetch active blocks reconcile, reconcile active makes prefetch busy
    const pref = admission.tryAcquireBackground({ kind: 'prefetch', deadlineAt: Date.now() + 500 });
    expect(pref.ok).toBe(true);
    const busy = admission.tryAcquireReconcile({
      deadlineAt: Date.now() + 500, configFingerprint: 'a'.repeat(64), generation: 1,
    });
    expect(busy).toEqual({ ok: false, reason: 'planner_busy_priority' });
    if (pref.ok) pref.lease.release();
    const rec2 = admission.tryAcquireReconcile({
      deadlineAt: Date.now() + 500, configFingerprint: 'a'.repeat(64), generation: 1,
    });
    expect(rec2.ok).toBe(true);
    const bgBusy = admission.tryAcquireBackground({ kind: 'prefetch', deadlineAt: Date.now() + 500 });
    expect(bgBusy).toEqual({ ok: false, reason: 'busy' });
    if (rec2.ok) rec2.lease.release();
  });

  it('intervention queue state transitions stay non-negative and atomic', () => {
    const admission = new ModelCallAdmission();
    admission.noteInterventionEnqueued();
    admission.noteInterventionEnqueued();
    admission.noteInterventionDroppedOrCanceled();
    expect(admission.snapshot()).toMatchObject({ interventionQueued: 1, interventionRunning: 0 });
    admission.noteInterventionDequeuedStarted();
    expect(admission.snapshot()).toMatchObject({ interventionQueued: 0, interventionRunning: 1 });
    admission.noteInterventionDroppedOrCanceled();
    admission.noteInterventionFinished();
    admission.noteInterventionFinished();
    admission.noteInterventionFinished();
    expect(admission.snapshot()).toMatchObject({ interventionQueued: 0, interventionRunning: 0 });
    // intervention active blocks reconcile
    admission.noteInterventionEnqueued();
    const blocked = admission.tryAcquireReconcile({
      deadlineAt: Date.now() + 500, configFingerprint: 'a'.repeat(64), generation: 1,
    });
    expect(blocked).toEqual({ ok: false, reason: 'planner_busy_priority' });
  });

  it('PlannerCircuit threshold/window/cooldown/half-open/reset snapshot', () => {
    let now = 1000;
    const circuit = new PlannerCircuit({ now: () => now });
    expect(circuit.isOpen()).toBe(false);
    for (let i = 0; i < 4; i += 1) circuit.recordFailure('model_timeout');
    expect(circuit.isOpen()).toBe(false);
    expect(circuit.snapshot().failuresInWindow).toBe(4);
    circuit.recordSuccess();
    expect(circuit.snapshot().consecutiveFailures).toBe(0);
    for (let i = 0; i < 5; i += 1) circuit.recordFailure('model_timeout');
    expect(circuit.isOpen()).toBe(true);
    expect(circuit.peekCircuitOpen()).toBe(true);
    expect(circuit.snapshot()).toMatchObject({ state: 'open', consecutiveFailures: 5, lastFailureCode: 'model_timeout' });
    now += 30_001;
    expect(circuit.isOpen()).toBe(false);
    expect(circuit.snapshot().lastResetReason).toBeNull();
    expect(circuit.beginHalfOpen()).toBe(true);
    circuit.recordSuccess();
    expect(circuit.snapshot()).toMatchObject({ lastResetReason: 'half_open_success', state: 'closed' });
    circuit.reset('process_restart');
    expect(circuit.snapshot().lastResetReason).toBe('process_restart');
  });
});
