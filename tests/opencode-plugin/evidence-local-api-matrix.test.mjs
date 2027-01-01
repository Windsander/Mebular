// PR-4 local/API L01-L16 four-branch decision matrix: pure source selection,
// no external network/download/installer/inference calls, config.model.source
// stability, plugin controller decision isolation, planner queue untouched.
import { afterEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  B1_CAPABILITY_RELEASE_GATE,
  selectExtractionSource,
  sidecarDeclaresB1Contract,
  sidecarDeclaresExtractionSafeCompat,
} from '../../packages/opencode-plugin/extraction-mode.js';
import { createController } from '../../packages/opencode-plugin/index.js';
import { resolveEffectiveIntervention } from '../../packages/memory-runtime/src/sidecar/effective.ts';
import { defaultSidecarConfig, normalizeSidecarConfig } from '../../packages/memory-runtime/src/sidecar/config.ts';
import { InterventionPlannerQueue } from '../../packages/memory-runtime/src/sidecar/intervention-queue.ts';
import { EngineInstaller } from '../../packages/memory-runtime/src/sidecar/inference/engine-installer.ts';
import { ModelInstaller } from '../../packages/memory-runtime/src/sidecar/inference/model-installer.ts';
import { InferenceService } from '../../packages/memory-runtime/src/sidecar/inference/service.ts';

const NOW = 1_760_000_000_000;
const BASE = 'http://127.0.0.1:7331';
const cleanups = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()().catch(() => undefined);
});

function evidenceVersion() {
  return {
    capabilities: {
      ingest: true,
      recall: true,
      extractionContractVersions: ['b1'],
      evidenceSchemaVersion: 1,
      redactionPolicyVersions: ['b1-rules-1'],
      provenanceAuthorityVersion: 1,
      downstreamCapability: {
        provenanceAuthority: true,
        evidence: true,
        detailSpans: true,
      },
    },
  };
}

function safeCompatVersion() {
  return {
    capabilities: {
      ingest: true,
      recall: true,
      extractionSafeCompat: { noAutoSupersede: true, version: 1 },
    },
  };
}

function oldSidecarVersion() {
  return {
    capabilities: { ingest: true, recall: true, intervention: { configuredSource: 'heuristic' } },
  };
}

function branchFixture(name) {
  if (name === 'heuristic') {
    return {
      releaseGate: false, hostGenerate: true, sidecarVersion: evidenceVersion(),
      runtimeUnicodeVersion: '15.1.0', emergencyBrake: false,
    };
  }
  if (name === 'host_b1') {
    return {
      releaseGate: true, hostGenerate: true, sidecarVersion: evidenceVersion(),
      runtimeUnicodeVersion: '15.1.0', emergencyBrake: false,
    };
  }
  if (name === 'heuristic_safe_compat') {
    return {
      releaseGate: true, hostGenerate: true, sidecarVersion: safeCompatVersion(),
      runtimeUnicodeVersion: '15.1.0', emergencyBrake: false,
    };
  }
  if (name === 'awaiting_b1_sidecar') {
    return {
      releaseGate: true, hostGenerate: true, sidecarVersion: oldSidecarVersion(),
      runtimeUnicodeVersion: '15.1.0', emergencyBrake: false,
    };
  }
  throw new Error(`unknown branch ${name}`);
}

const BRANCHES = ['heuristic', 'host_b1', 'heuristic_safe_compat', 'awaiting_b1_sidecar'];

function projectSelection(selection) {
  return {
    selectedSource: selection.selectedSource,
    reason: selection.reason,
    canSendExtractingIngest: selection.canSendExtractingIngest,
    awaiting: selection.awaiting,
    b1Ready: selection.b1Ready,
    legacyDefaultHeuristic: selection.legacyDefaultHeuristic,
    hostB1Eligible: selection.hostB1Eligible,
  };
}

