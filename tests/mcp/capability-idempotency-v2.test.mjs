// 0.4 Capability Idempotency v2：L1 LRU + L2 SQLite 元数据、按路由重放、
// 降级/容量/HTTP body cap 与“记忆/同步不受影响”验收。
//
// 真实路径：真实 Mebular/MemoryService/GraphStore + 真实 HTTP 或真实 handler；
// SQLite 断言使用真实 better-sqlite3（Node 22/24）；原生模块不可用时跳过 L2 专属断言。
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import http from 'node:http';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, MemoryService } from '@mebular/core';
import { startHttpServer } from '../../packages/mcp/src/serve.mjs';
import { createMemoryCapabilityHandler } from '../../packages/mcp/src/memory-capability.mjs';
import {
  IDEMPOTENCY_L1_MAX_BYTES,
  IDEMPOTENCY_L1_MAX_ENTRY_BYTES,
  IDEMPOTENCY_L2_MAX_BYTES,
  IDEMPOTENCY_L2_MAX_ENTRY_BYTES,
  IDEMPOTENCY_L2_MAX_ROWS,
  createIdempotencyStore,
} from '../../packages/mcp/src/idempotency-store.mjs';
import { idempotencyScopeHash } from '../../packages/mcp/src/idempotency-replay.mjs';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';

const agent = { type: 'agent', agentId: 'opencode' };
const DAY = 24 * 60 * 60 * 1000;
const REQUIRE_SQLITE = process.env.MEBULAR_REQUIRE_SQLITE === '1';
const cleanups = [];
const savedEnv = {
  MEBULAR_CLOUD_ROOT: process.env.MEBULAR_CLOUD_ROOT,
  MEBULAR_CAPABILITY_IDEMPOTENCY_STORE: process.env.MEBULAR_CAPABILITY_IDEMPOTENCY_STORE,
};

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  if (savedEnv.MEBULAR_CLOUD_ROOT === undefined) delete process.env.MEBULAR_CLOUD_ROOT;
  else process.env.MEBULAR_CLOUD_ROOT = savedEnv.MEBULAR_CLOUD_ROOT;
  if (savedEnv.MEBULAR_CAPABILITY_IDEMPOTENCY_STORE === undefined) {
    delete process.env.MEBULAR_CAPABILITY_IDEMPOTENCY_STORE;
  } else {
    process.env.MEBULAR_CAPABILITY_IDEMPOTENCY_STORE = savedEnv.MEBULAR_CAPABILITY_IDEMPOTENCY_STORE;
  }
});

function unique(label) {
  return `${label}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function loadSqlite() {
  try {
    const module = await import('better-sqlite3');
    const Database = module.default ?? module;
    const probe = new Database(':memory:');
    probe.close();
    return Database;
  } catch (error) {
    if (REQUIRE_SQLITE) {
      throw new Error(`MEBULAR_REQUIRE_SQLITE=1 but better-sqlite3 is unavailable: ${error?.message ?? error}`);
    }
    return null;
  }
}

async function createApp(home, deviceId) {
  process.env.MEBULAR_CLOUD_ROOT = join(home, 'cloud');
  const master = await new IdentityManager().generateUserMasterKey();
  const app = new Mebular({
    storagePath: join(home, 'store.jsonl'),
    deviceId,
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  cleanups.push(async () => { await app.shutdown().catch(() => undefined); });
  return { app, service: new MemoryService(app) };
}

function fakeResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    end(body) { this.body = body; },
  };
}

async function createDirectHandler({
  home,
  deviceId = 'device-direct',
  now = () => Date.now(),
  env = {},
  service,
  app,
  storeOptions = {},
}) {
  const handler = createMemoryCapabilityHandler({
    home,
    getConfig: () => ({ memoryRuntime: { enabled: true }, deviceId }),
    getService: () => service,
    getApp: () => app,
    getIdentity: () => ({ userId: 'user', deviceId }),
    now,
    env: { ...process.env, ...env },
    idempotencyStoreOptions: storeOptions,
  });
  cleanups.push(async () => { await handler.dispose(); });
  await handler.prepare();
  const token = (await readCapabilityToken({ home, env: {} }))?.token;
  expect(typeof token).toBe('string');
  return { handler, token };
}

async function callCapability(handler, token, path, body, { key, method = 'POST' } = {}) {
  const res = fakeResponse();
  const headers = {
    authorization: `Bearer ${token}`,
    host: '127.0.0.1',
    ...(key ? { 'idempotency-key': key } : {}),
  };
  const returned = await handler({
    req: { method, socket: { remoteAddress: '127.0.0.1' }, headers },
    res,
    url: new URL(`http://127.0.0.1/internal/memory/v1${path}`),
    body: body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)),
    bodyError: null,
  });
  expect(returned).toBe(true);
  return { status: res.statusCode, headers: res.headers, json: JSON.parse(res.body) };
}

function writeBody(items, extra = {}) {
  return { actor: agent, ...extra, items };
}

function observationItem(marker, extra = {}) {
  return {
    clientItemId: unique('cand_idem_v2'),
    domain: 'agent:opencode',
    kind: 'observation',
    content: { content: marker },
    provenance: { source: 'runtime', extractor: 'heuristic' },
    ...extra,
  };
}

async function createHttpServer({ home, deviceId = 'device-http', app = null, service = null }) {
  const server = await startHttpServer({
    home,
    app,
    service,
    config: {
      deviceId,
      memoryRuntime: { enabled: true },
      sync: { namespaces: [] },
      mcp: { http: { host: '127.0.0.1', port: 0, auth: 'none' } },
    },
    buildServer: () => ({ connect: async () => undefined, close: async () => undefined }),
    host: '127.0.0.1',
    port: 0,
    auth: 'none',
  });
  cleanups.push(async () => { await server.close().catch(() => undefined); });
  return {
    server,
    close: () => server.close(),
    base: `http://127.0.0.1:${server.port}`,
    token: (await readCapabilityToken({ home, env: {} }))?.token,
  };
}

function httpRequest(base, path, { method = 'GET', body, token, headers = {} } = {}) {
  const url = new URL(`${base}${path}`);
  const payload = body === undefined ? undefined : (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)));
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method,
      headers: {
        ...(payload ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, text, body: json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** 发 headers/部分 body 但故意不 end；用于证明 413 不等完整 body。 */
function earlyRequest(base, path, { token, headers = {}, chunks = [], end = false } = {}) {
  const url = new URL(`${base}${path}`);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method: 'POST',
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
    }, (res) => {
      const received = [];
      res.on('data', (chunk) => received.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(received).toString('utf-8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        req.destroy();
        resolve({ status: res.statusCode, headers: res.headers, text, body: json });
      });
    });
    req.on('error', reject);
    for (const chunk of chunks) req.write(chunk);
    if (end) req.end();
    else req.flushHeaders();
  });
}

async function readMaybe(path) {
  try { return await readFile(path); } catch { return Buffer.alloc(0); }
}

function recordFor({ scopeHash, now, ttl = DAY, resultRef = { data: { value: 1 } }, route = 'write', idemKey = 'k' }) {
  return {
    scopeHash,
    deviceId: 'device-store',
    agentId: 'agent:opencode',
    route,
    idemKey,
    requestHash: unique('hash'),
    resultKind: 'receipt',
    resultRef,
    warnings: [],
    degraded: false,
    createdAt: now,
    expiresAt: now + ttl,
  };
}

// ---------- 真实 HTTP：重放/冲突/重启/指标 ----------

