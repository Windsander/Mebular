import { describe, it, expect, afterEach, jest } from '@jest/globals';
import http from 'node:http';
import { mkdtemp, readFile, writeFile, rm, stat, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  IdentityManager,
  Mebular,
  MemoryService,
  l2ScopeHash,
  computeReintentScopeHash,
  computeReintentRequestHash,
  IdempotencyMarkerIndex,
  OpIndex,
  SupersessionIndex,
} from '@mebular/core';
import { startHttpServer } from '../../packages/mcp/src/serve.mjs';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';

jest.setTimeout(90000);

const savedEnv = {};
const ENV_KEYS = [
  'MEBULAR_CLOUD_ROOT',
  'MEBULAR_CAPABILITY_TOKEN',
  'MEBULAR_CAPABILITY_IDEMPOTENCY_INTERNAL',
  'MEBULAR_CAPABILITY_IDEMPOTENCY_FORCE_L1',
];
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined);
  }
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

async function startCapability({ home, storageAdapter = 'json', deviceId = 'device-ab' } = {}) {
  const dir = home ?? await mkdtemp(join(tmpdir(), 'capability-ab-'));
  if (!home) cleanups.push(() => rm(dir, { recursive: true, force: true }));
  process.env.MEBULAR_CLOUD_ROOT = join(dir, 'cloud');
  const master = await new IdentityManager().generateUserMasterKey();
  const storageFile = storageAdapter === 'sqlite' ? join(dir, 'store.sqlite') : join(dir, 'store.jsonl');
  const app = new Mebular({
    storagePath: storageFile,
    ...(storageAdapter === 'sqlite' ? { storageAdapter: 'sqlite' } : {}),
    deviceId,
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  const service = new MemoryService(app);
  const server = await startHttpServer({
    home: dir,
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
  cleanups.push(async () => {
    await server.close().catch(() => undefined);
    await app.shutdown().catch(() => undefined);
  });
  const base = `http://127.0.0.1:${server.port}`;
  const tokenRecord = await readCapabilityToken({ home: dir, env: process.env });
  const token = tokenRecord?.token;
  const request = (path, { method = 'GET', body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const url = new URL(base + path);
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
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, headers: res.headers, text, body: json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
  const capability = (path, options = {}) => request(`/internal/memory/v1${path}`, options);
  const post = (path, body, headers = {}) => capability(path, { method: 'POST', body, headers });
  return { home: dir, app, service, server, token, tokenId: tokenRecord?.tokenId, storageFile, request, capability, post };
}

const actorUser = { type: 'user' };
const actorAgent = { type: 'agent', agentId: 'opencode' };
let uniqueSeq = 0;
const unique = (prefix) => `${prefix}-${Date.now()}-${uniqueSeq++}`;

function factItem(object, extra = {}) {
  return {
    clientItemId: `client-${object}`,
    domain: 'default',
    kind: 'fact',
    content: { subject: 'project', predicate: 'tool', object },
    provenance: { source: 'runtime', extractor: 'heuristic' },
    ...extra,
  };
}

describe('capability AB：v2 幂等/L2/graph marker', () => {
  it('v2 write 同 key 零新 revision/event；冲突 409；重启+L2 丢失后 graph marker 仍零写', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-restart-token';
    const ctx = await startCapability();
    const key = 'idem-v2-write-1';
    const body = { actor: actorUser, items: [factItem('v2-object')] };
    const headers = { 'idempotency-key': key, 'x-mebular-idempotency-scope': '2' };
    const first = await ctx.post('/write', body, headers);
    expect(first.status).toBe(200);
    expect(first.headers['x-mebular-idempotency-scope']).toBe('2');
    expect(first.body.data.replayed).toBe(false);
    const id = first.body.data.results[0].id;
    const epoch1 = await ctx.app.storage.getCommittedWriteEpoch();
    const events1 = await ctx.app.storage.listEvents();
    const node1 = await ctx.app.graph.getNode(id);
    expect(node1.metadata.idempotency).toMatchObject({ v: 2, requestHash: expect.any(String), scopeHash: expect.any(String) });

    const replay = await ctx.post('/write', body, headers);
    expect(replay.status).toBe(200);
    expect(replay.body.data.replayed).toBe(true);
    expect(replay.body.data.results[0].id).toBe(id);
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch1);
    expect(await ctx.app.storage.listEvents()).toHaveLength(events1.length);

    const conflict = await ctx.post('/write', { actor: actorUser, items: [factItem('different-object')] }, headers);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('idempotency_conflict');
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch1);

    // L2 中有 receipt 且无内容明文
    const sqlitePath = join(ctx.home, 'memory-runtime', 'capability-idempotency.sqlite');
    expect((await stat(sqlitePath)).isFile()).toBe(true);
    const l2Bytes = Buffer.concat([
      await readFile(sqlitePath),
      await readFile(`${sqlitePath}-wal`).catch(() => Buffer.alloc(0)),
    ]).toString('utf8');
    expect(l2Bytes).not.toContain('v2-object');
    // provider 显式暴露：better-sqlite3 可用用原生模块，否则回退 node:sqlite（仍为 SQLite 模式）
    const status = await ctx.capability('/status?actor=user', {});
    expect(status.status).toBe(200);
    expect(status.body.data.idempotency.store.mode).toBe('sqlite');
    expect(['better-sqlite3', 'node:sqlite']).toContain(status.body.data.idempotency.store.sqlite.provider);
    expect(status.body.data.idempotency.store.sqlite.reason).toBeUndefined();

    // 停止 app/清理 L2，重启（新进程等价：L1 清空、L2 文件删除）后 graph marker 零写
    await ctx.server.close();
    await ctx.app.shutdown();
    cleanups.pop();
    await rm(sqlitePath, { force: true });
    await rm(`${sqlitePath}-wal`, { force: true });
    await rm(`${sqlitePath}-shm`, { force: true });
    // 重新打开同一 home（同 storage）
    const reopened = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
    const eventsBefore = await reopened.app.storage.listEvents();
    const epochBefore = await reopened.app.storage.getCommittedWriteEpoch();
    const afterRestart = await reopened.post('/write', body, headers);
    expect(afterRestart.status).toBe(200);
    expect(afterRestart.body.data.replayed).toBe(true);
    expect(afterRestart.body.data.results[0].id).toBe(id);
    expect(await reopened.app.storage.getCommittedWriteEpoch()).toBe(epochBefore);
    expect(await reopened.app.storage.listEvents()).toHaveLength(eventsBefore.length);
  });

  it('SQLite 存储同样支持 v2/FTS-free 幂等与 L2；legacy 无 header 返回 legacy_at_least_once；AB-off graph-only 不建 SQLite/不读写旧 JSON', async () => {
    // AB-on SQLite
    const ctx = await startCapability({ storageAdapter: 'sqlite' });
    const headers = { 'idempotency-key': 'sqlite-key', 'x-mebular-idempotency-scope': '2' };
    const body = { actor: actorUser, items: [factItem('sqlite-object')] };
    const first = await ctx.post('/write', body, headers);
    expect(first.status).toBe(200);
    const epoch = await ctx.app.storage.getCommittedWriteEpoch();
    const replay = await ctx.post('/write', body, headers);
    expect(replay.status).toBe(200);
    expect(replay.body.data.replayed).toBe(true);
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch);
    // legacy warning
    const legacy = await ctx.post('/write', { actor: actorUser, items: [factItem('legacy-object')] }, { 'idempotency-key': 'legacy-key' });
    expect(legacy.status).toBe(200);
    expect(legacy.body.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'legacy_at_least_once' }),
    ]));

    // AB-off graph-only：环境在 handler prepare 前设置
    const home2 = await mkdtemp(join(tmpdir(), 'capability-ab-off-'));
    cleanups.push(() => rm(home2, { recursive: true, force: true }));
    await mkdir(join(home2, 'memory-runtime'), { recursive: true });
    const legacyLedger = join(home2, 'memory-runtime', 'capability-idempotency.json');
    await writeFile(legacyLedger, 'CUSTOM-LEGACY-LEDGER-SENTINEL', { mode: 0o600 });
    process.env.MEBULAR_CAPABILITY_IDEMPOTENCY_INTERNAL = 'graph-only';
    delete process.env.MEBULAR_CAPABILITY_TOKEN;
    const off = await startCapability({ home: home2, deviceId: 'device-off' });
    const offWrite = await off.post('/write', { actor: actorUser, items: [factItem('ab-off-object')] }, {
      'idempotency-key': 'off-key',
      'x-mebular-idempotency-scope': '2',
    });
    expect(offWrite.status).toBe(200);
    expect(offWrite.headers['x-mebular-idempotency']).toBe('l1-only');
    expect(offWrite.body.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'idempotency_l1_only' }),
    ]));
    // AB-off 不创建 L2 SQLite，不读写旧 JSON
    await expect(stat(join(home2, 'memory-runtime', 'capability-idempotency.sqlite'))).rejects.toThrow();
    expect(await readFile(legacyLedger, 'utf-8')).toBe('CUSTOM-LEGACY-LEDGER-SENTINEL');
    const status = await off.capability('/status?actor=user', {});
    expect(status.status).toBe(200);
    expect(status.body.data.idempotency.store.mode).toBe('graph-only');
    // internal object graph marker 在 AB-off 仍生效
    const self1 = await off.post('/internal-object', {
      actor: actorAgent, kind: 'self_record', op: 'upsert', agentId: 'opencode',
      expectedRevision: 0, record: { displayName: 'Off Agent' },
    }, { 'idempotency-key': 'off-self', 'x-mebular-idempotency-scope': '2' });
    expect(self1.status).toBe(200);
    const offEpoch = await off.app.storage.getCommittedWriteEpoch();
    const events = (await off.app.storage.listEvents()).length;
    const selfReplay = await off.post('/internal-object', {
      actor: actorAgent, kind: 'self_record', op: 'upsert', agentId: 'opencode',
      expectedRevision: 0, record: { displayName: 'Off Agent' },
    }, { 'idempotency-key': 'off-self', 'x-mebular-idempotency-scope': '2' });
    expect(selfReplay.status).toBe(200);
    expect(await off.app.storage.getCommittedWriteEpoch()).toBe(offEpoch);
    expect((await off.app.storage.listEvents()).length).toBe(events);
    await off.server.close();
    await off.app.shutdown();
    cleanups.pop();

    // L1-only：强制模式不创建 L2、不读写旧 JSON；header/warning/status 显式披露
    const home3 = await mkdtemp(join(tmpdir(), 'capability-l1-only-'));
    cleanups.push(() => rm(home3, { recursive: true, force: true }));
    await mkdir(join(home3, 'memory-runtime'), { recursive: true });
    const l1LegacyLedger = join(home3, 'memory-runtime', 'capability-idempotency.json');
    await writeFile(l1LegacyLedger, 'L1-ONLY-LEGACY-LEDGER-SENTINEL', { mode: 0o600 });
    process.env.MEBULAR_CAPABILITY_IDEMPOTENCY_INTERNAL = 'l1-only';
    delete process.env.MEBULAR_CAPABILITY_TOKEN;
    const l1 = await startCapability({ home: home3, deviceId: 'device-l1' });
    const l1Headers = { 'idempotency-key': 'l1-key', 'x-mebular-idempotency-scope': '2' };
    const l1Body = { actor: actorUser, items: [factItem('l1-object')] };
    const l1Write = await l1.post('/write', l1Body, l1Headers);
    expect(l1Write.status).toBe(200);
    expect(l1Write.headers['x-mebular-idempotency']).toBe('unavailable');
    expect(l1Write.body.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'idempotency_l1_only' }),
    ]));
    // L1-only 仍在同进程内提供 L1 去重，并持续披露 unavailable + warning
    const l1Replay = await l1.post('/write', l1Body, l1Headers);
    expect(l1Replay.status).toBe(200);
    expect(l1Replay.body.data.replayed).toBe(true);
    expect(l1Replay.headers['x-mebular-idempotency']).toBe('unavailable');
    expect(l1Replay.body.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'idempotency_l1_only' }),
    ]));
    await expect(stat(join(home3, 'memory-runtime', 'capability-idempotency.sqlite'))).rejects.toThrow();
    expect(await readFile(l1LegacyLedger, 'utf-8')).toBe('L1-ONLY-LEGACY-LEDGER-SENTINEL');
    const l1Status = await l1.capability('/status?actor=user', {});
    expect(l1Status.status).toBe(200);
    expect(l1Status.headers['x-mebular-idempotency']).toBe('unavailable');
    expect(l1Status.body.data.idempotency.store.mode).toBe('l1-only');
    expect(l1Status.body.data.idempotency.store.sqlite.available).toBe(false);
    expect(l1Status.body.data.idempotency.store.sqlite.reason).toBe('native_module_unavailable');
    expect(l1Status.body.data.idempotency.store.sqlite.provider).toBeUndefined();
    expect(l1Status.body.data.idempotency.warnings).toEqual(expect.arrayContaining(['idempotency_l1_only']));
    // 内部对象在 L1-only 下仍由 graph marker 提供零新重放（不受 L2 缺失影响）
    const l1SelfBody = {
      actor: actorAgent, kind: 'self_record', op: 'upsert', agentId: 'opencode',
      expectedRevision: 0, record: { displayName: 'L1 Agent' },
    };
    const l1Self1 = await l1.post('/internal-object', l1SelfBody, {
      'idempotency-key': 'l1-self', 'x-mebular-idempotency-scope': '2',
    });
    expect(l1Self1.status).toBe(200);
    const l1Epoch = await l1.app.storage.getCommittedWriteEpoch();
    const l1Events = (await l1.app.storage.listEvents()).length;
    const l1Self2 = await l1.post('/internal-object', l1SelfBody, {
      'idempotency-key': 'l1-self', 'x-mebular-idempotency-scope': '2',
    });
    expect(l1Self2.status).toBe(200);
    expect(await l1.app.storage.getCommittedWriteEpoch()).toBe(l1Epoch);
    expect((await l1.app.storage.listEvents()).length).toBe(l1Events);
  });

  it('v2 markerless old node 无 CAS → 409 idempotency_state_unknown 零写；带 CAS bootstrap 写 marker + warning', async () => {
    const ctx = await startCapability();
    // 直接写入 markerless 旧节点（用低层 commitDurableBatch 模拟 legacy 数据）
    const legacyNode = {
      id: 'legacy-node-1',
      type: 'fact',
      content: { subject: 'project', predicate: 'tool', object: 'markerless' },
      labels: [],
      createdBy: 'device-ab',
      signature: '',
      createdAt: 1000,
      updatedAt: 1000,
      validFrom: 1000,
      validTo: 9999999999999,
      tags: [],
      namespace: 'default',
    };
    await ctx.app.storage.getCoordinator().withWriteLock(async (session) => {
      await ctx.app.storage.commitDurableBatch({ puts: [legacyNode] }, session.permit);
    });
    const epoch = await ctx.app.storage.getCommittedWriteEpoch();
    const events = (await ctx.app.storage.listEvents()).length;
    const headers = { 'idempotency-key': 'update-legacy-key', 'x-mebular-idempotency-scope': '2' };
    const unknown = await ctx.post('/update', {
      actor: actorUser,
      items: [{ id: legacyNode.id, patch: { content: { object: 'attempt' } } }],
    }, headers);
    expect(unknown.status).toBe(409);
    expect(unknown.body.error.code).toBe('idempotency_state_unknown');
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch);
    expect((await ctx.app.storage.listEvents()).length).toBe(events);
    expect((await ctx.app.graph.getNode(legacyNode.id)).content.object).toBe('markerless');

    const bootstrap = await ctx.post('/update', {
      actor: actorUser,
      items: [{ id: legacyNode.id, patch: { content: { object: 'bootstrapped' } }, expectedUpdatedAt: 1000 }],
    }, headers);
    expect(bootstrap.status).toBe(200);
    expect(bootstrap.body.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'legacy_marker_bootstrap' }),
    ]));
    const updatedNode = await ctx.app.graph.getNode(legacyNode.id);
    expect(updatedNode.content.object).toBe('bootstrapped');
    expect(updatedNode.metadata.idempotency).toMatchObject({ v: 2 });
  });

  it('L2 损坏隔离重置 warning；SupersessionIndex 命中旧 key → 409 idempotency_superseded 零写', async () => {
    const home = await mkdtemp(join(tmpdir(), 'capability-l2-corrupt-'));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    await mkdir(join(home, 'memory-runtime'), { recursive: true });
    await writeFile(join(home, 'memory-runtime', 'capability-idempotency.sqlite'), 'corrupt-bytes');
    delete process.env.MEBULAR_CAPABILITY_TOKEN;
    const ctx = await startCapability({ home, deviceId: 'device-corrupt' });
    const status = await ctx.capability('/status?actor=user', {});
    expect(status.status).toBe(200);
    expect(status.body.data.idempotency.warnings).toEqual(expect.arrayContaining(['idempotency_l2_reset']));
    const files = await readdir(join(home, 'memory-runtime'));
    expect(files.some((name) => name.startsWith('capability-idempotency.sqlite.corrupt-'))).toBe(true);

    // 写入旧 key 的持久 reintent op record -> 旧 scopeHash 永久 409 superseded
    const oldKey = 'superseded-old-key';
    const oldScopeHash = l2ScopeHash(ctx.tokenId ?? 'none', 'write', oldKey);
    const from = { lineageRootId: 'ob_old_r', leafId: 'ob_old_leaf', requestId: 'req_old' };
    const to = { lineageRootId: 'ob_new_r', id: 'ob_new_r', requestId: 'req_new' };
    const reintent = {
      v: 1, opId: 'op_supersede_uuid', op: 'reintent',
      scopeHash: computeReintentScopeHash(from.lineageRootId),
      requestHash: computeReintentRequestHash({ from, to, newBodyHash: 'a'.repeat(64), oldScopeHash, oldRequestId: from.requestId, supersedes: true }),
      at: Date.now(), from, to, newBodyHash: 'a'.repeat(64), oldScopeHash, oldRequestId: from.requestId, supersedes: true,
    };
    await ctx.app.storage.getCoordinator().withWriteLock(async (session) => {
      await ctx.app.storage.commitInternalObject({
        eventSpecs: [{ type: 'internal_object_op', data: reintent }],
        puts: [], tombstones: [],
        opRecord: { scopeHash: reintent.scopeHash, requestHash: reintent.requestHash },
        expect: { marker: null },
      }, session.permit);
    });
    const epoch = await ctx.app.storage.getCommittedWriteEpoch();
    const events = (await ctx.app.storage.listEvents()).length;
    const superseded = await ctx.post('/write', { actor: actorUser, items: [factItem('old-key-body')] }, {
      'idempotency-key': oldKey,
      'x-mebular-idempotency-scope': '2',
    });
    expect(superseded.status).toBe(409);
    expect(superseded.body.error.code).toBe('idempotency_superseded');
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch);
    expect((await ctx.app.storage.listEvents()).length).toBe(events);
  });
});

