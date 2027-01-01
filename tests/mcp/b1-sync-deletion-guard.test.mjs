// S1 sync deletion guard: apply.ts WeakMap/WeakSet registry, three-branch applyRemoteEvent,
// collectSyncNodeOrigin/buildSyncOriginAndNodeFromEvent/buildSyncEventGuardProof, SyncManager
// applyOffer transient isolation + applySnapshot guard, and cross-file static wiring gate.
import { describe, it, expect, jest } from '@jest/globals';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as applyMod from '../../src/sync/apply.js';
import * as mjsHost from '../../packages/mcp/src/deletion-origin-v2.mjs';
import { MemoryStorage } from '../../src/storage/MemoryStorage.js';
import { EventLog } from '../../src/eventlog/EventLog.js';
import { SyncManager } from '../../src/sync/syncmgr/SyncManager.js';
import { GraphStore } from '../../src/core/GraphStore.js';
import { EmptySubscriptionPolicy } from '../../src/sync/namespacePolicy.js';
import { getSharedDeletionGuardForDataDir } from '../../packages/mcp/src/capability-ledgers.mjs';
import {
  createEmptyGuardState,
  markNamespaceIncomplete,
} from '../../packages/mcp/src/deletion-ledger.mjs';

let eventSeq = 0;

function makeNode(id, overrides = {}) {
  return {
    id,
    type: 'fact',
    content: { subject: 's', predicate: 'p', object: `o-${id}` },
    labels: [],
    createdBy: 'device-peer',
    signature: '',
    createdAt: 1000,
    updatedAt: 1000,
    validFrom: 1000,
    validTo: 9999999999999,
    tags: [],
    namespace: 'default',
    ...overrides,
  };
}

function makeEvent(type, data, author = 'device-peer', clock = { 'device-peer': 1 }, namespace = 'default') {
  eventSeq += 1;
  return {
    id: `evt-${eventSeq}`,
    type,
    timestamp: 1000 + eventSeq,
    vectorClock: clock,
    data,
    author,
    namespace,
    signature: '',
  };
}

async function applyWithPermit(storage, event, options = {}) {
  return storage.getCoordinator().withWriteLock(
    (session) => applyMod.applyRemoteEvent(storage, event, session.permit, options),
    { mode: 'default' },
  );
}

function makeFakeGuard(overrides = {}) {
  const calls = [];
  const guard = {
    calls,
    refreshIfFileChanged: jest.fn(() => { calls.push('refresh'); }),
    evaluateDeletion: jest.fn((origin, ctx) => {
      calls.push('evaluate');
      if (typeof overrides.evaluateDeletion === 'function') return overrides.evaluateDeletion(origin, ctx);
      return { action: 'allow', code: 'allow', state: 'none', ledgerState: 'healthy' };
    }),
    beginSyncNodeDeleted: jest.fn((event, ctx) => {
      calls.push('begin');
      if (typeof overrides.beginSyncNodeDeleted === 'function') return overrides.beginSyncNodeDeleted(event, ctx);
    }),
    finishSyncNodeDeleted: jest.fn((event, ctx) => {
      calls.push('finish');
      if (typeof overrides.finishSyncNodeDeleted === 'function') return overrides.finishSyncNodeDeleted(event, ctx);
    }),
    recordSnapshotTombstones: jest.fn(async (nodes, storage, peer) => {
      calls.push('snapshot');
      if (typeof overrides.recordSnapshotTombstones === 'function') return overrides.recordSnapshotTombstones(nodes, storage, peer);
    }),
  };
  return guard;
}

