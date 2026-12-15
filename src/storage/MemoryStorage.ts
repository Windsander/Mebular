// 内存存储实现（同时承载 AB durable batch / meta KV / read contract 的共享事务引擎；
// Json/Sqlite 适配器继承并通过持久化钩子落盘）。

import { randomUUID } from 'node:crypto';
import type {
  StorageAdapter,
  AuthorClock,
  CommitDurableBatchResult,
  ConsistentReadView,
  DurableBatchInput,
  DurableProgressRecord,
  DurableProgressInput,
  EventMaterializer,
  InternalCommitInput,
  InternalCommitResult,
  InternalObjectOpData,
  InternalEventSpec,
  MaintenanceStorageApi,
  ProjectionResult,
  PurgeNamespaceResult,
  StorageMetaMap,
} from './StorageAdapter.js';
import {
  DurableBatchError,
  MAX_DURABLE_BATCH_BYTES,
  MAX_DURABLE_BATCH_OPS,
  MAX_DURABLE_META_BYTES,
  MAX_OP_PURGE_FILTERS_BYTES,
  MAX_PROGRESS_BYTES,
  MAX_PROGRESS_COUNT,
  MAX_REQUEST_MARKERS_BYTES,
  MAX_REQUEST_MARKERS_COUNT,
  PROGRESS_TTL_MS,
  REQUEST_MARKER_TTL_MS,
} from './StorageAdapter.js';
import type { Node, Edge, Event, NodeFilter, EdgeFilter, EventFilter } from '../types/index.js';
import { ErrorCodes, StorageError } from '../errors.js';
import { matchesNamespace, normalizeNamespace, normalizeNamespaceList } from '../core/namespace.js';
import { canonicalJson, computeEventIdFromCanonical } from './canonical.js';
import type { MaintenanceFence, StorageWriteCoordinator, WritePermit } from './WritePermit.js';
import { StorageWriteCoordinator as CoordinatorClass } from './WritePermit.js';
import type { StorageOp } from './jsonl-format.js';
import { buildBatchRecord } from './jsonl-format.js';
import {
  internalOpResultOf,
  validateInternalObjectOpData,
} from './internal-objects.js';

export interface MemoryStorageOptions {
  coordinator?: StorageWriteCoordinator;
  author?: string;
  deviceId?: string;
  materializer?: EventMaterializer;
  now?: () => number;
  engine?: 'memory' | 'jsonl' | 'sqlite';
  faultHook?: (phase: string, detail?: unknown) => void | Promise<void>;
}

export interface MemoryState {
  nodes: Map<string, Node>;
  edges: Map<string, Edge>;
  events: Event[];
  meta: Map<string, unknown>;
}

export interface DurableCommitPlan {
  ops: StorageOp[];
  metaEntries: Record<string, unknown>;
  metaRemoved: string[];
  epoch: number;
  operations: number;
  result: CommitDurableBatchResult;
  newClock: Record<string, number>;
  localEvents: Event[];
  exactEvents: Event[];
  changed: boolean;
}

function namespaceFilterSet(filter: string | string[] | undefined): Set<string> | null {
  if (filter === undefined) return null;
  const list = Array.isArray(filter) ? normalizeNamespaceList(filter) : [normalizeNamespace(filter)];
  return list.length === 0 ? null : new Set(list);
}

export function cloneJsonValue<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

export function cloneMetaMap(meta: Map<string, unknown>): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const [key, value] of meta) out.set(key, cloneJsonValue(value));
  return out;
}

export function metaToObject(meta: Map<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of [...meta.keys()].sort()) out[key] = meta.get(key);
  return out;
}

export function mergeClock(target: Record<string, number>, source: Record<string, number> | undefined): Record<string, number> {
  if (!source) return target;
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    target[key] = Math.max(target[key] ?? 0, value);
  }
  return target;
}

export function normalizeClock(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) out[key] = Math.floor(raw);
  }
  return out;
}

function createDefaultMaterializer(): EventMaterializer {
  return {
    async materializeLocal(spec: InternalEventSpec, alloc): Promise<Event> {
      const unsigned: Omit<Event, 'id' | 'signature'> = {
        type: spec.type,
        data: spec.data ?? {},
        timestamp: alloc.timestamp,
        vectorClock: { ...alloc.vectorClock },
        author: alloc.author,
        ...(spec.namespace !== undefined ? { namespace: spec.namespace } : {}),
      };
      const id = await computeEventIdFromCanonical(unsigned);
      return { ...unsigned, id, signature: '' };
    },
  };
}

export function applyFilterNodes(nodes: Node[], filter?: NodeFilter): Node[] {
  let result = [...nodes];
  if (!filter) return result;
  const nsSet = namespaceFilterSet(filter.namespace);
  if (nsSet) result = result.filter((n) => nsSet.has(normalizeNamespace(n.namespace)));
  if (filter.id) result = result.filter((n) => n.id === filter.id);
  if (filter.type) result = result.filter((n) => n.type === filter.type);
  if (filter.tags?.length) {
    const tags = filter.tags;
    result = result.filter((n) => tags.every((t) => (n.tags ?? []).includes(t)));
  }
  if (filter.labels?.length) {
    const labels = filter.labels;
    result = result.filter((n) => labels.every((l) => (n.labels ?? []).includes(l)));
  }
  if (filter.createdBy) result = result.filter((n) => n.createdBy === filter.createdBy);
  if (filter.author) result = result.filter((n) => n.createdBy === filter.author);
  if (filter.updatedBy) result = result.filter((n) => n.updatedBy === filter.updatedBy);
  if (filter.deletedBy) result = result.filter((n) => n.deletedBy === filter.deletedBy);
  if (filter.fromTime !== undefined) result = result.filter((n) => n.createdAt >= filter.fromTime!);
  if (filter.toTime !== undefined) result = result.filter((n) => n.createdAt <= filter.toTime!);
  if (filter.validFrom !== undefined) result = result.filter((n) => (n.validFrom ?? 0) >= filter.validFrom!);
  if (filter.validTo !== undefined) result = result.filter((n) => (n.validTo ?? 9999999999999) <= filter.validTo!);
  if (filter.limit) result = result.slice(filter.offset ?? 0, (filter.offset ?? 0) + filter.limit);
  else if (filter.offset) result = result.slice(filter.offset);
  return result;
}

export function applyFilterEdges(edges: Edge[], filter?: EdgeFilter): Edge[] {
  let result = [...edges];
  if (!filter) return result;
  if (filter.id) result = result.filter((e) => e.id === filter.id);
  if (filter.source) result = result.filter((e) => e.source === filter.source);
  if (filter.target) result = result.filter((e) => e.target === filter.target);
  if (filter.relation) result = result.filter((e) => e.relation === filter.relation);
  if (filter.namespace !== undefined) {
    const ns = filter.namespace;
    result = result.filter((e) => matchesNamespace(e.namespace, ns));
  }
  if (filter.labels?.length) {
    const labels = filter.labels;
    result = result.filter((e) => labels.every((l) => (e.labels ?? []).includes(l)));
  }
  if (filter.limit) result = result.slice(filter.offset ?? 0, (filter.offset ?? 0) + filter.limit);
  else if (filter.offset) result = result.slice(filter.offset);
  return result;
}

