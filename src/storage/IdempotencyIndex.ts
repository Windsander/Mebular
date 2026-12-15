// In-memory idempotency marker / internal_object_op / Supersession indexes（带 builtStorageEpoch）。
// 这些索引是派生缓存，不是权威；任何判定前必须校验 builtStorageEpoch 与 durable
// storageWriteEpoch 一致，不一致则从 durable fresh view 重建/直查。

import { DurableBatchError, type StorageAdapter, type InternalObjectOpData } from './StorageAdapter.js';
import type { Node, Event } from '../types/index.js';
import { validateInternalObjectOpData } from './internal-objects.js';

export interface MarkerEntry {
  nodeId: string;
  requestHash: string;
  status: 'active' | 'deleted';
  marker: Record<string, unknown>;
  /** replay 需要用到的 marker node 最终字段（update 响应的 updatedAt/validTo）。 */
  nodeUpdatedAt: number | null;
  nodeValidTo: number | null;
}

export function markerOfNode(node: Node | null | undefined): Record<string, unknown> | null {
  const marker = node?.metadata?.idempotency;
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return null;
  const record = marker as Record<string, unknown>;
  if (typeof record.scopeHash !== 'string' || typeof record.requestHash !== 'string') return null;
  return record;
}

export class IdempotencyMarkerIndex {
  builtStorageEpoch = -1;
  readonly entries = new Map<string, MarkerEntry>();
  readonly entriesByScope = new Map<string, MarkerEntry[]>();
  private readonly nodeToScope = new Map<string, string>();

  clear(): void {
    this.entries.clear();
    this.entriesByScope.clear();
    this.nodeToScope.clear();
    this.builtStorageEpoch = -1;
  }