describe('capability 幂等 v2：HTTP 重放与重启', () => {
  it('同 key 同 body 命中不 execute；LRU 命中与响应头 replay/miss/conflict', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-http-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const { app, service } = await createApp(home, 'device-idem-http');
    const { base, token } = await createHttpServer({ home, app, service, deviceId: 'device-idem-http' });
    const key = unique('idem-http-key');
    const marker = unique('idem-http-marker');
    const body = writeBody([observationItem(marker)]);

    const first = await httpRequest(base, '/internal/memory/v1/write', { method: 'POST', token, body, headers: { 'idempotency-key': key } });
    expect(first.status).toBe(200);
    expect(first.body.data.replayed).toBe(false);
    expect(first.headers['x-mebular-idempotency']).toBe('miss');
    const id = first.body.data.results[0].id;

    const spy = jest.spyOn(service, 'writeRecords');
    try {
      const replay = await httpRequest(base, '/internal/memory/v1/write', { method: 'POST', token, body, headers: { 'idempotency-key': key } });
      expect(replay.status).toBe(200);
      expect(replay.body.data.replayed).toBe(true);
      expect(replay.body.data.results[0].id).toBe(id);
      expect(replay.headers['x-mebular-idempotency']).toBe('replay');
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }

    const conflict = await httpRequest(base, '/internal/memory/v1/write', {
      method: 'POST',
      token,
      body: writeBody([observationItem(unique('different-marker'))]),
      headers: { 'idempotency-key': key },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('idempotency_conflict');
    expect(conflict.headers['x-mebular-idempotency']).toBe('conflict');

    // secret 形状的 clientItemId 可以出现在首次业务响应，但不得落 DB/WAL，
    // 重放时必须脱敏；普通 opaque id 的重放语义不变。
    const secretId = 'sk-idem-secret-abcdefghij';
    const secretKey = unique('idem-secret-key');
    const secretBody = writeBody([observationItem(unique('secret-marker'), { clientItemId: secretId })]);
    const secretFirst = await httpRequest(base, '/internal/memory/v1/write', {
      method: 'POST', token, body: secretBody, headers: { 'idempotency-key': secretKey },
    });
    expect(secretFirst.status).toBe(200);
    const secretReplay = await httpRequest(base, '/internal/memory/v1/write', {
      method: 'POST', token, body: secretBody, headers: { 'idempotency-key': secretKey },
    });
    expect(secretReplay.status).toBe(200);
    expect(secretReplay.body.data.replayed).toBe(true);
    expect(secretReplay.text).not.toContain(secretId);
    expect(secretReplay.body.data.results[0].clientItemId).toBe('[redacted]');
    const dbPath = join(home, 'memory-runtime', 'capability-idempotency.sqlite');
    if (existsSync(dbPath)) {
      const dbBytes = [
        await readMaybe(dbPath),
        await readMaybe(`${dbPath}-wal`),
        await readMaybe(`${dbPath}-shm`),
      ].map((entry) => entry.toString('latin1')).join('\n');
      expect(dbBytes).not.toContain(secretId);
    }

    const normalId = unique('cand_normal_idem');
    const normalKey = unique('idem-normal-key');
    const normalBody = writeBody([observationItem(unique('normal-marker'), { clientItemId: normalId })]);
    const normalFirst = await httpRequest(base, '/internal/memory/v1/write', {
      method: 'POST', token, body: normalBody, headers: { 'idempotency-key': normalKey },
    });
    expect(normalFirst.status).toBe(200);
    const normalReplay = await httpRequest(base, '/internal/memory/v1/write', {
      method: 'POST', token, body: normalBody, headers: { 'idempotency-key': normalKey },
    });
    expect(normalReplay.status).toBe(200);
    expect(normalReplay.body.data.replayed).toBe(true);
    expect(normalReplay.body.data.results[0].clientItemId).toBe(normalId);

    const status = await httpRequest(base, '/internal/memory/v1/status?actor=user&includeCounts=false', { token });
    expect(status.status).toBe(200);
    const store = status.body.data.idempotency.store;
    expect(store.mode).toBe(store.sqlite.enabled ? 'sqlite' : 'lru');
    expect(store.lru.maxSizeBytes).toBe(IDEMPOTENCY_L1_MAX_BYTES);
    expect(store.lru.maxEntryBytes).toBe(IDEMPOTENCY_L1_MAX_ENTRY_BYTES);
    expect(store.sqlite.maxBytes).toBe(IDEMPOTENCY_L2_MAX_BYTES);
    expect(store.sqlite.maxRows).toBe(IDEMPOTENCY_L2_MAX_ROWS);
    expect(store.sqlite.maxEntryBytes).toBe(IDEMPOTENCY_L2_MAX_ENTRY_BYTES);
    expect(JSON.stringify(store)).not.toContain(home);
    expect(store.sqlite).not.toHaveProperty('path');
  });

  it('重启后 SQLite 命中；关闭 L1 仍按 scope_hash 重放', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-restart-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const { app, service } = await createApp(home, 'device-idem-restart');
    const key = unique('idem-restart-key');
    const marker = unique('idem-restart-marker');
    const body = writeBody([observationItem(marker)]);

    const firstServer = await createHttpServer({ home, app, service, deviceId: 'device-idem-restart' });
    const first = await httpRequest(firstServer.base, '/internal/memory/v1/write', {
      method: 'POST', token: firstServer.token, body, headers: { 'idempotency-key': key },
    });
    expect(first.status).toBe(200);
    const id = first.body.data.results[0].id;
    await firstServer.close();
    if (!existsSync(join(home, 'memory-runtime', 'capability-idempotency.sqlite'))) {
      // Node 26/ABI 不匹配：L1-only，重启持久化不适用；降级由 store 测试覆盖。
      return;
    }

    const secondServer = await createHttpServer({ home, app, service, deviceId: 'device-idem-restart' });
    const spy = jest.spyOn(service, 'writeRecords');
    try {
      const replay = await httpRequest(secondServer.base, '/internal/memory/v1/write', {
        method: 'POST', token: secondServer.token, body, headers: { 'idempotency-key': key },
      });
      expect(replay.status).toBe(200);
      expect(replay.body.data.replayed).toBe(true);
      expect(replay.body.data.results[0].id).toBe(id);
      expect(replay.headers['x-mebular-idempotency']).toBe('replay');
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    const conflict = await httpRequest(secondServer.base, '/internal/memory/v1/write', {
      method: 'POST',
      token: secondServer.token,
      body: writeBody([observationItem(unique('restart-different'))]),
      headers: { 'idempotency-key': key },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('idempotency_conflict');
    expect(conflict.headers['x-mebular-idempotency']).toBe('conflict');
  });

  it('token 轮换不影响 key scope：旧 token 的键可用新 token 重放', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-token-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const { app, service } = await createApp(home, 'device-idem-token');
    const handler = createMemoryCapabilityHandler({
      home,
      getConfig: () => ({ memoryRuntime: { enabled: true }, deviceId: 'device-idem-token' }),
      getService: () => service,
      getApp: () => app,
      getIdentity: () => ({ userId: 'user', deviceId: 'device-idem-token' }),
    });
    cleanups.push(async () => { await handler.dispose(); });
    await handler.prepare();
    const token1 = (await readCapabilityToken({ home, env: {} }))?.token;
    const key = unique('idem-token-key');
    const body = writeBody([observationItem(unique('idem-token-marker'))]);
    const first = await callCapability(handler, token1, '/write', body, { key });
    expect(first.status).toBe(200);
    const id = first.json.data.results[0].id;

    await handler.revoke();
    await handler.prepare();
    const token2 = (await readCapabilityToken({ home, env: {} }))?.token;
    expect(token2).not.toBe(token1);
    const replay = await callCapability(handler, token2, '/write', body, { key });
    expect(replay.status).toBe(200);
    expect(replay.json.data.replayed).toBe(true);
    expect(replay.json.data.results[0].id).toBe(id);
  });

  it('close() 热禁用停止 maintenance timer 并关闭 SQLite；prepare() 可重开并 L2 重放', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-close-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const { app, service } = await createApp(home, 'device-idem-close');
    let callback = null;
    const timer = { unref: jest.fn() };
    const clearIntervalFn = jest.fn();
    const handler = createMemoryCapabilityHandler({
      home,
      getConfig: () => ({ memoryRuntime: { enabled: true }, deviceId: 'device-idem-close' }),
      getService: () => service,
      getApp: () => app,
      getIdentity: () => ({ userId: 'user', deviceId: 'device-idem-close' }),
      idempotencyMaintenanceIntervalMs: 1000,
      setIntervalFn: (fn) => {
        callback = fn;
        return timer;
      },
      clearIntervalFn,
    });
    cleanups.push(async () => { await handler.dispose(); });
    await handler.prepare();
    await handler.idempotencyIdle();
    expect(callback).not.toBeNull();
    expect(handler.idempotencyMaintenance().running).toBe(true);
    const token = (await readCapabilityToken({ home, env: {} }))?.token;
    const key = unique('close-key');
    const body = writeBody([observationItem(unique('close-marker'))]);
    const first = await callCapability(handler, token, '/write', body, { key });
    expect(first.status).toBe(200);
    const sqliteBeforeClose = handler.idempotencyStoreStatus().mode === 'sqlite';

    const closeStarted = Date.now();
    await handler.close({ timeoutMs: 2000 });
    expect(Date.now() - closeStarted).toBeLessThan(5000);
    expect(handler.idempotencyMaintenance().running).toBe(false);
    expect(clearIntervalFn).toHaveBeenCalledWith(timer);
    expect(handler.idempotencyStoreStatus().sqlite.enabled).toBe(false);
    expect(handler.idempotencyStoreStatus().lru.entries).toBe(0);
    expect(await readCapabilityToken({ home, env: {} })).toBeNull();
    const dbPath = join(home, 'memory-runtime', 'capability-idempotency.sqlite');
    if (sqliteBeforeClose) {
      // Windows-safe：close 后连接必须释放，DB 文件可重命名（EBUSY 会在此失败）。
      const moved = `${dbPath}.close-check`;
      await rename(dbPath, moved);
      await rename(moved, dbPath);
    }

    await handler.prepare();
    expect(handler.idempotencyMaintenance().running).toBe(true);
    const token2 = (await readCapabilityToken({ home, env: {} }))?.token;
    expect(token2).not.toBe(token);
    const replay = await callCapability(handler, token2, '/write', body, { key });
    expect(replay.status).toBe(200);
    if (sqliteBeforeClose) {
      expect(handler.idempotencyStoreStatus().mode).toBe('sqlite');
      expect(replay.json.data.replayed).toBe(true);
      expect(replay.json.data.results[0].id).toBe(first.json.data.results[0].id);
    } else {
      expect(replay.json.data.replayed).toBe(false);
    }
    await handler.dispose();
    await handler.dispose();
    if (sqliteBeforeClose) {
      const movedAfterDispose = `${dbPath}.dispose-check`;
      await rename(dbPath, movedAfterDispose);
      await rename(movedAfterDispose, dbPath);
    }
  });

  it('TTL 过期视为新请求；相同 key/body 会重新执行', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-ttl-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const { app, service } = await createApp(home, 'device-idem-ttl');
    let clock = Date.UTC(2026, 0, 1);
    const { handler, token } = await createDirectHandler({
      home, deviceId: 'device-idem-ttl', app, service, now: () => clock,
    });
    const key = unique('idem-ttl-key');
    const body = writeBody([observationItem(unique('idem-ttl-marker'))]);
    const first = await callCapability(handler, token, '/write', body, { key });
    expect(first.status).toBe(200);
    expect(first.json.data.replayed).toBe(false);

    clock += DAY + 1000;
    const second = await callCapability(handler, token, '/write', body, { key });
    expect(second.status).toBe(200);
    expect(second.json.data.replayed).toBe(false);
    expect(second.headers['x-mebular-idempotency']).toBe('miss');
    const third = await callCapability(handler, token, '/write', body, { key });
    expect(third.status).toBe(200);
    expect(third.json.data.replayed).toBe(true);
    expect(third.json.data.results[0].id).toBe(second.json.data.results[0].id);
    expect(third.headers['x-mebular-idempotency']).toBe('replay');
  });
});