export function applyFilterEvents(events: Event[], filter?: EventFilter): Event[] {
  let result = [...events];
  if (!filter) return result;
  const nsSet = namespaceFilterSet(filter.namespace);
  if (nsSet) result = result.filter((e) => nsSet.has(normalizeNamespace(e.namespace)));
  if (filter.id) result = result.filter((e) => e.id === filter.id);
  if (filter.type) result = result.filter((e) => e.type === filter.type);
  if (filter.author) result = result.filter((e) => e.author === filter.author);
  if (filter.fromTime !== undefined) result = result.filter((e) => e.timestamp >= filter.fromTime!);
  if (filter.toTime !== undefined) result = result.filter((e) => e.timestamp <= filter.toTime!);
  if (filter.limit) result = result.slice(filter.offset ?? 0, (filter.offset ?? 0) + filter.limit);
  else if (filter.offset) result = result.slice(filter.offset);
  return result;
}

export function applyOpToMaps(
  nodes: Map<string, Node>,
  edges: Map<string, Edge>,
  events: Event[],
  meta: Map<string, unknown>,
  op: StorageOp,
): void {
  switch (op.op) {
    case 'putNode':
    case 'tombstone':
      nodes.set(op.value.id, op.value);
      return;
    case 'deleteNode':
      nodes.delete(op.id);
      return;
    case 'putEdge':
      edges.set(op.value.id, op.value);
      return;
    case 'deleteEdge':
      edges.delete(op.id);
      return;
    case 'putEvent': {
      const idx = events.findIndex((e) => e.id === op.value.id);
      if (idx === -1) events.push(op.value);
      else events[idx] = op.value;
      return;
    }
    case 'deleteEvent': {
      const idx = events.findIndex((e) => e.id === op.id);
      if (idx !== -1) events.splice(idx, 1);
      return;
    }
    case 'meta': {
      if (op.remove) {
        for (const key of op.remove) meta.delete(key);
      }
      for (const [key, value] of Object.entries(op.entries ?? {})) {
        if (value === undefined) continue;
        meta.set(key, op.remove?.includes(key) ? value : value);
      }
      return;
    }
  }
}

export class MemoryStorage implements StorageAdapter, MaintenanceStorageApi {
  protected coordinator: StorageWriteCoordinator;
  protected author: string;
  protected materializer: EventMaterializer;
  protected nowFn: () => number;
  protected engine: 'memory' | 'jsonl' | 'sqlite';
  protected faultHook?: (phase: string, detail?: unknown) => void | Promise<void>;
  protected state: MemoryState;
  protected loadedEpoch = 0;
  protected closed = false;

  constructor(options: MemoryStorageOptions = {}) {
    this.nowFn = options.now ?? Date.now;
    this.engine = options.engine ?? 'memory';
    this.author = options.author ?? options.deviceId ?? 'local';
    this.materializer = options.materializer ?? createDefaultMaterializer();
    this.faultHook = options.faultHook;
    this.coordinator = options.coordinator ?? new CoordinatorClass({
      lockPath: `memory://${randomUUID()}.writer.lock`,
      epochPath: `memory://${randomUUID()}.writer.epoch`,
      now: this.nowFn,
      inMemory: true,
    });
    this.coordinator.bindAdapter(this);
    this.state = { nodes: new Map(), edges: new Map(), events: [], meta: new Map() };
    this.resetMetaDefaults();
  }

  clearCoordinatorBinding?(): void {
    // 仅用于同构适配器重绑定（不暴露 setter 绕过注入验证）
  }

  protected resetMetaDefaults(): void {
    this.state.meta = new Map<string, unknown>([
      ['authorCounter', 0],
      ['vectorClock', {}],
      ['storageWriteEpoch', 0],
      ['schema', { formatVersion: 2, engine: this.engine, logicalVersion: 1 }],
      ['opPurgeFilters', {}],
    ]);
  }

  /** 配置注入（组合根/Mebular 在构造后绑定 signer materializer 与 author）。 */
  configure(options: { author?: string; materializer?: EventMaterializer }): void {
    if (options.author) this.author = options.author;
    if (options.materializer) this.materializer = options.materializer;
  }

  getCoordinator(): StorageWriteCoordinator {
    return this.coordinator;
  }

  protected assertOpen(): void {
    if (this.closed) throw new StorageError('Storage closed', ErrorCodes.STORAGE_CLOSED);
  }

  protected metaEpoch(): number {
    const raw = this.state.meta.get('storageWriteEpoch');
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
    return 0;
  }

  protected currentStateSnapshot(): MemoryState {
    return {
      nodes: new Map(this.state.nodes),
      edges: new Map(this.state.edges),
      events: [...this.state.events],
      meta: cloneMetaMap(this.state.meta),
    };
  }

  protected applyOpsToState(ops: StorageOp[]): void {
    for (const op of ops) {
      applyOpToMaps(
        this.state.nodes,
        this.state.edges,
        this.state.events,
        this.state.meta,
        op,
      );
    }
  }

  // ---------- 读一致性钩子 ----------

  protected async ensureFreshViewInternal(_options?: { mode?: 'exclusive' | 'read' }): Promise<void> {
    // Memory 单进程真内存：无外部 durable 写者。
  }

  protected async durableCommittedEpoch(): Promise<number> {
    return this.metaEpoch();
  }

  async ensureFreshView(options: { mode?: 'exclusive' | 'read' } = {}): Promise<void> {
    this.assertOpen();
    await this.ensureFreshViewInternal(options);
  }

  async getCommittedWriteEpoch(): Promise<number> {
    this.assertOpen();
    return this.durableCommittedEpoch();
  }

  async getAuthorClock(): Promise<AuthorClock> {
    this.assertOpen();
    await this.ensureFreshViewInternal({ mode: 'read' });
    const authorCounterRaw = this.state.meta.get('authorCounter');
    const authorCounter = typeof authorCounterRaw === 'number' && Number.isFinite(authorCounterRaw)
      ? Math.max(0, Math.floor(authorCounterRaw)) : 0;
    const vectorClock = normalizeClock(this.state.meta.get('vectorClock'));
    return { authorCounter, vectorClock };
  }

  async getStorageMeta(): Promise<StorageMetaMap> {
    this.assertOpen();
    await this.ensureFreshViewInternal({ mode: 'read' });
    return cloneJsonValue(metaToObject(this.state.meta)) as StorageMetaMap;
  }

  async beginConsistentRead(): Promise<ConsistentReadView> {
    this.assertOpen();
    await this.ensureFreshViewInternal({ mode: 'read' });
    const snapshot = this.currentStateSnapshot();
    const frozenEpoch = this.metaEpoch();
    const nodes = snapshot.nodes;
    const edges = snapshot.edges;
    const events = snapshot.events;
    const snapshotMeta = cloneJsonValue(metaToObject(snapshot.meta)) as StorageMetaMap;
    return {
      frozenEpoch,
      async getNode(id: string) {
        return nodes.get(id) ?? null;
      },
      async listNodes(filter?: NodeFilter) {
        return applyFilterNodes([...nodes.values()], filter);
      },
      async getEdge(id: string) {
        return edges.get(id) ?? null;
      },
      async listEdges(filter?: EdgeFilter) {
        return applyFilterEdges([...edges.values()], filter);
      },
      async getEvent(id: string) {
        return events.find((e) => e.id === id) ?? null;
      },
      async listEvents(filter?: EventFilter) {
        return applyFilterEvents(events, filter);
      },
      async getStorageMeta() {
        return cloneJsonValue(snapshotMeta) as StorageMetaMap;
      },
      end: async () => {
        const current = await this.durableCommittedEpoch();
        return { epoch: current, consistent: frozenEpoch === current };
      },
    };
  }