  async rebuild(storage: StorageAdapter): Promise<this> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const view = await storage.beginConsistentRead();
      try {
        const nodes = await view.listNodes();
        const meta = await view.getStorageMeta();
        const metaEpoch = typeof meta.storageWriteEpoch === 'number' ? meta.storageWriteEpoch : 0;
        if (metaEpoch !== view.frozenEpoch) {
          await view.end().catch(() => undefined);
          continue;
        }
        const next = new Map<string, MarkerEntry>();
        for (const node of nodes) {
          const marker = markerOfNode(node);
          if (!marker) continue;
          const scopeHash = String(marker.scopeHash);
          next.set(scopeHash, {
            nodeId: node.id,
            requestHash: String(marker.requestHash),
            status: node.deletedAt ? 'deleted' : 'active',
            marker: { ...marker },
            nodeUpdatedAt: typeof node.updatedAt === 'number' ? node.updatedAt : null,
            nodeValidTo: typeof node.validTo === 'number' ? node.validTo : null,
          });
        }
        const end = await view.end();
        if (!end.consistent || end.epoch !== view.frozenEpoch) continue;
        const nextByScope = new Map<string, MarkerEntry[]>();
        const nextNodeScope = new Map<string, string>();
        for (const node of nodes) {
          const marker = markerOfNode(node);
          if (!marker) continue;
          const scope = String(marker.scopeHash);
          const entry: MarkerEntry = {
            nodeId: node.id,
            requestHash: String(marker.requestHash),
            status: node.deletedAt ? 'deleted' : 'active',
            marker: { ...marker },
            nodeUpdatedAt: typeof node.updatedAt === 'number' ? node.updatedAt : null,
            nodeValidTo: typeof node.validTo === 'number' ? node.validTo : null,
          };
          const list = nextByScope.get(scope) ?? [];
          const existingIndex = list.findIndex((item) => item.nodeId === entry.nodeId);
          if (existingIndex >= 0) list[existingIndex] = entry;
          else list.push(entry);
          nextByScope.set(scope, list);
          nextNodeScope.set(node.id, scope);
        }
        this.entries.clear();
        this.entriesByScope.clear();
        this.nodeToScope.clear();
        for (const [key, value] of next) this.entries.set(key, value);
        for (const [key, list] of nextByScope) this.entriesByScope.set(key, list);
        for (const [nodeId, scope] of nextNodeScope) this.nodeToScope.set(nodeId, scope);
        this.builtStorageEpoch = view.frozenEpoch;
        return this;
      } catch (error) {
        try { await view.end(); } catch { /* ignore */ }
        throw error;
      }
    }
    this.clear();
    throw new DurableBatchError('idempotency_authority_unavailable', 'IdempotencyMarkerIndex 连续 3 次重建快照不一致', {
      index: 'marker',
      attempts: 3,
    }, true);
  }

  async refreshIfStale(storage: StorageAdapter, currentEpoch?: number): Promise<boolean> {
    const epoch = currentEpoch ?? await storage.getCommittedWriteEpoch();
    if (this.builtStorageEpoch === epoch) return false;
    await this.rebuild(storage);
    return true;
  }

  lookup(scopeHash: string): MarkerEntry | null {
    return this.entries.get(scopeHash) ?? null;
  }

  lookupAll(scopeHash: string): MarkerEntry[] {
    return [...(this.entriesByScope.get(scopeHash) ?? [])];
  }

  private removeNode(nodeId: string): void {
    const previousScope = this.nodeToScope.get(nodeId);
    if (!previousScope) return;
    const previousList = this.entriesByScope.get(previousScope);
    if (previousList) {
      const nextList = previousList.filter((item) => item.nodeId !== nodeId);
      if (nextList.length > 0) this.entriesByScope.set(previousScope, nextList);
      else this.entriesByScope.delete(previousScope);
    }
    const previousEntry = this.entries.get(previousScope);
    if (previousEntry?.nodeId === nodeId) this.entries.delete(previousScope);
    this.nodeToScope.delete(nodeId);
  }

  noteNode(node: Node): void {
    const marker = markerOfNode(node);
    if (!marker) {
      this.removeNode(node.id);
      return;
    }
    const scope = String(marker.scopeHash);
    const entry: MarkerEntry = {
      nodeId: node.id,
      requestHash: String(marker.requestHash),
      status: node.deletedAt ? 'deleted' : 'active',
      marker: { ...marker },
      nodeUpdatedAt: typeof node.updatedAt === 'number' ? node.updatedAt : null,
      nodeValidTo: typeof node.validTo === 'number' ? node.validTo : null,
    };
    const previousScope = this.nodeToScope.get(node.id);
    if (previousScope && previousScope !== scope) this.removeNode(node.id);
    this.entries.set(scope, entry);
    const list = this.entriesByScope.get(scope) ?? [];
    const idx = list.findIndex((item) => item.nodeId === node.id);
    if (idx >= 0) list[idx] = entry;
    else list.push(entry);
    this.entriesByScope.set(scope, list);
    this.nodeToScope.set(node.id, scope);
  }

  noteDeleted(nodeId: string): void {
    const scope = this.nodeToScope.get(nodeId);
    if (!scope) return;
    const entry = this.entries.get(scope);
    if (!entry || entry.nodeId !== nodeId) return;
    const updated: MarkerEntry = { ...entry, status: 'deleted' };
    this.entries.set(scope, updated);
    const list = this.entriesByScope.get(scope);
    if (list) {
      const index = list.findIndex((item) => item.nodeId === nodeId);
      if (index >= 0) {
        const next = list.slice();
        next[index] = updated;
        this.entriesByScope.set(scope, next);
      }
    }
  }

  noteBuiltEpoch(epoch: number): void {
    this.builtStorageEpoch = epoch;
  }
}

export interface OpIndexEntry {
  eventId: string;
  opId: string;
  op: 'delete' | 'reintent';
  scopeHash: string;
  requestHash: string;
  at: number;
  data: InternalObjectOpData;
  event: Event;
}

export class OpIndex {
  builtStorageEpoch = -1;
  readonly byScopeHash = new Map<string, OpIndexEntry>();

