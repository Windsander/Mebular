// S1 Q1 Option A deletion guard reliability: cache-first HTTP write lock order, tombstone 409s,
// IN scope_guard_incomplete, unavailable 503, internal-object checkpoint skip, coordinator compact.
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import http from 'node:http';
import fs from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  IdentityManager,
  Mebular,
  MemoryService,
} from '@mebular/core';
import { startHttpServer } from '../../packages/mcp/src/serve.mjs';
import { requireDeletionGuard as distRequireDeletionGuard } from '../../dist/sync/apply.js';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';
import {
  getSharedDeletionGuardForDataDir,
  wrapExecuteWithDeletionGuard,
} from '../../packages/mcp/src/capability-ledgers.mjs';
import { ProvenanceAuthorityError } from '../../packages/mcp/src/provenance-authority.mjs';
import {
  createEmptyGuardState,
  markNamespaceIncomplete,
} from '../../packages/mcp/src/deletion-ledger.mjs';

jest.setTimeout(90000);

const savedEnv = {};
const ENV_KEYS = ['MEBULAR_CLOUD_ROOT', 'MEBULAR_CAPABILITY_TOKEN'];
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

async function startCapability({ home, storageAdapter = 'json', deviceId = 'device-w2-s1' } = {}) {
  const dir = home ?? await mkdtemp(join(tmpdir(), 'w2-cap-del-'));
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
      storagePath: storageFile,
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
  const guard = getSharedDeletionGuardForDataDir(dir);
  return { home: dir, app, service, server, storageFile, post, capability, guard };
}

const actorUser = { type: 'user' };
let seq = 0;
const unique = (prefix) => `${prefix}-${Date.now()}-${seq++}`;

function factItem(object, extra = {}) {
  return {
    clientItemId: unique('ci'),
    domain: 'default',
    kind: 'fact',
    content: { subject: 'project', predicate: 'tool', object },
    provenance: { source: 'runtime', extractor: 'heuristic' },
    ...extra,
  };
}

function nowSafe() {
  return Date.now();
}

function seedCommittedRow(guard, {
  operationId,
  targetId,
  targetType = 'record',
  domain = 'default',
  clientItemId,
  batchIds,
  requestIds,
  scope,
  deletedAt = nowSafe(),
} = {}) {
  const ledger = guard.ledger;
  ledger.refreshIfFileChanged();
  const op = operationId ?? unique('op');
  const tombstoneId = unique('tomb');
  const effectiveScope = scope ?? targetType;
  const row = {
    operationId: op,
    tombstoneId,
    scope: effectiveScope,
    domain,
    ...(targetType ? { targetType } : {}),
    ...(targetId ? { recordId: targetId } : {}),
    ...(clientItemId ? { clientItemId } : {}),
    ...(Array.isArray(batchIds) ? { batchIds } : {}),
    ...(Array.isArray(requestIds) ? { requestIds } : {}),
    reason: 'user_requested',
    origin: { source: 'local' },
    targets: targetId && scope !== 'domain' && scope !== 'thread' && scope !== 'batch' && scope !== 'request'
      ? [{
          targetType,
          targetId,
          origin: {
            domain,
            ...(clientItemId ? { clientItemId } : {}),
            ...(Array.isArray(requestIds) ? { requestIds } : {}),
          },
        }]
      : [],
    ...(targetType === 'detail' && targetId ? { detailId: targetId } : {}),
  };
  ledger.appendIntent({ ...row, requestedAt: deletedAt - 10 });
  const { ...committed } = row;
  ledger.appendCommitted({ ...committed, deletedAt, deletedBy: 'device-w2-s1' });
  return { operationId: op, tombstoneId };
}

function seedPendingRow(guard, {
  operationId,
  targetId,
  targetType = 'record',
  domain = 'default',
  clientItemId,
  requestedAt = nowSafe(),
} = {}) {
  const ledger = guard.ledger;
  ledger.refreshIfFileChanged();
  const op = operationId ?? unique('op');
  const tombstoneId = unique('tomb');
  ledger.appendIntent({
    operationId: op,
    tombstoneId,
    scope: targetType,
    targetType,
    domain,
    requestedAt,
    reason: 'user_requested',
    origin: { source: 'local' },
    targets: targetId
      ? [{
          targetType,
          targetId,
          origin: {
            domain,
            ...(clientItemId ? { clientItemId } : {}),
          },
        }]
      : [],
    ...(targetId ? { recordId: targetId } : {}),
    ...(clientItemId ? { clientItemId } : {}),
  });
  return { operationId: op, tombstoneId };
}