  // ---------- durable 写钩子 ----------

  protected async persistDurableCommit(_plan: DurableCommitPlan): Promise<void> {
    // Memory：无落盘；内存原子应用即可。
  }

  protected afterDurableCommit(plan: DurableCommitPlan): void {
    this.loadedEpoch = plan.epoch;
  }

  // ---------- batch engine ----------

  protected metaNumber(meta: Map<string, unknown>, key: string, fallback = 0): number {
    const raw = meta.get(key);
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : fallback;
  }

  protected cleanupExpiredMeta(meta: Map<string, unknown>, now: number): string[] {
    const removed: string[] = [];
    let expiredAbandonedOperation: string | null = null;
    for (const [key, value] of [...meta.entries()]) {
      if (key.startsWith('progress:')) {
        const record = value as Partial<DurableProgressRecord> | null;
        if (!record || typeof record !== 'object') continue;
        const operationId = key.slice('progress:'.length);
        if (record.final === true) {
          if (typeof record.expiresAt === 'number' && record.expiresAt <= now) {
            meta.delete(key);
            removed.push(key);
          }
        } else {
          const updatedAt = typeof record.updatedAt === 'number' ? record.updatedAt : 0;
          if (updatedAt + PROGRESS_TTL_MS <= now) {
            meta.delete(key);
            removed.push(key);
            expiredAbandonedOperation = operationId;
          }
        }
      } else if (key.startsWith('request:')) {
        const record = value as { expiresAt?: unknown } | null;
        if (record && typeof record === 'object'
          && typeof record.expiresAt === 'number' && record.expiresAt <= now) {
          meta.delete(key);
          removed.push(key);
        }
      }
    }
    void expiredAbandonedOperation;
    return removed;
  }

  protected measureMeta(meta: Map<string, unknown>): {
    totalBytes: number;
    progressCount: number;
    progressBytes: number;
    requestCount: number;
    requestBytes: number;
    opPurgeFiltersBytes: number;
  } {
    let progressCount = 0;
    let progressBytes = 0;
    let requestCount = 0;
    let requestBytes = 0;
    for (const [key, value] of meta) {
      if (key.startsWith('progress:')) {
        progressCount += 1;
        progressBytes += Buffer.byteLength(canonicalJson(value), 'utf8');
      } else if (key.startsWith('request:')) {
        requestCount += 1;
        requestBytes += Buffer.byteLength(canonicalJson(value), 'utf8');
      }
    }
    const opPurge = meta.get('opPurgeFilters');
    const opPurgeFiltersBytes = opPurge === undefined ? 0 : Buffer.byteLength(canonicalJson(opPurge), 'utf8');
    const totalBytes = Buffer.byteLength(canonicalJson(metaToObject(meta)), 'utf8');
    return { totalBytes, progressCount, progressBytes, requestCount, requestBytes, opPurgeFiltersBytes };
  }

  private evictCompletedProgressToFit(meta: Map<string, unknown>, now: number): string[] {
    const removed: string[] = [];
    let measured = this.measureMeta(meta);
    if (measured.progressCount <= MAX_PROGRESS_COUNT && measured.progressBytes <= MAX_PROGRESS_BYTES) {
      return removed;
    }
    const completed: Array<{ key: string; updatedAt: number }> = [];
    for (const [key, value] of meta) {
      if (!key.startsWith('progress:')) continue;
      const record = value as Partial<DurableProgressRecord>;
      if (record?.final === true) {
        completed.push({ key, updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : 0 });
      }
    }
    completed.sort((a, b) => a.updatedAt - b.updatedAt);
    for (const entry of completed) {
      if (measured.progressCount <= MAX_PROGRESS_COUNT && measured.progressBytes <= MAX_PROGRESS_BYTES) break;
      meta.delete(entry.key);
      removed.push(entry.key);
      measured = this.measureMeta(meta);
    }
    void now;
    return removed;
  }

  private findExistingOpRecord(scopeHash: string): { data: InternalObjectOpData; event: Event } | null {
    const opPurgeFilters = this.state.meta.get('opPurgeFilters');
    const filters = opPurgeFilters && typeof opPurgeFilters === 'object' && !Array.isArray(opPurgeFilters)
      ? opPurgeFilters as Record<string, { purgedNamespaces?: string[] }>
      : {};
    for (const event of this.state.events) {
      if (event.type !== 'internal_object_op') continue;
      const data = event.data as Record<string, unknown> | undefined;
      if (!data || data.scopeHash !== scopeHash) continue;
      const validated = validateInternalObjectOpData(data, { existing: true });
      if (validated.op === 'delete') {
        const purged = filters[validated.opId]?.purgedNamespaces;
        if (Array.isArray(purged)
          && validated.targets.some((target) => purged.includes(target.namespace))) {
          // 部分 namespace purge 后旧 op record 不再作为重试命中源（否则重复返回已 purge IDs）。
          continue;
        }
      }
      return { data: validated, event };
    }
    return null;
  }

  private markerNodeForScope(scopeHash: string): Node | null {
    for (const node of this.state.nodes.values()) {
      const marker = node.metadata?.idempotency as Record<string, unknown> | undefined;
      if (marker && marker.scopeHash === scopeHash) return node;
    }
    return null;
  }

  private validateExpect(input: DurableBatchInput, opData: InternalObjectOpData | null): CommitDurableBatchResult | null {
    const expect = input.expect;
    if (!expect) return null;
    if (expect.marker !== undefined) {
      const scopeHash = expect.marker === null
        ? (opData?.scopeHash ?? input.opRecord?.scopeHash)
        : expect.marker.scopeHash;
      if (scopeHash) {
        const existingMarker = this.markerNodeForScope(scopeHash);
        if (expect.marker === null) {
          if (existingMarker) return { status: 'conflict' };
        } else {
          if (!existingMarker) return { status: 'not_found' };
          const marker = existingMarker.metadata?.idempotency as Record<string, unknown> | undefined;
          if (marker?.requestHash !== expect.marker.requestHash) return { status: 'conflict' };
        }
      }
    }
    if (expect.currentRevision !== undefined && expect.marker && expect.marker !== null) {
      const existingMarker = this.markerNodeForScope(expect.marker.scopeHash);
      if (expect.currentRevision === null) {
        if (existingMarker) return { status: 'conflict' };
      } else if (!existingMarker || existingMarker.updatedAt !== expect.currentRevision) {
        return { status: 'not_found' };
      }
    }
    if (expect.targetIds && opData?.op === 'delete') {
      const expected = [...expect.targetIds].sort();
      const actual = opData.targets.map((t) => t.id).sort();
      if (expected.length !== actual.length || expected.some((id, index) => id !== actual[index])) {
        return { status: 'conflict' };
      }
    }
    return null;
  }

