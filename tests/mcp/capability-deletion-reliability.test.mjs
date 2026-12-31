// S1 Q1 Option A deletion guard reliability: cache-first HTTP write lock order, tombstone 409s,
// IN scope_guard_incomplete, unavailable 503, internal-object checkpoint skip, coordinator compact.
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import http from 'node:http';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  IdentityManager,
  Mebular,
  MemoryService,
} from '@mebular/core';
import { startHttpServer } from '../../packages/mcp/src/serve.mjs';
import {
  requireDeletionGuard as distRequireDeletionGuard,
  getBoundDeletionGuard,
  applyRemoteEvent as distApplyRemoteEvent,
} from '../../dist/sync/apply.js';
import * as provenanceAuthority from '../../packages/mcp/src/provenance-authority.mjs';
import { MemoryService as DistMemoryService } from '../../dist/index.js';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';
import {
  getSharedDeletionGuardForDataDir,
  wrapExecuteWithDeletionGuard,
  evaluateCapabilityHeaderGate,
} from '../../packages/mcp/src/capability-ledgers.mjs';
import { ProvenanceAuthorityError } from '../../packages/mcp/src/provenance-authority.mjs';
import {
  createEmptyGuardState,
  markNamespaceIncomplete,
} from '../../packages/mcp/src/deletion-ledger.mjs';
import {
  parseAdditiveDeletion,
  traceMetadataAdditiveMirror,
  buildDeletionScopeV1,
  buildDeletionOriginV1,
  tombstoneIdForTarget,
} from '../../packages/mcp/src/deletion-origin-v2.mjs';
import { encodeLedgerLine } from '../../packages/mcp/src/ledger-jsonl.mjs';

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

async function startCapability({ home, storageAdapter = 'json', deviceId = 'device-w2-s1', storagePath, b1ReleaseGate = false } = {}) {
  const dir = home ?? await mkdtemp(join(tmpdir(), 'w2-cap-del-'));
  if (!home) cleanups.push(() => rm(dir, { recursive: true, force: true }));
  process.env.MEBULAR_CLOUD_ROOT = join(dir, 'cloud');
  const master = await new IdentityManager().generateUserMasterKey();
  const storageFile = storagePath ?? (storageAdapter === 'sqlite' ? join(dir, 'store.sqlite') : join(dir, 'store.jsonl'));
  const app = new Mebular({
    storagePath: storageFile,
    ...(storageAdapter === 'sqlite' ? { storageAdapter: 'sqlite' } : {}),
    deviceId,
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  const service = new DistMemoryService(app);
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
    ...(b1ReleaseGate ? { dependencies: { b1ReleaseGate: true } } : {}),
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
    expect(wrapExecuteWithDeletionGuard('archive', inner, { home: dir, payload: {} })).toBe(inner);
    expect(wrapExecuteWithDeletionGuard('sync', inner, { home: dir, payload: {} })).toBe(inner);
    expect(typeof wrapExecuteWithDeletionGuard('delete', inner, { home: dir, payload: {} })).toBe('function');
    expect(typeof wrapExecuteWithDeletionGuard('detail:delete', inner, { home: dir, payload: {} })).toBe('function');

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
    guard.attachStorage(fakeApp.storage);
    const result = await guard.compact({ app: { storage: { getCoordinator: () => ({ withWriteLock: async () => { throw new Error('fake-lock-used'); } }) } }, useCoordinator: false });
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
      const timedOut = await guard.compact({ useCoordinator: false, app: { storage: { getCoordinator: () => ({ withWriteLock: async () => { throw new Error('fake-lock-used'); } }) } } });
      expect(Date.now() - started).toBeLessThan(1000);
      expect(timedOut).toEqual({ purged: 0, blockedReason: 'collector_error' });
      await new Promise((resolve) => setTimeout(resolve, 80));
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toBe(0);
    guard.configureWindowCollector(null, 250);
  });

  it('collector 正常返回窗口未闭 observation 时 purged=0 window_open；无 coordinator 时 fail-closed coordinator_unavailable', async () => {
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
    expect(await guard.compact()).toEqual({ purged: 0, blockedReason: 'coordinator_unavailable' });
    let lockCalls = 0;
    guard.attachStorage({ getCoordinator: () => ({ withWriteLock: async (fn) => { lockCalls += 1; return fn({}); } }) });
    const first = await guard.compact({ useCoordinator: false, app: { storage: { getCoordinator: () => ({ withWriteLock: async () => { throw new Error('fake-lock-used'); } }) } } });
    expect(lockCalls).toBe(1);
    expect(first).toEqual({ purged: 0, blockedReason: 'window_open', blockingFields: ['nonTerminalBatch'] });
    guard.configureWindowCollector(null, 250);
  });
});

function detailItem(clientItemId, recordId, text) {
  return {
    clientItemId,
    domain: 'default',
    detailKind: 'raw_chunk',
    role: 'user',
    text,
    recordIds: [recordId],
    provenance: { source: 'runtime', writerType: 'system', writerId: 'system', at: Date.now() },
  };
}

function seedScopeRow(guard, { domain = 'default', scope = 'domain', threadId, deletedAt = Date.now() } = {}) {
  const op = unique('scope-op');
  const row = {
    operationId: op,
    scopeId: op,
    tombstoneId: unique('scope-tomb'),
    scope,
    domain,
    ...(scope === 'thread' ? { threadId } : {}),
    requestedAt: deletedAt - 10,
    reason: 'user_requested',
    origin: { source: 'local' },
    targets: [],
  };
  guard.ledger.appendIntent(row);
  const { requestedAt: _requestedAt, ...committed } = row;
  guard.ledger.appendCommitted({ ...committed, deletedAt, deletedBy: 'device-w2-s1' });
  return { operationId: op, tombstoneId: row.tombstoneId };
}

