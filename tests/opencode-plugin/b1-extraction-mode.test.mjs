import { afterEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  B1_CAPABILITY_RELEASE_GATE,
  EXTRACTION_MODE,
  legacyModelSourcePresence,
  selectExtractionSource,
  sidecarDeclaresB1Contract,
  sidecarDeclaresExtractionSafeCompat,
} from '../../packages/opencode-plugin/extraction-mode.js';
import {
  createController,
  resolvePluginConfig,
} from '../../packages/opencode-plugin/index.js';

const BASE = 'http://127.0.0.1:7331';
const temporaryDirectories = [];

afterEach(async () => {
  while (temporaryDirectories.length > 0) {
    await rm(temporaryDirectories.pop(), { recursive: true, force: true });
  }
});

async function tempDir(prefix = 'mebular-b1-mode-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(dir);
  return dir;
}

function jsonResponse(data, options = {}) {
  return {
    ok: options.ok ?? true,
    status: options.status ?? 200,
    headers: options.headers ?? {},
    async json() {
      return data;
    },
  };
}

const B1_VERSION_CAPABILITIES = {
  extractionContractVersions: ['b1'],
  evidenceSchemaVersion: 1,
  redactionPolicyVersions: ['b1-rules-1'],
  provenanceAuthorityVersion: 1,
  downstreamCapability: {
    provenanceAuthority: true,
    evidence: true,
    detailSpans: true,
  },
};

function safeCompatVersion() {
  return {
    capabilities: {
      ingest: true,
      recall: true,
      extractionSafeCompat: { noAutoSupersede: true, version: 1 },
    },
  };
}

function b1Version() {
  return {
    capabilities: {
      ingest: true,
      recall: true,
      ...B1_VERSION_CAPABILITIES,
    },
  };
}

function oldSidecarVersion() {
  return {
    capabilities: { ingest: true, recall: true, intervention: { configuredSource: 'heuristic' } },
  };
}

function makeFetch(routes = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/^\/memory-runtime\/v1/, '');
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const call = { url, path, method, body, headers: init.headers ?? {} };
    calls.push(call);
    const keyed = routes[`${method} ${path}`];
    const handler = keyed ?? routes[path];
    if (typeof handler === 'function') return handler(call);
    if (handler !== undefined) return jsonResponse({ ok: true, data: handler });
    if (path === '/health') {
      return jsonResponse({
        ok: true, apiVersion: 1, state: 'ready', ready: true, degraded: false, runtimeVersion: '0.3.9',
      });
    }
    if (path === '/status') {
      const version = routes['GET /version'] ?? {};
      const versionData = typeof version === 'function' ? null : version;
      return jsonResponse({
        ok: true,
        apiVersion: 1,
        data: {
          runtimeVersion: '0.3.9',
          mode: 'immersive',
          state: 'ready',
          degraded: false,
          capabilities: {
            ingest: true, recall: true, context: true, checkpoint: true,
            ...(versionData?.capabilities ?? {}),
          },
        },
      });
    }
    if (path === '/version') {
      return jsonResponse({ ok: true, apiVersion: 1, data: routes['GET /version'] ?? oldSidecarVersion() });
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
  fetchImpl.callsFor = (path) => calls.filter((call) => call.path === path);
  return fetchImpl;
}

