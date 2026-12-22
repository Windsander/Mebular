// 远端事件的冲突感知应用（AB Phase 2：单 durable batch exactEvents + projections + permit）
//
// 所有规则（向量时钟占优/并发删除优先/时间窗口/LWW/标签 OR-set）保持不变；
// 每次 applyRemoteEvent 恰好一个 commitDurableBatch（exactEvents + puts/delete），
// 事件 + 投影 + meta(clock/epoch) 原子提交；permit 必填。

import type { StorageAdapter, ProjectionResult } from '../storage/StorageAdapter.js';
import type { WritePermit } from '../storage/WritePermit.js';
import type { Event } from '../types/event.js';
import type { Node, Edge } from '../types/index.js';
import { VectorClock } from './vectorclock/index.js';
import { normalizeNamespace } from '../core/namespace.js';
import { validateInternalObjectOpData } from '../storage/internal-objects.js';
import { sanitizeNodeForSyncOrigin } from '../memory/provenance.js';

export interface SyncConflict {
  eventType: string;
  nodeId?: string;
  edgeId?: string;
  localVersion?: Node | Edge | null;
  remoteEvent: Event;
  resolution: 'auto' | 'manual';
  resolvedVersion?: Node | Edge;
}

export interface ApplyResult {
  status: 'applied' | 'duplicate' | 'stale';
  conflict?: SyncConflict;
}

export function isApplyableEventType(type: string): boolean {
  switch (type) {
    case 'node_created':
    case 'node_updated':
    case 'node_deleted':
    case 'edge_created':
    case 'edge_updated':
    case 'edge_deleted':
    case 'tag_added':
    case 'tag_removed':
    case 'internal_object_op':
      return true;
    default:
      return false;
  }
}

type Clock = Record<string, number>;

function compareClocks(a: Clock, b: Clock): 'less' | 'equal' | 'greater' | 'concurrent' {
  return VectorClock.fromJSON(a).compare(VectorClock.fromJSON(b));
}

function pickWinner(
  local: { updatedAt?: number; createdBy?: string },
  remote: { updatedAt?: number; createdBy?: string },
): 'local' | 'remote' {
  const lt = local.updatedAt ?? 0;
  const rt = remote.updatedAt ?? 0;
  if (lt !== rt) return rt > lt ? 'remote' : 'local';
  return (remote.createdBy ?? '') > (local.createdBy ?? '') ? 'remote' : 'local';
}

interface Versioned {
  updatedAt?: number;
  createdBy?: string;
  validFrom?: number;
  deletedAt?: number;
}

function resolveConcurrent(local: Versioned, remote: Versioned): 'local' | 'remote' {
  const localDeleted = typeof local.deletedAt === 'number';
  const remoteDeleted = typeof remote.deletedAt === 'number';
  if (localDeleted !== remoteDeleted) return remoteDeleted ? 'remote' : 'local';
  const localFrom = local.validFrom ?? 0;
  const remoteFrom = remote.validFrom ?? 0;
  if (localFrom !== remoteFrom) return remoteFrom > localFrom ? 'remote' : 'local';
  return pickWinner(local, remote);
}

async function commitRemote(
  storage: StorageAdapter,
  event: Event,
  permit: WritePermit,
  projection: ProjectionResult,
  operation = 'apply_remote_event',
): Promise<void> {
  await storage.commitDurableBatch({
    exactEvents: [event],
    ...projection,
    operation,
  }, permit);
}

export interface ApplyRemoteEventOptions {
  /** Set only after SyncManager verified the event signature from an authenticated peer. */
  trustedPeerDeviceId?: string | null;
  /** Optional DeletionLedger for recording remote tombstone deletion evidence. */
  deletionLedger?: {
    available?: boolean;
    initialized?: boolean;
    init?: () => Promise<unknown>;
    appendCommitted: (input: Record<string, unknown>) => Promise<unknown>;
  } | null;
}

type RemoteDeletionLedger = NonNullable<ApplyRemoteEventOptions['deletionLedger']>;

async function resolveRemoteDeletionLedger(
  storage: StorageAdapter,
  options: ApplyRemoteEventOptions,
): Promise<RemoteDeletionLedger | null> {
  const ledger = options.deletionLedger
    ?? (storage as unknown as { deletionLedger?: ApplyRemoteEventOptions['deletionLedger'] }).deletionLedger
    ?? null;
  if (!ledger) return null;
  if (ledger.initialized === false && typeof ledger.init === 'function') await ledger.init();
  if (ledger.available === false) {
    const error = new Error('deletion ledger unavailable') as Error & { code?: string };
    error.code = 'deletion_ledger_unavailable';
    throw error;
  }
  return ledger;
}

