// B1 PR-3b real plugin → real sidecar → real capability end-to-end:
// host generate → persist candidates → host /ingest (`_h`) → capability
// /write+/detail → record+detail created → spool ack; plus restart recovery
// of an awaiting_b1_sidecar batch resumed after the sidecar advertises B1.

import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, MemoryService } from '@mebular/core';
import { startHttpServer } from '../../../packages/mcp/src/serve.mjs';
import { readCapabilityToken } from '../../../packages/mcp/src/memory-runtime-token.mjs';
import { CapabilityClient } from '../../../packages/memory-runtime/dist/sidecar/capability-client.js';
import { defaultSidecarConfig } from '../../../packages/memory-runtime/dist/sidecar/config.js';
import { defaultSidecarPolicy } from '../../../packages/memory-runtime/dist/sidecar/domains.js';
import { SidecarLocalLayer } from '../../../packages/memory-runtime/dist/sidecar/local-layer.js';
import { SettlementRuntime } from '../../../packages/memory-runtime/dist/sidecar/settlement.js';
import { SidecarServer } from '../../../packages/memory-runtime/dist/sidecar/server.js';
import { createController } from '../../../packages/opencode-plugin/index.js';
import { installLegacyWriteCompat } from '../../helpers/legacy-write-compat.js';
installLegacyWriteCompat();

let home;
let cloudRoot;
let app;
let service;
let capabilityServer;
let base;
let token;
let sidecarLocal;
let settlement;
let sidecarServer;
const savedCloudRoot = process.env.MEBULAR_CLOUD_ROOT;
const savedCapabilityToken = process.env.MEBULAR_CAPABILITY_TOKEN;
let seq = 0;

const B1_VERSION = {
  extractionContractVersions: ['b1'],
  evidenceSchemaVersion: 1,
  redactionPolicyVersions: ['b1-rules-1'],
  provenanceAuthorityVersion: 1,
  downstreamCapability: { provenanceAuthority: true, evidence: true, detailSpans: true },
};

function nextId(prefix) {
  seq += 1;
  return `${prefix}_${seq}_${Date.now().toString(36)}`;
}

async function waitForCondition(predicate, { timeoutMs = 10000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw lastError ?? new Error('waitForCondition timeout');
}

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {},
    async json() { return data; },
  };
}