describe('S1 apply.ts registry + three-branch applyRemoteEvent', () => {
  it('bind/require/get/is WeakMap/WeakSet semantics; invalid handle/storage rejected', () => {
    const storage = new MemoryStorage();
    expect(applyMod.getBoundDeletionGuard(storage)).toBeUndefined();
    expect(applyMod.isDeletionGuardRequired(storage)).toBe(false);
    expect(applyMod.getBoundDeletionGuard(null)).toBeUndefined();
    expect(applyMod.isDeletionGuardRequired(null)).toBe(false);
    expect(() => applyMod.bindDeletionGuard(storage, null)).toThrow(/invalid deletion guard handle/);
    expect(() => applyMod.bindDeletionGuard(storage, {})).toThrow(/invalid deletion guard handle/);
    expect(() => applyMod.bindDeletionGuard(null, makeFakeGuard())).toThrow(/invalid deletion guard storage/);

    const guard = makeFakeGuard();
    applyMod.bindDeletionGuard(storage, guard);
    expect(applyMod.getBoundDeletionGuard(storage)).toBe(guard);
    expect(applyMod.isDeletionGuardRequired(storage)).toBe(true);

    const storage2 = new MemoryStorage();
    applyMod.requireDeletionGuard(storage2);
    expect(applyMod.isDeletionGuardRequired(storage2)).toBe(true);
    expect(applyMod.getBoundDeletionGuard(storage2)).toBeUndefined();
    applyMod.requireDeletionGuard(null);
  });

  it('!g && !req 基线路径零差异；!g && req fail-closed 抛 SyncError deletion_ledger_unavailable', async () => {
    const storage = new MemoryStorage();
    const node = makeNode('n-baseline');
    const event = makeEvent('node_created', { node });
    const applied = await applyWithPermit(storage, event);
    expect(applied.status).toBe('applied');
    expect((await storage.getNode('n-baseline'))?.id).toBe('n-baseline');

    const storageReq = new MemoryStorage();
    applyMod.requireDeletionGuard(storageReq);
    await expect(applyWithPermit(storageReq, event)).rejects.toMatchObject({
      code: 'deletion_ledger_unavailable',
      name: 'SyncError',
    });
    expect(await storageReq.getNode('n-baseline')).toBeNull();

    const storageOptReq = new MemoryStorage();
    await expect(applyWithPermit(storageOptReq, event, { deletionGuardRequired: true })).rejects.toMatchObject({
      code: 'deletion_ledger_unavailable',
    });
  });

  it('g 存在：node_created allow 走后应用；固定 13 键 proof 传入 guard 且 signatureVerified 反映真实标志', async () => {
    const storage = new MemoryStorage();
    const guard = makeFakeGuard();
    applyMod.bindDeletionGuard(storage, guard);
    const node = makeNode('n-created', {
      metadata: { clientItemId: 'ci-created', provenance: { evidenceVersion: 1, at: 900, evidence: [{ at: 800 }] } },
    });
    const event = makeEvent('node_created', { node }, 'device-peer', { 'device-peer': 1 });
    const applied = await applyWithPermit(storage, event, { signatureVerified: true });
    expect(applied.status).toBe('applied');
    expect((await storage.getNode('n-created'))?.id).toBe('n-created');
    expect(guard.evaluateDeletion).toHaveBeenCalledTimes(1);
    const [origin, ctx] = guard.evaluateDeletion.mock.calls[0];
    expect(origin.recordId).toBe('n-created');
    expect(origin.clientItemId).toBe('ci-created');
    expect(ctx.mode).toBe('sync_event');
    expect(Object.keys(ctx.proof)).toEqual([
      'mode', 'signatureVerified', 'eventAlreadyHeld', 'eventAuthor', 'eventVectorClock', 'eventKind',
      'targetExistedLocally', 'clientItemSeenBefore', 'targetLocalDeleted', 'causalNewerThanLocal',
      'clientItemMatchesLocalLive', 'isDetail', 'allParentsLive',
    ]);
    expect(ctx.proof.mode).toBe('sync_event');
    expect(ctx.proof.signatureVerified).toBe(true);
    expect(ctx.proof.eventAlreadyHeld).toBe(false);
    expect(ctx.proof.targetExistedLocally).toBe(false);
    expect(ctx.proof.clientItemSeenBefore).toBe(false);
    expect(ctx.proof.isDetail).toBe(false);
    expect(ctx.proof.allParentsLive).toBe(true);
    expect(ctx.proof.eventAuthor).toBe('device-peer');
    expect(ctx.proof.eventKind).toBe('node_created');
    expect(guard.calls).toContain('refresh');
  });

  it('node_updated allow 计算本地 live 事实；已存在本地目标与 CI 匹配走应用/冲突分支', async () => {
    const storage = new MemoryStorage();
    const guard = makeFakeGuard();
    applyMod.bindDeletionGuard(storage, guard);
    const base = makeNode('n-upd', {
      metadata: { clientItemId: 'ci-upd' },
      vectorClock: { 'device-peer': 1, local: 1 },
    });
    await storage.getCoordinator().withWriteLock(
      (session) => storage.putNode(base, session.permit),
      { mode: 'default' },
    );
    const updated = makeNode('n-upd', {
      content: { subject: 's', predicate: 'p', object: 'new-object' },
      updatedAt: 2000,
      metadata: { clientItemId: 'ci-upd' },
    });
    const event = makeEvent('node_updated', { nodeId: 'n-upd', newVersion: updated }, 'device-peer', { 'device-peer': 2, local: 1 });
    const result = await applyWithPermit(storage, event, { signatureVerified: true });
    expect(result.status).toBe('applied');
    const [, ctx] = guard.evaluateDeletion.mock.calls[0];
    expect(ctx.proof.targetExistedLocally).toBe(true);
    expect(ctx.proof.targetLocalDeleted).toBe(false);
    expect(ctx.proof.causalNewerThanLocal).toBe(true);
    expect(ctx.proof.clientItemMatchesLocalLive).toBe(true);
    expect(ctx.proof.clientItemSeenBefore).toBe(true);
  });

  it('guard block scope_guard_incomplete / committed 走 stale+exactEvents+SyncConflict ack；不 puts 图', async () => {
    for (const decision of [
      { action: 'block', code: 'scope_guard_incomplete', state: 'incomplete_unproven', matchedClass: 'incomplete' },
      { action: 'block', code: 'deleted_tombstone_prevents_resurrection', state: 'committed', matchedClass: 'narrow' },
    ]) {
      const storage = new MemoryStorage();
      const guard = makeFakeGuard({ evaluateDeletion: () => decision });
      applyMod.bindDeletionGuard(storage, guard);
      const event = makeEvent('node_created', { node: makeNode(`n-block-${decision.code}`) });
      const result = await applyWithPermit(storage, event, { signatureVerified: true });
      expect(result.status).toBe('stale');
      expect(result.conflict).toMatchObject({
        eventType: 'node_created',
        nodeId: `n-block-${decision.code}`,
        remoteEvent: event,
        resolution: 'auto',
      });
      expect(await storage.getNode(`n-block-${decision.code}`)).toBeNull();
      expect(await storage.getEvent(event.id)).not.toBeNull();
    }

    // node_updated blocked branch also commits exactEvents only
    const storage2 = new MemoryStorage();
    const guard2 = makeFakeGuard({
      evaluateDeletion: () => ({ action: 'block', code: 'deleted_tombstone_prevents_resurrection', state: 'committed', matchedClass: 'narrow' }),
    });
    applyMod.bindDeletionGuard(storage2, guard2);
    const updatedEvent = makeEvent('node_updated', { nodeId: 'n-upd-block', newVersion: makeNode('n-upd-block') }, 'device-peer', { 'device-peer': 2 });
    const blockedUpdate = await applyWithPermit(storage2, updatedEvent, { signatureVerified: true });
    expect(blockedUpdate.status).toBe('stale');
    expect(blockedUpdate.conflict?.nodeId).toBe('n-upd-block');
    expect(await storage2.getEvent(updatedEvent.id)).not.toBeNull();
  });

  it('guard unavailable 抛 deletion_ledger_unavailable；pending 抛 deletion_intent_pending', async () => {
    const storage = new MemoryStorage();
    const unavailableGuard = makeFakeGuard({
      evaluateDeletion: () => ({ action: 'unavailable', code: 'deletion_ledger_unavailable', state: 'unavailable' }),
    });
    applyMod.bindDeletionGuard(storage, unavailableGuard);
    const event = makeEvent('node_created', { node: makeNode('n-unavail') });
    await expect(applyWithPermit(storage, event)).rejects.toMatchObject({ code: 'deletion_ledger_unavailable' });
    expect(await storage.getNode('n-unavail')).toBeNull();

    const storage2 = new MemoryStorage();
    const pendingGuard = makeFakeGuard({
      evaluateDeletion: () => ({ action: 'block', code: 'deleted_tombstone_prevents_resurrection', state: 'pending_intent' }),
    });
    applyMod.bindDeletionGuard(storage2, pendingGuard);
    await expect(applyWithPermit(storage2, event)).rejects.toMatchObject({ code: 'deletion_intent_pending' });
    expect(await storage2.getNode('n-unavail')).toBeNull();
  });

  it('detail 父引用缺失使 allParentsLive=false；getEvent/listNodes 异常 fail-closed 布尔', async () => {
    const storage = new MemoryStorage();
    const guard = makeFakeGuard();
    applyMod.bindDeletionGuard(storage, guard);
    const detail = makeNode('detail-parent-missing', {
      type: 'detail_record',
      content: { text: 'd', recordIds: ['missing-parent'] },
      metadata: { internalObject: { kind: 'detail_record', recordIds: ['missing-parent-2'] } },
    });
    const event = makeEvent('node_updated', { nodeId: 'detail-parent-missing', newVersion: detail }, 'device-peer', { 'device-peer': 2 });
    const result = await applyWithPermit(storage, event, { signatureVerified: true });
    expect(result.status).toBe('applied');
    const [, ctx] = guard.evaluateDeletion.mock.calls[0];
    expect(ctx.proof.isDetail).toBe(true);
    expect(ctx.proof.allParentsLive).toBe(false);

    class ThrowingEventStorage extends MemoryStorage {
      async getEvent() { throw new Error('getEvent down'); }
    }
    const storage2 = new ThrowingEventStorage();
    const guard2 = makeFakeGuard();
    applyMod.bindDeletionGuard(storage2, guard2);
    const created = makeEvent('node_created', { node: makeNode('n-event-error') }, 'device-peer', { 'device-peer': 1 });
    await expect(applyWithPermit(storage2, created, { signatureVerified: true })).resolves.toMatchObject({ status: 'applied' });
    expect(guard2.evaluateDeletion.mock.calls[0][1].proof.eventAlreadyHeld).toBe(true);

    class ThrowingListStorage extends MemoryStorage {
      async listNodes() { throw new Error('listNodes down'); }
    }
    const storage3 = new ThrowingListStorage();
    const guard3 = makeFakeGuard();
    applyMod.bindDeletionGuard(storage3, guard3);
    const ciEvent = makeEvent('node_created', { node: makeNode('n-list-error', { metadata: { clientItemId: 'ci-list' } }) }, 'device-peer', { 'device-peer': 1 });
    await expect(applyWithPermit(storage3, ciEvent, { signatureVerified: true })).resolves.toMatchObject({ status: 'applied' });
    expect(guard3.evaluateDeletion.mock.calls[0][1].proof.clientItemSeenBefore).toBe(true);
    expect(applyMod.isApplyableEventType('future_unknown')).toBe(false);
  });

  it('node_created guard 选项注入优先于绑定 WeakMap；缺失 raw node 走失败路径', async () => {
    const storage = new MemoryStorage();
    const bound = makeFakeGuard({ evaluateDeletion: () => ({ action: 'block', code: 'deleted_tombstone_prevents_resurrection', state: 'committed' }) });
    applyMod.bindDeletionGuard(storage, bound);
    const injected = makeFakeGuard();
    const event = makeEvent('node_created', { node: makeNode('n-injected') });
    const result = await applyWithPermit(storage, event, { deletionGuard: injected, signatureVerified: true });
    expect(result.status).toBe('applied');
    expect(injected.evaluateDeletion).toHaveBeenCalledTimes(1);
    expect(bound.evaluateDeletion).not.toHaveBeenCalled();

    const missingStorage = new MemoryStorage();
    const missingGuard = makeFakeGuard();
    applyMod.bindDeletionGuard(missingStorage, missingGuard);
    // node_created with missing data.node throws inside baseline sanitizer path after guard evaluation.
    const bad = makeEvent('node_created', {});
    await expect(applyWithPermit(missingStorage, bad)).rejects.toBeInstanceOf(Error);
  });

  it('node_deleted with guard: write-ahead begin→commit→finish, tombstone metadata evidenceEventIds mirror, stale/duplicate no ledger rows', async () => {
    const storage = new MemoryStorage();
    const guard = makeFakeGuard();
    applyMod.bindDeletionGuard(storage, guard);
    const local = makeNode('n-del-local', { vectorClock: { 'device-peer': 1 } });
    await storage.getCoordinator().withWriteLock((session) => storage.putNode(local, session.permit), { mode: 'default' });
    const deletionOriginV1 = { v: 1, targetType: 'record', domain: 'default', clientItemId: 'ci-del' };
    const deletionScopeV1 = { v: 1, scope: 'domain', scopeId: 'op-scope-del', domain: 'default', deletedAt: 2000 };
    const event = makeEvent('node_deleted', {
      nodeId: 'n-del-local',
      deletionTime: 2000,
      deletionOriginV1,
      deletionScopeV1,
    }, 'device-peer', { 'device-peer': 2 });
    const result = await applyWithPermit(storage, event, { signatureVerified: true });
    expect(result.status).toBe('applied');
    expect(guard.calls).toEqual(['begin', 'finish']);
    const tombstone = await storage.getNode('n-del-local');
    expect(tombstone?.deletedAt).toBe(2000);
    expect(tombstone?.metadata?.deletionOriginV1).toEqual({ ...deletionOriginV1, evidenceEventIds: [event.id] });
    expect(tombstone?.metadata?.deletionScopeV1).toEqual({ ...deletionScopeV1, evidenceEventIds: [event.id] });

    // local missing -> makeNodeTombstone with mirror
    const storage2 = new MemoryStorage();
    const guard2 = makeFakeGuard();
    applyMod.bindDeletionGuard(storage2, guard2);
    const missingEvent = makeEvent('node_deleted', {
      nodeId: 'n-del-missing',
      deletionTime: 2100,
      deletionOriginV1: { v: 1, targetType: 'record', domain: 'default', clientItemId: 'ci-missing' },
    }, 'device-peer', { 'device-peer': 3 });
    expect((await applyWithPermit(storage2, missingEvent)).status).toBe('applied');
    expect(guard2.calls).toEqual(['begin', 'finish']);
    const madeTombstone = await storage2.getNode('n-del-missing');
    expect(madeTombstone?.metadata?.deletionOriginV1).toEqual({
      v: 1, targetType: 'record', domain: 'default', clientItemId: 'ci-missing', evidenceEventIds: [missingEvent.id],
    });

    // stale/duplicate (cmp less/equal) must not call begin/finish
    const storage3 = new MemoryStorage();
    const guard3 = makeFakeGuard();
    applyMod.bindDeletionGuard(storage3, guard3);
    const newerLocal = makeNode('n-del-stale', { deletedAt: 1500, vectorClock: { 'device-peer': 5 } });
    await storage3.getCoordinator().withWriteLock((session) => storage3.putNode(newerLocal, session.permit), { mode: 'default' });
    const staleEvent = makeEvent('node_deleted', { nodeId: 'n-del-stale', deletionTime: 1200 }, 'device-peer', { 'device-peer': 1 });
    expect((await applyWithPermit(storage3, staleEvent)).status).toBe('stale');
    expect(guard3.calls).toEqual([]);
    const dupEvent = makeEvent('node_deleted', { nodeId: 'n-del-stale', deletionTime: 1500 }, 'device-peer', { 'device-peer': 5 });
    expect((await applyWithPermit(storage3, dupEvent)).status).toBe('duplicate');
    // cmp==='equal' retry path must still ensure the ledger committed row via begin→finish.
    expect(guard3.calls).toEqual(['begin', 'finish']);

    // guard without optional begin/finish still applies baseline delete
    const storage4 = new MemoryStorage();
    const minimalGuard = { evaluateDeletion: () => ({ action: 'allow' }) };
    applyMod.bindDeletionGuard(storage4, minimalGuard);
    const bareEvent = makeEvent('node_deleted', { nodeId: 'n-del-min', deletionTime: 3000 }, 'device-peer', { 'device-peer': 1 });
    expect((await applyWithPermit(storage4, bareEvent)).status).toBe('applied');
    expect((await storage4.getNode('n-del-min'))?.deletedAt).toBe(3000);
  });

  it('GraphStore.deleteNode(id, opts?) 兼容扩展：deletedAt/data/metadata 合并，旧调用签名不变', async () => {
    const storage = new MemoryStorage();
    const eventLog = new EventLog(storage, 'device-local');
    const store = new GraphStore({ storage, author: 'device-local', eventLog });
    const created = await storage.getCoordinator().withWriteLock(
      (session) => store.createNode('fact', { subject: 's', predicate: 'p', object: 'o' }, undefined, { namespace: 'default' }, session.permit),
      { mode: 'default' },
    );
    const ok = await storage.getCoordinator().withWriteLock(
      (session) => store.deleteNode(created.id, session.permit, {
        deletedAt: 4242,
        data: { deletionOriginV1: { v: 1, targetType: 'record', domain: 'default' } },
        metadata: { deletedReason: 'user_requested' },
      }),
      { mode: 'default' },
    );
    expect(ok).toBe(true);
    const tomb = await storage.getNode(created.id);
    expect(tomb.deletedAt).toBe(4242);
    expect(tomb.metadata.deletedReason).toBe('user_requested');
    const events = await storage.listEvents();
    const deletedEvent = events.find((ev) => ev.type === 'node_deleted' && ev.data.nodeId === created.id);
    expect(deletedEvent.data.deletionTime).toBe(4242);
    expect(deletedEvent.data.deletionOriginV1).toEqual({ v: 1, targetType: 'record', domain: 'default' });

    // GraphMutationBatch.deleteNode(id, opts?) extension
    const created2 = await storage.getCoordinator().withWriteLock(
      (session) => store.createNode('fact', { subject: 's', predicate: 'p', object: 'o2' }, undefined, { namespace: 'default' }, session.permit),
      { mode: 'default' },
    );
    await storage.getCoordinator().withWriteLock(async (session) => {
      const batch = store.createMutationBatch();
      await batch.deleteNode(created2.id, { deletedAt: 5252, data: { deletionScopeV1: { v: 1, scope: 'domain', scopeId: 'op1', domain: 'default' } } });
      await batch.commit(session.permit);
    }, { mode: 'default' });
    const tomb2 = await storage.getNode(created2.id);
    expect(tomb2.deletedAt).toBe(5252);
  });

  it('detail 父 record 已删：sync_event/node_updated 与 snapshot live 均传 parentRecordDeleted=true 并走 stale/skip 冲突', async () => {
    const storage = new MemoryStorage();
    const guard = makeFakeGuard({
      evaluateDeletion: (origin, ctx) => (ctx.parentRecordDeleted === true
        ? { action: 'block', code: 'deleted_tombstone_prevents_resurrection', state: 'committed', matchedClass: 'parent' }
        : { action: 'allow', code: 'allow', state: 'none' }),
    });
    applyMod.bindDeletionGuard(storage, guard);
    const deadParent = makeNode('parent-dead', { deletedAt: 900, type: 'tombstone', content: {} });
    await storage.getCoordinator().withWriteLock((session) => storage.putNode(deadParent, session.permit), { mode: 'default' });
    const detail = makeNode('detail-child', {
      type: 'detail_record',
      content: { text: 'child', recordIds: ['parent-dead'] },
      metadata: { internalObject: { kind: 'detail_record', recordIds: ['parent-dead'] } },
    });
    const event = makeEvent('node_updated', { nodeId: 'detail-child', newVersion: detail }, 'device-peer', { 'device-peer': 2 });
    const result = await applyWithPermit(storage, event, { signatureVerified: true });
    expect(result.status).toBe('stale');
    expect(result.conflict).toMatchObject({ eventType: 'node_updated', nodeId: 'detail-child' });
    expect(await storage.getNode('detail-child')).toBeNull();
    expect(guard.evaluateDeletion.mock.calls[0][1].parentRecordDeleted).toBe(true);

    // snapshot live detail with deleted parent -> skip conflict, not put
    const storage2 = new MemoryStorage();
    const guard2 = makeFakeGuard({
      evaluateDeletion: (origin, ctx) => (ctx.parentRecordDeleted === true
        ? { action: 'block', code: 'deleted_tombstone_prevents_resurrection', state: 'committed', matchedClass: 'parent' }
        : { action: 'allow', code: 'allow', state: 'none' }),
    });
    applyMod.bindDeletionGuard(storage2, guard2);
    const eventLog2 = new EventLog(storage2, 'device-local');
    const manager2 = new SyncManager({ eventLog: eventLog2, storage: storage2, deviceId: 'device-local', subscriptionPolicy: new EmptySubscriptionPolicy() });
    await storage2.getCoordinator().withWriteLock((session) => storage2.putNode(deadParent, session.permit), { mode: 'default' });
    const conflicts = [];
    manager2.on('conflict', (conflict) => conflicts.push(conflict));
    const applied = await manager2.applySnapshot({ nodes: [detail], edges: [], namespaceClocks: {} }, 'device-peer');
    expect(applied).toBe(0);
    expect(await storage2.getNode('detail-child')).toBeNull();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ eventType: 'snapshot_node', nodeId: 'detail-child' });
  });

  it('guard 存在时非节点事件（edge/tag/internal_object/unknown）保持基线分支', async () => {
    const storage = new MemoryStorage();
    const guard = makeFakeGuard();
    applyMod.bindDeletionGuard(storage, guard);
    const edge = {
      id: 'e1', type: 'edge', source: 'a', target: 'b', relation: 'rel', createdBy: 'device-peer', signature: '',
      createdAt: 1000, updatedAt: 1000, labels: [], validFrom: 1000, validTo: 9999999999999, namespace: 'default',
    };
    const edgeEvent = makeEvent('edge_created', { edge });
    expect((await applyWithPermit(storage, edgeEvent)).status).toBe('applied');
    const unknownEvent = makeEvent('future_unknown', { x: 1 });
    expect((await applyWithPermit(storage, unknownEvent)).status).toBe('stale');
    expect(guard.evaluateDeletion).not.toHaveBeenCalled();
  });
});