async function isResurrectionBlocked(
  storage: StorageAdapter,
  options: ApplyRemoteEventOptions,
  nodeId: string,
  resolvedLedger?: RemoteDeletionLedger | null,
): Promise<boolean> {
  const ledger = resolvedLedger !== undefined
    ? resolvedLedger
    : await resolveRemoteDeletionLedger(storage, options);
  if (!ledger) return false;
  const matches = (ledger as unknown as { matchesDeletion?: (origin: Record<string, unknown>) => { blocked?: boolean } })
    .matchesDeletion;
  if (typeof matches !== 'function') return false;
  if (matches.call(ledger, { recordId: nodeId })?.blocked === true) return true;
  return matches.call(ledger, { detailId: nodeId })?.blocked === true;
}

async function recordRemoteDeletion(
  storage: StorageAdapter,
  event: Event,
  options: ApplyRemoteEventOptions,
  resolvedLedger?: RemoteDeletionLedger | null,
): Promise<void> {
  const ledger = resolvedLedger !== undefined
    ? resolvedLedger
    : await resolveRemoteDeletionLedger(storage, options);
  if (!ledger) return;
  const nodeId = typeof event.data.nodeId === 'string' ? event.data.nodeId : null;
  if (!nodeId) return;
  const eventDeletionTime = typeof event.data.deletionTime === 'number' ? event.data.deletionTime : Date.now();
  let node: Node | null = null;
  try {
    node = await storage.getNode(nodeId);
  } catch {
    node = null;
  }
  const metadata = (node?.metadata && typeof node.metadata === 'object' && !Array.isArray(node.metadata))
    ? node.metadata as Record<string, unknown>
    : {};
  const provenance = (metadata.provenance && typeof metadata.provenance === 'object' && !Array.isArray(metadata.provenance))
    ? metadata.provenance as Record<string, unknown>
    : {};
  const identity = (metadata.idempotency && typeof metadata.idempotency === 'object' && !Array.isArray(metadata.idempotency))
    ? metadata.idempotency as Record<string, unknown>
    : {};
  const internalObject = (metadata.internalObject && typeof metadata.internalObject === 'object' && !Array.isArray(metadata.internalObject))
    ? metadata.internalObject as Record<string, unknown>
    : {};
  const content = (node?.content && typeof node.content === 'object' && !Array.isArray(node.content))
    ? node.content as Record<string, unknown>
    : {};
  const targetType = node?.type === 'detail_record'
    || (metadata.internalObject && typeof metadata.internalObject === 'object' && !Array.isArray(metadata.internalObject)
      && (metadata.internalObject as Record<string, unknown>).kind === 'detail_record')
    ? 'detail' : 'record';
  const domain = normalizeNamespace(node?.namespace ?? event.namespace ?? 'default');
  const threadId = typeof content.threadId === 'string'
    ? content.threadId
    : (typeof internalObject.threadId === 'string'
      ? internalObject.threadId
      : (typeof provenance.threadId === 'string' ? provenance.threadId : undefined));
  const contentHash = typeof metadata.contentHash === 'string'
    ? metadata.contentHash
    : (typeof internalObject.contentHash === 'string'
      ? internalObject.contentHash
      : (typeof content.contentHash === 'string' ? content.contentHash : undefined));
  const clientItemId = typeof metadata.clientItemId === 'string'
    ? metadata.clientItemId
    : (typeof identity.clientItemId === 'string' ? identity.clientItemId : undefined);
  const batchIds: string[] = [];
  if (provenance.extraction && typeof provenance.extraction === 'object' && !Array.isArray(provenance.extraction)) {
    const batchId = (provenance.extraction as Record<string, unknown>).batchId;
    if (typeof batchId === 'string' && batchId.length > 0) batchIds.push(batchId);
  }
  if (typeof provenance.batchId === 'string' && provenance.batchId.length > 0) batchIds.push(provenance.batchId);
  if (typeof metadata.batchId === 'string' && metadata.batchId.length > 0) batchIds.push(metadata.batchId);
  if (typeof identity.batchId === 'string' && identity.batchId.length > 0) batchIds.push(identity.batchId);
  const requestIds: string[] = [];
  if (typeof identity.requestId === 'string' && identity.requestId.length > 0) requestIds.push(identity.requestId);
  if (typeof metadata.requestId === 'string' && metadata.requestId.length > 0) requestIds.push(metadata.requestId);
  const sourceChunkIds: string[] = [];
  if (typeof provenance.sourceChunkId === 'string' && provenance.sourceChunkId.length > 0) {
    sourceChunkIds.push(provenance.sourceChunkId);
  }
  if (Array.isArray(provenance.sourceChunkIds)) {
    for (const value of provenance.sourceChunkIds) {
      if (typeof value === 'string' && value.length > 0) sourceChunkIds.push(value);
    }
  }
  for (const field of ['evidence', 'spans', 'evidenceRefs']) {
    if (!Array.isArray(provenance[field])) continue;
    for (const entry of provenance[field] as unknown[]) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const sourceChunkId = (entry as Record<string, unknown>).sourceChunkId;
        if (typeof sourceChunkId === 'string' && sourceChunkId.length > 0) sourceChunkIds.push(sourceChunkId);
      }
    }
  }
  const deletedAt = node && typeof node.deletedAt === 'number' ? node.deletedAt : eventDeletionTime;
  const recordIds = targetType === 'detail' && Array.isArray(content.recordIds)
    ? content.recordIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  await ledger.appendCommitted({
    operationId: `delop_sync_${event.id}`,
    tombstones: [{
      targetType,
      targetId: nodeId,
      ...(targetType === 'detail' ? { detailId: nodeId } : { recordId: nodeId }),
      ...(targetType === 'detail' && recordIds.length > 0 ? { recordIds: [...new Set(recordIds)] } : {}),
      scope: targetType === 'detail' ? 'detail' : 'record',
      domain,
      ...(threadId ? { threadId } : {}),
      ...(contentHash ? { contentHash, hashKind: targetType === 'detail' ? 'detail_text' : 'record_semantic' } : {}),
      ...(clientItemId ? { clientItemId } : {}),
      ...(batchIds.length > 0 ? { batchIds: [...new Set(batchIds)] } : {}),
      ...(requestIds.length > 0 ? { requestIds: [...new Set(requestIds)] } : {}),
      ...(sourceChunkIds.length > 0 ? { sourceChunkIds: [...new Set(sourceChunkIds)] } : {}),
      origin: {
        source: 'sync',
        ...(options.trustedPeerDeviceId ? { deviceId: options.trustedPeerDeviceId } : {}),
      },
      deletedAt,
      deletedBy: 'sync',
      reason: 'remote_delete',
    }],
  });
}