// ---------- 按路由重放 ----------

describe('capability 幂等 v2：按路由重建响应', () => {
  it('update 直接回 receipt；delete/archive/retire 直接回 id 列表且不 execute', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-routes-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const { app, service } = await createApp(home, 'device-idem-routes');
    const { handler, token } = await createDirectHandler({ home, deviceId: 'device-idem-routes', app, service });

    const created = await callCapability(handler, token, '/write', writeBody([observationItem(unique('update-record'))]));
    const id = created.json.data.results[0].id;
    const updateKey = unique('update-key');
    const updateBody = { actor: agent, items: [{ id, patch: { tags: ['idem-updated'] } }] };
    const updateFirst = await callCapability(handler, token, '/update', updateBody, { key: updateKey });
    expect(updateFirst.status).toBe(200);
    expect(updateFirst.json.data.results[0]).toMatchObject({ id, status: 'updated' });
    const updateSpy = jest.spyOn(service, 'updateRecord');
    try {
      const updateReplay = await callCapability(handler, token, '/update', updateBody, { key: updateKey });
      expect(updateReplay.status).toBe(200);
      expect(updateReplay.json.data.replayed).toBe(true);
      expect(updateReplay.json.data.results[0].id).toBe(id);
      expect(updateSpy).not.toHaveBeenCalled();
    } finally {
      updateSpy.mockRestore();
    }

    const deleteTarget = await callCapability(handler, token, '/write', writeBody([observationItem(unique('delete-record'))]));
    const deleteId = deleteTarget.json.data.results[0].id;
    const deleteKey = unique('delete-key');
    const deleteBody = { actor: agent, ids: [deleteId] };
    const deleteFirst = await callCapability(handler, token, '/delete', deleteBody, { key: deleteKey });
    expect(deleteFirst.status).toBe(200);
    expect(deleteFirst.json.data.deleted).toContain(deleteId);
    const deleteSpy = jest.spyOn(service, 'delete');
    try {
      const deleteReplay = await callCapability(handler, token, '/delete', deleteBody, { key: deleteKey });
      expect(deleteReplay.status).toBe(200);
      expect(deleteReplay.json.data.replayed).toBe(true);
      expect(deleteReplay.json.data.deleted).toContain(deleteId);
      expect(deleteReplay.json.data.partial).toBe(false);
      expect(deleteSpy).not.toHaveBeenCalled();
    } finally {
      deleteSpy.mockRestore();
    }

    const archiveTarget = await callCapability(handler, token, '/write', writeBody([observationItem(unique('archive-record'))]));
    const archiveId = archiveTarget.json.data.results[0].id;
    const archiveKey = unique('archive-key');
    const archiveBody = { actor: agent, ids: [archiveId] };
    const archiveFirst = await callCapability(handler, token, '/archive', archiveBody, { key: archiveKey });
    expect(archiveFirst.status).toBe(200);
    const archiveSpy = jest.spyOn(service, 'archive');
    try {
      const archiveReplay = await callCapability(handler, token, '/archive', archiveBody, { key: archiveKey });
      expect(archiveReplay.status).toBe(200);
      expect(archiveReplay.json.data.replayed).toBe(true);
      expect(archiveReplay.json.data.archived).toContain(archiveId);
      expect(archiveSpy).not.toHaveBeenCalled();
    } finally {
      archiveSpy.mockRestore();
    }

    const retireTarget = await callCapability(handler, token, '/write', writeBody([{
      ...observationItem(unique('retire-record')),
      kind: 'fact',
      content: { subject: 'idem', predicate: 'retire', object: unique('rt'), confidence: 0.9 },
    }]));
    const retireId = retireTarget.json.data.results[0].id;
    const retireKey = unique('retire-key');
    const retireBody = { actor: agent, ids: [retireId] };
    const retireFirst = await callCapability(handler, token, '/retire', retireBody, { key: retireKey });
    expect(retireFirst.status).toBe(200);
    expect(retireFirst.json.data.retired).toContain(retireId);
    const retireSpy = jest.spyOn(service, 'retireRecords');
    try {
      const retireReplay = await callCapability(handler, token, '/retire', retireBody, { key: retireKey });
      expect(retireReplay.status).toBe(200);
      expect(retireReplay.json.data.replayed).toBe(true);
      expect(retireReplay.json.data.retired).toContain(retireId);
      expect(retireSpy).not.toHaveBeenCalled();
    } finally {
      retireSpy.mockRestore();
    }
  });

  it('detail write/delete 走 receipt/ids；命中不 execute', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-detail-routes-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const { app, service } = await createApp(home, 'device-idem-detail-routes');
    const { handler, token } = await createDirectHandler({ home, deviceId: 'device-idem-detail-routes', app, service });
    const record = await callCapability(handler, token, '/write', writeBody([observationItem(unique('detail-target'))]));
    const recordId = record.json.data.results[0].id;
    const detailBody = {
      actor: agent,
      op: 'write',
      items: [{
        clientItemId: unique('detail_cand'),
        domain: 'agent:opencode',
        detailKind: 'raw_chunk',
        role: 'user',
        recordIds: [recordId],
        text: 'idempotent detail body',
      }],
    };
    const detailKey = unique('detail-write-key');
    const detailFirst = await callCapability(handler, token, '/detail', detailBody, { key: detailKey });
    expect(detailFirst.status).toBe(200);
    const detailId = detailFirst.json.data.results[0].id;
    const detailSpy = jest.spyOn(service, 'writeDetails');
    try {
      const detailReplay = await callCapability(handler, token, '/detail', detailBody, { key: detailKey });
      expect(detailReplay.status).toBe(200);
      expect(detailReplay.json.data.replayed).toBe(true);
      expect(detailReplay.json.data.results[0].id).toBe(detailId);
      expect(detailSpy).not.toHaveBeenCalled();
    } finally {
      detailSpy.mockRestore();
    }

    const deleteBody = { actor: agent, op: 'delete', ids: [detailId], reason: 'user_requested' };
    const deleteKey = unique('detail-delete-key');
    const deleteFirst = await callCapability(handler, token, '/detail', deleteBody, { key: deleteKey });
    expect(deleteFirst.status).toBe(200);
    expect(deleteFirst.json.data.deleted).toContain(detailId);
    const deleteSpy = jest.spyOn(service, 'deleteDetails');
    try {
      const deleteReplay = await callCapability(handler, token, '/detail', deleteBody, { key: deleteKey });
      expect(deleteReplay.status).toBe(200);
      expect(deleteReplay.json.data.replayed).toBe(true);
      expect(deleteReplay.json.data.deleted).toContain(detailId);
      expect(deleteSpy).not.toHaveBeenCalled();
    } finally {
      deleteSpy.mockRestore();
    }
  });

  it('sync 只回计数；命中不再次触发同步', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-sync-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    let syncCalls = 0;
    const service = {
      syncStatus: async () => ({ running: true, pendingEventCount: 2, lastSyncAt: 1, isSyncing: false }),
      sync: async () => {
        syncCalls += 1;
        return { peerDeviceId: 'peer-1', receivedEvents: 3, sentEvents: 2, duplicates: 1, conflicts: [{}], durationMs: 9 };
      },
    };
    const { handler, token } = await createDirectHandler({ home, deviceId: 'device-idem-sync', service });
    const key = unique('sync-key');
    const body = { action: 'now', peerId: 'peer-1', waitMs: 100 };
    const first = await callCapability(handler, token, '/sync', body, { key });
    expect(first.status).toBe(200);
    expect(first.json.data).toMatchObject({ synced: true, applied: 3, pushed: 2, duplicates: 1, conflicts: 1, tookMs: 9 });
    expect(syncCalls).toBe(1);
    const replay = await callCapability(handler, token, '/sync', body, { key });
    expect(replay.status).toBe(200);
    expect(replay.json.data.replayed).toBe(true);
    expect(replay.json.data).toMatchObject({ applied: 3, pushed: 2, conflicts: 1 });
    expect(syncCalls).toBe(1);
  });

  it('checkpoint 用 nodeId+revision 重建；删除/过期→409，临时读失败→503；detail get/list 不幂等', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-checkpoint-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const { app, service } = await createApp(home, 'device-idem-checkpoint');
    const { handler, token } = await createDirectHandler({ home, deviceId: 'device-idem-checkpoint', app, service });
    const threadId = unique('th_idem_ckpt');
    const domain = `task:${threadId}`;
    const state = (goal) => ({
      schema: 2,
      contentMode: 'structured',
      task: { key: domain, threadId, fleetTaskId: null },
      goal,
      constraints: [],
      decisions: [],
      progress: { done: [], doing: [], blocked: [] },
      nextSteps: [],
      files: [],
      openQuestions: [],
      references: { recordIds: [], detailIds: [], messageIds: [], fleetTaskId: null, urls: [] },
    });
    const checkpointBody = (goal, expiresAt = 0, extra = {}) => ({
      actor: agent,
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId,
      domain,
      state: state(goal),
      expectedRevision: 0,
      expiresAt,
      ...extra,
    });
    const key = unique('checkpoint-key');
    const warningMarker = 'LEAK_MARKER_checkpoint_warning_9f3a';
    const body = checkpointBody('checkpoint replay', 0, { warnings: [warningMarker] });
    const first = await callCapability(handler, token, '/internal-object', body, { key });
    expect(first.status).toBe(200);
    const objectId = first.json.data.object.id;
    expect(first.json.data.object.revision).toBe(1);
    const sqlite = await loadSqlite();
    if (sqlite) {
      const db = new sqlite(join(home, 'memory-runtime', 'capability-idempotency.sqlite'), { readonly: true });
      try {
        const rows = db.prepare('SELECT result_kind, result_ref, warnings FROM capability_idempotency WHERE route = ?').all('internal-object');
        expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) {
          expect(row.result_kind).toBe('internal_object');
          expect(row.result_ref).toContain(objectId);
          expect(row.result_ref).not.toContain('checkpoint replay');
          expect(row.result_ref).not.toContain('"state"');
          expect(row.warnings).not.toContain(warningMarker);
        }
      } finally {
        db.close();
      }
      const runtimeDir = join(home, 'memory-runtime');
      const dbBytes = [
        await readMaybe(join(runtimeDir, 'capability-idempotency.sqlite')),
        await readMaybe(join(runtimeDir, 'capability-idempotency.sqlite-wal')),
        await readMaybe(join(runtimeDir, 'capability-idempotency.sqlite-shm')),
      ].map((entry) => entry.toString('latin1')).join('\n');
      expect(dbBytes).not.toContain(warningMarker);
    }

    const createSpy = jest.spyOn(app.graph, 'createNode');
    try {
      const replay = await callCapability(handler, token, '/internal-object', body, { key });
      expect(replay.status).toBe(200);
      expect(replay.json.data.replayed).toBe(true);
      expect(replay.json.data.object).toMatchObject({ id: objectId, revision: 1 });
      expect(replay.json.warnings).not.toContain(warningMarker);
      expect(replay.headers['x-mebular-idempotency']).toBe('replay');
      expect(createSpy).not.toHaveBeenCalled();
    } finally {
      createSpy.mockRestore();
    }

    // 新 handler（新 L1）仍从 SQLite 重建；revision 不符则永久 409。
    if (handler.idempotencyStoreStatus().mode === 'sqlite') {
      const l2Handler = await createDirectHandler({ home, deviceId: 'device-idem-checkpoint', app, service });
      const l2Replay = await callCapability(l2Handler.handler, l2Handler.token, '/internal-object', body, { key });
      expect(l2Replay.status).toBe(200);
      expect(l2Replay.json.data.replayed).toBe(true);
      expect(l2Replay.json.data.object.id).toBe(objectId);
    }
    const nodeBeforeTamper = await app.graph.getNode(objectId);
    await app.graph.updateNode(objectId, {
      metadata: {
        ...(nodeBeforeTamper.metadata ?? {}),
        internalObject: {
          ...(nodeBeforeTamper.metadata?.internalObject ?? {}),
          revision: 99,
        },
      },
    });
    const revisionMismatch = await callCapability(handler, token, '/internal-object', body, { key });
    expect(revisionMismatch.status).toBe(409);
    expect(revisionMismatch.json.error.code).toBe('replay_unavailable');

    await app.graph.deleteNode(objectId);
    const deletedReplay = await callCapability(handler, token, '/internal-object', body, { key });
    expect(deletedReplay.status).toBe(409);
    expect(deletedReplay.json.error.code).toBe('replay_unavailable');
    expect(deletedReplay.headers['x-mebular-idempotency']).toBe('unavailable');

    const expiredThread = unique('th_idem_expired');
    const expiredDomain = `task:${expiredThread}`;
    const expiredState = { ...state('expired'), task: { key: expiredDomain, threadId: expiredThread, fleetTaskId: null } };
    const expiredKey = unique('checkpoint-expired-key');
    const expiredBody = {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId: expiredThread,
      domain: expiredDomain,
      state: expiredState,
      expectedRevision: 0,
      expiresAt: Date.now() - 1000,
    };
    const expiredFirst = await callCapability(handler, token, '/internal-object', expiredBody, { key: expiredKey });
    expect(expiredFirst.status).toBe(200);
    const expiredReplay = await callCapability(handler, token, '/internal-object', expiredBody, { key: expiredKey });
    expect(expiredReplay.status).toBe(409);
    expect(expiredReplay.json.error.code).toBe('replay_unavailable');

    const transientThread = unique('th_idem_transient');
    const transientDomain = `task:${transientThread}`;
    const transientState = { ...state('transient'), task: { key: transientDomain, threadId: transientThread, fleetTaskId: null } };
    const transientKey = unique('checkpoint-transient-key');
    const transientBody = {
      actor: agent,
      kind: 'context_checkpoint',
      op: 'upsert',
      agentId: 'opencode',
      threadId: transientThread,
      domain: transientDomain,
      state: transientState,
      expectedRevision: 0,
      expiresAt: 0,
    };
    const transientFirst = await callCapability(handler, token, '/internal-object', transientBody, { key: transientKey });
    expect(transientFirst.status).toBe(200);
    const transientNodeId = transientFirst.json.data.object.id;
    const originalGetNode = app.graph.getNode.bind(app.graph);
    const getNodeSpy = jest.spyOn(app.graph, 'getNode').mockImplementation(async (id) => {
      if (id === transientNodeId) throw new Error('synthetic transient graph read failure');
      return originalGetNode(id);
    });
    try {
      const transientReplay = await callCapability(handler, token, '/internal-object', transientBody, { key: transientKey });
      expect(transientReplay.status).toBe(503);
      expect(transientReplay.json.error.code).toBe('replay_unavailable');
      expect(transientReplay.json.error.retryable).toBe(true);
      expect(transientReplay.headers['x-mebular-idempotency']).toBe('unavailable');
    } finally {
      getNodeSpy.mockRestore();
    }
    const recovered = await callCapability(handler, token, '/internal-object', transientBody, { key: transientKey });
    expect(recovered.status).toBe(200);
    expect(recovered.json.data.replayed).toBe(true);

    const detailGetKey = unique('detail-get-key');
    const detailGetBody = { actor: agent, op: 'get', id: 'missing-detail' };
    const detailFirst = await callCapability(handler, token, '/detail', detailGetBody, { key: detailGetKey });
    const detailSecond = await callCapability(handler, token, '/detail', detailGetBody, { key: detailGetKey });
    expect(detailFirst.status).toBe(404);
    expect(detailSecond.status).toBe(404);
    expect(detailSecond.json.data?.replayed).toBeUndefined();

    const detailListKey = unique('detail-list-key');
    const detailListBody = { actor: agent, op: 'list', domains: ['agent:opencode'], limit: 5 };
    const listFirst = await callCapability(handler, token, '/detail', detailListBody, { key: detailListKey });
    const listSecond = await callCapability(handler, token, '/detail', detailListBody, { key: detailListKey });
    expect(listFirst.status).toBe(200);
    expect(listSecond.status).toBe(200);
    expect(listSecond.json.data.replayed).toBeUndefined();
    expect(listSecond.headers['x-mebular-idempotency']).toBeUndefined();
  });
});