  private validateProgress(
    input: DurableProgressInput | undefined,
    workingMeta: Map<string, unknown>,
    now: number,
    metaRemoved: string[],
    expiredOperationIds: Set<string>,
  ): CommitDurableBatchResult | null {
    if (!input) return null;
    if (!input || typeof input !== 'object') {
      throw new DurableBatchError('validation_failed', 'progress 非法');
    }
    if (typeof input.operationId !== 'string' || input.operationId.length === 0) {
      throw new DurableBatchError('operation_id_required', 'progress.operationId 必填');
    }
    if (!/^(snap|imp|req)_[A-Za-z0-9_-]{16,96}$/.test(input.operationId)) {
      throw new DurableBatchError('invalid_operation_id', 'progress.operationId 格式非法', {
        operationId: input.operationId,
      });
    }
    if (typeof input.subOpKey !== 'string' || input.subOpKey.length === 0 || input.subOpKey.length > 256) {
      throw new DurableBatchError('validation_failed', 'progress.subOpKey 非法');
    }
    if (!Number.isInteger(input.index) || input.index < 0) {
      throw new DurableBatchError('validation_failed', 'progress.index 非法');
    }
    if (typeof input.payloadHash !== 'string' || input.payloadHash.length === 0) {
      throw new DurableBatchError('validation_failed', 'progress.payloadHash 非法');
    }
    if (typeof input.final !== 'boolean') {
      throw new DurableBatchError('validation_failed', 'progress.final 必须是布尔值');
    }
    const key = `progress:${input.operationId}`;
    const existingRaw = workingMeta.get(key);
    let existing: DurableProgressRecord | null = null;
    if (existingRaw !== undefined) {
      if (!existingRaw || typeof existingRaw !== 'object' || Array.isArray(existingRaw)) {
        throw new DurableBatchError('validation_failed', 'progress record 损坏');
      }
      existing = existingRaw as DurableProgressRecord;
    }
    if (existing) {
      if (existing.subOpKey === input.subOpKey) {
        const same = existing.index === input.index
          && existing.payloadHash === input.payloadHash
          && (existing.nextCursor ?? null) === (input.nextCursor ?? null)
          && (existing.watermark ?? null) === (input.watermark ?? null)
          && existing.final === input.final;
        if (!same) {
          throw new DurableBatchError('progress_conflict', 'progress subOpKey 相同但字段不一致', {
            operationId: input.operationId,
            index: input.index,
          });
        }
        return {
          status: 'duplicate',
          progress: {
            operationId: existing.operationId,
            subOpKey: existing.subOpKey,
            index: existing.index,
            payloadHash: existing.payloadHash,
            nextCursor: existing.nextCursor ?? null,
            watermark: existing.watermark ?? null,
            final: existing.final,
            committed: true,
            expiresAt: existing.expiresAt,
          },
        };
      }
      if (existing.final === true) {
        throw new DurableBatchError('progress_conflict', 'progress 已 final，不能继续推进', {
          operationId: input.operationId,
        });
      }
      if (input.index !== existing.index + 1) {
        throw new DurableBatchError('progress_conflict', 'progress index 必须顺序 +1', {
          operationId: input.operationId,
          expected: existing.index + 1,
          actual: input.index,
        });
      }
    } else {
      if (expiredOperationIds.has(input.operationId) && input.index > 0) {
        throw new DurableBatchError('progress_expired', 'progress 已过期，需从 index 0 重新开始', {
          operationId: input.operationId,
        });
      }
      if (input.index !== 0) {
        throw new DurableBatchError('progress_missing', 'progress 缺失，只允许 index 0', {
          operationId: input.operationId,
          index: input.index,
        });
      }
    }
    const record: DurableProgressRecord = {
      operationId: input.operationId,
      subOpKey: input.subOpKey,
      index: input.index,
      payloadHash: input.payloadHash,
      ...(input.nextCursor !== undefined ? { nextCursor: input.nextCursor } : {}),
      ...(input.watermark !== undefined ? { watermark: input.watermark } : {}),
      final: input.final,
      updatedAt: now,
      expiresAt: now + PROGRESS_TTL_MS,
    };
    workingMeta.set(key, record);
    if (input.final) {
      const requestKey = `request:${input.operationId}`;
      workingMeta.set(requestKey, {
        operationId: input.operationId,
        requestHash: input.payloadHash,
        completedAt: now,
        expiresAt: now + REQUEST_MARKER_TTL_MS,
      });
    }
    metaRemoved.push(...this.evictCompletedProgressToFit(workingMeta, now));
    return null;
  }

  private validateMetaEntriesAndLimits(
    metaEntries: Record<string, unknown>,
    workingMeta: Map<string, unknown>,
    now: number,
  ): string[] {
    for (const [key, value] of Object.entries(metaEntries)) {
      if (value === undefined) continue;
      workingMeta.set(key, value);
    }
    // 先清理过期 request markers 再校验容量
    const removed = this.cleanupExpiredMeta(workingMeta, now);
    const measured = this.measureMeta(workingMeta);
    if (measured.progressCount > MAX_PROGRESS_COUNT || measured.progressBytes > MAX_PROGRESS_BYTES) {
      throw new DurableBatchError('progress_capacity_exceeded', 'progress meta 容量超限', {
        count: measured.progressCount,
        bytes: measured.progressBytes,
        maxCount: MAX_PROGRESS_COUNT,
        maxBytes: MAX_PROGRESS_BYTES,
      });
    }
    if (measured.opPurgeFiltersBytes > MAX_OP_PURGE_FILTERS_BYTES) {
      throw new DurableBatchError('op_purge_filters_full', 'opPurgeFilters meta 容量超限', {
        bytes: measured.opPurgeFiltersBytes,
        limit: MAX_OP_PURGE_FILTERS_BYTES,
      });
    }
    if (measured.requestCount > MAX_REQUEST_MARKERS_COUNT || measured.requestBytes > MAX_REQUEST_MARKERS_BYTES) {
      throw new DurableBatchError('STORAGE_META_FULL', 'request marker meta 容量超限', {
        count: measured.requestCount,
        bytes: measured.requestBytes,
      });
    }
    if (measured.totalBytes > MAX_DURABLE_META_BYTES) {
      throw new DurableBatchError('STORAGE_META_FULL', 'storage meta 总量超过 512KiB', {
        bytes: measured.totalBytes,
        limit: MAX_DURABLE_META_BYTES,
      });
    }
    return removed;
  }

  private countDataOps(input: DurableBatchInput): number {
    return (input.eventSpecs?.length ?? 0)
      + (input.exactEvents?.length ?? 0)
      + (input.puts?.length ?? 0)
      + (input.edgePuts?.length ?? 0)
      + (input.deleteNodes?.length ?? 0)
      + (input.deleteEdges?.length ?? 0)
      + (input.tombstones?.length ?? 0)
      + (input.progress ? 1 : 0);
  }

  private throwBatchTooLarge(actualOps?: number, actualBytes?: number): never {
    throw new DurableBatchError(
      'DURABLE_BATCH_TOO_LARGE',
      'durable batch 超过 500 ops / 1MiB 上限',
      {
        code: 'DURABLE_BATCH_TOO_LARGE',
        maxOps: MAX_DURABLE_BATCH_OPS,
        maxBytes: MAX_DURABLE_BATCH_BYTES,
        ...(actualOps !== undefined ? { ops: actualOps } : {}),
        ...(actualBytes !== undefined ? { bytes: actualBytes } : {}),
      },
    );
  }

