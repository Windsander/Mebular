// C2.3 sidecar planner routes, isolated gateway/circuit, local engine running-only,
// broker schema/caps and config schema/read helper tests.

import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SidecarServer } from '../../packages/memory-runtime/src/sidecar/server.ts';
import { defaultSidecarConfig } from '../../packages/memory-runtime/src/sidecar/config.ts';
import { createSidecarInferenceProvider } from '../../packages/memory-runtime/src/sidecar/inference-provider.ts';
import { ChatCompletionGateway } from '../../packages/memory-runtime/src/inference/gateway.ts';
import {
  getReconcilePlannerMeta,
  requestReconcilePlan,
} from '../../packages/mcp/src/reconcile-planner-broker.mjs';
import {
  CONFIG_SCHEMA_BY_PATH,
  EDITABLE_PATHS,
  WRITABLE_INTERNAL_PATHS,
} from '../../packages/mcp/src/config-schema.mjs';
import { readReconcilePlannerConfig } from '../../packages/mcp/src/memory-runtime-config.mjs';

const cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
});

const INPUT = {
  version: 1,
  relation: 'same_subject_predicate_conflict',
  cardinality: 'functional',
  sideCount: 2,
  sides: [
    { role: 'left', objectLabel: `eq_${'1'.repeat(32)}`, validFromBucket: 'unknown', provenanceClass: 'unknown', lifecycle: 'active' },
    { role: 'right', objectLabel: `eq_${'2'.repeat(32)}`, validFromBucket: 'unknown', provenanceClass: 'unknown', lifecycle: 'active' },
  ],
  evidenceKind: 'fact_conflict',
};

async function startPlannerServer(inference) {
  const config = defaultSidecarConfig();
  config.http.port = 0;
  const server = new SidecarServer({ config, hostToken: 'host-token', inference });
  await server.listen();
  cleanups.push(() => server.close());
  return server;
}

function fakeInference(overrides = {}) {
  return {
    getReconcilePlannerMeta: () => ({
      v: 1, gate: 'model', source: 'local', sourcePresent: true, configFingerprint: 'a'.repeat(64),
    }),
    planReconcile: async () => ({
      ok: true,
      plan: { version: 1, relation: 'contradictory', confidence: 'medium', rationaleCode: 'functional_multi' },
      meta: { sourceClass: 'local', latencyMs: 3 },
    }),
    getReconcilePlannerStatus: () => ({
      gate: 'model', source: 'local', sourcePresent: true,
      admission: {
        existingActive: 0, existingWaiting: 0, backgroundActive: 0, interventionQueued: 0,
        interventionRunning: 0, reconcileActive: false, reconcileProviderInFlight: false,
        plannerProviderStuck: false, maxWaiters: 32,
      },
      plannerCircuit: { state: 'closed' },
    }),
    ...overrides,
  };
}