// ---------- 存储边界与降级 ----------

describe('capability 幂等 v2：L1/L2 边界与降级', () => {
  it('CI matrix 要求真实 SQLite 可用（MEBULAR_REQUIRE_SQLITE=1）', async () => {
    if (!REQUIRE_SQLITE) return;
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-require-sqlite-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const store = createIdempotencyStore({ home });
    cleanups.push(async () => { await store.close(); });
    await store.open();
    expect(store.status()).toMatchObject({
      mode: 'sqlite',
      sqlite: { enabled: true, reason: null },
    });
  });

  it('L1 淘汰后 SQLite 命中；L2 容量按 created_at 淘汰且 entry >512KiB 不落库', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-store-cap-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const now = Date.now();
    const store = createIdempotencyStore({
      home,
      now: () => now,
      l1MaxBytes: 900,
      l2MaxRows: 2,
      l2MaxBytes: 64 * 1024,
    });
    cleanups.push(async () => { await store.close(); });
    await store.open();
    if (store.status().mode !== 'sqlite') return;
    const firstHash = idempotencyScopeHash({ deviceId: 'd', agentId: 'a', route: 'write', idemKey: 'k0' });
    const records = [0, 1, 2].map((index) => recordFor({
      scopeHash: idempotencyScopeHash({ deviceId: 'd', agentId: 'a', route: 'write', idemKey: `k${index}` }),
      now,
      idemKey: `k${index}`,
      resultRef: { data: { padding: 'x'.repeat(300) } },
    }));
    for (const record of records) expect((await store.set(record)).stored).toBe(true);
    expect(store.status().sqlite.rows).toBeLessThanOrEqual(2);
    // 重启一个 store 强制走 L2（新 L1 为空）；最早记录已按 created_at 淘汰。
    await store.close();
    const reopened = createIdempotencyStore({ home, now: () => now, l1MaxBytes: 900 });
    cleanups.push(async () => { await reopened.close(); });
    await reopened.open();
    expect(await reopened.get(firstHash)).toBeNull();
    const hit = await reopened.get(records[2].scopeHash);
    expect(hit?.scopeHash).toBe(records[2].scopeHash);
    expect(reopened.status().sqlite.hits).toBeGreaterThan(0);
    await reopened.maintenance();
    expect(reopened.status().sqlite.rows).toBe(2);
    const oversize = await reopened.set(recordFor({
      scopeHash: idempotencyScopeHash({ deviceId: 'd', agentId: 'a', route: 'write', idemKey: 'big' }),
      now,
      resultRef: { data: { padding: 'x'.repeat(520 * 1024) } },
    }));
    expect(oversize).toMatchObject({ stored: false, reason: 'entry_too_large' });
  });

  it('SQLite 损坏→隔离并重建一次；原生模块缺失/ABI→L1-only', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-corrupt-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const runtimeDir = join(home, 'memory-runtime');
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    await writeFile(join(runtimeDir, 'capability-idempotency.sqlite'), Buffer.from('not a sqlite database at all', 'utf-8'));
    let clock = Date.now();
    const store = createIdempotencyStore({ home, now: () => clock });
    cleanups.push(async () => { await store.close(); });
    await store.open();
    const sqlite = await loadSqlite();
    if (sqlite) {
      expect(store.status().mode).toBe('sqlite');
      const names = await readdir(runtimeDir);
      expect(names.some((name) => name.includes('.corrupt-'))).toBe(true);
      clock += DAY + 1000;
      await store.maintenance();
      expect((await readdir(runtimeDir)).some((name) => name.includes('.corrupt-'))).toBe(false);
    } else {
      expect(store.status().mode).toBe('lru');
    }

    const missingHome = await mkdtemp(join(tmpdir(), 'idem-v2-native-'));
    cleanups.push(async () => { await rm(missingHome, { recursive: true, force: true }); });
    const l1Only = createIdempotencyStore({
      home: missingHome,
      loadDatabase: async () => {
        const error = new Error('NODE_MODULE_VERSION 127 mismatch');
        error.code = 'ERR_DLOPEN_FAILED';
        throw error;
      },
    });
    cleanups.push(async () => { await l1Only.close(); });
    await l1Only.open();
    expect(l1Only.status()).toMatchObject({
      mode: 'lru',
      sqlite: { enabled: false, reason: 'native_module_unavailable' },
    });
    const record = recordFor({
      scopeHash: idempotencyScopeHash({ deviceId: 'd', agentId: 'a', route: 'write', idemKey: 'l1' }),
      now: Date.now(),
    });
    const stored = await l1Only.set(record);
    expect(stored.l1).toBe(true);
    expect((await l1Only.get(record.scopeHash))?.scopeHash).toBe(record.scopeHash);
  });

  it('目录只读→L1-only，不阻断业务', async () => {
    if (process.platform === 'win32') return;
    if (!(await loadSqlite())) return;
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-readonly-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    await chmod(home, 0o500);
    const store = createIdempotencyStore({ home });
    try {
      await store.open();
      expect(store.status()).toMatchObject({
        mode: 'lru',
        sqlite: { enabled: false, reason: 'open_failed' },
      });
      const record = recordFor({
        scopeHash: idempotencyScopeHash({ deviceId: 'd', agentId: 'a', route: 'write', idemKey: 'ro' }),
        now: Date.now(),
      });
      expect((await store.set(record)).l1).toBe(true);
      expect((await store.get(record.scopeHash))?.scopeHash).toBe(record.scopeHash);
    } finally {
      await chmod(home, 0o700).catch(() => undefined);
      await store.close();
    }
  });

  it('lookup 三态：新 home/无 DB 的 ENOENT 是 definite miss，已有 DB native 失败是 unavailable', async () => {
    const freshHome = await mkdtemp(join(tmpdir(), 'idem-v2-lookup-fresh-'));
    cleanups.push(async () => { await rm(freshHome, { recursive: true, force: true }); });
    const nativeError = async () => {
      const error = new Error('NODE_MODULE_VERSION mismatch');
      error.code = 'ERR_DLOPEN_FAILED';
      throw error;
    };
    const fresh = createIdempotencyStore({ home: freshHome, loadDatabase: nativeError });
    cleanups.push(async () => { await fresh.close(); });
    await fresh.open();
    const scope = idempotencyScopeHash({ deviceId: 'd', agentId: 'a', route: 'write', idemKey: 'lookup' });
    expect(await fresh.lookup(scope)).toMatchObject({ state: 'definite_miss' });
    const l1Record = recordFor({ scopeHash: scope, now: Date.now(), idemKey: 'lookup' });
    await fresh.set(l1Record);
    expect(await fresh.lookup(scope)).toMatchObject({ state: 'hit' });

    const existingHome = await mkdtemp(join(tmpdir(), 'idem-v2-lookup-existing-'));
    cleanups.push(async () => { await rm(existingHome, { recursive: true, force: true }); });
    const now = Date.now();
    const seed = createIdempotencyStore({ home: existingHome, now: () => now });
    await seed.open();
    if (seed.status().mode !== 'sqlite') { await seed.close(); return; }
    const stored = recordFor({ scopeHash: scope, now, idemKey: 'lookup' });
    expect((await seed.set(stored)).stored).toBe(true);
    await seed.close();

    const broken = createIdempotencyStore({ home: existingHome, loadDatabase: nativeError, now: () => now });
    cleanups.push(async () => { await broken.close(); });
    await broken.open();
    expect(await broken.lookup(scope)).toMatchObject({
      state: 'unavailable_unknown',
      reason: 'native_module_unavailable',
      retryable: true,
    });
    expect(await broken.get(scope)).toBeNull();
  });

  it('已有 SQLite 不可读：同 key 同/异 body 都 503，零额外 execute、不写新记忆', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-lookup-failclosed-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const { app, service } = await createApp(home, 'device-idem-failclosed');
    const firstHandler = await createDirectHandler({ home, deviceId: 'device-idem-failclosed', app, service });
    const key = unique('failclosed-key');
    const markerA = unique('failclosed-a');
    const bodyA = writeBody([observationItem(markerA)]);
    const first = await callCapability(firstHandler.handler, firstHandler.token, '/write', bodyA, { key });
    expect(first.status).toBe(200);
    if (firstHandler.handler.idempotencyStoreStatus().mode !== 'sqlite') {
      await firstHandler.handler.dispose();
      return;
    }
    await firstHandler.handler.dispose();

    const broken = await createDirectHandler({
      home,
      deviceId: 'device-idem-failclosed',
      app,
      service,
      storeOptions: {
        loadDatabase: async () => {
          const error = new Error('NODE_MODULE_VERSION mismatch');
          error.code = 'ERR_DLOPEN_FAILED';
          throw error;
        },
      },
    });
    const spy = jest.spyOn(service, 'writeRecords');
    try {
      const same = await callCapability(broken.handler, broken.token, '/write', bodyA, { key });
      expect(same.status).toBe(503);
      expect(same.json.error.code).toBe('idempotency_store_unavailable');
      expect(same.json.error.retryable).toBe(true);
      expect(same.headers['x-mebular-idempotency']).toBe('unavailable');

      const markerB = unique('failclosed-b');
      const different = await callCapability(broken.handler, broken.token, '/write', writeBody([observationItem(markerB)]), { key });
      expect(different.status).toBe(503);
      expect(different.json.error.code).toBe('idempotency_store_unavailable');
      expect(spy).not.toHaveBeenCalled();
      const foundB = await service.search({ query: markerB, domains: ['agent:opencode'] });
      expect(foundB.memories).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('L1 容量不足时直接回落 SQLite 命中（同 key 无需 execute）', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-l1miss-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const now = Date.now();
    const store = createIdempotencyStore({ home, now: () => now, l1MaxBytes: 128 });
    cleanups.push(async () => { await store.close(); });
    await store.open();
    if (store.status().mode !== 'sqlite') return;
    const record = recordFor({
      scopeHash: idempotencyScopeHash({ deviceId: 'd', agentId: 'a', route: 'write', idemKey: 'l1miss' }),
      now,
      idemKey: 'l1miss',
    });
    const stored = await store.set(record);
    expect(stored.stored).toBe(true);
    expect(stored.l1).toBe(false);
    expect(store.status().lru.entries).toBe(0);
    const hit = await store.get(record.scopeHash);
    expect(hit?.scopeHash).toBe(record.scopeHash);
    expect(store.status().sqlite.hits).toBeGreaterThan(0);
  });

  it('磁盘满时 handler 仍返回业务成功 + warning + unavailable 头', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-full-handler-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const { app, service } = await createApp(home, 'device-idem-full');
    const handler = createMemoryCapabilityHandler({
      home,
      getConfig: () => ({ memoryRuntime: { enabled: true }, deviceId: 'device-idem-full' }),
      getService: () => service,
      getApp: () => app,
      getIdentity: () => ({ userId: 'user', deviceId: 'device-idem-full' }),
      idempotencyStoreOptions: { l2MaxBytes: 16 * 1024, l2PageLimit: 1 },
    });
    cleanups.push(async () => { await handler.dispose(); });
    await handler.prepare();
    if (handler.idempotencyStoreStatus().mode !== 'sqlite') return;
    const token = (await readCapabilityToken({ home, env: {} }))?.token;
    const items = Array.from({ length: 100 }, (_, index) => ({
      clientItemId: unique(`full_cand_${index}`),
      domain: 'agent:opencode',
      kind: 'observation',
      content: { content: unique(`full-marker-${index}`) },
      provenance: { source: 'runtime' },
    }));
    const result = await callCapability(handler, token, '/write', writeBody(items), { key: unique('full-key') });
    expect(result.status).toBe(200);
    expect(result.json.data.created).toBe(100);
    expect(result.json.warnings.map((warning) => warning.code)).toContain('idempotency_store_full');
    expect(result.headers['x-mebular-idempotency']).toBe('unavailable');
    const found = await service.search({ query: 'full-marker', domains: ['agent:opencode'], limit: 50 });
    expect(found.memories.length).toBeGreaterThan(0);
  }, 30000);

  it('磁盘满→store 记 5min 退避且不继续写（真实 SQLITE_FULL）', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-full-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const now = Date.now();
    const store = createIdempotencyStore({
      home,
      now: () => now,
      l2MaxBytes: 16 * 1024,
      l2MaxRows: 5000,
      l2PageLimit: 1,
    });
    cleanups.push(async () => { await store.close(); });
    await store.open();
    if (store.status().mode !== 'sqlite') return;
    const result = await store.set(recordFor({
      scopeHash: idempotencyScopeHash({ deviceId: 'd', agentId: 'a', route: 'write', idemKey: 'full' }),
      now,
      resultRef: { data: { padding: 'x'.repeat(24 * 1024) } },
    }));
    expect(result).toMatchObject({ stored: false, reason: 'full' });
    expect(result.backoffUntil).toBe(now + 5 * 60 * 1000);
    const writesBefore = store.status().sqlite.writes;
    const blocked = await store.set(recordFor({
      scopeHash: idempotencyScopeHash({ deviceId: 'd', agentId: 'a', route: 'write', idemKey: 'blocked' }),
      now,
    }));
    expect(blocked.reason).toBe('backoff');
    expect(store.status().sqlite.writes).toBe(writesBefore);
  });

  it('L2 字节预算按 created_at 淘汰，最终 bytes <= maxBytes', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-bytecap-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const now = Date.now();
    const store = createIdempotencyStore({ home, now: () => now, l2MaxBytes: 64 * 1024 });
    cleanups.push(async () => { await store.close(); });
    await store.open();
    if (store.status().mode !== 'sqlite') return;
    for (let index = 0; index < 8; index += 1) {
      const stored = await store.set(recordFor({
        scopeHash: idempotencyScopeHash({ deviceId: 'd', agentId: 'a', route: 'write', idemKey: `byte-${index}` }),
        now,
        idemKey: `byte-${index}`,
        resultRef: { data: { padding: 'z'.repeat(16 * 1024) } },
      }));
      expect(stored.stored).toBe(true);
    }
    const status = store.status();
    expect(status.sqlite.bytes).toBeLessThanOrEqual(64 * 1024);
    expect(status.sqlite.rows).toBeLessThan(8);
    const latestKey = idempotencyScopeHash({ deviceId: 'd', agentId: 'a', route: 'write', idemKey: 'byte-7' });
    expect((await store.get(latestKey))?.scopeHash).toBe(latestKey);
  });

  it('已存在 DB 只读→L1-only（真实文件权限）', async () => {
    if (process.platform === 'win32') return;
    if (!(await loadSqlite())) return;
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-db-readonly-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const now = Date.now();
    const seed = createIdempotencyStore({ home, now: () => now });
    await seed.open();
    await seed.set(recordFor({
      scopeHash: idempotencyScopeHash({ deviceId: 'd', agentId: 'a', route: 'write', idemKey: 'ro-db' }),
      now,
    }));
    await seed.close();
    const dbPath = join(home, 'memory-runtime', 'capability-idempotency.sqlite');
    await chmod(dbPath, 0o400);
    const blocked = createIdempotencyStore({ home, now: () => now });
    try {
      await blocked.open();
      expect(blocked.status()).toMatchObject({
        mode: 'lru',
        sqlite: { enabled: false, reason: 'open_failed' },
      });
      expect(await blocked.lookup(idempotencyScopeHash({
        deviceId: 'd', agentId: 'a', route: 'write', idemKey: 'ro-db',
      }))).toMatchObject({
        state: 'unavailable_unknown',
        reason: 'open_failed',
        retryable: true,
      });
    } finally {
      await blocked.close();
      await chmod(dbPath, 0o600).catch(() => undefined);
    }
  });

  it('LRU 真正淘汰后由 SQLite 命中（同 key 可直接 replay）', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-lru-evict-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const now = Date.now();
    const store = createIdempotencyStore({ home, now: () => now, l1MaxBytes: 800 });
    cleanups.push(async () => { await store.close(); });
    await store.open();
    if (store.status().mode !== 'sqlite') return;
    const records = [0, 1, 2, 3].map((index) => recordFor({
      scopeHash: idempotencyScopeHash({ deviceId: 'd', agentId: 'a', route: 'write', idemKey: `evict-${index}` }),
      now,
      idemKey: `evict-${index}`,
      resultRef: { data: { padding: 'q'.repeat(300) } },
    }));
    for (const record of records) await store.set(record);
    expect(store.status().lru.entries).toBeLessThan(4);
    const hit = await store.get(records[0].scopeHash);
    expect(hit?.scopeHash).toBe(records[0].scopeHash);
    expect(store.status().sqlite.hits).toBeGreaterThan(0);
  });

  it('L2 生产 32MiB 预算驱逐（70×~500KiB 引用）', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-32m-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const now = Date.now();
    const store = createIdempotencyStore({ home, now: () => now });
    cleanups.push(async () => { await store.close(); });
    await store.open();
    if (store.status().mode !== 'sqlite') return;
    for (let index = 0; index < 70; index += 1) {
      const stored = await store.set(recordFor({
        scopeHash: idempotencyScopeHash({ deviceId: 'd', agentId: 'a', route: 'write', idemKey: `big-${index}` }),
        now,
        idemKey: `big-${index}`,
        resultRef: { data: { padding: 'm'.repeat(500 * 1024) } },
      }));
      expect(stored.stored).toBe(true);
    }
    const status = store.status();
    expect(status.sqlite.bytes).toBeLessThanOrEqual(32 * 1024 * 1024);
    expect(status.sqlite.rows).toBeLessThan(70);
  }, 60000);

  it('同 scope 异 request_hash 冲突后 L1 回读 DB 真相', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-conflict-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const now = Date.now();
    const scopeHash = idempotencyScopeHash({ deviceId: 'd', agentId: 'a', route: 'write', idemKey: 'race' });
    const store = createIdempotencyStore({ home, now: () => now });
    cleanups.push(async () => { await store.close(); });
    await store.open();
    if (store.status().mode !== 'sqlite') return;
    const first = recordFor({ scopeHash, now, idemKey: 'race', resultRef: { data: { which: 'first' } } });
    expect((await store.set(first)).stored).toBe(true);
    const second = { ...recordFor({ scopeHash, now, idemKey: 'race', resultRef: { data: { which: 'second' } } }), requestHash: 'different' };
    expect(await store.set(second)).toMatchObject({ stored: false, reason: 'conflict' });
    expect((await store.get(scopeHash))?.requestHash).toBe(first.requestHash);
    await store.close();
    const reopened = createIdempotencyStore({ home, now: () => now });
    cleanups.push(async () => { await reopened.close(); });
    await reopened.open();
    expect((await reopened.get(scopeHash))?.requestHash).toBe(first.requestHash);
  });

  it('warning 的 id/ids 也脱敏：secret 形状的 relatedTo 不落 DB/WAL/重放', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-warning-id-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const { app, service } = await createApp(home, 'device-idem-warning-id');
    const { handler, token } = await createDirectHandler({ home, deviceId: 'device-idem-warning-id', app, service });
    const secretId = 'sk-warning-id-abcdefghij';
    const key = unique('warning-id-key');
    const body = writeBody([observationItem(unique('warning-id-marker'), { relatedTo: [secretId] })]);
    const first = await callCapability(handler, token, '/write', body, { key });
    expect(first.status).toBe(200);
    expect(first.json.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'related_to_skipped' }),
    ]));
    const replay = await callCapability(handler, token, '/write', body, { key });
    expect(replay.status).toBe(200);
    expect(replay.json.data.replayed).toBe(true);
    expect(JSON.stringify(replay.json.warnings)).not.toContain(secretId);
    if (handler.idempotencyStoreStatus().mode === 'sqlite') {
      const runtimeDir = join(home, 'memory-runtime');
      const dbBytes = [
        await readMaybe(join(runtimeDir, 'capability-idempotency.sqlite')),
        await readMaybe(join(runtimeDir, 'capability-idempotency.sqlite-wal')),
        await readMaybe(join(runtimeDir, 'capability-idempotency.sqlite-shm')),
      ].map((entry) => entry.toString('latin1')).join('\n');
      expect(dbBytes).not.toContain(secretId);
    }
  });

  it('store 拒绝 result_ref 中的 content/text/state/summary 引用', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-reference-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const now = Date.now();
    const store = createIdempotencyStore({ home, now: () => now });
    cleanups.push(async () => { await store.close(); });
    await store.open();
    const result = await store.set(recordFor({
      scopeHash: idempotencyScopeHash({ deviceId: 'd', agentId: 'a', route: 'write', idemKey: 'ref' }),
      now,
      resultRef: { data: { content: 'must not persist' } },
    }));
    expect(result).toMatchObject({ stored: false, reason: 'invalid' });
    expect(store.status().sqlite.rows).toBe(0);
  });

  it('旧 schema-v1 行的 warnings/result_ref 在读取时再次过滤', async () => {
    const sqlite = await loadSqlite();
    if (!sqlite) return;
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-oldrow-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const now = Date.now();
    const seed = createIdempotencyStore({ home, now: () => now });
    await seed.open();
    await seed.close();
    const dbPath = join(home, 'memory-runtime', 'capability-idempotency.sqlite');
    const scopeHash = idempotencyScopeHash({ deviceId: 'd', agentId: 'a', route: 'write', idemKey: 'old-row' });
    const badScope = idempotencyScopeHash({ deviceId: 'd', agentId: 'a', route: 'write', idemKey: 'old-bad' });
    const db = new sqlite(dbPath);
    try {
      const insert = db.prepare(`
        INSERT INTO capability_idempotency (
          scope_hash, device_id, agent_id, route, idem_key, request_hash,
          result_kind, result_ref, warnings, degraded, created_at, expires_at,
          bytes, schema_version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const marker = 'LEAK_MARKER_old_schema_row';
      insert.run(scopeHash, 'd', 'a', 'write', 'old-row', 'hash', 'receipt',
        JSON.stringify({ data: { id: 'old-node', results: [{ clientItemId: 'sk-old-row-secret-abcdefghij' }] } }),
        JSON.stringify([marker]), 0, now, now + DAY, 100, 1);
      insert.run(badScope, 'd', 'a', 'write', 'old-bad', 'hash2', 'receipt',
        JSON.stringify({ data: { content: marker } }), JSON.stringify([]), 0,
        now, now + DAY, 100, 1);
    } finally {
      db.close();
    }
    const store = createIdempotencyStore({ home, now: () => now });
    cleanups.push(async () => { await store.close(); });
    await store.open();
    const old = await store.get(scopeHash);
    expect(old?.warnings).toEqual([]);
    expect(JSON.stringify(old)).not.toContain('LEAK_MARKER');
    expect(JSON.stringify(old)).not.toContain('sk-old-row-secret-abcdefghij');
    expect(JSON.stringify(old)).toContain('[redacted]');
    expect(await store.lookup(badScope)).toMatchObject({
      state: 'unavailable_unknown',
      reason: 'row_unreadable',
      retryable: true,
    });
    expect(await store.get(badScope)).toBeNull();
  });

  it('MEBULAR_CAPABILITY_IDEMPOTENCY_STORE=lru 完全不创建 DB，L1 仍可重放', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-lru-env-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const store = createIdempotencyStore({
      home,
      env: { ...process.env, MEBULAR_CAPABILITY_IDEMPOTENCY_STORE: 'lru' },
    });
    cleanups.push(async () => { await store.close(); });
    await store.open();
    expect(store.status()).toMatchObject({
      mode: 'lru',
      requestedMode: 'lru',
      sqlite: { enabled: false, reason: 'disabled_by_env' },
    });
    const record = recordFor({
      scopeHash: idempotencyScopeHash({ deviceId: 'd', agentId: 'a', route: 'write', idemKey: 'lru-env' }),
      now: Date.now(),
    });
    expect((await store.set(record)).stored).toBe(false);
    expect((await store.get(record.scopeHash))?.scopeHash).toBe(record.scopeHash);
    expect(existsSync(join(home, 'memory-runtime', 'capability-idempotency.sqlite'))).toBe(false);
  });

  it('旧 JSON 改名 .legacy-*；24h 后维护删除；轻量模式不建目录', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-legacy-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const runtimeDir = join(home, 'memory-runtime');
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    const legacy = join(runtimeDir, 'capability-idempotency.json');
    await writeFile(legacy, JSON.stringify({ version: 1, entries: [{ key: 'old-token-key', at: Date.now(), data: {} }] }), 'utf-8');
    let clock = Date.now();
    const store = createIdempotencyStore({ home, now: () => clock });
    cleanups.push(async () => { await store.close(); });
    await store.openExisting();
    expect(existsSync(legacy)).toBe(false);
    const legacyFiles = (await readdir(runtimeDir)).filter((name) => name.startsWith('capability-idempotency.json.legacy-'));
    expect(legacyFiles).toHaveLength(1);
    clock += DAY + 1000;
    await store.maintenance();
    expect((await readdir(runtimeDir)).filter((name) => name.startsWith('capability-idempotency.json.legacy-'))).toHaveLength(0);

    const disabledHome = await mkdtemp(join(tmpdir(), 'idem-v2-disabled-'));
    cleanups.push(async () => { await rm(disabledHome, { recursive: true, force: true }); });
    const handler = createMemoryCapabilityHandler({
      home: disabledHome,
      getConfig: () => ({ memoryRuntime: { enabled: false } }),
      env: {},
    });
    cleanups.push(async () => { await handler.dispose(); });
    await handler.prepare();
    expect(existsSync(join(disabledHome, 'memory-runtime'))).toBe(false);
  });
});

// ---------- HTTP body cap ----------

describe('capability 幂等 v2：HTTP body 2MiB 上限', () => {
  it('declared 超限读取前 413；chunked 累计超限立即 413；认证先于 413', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-body-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const { base, token } = await createHttpServer({ home, deviceId: 'device-idem-body' });
    const limit = 2 * 1024 * 1024;

    const declared = await earlyRequest(base, '/internal/memory/v1/write', {
      token,
      headers: { 'content-length': String(8 * 1024 * 1024), 'content-type': 'application/json' },
    });
    expect(declared.status).toBe(413);
    expect(declared.body.error.code).toBe('payload_too_large');
    expect(declared.body.error.details.maxBodyBytes).toBe(limit);

    const chunked = await earlyRequest(base, '/internal/memory/v1/write', {
      token,
      headers: { 'content-type': 'application/json' },
      chunks: [Buffer.alloc(1024 * 1024), Buffer.alloc(1024 * 1024), Buffer.alloc(128 * 1024)],
    });
    expect(chunked.status).toBe(413);
    expect(chunked.body.error.code).toBe('payload_too_large');

    const unauthenticated = await earlyRequest(base, '/internal/memory/v1/write', {
      headers: { 'content-length': String(8 * 1024 * 1024), 'content-type': 'application/json' },
    });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.body.error.code).toBe('capability_token_invalid');
  }, 20000);

  it('恰好 2MiB 允许；2MiB+1 拒绝；非 capability 路由行为不变', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-body2-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const { base, token } = await createHttpServer({ home, deviceId: 'device-idem-body2' });
    const limit = 2 * 1024 * 1024;
    const makeBody = (bytes) => {
      const prefix = '{"padding":"';
      const suffix = '"}';
      return Buffer.from(prefix + 'x'.repeat(bytes - prefix.length - suffix.length) + suffix, 'utf-8');
    };
    const exact = makeBody(limit);
    expect(exact.length).toBe(limit);
    const exactRes = await httpRequest(base, '/internal/memory/v1/version', {
      method: 'POST', token, body: exact, headers: { 'content-length': String(exact.length) },
    });
    expect(exactRes.status).toBe(405);

    // 分块传输恰好 2MiB：累计不超限，仍进入路由（405）而不是 413。
    const chunkedExact = await earlyRequest(base, '/internal/memory/v1/version', {
      token,
      chunks: [exact.subarray(0, 1024 * 1024), exact.subarray(1024 * 1024)],
      end: true,
    });
    expect(chunkedExact.status).toBe(405);

    const over = makeBody(limit + 1);
    const overRes = await httpRequest(base, '/internal/memory/v1/version', {
      method: 'POST', token, body: over, headers: { 'content-length': String(over.length) },
    });
    expect(overRes.status).toBe(413);

    // 非 capability 路由仍完整读取 >2MiB body（不是 413）。
    const nonCapabilityMcp = await httpRequest(base, '/mcp', {
      method: 'POST',
      body: makeBody(3 * 1024 * 1024),
      headers: { accept: 'application/json, text/event-stream' },
    });
    expect(nonCapabilityMcp.status).not.toBe(413);
  }, 20000);
});

// ---------- 记忆/同步不受影响 ----------

describe('capability 幂等 v2：记忆与同步无损', () => {
  it('SQLite 只存元数据/引用；删除 SQLite 后记忆/事件仍可用', async () => {
    const home = await mkdtemp(join(tmpdir(), 'idem-v2-memory-'));
    cleanups.push(async () => { await rm(home, { recursive: true, force: true }); });
    const { app, service } = await createApp(home, 'device-idem-memory');
    const marker = unique('idem-memory-content-marker');
    const { handler, token } = await createDirectHandler({ home, deviceId: 'device-idem-memory', app, service });
    const key = unique('memory-key');
    const body = writeBody([observationItem(marker)]);
    const first = await callCapability(handler, token, '/write', body, { key });
    expect(first.status).toBe(200);
    const replay = await callCapability(handler, token, '/write', body, { key });
    expect(replay.status).toBe(200);
    expect(replay.json.data.replayed).toBe(true);

    const sqlite = await loadSqlite();
    if (sqlite) {
      const runtimeDir = join(home, 'memory-runtime');
      const dbBytes = [
        await readMaybe(join(runtimeDir, 'capability-idempotency.sqlite')),
        await readMaybe(join(runtimeDir, 'capability-idempotency.sqlite-wal')),
        await readMaybe(join(runtimeDir, 'capability-idempotency.sqlite-shm')),
      ].map((entry) => entry.toString('latin1')).join('\n');
      expect(dbBytes).not.toContain(marker);
      const db = new sqlite(join(runtimeDir, 'capability-idempotency.sqlite'), { readonly: true });
      try {
        const columns = db.prepare('PRAGMA table_info(capability_idempotency)').all().map((row) => row.name);
        expect(columns).toEqual([
          'scope_hash', 'device_id', 'agent_id', 'route', 'idem_key', 'request_hash',
          'result_kind', 'result_ref', 'warnings', 'degraded', 'created_at', 'expires_at',
          'bytes', 'schema_version',
        ]);
        expect(columns.some((name) => /^(text|state|summary|request_body|content)$/.test(name))).toBe(false);
        const rows = db.prepare('SELECT scope_hash, result_kind, result_ref FROM capability_idempotency').all();
        expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) expect(row.result_ref).not.toContain(marker);
        const indexes = db.prepare('PRAGMA index_list(capability_idempotency)').all();
        expect(indexes.some((index) => index.unique === 1)).toBe(true);
      } finally {
        db.close();
      }
    }

    const eventsBefore = (await app.eventLog.listEvents()).length;
    await handler.dispose();
    for (const suffix of ['', '-wal', '-shm']) {
      await rm(join(home, 'memory-runtime', `capability-idempotency.sqlite${suffix}`), { force: true }).catch(() => undefined);
    }
    const found = await service.search({ query: marker, domains: ['agent:opencode'] });
    expect(found.memories.map((memory) => memory.id)).toContain(first.json.data.results[0].id);
    expect((await app.eventLog.listEvents()).length).toBe(eventsBefore);

    const restarted = await createDirectHandler({ home, deviceId: 'device-idem-memory', app, service });
    const query = await callCapability(restarted.handler, restarted.token, '/query', {
      actor: agent,
      query: marker,
      domains: ['agent:opencode'],
    });
    expect(query.status).toBe(200);
    expect(query.json.data.records.map((record) => record.id)).toContain(first.json.data.results[0].id);
    expect(existsSync(join(home, 'memory-runtime', 'capability-idempotency.sqlite'))).toBe(false);
  });

  it('A 写记忆→graph/outbox→sync 到 B；B 无幂等 SQLite；SQLite 不在 sync 路径', async () => {
    const { InMemoryHub } = await import('../../dist/index.js');
    const root = await mkdtemp(join(tmpdir(), 'idem-v2-sync-e2e-'));
    process.env.MEBULAR_CLOUD_ROOT = join(root, 'cloud');
    cleanups.push(async () => { await rm(root, { recursive: true, force: true }); });
    const master = await Mebular.generateUserMasterKey();
    const encryption = { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey };
    const hub = new InMemoryHub();
    const mk = (device) => new Mebular({
      storagePath: join(root, `${device}.jsonl`),
      deviceId: device,
      encryption,
      network: { enabled: true, provider: hub },
      sync: {
        autoSync: true,
        pushOnWrite: true,
        pushOnWriteThrottleMs: 20,
        namespaces: ['agent:opencode'],
        antiEntropy: { enabled: true, intervalMs: 3_600_000, jitterRatio: 0 },
      },
    });
    const a = mk('device-idem-A');
    const b = mk('device-idem-B');
    cleanups.push(async () => { await a.shutdown().catch(() => undefined); });
    cleanups.push(async () => { await b.shutdown().catch(() => undefined); });
    await a.initialize();
    await b.initialize();
    const serviceA = new MemoryService(a);
    const serviceB = new MemoryService(b);
    const homeA = join(root, 'home-A');
    const homeB = join(root, 'home-B');
    await mkdir(homeA, { recursive: true });
    await mkdir(homeB, { recursive: true });
    const handlerB = createMemoryCapabilityHandler({
      home: homeB,
      getConfig: () => ({ memoryRuntime: { enabled: true }, deviceId: 'device-idem-B' }),
      getService: () => serviceB,
      getApp: () => b,
      getIdentity: () => ({ userId: 'user', deviceId: 'device-idem-B' }),
    });
    cleanups.push(async () => { await handlerB.dispose(); });
    await handlerB.prepare();
    // 同一进程内 capability handler 只读 A 的已初始化图；home 与 sync 无关。
    const handler = createMemoryCapabilityHandler({
      home: homeA,
      getConfig: () => ({ memoryRuntime: { enabled: true }, deviceId: 'device-idem-A' }),
      getService: () => serviceA,
      getApp: () => a,
      getIdentity: () => ({ userId: 'user', deviceId: 'device-idem-A' }),
    });
    cleanups.push(async () => { await handler.dispose(); });
    await handler.prepare();
    const token = (await readCapabilityToken({ home: homeA, env: {} }))?.token;
    const marker = unique('idem-sync-e2e-marker');
    const key = unique('sync-e2e-key');
    const first = await callCapability(handler, token, '/write', writeBody([observationItem(marker)]), { key });
    expect(first.status).toBe(200);

    // 删除 A 的幂等 SQLite 后继续写/同步：证明它不是记忆/同步路径。
    await handler.dispose();
    for (const suffix of ['', '-wal', '-shm']) {
      await rm(join(homeA, 'memory-runtime', `capability-idempotency.sqlite${suffix}`), { force: true }).catch(() => undefined);
    }
    const handlerA2 = createMemoryCapabilityHandler({
      home: homeA,
      getConfig: () => ({ memoryRuntime: { enabled: true }, deviceId: 'device-idem-A' }),
      getService: () => serviceA,
      getApp: () => a,
      getIdentity: () => ({ userId: 'user', deviceId: 'device-idem-A' }),
    });
    cleanups.push(async () => { await handlerA2.dispose(); });
    await handlerA2.prepare();
    const tokenA2 = (await readCapabilityToken({ home: homeA, env: {} }))?.token;
    const marker2 = unique('idem-sync-e2e-marker-2');
    const second = await callCapability(handlerA2, tokenA2, '/write', writeBody([observationItem(marker2)]), { key: unique('sync-e2e-key-2') });
    expect(second.status).toBe(200);
    const ids = [first.json.data.results[0].id, second.json.data.results[0].id];
    await a.sync.runAntiEntropyCycle();
    await a.node.connectToPeer(b.node.peerId);
    await b.node.connectToPeer(a.node.peerId);
    const deadline = Date.now() + 15_000;
    let visible = false;
    while (Date.now() < deadline) {
      await a.sync.runAntiEntropyCycle();
      await b.sync.runAntiEntropyCycle();
      const [foundA, foundB] = await Promise.all([
        serviceA.search({ query: 'idem-sync-e2e-marker', domains: ['agent:opencode'], limit: 50 }),
        serviceB.search({ query: 'idem-sync-e2e-marker', domains: ['agent:opencode'], limit: 50 }),
      ]);
      const hasAll = (found) => ids.every((id) => found.memories.some((memory) => memory.id === id));
      visible = hasAll(foundA) && hasAll(foundB);
      if (visible) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(visible).toBe(true);
    const bEvents = await b.eventLog.listEvents();
    for (const entry of ids) {
      expect(bEvents.some((event) => event.type === 'node_created'
        && event.data?.node?.id === entry)).toBe(true);
    }
    expect(handlerB.idempotencyStoreStatus().sqlite.rows).toBe(0);
    expect(handlerB.idempotencyStoreStatus().lru.entries).toBe(0);
  }, 30000);
});