describe('S1 repair: 本地删除 write-ahead、query、ENOENT 重建、外部墓碑、receipt、Q6、origin 对齐', () => {
  it('/delete 写 intent→committed、canonical deletionOriginV1 与 metadata 镜像；账本损坏 503 零图改', async () => {
    const ctx = await startCapability();
    const ci = unique('wa-ci');
    const w = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('wa-target'), { clientItemId: ci })],
    }, { 'x-mebular-idempotency-scope': '2' });
    expect(w.status).toBe(200);
    const id = w.body.data.results[0].id;
    const del = await ctx.post('/delete', {
      actor: actorUser,
      ids: [id],
      domain: 'default',
    }, { 'idempotency-key': unique('wa-del'), 'x-mebular-idempotency-scope': '2' });
    expect(del.status).toBe(200);
    const node = await ctx.app.graph.getNode(id);
    expect(node?.deletedAt).toBeGreaterThan(0);
    const rows = ctx.guard.ledger.rows;
    const intent = rows.find((r) => r.event === 'delete_intent' && r.targets?.some((t) => t.targetId === id));
    const committed = rows.find((r) => r.event === 'committed' && r.recordId === id);
    expect(intent).toBeTruthy();
    expect(committed).toBeTruthy();
    expect(intent.requestedAt).toBe(node.deletedAt);
    expect(committed.deletedAt).toBe(node.deletedAt);
    expect(committed.targets[0].origin.clientItemId).toBe(ci);
    const ev = (await ctx.app.storage.listEvents())
      .filter((e) => e.type === 'node_deleted' && e.data?.nodeId === id)
      .pop();
    const parsed = parseAdditiveDeletion(ev.data, ev.namespace, ev.data.deletionTime);
    expect(parsed.deletionOriginV1).toMatchObject({
      v: 1, targetType: 'record', domain: 'default', clientItemId: ci, reason: 'user_requested',
    });
    expect(node.metadata.deletionOriginV1).toEqual({ ...parsed.deletionOriginV1, evidenceEventIds: [ev.id] });
    expect(traceMetadataAdditiveMirror(node.metadata.deletionOriginV1, id, () => false, new Map([[ev.id, ev]])).traceable).toBe(true);

    const w2 = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('wa-target-2'), { clientItemId: unique('wa-ci-2') })],
    }, { 'x-mebular-idempotency-scope': '2' });
    const id2 = w2.body.data.results[0].id;
    await writeFile(ctx.guard.ledger.ledgerPath, '{"corrupted":true}\n', 'utf-8');
    ctx.guard.refreshIfFileChanged();
    const del2 = await ctx.post('/delete', {
      actor: actorUser,
      ids: [id2],
      domain: 'default',
    }, { 'idempotency-key': unique('wa-del-2'), 'x-mebular-idempotency-scope': '2' });
    expect(del2.status).toBe(503);
    expect(del2.body.error.code).toBe('deletion_ledger_unavailable');
    expect(del2.body.error.retryable).toBe(true);
    expect((await ctx.app.graph.getNode(id2)).deletedAt).toBeUndefined();
  });

  it('/delete scope：治理 actor 产纯 scope 行 + deletionScopeV1；非法 scope 422；非治理 403', async () => {
    const ctx = await startCapability();
    const w = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('scope-target'), { clientItemId: unique('scope-ci') })],
    }, { 'x-mebular-idempotency-scope': '2' });
    const id = w.body.data.results[0].id;
    const invalid = await ctx.post('/delete', {
      actor: actorUser, ids: [id], scope: { scope: 'bogus' },
    }, { 'idempotency-key': unique('scope-bad'), 'x-mebular-idempotency-scope': '2' });
    expect(invalid.status).toBe(422);
    const forbidden = await ctx.post('/delete', {
      actor: { type: 'agent', agentId: 'opencode' },
      ids: [id],
      scope: { scope: 'domain', domain: 'default' },
    }, { 'idempotency-key': unique('scope-forbidden'), 'x-mebular-idempotency-scope': '2' });
    expect(forbidden.status).toBe(403);
    const ok = await ctx.post('/delete', {
      actor: actorUser,
      ids: [id],
      scope: { scope: 'domain', domain: 'default' },
    }, { 'idempotency-key': unique('scope-ok'), 'x-mebular-idempotency-scope': '2' });
    expect(ok.status).toBe(200);
    const rows = ctx.guard.ledger.rows;
    const scopeRow = rows.find((r) => r.event === 'committed' && r.scope === 'domain' && r.scopeId && r.domain === 'default');
    expect(scopeRow).toBeTruthy();
    expect(scopeRow.targets).toEqual([]);
    const ev = (await ctx.app.storage.listEvents())
      .filter((e) => e.type === 'node_deleted' && e.data?.nodeId === id)
      .pop();
    const parsed = parseAdditiveDeletion(ev.data, ev.namespace, ev.data.deletionTime);
    expect(parsed.deletionScopeV1).toEqual(buildDeletionScopeV1({
      scope: 'domain', scopeId: scopeRow.scopeId, domain: 'default', deletedAt: ev.data.deletionTime,
    }));
    expect(ev.data.deletionScopeV1).toEqual(parsed.deletionScopeV1);
  });

  it('/detail op=delete 与 MemoryService delete/deleteDetails 写账本与 additive；账本损坏 HTTP 精确 503', async () => {
    const ctx = await startCapability();
    const w = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('detail-owner'), { clientItemId: unique('detail-owner-ci') })],
    }, { 'x-mebular-idempotency-scope': '2' });
    const recordId = w.body.data.results[0].id;
    const det = await ctx.post('/detail', {
      actor: actorUser,
      op: 'write',
      items: [detailItem(unique('detail-ci'), recordId, unique('detail-text'))],
    }, { 'idempotency-key': unique('detail-write'), 'x-mebular-idempotency-scope': '2' });
    expect(det.status).toBe(200);
    const detailId = det.body.data.results[0].id;
    const delDetail = await ctx.post('/detail', {
      actor: actorUser, op: 'delete', ids: [detailId], reason: 'user_requested',
    }, { 'idempotency-key': unique('detail-del'), 'x-mebular-idempotency-scope': '2' });
    expect(delDetail.status).toBe(200);
    const detailNode = await ctx.app.graph.getNode(detailId);
    expect(detailNode.deletedAt).toBeGreaterThan(0);
    const committedDetail = ctx.guard.ledger.rows.find((r) => r.event === 'committed' && r.detailId === detailId);
    expect(committedDetail).toBeTruthy();
    expect(committedDetail.deletedAt).toBe(detailNode.deletedAt);
    const detailEv = (await ctx.app.storage.listEvents())
      .filter((e) => e.type === 'node_deleted' && e.data?.nodeId === detailId)
      .pop();
    expect(parseAdditiveDeletion(detailEv.data, detailEv.namespace, detailEv.data.deletionTime).deletionOriginV1?.targetType).toBe('detail');
    expect(detailNode.metadata.deletionOriginV1?.evidenceEventIds).toEqual([detailEv.id]);

    const service = new DistMemoryService(ctx.app);
    const w2 = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('ms-del'), { clientItemId: unique('ms-del-ci') })],
    }, { 'x-mebular-idempotency-scope': '2' });
    const id2 = w2.body.data.results[0].id;
    const delRes = await ctx.app.storage.getCoordinator().withWriteLock(
      (session) => service.delete([id2], { permit: session.permit }),
      { mode: 'default' },
    );
    expect(delRes.deleted).toEqual([id2]);
    expect(ctx.guard.ledger.rows.some((r) => r.event === 'committed' && r.recordId === id2)).toBe(true);
    const w3 = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('ms-detail-owner'), { clientItemId: unique('ms-detail-owner-ci') })],
    }, { 'x-mebular-idempotency-scope': '2' });
    const rec3 = w3.body.data.results[0].id;
    const det3 = await ctx.post('/detail', {
      actor: actorUser,
      op: 'write',
      items: [detailItem(unique('ms-detail-ci'), rec3, unique('ms-detail-text'))],
    }, { 'idempotency-key': unique('ms-detail-write'), 'x-mebular-idempotency-scope': '2' });
    const detailId3 = det3.body.data.results[0].id;
    const delDetail3 = await ctx.app.storage.getCoordinator().withWriteLock(
      (session) => service.deleteDetails([detailId3], { reason: 'user_requested', actorType: 'user', permit: session.permit }),
      { mode: 'default' },
    );
    expect(delDetail3.deleted).toEqual([detailId3]);
    expect(ctx.guard.ledger.rows.some((r) => r.event === 'committed' && r.detailId === detailId3)).toBe(true);

    const det4 = await ctx.post('/detail', {
      actor: actorUser,
      op: 'write',
      items: [detailItem(unique('ms-detail-corrupt'), rec3, unique('ms-detail-corrupt-text'))],
    }, { 'idempotency-key': unique('ms-detail-write-4'), 'x-mebular-idempotency-scope': '2' });
    const detailId4 = det4.body.data.results[0].id;
    await writeFile(ctx.guard.ledger.ledgerPath, '{"corrupted":true}\n', 'utf-8');
    ctx.guard.refreshIfFileChanged();
    const corruptDel = await ctx.post('/detail', {
      actor: actorUser, op: 'delete', ids: [detailId4], reason: 'user_requested',
    }, { 'idempotency-key': unique('ms-detail-corrupt-del'), 'x-mebular-idempotency-scope': '2' });
    expect(corruptDel.status).toBe(503);
    expect(corruptDel.body.error.code).toBe('deletion_ledger_unavailable');
    expect(corruptDel.body.error.retryable).toBe(true);
    expect((await ctx.app.graph.getNode(detailId4)).deletedAt).toBeUndefined();
  });

  it('POST /deletions/query 双模式：422/C 类 503/列表 200 unavailable/healthy 分页', async () => {
    const ctx = await startCapability();
    const list = await ctx.post('/deletions/query', { limit: 10 });
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ status: 'ok', mode: 'list', ledgerState: 'healthy' });
    const check = await ctx.post('/deletions/query', { items: [{ domain: 'default', clientItemId: 'x' }] });
    expect(check.status).toBe(200);
    expect(check.body).toMatchObject({ status: 'ok', mode: 'guard_check', ledgerState: 'healthy' });
    expect(check.body.decisions).toHaveLength(1);
    for (const bad of [null, {}, 'x', Array.from({ length: 101 }, () => ({ domain: 'default' })), [null], ['x']]) {
      const res = await ctx.post('/deletions/query', { items: bad });
      expect(res.status).toBe(422);
    }
    const badScope = await ctx.post('/deletions/query', { scope: 'bogus' });
    expect(badScope.status).toBe(422);
    await writeFile(ctx.guard.ledger.ledgerPath, '{"corrupted":true}\n', 'utf-8');
    ctx.guard.refreshIfFileChanged();
    const listUnavailable = await ctx.post('/deletions/query', { limit: 10 });
    expect(listUnavailable.status).toBe(200);
    expect(listUnavailable.body).toMatchObject({ status: 'unavailable', ledgerState: 'unavailable' });
    const guardUnavailable = await ctx.post('/deletions/query', { items: [{ domain: 'default', clientItemId: 'x' }] });
    expect(guardUnavailable.status).toBe(503);
    expect(guardUnavailable.body).toMatchObject({
      status: 'unavailable', code: 'deletion_ledger_unavailable', mode: 'guard_check', blocked: true, retryable: true,
    });

    const ctx2 = await startCapability();
    const now = Date.now();
    ctx2.guard.ledger.saveGuardState(markNamespaceIncomplete(createEmptyGuardState(0), {
      domain: 'default', reasonCode: 'scope_evidence_lost', now,
      markedClock: { 'device-peer': 1 }, unresolvedTombstoneIds: [], unresolvedScopeIds: ['sclost:test'],
    }));
    const inList = await ctx2.post('/deletions/query', { limit: 10 });
    expect(inList.status).toBe(200);
    expect(inList.body).toMatchObject({ status: 'unavailable', ledgerState: 'incomplete_scope_guard' });
    const ctx3 = await startCapability();
    const op = unique('oi-op');
    ctx3.guard.ledger.appendIntent({
      operationId: op, tombstoneId: unique('oi-tomb'), scope: 'record', targetType: 'record',
      domain: 'default', recordId: 'oi-rec', requestedAt: 100, reason: 'user_requested', origin: { source: 'local' }, targets: [],
    });
    ctx3.guard.ledger.appendCommitted({
      operationId: op, tombstoneId: unique('oi-tomb'), scope: 'record', targetType: 'record',
      domain: 'default', recordId: 'oi-rec', deletedAt: 110, reason: 'user_requested', origin: { source: 'local' },
      targets: [], originIncomplete: true,
    });
    const oiList = await ctx3.post('/deletions/query', { limit: 10 });
    expect(oiList.status).toBe(200);
    expect(oiList.body).toMatchObject({ status: 'unavailable', ledgerState: 'origin_incomplete' });
  });

  it('ENOENT 缺账走双源重建（已删目标 block）；双源不可用返回 unavailable 而非健康空', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'w2-enoent-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    process.env.MEBULAR_CLOUD_ROOT = join(dir, 'cloud');
    const master = await new IdentityManager().generateUserMasterKey();
    const app = new Mebular({
      storagePath: join(dir, 'store.jsonl'),
      deviceId: 'device-enoent',
      encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
      sync: { autoSync: false },
    });
    await app.initialize();
    let created;
    await app.storage.getCoordinator().withWriteLock(async (session) => {
      created = await app.graph.createNode('fact', { subject: 'pre', predicate: 'p', object: 'o' }, [], {
        namespace: 'default',
        metadata: { provenance: { source: 'runtime' }, clientItemId: 'ci-enoent' },
      }, session.permit);
      await app.graph.deleteNode(created.id, session.permit);
    });
    expect(fs.existsSync(join(dir, 'memory-runtime', 'deletion-ledger.jsonl'))).toBe(false);
    const guard = getSharedDeletionGuardForDataDir(dir);
    await guard.prepare();
    expect(guard.ledger.available).toBe(true);
    expect(guard.ledger.rows.some((r) => r.event === 'committed' && r.recordId === created.id)).toBe(true);
    const blocked = guard.evaluateDeletion({ domain: 'default', clientItemId: 'ci-enoent', recordId: created.id }, {});
    expect(blocked.action).toBe('block');
    expect(blocked.code).toBe('deleted_tombstone_prevents_resurrection');
    await app.shutdown();

    const dir2 = await mkdtemp(join(tmpdir(), 'w2-enoent-down-'));
    cleanups.push(() => rm(dir2, { recursive: true, force: true }));
    const guard2 = getSharedDeletionGuardForDataDir(dir2);
    guard2.attachStorage({
      listNodes: async () => { throw new Error('storage down'); },
      listEvents: async () => [],
      getCoordinator: () => null,
    });
    await guard2.prepare();
    expect(guard2.ledger.available).toBe(false);
    expect(guard2.ledger.currentLedgerState()).toBe('unavailable');
    expect(guard2.evaluateDeletion({ domain: 'default', clientItemId: 'x' }, {}).action).toBe('unavailable');
  });

  it('compact purge 后外部图墓碑仍 409；索引缓存复用；生产 collector fail-closed', async () => {
    const ctx = await startCapability();
    const ci = unique('purge-ci');
    const w = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('purge-target'), { clientItemId: ci })],
    }, { 'x-mebular-idempotency-scope': '2' });
    const id = w.body.data.results[0].id;
    await ctx.app.storage.getCoordinator().withWriteLock(
      (session) => ctx.app.graph.deleteNode(id, session.permit),
      { mode: 'default' },
    );
    const oldT = Date.now() - 31 * 24 * 3600 * 1000;
    seedCommittedRow(ctx.guard, { targetId: id, clientItemId: ci, deletedAt: oldT });
    ctx.guard.refreshIfFileChanged();
    // production collector (installed by prepare) must fail-closed (purged 0)
    const prodCompact = await ctx.guard.compact();
    expect(prodCompact.purged).toBe(0);
    expect(prodCompact.blockedReason).toBe('window_open');
    ctx.guard.configureWindowCollector(async () => ({
      nonTerminalBatch: 0, activeOutbox: 0, activeStagingRefs: 0, inFlightWrites: 0,
      reconcileQueue: 0, activeOrUnreclaimedPins: 0, knownPeerCount: 0, unclosedPeerCount: 0,
      daemonEpoch: ctx.guard.ledger.daemonEpoch,
    }), 100);
    const compact = await ctx.guard.compact();
    expect(compact.purged).toBeGreaterThanOrEqual(1);
    expect(ctx.guard.ledger.views().filter((v) => v.clientItemId === ci)).toHaveLength(0);
    expect((await ctx.app.graph.getNode(id)).deletedAt).toBeGreaterThan(0);
    const blocked = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('purge-after'), { clientItemId: ci })],
    }, { 'idempotency-key': unique('purge-after-key'), 'x-mebular-idempotency-scope': '2' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('deleted_tombstone_prevents_resurrection');

    // active pin + zero collector -> window_open; corrupt receipt -> collector_error
    const dir = await mkdtemp(join(tmpdir(), 'w2-compact-pin-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const g = getSharedDeletionGuardForDataDir(dir);
    seedCommittedRow(g, { targetId: unique('pin-rec'), clientItemId: unique('pin-ci'), deletedAt: oldT });
    g.attachStorage({ getCoordinator: () => ({ withWriteLock: async (fn) => fn({}) }) });
    g.configureWindowCollector(() => ({
      nonTerminalBatch: 0, activeOutbox: 0, activeStagingRefs: 0, inFlightWrites: 0,
      reconcileQueue: 0, activeOrUnreclaimedPins: 0, knownPeerCount: 0, unclosedPeerCount: 0,
      daemonEpoch: g.ledger.daemonEpoch,
    }), 100);
    g.receiptLedger.addPin({ pinId: 'pin1', targetKey: 'k1', until: Date.now() + 3600_000, createdAt: Date.now() });
    const pinBlocked = await g.compact();
    expect(pinBlocked).toEqual({ purged: 0, blockedReason: 'window_open', blockingFields: ['activeOrUnreclaimedPins'] });
    await writeFile(join(g.dataDir, 'capability-receipt-ledger.jsonl'), 'NOT_JSON\n', { flag: 'a' });
    g.receiptLedger.refreshIfFileChanged();
    const corrupt = await g.compact();
    expect(corrupt).toEqual({ purged: 0, blockedReason: 'collector_error' });
  });

  it('IN 真实 epoch：持久旧 receipt 的 CI 重放 409 三零；新 CI 可证 fresh 200 且写 receipt；receipt 损坏 503', async () => {
    const ctx = await startCapability();
    const since = Date.now();
    ctx.guard.ledger.saveGuardState(markNamespaceIncomplete(createEmptyGuardState(0), {
      domain: 'default', reasonCode: 'scope_evidence_lost', now: since,
      markedClock: { 'device-peer': 5 }, unresolvedTombstoneIds: ['tomb_unres'], unresolvedScopeIds: ['sclost:default'],
    }));
    const oldTime = since - 60_000;
    const ciOld = unique('in-old-ci');
    const reqOld = unique('in-old-req');
    ctx.guard.receiptLedger.recordReceipt({
      receiptKind: 'write', domain: 'default', clientItemId: ciOld, requestId: reqOld,
      serverFirstSeenAt: oldTime, stagingReceivedAt: oldTime,
    });
    const epoch0 = await ctx.app.storage.getCommittedWriteEpoch();
    const nodesBefore = (await ctx.app.graph.listNodes()).length;
    const receiptsBefore = ctx.guard.receiptLedger.receiptsFor({ clientItemId: ciOld }).length;
    const oldRes = await ctx.post('/write', {
      actor: actorUser,
      requestId: reqOld,
      items: [factItem(unique('in-old'), { clientItemId: ciOld })],
    }, { 'idempotency-key': unique('in-old-key'), 'x-mebular-idempotency-scope': '2' });
    expect(oldRes.status).toBe(409);
    expect(oldRes.body.error.code).toBe('scope_guard_incomplete');
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch0);
    expect((await ctx.app.graph.listNodes()).length).toBe(nodesBefore);
    expect(ctx.guard.receiptLedger.receiptsFor({ clientItemId: ciOld }).length).toBe(receiptsBefore);

    const freshCi = unique('in-fresh-ci');
    const freshRes = await ctx.post('/write', {
      actor: actorUser,
      requestId: unique('in-fresh-req'),
      items: [factItem(unique('in-fresh'), { clientItemId: freshCi })],
    }, { 'idempotency-key': unique('in-fresh-key'), 'x-mebular-idempotency-scope': '2' });
    expect(freshRes.status).toBe(200);
    expect(freshRes.body.data.created).toBe(1);
    expect(ctx.guard.receiptLedger.receiptsFor({ clientItemId: freshCi }).length).toBeGreaterThanOrEqual(1);

    const directFresh = await ctx.guard.evaluateWriteRoute('write', {
      actor: actorUser,
      requestId: unique('direct-req'),
      items: [factItem(unique('direct-fresh'), { clientItemId: unique('direct-ci') })],
    }, {}, ctx.app);
    expect(directFresh.allow).toBe(false);
    expect(directFresh.error.code).toBe('scope_guard_incomplete');

    const ciB1 = unique('in-b1-ci');
    const reqB1 = unique('in-b1-req');
    ctx.guard.receiptLedger.recordReceipt({
      receiptKind: 'write', domain: 'default', clientItemId: ciB1, requestId: reqB1,
      serverFirstSeenAt: oldTime, stagingReceivedAt: oldTime,
    });
    const b1Payload = {
      actor: actorUser,
      requestId: reqB1,
      items: [{
        clientItemId: ciB1,
        domain: 'default',
        kind: 'fact',
        content: { subject: 's', predicate: 'p', object: unique('b1-obj') },
        provenance: { source: 'runtime', evidenceVersion: 1 },
      }],
    };
    const b1Eval = await ctx.guard.evaluateWriteRoute('write', b1Payload, {}, ctx.app);
    expect(b1Eval.allow).toBe(false);
    expect(b1Eval.error.code).toBe('scope_guard_incomplete');

    const ciCorrupt = unique('in-corrupt-ci');
    await writeFile(join(ctx.guard.dataDir, 'capability-receipt-ledger.jsonl'), 'NOT_JSON\n', { flag: 'a' });
    ctx.guard.receiptLedger.refreshIfFileChanged();
    const epochCorrupt = await ctx.app.storage.getCommittedWriteEpoch();
    const corruptRes = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('in-corrupt'), { clientItemId: ciCorrupt })],
    }, { 'idempotency-key': unique('in-corrupt-key'), 'x-mebular-idempotency-scope': '2' });
    expect(corruptRes.status).toBe(503);
    expect(corruptRes.body.error.code).toBe('deletion_ledger_unavailable');
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochCorrupt);
  });

  it('Q6 入站三头门：非法格式 422 零写；非 loopback 伪头 403 不解析其余头；headerO 独放拒绝；JSON originCreatedAt 不受信', async () => {
    const ctx = await startCapability();
    const body = () => ({ actor: actorUser, items: [factItem(unique('q6-obj'), { clientItemId: unique('q6-ci') })] });
    for (const headers of [
      { 'x-mebular-outbox-replay': '2' },
      { 'x-mebular-outbox-replay': '1', 'x-mebular-origin-created-at': '01' },
      { 'x-mebular-outbox-replay': '1', 'x-mebular-origin-created-at': '1.5' },
      { 'x-mebular-outbox-replay': '1', 'x-mebular-origin-explicit': '2' },
    ]) {
      const res = await ctx.post('/write', body(), headers);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('validation_failed');
    }
    const gate = await evaluateCapabilityHeaderGate({
      req: {
        headers: { 'x-mebular-outbox-replay': '1', 'x-mebular-origin-created-at': '01', 'x-mebular-origin-explicit': '2' },
        socket: { remoteAddress: '10.0.0.9' },
      },
      home: ctx.home,
      env: {},
    });
    expect(gate.ok).toBe(false);
    expect(gate.status).toBe(403);
    expect(gate.body.error.code).toBe('forbidden');
    const unauth = await evaluateCapabilityHeaderGate({
      req: {
        headers: { 'x-mebular-outbox-replay': '1' },
        socket: { remoteAddress: '127.0.0.1' },
      },
      home: ctx.home,
      env: {},
    });
    expect(unauth.ok).toBe(false);
    expect(unauth.status).toBe(403);

    const okHeader = await ctx.post('/write', body(), {
      'idempotency-key': unique('q6-ok'),
      'x-mebular-idempotency-scope': '2',
      'x-mebular-outbox-replay': '1',
      'x-mebular-origin-created-at': '1000',
      'x-mebular-origin-explicit': '0',
    });
    expect(okHeader.status).toBe(200);

    seedScopeRow(ctx.guard, { domain: 'default', scope: 'domain', deletedAt: 5000 });
    const jsonSpoof = await ctx.post('/write', {
      actor: actorUser,
      originCreatedAt: 999999999,
      items: [factItem(unique('q6-spoof'), { clientItemId: unique('q6-spoof-ci') })],
    }, { 'idempotency-key': unique('q6-spoof-key'), 'x-mebular-idempotency-scope': '2' });
    expect(jsonSpoof.status).toBe(409);
    const headerOnly = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('q6-header-only'), { clientItemId: unique('q6-header-only-ci') })],
    }, {
      'idempotency-key': unique('q6-header-key'),
      'x-mebular-idempotency-scope': '2',
      'x-mebular-outbox-replay': '1',
      'x-mebular-origin-created-at': '999999999',
      'x-mebular-origin-explicit': '0',
    });
    expect(headerOnly.status).toBe(409);
  });

  it('写 guard origin 与 handler 对齐：metadata spoof / domain trim / payload threadId 均 409 零复活', async () => {
    const ctx = await startCapability();
    const ci = unique('origin-ci');
    const w = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('origin-target'), { clientItemId: ci })],
    }, { 'x-mebular-idempotency-scope': '2' });
    const id = w.body.data.results[0].id;
    seedCommittedRow(ctx.guard, { targetId: id, clientItemId: ci, domain: 'default' });
    const epoch = await ctx.app.storage.getCommittedWriteEpoch();
    const spoof = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('spoof-obj'), { clientItemId: ci, metadata: { clientItemId: 'ci-fresh-spoof' } })],
    }, { 'idempotency-key': unique('spoof-key'), 'x-mebular-idempotency-scope': '2' });
    expect(spoof.status).toBe(409);
    expect(spoof.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epoch);

    seedScopeRow(ctx.guard, { domain: 'default', scope: 'domain' });
    const trim = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('trim-obj'), { clientItemId: unique('trim-ci'), domain: ' default ' })],
    }, { 'idempotency-key': unique('trim-key'), 'x-mebular-idempotency-scope': '2' });
    expect(trim.status).toBe(409);
    expect(trim.body.error.code).toBe('deleted_tombstone_prevents_resurrection');

    seedScopeRow(ctx.guard, { domain: 'default', scope: 'thread', threadId: 'th1' });
    const threadPayload = await ctx.post('/write', {
      actor: actorUser,
      threadId: 'th1',
      items: [factItem(unique('thread-obj'), { clientItemId: unique('thread-ci') })],
    }, { 'idempotency-key': unique('thread-key'), 'x-mebular-idempotency-scope': '2' });
    expect(threadPayload.status).toBe(409);
    expect(threadPayload.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    const threadItem = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('thread-item-obj'), {
        clientItemId: unique('thread-item-ci'),
        provenance: { source: 'runtime', extractor: 'heuristic', threadId: 'th1' },
      })],
    }, { 'idempotency-key': unique('thread-item-key'), 'x-mebular-idempotency-scope': '2' });
    expect(threadItem.status).toBe(409);
  });

  it('共享 guard 单例：自定义 home 外 storagePath 与 sqlite 下 listen/写 guard/绑定为同一 H 且 409', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'w2-custom-home-'));
    const storeDir = await mkdtemp(join(tmpdir(), 'w2-custom-store-'));
    cleanups.push(() => rm(homeDir, { recursive: true, force: true }));
    cleanups.push(() => rm(storeDir, { recursive: true, force: true }));
    const storagePath = join(storeDir, 'store.jsonl');
    const ctx = await startCapability({ home: homeDir, storagePath });
    const guard = getSharedDeletionGuardForDataDir(homeDir);
    expect(getSharedDeletionGuardForDataDir(storagePath)).toBe(guard);
    expect(getBoundDeletionGuard(ctx.app.storage)).toBe(guard);
    const ci = unique('custom-ci');
    const w = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('custom-target'), { clientItemId: ci })],
    }, { 'x-mebular-idempotency-scope': '2' });
    expect(w.status).toBe(200);
    const id = w.body.data.results[0].id;
    seedCommittedRow(guard, { targetId: id, clientItemId: ci, domain: 'default' });
    const blocked = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('custom-after'), { clientItemId: ci })],
    }, { 'idempotency-key': unique('custom-key'), 'x-mebular-idempotency-scope': '2' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('deleted_tombstone_prevents_resurrection');

    const sq = await startCapability({ storageAdapter: 'sqlite' });
    const ciSql = unique('sqlite-ci');
    const wSql = await sq.post('/write', {
      actor: actorUser,
      items: [factItem(unique('sqlite-target'), { clientItemId: ciSql })],
    }, { 'x-mebular-idempotency-scope': '2' });
    expect(wSql.status).toBe(200);
    const idSql = wSql.body.data.results[0].id;
    seedCommittedRow(sq.guard, { targetId: idSql, clientItemId: ciSql, domain: 'default' });
    const blockedSql = await sq.post('/write', {
      actor: actorUser,
      items: [factItem(unique('sqlite-after'), { clientItemId: ciSql })],
    }, { 'idempotency-key': unique('sqlite-key'), 'x-mebular-idempotency-scope': '2' });
    expect(blockedSql.status).toBe(409);
  });

  it('MemoryService 生产绑定（不传 deletionGuard）：直接 API 阻断 409；共享域写锁入口存在；HTTP 精确 409/503 非 500', async () => {
    const ctx = await startCapability();
    const ci = unique('ms-prod-ci');
    const w = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('ms-prod-target'), { clientItemId: ci })],
    }, { 'x-mebular-idempotency-scope': '2' });
    const id = w.body.data.results[0].id;
    seedCommittedRow(ctx.guard, { targetId: id, clientItemId: ci, domain: 'default' });
    const service = new DistMemoryService(ctx.app);
    expect(typeof service.runInDomainWriteLock).toBe('function');
    expect(service.deletionGuard).toBeNull();
    const beforeNodes = (await ctx.app.graph.listNodes()).length;
    await expect(ctx.app.storage.getCoordinator().withWriteLock(
      (session) => service.writeRecords([{
        kind: 'fact',
        content: { subject: 'a', predicate: 'b', object: unique('ms-prod-blocked') },
        namespace: 'default',
        metadata: { provenance: { source: 'runtime' }, clientItemId: ci },
      }], { permit: session.permit }),
      { mode: 'default' },
    )).rejects.toMatchObject({ code: 'deleted_tombstone_prevents_resurrection', status: 409 });
    expect((await ctx.app.graph.listNodes()).length).toBe(beforeNodes);
    const viaLock = await service.runInDomainWriteLock(['default'], async () => 'ok');
    expect(viaLock).toBe('ok');
    const liveRecord = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('ms-http-owner'), { clientItemId: unique('ms-http-owner-ci') })],
    }, { 'x-mebular-idempotency-scope': '2' });
    const liveRecordId = liveRecord.body.data.results[0].id;
    // HTTP detail delete under corrupt ledger -> 503 deletion_ledger_unavailable, not 500
    const det = await ctx.post('/detail', {
      actor: actorUser,
      op: 'write',
      items: [detailItem(unique('ms-http-detail-ci'), liveRecordId, unique('ms-http-detail'))],
    }, { 'idempotency-key': unique('ms-http-detail-key'), 'x-mebular-idempotency-scope': '2' });
    expect(det.status).toBe(200);
    const detailId = det.body.data.results[0].id;
    await writeFile(ctx.guard.ledger.ledgerPath, '{"corrupted":true}\n', 'utf-8');
    ctx.guard.refreshIfFileChanged();
    const res = await ctx.post('/detail', {
      actor: actorUser, op: 'delete', ids: [detailId], reason: 'user_requested',
    }, { 'idempotency-key': unique('ms-http-del-key'), 'x-mebular-idempotency-scope': '2' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('deletion_ledger_unavailable');
  });
});

