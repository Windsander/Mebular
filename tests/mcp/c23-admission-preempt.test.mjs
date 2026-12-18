// C2.3 independent review P1/P2 regressions:
// - P1-1 preempt aborts lease signal -> provider/gateway abort, late success discarded,
//   waiter fails unavailable after grace, stuck clears on true settle, slot held until settle.
// - P1-2 deadline/external abort without priority waiter arms the same stuck grace detection.
// - P2-1 model fallback source follows gateSnapshot/source (api/host), not hardcoded local.

import { describe, it, expect } from '@jest/globals';
import { tmpdir } from 'node:os';
import { createSidecarInferenceProvider } from '../../packages/memory-runtime/src/sidecar/inference-provider.ts';
import { ModelCallAdmission } from '../../packages/memory-runtime/src/planner/model-call-admission.ts';
import { MemoryReconcilePlanner } from '../../packages/mcp/src/reconcile-planner.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
const label = (n) => `eq_${String(n).repeat(32).slice(0, 32)}`;
const INPUT = {
  version: 1,
  relation: 'same_subject_predicate_conflict',
  cardinality: 'functional',
  sideCount: 2,
  sides: [
    { role: 'left', objectLabel: label(1), validFromBucket: 'unknown', provenanceClass: 'user', lifecycle: 'active' },
    { role: 'right', objectLabel: label(2), validFromBucket: 'unknown', provenanceClass: 'agent', lifecycle: 'active' },
  ],
  evidenceKind: 'fact_conflict',
};

function apiSettings() {
  return {
    source: 'api', sourcePresent: true,
    local: { pack: null, path: null, threads: 4, enginePath: null },
    api: { baseUrl: 'http://127.0.0.1:9999/v1', model: 'm', keyRef: 'env:C23_P1_KEY', allowRemote: true, timeoutMs: 1000 },
  };
}

function makeDeferredProvider() {
  process.env.C23_P1_KEY = 'secret';
  let resolveGateway = null;
  let gatewaySignal = null;
  let completeCalls = 0;
  const provider = createSidecarInferenceProvider(apiSettings(), {
    homeDir: tmpdir(),
    env: process.env,
    createGateway: () => ({
      isCircuitOpen: () => false,
      peekCircuitOpen: () => false,
      completeJson: async (_request, _fallback, opts) => {
        completeCalls += 1;
        gatewaySignal = opts?.signal;
        return await new Promise((resolve) => { resolveGateway = resolve; });
      },
    }),
  });
  return {
    provider,
    get signal() { return gatewaySignal; },
    get calls() { return completeCalls; },
    resolve: (data) => resolveGateway?.({
      ok: true, data, content: '', attempts: 1, latencyMs: 2, degraded: false,
    }),
  };
}