function lRows() {
  const evidenceVersionData = evidenceVersion();
  const safe = safeCompatVersion();
  const old = oldSidecarVersion();
  return [
    ['L01', { releaseGate: false, hostGenerate: true, sidecarVersion: evidenceVersionData, runtimeUnicodeVersion: '15.1.0', emergencyBrake: false },
      { selectedSource: 'heuristic', reason: 'release_gate_disabled', canSendExtractingIngest: true, awaiting: false, b1Ready: false, legacyDefaultHeuristic: true, hostB1Eligible: false }],
    ['L02', { releaseGate: true, hostGenerate: true, sidecarVersion: evidenceVersionData, runtimeUnicodeVersion: '15.1.0', emergencyBrake: false },
      { selectedSource: 'host_b1', reason: 'host_generate_and_sidecar_b1_contract', canSendExtractingIngest: true, awaiting: false, b1Ready: true, legacyDefaultHeuristic: false, hostB1Eligible: true }],
    ['L03', { releaseGate: true, hostGenerate: true, sidecarVersion: safe, runtimeUnicodeVersion: '15.1.0', emergencyBrake: false },
      { selectedSource: 'heuristic_safe_compat', reason: 'b1_contract_missing_safe_compat', canSendExtractingIngest: true, awaiting: false, b1Ready: false, legacyDefaultHeuristic: false, hostB1Eligible: false }],
    ['L04', { releaseGate: true, hostGenerate: false, sidecarVersion: evidenceVersionData, runtimeUnicodeVersion: '15.1.0', emergencyBrake: false },
      { selectedSource: 'awaiting_b1_sidecar', reason: 'host_generate_unavailable', canSendExtractingIngest: false, awaiting: true, b1Ready: true, legacyDefaultHeuristic: false, hostB1Eligible: false }],
    ['L05', { releaseGate: true, hostGenerate: false, sidecarVersion: safe, runtimeUnicodeVersion: '15.1.0', emergencyBrake: false },
      { selectedSource: 'heuristic_safe_compat', reason: 'host_generate_unavailable_safe_compat', canSendExtractingIngest: true, awaiting: false, b1Ready: false, legacyDefaultHeuristic: false, hostB1Eligible: false }],
    ['L06', { releaseGate: true, hostGenerate: true, sidecarVersion: old, runtimeUnicodeVersion: '15.1.0', emergencyBrake: false },
      { selectedSource: 'awaiting_b1_sidecar', reason: 'sidecar_b1_contract_missing', canSendExtractingIngest: false, awaiting: true, b1Ready: false, legacyDefaultHeuristic: false, hostB1Eligible: false }],
    ['L07', { releaseGate: true, hostGenerate: true, sidecarVersion: evidenceVersionData, runtimeUnicodeVersion: '17.0.0', emergencyBrake: false },
      { selectedSource: 'heuristic', reason: 'runtime_unicode_unsupported', canSendExtractingIngest: true, awaiting: false, b1Ready: false, legacyDefaultHeuristic: false, hostB1Eligible: false }],
    ['L08', { releaseGate: true, hostGenerate: true, sidecarVersion: old, runtimeUnicodeVersion: '17.0.0', emergencyBrake: false },
      { selectedSource: 'awaiting_b1_sidecar', reason: 'runtime_unicode_unsupported_sidecar_unsafe', canSendExtractingIngest: false, awaiting: true, b1Ready: false, legacyDefaultHeuristic: false, hostB1Eligible: false }],
    ['L09', { releaseGate: true, hostGenerate: true, sidecarVersion: safe, runtimeUnicodeVersion: '17.0.0', emergencyBrake: false },
      { selectedSource: 'heuristic', reason: 'runtime_unicode_unsupported', canSendExtractingIngest: true, awaiting: false, b1Ready: false, legacyDefaultHeuristic: false, hostB1Eligible: false }],
    ['L10', { releaseGate: true, hostGenerate: true, sidecarVersion: evidenceVersionData, runtimeUnicodeVersion: '15.1.0', emergencyBrake: true },
      { selectedSource: 'heuristic_safe_compat', reason: 'emergency_brake', canSendExtractingIngest: true, awaiting: false, b1Ready: false, legacyDefaultHeuristic: false, hostB1Eligible: false }],
    ['L11', { releaseGate: true, hostGenerate: true, sidecarVersion: safe, runtimeUnicodeVersion: '15.1.0', emergencyBrake: true },
      { selectedSource: 'heuristic_safe_compat', reason: 'emergency_brake', canSendExtractingIngest: true, awaiting: false, b1Ready: false, legacyDefaultHeuristic: false, hostB1Eligible: false }],
    ['L12', { releaseGate: true, hostGenerate: true, sidecarVersion: old, runtimeUnicodeVersion: '15.1.0', emergencyBrake: true },
      { selectedSource: 'awaiting_b1_sidecar', reason: 'emergency_brake_no_safe_sidecar', canSendExtractingIngest: false, awaiting: true, b1Ready: false, legacyDefaultHeuristic: false, hostB1Eligible: false }],
  ];
}