describe('capability AB：delete internal_object_op / internal-object', () => {
  it('delete 129 → 413 internal_op_targets_exceeded 零写；128 成功；duplicate 零新 event/counter/投影/epoch；未授权 internal 不删', async () => {
    const ctx = await startCapability();
    const tooMany = Array.from({ length: 129 }, (_, i) => `missing-${i}`);
    const before = await ctx.app.storage.getCommittedWriteEpoch();
    const rejected = await ctx.post('/delete', { actor: actorUser, ids: tooMany }, {
      'idempotency-key': 'delete-129',
      'x-mebular-idempotency-scope': '2',
    });
    expect(rejected.status).toBe(413);
    expect(rejected.body.error.code).toBe('internal_op_targets_exceeded');
    expect(rejected.body.error.details).toEqual({ targetCount: 129, max: 128 });
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(before);

    // 种子 128 个节点（单 batch）
    const nodes = Array.from({ length: 128 }, (_, i) => ({
      id: `del-target-${String(i).padStart(3, '0')}`,
      type: 'fact',
      content: { subject: 's', predicate: 'p', object: `o${i}` },
      labels: [],
      createdBy: 'device-ab',
      signature: '',
      createdAt: 1000 + i,
      updatedAt: 1000 + i,
      validFrom: 1000 + i,
      validTo: 9999999999999,
      tags: [],
      namespace: 'default',
    }));
    await ctx.app.storage.getCoordinator().withWriteLock(async (session) => {
      await ctx.app.storage.commitDurableBatch({ puts: nodes }, session.permit);
    });
    const ids = nodes.map((n) => n.id);
    const epochBeforeDelete = await ctx.app.storage.getCommittedWriteEpoch();
    const eventsBeforeDelete = (await ctx.app.storage.listEvents()).length;
    const headers = { 'idempotency-key': 'delete-128', 'x-mebular-idempotency-scope': '2' };
    const deleted = await ctx.post('/delete', { actor: actorUser, ids }, headers);
    expect(deleted.status).toBe(200);
    expect(deleted.body.data.deleted).toHaveLength(128);
    expect(deleted.body.data.notFound).toEqual([]);
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBeforeDelete + 1);
    const eventsAfter = await ctx.app.storage.listEvents();
    expect(eventsAfter.length).toBe(eventsBeforeDelete + 129); // 1 internal_object_op + 128 node_deleted
    const opEvent = eventsAfter.find((event) => event.type === 'internal_object_op');
    expect(opEvent?.data).toMatchObject({ op: 'delete', targetCount: 128 });
    for (const id of ids) {
      expect((await ctx.app.graph.getNode(id))?.metadata?.internal).toBeUndefined();
      expect((await ctx.app.graph.getNode(id))?.deletedAt).toBeGreaterThan(0);
    }
    const epochAfterDelete = await ctx.app.storage.getCommittedWriteEpoch();
    const metaAfterDelete = await ctx.app.storage.getStorageMeta();
    const dup = await ctx.post('/delete', { actor: actorUser, ids }, headers);
    expect(dup.status).toBe(200);
    expect(dup.body.data.deleted).toHaveLength(128);
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochAfterDelete);
    expect((await ctx.app.storage.listEvents()).length).toBe(eventsAfter.length);
    expect((await ctx.app.storage.getStorageMeta()).authorCounter).toBe(metaAfterDelete.authorCounter);

    // 未授权 internal 不删
    const internal = {
      ...nodes[0],
      id: 'internal-object-seed',
      metadata: { internal: true, internalObject: { schema: 1, kind: 'compact' } },
    };
    await ctx.app.storage.getCoordinator().withWriteLock(async (session) => {
      await ctx.app.storage.commitDurableBatch({ puts: [internal] }, session.permit);
    });
    const guarded = await ctx.post('/delete', { actor: actorUser, ids: [internal.id] }, {
      'idempotency-key': 'delete-internal',
      'x-mebular-idempotency-scope': '2',
    });
    expect(guarded.status).toBe(200);
    expect(guarded.body.data.internal).toEqual([internal.id]);
    expect((await ctx.app.graph.getNode(internal.id)).deletedAt).toBeUndefined();
  });

  it('internal-object self_record v2：一次提交单 event/epoch，同 key 重试零新；删除 compact 保留 marker', async () => {
    const ctx = await startCapability();
    const headers = { 'idempotency-key': 'self-v2-1', 'x-mebular-idempotency-scope': '2' };
    const payload = {
      actor: actorAgent, kind: 'self_record', op: 'upsert', agentId: 'opencode',
      expectedRevision: 0, record: { displayName: 'AB Agent', goals: ['ship'] },
    };
    const epoch0 = await ctx.app.storage.getCommittedWriteEpoch();
    const events0 = (await ctx.app.storage.listEvents()).length;
    const first = await ctx.post('/internal-object', payload, headers);
    expect(first.status).toBe(200);
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch0 + 1);
    expect((await ctx.app.storage.listEvents()).length).toBe(events0 + 1);
    const id = first.body.data.object.id;
    const node = await ctx.app.graph.getNode(id);
    expect(node.metadata.idempotency).toMatchObject({ v: 2, kind: 'internal_object' });
    const retry = await ctx.post('/internal-object', payload, headers);
    expect(retry.status).toBe(200);
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch0 + 1);
    expect((await ctx.app.storage.listEvents()).length).toBe(events0 + 1);
  });
});


describe('AB P1/P2 修复回归：/sync 无锁网络、单 batch、restart 重放、purge L1', () => {
  it('POST /sync：网络等待不持 LCK-4，SyncManager 内部写锁不重入；幂等 key 重放不重复触发', async () => {
    const ctx = await startCapability();
    const coordinator = ctx.app.storage.getCoordinator();
    const originalSync = ctx.service.sync.bind(ctx.service);
    const originalSyncStatus = ctx.service.syncStatus?.bind(ctx.service);
    let syncCalls = 0;
    let innerLockMs = -1;
    let innerWrote = false;
    ctx.service.syncStatus = async () => ({
      running: true,
      pendingEventCount: 0,
      lastSyncAt: null,
      isSyncing: false,
    });
    ctx.service.sync = async (peerId) => {
      syncCalls += 1;
      const started = Date.now();
      // 若外层 withIdempotency 仍持 LCK-4，这里会等待 5s/超时；修复后应立即获得短锁提交。
      await coordinator.withWriteLock(async (session) => {
        await ctx.app.graph.createNode('fact', {
          subject: 'sync', predicate: 'lock-free', object: `call-${syncCalls}`,
        }, undefined, { namespace: 'default' }, session.permit);
        innerWrote = true;
      });
      innerLockMs = Date.now() - started;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return {
        peerDeviceId: peerId,
        receivedEvents: 1,
        sentEvents: 1,
        duplicates: 0,
        conflicts: [],
        durationMs: 30,
      };
    };
    try {
      const headers = { 'idempotency-key': 'sync-lock-free-key', 'x-mebular-idempotency-scope': '2' };
      const body = { action: 'now', peerId: 'device-peer', waitMs: 5000 };
      const first = await ctx.post('/sync', body, headers);
      expect(first.status).toBe(200);
      expect(first.body.data).toMatchObject({ synced: true, peerId: 'device-peer', pushed: 1, applied: 1 });
      expect(innerWrote).toBe(true);
      expect(innerLockMs).toBeGreaterThanOrEqual(0);
      expect(innerLockMs).toBeLessThan(1500);
      expect(syncCalls).toBe(1);

      const replay = await ctx.post('/sync', body, headers);
      expect(replay.status).toBe(200);
      expect(replay.body.data.replayed).toBe(true);
      expect(syncCalls).toBe(1);
    } finally {
      ctx.service.sync = originalSync;
      if (originalSyncStatus) ctx.service.syncStatus = originalSyncStatus;
      else delete ctx.service.syncStatus;
    }
  });

  it('capability /write supersedes 与 /update(content+tags+validTo) 各单 commitDurableBatch', async () => {
    const ctx = await startCapability();
    try {
      const headers = { 'x-mebular-idempotency-scope': '2' };
      const oldCreate = await ctx.post('/write', {
        actor: actorUser,
        items: [factItem('old-fact')],
      }, headers);
      expect(oldCreate.status).toBe(200);
      const oldId = oldCreate.body.data.results[0].id;

      const commitSpy = jest.spyOn(ctx.app.storage, 'commitDurableBatch');
      const newCreate = await ctx.post('/write', {
        actor: actorUser,
        items: [factItem('new-fact', {
          validFrom: Date.now(),
          supersedes: [oldId],
        })],
      }, headers);
      expect(newCreate.status).toBe(200);
      expect(commitSpy).toHaveBeenCalledTimes(1);
      const newId = newCreate.body.data.results[0].id;
      expect((await ctx.app.graph.getNode(oldId))?.metadata?.supersededBy).toBe(newId);
      const edgeList = await ctx.app.graph.listEdges({ source: newId, relation: 'supersedes' });
      expect(edgeList.map((e) => e.target)).toContain(oldId);
      commitSpy.mockRestore();

      const updBase = await ctx.post('/write', {
        actor: actorUser,
        items: [factItem('update-base')],
      }, headers);
      const updId = updBase.body.data.results[0].id;
      const before = await ctx.app.graph.getNode(updId);
      const updateSpy = jest.spyOn(ctx.app.storage, 'commitDurableBatch');
      const updated = await ctx.post('/update', {
        actor: actorUser,
        items: [{
          id: updId,
          expectedUpdatedAt: before.updatedAt,
          patch: {
            content: { subject: 'project', predicate: 'tool', object: 'updated-object' },
            tags: ['updated-tag'],
            validTo: Date.now() + 60_000,
          },
        }],
      }, headers);
      expect(updated.status).toBe(200);
      expect(updated.body.data.updated).toBe(1);
      expect(updateSpy).toHaveBeenCalledTimes(1);
      const after = await ctx.app.graph.getNode(updId);
      expect(after?.content).toMatchObject({ object: 'updated-object' });
      expect(after?.tags).toEqual(['updated-tag']);
      expect(after?.validTo).toBeGreaterThan(Date.now());
      updateSpy.mockRestore();
    } finally {
      // cleanups 统一 close server -> shutdown app
    }
  });

  it('P2 重放：batch write 与 delete 在重启+L2 丢失后仍重建完整响应且零新写', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-replay-token';
    const ctx = await startCapability();
    try {
      const headers = { 'x-mebular-idempotency-scope': '2' };
      const writeBodyReq = {
        actor: actorUser,
        items: [factItem('batch-a'), factItem('batch-b')],
      };
      const writeHeaders = { ...headers, 'idempotency-key': 'batch-write-replay-key' };
      const firstWrite = await ctx.post('/write', writeBodyReq, writeHeaders);
      expect(firstWrite.status).toBe(200);
      const firstIds = firstWrite.body.data.results.map((r) => r.id);
      expect(firstIds).toHaveLength(2);

      const delBody = { actor: actorUser, ids: firstIds };
      const delHeaders = { ...headers, 'idempotency-key': 'batch-delete-replay-key' };
      const deleted = await ctx.post('/delete', delBody, delHeaders);
      expect(deleted.status).toBe(200);
      expect(deleted.body.data.deleted).toHaveLength(2);
      const epochAfter = await ctx.app.storage.getCommittedWriteEpoch();
      const eventsAfter = (await ctx.app.storage.listEvents()).length;

      await ctx.server.close();
      await ctx.app.shutdown();
      cleanups.pop();
      const sqlitePath = join(ctx.home, 'memory-runtime', 'capability-idempotency.sqlite');
      for (const suffix of ['', '-wal', '-shm']) await rm(`${sqlitePath}${suffix}`, { force: true });

      const reopened = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
      try {
        // r12 §5.7.5 (Chief ruling): deleted-origin write replay is 409 even on
        // cold cache/L2 loss; delete replay keeps its idempotent 200 semantics.
        const writeReplay = await reopened.post('/write', writeBodyReq, writeHeaders);
        expect(writeReplay.status).toBe(409);
        expect(writeReplay.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
        expect(await reopened.app.storage.getCommittedWriteEpoch()).toBe(epochAfter);
        expect((await reopened.app.storage.listEvents()).length).toBe(eventsAfter);
        for (const id of firstIds) expect((await reopened.app.graph.getNode(id))?.deletedAt).toBeDefined();
        const deleteReplay = await reopened.post('/delete', delBody, delHeaders);
        expect(deleteReplay.status).toBe(200);
        expect(deleteReplay.body.data.replayed).toBe(true);
        expect(deleteReplay.body.data.deleted).toEqual(expect.arrayContaining(firstIds));
        expect(await reopened.app.storage.getCommittedWriteEpoch()).toBe(epochAfter);
        expect((await reopened.app.storage.listEvents()).length).toBe(eventsAfter);
      } finally {
        await reopened.server.close().catch(() => undefined);
        await reopened.app.shutdown().catch(() => undefined);
        cleanups.pop();
      }
    } finally {
      await ctx.app.shutdown().catch(() => undefined);
    }
  });

  it('P2 重放：L2 仍存在时重启 batch write 与 delete 仍返回完整 results/deleted/notFound', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-replay-l2-token';
    const ctx = await startCapability();
    try {
      const headers = { 'x-mebular-idempotency-scope': '2' };
      const writeBodyReq = {
        actor: actorUser,
        items: [factItem('l2-batch-a'), factItem('l2-batch-b')],
      };
      const writeHeaders = { ...headers, 'idempotency-key': 'l2-batch-write-key' };
      const firstWrite = await ctx.post('/write', writeBodyReq, writeHeaders);
      expect(firstWrite.status).toBe(200);
      const firstIds = firstWrite.body.data.results.map((r) => r.id);
      expect(firstIds).toHaveLength(2);

      const deleteBodyReq = { actor: actorUser, ids: [...firstIds] };
      const deleteHeaders = { ...headers, 'idempotency-key': 'l2-batch-delete-key' };
      const deleted = await ctx.post('/delete', deleteBodyReq, deleteHeaders);
      expect(deleted.status).toBe(200);
      expect(deleted.body.data.deleted).toEqual(expect.arrayContaining(firstIds));
      expect(deleted.body.data.notFound).toEqual([]);
      const epochAfter = await ctx.app.storage.getCommittedWriteEpoch();
      const eventsAfter = (await ctx.app.storage.listEvents()).length;

      await ctx.server.close();
      await ctx.app.shutdown();
      cleanups.pop();
      const reopened = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
      try {
        // Chief ruling r12 §5.7.5: even with L2 still present, deleted write
        // replay must be 409; delete replay remains 200 replayed=true.
        const writeReplay = await reopened.post('/write', writeBodyReq, writeHeaders);
        expect(writeReplay.status).toBe(409);
        expect(writeReplay.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
        expect(await reopened.app.storage.getCommittedWriteEpoch()).toBe(epochAfter);
        expect((await reopened.app.storage.listEvents()).length).toBe(eventsAfter);
        for (const id of firstIds) expect((await reopened.app.graph.getNode(id))?.deletedAt).toBeDefined();
        const deleteReplay = await reopened.post('/delete', deleteBodyReq, deleteHeaders);
        expect(deleteReplay.status).toBe(200);
        expect(deleteReplay.body.data.replayed).toBe(true);
        expect(deleteReplay.body.data.deleted).toEqual(expect.arrayContaining(firstIds));
        expect(deleteReplay.body.data.notFound).toEqual([]);
        expect(await reopened.app.storage.getCommittedWriteEpoch()).toBe(epochAfter);
        expect((await reopened.app.storage.listEvents()).length).toBe(eventsAfter);
      } finally {
        await reopened.server.close().catch(() => undefined);
        await reopened.app.shutdown().catch(() => undefined);
        cleanups.pop();
      }
    } finally {
      await ctx.app.shutdown().catch(() => undefined);
    }
  });

  it('P2 namespace purge：运行中 capability L1/L2/索引失效，旧 key 不重放已删节点且状态披露 warning', async () => {
    const ctx = await startCapability();
    try {
      const headers = { 'x-mebular-idempotency-scope': '2', 'idempotency-key': 'purge-key-1' };
      const body = { actor: actorUser, items: [factItem('purge-object')] };
      const first = await ctx.post('/write', body, headers);
      expect(first.status).toBe(200);
      const oldId = first.body.data.results[0].id;
      const purge = await ctx.app.purgeNamespace('default');
      expect(purge.events).toBeGreaterThan(0);
      expect(purge.warning).toBe('namespace_purge_idempotency_lost');
      const status = await ctx.capability('/status?actor=user', {});
      expect(status.body.data.idempotency.warnings).toEqual(expect.arrayContaining(['namespace_purge_idempotency_lost']));
      const retry = await ctx.post('/write', body, headers);
      expect(retry.status).toBe(200);
      expect(retry.body.data.results[0].id).not.toBe(oldId);
      expect(retry.body.data.replayed).toBe(false);
      expect(await ctx.app.graph.getNode(oldId)).toBeNull();
    } finally {
      // cleanups 统一 close server -> shutdown app
    }
  });
});


