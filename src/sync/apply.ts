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
import { createHash } from 'node:crypto';
import { SyncError } from '../errors.js';

export interface DeletionEvaluationLike {
  action?: string;
  code?: string;
  httpStatus?: number;
  status?: number;
  state?: string;
  matchedClass?: string;
  retryable?: boolean;
  ledgerState?: string;
  [key: string]: unknown;
}

export interface DeletionGuardLike {
  refreshIfFileChanged?: () => unknown;
  evaluateDeletion: (
    rawOrigin: Record<string, unknown>,
    guardCtx?: Record<string, unknown>,
  ) => DeletionEvaluationLike;
  beginSyncNodeDeleted?: (event: Event, context?: Record<string, unknown>) => unknown;
  finishSyncNodeDeleted?: (event: Event, context?: Record<string, unknown>) => unknown;
  abortSyncNodeDeleted?: (event: Event, context?: Record<string, unknown>) => unknown;
  attachStorage?: (storage: StorageAdapter | object) => unknown;
  attachIdentity?: (options: Record<string, unknown>) => unknown;
  prepare?: () => Promise<unknown>;
  recordSnapshotTombstones?: (
    nodes: Node[],
    storage: StorageAdapter,
    trustedPeerDeviceId?: string | null,
  ) => Promise<unknown> | unknown;
  [key: string]: unknown;
}

const boundGuards = new WeakMap<object, DeletionGuardLike>();
const requiredGuards = new WeakSet<object>();

function guardKey(storage: StorageAdapter | object | null | undefined): object | null {
  if (storage && (typeof storage === 'object' || typeof storage === 'function')) return storage as object;
  return null;
}

export function bindDeletionGuard(storage: StorageAdapter | object, handle: DeletionGuardLike): void {
  const key = guardKey(storage);
  if (!key) throw new SyncError('invalid deletion guard storage', 'deletion_guard_invalid');
  if (!handle || typeof handle !== 'object' || typeof handle.evaluateDeletion !== 'function') {
    throw new SyncError('invalid deletion guard handle', 'deletion_guard_invalid');
  }
  boundGuards.set(key, handle);
  requiredGuards.add(key);
  if (typeof handle.attachStorage === 'function') {
    handle.attachStorage(storage);
  }
}

export function requireDeletionGuard(storage: StorageAdapter | object): void {
  const key = guardKey(storage);
  if (key) requiredGuards.add(key);
}

export function getBoundDeletionGuard(storage: StorageAdapter | object | null | undefined): DeletionGuardLike | undefined {
  const key = guardKey(storage);
  return key ? boundGuards.get(key) : undefined;
}

export function isDeletionGuardRequired(storage: StorageAdapter | object | null | undefined): boolean {
  const key = guardKey(storage);
  return key ? requiredGuards.has(key) : false;
}

function syncIsPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function syncIsSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0);
}

function syncIsSafeTime(value: unknown): value is number {
  return syncIsSafeInt(value) && value >= 0;
}

function syncSafeStr(value: unknown, max = 256): string | undefined {
  return typeof value === 'string' && value.length >= 1 && value.length <= max ? value : undefined;
}

const SYNC_DOMAIN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

function syncNormalizeDomainValue(value: unknown): string | undefined {
  return typeof value === 'string' && SYNC_DOMAIN_PATTERN.test(value) ? value : undefined;
}

function syncUtf8Compare(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function syncUniqSorted(list: unknown[], maxLen = 256): string[] {
  const set = new Set<string>();
  for (const entry of list) {
    const s = syncSafeStr(entry, maxLen);
    if (s !== undefined) set.add(s);
  }
  return [...set].sort(syncUtf8Compare);
}

function syncSha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function syncHasLoneSurrogate(value: string): boolean {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value);
}