async function postCapability(path, body) {
  const response = await fetch(`${base}/internal/memory/v1${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'idempotency-key': body?.requestId ?? nextId('idem'),
      'x-mebular-idempotency-scope': '2',
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

function makePluginFetch(advertiseB1) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/^\/memory-runtime\/v1/, '');
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ path, method, body, headers: init.headers ?? {} });
    const response = await fetch(url, init);
    if (path === '/version') {
      const original = await response.json();
      const data = original?.data ?? original;
      return jsonResponse({
        ...original,
        ok: true,
        data: {
          ...data,
          capabilities: {
            ...(data?.capabilities ?? {}),
            ...(advertiseB1 ? B1_VERSION : {}),
          },
        },
      });
    }
    return response;
  };
  fetchImpl.calls = calls;
  fetchImpl.callsFor = (path) => calls.filter((call) => call.path === path);
  return fetchImpl;
}

function makeCtx(candidateForPrompt) {
  const generateCalls = [];
  const ctx = {
    app: { version: '2.2.0' },
    options: {},
    session: {
      hook: async () => ({ dispose: async () => {} }),
      generate: async (input) => {
        generateCalls.push(input);
        return { text: candidateForPrompt(input.prompt) };
      },
      context: async () => ctx.__messages ?? [],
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
  return { ctx, generateCalls };
}

function candidateFromPrompt(prompt) {
  const sourceChunkId = /"sourceChunkId":"(c_[0-9a-f]{40})"/u.exec(prompt)?.[1];
  return JSON.stringify([{
    kind: 'preference',
    data: { entity: 'user', preferenceType: 'editor', value: 'VS Code' },
    evidence: [{ sourceChunkId, messageId: 'u1', role: 'user', quote: 'VS Code', quoteKind: 'quote' }],
  }]);
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'b1-pr3-runtime-integration-'));
  cloudRoot = join(home, 'cloud');
  process.env.MEBULAR_CLOUD_ROOT = cloudRoot;
  delete process.env.MEBULAR_CAPABILITY_TOKEN;
  const master = await new IdentityManager().generateUserMasterKey();
  app = new Mebular({
    storagePath: join(home, 'store.jsonl'),
    deviceId: 'device-pr3',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  service = new MemoryService(app);
  capabilityServer = await startHttpServer({
    home,
    app,
    service,
    config: {
      deviceId: 'device-pr3',
      memoryRuntime: { enabled: true },
      sync: { namespaces: [] },
      mcp: { http: { host: '127.0.0.1', port: 0, auth: 'none' } },
    },
    buildServer: () => ({ connect: async () => undefined, close: async () => undefined }),
    host: '127.0.0.1',
    port: 0,
    auth: 'none',
    manageMemoryRuntime: false,
    dependencies: { b1ReleaseGate: true },
  });
  base = `http://127.0.0.1:${capabilityServer.port}`;
  token = (await readCapabilityToken({ home, env: {} }))?.token;
  const dataDir = join(home, 'memory-runtime');
  sidecarLocal = new SidecarLocalLayer({ root: dataDir });
  await sidecarLocal.init();
  const client = new CapabilityClient({
    baseUrl: `${base}/internal/memory/v1`,
    token,
    dataDir,
    dependencies: { b1ReleaseGate: true, runtimeUnicodeSupported: true, runtimeUnicodeVersion: '15.1.0' },
    retries: 0,
    retryDelayMs: 0,
  });
  const config = defaultSidecarConfig();
  config.http.port = 0;
  settlement = new SettlementRuntime({
    config,
    local: sidecarLocal,
    client,
    identity: { cloudId: 'cl_test', profileId: 'default', hostId: 'h_test' },
    policy: defaultSidecarPolicy(),
    autoStartReplayer: false,
    dependencies: { b1ReleaseGate: true, runtimeUnicodeSupported: true, runtimeUnicodeVersion: '15.1.0' },
  });
  await settlement.init();
  sidecarServer = new SidecarServer({
    config,
    hostToken: 'host-token',
    identity: { cloudId: 'cl_test', profileId: 'default', hostId: 'h_test' },
    getStatus: () => settlement.statusSnapshot({
      mode: 'immersive',
      identity: { cloudId: 'cl_test', profileId: 'default', hostId: 'h_test' },
      capability: { reachable: true, version: 1, lastOkAt: null, error: null },
      model: { configured: 'heuristic', active: 'heuristic', degraded: false, reason: null },
      limits: {
        maxChunkBytes: config.limits.maxChunkBytes,
        maxContextTokens: config.limits.maxContextTokens,
        maxRecall: config.limits.maxRecall,
      },
      warnings: [],
    }),
    ingest: settlement,
    namespaces: settlement,
    getDegraded: () => settlement.degraded,
  });
  await sidecarServer.listen();
}, 120000);

afterAll(async () => {
  sidecarServer?.close?.().catch(() => undefined);
  settlement?.stop?.().catch(() => undefined);
  capabilityServer?.server?.closeAllConnections?.();
  await capabilityServer?.close?.().catch(() => undefined);
  await app?.shutdown?.().catch(() => undefined);
  if (savedCloudRoot === undefined) delete process.env.MEBULAR_CLOUD_ROOT;
  else process.env.MEBULAR_CLOUD_ROOT = savedCloudRoot;
  if (savedCapabilityToken === undefined) delete process.env.MEBULAR_CAPABILITY_TOKEN;
  else process.env.MEBULAR_CAPABILITY_TOKEN = savedCapabilityToken;
  if (home) await rm(home, { recursive: true, force: true }).catch(() => undefined);
}, 120000);