function installDirectSpies() {
  const counters = { installer: 0, inference: 0 };
  const originalFetch = globalThis.fetch;
  const originalEnv = process.env;
  const state = {
    fetch: 0,
    envApiKeyReads: 0,
    envReads: [],
    externalFetchUrls: [],
  };
  globalThis.fetch = async (...args) => {
    state.fetch += 1;
    state.externalFetchUrls.push(String(args[0]));
    throw new Error('unexpected global fetch in decision layer');
  };
  process.env = new Proxy(originalEnv, {
    get(target, property, receiver) {
      const name = String(property);
      state.envReads.push(name);
      if (/(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|MEBULAR)/i.test(name)) state.envApiKeyReads += 1;
      return Reflect.get(target, property, receiver);
    },
  });
  const restores = [];
  const wrap = (proto, methods, key) => {
    for (const method of methods) {
      const original = proto[method];
      if (typeof original !== 'function') continue;
      proto[method] = function patched(...args) {
        counters[key] += 1;
        return original.apply(this, args);
      };
      restores.push(() => { proto[method] = original; });
    }
  };
  wrap(EngineInstaller.prototype, ['ensureInstalled', 'download', 'downloadOnce', 'remove'], 'installer');
  wrap(ModelInstaller.prototype, ['install', 'download', 'verify'], 'installer');
  wrap(InferenceService.prototype, ['install', 'status', 'planReconcile', 'createGateway', 'listModels', 'getModelStatus'], 'inference');
  return {
    state,
    counters,
    restore() {
      globalThis.fetch = originalFetch;
      process.env = originalEnv;
      while (restores.length > 0) restores.pop()();
    },
  };
}

function makePluginFetch(routes = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/^\/memory-runtime\/v1/, '');
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), path, method, body, headers: init.headers ?? {} });
    const jsonResponse = (data, options = {}) => ({
      ok: options.ok ?? true,
      status: options.status ?? 200,
      headers: options.headers ?? {},
      async json() { return data; },
    });
    if (path === '/health') {
      return jsonResponse({ ok: true, apiVersion: 1, state: 'ready', ready: true, degraded: false, runtimeVersion: '0.3.9' });
    }
    if (path === '/version') {
      return jsonResponse({ ok: true, apiVersion: 1, data: routes.version ?? oldSidecarVersion() });
    }
    if (path === '/status') {
      const version = routes.version ?? oldSidecarVersion();
      return jsonResponse({
        ok: true,
        apiVersion: 1,
        data: {
          runtimeVersion: '0.3.9', mode: 'immersive', state: 'ready', degraded: false,
          capabilities: { ingest: true, recall: true, context: true, checkpoint: true, ...(version.capabilities ?? {}) },
        },
      });
    }
    if (path === '/ingest') {
      return jsonResponse({
        ok: true,
        data: {
          accepted: { chunks: body?.chunks?.length ?? 0, records: 0 },
          rawChunkIds: [],
          records: [],
          extraction: { id: 'ex_test', status: 'completed', extractor: body?.extractor ?? 'heuristic', records: [], warnings: [] },
          duplicate: false,
          warnings: [],
        },
      });
    }
    if (path === '/context') return jsonResponse({ ok: true, data: { blocks: [] } });
    return jsonResponse({ ok: false, error: { code: 'not_found' } }, { ok: false, status: 404 });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function makePluginCtx({ generateImpl } = {}) {
  const calls = { generate: [] };
  const ctx = {
    app: { version: '2.2.0' },
    options: {},
    session: {
      hook: async () => ({ dispose: async () => {} }),
      generate: generateImpl === false ? undefined : async (input) => {
        calls.generate.push(input);
        if (generateImpl) return generateImpl(input);
        return { text: '[]' };
      },
      context: async () => [],
      prompt: async () => { throw new Error('no prompt'); },
      synthetic: async () => { throw new Error('no synthetic'); },
      instructions: { entry: { put: async () => { throw new Error('no instructions'); } } },
    },
    event: {
      subscribe: async (subscribeOptions) => ({
        async *[Symbol.asyncIterator]() {
          while (!subscribeOptions?.signal?.aborted) {
            await new Promise((resolve) => {
              const timer = setTimeout(resolve, 5);
              timer.unref?.();
              subscribeOptions?.signal?.addEventListener?.('abort', () => {
                clearTimeout(timer);
                resolve();
              }, { once: true });
            });
          }
          yield undefined;
        },
      }),
    },
    tool: {
      transform: async (callback) => {
        callback({ add: () => {}, namespace: () => {} });
        return { dispose: async () => {} };
      },
    },
  };
  return { ctx, calls };
}