function syncCanonicalJsonStrict(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!syncIsSafeInt(value)) throw new SyncError('canonical integer error', 'VALIDATION_INVALID_NODE');
    return String(value);
  }
  if (t === 'string') {
    const str = value as string;
    if (syncHasLoneSurrogate(str)) throw new SyncError('canonical string error', 'VALIDATION_INVALID_NODE');
    return JSON.stringify(str);
  }
  if (Array.isArray(value)) return `[${value.map(syncCanonicalJsonStrict).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort(syncUtf8Compare);
    return `{${keys.map((key) => `${JSON.stringify(key)}:${syncCanonicalJsonStrict(record[key])}`).join(',')}}`;
  }
  throw new SyncError('canonical unsupported type', 'VALIDATION_INVALID_NODE');
}

function syncComputeTypedHash(hashKind: string, input: unknown): string | undefined {
  if (hashKind === 'chunk_text') {
    if (typeof input !== 'string') return undefined;
    if (/^[0-9a-f]{64}$/.test(input)) return input;
    return syncSha256Hex(input);
  }
  if (hashKind === 'detail_text') {
    if (typeof input !== 'string') return undefined;
    if (/^sha256:[0-9a-f]{64}$/.test(input)) return input;
    return `sha256:${syncSha256Hex(input)}`;
  }
  if (hashKind === 'record_semantic') {
    if (!syncIsPlainObject(input)) return undefined;
    try {
      return `sha256:${syncSha256Hex(syncCanonicalJsonStrict(input))}`;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function syncIsTypedHashFormat(hashKind: string, value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (hashKind === 'chunk_text') return /^[0-9a-f]{64}$/.test(value);
  if (hashKind === 'detail_text' || hashKind === 'record_semantic') return /^sha256:[0-9a-f]{64}$/.test(value);
  return false;
}

function syncPushStrings(out: string[], value: unknown, maxLen = 256): void {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const s = syncSafeStr(entry, maxLen);
      if (s !== undefined) out.push(s);
    }
    return;
  }
  const s = syncSafeStr(value, maxLen);
  if (s !== undefined) out.push(s);
}

function syncCollectChunks(out: string[], container: unknown): void {
  if (!syncIsPlainObject(container)) return;
  syncPushStrings(out, container.sourceChunkId, 256);
  syncPushStrings(out, container.sourceChunkIds, 256);
  syncPushStrings(out, container.stagingChunkId, 256);
  syncPushStrings(out, container.stagingChunkIds, 256);
  for (const field of ['evidence', 'spans', 'evidenceRefs']) {
    const list = container[field];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (syncIsPlainObject(entry)) syncPushStrings(out, entry.sourceChunkId, 256);
    }
  }
  if (syncIsPlainObject(container.detailRef)) syncPushStrings(out, container.detailRef.sourceChunkId, 256);
}

function syncExtractClientItemId(metadata: unknown): string | undefined {
  if (!syncIsPlainObject(metadata)) return undefined;
  const idem = syncIsPlainObject(metadata.idempotency) ? metadata.idempotency : undefined;
  const values = [metadata.clientItemId, idem ? idem.clientItemId : undefined];
  for (const value of values) {
    const s = syncSafeStr(value, 256);
    if (s !== undefined) return s;
  }
  return undefined;
}

function syncOmitUndefined<T extends Record<string, unknown>>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (value[key] !== undefined) out[key] = value[key];
  }
  return out as T;
}

function syncEarliestValid(...values: unknown[]): number | undefined {
  let min: number | undefined;
  for (const value of values) {
    if (!syncIsSafeTime(value)) continue;
    if (min === undefined || value < min) min = value;
  }
  return min;
}

function syncNodeHash(
  node: Record<string, unknown>,
  content: Record<string, unknown>,
  meta: Record<string, unknown>,
  detail: boolean,
): { hashKind?: string; contentHash?: string } {
  if (detail) {
    const text = typeof content.text === 'string'
      ? content.text
      : (typeof content.content === 'string' ? content.content : undefined);
    if (text !== undefined) return { hashKind: 'detail_text', contentHash: syncComputeTypedHash('detail_text', text) ?? '' };
  } else {
    const kind = typeof node.type === 'string' ? node.type : 'record';
    const hashContent = kind === 'observation' && syncIsPlainObject(content) ? { content: content.content } : content;
    const input: Record<string, unknown> = { kind, content: hashContent };
    if (syncIsSafeTime(node.validFrom)) input.validFrom = node.validFrom;
    const computed = syncComputeTypedHash('record_semantic', input);
    if (computed !== undefined) return { hashKind: 'record_semantic', contentHash: computed };
  }
  if (typeof meta.hashKind === 'string' && ['chunk_text', 'detail_text', 'record_semantic'].includes(meta.hashKind)
    && syncIsTypedHashFormat(meta.hashKind, meta.contentHash)) {
    return { hashKind: meta.hashKind, contentHash: meta.contentHash as string };
  }
  return {};
}

export function collectSyncNodeOrigin(node: Node | Record<string, unknown>): Record<string, unknown> {
  const n = syncIsPlainObject(node) ? node : {};
  const meta = syncIsPlainObject(n.metadata) ? n.metadata : {};
  const prov = syncIsPlainObject(meta.provenance) ? meta.provenance : {};
  const internal = syncIsPlainObject(meta.internalObject) ? meta.internalObject : {};
  const idem = syncIsPlainObject(meta.idempotency) ? meta.idempotency : {};
  const content = syncIsPlainObject(n.content) ? n.content : {};
  const detail = n.type === 'detail_record' || internal.kind === 'detail_record';
  const batchIds: string[] = [];
  syncPushStrings(batchIds, syncIsPlainObject(prov.extraction) ? prov.extraction.batchId : undefined, 256);
  syncPushStrings(batchIds, prov.batchId, 256);
  syncPushStrings(batchIds, meta.batchId, 256);
  syncPushStrings(batchIds, idem.batchId, 256);
  const requestIds: string[] = [];
  syncPushStrings(requestIds, idem.requestId, 256);
  syncPushStrings(requestIds, meta.requestId, 256);
  syncPushStrings(requestIds, prov.requestId, 256);
  const sourceChunkIds: string[] = [];
  syncCollectChunks(sourceChunkIds, prov);
  syncCollectChunks(sourceChunkIds, meta);
  const threadId = syncSafeStr(content.threadId, 160)
    ?? syncSafeStr(internal.threadId, 160)
    ?? syncSafeStr(prov.threadId, 160);
  const domain = syncNormalizeDomainValue(n.namespace);
  const clientItemId = syncExtractClientItemId(meta) ?? syncSafeStr(idem.clientItemId, 256);
  const id = syncSafeStr(n.id, 256);
  const out: Record<string, unknown> = {
    domain,
    threadId,
    clientItemId,
    batchIds: syncUniqSorted(batchIds),
    requestIds: syncUniqSorted(requestIds),
    sourceChunkIds: syncUniqSorted(sourceChunkIds).slice(0, 128),
    createdAt: syncIsSafeTime(n.createdAt) ? n.createdAt : undefined,
    explicit: false,
    b1: prov.evidenceVersion === 1,
  };
  if (detail) {
    out.detailId = id;
    const related: string[] = [];
    syncPushStrings(related, content.recordIds, 256);
    syncPushStrings(related, internal.recordIds, 256);
    out.relatedRecordIds = syncUniqSorted(related);
  } else if (id !== undefined) {
    out.recordId = id;
  }
  const hash = syncNodeHash(n, content, meta, detail);
  if (hash.hashKind !== undefined && hash.contentHash !== undefined) {
    out.hashKind = hash.hashKind;
    out.contentHash = hash.contentHash;
  }
  return syncOmitUndefined(out);
}

export function buildSyncOriginAndNodeFromEvent(
  event: Event,
  options?: { trustedPeerDeviceId?: string | null; [key: string]: unknown } | ApplyRemoteEventOptions,
): { sanitizedNode: Node; o: Record<string, unknown> } {
  const ev = (event ?? {}) as Event;
  const data = syncIsPlainObject(ev.data) ? ev.data : {};
  const rawNode = ev.type === 'node_created'
    ? data.node
    : (ev.type === 'node_updated' ? data.newVersion : undefined);
  const optRecord = (options ?? {}) as { trustedPeerDeviceId?: string | null; [key: string]: unknown };
  const effOptions: { trustedPeerDeviceId?: string | null } = { ...optRecord };
  if (effOptions.trustedPeerDeviceId === undefined) {
    effOptions.trustedPeerDeviceId = typeof ev.author === 'string' ? ev.author : null;
  }
  if (!rawNode || typeof rawNode !== 'object') {
    return { sanitizedNode: undefined as unknown as Node, o: {} };
  }
  const sanitizedNode = sanitizeNodeForSyncOrigin(rawNode as Node, effOptions);
  const o = collectSyncNodeOrigin(sanitizedNode);
  const rawNodeNamespace = typeof (sanitizedNode as { namespace?: unknown }).namespace === 'string'
    ? (sanitizedNode as { namespace: string }).namespace
    : '';
  const domain = syncNormalizeDomainValue(rawNodeNamespace) ?? syncNormalizeDomainValue(ev.namespace);
  if (domain !== undefined) o.domain = domain;
  else delete o.domain;
  if (ev.type === 'node_updated') {
    const targetId = syncSafeStr(data.nodeId, 256) ?? syncSafeStr(sanitizedNode.id, 256);
    if (targetId !== undefined) {
      if (o.detailId !== undefined) o.detailId = targetId;
      else o.recordId = targetId;
    }
  } else if (ev.type === 'node_created') {
    const id = syncSafeStr(sanitizedNode.id, 256);
    if (id !== undefined) {
      if (o.detailId !== undefined) o.detailId = id;
      else o.recordId = id;
    }
  }
  const metadata = syncIsPlainObject(sanitizedNode.metadata) ? sanitizedNode.metadata : {};
  const prov = syncIsPlainObject(metadata.provenance) ? metadata.provenance : {};
  const evidence = Array.isArray(prov.evidence) ? prov.evidence : [];
  const earliest = syncEarliestValid(
    sanitizedNode.createdAt,
    prov.at,
    ...evidence.map((entry) => (syncIsPlainObject(entry) ? entry.at : undefined)),
  );
  if (earliest !== undefined) o.createdAt = earliest;
  else delete o.createdAt;
  return { sanitizedNode, o: syncOmitUndefined(o) };
}

export interface SyncEventLocalFacts {
  eventAlreadyHeld: boolean;
  targetExistedLocally: boolean;
  clientItemSeenBefore: boolean;
  targetLocalDeleted: boolean;
  causalNewerThanLocal: boolean;
  clientItemMatchesLocalLive: boolean;
  isDetail: boolean;
  allParentsLive: boolean;
  parentRecordDeleted?: boolean;
}

export function buildSyncEventGuardProof(
  localFacts: SyncEventLocalFacts | Record<string, unknown>,
  event: Event,
  _o: Record<string, unknown> | undefined,
  _sanitizedNode: Node | undefined,
  signatureVerified: boolean,
): Record<string, unknown> {
  const lf = syncIsPlainObject(localFacts) ? localFacts : {};
  const ev = (event ?? {}) as Event;
  const clock = syncIsPlainObject(ev.vectorClock) ? ev.vectorClock : {};
  return {
    mode: 'sync_event',
    signatureVerified: signatureVerified === true,
    eventAlreadyHeld: lf.eventAlreadyHeld === true,
    eventAuthor: typeof ev.author === 'string' ? ev.author : '',
    eventVectorClock: { ...clock },
    eventKind: typeof ev.type === 'string' ? ev.type : '',
    targetExistedLocally: lf.targetExistedLocally === true,
    clientItemSeenBefore: lf.clientItemSeenBefore === true,
    targetLocalDeleted: lf.targetLocalDeleted === true,
    causalNewerThanLocal: lf.causalNewerThanLocal === true,
    clientItemMatchesLocalLive: lf.clientItemMatchesLocalLive === true,
    isDetail: lf.isDetail === true,
    allParentsLive: lf.allParentsLive === true,
  };
}

function syncClocksCausalNewer(eventClock: Record<string, unknown>, localClock: Record<string, unknown>): boolean {
  const keys = new Set<string>([...Object.keys(eventClock), ...Object.keys(localClock)]);
  let strictlyGreater = false;
  for (const key of keys) {
    const evRaw = eventClock[key];
    const lvRaw = localClock[key];
    if (evRaw !== undefined && !syncIsSafeInt(evRaw)) return false;
    if (lvRaw !== undefined && !syncIsSafeInt(lvRaw)) return false;
    const ev = evRaw ?? 0;
    const lv = lvRaw ?? 0;
    if (ev < lv) return false;
    if (ev > lv) strictlyGreater = true;
  }
  return strictlyGreater;
}

function syncNodeIsDetail(node: Node | null | undefined): boolean {
  if (!node) return false;
  if (node.type === 'detail_record') return true;
  const meta = syncIsPlainObject(node.metadata) ? node.metadata : {};
  const internal = syncIsPlainObject(meta.internalObject) ? meta.internalObject : {};
  return internal.kind === 'detail_record';
}

async function syncComputeLocalFacts(
  storage: StorageAdapter,
  event: Event,
  o: Record<string, unknown>,
  sanitizedNode: Node | undefined,
): Promise<{ localFacts: SyncEventLocalFacts; local: Node | null; targetId: string | undefined }> {
  let eventAlreadyHeld = true;
  try {
    if (typeof storage.getEvent === 'function') {
      eventAlreadyHeld = Boolean(await storage.getEvent(event.id));
    }
  } catch {
    eventAlreadyHeld = true;
  }
  const data = syncIsPlainObject(event.data) ? event.data : {};
  const targetId = event.type === 'node_created'
    ? syncSafeStr(sanitizedNode ? sanitizedNode.id : undefined, 256)
    : (syncSafeStr(data.nodeId, 256) ?? syncSafeStr(sanitizedNode ? sanitizedNode.id : undefined, 256));
  let local: Node | null = null;
  if (targetId !== undefined) {
    try {
      local = await storage.getNode(targetId);
    } catch {
      throw new SyncError('deletion ledger unavailable', 'deletion_ledger_unavailable');
    }
  }
  const targetExistedLocally = Boolean(local);
  const targetLocalDeleted = Boolean(local && (local.deletedAt !== undefined || local.type === 'tombstone'));
  const clientItemId = syncSafeStr(o.clientItemId, 256);
  let clientItemSeenBefore = false;
  if (clientItemId !== undefined) {
    try {
      const nodes = await storage.listNodes();
      clientItemSeenBefore = nodes.some((node) => syncExtractClientItemId(node.metadata) === clientItemId);
    } catch {
      clientItemSeenBefore = true;
    }
  }
  const localLive = Boolean(local && !targetLocalDeleted);
  const localClock = local && syncIsPlainObject(local.vectorClock) ? local.vectorClock : {};
  const causalNewerThanLocal = localLive
    && syncClocksCausalNewer(syncIsPlainObject(event.vectorClock) ? event.vectorClock : {}, localClock);
  const clientItemMatchesLocalLive = localLive && clientItemId !== undefined
    && syncExtractClientItemId(local ? local.metadata : undefined) === clientItemId;
  const isDetail = syncNodeIsDetail(local) || syncNodeIsDetail(sanitizedNode ?? null);
  let allParentsLive = true;
  let parentRecordDeleted = false;
  if (isDetail) {
    const parentIds: string[] = [];
    if (sanitizedNode) {
      const content = syncIsPlainObject(sanitizedNode.content) ? sanitizedNode.content : {};
      syncPushStrings(parentIds, content.recordIds, 256);
      const meta = syncIsPlainObject(sanitizedNode.metadata) ? sanitizedNode.metadata : {};
      const internal = syncIsPlainObject(meta.internalObject) ? meta.internalObject : {};
      syncPushStrings(parentIds, internal.recordIds, 256);
    }
    for (const parentId of syncUniqSorted(parentIds)) {
      let parent: Node | null = null;
      try {
        parent = await storage.getNode(parentId);
      } catch {
        throw new SyncError('deletion ledger unavailable', 'deletion_ledger_unavailable');
      }
      const parentDeleted = Boolean(parent && (parent.deletedAt !== undefined || parent.type === 'tombstone'));
      if (parentDeleted) parentRecordDeleted = true;
      if (!parent || parentDeleted) allParentsLive = false;
    }
  }
  return {
    localFacts: {
      eventAlreadyHeld,
      targetExistedLocally,
      clientItemSeenBefore,
      targetLocalDeleted,
      causalNewerThanLocal,
      clientItemMatchesLocalLive,
      isDetail,
      allParentsLive,
      parentRecordDeleted,
    },
    local,
    targetId,
  };
}

interface SyncGuardRouteOutcome {
  outcome: string;
  reason?: string;
  code?: string;
  state?: string;
}

function syncRouteOutcome(evaluation: DeletionEvaluationLike): SyncGuardRouteOutcome {
  const unavailable = evaluation.action === 'unavailable' || evaluation.code === 'deletion_ledger_unavailable';
  const block = evaluation.action === 'block';
  const pending = evaluation.state === 'pending_intent';
  if (unavailable) return { outcome: 'sync_throw_retryable', reason: 'deletion_ledger_unavailable' };
  if (block) {
    if (pending) return { outcome: 'sync_throw_retryable', reason: 'deletion_intent_pending' };
    return { outcome: 'sync_stale_exactEvents_conflict', code: evaluation.code, state: evaluation.state };
  }
  return { outcome: 'sync_apply' };
}

function syncGuardThrow(outcome: SyncGuardRouteOutcome): SyncError {
  if (outcome.reason === 'deletion_intent_pending') {
    return new SyncError('deletion intent pending', 'deletion_intent_pending');
  }
  return new SyncError('deletion ledger unavailable', 'deletion_ledger_unavailable');
}

async function evaluateSyncLiveNodeGuard(
  guard: DeletionGuardLike,
  storage: StorageAdapter,
  event: Event,
  options: ApplyRemoteEventOptions,
): Promise<{
  sanitizedNode: Node;
  o: Record<string, unknown>;
  local: Node | null;
  targetId: string | undefined;
  outcome: SyncGuardRouteOutcome;
}> {
  const { sanitizedNode, o } = buildSyncOriginAndNodeFromEvent(event, options);
  if (!sanitizedNode) throw new SyncError('invalid sync event node', 'SYNC_INVALID_EVENT');
  const { localFacts, local, targetId } = await syncComputeLocalFacts(storage, event, o, sanitizedNode);
  const proof = buildSyncEventGuardProof(
    localFacts,
    event,
    o,
    sanitizedNode,
    options.signatureVerified === true,
  );
  if (typeof guard.refreshIfFileChanged === 'function') await guard.refreshIfFileChanged();
  const evaluation = guard.evaluateDeletion(o, {
    mode: 'sync_event',
    proof,
    ...(localFacts.parentRecordDeleted === true ? { parentRecordDeleted: true } : {}),
  });
  const outcome = syncRouteOutcome(evaluation);
  return { sanitizedNode, o, local, targetId, outcome };
}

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
  /** W2 sync deletion guard injection (optional; bound WeakMap guard still applies). */
  deletionGuard?: DeletionGuardLike;
  /** W2 fail-closed requirement when guard is not bound. */
  deletionGuardRequired?: boolean;
  /** W2 proof flag: signature/trust verification outcome for this event. */
  signatureVerified?: boolean;
}

export async function applyRemoteEvent(
  storage: StorageAdapter,
  event: Event,
  permit: WritePermit,
  options: ApplyRemoteEventOptions = {},
): Promise<ApplyResult> {
  const g = (options && options.deletionGuard) || getBoundDeletionGuard(storage);
  const req = isDeletionGuardRequired(storage) || options?.deletionGuardRequired === true;
  if (!g && req) throw new SyncError('deletion ledger unavailable', 'deletion_ledger_unavailable');
  switch (event.type) {
    case 'node_created':
      return applyNodeCreated(storage, event, permit, options, g);
    case 'node_updated':
      return applyNodeUpdated(storage, event, permit, options, g);
    case 'node_deleted':
      return applyNodeDeleted(storage, event, permit, g, options);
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
  guard?: DeletionGuardLike,
): Promise<ApplyResult> {
  let node: Node;
  let local: Node | null;
  if (guard) {
    const guarded = await evaluateSyncLiveNodeGuard(guard, storage, event, options);
    if (guarded.outcome.outcome === 'sync_throw_retryable') throw syncGuardThrow(guarded.outcome);
    if (guarded.outcome.outcome === 'sync_stale_exactEvents_conflict') {
      await commitRemote(storage, event, permit, {});
      return {
        status: 'stale',
        conflict: {
          eventType: event.type,
          nodeId: guarded.targetId ?? guarded.sanitizedNode.id,
          localVersion: guarded.local,
          remoteEvent: event,
          resolution: 'auto',
        },
      };
    }
    node = guarded.sanitizedNode;
    local = guarded.local;
  } else {
    node = sanitizeNodeForSyncOrigin(event.data.node as Node, options);
    local = await storage.getNode(node.id);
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
  guard?: DeletionGuardLike,
): Promise<ApplyResult> {
  const nodeId = event.data.nodeId as string;
  let newVersion: Node;
  let local: Node | null;
  if (guard) {
    const guarded = await evaluateSyncLiveNodeGuard(guard, storage, event, options);
    if (guarded.outcome.outcome === 'sync_throw_retryable') throw syncGuardThrow(guarded.outcome);
    if (guarded.outcome.outcome === 'sync_stale_exactEvents_conflict') {
      await commitRemote(storage, event, permit, {});
      return {
        status: 'stale',
        conflict: {
          eventType: event.type,
          nodeId: guarded.targetId ?? nodeId,
          localVersion: guarded.local,
          remoteEvent: event,
          resolution: 'auto',
        },
      };
    }
    newVersion = guarded.sanitizedNode;
    local = guarded.local;
  } else {
    newVersion = sanitizeNodeForSyncOrigin(event.data.newVersion as Node, options);
    local = await storage.getNode(nodeId);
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

function applyDeletionMirrorMetadata(tombstone: Node, event: Event): Node {
  const data = syncIsPlainObject(event.data) ? event.data : {};
  const mirror: Record<string, unknown> = {};
  if (syncIsPlainObject(data.deletionScopeV1)) {
    mirror.deletionScopeV1 = { ...data.deletionScopeV1, evidenceEventIds: [event.id] };
  }
  if (syncIsPlainObject(data.deletionOriginV1)) {
    mirror.deletionOriginV1 = { ...data.deletionOriginV1, evidenceEventIds: [event.id] };
  }
  if (Object.keys(mirror).length === 0) return tombstone;
  return {
    ...tombstone,
    metadata: {
      ...(syncIsPlainObject(tombstone.metadata) ? tombstone.metadata : {}),
      ...mirror,
    },
  };
}

async function applyNodeDeleted(
  storage: StorageAdapter,
  event: Event,
  permit: WritePermit,
  guard?: DeletionGuardLike,
  options: ApplyRemoteEventOptions = {},
): Promise<ApplyResult> {
  const nodeId = event.data.nodeId as string;
  const deletionTime = event.data.deletionTime as number;
  const local = await storage.getNode(nodeId);
  const signatureVerified = options.signatureVerified === true;
  const abortConfirmedZero = async (before: Node | null): Promise<void> => {
    if (!guard || typeof guard.abortSyncNodeDeleted !== 'function') return;
    try {
      const after = await storage.getNode(nodeId);
      const eventStored = typeof storage.getEvent === 'function'
        ? Boolean(await storage.getEvent(event.id))
        : false;
      const unchanged = before
        ? (after ? after.deletedAt === before.deletedAt && after.updatedAt === before.updatedAt : false)
        : (!after && !eventStored);
      if (unchanged) await guard.abortSyncNodeDeleted(event, { local: before, signatureVerified });
    } catch {
      // leave pending intent for recovery; do not mask the original failure
    }
  };
  if (!local) {
    if (guard && typeof guard.beginSyncNodeDeleted === 'function') {
      await guard.beginSyncNodeDeleted(event, { local: null, signatureVerified });
    }
    let tombstone = makeNodeTombstone(nodeId, event, deletionTime);
    if (guard) tombstone = applyDeletionMirrorMetadata(tombstone, event);
    try {
      await commitRemote(storage, event, permit, { puts: [tombstone] });
    } catch {
      await abortConfirmedZero(null);
      throw new SyncError('graph commit failed', 'deletion_ledger_unavailable');
    }
    if (guard && typeof guard.addExternalTombstone === 'function') {
      await guard.addExternalTombstone(tombstone, event);
    }
    if (guard && typeof guard.finishSyncNodeDeleted === 'function') {
      await guard.finishSyncNodeDeleted(event, { local: tombstone, signatureVerified });
    }
    if (guard && typeof guard.addExternalTombstone === 'function') {
      await guard.addExternalTombstone(tombstone, event);
    }
    return { status: 'applied' };
  }
  const cmp = compareClocks(event.vectorClock, local.vectorClock ?? {});
  if (cmp === 'less') {
    await commitRemote(storage, event, permit, {});
    return { status: 'stale' };
  }
  if (cmp === 'equal') {
    if (guard && typeof guard.beginSyncNodeDeleted === 'function') {
      await guard.beginSyncNodeDeleted(event, { local, signatureVerified });
    }
    await commitRemote(storage, event, permit, {});
    if (guard && typeof guard.addExternalTombstone === 'function') {
      await guard.addExternalTombstone(local, event);
    }
    if (guard && typeof guard.finishSyncNodeDeleted === 'function') {
      await guard.finishSyncNodeDeleted(event, { local, signatureVerified });
    }
    if (guard && typeof guard.addExternalTombstone === 'function') {
      await guard.addExternalTombstone(local, event);
    }
    return { status: 'duplicate' };
  }
  if (guard && typeof guard.beginSyncNodeDeleted === 'function') {
    await guard.beginSyncNodeDeleted(event, { local, signatureVerified });
  }
  let tombstone = markNodeDeleted(local, deletionTime, event.vectorClock);
  if (guard) tombstone = applyDeletionMirrorMetadata(tombstone, event);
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
  try {
    await commitRemote(storage, event, permit, { puts: [tombstone] });
  } catch {
    await abortConfirmedZero(local);
    throw new SyncError('graph commit failed', 'deletion_ledger_unavailable');
  }
  if (guard && typeof guard.addExternalTombstone === 'function') {
    await guard.addExternalTombstone(tombstone, event);
  }
  if (guard && typeof guard.finishSyncNodeDeleted === 'function') {
    await guard.finishSyncNodeDeleted(event, { local: tombstone, signatureVerified });
  }
  if (guard && typeof guard.addExternalTombstone === 'function') {
    await guard.addExternalTombstone(tombstone, event);
  }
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