describe('S1 Q1 Option A：回执优先写锁顺序与 409/503 精确语义', () => {
  it('同 idempotency-key 同 body 重放命中缓存返回 200/replayed 且 recordSeen/recordCommitted 调用为 0', async () => {
    const ctx = await startCapability();
    const guard = ctx.guard;
    const seenSpy = jest.spyOn(guard, 'recordSeen');
    const committedSpy = jest.spyOn(guard, 'recordCommitted');
    const key = unique('idem');
    const body = { actor: actorUser, items: [factItem(unique('obj'))] };
    const headers = { 'idempotency-key': key, 'x-mebular-idempotency-scope': '2' };

    const first = await ctx.post('/write', body, headers);
    expect(first.status).toBe(200);
    expect(first.body.data.replayed).toBe(false);
    expect(seenSpy).toHaveBeenCalledTimes(1);
    expect(committedSpy).toHaveBeenCalledTimes(1);
    const epoch1 = await ctx.app.storage.getCommittedWriteEpoch();
    const events1 = (await ctx.app.storage.listEvents()).length;
    const id = first.body.data.results[0].id;

    seenSpy.mockClear();
    committedSpy.mockClear();
    const replay = await ctx.post('/write', body, headers);
    expect(replay.status).toBe(200);
    expect(replay.body.data.replayed).toBe(true);
    expect(replay.body.data.results[0].id).toBe(id);
    expect(seenSpy).toHaveBeenCalledTimes(0);
    expect(committedSpy).toHaveBeenCalledTimes(0);
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch1);
    expect((await ctx.app.storage.listEvents()).length).toBe(events1);

    // Q1 Option A：目标随后已删，但同 key 同 body 仍必须命中缓存 200/replayed:true（零 guard 调用/零新写）。
    seedCommittedRow(guard, { targetId: id, clientItemId: body.items[0].clientItemId, targetType: 'record' });
    seenSpy.mockClear();
    committedSpy.mockClear();
    const replayAfterDelete = await ctx.post('/write', body, headers);
    expect(replayAfterDelete.status).toBe(200);
    expect(replayAfterDelete.body.data.replayed).toBe(true);
    expect(replayAfterDelete.body.data.results[0].id).toBe(id);
    expect(seenSpy).toHaveBeenCalledTimes(0);
    expect(committedSpy).toHaveBeenCalledTimes(0);
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch1);
    expect((await ctx.app.storage.listEvents()).length).toBe(events1);

    // 同 key 不同 body：既有 idempotency_conflict 优先于 tombstone guard，零图写/零新 receipt。
    const conflict = await ctx.post('/write', { actor: actorUser, items: [factItem(unique('diff'))] }, headers);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('idempotency_conflict');
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch1);
    expect((await ctx.app.storage.listEvents()).length).toBe(events1);
    expect(seenSpy).toHaveBeenCalledTimes(0);
  });

  it('已删窄目标：新 key / 新 CI / keyless 均 409 deleted_tombstone_prevents_resurrection 且三零', async () => {
    const ctx = await startCapability();
    const ci = unique('deleted-ci');
    const first = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('tomb-target'), { clientItemId: ci })],
    }, { 'x-mebular-idempotency-scope': '2' });
    expect(first.status).toBe(200);
    const id = first.body.data.results[0].id;
    seedCommittedRow(ctx.guard, { targetId: id, clientItemId: ci, targetType: 'record' });
    const epoch = await ctx.app.storage.getCommittedWriteEpoch();
    const events = (await ctx.app.storage.listEvents()).length;

    const newKey = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('tomb-target'), { clientItemId: ci })],
    }, { 'idempotency-key': unique('new-key'), 'x-mebular-idempotency-scope': '2' });
    expect(newKey.status).toBe(409);
    expect(newKey.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    expect(newKey.body.error.details.state).toBe('committed');
    expect(newKey.body.error.details.receipt).toBeUndefined();
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch);
    expect((await ctx.app.storage.listEvents()).length).toBe(events);

    const newCiKeyless = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('other'), { clientItemId: unique('new-ci'), batchIds: [] })],
    });
    expect(newCiKeyless.status).toBe(200);

    const sameCiNewKey = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('tomb-target'), { clientItemId: ci })],
    }, { 'x-mebular-idempotency-scope': '2' });
    expect(sameCiNewKey.status).toBe(409);
    expect(sameCiNewKey.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
  });

  it('pending_intent 命中返回 409 state=pending_intent 且零图写', async () => {
    const ctx = await startCapability();
    const ci = unique('pending-ci');
    seedPendingRow(ctx.guard, { targetId: unique('rec'), clientItemId: ci });
    const epoch = await ctx.app.storage.getCommittedWriteEpoch();
    const events = (await ctx.app.storage.listEvents()).length;
    const res = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('pending-object'), { clientItemId: ci })],
    }, { 'idempotency-key': unique('pending-key'), 'x-mebular-idempotency-scope': '2' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    expect(res.body.error.details.state).toBe('pending_intent');
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch);
    expect((await ctx.app.storage.listEvents()).length).toBe(events);
  });

  it('IN 域 fresh=false 新 key 写 409 scope_guard_incomplete；可证 fresh 写 200', async () => {
    const ctx = await startCapability();
    const guard = ctx.guard;
    const state = markNamespaceIncomplete(createEmptyGuardState(0), {
      domain: 'default',
      reasonCode: 'scope_evidence_lost',
      now: 1,
      markedClock: { 'device-peer': 1 },
      unresolvedTombstoneIds: [],
      unresolvedScopeIds: ['sclost:test-domain-default'],
    });
    guard.ledger.saveGuardState(state);
    const epoch0 = await ctx.app.storage.getCommittedWriteEpoch();

    const blocked = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('in-blocked'))],
    }, { 'idempotency-key': unique('in-key'), 'x-mebular-idempotency-scope': '2' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('scope_guard_incomplete');
    expect(blocked.body.error.details.state).toBe('incomplete_unproven');
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch0);

    const fresh = await ctx.post('/write', {
      actor: actorUser,
      requestId: unique('req-fresh'),
      items: [factItem(unique('in-fresh'))],
    }, { 'idempotency-key': unique('in-fresh-key'), 'x-mebular-idempotency-scope': '2' });
    expect(fresh.status).toBe(200);
    expect(fresh.body.data.created).toBe(1);
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch0 + 1);
  });

  it('删除账本不可用（C 类 U）：新写 503 deletion_ledger_unavailable retryable:true 且零图写/零 receipt', async () => {
    const ctx = await startCapability();
    const guard = ctx.guard;
    const seenSpy = jest.spyOn(guard, 'recordSeen');
    const epoch = await ctx.app.storage.getCommittedWriteEpoch();
    const events = (await ctx.app.storage.listEvents()).length;
    await writeFile(guard.ledger.ledgerPath, '{corrupt-json\n', 'utf-8');
    const res = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('unavailable'))],
    }, { 'idempotency-key': unique('unavail-key'), 'x-mebular-idempotency-scope': '2' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('deletion_ledger_unavailable');
    expect(res.body.error.retryable).toBe(true);
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch);
    expect((await ctx.app.storage.listEvents()).length).toBe(events);
    expect(seenSpy).toHaveBeenCalledTimes(0);
  });

  it('detail:write 父 record 已删：409 deleted_tombstone_prevents_resurrection（parent）且零图写', async () => {
    const ctx = await startCapability();
    const parentId = unique('parent-dead');
    seedCommittedRow(ctx.guard, { targetId: parentId, targetType: 'record' });
    const epoch = await ctx.app.storage.getCommittedWriteEpoch();
    const events = (await ctx.app.storage.listEvents()).length;
    const res = await ctx.post('/detail', {
      actor: actorUser,
      op: 'write',
      items: [{
        clientItemId: unique('detail-ci'),
        domain: 'default',
        kind: 'detail_record',
        content: { text: 'detail blocked by dead parent' },
        recordIds: [parentId],
        provenance: { source: 'runtime', extractor: 'heuristic' },
      }],
    }, { 'idempotency-key': unique('detail-parent-key'), 'x-mebular-idempotency-scope': '2' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    expect(res.body.error.details.state).toBe('committed');
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch);
    expect((await ctx.app.storage.listEvents()).length).toBe(events);
  });

  it('MemoryService 写前 guard 注入：block 时零图写且抛类型化错误', async () => {
    const ctx = await startCapability();
    const beforeNodes = (await ctx.app.graph.listNodes()).length;
    const guardService = new MemoryService(ctx.app, {
      deletionGuard: {
        refreshIfFileChanged: () => undefined,
        evaluateDeletion: () => ({
          action: 'block',
          code: 'deleted_tombstone_prevents_resurrection',
          state: 'committed',
          matchedClass: 'narrow',
        }),
      },
    });
    await expect(ctx.app.storage.getCoordinator().withWriteLock(
      (session) => guardService.write([{
        type: 'fact',
        content: { subject: 'project', predicate: 'tool', object: unique('ms-blocked') },
      }], { permit: session.permit }),
      { mode: 'default' },
    )).rejects.toMatchObject({
      code: 'deleted_tombstone_prevents_resurrection',
      status: 409,
      httpStatus: 409,
      details: expect.objectContaining({ state: 'committed', writesGraphAllowed: false }),
    });
    expect((await ctx.app.graph.listNodes()).length).toBe(beforeNodes);
  });

  it('update/retire 路由经同一写 guard；已删 recordId 新 key update 409 零写', async () => {
    const ctx = await startCapability();
    const created = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('upd-target'))],
    }, { 'x-mebular-idempotency-scope': '2' });
    expect(created.status).toBe(200);
    const id = created.body.data.results[0].id;
    const before = await ctx.app.graph.getNode(id);
    seedCommittedRow(ctx.guard, { targetId: id, targetType: 'record' });
    const epoch = await ctx.app.storage.getCommittedWriteEpoch();
    const res = await ctx.post('/update', {
      actor: actorUser,
      items: [{ id, expectedUpdatedAt: before.updatedAt, patch: { tags: ['blocked'] } }],
    }, { 'idempotency-key': unique('upd-key'), 'x-mebular-idempotency-scope': '2' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch);
  });
});