describe('S1 reopen: supersedes 防绕过与 sync aborted 碰撞真实链路', () => {
  const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');

  function b1Item(ci, domain, suffix, extra = {}) {
    const text = `I use VS Code ${ci}-${suffix}`;
    const quote = 'VS Code';
    const threadId = domain === 'user' ? 'th_b1' : 'th_in';
    const contentHash = sha256Hex(text);
    const messageId = `m_${sha256Hex(`${ci}:${suffix}`).slice(0, 12)}`;
    const cid = `c_${sha256Hex(['opencode', threadId, messageId, 'user', 0, contentHash].join('\u0000')).slice(0, 40)}`;
    const start = text.indexOf(quote);
    const evidence = [{
      sourceChunkId: cid,
      messageId,
      role: 'user',
      at: Date.now() - 2000,
      chunkIndex: 0,
      contentHash,
      quoteHash: sha256Hex(quote),
      spanStart: start,
      spanEnd: start + quote.length,
      quoteLength: quote.length,
      normalizationVersion: 'nfkc-utf16-v1',
      unicodeVersion: '15.1.0',
      detailRef: {
        detailDomain: domain,
        detailKind: 'raw_chunk',
        threadId,
        chunkIndex: 0,
        contentHash,
        sourceChunkId: cid,
        messageId,
        role: 'user',
      },
      verification: 'verified',
      quoteKind: 'quote',
    }];
    return {
      clientItemId: ci,
      domain,
      kind: 'preference',
      content: { entity: 'user', preferenceType: 'editor', value: `VS Code ${suffix}` },
      validFrom: evidence[0].at,
      validTo: 9999999999999,
      provenance: {
        source: 'host',
        extractor: 'host',
        model: 'host-provided',
        threadId,
        agentName: 'test',
        messageIds: [messageId],
        confirmation: 'explicit',
        evidenceVersion: 1,
        evidence,
        evidenceStatus: 'verified',
        trustScore: '0.8800',
        trustPolicyVersion: 'b1-trust-v1',
        extraction: {
          batchId: 'b1_batch',
          promptVersion: 'b1-prompt-v1',
          schemaVersion: 'b1',
          extractor: 'host',
          degraded: false,
          fallbackReason: null,
        },
      },
      ...extra,
    };
  }

  async function attestedWrite(ctx, secret, item, tag) {
    const requestId = unique(`att-${tag}`);
    const nonce = `n_${sha256Hex(unique(`nonce-${tag}`)).slice(0, 16)}`;
    const timestamp = Date.now();
    const batchId = 'b1_batch';
    const actor = { type: 'agent', agentId: 'opencode' };
    const payload = { actor, batchId, requestId, items: [item] };
    const rawBody = JSON.stringify(payload);
    const binding = provenanceAuthority.buildAttestationCanonicalBinding({
      keySlot: 'current',
      timestamp,
      nonce,
      route: '/write',
      serverDerivedActor: 'agent:opencode',
      requestId,
      idempotencyKeyHeader: requestId,
      batchId,
      rawBody,
      payload,
    });
    const hmac = provenanceAuthority.hmacSha256Hex(secret, provenanceAuthority.canonicalJsonV1(binding));
    return ctx.post('/write', payload, {
      'x-mebular-internal-provenance': 'b1',
      'x-mebular-provenance-attestation': `v2.current.${timestamp}.${nonce}.${hmac}`,
      'idempotency-key': requestId,
    });
  }

  async function waitSecret(home) {
    const secretPath = join(home, 'memory-runtime', provenanceAuthority.PROVENANCE_ATTESTATION_SECRET_FILE);
    let secret = null;
    for (let i = 0; i < 40 && !secret; i += 1) {
      if (fs.existsSync(secretPath)) {
        const raw = fs.readFileSync(secretPath, 'utf8').trim();
        if (raw.length >= 64) secret = Buffer.from(raw, 'hex');
      }
      if (!secret) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return secret;
  }

  it('attested B1 /write 带 supersedes 不可绕过窄墓碑/IN 409；已删 supersedes 目标校验；非 attested 不存在 supersedes 返回 409', async () => {
    const ctx = await startCapability({ b1ReleaseGate: true });
    const secret = await waitSecret(ctx.home);
    expect(secret).toBeTruthy();

    const ci = unique('ci-att-narrow');
    const seed = await attestedWrite(ctx, secret, b1Item(ci, 'user', 'seed'), 'seed');
    expect(seed.status).toBe(200);
    expect(seed.body.data.created).toBe(1);
    const victim = (await ctx.app.graph.listNodes()).find((n) => n.metadata?.clientItemId === ci && n.deletedAt === undefined);
    expect(victim).toBeTruthy();
    const deleted = await ctx.post('/delete', {
      actor: actorUser, ids: [victim.id], reason: 'user_requested',
    }, { 'idempotency-key': unique('att-del') });
    expect(deleted.status).toBe(200);
    const liveCount = async (targetCi) => (await ctx.app.graph.listNodes())
      .filter((n) => n.metadata?.clientItemId === targetCi && n.deletedAt === undefined).length;
    expect(await liveCount(ci)).toBe(0);

    const baseline = await attestedWrite(ctx, secret, b1Item(ci, 'user', 'baseline'), 'base');
    expect(baseline.status).toBe(409);
    expect(baseline.body.error.code).toBe('deleted_tombstone_prevents_resurrection');

    const epochBefore = await ctx.app.storage.getCommittedWriteEpoch();
    const eventsBefore = (await ctx.app.storage.listEvents()).length;
    const attack = await attestedWrite(ctx, secret, b1Item(ci, 'user', 'attack', { supersedes: ['no-such-node-aaa'] }), 'atk');
    expect(attack.status).toBe(409);
    expect(attack.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    expect(attack.body.data ?? null).toBeNull();
    expect(await liveCount(ci)).toBe(0);
    expect(await ctx.app.storage.getCommittedWriteEpoch()).toBe(epochBefore);
    expect((await ctx.app.storage.listEvents()).length).toBe(eventsBefore);

    const freshCi = unique('ci-att-fresh');
    const freshAttested = await attestedWrite(ctx, secret, b1Item(freshCi, 'user', 'fresh', { supersedes: [victim.id] }), 'fresh');
    expect(freshAttested.status).toBe(409);
    expect(freshAttested.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    expect(await liveCount(freshCi)).toBe(0);

    const nonAttested = await ctx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('nonatt-obj'), { clientItemId: ci, domain: 'user', supersedes: ['no-such-node-aaa'] })],
    }, { 'idempotency-key': unique('nonatt-key'), 'x-mebular-idempotency-scope': '2' });
    expect(nonAttested.status).toBe(409);
    expect(nonAttested.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    expect(await liveCount(ci)).toBe(0);

    ctx.guard.ledger.saveGuardState(markNamespaceIncomplete(
      ctx.guard.ledger.loadGuardState ? ctx.guard.ledger.loadGuardState() : createEmptyGuardState(0),
      {
        domain: 'default',
        reasonCode: 'scope_evidence_lost',
        now: Date.now(),
        markedClock: { 'peer-in': 1 },
        unresolvedTombstoneIds: ['t-in-sup'],
        unresolvedScopeIds: ['sclost:default'],
      },
    ));
    ctx.guard.refreshIfFileChanged();
    const ciIn = unique('ci-att-in');
    const inBase = await attestedWrite(ctx, secret, b1Item(ciIn, 'default', 'inbase'), 'inbase');
    expect(inBase.status).toBe(409);
    expect(inBase.body.error.code).toBe('scope_guard_incomplete');
    const inAttack = await attestedWrite(ctx, secret, b1Item(unique('ci-att-in-atk'), 'default', 'inatk', { supersedes: ['no-such-node-in-xyz'] }), 'inatk');
    expect(inAttack.status).toBe(409);
    expect(inAttack.body.error.code).toBe('scope_guard_incomplete');
    expect(inAttack.body.data ?? null).toBeNull();
    expect(await liveCount(ciIn)).toBe(0);
  });

  it('真实 peer 签名 node_deleted + 真实接收 HTTP/磁盘账本：同/异目标 aborted 碰撞派生 committed；finish 失败先登记 external view 且恢复后重试 committed，同 CI 409', async () => {
    async function createPeerDeletedEvent(ci, opId) {
      const peerDir = await mkdtemp(join(tmpdir(), 'w2-peer-del-'));
      cleanups.push(() => rm(peerDir, { recursive: true, force: true }));
      const prevCloud = process.env.MEBULAR_CLOUD_ROOT;
      process.env.MEBULAR_CLOUD_ROOT = join(peerDir, 'cloud');
      const master = await new IdentityManager().generateUserMasterKey();
      const peer = new Mebular({
        storagePath: join(peerDir, 'store.jsonl'),
        deviceId: 'peer-device',
        encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master['privateKey'] },
        sync: { autoSync: false },
      });
      await peer.initialize();
      try {
        const coord = peer.storage.getCoordinator();
        let vid = null;
        await coord.withWriteLock(async (session) => {
          const node = await peer.graph.createNode('fact', {
            subject: 'v', predicate: 'p', object: 'o',
          }, [], {
            namespace: 'default',
            metadata: { clientItemId: ci, provenance: { source: 'runtime' } },
          }, session.permit);
          vid = node.id;
        }, { mode: 'default' });
        const built = buildDeletionOriginV1({ targetType: 'record', domain: 'default', clientItemId: ci })
          || { v: 1, targetType: 'record', domain: 'default' };
        await coord.withWriteLock(async (session) => {
          await peer.graph.deleteNode(vid, session.permit, {
            data: { deletionOriginV1: { ...built, operationId: opId } },
          });
        }, { mode: 'default' });
        const event = (await peer.storage.listEvents())
          .filter((e) => e.type === 'node_deleted' && e.data?.nodeId === vid).pop();
        expect(event).toBeTruthy();
        expect(event.signature).toBeTruthy();
        return { vid, event };
      } finally {
        await peer.shutdown().catch(() => undefined);
        process.env.MEBULAR_CLOUD_ROOT = prevCloud;
      }
    }

    async function applyEvent(ctx, event) {
      let result = null;
      let error = null;
      await ctx.app.storage.getCoordinator().withWriteLock(async (session) => {
        try {
          result = await distApplyRemoteEvent(ctx.app.storage, event, session.permit, {
            deletionGuard: ctx.guard,
            deletionGuardRequired: true,
            signatureVerified: true,
            trustedPeerDeviceId: 'peer-device',
          });
        } catch (caught) {
          error = caught;
        }
      }, { mode: 'default' });
      return { result, error };
    }

    for (const [label, sameTarget, reason] of [
      ['same-manual', true, 'manual_governance'],
      ['same-nonmanual', true, undefined],
      ['other-nonmanual', false, undefined],
    ]) {
      const ci = unique(`sync-ci-${label}`);
      const opId = `op-aborted-${label}-${Date.now()}`;
      const { vid, event } = await createPeerDeletedEvent(ci, opId);
      const ctx = await startCapability();
      const targetId = sameTarget ? vid : `other-node-${label}`;
      const targetCi = sameTarget ? ci : `other-ci-${label}`;
      const tid = tombstoneIdForTarget(opId, 'record', targetId);
      ctx.guard.ledger.appendIntent({
        operationId: opId,
        tombstoneId: tid,
        scope: 'record',
        targetType: 'record',
        domain: 'default',
        recordId: targetId,
        clientItemId: targetCi,
        requestedAt: 100,
        reason: 'user_requested',
        origin: { source: 'local' },
        targets: [{ targetType: 'record', targetId, origin: { domain: 'default', clientItemId: targetCi } }],
      });
      ctx.guard.ledger.appendAborted({
        operationId: opId,
        tombstoneId: tid,
        scope: 'record',
        domain: 'default',
        ...(reason ? { reason } : {}),
      });
      const first = await applyEvent(ctx, event);
      expect(first.error).toBeNull();
      expect(first.result?.status).toBe('applied');
      expect((await ctx.app.graph.getNode(vid))?.deletedAt).toBe(event.data.deletionTime);
      expect(Boolean(await ctx.app.storage.getEvent(event.id))).toBe(true);
      const rows = ctx.guard.ledger.rows;
      const committed = rows.filter((r) => r.event === 'committed' && r.recordId === vid);
      expect(committed).toHaveLength(1);
      expect(committed[0].operationId).not.toBe(opId);
      expect(rows.some((r) => r.event === 'committed' && r.operationId === opId)).toBe(false);
      expect(rows.some((r) => r.event === 'aborted' && r.operationId === opId)).toBe(true);
      const retry = await applyEvent(ctx, event);
      expect(retry.error).toBeNull();
      expect(['duplicate', 'applied']).toContain(retry.result?.status);
      expect(ctx.guard.ledger.rows.filter((r) => r.event === 'committed' && r.recordId === vid)).toHaveLength(1);
      const httpAfter = await ctx.post('/write', {
        actor: actorUser,
        items: [factItem(unique(`resurrect-${label}`), { clientItemId: ci, domain: 'default' })],
      }, { 'idempotency-key': unique(`resurrect-key-${label}`), 'x-mebular-idempotency-scope': '2' });
      expect(httpAfter.status).toBe(409);
      expect(httpAfter.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
      expect((await ctx.app.graph.listNodes()).filter((n) => n.metadata?.clientItemId === ci && n.deletedAt === undefined)).toHaveLength(0);
    }

    const ciFail = unique('sync-ci-finish-fail');
    const opFail = `op-finish-fail-${Date.now()}`;
    const { vid: failVid, event: failEvent } = await createPeerDeletedEvent(ciFail, opFail);
    const failCtx = await startCapability();
    const realAppend = failCtx.guard.ledger.appendCommitted;
    failCtx.guard.ledger.appendCommitted = () => { throw new Error('fsync failed'); };
    const failed = await applyEvent(failCtx, failEvent);
    expect(failed.error).toMatchObject({ code: 'deletion_ledger_unavailable' });
    expect((await failCtx.app.graph.getNode(failVid))?.deletedAt).toBe(failEvent.data.deletionTime);
    expect(Boolean(await failCtx.app.storage.getEvent(failEvent.id))).toBe(true);
    expect(failCtx.guard.ledger.rows.some((r) => r.event === 'committed' && r.recordId === failVid)).toBe(false);
    const httpWhileFailed = await failCtx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('resurrect-while-failed'), { clientItemId: ciFail, domain: 'default' })],
    }, { 'idempotency-key': unique('resurrect-while-failed-key'), 'x-mebular-idempotency-scope': '2' });
    expect(httpWhileFailed.status).toBe(409);
    expect(httpWhileFailed.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    failCtx.guard.ledger.appendCommitted = realAppend;
    const retried = await applyEvent(failCtx, failEvent);
    expect(retried.error).toBeNull();
    expect(['duplicate', 'applied']).toContain(retried.result?.status);
    expect(failCtx.guard.ledger.rows.some((r) => r.event === 'committed' && r.recordId === failVid)).toBe(true);
    const httpAfterRetry = await failCtx.post('/write', {
      actor: actorUser,
      items: [factItem(unique('resurrect-after-retry'), { clientItemId: ciFail, domain: 'default' })],
    }, { 'idempotency-key': unique('resurrect-after-retry-key'), 'x-mebular-idempotency-scope': '2' });
    expect(httpAfterRetry.status).toBe(409);
    expect(httpAfterRetry.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
  });
});