describe('AB 第二轮 P1/P2：多 item 单 batch / 完整重放 / 索引 fail-closed / 并发 sync', () => {
  const aHeaders = { 'x-mebular-idempotency-scope': '2' };
  const item = (clientItemId, kind, content, extra = {}) => ({
    clientItemId,
    domain: 'default',
    kind,
    content,
    provenance: { source: 'runtime', extractor: 'heuristic' },
    ...extra,
  });
  const detailItem = (clientItemId, recordId, text) => ({
    clientItemId,
    domain: 'default',
    detailKind: 'raw_chunk',
    role: 'user',
    text,
    recordIds: [recordId],
    provenance: { source: 'runtime', writerType: 'system', writerId: 'system', at: Date.now() },
  });

  it('多 item 非 entity /write 与多 item /update 各 1 次 commit；故障零写重试补齐；重放完整 results', async () => {
    const ctx = await startCapability();
    try {
      const items = [
        item(unique('multi-c1'), 'fact', { subject: 'project', predicate: 'tool', object: unique('multi-f1') }),
        item(unique('multi-c2'), 'observation', { content: unique('multi-o1') }),
        item(unique('multi-c3'), 'preference', { entity: 'user', preferenceType: 'theme', value: unique('dark') }),
        item(unique('multi-c4'), 'skill', { name: unique('multi-skill'), description: 'desc', category: 'ops' }),
      ];
      const commitSpy = jest.spyOn(ctx.app.storage, 'commitDurableBatch');
      const epoch0 = await ctx.app.storage.getCommittedWriteEpoch();
      const key = unique('multi-write-key');
      const first = await ctx.post('/write', { actor: actorUser, items }, { ...aHeaders, 'idempotency-key': key });
      expect(first.status).toBe(200);
      expect(first.body.data).toMatchObject({ created: 4, duplicates: 0, failed: 0, partial: false });
      expect(commitSpy).toHaveBeenCalledTimes(1);
      expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch0 + 1);
      const ids = first.body.data.results.map((entry) => entry.id);
      expect(new Set(ids).size).toBe(4);

      commitSpy.mockClear();
      const replay = await ctx.post('/write', { actor: actorUser, items }, { ...aHeaders, 'idempotency-key': key });
      expect(replay.status).toBe(200);
      expect(replay.body.data.replayed).toBe(true);
      expect(replay.body.data.results.map((entry) => entry.id)).toEqual(ids);
      expect(commitSpy).not.toHaveBeenCalled();

      const updateItems = [
        { id: ids[0], patch: { content: { subject: 'project', predicate: 'tool', object: unique('multi-f1-updated') }, tags: ['updated'] } },
        { id: ids[1], patch: { metadata: { note: 'updated-obs' } } },
      ];
      commitSpy.mockClear();
      const epoch1 = await ctx.app.storage.getCommittedWriteEpoch();
      const updKey = unique('multi-update-key');
      const updated = await ctx.post('/update', { actor: actorUser, items: updateItems }, { ...aHeaders, 'idempotency-key': updKey });
      expect(updated.status).toBe(200);
      expect(updated.body.data.updated).toBe(2);
      expect(updated.body.data.results.map((entry) => entry.id)).toEqual(updateItems.map((entry) => entry.id));
      expect(commitSpy).toHaveBeenCalledTimes(1);
      expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch1 + 1);

      commitSpy.mockClear();
      const updReplay = await ctx.post('/update', { actor: actorUser, items: updateItems }, { ...aHeaders, 'idempotency-key': updKey });
      expect(updReplay.status).toBe(200);
      expect(updReplay.body.data.replayed).toBe(true);
      expect(updReplay.body.data.results.map((entry) => entry.id)).toEqual(updateItems.map((entry) => entry.id));
      expect(updReplay.body.data.updated).toBe(2);
      expect(commitSpy).not.toHaveBeenCalled();
      commitSpy.mockRestore();

      // 注入 commit 失败：整批零写；重试同 key 补齐全部 item（无丢无重）
      const failItems = [
        item(unique('fail-c1'), 'observation', { content: unique('fail-o1') }),
        item(unique('fail-c2'), 'observation', { content: unique('fail-o2') }),
      ];
      const failKey = unique('multi-fail-key');
      const epochBeforeFail = await ctx.app.storage.getCommittedWriteEpoch();
      const failSpy = jest.spyOn(ctx.app.storage, 'commitDurableBatch').mockRejectedValueOnce(new Error('injected batch failure'));
      const failed = await ctx.post('/write', { actor: actorUser, items: failItems }, { ...aHeaders, 'idempotency-key': failKey });
      expect(failed.status).toBe(200);
      expect(failed.body.data).toMatchObject({ created: 0, failed: 2, partial: true });
      expect(failed.body.data.results.map((entry) => entry.status)).toEqual(['failed', 'failed']);
      expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBeforeFail);
      expect((await ctx.app.storage.listNodes({ namespace: 'default' }))
        .filter((node) => failItems.some((it) => node.content?.content === it.content.content))).toHaveLength(0);
      const retried = await ctx.post('/write', { actor: actorUser, items: failItems }, { ...aHeaders, 'idempotency-key': failKey });
      expect(retried.status).toBe(200);
      expect(retried.body.data).toMatchObject({ created: 2, failed: 0, partial: false });
      expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBeforeFail + 1);
      const retreyReplay = await ctx.post('/write', { actor: actorUser, items: failItems }, { ...aHeaders, 'idempotency-key': failKey });
      expect(retreyReplay.status).toBe(200);
      expect(retreyReplay.body.data.replayed).toBe(true);
      expect(retreyReplay.body.data.results.map((entry) => entry.id))
        .toEqual(retried.body.data.results.map((entry) => entry.id));
      failSpy.mockRestore();
    } finally {
      // cleanups
    }
  });

  it('detail:write / detail:delete 多 item 单 batch；重启+L2 丢失后 write marker 重放完整 results', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-detail-batch-token';
    const ctx = await startCapability();
    try {
      const rec = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('det-rec-c'), 'observation', { content: unique('detail-record-batch') })],
      }, aHeaders);
      expect(rec.status).toBe(200);
      const recordId = rec.body.data.results[0].id;
      const detailBody = {
        actor: actorUser,
        op: 'write',
        items: [
          detailItem(unique('det-c1'), recordId, unique('detail-batch-a')),
          detailItem(unique('det-c2'), recordId, unique('detail-batch-b')),
        ],
      };
      const writeKey = 'detail-batch-write-key';
      const commitSpy = jest.spyOn(ctx.app.storage, 'commitDurableBatch');
      const epoch0 = await ctx.app.storage.getCommittedWriteEpoch();
      const first = await ctx.post('/detail', detailBody, { ...aHeaders, 'idempotency-key': writeKey });
      expect(first.status).toBe(200);
      expect(first.body.data).toMatchObject({ created: 2, duplicates: 0, failed: 0, partial: false });
      expect(commitSpy).toHaveBeenCalledTimes(1);
      expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch0 + 1);
      const detailIds = first.body.data.results.map((entry) => entry.id);
      commitSpy.mockClear();
      const replay = await ctx.post('/detail', detailBody, { ...aHeaders, 'idempotency-key': writeKey });
      expect(replay.status).toBe(200);
      expect(replay.body.data.replayed).toBe(true);
      expect(replay.body.data.results.map((entry) => entry.id)).toEqual(detailIds);
      expect(commitSpy).not.toHaveBeenCalled();
      commitSpy.mockRestore();

      // detail:write 超 1MiB -> 413 payload_too_large 整体拒绝，零写零 epoch
      const epochBeforeHuge = await ctx.app.storage.getCommittedWriteEpoch();
      const hugeDetail = await ctx.post('/detail', {
        actor: actorUser,
        op: 'write',
        items: [
          detailItem(unique('det-huge-1'), recordId, `a${'x'.repeat(250 * 1024)}`),
          detailItem(unique('det-huge-2'), recordId, `b${'x'.repeat(250 * 1024)}`),
          detailItem(unique('det-huge-3'), recordId, `c${'x'.repeat(250 * 1024)}`),
        ],
      }, { ...aHeaders, 'idempotency-key': 'detail-huge-key' });
      expect(hugeDetail.status).toBe(413);
      expect(hugeDetail.body.error.code).toBe('payload_too_large');
      expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBeforeHuge);
      expect((await ctx.app.graph.listNodes({ type: 'detail_record' }))
        .filter((node) => ['a', 'b', 'c'].includes(String(node.content?.text ?? '').slice(0, 1)) && String(node.content?.text ?? '').length > 100_000)).toHaveLength(0);

      await ctx.server.close();
      await ctx.app.shutdown();
      cleanups.pop();
      const sqlitePath = join(ctx.home, 'memory-runtime', 'capability-idempotency.sqlite');
      for (const suffix of ['', '-wal', '-shm']) await rm(`${sqlitePath}${suffix}`, { force: true });
      const reopened = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
      try {
        const epochAfter = await reopened.app.storage.getCommittedWriteEpoch();
        const eventsAfter = (await reopened.app.storage.listEvents()).length;
        const wReplay = await reopened.post('/detail', detailBody, { ...aHeaders, 'idempotency-key': writeKey });
        expect(wReplay.status).toBe(200);
        expect(wReplay.body.data.replayed).toBe(true);
        expect(wReplay.body.data.results.map((entry) => entry.id)).toEqual(detailIds);
        expect(await reopened.app.storage.getCommittedWriteEpoch()).toBe(epochAfter);
        expect((await reopened.app.storage.listEvents()).length).toBe(eventsAfter);

        const delBody = { actor: actorUser, op: 'delete', ids: detailIds, reason: 'user_requested' };
        const delKey = 'detail-batch-delete-key';
        const delSpy = jest.spyOn(reopened.app.storage, 'commitDurableBatch');
        const epoch1 = await reopened.app.storage.getCommittedWriteEpoch();
        const deleted = await reopened.post('/detail', delBody, { ...aHeaders, 'idempotency-key': delKey });
        expect(deleted.status).toBe(200);
        expect(deleted.body.data.deleted).toEqual(expect.arrayContaining(detailIds));
        expect(delSpy).toHaveBeenCalledTimes(1);
        expect(await reopened.app.storage.getCommittedWriteEpoch()).toBe(epoch1 + 1);
        delSpy.mockClear();
        const delReplay = await reopened.post('/detail', delBody, { ...aHeaders, 'idempotency-key': delKey });
        expect(delReplay.status).toBe(200);
        expect(delReplay.body.data.replayed).toBe(true);
        expect(delReplay.body.data.deleted).toEqual(expect.arrayContaining(detailIds));
        expect(delSpy).not.toHaveBeenCalled();
        delSpy.mockRestore();
      } finally {
        await reopened.server.close().catch(() => undefined);
        await reopened.app.shutdown().catch(() => undefined);
        cleanups.pop();
      }
    } finally {
      // cleanups
    }
  });

  it('archive/retire/update 多 ID 重启+L2 丢失后重放完整 archived/retired/results', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-archive-batch-token';
    const ctx = await startCapability();
    try {
      const created = await ctx.post('/write', {
        actor: actorUser,
        items: [
          item(unique('arch-c1'), 'fact', { subject: 's', predicate: 'p', object: unique('arch-1') }),
          item(unique('arch-c2'), 'fact', { subject: 's', predicate: 'p', object: unique('arch-2') }),
          item(unique('ret-c1'), 'fact', { subject: 's', predicate: 'p', object: unique('ret-1') }),
          item(unique('ret-c2'), 'fact', { subject: 's', predicate: 'p', object: unique('ret-2') }),
          item(unique('upd-c1'), 'fact', { subject: 's', predicate: 'p', object: unique('upd-1') }),
          item(unique('upd-c2'), 'fact', { subject: 's', predicate: 'p', object: unique('upd-2') }),
        ],
      }, aHeaders);
      expect(created.status).toBe(200);
      const ids = created.body.data.results.map((entry) => entry.id);
      const archiveBody = { actor: actorUser, archived: true, ids: ids.slice(0, 2) };
      const archiveKey = 'multi-archive-key';
      const archived = await ctx.post('/archive', archiveBody, { ...aHeaders, 'idempotency-key': archiveKey });
      expect(archived.status).toBe(200);
      expect(archived.body.data.archived).toEqual(expect.arrayContaining(archiveBody.ids));
      const retireBody = { actor: actorUser, ids: ids.slice(2, 4), reason: 'multi-retire' };
      const retireKey = 'multi-retire-key';
      const retired = await ctx.post('/retire', retireBody, { ...aHeaders, 'idempotency-key': retireKey });
      expect(retired.status).toBe(200);
      expect(retired.body.data.retired).toEqual(expect.arrayContaining(retireBody.ids));
      const updateNodes = await Promise.all(ids.slice(4, 6).map((id) => ctx.app.graph.getNode(id)));
      const updateBody = {
        actor: actorUser,
        items: ids.slice(4, 6).map((id, index) => ({
          id,
          expectedUpdatedAt: updateNodes[index].updatedAt,
          patch: { metadata: { batchNote: 'multi-update' } },
        })),
      };
      const updateKey = 'multi-update-replay-key';
      const updated = await ctx.post('/update', updateBody, { ...aHeaders, 'idempotency-key': updateKey });
      expect(updated.status).toBe(200);
      expect(updated.body.data.updated).toBe(2);

      const assertReplays = async (instance) => {
        const epochAfter = await instance.app.storage.getCommittedWriteEpoch();
        const eventsAfter = (await instance.app.storage.listEvents()).length;
        const aReplay = await instance.post('/archive', archiveBody, { ...aHeaders, 'idempotency-key': archiveKey });
        expect(aReplay.status).toBe(200);
        expect(aReplay.body.data.replayed).toBe(true);
        expect(aReplay.body.data.archived).toEqual(expect.arrayContaining(archiveBody.ids));
        const rReplay = await instance.post('/retire', retireBody, { ...aHeaders, 'idempotency-key': retireKey });
        expect(rReplay.status).toBe(200);
        expect(rReplay.body.data.replayed).toBe(true);
        expect(rReplay.body.data.retired).toEqual(expect.arrayContaining(retireBody.ids));
        const uReplay = await instance.post('/update', updateBody, { ...aHeaders, 'idempotency-key': updateKey });
        expect(uReplay.status).toBe(200);
        expect(uReplay.body.data.replayed).toBe(true);
        expect(uReplay.body.data.results.map((entry) => entry.id)).toEqual(updateBody.items.map((entry) => entry.id));
        expect(uReplay.body.data.updated).toBe(2);
        expect(await instance.app.storage.getCommittedWriteEpoch()).toBe(epochAfter);
        expect((await instance.app.storage.listEvents()).length).toBe(eventsAfter);
      };

      // 重启 #1：L2 保留，验证 L2 receipt 命中时也会 lookupAll markers 重建完整响应
      await ctx.server.close();
      await ctx.app.shutdown();
      cleanups.pop();
      const reopenedL2 = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
      try {
        await assertReplays(reopenedL2);
      } finally {
        await reopenedL2.server.close().catch(() => undefined);
        await reopenedL2.app.shutdown().catch(() => undefined);
        cleanups.pop();
      }
      // 重启 #2：删除 L2，验证 graph marker 重放完整响应
      const sqlitePath = join(ctx.home, 'memory-runtime', 'capability-idempotency.sqlite');
      for (const suffix of ['', '-wal', '-shm']) await rm(`${sqlitePath}${suffix}`, { force: true });
      const reopenedMarker = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
      try {
        await assertReplays(reopenedMarker);
      } finally {
        await reopenedMarker.server.close().catch(() => undefined);
        await reopenedMarker.app.shutdown().catch(() => undefined);
        cleanups.pop();
      }
    } finally {
      // cleanups
    }
  });

  it('marker 集不完整时不当作完整 replay：write 落回 zero-new 补齐完整 results、不新建', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-incomplete-marker-token';
    const ctx = await startCapability();
    try {
      const headers = { ...aHeaders, 'idempotency-key': 'incomplete-marker-key' };
      const body = {
        actor: actorUser,
        items: [
          item(unique('incm-c1'), 'observation', { content: unique('incm-1') }),
          item(unique('incm-c2'), 'observation', { content: unique('incm-2') }),
        ],
      };
      const first = await ctx.post('/write', body, headers);
      expect(first.status).toBe(200);
      const ids = first.body.data.results.map((entry) => entry.id);
      // 人为抹掉第二个节点的 marker，模拟残缺 marker 集
      await ctx.app.storage.getCoordinator().withWriteLock(async (session) => {
        const node = await ctx.app.graph.getNode(ids[1]);
        const metadata = { ...(node.metadata ?? {}) };
        delete metadata.idempotency;
        await ctx.app.graph.updateNode(ids[1], { metadata }, session.permit);
      });
      await ctx.server.close();
      await ctx.app.shutdown();
      cleanups.pop();
      const sqlitePath = join(ctx.home, 'memory-runtime', 'capability-idempotency.sqlite');
      for (const suffix of ['', '-wal', '-shm']) await rm(`${sqlitePath}${suffix}`, { force: true });
      const reopened = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
      try {
        const epochAfter = await reopened.app.storage.getCommittedWriteEpoch();
        const eventsAfter = (await reopened.app.storage.listEvents()).length;
        const replay = await reopened.post('/write', body, headers);
        expect(replay.status).toBe(200);
        expect(replay.body.data.results.map((entry) => entry.id)).toEqual(ids);
        expect(replay.body.data.results.every((entry) => entry.status === 'duplicate')).toBe(true);
        expect(replay.body.data.replayed).toBe(false);
        expect(await reopened.app.storage.getCommittedWriteEpoch()).toBe(epochAfter);
        expect((await reopened.app.storage.listEvents()).length).toBe(eventsAfter);
      } finally {
        await reopened.server.close().catch(() => undefined);
        await reopened.app.shutdown().catch(() => undefined);
        cleanups.pop();
      }
    } finally {
      // cleanups
    }
  });

  it('多 namespace receipt namespace_hash=null：purge 一个 namespace 后重试不重放旧结果', async () => {
    const ctx = await startCapability();
    try {
      const headers = { ...aHeaders, 'idempotency-key': 'multi-ns-purge-key' };
      const body = {
        actor: actorUser,
        items: [
          item(unique('ns-c1'), 'fact', { subject: 's', predicate: 'p', object: unique('ns-default') }, { domain: 'default' }),
          item(unique('ns-c2'), 'observation', { content: unique('ns-other') }, { domain: 'other' }),
        ],
      };
      const first = await ctx.post('/write', body, headers);
      expect(first.status).toBe(200);
      const [defaultId, otherId] = first.body.data.results.map((entry) => entry.id);
      const purge = await ctx.app.purgeNamespace('default');
      expect(purge.warning).toBe('namespace_purge_idempotency_lost');
      const retry = await ctx.post('/write', body, headers);
      expect(retry.status).toBe(200);
      expect(retry.body.data.replayed).toBe(false);
      const [newDefaultId, newOtherId] = retry.body.data.results.map((entry) => entry.id);
      expect(newDefaultId).not.toBe(defaultId);
      expect(newOtherId).toBe(otherId);
      expect(await ctx.app.graph.getNode(defaultId)).toBeNull();
    } finally {
      // cleanups
    }
  });

  it('/sync 同 key 并发 single-flight：只触发一次 service.sync；重启后 L2 重放保留完整摘要', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-sync-sf-token';
    const ctx = await startCapability();
    try {
      let syncCalls = 0;
      ctx.service.syncStatus = async () => ({
        running: true, pendingEventCount: 0, lastSyncAt: null, isSyncing: false,
      });
      ctx.service.sync = async (peerId) => {
        syncCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 60));
        return {
          peerDeviceId: peerId,
          receivedEvents: 2,
          sentEvents: 3,
          duplicates: 1,
          conflicts: [],
          durationMs: 42,
        };
      };
      const headers = { ...aHeaders, 'idempotency-key': 'sync-singleflight-key' };
      const body = { action: 'now', peerId: 'device-peer', waitMs: 5000 };
      const [first, second] = await Promise.all([
        ctx.post('/sync', body, headers),
        ctx.post('/sync', body, headers),
      ]);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(syncCalls).toBe(1);
      expect(first.body.data).toMatchObject({
        synced: true, peerId: 'device-peer', applied: 2, pushed: 3, duplicates: 1, conflicts: 0, tookMs: 42,
      });
      expect(first.body.data.replayed).toBe(false);
      expect(second.body.data.replayed).toBe(true);
      expect(second.body.data).toMatchObject({
        synced: true, peerId: 'device-peer', applied: 2, pushed: 3, duplicates: 1, conflicts: 0, tookMs: 42,
      });

      await ctx.server.close();
      await ctx.app.shutdown();
      cleanups.pop();
      const reopened = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
      try {
        const replay = await reopened.post('/sync', body, headers);
        expect(replay.status).toBe(200);
        expect(replay.body.data.replayed).toBe(true);
        expect(replay.body.data).toMatchObject({
          synced: true, peerId: 'device-peer', applied: 2, pushed: 3, duplicates: 1, conflicts: 0, tookMs: 42,
        });
      } finally {
        await reopened.server.close().catch(() => undefined);
        await reopened.app.shutdown().catch(() => undefined);
        cleanups.pop();
      }
    } finally {
      // cleanups
    }
  });

  it('多 namespace delete + partial purge：重启恢复不复活；同 key 重试不 replay 已 purge IDs', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-partial-purge-delete-token';
    const ctx = await startCapability();
    try {
      const created = await ctx.post('/write', {
        actor: actorUser,
        items: [
          item(unique('del-ns1-c'), 'fact', { subject: 's', predicate: 'p', object: unique('del-ns1') }, { domain: 'default' }),
          item(unique('del-ns2-c'), 'fact', { subject: 's', predicate: 'p', object: unique('del-ns2') }, { domain: 'other' }),
        ],
      }, aHeaders);
      expect(created.status).toBe(200);
      const [idDefault, idOther] = created.body.data.results.map((entry) => entry.id);
      const delHeaders = { ...aHeaders, 'idempotency-key': 'partial-purge-delete-key' };
      const delBody = { actor: actorUser, ids: [idDefault, idOther] };
      const deleted = await ctx.post('/delete', delBody, delHeaders);
      expect(deleted.status).toBe(200);
      expect(deleted.body.data.deleted).toEqual(expect.arrayContaining([idDefault, idOther]));
      const purge = await ctx.app.purgeNamespace('default');
      expect(purge.warning).toBe('namespace_purge_idempotency_lost');
      // 直接触发 startup recovery（进程内等价 restart scan/apply）：不得复活已 purge 的 default target
      const { runStartupRecovery } = await import('@mebular/core');
      const recovered = await runStartupRecovery(ctx.app.storage, ctx.app.storage.getCoordinator());
      expect(recovered.plan.nodePuts.map((node) => node.id)).not.toContain(idDefault);
      expect(await ctx.app.graph.getNode(idDefault)).toBeNull();
      expect((await ctx.app.graph.getNode(idOther))?.deletedAt).toBeGreaterThan(0);
      const epochBefore = await ctx.app.storage.getCommittedWriteEpoch();
      const eventsBefore = (await ctx.app.storage.listEvents()).length;
      const retry = await ctx.post('/delete', delBody, delHeaders);
      expect(retry.status).toBe(200);
      expect(retry.body.data.replayed).toBe(false);
      expect(retry.body.data.deleted).not.toContain(idDefault);
      expect(retry.body.data.notFound).toContain(idDefault);
      expect(await ctx.app.graph.getNode(idDefault)).toBeNull();
      expect(await ctx.app.storage.getCommittedWriteEpoch()).toBeGreaterThan(epochBefore);
      expect((await ctx.app.storage.listEvents()).length).toBeGreaterThan(eventsBefore);
    } finally {
      // cleanups
    }
  });

  it('IdempotencyIndex fail-closed：持续不稳定 503 零写；internal_op_record_corrupt 保留原码；写后增量维护不重建', async () => {
    const ctx = await startCapability();
    const mSpy = jest.spyOn(IdempotencyMarkerIndex.prototype, 'rebuild');
    const oSpy = jest.spyOn(OpIndex.prototype, 'rebuild');
    const sSpy = jest.spyOn(SupersessionIndex.prototype, 'rebuild');
    try {
      const w1 = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('inc-c1'), 'observation', { content: unique('inc-o1') })],
      }, { ...aHeaders, 'idempotency-key': unique('inc-key-1') });
      expect(w1.status).toBe(200);
      const mCount = mSpy.mock.calls.length;
      const oCount = oSpy.mock.calls.length;
      const sCount = sSpy.mock.calls.length;
      expect(mCount).toBeGreaterThan(0);
      const w2 = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('inc-c2'), 'observation', { content: unique('inc-o2') })],
      }, { ...aHeaders, 'idempotency-key': unique('inc-key-2') });
      expect(w2.status).toBe(200);
      expect(mSpy.mock.calls.length).toBe(mCount);
      expect(oSpy.mock.calls.length).toBe(oCount);
      expect(sSpy.mock.calls.length).toBe(sCount);
      mSpy.mockRestore();
      oSpy.mockRestore();
      sSpy.mockRestore();

      const originalBegin = ctx.app.storage.beginConsistentRead.bind(ctx.app.storage);
      // 制造 epoch 前进（直接 storage 写，不经过 handler 的增量维护），使下一次请求必须从 durable view 重建索引。
      await ctx.app.storage.getCoordinator().withWriteLock(async (session) => {
        await ctx.app.graph.createNode('fact', {
          subject: 'epoch', predicate: 'bump', object: unique('bump'),
        }, undefined, { namespace: 'default' }, session.permit);
      });
      const beginSpy = jest.spyOn(ctx.app.storage, 'beginConsistentRead').mockImplementation(async () => {
        const view = await originalBegin();
        return { ...view, end: async () => ({ epoch: view.frozenEpoch + 1, consistent: false }) };
      });
      const epoch0 = await ctx.app.storage.getCommittedWriteEpoch();
      const events0 = (await ctx.app.storage.listEvents()).length;
      const mark = unique('unstable-write');
      const failed = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('unstable-c'), 'observation', { content: mark })],
      }, { ...aHeaders, 'idempotency-key': unique('unstable-key') });
      expect(failed.status).toBe(503);
      expect(failed.body.error).toMatchObject({ code: 'idempotency_authority_unavailable', retryable: true });
      expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch0);
      expect((await ctx.app.storage.listEvents()).length).toBe(events0);
      expect((await ctx.app.storage.listNodes({ namespace: 'default' }))
        .some((node) => node.content?.content === mark)).toBe(false);
      beginSpy.mockRestore();

      // 注入损坏的 internal_object_op 事件 -> 重建应保留 internal_op_record_corrupt（503 retryable false）零写
      await ctx.app.storage.getCoordinator().withWriteLock(async (session) => {
        await ctx.app.storage.commitDurableBatch({
          exactEvents: [{
            id: 'sha256:' + '1'.repeat(64),
            type: 'internal_object_op',
            timestamp: 1,
            vectorClock: { 'device-ab': 999 },
            data: { v: 1, opId: 'bad-shape' },
            author: 'device-ab',
            signature: '',
          }],
        }, session.permit);
      });
      const corruptEpoch = await ctx.app.storage.getCommittedWriteEpoch();
      const corruptEvents = (await ctx.app.storage.listEvents()).length;
      const mark2 = unique('corrupt-write');
      const corrupt = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('corrupt-c'), 'observation', { content: mark2 })],
      }, { ...aHeaders, 'idempotency-key': unique('corrupt-key') });
      expect(corrupt.status).toBe(503);
      expect(corrupt.body.error).toMatchObject({ code: 'internal_op_record_corrupt', retryable: false });
      expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(corruptEpoch);
      expect((await ctx.app.storage.listEvents()).length).toBe(corruptEvents);
      expect((await ctx.app.storage.listNodes({ namespace: 'default' }))
        .some((node) => node.content?.content === mark2)).toBe(false);
    } finally {
      mSpy.mockRestore();
      oSpy.mockRestore();
      sSpy.mockRestore();
    }
  });
});