describe('S1 sync guard functions: collectSyncNodeOrigin / buildSyncOriginAndNodeFromEvent / buildSyncEventGuardProof', () => {
  it('collectSyncNodeOrigin 与 deletion-origin-v2.collectNodeOrigin 同输入字段级 deepStrictEqual', () => {
    const fixtures = [
      makeNode('n1'),
      makeNode('n2', {
        metadata: {
          clientItemId: 'ci-2',
          provenance: {
            extraction: { batchId: 'b-extract' },
            batchId: 'b-prov',
            requestId: 'q-prov',
            sourceChunkId: 's-1',
            threadId: 'th-prov',
            evidenceVersion: 1,
            evidence: [{ sourceChunkId: 's-2' }, { sourceChunkId: 's-3' }],
            spans: [{ sourceChunkId: 's-4' }],
            detailRef: { sourceChunkId: 's-5' },
          },
          idempotency: { requestId: 'q-idem', batchId: 'b-idem', clientItemId: 'ci-idem' },
          batchId: 'b-meta',
          requestId: 'q-meta',
          sourceChunkIds: ['s-6'],
        },
      }),
      makeNode('n3', {
        type: 'observation',
        content: { content: 'observed text', threadId: 'th-content' },
        metadata: { provenance: { threadId: 'th-prov' } },
      }),
      makeNode('n4', {
        type: 'detail_record',
        content: { text: 'detail text', recordIds: ['r2', 'r1'] },
        metadata: {
          internalObject: { kind: 'detail_record', recordIds: ['r3'], threadId: 'th-internal' },
          provenance: { sourceChunkId: 's-d' },
        },
      }),
      makeNode('n5', {
        metadata: {
          hashKind: 'chunk_text',
          contentHash: 'a'.repeat(64),
          clientItemId: '',
          idempotency: { clientItemId: 'ci-fallback' },
        },
      }),
      makeNode('n6', {
        content: { invalidNumber: 1.5 },
        metadata: { hashKind: 'chunk_text', contentHash: 'b'.repeat(64) },
        validFrom: 1234,
      }),
      makeNode('n7', {
        content: { invalidNumber: 1.5 },
        metadata: { hashKind: 'chunk_text', contentHash: 'bad-hash' },
        validFrom: 1234,
      }),
    ];
    for (const fixture of fixtures) {
      const mjs = mjsHost.collectNodeOrigin(fixture);
      const ts = applyMod.collectSyncNodeOrigin(fixture);
      assert.deepStrictEqual(ts, mjs, `collectSyncNodeOrigin mismatch for ${fixture.id}`);
    }
  });

  it('buildSyncOriginAndNodeFromEvent: 默认 author 信任消毒 + 显式 null 不信任；node_updated 目标键优先 data.nodeId；域回退', () => {
    const node = makeNode('n-created', {
      namespace: '',
      createdAt: 1200,
      metadata: {
        clientItemId: 'ci-created',
        provenance: {
          evidenceVersion: 1,
          at: 1100,
          evidence: [{ at: 1000 }],
          sourceChunkId: 's-created',
          spans: [{ id: 'span1' }],
          evidenceRefs: [{ id: 'ref1' }],
          provenanceAuthority: 'local-attested',
          batchId: 'b-created',
        },
      },
    });
    const event = makeEvent('node_created', {
      node,
      nodeId: 'decoy-node-id',
      clientItemId: 'decoy-ci',
      origin: { clientItemId: 'decoy-origin-ci' },
    }, 'device-trusted', { 'device-trusted': 1 }, 'fallback-domain');
    const { sanitizedNode, o } = applyMod.buildSyncOriginAndNodeFromEvent(event);
    expect(sanitizedNode.metadata.provenance.provenanceOrigin).toBe('remote');
    expect(o.recordId).toBe('n-created');
    expect(o.clientItemId).toBe('ci-created');
    expect(o.domain).toBe('fallback-domain');
    expect(o.createdAt).toBe(1000);
    expect(o.batchIds).toEqual(['b-created']);
    const { createdAt: _oCreatedAt, domain: _oDomain, ...oRest } = o;
    const { createdAt: _cCreatedAt, domain: _cDomain, ...collectRest } = mjsHost.collectNodeOrigin(sanitizedNode);
    assert.deepStrictEqual(oRest, collectRest);

    const untrusted = applyMod.buildSyncOriginAndNodeFromEvent(event, { trustedPeerDeviceId: null });
    expect(untrusted.sanitizedNode.metadata.provenance.provenanceOrigin).not.toBe('remote');
    expect(untrusted.sanitizedNode.metadata.provenance.provenanceAuthority).toBeUndefined();
    const { createdAt: _uCreatedAt, domain: _uDomain, ...uRest } = untrusted.o;
    const { createdAt: _ucCreatedAt, domain: _ucDomain, ...ucRest } = mjsHost.collectNodeOrigin(untrusted.sanitizedNode);
    assert.deepStrictEqual(uRest, ucRest);

    const detailNode = makeNode('new-version-id', {
      type: 'detail_record',
      content: { text: 'detail', recordIds: ['rec-1'] },
    });
    const updateEvent = makeEvent('node_updated', { nodeId: 'target-node-id', newVersion: detailNode }, 'device-peer', { 'device-peer': 2 });
    const updated = applyMod.buildSyncOriginAndNodeFromEvent(updateEvent);
    expect(updated.o.detailId).toBe('target-node-id');
    expect(updated.o.relatedRecordIds).toEqual(['rec-1']);

    const recordUpdate = applyMod.buildSyncOriginAndNodeFromEvent(makeEvent('node_updated', {
      nodeId: 'target-record-id',
      newVersion: makeNode('different-id'),
    }));
    expect(recordUpdate.o.recordId).toBe('target-record-id');

    const noTimes = makeNode('n-no-times', { createdAt: undefined, namespace: 'bad ns!', metadata: {} });
    const noTimesBuilt = applyMod.buildSyncOriginAndNodeFromEvent(makeEvent('node_created', { node: noTimes }, 'device-peer', { 'device-peer': 1 }, ''));
    expect(noTimesBuilt.o.createdAt).toBeUndefined();
    expect(noTimesBuilt.o.domain).toBeUndefined();

    const empty = applyMod.buildSyncOriginAndNodeFromEvent(makeEvent('node_created', {}));
    expect(empty.sanitizedNode).toBeUndefined();
    expect(empty.o).toEqual({});
    const irrelevant = applyMod.buildSyncOriginAndNodeFromEvent(makeEvent('edge_created', { edge: { id: 'e' } }));
    expect(irrelevant.o).toEqual({});
  });

  it('buildSyncEventGuardProof 恒 13 键、9 布尔严格 boolean、防伪造字段、向量钟拷贝、与 trustedFreshInIncomplete 联动', () => {
    const node = makeNode('n-proof', { metadata: { clientItemId: 'ci-proof' } });
    const event = makeEvent('node_created', { node }, 'author-A', { 'author-A': 2, peer: 1 });
    const o = applyMod.collectSyncNodeOrigin(node);
    const localFacts = {
      eventAlreadyHeld: false,
      targetExistedLocally: false,
      clientItemSeenBefore: false,
      targetLocalDeleted: false,
      causalNewerThanLocal: false,
      clientItemMatchesLocalLive: false,
      isDetail: false,
      allParentsLive: true,
      // spoofed extra fields must be ignored
      signatureVerified: false,
      mode: 'http',
    };
    const proof = applyMod.buildSyncEventGuardProof(localFacts, event, o, node, true);
    expect(Object.keys(proof)).toHaveLength(13);
    expect(Object.keys(proof)).toEqual([
      'mode', 'signatureVerified', 'eventAlreadyHeld', 'eventAuthor', 'eventVectorClock', 'eventKind',
      'targetExistedLocally', 'clientItemSeenBefore', 'targetLocalDeleted', 'causalNewerThanLocal',
      'clientItemMatchesLocalLive', 'isDetail', 'allParentsLive',
    ]);
    expect(proof.mode).toBe('sync_event');
    expect(proof.eventVectorClock).toEqual({ 'author-A': 2, peer: 1 });
    expect(proof.eventVectorClock).not.toBe(event.vectorClock);
    event.vectorClock['author-A'] = 99;
    expect(proof.eventVectorClock['author-A']).toBe(2);
    expect(proof.signatureVerified).toBe(true);
    for (const key of ['signatureVerified', 'eventAlreadyHeld', 'targetExistedLocally', 'clientItemSeenBefore',
      'targetLocalDeleted', 'causalNewerThanLocal', 'clientItemMatchesLocalLive', 'isDetail', 'allParentsLive']) {
      expect(typeof proof[key]).toBe('boolean');
    }

    const coerced = applyMod.buildSyncEventGuardProof(
      { targetExistedLocally: 'yes', isDetail: 1, allParentsLive: undefined },
      { author: 123, type: 456, vectorClock: null },
      undefined,
      undefined,
      false,
    );
    expect(coerced.eventAuthor).toBe('');
    expect(coerced.eventKind).toBe('');
    expect(coerced.signatureVerified).toBe(false);
    expect(coerced.targetExistedLocally).toBe(false);
    expect(coerced.isDetail).toBe(false);
    expect(coerced.allParentsLive).toBe(false);
    expect(typeof coerced.clientItemSeenBefore).toBe('boolean');

    const ns = {
      since: 100,
      markedClock: { 'author-A': 1 },
      unresolvedTombstoneIds: [],
      unresolvedScopeIds: ['sclost:x'],
      reasonCodes: ['scope_evidence_lost'],
    };
    const freshOrigin = { ...o, clientItemId: 'ci-proof', domain: 'default' };
    expect(mjsHost.trustedFreshInIncomplete(freshOrigin, ns, { mode: 'sync_event', proof })).toBe(true);
    const staleProof = applyMod.buildSyncEventGuardProof(localFacts, event, o, node, false);
    expect(mjsHost.trustedFreshInIncomplete(freshOrigin, ns, { mode: 'sync_event', proof: staleProof })).toBe(false);
    // Spoof flags inside origin data cannot flip proof booleans (proof built from localFacts bools).
    const spoofed = applyMod.buildSyncEventGuardProof(
      { ...localFacts, targetExistedLocally: true, clientItemSeenBefore: true },
      event,
      freshOrigin,
      node,
      true,
    );
    expect(mjsHost.trustedFreshInIncomplete(freshOrigin, ns, { mode: 'sync_event', proof: spoofed })).toBe(false);
  });
});