  private async prepareBatch(
    input: DurableBatchInput,
    now: number,
  ): Promise<{ kind: 'result'; result: CommitDurableBatchResult } | { kind: 'commit'; plan: DurableCommitPlan }> {
    const opCountBefore = this.countDataOps(input);
    if (opCountBefore > MAX_DURABLE_BATCH_OPS) this.throwBatchTooLarge(opCountBefore);
    const precheckBytes = Buffer.byteLength(canonicalJson({
      eventSpecs: input.eventSpecs ?? [],
      exactEvents: input.exactEvents ?? [],
      puts: input.puts ?? [],
      edgePuts: input.edgePuts ?? [],
      deleteNodes: input.deleteNodes ?? [],
      deleteEdges: input.deleteEdges ?? [],
      tombstones: input.tombstones ?? [],
      opRecord: input.opRecord ?? null,
      progress: input.progress ?? null,
    }), 'utf8');
    if (precheckBytes > MAX_DURABLE_BATCH_BYTES) this.throwBatchTooLarge(opCountBefore, precheckBytes);

    // 1) internal_object_op / opRecord 校验与查重
    const eventSpecs = input.eventSpecs ?? [];
    const opSpecs = eventSpecs.filter((spec) => spec.type === 'internal_object_op');
    if (opSpecs.length > 1) {
      throw new DurableBatchError('validation_failed', '同一 batch 至多允许一个 internal_object_op');
    }
    let opData: InternalObjectOpData | null = null;
    if (opSpecs.length === 1) {
      if (!input.opRecord) {
        throw new DurableBatchError('validation_failed', 'internal_object_op 提交必须提供 opRecord');
      }
      opData = validateInternalObjectOpData(opSpecs[0]!.data);
      if (opData.scopeHash !== input.opRecord.scopeHash || opData.requestHash !== input.opRecord.requestHash) {
        throw new DurableBatchError('validation_failed', 'opRecord 与 internal_object_op data 不一致');
      }
      const existing = this.findExistingOpRecord(input.opRecord.scopeHash);
      if (existing) {
        if (existing.data.requestHash === input.opRecord.requestHash) {
          return {
            kind: 'result',
            result: {
              status: 'duplicate',
              result: internalOpResultOf(existing.data),
              opId: existing.data.opId,
              opAt: existing.data.at,
            },
          };
        }
        return { kind: 'result', result: { status: 'conflict' } };
      }
    } else if (input.opRecord !== undefined) {
      throw new DurableBatchError('validation_failed', '无 internal_object_op 时不得提供 opRecord');
    }

    // 2) 校验 expect（无记录时）
    if (input.expect) {
      const expectResult = this.validateExpect(input, opData);
      if (expectResult) return { kind: 'result', result: expectResult };
    }

    // 3) meta 工作副本：清理过期、progress 校验/幂等
    const workingMeta = cloneMetaMap(this.state.meta);
    const metaRemoved = this.cleanupExpiredMeta(workingMeta, now);
    const expiredOperationIds = new Set<string>();
    for (const key of metaRemoved) {
      if (key.startsWith('progress:')) expiredOperationIds.add(key.slice('progress:'.length));
    }
    const progressResult = this.validateProgress(input.progress, workingMeta, now, metaRemoved, expiredOperationIds);
    if (progressResult) return { kind: 'result', result: progressResult };

    // 4) exactEvents 去重（同 batch 内同 ID 去重）
    const exactInput = input.exactEvents ?? [];
    const existingEventIds = new Set(this.state.events.map((e) => e.id));
    const newExactEvents: Event[] = [];
    const seenExact = new Set<string>();
    for (const event of exactInput) {
      if (!event || typeof event !== 'object' || typeof event.id !== 'string' || event.id.length === 0) {
        throw new DurableBatchError('validation_failed', 'exactEvent 缺少合法 id');
      }
      if (seenExact.has(event.id)) continue;
      seenExact.add(event.id);
      if (existingEventIds.has(event.id)) continue;
      newExactEvents.push(event);
    }

    // 5) 经典数据 ops 计算 & 入口计数（已校验）
    const puts = input.puts ?? [];
    const edgePuts = input.edgePuts ?? [];
    const deleteNodes = input.deleteNodes ?? [];
    const deleteEdges = input.deleteEdges ?? [];
    const tombstones = input.tombstones ?? [];
    const hasStaticData = newExactEvents.length > 0 || puts.length > 0 || edgePuts.length > 0
      || deleteNodes.length > 0 || deleteEdges.length > 0 || tombstones.length > 0;
    if (eventSpecs.length === 0 && !hasStaticData && !input.progress && !input.metaEntries
      && Object.keys(input.metaEntries ?? {}).length === 0) {
      // 完全空 batch：duplicate 零写
      return {
        kind: 'result',
        result: {
          status: 'duplicate',
          exactEvents: exactInput.length > 0 ? exactInput : undefined,
        },
      };
    }

    // 6) author clock 基线：meta + 全部事件 vectorClock 最大值（不依赖内存 EventLog）
    const author = input.author ?? this.author;
    const materializer = input.materializer ?? this.materializer;
    const baseClock: Record<string, number> = normalizeClock(workingMeta.get('vectorClock'));
    for (const event of this.state.events) mergeClock(baseClock, normalizeClock(event.vectorClock));
    for (const event of newExactEvents) mergeClock(baseClock, normalizeClock(event.vectorClock));
    let authorCounterBase = this.metaNumber(workingMeta, 'authorCounter', 0);
    authorCounterBase = Math.max(authorCounterBase, baseClock[author] ?? 0);
    for (const event of this.state.events) {
      const value = event.vectorClock?.[author];
      if (typeof value === 'number' && Number.isFinite(value)) {
        authorCounterBase = Math.max(authorCounterBase, Math.floor(value));
      }
    }

    // 7) materialize local eventSpecs
    const localEvents: Event[] = [];
    const timestampBase = now;
    for (let i = 0; i < eventSpecs.length; i += 1) {
      const rawSpec = eventSpecs[i]!;
      const counter = authorCounterBase + i + 1;
      const allocClock = { ...baseClock, [author]: counter };
      let spec: InternalEventSpec = rawSpec;
      if (rawSpec.type === 'internal_object_op' && opData) {
        spec = {
          ...rawSpec,
          namespace: opData.op === 'delete' ? opData.namespace : '__internal__',
        };
      }
      const event = await materializer.materializeLocal(spec, {
        author,
        counter,
        vectorClock: allocClock,
        timestamp: timestampBase,
      });
      if (!event || typeof event !== 'object' || typeof event.id !== 'string' || event.id.length === 0) {
        throw new DurableBatchError('validation_failed', 'EventMaterializer 返回非法 event');
      }
      if (event.author !== author || event.vectorClock?.[author] !== counter) {
        throw new DurableBatchError('validation_failed', 'EventMaterializer 不得改写 author/counter/vectorClock');
      }
      if (event.type === 'internal_object_op' && opData) {
        const expectedNamespace = opData.op === 'delete' ? opData.namespace : '__internal__';
        if (event.namespace !== expectedNamespace) {
          throw new DurableBatchError('validation_failed', 'internal_object_op 顶层 namespace 非法');
        }
      }
      localEvents.push(event);
      mergeClock(baseClock, allocClock);
    }
    // 新事件强制唯一 id（内容寻址下同内容 collision 时拒绝）
    for (const event of localEvents) {
      if (existingEventIds.has(event.id)) {
        throw new DurableBatchError('validation_failed', 'materialized event id 冲突');
      }
      existingEventIds.add(event.id);
    }

    // 8) prepareProjections
    let projection: ProjectionResult = {};
    if (input.prepareProjections) {
      projection = (await input.prepareProjections({
        localEvents: [...localEvents],
        exactEvents: [...exactInput],
        authorCounterBase,
      })) ?? {};
    }
    const allPuts = [...puts, ...(projection.puts ?? [])];
    const allEdgePuts = [...edgePuts, ...(projection.edgePuts ?? [])];
    const allDeleteNodes = [...deleteNodes, ...(projection.deleteNodes ?? [])];
    const allDeleteEdges = [...deleteEdges, ...(projection.deleteEdges ?? [])];
    const allTombstones = [...tombstones, ...(projection.tombstones ?? [])];

    // 9) 最终 batch 大小复核（materialize 后 commit 前）
    const finalOpsCount = eventSpecs.length + exactInput.length + allPuts.length + allEdgePuts.length
      + allDeleteNodes.length + allDeleteEdges.length + allTombstones.length + (input.progress ? 1 : 0);
    if (finalOpsCount > MAX_DURABLE_BATCH_OPS) this.throwBatchTooLarge(finalOpsCount);

    const newEpoch = this.metaNumber(workingMeta, 'storageWriteEpoch', 0) + 1;
    const newAuthorCounter = authorCounterBase + localEvents.length;
    const metaEntries: Record<string, unknown> = {};
    if (localEvents.length > 0 || newExactEvents.length > 0) {
      workingMeta.set('authorCounter', newAuthorCounter);
      workingMeta.set('vectorClock', baseClock);
      metaEntries.authorCounter = newAuthorCounter;
      metaEntries.vectorClock = baseClock;
    } else {
      // 保留既有 authorCounter/vectorClock（不做隐式覆盖）
      baseClock && mergeClock(baseClock, normalizeClock(workingMeta.get('vectorClock')));
    }
    workingMeta.set('storageWriteEpoch', newEpoch);
    metaEntries.storageWriteEpoch = newEpoch;
    if (input.progress) {
      const progressKey = `progress:${input.progress.operationId}`;
      const record = workingMeta.get(progressKey) as DurableProgressRecord;
      metaEntries[progressKey] = record;
      if (input.progress.final) {
        const requestKey = `request:${input.progress.operationId}`;
        metaEntries[requestKey] = workingMeta.get(requestKey);
      }
    }
    const extraEntries = input.metaEntries ?? {};
    for (const [key, value] of Object.entries(extraEntries)) {
      if (value === undefined) continue;
      if (key === 'storageWriteEpoch' || key === 'authorCounter' || key === 'vectorClock') continue;
      metaEntries[key] = value;
    }
    const lateRemoved = this.validateMetaEntriesAndLimits(metaEntries, workingMeta, now);
    for (const key of lateRemoved) {
      if (!metaRemoved.includes(key)) metaRemoved.push(key);
    }
    // 重新读取 workingMeta 以包含清理/LRU 后的最终 meta entries
    metaEntries.storageWriteEpoch = newEpoch;
    for (const key of metaRemoved) workingMeta.delete(key);

    // 10) 构造 ops（顺序：meta + events + puts/edges/deletes/tombstones）
    const ops: StorageOp[] = [];
    const metaOp: StorageOp = {
      op: 'meta',
      entries: metaEntries,
      ...(metaRemoved.length > 0 ? { remove: [...new Set(metaRemoved)] } : {}),
    };
    ops.push(metaOp);
    for (const event of localEvents) ops.push({ op: 'putEvent', value: event });
    for (const event of newExactEvents) ops.push({ op: 'putEvent', value: event });
    for (const node of allPuts) ops.push({ op: 'putNode', value: node });
    for (const tombstone of allTombstones) ops.push({ op: 'tombstone', value: tombstone });
    for (const edge of allEdgePuts) ops.push({ op: 'putEdge', value: edge });
    for (const id of allDeleteNodes) ops.push({ op: 'deleteNode', id });
    for (const id of allDeleteEdges) ops.push({ op: 'deleteEdge', id });

    // 最终序列化明文记录大小复核（含 meta 完整字节；不含换行）
    const recordForSize = buildBatchRecord({
      seq: 1,
      epoch: newEpoch,
      prev: 'sha256:' + '0'.repeat(64),
      ops,
    });
    if (recordForSize.byteLength > MAX_DURABLE_BATCH_BYTES) {
      this.throwBatchTooLarge(finalOpsCount, recordForSize.byteLength);
    }

    const changed = localEvents.length > 0 || newExactEvents.length > 0 || allPuts.length > 0
      || allEdgePuts.length > 0 || allDeleteNodes.length > 0 || allDeleteEdges.length > 0
      || allTombstones.length > 0 || Boolean(input.progress) || Object.keys(extraEntries).length > 0;
    if (!changed) {
      return {
        kind: 'result',
        result: {
          status: 'duplicate',
          exactEvents: exactInput.length > 0 ? exactInput : undefined,
        },
      };
    }

    const result: CommitDurableBatchResult = {
      status: 'committed',
      ...(localEvents.length > 0 ? { localEvents } : {}),
      ...(exactInput.length > 0 ? { exactEvents: exactInput } : {}),
      ...(input.progress ? {
        progress: {
          operationId: input.progress.operationId,
          subOpKey: input.progress.subOpKey,
          index: input.progress.index,
          payloadHash: input.progress.payloadHash,
          nextCursor: input.progress.nextCursor ?? null,
          watermark: input.progress.watermark ?? null,
          final: input.progress.final,
          committed: true as const,
          expiresAt: (workingMeta.get(`progress:${input.progress.operationId}`) as DurableProgressRecord).expiresAt,
        },
      } : {}),
      ...(opData ? {
        result: internalOpResultOf(opData),
        opId: opData.opId,
        opAt: opData.at,
      } : {}),
      storageWriteEpoch: newEpoch,
    };

    const plan: DurableCommitPlan = {
      ops,
      metaEntries,
      metaRemoved: [...new Set(metaRemoved)],
      epoch: newEpoch,
      operations: finalOpsCount,
      result,
      newClock: localEvents.length > 0 || newExactEvents.length > 0 ? baseClock : {},
      localEvents,
      exactEvents: [...exactInput],
      changed: true,
    };
    return { kind: 'commit', plan };
  }

