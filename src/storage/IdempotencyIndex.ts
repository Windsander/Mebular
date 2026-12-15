// In-memory idempotency marker / internal_object_op / Supersession indexes（带 builtStorageEpoch）。
// 这些索引是派生缓存，不是权威；任何判定前必须校验 builtStorageEpoch 与 durable
// storageWriteEpoch 一致，不一致则从 durable fresh view 重建/直查。

import type { StorageAdapter, InternalObjectOpData } from './StorageAdapter.js';
import type { Node, Event } from '../types/index.js';
import { validateInternalObjectOpData } from './internal-objects.js';

export interface MarkerEntry {
  nodeId: string;
  requestHash: string;
  status: 'active' | 'deleted';
  marker: Record<string, unknown>;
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

  async rebuild(storage: StorageAdapter): Promise<this> {
    const view = await storage.beginConsistentRead();
    try {
      const nodes = await view.listNodes();
      const meta = await storage.getStorageMeta();
      const epoch = typeof meta.storageWriteEpoch === 'number' ? meta.storageWriteEpoch : 0;
      this.entries.clear();
      for (const node of nodes) {
        const marker = markerOfNode(node);
        if (!marker) continue;
        const scopeHash = String(marker.scopeHash);
        this.entries.set(scopeHash, {
          nodeId: node.id,
          requestHash: String(marker.requestHash),
          status: node.deletedAt ? 'deleted' : 'active',
          marker: { ...marker },
        });
      }
      const end = await view.end();
      this.builtStorageEpoch = end.epoch >= 0 ? end.epoch : epoch;
      return this;
    } catch (error) {
      try { await view.end(); } catch { /* ignore */ }
      throw error;
    }
  }

  async refreshIfStale(storage: StorageAdapter, currentEpoch?: number): Promise<boolean> {
    const epoch = currentEpoch ?? await storage.getCommittedWriteEpoch();
    if (this.builtStorageEpoch === epoch) return false;
    await this.rebuild(storage);
    if (this.builtStorageEpoch !== epoch) {
      // 再读一次 durable epoch 确认；不一致仍以重建时的 snapshot 为准并显式暴露
      this.builtStorageEpoch = await storage.getCommittedWriteEpoch();
    }
    return true;
  }

  lookup(scopeHash: string): MarkerEntry | null {
    return this.entries.get(scopeHash) ?? null;
  }

  noteNode(node: Node): void {
    const marker = markerOfNode(node);
    if (!marker) return;
    this.entries.set(String(marker.scopeHash), {
      nodeId: node.id,
      requestHash: String(marker.requestHash),
      status: node.deletedAt ? 'deleted' : 'active',
      marker: { ...marker },
    });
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

  async rebuild(storage: StorageAdapter, opPurgeFilters: Record<string, { purgedNamespaces?: string[] }> = {}): Promise<this> {
    const view = await storage.beginConsistentRead();
    try {
      const events = await view.listEvents();
      this.byScopeHash.clear();
      for (const event of events) {
        if (event.type !== 'internal_object_op') continue;
        const data = validateInternalObjectOpData(event.data, { existing: true });
        if (data.op === 'delete' && isFullyPurged(data, opPurgeFilters)) continue;
        const existing = this.byScopeHash.get(data.scopeHash);
        if (existing && existing.requestHash !== data.requestHash) {
          // 同 scope 不同 requestHash 的持久记录：保留第一条并让查询按权威记录校验
          continue;
        }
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
      const end = await view.end();
      this.builtStorageEpoch = end.epoch >= 0 ? end.epoch : 0;
      return this;
    } catch (error) {
      try { await view.end(); } catch { /* ignore */ }
      throw error;
    }
  }

  async refreshIfStale(storage: StorageAdapter, currentEpoch?: number): Promise<boolean> {
    const epoch = currentEpoch ?? await storage.getCommittedWriteEpoch();
    if (this.builtStorageEpoch === epoch) return false;
    const meta = await storage.getStorageMeta();
    const filters = (meta.opPurgeFilters && typeof meta.opPurgeFilters === 'object'
      ? meta.opPurgeFilters : {}) as Record<string, { purgedNamespaces?: string[] }>;
    await this.rebuild(storage, filters);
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
    const view = await storage.beginConsistentRead();
    try {
      const events = await view.listEvents();
      this.byOldScopeHash.clear();
      this.byOldRequestId.clear();
      for (const event of events) {
        if (event.type !== 'internal_object_op') continue;
        const data = validateInternalObjectOpData(event.data, { existing: true });
        if (data.op !== 'reintent') continue;
        this.add(data);
      }
      const end = await view.end();
      this.builtStorageEpoch = end.epoch >= 0 ? end.epoch : 0;
      return this;
    } catch (error) {
      try { await view.end(); } catch { /* ignore */ }
      throw error;
    }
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

function isFullyPurged(
  data: Extract<InternalObjectOpData, { op: 'delete' }>,
  filters: Record<string, { purgedNamespaces?: string[] }>,
): boolean {
  const filter = filters[data.opId];
  if (!filter || !Array.isArray(filter.purgedNamespaces)) return false;
  return data.targets.every((target) => filter.purgedNamespaces!.includes(target.namespace));
}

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