describe('AB 第三轮 P1/P2：zero-marker replay / detail snapshot / field parity / archive noop / partial purge conflict', () => {
  const aHeaders = { 'x-mebular-idempotency-scope': '2' };
  const item = (clientItemId, kind, content, extra = {}) => ({
    clientItemId,
    domain: 'default',
    kind,
    content,
    provenance: { source: 'runtime', extractor: 'heuristic' },
    ...extra,
  });
  const detailItem = (clientItemId, recordId, text, domain = 'default') => ({
    clientItemId,
    domain,
    detailKind: 'raw_chunk',
    role: 'user',
    text,
    recordIds: [recordId],
    provenance: { source: 'runtime', extractor: 'host' },
  });

  async function restartKeepingL2(ctx) {
    await ctx.server.close();
    await ctx.app.shutdown();
    cleanups.pop();
    return startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
  }

  async function closeReopened(ctx) {
    await ctx.server.close().catch(() => undefined);
    await ctx.app.shutdown().catch(() => undefined);
    cleanups.pop();
  }

  it('多 item 全 duplicate 新 key（write/detail:write）重启保留 L2 后重放完整 results 且零写', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-zero-marker-dup-token';
    const ctx = await startCapability();
    try {
      const seedKey = 'zero-marker-seed-key';
      const duplicateKey = 'zero-marker-dup-key';
      const markA = unique('zero-dup-a');
      const markB = unique('zero-dup-b');
      const seedBody = {
        actor: actorUser,
        items: [
          item(unique('seed-c1'), 'observation', { content: markA }),
          item(unique('seed-c2'), 'observation', { content: markB }),
        ],
      };
      const seeded = await ctx.post('/write', seedBody, { ...aHeaders, 'idempotency-key': seedKey });
      expect(seeded.status).toBe(200);
      const seedIds = seeded.body.data.results.map((entry) => entry.id);

      const detailSeedBody = {
        actor: actorUser,
        op: 'write',
        items: [detailItem('detail-seed-c1', seedIds[0], unique('zero-detail-seed'))],
      };
      const detailSeedKey = 'zero-detail-seed-key';
      const detailSeeded = await ctx.post('/detail', detailSeedBody, { ...aHeaders, 'idempotency-key': detailSeedKey });
      expect(detailSeeded.status).toBe(200);
      const detailId = detailSeeded.body.data.results[0].id;
      const seedDetailText = detailSeedBody.items[0].text;

      const dupBody = {
        actor: actorUser,
        items: [
          item(unique('dup-c1'), 'observation', { content: markA }),
          item(unique('dup-c2'), 'observation', { content: markB }),
        ],
      };
      const dup = await ctx.post('/write', dupBody, { ...aHeaders, 'idempotency-key': duplicateKey });
      expect(dup.status).toBe(200);
      expect(dup.body.data).toMatchObject({ created: 0, duplicates: 2, failed: 0, partial: false });
      expect(dup.body.data.results.map((entry) => entry.id)).toEqual(seedIds);

      const detailDupBody = {
        actor: actorUser,
        op: 'write',
        items: [detailItem('detail-dup-c1', seedIds[0], seedDetailText)],
      };
      const detailDupKey = 'zero-detail-dup-key';
      const detailDup = await ctx.post('/detail', detailDupBody, { ...aHeaders, 'idempotency-key': detailDupKey });
      expect(detailDup.status).toBe(200);
      expect(detailDup.body.data).toMatchObject({ created: 0, duplicates: 1, failed: 0, partial: false });
      expect(detailDup.body.data.results[0].id).toBe(detailId);

      const reopened = await restartKeepingL2(ctx);
      try {
        const epochAfter = await reopened.app.storage.getCommittedWriteEpoch();
        const eventsAfter = (await reopened.app.storage.listEvents()).length;
        const writeReplay = await reopened.post('/write', dupBody, { ...aHeaders, 'idempotency-key': duplicateKey });
        expect(writeReplay.status).toBe(200);
        expect(writeReplay.body.data.replayed).toBe(true);
        expect(writeReplay.body.data.results.map((entry) => entry.id)).toEqual(seedIds);
        expect(writeReplay.body.data.results.every((entry) => entry.status === 'duplicate')).toBe(true);
        const detailReplay = await reopened.post('/detail', detailDupBody, { ...aHeaders, 'idempotency-key': detailDupKey });
        expect(detailReplay.status).toBe(200);
        expect(detailReplay.body.data.replayed).toBe(true);
        expect(detailReplay.body.data.results[0].id).toBe(detailId);
        expect(detailReplay.body.data.results[0]).toMatchObject({
          status: 'duplicate',
          type: 'detail_record',
          kind: 'detail_record',
          domain: 'default',
          detailKind: 'raw_chunk',
          clientItemId: 'detail-dup-c1',
        });
        expect(await reopened.app.storage.getCommittedWriteEpoch()).toBe(epochAfter);
        expect((await reopened.app.storage.listEvents()).length).toBe(eventsAfter);
      } finally {
        await closeReopened(reopened);
      }
    } finally {
      // cleanups 统一 close server -> shutdown app
    }
  });

  it('archive 全 deleted 无 marker：重启保留 L2 后按 receipt snapshot 重放，不 503、不丢 skipped', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-archive-noop-token';
    const ctx = await startCapability();
    try {
      const created = await ctx.post('/write', {
        actor: actorUser,
        items: [
          factItem(unique('archive-noop-a')),
          factItem(unique('archive-noop-b')),
        ],
      }, aHeaders);
      expect(created.status).toBe(200);
      const ids = created.body.data.results.map((entry) => entry.id);
      const deleted = await ctx.post('/delete', { actor: actorUser, ids }, { ...aHeaders, 'idempotency-key': 'archive-noop-del' });
      expect(deleted.status).toBe(200);
      const archiveKey = 'archive-all-deleted-key';
      const archiveBody = { actor: actorUser, ids, archived: true };
      const first = await ctx.post('/archive', archiveBody, { ...aHeaders, 'idempotency-key': archiveKey });
      expect(first.status).toBe(200);
      expect(first.body.data).toMatchObject({
        archived: [], unarchived: [], notFound: [], forbidden: [], internal: [], partial: false,
      });
      expect(first.body.data.skipped).toEqual(expect.arrayContaining(ids));

      const reopened = await restartKeepingL2(ctx);
      try {
        const epochAfter = await reopened.app.storage.getCommittedWriteEpoch();
        const eventsAfter = (await reopened.app.storage.listEvents()).length;
        const replay = await reopened.post('/archive', archiveBody, { ...aHeaders, 'idempotency-key': archiveKey });
        expect(replay.status).toBe(200);
        expect(replay.body.data.replayed).toBe(true);
        expect(replay.body.data.archived).toEqual([]);
        expect(replay.body.data.unarchived).toEqual([]);
        expect(replay.body.data.skipped).toEqual(expect.arrayContaining(ids));
        expect(replay.body.data.partial).toBe(false);
        expect(await reopened.app.storage.getCommittedWriteEpoch()).toBe(epochAfter);
        expect((await reopened.app.storage.listEvents()).length).toBe(eventsAfter);
      } finally {
        await closeReopened(reopened);
      }
    } finally {
      // cleanups
    }
  });

  it('detail:delete 含 forbidden/notFound 部分成功同 key 重放保留完整分类（不落回 execute 篡改响应）', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-detail-partial-token';
    const ctx = await startCapability();
    try {
      const ownRecord = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('dp-own-rec'), 'observation', { content: unique('dp-own-rec-body') }, { domain: 'agent:opencode' })],
      }, aHeaders);
      const hermesRecord = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('dp-other-rec'), 'observation', { content: unique('dp-other-rec-body') }, { domain: 'agent:hermes' })],
      }, aHeaders);
      const ownRecId = ownRecord.body.data.results[0].id;
      const otherRecId = hermesRecord.body.data.results[0].id;
      const ownDetail = await ctx.post('/detail', {
        actor: { type: 'agent', agentId: 'opencode' },
        op: 'write',
        items: [detailItem('dp-own-c', ownRecId, unique('dp-own-text'), 'agent:opencode')],
      }, aHeaders);
      expect(ownDetail.status).toBe(200);
      const ownDetailId = ownDetail.body.data.results[0].id;
      const otherDetail = await ctx.post('/detail', {
        actor: { type: 'agent', agentId: 'hermes' },
        op: 'write',
        items: [detailItem('dp-other-c', otherRecId, unique('dp-other-text'), 'agent:hermes')],
      }, aHeaders);
      expect(otherDetail.status).toBe(200);
      const otherDetailId = otherDetail.body.data.results[0].id;
      const missingId = unique('dp-missing');

      const delKey = 'detail-partial-delete-key';
      const delBody = {
        actor: { type: 'agent', agentId: 'opencode' },
        op: 'delete',
        ids: [ownDetailId, otherDetailId, missingId],
      };
      const first = await ctx.post('/detail', delBody, { ...aHeaders, 'idempotency-key': delKey });
      expect(first.status).toBe(200);
      expect(first.body.data).toMatchObject({
        deleted: [ownDetailId],
        forbidden: [otherDetailId],
        notFound: [missingId],
        partial: true,
        replayed: false,
      });
      const epochAfter = await ctx.app.storage.getCommittedWriteEpoch();
      const eventsAfter = (await ctx.app.storage.listEvents()).length;
      const sameProcess = await ctx.post('/detail', delBody, { ...aHeaders, 'idempotency-key': delKey });
      expect(sameProcess.status).toBe(200);
      expect(sameProcess.body.data).toMatchObject({
        deleted: [ownDetailId],
        forbidden: [otherDetailId],
        notFound: [missingId],
        partial: true,
        replayed: true,
      });
      expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochAfter);
      expect((await ctx.app.storage.listEvents()).length).toBe(eventsAfter);

      const reopened = await restartKeepingL2(ctx);
      try {
        const replay = await reopened.post('/detail', delBody, { ...aHeaders, 'idempotency-key': delKey });
        expect(replay.status).toBe(200);
        expect(replay.body.data).toMatchObject({
          deleted: [ownDetailId],
          forbidden: [otherDetailId],
          notFound: [missingId],
          partial: true,
          replayed: true,
        });
        expect(await reopened.app.storage.getCommittedWriteEpoch()).toBe(epochAfter);
        expect((await reopened.app.storage.listEvents()).length).toBe(eventsAfter);
      } finally {
        await closeReopened(reopened);
      }
    } finally {
      // cleanups
    }
  });

  it('update/detail:write 重放字段等价：updatedAt/validTo 与 detailResultEntry 完整形状', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-replay-fields-token';
    const ctx = await startCapability();
    try {
      const base = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('fields-base-c'), 'fact', { subject: 'project', predicate: 'tool', object: unique('fields-base') })],
      }, aHeaders);
      const id = base.body.data.results[0].id;
      const updateKey = 'fields-update-key';
      const validTo = Date.now() + 60_000;
      const updateBody = {
        actor: actorUser,
        items: [{
          id,
          expectedUpdatedAt: base.body.data.results[0].updatedAt ?? (await ctx.app.graph.getNode(id)).updatedAt,
          patch: {
            content: { subject: 'project', predicate: 'tool', object: unique('fields-updated') },
            validTo,
          },
        }],
      };
      const updated = await ctx.post('/update', updateBody, { ...aHeaders, 'idempotency-key': updateKey });
      expect(updated.status).toBe(200);
      const updatedResult = updated.body.data.results[0];
      expect(typeof updatedResult.updatedAt).toBe('number');
      expect(updatedResult.validTo).toBe(validTo);

      const detailBody = {
        actor: actorUser,
        op: 'write',
        items: [detailItem('fields-detail-c', id, unique('fields-detail-text'))],
      };
      const detailKey = 'fields-detail-key';
      const detail = await ctx.post('/detail', detailBody, { ...aHeaders, 'idempotency-key': detailKey });
      expect(detail.status).toBe(200);
      const detailResult = detail.body.data.results[0];

      const reopened = await restartKeepingL2(ctx);
      try {
        const updReplay = await reopened.post('/update', updateBody, { ...aHeaders, 'idempotency-key': updateKey });
        expect(updReplay.status).toBe(200);
        expect(updReplay.body.data.replayed).toBe(true);
        expect(updReplay.body.data.results).toEqual(updated.body.data.results);

        const detailReplay = await reopened.post('/detail', detailBody, { ...aHeaders, 'idempotency-key': detailKey });
        expect(detailReplay.status).toBe(200);
        expect(detailReplay.body.data.replayed).toBe(true);
        const replayResult = detailReplay.body.data.results[0];
        expect(replayResult).toMatchObject({
          id: detailResult.id,
          clientItemId: detailResult.clientItemId,
          status: 'duplicate',
          type: detailResult.type,
          kind: detailResult.kind,
          domain: detailResult.domain,
          detailKind: detailResult.detailKind,
          contentHash: detailResult.contentHash,
          ownerType: detailResult.ownerType,
          ownerId: detailResult.ownerId,
          duplicate: true,
        });
      } finally {
        await closeReopened(reopened);
      }
    } finally {
      // cleanups
    }
  });

  it('partial purge 后同 key 换 body delete 重试：新 op 生效，restart recovery/OpIndex 不 corrupt、不复活已 purge', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-partial-purge-retry-token';
    const ctx = await startCapability();
    try {
      const created = await ctx.post('/write', {
        actor: actorUser,
        items: [
          item(unique('pp-default-c'), 'fact', { subject: 's', predicate: 'p', object: unique('pp-default') }, { domain: 'default' }),
          item(unique('pp-other-c'), 'fact', { subject: 's', predicate: 'p', object: unique('pp-other') }, { domain: 'other' }),
        ],
      }, aHeaders);
      expect(created.status).toBe(200);
      const [idDefault, idOther] = created.body.data.results.map((entry) => entry.id);
      const delKey = 'partial-purge-secondary-delete-key';
      const delBody = { actor: actorUser, ids: [idDefault, idOther] };
      const firstDelete = await ctx.post('/delete', delBody, { ...aHeaders, 'idempotency-key': delKey });
      expect(firstDelete.status).toBe(200);
      expect(firstDelete.body.data.deleted).toEqual(expect.arrayContaining([idDefault, idOther]));
      // purge secondary namespace（旧 delete op 仅受部分 purge filter 影响）
      const purged = await ctx.app.purgeNamespace('other');
      expect(purged.warning).toBe('namespace_purge_idempotency_lost');
      const epochBeforeRetry = await ctx.app.storage.getCommittedWriteEpoch();
      const retry = await ctx.post('/delete', delBody, { ...aHeaders, 'idempotency-key': delKey });
      expect(retry.status).toBe(200);
      expect(retry.body.data.replayed).toBe(false);
      expect(retry.body.data.notFound).toContain(idOther);
      expect(await ctx.app.storage.getCommittedWriteEpoch()).toBeGreaterThan(epochBeforeRetry);
      expect(await ctx.app.graph.getNode(idOther)).toBeNull();

      const { runStartupRecovery } = await import('@mebular/core');
      const recovered = await runStartupRecovery(ctx.app.storage, ctx.app.storage.getCoordinator());
      expect(recovered).toBeDefined();
      expect(await ctx.app.graph.getNode(idOther)).toBeNull();
      expect((await ctx.app.graph.getNode(idDefault))?.deletedAt).toBeGreaterThan(0);

      const opIdx = new OpIndex();
      await opIdx.rebuild(ctx.app.storage);
      const events = await ctx.app.storage.listEvents();
      const opEvents = events.filter((event) => event.type === 'internal_object_op'
        && event.data?.op === 'delete' && event.data?.keyHash);
      expect(opEvents.length).toBeGreaterThanOrEqual(2);
      const newOp = opEvents[opEvents.length - 1];
      const entry = opIdx.lookup(newOp.data.scopeHash);
      expect(entry?.requestHash).toBe(newOp.data.requestHash);
    } finally {
      // cleanups
    }
  });

  it('两 item 同 batch supersede 同一旧 fact：只保留一条 supersedes 边与唯一 supersededBy', async () => {
    const ctx = await startCapability();
    try {
      const old = await ctx.post('/write', {
        actor: actorUser,
        items: [factItem(unique('double-supersede-old'))],
      }, aHeaders);
      expect(old.status).toBe(200);
      const oldId = old.body.data.results[0].id;
      const newA = factItem(unique('double-supersede-a'), { supersedes: [oldId] });
      const newB = factItem(unique('double-supersede-b'), { supersedes: [oldId] });
      const created = await ctx.post('/write', {
        actor: actorUser,
        items: [newA, newB],
      }, { ...aHeaders, 'idempotency-key': unique('double-supersede-key') });
      expect(created.status).toBe(200);
      expect(created.body.data.created).toBe(2);
      const ids = created.body.data.results.map((entry) => entry.id);
      const oldNode = await ctx.app.graph.getNode(oldId);
      expect(ids).toContain(oldNode.metadata.supersededBy);
      const edges = await ctx.app.graph.listEdges({ target: oldId, relation: 'supersedes' });
      expect(edges).toHaveLength(1);
      expect(edges[0].source).toBe(oldNode.metadata.supersededBy);
      const supersededResults = created.body.data.results.filter((entry) => Array.isArray(entry.superseded) && entry.superseded.includes(oldId));
      expect(supersededResults).toHaveLength(1);
    } finally {
      // cleanups
    }
  });
});