  private async executeBatchInTransaction(
    input: DurableBatchInput,
    permit: WritePermit,
    txn: { commit: (durableCommit: () => Promise<void>) => Promise<void> },
    maintenance: MaintenanceFence | null,
  ): Promise<CommitDurableBatchResult> {
    await this.ensureFreshViewInternal({ mode: 'read' });
    const prepared = await this.prepareBatch(input, this.nowFn());
    if (prepared.kind === 'result') return prepared.result;
    const plan = prepared.plan;
    // 维护事务 commit 顺序由 coordinator TransactionImpl 保证 verifyOwner→maintenance.assert→durableCommit
    void maintenance;
    await txn.commit(async () => {
      this.coordinator.markCommitPhase(permit.session, 'committing');
      await this.faultHook?.('before-persist', plan);
      await this.persistDurableCommit(plan);
      await this.faultHook?.('after-persist', plan);
      this.applyOpsToState(plan.ops);
      this.afterDurableCommit(plan);
    });
    if (plan.newClock && Object.keys(plan.newClock).length > 0) {
      this.coordinator.notifyCommittedVectorClock(plan.newClock);
    }
    if (plan.localEvents.length > 0) {
      this.coordinator.notifyCommittedLocalEvents(plan.localEvents, {
        batchId: `batch_${randomUUID()}`,
        operation: input.operation ?? 'durable_batch',
      });
    }
    return plan.result;
  }