  async rebuild(storage: StorageAdapter, opPurgeFilters?: Record<string, { purgedNamespaces?: string[] }>): Promise<this> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const view = await storage.beginConsistentRead();
      try {
        const events = await view.listEvents();
        const meta = await view.getStorageMeta();
        const metaEpoch = typeof meta.storageWriteEpoch === 'number' ? meta.storageWriteEpoch : 0;
        if (metaEpoch !== view.frozenEpoch) {
          await view.end().catch(() => undefined);
          continue;
        }
        const filters = opPurgeFilters
          ?? ((meta.opPurgeFilters && typeof meta.opPurgeFilters === 'object'
            ? meta.opPurgeFilters : {}) as Record<string, { purgedNamespaces?: string[] }>);
        const next = new Map<string, OpIndexEntry>();
        for (const event of events) {
          if (event.type !== 'internal_object_op') continue;
          const data = validateInternalObjectOpData(event.data, { existing: true });
          if (data.op === 'delete') {
            const filter = filters[data.opId];
            const purged = Array.isArray(filter?.purgedNamespaces) ? filter.purgedNamespaces : [];
            // partial purge 后旧 delete op 的有效 targets/result 已失效，不再作为幂等/冲突来源；
            // 新 op（无 purge filter）可在同 scopeHash 下正常重建。
            if (purged.length > 0) continue;
          }
          const existing = next.get(data.scopeHash);
          if (existing && existing.requestHash !== data.requestHash) continue;
          next.set(data.scopeHash, {
            eventId: event.id,
            opId: data.opId,
            op: data.op,
            scopeHash: data.scopeHash,
            requestHash: data.requestHash,
            at: data.at,
            data,
            event,
          });
        }
        const end = await view.end();
        if (!end.consistent || end.epoch !== view.frozenEpoch) continue;
        this.byScopeHash.clear();
        for (const [key, value] of next) this.byScopeHash.set(key, value);
        this.builtStorageEpoch = view.frozenEpoch;
        return this;
      } catch (error) {
        try { await view.end(); } catch { /* ignore */ }
        throw error;
      }
    }
    this.byScopeHash.clear();
    this.builtStorageEpoch = -1;
    throw new DurableBatchError('idempotency_authority_unavailable', 'OpIndex 连续 3 次重建快照不一致', {
      index: 'op',
      attempts: 3,
    }, true);
  }

  async refreshIfStale(storage: StorageAdapter, currentEpoch?: number): Promise<boolean> {
    const epoch = currentEpoch ?? await storage.getCommittedWriteEpoch();
    if (this.builtStorageEpoch === epoch) return false;
    await this.rebuild(storage);
    return true;
  }

  lookup(scopeHash: string): OpIndexEntry | null {
    return this.byScopeHash.get(scopeHash) ?? null;
  }

  noteEvent(event: Event): void {
    if (event.type !== 'internal_object_op') return;
    const data = validateInternalObjectOpData(event.data, { existing: true });
    this.byScopeHash.set(data.scopeHash, {
      eventId: event.id,
      opId: data.opId,
      op: data.op,
      scopeHash: data.scopeHash,
      requestHash: data.requestHash,
      at: data.at,
      data,
      event,
    });
  }

  noteBuiltEpoch(epoch: number): void {
    this.builtStorageEpoch = epoch;
  }
}

export interface SupersessionEntry {
  oldScopeHash: string;
  oldRequestId: string;
  reintentOpId: string;
  oldLineageRootId: string;
  reintentKey: string;
  newId: string;
  at: number;
}

export class SupersessionIndex {
  builtStorageEpoch = -1;
  readonly byOldScopeHash = new Map<string, SupersessionEntry>();
  readonly byOldRequestId = new Map<string, string>();