describe('S1 SyncManager applyOffer / applySnapshot guard branch', () => {
  async function makeManager() {
    const storage = new MemoryStorage();
    const eventLog = new EventLog(storage, 'device-local');
    const manager = new SyncManager({
      eventLog,
      storage,
      deviceId: 'device-local',
      subscriptionPolicy: new EmptySubscriptionPolicy(),
    });
    return { storage, eventLog, manager };
  }

  async function appendRemoteHeld(storage, eventLog, event) {
    await storage.getCoordinator().withWriteLock(
      (session) => eventLog.appendRemote(event, session.permit),
      { mode: 'default' },
    );
  }

  it('applyOffer guard branch: 瞬态 unavailable/pending 不 ack 延期且不队头阻塞后续事件', async () => {
    const { storage, eventLog, manager } = await makeManager();
    const blockedEvent = makeEvent('node_created', { node: makeNode('n-offer-blocked', { metadata: { clientItemId: 'ci-blocked' } }) }, 'device-peer', { 'device-peer': 1 });
    const freshEvent = makeEvent('node_created', { node: makeNode('n-offer-fresh', { metadata: { clientItemId: 'ci-fresh' } }) }, 'device-peer', { 'device-peer': 1 });
    await appendRemoteHeld(storage, eventLog, blockedEvent);
    await appendRemoteHeld(storage, eventLog, freshEvent);
    const guard = makeFakeGuard({
      evaluateDeletion: (origin) => {
        if (origin.clientItemId === 'ci-blocked') {
          return { action: 'unavailable', code: 'deletion_ledger_unavailable', state: 'unavailable' };
        }
        return { action: 'allow', code: 'allow', state: 'none' };
      },
    });
    applyMod.bindDeletionGuard(storage, guard);
    const peer = { deviceId: 'device-peer', publicKey: new Uint8Array(32) };
    const applied = await manager.applyOffer([blockedEvent, freshEvent], peer);
    expect(applied.ackedIds).toEqual([freshEvent.id]);
    expect(applied.duplicates).toBe(1);
    expect(applied.received).toBe(0);
    expect(applied.conflicts).toEqual([]);
  });

  it('applyOffer guard branch: committed 冲突对象入 conflicts 且 ack；pending 延期不 ack', async () => {
    const { storage, eventLog, manager } = await makeManager();
    const conflictEvent = makeEvent('node_created', { node: makeNode('n-offer-conflict', { metadata: { clientItemId: 'ci-conflict' } }) }, 'device-peer', { 'device-peer': 1 });
    const pendingEvent = makeEvent('node_updated', { nodeId: 'n-offer-pending', newVersion: makeNode('n-offer-pending', { metadata: { clientItemId: 'ci-pending' } }) }, 'device-peer', { 'device-peer': 2 });
    await appendRemoteHeld(storage, eventLog, conflictEvent);
    await appendRemoteHeld(storage, eventLog, pendingEvent);
    const guard = makeFakeGuard({
      evaluateDeletion: (origin) => {
        if (origin.clientItemId === 'ci-conflict') {
          return { action: 'block', code: 'deleted_tombstone_prevents_resurrection', state: 'committed', matchedClass: 'narrow' };
        }
        return { action: 'block', code: 'deleted_tombstone_prevents_resurrection', state: 'pending_intent' };
      },
    });
    applyMod.bindDeletionGuard(storage, guard);
    const conflictsEvents = [];
    manager.on('conflict', (conflict) => conflictsEvents.push(conflict));
    const peer = { deviceId: 'device-peer', publicKey: new Uint8Array(32) };
    const applied = await manager.applyOffer([conflictEvent, pendingEvent], peer);
    expect(applied.ackedIds).toEqual([conflictEvent.id]);
    expect(applied.conflicts).toHaveLength(1);
    expect(typeof applied.conflicts[0]).toBe('object');
    expect(applied.conflicts[0]).toMatchObject({ eventType: 'node_created', nodeId: 'n-offer-conflict' });
    expect(conflictsEvents).toHaveLength(1);
  });

  it('applyOffer 真实 guard：appendCommitted 失败延期不 ack，恢复后重试 ack；aborted 碰撞派生 op 并 ack', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'w2-sync-offer-real-'));
    try {
      const storage = new MemoryStorage();
      const eventLog = new EventLog(storage, 'device-local');
      const manager = new SyncManager({
        eventLog, storage, deviceId: 'device-local', subscriptionPolicy: new EmptySubscriptionPolicy(),
      });
      const guard = getSharedDeletionGuardForDataDir(dir);
      guard.attachStorage(storage);
      await guard.prepare();
      applyMod.bindDeletionGuard(storage, guard);
      const peer = { deviceId: 'device-peer', publicKey: new Uint8Array(32) };
      const local = makeNode('n-offer-real-del', {
        vectorClock: { 'device-peer': 1 },
        metadata: { clientItemId: 'ci-offer-real-del', provenance: { source: 'runtime' } },
      });
      await storage.getCoordinator().withWriteLock((session) => storage.putNode(local, session.permit), { mode: 'default' });
      const ev = makeEvent('node_deleted', {
        nodeId: 'n-offer-real-del', deletionTime: 4100,
        deletionOriginV1: { v: 1, targetType: 'record', domain: 'default', clientItemId: 'ci-offer-real-del', operationId: 'op-offer-real' },
      }, 'device-peer', { 'device-peer': 2 });
      await appendRemoteHeld(storage, eventLog, ev);
      const realAppend = guard.ledger.appendCommitted;
      guard.ledger.appendCommitted = () => { throw new Error('fsync failed'); };
      const first = await manager.applyOffer([ev], peer);
      expect(first.ackedIds).toEqual([]);
      expect(first.received).toBe(0);
      expect((await storage.getNode('n-offer-real-del'))?.deletedAt).toBe(4100);
      guard.ledger.appendCommitted = realAppend;
      const second = await manager.applyOffer([ev], peer);
      expect(second.ackedIds).toEqual([ev.id]);
      expect(guard.ledger.rows.some((r) => r.event === 'committed' && r.operationId === 'op-offer-real')).toBe(true);

      const local2 = makeNode('n-offer-real-aborted', {
        vectorClock: { 'device-peer': 1 },
        metadata: { clientItemId: 'ci-offer-real-aborted', provenance: { source: 'runtime' } },
      });
      await storage.getCoordinator().withWriteLock((session) => storage.putNode(local2, session.permit), { mode: 'default' });
      const opAborted = 'op-offer-real-aborted';
      const tid = mjsHost.tombstoneIdForTarget(opAborted, 'record', 'n-offer-real-aborted');
      guard.ledger.appendIntent({
        operationId: opAborted, tombstoneId: tid, scope: 'record', targetType: 'record', domain: 'default',
        recordId: 'n-offer-real-aborted', clientItemId: 'ci-offer-real-aborted', requestedAt: 100, reason: 'user_requested',
        origin: { source: 'local' }, targets: [],
      });
      guard.ledger.appendAborted({ operationId: opAborted, tombstoneId: tid, scope: 'record', domain: 'default' });
      const ev2 = makeEvent('node_deleted', {
        nodeId: 'n-offer-real-aborted', deletionTime: 4200,
        deletionOriginV1: { v: 1, targetType: 'record', domain: 'default', clientItemId: 'ci-offer-real-aborted', operationId: opAborted },
      }, 'device-peer', { 'device-peer': 2 });
      await appendRemoteHeld(storage, eventLog, ev2);
      const third = await manager.applyOffer([ev2], peer);
      expect(third.ackedIds).toEqual([ev2.id]);
      expect(guard.ledger.rows.some((r) => r.event === 'committed' && r.recordId === 'n-offer-real-aborted' && r.operationId !== opAborted)).toBe(true);
      expect(guard.ledger.rows.some((r) => r.event === 'committed' && r.operationId === opAborted)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('applyOffer !g && !req baseline branch unchanged (already held -> ack + duplicate)', async () => {
    const { storage, eventLog, manager } = await makeManager();
    const event = makeEvent('node_created', { node: makeNode('n-baseline-offer') });
    await appendRemoteHeld(storage, eventLog, event);
    const peer = { deviceId: 'device-peer', publicKey: new Uint8Array(32) };
    const applied = await manager.applyOffer([event], peer);
    expect(applied.ackedIds).toEqual([event.id]);
    expect(applied.duplicates).toBe(1);
  });

  it('applySnapshot guard branch: allow puts live node; block skips with conflict; unavailable/pending abort; tombstone baseline; recordSnapshotTombstones called', async () => {
    const snapshot = {
      nodes: [makeNode('n-snap-live', { metadata: { clientItemId: 'ci-snap' } })],
      edges: [],
      namespaceClocks: { default: { 'device-peer': 1 } },
    };

    // allow -> put
    {
      const { storage, manager } = await makeManager();
      const guard = makeFakeGuard();
      applyMod.bindDeletionGuard(storage, guard);
      const applied = await manager.applySnapshot(snapshot, 'device-peer');
      expect(applied).toBe(1);
      expect(guard.recordSnapshotTombstones).toHaveBeenCalledTimes(1);
      expect(guard.evaluateDeletion).toHaveBeenCalledTimes(1);
      expect((await storage.getNode('n-snap-live'))?.id).toBe('n-snap-live');
    }

    // block scope_guard_incomplete -> skip conflict, snapshot completes (clocks applied)
    {
      const { storage, manager } = await makeManager();
      const guard = makeFakeGuard({
        evaluateDeletion: () => ({ action: 'block', code: 'scope_guard_incomplete', state: 'incomplete_unproven' }),
      });
      applyMod.bindDeletionGuard(storage, guard);
      const conflicts = [];
      manager.on('conflict', (conflict) => conflicts.push(conflict));
      const applied = await manager.applySnapshot(snapshot, 'device-peer');
      expect(applied).toBe(0);
      expect(await storage.getNode('n-snap-live')).toBeNull();
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]).toMatchObject({ eventType: 'snapshot_node', nodeId: 'n-snap-live' });
    }

    // unavailable -> abort throw, no node put
    {
      const { storage, manager } = await makeManager();
      const guard = makeFakeGuard({
        evaluateDeletion: () => ({ action: 'unavailable', code: 'deletion_ledger_unavailable', state: 'unavailable' }),
      });
      applyMod.bindDeletionGuard(storage, guard);
      await expect(manager.applySnapshot(snapshot, 'device-peer')).rejects.toMatchObject({ code: 'deletion_ledger_unavailable' });
      expect(await storage.getNode('n-snap-live')).toBeNull();
    }

    // pending -> abort throw
    {
      const { storage, manager } = await makeManager();
      const guard = makeFakeGuard({
        evaluateDeletion: () => ({ action: 'block', code: 'deleted_tombstone_prevents_resurrection', state: 'pending_intent' }),
      });
      applyMod.bindDeletionGuard(storage, guard);
      await expect(manager.applySnapshot(snapshot, 'device-peer')).rejects.toMatchObject({ code: 'deletion_intent_pending' });
      expect(await storage.getNode('n-snap-live')).toBeNull();
    }

    // required without guard -> fail closed before writes
    {
      const { storage, manager } = await makeManager();
      applyMod.requireDeletionGuard(storage);
      await expect(manager.applySnapshot(snapshot, 'device-peer')).rejects.toMatchObject({ code: 'deletion_ledger_unavailable' });
      expect(await storage.getNode('n-snap-live')).toBeNull();
    }

    // tombstone node skips live guard, baseline applied; snapshot guard absent baseline path
    {
      const { storage, manager } = await makeManager();
      const guard = makeFakeGuard();
      applyMod.bindDeletionGuard(storage, guard);
      const tomb = makeNode('n-snap-tomb', { type: 'tombstone', deletedAt: 900, content: {} });
      const applied = await manager.applySnapshot({ nodes: [tomb], edges: [], namespaceClocks: {} }, 'device-peer');
      expect(applied).toBe(1);
      expect(guard.evaluateDeletion).not.toHaveBeenCalled();
      expect((await storage.getNode('n-snap-tomb'))?.deletedAt).toBe(900);
    }
    {
      const { storage, manager } = await makeManager();
      const live = makeNode('n-snap-bare');
      const applied = await manager.applySnapshot({ nodes: [live], edges: [], namespaceClocks: {} }, 'device-peer');
      expect(applied).toBe(1);
      expect((await storage.getNode('n-snap-bare'))?.id).toBe('n-snap-bare');
    }
  });
});