  async commitDurableBatch(input: DurableBatchInput, permit: WritePermit): Promise<CommitDurableBatchResult> {
    this.assertOpen();
    return this.coordinator.runAuthorizedTransaction(permit, async (txn) => (
      this.executeBatchInTransaction(input, permit, txn, null)
    ));
  }

  async commitMaintenanceBatch(
    input: DurableBatchInput,
    permit: WritePermit,
    maintenance: MaintenanceFence,
  ): Promise<CommitDurableBatchResult> {
    this.assertOpen();
    return this.coordinator.runMaintenanceTransaction(permit, async (txn) => (
      this.executeBatchInTransaction(input, permit, txn, maintenance)
    ), maintenance);
  }

  async commitInternalObject(input: InternalCommitInput, permit: WritePermit): Promise<InternalCommitResult> {
    this.assertOpen();
    if (!input || typeof input !== 'object' || !Array.isArray(input.eventSpecs)
      || !Array.isArray(input.puts) || !Array.isArray(input.tombstones)) {
      throw new DurableBatchError('validation_failed', 'commitInternalObject input 非法');
    }
    const result = await this.commitDurableBatch({
      eventSpecs: input.eventSpecs,
      puts: input.puts,
      tombstones: input.tombstones,
      ...(input.opRecord !== undefined ? { opRecord: input.opRecord } : {}),
      expect: input.expect,
    }, permit);
    return {
      status: result.status,
      ...(result.result !== undefined ? { result: result.result } : {}),
      ...(result.opId !== undefined ? { opId: result.opId } : {}),
      ...(result.opAt !== undefined ? { opAt: result.opAt } : {}),
    };
  }

  async commitMaintenanceInternalObject(
    input: InternalCommitInput,
    permit: WritePermit,
    maintenance: MaintenanceFence,
  ): Promise<InternalCommitResult> {
    this.assertOpen();
    const result = await this.commitMaintenanceBatch({
      eventSpecs: input.eventSpecs,
      puts: input.puts,
      tombstones: input.tombstones,
      ...(input.opRecord !== undefined ? { opRecord: input.opRecord } : {}),
      expect: input.expect,
    }, permit, maintenance);
    return {
      status: result.status,
      ...(result.result !== undefined ? { result: result.result } : {}),
      ...(result.opId !== undefined ? { opId: result.opId } : {}),
      ...(result.opAt !== undefined ? { opAt: result.opAt } : {}),
    };
  }

  // ---------- 读原语（durable fresh view） ----------

  async getNode(id: string): Promise<Node | null> {
    this.assertOpen();
    await this.ensureFreshViewInternal({ mode: 'read' });
    return this.state.nodes.get(id) ?? null;
  }

  async listNodes(filter?: NodeFilter): Promise<Node[]> {
    this.assertOpen();
    await this.ensureFreshViewInternal({ mode: 'read' });
    return applyFilterNodes([...this.state.nodes.values()], filter);
  }

  async getEdge(id: string): Promise<Edge | null> {
    this.assertOpen();
    await this.ensureFreshViewInternal({ mode: 'read' });
    return this.state.edges.get(id) ?? null;
  }

  async listEdges(filter?: EdgeFilter): Promise<Edge[]> {
    this.assertOpen();
    await this.ensureFreshViewInternal({ mode: 'read' });
    return applyFilterEdges([...this.state.edges.values()], filter);
  }

  async getEvent(id: string): Promise<Event | null> {
    this.assertOpen();
    await this.ensureFreshViewInternal({ mode: 'read' });
    return this.state.events.find((e) => e.id === id) ?? null;
  }

  async listEvents(filter?: EventFilter): Promise<Event[]> {
    this.assertOpen();
    await this.ensureFreshViewInternal({ mode: 'read' });
    return applyFilterEvents(this.state.events, filter);
  }

  // ---------- 写原语（全部要求显式 permit；单逻辑写单 durable batch） ----------

  async putNode(node: Node, permit: WritePermit): Promise<void> {
    this.assertOpen();
    await this.commitDurableBatch({ puts: [node] }, permit);
  }

  async deleteNode(id: string, permit: WritePermit): Promise<void> {
    this.assertOpen();
    await this.commitDurableBatch({ deleteNodes: [id] }, permit);
  }

  async putEdge(edge: Edge, permit: WritePermit): Promise<void> {
    this.assertOpen();
    await this.commitDurableBatch({ edgePuts: [edge] }, permit);
  }

  async deleteEdge(id: string, permit: WritePermit): Promise<void> {
    this.assertOpen();
    await this.commitDurableBatch({ deleteEdges: [id] }, permit);
  }

  async putEvent(event: Event, permit: WritePermit): Promise<void> {
    this.assertOpen();
    if (!event || typeof event !== 'object') {
      throw new DurableBatchError('validation_failed', 'putEvent 需要合法事件对象');
    }
    if (typeof event.id !== 'string' || event.id.length === 0) {
      (event as { id: string }).id = `evt_${randomUUID()}`;
    }
    await this.commitRawMutation([{ op: 'putEvent', value: event }], 1, permit);
  }

  async deleteEvent(id: string, permit: WritePermit): Promise<void> {
    this.assertOpen();
    await this.commitRawMutation([{ op: 'deleteEvent', id }], 1, permit);
  }

  private async commitRawMutation(
    opsWithoutMeta: StorageOp[],
    operationCount: number,
    permit: WritePermit,
  ): Promise<void> {
    await this.coordinator.runAuthorizedTransaction(permit, async (txn) => {
      await this.ensureFreshViewInternal({ mode: 'read' });
      const newEpoch = this.metaNumber(this.state.meta, 'storageWriteEpoch', 0) + 1;
      const metaEntries = { storageWriteEpoch: newEpoch };
      const ops: StorageOp[] = [{ op: 'meta', entries: metaEntries }, ...opsWithoutMeta];
      const plan: DurableCommitPlan = {
        ops,
        metaEntries,
        metaRemoved: [],
        epoch: newEpoch,
        operations: operationCount,
        result: { status: 'committed', storageWriteEpoch: newEpoch },
        newClock: {},
        localEvents: [],
        exactEvents: [],
        changed: true,
      };
      await txn.commit(async () => {
        this.coordinator.markCommitPhase(permit.session, 'committing');
        await this.faultHook?.('before-persist', plan);
        await this.persistDurableCommit(plan);
        this.applyOpsToState(plan.ops);
        this.afterDurableCommit(plan);
      });
    });
  }

  // ---------- boot / 维护 ----------