export async function applyRemoteEvent(
  storage: StorageAdapter,
  event: Event,
  permit: WritePermit,
  options: ApplyRemoteEventOptions = {},
): Promise<ApplyResult> {
  switch (event.type) {
    case 'node_created':
      return applyNodeCreated(storage, event, permit, options);
    case 'node_updated':
      return applyNodeUpdated(storage, event, permit, options);
    case 'node_deleted':
      return applyNodeDeleted(storage, event, permit, options);
    case 'edge_created':
      return applyEdgeCreated(storage, event, permit);
    case 'edge_updated':
      return applyEdgeUpdated(storage, event, permit);
    case 'edge_deleted':
      return applyEdgeDeleted(storage, event, permit);
    case 'tag_added':
      return applyTagAdded(storage, event, permit);
    case 'tag_removed':
      return applyTagRemoved(storage, event, permit);
    case 'internal_object_op': {
      // 不投影任何节点/边；校验 op data invariants 后仅记录 exact event（opRecord 索引由 recovery/index 层维护）
      validateInternalObjectOpData(event.data, { existing: true });
      const result = await storage.commitDurableBatch({
        exactEvents: [event],
        operation: 'apply_remote_internal_object_op',
      }, permit);
      return { status: result.status === 'duplicate' ? 'duplicate' : 'applied' };
    }
    default: {
      const result = await storage.commitDurableBatch({
        exactEvents: [event],
        operation: 'apply_remote_unknown',
      }, permit);
      return { status: result.status === 'duplicate' ? 'duplicate' : 'stale' };
    }
  }
}

// ---------- 节点 ----------