  async rebuild(storage: StorageAdapter): Promise<this> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const view = await storage.beginConsistentRead();
      try {
        const events = await view.listEvents();
        const meta = await view.getStorageMeta();
        const metaEpoch = typeof meta.storageWriteEpoch === 'number' ? meta.storageWriteEpoch : 0;
        if (metaEpoch !== view.frozenEpoch) {
          await view.end().catch(() => undefined);
          continue;
        }
        const nextByScope = new Map<string, SupersessionEntry>();
        const nextByRequest = new Map<string, string>();
        for (const event of events) {
          if (event.type !== 'internal_object_op') continue;
          const data = validateInternalObjectOpData(event.data, { existing: true });
          if (data.op !== 'reintent') continue;
          const entry: SupersessionEntry = {
            oldScopeHash: data.oldScopeHash,
            oldRequestId: data.oldRequestId,
            reintentOpId: data.opId,
            oldLineageRootId: data.from.lineageRootId,
            reintentKey: data.from.requestId,
            newId: data.to.id,
            at: data.at,
          };
          nextByScope.set(entry.oldScopeHash, entry);
          nextByRequest.set(entry.oldRequestId, entry.oldScopeHash);
        }
        const end = await view.end();
        if (!end.consistent || end.epoch !== view.frozenEpoch) continue;
        this.byOldScopeHash.clear();
        this.byOldRequestId.clear();
        for (const [key, value] of nextByScope) this.byOldScopeHash.set(key, value);
        for (const [key, value] of nextByRequest) this.byOldRequestId.set(key, value);
        this.builtStorageEpoch = view.frozenEpoch;
        return this;
      } catch (error) {
        try { await view.end(); } catch { /* ignore */ }
        throw error;
      }
    }
    this.byOldScopeHash.clear();
    this.byOldRequestId.clear();
    this.builtStorageEpoch = -1;
    throw new DurableBatchError('idempotency_authority_unavailable', 'SupersessionIndex 连续 3 次重建快照不一致', {
      index: 'supersession',
      attempts: 3,
    }, true);
  }

  async refreshIfStale(storage: StorageAdapter, currentEpoch?: number): Promise<boolean> {
    const epoch = currentEpoch ?? await storage.getCommittedWriteEpoch();
    if (this.builtStorageEpoch === epoch) return false;
    await this.rebuild(storage);
    return true;
  }

  add(data: Extract<InternalObjectOpData, { op: 'reintent' }>): void {
    const entry: SupersessionEntry = {
      oldScopeHash: data.oldScopeHash,
      oldRequestId: data.oldRequestId,
      reintentOpId: data.opId,
      oldLineageRootId: data.from.lineageRootId,
      reintentKey: data.from.requestId,
      newId: data.to.id,
      at: data.at,
    };
    this.byOldScopeHash.set(entry.oldScopeHash, entry);
    this.byOldRequestId.set(entry.oldRequestId, entry.oldScopeHash);
  }

  noteEvent(event: Event): void {
    if (event.type !== 'internal_object_op') return;
    const data = validateInternalObjectOpData(event.data, { existing: true });
    if (data.op === 'reintent') this.add(data);
  }

  lookupByOldScopeHash(oldScopeHash: string): SupersessionEntry | null {
    return this.byOldScopeHash.get(oldScopeHash) ?? null;
  }

  lookupByOldRequestId(oldRequestId: string): SupersessionEntry | null {
    const scope = this.byOldRequestId.get(oldRequestId);
    return scope ? this.byOldScopeHash.get(scope) ?? null : null;
  }

  lookup(oldScopeHash: string, oldRequestId?: string | null): SupersessionEntry | null {
    return this.lookupByOldScopeHash(oldScopeHash)
      ?? (oldRequestId ? this.lookupByOldRequestId(oldRequestId) : null);
  }

  noteBuiltEpoch(epoch: number): void {
    this.builtStorageEpoch = epoch;
  }
}

export type OpPurgeFilters = Record<string, { purgedNamespaces: string[]; at?: number; purgeId?: string }>;

/** 有效 targets：排除已被 opPurgeFilters 标记 purge 的 namespace。 */
export function effectiveOpTargets(
  event: Pick<Event, 'type' | 'data'>,
  opPurgeFilters: Record<string, { purgedNamespaces?: string[] }> = {},
): Array<{ id: string; namespace: string }> {
  if (event.type !== 'internal_object_op') return [];
  const data = event.data as Partial<Extract<InternalObjectOpData, { op: 'delete' }>>;
  if (data.op !== 'delete' || !data.opId || !Array.isArray(data.targets)) return [];
  const purged = new Set(opPurgeFilters[data.opId]?.purgedNamespaces ?? []);
  return data.targets.filter((target) => !purged.has(target.namespace));
}

/** 事件有效作用域命名空间（delete 用有效 targets；reintent 为 __internal__；普通事件自身 namespace）。 */
export function eventScopeNamespaces(
  event: Pick<Event, 'type' | 'data' | 'namespace'>,
  opPurgeFilters: Record<string, { purgedNamespaces?: string[] }> = {},
): Set<string> {
  if (event.type !== 'internal_object_op') {
    return new Set([event.namespace ?? 'default']);
  }
  const data = event.data as Partial<InternalObjectOpData>;
  if (data.op === 'reintent') return new Set(['__internal__']);
  if (data.op === 'delete') {
    const originalTargets = Array.isArray(data.targets) ? data.targets : [];
    const effective = effectiveOpTargets(event, opPurgeFilters);
    if (effective.length > 0) {
      return new Set(effective.map((target) => target.namespace));
    }
    if (originalTargets.length > 0) return new Set();
    const namespace = data.namespace ?? 'default';
    const purged = new Set(data.opId ? opPurgeFilters[data.opId]?.purgedNamespaces ?? [] : []);
    return purged.has(namespace) ? new Set() : new Set([namespace]);
  }
  return new Set([event.namespace ?? 'default']);
}
