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

    // L1-only：强制强制模式不创建 L2；header unavailable + warning
    const home3 = await mkdtemp(join(tmpdir(), 'capability-l1-only-'));
    cleanups.push(() => rm(home3, { recursive: true, force: true }));
    process.env.MEBULAR_CAPABILITY_IDEMPOTENCY_INTERNAL = 'l1-only';
    delete process.env.MEBULAR_CAPABILITY_TOKEN;
    const l1 = await startCapability({ home: home3, deviceId: 'device-l1' });
    const l1Write = await l1.post('/write', { actor: actorUser, items: [factItem('l1-object')] }, {
      'idempotency-key': 'l1-key', 'x-mebular-idempotency-scope': '2',
    });
    expect(l1Write.status).toBe(200);
    expect(l1Write.headers['x-mebular-idempotency']).toBe('unavailable');
    expect(l1Write.body.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'idempotency_l1_only' }),
    ]));
    await expect(stat(join(home3, 'memory-runtime', 'capability-idempotency.sqlite'))).rejects.toThrow();
    const l1Status = await l1.capability('/status?actor=user', {});
    expect(l1Status.body.data.idempotency.store.mode).toBe('l1-only');
    expect(l1Status.body.data.idempotency.store.sqlite.reason).toBe('native_module_unavailable');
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
      const body = { action: 'now', peerId: 'device-peer', waitMs: 1000 };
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
        const writeReplay = await reopened.post('/write', writeBodyReq, writeHeaders);
        expect(writeReplay.status).toBe(200);
        expect(writeReplay.body.data.replayed).toBe(true);
        expect(writeReplay.body.data.results.map((r) => r.id)).toEqual(firstIds);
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
        const writeReplay = await reopened.post('/write', writeBodyReq, writeHeaders);
        expect(writeReplay.status).toBe(200);
        expect(writeReplay.body.data.replayed).toBe(true);
        expect(writeReplay.body.data.results.map((r) => r.id)).toEqual(firstIds);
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