describe('S1 wrapExecuteWithDeletionGuard 闭包/顺序/同引用/checkpoint 精确语义', () => {
  it('非 guard 路由直接透传原函数；guard 路由顺序 refresh→eval1→recordSeen→eval2→inner→recordCommitted 且 context 原引用转发', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'w2-wrap-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const guard = getSharedDeletionGuardForDataDir(dir);
    const order = [];
    const realRefresh = guard.refreshIfFileChanged;
    const realEval = guard.evaluateDeletion;
    const realSeen = guard.recordSeen;
    const realCommitted = guard.recordCommitted;
    guard.refreshIfFileChanged = (...args) => { order.push('refresh'); return realRefresh.apply(guard, args); };
    guard.evaluateDeletion = (...args) => { order.push('evaluate'); return realEval.apply(guard, args); };
    guard.recordSeen = (...args) => { order.push('recordSeen'); return realSeen.apply(guard, args); };
    guard.recordCommitted = (...args) => { order.push('recordCommitted'); return realCommitted.apply(guard, args); };

    const inner = jest.fn(async (ctx) => {
      order.push('inner');
      return { ok: true, ctx };
    });
    const passthrough = wrapExecuteWithDeletionGuard('delete', inner, { home: dir, payload: {} });
    expect(passthrough).toBe(inner);
    expect(wrapExecuteWithDeletionGuard('archive', inner, { home: dir, payload: {} })).toBe(inner);
    expect(wrapExecuteWithDeletionGuard('detail:delete', inner, { home: dir, payload: {} })).toBe(inner);
    expect(wrapExecuteWithDeletionGuard('sync', inner, { home: dir, payload: {} })).toBe(inner);

    const wrapped = wrapExecuteWithDeletionGuard('write', inner, {
      home: dir,
      payload: { actor: actorUser, items: [factItem('order-object')] },
    });
    const context = { permit: { token: 'p' }, idempotency: null };
    const result = await wrapped(context);
    expect(result.ctx).toBe(context);
    expect(inner).toHaveBeenCalledWith(context);
    expect(order).toEqual(['refresh', 'evaluate', 'recordSeen', 'evaluate', 'inner', 'recordCommitted']);

    guard.refreshIfFileChanged = realRefresh;
    guard.evaluateDeletion = realEval;
    guard.recordSeen = realSeen;
    guard.recordCommitted = realCommitted;
  });

  it('409/503 通过同源 ProvenanceAuthorityError 抛出且 innerExecute 零调用；keyless 无 context.payload 仍从 wrapOptions.payload 读参', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'w2-wrap-err-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const guard = getSharedDeletionGuardForDataDir(dir);
    const inner = jest.fn(async () => ({ ok: true }));

    const okWrapped = wrapExecuteWithDeletionGuard('write', inner, {
      home: dir,
      payload: { actor: actorUser, items: [factItem('keyless')] },
    });
    await expect(okWrapped({ permit: null, idempotency: null })).resolves.toEqual({ ok: true });

    seedCommittedRow(guard, { targetId: 'rec-blocked', recordId: 'rec-blocked' });
    const blockedWrapped = wrapExecuteWithDeletionGuard('update', inner, {
      home: dir,
      payload: { actor: actorUser, items: [{ id: 'rec-blocked', patch: { tags: ['x'] } }] },
    });
    let error;
    try {
      await blockedWrapped({ permit: null, idempotency: null });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ProvenanceAuthorityError);
    expect(error.status).toBe(409);
    expect(error.code).toBe('deleted_tombstone_prevents_resurrection');
    expect(error.details.state).toBe('committed');
    expect(error.retryable).toBe(false);

    seedPendingRow(guard, { targetId: 'rec-pending', clientItemId: 'ci-pending' });
    const pendingWrapped = wrapExecuteWithDeletionGuard('write', inner, {
      home: dir,
      payload: { actor: actorUser, items: [factItem('pending', { clientItemId: 'ci-pending' })] },
    });
    await expect(pendingWrapped({ permit: null, idempotency: null })).rejects.toMatchObject({
      status: 409,
      code: 'deleted_tombstone_prevents_resurrection',
      details: expect.objectContaining({ state: 'pending_intent' }),
    });
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('internal-object context_checkpoint 窄 ID 命中跳过 guard 交原生 CAS/404；非窄 scope 仍 409', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'w2-wrap-ckpt-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const guard = getSharedDeletionGuardForDataDir(dir);
    const inner = jest.fn(async () => ({ ok: true }));
    seedCommittedRow(guard, { targetId: 'ckpt-1', targetType: 'record' });
    const ckptWrapped = wrapExecuteWithDeletionGuard('internal-object', inner, {
      home: dir,
      payload: { kind: 'context_checkpoint', op: 'update', id: 'ckpt-1', domain: 'default' },
    });
    await expect(ckptWrapped({ permit: null, idempotency: null })).resolves.toEqual({ ok: true });
    expect(inner).toHaveBeenCalledTimes(1);

    // scope tombstone 仍阻断 checkpoint 409
    seedCommittedRow(guard, { scope: 'domain', targetType: 'record', domain: 'other-domain' });
    const ckptBlocked = wrapExecuteWithDeletionGuard('internal-object', inner, {
      home: dir,
      payload: { kind: 'context_checkpoint', op: 'update', id: 'ckpt-2', domain: 'other-domain' },
    });
    await expect(ckptBlocked({ permit: null, idempotency: null })).rejects.toMatchObject({
      status: 409,
      code: 'deleted_tombstone_prevents_resurrection',
    });
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('30 个并发不同 payload 零串扰（每次 wrap 新闭包）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'w2-wrap-conc-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const guard = getSharedDeletionGuardForDataDir(dir);
    const blockedCi = 'ci-conc-blocked';
    seedCommittedRow(guard, { targetId: 'rec-conc', clientItemId: blockedCi });
    const wrappedFor = (i) => wrapExecuteWithDeletionGuard('write', async () => ({ i }), {
      home: dir,
      payload: {
        actor: actorUser,
        items: [factItem(`conc-${i}`, { clientItemId: i === 7 ? blockedCi : `ci-conc-${i}` })],
      },
    });
    const results = await Promise.all(Array.from({ length: 30 }, async (_, i) => {
      try {
        const value = await wrappedFor(i)({ permit: null, idempotency: null });
        return { i, ok: true, value };
      } catch (error) {
        return { i, ok: false, code: error.code, status: error.status };
      }
    }));
    const blocked = results.filter((entry) => !entry.ok);
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ i: 7, status: 409, code: 'deleted_tombstone_prevents_resurrection' });
    for (const entry of results.filter((x) => x.ok)) expect(entry.value).toEqual({ i: entry.i });
  });

  it('共享单例：home/storagePath/memory-runtime 解析同一 H 引用；ledger 位于 <home>/memory-runtime', () => {
    const dir = mkdtempSyncSafe();
    const h1 = getSharedDeletionGuardForDataDir(dir);
    const h2 = getSharedDeletionGuardForDataDir(join(dir, 'store.jsonl'));
    const h3 = getSharedDeletionGuardForDataDir(join(dir, 'memory-runtime'));
    expect(h1).toBe(h2);
    expect(h2).toBe(h3);
    expect(h1.dataDir).toBe(join(dir, 'memory-runtime'));
  });
});