// ---------- Cross-file static guard wiring gate (real files + negative mutants) ----------

function maskJsStringsAndComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '/' && next === '/') {
      while (i < n && src[i] !== '\n') { out += ' '; i += 1; }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  '; i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i += 1; }
      if (i < n) { out += '  '; i += 2; }
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out += quote; i += 1;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < n) { out += '  '; i += 2; continue; }
        out += src[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < n) { out += quote; i += 1; }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function findBalanced(src, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let i = openIndex; i < src.length; i += 1) {
    if (src[i] === openChar) depth += 1;
    else if (src[i] === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractNamedFunctionBody(src, name) {
  const masked = maskJsStringsAndComments(src);
  const patterns = [
    new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`),
    new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*(?:async\\s*)?\\(`),
    new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*(?:async\\s*)?[^=]*=>\\s*\\{`),
  ];
  for (const pat of patterns) {
    const m = pat.exec(masked);
    if (!m) continue;
    if (pat.source.includes('=>')) {
      const brace = masked.indexOf('{', m.index);
      const end = findBalanced(masked, brace, '{', '}');
      if (brace >= 0 && end > brace) return src.slice(brace + 1, end);
      continue;
    }
    const parenOpen = masked.indexOf('(', m.index);
    const parenClose = findBalanced(masked, parenOpen, '(', ')');
    if (parenClose < 0) continue;
    const brace = masked.indexOf('{', parenClose);
    const end = findBalanced(masked, brace, '{', '}');
    if (brace >= 0 && end > brace) return src.slice(brace + 1, end);
  }
  return null;
}

function findIfStatement(masked, fromIndex) {
  const re = /(?:^|[^\w$])if\s*\(/g;
  re.lastIndex = fromIndex;
  const m = re.exec(masked);
  if (!m) return null;
  const parenOpen = masked.indexOf('(', m.index + m[0].length - 1);
  const parenClose = findBalanced(masked, parenOpen, '(', ')');
  if (parenClose < 0) return null;
  const condition = masked.slice(parenOpen + 1, parenClose);
  let idx = parenClose + 1;
  while (idx < masked.length && /\s/.test(masked[idx])) idx += 1;
  let thenBlock;
  let endIndex;
  if (masked[idx] === '{') {
    endIndex = findBalanced(masked, idx, '{', '}');
    thenBlock = masked.slice(idx + 1, endIndex);
  } else {
    const semi = masked.indexOf(';', idx);
    endIndex = semi < 0 ? masked.length - 1 : semi;
    thenBlock = masked.slice(idx, endIndex + 1);
  }
  return { condition, thenBlock, endIndex, startIndex: m.index };
}

function auditCrossFileGuardWiring(files) {
  const errors = [];
  const masked = Object.fromEntries(Object.entries(files).map(([k, v]) => [k, maskJsStringsAndComments(v)]));

  // 1. src/mebular.ts: require + bind before new SyncManager with same non-empty first arg
  {
    const m = masked.mebular ?? '';
    const nsIdx = m.indexOf('new SyncManager(');
    if (nsIdx < 0) errors.push('mebular-missing-new-syncmanager');
    const before = nsIdx >= 0 ? m.slice(0, nsIdx) : m;
    const req = /requireDeletionGuard\s*\(\s*([^)]*?)\s*\)/.exec(before);
    const bind = /bindDeletionGuard\s*\(\s*([^,)]*?)\s*,/.exec(before);
    if (!req || !bind) errors.push('mebular-missing-bind-or-require');
    else if (req[1].trim() !== bind[1].trim() || req[1].trim() === '') errors.push('mebular-first-arg-mismatch');
  }

  // 2. config.mjs: 0-arg createMebular, once-assigned factory var inside new Mebular literal
  {
    const raw = files.config ?? '';
    const m = masked.config ?? '';
    if (!/(?:async\s+)?function\s+createMebular\s*\(\s*\)/.test(m)) errors.push('config-createMebular-signature');
    const body = extractNamedFunctionBody(raw, 'createMebular') ?? '';
    const bodyMasked = maskJsStringsAndComments(body);
    const newIdx = bodyMasked.indexOf('new Mebular(');
    if (newIdx < 0) errors.push('config-missing-new-mebular');
    else {
      const parenOpen = bodyMasked.indexOf('(', newIdx);
      const parenClose = findBalanced(bodyMasked, parenOpen, '(', ')');
      const argMasked = bodyMasked.slice(parenOpen + 1, parenClose);
      if (!/deletionGuardRequired\s*:\s*true\b/.test(argMasked)) errors.push('config-missing-literal-deletionGuardRequired');
      const prop = /deletionGuard\s*:\s*([^,}\n]+)/.exec(argMasked);
      if (!prop) errors.push('config-missing-deletionGuard-prop');
      else {
        const value = prop[1].trim();
        if (!value.includes('getSharedDeletionGuardForDataDir(')) {
          const v = /^([A-Za-z_$][\w$]*)(?:\.guardHandle)?$/.exec(value);
          if (!v) errors.push('config-invalid-deletionGuard-value');
          else {
            const name = v[1];
            const declRe = new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*([^;\\n]+)`, 'g');
            const decls = [...bodyMasked.matchAll(declRe)];
            if (decls.length !== 1 || !decls[0][1].includes('getSharedDeletionGuardForDataDir(')) {
              errors.push('config-factory-binding-invalid');
            }
            const assignments = [...bodyMasked.matchAll(new RegExp(`(?<![\\w$.])${name}\\s*=(?!=|>)`, 'g'))];
            if (assignments.length !== 1) errors.push('config-factory-var-reassigned');
          }
        }
      }
    }
  }

  // 3. serve.mjs: single if before .listen with condition calls + then throw
  {
    const raw = files.serve ?? '';
    const body = extractNamedFunctionBody(raw, 'startHttpServer');
    if (!body) errors.push('serve-missing-startHttpServer');
    else {
      const maskedBody = maskJsStringsAndComments(body);
      const listenIdx = maskedBody.indexOf('.listen(');
      if (listenIdx < 0) errors.push('serve-missing-listen');
      const candidates = [];
      let cursor = 0;
      while (cursor < (listenIdx >= 0 ? listenIdx : maskedBody.length)) {
        const found = findIfStatement(maskedBody, cursor);
        if (!found || found.startIndex >= (listenIdx >= 0 ? listenIdx : maskedBody.length)) break;
        candidates.push(found);
        cursor = found.endIndex + 1;
      }
      const matches = candidates.filter(({ condition, thenBlock, endIndex }) => {
        const hasReq = condition.includes('isDeletionGuardRequired(');
        const hasBound = condition.includes('getBoundDeletionGuard(');
        const hasShared = condition.includes('getSharedDeletionGuardForDataDir(');
        if (!hasReq || !hasBound || !hasShared) return false;
        const reqArg = /isDeletionGuardRequired\s*\(\s*([^)]+?)\s*\)/.exec(condition);
        const boundArg = /getBoundDeletionGuard\s*\(\s*([^)]+?)\s*\)/.exec(condition);
        if (!reqArg || !boundArg || reqArg[1].trim() !== boundArg[1].trim()) return false;
        if (reqArg[1].trim() !== 'app.storage') return false;
        return thenBlock.includes('throw') && (listenIdx < 0 || endIndex < listenIdx);
      });
      if (matches.length !== 1) errors.push(`serve-gate3-if-count=${matches.length}`);
    }
  }

  // 4. capability-ledgers.mjs: wrapExecuteWithDeletionGuard local shared handle + closed prop/factory
  {
    const raw = files.capabilityLedgers ?? '';
    const body = extractNamedFunctionBody(raw, 'wrapExecuteWithDeletionGuard');
    if (!body) errors.push('capability-missing-wrap');
    else {
      const m = maskJsStringsAndComments(body);
      const declRe = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*getSharedDeletionGuardForDataDir\s*\(/g;
      const decls = [...m.matchAll(declRe)];
      if (decls.length !== 1) errors.push('capability-wrap-shared-handle-decl-count');
      else {
        const v = decls[0][1];
        const assignments = [...m.matchAll(new RegExp(`(?<![\\w$.])${v}\\s*=(?!=|>)`, 'g'))];
        if (assignments.length !== 1) errors.push('capability-wrap-shared-handle-reassigned');
        if (!new RegExp(`\\{\\s*(?:deletionGuard|guardHandle|writeGuard)\\s*:\\s*${v}\\s*\\}`).test(m)
          && !new RegExp(`(?:createWriteGuard|makeWriteGuard|buildWriteGuard)\\s*\\(\\s*${v}\\s*(?:,|\\))`).test(m)) {
          errors.push('capability-wrap-closed-prop-factory-missing');
        }
        if (new RegExp(`${v}\\.(?!guardHandle\\b)otherHandle`).test(m)) errors.push('capability-wrap-prop-suffix');
      }
      if (!m.includes('wrapOptions.payload')) errors.push('capability-wrap-missing-wrapOptions-payload');
      if (!/innerExecute\s*\(\s*context\s*\)/.test(m)) errors.push('capability-wrap-context-not-forwarded');
    }
  }

  // 5. memory-capability.mjs: 2-line neutral wiring invariants
  {
    const raw = files.memoryCapability ?? '';
    const lines = raw.split('\n');
    if (lines.length !== 7949) errors.push(`memory-capability-lines=${lines.length}`);
    const importLines = [...maskJsStringsAndComments(raw).matchAll(/wrapExecuteWithDeletionGuard/g)];
    if (importLines.length !== 2) errors.push('memory-capability-wrap-mention-count');
    if (!raw.includes("import { wrapExecuteWithDeletionGuard } from './capability-ledgers.mjs';")) errors.push('memory-capability-missing-import');
    const body = extractNamedFunctionBody(raw, 'withIdempotency');
    if (!body) errors.push('memory-capability-missing-withIdempotency');
    else {
      const bm = maskJsStringsAndComments(body);
      const expectedAssign = 'execute = wrapExecuteWithDeletionGuard(route, execute, { home, app: appValue, payload });';
      if (!body.includes(expectedAssign)) errors.push('memory-capability-bad-wrap-assignment');
      const assignCount = [...bm.matchAll(/(?<![\w$.])execute\s*=(?!=|>)/g)].length;
      if (assignCount !== 1) errors.push(`memory-capability-execute-assign-count=${assignCount}`);
      const callCount = [...bm.matchAll(/(?<![\w$.])execute\s*\(/g)].length;
      if (callCount !== 2) errors.push(`memory-capability-execute-call-count=${callCount}`);
      const assignIdx = bm.indexOf('wrapExecuteWithDeletionGuard');
      const constRunIdx = bm.indexOf('const run');
      if (!(assignIdx >= 0 && constRunIdx > assignIdx)) errors.push('memory-capability-wrap-after-run');
    }
    if (!raw.includes('WRITE_ENDPOINTS')) errors.push('memory-capability-missing-WRITE_ENDPOINTS');
    if (!raw.includes('[internal-object-write]')) errors.push('memory-capability-missing-internal-object-write');
  }

  return { ok: errors.length === 0, errors };
}

describe('S1 cross-file guard wiring static gate（真实 5 文件 + 负例矩阵）', () => {
  const root = process.cwd();
  const read = (rel) => fs.readFileSync(join(root, rel), 'utf-8');
  const realFiles = {
    mebular: read('src/mebular.ts'),
    config: read('packages/mcp/src/config.mjs'),
    serve: read('packages/mcp/src/serve.mjs'),
    capabilityLedgers: read('packages/mcp/src/capability-ledgers.mjs'),
    memoryCapability: read('packages/mcp/src/memory-capability.mjs'),
  };

  it('真实 5 文件通过跨文件职责矩阵；memory-capability 2 行原位改写与 7949 行预算', () => {
    const audit = auditCrossFileGuardWiring(realFiles);
    expect(audit.errors).toEqual([]);
    expect(audit.ok).toBe(true);
    const lines = realFiles.memoryCapability.split('\n');
    expect(lines.length).toBe(7949);
    expect(lines[84]).toBe("import { wrapExecuteWithDeletionGuard } from './capability-ledgers.mjs';");
    expect(lines[3707]).toBe('      ensureIndexListener(appValue); execute = wrapExecuteWithDeletionGuard(route, execute, { home, app: appValue, payload });');
    const ab = read('tests/mcp/memory-capability-ab.test.mjs');
    expect(ab.length).toBeGreaterThan(0);
  });

  it('负例矩阵：bind 后置 / config 非字面量或重赋值 / listen 后置或 throw 丢失 / 闭集外键 / 重赋值 / 净行超预算 全部拒绝', () => {
    const mutations = [
      ['mebular-bind-after-new-syncmanager', (f) => {
        f.mebular = f.mebular.replace(
          /if \(this\.config\.deletionGuard\) bindDeletionGuard[\s\S]*?requireDeletionGuard[^\n]*\n/,
          '',
        ).replace('this.syncImpl = new SyncManager({', 'this.syncImpl = new SyncManager({');
        f.mebular = f.mebular.replace(
          '      // 5.6 2c：依据图外「已重置」标记恢复 reset 声明',
          '      bindDeletionGuard(this.storageImpl!, this.config.deletionGuard); requireDeletionGuard(this.storageImpl!);\n      // 5.6 2c：依据图外「已重置」标记恢复 reset 声明',
        );
      }],
      ['config-deletionGuardRequired-nonliteral', (f) => {
        f.config = f.config.replace('deletionGuardRequired: true,', 'deletionGuardRequired: 1,');
      }],
      ['config-shared-var-reassigned', (f) => {
        f.config = f.config.replace('deletionGuard: sharedDeletionGuard,', 'deletionGuard: sharedDeletionGuard,');
        f.config = f.config.replace('deletionGuardRequired: true,', 'deletionGuardRequired: true,');
        f.config = f.config.replace('const app = new Mebular({', 'sharedDeletionGuard = otherGuard;\n  const app = new Mebular({');
      }],
      ['serve-listen-before-assert', (f) => {
        const m = f.serve.match(/ {2}if \(app && app\.storage && \(!isDeletionGuardRequired\(app\.storage\)[\s\S]*?\n {2}\}\n/);
        if (m) {
          const block = m[0];
          f.serve = f.serve.replace(block, '');
          f.serve = f.serve.replace(
            '      server.listen(port, host, () => resolve());',
            '      server.listen(port, host, () => resolve());\n' + block,
          );
        }
      }],
      ['serve-if-then-doNothing', (f) => {
        f.serve = f.serve.replace(
          "throw Object.assign(new Error('deletion_ledger_unavailable'), { code: 'deletion_ledger_unavailable', status: 503 });",
          'doNothing();',
        );
      }],
      ['capability-open-prop-key', (f) => {
        f.capabilityLedgers = f.capabilityLedgers.replace('{ writeGuard: sharedHandle }', '{ otherKey: sharedHandle }');
      }],
      ['capability-shared-handle-reassigned', (f) => {
        f.capabilityLedgers = f.capabilityLedgers.replace(
          'const writeGuardOptions = { writeGuard: sharedHandle };',
          'sharedHandle = writeGuardOptions.writeGuard;\n  const writeGuardOptions = { writeGuard: sharedHandle };',
        );
      }],
      ['memory-capability-extra-newline', (f) => {
        f.memoryCapability = `${f.memoryCapability}\n`;
      }],
      ['memory-capability-reassign-execute', (f) => {
        f.memoryCapability = f.memoryCapability.replace(
          '      const key = idempotencyKeyOf(req, payload);',
          '      execute = route === "write" ? execute : execute;\n      const key = idempotencyKeyOf(req, payload);',
        );
      }],
      ['memory-capability-wrong-import', (f) => {
        f.memoryCapability = f.memoryCapability.replace(
          "import { wrapExecuteWithDeletionGuard } from './capability-ledgers.mjs';",
          "import { wrapExecuteWithDeletionGuard } from './other.mjs';",
        );
      }],
    ];
    for (const [name, mutate] of mutations) {
      const copy = { ...realFiles };
      mutate(copy);
      const audit = auditCrossFileGuardWiring(copy);
      expect(audit.ok).toBe(false);
      expect(audit.errors.length).toBeGreaterThan(0);
      expect({ name, ok: audit.ok }).toEqual({ name, ok: false });
    }
  });
});

describe('S1 repair: sync deletion guard strict write-ahead / causal clocks / snapshot trace', () => {
  it('causalNewerThanLocal 查 local-only 键并拒绝非法分量；IN 并发 node_updated 不覆盖本地', async () => {
    const storage = new MemoryStorage();
    const guard = makeFakeGuard();
    applyMod.bindDeletionGuard(storage, guard);
    const local = makeNode('n-clock', {
      vectorClock: { local: 5 },
      metadata: { clientItemId: 'ci-clock', provenance: { source: 'runtime' } },
    });
    await storage.getCoordinator().withWriteLock((session) => storage.putNode(local, session.permit), { mode: 'default' });
    const updated = { ...local, content: { subject: 's', predicate: 'p', object: 'remote-overwrite' } };
    const event = makeEvent('node_updated', { nodeId: 'n-clock', newVersion: updated }, 'device-peer', { 'device-peer': 2 });
    await applyWithPermit(storage, event, { signatureVerified: true });
    expect(guard.evaluateDeletion.mock.calls[0][1].proof.causalNewerThanLocal).toBe(false);

    const storage2 = new MemoryStorage();
    const guard2 = makeFakeGuard();
    applyMod.bindDeletionGuard(storage2, guard2);
    const local2 = makeNode('n-clock2', {
      vectorClock: { 'device-peer': 1 },
      metadata: { clientItemId: 'ci-clock2', provenance: { source: 'runtime' } },
    });
    await storage2.getCoordinator().withWriteLock((session) => storage2.putNode(local2, session.permit), { mode: 'default' });
    const event2 = makeEvent('node_updated', {
      nodeId: 'n-clock2', newVersion: { ...local2, content: { subject: 's', predicate: 'p', object: 'newer' } },
    }, 'device-peer', { 'device-peer': 2 });
    await applyWithPermit(storage2, event2, { signatureVerified: true });
    expect(guard2.evaluateDeletion.mock.calls[0][1].proof.causalNewerThanLocal).toBe(true);

    // 真实 guard IN 场景：local {local:5} vs event {peer:2}，markedClock {peer:1} 不应判 fresh/覆盖本地
    const dir = await mkdtemp(join(tmpdir(), 'w2-sync-in-'));
    try {
      const storage3 = new MemoryStorage();
      const realGuard = getSharedDeletionGuardForDataDir(dir);
      realGuard.attachStorage(storage3);
      await realGuard.prepare();
      applyMod.bindDeletionGuard(storage3, realGuard);
      realGuard.ledger.saveGuardState(markNamespaceIncomplete(createEmptyGuardState(0), {
        domain: 'default', reasonCode: 'scope_evidence_lost', now: 1001,
        markedClock: { 'device-peer': 1 }, unresolvedTombstoneIds: [], unresolvedScopeIds: ['sclost:sync-in'],
      }));
      const local3 = makeNode('n-in-sync', {
        vectorClock: { local: 5 },
        content: { subject: 's', predicate: 'p', object: 'local' },
        metadata: { clientItemId: 'ci-in-sync', provenance: { source: 'runtime' } },
      });
      await storage3.getCoordinator().withWriteLock((session) => storage3.putNode(local3, session.permit), { mode: 'default' });
      const event3 = makeEvent('node_updated', {
        nodeId: 'n-in-sync',
        newVersion: { ...local3, vectorClock: { 'device-peer': 2 }, content: { subject: 's', predicate: 'p', object: 'remote-overwrite' } },
      }, 'device-peer', { 'device-peer': 2 });
      const applied = await applyWithPermit(storage3, event3, { signatureVerified: true });
      expect(applied.status).toBe('stale');
      expect(applied.conflict).toBeTruthy();
      const after = await storage3.getNode('n-in-sync');
      expect(after?.content.object).toBe('local');
      expect(Boolean(await storage3.getEvent(event3.id))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('真实 guard 远端 node_deleted：write-ahead 成功；appendCommitted/appendIntent 失败 503 不 ack，重试补齐；getNode 异常 fail-closed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'w2-sync-del-'));
    try {
      const storage = new MemoryStorage();
      const guard = getSharedDeletionGuardForDataDir(dir);
      guard.attachStorage(storage);
      await guard.prepare();
      applyMod.bindDeletionGuard(storage, guard);
      const local = makeNode('n-real-del', {
        vectorClock: { 'device-peer': 1 },
        metadata: { clientItemId: 'ci-real-del', provenance: { source: 'runtime' } },
      });
      await storage.getCoordinator().withWriteLock((session) => storage.putNode(local, session.permit), { mode: 'default' });
      const originV1 = { v: 1, targetType: 'record', domain: 'default', clientItemId: 'ci-real-del', operationId: 'op-real-1' };
      const event = makeEvent('node_deleted', { nodeId: 'n-real-del', deletionTime: 2000, deletionOriginV1: originV1 }, 'device-peer', { 'device-peer': 2 });
      const applied = await applyWithPermit(storage, event, { signatureVerified: true });
      expect(applied.status).toBe('applied');
      const tomb = await storage.getNode('n-real-del');
      expect(tomb?.deletedAt).toBe(2000);
      expect(tomb?.metadata?.deletionOriginV1).toEqual({ ...originV1, evidenceEventIds: [event.id] });
      expect(guard.ledger.rows.some((r) => r.event === 'committed' && r.operationId === 'op-real-1')).toBe(true);

      // appendCommitted 失败 -> 抛 deletion_ledger_unavailable（不返回 applied），恢复后重试补齐
      const local2 = makeNode('n-real-del-2', {
        vectorClock: { 'device-peer': 1 },
        metadata: { clientItemId: 'ci-real-del-2', provenance: { source: 'runtime' } },
      });
      await storage.getCoordinator().withWriteLock((session) => storage.putNode(local2, session.permit), { mode: 'default' });
      const event2 = makeEvent('node_deleted', {
        nodeId: 'n-real-del-2',
        deletionTime: 2100,
        deletionOriginV1: { v: 1, targetType: 'record', domain: 'default', clientItemId: 'ci-real-del-2', operationId: 'op-real-2' },
      }, 'device-peer', { 'device-peer': 2 });
      const realAppend = guard.ledger.appendCommitted;
      guard.ledger.appendCommitted = () => { throw new Error('fsync failed'); };
      await expect(applyWithPermit(storage, event2, { signatureVerified: true }))
        .rejects.toMatchObject({ code: 'deletion_ledger_unavailable' });
      expect((await storage.getNode('n-real-del-2'))?.deletedAt).toBe(2100);
      expect(Boolean(await storage.getEvent(event2.id))).toBe(true);
      expect(guard.ledger.rows.some((r) => r.event === 'committed' && r.operationId === 'op-real-2')).toBe(false);
      expect(guard.evaluateDeletion({ domain: 'default', clientItemId: 'ci-real-del-2', recordId: 'n-real-del-2' }, {}))
        .toMatchObject({ action: 'block', code: 'deleted_tombstone_prevents_resurrection' });
      guard.ledger.appendCommitted = realAppend;
      const retried = await applyWithPermit(storage, event2, { signatureVerified: true });
      expect(['duplicate', 'applied']).toContain(retried.status);
      expect(guard.ledger.rows.some((r) => r.event === 'committed' && r.operationId === 'op-real-2')).toBe(true);

      // appendIntent 失败：图/事件 0 修改、不返回成功；恢复后重试补齐 committed
      const localIntentFail = makeNode('n-real-del-intent-fail', {
        vectorClock: { 'device-peer': 1 },
        metadata: { clientItemId: 'ci-real-del-intent-fail', provenance: { source: 'runtime' } },
      });
      await storage.getCoordinator().withWriteLock((session) => storage.putNode(localIntentFail, session.permit), { mode: 'default' });
      const eventIntentFail = makeEvent('node_deleted', {
        nodeId: 'n-real-del-intent-fail',
        deletionTime: 2150,
        deletionOriginV1: { v: 1, targetType: 'record', domain: 'default', clientItemId: 'ci-real-del-intent-fail', operationId: 'op-real-intent-fail' },
      }, 'device-peer', { 'device-peer': 2 });
      const realAppendIntent = guard.ledger.appendIntent;
      guard.ledger.appendIntent = () => { throw new Error('intent fsync failed'); };
      await expect(applyWithPermit(storage, eventIntentFail, { signatureVerified: true }))
        .rejects.toMatchObject({ code: 'deletion_ledger_unavailable' });
      expect((await storage.getNode('n-real-del-intent-fail'))?.deletedAt).toBeUndefined();
      expect(Boolean(await storage.getEvent(eventIntentFail.id))).toBe(false);
      expect(guard.ledger.rows.some((r) => r.operationId === 'op-real-intent-fail')).toBe(false);
      guard.ledger.appendIntent = realAppendIntent;
      const retriedIntentFail = await applyWithPermit(storage, eventIntentFail, { signatureVerified: true });
      expect(retriedIntentFail.status).toBe('applied');
      expect(guard.ledger.rows.some((r) => r.event === 'committed' && r.operationId === 'op-real-intent-fail')).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    class ThrowingGetNodeStorage extends MemoryStorage {
      async getNode() { throw new Error('getNode down'); }
    }
    const storage4 = new ThrowingGetNodeStorage();
    const guard4 = makeFakeGuard();
    applyMod.bindDeletionGuard(storage4, guard4);
    const ev4 = makeEvent('node_created', { node: makeNode('n-get-down') }, 'device-peer', { 'device-peer': 1 });
    await expect(applyWithPermit(storage4, ev4, { signatureVerified: true }))
      .rejects.toMatchObject({ code: 'deletion_ledger_unavailable' });
  });

  it('真实 guard 远端 node_deleted：同/异目标 aborted 碰撞（manual/非 manual）确定性派生替代 op 并提交，同 CI 阻断', async () => {
    const cases = [
      ['same-manual', true, 'manual_governance'],
      ['same-nonmanual', true, undefined],
      ['other-nonmanual', false, undefined],
      ['other-manual', false, 'manual_governance'],
    ];
    for (const [label, sameTarget, reason] of cases) {
      const dir = await mkdtemp(join(tmpdir(), `w2-sync-aborted-${label}-`));
      try {
        const storage = new MemoryStorage();
        const guard = getSharedDeletionGuardForDataDir(dir);
        guard.attachStorage(storage);
        await guard.prepare();
        applyMod.bindDeletionGuard(storage, guard);
        const nodeId = `n-aborted-${label}`;
        const ci = `ci-aborted-${label}`;
        const local = makeNode(nodeId, {
          vectorClock: { 'device-peer': 1 },
          metadata: { clientItemId: ci, provenance: { source: 'runtime' } },
        });
        await storage.getCoordinator().withWriteLock((session) => storage.putNode(local, session.permit), { mode: 'default' });
        const opId = `op-aborted-${label}`;
        const targetId = sameTarget ? nodeId : `other-node-${label}`;
        const targetCi = sameTarget ? ci : `other-ci-${label}`;
        const tid = mjsHost.tombstoneIdForTarget(opId, 'record', targetId);
        guard.ledger.appendIntent({
          operationId: opId, tombstoneId: tid, scope: 'record', targetType: 'record', domain: 'default',
          recordId: targetId, clientItemId: targetCi, requestedAt: 100, reason: 'user_requested',
          origin: { source: 'local' }, targets: [{ targetType: 'record', targetId, origin: { domain: 'default', clientItemId: targetCi } }],
        });
        guard.ledger.appendAborted({
          operationId: opId, tombstoneId: tid, scope: 'record', domain: 'default',
          ...(reason ? { reason } : {}),
        });
        const event = makeEvent('node_deleted', {
          nodeId,
          deletionTime: 3000,
          deletionOriginV1: { v: 1, targetType: 'record', domain: 'default', clientItemId: ci, operationId: opId },
        }, 'device-peer', { 'device-peer': 2 });
        const applied = await applyWithPermit(storage, event, { signatureVerified: true });
        expect(applied.status).toBe('applied');
        expect((await storage.getNode(nodeId))?.deletedAt).toBe(3000);
        const committed = guard.ledger.rows.filter((r) => r.event === 'committed' && r.recordId === nodeId);
        expect(committed).toHaveLength(1);
        expect(committed[0].operationId).not.toBe(opId);
        expect(guard.ledger.rows.some((r) => r.event === 'committed' && r.operationId === opId)).toBe(false);
        expect(guard.ledger.rows.some((r) => r.event === 'aborted' && r.operationId === opId)).toBe(true);
        const retry = await applyWithPermit(storage, event, { signatureVerified: true });
        expect(['duplicate', 'applied']).toContain(retry.status);
        expect(guard.ledger.rows.filter((r) => r.event === 'committed' && r.recordId === nodeId)).toHaveLength(1);
        expect(guard.evaluateDeletion({ domain: 'default', clientItemId: ci, recordId: nodeId }, {}))
          .toMatchObject({ action: 'block', code: 'deleted_tombstone_prevents_resurrection' });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('recordSnapshotTombstones 复用 traceMetadataAdditiveMirror：不可追溯镜像剥离并登记 scope_evidence_lost IN', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'w2-snap-trace-'));
    try {
      const guard = getSharedDeletionGuardForDataDir(dir);
      await guard.prepare();
      const storage = new MemoryStorage();
      const node = makeNode('snap-tomb', {
        deletedAt: 5000,
        vectorClock: { 'device-peer': 7 },
        metadata: {
          deletionScopeV1: {
            v: 1, scope: 'domain', scopeId: 'snap-scope', domain: 'default', deletedAt: 5000,
            evidenceEventIds: ['missing-event'],
          },
        },
      });
      await guard.recordSnapshotTombstones([node], storage, 'peer');
      expect(node.metadata?.deletionScopeV1).toBeUndefined();
      const state = guard.ledger.loadGuardState();
      expect(state.incompleteNamespaces.default?.reasonCodes).toEqual(
        expect.arrayContaining(['scope_evidence_lost']),
      );
      expect(state.incompleteNamespaces.default?.markedClock).toEqual({ 'device-peer': 7 });
      expect(state.scopeGuardWatermark).toEqual({});

      const before = guard.ledger.loadGuardState();
      for (const badClock of [undefined, {}, { legacy: 0 }, { '': 1 }, { A: -1 }, { A: 1.5 }, { A: '1' }]) {
        const bad = makeNode('snap-tomb-bad', {
          deletedAt: 5000,
          ...(badClock === undefined ? {} : { vectorClock: badClock }),
          metadata: {
            deletionScopeV1: {
              v: 1, scope: 'domain', scopeId: 'snap-scope-bad', domain: 'default', deletedAt: 5000,
              evidenceEventIds: ['missing-event-bad'],
            },
          },
        });
        await expect(guard.recordSnapshotTombstones([bad], storage, 'peer'))
          .rejects.toMatchObject({ code: 'deletion_ledger_unavailable' });
        expect(bad.metadata?.deletionScopeV1).toBeDefined();
        expect(guard.ledger.loadGuardState()).toEqual(before);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('G2 repair: snapshot untraceable tombstone IN and sync causal freshness', () => {
  async function makeEventSigner(deviceId) {
    const keyPair = await webcrypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const publicKey = new Uint8Array(await webcrypto.subtle.exportKey('raw', keyPair.publicKey));
    const log = new EventLog(new MemoryStorage(), deviceId, {
      signer: { deviceId, privateKey: keyPair.privateKey },
    });
    const materializer = log.getMaterializer();
    return {
      deviceId,
      publicKey,
      peer: { deviceId, publicKey },
      async created(nodeId, ci, clock, counter) {
        return materializer.materializeLocal(
          {
            type: 'node_created',
            data: {
              node: makeNode(nodeId, {
                namespace: 'user',
                vectorClock: clock,
                metadata: { clientItemId: ci, provenance: { source: 'runtime' } },
              }),
            },
            namespace: 'user',
          },
          { author: deviceId, counter, vectorClock: clock, timestamp: 11000 + counter },
        );
      },
      async deleted(nodeId, ci, clock, counter, deletionTime, scopeId) {
        return materializer.materializeLocal(
          {
            type: 'node_deleted',
            data: {
              nodeId,
              deletionTime,
              deletionScopeV1: {
                v: 1, scope: 'domain', scopeId, domain: 'user', deletedAt: deletionTime,
              },
              deletionOriginV1: {
                v: 1, targetType: 'record', domain: 'user', clientItemId: ci, operationId: `op-${scopeId}`,
              },
            },
            namespace: 'user',
          },
          { author: deviceId, counter, vectorClock: clock, timestamp: 11000 + counter },
        );
      },
    };
  }

  it('旧快照墓碑无 additive 镜像：登记 snapshot_untraceable_tombstone IN、持久、幂等、严格 markedClock fail-closed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'w2-snap-old-'));
    try {
      const guard = getSharedDeletionGuardForDataDir(dir);
      await guard.prepare();
      const storage = new MemoryStorage();
      const node = makeNode('snap-old-1', {
        namespace: 'user',
        deletedAt: 5000,
        vectorClock: { 'dev-A': 4 },
        metadata: { clientItemId: 'ci-old-1', idempotency: { clientItemId: 'ci-old-1' } },
      });
      const first = await guard.recordSnapshotTombstones([node], storage, 'dev-old');
      expect(first).toEqual({ marked: 1, stripped: 0 });
      const state1 = guard.ledger.loadGuardState();
      expect(state1.incompleteNamespaces.user).toEqual({
        domain: 'user',
        since: 5000,
        markedClock: { 'dev-A': 4 },
        unresolvedTombstoneIds: ['snap-old-1'],
        unresolvedScopeIds: [],
        reasonCodes: ['snapshot_untraceable_tombstone'],
      });
      expect(state1.scopeGuardWatermark).toEqual({});
      expect(guard.queryDeletion({ limit: 10 })).toMatchObject({
        httpStatus: 200,
        status: 'unavailable',
        mode: 'list',
        ledgerState: 'incomplete_scope_guard',
        matches: [],
      });
      expect(guard.queryDeletion({ items: [{ domain: 'user', clientItemId: 'x' }] })).toMatchObject({
        httpStatus: 200,
        status: 'ok',
        mode: 'guard_check',
        ledgerState: 'incomplete_scope_guard',
      });

      const second = await guard.recordSnapshotTombstones([node], storage, 'dev-old');
      expect(second).toEqual({ marked: 1, stripped: 0 });
      expect(guard.ledger.loadGuardState()).toEqual(state1);

      for (const badClock of [{}, { legacy: 0 }, { '': 1 }, { A: -1 }, { A: 1.5 }]) {
        const bad = makeNode('snap-old-bad', {
          namespace: 'user',
          deletedAt: 5000,
          vectorClock: badClock,
          metadata: {},
        });
        await expect(guard.recordSnapshotTombstones([bad], storage, 'dev-old'))
          .rejects.toMatchObject({ code: 'deletion_ledger_unavailable' });
      }
      expect(guard.ledger.loadGuardState()).toEqual(state1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('真实 applySnapshot 旧快照墓碑：IN durable 先于物化、无 scope 行/不推水位、快照中止不回滚 IN', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'w2-snap-apply-'));
    try {
      const storage = new MemoryStorage();
      const eventLog = new EventLog(storage, 'device-local');
      const manager = new SyncManager({
        eventLog,
        storage,
        deviceId: 'device-local',
        subscriptionPolicy: new EmptySubscriptionPolicy(),
      });
      const guard = getSharedDeletionGuardForDataDir(dir);
      guard.attachStorage(storage);
      await guard.prepare();
      applyMod.bindDeletionGuard(storage, guard);

      const tomb = makeNode('snap-old-2', {
        namespace: 'user',
        deletedAt: 6000,
        vectorClock: { 'dev-P2A': 4 },
        metadata: { clientItemId: 'ci-old-2' },
      });
      const applied = await manager.applySnapshot({
        nodes: [tomb],
        edges: [],
        namespaceClocks: { user: { 'dev-P2A': 4 } },
      }, 'dev-p2-old');
      expect(applied).toBe(1);
      expect((await storage.getNode('snap-old-2'))?.deletedAt).toBe(6000);
      expect((await storage.getNode('snap-old-2'))?.metadata?.deletionScopeV1).toBeUndefined();
      expect((await storage.getNode('snap-old-2'))?.metadata?.deletionOriginV1).toBeUndefined();
      expect(guard.ledger.rows.filter((r) => r.event === 'committed' && (r.scope === 'domain' || r.scope === 'thread'))).toHaveLength(0);
      const state = guard.ledger.loadGuardState();
      expect(state.incompleteNamespaces.user).toEqual({
        domain: 'user',
        since: 6000,
        markedClock: { 'dev-P2A': 4 },
        unresolvedTombstoneIds: ['snap-old-2'],
        unresolvedScopeIds: [],
        reasonCodes: ['snapshot_untraceable_tombstone'],
      });
      expect(state.scopeGuardWatermark).toEqual({});
      expect(guard.queryDeletion({ limit: 10 })).toMatchObject({
        httpStatus: 200, status: 'unavailable', ledgerState: 'incomplete_scope_guard',
      });

      const wrapper = {
        refreshIfFileChanged: () => guard.refreshIfFileChanged(),
        recordSnapshotTombstones: (nodes, targetStorage, peer) => guard.recordSnapshotTombstones(nodes, targetStorage, peer),
        evaluateDeletion: (origin, guardCtx) => {
          if (origin?.recordId === 'snap-live-abort') {
            return { action: 'unavailable', code: 'deletion_ledger_unavailable', state: 'unavailable' };
          }
          return guard.evaluateDeletion(origin, guardCtx);
        },
        attachStorage: (targetStorage) => guard.attachStorage(targetStorage),
      };
      applyMod.bindDeletionGuard(storage, wrapper);
      const tomb3 = makeNode('snap-old-3', {
        namespace: 'user',
        deletedAt: 7000,
        vectorClock: { 'dev-P2A': 5 },
        metadata: { clientItemId: 'ci-old-3' },
      });
      const live = makeNode('snap-live-abort', {
        namespace: 'user',
        vectorClock: { 'dev-P2A': 5 },
        metadata: { clientItemId: 'ci-live-abort' },
      });
      await expect(manager.applySnapshot({
        nodes: [tomb3, live],
        edges: [],
        namespaceClocks: {},
      }, 'dev-p2-old')).rejects.toMatchObject({ code: 'deletion_ledger_unavailable' });
      expect(await storage.getNode('snap-old-3')).toBeNull();
      expect(await storage.getNode('snap-live-abort')).toBeNull();
      const afterAbort = guard.ledger.loadGuardState();
      expect(afterAbort.incompleteNamespaces.user.unresolvedTombstoneIds).toEqual(['snap-old-2', 'snap-old-3']);
      expect(afterAbort.incompleteNamespaces.user.reasonCodes).toContain('snapshot_untraceable_tombstone');
      expect(afterAbort.incompleteNamespaces.user.markedClock).toEqual({ 'dev-P2A': 5 });
      expect(afterAbort.scopeGuardWatermark).toEqual({});
      applyMod.bindDeletionGuard(storage, guard);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('真实 IN 同步：旧 e1 exactEvents+SyncConflict+ack 不物化，e2 支配钟 fresh 物化，签名删除/scope 证据清零 IN 并推水位', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'w2-snap-sync-'));
    try {
      const storage = new MemoryStorage();
      const eventLog = new EventLog(storage, 'device-local');
      const manager = new SyncManager({
        eventLog,
        storage,
        deviceId: 'device-local',
        subscriptionPolicy: new EmptySubscriptionPolicy(),
      });
      const guard = getSharedDeletionGuardForDataDir(dir);
      guard.attachStorage(storage);
      await guard.prepare();
      applyMod.bindDeletionGuard(storage, guard);

      const oldTomb = makeNode('snap-sync-old', {
        namespace: 'user',
        deletedAt: 8000,
        vectorClock: { 'dev-P2A': 4 },
        metadata: { clientItemId: 'ci-snap-old' },
      });
      expect(await manager.applySnapshot({
        nodes: [oldTomb],
        edges: [],
        namespaceClocks: { user: { 'dev-P2A': 4 } },
      }, 'dev-p2-old')).toBe(1);

      const signerB = await makeEventSigner('dev-P2B');
      const e1 = await signerB.created('snap-e1', 'ci-snap-e1', { 'dev-P2B': 1 }, 1);
      const r1 = await manager.applyOffer([e1], signerB.peer);
      expect(r1.ackedIds).toEqual([e1.id]);
      expect(r1.received).toBe(0);
      expect(r1.conflicts).toHaveLength(1);
      expect(r1.conflicts[0]).toMatchObject({ eventType: 'node_created', nodeId: 'snap-e1' });
      expect(await storage.getNode('snap-e1')).toBeNull();
      expect(await storage.getEvent(e1.id)).not.toBeNull();

      const e2 = await signerB.created('snap-e2', 'ci-snap-e2', { 'dev-P2B': 2, 'dev-P2A': 5 }, 2);
      const r2 = await manager.applyOffer([e2], signerB.peer);
      expect(r2.ackedIds).toEqual([e2.id]);
      expect(r2.received).toBe(1);
      expect(r2.conflicts).toEqual([]);
      expect((await storage.getNode('snap-e2'))?.deletedAt).toBeUndefined();
      expect(guard.ledger.loadGuardState().incompleteNamespaces.user).toBeTruthy();

      const signerA = await makeEventSigner('dev-P2A');
      const delEvent = await signerA.deleted('snap-sync-old', 'ci-snap-old', { 'dev-P2A': 5 }, 5, 8000, 'snap-scope-old');
      const r3 = await manager.applyOffer([delEvent], signerA.peer);
      expect(r3.ackedIds).toEqual([delEvent.id]);
      const settled = guard.ledger.loadGuardState();
      expect(settled.incompleteNamespaces).toEqual({});
      expect(settled.scopeGuardWatermark).toEqual({ user: { 'dev-P2A': 5 } });
      expect(settled.deferredScopeClocks).toBeUndefined();
      expect(guard.queryDeletion({ limit: 10 })).toMatchObject({
        httpStatus: 200, status: 'ok', mode: 'list', ledgerState: 'healthy',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