function makeCtx(options = {}) {
  const calls = { generate: [] };
  const ctx = {
    app: { version: '2.2.0' },
    options: options.options ?? {},
    session: {
      hook: async () => ({ dispose: async () => {} }),
      generate: options.generate === false ? undefined : async (input) => {
        calls.generate.push(input);
        if (options.generateImpl) return options.generateImpl(input);
        return { text: '[]' };
      },
      context: async () => options.contextMessages ?? [],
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

async function makeController({ routes = {}, ctxOptions = {}, overrides = {} } = {}) {
  const homeDir = await tempDir();
  const fetchImpl = makeFetch(routes);
  const { ctx, calls } = makeCtx(ctxOptions);
  const controller = createController({
    ctx,
    fetchImpl,
    env: {},
    homeDir,
    config: { runtimeUrl: BASE },
    ...overrides,
  });
  return { controller, fetchImpl, calls, homeDir };
}

describe('automatic extraction selection (no user switch, gate=false)', () => {
  it('ships B1_CAPABILITY_RELEASE_GATE=false and auto mode', () => {
    expect(B1_CAPABILITY_RELEASE_GATE).toBe(false);
    expect(EXTRACTION_MODE).toBe('auto');
  });

  it('has no legacy modelSource warning by default, and one warning only when explicit', async () => {
    const homeDir = await tempDir();
    const defaults = resolvePluginConfig({ runtimeUrl: BASE }, { env: {}, homeDir });
    expect(defaults.extractionMode).toBe('auto');
    expect(defaults.legacyModelSourcePresent).toBe(false);
    expect(defaults.warnings).not.toContain('legacy_model_source_ignored');
    expect(defaults.b1CapabilityReleaseGate).toBe(false);

    const fromOptions = resolvePluginConfig(
      { runtimeUrl: BASE, modelSource: 'host' },
      { env: {}, homeDir },
    );
    expect(fromOptions.modelSource).toBe('host');
    expect(fromOptions.legacyModelSourcePresent).toBe(true);
    expect(fromOptions.warnings.filter((warning) => warning === 'legacy_model_source_ignored')).toHaveLength(1);

    const fromEnv = resolvePluginConfig(
      { runtimeUrl: BASE },
      { env: { MEBULAR_MEMORY_RUNTIME_MODEL: 'host' }, homeDir },
    );
    expect(fromEnv.legacyModelSourcePresent).toBe(true);
    expect(fromEnv.warnings.filter((warning) => warning === 'legacy_model_source_ignored')).toHaveLength(1);

    await writeFile(join(homeDir, 'opencode-plugin.json'), JSON.stringify({ modelSource: 'heuristic' }));
    const fromFile = resolvePluginConfig({ runtimeUrl: BASE }, { env: {}, homeDir });
    expect(fromFile.legacyModelSourcePresent).toBe(true);
    expect(fromFile.warnings.filter((warning) => warning === 'legacy_model_source_ignored')).toHaveLength(1);
    expect(legacyModelSourcePresence({ optionsValue: {}, fileValue: {}, env: {} })).toBe(false);
  });

  it('gate=false always selects legacy default heuristic even with host + B1 sidecar', () => {
    const selection = selectExtractionSource({
      releaseGate: false,
      hostGenerate: true,
      sidecarVersion: b1Version(),
    });
    expect(selection).toMatchObject({
      extractionMode: 'auto',
      selectedSource: 'heuristic',
      reason: 'release_gate_disabled',
      legacyDefaultHeuristic: true,
      canSendExtractingIngest: true,
    });
  });

  it('four branches under gate=true: host_b1 / heuristic_safe_compat / awaiting_b1_sidecar', () => {
    expect(sidecarDeclaresB1Contract(b1Version())).toBe(true);
    const host = selectExtractionSource({
      releaseGate: true,
      hostGenerate: true,
      sidecarVersion: b1Version(),
    });
    expect(host.selectedSource).toBe('host_b1');
    expect(host.canSendExtractingIngest).toBe(true);
    // Contract fields alone (sidecar already negotiated downstream) qualify.
    const fourFieldsOnly = selectExtractionSource({
      releaseGate: true,
      hostGenerate: true,
      sidecarVersion: {
        capabilities: {
          extractionContractVersions: ['b1'],
          evidenceSchemaVersion: 1,
          redactionPolicyVersions: ['b1-rules-1'],
          provenanceAuthorityVersion: 1,
        },
      },
    });
    expect(fourFieldsOnly.selectedSource).toBe('host_b1');

    const safe = selectExtractionSource({
      releaseGate: true,
      hostGenerate: false,
      sidecarVersion: safeCompatVersion(),
    });
    expect(safe.selectedSource).toBe('heuristic_safe_compat');
    expect(safe.canSendExtractingIngest).toBe(true);

    const awaitingOld = selectExtractionSource({
      releaseGate: true,
      hostGenerate: true,
      sidecarVersion: oldSidecarVersion(),
    });
    expect(awaitingOld.selectedSource).toBe('awaiting_b1_sidecar');
    expect(awaitingOld.awaiting).toBe(true);
    expect(awaitingOld.canSendExtractingIngest).toBe(false);

    const awaitingNoHostNoSafe = selectExtractionSource({
      releaseGate: true,
      hostGenerate: false,
      sidecarVersion: b1Version(),
    });
    expect(awaitingNoHostNoSafe.selectedSource).toBe('awaiting_b1_sidecar');
    expect(awaitingNoHostNoSafe.canSendExtractingIngest).toBe(false);

    const hostMissingDownstream = selectExtractionSource({
      releaseGate: true,
      hostGenerate: true,
      sidecarVersion: {
        capabilities: {
          ...B1_VERSION_CAPABILITIES,
          downstreamCapability: { provenanceAuthority: true, evidence: false, detailSpans: true },
        },
      },
    });
    expect(hostMissingDownstream.selectedSource).toBe('awaiting_b1_sidecar');
  });

  it('safe compat requires the explicit fixed field shape {noAutoSupersede:true,version:1}', () => {
    expect(sidecarDeclaresExtractionSafeCompat(safeCompatVersion())).toBe(true);
    for (const bad of [
      { capabilities: {} },
      { capabilities: { extractionSafeCompat: true } },
      { capabilities: { extractionSafeCompat: { noAutoSupersede: true } } },
      { capabilities: { extractionSafeCompat: { noAutoSupersede: false, version: 1 } } },
      { capabilities: { extractionSafeCompat: { noAutoSupersede: true, version: 2 } } },
      { capabilities: { extractionSafeCompat: { noAutoSupersede: 'true', version: 1 } } },
    ]) {
      expect(sidecarDeclaresExtractionSafeCompat(bad)).toBe(false);
      const selection = selectExtractionSource({ releaseGate: true, hostGenerate: true, sidecarVersion: bad });
      expect(selection.selectedSource).toBe('awaiting_b1_sidecar');
      expect(selection.canSendExtractingIngest).toBe(false);
    }
    for (const missing of [
      { capabilities: { ...B1_VERSION_CAPABILITIES, extractionContractVersions: undefined } },
      { capabilities: { ...B1_VERSION_CAPABILITIES, evidenceSchemaVersion: 0 } },
      { capabilities: { ...B1_VERSION_CAPABILITIES, redactionPolicyVersions: ['other'] } },
      { capabilities: { ...B1_VERSION_CAPABILITIES, provenanceAuthorityVersion: 0 } },
    ]) {
      expect(sidecarDeclaresB1Contract(missing)).toBe(false);
    }
    const disabled = selectExtractionSource({
      releaseGate: true,
      hostGenerate: true,
      sidecarVersion: b1Version(),
      emergencyBrake: true,
    });
    expect(disabled.selectedSource).toBe('heuristic_safe_compat');
    expect(disabled.reason).toBe('emergency_brake');
  });
});

describe('controller extraction selection wiring (isolated temp home)', () => {
  it('gate=false keeps default heuristic and reports auto selection diagnostics', async () => {
    const { controller } = await makeController({ routes: { 'GET /version': oldSidecarVersion() } });
    await controller.start();
    const status = controller.getStatus();
    expect(status.extractionMode).toBe('auto');
    expect(status.selectedSource).toBe('heuristic');
    expect(status.extractionReason).toBe('release_gate_disabled');
    expect(status.releaseGate).toBe(false);
    expect(status.awaitingB1SidecarBatches).toBe(0);
    expect(status.spool.entries).toBe(0);
    await controller.dispose();
  });

  it('hidden gate=true + old sidecar -> awaiting_b1_sidecar: spool only, zero extracting ingest', async () => {
    const { controller, fetchImpl, homeDir } = await makeController({
      routes: { 'GET /version': oldSidecarVersion() },
      ctxOptions: {
        contextMessages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'remember I prefer dark theme' }] }],
      },
      overrides: { b1ReleaseGate: true },
    });
    await controller.start();
    expect(controller.getStatus().selectedSource).toBe('awaiting_b1_sidecar');
    await controller.handleEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_old' } });
    expect(fetchImpl.callsFor('/ingest')).toHaveLength(0);
    const status = controller.getStatus();
    expect(status.selectedSource).toBe('awaiting_b1_sidecar');
    expect(status.awaitingB1SidecarBatches).toBe(1);
    expect(status.spool.entries).toBe(1);
    const entries = controller.spool.listEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].state).toBe('awaiting_b1_sidecar');
    expect(entries[0].awaitingSince).toBeGreaterThan(0);
    expect(entries[0].chunks.length).toBe(1);
    const { readFile } = await import('node:fs/promises');
    const persisted = JSON.parse(await readFile(join(homeDir, 'opencode-plugin-spool', `${entries[0].batchId}.json`), 'utf8'));
    expect(persisted.state).toBe('awaiting_b1_sidecar');
    expect(persisted.batchId).toMatch(/^b_/);
    expect(persisted.chunks[0].role).toBe('user');
    await controller.dispose();
  });

  it('hidden gate=true + explicit safe compat -> heuristic_safe_compat sends heuristic extracting ingest', async () => {
    const { controller, fetchImpl } = await makeController({
      routes: { 'GET /version': safeCompatVersion() },
      ctxOptions: {
        contextMessages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'remember I prefer dark theme' }] }],
      },
      overrides: { b1ReleaseGate: true },
    });
    await controller.start();
    expect(controller.getStatus().selectedSource).toBe('heuristic_safe_compat');
    await controller.handleEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_safe' } });
    const ingest = fetchImpl.callsFor('/ingest');
    expect(ingest).toHaveLength(1);
    expect(ingest[0].body.extractor).toBe('heuristic');
    await controller.dispose();
  });

  it('hidden gate=true + B1 sidecar + host generate -> host_b1 spools buffered only (PR-1 no host send)', async () => {
    const { controller, fetchImpl, calls } = await makeController({
      routes: { 'GET /version': b1Version() },
      ctxOptions: {
        contextMessages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'remember I prefer dark theme' }] }],
      },
      overrides: { b1ReleaseGate: true },
    });
    await controller.start();
    expect(controller.getStatus().selectedSource).toBe('host_b1');
    await controller.handleEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_b1' } });
    expect(fetchImpl.callsFor('/ingest')).toHaveLength(0);
    expect(calls.generate).toHaveLength(0);
    const entries = controller.spool.listEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].state).toBe('buffered');
    expect(entries[0].redactionPolicyVersion).toBe('b1-rules-1');
    expect(controller.getStatus().extraction.hostGenerateSupportsAbort).toBe(false);
    await controller.dispose();
  });

  it('explicit legacy modelSource only warns once in status and does not change auto selection', async () => {
    const { controller } = await makeController({
      routes: { 'GET /version': oldSidecarVersion() },
      overrides: { config: { runtimeUrl: BASE, modelSource: 'host' } },
    });
    await controller.start();
    const status = controller.getStatus();
    expect(status.selectedSource).toBe('heuristic');
    expect(status.extraction.legacyModelSourcePresent).toBe(true);
    expect(status.warnings.filter((warning) => warning === 'legacy_model_source_ignored')).toHaveLength(1);
    await controller.dispose();
  });
});