describe('AB 第三轮 P2：keyless 索引缓冲 / node_deleted 增量 / >124 详情级联 delete bounded', () => {
  const aHeaders = { 'x-mebular-idempotency-scope': '2' };
  const detailItem = (clientItemId, recordId, text, extra = {}) => ({
    clientItemId,
    domain: 'agent:cascade',
    detailKind: 'raw_chunk',
    role: 'user',
    text,
    recordIds: [recordId],
    retentionClass: 'conversation',
    provenance: { source: 'runtime', extractor: 'host' },
    ...extra,
  });

  it('keyless 多写不缓存索引事件（下次 keyed 重建后恢复增量）；keyed delete 增量标 marker deleted', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-index-buffer-token';
    const ctx = await startCapability();
    const rebuildSpy = jest.spyOn(IdempotencyMarkerIndex.prototype, 'rebuild');
    const deleteSpy = jest.spyOn(IdempotencyMarkerIndex.prototype, 'noteDeleted');
    try {
      for (let i = 0; i < 3; i += 1) {
        const res = await ctx.post('/write', {
          actor: actorUser,
          items: [{
            clientItemId: unique(`keyless-c-${i}`),
            domain: 'default',
            kind: 'observation',
            content: { content: unique(`keyless-${i}`) },
            provenance: { source: 'runtime', extractor: 'heuristic' },
          }],
        }, aHeaders);
        expect(res.status).toBe(200);
      }
      rebuildSpy.mockClear();
      const keyed = await ctx.post('/write', {
        actor: actorUser,
        items: [{
          clientItemId: unique('keyed-c-1'),
          domain: 'default',
          kind: 'observation',
          content: { content: unique('keyed-1') },
          provenance: { source: 'runtime', extractor: 'heuristic' },
        }],
      }, { ...aHeaders, 'idempotency-key': unique('keyed-k-1') });
      expect(keyed.status).toBe(200);
      const rebuildsAfterKeyed = rebuildSpy.mock.calls.length;
      expect(rebuildsAfterKeyed).toBeGreaterThan(0);
      const keyed2 = await ctx.post('/write', {
        actor: actorUser,
        items: [{
          clientItemId: unique('keyed-c-2'),
          domain: 'default',
          kind: 'observation',
          content: { content: unique('keyed-2') },
          provenance: { source: 'runtime', extractor: 'heuristic' },
        }],
      }, { ...aHeaders, 'idempotency-key': unique('keyed-k-2') });
      expect(keyed2.status).toBe(200);
      expect(rebuildSpy.mock.calls.length).toBe(rebuildsAfterKeyed);
      deleteSpy.mockClear();
      const id = keyed.body.data.results[0].id;
      const deleted = await ctx.post('/delete', { actor: actorUser, ids: [id] }, { ...aHeaders, 'idempotency-key': unique('keyed-del') });
      expect(deleted.status).toBe(200);
      expect(deleteSpy).toHaveBeenCalled();
    } finally {
      rebuildSpy.mockRestore();
      deleteSpy.mockRestore();
    }
  });

  it('capability /delete 关联 180 详情：单 batch 超限 413 零写；客户端先分批删详情再删记录成功', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-cascade-413-token';
    const ctx = await startCapability();
    try {
      const rec = await ctx.post('/write', {
        actor: actorUser,
        items: [{
          clientItemId: unique('cascade-rec-c'),
          domain: 'agent:cascade',
          kind: 'observation',
          content: { content: unique('cascade-record') },
          provenance: { source: 'runtime', extractor: 'heuristic' },
        }],
      }, aHeaders);
      expect(rec.status).toBe(200);
      const recordId = rec.body.data.results[0].id;
      const detailIds = [];
      for (let chunk = 0; chunk < 2; chunk += 1) {
        const count = chunk === 0 ? 100 : 80;
        const items = Array.from({ length: count }, (_, i) =>
          detailItem(unique(`cascade-d-${chunk}-${i}`), recordId, unique(`cascade-text-${chunk}-${i}-${'x'.repeat(200)}`)));
        const written = await ctx.post('/detail', { actor: actorUser, op: 'write', items }, aHeaders);
        expect(written.status).toBe(200);
        expect(written.body.data.failed).toBe(0);
        detailIds.push(...written.body.data.results.map((entry) => entry.id));
      }
      expect(detailIds).toHaveLength(180);
      const spy = jest.spyOn(ctx.app.storage, 'commitDurableBatch');
      const epochBefore = await ctx.app.storage.getCommittedWriteEpoch();
      const eventsBefore = (await ctx.app.storage.listEvents()).length;
      const delKey = unique('cascade-del-key');
      const tooLarge = await ctx.post('/delete', { actor: actorUser, ids: [recordId] }, { ...aHeaders, 'idempotency-key': delKey });
      expect(tooLarge.status).toBe(413);
      expect(tooLarge.body.error).toMatchObject({ code: 'payload_too_large' });
      expect(tooLarge.body.error.details).toMatchObject({ code: 'DURABLE_BATCH_TOO_LARGE', maxOps: 500, maxBytes: 1048576 });
      expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBefore);
      expect((await ctx.app.storage.listEvents()).length).toBe(eventsBefore);
      expect((await ctx.app.graph.getNode(recordId))?.deletedAt).toBeUndefined();
      expect((await ctx.app.graph.listNodes({ type: 'detail_record' }))
        .filter((node) => !node.deletedAt && detailIds.includes(node.id))).toHaveLength(180);

      // 客户端显式分批删除详情（100 + 80），每批独立幂等键，再删除记录。
      for (const [index, chunk] of [detailIds.slice(0, 100), detailIds.slice(100)].entries()) {
        const res = await ctx.post('/detail', {
          actor: actorUser, op: 'delete', ids: chunk,
        }, { ...aHeaders, 'idempotency-key': unique(`cascade-detail-del-${index}`) });
        expect(res.status).toBe(200);
        expect(res.body.data.deleted).toHaveLength(chunk.length);
        expect(res.body.data.notFound).toEqual([]);
      }
      const deleted = await ctx.post('/delete', { actor: actorUser, ids: [recordId] }, { ...aHeaders, 'idempotency-key': unique('cascade-del-after-details') });
      expect(deleted.status).toBe(200);
      expect(deleted.body.data.deleted).toEqual([recordId]);
      const events = await ctx.app.storage.listEvents();
      for (const detailId of detailIds) {
        const node = await ctx.app.graph.getNode(detailId);
        expect(node?.deletedAt).toBeGreaterThan(0);
        expect(events.filter((event) => event.type === 'node_deleted' && event.data?.nodeId === detailId)).toHaveLength(1);
      }
      expect((await ctx.app.graph.getNode(recordId))?.deletedAt).toBeGreaterThan(0);
      expect(events.filter((event) => event.type === 'node_deleted' && event.data?.nodeId === recordId)).toHaveLength(1);
      spy.mockRestore();
    } finally {
      // cleanups
    }
  });
});