async function makeBranchController(branch) {
  const homeDir = await mkdtemp(join(tmpdir(), 'pr4-local-api-'));
  const version = branch === 'host_b1' || branch === 'heuristic'
    ? evidenceVersion()
    : branch === 'heuristic_safe_compat'
      ? safeCompatVersion()
      : oldSidecarVersion();
  const fetchImpl = makePluginFetch({ version });
  const { ctx, calls } = makePluginCtx();
  const controller = createController({
    ctx,
    fetchImpl,
    env: {},
    homeDir,
    config: { runtimeUrl: BASE },
    b1ReleaseGate: branch !== 'heuristic',
    runtimeUnicodeVersion: '15.1.0',
  });
  cleanups.push(async () => {
    await controller.dispose().catch(() => undefined);
    await rm(homeDir, { recursive: true, force: true }).catch(() => undefined);
  });
  return { controller, fetchImpl, calls, ctx, homeDir };
}

function assertAllFetchesLocal(fetchImpl) {
  for (const call of fetchImpl.calls) {
    const parsed = new URL(call.url);
    expect(parsed.hostname).toBe('127.0.0.1');
    expect(parsed.port).toBe('7331');
  }
}

describe('PR-4 local/API L01-L12 four-branch matrix', () => {
  it('L01-L12 selectExtractionSource exact source/reason/canSend/awaiting/b1Ready/legacy/hostB1Eligible', () => {
    expect(B1_CAPABILITY_RELEASE_GATE).toBe(false);
    expect(sidecarDeclaresB1Contract(evidenceVersion())).toBe(true);
    expect(sidecarDeclaresExtractionSafeCompat(safeCompatVersion())).toBe(true);
    for (const [id, input, expected] of lRows()) {
      const selection = selectExtractionSource(input);
      expect({ id, ...projectSelection(selection) }).toEqual({ id, ...expected });
    }
  });
});