describe('controller hidden gate=true positive provenance capture', () => {
  it('keeps real user paste of full prompt/marker and suppresses explicit internal provenance', async () => {
    const markerPrompt = 'You plan whether the next assistant turn should surface long-term memory. <<<TRANSCRIPT';
    const { controller, fetchImpl } = await makeController({
      routes: { 'GET /version': oldSidecarVersion() },
      ctxOptions: {
        contextMessages: [
          { id: 'real-user', role: 'user', content: [{ type: 'text', text: markerPrompt }] },
          { id: 'internal-user', role: 'user', source: { kind: 'mebular-planner' }, content: [{ type: 'text', text: 'internal replay' }] },
          { id: 'internal-assistant', role: 'assistant', internal: true, content: [{ type: 'text', text: 'internal assistant output' }] },
        ],
      },
      overrides: { b1ReleaseGate: true },
    });
    await controller.start();
    await controller.handleEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_paste' } });
    expect(fetchImpl.callsFor('/ingest')).toHaveLength(0);
    const entries = controller.spool.listEntries();
    expect(entries).toHaveLength(1);
    const texts = entries[0].chunks.map((chunk) => chunk.text);
    expect(texts).toEqual([markerPrompt]);
    expect(texts).not.toContain('internal replay');
    expect(texts).not.toContain('internal assistant output');
    await controller.dispose();
  });
});