describe('C2.3 sidecar planner routes', () => {
  it('GET meta host-token only, <=1024B, no path/key/url; POST plan strict schema/statuses/body caps', async () => {
    let captured = null;
    const server = await startPlannerServer(fakeInference({
      planReconcile: async (input, opts) => {
        captured = { input, opts };
        return {
          ok: true,
          plan: { version: 1, relation: 'contradictory', confidence: 'medium', rationaleCode: 'functional_multi' },
          meta: { sourceClass: 'api', latencyMs: 5 },
        };
      },
    }));
    const metaNoAuth = await fetch(`${server.url}/planner/reconcile/meta`);
    expect(metaNoAuth.status).toBe(401);
    const meta = await fetch(`${server.url}/planner/reconcile/meta`, { headers: { authorization: 'Bearer host-token' } });
    expect(meta.status).toBe(200);
    const metaText = await meta.text();
    expect(Buffer.byteLength(metaText, 'utf8')).toBeLessThanOrEqual(1024);
    const metaBody = JSON.parse(metaText);
    expect(metaBody.data).toEqual({
      v: 1, gate: 'model', source: 'local', sourcePresent: true, configFingerprint: 'a'.repeat(64),
    });
    expect(metaText).not.toContain('baseUrl');
    expect(metaText).not.toContain('keyRef');
    const metaPost = await fetch(`${server.url}/planner/reconcile/meta`, {
      method: 'POST', headers: { authorization: 'Bearer host-token' },
    });
    expect(metaPost.status).toBe(405);
    expect((await metaPost.json()).error.code).toBe('method_not_allowed');

    const now = Date.now();
    const body = {
      v: 1, requestId: 'req_1', deadlineAt: now + 500, timeoutMs: 300,
      expectedGateFingerprint: 'a'.repeat(64), input: INPUT,
    };
    const okRes = await fetch(`${server.url}/planner/reconcile`, {
      method: 'POST',
      headers: { authorization: 'Bearer host-token', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(okRes.status).toBe(200);
    const okBody = await okRes.json();
    expect(okBody).toMatchObject({
      ok: true, apiVersion: 1,
      data: {
        plan: { version: 1, relation: 'contradictory', confidence: 'medium', rationaleCode: 'functional_multi' },
        meta: { sourceClass: 'api', latencyMs: 5 },
      },
    });
    expect(captured.input).toMatchObject({ version: 1, relation: 'same_subject_predicate_conflict' });
    expect(captured.opts.expectedGateFingerprint).toBe('a'.repeat(64));

    const badField = await fetch(`${server.url}/planner/reconcile`, {
      method: 'POST',
      headers: { authorization: 'Bearer host-token', 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, model: 'override' }),
    });
    expect(badField.status).toBe(400);
    expect((await badField.json()).error.code).toBe('planner_input_invalid');

    const badInput = await fetch(`${server.url}/planner/reconcile`, {
      method: 'POST',
      headers: { authorization: 'Bearer host-token', 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, input: { ...INPUT, sides: [{ role: 'left', objectLabel: 'sha256:x' }] } }),
    });
    expect(badInput.status).toBe(400);
    const tooLarge = await fetch(`${server.url}/planner/reconcile`, {
      method: 'POST',
      headers: { authorization: 'Bearer host-token', 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, pad: 'x'.repeat(12_300) }),
    });
    expect(tooLarge.status).toBe(413);
    expect((await tooLarge.json()).error.code).toBe('payload_too_large');
    const gateChanged = await fetch(`${server.url}/planner/reconcile`, {
      method: 'POST',
      headers: { authorization: 'Bearer host-token', 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, expectedGateFingerprint: 'b'.repeat(64) }),
    });
    expect(gateChanged.status).toBe(409);
    expect((await gateChanged.json()).error.code).toBe('planner_gate_changed');
    const getPlan = await fetch(`${server.url}/planner/reconcile`, { headers: { authorization: 'Bearer host-token' } });
    expect(getPlan.status).toBe(405);
    // Host-token required for POST plan; no other planner/reconcile/outbox/admin routes are exposed.
    const noAuthPlan = await fetch(`${server.url}/planner/reconcile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(noAuthPlan.status).toBe(401);
    for (const path of [
      'planner/reconcile/other',
      'planner/reconcile/meta/extra',
      'planner/reconcile/mutation',
      'outbox',
      'reconcile',
      'reintent',
      'retire',
      'facts/resolve',
      'admin/api/overview',
      'mutation/planner',
    ]) {
      const response = await fetch(`${server.url}/${path}`, {
        headers: { authorization: 'Bearer host-token' },
      });
      expect(response.status).toBe(404);
      expect((await response.json()).error.code).toBe('not_found');
    }
  });

  it('POST timeout returns promptly planner_timeout while provider promise remains pending (slot not released early)', async () => {
    const gate = Promise.withResolvers();
    let pendingSettled = false;
    gate.promise.finally(() => { pendingSettled = true; });
    const server = await startPlannerServer(fakeInference({
      planReconcile: async (_input, _opts) => {
        await gate.promise;
        return { ok: true, plan: { version: 1, relation: 'coexist', confidence: 'low', rationaleCode: 'multi_allowed' }, meta: { sourceClass: 'local', latencyMs: 1 } };
      },
    }));
    const now = Date.now();
    const started = Date.now();
    const response = await fetch(`${server.url}/planner/reconcile`, {
      method: 'POST',
      headers: { authorization: 'Bearer host-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        v: 1, requestId: 'req_timeout', deadlineAt: now + 80, timeoutMs: 80,
        expectedGateFingerprint: 'a'.repeat(64), input: INPUT,
      }),
    });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe('planner_timeout');
    expect(pendingSettled).toBe(false);
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pendingSettled).toBe(true);
  });
});

describe('C2.3 isolated gateway + provider/local engine', () => {
  it('ChatCompletionGateway accounting:none, peekCircuitOpen pure, call maxRetries0/signal', async () => {
    let calls = 0;
    const shared = new ChatCompletionGateway({
      baseUrl: 'http://127.0.0.1:9999/v1', model: 'm',
      fetch: async () => { calls += 1; return { ok: false, status: 500, headers: { get: () => null }, text: async () => '' }; },
      sleep: async () => undefined, retryDelayMs: 0,
    });
    for (let i = 0; i < 5; i += 1) await shared.completeJson({ messages: [] }, undefined, { maxRetries: 0 }).catch(() => undefined);
    expect(calls).toBe(5);
    expect(shared.peekCircuitOpen()).toBe(true);
    const before = { ...shared.peekCircuitState() };
    expect(shared.peekCircuitOpen()).toBe(before.open);
    expect(shared.peekCircuitState()).toEqual(before);

    let isolatedCalls = 0;
    const isolated = new ChatCompletionGateway({
      baseUrl: 'http://127.0.0.1:9999/v1', model: 'm', accounting: 'none',
      fetch: async () => { isolatedCalls += 1; return { ok: false, status: 500, headers: { get: () => null }, text: async () => '' }; },
      sleep: async () => undefined, retryDelayMs: 0,
    });
    for (let i = 0; i < 5; i += 1) await isolated.completeJson({ messages: [] }, undefined, { maxRetries: 0 }).catch(() => undefined);
    expect(isolatedCalls).toBe(5);
    expect(isolated.peekCircuitOpen()).toBe(false);
    expect(isolated.peekCircuitState()).toMatchObject({ open: false, failuresInWindow: 0 });
  });

  it('provider planReconcileRelation API uses isolated gateway accounting:none/maxRetries0, prompt has labels only, circuit isolated', async () => {
    const gwOptions = [];
    const requests = [];
    const settings = {
      source: 'api', sourcePresent: true,
      local: { pack: null, path: null, threads: 4, enginePath: null },
      api: { baseUrl: 'http://127.0.0.1:9999/v1', model: 'm', keyRef: 'env:C23_TEST_KEY', allowRemote: true, timeoutMs: 1000 },
    };
    process.env.C23_TEST_KEY = 'secret';
    const provider = createSidecarInferenceProvider(settings, {
      homeDir: tmpdir(), env: process.env,
      createGateway: (opts) => {
        gwOptions.push(opts);
        return {
          isCircuitOpen: () => false,
          peekCircuitOpen: () => false,
          completeJson: async (req, fallback, callOpts) => {
            requests.push({ req, callOpts });
            return {
              ok: true,
              data: { version: 1, relation: 'contradictory', confidence: 'medium', rationaleCode: 'functional_multi' },
              content: '', attempts: 1, latencyMs: 2, degraded: false,
            };
          },
        };
      },
    });
    const res = await provider.planReconcileRelation(INPUT, {
      deadlineAt: Date.now() + 400, timeoutMs: 300, signal: new AbortController().signal,
      configFingerprint: 'a'.repeat(64), generation: 1,
    });
    expect(res).toMatchObject({ ok: true, sourceClass: 'api' });
    expect(gwOptions[0]).toMatchObject({ accounting: 'none', maxRetries: 0 });
    expect(requests[0].callOpts).toMatchObject({ maxRetries: 0 });
    expect(requests[0].req.messages[1].content).toContain('<untrusted_data>');
    expect(requests[0].req.messages[1].content).toContain('eq_');
    expect(requests[0].req.messages[1].content).not.toContain('secret');
    expect(provider.getAdmission().snapshot()).toMatchObject({ reconcileActive: false });
  });

  it('provider local engine running-only (no lazy start); stopped -> engine_unavailable; running uses read-only connection', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'c23-local-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const modelPath = join(dir, 'model.gguf');
    await writeFile(modelPath, 'gguf');
    const settings = {
      source: 'local', sourcePresent: true,
      local: { pack: null, path: modelPath, threads: 4, enginePath: null },
      api: { baseUrl: null, model: null, keyRef: null, allowRemote: false, timeoutMs: 1000 },
    };
    let acquireCalled = 0;
    let connectionCalled = 0;
    let gwOptions = null;
    const stoppedProvider = createSidecarInferenceProvider(settings, {
      homeDir: dir, localEngine: {
        acquire: async () => { acquireCalled += 1; throw new Error('should not acquire'); },
        getStatus: () => ({ state: 'stopped' }),
        getRunningConnection: async () => { connectionCalled += 1; return null; },
      },
    });
    const stopped = await stoppedProvider.planReconcileRelation(INPUT, {
      deadlineAt: Date.now() + 400, timeoutMs: 300, signal: new AbortController().signal,
      configFingerprint: 'a'.repeat(64), generation: 1,
    });
    expect(stopped).toMatchObject({ ok: false, code: 'engine_unavailable' });
    expect(acquireCalled).toBe(0);
    expect(connectionCalled).toBe(0);

    const runningProvider = createSidecarInferenceProvider(settings, {
      homeDir: dir,
      localEngine: {
        acquire: async () => { acquireCalled += 1; throw new Error('must use read-only connection'); },
        getStatus: () => ({ state: 'running' }),
        getRunningConnection: async () => {
          connectionCalled += 1;
          return { baseUrl: 'http://127.0.0.1:12345/v1', apiKey: 'local-token', modelId: 'm' };
        },
      },
      createGateway: (opts) => {
        gwOptions = opts;
        return {
          isCircuitOpen: () => false,
          peekCircuitOpen: () => false,
          completeJson: async () => ({
            ok: true,
            data: { version: 1, relation: 'coexist', confidence: 'low', rationaleCode: 'multi_allowed' },
            content: '', attempts: 1, latencyMs: 1, degraded: false,
          }),
        };
      },
    });
    const running = await runningProvider.planReconcileRelation(INPUT, {
      deadlineAt: Date.now() + 400, timeoutMs: 300, signal: new AbortController().signal,
      configFingerprint: 'a'.repeat(64), generation: 1,
    });
    expect(running).toMatchObject({ ok: true, output: { relation: 'coexist' } });
    expect(acquireCalled).toBe(0);
    expect(connectionCalled).toBe(1);
    expect(gwOptions).toMatchObject({ accounting: 'none', maxRetries: 0 });
  });
});

describe('C2.3 planner broker + config schema', () => {
  it('broker bounded meta/plan: request/response caps, strict schema, 401/error mapping, no body leak', async () => {
    const calls = [];
    const okMeta = await getReconcilePlannerMeta({
      timeoutMs: 9999,
      callHostApi: async (path, opts) => {
        calls.push({ path, opts });
        return {
          available: true, ok: true, statusCode: 200,
          body: { ok: true, requestId: 'r', apiVersion: 1, data: { v: 1, gate: 'model', source: 'local', sourcePresent: true, configFingerprint: 'a'.repeat(64) } },
        };
      },
    });
    expect(okMeta.ok).toBe(true);
    expect(calls[0].path).toBe('planner/reconcile/meta');
    expect(calls[0].opts.timeoutMs).toBeLessThanOrEqual(150);
    expect(calls[0].opts.maxResponseBytes).toBe(2048);
    const tooLargeMeta = await getReconcilePlannerMeta({
      callHostApi: async () => ({ available: true, ok: false, tooLarge: true }),
    });
    expect(tooLargeMeta).toEqual({ ok: false, code: 'planner_response_too_large', retryable: false });
    const badMeta = await getReconcilePlannerMeta({
      callHostApi: async () => ({
        available: true, ok: true, statusCode: 200,
        body: { ok: true, requestId: 'r', apiVersion: 1, data: { v: 1, gate: 'model', source: 'local', sourcePresent: true, configFingerprint: 'a'.repeat(64), baseUrl: 'http://x' } },
      }),
    });
    expect(badMeta.ok).toBe(false);
    const unauthorized = await getReconcilePlannerMeta({
      callHostApi: async () => ({ available: true, ok: false, statusCode: 401, body: { ok: false, error: { code: 'invalid_token' } } }),
    });
    expect(unauthorized).toMatchObject({ ok: false, code: 'planner_sidecar_unavailable' });

    const now = Date.now();
    const planCalls = [];
    const okPlan = await requestReconcilePlan({
      deadlineAt: now + 500, timeoutMs: 300,
      body: { v: 1, requestId: 'r', deadlineAt: now + 500, timeoutMs: 300, expectedGateFingerprint: 'a'.repeat(64), input: INPUT },
      callHostApi: async (path, opts) => {
        planCalls.push({ path, opts });
        return {
          available: true, ok: true, statusCode: 200,
          body: {
            ok: true, requestId: 'r', apiVersion: 1,
            data: {
              plan: { version: 1, relation: 'contradictory', confidence: 'medium', rationaleCode: 'functional_multi' },
              meta: { sourceClass: 'local', latencyMs: 2 },
            },
          },
        };
      },
    });
    expect(okPlan.ok).toBe(true);
    expect(planCalls[0].path).toBe('planner/reconcile');
    expect(planCalls[0].opts.maxResponseBytes).toBe(4096);
    expect(planCalls[0].opts.timeoutMs).toBeLessThanOrEqual(5000);
    const badPlan = await requestReconcilePlan({
      body: { v: 1, input: INPUT }, deadlineAt: now + 500, timeoutMs: 300,
      callHostApi: async () => ({
        available: true, ok: true, statusCode: 200,
        body: { ok: true, requestId: 'r', apiVersion: 1, data: { plan: { version: 1, relation: 'bogus', confidence: 'low', rationaleCode: 'insufficient' }, meta: { sourceClass: 'local', latencyMs: 1 } } },
      }),
    });
    expect(badPlan).toMatchObject({ ok: false, code: 'planner_invalid_output' });
    const oversizedInput = await requestReconcilePlan({
      body: { v: 1, input: { ...INPUT, pad: 'x'.repeat(5000) } }, deadlineAt: now + 500, timeoutMs: 300,
      callHostApi: async () => { throw new Error('should not call'); },
    });
    expect(oversizedInput).toEqual({ ok: false, code: 'planner_input_invalid', retryable: false });
  });

  it('config schema internal/writable/no GUI, strict defaults, legacy warning + >750 diagnostic warning', () => {
    const timeoutEntry = CONFIG_SCHEMA_BY_PATH.get('memoryRuntime.reconcilePlanner.timeoutMs');
    const maxEntry = CONFIG_SCHEMA_BY_PATH.get('memoryRuntime.reconcilePlanner.maxInputSides');
    expect(timeoutEntry).toMatchObject({
      exposure: 'internal', writable: true, requiresRestart: false, kind: 'int', default: 750,
      spec: { min: 50, max: 2000 },
    });
    expect(maxEntry).toMatchObject({
      exposure: 'internal', writable: true, requiresRestart: false, kind: 'int', default: 16,
      spec: { min: 2, max: 16 },
    });
    expect(EDITABLE_PATHS).not.toContain('memoryRuntime.reconcilePlanner.timeoutMs');
    expect(EDITABLE_PATHS).not.toContain('memoryRuntime.reconcilePlanner.maxInputSides');
    expect(WRITABLE_INTERNAL_PATHS).toEqual(expect.arrayContaining([
      'memoryRuntime.reconcilePlanner.timeoutMs', 'memoryRuntime.reconcilePlanner.maxInputSides',
    ]));
    expect(timeoutEntry.ui).toBeUndefined();
    expect(maxEntry.ui).toBeUndefined();
    expect(readReconcilePlannerConfig({})).toEqual({ timeoutMs: 750, maxInputSides: 16, warnings: [] });
    const warnings = [];
    const parsed = readReconcilePlannerConfig({
      memoryRuntime: { reconcilePlanner: { enabled: true, mode: 'model', timeoutMs: 2000, maxInputSides: 8 } },
    }, { warnings });
    expect(parsed).toMatchObject({ timeoutMs: 2000, maxInputSides: 8 });
    expect(parsed.warnings).toEqual(expect.arrayContaining([
      'reconcile_planner_gate_ignored', 'reconcile_planner_timeout_above_tick_cap',
    ]));
    expect(CONFIG_SCHEMA_BY_PATH.has('memoryRuntime.reconcilePlanner.enabled')).toBe(false);
    expect(CONFIG_SCHEMA_BY_PATH.has('memoryRuntime.reconcilePlanner.mode')).toBe(false);
  });
});