describe('PR-4 local/API L13-L16 zero network/download/installer/inference/config mutation/planner isolation', () => {
  it('L13 four branches + local/api config: no installer/download/global fetch/API-key env read', () => {
    const spies = installDirectSpies();
    try {
      for (const branch of BRANCHES) {
        const selection = selectExtractionSource(branchFixture(branch));
        expect(selection.selectedSource).toBeTruthy();
      }
      for (const source of ['local', 'api']) {
        const resolved = resolveEffectiveIntervention({ source, sourcePresent: true });
        expect(resolved).toMatchObject({ source, mode: 'model', planner: 'model' });
      }
    } finally {
      spies.restore();
    }
    expect(spies.state.fetch).toBe(0);
    expect(spies.state.externalFetchUrls).toEqual([]);
    expect(spies.state.envApiKeyReads).toBe(0);
    expect(spies.counters.installer).toBe(0);
    expect(spies.counters.inference).toBe(0);
  });

  it('L14 four branches + explicit model.source local/api: config unchanged, no auto-switch, effective output stable', () => {
    for (const source of ['local', 'api']) {
      const config = defaultSidecarConfig();
      config.model.source = source;
      config.model.sourcePresent = true;
      const normalized = normalizeSidecarConfig({ model: { source } });
      expect(normalized.model.source).toBe(source);
      expect(normalized.model.sourcePresent).toBe(true);
      const beforeConfig = JSON.stringify(config);
      const beforeEffective = resolveEffectiveIntervention({ source, sourcePresent: true });
      for (const branch of BRANCHES) {
        const input = branchFixture(branch);
        const beforeInput = JSON.stringify(input);
        const selection = selectExtractionSource(input);
        expect(selection.selectedSource).toBeTruthy();
        expect(JSON.stringify(input)).toBe(beforeInput);
        expect(config.model.source).toBe(source);
        expect(JSON.stringify(config)).toBe(beforeConfig);
        expect(resolveEffectiveIntervention({ source, sourcePresent: true })).toEqual(beforeEffective);
      }
      expect(beforeEffective).toMatchObject({ source, mode: 'model', planner: 'model', sourcePresent: true });
    }
  });

  it('L15 four branches + plugin controller decision: injected host generate only, zero external fetch/download/installer', async () => {
    const spies = installDirectSpies();
    try {
      for (const branch of BRANCHES) {
        const { controller, fetchImpl, calls, ctx } = await makeBranchController(branch);
        await controller.start();
        const status = controller.getStatus();
        const expected = selectExtractionSource(branchFixture(branch)).selectedSource;
        expect({ branch, selectedSource: status.selectedSource }).toEqual({ branch, selectedSource: expected });
        const callsBeforeDecision = fetchImpl.calls.length;
        const selection = controller.getExtractionSelection();
        expect(selection.selectedSource).toBe(expected);
        controller.getStatus();
        expect(fetchImpl.calls.length).toBe(callsBeforeDecision);
        assertAllFetchesLocal(fetchImpl);
        expect(fetchImpl.calls.filter((call) => call.path === '/ingest')).toHaveLength(0);
        expect(calls.generate).toHaveLength(0);
        expect(typeof ctx.session.generate).toBe('function');
      }
    } finally {
      spies.restore();
    }
    expect(spies.state.fetch).toBe(0);
    expect(spies.state.externalFetchUrls).toEqual([]);
    expect(spies.counters.installer).toBe(0);
    expect(spies.counters.inference).toBe(0);
  });

  it('L16 four branches + planner/inference available: zero planner/inference calls, plannerQueue unchanged, no decision-layer writes', async () => {
    const spies = installDirectSpies();
    const plannerQueue = new InterventionPlannerQueue({ now: () => NOW });
    const beforeMetrics = plannerQueue.metrics();
    const beforeMetricsJson = JSON.stringify(beforeMetrics);
    let plannerEnqueues = 0;
    const originalEnqueue = InterventionPlannerQueue.prototype.enqueue;
    InterventionPlannerQueue.prototype.enqueue = function patched(...args) {
      plannerEnqueues += 1;
      return originalEnqueue.apply(this, args);
    };
    try {
      for (const branch of BRANCHES) {
        const input = branchFixture(branch);
        const selection = selectExtractionSource(input);
        expect(selection.selectedSource).toBeTruthy();
        expect(plannerQueue.metrics()).toEqual(beforeMetrics);
      }
      expect(resolveEffectiveIntervention({ source: 'local', sourcePresent: true })).toMatchObject({ planner: 'model' });
      expect(resolveEffectiveIntervention({ source: 'api', sourcePresent: true })).toMatchObject({ planner: 'model' });
      for (const branch of BRANCHES) {
        const { controller, fetchImpl, homeDir } = await makeBranchController(branch);
        await controller.start();
        controller.getStatus();
        const filesBefore = (await readdir(homeDir, { recursive: true })).map(String).sort();
        const spoolBefore = JSON.stringify(controller.getStatus().spool);
        controller.getExtractionSelection();
        controller.getStatus();
        const filesAfter = (await readdir(homeDir, { recursive: true })).map(String).sort();
        const spoolAfter = JSON.stringify(controller.getStatus().spool);
        expect(filesAfter).toEqual(filesBefore);
        expect(spoolAfter).toBe(spoolBefore);
        assertAllFetchesLocal(fetchImpl);
      }
    } finally {
      InterventionPlannerQueue.prototype.enqueue = originalEnqueue;
      plannerQueue.dispose();
      spies.restore();
    }
    expect(plannerEnqueues).toBe(0);
    expect(JSON.stringify(plannerQueue.metrics())).toBe(beforeMetricsJson);
    expect(spies.state.fetch).toBe(0);
    expect(spies.counters.installer).toBe(0);
    expect(spies.counters.inference).toBe(0);
  });
});