describe('G2 repair: old snapshot untraceable tombstone IN (HTTP) and corrupt ledger quarantine recovery', () => {
  function corruptChecksumLedger(dataDir) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const meta = encodeLedgerLine({
      event: 'meta', recordType: 'deletion', ledgerVersion: 1, schema: 2,
    }, 0, '0'.repeat(64));
    const bad = meta.line.replace(meta.checksum, '0'.repeat(64));
    const ledgerPath = join(dataDir, 'deletion-ledger.jsonl');
    fs.writeFileSync(ledgerPath, bad, { mode: 0o600 });
    return ledgerPath;
  }

  it('M4 旧快照不可追溯墓碑 IN：HTTP 列表 200 unavailable/incomplete_scope_guard、guard_check 200、本机 fresh 写 200、旧 replay 409', async () => {
    const ctx = await startCapability();
    const T0 = Date.now() - 1000;
    const oldTomb = {
      id: 'snap-http-old',
      type: 'fact',
      namespace: 'user',
      deletedAt: T0,
      vectorClock: { 'dev-old': 2 },
      metadata: {
        clientItemId: 'ci-snap-http-old',
        idempotency: { clientItemId: 'ci-snap-http-old' },
      },
      content: { subject: 'user', predicate: 'p', object: 'old' },
    };
    const marked = await ctx.guard.recordSnapshotTombstones([oldTomb], ctx.app.storage, 'dev-old');
    expect(marked).toMatchObject({ marked: 1 });
    const state = ctx.guard.ledger.loadGuardState();
    expect(state.incompleteNamespaces.user).toMatchObject({
      domain: 'user',
      since: T0,
      markedClock: { 'dev-old': 2 },
      unresolvedTombstoneIds: ['snap-http-old'],
      unresolvedScopeIds: [],
      reasonCodes: ['snapshot_untraceable_tombstone'],
    });
    expect(state.scopeGuardWatermark).toEqual({});
    const list = await ctx.post('/deletions/query', { limit: 10 });
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ status: 'unavailable', ledgerState: 'incomplete_scope_guard' });
    const check = await ctx.post('/deletions/query', { items: [{ domain: 'user', clientItemId: 'x' }] });
    expect(check.status).toBe(200);
    expect(check.body).toMatchObject({ status: 'ok', mode: 'guard_check', ledgerState: 'incomplete_scope_guard' });
    const fresh = await ctx.post('/write', {
      actor: actorUser,
      requestId: unique('req-snap-fresh'),
      items: [factItem(unique('snap-fresh'), { domain: 'user' })],
    }, { 'x-mebular-idempotency-scope': '2' });
    expect(fresh.status).toBe(200);
    expect(fresh.body.data.created).toBe(1);
    const oldReplay = await ctx.post('/write', {
      actor: actorUser,
      requestId: unique('req-snap-old-replay'),
      items: [factItem(unique('snap-old-replay'), { domain: 'user', clientItemId: 'ci-snap-http-old' })],
    }, {
      'x-mebular-outbox-replay': '1',
      'x-mebular-origin-created-at': String(T0),
      'x-mebular-origin-explicit': '0',
      'x-mebular-idempotency-scope': '2',
    });
    expect(oldReplay.status).toBe(409);
    expect(oldReplay.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    expect(ctx.guard.ledger.loadGuardState().scopeGuardWatermark).toEqual({});
  });

  it('M7b 坏 checksum ledger 启动 prepare：0600 quarantine + 双源重建 healthy/409；双源不可验/重建失败保持 U 且不改图/事件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'w2-m7b-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    process.env.MEBULAR_CLOUD_ROOT = join(dir, 'cloud');
    const master = await new IdentityManager().generateUserMasterKey();
    const app = new Mebular({
      storagePath: join(dir, 'store.jsonl'),
      deviceId: 'device-m7b',
      encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
      sync: { autoSync: false },
    });
    await app.initialize();
    let created;
    await app.storage.getCoordinator().withWriteLock(async (session) => {
      created = await app.graph.createNode('fact', { subject: 'pre', predicate: 'p', object: 'm7b-target' }, [], {
        namespace: 'user',
        metadata: { provenance: { source: 'runtime' }, clientItemId: 'ci-m7b' },
      }, session.permit);
      await app.graph.deleteNode(created.id, session.permit);
    }, { mode: 'default' });
    await app.shutdown();
    const storePath = join(dir, 'store.jsonl');
    const beforeStore = fs.readFileSync(storePath);
    const dataDir = join(dir, 'memory-runtime');
    const ledgerPath = corruptChecksumLedger(dataDir);
    const guard = getSharedDeletionGuardForDataDir(dir);
    await guard.prepare();
    const quarPath = `${ledgerPath}.corrupt-quarantine`;
    expect(fs.existsSync(quarPath)).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(quarPath).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(ledgerPath)).toBe(true);
    expect(guard.ledger.available).toBe(true);
    expect(guard.ledger.currentLedgerState()).toBe('healthy');
    expect(guard.ledger.rows.some((r) => r.event === 'committed' && r.recordId === created.id)).toBe(true);
    expect(guard.queryDeletion({ limit: 10 })).toMatchObject({
      httpStatus: 200, status: 'ok', mode: 'list', ledgerState: 'healthy',
    });
    expect(guard.evaluateDeletion({ domain: 'user', clientItemId: 'ci-m7b', recordId: created.id }, {})).toMatchObject({
      action: 'block',
      code: 'deleted_tombstone_prevents_resurrection',
    });
    expect(fs.readFileSync(storePath).equals(beforeStore)).toBe(true);

    const dir2 = await mkdtemp(join(tmpdir(), 'w2-m7b-neg-'));
    cleanups.push(() => rm(dir2, { recursive: true, force: true }));
    const dataDir2 = join(dir2, 'memory-runtime');
    const ledgerPath2 = corruptChecksumLedger(dataDir2);
    const guard2 = getSharedDeletionGuardForDataDir(dir2);
    guard2.attachStorage({
      listNodes: async () => { throw new Error('nodes down'); },
      listEvents: async () => [],
      getCoordinator: () => null,
    });
    await guard2.prepare();
    expect(guard2.ledger.available).toBe(false);
    expect(guard2.ledger.currentLedgerState()).toBe('unavailable');
    expect(guard2.evaluateDeletion({ domain: 'user', clientItemId: 'ci-m7b' }, {})).toMatchObject({
      action: 'unavailable', code: 'deletion_ledger_unavailable',
    });
    expect(fs.existsSync(`${ledgerPath2}.corrupt-quarantine`)).toBe(false);
    expect(fs.existsSync(ledgerPath2)).toBe(true);

    const dir3 = await mkdtemp(join(tmpdir(), 'w2-m7b-fail-'));
    cleanups.push(() => rm(dir3, { recursive: true, force: true }));
    const dataDir3 = join(dir3, 'memory-runtime');
    const ledgerPath3 = corruptChecksumLedger(dataDir3);
    let storageWrites = 0;
    const guard3 = getSharedDeletionGuardForDataDir(dir3);
    guard3.attachStorage({
      listNodes: async () => [{ id: 'bad-node', type: 'fact', namespace: 'bad namespace!', deletedAt: 500 }],
      listEvents: async () => [],
      getCoordinator: () => ({ onCommittedLocalEvents: () => () => {} }),
      putNode: async () => { storageWrites += 1; },
      putEvent: async () => { storageWrites += 1; },
    });
    await guard3.prepare();
    expect(guard3.ledger.available).toBe(false);
    expect(guard3.ledger.currentLedgerState()).toBe('unavailable');
    expect(fs.existsSync(`${ledgerPath3}.corrupt-quarantine`)).toBe(true);
    expect(storageWrites).toBe(0);
  });

  it('M7b 双源缺失/畸形/缺方法：quarantine 之前 fail-closed U，不 quarantine、保留原坏 ledger、query U 且 evaluateDeletion 不 allow', async () => {
    const expectUnavailableWithoutQuarantine = (guard, ledgerPath, beforeBytes) => {
      expect(guard.ledger.available).toBe(false);
      expect(guard.ledger.currentLedgerState()).toBe('unavailable');
      expect(guard.ledger.rows.some((r) => r.event === 'committed')).toBe(false);
      expect(guard.queryDeletion({ limit: 10 })).toMatchObject({
        status: 'unavailable',
        mode: 'list',
        ledgerState: 'unavailable',
        code: 'deletion_ledger_unavailable',
        matches: [],
      });
      expect(guard.queryDeletion({ items: [{ domain: 'user', clientItemId: 'ci-m7b-missing' }] })).toMatchObject({
        httpStatus: 503,
        status: 'unavailable',
        mode: 'guard_check',
        ledgerState: 'unavailable',
        code: 'deletion_ledger_unavailable',
        decisions: [],
      });
      expect(guard.evaluateDeletion({ domain: 'user', clientItemId: 'ci-m7b-missing', recordId: 'victim' }, {})).toMatchObject({
        action: 'unavailable',
        code: 'deletion_ledger_unavailable',
        httpStatus: 503,
        state: 'unavailable',
      });
      expect(fs.existsSync(`${ledgerPath}.corrupt-quarantine`)).toBe(false);
      expect(fs.existsSync(ledgerPath)).toBe(true);
      expect(fs.readFileSync(ledgerPath).equals(beforeBytes)).toBe(true);
    };

    // 1) local corrupt ledger with no store.jsonl/store.json (parsed.missing)
    const dirMissing = await mkdtemp(join(tmpdir(), 'w2-m7b-missing-'));
    cleanups.push(() => rm(dirMissing, { recursive: true, force: true }));
    const ledgerPathMissing = corruptChecksumLedger(join(dirMissing, 'memory-runtime'));
    const beforeMissing = fs.readFileSync(ledgerPathMissing);
    const guardMissing = getSharedDeletionGuardForDataDir(dirMissing);
    await guardMissing.prepare();
    expectUnavailableWithoutQuarantine(guardMissing, ledgerPathMissing, beforeMissing);
    expect(fs.existsSync(join(dirMissing, 'store.jsonl'))).toBe(false);
    expect(fs.existsSync(join(dirMissing, 'store.json'))).toBe(false);

    // 2) storageRef listNodes/listEvents returning null or non-array
    for (const [label, nodesResult, eventsResult] of [
      ['null', null, null],
      ['nonarray', {}, []],
    ]) {
      const dirBad = await mkdtemp(join(tmpdir(), `w2-m7b-${label}-`));
      cleanups.push(() => rm(dirBad, { recursive: true, force: true }));
      const ledgerPathBad = corruptChecksumLedger(join(dirBad, 'memory-runtime'));
      const beforeBad = fs.readFileSync(ledgerPathBad);
      let storageWrites = 0;
      const guardBad = getSharedDeletionGuardForDataDir(dirBad);
      guardBad.attachStorage({
        listNodes: async () => nodesResult,
        listEvents: async () => eventsResult,
        getCoordinator: () => ({ onCommittedLocalEvents: () => () => {} }),
        putNode: async () => { storageWrites += 1; },
        putEvent: async () => { storageWrites += 1; },
      });
      await guardBad.prepare();
      expectUnavailableWithoutQuarantine(guardBad, ledgerPathBad, beforeBad);
      expect(storageWrites).toBe(0);
    }

    // 3) attachStorage({}) missing listNodes/listEvents methods
    const dirNoMethods = await mkdtemp(join(tmpdir(), 'w2-m7b-nomethods-'));
    cleanups.push(() => rm(dirNoMethods, { recursive: true, force: true }));
    const ledgerPathNoMethods = corruptChecksumLedger(join(dirNoMethods, 'memory-runtime'));
    const beforeNoMethods = fs.readFileSync(ledgerPathNoMethods);
    const guardNoMethods = getSharedDeletionGuardForDataDir(dirNoMethods);
    guardNoMethods.attachStorage({});
    await guardNoMethods.prepare();
    expectUnavailableWithoutQuarantine(guardNoMethods, ledgerPathNoMethods, beforeNoMethods);
  });
});