async function applyNodeCreated(
  storage: StorageAdapter,
  event: Event,
  permit: WritePermit,
  options: ApplyRemoteEventOptions = {},
): Promise<ApplyResult> {
  const node = sanitizeNodeForSyncOrigin(event.data.node as Node, options);
  const local = await storage.getNode(node.id);
  if (await isResurrectionBlocked(storage, options, node.id)) {
    await commitRemote(storage, event, permit, {});
    return { status: 'stale' };
  }
  if (!local) {
    await commitRemote(storage, event, permit, { puts: [withEventClock(node, event)] });
    return { status: 'applied' };
  }
  const cmp = compareClocks(event.vectorClock, local.vectorClock ?? {});
  if (cmp === 'greater') {
    await commitRemote(storage, event, permit, { puts: [withEventClock(node, event)] });
    return { status: 'applied' };
  }
  if (cmp === 'less' || cmp === 'equal') {
    await commitRemote(storage, event, permit, {});
    return { status: cmp === 'equal' ? 'duplicate' : 'stale' };
  }
  const winner = resolveConcurrent(local, node);
  const conflict: SyncConflict = {
    eventType: event.type,
    nodeId: node.id,
    localVersion: local,
    remoteEvent: event,
    resolution: 'auto',
    resolvedVersion: winner === 'remote' ? node : local,
  };
  await commitRemote(storage, event, permit, winner === 'remote' ? { puts: [withEventClock(node, event)] } : {});
  return { status: winner === 'remote' ? 'applied' : 'stale', conflict };
}

async function applyNodeUpdated(
  storage: StorageAdapter,
  event: Event,
  permit: WritePermit,
  options: ApplyRemoteEventOptions = {},
): Promise<ApplyResult> {
  const nodeId = event.data.nodeId as string;
  const newVersion = sanitizeNodeForSyncOrigin(event.data.newVersion as Node, options);
  const local = await storage.getNode(nodeId);
  if (await isResurrectionBlocked(storage, options, nodeId)) {
    await commitRemote(storage, event, permit, {});
    return { status: 'stale' };
  }
  if (!local) {
    await commitRemote(storage, event, permit, { puts: [withEventClock(newVersion, event)] });
    return { status: 'applied' };
  }
  const cmp = compareClocks(event.vectorClock, local.vectorClock ?? {});
  if (cmp === 'greater') {
    await commitRemote(storage, event, permit, { puts: [withEventClock(newVersion, event)] });
    return { status: 'applied' };
  }
  if (cmp === 'less' || cmp === 'equal') {
    await commitRemote(storage, event, permit, {});
    return { status: cmp === 'equal' ? 'duplicate' : 'stale' };
  }
  const winner = resolveConcurrent(local, newVersion);
  const conflict: SyncConflict = {
    eventType: event.type,
    nodeId,
    localVersion: local,
    remoteEvent: event,
    resolution: 'auto',
    resolvedVersion: winner === 'remote' ? newVersion : local,
  };
  await commitRemote(storage, event, permit, winner === 'remote' ? { puts: [withEventClock(newVersion, event)] } : {});
  return { status: winner === 'remote' ? 'applied' : 'stale', conflict };
}

async function applyNodeDeleted(
  storage: StorageAdapter,
  event: Event,
  permit: WritePermit,
  options: ApplyRemoteEventOptions = {},
): Promise<ApplyResult> {
  const ledger = await resolveRemoteDeletionLedger(storage, options);
  const nodeId = event.data.nodeId as string;
  const deletionTime = event.data.deletionTime as number;
  const local = await storage.getNode(nodeId);
  if (!local) {
    await commitRemote(storage, event, permit, { puts: [makeNodeTombstone(nodeId, event, deletionTime)] });
    await recordRemoteDeletion(storage, event, options, ledger);
    return { status: 'applied' };
  }
  const cmp = compareClocks(event.vectorClock, local.vectorClock ?? {});
  if (cmp === 'less' || cmp === 'equal') {
    await commitRemote(storage, event, permit, {});
    const current = await storage.getNode(nodeId);
    if (current && typeof current.deletedAt === 'number') {
      await recordRemoteDeletion(storage, event, options, ledger);
    }
    return { status: cmp === 'equal' ? 'duplicate' : 'stale' };
  }
  const tombstone = markNodeDeleted(local, deletionTime, event.vectorClock);
  const conflict: SyncConflict | undefined = cmp === 'concurrent'
    ? {
        eventType: event.type,
        nodeId,
        localVersion: local,
        remoteEvent: event,
        resolution: 'auto',
        resolvedVersion: tombstone,
      }
    : undefined;
  await commitRemote(storage, event, permit, { puts: [tombstone] });
  await recordRemoteDeletion(storage, event, options, ledger);
  return { status: 'applied', conflict };
}