describe('AB 第四轮 P1/P2：单 batch 契约 / 413 零写 / 100 detail delete / tags 重放 / 快照重放', () => {
  const aHeaders = { 'x-mebular-idempotency-scope': '2' };
  const item = (clientItemId, kind, content, extra = {}) => ({
    clientItemId,
    domain: 'default',
    kind,
    content,
    provenance: { source: 'runtime', extractor: 'heuristic' },
    ...extra,
  });
  const detailItem = (clientItemId, recordId, text, extra = {}) => ({
    clientItemId,
    domain: 'agent:cascade-retry',
    detailKind: 'raw_chunk',
    role: 'user',
    text,
    recordIds: [recordId],
    provenance: { source: 'runtime', extractor: 'host' },
    ...extra,
  });

  it('旧版本 detail:delete marker 缺 notFound/forbidden 快照字段：L2 命中 fail-closed 503', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-old-detail-marker-token';
    const ctx = await startCapability();
    try {
      const rec = await ctx.post('/write', {
        actor: actorUser,
        items: [{
          clientItemId: unique('oldmarker-rec-c'),
          domain: 'agent:cascade-retry',
          kind: 'observation',
          content: { content: unique('oldmarker-record') },
          provenance: { source: 'runtime', extractor: 'heuristic' },
        }],
      }, aHeaders);
      const recordId = rec.body.data.results[0].id;
      const written = await ctx.post('/detail', {
        actor: actorUser,
        op: 'write',
        items: [detailItem(unique('oldmarker-d-c'), recordId, unique('oldmarker-text'))],
      }, aHeaders);
      const detailId = written.body.data.results[0].id;
      const delKey = 'old-marker-delete-key';
      const delBody = { actor: actorUser, op: 'delete', ids: [detailId] };
      const deleted = await ctx.post('/detail', delBody, { ...aHeaders, 'idempotency-key': delKey });
      expect(deleted.status).toBe(200);
      // 模拟旧版本 marker：去掉新快照字段，仅保留 scope/request 映射。
      await ctx.app.storage.getCoordinator().withWriteLock(async (session) => {
        const node = await ctx.app.graph.getNode(detailId);
        const metadata = { ...(node.metadata ?? {}) };
        if (metadata.idempotency) {
          delete metadata.idempotency.notFoundIds;
          delete metadata.idempotency.forbiddenIds;
        }
        await ctx.app.graph.updateNode(detailId, { metadata }, session.permit);
      });
      await ctx.server.close();
      await ctx.app.shutdown();
      cleanups.pop();
      const reopened = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
      try {
        const replay = await reopened.post('/detail', delBody, { ...aHeaders, 'idempotency-key': delKey });
        expect(replay.status).toBe(503);
        expect(replay.body.error).toMatchObject({ code: 'idempotency_authority_unavailable', retryable: true });
      } finally {
        await reopened.server.close().catch(() => undefined);
        await reopened.app.shutdown().catch(() => undefined);
        cleanups.pop();
      }
    } finally {
      // cleanups
    }
  });

  it('100 个普通 ULID 详情 /detail delete 单 batch 成功（snapshot 只存一个 primary marker），同 key 重放完整', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-tiny-100-detail-token';
    const ctx = await startCapability();
    try {
      const rec = await ctx.post('/write', {
        actor: actorUser,
        items: [{
          clientItemId: unique('tiny-rec-c'),
          domain: 'agent:cascade-retry',
          kind: 'observation',
          content: { content: unique('tiny-record') },
          provenance: { source: 'runtime', extractor: 'heuristic' },
        }],
      }, aHeaders);
      expect(rec.status).toBe(200);
      const recordId = rec.body.data.results[0].id;
      const items = Array.from({ length: 100 }, (_, i) =>
        detailItem(unique(`tiny-d-${i}`), recordId, `t${i}`));
      const written = await ctx.post('/detail', { actor: actorUser, op: 'write', items }, aHeaders);
      expect(written.status).toBe(200);
      expect(written.body.data).toMatchObject({ created: 100, failed: 0, partial: false });
      const detailIds = written.body.data.results.map((entry) => entry.id);
      expect(detailIds.every((id) => /^[0-9A-Z]{26}$/.test(id))).toBe(true);
      const epochBefore = await ctx.app.storage.getCommittedWriteEpoch();
      const spy = jest.spyOn(ctx.app.storage, 'commitDurableBatch');
      const delKey = 'tiny-100-delete-key';
      const delBody = { actor: actorUser, op: 'delete', ids: detailIds };
      const deleted = await ctx.post('/detail', delBody, { ...aHeaders, 'idempotency-key': delKey });
      expect(deleted.status).toBe(200);
      expect(deleted.body.data).toMatchObject({
        deleted: expect.arrayContaining(detailIds),
        notFound: [], forbidden: [], partial: false,
      });
      expect(deleted.body.data.deleted).toHaveLength(100);
      expect(spy.mock.calls.length).toBe(1);
      expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBefore + 1);
      const details = (await ctx.app.graph.listNodes({ type: 'detail_record' }))
        .filter((node) => detailIds.includes(node.id));
      expect(details).toHaveLength(100);
      expect(details.filter((node) => Array.isArray(node.metadata?.idempotency?.notFoundIds)
        && Array.isArray(node.metadata?.idempotency?.forbiddenIds))).toHaveLength(1);
      expect(details.filter((node) => node.metadata?.idempotency?.notFoundIds === undefined)).toHaveLength(99);
      spy.mockRestore();

      const replay = await ctx.post('/detail', delBody, { ...aHeaders, 'idempotency-key': delKey });
      expect(replay.status).toBe(200);
      expect(replay.body.data).toMatchObject({ notFound: [], forbidden: [], partial: false });
      expect(replay.body.data.deleted).toEqual(expect.arrayContaining(detailIds));
      expect(replay.body.data.deleted).toHaveLength(100);
    } finally {
      // cleanups
    }
  });

  it('带 tags 的 update 标记索引 stale 重建；重启 L2/marker 重放 updatedAt/validTo 严格相等', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-tags-update-replay-token';
    const ctx = await startCapability();
    try {
      const base = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('tags-base-c'), 'fact', { subject: 'project', predicate: 'tool', object: unique('tags-base') })],
      }, aHeaders);
      const id = base.body.data.results[0].id;
      const updateKey = 'tags-update-key';
      const validTo = Date.now() + 120_000;
      const updateBody = {
        actor: actorUser,
        items: [{
          id,
          expectedUpdatedAt: (await ctx.app.graph.getNode(id)).updatedAt,
          patch: {
            content: { subject: 'project', predicate: 'tool', object: unique('tags-updated') },
            tags: ['tag-alpha', 'tag-beta'],
            validTo,
          },
        }],
      };
      const updated = await ctx.post('/update', updateBody, { ...aHeaders, 'idempotency-key': updateKey });
      expect(updated.status).toBe(200);
      const firstResult = updated.body.data.results[0];
      expect(firstResult.updatedAt).toBeGreaterThan(0);
      expect(firstResult.validTo).toBe(validTo);

      const rebuildSpy = jest.spyOn(IdempotencyMarkerIndex.prototype, 'rebuild');
      const opRebuildSpy = jest.spyOn(OpIndex.prototype, 'rebuild');
      const supRebuildSpy = jest.spyOn(SupersessionIndex.prototype, 'rebuild');
      const next = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('tags-next-c'), 'observation', { content: unique('tags-next') })],
      }, { ...aHeaders, 'idempotency-key': unique('tags-next-key') });
      expect(next.status).toBe(200);
      expect(rebuildSpy.mock.calls.length).toBeGreaterThan(0);
      // 仅 markerIndex 因 tag 事件 stale 重建；OpIndex/SupersessionIndex 保持增量 epoch 不重建。
      expect(opRebuildSpy).not.toHaveBeenCalled();
      expect(supRebuildSpy).not.toHaveBeenCalled();
      rebuildSpy.mockRestore();
      opRebuildSpy.mockRestore();
      supRebuildSpy.mockRestore();

      await ctx.server.close();
      await ctx.app.shutdown();
      cleanups.pop();
      const reopened = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
      try {
        const replay = await reopened.post('/update', updateBody, { ...aHeaders, 'idempotency-key': updateKey });
        expect(replay.status).toBe(200);
        expect(replay.body.data.replayed).toBe(true);
        expect(replay.body.data.results).toEqual(updated.body.data.results);
        expect(replay.body.data.results[0].updatedAt).toBe(firstResult.updatedAt);
        expect(replay.body.data.results[0].validTo).toBe(validTo);
      } finally {
        await reopened.server.close().catch(() => undefined);
        await reopened.app.shutdown().catch(() => undefined);
        cleanups.pop();
      }
    } finally {
      // cleanups
    }
  });

  it('gate=1 混合 entity+非 entity+跨 domain /write 单 commit；重启 L2 快照重放保留 created/duplicate 状态', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-mixed-batch-token';
    const savedFlag = process.env.MEBULAR_MEMORY_CANONICAL_ENTITY_RESOLUTION;
    process.env.MEBULAR_MEMORY_CANONICAL_ENTITY_RESOLUTION = '1';
    const ctx = await startCapability();
    try {
      const existingName = unique('mixed-existing');
      const existingEntity = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('mixed-existing-c'), 'entity', { entityType: 'organization', name: existingName })],
      }, aHeaders);
      expect(existingEntity.status).toBe(200);
      const existingId = existingEntity.body.data.results[0].id;
      const body = {
        actor: actorUser,
        items: [
          item(unique('mixed-e1-c'), 'entity', { entityType: 'organization', name: unique('mixed-org-a') }),
          item(unique('mixed-dup-c'), 'entity', {
            entityType: 'organization', name: existingName, description: 'different hash same canonical',
          }),
          item(unique('mixed-o-c'), 'observation', { content: unique('mixed-obs') }),
          item(unique('mixed-e2-c'), 'entity', { entityType: 'organization', name: unique('mixed-org-b') }, { domain: 'other' }),
        ],
      };
      const key = unique('mixed-batch-key');
      const commitSpy = jest.spyOn(ctx.app.storage, 'commitDurableBatch');
      const epochBefore = await ctx.app.storage.getCommittedWriteEpoch();
      const first = await ctx.post('/write', body, { ...aHeaders, 'idempotency-key': key });
      expect(first.status).toBe(200);
      expect(first.body.data).toMatchObject({ created: 3, duplicates: 1, failed: 0, partial: false });
      expect(first.body.data.results.map((entry) => entry.status)).toEqual(['created', 'duplicate', 'created', 'created']);
      expect(first.body.data.results[1].id).toBe(existingId);
      expect(commitSpy.mock.calls.length).toBe(1);
      expect(commitSpy.mock.calls[0][0]?.operation).toBe('memory_write_records');
      expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBefore + 1);
      const createdIds = first.body.data.results.filter((entry) => entry.status === 'created').map((entry) => entry.id);
      const events = await ctx.app.storage.listEvents();
      for (const id of createdIds) {
        expect(events.filter((event) => event.type === 'node_created' && event.data?.node?.id === id)).toHaveLength(1);
      }
      commitSpy.mockRestore();

      await ctx.server.close();
      await ctx.app.shutdown();
      cleanups.pop();
      const reopened = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
      try {
        const epochAfter = await reopened.app.storage.getCommittedWriteEpoch();
        const replay = await reopened.post('/write', body, { ...aHeaders, 'idempotency-key': key });
        expect(replay.status).toBe(200);
        expect(replay.body.data.replayed).toBe(true);
        expect(replay.body.data.results).toEqual(first.body.data.results);
        expect(replay.body.data.results.map((entry) => entry.status)).toEqual(['created', 'duplicate', 'created', 'created']);
        expect(await reopened.app.storage.getCommittedWriteEpoch()).toBe(epochAfter);
      } finally {
        await reopened.server.close().catch(() => undefined);
        await reopened.app.shutdown().catch(() => undefined);
        cleanups.pop();
      }
    } finally {
      if (savedFlag === undefined) delete process.env.MEBULAR_MEMORY_CANONICAL_ENTITY_RESOLUTION;
      else process.env.MEBULAR_MEMORY_CANONICAL_ENTITY_RESOLUTION = savedFlag;
    }
  });

  it('exact duplicate 带 supersedes 并入同一 commit batch（1 commit，不独立 supersedeRecords）', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-dup-supersede-single-token';
    const ctx = await startCapability();
    try {
      const old = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('dup-sup-old-c'), 'fact', { subject: 'project', predicate: 'tool', object: unique('dup-sup-old') })],
      }, aHeaders);
      const oldId = old.body.data.results[0].id;
      const replacementObj = unique('dup-sup-replacement');
      const replacement = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('dup-sup-rec-c'), 'fact', { subject: 'project', predicate: 'tool', object: replacementObj })],
      }, aHeaders);
      const receiverId = replacement.body.data.results[0].id;
      const body = {
        actor: actorUser,
        items: [
          item(unique('dup-sup-dup-c'), 'fact', { subject: 'project', predicate: 'tool', object: replacementObj }, { supersedes: [oldId] }),
          item(unique('dup-sup-obs-c'), 'observation', { content: unique('dup-sup-obs') }),
        ],
      };
      const key = unique('dup-sup-batch-key');
      const commitSpy = jest.spyOn(ctx.app.storage, 'commitDurableBatch');
      const epochBefore = await ctx.app.storage.getCommittedWriteEpoch();
      const res = await ctx.post('/write', body, { ...aHeaders, 'idempotency-key': key });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ created: 1, duplicates: 1, failed: 0, partial: false });
      expect(res.body.data.results.map((entry) => entry.status)).toEqual(['duplicate', 'created']);
      expect(commitSpy.mock.calls.length).toBe(1);
      expect(commitSpy.mock.calls[0][0]?.operation).toBe('memory_write_records');
      expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBefore + 1);
      expect((await ctx.app.graph.getNode(oldId))?.metadata?.supersededBy).toBe(receiverId);
      const edges = await ctx.app.graph.listEdges({ source: receiverId, target: oldId, relation: 'supersedes' });
      expect(edges).toHaveLength(1);
      const events = await ctx.app.storage.listEvents();
      expect(events.filter((event) => event.type === 'node_updated' && event.data?.nodeId === oldId)).toHaveLength(1);
      commitSpy.mockRestore();
    } finally {
      // cleanups
    }
  });

  it('relatedTo/supersedes 的 edge_created 不触发下一 keyed 请求重建（增量 epoch 正常推进）', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-edge-incremental-token';
    const ctx = await startCapability();
    try {
      const target = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('edge-target-c'), 'fact', { subject: 'edge', predicate: 'rel', object: unique('edge-target') })],
      }, { ...aHeaders, 'idempotency-key': unique('edge-target-key') });
      const targetId = target.body.data.results[0].id;
      const old = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('edge-old-c'), 'fact', { subject: 'project', predicate: 'tool', object: unique('edge-old') })],
      }, { ...aHeaders, 'idempotency-key': unique('edge-old-key') });
      const oldId = old.body.data.results[0].id;
      const markerSpy = jest.spyOn(IdempotencyMarkerIndex.prototype, 'rebuild');
      const opSpy = jest.spyOn(OpIndex.prototype, 'rebuild');
      const supSpy = jest.spyOn(SupersessionIndex.prototype, 'rebuild');
      const edgeWrite = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('edge-new-c'), 'fact', {
          subject: 'project', predicate: 'tool', object: unique('edge-new'),
        }, { relatedTo: [targetId], supersedes: [oldId] })],
      }, { ...aHeaders, 'idempotency-key': unique('edge-new-key') });
      expect(edgeWrite.status).toBe(200);
      expect(edgeWrite.body.data).toMatchObject({ created: 1, failed: 0 });
      const next = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('edge-next-c'), 'observation', { content: unique('edge-next') })],
      }, { ...aHeaders, 'idempotency-key': unique('edge-next-key') });
      expect(next.status).toBe(200);
      expect(markerSpy.mock.calls.length).toBe(0);
      expect(opSpy.mock.calls.length).toBe(0);
      expect(supSpy.mock.calls.length).toBe(0);
      markerSpy.mockRestore();
      opSpy.mockRestore();
      supSpy.mockRestore();
    } finally {
      // cleanups
    }
  });

  it('detail:delete 跨 namespace 部分 purge 清掉 primary snapshot：重启重放不永久 503，按 purge 语义落回并披露', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-detail-purge-fallback-token';
    const ctx = await startCapability();
    try {
      const recA = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('dpf-rec-a'), 'observation', { content: unique('dpf-record-a') }, { domain: 'agent:alpha' })],
      }, aHeaders);
      const recB = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('dpf-rec-b'), 'observation', { content: unique('dpf-record-b') }, { domain: 'agent:beta' })],
      }, aHeaders);
      const detailA = await ctx.post('/detail', {
        actor: actorUser,
        op: 'write',
        items: [detailItem(unique('dpf-det-a'), recA.body.data.results[0].id, unique('dpf-text-a'), { domain: 'agent:alpha' })],
      }, aHeaders);
      const detailB = await ctx.post('/detail', {
        actor: actorUser,
        op: 'write',
        items: [detailItem(unique('dpf-det-b'), recB.body.data.results[0].id, unique('dpf-text-b'), { domain: 'agent:beta' })],
      }, aHeaders);
      const idA = detailA.body.data.results[0].id;
      const idB = detailB.body.data.results[0].id;
      const delKey = 'detail-partial-purge-delete-key';
      const delBody = { actor: actorUser, op: 'delete', ids: [idA, idB] };
      const deleted = await ctx.post('/detail', delBody, { ...aHeaders, 'idempotency-key': delKey });
      expect(deleted.status).toBe(200);
      expect(deleted.body.data.deleted).toEqual(expect.arrayContaining([idA, idB]));
      // primary snapshot 在 idA 所在 namespace；purge 该 namespace 后仅 beta 保留 minimal marker。
      const purged = await ctx.app.purgeNamespace('agent:alpha');
      expect(purged.warning).toBe('namespace_purge_idempotency_lost');
      expect(await ctx.app.graph.getNode(idA)).toBeNull();
      expect((await ctx.app.graph.getNode(idB))?.deletedAt).toBeGreaterThan(0);

      await ctx.server.close();
      await ctx.app.shutdown();
      cleanups.pop();
      const reopened = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
      try {
        const replay = await reopened.post('/detail', delBody, { ...aHeaders, 'idempotency-key': delKey });
        expect(replay.status).toBe(200);
        expect(replay.body.warnings.map((w) => (typeof w === 'string' ? w : w.code))).toContain('namespace_purge_idempotency_lost');
        expect(replay.body.data.deleted).toEqual([]);
        expect(replay.body.data.notFound).toEqual(expect.arrayContaining([idA, idB]));
        expect(replay.body.data.partial).toBe(true);
        expect(await reopened.app.graph.getNode(idA)).toBeNull();
        expect((await reopened.app.graph.getNode(idB))?.deletedAt).toBeGreaterThan(0);
      } finally {
        await reopened.server.close().catch(() => undefined);
        await reopened.app.shutdown().catch(() => undefined);
        cleanups.pop();
      }
    } finally {
      // cleanups
    }
  });

  it('archive 全 forbidden/notFound（partial=true 无 marker）：L2 replay_meta 快照重放不漂移', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-archive-partial-replay-token';
    const ctx = await startCapability();
    try {
      const other = await ctx.post('/write', {
        actor: actorUser,
        items: [item(unique('arch-f-other-c'), 'observation', { content: unique('arch-f-other') }, { domain: 'agent:hermes' })],
      }, aHeaders);
      const otherId = other.body.data.results[0].id;
      const missingId = unique('arch-f-missing');
      const key = 'archive-all-forbidden-key';
      const body = { actor: actorAgent, ids: [otherId, missingId], archived: true };
      const first = await ctx.post('/archive', body, { ...aHeaders, 'idempotency-key': key });
      expect(first.status).toBe(200);
      expect(first.body.data).toMatchObject({
        archived: [], unarchived: [], notFound: [missingId], forbidden: [otherId], partial: true, replayed: false,
      });
      await ctx.server.close();
      await ctx.app.shutdown();
      cleanups.pop();
      const reopened = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
      try {
        const epochAfter = await reopened.app.storage.getCommittedWriteEpoch();
        const replay = await reopened.post('/archive', body, { ...aHeaders, 'idempotency-key': key });
        expect(replay.status).toBe(200);
        expect(replay.body.data).toMatchObject({
          archived: [], unarchived: [], notFound: [missingId], forbidden: [otherId], partial: true, replayed: true,
        });
        expect(await reopened.app.storage.getCommittedWriteEpoch()).toBe(epochAfter);
      } finally {
        await reopened.server.close().catch(() => undefined);
        await reopened.app.shutdown().catch(() => undefined);
        cleanups.pop();
      }
    } finally {
      // cleanups
    }
  });
});