  async migrateSchema(permit: WritePermit): Promise<void> {
    this.assertOpen();
    await this.coordinator.runAuthorizedTransaction(permit, async (txn) => {
      const meta = cloneMetaMap(this.state.meta);
      const schema = meta.get('schema') as { formatVersion?: number; engine?: string; logicalVersion?: number } | undefined;
      const needsInit = !schema || schema.formatVersion !== 2 || schema.logicalVersion !== 1
        || typeof meta.get('authorCounter') !== 'number' || !meta.get('vectorClock')
        || typeof meta.get('storageWriteEpoch') !== 'number' || !meta.get('opPurgeFilters');
      if (!needsInit) return;
      const entries: Record<string, unknown> = {
        authorCounter: typeof meta.get('authorCounter') === 'number' ? meta.get('authorCounter') : 0,
        vectorClock: normalizeClock(meta.get('vectorClock')),
        storageWriteEpoch: typeof meta.get('storageWriteEpoch') === 'number' ? meta.get('storageWriteEpoch') : 0,
        schema: { formatVersion: 2, engine: this.engine, logicalVersion: 1 },
        opPurgeFilters: meta.get('opPurgeFilters') && typeof meta.get('opPurgeFilters') === 'object'
          ? meta.get('opPurgeFilters') : {},
      };
      const epoch = (entries.storageWriteEpoch as number) + 1;
      entries.storageWriteEpoch = epoch;
      const ops: StorageOp[] = [{ op: 'meta', entries }];
      const plan: DurableCommitPlan = {
        ops,
        metaEntries: entries,
        metaRemoved: [],
        epoch,
        operations: 0,
        result: { status: 'committed', storageWriteEpoch: epoch },
        newClock: {},
        localEvents: [],
        exactEvents: [],
        changed: true,
      };
      await txn.commit(async () => {
        this.coordinator.markCommitPhase(permit.session, 'committing');
        await this.persistDurableCommit(plan);
        this.applyOpsToState(plan.ops);
        this.afterDurableCommit(plan);
      });
    });
  }

  async compact(_permit: WritePermit): Promise<void> {
    this.assertOpen();
    // MemoryStorage：无需压缩；JSON/SQLite 覆盖。
  }

  async purgeNamespace(namespace: string, permit: WritePermit): Promise<PurgeNamespaceResult> {
    this.assertOpen();
    const ns = normalizeNamespace(namespace);
    if (ns === '__internal__') {
      throw new DurableBatchError('invalid_namespace', '禁止 purge 保留内部命名空间 __internal__');
    }
    return this.coordinator.runAuthorizedTransaction(permit, async (txn) => {
      await this.ensureFreshViewInternal({ mode: 'read' });
      const now = this.nowFn();
      const nodesToDelete: string[] = [];
      const edgesToDelete: string[] = [];
      const eventsToDelete: string[] = [];
      let opRecordsDeleted = 0;
      let opPurgeFiltersUpdated = 0;
      const meta = cloneMetaMap(this.state.meta);
      const filters = (meta.get('opPurgeFilters') && typeof meta.get('opPurgeFilters') === 'object'
        ? cloneJsonValue(meta.get('opPurgeFilters')) : {}) as Record<string, { purgedNamespaces: string[]; at: number; purgeId: string }>;
      const purgeId = `purge_${randomUUID()}`;
      for (const node of this.state.nodes.values()) {
        if (normalizeNamespace(node.namespace) === ns) nodesToDelete.push(node.id);
      }
      for (const edge of this.state.edges.values()) {
        if (normalizeNamespace(edge.namespace) === ns) edgesToDelete.push(edge.id);
      }
      for (const event of this.state.events) {
        if (event.type === 'internal_object_op') {
          const data = event.data as { op?: string; scopeHash?: string; namespace?: string; targets?: Array<{ id: string; namespace: string }>; opId?: string };
          if (data.op === 'reintent') continue;
          if (data.op === 'delete' && data.opId) {
            const targets = Array.isArray(data.targets) ? data.targets : [];
            const allTargetsNs = targets.every((t) => normalizeNamespace(t.namespace) === ns);
            const allInNs = allTargetsNs && (targets.length > 0 ? true : normalizeNamespace(data.namespace) === ns);
            const someTargetsNs = targets.some((t) => normalizeNamespace(t.namespace) === ns);
            if (allInNs) {
              eventsToDelete.push(event.id);
              opRecordsDeleted += 1;
              delete filters[data.opId];
            } else if (someTargetsNs || (targets.length === 0 && normalizeNamespace(data.namespace) === ns)) {
              const existing = filters[data.opId];
              const purgedNamespaces = [...new Set([...(existing?.purgedNamespaces ?? []), ns])];
              const allPurged = targets.length > 0
                ? targets.every((t) => purgedNamespaces.includes(normalizeNamespace(t.namespace)))
                : purgedNamespaces.includes(normalizeNamespace(data.namespace) ?? 'default');
              if (allPurged) {
                eventsToDelete.push(event.id);
                opRecordsDeleted += 1;
                delete filters[data.opId];
              } else {
                filters[data.opId] = { purgedNamespaces, at: now, purgeId };
                opPurgeFiltersUpdated += 1;
              }
            }
          }
        } else if (normalizeNamespace(event.namespace) === ns) {
          eventsToDelete.push(event.id);
        }
      }
      if (Buffer.byteLength(canonicalJson(filters), 'utf8') > MAX_OP_PURGE_FILTERS_BYTES) {
        throw new DurableBatchError('op_purge_filters_full', 'opPurgeFilters 超过 128KiB 上限', {
          limit: MAX_OP_PURGE_FILTERS_BYTES,
        });
      }
      const newEpoch = this.metaNumber(meta, 'storageWriteEpoch', 0) + 1;
      const metaEntries: Record<string, unknown> = {
        storageWriteEpoch: newEpoch,
        opPurgeFilters: filters,
      };
      const ops: StorageOp[] = [{ op: 'meta', entries: metaEntries }];
      for (const id of nodesToDelete) ops.push({ op: 'deleteNode', id });
      for (const id of edgesToDelete) ops.push({ op: 'deleteEdge', id });
      for (const id of eventsToDelete) ops.push({ op: 'deleteEvent', id });
      const plan: DurableCommitPlan = {
        ops,
        metaEntries,
        metaRemoved: [],
        epoch: newEpoch,
        operations: nodesToDelete.length + edgesToDelete.length + eventsToDelete.length,
        result: { status: 'committed', storageWriteEpoch: newEpoch },
        newClock: {},
        localEvents: [],
        exactEvents: [],
        changed: true,
      };
      await txn.commit(async () => {
        this.coordinator.markCommitPhase(permit.session, 'committing');
        await this.faultHook?.('before-persist', plan);
        await this.persistDurableCommit(plan);
        this.applyOpsToState(plan.ops);
        this.afterDurableCommit(plan);
      });
      return {
        namespace: ns,
        eventIds: [...eventsToDelete],
        nodesDeleted: nodesToDelete.length,
        edgesDeleted: edgesToDelete.length,
        eventsDeleted: eventsToDelete.length,
        opRecordsDeleted,
        opPurgeFiltersUpdated,
        warning: 'namespace_purge_idempotency_lost',
        storageWriteEpoch: newEpoch,
      };
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.coordinator.unbindAdapter(this);
  }
}