// ---------- 边 ----------

async function applyEdgeCreated(storage: StorageAdapter, event: Event, permit: WritePermit): Promise<ApplyResult> {
  const edge = event.data.edge as Edge;
  const local = await storage.getEdge(edge.id);
  if (!local) {
    await commitRemote(storage, event, permit, { edgePuts: [withEventClock(edge, event)] });
    return { status: 'applied' };
  }
  const cmp = compareClocks(event.vectorClock, local.vectorClock ?? {});
  if (cmp === 'greater') {
    await commitRemote(storage, event, permit, { edgePuts: [withEventClock(edge, event)] });
    return { status: 'applied' };
  }
  if (cmp === 'less' || cmp === 'equal') {
    await commitRemote(storage, event, permit, {});
    return { status: cmp === 'equal' ? 'duplicate' : 'stale' };
  }
  const winner = resolveConcurrent(local, edge);
  const conflict: SyncConflict = {
    eventType: event.type,
    edgeId: edge.id,
    localVersion: local,
    remoteEvent: event,
    resolution: 'auto',
    resolvedVersion: winner === 'remote' ? edge : local,
  };
  await commitRemote(storage, event, permit, winner === 'remote' ? { edgePuts: [withEventClock(edge, event)] } : {});
  return { status: winner === 'remote' ? 'applied' : 'stale', conflict };
}

async function applyEdgeUpdated(storage: StorageAdapter, event: Event, permit: WritePermit): Promise<ApplyResult> {
  const edgeId = event.data.edgeId as string;
  const newVersion = event.data.newVersion as Edge;
  const local = await storage.getEdge(edgeId);
  if (!local) {
    await commitRemote(storage, event, permit, { edgePuts: [withEventClock(newVersion, event)] });
    return { status: 'applied' };
  }
  const cmp = compareClocks(event.vectorClock, local.vectorClock ?? {});
  if (cmp === 'greater') {
    await commitRemote(storage, event, permit, { edgePuts: [withEventClock(newVersion, event)] });
    return { status: 'applied' };
  }
  if (cmp === 'less' || cmp === 'equal') {
    await commitRemote(storage, event, permit, {});
    return { status: cmp === 'equal' ? 'duplicate' : 'stale' };
  }
  const winner = resolveConcurrent(local, newVersion);
  const conflict: SyncConflict = {
    eventType: event.type,
    edgeId,
    localVersion: local,
    remoteEvent: event,
    resolution: 'auto',
    resolvedVersion: winner === 'remote' ? newVersion : local,
  };
  await commitRemote(storage, event, permit, winner === 'remote' ? { edgePuts: [withEventClock(newVersion, event)] } : {});
  return { status: winner === 'remote' ? 'applied' : 'stale', conflict };
}

async function applyEdgeDeleted(storage: StorageAdapter, event: Event, permit: WritePermit): Promise<ApplyResult> {
  const edgeId = event.data.edgeId as string;
  const deletionTime = event.data.deletionTime as number;
  const local = await storage.getEdge(edgeId);
  if (!local) {
    await commitRemote(storage, event, permit, { edgePuts: [makeEdgeTombstone(edgeId, event, deletionTime)] });
    return { status: 'applied' };
  }
  const cmp = compareClocks(event.vectorClock, local.vectorClock ?? {});
  if (cmp === 'less' || cmp === 'equal') {
    await commitRemote(storage, event, permit, {});
    return { status: cmp === 'equal' ? 'duplicate' : 'stale' };
  }
  const tombstone: Edge = {
    ...local,
    deletedAt: deletionTime,
    validTo: deletionTime,
    updatedAt: deletionTime,
    vectorClock: { ...event.vectorClock },
  };
  const conflict: SyncConflict | undefined = cmp === 'concurrent'
    ? {
        eventType: event.type,
        edgeId,
        localVersion: local,
        remoteEvent: event,
        resolution: 'auto',
        resolvedVersion: tombstone,
      }
    : undefined;
  await commitRemote(storage, event, permit, { edgePuts: [tombstone] });
  return { status: 'applied', conflict };
}

// ---------- 标签 ----------