describe('AB 第五轮高参补充：canonical pending 指纹 / delete 重放 / detail:delete 部分缓存', () => {
  const aHeaders = { 'x-mebular-idempotency-scope': '2' };
  const entityItem = (clientItemId, domain, name, extra = {}) => ({
    clientItemId,
    domain,
    kind: 'entity',
    content: { entityType: 'organization', name, ...(extra.content ?? {}) },
    provenance: { source: 'runtime', extractor: 'heuristic' },
    ...(extra.item ?? {}),
  });
  const factItem = (clientItemId, domain, object, extra = {}) => ({
    clientItemId,
    domain,
    kind: 'fact',
    content: { subject: 'project', predicate: 'tool', object },
    provenance: { source: 'runtime', extractor: 'heuristic' },
    ...extra,
  });

  it('gate=1 pending canonical：entityType 冲突 failed / 跨 key 并集 ambiguous / snapshot+pending 混合 ambiguous', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-canonical-pending-token';
    const savedFlag = process.env.MEBULAR_MEMORY_CANONICAL_ENTITY_RESOLUTION;
    process.env.MEBULAR_MEMORY_CANONICAL_ENTITY_RESOLUTION = '1';
    const ctx = await startCapability();
    try {
      // a) 同请求两个同名 entity 不同 entityType -> 第二项 entity_type_conflict
      const conflictName = unique('acme-conf');
      const conflict = await ctx.post('/write', {
        actor: actorUser,
        items: [
          entityItem(unique('conf-1'), 'default', conflictName),
          { ...entityItem(unique('conf-2'), 'default', conflictName), content: { entityType: 'project', name: conflictName } },
        ],
      }, aHeaders);
      expect(conflict.status).toBe(200);
      expect(conflict.body.data).toMatchObject({ created: 1, duplicates: 0, failed: 1, partial: true });
      expect(conflict.body.data.results[0]).toMatchObject({ status: 'created' });
      expect(conflict.body.data.results[1]).toMatchObject({
        status: 'failed', code: 'entity_type_conflict', retryable: false, domain: 'default',
      });

      // b) Pending Alpha + Pending Beta + 第三项同时命中两 pending key -> entity_ambiguous
      const alphaName = unique('pending-alpha');
      const betaName = unique('pending-beta');
      const ambiguous = await ctx.post('/write', {
        actor: actorUser,
        items: [
          entityItem(unique('amb-1'), 'default', alphaName),
          entityItem(unique('amb-2'), 'default', betaName),
          entityItem(unique('amb-3'), 'default', alphaName, { content: { properties: { aliases: [betaName] } } }),
        ],
      }, aHeaders);
      expect(ambiguous.status).toBe(200);
      expect(ambiguous.body.data).toMatchObject({ created: 2, duplicates: 0, failed: 1, partial: true });
      expect(ambiguous.body.data.results[0]).toMatchObject({ status: 'created' });
      expect(ambiguous.body.data.results[1]).toMatchObject({ status: 'created' });
      expect(ambiguous.body.data.results[2]).toMatchObject({
        status: 'failed', code: 'entity_ambiguous', retryable: false, domain: 'default',
      });

      // c) resolver 命中 existing survivor + pending source 混合 -> entity_ambiguous（不能误报 duplicate）
      const survivorName = unique('mixed-survivor');
      const existing = await ctx.post('/write', {
        actor: actorUser,
        items: [entityItem(unique('mix-existing-c'), 'default', survivorName)],
      }, aHeaders);
      expect(existing.status).toBe(200);
      const pendingMateName = unique('pending-mate');
      const mixed = await ctx.post('/write', {
        actor: actorUser,
        items: [
          entityItem(unique('mix-pending-c'), 'default', pendingMateName),
          entityItem(unique('mix-third-c'), 'default', survivorName, {
            content: { properties: { aliases: [pendingMateName] } },
          }),
        ],
      }, aHeaders);
      expect(mixed.status).toBe(200);
      expect(mixed.body.data).toMatchObject({ created: 1, duplicates: 0, failed: 1, partial: true });
      expect(mixed.body.data.results[0]).toMatchObject({ status: 'created' });
      expect(mixed.body.data.results[1]).toMatchObject({
        status: 'failed', code: 'entity_ambiguous', retryable: false, domain: 'default',
      });
    } finally {
      if (savedFlag === undefined) delete process.env.MEBULAR_MEMORY_CANONICAL_ENTITY_RESOLUTION;
      else process.env.MEBULAR_MEMORY_CANONICAL_ENTITY_RESOLUTION = savedFlag;
    }
  });

  it('delete 含 forbidden/notFound/detailsDeleted：L2 保留与 L2 丢失两路径重放响应与首次一致', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-delete-replay-fields-token';
    const ctx = await startCapability();
    try {
      const own = await ctx.post('/write', {
        actor: actorAgent,
        items: [factItem(unique('del-replay-own-c'), 'agent:opencode', unique('del-replay-own'))],
      }, aHeaders);
      expect(own.status).toBe(200);
      const ownId = own.body.data.results[0].id;
      const other = await ctx.post('/write', {
        actor: actorUser,
        items: [factItem(unique('del-replay-other-c'), 'agent:hermes', unique('del-replay-other'))],
      }, aHeaders);
      expect(other.status).toBe(200);
      const otherId = other.body.data.results[0].id;
      const detail = await ctx.post('/detail', {
        actor: actorAgent,
        op: 'write',
        items: [{
          clientItemId: unique('del-replay-detail-c'),
          domain: 'agent:opencode',
          detailKind: 'raw_chunk',
          role: 'user',
          text: unique('del-replay-detail'),
          recordIds: [ownId],
          provenance: { source: 'runtime', extractor: 'host' },
        }],
      }, aHeaders);
      expect(detail.status).toBe(200);
      const detailId = detail.body.data.results[0].id;
      const missingId = unique('del-replay-missing');
      const key = 'delete-replay-fields-key';
      const body = { actor: actorAgent, ids: [ownId, otherId, missingId] };
      const first = await ctx.post('/delete', body, { ...aHeaders, 'idempotency-key': key });
      expect(first.status).toBe(200);
      expect(first.body.data).toMatchObject({
        deleted: [ownId],
        detailsDeleted: [detailId],
        notFound: [missingId],
        forbidden: [otherId],
        internal: [],
        partial: true,
        replayed: false,
      });

      // 重启 #1：L2 保留命中 replay_meta 快照
      await ctx.server.close();
      await ctx.app.shutdown();
      cleanups.pop();
      const reopenedL2 = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
      try {
        const replay = await reopenedL2.post('/delete', body, { ...aHeaders, 'idempotency-key': key });
        expect(replay.status).toBe(200);
        expect(replay.body.data).toEqual({ ...first.body.data, replayed: true });
      } finally {
        await reopenedL2.server.close().catch(() => undefined);
        await reopenedL2.app.shutdown().catch(() => undefined);
        cleanups.pop();
      }
      // 重启 #2：删除 L2，走 op record buildMinimalReplay 也必须保留分类/detailsDeleted
      const sqlitePath = join(ctx.home, 'memory-runtime', 'capability-idempotency.sqlite');
      for (const suffix of ['', '-wal', '-shm']) await rm(`${sqlitePath}${suffix}`, { force: true });
      const reopenedOp = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
      try {
        const replay = await reopenedOp.post('/delete', body, { ...aHeaders, 'idempotency-key': key });
        expect(replay.status).toBe(200);
        expect(replay.body.data).toEqual({ ...first.body.data, replayed: true });
      } finally {
        await reopenedOp.server.close().catch(() => undefined);
        await reopenedOp.app.shutdown().catch(() => undefined);
        cleanups.pop();
      }
    } finally {
      // cleanups
    }
  });

  it('detail:delete 全 forbidden/notFound 无 marker partial：L2 replay_meta 快照重放不漂移、replayed=true', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-detail-forbidden-cache-token';
    const ctx = await startCapability();
    try {
      const otherRec = await ctx.post('/write', {
        actor: actorUser,
        items: [entityItem(unique('dfp-rec-c'), 'agent:hermes', unique('dfp-rec'))],
      }, aHeaders);
      const otherDetail = await ctx.post('/detail', {
        actor: actorUser,
        op: 'write',
        items: [{
          clientItemId: unique('dfp-det-c'),
          domain: 'agent:hermes',
          detailKind: 'raw_chunk',
          role: 'user',
          text: unique('dfp-text'),
          recordIds: [otherRec.body.data.results[0].id],
          provenance: { source: 'runtime', extractor: 'host' },
        }],
      }, aHeaders);
      const otherDetailId = otherDetail.body.data.results[0].id;
      const missingId = unique('dfp-missing');
      const key = 'detail-forbidden-no-marker-key';
      const body = { actor: actorAgent, op: 'delete', ids: [otherDetailId, missingId] };
      const first = await ctx.post('/detail', body, { ...aHeaders, 'idempotency-key': key });
      expect(first.status).toBe(200);
      expect(first.body.data).toMatchObject({
        deleted: [],
        notFound: [missingId],
        forbidden: [otherDetailId],
        partial: true,
        replayed: false,
      });
      // 无墓碑 marker（candidates 为空）
      expect((await ctx.app.graph.getNode(otherDetailId))?.metadata?.idempotency ?? null).toBeNull();

      await ctx.server.close();
      await ctx.app.shutdown();
      cleanups.pop();
      const reopened = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
      try {
        const epochAfter = await reopened.app.storage.getCommittedWriteEpoch();
        const replay = await reopened.post('/detail', body, { ...aHeaders, 'idempotency-key': key });
        expect(replay.status).toBe(200);
        expect(replay.body.data).toEqual({
          deleted: [],
          notFound: [missingId],
          forbidden: [otherDetailId],
          partial: true,
          replayed: true,
        });
        expect(await reopened.app.storage.getCommittedWriteEpoch()).toBe(epochAfter);
      } finally {
        await reopened.server.close().catch(() => undefined);
        await reopened.app.shutdown().catch(() => undefined);
        cleanups.pop();
      }
    } finally {
      // cleanups
    }
  });
});

