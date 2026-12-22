import { afterEach, describe, expect, it } from '@jest/globals';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  B1_CAPABILITY_RELEASE_GATE,
  EXTRACTION_MODE,
  b1RuntimeUnicodeSupported,
  legacyModelSourcePresence,
  normalizeUnicodeVersionString,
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
const createdControllers = [];

afterEach(async () => {
  while (createdControllers.length > 0) {
    const controller = createdControllers.pop();
    await controller.dispose().catch(() => undefined);
  }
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
    if (path === '/deletions/query') {
      return jsonResponse({
        ok: true, apiVersion: 1,
        data: { status: 'ok', matches: [], committed: [], pendingIntents: [], contentHashCandidates: [] },
        warnings: [], degraded: false,
      });
    }
    if (path.startsWith('/batches/') && routes['GET /batches/'] !== undefined) {
      const batchHandler = routes['GET /batches/'];
      return typeof batchHandler === 'function' ? batchHandler(call) : jsonResponse({ ok: true, data: batchHandler });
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
  createdControllers.push(controller);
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
      runtimeUnicodeVersion: '15.1.0',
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
      runtimeUnicodeVersion: '15.1.0',
    });
    expect(fourFieldsOnly.selectedSource).toBe('host_b1');

    const safe = selectExtractionSource({
      releaseGate: true,
      hostGenerate: false,
      sidecarVersion: safeCompatVersion(),
      runtimeUnicodeVersion: '15.1.0',
    });
    expect(safe.selectedSource).toBe('heuristic_safe_compat');
    expect(safe.canSendExtractingIngest).toBe(true);

    const awaitingOld = selectExtractionSource({
      releaseGate: true,
      hostGenerate: true,
      sidecarVersion: oldSidecarVersion(),
      runtimeUnicodeVersion: '15.1.0',
    });
    expect(awaitingOld.selectedSource).toBe('awaiting_b1_sidecar');
    expect(awaitingOld.awaiting).toBe(true);
    expect(awaitingOld.canSendExtractingIngest).toBe(false);

    const awaitingNoHostNoSafe = selectExtractionSource({
      releaseGate: true,
      hostGenerate: false,
      sidecarVersion: b1Version(),
      runtimeUnicodeVersion: '15.1.0',
    });
    expect(awaitingNoHostNoSafe.selectedSource).toBe('awaiting_b1_sidecar');
    expect(awaitingNoHostNoSafe.canSendExtractingIngest).toBe(false);

    const hostMissingDownstream = selectExtractionSource({
      releaseGate: true,
      hostGenerate: true,
      runtimeUnicodeVersion: '15.1.0',
      sidecarVersion: {
        capabilities: {
          ...B1_VERSION_CAPABILITIES,
          downstreamCapability: { provenanceAuthority: true, evidence: false, detailSpans: true },
        },
      },
    });
    expect(hostMissingDownstream.selectedSource).toBe('awaiting_b1_sidecar');
  });

  it('gates B1 host on runtime Unicode 15.1.0 canonicalization and never reports ready when mismatched', () => {
    expect(normalizeUnicodeVersionString('15.1')).toBe('15.1.0');
    expect(normalizeUnicodeVersionString('15.1.0')).toBe('15.1.0');
    expect(normalizeUnicodeVersionString('17')).toBeNull();
    expect(normalizeUnicodeVersionString('unknown')).toBeNull();
    expect(b1RuntimeUnicodeSupported('15.1')).toBe(true);
    expect(b1RuntimeUnicodeSupported('15.1.0')).toBe(true);
    expect(b1RuntimeUnicodeSupported('17')).toBe(false);
    expect(b1RuntimeUnicodeSupported('17.0.0')).toBe(false);
    expect(b1RuntimeUnicodeSupported('unknown')).toBe(false);
    expect(b1RuntimeUnicodeSupported('')).toBe(false);
    expect(b1RuntimeUnicodeSupported()).toBe(normalizeUnicodeVersionString(process.versions.unicode) === '15.1.0');
    expect(b1RuntimeUnicodeSupported()).toBe(false);

    const mismatched = selectExtractionSource({
      releaseGate: true,
      hostGenerate: true,
      sidecarVersion: b1Version(),
      runtimeUnicodeVersion: '17.0.0',
    });
    expect(mismatched.selectedSource).toBe('heuristic');
    expect(mismatched.reason).toBe('runtime_unicode_unsupported');
    expect(mismatched.runtimeUnicodeSupported).toBe(false);
    expect(mismatched.runtimeReady).toBe(false);
    expect(mismatched.canSendExtractingIngest).toBe(true);

    const unknownRuntime = selectExtractionSource({
      releaseGate: true,
      hostGenerate: true,
      sidecarVersion: b1Version(),
      runtimeUnicodeVersion: 'unknown',
    });
    expect(unknownRuntime.selectedSource).toBe('heuristic');
    expect(unknownRuntime.reason).toBe('runtime_unicode_unsupported');
    expect(unknownRuntime.runtimeReady).toBe(false);

    const runtime15 = selectExtractionSource({
      releaseGate: true,
      hostGenerate: true,
      sidecarVersion: b1Version(),
      runtimeUnicodeVersion: '15.1',
    });
    expect(runtime15.selectedSource).toBe('host_b1');
    expect(runtime15.runtimeUnicodeSupported).toBe(true);
    expect(runtime15.runtimeReady).toBe(true);

    const mismatchOld = selectExtractionSource({
      releaseGate: true,
      hostGenerate: true,
      sidecarVersion: oldSidecarVersion(),
      runtimeUnicodeVersion: '17',
    });
    expect(mismatchOld.selectedSource).toBe('awaiting_b1_sidecar');
    expect(mismatchOld.reason).toBe('runtime_unicode_unsupported_sidecar_unsafe');
    expect(mismatchOld.canSendExtractingIngest).toBe(false);

    const safeRuntimeMismatch = selectExtractionSource({
      releaseGate: true,
      hostGenerate: true,
      sidecarVersion: safeCompatVersion(),
      runtimeUnicodeVersion: '17',
    });
    expect(safeRuntimeMismatch.selectedSource).toBe('heuristic');
    expect(safeRuntimeMismatch.reason).toBe('runtime_unicode_unsupported');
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
      const selection = selectExtractionSource({ releaseGate: true, hostGenerate: true, sidecarVersion: bad, runtimeUnicodeVersion: '15.1.0' });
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
      runtimeUnicodeVersion: '15.1.0',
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
      overrides: { b1ReleaseGate: true, runtimeUnicodeVersion: '15.1.0' },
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
      overrides: { b1ReleaseGate: true, runtimeUnicodeVersion: '15.1.0' },
    });
    await controller.start();
    expect(controller.getStatus().selectedSource).toBe('heuristic_safe_compat');
    await controller.handleEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_safe' } });
    const ingest = fetchImpl.callsFor('/ingest');
    expect(ingest).toHaveLength(1);
    expect(ingest[0].body.extractor).toBe('heuristic');
    await controller.dispose();
  });

  it('hidden gate=true + B1 sidecar + host generate -> host_b1 sends real _h host ingest and acks empty_valid', async () => {
    const { controller, fetchImpl, calls } = await makeController({
      routes: { 'GET /version': b1Version() },
      ctxOptions: {
        contextMessages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'remember I prefer dark theme' }] }],
      },
      overrides: { b1ReleaseGate: true, runtimeUnicodeVersion: '15.1.0' },
    });
    await controller.start();
    expect(controller.getStatus().selectedSource).toBe('host_b1');
    await controller.handleEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_b1' } });
    await controller.whenIdle();
    expect(calls.generate).toHaveLength(1);
    const ingest = fetchImpl.callsFor('/ingest');
    expect(ingest).toHaveLength(1);
    expect(ingest[0].body.extractor).toBe('host');
    expect(ingest[0].body.requestId).toMatch(/_h$/);
    expect(ingest[0].body.candidates).toEqual([]);
    expect(ingest[0].body.extraction.batchId).toMatch(/^b_/);
    expect(ingest[0].body.extraction.decision).toBe('no_memory');
    expect(ingest[0].headers['idempotency-key']).toBe(ingest[0].body.requestId);
    expect(controller.spool.listEntries()).toHaveLength(0);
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
      overrides: { b1ReleaseGate: true, runtimeUnicodeVersion: '15.1.0' },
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