async function applyTagAdded(storage: StorageAdapter, event: Event, permit: WritePermit): Promise<ApplyResult> {
  const nodeId = event.data.nodeId as string;
  const tag = event.data.tag as string;
  const local = await storage.getNode(nodeId);
  if (!local) {
    await commitRemote(storage, event, permit, {});
    return { status: 'stale' };
  }
  if (local.deletedAt) {
    await commitRemote(storage, event, permit, {});
    return { status: 'stale' };
  }
  const cmp = compareClocks(event.vectorClock, local.vectorClock ?? {});
  if (cmp === 'less' || cmp === 'equal') {
    await commitRemote(storage, event, permit, {});
    return { status: cmp === 'equal' ? 'duplicate' : 'stale' };
  }
  const merged = mergeEntityClock(local, event);
  const tags = local.tags ?? [];
  if (tags.includes(tag)) {
    await commitRemote(storage, event, permit, {
      puts: [{ ...local, clocks: { ...merged }, vectorClock: { ...merged } }],
    });
    return { status: 'duplicate' };
  }
  await commitRemote(storage, event, permit, {
    puts: [{ ...local, tags: [...tags, tag], clocks: { ...merged }, vectorClock: { ...merged } }],
  });
  return { status: 'applied' };
}

async function applyTagRemoved(storage: StorageAdapter, event: Event, permit: WritePermit): Promise<ApplyResult> {
  const nodeId = event.data.nodeId as string;
  const tag = event.data.tag as string;
  const local = await storage.getNode(nodeId);
  if (!local) {
    await commitRemote(storage, event, permit, {});
    return { status: 'stale' };
  }
  if (local.deletedAt) {
    await commitRemote(storage, event, permit, {});
    return { status: 'stale' };
  }
  const cmp = compareClocks(event.vectorClock, local.vectorClock ?? {});
  if (cmp === 'less' || cmp === 'equal') {
    await commitRemote(storage, event, permit, {});
    return { status: cmp === 'equal' ? 'duplicate' : 'stale' };
  }
  const merged = mergeEntityClock(local, event);
  const tags = local.tags ?? [];
  if (!tags.includes(tag)) {
    await commitRemote(storage, event, permit, {
      puts: [{ ...local, clocks: { ...merged }, vectorClock: { ...merged } }],
    });
    return { status: 'duplicate' };
  }
  if (cmp === 'concurrent') {
    const resolved: Node = { ...local, clocks: { ...merged }, vectorClock: { ...merged } };
    await commitRemote(storage, event, permit, { puts: [resolved] });
    return {
      status: 'stale',
      conflict: {
        eventType: event.type,
        nodeId,
        localVersion: local,
        remoteEvent: event,
        resolution: 'auto',
        resolvedVersion: resolved,
      },
    };
  }
  await commitRemote(storage, event, permit, {
    puts: [{ ...local, tags: tags.filter((t) => t !== tag), clocks: { ...merged }, vectorClock: { ...merged } }],
  });
  return { status: 'applied' };
}

// ---------- 工具 ----------

function withEventClock<T extends Node | Edge>(entity: T, event: Event): T {
  return { ...entity, clocks: { ...event.vectorClock }, vectorClock: { ...event.vectorClock } };
}

function mergeEntityClock(entity: Node | Edge, event: Event): Clock {
  const merged = VectorClock.fromJSON((entity.vectorClock ?? {}) as Clock);
  merged.merge(VectorClock.fromJSON(event.vectorClock ?? {}));
  return merged.toJSON();
}

function markNodeDeleted(node: Node, deletionTime: number, clock: Clock): Node {
  return {
    ...node,
    deletedAt: deletionTime,
    validTo: deletionTime,
    updatedAt: deletionTime,
    vectorClock: { ...clock },
  };
}

function makeNodeTombstone(nodeId: string, event: Event, deletionTime: number): Node {
  return {
    id: nodeId,
    type: 'tombstone',
    content: {},
    labels: [],
    createdBy: event.author,
    signature: '',
    createdAt: deletionTime,
    updatedAt: deletionTime,
    validFrom: 0,
    validTo: deletionTime,
    deletedAt: deletionTime,
    tags: [],
    namespace: normalizeNamespace(event.namespace),
    vectorClock: { ...event.vectorClock },
  };
}

function makeEdgeTombstone(edgeId: string, event: Event, deletionTime: number): Edge {
  return {
    id: edgeId,
    type: 'tombstone',
    source: '',
    target: '',
    relation: 'tombstone',
    createdBy: event.author,
    signature: '',
    createdAt: deletionTime,
    updatedAt: deletionTime,
    labels: [],
    validFrom: 0,
    validTo: deletionTime,
    deletedAt: deletionTime,
    namespace: normalizeNamespace(event.namespace),
    vectorClock: { ...event.vectorClock },
  };
}