describe('C2.3 review P1-1 preempt abort / late result discard', () => {
  it('preempt aborts gateway via lease signal, waiter fails unavailable after grace, late ok discarded, stuck clears on settle', async () => {
    const deferred = makeDeferredProvider();
    const caller = new AbortController();
    const planPromise = deferred.provider.planReconcileRelation(INPUT, {
      deadlineAt: Date.now() + 5000,
      timeoutMs: 4000,
      signal: caller.signal,
      configFingerprint: 'a'.repeat(64),
      generation: 1,
    });
    await waitFor(() => deferred.signal !== null);
    const admission = deferred.provider.getAdmission();
    expect(admission.snapshot()).toMatchObject({
      reconcileActive: true, reconcileProviderInFlight: true, existingWaiting: 0, plannerProviderStuck: false,
    });
    const gatewaySignal = deferred.signal;
    expect(gatewaySignal.aborted).toBe(false);

    const existingPromise = admission.acquireExisting({
      kind: 'intervention', priority: 'high', deadlineAt: Date.now() + 3000,
    });
    // Preempt must propagate through admission lease -> provider combined signal -> gateway signal.
    expect(gatewaySignal.aborted).toBe(true);
    expect(admission.snapshot()).toMatchObject({
      existingWaiting: 1, plannerProviderStuck: false, reconcileActive: true,
    });
    const early = await Promise.race([
      existingPromise.then((result) => ({ settled: true, result })),
      sleep(50).then(() => ({ settled: false })),
    ]);
    expect(early.settled).toBe(false);

    // Grace (500ms) elapsed while deferred provider never settled -> stuck, waiter fail-fast unavailable.
    await sleep(600);
    expect(admission.snapshot()).toMatchObject({
      plannerProviderStuck: true, reconcileActive: true, reconcileProviderInFlight: true,
    });
    await expect(existingPromise).resolves.toEqual({ ok: false, reason: 'unavailable' });
    expect(admission.snapshot().existingWaiting).toBe(0);

    // Late success must be discarded (not ok, no circuit success/failure mutation).
    deferred.resolve({ version: 1, relation: 'coexist', confidence: 'low', rationaleCode: 'multi_allowed' });
    const late = await planPromise;
    expect(late).toMatchObject({ ok: false, code: 'planner_busy_priority' });
    expect(deferred.calls).toBe(1);
    expect(deferred.provider.getPlannerCircuit().snapshot()).toMatchObject({
      state: 'closed', consecutiveFailures: 0, failuresInWindow: 0, lastFailureCode: null,
    });
    expect(admission.snapshot()).toMatchObject({
      reconcileActive: false, reconcileProviderInFlight: false, plannerProviderStuck: false, existingWaiting: 0,
    });
    const after = await admission.acquireExisting({
      kind: 'extraction', priority: 'normal', deadlineAt: Date.now() + 500,
    });
    expect(after.ok).toBe(true);
    if (after.ok) after.lease.release();
  }, 10000);
});

describe('C2.3 review P1-2 deadline/external abort stuck detection without waiter', () => {
  it('admission deadline abort with no waiter arms grace -> plannerProviderStuck true, slot held, release clears', async () => {
    const admission = new ModelCallAdmission({ abortSettleGraceMs: 20 });
    const now = Date.now();
    const rec = admission.tryAcquireReconcile({
      deadlineAt: now + 30, configFingerprint: 'a'.repeat(64), generation: 1,
    });
    expect(rec.ok).toBe(true);
    await sleep(110);
    expect(rec.lease.signal.aborted).toBe(true);
    expect(rec.lease.abortedReason).toBe('deadline');
    expect(admission.snapshot()).toMatchObject({
      reconcileActive: true, reconcileProviderInFlight: true, plannerProviderStuck: true, existingWaiting: 0,
    });
    rec.lease.release();
    expect(admission.snapshot()).toMatchObject({
      reconcileActive: false, reconcileProviderInFlight: false, plannerProviderStuck: false,
    });
  });

  it('external abort with no waiter arms grace -> plannerProviderStuck true; slot held until release', async () => {
    const admission = new ModelCallAdmission({ abortSettleGraceMs: 20 });
    const controller = new AbortController();
    const rec = admission.tryAcquireReconcile({
      deadlineAt: Date.now() + 5000,
      signal: controller.signal,
      configFingerprint: 'a'.repeat(64),
      generation: 1,
    });
    expect(rec.ok).toBe(true);
    controller.abort('caller');
    expect(rec.lease.signal.aborted).toBe(true);
    expect(rec.lease.abortedReason).toBe('cancelled');
    await sleep(70);
    expect(admission.snapshot()).toMatchObject({
      reconcileActive: true, reconcileProviderInFlight: true, plannerProviderStuck: true,
    });
    rec.lease.release();
    expect(admission.snapshot()).toMatchObject({
      reconcileActive: false, plannerProviderStuck: false,
    });
  });

  it('provider deadline abort with never-settling late gateway -> stuck true, late result discarded deadline, release clears', async () => {
    process.env.C23_P1_KEY = 'secret';
    let resolveGateway = null;
    let gatewaySignal = null;
    const provider = createSidecarInferenceProvider(apiSettings(), {
      homeDir: tmpdir(),
      env: process.env,
      createGateway: () => ({
        isCircuitOpen: () => false,
        peekCircuitOpen: () => false,
        completeJson: async (_request, _fallback, opts) => {
          gatewaySignal = opts?.signal;
          return await new Promise((resolve) => { resolveGateway = resolve; });
        },
      }),
    });
    const planPromise = provider.planReconcileRelation(INPUT, {
      deadlineAt: Date.now() + 80,
      timeoutMs: 80,
      signal: new AbortController().signal,
      configFingerprint: 'a'.repeat(64),
      generation: 1,
    });
    await waitFor(() => gatewaySignal !== null);
    await sleep(80);
    expect(gatewaySignal.aborted).toBe(true);
    expect(provider.getAdmission().snapshot()).toMatchObject({
      reconcileActive: true, plannerProviderStuck: false,
    });
    await sleep(530);
    expect(provider.getAdmission().snapshot()).toMatchObject({
      reconcileActive: true, reconcileProviderInFlight: true, plannerProviderStuck: true,
    });
    resolveGateway({
      ok: true,
      data: { version: 1, relation: 'contradictory', confidence: 'high', rationaleCode: 'functional_multi' },
      content: '', attempts: 1, latencyMs: 2, degraded: false,
    });
    const late = await planPromise;
    expect(late).toMatchObject({ ok: false, code: 'deadline', retryable: true });
    expect(provider.getPlannerCircuit().snapshot()).toMatchObject({
      state: 'closed', consecutiveFailures: 0, failuresInWindow: 0, lastFailureCode: null,
    });
    expect(provider.getAdmission().snapshot()).toMatchObject({
      reconcileActive: false, reconcileProviderInFlight: false, plannerProviderStuck: false,
    });
  }, 10000);
});