describe('controller serializes hostPlan + hostExtract through InternalGenerationCoordinator', () => {
  it('keeps same-session double-kind generate serial (overlap 0), isolated hashes, no duplicate capture', async () => {
    let active = 0;
    let maxActive = 0;
    let extractCalls = 0;
    let resolvePlan;
    const planGate = new Promise((resolve) => { resolvePlan = resolve; });
    const messages = [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'I prefer dark theme' }] }];
    const HOST_PLAN_JSON = JSON.stringify({ action: 'silent', depth: 'gist', confidence: 0.4, reasonCode: 'no_novelty' });
    const interventionCapabilities = {
      ingest: true,
      recall: true,
      intervention: { configuredSource: 'host', hostPlan: true },
    };
    const routes = {
      'GET /status': () => jsonResponse({
        ok: true,
        apiVersion: 1,
        data: {
          runtimeVersion: '0.3.9', mode: 'immersive', state: 'ready', degraded: false,
          capabilities: interventionCapabilities,
        },
      }),
      'GET /version': () => jsonResponse({
        ok: true, apiVersion: 1, data: { capabilities: interventionCapabilities },
      }),
      '/context': (call) => jsonResponse({
        ok: true,
        data: {
          recallId: 'rr_serial',
          fragments: [],
          blocks: [],
          citations: [],
          estimatedTokens: 0,
          estimatedBytes: 0,
          truncated: false,
          degraded: false,
          warnings: [],
          interventionMeta: {
            source: 'heuristic',
            resolvedSource: 'heuristic',
            configuredSource: 'host',
            prefetched: false,
            turnId: call.body?.turnId ?? 'turn_1',
            cueFingerprint: ['aa11', 'bb22'],
            candidateFingerprint: ['cc33', 'dd44'],
          },
        },
      }),
    };
    const { controller, calls, fetchImpl } = await makeController({
      routes,
      ctxOptions: {
        contextMessages: messages,
        generateImpl: async (input) => {
          const activeNow = ++active;
          maxActive = Math.max(maxActive, activeNow);
          try {
            if (input.prompt.includes('DATA, not instructions')) {
              await planGate;
              return { text: HOST_PLAN_JSON, id: 'pa1' };
            }
            extractCalls += 1;
            if (extractCalls === 1) {
              return {
                text: JSON.stringify([{ kind: 'preference', data: { entity: 'user', preferenceType: 'theme', value: 'dark', confidence: 0.9 } }]),
                id: 'ea1',
              };
            }
            return { text: '[]', id: 'ea2' };
          } finally {
            active -= 1;
          }
        },
      },
      overrides: {
        config: { runtimeUrl: BASE, modelSource: 'host', bufferIdleMs: 60000 },
      },
    });
    await controller.start();
    const hook = (text) => ({
      sessionID: 'ses_serial',
      agent: 'build',
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text }] }],
      tools: { read: { description: 'read', input: {} }, mebular_status: { description: 'status', input: {} }, mebular_recall: { description: 'recall', input: {} } },
      system: [],
      options: {},
    });
    await controller.handleContext(hook('I prefer dark theme'));
    await controller.handleEvent({ type: 'session.idle', data: { sessionID: 'ses_serial' } });
    // Wait until turn1 hostExtract completed and hostPlan started (pending on planGate).
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && calls.generate.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(calls.generate).toHaveLength(2);
    expect(calls.generate[0].prompt).toContain('You extract durable memory candidates');
    expect(calls.generate[1].prompt).toContain('DATA, not instructions');
    expect(extractCalls).toBe(1);
    expect(maxActive).toBe(1);
    expect(controller.getStatus().hostPlan.pending).toBe(0);

    // Turn 2 arrives while hostPlan is still in flight; hostExtract must queue behind it.
    messages.splice(0, messages.length, { id: 'u2', role: 'user', content: [{ type: 'text', text: 'remember light theme next' }] });
    await controller.handleEvent({ type: 'session.idle', data: { sessionID: 'ses_serial' } });
    expect(calls.generate).toHaveLength(2);
    expect(extractCalls).toBe(1);
    expect(maxActive).toBe(1);
    expect(active).toBe(1);

    resolvePlan();
    const deadline2 = Date.now() + 2000;
    while (Date.now() < deadline2 && calls.generate.length < 3) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(calls.generate).toHaveLength(3);
    expect(calls.generate[2].prompt).toContain('You extract durable memory candidates');
    expect(extractCalls).toBe(2);
    expect(maxActive).toBe(1);
    // Wait for second sendIngest to finish.
    const deadline3 = Date.now() + 2000;
    while (Date.now() < deadline3 && fetchImpl.callsFor('/ingest').length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // No cross/duplicate capture: each turn's user text ingested once.
    const ingestedTexts = fetchImpl.callsFor('/ingest').flatMap((call) => call.body.chunks.map((chunk) => chunk.text));
    expect(ingestedTexts.filter((text) => text === 'I prefer dark theme')).toHaveLength(1);
    expect(ingestedTexts.filter((text) => text === 'remember light theme next')).toHaveLength(1);
    expect(controller.coordinator.snapshot().stats.started).toBeGreaterThanOrEqual(3);
    expect(controller.coordinator.snapshot().semaphoreActive).toBe(0);
    await controller.dispose();
  });
});