describe('controller PR-1 safety gates: compaction, runtime mismatch, chunk retention, metadata fallback', () => {
  it('compaction under awaiting_b1_sidecar writes safe spool and sends zero network', async () => {
    const { controller, fetchImpl } = await makeController({
      routes: { 'GET /version': oldSidecarVersion() },
      overrides: { b1ReleaseGate: true, runtimeUnicodeVersion: '15.1.0' },
    });
    await controller.start();
    expect(controller.getStatus().selectedSource).toBe('awaiting_b1_sidecar');
    const callsBefore = fetchImpl.calls.length;
    await controller.handleEvent({
      type: 'session.compaction.ended',
      data: { sessionID: 'ses_compact', text: 'compaction summary must not be ingested to old sidecar', reason: 'auto' },
    });
    expect(fetchImpl.calls.length).toBe(callsBefore);
    expect(fetchImpl.callsFor('/ingest')).toHaveLength(0);
    expect(fetchImpl.calls.filter((call) => call.path.startsWith('/checkpoints/'))).toHaveLength(0);
    const entries = controller.spool.listEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].state).toBe('awaiting_b1_sidecar');
    expect(entries[0].chunks).toHaveLength(1);
    expect(entries[0].chunks[0].role).toBe('system');
    expect(entries[0].chunks[0].text).toContain('compaction summary');
    expect(controller.getStatus().awaitingB1SidecarBatches).toBe(1);
    await controller.dispose();
  });

  it('runtime Unicode mismatch disables host_b1 on Node26 and reports non-ready heuristic', async () => {
    const { controller, fetchImpl, calls } = await makeController({
      routes: { 'GET /version': b1Version() },
      ctxOptions: {
        contextMessages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'remember dark theme' }] }],
      },
      overrides: { b1ReleaseGate: true },
    });
    await controller.start();
    const status = controller.getStatus();
    expect(status.selectedSource).toBe('heuristic');
    expect(status.extractionReason).toBe('runtime_unicode_unsupported');
    expect(status.runtimeUnicodeSupported).toBe(false);
    expect(status.extraction.runtimeReady).toBe(false);
    expect(status.extraction.runtimeUnicodeVersion).toBe(process.versions.unicode);
    await controller.handleEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_runtime' } });
    expect(calls.generate).toHaveLength(0);
    expect(fetchImpl.callsFor('/ingest')).toHaveLength(1);
    expect(fetchImpl.callsFor('/ingest')[0].body.extractor).toBe('heuristic');
    await controller.dispose();
  });

  it('config/options/env cannot inject b1ReleaseGate; only code-level test dependency works', async () => {
    const { controller } = await makeController({
      routes: { 'GET /version': oldSidecarVersion() },
      ctxOptions: { options: { runtimeUrl: BASE, b1ReleaseGate: true, runtimeUnicodeVersion: '15.1.0' } },
      overrides: {
        config: { runtimeUrl: BASE, b1ReleaseGate: true, runtimeUnicodeVersion: '15.1.0' },
        env: { B1_CAPABILITY_RELEASE_GATE: 'true', MEBULAR_B1_RELEASE_GATE: 'true' },
      },
    });
    await controller.start();
    expect(controller.getStatus().releaseGate).toBe(false);
    expect(controller.getStatus().selectedSource).toBe('heuristic');
    expect(controller.getStatus().extractionReason).toBe('release_gate_disabled');
    await controller.dispose();
  });

  it('discloses gate=false legacy modelSource host compatibility consistently and uses coordinator', async () => {
    const { controller, fetchImpl, calls } = await makeController({
      routes: { 'GET /version': oldSidecarVersion() },
      ctxOptions: {
        contextMessages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'I prefer dark theme' }] }],
        generateImpl: async () => ({
          text: JSON.stringify([{ kind: 'preference', data: { entity: 'user', preferenceType: 'theme', value: 'dark' } }]),
          id: 'ea_legacy',
        }),
      },
      overrides: { config: { runtimeUrl: BASE, modelSource: 'host' } },
    });
    await controller.start();
    const status = controller.getStatus();
    expect(status.warnings.filter((warning) => warning === 'legacy_model_source_ignored')).toHaveLength(1);
    expect(status.selectedSource).toBe('heuristic');
    expect(status.extraction.legacyModelSourceCompat).toMatchObject({
      warning: 'legacy_model_source_ignored',
      present: true,
      autoSelectionIgnored: true,
      gateFalseLegacyHostPreserved: true,
    });
    expect(status.model.effective).toBe('host');
    await controller.handleEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_legacy' } });
    expect(calls.generate).toHaveLength(1);
    const ingest = fetchImpl.callsFor('/ingest');
    expect(ingest).toHaveLength(1);
    expect(ingest[0].body.extractor).toBe('host');
    expect(controller.coordinator.snapshot().stats.byKind.host_extract).toBeGreaterThanOrEqual(1);
    await controller.dispose();
  });

  it('retains trimmed/over-window chunks as pending next batch with fixed internal 12 and metric', async () => {
    const bigText = (index) => `${String.fromCharCode(65 + index)} `.repeat(9000);
    const contextMessages = Array.from({ length: 12 }, (_, index) => ({
      id: `m${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: [{ type: 'text', text: bigText(index) }],
    }));
    const { controller, fetchImpl } = await makeController({
      routes: { 'GET /version': oldSidecarVersion() },
      ctxOptions: { contextMessages },
      overrides: {
        config: { runtimeUrl: BASE, maxChunkBytes: 20 * 1024 },
        b1ReleaseGate: true,
        runtimeUnicodeVersion: '15.1.0',
      },
    });
    await controller.start();
    await controller.handleEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_trim' } });
    expect(fetchImpl.callsFor('/ingest')).toHaveLength(0);
    let entries = controller.spool.listEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].state).toBe('awaiting_b1_sidecar');
    expect(entries[0].chunks.length).toBeLessThan(12);
    expect(entries[0].chunks.length).toBeGreaterThan(0);
    const firstBatchId = entries[0].batchId;
    const status = controller.getStatus();
    expect(status.extraction.pendingChunks).toBeGreaterThan(0);
    expect(status.extraction.metrics.batch_chunks_trimmed_to_cap).toBeGreaterThanOrEqual(1);
    expect(status.counts.ingest.batchChunksTrimmedToCap).toBeGreaterThanOrEqual(1);
    const firstMessageIds = new Set(entries[0].chunks.map((chunk) => chunk.messageId));
    const initialMessageIds = Array.from({ length: 12 }, (_, index) => `m${index}`);
    const deferredMessageIds = initialMessageIds.filter((id) => !firstMessageIds.has(id));
    expect(deferredMessageIds.length).toBeGreaterThan(0);

    // Next turn: deferred pending chunks are merged back into the next batch.
    contextMessages.push({
      id: 'm12',
      role: 'user',
      content: [{ type: 'text', text: 'remember new light theme preference' }],
    });
    await controller.handleEvent({ type: 'session.idle', data: { sessionID: 'ses_trim' } });
    entries = controller.spool.listEntries();
    expect(entries).toHaveLength(2);
    const second = entries.find((entry) => entry.batchId !== firstBatchId);
    expect(second).toBeDefined();
    const secondMessageIds = new Set(second.chunks.map((chunk) => chunk.messageId));
    for (const messageId of deferredMessageIds) {
      expect(secondMessageIds.has(messageId)).toBe(true);
    }
    expect(secondMessageIds.has('m12')).toBe(true);
    expect(second.chunks).toHaveLength(deferredMessageIds.length + 1);
    await controller.dispose();
  });

  it('hidden gate=true awaiting + normal quota capacity failure writes metadata reserve fallback, no dead-letter', async () => {
    const homeDir = await tempDir();
    const spoolDir = join(homeDir, 'opencode-plugin-spool');
    await mkdir(spoolDir, { recursive: true, mode: 0o700 });
    const nowMs = Date.now();
    for (let index = 0; index < 252; index += 1) {
      const batchId = `b_${index.toString(16).padStart(40, '0')}`;
      const entry = {
        schema: 1,
        batchId,
        requestIdH: `opc_fill_${index}_h`,
        requestIdFb: `opc_fill_${index}_fb`,
        sessionKey: 'ses_fill',
        agentId: 'opencode',
        threadId: 'ses_fill',
        promptVersion: 'b1-prompt-v1',
        schemaVersion: 'b1',
        inputPolicyVersion: 'b1-input-v1',
        redactionPolicyVersion: 'b1-rules-1',
        createdAt: nowMs,
        expiresAt: nowMs + 24 * 60 * 60 * 1000,
        cycleStartedAt: nowMs,
        cycleDeadlineAt: nowMs + 35_000,
        cycleAttempts: 0,
        totalCycles: 0,
        state: 'buffered',
        attempts: 0,
        nextAttemptAt: null,
        fallbackReason: null,
        chunks: [{ sourceChunkId: `c_${index}`, messageId: `u${index}`, role: 'user', chunkIndex: 0, contentHash: '0'.repeat(64), text: 'x' }],
        candidatesEncoding: null,
        candidatesJson: null,
        candidatesBase64: null,
        candidatesHash: null,
        decision: null,
      };
      await writeFile(join(spoolDir, `${batchId}.json`), JSON.stringify(entry));
    }
    const { controller, fetchImpl } = await makeController({
      routes: { 'GET /version': oldSidecarVersion() },
      ctxOptions: {
        contextMessages: [{ id: 'u_cap', role: 'user', content: [{ type: 'text', text: 'small message should fallback to metadata reserve' }] }],
      },
      overrides: {
        homeDir,
        b1ReleaseGate: true,
        runtimeUnicodeVersion: '15.1.0',
      },
    });
    await controller.start();
    await controller.handleEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_cap' } });
    expect(fetchImpl.callsFor('/ingest')).toHaveLength(0);
    const fallbackEntries = controller.spool.listEntries().filter((entry) => entry.state === 'fallback_metadata');
    expect(fallbackEntries).toHaveLength(1);
    expect(fallbackEntries[0].omissionReason).toBe('capacity');
    expect(controller.spool.getDeadLetterAudit()).toHaveLength(0);
    const statusAfterFallback = controller.getStatus();
    expect(statusAfterFallback.spool.metadataEntries).toBe(1);
    expect(statusAfterFallback.extraction.pendingChunks).toBeGreaterThan(0);
    expect(statusAfterFallback.extraction.metrics.fallback_chunks_not_retained).toBe(0);
    const fallbackBatchId = fallbackEntries[0].batchId;
    await controller.dispose();

    // Restart/crash on the same temp-home: in-memory pending is gone, so the
    // metadata-only fallback must be explicitly dead-lettered (no silent no-source fallback).
    const restarted = await makeController({
      routes: { 'GET /version': oldSidecarVersion() },
      overrides: {
        homeDir,
        b1ReleaseGate: true,
        runtimeUnicodeVersion: '15.1.0',
      },
    });
    await restarted.controller.start();
    await restarted.controller.whenIdle();
    await restarted.controller.whenIdle();
    expect(restarted.fetchImpl.callsFor('/ingest')).toHaveLength(0);
    const retained = restarted.controller.spool.getEntry(fallbackBatchId);
    expect(retained?.state).toBe('reconcile_wait');
    const audit = restarted.controller.spool.getDeadLetterAudit();
    expect(audit.some((item) => item.batchId === fallbackBatchId)).toBe(false);
    expect(restarted.controller.getStatus().extraction.pendingChunks).toBe(0);
    expect(restarted.controller.spool.stats.fallbackChunksNotRetained).toBe(0);
    await restarted.controller.dispose();
  }, 120_000);

  it('hidden gate=true awaiting + oversized chunk writes metadata-only fallback, no dead-letter/no network', async () => {
    const { controller, fetchImpl, homeDir } = await makeController({
      routes: { 'GET /version': oldSidecarVersion() },
      ctxOptions: {
        contextMessages: [{
          id: 'big',
          role: 'user',
          content: [{ type: 'text', text: '汉'.repeat(70000) }],
        }],
      },
      overrides: {
        config: { runtimeUrl: BASE, maxChunkBytes: 225 * 1024 },
        b1ReleaseGate: true,
        runtimeUnicodeVersion: '15.1.0',
      },
    });
    await controller.start();
    await controller.handleEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_big' } });
    expect(fetchImpl.callsFor('/ingest')).toHaveLength(0);
    const entries = controller.spool.listEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].state).toBe('fallback_metadata');
    expect(entries[0].omissionReason).toBe('chunks_oversize');
    expect(typeof entries[0].cycleStartedAt).toBe('number');
    expect(typeof entries[0].cycleDeadlineAt).toBe('number');
    expect(controller.spool.getDeadLetterAudit()).toHaveLength(0);
    expect(controller.getStatus().spool.metadataEntries).toBe(1);
    expect(controller.getStatus().extraction.pendingChunks).toBeGreaterThan(0);
    const oversizedBatchId = entries[0].batchId;
    await controller.dispose();

    const restarted = await makeController({
      routes: { 'GET /version': oldSidecarVersion() },
      overrides: {
        homeDir,
        b1ReleaseGate: true,
        runtimeUnicodeVersion: '15.1.0',
      },
    });
    await restarted.controller.start();
    await restarted.controller.whenIdle();
    await restarted.controller.whenIdle();
    expect(restarted.fetchImpl.callsFor('/ingest')).toHaveLength(0);
    expect(restarted.controller.spool.getEntry(oversizedBatchId)?.state).toBe('reconcile_wait');
    expect(restarted.controller.spool.getDeadLetterAudit().some((item) => (
      item.batchId === oversizedBatchId
    ))).toBe(false);
    await restarted.controller.dispose();
  });

  it('hidden gate=true B1 sidecar schedules fresh fallback_metadata as same-batch _fb heuristic via ledger-first', async () => {
    const { controller, fetchImpl, calls } = await makeController({
      routes: {
        'GET /version': b1Version(),
        'GET /batches/': () => jsonResponse({
          ok: false,
          error: { code: 'not_found', details: { jointNonReceiptProof: true } },
        }, { ok: false, status: 404 }),
      },
      ctxOptions: {
        contextMessages: [{
          id: 'big-b1',
          role: 'user',
          content: [{ type: 'text', text: '汉'.repeat(70000) }],
        }],
      },
      overrides: {
        config: { runtimeUrl: BASE, maxChunkBytes: 225 * 1024 },
        b1ReleaseGate: true,
        runtimeUnicodeVersion: '15.1.0',
      },
    });
    try {
      await controller.start();
      await controller.handleEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_big_b1' } });
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && controller.spool.listEntries().length > 0) {
        await controller.whenIdle();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const ingest = fetchImpl.callsFor('/ingest');
      expect(ingest).toHaveLength(1);
      expect(ingest[0].body.extractor).toBe('heuristic');
      expect(ingest[0].body.requestId).toMatch(/_fb$/);
      expect(ingest[0].body.extraction.batchId).toMatch(/^b_/);
      expect(calls.generate).toHaveLength(0);
      expect(fetchImpl.calls.filter((call) => call.path === '/deletions/query').length).toBeGreaterThanOrEqual(1);
      expect(fetchImpl.calls.some((call) => call.path.startsWith('/batches/'))).toBe(true);
      expect(controller.spool.listEntries()).toHaveLength(0);
      expect(controller.spool.getDeadLetterAudit().some((item) => item.reason === 'fallback_chunks_not_retained')).toBe(false);
    } finally {
      await controller.dispose();
    }
  });

  it('controller does not fallback/retry on after-rename commit_unknown', async () => {
    const { controller, fetchImpl } = await makeController({
      routes: { 'GET /version': oldSidecarVersion() },
      ctxOptions: {
        contextMessages: [{ id: 'u_cu', role: 'user', content: [{ type: 'text', text: 'remember commit unknown handling' }] }],
      },
      overrides: { b1ReleaseGate: true, runtimeUnicodeVersion: '15.1.0' },
    });
    await controller.start();
    controller.spool.fsyncDir = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
    await controller.handleEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_cu' } });
    expect(fetchImpl.callsFor('/ingest')).toHaveLength(0);
    const status = controller.getStatus();
    expect(status.extraction.metrics.commit_unknown).toBeGreaterThanOrEqual(1);
    expect(status.spool.metadataEntries).toBe(0);
    expect(status.spool.deadLetterCount).toBe(0);
    expect(status.spool.durability.degraded).toBe(true);
    expect(status.spool.durability.commitUnknown).toBe(true);
    const entries = controller.spool.listEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].state).toBe('awaiting_b1_sidecar');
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
