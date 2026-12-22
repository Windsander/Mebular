// B1 PR-3b real plugin → real sidecar → real capability end-to-end:
// host generate → persist candidates → host /ingest (`_h`) → capability
// /write+/detail → record+detail created → spool ack; plus restart recovery
// of an awaiting_b1_sidecar batch resumed after the sidecar advertises B1.

import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, MemoryService } from '@mebular/core';
import { startHttpServer } from '../../../packages/mcp/src/serve.mjs';
import { readCapabilityToken } from '../../../packages/mcp/src/memory-runtime-token.mjs';
import { CapabilityClient } from '../../../packages/memory-runtime/src/sidecar/capability-client.ts';
import { defaultSidecarConfig } from '../../../packages/memory-runtime/src/sidecar/config.ts';
import { defaultSidecarPolicy } from '../../../packages/memory-runtime/src/sidecar/domains.ts';
import { SidecarLocalLayer } from '../../../packages/memory-runtime/src/sidecar/local-layer.ts';
import { SettlementRuntime } from '../../../packages/memory-runtime/src/sidecar/settlement.ts';
import { SidecarServer } from '../../../packages/memory-runtime/src/sidecar/server.ts';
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
});