describe('B1 PR-3b plugin → real sidecar → real capability', () => {
  it('sends real host _h, writes record+detail through capability and acks spool', async () => {
    const homeDir = join(home, 'plugin-e2e-1');
    const fetchImpl = makePluginFetch(true);
    const { ctx, generateCalls } = makeCtx(candidateFromPrompt);
    ctx.__messages = [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'I use VS Code' }] }];
    const controller = createController({
      ctx,
      fetchImpl,
      env: {},
      homeDir,
      config: { runtimeUrl: sidecarServer.url, token: 'host-token' },
      b1ReleaseGate: true,
      runtimeUnicodeVersion: '15.1.0',
    });
    try {
      await controller.start();
      expect(controller.getStatus().selectedSource).toBe('host_b1');
      await controller.handleEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_e2e' } });
      await waitForCondition(() => generateCalls.length >= 1
        && fetchImpl.callsFor('/ingest').length >= 1
        && controller.spool.listEntries().length === 0);
      expect(generateCalls).toHaveLength(1);
      const ingest = fetchImpl.callsFor('/ingest');
      expect(ingest).toHaveLength(1);
      expect(ingest[0].body.extractor).toBe('host');
      expect(ingest[0].body.requestId).toMatch(/_h$/);
      expect(ingest[0].body.extraction.batchId).toMatch(/^b_/);
      expect(controller.spool.listEntries()).toHaveLength(0);
      const query = await postCapability('/query', {
        actor: { type: 'agent', agentId: 'opencode' },
        query: 'VS Code',
        domains: ['user'],
        limit: 10,
      });
      const records = query.body?.data?.records ?? [];
      expect(records.length).toBeGreaterThanOrEqual(1);
      expect(records[0].content.object).toContain('VS Code');
      expect(records[0].provenance?.evidenceStatus).toBe('verified');
    } finally {
      await controller.dispose();
    }
  }, 60000);

  it('awaits old sidecar without any extracting ingest, then resumes on restart with B1 sidecar', async () => {
    const homeDir = join(home, 'plugin-e2e-2');
    const oldFetch = makePluginFetch(false);
    const { ctx: oldCtx } = makeCtx(candidateFromPrompt);
    oldCtx.__messages = [{ id: 'u2', role: 'user', content: [{ type: 'text', text: 'I use VS Code' }] }];
    const first = createController({
      ctx: oldCtx,
      fetchImpl: oldFetch,
      env: {},
      homeDir,
      config: { runtimeUrl: sidecarServer.url, token: 'host-token' },
      b1ReleaseGate: true,
      runtimeUnicodeVersion: '15.1.0',
    });
    await first.start();
    expect(first.getStatus().selectedSource).toBe('awaiting_b1_sidecar');
    await first.handleEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_resume' } });
    await waitForCondition(() => first.spool.listEntries().length >= 1);
    await first.whenIdle();
    expect(oldFetch.callsFor('/ingest')).toHaveLength(0);
    const entries = first.spool.listEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].state).toBe('awaiting_b1_sidecar');
    const batchId = entries[0].batchId;
    await first.dispose();

    // Double restart while the sidecar still lacks B1: entry remains parked, zero ingest.
    const stillOldFetch = makePluginFetch(false);
    const { ctx: stillOldCtx } = makeCtx(candidateFromPrompt);
    stillOldCtx.__messages = [{ id: 'u2', role: 'user', content: [{ type: 'text', text: 'I use VS Code' }] }];
    const middle = createController({
      ctx: stillOldCtx,
      fetchImpl: stillOldFetch,
      env: {},
      homeDir,
      config: { runtimeUrl: sidecarServer.url, token: 'host-token' },
      b1ReleaseGate: true,
      runtimeUnicodeVersion: '15.1.0',
    });
    await middle.start();
    await middle.whenIdle();
    expect(middle.getStatus().selectedSource).toBe('awaiting_b1_sidecar');
    expect(stillOldFetch.callsFor('/ingest')).toHaveLength(0);
    expect(middle.spool.listEntries()).toHaveLength(1);
    expect(middle.spool.listEntries()[0].state).toBe('awaiting_b1_sidecar');
    expect(middle.spool.listEntries()[0].batchId).toBe(batchId);
    await middle.dispose();

    const newFetch = makePluginFetch(true);
    const { ctx: newCtx, generateCalls } = makeCtx(candidateFromPrompt);
    newCtx.__messages = [{ id: 'u2', role: 'user', content: [{ type: 'text', text: 'I use VS Code' }] }];
    const second = createController({
      ctx: newCtx,
      fetchImpl: newFetch,
      env: {},
      homeDir,
      config: { runtimeUrl: sidecarServer.url, token: 'host-token' },
      b1ReleaseGate: true,
      runtimeUnicodeVersion: '15.1.0',
    });
    try {
      await second.start();
      await waitForCondition(() => generateCalls.length >= 1
        && newFetch.callsFor('/ingest').length >= 1
        && second.spool.listEntries().length === 0);
      await second.whenIdle();
      expect(second.getStatus().selectedSource).toBe('host_b1');
      expect(generateCalls).toHaveLength(1);
      const ingest = newFetch.callsFor('/ingest');
      expect(ingest).toHaveLength(1);
      expect(ingest[0].body.requestId).toMatch(/_h$/);
      expect(ingest[0].body.extraction.batchId).toBe(batchId);
      expect(second.spool.listEntries()).toHaveLength(0);
    } finally {
      await second.dispose();
    }
  }, 60000);


  it('true cross-process E2E: real plugin/sidecar/capability/keyring over HTTP with SIGKILL restart, thread deletion fresh B1 and offline outbox replay', async () => {
    const root = process.cwd();
    const dataDir = join(home, 'memory-runtime');
    const script = String.raw`
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.env.E2E_ROOT;
const mode = process.env.E2E_MODE;
const dataDir = process.env.E2E_DATA_DIR;
const base = process.env.E2E_BASE || '';
const token = process.env.E2E_TOKEN || '';
const imp = (rel) => import(pathToFileURL(join(root, rel)).href);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(fn, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await sleep(20);
  }
  throw new Error('child wait timeout');
}
const { SidecarLocalLayer } = await imp('packages/memory-runtime/dist/sidecar/local-layer.js');
const { defaultSidecarConfig } = await imp('packages/memory-runtime/dist/sidecar/config.js');
const { defaultSidecarPolicy } = await imp('packages/memory-runtime/dist/sidecar/domains.js');
const { CapabilityClient } = await imp('packages/memory-runtime/dist/sidecar/capability-client.js');
const { SettlementRuntime } = await imp('packages/memory-runtime/dist/sidecar/settlement.js');
const { SidecarServer } = await imp('packages/memory-runtime/dist/sidecar/server.js');
const { IngestService } = await imp('packages/memory-runtime/dist/sidecar/ingest.js');
const { createController } = await imp('packages/opencode-plugin/index.js');
const local = new SidecarLocalLayer({ root: dataDir });
await local.init();
const emit = (kind, data) => console.log(kind + ' ' + JSON.stringify(data));
const keepAlive = setInterval(() => {}, 100000);

if (mode === 'plugin') {
  const config = defaultSidecarConfig();
  config.http.port = 0;
  const client = new CapabilityClient({
    baseUrl: base + '/internal/memory/v1',
    token,
    dataDir,
    dependencies: { b1ReleaseGate: true, runtimeUnicodeSupported: true, runtimeUnicodeVersion: '15.1.0' },
    retries: 0,
    retryDelayMs: 0,
  });
  const settlement = new SettlementRuntime({
    config, local, client,
    identity: { cloudId: 'cl_e2e', profileId: 'default', hostId: 'h_e2e' },
    policy: defaultSidecarPolicy(),
    autoStartReplayer: true,
    replayerIntervalMs: 100,
    dependencies: { b1ReleaseGate: true, runtimeUnicodeSupported: true, runtimeUnicodeVersion: '15.1.0' },
  });
  await settlement.init();
  const sidecarServer = new SidecarServer({
    config,
    hostToken: 'host-token',
    identity: { cloudId: 'cl_e2e', profileId: 'default', hostId: 'h_e2e' },
    getStatus: () => settlement.statusSnapshot({
      mode: 'immersive',
      identity: { cloudId: 'cl_e2e', profileId: 'default', hostId: 'h_e2e' },
      capability: { reachable: true, version: 1, lastOkAt: null, error: null },
      model: { configured: 'heuristic', active: 'heuristic', degraded: false, reason: null },
      limits: { maxChunkBytes: config.limits.maxChunkBytes, maxContextTokens: config.limits.maxContextTokens, maxRecall: config.limits.maxRecall },
      warnings: [],
    }),
    ingest: settlement,
    namespaces: settlement,
    getDegraded: () => settlement.degraded,
  });
  await sidecarServer.listen();
  emit('READY', { url: sidecarServer.url, pid: process.pid });
  const threadId = process.env.E2E_THREAD;
  const text = process.env.E2E_TEXT;
  const value = process.env.E2E_VALUE;
  const quote = process.env.E2E_QUOTE;
  const messageId = process.env.E2E_MESSAGE_ID;
  const pluginHome = process.env.E2E_PLUGIN_HOME;
  const calls = [];
  const B1_VERSION = {
    extractionContractVersions: ['b1'], evidenceSchemaVersion: 1,
    redactionPolicyVersions: ['b1-rules-1'], provenanceAuthorityVersion: 1,
    downstreamCapability: { provenanceAuthority: true, evidence: true, detailSpans: true },
  };
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/^\/memory-runtime\/v1/, '');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ path, body });
    const response = await fetch(url, init);
    if (path === '/version') {
      const original = await response.json();
      const data = original?.data ?? original;
      return { ok: true, status: 200, headers: {}, async json() { return { ...original, ok: true, data: { ...data, capabilities: { ...(data?.capabilities ?? {}), ...B1_VERSION } } }; } };
    }
    return response;
  };
  const generateCalls = [];
  const ctx = {
    app: { version: '2.2.0' }, options: {},
    session: {
      hook: async () => ({ dispose: async () => {} }),
      generate: async (input) => {
        generateCalls.push(input);
        const sourceChunkId = /"sourceChunkId":"(c_[0-9a-f]{40})"/u.exec(input.prompt)?.[1];
        return { text: JSON.stringify([{ kind: 'preference', data: { entity: 'user', preferenceType: 'editor', value }, evidence: [{ sourceChunkId, messageId, role: 'user', quote, quoteKind: 'quote' }] }]) };
      },
      context: async () => ctx.__messages ?? [],
      prompt: async () => { throw new Error('no prompt'); },
      synthetic: async () => { throw new Error('no synthetic'); },
      instructions: { entry: { put: async () => { throw new Error('no instructions'); } } },
    },
    event: {
      subscribe: async (options) => ({ async *[Symbol.asyncIterator]() {
        while (!options?.signal?.aborted) {
          await sleep(5);
          if (options?.signal?.aborted) break;
        }
      } }),
    },
    tool: { transform: async (callback) => { callback({ add: () => {}, namespace: () => {} }); return { dispose: async () => {} }; } },
  };
  ctx.__messages = [{ id: messageId, role: 'user', content: [{ type: 'text', text }] }];
  const controller = createController({
    ctx, fetchImpl, env: {}, homeDir: pluginHome,
    config: { runtimeUrl: sidecarServer.url, token: 'host-token' },
    b1ReleaseGate: true, runtimeUnicodeVersion: '15.1.0',
  });
  await controller.start();
  await controller.handleEvent({ type: 'session.execution.succeeded', data: { sessionID: threadId } });
  await waitUntil(() => generateCalls.length >= 1
    && calls.some((call) => call.path === '/ingest')
    && controller.spool.listEntries().length === 0, 25000);
  emit('DONE', {
    pid: process.pid,
    generate: generateCalls.length,
    ingests: calls.filter((call) => call.path === '/ingest').length,
    spool: controller.spool.listEntries().length,
    outbox: (await local.outbox.list()).length,
  });
  await new Promise(() => {});
} else if (mode === 'offline-enqueue') {
  const text = process.env.E2E_TEXT;
  const messageId = process.env.E2E_MESSAGE_ID;
  const threadId = process.env.E2E_THREAD;
  const contentHash = createHash('sha256').update(text, 'utf8').digest('hex');
  const { computeB1SourceChunkId } = await imp('packages/memory-runtime/dist/sidecar/evidence.js');
  const sourceChunkId = computeB1SourceChunkId({
    agentId: 'opencode', threadId, messageId, role: 'user', chunkIndex: 0, contentHash,
  });
  const config = defaultSidecarConfig();
  const ingest = new IngestService({
    config, local, client: null,
    identity: { cloudId: 'cl_e2e', profileId: 'default', hostId: 'h_e2e' },
    policy: defaultSidecarPolicy(),
    dependencies: { b1ReleaseGate: true, runtimeUnicodeSupported: true, runtimeUnicodeVersion: '15.1.0' },
  });
  await ingest.init();
  const result = await ingest.ingest({
    requestId: process.env.E2E_REQUEST_ID,
    agentId: 'opencode', threadId, extractor: 'host',
    extraction: { batchId: process.env.E2E_BATCH_ID },
    chunks: [{ role: 'user', text, messageId, chunkIndex: 0, sourceChunkId, at: Date.now() + 1000 }],
    candidates: [{ kind: 'preference', content: { entity: 'user', preferenceType: 'editor', value: 'Emacs' }, evidence: [{ sourceChunkId, messageId, role: 'user', quote: 'Emacs', quoteKind: 'quote' }] }],
  });
  const items = await local.outbox.list();
  emit('DONE', { pid: process.pid, queued: items.length, resultQueued: result.data.queued, metaO: items[0]?.meta?.originCreatedAt ?? null, batchId: items[0]?.meta?.batchId ?? null });
  await new Promise(() => {});
} else if (mode === 'outbox-replay') {
  const config = defaultSidecarConfig();
  config.http.port = 0;
  const client = new CapabilityClient({
    baseUrl: base + '/internal/memory/v1', token, dataDir,
    dependencies: { b1ReleaseGate: true, runtimeUnicodeSupported: true, runtimeUnicodeVersion: '15.1.0' },
    retries: 0, retryDelayMs: 0,
  });
  const settlement = new SettlementRuntime({
    config, local, client,
    identity: { cloudId: 'cl_e2e', profileId: 'default', hostId: 'h_e2e' },
    policy: defaultSidecarPolicy(),
    autoStartReplayer: true,
    replayerIntervalMs: 100,
    dependencies: { b1ReleaseGate: true, runtimeUnicodeSupported: true, runtimeUnicodeVersion: '15.1.0' },
  });
  await settlement.init();
  await waitUntil(async () => (await local.outbox.list()).length === 0
    && (await local.store.listStagingChunks({ includeExpired: true })).length === 0, 25000);
  emit('DONE', { pid: process.pid, outbox: (await local.outbox.list()).length, staging: (await local.store.listStagingChunks({ includeExpired: true })).length });
  await new Promise(() => {});
}
await new Promise(() => {});
`;
    const children = [];
    const runChild = (mode, env, waitForDone = true) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
        cwd: root,
        env: { ...process.env, E2E_ROOT: root, E2E_MODE: mode, E2E_DATA_DIR: dataDir, E2E_BASE: base, E2E_TOKEN: token, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(child);
      let out = '';
      let err = '';
      let donePayload = null;
      let ready = null;
      const finish = (value) => resolve({ child, ...value });
      child.stdout.on('data', (chunk) => {
        out += chunk.toString();
        for (const line of out.split('\n')) {
          if (line.startsWith('READY ')) {
            try { ready = JSON.parse(line.slice(6)); } catch { /* ignore */ }
          }
          if (line.startsWith('DONE ')) {
            try { donePayload = JSON.parse(line.slice(5)); } catch { /* ignore */ }
          }
        }
        if (!waitForDone && ready) finish({ ready, out, err, done: donePayload });
        if (waitForDone && donePayload) finish({ ready, out, err, done: donePayload });
      });
      child.stderr.on('data', (chunk) => { err += chunk.toString(); });
      child.on('exit', (code, signal) => {
        if (waitForDone && !donePayload) reject(new Error(`child ${mode} exited early code=${code} signal=${signal} out=${out} err=${err}`));
      });
      setTimeout(() => {
        if (waitForDone ? !donePayload : !ready) {
          child.kill('SIGKILL');
          reject(new Error(`child ${mode} timeout out=${out} err=${err}`));
        }
      }, 30000);
    });
    const killChild = (child) => new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) { resolve({ signal: child.signalCode }); return; }
      child.once('exit', (code, signal) => resolve({ code, signal }));
      child.kill('SIGKILL');
    });
    try {
      // Phase 1: fresh cross-process plugin -> sidecar -> real capability, then SIGKILL.
      const threadId = `ses_xproc_${Date.now().toString(36)}`;
      const phase1 = await runChild('plugin', {
        E2E_THREAD: threadId, E2E_TEXT: 'I use VS Code', E2E_VALUE: 'VS Code', E2E_QUOTE: 'VS Code',
        E2E_MESSAGE_ID: 'u_xproc_1', E2E_PLUGIN_HOME: join(home, 'xproc-plugin-1'),
      });
      expect(phase1.done.generate).toBe(1);
      expect(phase1.done.ingests).toBe(1);
      expect(phase1.done.spool).toBe(0);
      const killed1 = await killChild(phase1.child);
      expect(killed1.signal).toBe('SIGKILL');
      const secretPath = join(dataDir, 'provenance-attestation-secret');
      expect(existsSync(secretPath)).toBe(true);
      expect(statSync(secretPath).mode & 0o777).toBe(0o600);
      expect(existsSync(join(dataDir, 'extraction-batch-ledger.jsonl')) || existsSync(join(dataDir, 'deletion-ledger.jsonl'))).toBe(true);

      const nodesAfter1 = await app.storage.listNodes();
      const vsNode = nodesAfter1.find((node) => typeof node.deletedAt !== 'number'
        && node.type !== 'detail_record'
        && node.metadata?.provenance?.threadId === threadId
        && JSON.stringify(node.content ?? {}).includes('VS Code'));
      expect(vsNode).toBeTruthy();
      expect(nodesAfter1.some((node) => node.type === 'detail_record'
        && JSON.stringify(node.content ?? {}).includes('VS Code'))).toBe(true);

      // Delete the thread via real capability; sidecar mirror shares the real ledger file.
      const del = await postCapability('/delete', {
        actor: { type: 'user' }, ids: [vsNode.id], scope: 'thread', threadId,
      });
      expect(del.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 12));

      // Phase 2: SIGKILL restart same dataDir; fresh new-source B1 turn in deleted thread succeeds.
      const phase2 = await runChild('plugin', {
        E2E_THREAD: threadId, E2E_TEXT: 'I use Neovim', E2E_VALUE: 'Neovim', E2E_QUOTE: 'Neovim',
        E2E_MESSAGE_ID: 'u_xproc_2', E2E_PLUGIN_HOME: join(home, 'xproc-plugin-2'),
      });
      expect(phase2.done.generate).toBe(1);
      expect(phase2.done.ingests).toBe(1);
      expect(phase2.done.spool).toBe(0);
      const killed2 = await killChild(phase2.child);
      expect(killed2.signal).toBe('SIGKILL');
      const nodesAfter2 = await app.storage.listNodes();
      expect(nodesAfter2.some((node) => typeof node.deletedAt !== 'number'
        && node.type !== 'detail_record'
        && node.metadata?.provenance?.threadId === threadId
        && JSON.stringify(node.content ?? {}).includes('Neovim'))).toBe(true);
      expect(nodesAfter2.some((node) => node.type === 'detail_record'
        && typeof node.deletedAt !== 'number'
        && JSON.stringify(node.content ?? {}).includes('Neovim'))).toBe(true);

      // Phase 3: true offline outbox enqueue in separate OS process, SIGKILL, replay in another process.
      const outboxThread = `ses_xproc_outbox_${Date.now().toString(36)}`;
      const seed = await postCapability('/write', {
        actor: { type: 'user' }, threadId: outboxThread,
        items: [{
          clientItemId: nextId('ci_xproc_seed'), domain: 'user', kind: 'fact',
          content: { subject: 'user', predicate: 'note', object: nextId('outbox-seed') },
        }],
      });
      expect(seed.status).toBe(200);
      const seedId = seed.body.data.results[0].id;
      const delOutbox = await postCapability('/delete', {
        actor: { type: 'user' }, ids: [seedId], scope: 'thread', threadId: outboxThread,
      });
      expect(delOutbox.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 12));
      const batchId = nextId('b_xproc_outbox');
      const enqueue = await runChild('offline-enqueue', {
        E2E_THREAD: outboxThread, E2E_TEXT: 'I use Emacs', E2E_MESSAGE_ID: 'u_xproc_outbox',
        E2E_REQUEST_ID: nextId('req_xproc_outbox'), E2E_BATCH_ID: batchId,
      });
      expect(enqueue.done.resultQueued).toBe(true);
      expect(enqueue.done.queued).toBe(1);
      expect(enqueue.done.metaO).toBeGreaterThan(0);
      expect(enqueue.done.batchId).toBe(batchId);
      const killed3 = await killChild(enqueue.child);
      expect(killed3.signal).toBe('SIGKILL');
      const replay = await runChild('outbox-replay', {});
      expect(replay.done.outbox).toBe(0);
      expect(replay.done.staging).toBe(0);
      const killed4 = await killChild(replay.child);
      expect(killed4.signal).toBe('SIGKILL');
      const nodesAfterOutbox = await app.storage.listNodes();
      expect(nodesAfterOutbox.some((node) => typeof node.deletedAt !== 'number'
        && node.type !== 'detail_record'
        && node.metadata?.provenance?.threadId === outboxThread
        && JSON.stringify(node.content ?? {}).includes('Emacs'))).toBe(true);
    } finally {
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    }
  }, 120000);

});