describe('AB 第六轮高参补充：pending canonical 同批 dedupe / detail:delete 旧 marker fail-closed', () => {
  const aHeaders = { 'x-mebular-idempotency-scope': '2' };
  const entityItem = (clientItemId, domain, name, extra = {}) => ({
    clientItemId,
    domain,
    kind: 'entity',
    content: { entityType: 'organization', name, ...(extra.content ?? {}) },
    provenance: { source: 'runtime', extractor: 'heuristic' },
    ...(extra.item ?? {}),
  });

  it('canonical pending duplicate 后同 clientItemId 换内容仍 duplicate 同 ID、零新节点', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-pending-canonical-dedupe-token';
    const savedFlag = process.env.MEBULAR_MEMORY_CANONICAL_ENTITY_RESOLUTION;
    process.env.MEBULAR_MEMORY_CANONICAL_ENTITY_RESOLUTION = '1';
    const ctx = await startCapability();
    try {
      const pendingName = unique('Pending One');
      const otherName = unique('Other Name');
      const thirdName = unique('Third Name');
      const c1 = unique('pd-c1');
      const c2 = unique('pd-c2');
      const entityCount = async () => (await ctx.app.graph.listNodes({ type: 'entity' }))
        .filter((node) => node.namespace === 'default' && !node.deletedAt).length;
      const before = await entityCount();
      const result = await ctx.post('/write', {
        actor: actorUser,
        items: [
          entityItem(c1, 'default', pendingName),
          entityItem(c2, 'default', otherName, { content: { properties: { aliases: [pendingName] } } }),
          entityItem(c2, 'default', thirdName),
        ],
      }, aHeaders);
      expect(result.status).toBe(200);
      expect(result.body.data).toMatchObject({
        created: 1, duplicates: 2, failed: 0, partial: false,
      });
      const ids = result.body.data.results.map((entry) => entry.id);
      expect(ids).toHaveLength(3);
      expect(new Set(ids).size).toBe(1);
      expect(result.body.data.results.map((entry) => entry.status)).toEqual(['created', 'duplicate', 'duplicate']);
      expect(result.body.data.results.map((entry) => entry.clientItemId)).toEqual([c1, c2, c2]);
      expect(await entityCount()).toBe(before + 1);
    } finally {
      if (savedFlag === undefined) delete process.env.MEBULAR_MEMORY_CANONICAL_ENTITY_RESOLUTION;
      else process.env.MEBULAR_MEMORY_CANONICAL_ENTITY_RESOLUTION = savedFlag;
    }
  });

  it('detail:delete 旧 marker 缺快照且请求含原 notFound ID：重启后 fail-closed 503，不误判 purge', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-old-detail-marker-notfound-token';
    const ctx = await startCapability();
    try {
      const rec = await ctx.post('/write', {
        actor: actorUser,
        items: [{
          clientItemId: unique('oldnf-rec-c'),
          domain: 'agent:cascade-retry',
          kind: 'observation',
          content: { content: unique('oldnf-record') },
          provenance: { source: 'runtime', extractor: 'heuristic' },
        }],
      }, aHeaders);
      const recordId = rec.body.data.results[0].id;
      const written = await ctx.post('/detail', {
        actor: actorUser,
        op: 'write',
        items: [{
          clientItemId: unique('oldnf-d-c'),
          domain: 'agent:cascade-retry',
          detailKind: 'raw_chunk',
          role: 'user',
          text: unique('oldnf-text'),
          recordIds: [recordId],
          provenance: { source: 'runtime', extractor: 'host' },
        }],
      }, aHeaders);
      const detailId = written.body.data.results[0].id;
      const missingId = unique('oldnf-missing');
      const key = 'old-marker-notfound-key';
      const delBody = { actor: actorUser, op: 'delete', ids: [detailId, missingId] };
      const deleted = await ctx.post('/detail', delBody, { ...aHeaders, 'idempotency-key': key });
      expect(deleted.status).toBe(200);
      expect(deleted.body.data).toMatchObject({
        deleted: [detailId],
        notFound: [missingId],
        forbidden: [],
        partial: true,
        replayed: false,
      });
      // 模拟旧 marker：去掉 notFound/forbidden 快照字段（先保留新能力字段验证 tampered 新 marker 也 fail-closed）。
      await ctx.app.storage.getCoordinator().withWriteLock(async (session) => {
        const node = await ctx.app.graph.getNode(detailId);
        const metadata = { ...(node.metadata ?? {}) };
        const idem = { ...(metadata.idempotency ?? {}) };
        delete idem.notFoundIds;
        delete idem.forbiddenIds;
        metadata.idempotency = idem;
        await ctx.app.graph.updateNode(detailId, { metadata }, session.permit);
      });
      await ctx.server.close();
      await ctx.app.shutdown();
      cleanups.pop();
      const reopened = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
      try {
        const replayTampered = await reopened.post('/detail', delBody, { ...aHeaders, 'idempotency-key': key });
        expect(replayTampered.status).toBe(503);
        expect(replayTampered.body.error).toMatchObject({
          code: 'idempotency_authority_unavailable', retryable: true,
        });
        expect(JSON.stringify(replayTampered.body)).not.toContain('namespace_purge_idempotency_lost');
        // 再去掉新版本能力字段，模拟真正旧版本 marker，同样必须 fail-closed。
        await reopened.app.storage.getCoordinator().withWriteLock(async (session) => {
          const node = await reopened.app.graph.getNode(detailId);
          const metadata = { ...(node.metadata ?? {}) };
          const idem = { ...(metadata.idempotency ?? {}) };
          delete idem.snapshotVersion;
          delete idem.snapshotNodeId;
          metadata.idempotency = idem;
          await reopened.app.graph.updateNode(detailId, { metadata }, session.permit);
        });
        const replayOld = await reopened.post('/detail', delBody, { ...aHeaders, 'idempotency-key': key });
        expect(replayOld.status).toBe(503);
        expect(replayOld.body.error).toMatchObject({
          code: 'idempotency_authority_unavailable', retryable: true,
        });
        expect(JSON.stringify(replayOld.body)).not.toContain('namespace_purge_idempotency_lost');
        expect(await reopened.app.graph.getNode(missingId)).toBeNull();
      } finally {
        await reopened.server.close().catch(() => undefined);
        await reopened.app.shutdown().catch(() => undefined);
        cleanups.pop();
      }
    } finally {
      // cleanups
    }
  });
});

describe('AB 第七轮高参补充：pending duplicate 不伪造 hash / detail:delete 摘要与 complete purge', () => {
  const aHeaders = { 'x-mebular-idempotency-scope': '2' };
  const obs = (clientItemId, domain, content) => ({
    clientItemId,
    domain,
    kind: 'observation',
    content: { content },
    provenance: { source: 'runtime', extractor: 'heuristic' },
  });
  const detailWrite = (clientItemId, domain, recordId, text) => ({
    clientItemId,
    domain,
    detailKind: 'raw_chunk',
    role: 'user',
    text,
    recordIds: [recordId],
    provenance: { source: 'runtime', extractor: 'host' },
  });

  it('同 client 不同内容重复后，另一 client 写相同后项内容仍 created，零丢数据', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-pending-hash-nofake-token';
    const ctx = await startCapability();
    try {
      const c1 = unique('ph-c1');
      const c2 = unique('ph-c2');
      const alpha = unique('alpha-body');
      const beta = unique('beta-body');
      const result = await ctx.post('/write', {
        actor: actorUser,
        items: [
          obs(c1, 'default', alpha),
          obs(c1, 'default', beta),
          obs(c2, 'default', beta),
        ],
      }, aHeaders);
      expect(result.status).toBe(200);
      expect(result.body.data).toMatchObject({
        created: 2, duplicates: 1, failed: 0, partial: false,
      });
      const results = result.body.data.results;
      expect(results.map((entry) => entry.status)).toEqual(['created', 'duplicate', 'created']);
      expect(results[0].id).toBe(results[1].id);
      expect(results[2].id).not.toBe(results[0].id);
      const nodeA = await ctx.app.graph.getNode(results[0].id);
      const nodeB = await ctx.app.graph.getNode(results[2].id);
      expect(nodeA).not.toBeNull();
      expect(nodeB).not.toBeNull();
      expect(JSON.stringify(nodeA.content)).toContain(alpha);
      expect(JSON.stringify(nodeB.content)).toContain(beta);
    } finally {
      // cleanups
    }
  });

  it('新格式 detail:delete marker 篡改 notFoundIds/forbiddenIds（清空/删项）摘要不匹配：重启后 fail-closed 503', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-detail-marker-tamper-token';
    const ctx = await startCapability();
    try {
      const rec = await ctx.post('/write', {
        actor: actorUser,
        items: [obs(unique('tamper-rec-c'), 'agent:tamper', unique('tamper-record'))],
      }, aHeaders);
      const recordId = rec.body.data.results[0].id;
      const written = await ctx.post('/detail', {
        actor: actorUser,
        op: 'write',
        items: [detailWrite(unique('tamper-d-c'), 'agent:tamper', recordId, unique('tamper-text'))],
      }, aHeaders);
      const detailId = written.body.data.results[0].id;
      const missing1 = unique('tamper-missing-1');
      const missing2 = unique('tamper-missing-2');
      const key = 'detail-marker-tamper-key';
      const delBody = { actor: actorUser, op: 'delete', ids: [detailId, missing1, missing2] };
      const first = await ctx.post('/detail', delBody, { ...aHeaders, 'idempotency-key': key });
      expect(first.status).toBe(200);
      expect(first.body.data).toMatchObject({
        deleted: [detailId],
        notFound: [missing1, missing2],
        forbidden: [],
        partial: true,
      });
      const patchMarker = async (app, patch) => {
        await app.storage.getCoordinator().withWriteLock(async (session) => {
          const node = await app.graph.getNode(detailId);
          const metadata = { ...(node.metadata ?? {}) };
          const idem = { ...(metadata.idempotency ?? {}), ...patch };
          metadata.idempotency = idem;
          await app.graph.updateNode(detailId, { metadata }, session.permit);
        });
      };
      // 篡改为空数组（保留 snapshotVersion/snapshotNodeId/snapshotDigest）
      await patchMarker(ctx.app, { notFoundIds: [], forbiddenIds: [] });
      await ctx.server.close();
      await ctx.app.shutdown();
      cleanups.pop();
      const reopened = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
      try {
        const replayEmpty = await reopened.post('/detail', delBody, { ...aHeaders, 'idempotency-key': key });
        expect(replayEmpty.status).toBe(503);
        expect(replayEmpty.body.error).toMatchObject({
          code: 'idempotency_authority_unavailable', retryable: true,
        });
        expect(JSON.stringify(replayEmpty.body)).not.toContain('namespace_purge_idempotency_lost');
        // 篡改为删掉一项的 notFoundIds
        await patchMarker(reopened.app, { notFoundIds: [missing1], forbiddenIds: [] });
        const replayPartial = await reopened.post('/detail', delBody, { ...aHeaders, 'idempotency-key': key });
        expect(replayPartial.status).toBe(503);
        expect(replayPartial.body.error).toMatchObject({
          code: 'idempotency_authority_unavailable', retryable: true,
        });
        expect(JSON.stringify(replayPartial.body)).not.toContain('namespace_purge_idempotency_lost');
      } finally {
        await reopened.server.close().catch(() => undefined);
        await reopened.app.shutdown().catch(() => undefined);
        cleanups.pop();
      }
    } finally {
      // cleanups
    }
  });

  it('新格式 complete marker 的 snapshot forbidden 节点被 purge 清除：L2 清空后重放披露 warning 并重新分类', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-detail-complete-purge-forbidden-token';
    const ctx = await startCapability();
    try {
      const actorAgent = { type: 'agent', agentId: 'opencode' };
      const ownRec = await ctx.post('/write', {
        actor: actorUser,
        items: [obs(unique('cpf-own-rec-c'), 'agent:opencode', unique('cpf-own-rec'))],
      }, aHeaders);
      const otherRec = await ctx.post('/write', {
        actor: actorUser,
        items: [obs(unique('cpf-other-rec-c'), 'agent:hermes', unique('cpf-other-rec'))],
      }, aHeaders);
      const ownDetail = await ctx.post('/detail', {
        actor: actorAgent,
        op: 'write',
        items: [detailWrite(unique('cpf-own-det-c'), 'agent:opencode', ownRec.body.data.results[0].id, unique('cpf-own-text'))],
      }, aHeaders);
      const otherDetail = await ctx.post('/detail', {
        actor: { type: 'agent', agentId: 'hermes' },
        op: 'write',
        items: [detailWrite(unique('cpf-other-det-c'), 'agent:hermes', otherRec.body.data.results[0].id, unique('cpf-other-text'))],
      }, aHeaders);
      const ownDetailId = ownDetail.body.data.results[0].id;
      const otherDetailId = otherDetail.body.data.results[0].id;
      const key = 'complete-purge-forbidden-key';
      const delBody = { actor: actorAgent, op: 'delete', ids: [ownDetailId, otherDetailId] };
      const first = await ctx.post('/detail', delBody, { ...aHeaders, 'idempotency-key': key });
      expect(first.status).toBe(200);
      expect(first.body.data).toMatchObject({
        deleted: [ownDetailId],
        notFound: [],
        forbidden: [otherDetailId],
        partial: true,
        replayed: false,
      });
      const purged = await ctx.app.purgeNamespace('agent:hermes');
      expect(purged.warning).toBe('namespace_purge_idempotency_lost');
      expect(await ctx.app.graph.getNode(otherDetailId)).toBeNull();
      await ctx.server.close();
      await ctx.app.shutdown();
      cleanups.pop();
      const reopened = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
      try {
        const replay = await reopened.post('/detail', delBody, { ...aHeaders, 'idempotency-key': key });
        expect(replay.status).toBe(200);
        expect(replay.body.warnings.map((w) => (typeof w === 'string' ? w : w.code)))
          .toContain('namespace_purge_idempotency_lost');
        expect(replay.body.data).toMatchObject({
          deleted: [],
          notFound: expect.arrayContaining([ownDetailId, otherDetailId]),
          forbidden: [],
          partial: true,
        });
        expect(await reopened.app.graph.getNode(otherDetailId)).toBeNull();
        expect((await reopened.app.graph.getNode(ownDetailId))?.deletedAt).toBeGreaterThan(0);
      } finally {
        await reopened.server.close().catch(() => undefined);
        await reopened.app.shutdown().catch(() => undefined);
        cleanups.pop();
      }
    } finally {
      // cleanups
    }
  });

  it('新格式 complete marker 的 snapshot notFound 原墓碑节点被 purge 清除：重放同样披露 warning', async () => {
    process.env.MEBULAR_CAPABILITY_TOKEN = 'fixed-detail-complete-purge-notfound-token';
    const ctx = await startCapability();
    try {
      const recA = await ctx.post('/write', {
        actor: actorUser,
        items: [obs(unique('cpn-rec-a-c'), 'agent:keep', unique('cpn-rec-a'))],
      }, aHeaders);
      const recB = await ctx.post('/write', {
        actor: actorUser,
        items: [obs(unique('cpn-rec-b-c'), 'agent:gone', unique('cpn-rec-b'))],
      }, aHeaders);
      const detailA = await ctx.post('/detail', {
        actor: actorUser,
        op: 'write',
        items: [detailWrite(unique('cpn-det-a-c'), 'agent:keep', recA.body.data.results[0].id, unique('cpn-text-a'))],
      }, aHeaders);
      const detailB = await ctx.post('/detail', {
        actor: actorUser,
        op: 'write',
        items: [detailWrite(unique('cpn-det-b-c'), 'agent:gone', recB.body.data.results[0].id, unique('cpn-text-b'))],
      }, aHeaders);
      const detailAId = detailA.body.data.results[0].id;
      const detailBId = detailB.body.data.results[0].id;
      const preDelete = await ctx.post('/detail', {
        actor: actorUser,
        op: 'delete',
        ids: [detailBId],
      }, aHeaders);
      expect(preDelete.status).toBe(200);
      expect(preDelete.body.data.deleted).toEqual([detailBId]);
      const key = 'complete-purge-notfound-key';
      const delBody = { actor: actorUser, op: 'delete', ids: [detailAId, detailBId] };
      const first = await ctx.post('/detail', delBody, { ...aHeaders, 'idempotency-key': key });
      expect(first.status).toBe(200);
      expect(first.body.data).toMatchObject({
        deleted: [detailAId],
        notFound: [detailBId],
        forbidden: [],
        partial: true,
        replayed: false,
      });
      const purged = await ctx.app.purgeNamespace('agent:gone');
      expect(purged.warning).toBe('namespace_purge_idempotency_lost');
      expect(await ctx.app.graph.getNode(detailBId)).toBeNull();
      await ctx.server.close();
      await ctx.app.shutdown();
      cleanups.pop();
      const reopened = await startCapability({ home: ctx.home, storageAdapter: 'json', deviceId: 'device-ab' });
      try {
        const replay = await reopened.post('/detail', delBody, { ...aHeaders, 'idempotency-key': key });
        expect(replay.status).toBe(200);
        expect(replay.body.warnings.map((w) => (typeof w === 'string' ? w : w.code)))
          .toContain('namespace_purge_idempotency_lost');
        expect(replay.body.data).toMatchObject({
          deleted: [],
          notFound: expect.arrayContaining([detailAId, detailBId]),
          forbidden: [],
          partial: true,
        });
      } finally {
        await reopened.server.close().catch(() => undefined);
        await reopened.app.shutdown().catch(() => undefined);
        cleanups.pop();
      }
    } finally {
      // cleanups
    }
  });
});