describe('C2.3 review P2-1 planner fallback audit source', () => {
  it('model fallback uses gateSnapshot.source api/host instead of hardcoded local', async () => {
    const planner = new MemoryReconcilePlanner({
      invokePlan: async () => ({ ok: false, code: 'model_unavailable', retryable: true }),
    });
    const apiResult = await planner.plan(INPUT, {
      deadlineAt: Date.now() + 500,
      attemptKeyHash: 'a'.repeat(64),
      gateSnapshot: {
        gate: 'model', source: 'api', sourcePresent: true,
        configFingerprint: 'b'.repeat(64), timeoutMs: 750, maxInputSides: 16,
      },
    });
    expect(apiResult).toMatchObject({ status: 'fallback', reason: 'model_unavailable', source: 'api', calls: 1 });

    const hostPlanner = new MemoryReconcilePlanner({
      invokePlan: async () => ({ ok: false, code: 'host_plan_missing', retryable: false }),
    });
    const hostResult = await hostPlanner.plan(INPUT, {
      deadlineAt: Date.now() + 500,
      attemptKeyHash: 'c'.repeat(64),
      gateSnapshot: {
        gate: 'model', source: 'host', sourcePresent: true,
        configFingerprint: 'd'.repeat(64), timeoutMs: 750, maxInputSides: 16,
      },
    });
    expect(hostResult).toMatchObject({ status: 'fallback', reason: 'host_plan_missing', source: 'host', calls: 1 });

    const responsePlanner = new MemoryReconcilePlanner({
      invokePlan: async () => ({ ok: false, code: 'model_timeout', retryable: true, sourceClass: 'api' }),
    });
    const responseResult = await responsePlanner.plan(INPUT, {
      deadlineAt: Date.now() + 500,
      attemptKeyHash: 'e'.repeat(64),
      gateSnapshot: {
        gate: 'model', source: 'auto', sourcePresent: true,
        configFingerprint: 'f'.repeat(64), timeoutMs: 750, maxInputSides: 16,
      },
    });
    expect(responseResult).toMatchObject({ status: 'fallback', reason: 'model_timeout', source: 'api', calls: 1 });
  });
});