function mkdtempSyncSafe() {
  const dir = fs.mkdtempSync(join(tmpdir(), 'w2-singleton-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('S1 serve listen 前删除守卫断言（Gate 3 运行时 fail-closed）', () => {
  it('required 但未绑定 handle 时 startHttpServer 拒绝启动（503 deletion_ledger_unavailable）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'w2-serve-gate-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const storage = { listNodes: async () => [] };
    distRequireDeletionGuard(storage);
    const fakeApp = { deviceId: 'device-fake', storage, graph: { getNode: async () => null } };
    await expect(startHttpServer({
      home: dir,
      app: fakeApp,
      service: null,
      config: {},
      buildServer: () => ({ connect: async () => undefined, close: async () => undefined }),
      host: '127.0.0.1',
      port: 0,
      auth: 'none',
      manageMemoryRuntime: false,
    })).rejects.toMatchObject({ code: 'deletion_ledger_unavailable', status: 503 });
  });
});

describe('S1 capability-ledgers 协调器：compact 写锁内 await + collector Promise.race 超时/迟到 reject', () => {
  it('compact 在共享写锁内 await ledger.compact 并清理过期行；collector 超时收敛 collector_error 且无 unhandledRejection', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'w2-compact-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const guard = getSharedDeletionGuardForDataDir(dir);
    // 造一条 31 天前 committed 行
    const old = Date.now() - 31 * 24 * 3600 * 1000;
    seedCommittedRow(guard, { targetId: 'expired-rec', targetType: 'record', deletedAt: old });

    let locked = false;
    let observedLockedInCollector = false;
    const fakeApp = {
      storage: {
        getCoordinator: () => ({
          withWriteLock: async (fn) => {
            locked = true;
            try { return await fn({ permit: null }); } finally { locked = false; }
          },
        }),
      },
    };
    guard.configureWindowCollector(async () => {
      observedLockedInCollector = locked;
      return {
        nonTerminalBatch: 0,
        activeOutbox: 0,
        activeStagingRefs: 0,
        inFlightWrites: 0,
        reconcileQueue: 0,
        activeOrUnreclaimedPins: 0,
        knownPeerCount: 3,
        unclosedPeerCount: 0,
        daemonEpoch: guard.ledger.daemonEpoch,
      };
    }, 100);
    const result = await guard.compact({ app: fakeApp });
    expect(observedLockedInCollector).toBe(true);
    expect(locked).toBe(false);
    expect(result.purged).toBe(1);

    // 超时 + 迟到 reject：Promise.race 超时兜底，迟到拒绝被 catch 吞掉不触发 unhandledRejection。
    let unhandled = 0;
    const onUnhandled = () => { unhandled += 1; };
    process.on('unhandledRejection', onUnhandled);
    try {
      guard.configureWindowCollector(() => new Promise((_, reject) => {
        setTimeout(() => reject(new Error('late-collector-reject')), 20);
      }), 5);
      const started = Date.now();
      const timedOut = await guard.compact({ app: fakeApp });
      expect(Date.now() - started).toBeLessThan(1000);
      expect(timedOut).toEqual({ purged: 0, blockedReason: 'collector_error' });
      await new Promise((resolve) => setTimeout(resolve, 80));
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toBe(0);
    guard.configureWindowCollector(null, 250);
  });

  it('collector 正常返回窗口未闭 observation 时 purged=0 window_open；无 app 时使用内部共享锁', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'w2-compact-2-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const guard = getSharedDeletionGuardForDataDir(dir);
    guard.configureWindowCollector(async () => ({
      nonTerminalBatch: 1,
      activeOutbox: 0,
      activeStagingRefs: 0,
      inFlightWrites: 0,
      reconcileQueue: 0,
      activeOrUnreclaimedPins: 0,
      knownPeerCount: 0,
      unclosedPeerCount: 0,
      daemonEpoch: guard.ledger.daemonEpoch,
    }), 100);
    const first = await guard.compact();
    expect(first).toEqual({ purged: 0, blockedReason: 'window_open', blockingFields: ['nonTerminalBatch'] });
    guard.configureWindowCollector(null, 250);
  });
});
