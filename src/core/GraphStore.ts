// GraphStore - 图存储核心实现（AB Phase 2：单逻辑写单 durable batch + 显式 WritePermit）
//
// 签名语义不变：实体不逐条签名，真实性由事件日志的内容寻址 ID + 事件级签名承载。
// 所有 mutation 必须显式传 permit（最后一个参数）；每次 API 调用恰好一个
// commitDurableBatch（eventSpecs + prepareProjections），事件与投影原子提交。

import { DurableBatchError, MAX_DURABLE_BATCH_BYTES, MAX_DURABLE_BATCH_OPS, type StorageAdapter, type ProjectionResult, type InternalEventSpec } from '../storage/StorageAdapter.js';
import { canonicalJson } from '../storage/canonical.js';
import type { Node, Edge, NodeFilter, EdgeFilter, TraverseOptions, TraverseResult } from '../types/index.js';
import type { EventLog } from '../eventlog/EventLog.js';
import type { Event } from '../types/event.js';
import type { WritePermit, StorageWriteCoordinator } from '../storage/WritePermit.js';
import { VectorClock } from '../sync/index.js';
import { matchesNamespace, normalizeNamespace } from './namespace.js';
import { ValidationError } from '../errors.js';
import { ulid } from 'ulid';

export interface GraphStoreConfig {
  storage: StorageAdapter;
  author: string;
  /** 配置后，所有图变更自动写入带签名的事件日志（Phase 3 同步的前提） */
  eventLog?: EventLog;
  coordinator?: StorageWriteCoordinator;
}

export interface DeleteNodeOptions {
  deletedAt?: number;
  data?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

function withEventClock<T extends Node | Edge>(entity: T, event: Event): T {
  return {
    ...entity,
    clocks: { ...event.vectorClock },
    vectorClock: { ...event.vectorClock },
  };
}

function buildDeletionMirrorMetadata(data: unknown, eventId: string): Record<string, unknown> | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const mirror: Record<string, unknown> = {};
  for (const key of ['deletionScopeV1', 'deletionOriginV1']) {
    const additive = record[key];
    if (additive && typeof additive === 'object' && !Array.isArray(additive)) {
      mirror[key] = { ...(additive as Record<string, unknown>), evidenceEventIds: [eventId] };
    }
  }
  return Object.keys(mirror).length > 0 ? mirror : null;
}

function isInternalNodeMeta(node: Node): boolean {
  const metadata = node.metadata as Record<string, unknown> | undefined;
  if (!metadata) return false;
  if (metadata.internal === true) return true;
  const internalObject = metadata.internalObject;
  return Boolean(internalObject && typeof internalObject === 'object');
}

function internalKindOfNode(node: Node): string | null {
  const metadata = node.metadata as Record<string, unknown> | undefined;
  const internalObject = metadata?.internalObject;
  if (internalObject && typeof internalObject === 'object') {
    const kind = (internalObject as { kind?: unknown }).kind;
    if (typeof kind === 'string' && kind.length > 0) return kind;
  }
  return null;
}

export interface GraphBatchDeps {
  storage: StorageAdapter;
  eventLog?: EventLog;
  author: string;
  coordinator: StorageWriteCoordinator;
  localOnlyClock: <T extends { clocks?: Record<string, number>; vectorClock?: Record<string, number> }>(entity: T) => T;
}

/** 单逻辑写批构建器：多个原语/级联变更合并为一次 commitDurableBatch。 */
export class GraphMutationBatch {
  private readonly entries: Array<{ eventSpec?: InternalEventSpec; nodeBase?: Node; edgeBase?: Edge }> = [];
  private readonly nodes = new Map<string, Node>();
  private readonly edges = new Map<string, Edge>();
  private readonly deletedNodes = new Set<string>();
  private readonly deletedEdges = new Set<string>();
  private readonly deps: GraphBatchDeps;

  constructor(deps: GraphBatchDeps) {
    this.deps = deps;
  }

  private async currentNode(id: string): Promise<Node | null> {
    if (this.nodes.has(id)) return this.nodes.get(id) ?? null;
    const loaded = await this.deps.storage.getNode(id);
    if (loaded) this.nodes.set(id, loaded);
    return loaded;
  }

  private async currentEdge(id: string): Promise<Edge | null> {
    if (this.edges.has(id)) return this.edges.get(id) ?? null;
    const loaded = await this.deps.storage.getEdge(id);
    if (loaded) this.edges.set(id, loaded);
    return loaded;
  }

  private pushNodeEvent(
    eventSpec: InternalEventSpec,
    base: Node,
  ): void {
    delete base.clocks;
    delete base.vectorClock;
    this.nodes.set(base.id, base);
    this.entries.push({ eventSpec, nodeBase: base });
  }

  private pushEdgeEvent(
    eventSpec: InternalEventSpec,
    base: Edge,
  ): void {
    delete base.clocks;
    delete base.vectorClock;
    this.edges.set(base.id, base);
    this.entries.push({ eventSpec, edgeBase: base });
  }

  async getNode(id: string): Promise<Node | null> {
    return this.currentNode(id);
  }

  async createNode(
    type: string,
    content: Record<string, unknown>,
    labels?: string[],
    options?: { validFrom?: number; validTo?: number; namespace?: string; metadata?: Record<string, unknown> },
  ): Promise<Node> {
    const now = Date.now();
    const base: Node = {
      id: ulid(),
      type,
      content,
      labels: labels || [],
      createdBy: this.deps.author,
      signature: '',
      createdAt: now,
      updatedAt: now,
      validFrom: options?.validFrom ?? now,
      validTo: options?.validTo ?? 9999999999999,
      tags: [],
      namespace: normalizeNamespace(options?.namespace),
      ...(options?.metadata !== undefined ? { metadata: { ...options.metadata } } : {}),
    };
    this.pushNodeEvent(
      { type: 'node_created', data: { node: { ...base } }, namespace: base.namespace },
      base,
    );
    return base;
  }

  async updateNode(id: string, updates: Partial<Node>): Promise<Node | null> {
    const existing = await this.currentNode(id);
    if (!existing) return null;
    const now = Date.now();
    const base: Node = {
      ...existing,
      ...updates,
      id,
      updatedAt: now,
      updatedBy: this.deps.author,
      createdAt: existing.createdAt,
      validFrom: existing.validFrom,
      validTo: existing.validTo,
      tags: existing.tags,
      namespace: updates.namespace !== undefined ? normalizeNamespace(updates.namespace) : existing.namespace,
    };
    this.pushNodeEvent(
      { type: 'node_updated', data: { nodeId: id, newVersion: { ...base } }, namespace: base.namespace },
      base,
    );
    return base;
  }

  async updateNodeValidity(
    id: string,
    validTo: number,
    metadata?: Record<string, unknown>,
    expectedUpdatedAt?: number,
  ): Promise<Node | null> {
    const existing = await this.currentNode(id);
    if (!existing) return null;
    if (existing.deletedAt) return null;
    if (typeof validTo !== 'number' || !Number.isFinite(validTo)) return null;
    if (expectedUpdatedAt !== undefined && existing.updatedAt !== expectedUpdatedAt) return null;
    const now = Date.now();
    const base: Node = {
      ...existing,
      id,
      validTo,
      ...(metadata !== undefined ? { metadata: { ...(existing.metadata ?? {}), ...metadata } } : {}),
      updatedAt: now,
      updatedBy: this.deps.author,
      createdAt: existing.createdAt,
      validFrom: existing.validFrom,
      tags: existing.tags,
    };
    this.pushNodeEvent(
      { type: 'node_updated', data: { nodeId: id, newVersion: { ...base } }, namespace: base.namespace },
      base,
    );
    return base;
  }

  async deleteNode(id: string, opts?: DeleteNodeOptions): Promise<boolean> {
    const existing = await this.currentNode(id);
    if (!existing) return false;
    const now = opts?.deletedAt !== undefined && Number.isFinite(opts.deletedAt) ? opts.deletedAt : Date.now();
    const base: Node = {
      ...existing,
      ...(opts?.metadata !== undefined ? { metadata: { ...(existing.metadata ?? {}), ...opts.metadata } } : {}),
      deletedAt: now,
      deletedBy: this.deps.author,
      validTo: now,
      updatedAt: now,
    };
    const internal = isInternalNodeMeta(existing);
    const internalKind = internalKindOfNode(existing);
    this.pushNodeEvent(
      {
        type: 'node_deleted',
        data: {
          nodeId: id,
          deletionTime: now,
          ...(internal ? { internal: true } : {}),
          ...(internalKind ? { internalObjectKind: internalKind } : {}),
          ...(opts?.data ?? {}),
        },
        namespace: base.namespace,
      },
      base,
    );
    this.deletedNodes.add(id);
    return true;
  }

  async addTag(nodeId: string, tag: string): Promise<Node | null> {
    const existing = await this.currentNode(nodeId);
    if (!existing) return null;
    if ((existing.tags ?? []).includes(tag)) return existing;
    const now = Date.now();
    const base: Node = {
      ...existing,
      tags: [...(existing.tags ?? []), tag],
      updatedAt: now,
      updatedBy: this.deps.author,
    };
    this.pushNodeEvent(
      { type: 'tag_added', data: { nodeId, tag }, namespace: base.namespace },
      base,
    );
    return base;
  }

  async removeTag(nodeId: string, tag: string): Promise<Node | null> {
    const existing = await this.currentNode(nodeId);
    if (!existing) return null;
    if (!(existing.tags ?? []).includes(tag)) return existing;
    const now = Date.now();
    const base: Node = {
      ...existing,
      tags: (existing.tags ?? []).filter((t) => t !== tag),
      updatedAt: now,
      updatedBy: this.deps.author,
    };
    this.pushNodeEvent(
      { type: 'tag_removed', data: { nodeId, tag }, namespace: base.namespace },
      base,
    );
    return base;
  }

  async createEdge(
    source: string,
    target: string,
    relation: string,
    labels?: string[],
    options?: { namespace?: string },
  ): Promise<Edge> {
    const now = Date.now();
    const sourceNode = await this.currentNode(source);
    const namespace = normalizeNamespace(options?.namespace ?? sourceNode?.namespace);
    const base: Edge = {
      id: ulid(),
      type: 'edge',
      source,
      target,
      relation,
      createdBy: this.deps.author,
      signature: '',
      createdAt: now,
      updatedAt: now,
      labels: labels || [],
      validFrom: now,
      validTo: 9999999999999,
      namespace,
    };
    this.pushEdgeEvent(
      { type: 'edge_created', data: { edge: { ...base } }, namespace: base.namespace },
      base,
    );
    return base;
  }

  async updateEdge(id: string, updates: Partial<Edge>): Promise<Edge | null> {
    const existing = await this.currentEdge(id);
    if (!existing) return null;
    const now = Date.now();
    const base: Edge = {
      ...existing,
      ...updates,
      id,
      updatedAt: now,
      updatedBy: this.deps.author,
      createdAt: existing.createdAt,
      validFrom: existing.validFrom,
      validTo: existing.validTo,
      namespace: updates.namespace !== undefined ? normalizeNamespace(updates.namespace) : existing.namespace,
    };
    this.pushEdgeEvent(
      { type: 'edge_updated', data: { edgeId: id, newVersion: { ...base } }, namespace: base.namespace },
      base,
    );
    return base;
  }

  async deleteEdge(id: string): Promise<boolean> {
    const existing = await this.currentEdge(id);
    if (!existing) return false;
    const now = Date.now();
    const base: Edge = {
      ...existing,
      deletedAt: now,
      deletedBy: this.deps.author,
      validTo: now,
      updatedAt: now,
    };
    this.pushEdgeEvent(
      { type: 'edge_deleted', data: { edgeId: id, deletionTime: now }, namespace: base.namespace },
      base,
    );
    this.deletedEdges.add(id);
    return true;
  }

  get isEmpty(): boolean {
    return this.entries.length === 0;
  }

  /** 写前校验单批 500 ops / 1MiB 上限（不改变 staged 状态）；超限抛 DURABLE_BATCH_TOO_LARGE。 */
  precheckLimits(): void {
    if (this.entries.length === 0) return;
    const eventSpecs = this.entries.map((entry) => entry.eventSpec!);
    const puts = this.entries.filter((entry) => entry.nodeBase !== undefined).map((entry) => entry.nodeBase!);
    const edgePuts = this.entries.filter((entry) => entry.edgeBase !== undefined).map((entry) => entry.edgeBase!);
    const withEventLog = this.deps.eventLog !== undefined;
    const ops = withEventLog
      ? eventSpecs.length + puts.length + edgePuts.length
      : puts.length + edgePuts.length;
    if (ops > MAX_DURABLE_BATCH_OPS) {
      throw new DurableBatchError('DURABLE_BATCH_TOO_LARGE', 'durable batch 超过 500 ops / 1MiB 上限', {
        code: 'DURABLE_BATCH_TOO_LARGE',
        maxOps: MAX_DURABLE_BATCH_OPS,
        maxBytes: MAX_DURABLE_BATCH_BYTES,
        ops,
      });
    }
    const bytes = Buffer.byteLength(canonicalJson({ eventSpecs, puts, edgePuts }), 'utf8');
    if (bytes > MAX_DURABLE_BATCH_BYTES) {
      throw new DurableBatchError('DURABLE_BATCH_TOO_LARGE', 'durable batch 超过 500 ops / 1MiB 上限', {
        code: 'DURABLE_BATCH_TOO_LARGE',
        maxOps: MAX_DURABLE_BATCH_OPS,
        maxBytes: MAX_DURABLE_BATCH_BYTES,
        bytes,
      });
    }
  }

  /**
   * 提交全部已构造 mutation 为一次 commitDurableBatch。
   * 返回最终节点/边（带最后事件 clock，与逐次调用语义一致）。
   */
  async commit(
    permit: WritePermit,
    operation: string,
  ): Promise<{ nodes: Node[]; edges: Edge[]; localEvents: Event[] }> {
    this.deps.coordinator.assertWriteLocked(permit);
    if (this.entries.length === 0) return { nodes: [], edges: [], localEvents: [] };
    const eventLog = this.deps.eventLog;
    const finalNodes = new Map<string, Node>();
    const finalEdges = new Map<string, Edge>();
    if (!eventLog) {
      const puts: Node[] = [];
      const edgePuts: Edge[] = [];
      for (const entry of this.entries) {
        if (entry.nodeBase) {
          const withClock = this.deps.localOnlyClock({ ...entry.nodeBase });
          puts.push(withClock);
          finalNodes.set(withClock.id, withClock);
        }
        if (entry.edgeBase) {
          const withClock = this.deps.localOnlyClock({ ...entry.edgeBase });
          edgePuts.push(withClock);
          finalEdges.set(withClock.id, withClock);
        }
      }
      await this.deps.storage.commitDurableBatch({
        puts,
        edgePuts,
        author: this.deps.author,
        operation,
      }, permit);
      return {
        nodes: [...finalNodes.values()],
        edges: [...finalEdges.values()],
        localEvents: [],
      };
    }
    const entries = this.entries;
    const input = {
      eventSpecs: entries.map((entry) => entry.eventSpec!),
      author: eventLog.getDeviceId(),
      materializer: eventLog.getMaterializer(),
      operation,
      prepareProjections: ({ localEvents }: { localEvents: Event[] }) => {
        const puts: Node[] = [];
        const edgePuts: Edge[] = [];
        entries.forEach((entry, index) => {
          const event = localEvents[index]!;
          if (entry.nodeBase) {
            let projected = withEventClock(entry.nodeBase, event);
            if (entry.eventSpec?.type === 'node_deleted') {
              const mirror = buildDeletionMirrorMetadata(entry.eventSpec.data, event.id);
              if (mirror) {
                projected = {
                  ...projected,
                  metadata: {
                    ...(projected.metadata && typeof projected.metadata === 'object' ? projected.metadata as Record<string, unknown> : {}),
                    ...mirror,
                  },
                };
              }
            }
            puts.push(projected);
            if (!this.deletedNodes.has(projected.id)) finalNodes.set(projected.id, projected);
          }
          if (entry.edgeBase) {
            const projected = withEventClock(entry.edgeBase, event);
            edgePuts.push(projected);
            if (!this.deletedEdges.has(projected.id)) finalEdges.set(projected.id, projected);
          }
        });
        return { puts, edgePuts };
      },
    };
    const result = await this.deps.storage.commitDurableBatch(input, permit);
    return {
      nodes: [...finalNodes.values()],
      edges: [...finalEdges.values()],
      localEvents: result.localEvents ?? [],
    };
  }
}

export class GraphStore {
  private storage: StorageAdapter;
  private author: string;
  private clock: VectorClock;
  private eventLog?: EventLog;
  private coordinator: StorageWriteCoordinator;

  constructor(config: GraphStoreConfig) {
    this.storage = config.storage;
    this.author = config.author;
    this.clock = new VectorClock();
    this.eventLog = config.eventLog;
    this.coordinator = config.coordinator
      ?? config.eventLog?.coordinator
      ?? config.storage.getCoordinator();
  }

  private localOnlyClock<T extends { clocks?: Record<string, number>; vectorClock?: Record<string, number> }>(entity: T): T {
    this.clock.increment(this.author);
    const clock = this.clock.toJSON();
    return { ...entity, clocks: clock, vectorClock: clock };
  }

  getCoordinator(): StorageWriteCoordinator {
    return this.coordinator;
  }

  createMutationBatch(): GraphMutationBatch {
    return new GraphMutationBatch({
      storage: this.storage,
      ...(this.eventLog ? { eventLog: this.eventLog } : {}),
      author: this.author,
      coordinator: this.coordinator,
      localOnlyClock: (entity) => this.localOnlyClock(entity),
    });
  }

  private eventCommitInput(
    eventSpec: InternalEventSpec,
    permit: WritePermit,
    prepare: (localEvents: Event[]) => ProjectionResult,
    operation: string,
  ) {
    const eventLog = this.eventLog;
    if (eventLog) {
      return {
        eventSpecs: [eventSpec],
        author: eventLog.getDeviceId(),
        materializer: eventLog.getMaterializer(),
        operation,
        prepareProjections: ({ localEvents }: { localEvents: Event[] }) => prepare(localEvents),
      };
    }
    return {
      eventSpecs: [] as InternalEventSpec[],
      author: this.author,
      operation,
      prepareProjections: ({ localEvents }: { localEvents: Event[] }) => prepare(localEvents),
    };
  }

  async createNode(
    type: string,
    content: Record<string, unknown>,
    labels: string[] | undefined,
    options: { validFrom?: number; validTo?: number; namespace?: string; metadata?: Record<string, unknown> } | undefined,
    permit: WritePermit,
  ): Promise<Node> {
    this.coordinator.assertWriteLocked(permit as WritePermit);
    const now = Date.now();
    const base: Node = {
      id: ulid(),
      type,
      content,
      labels: labels || [],
      createdBy: this.author,
      signature: '',
      createdAt: now,
      updatedAt: now,
      validFrom: options?.validFrom ?? now,
      validTo: options?.validTo ?? 9999999999999,
      tags: [],
      namespace: normalizeNamespace(options?.namespace),
      ...(options?.metadata !== undefined ? { metadata: { ...options.metadata } } : {}),
    };
    if (!this.eventLog) {
      const node = this.localOnlyClock(base);
      await this.storage.commitDurableBatch(
        { puts: [node], author: this.author, operation: 'graph_create_node' },
        permit as WritePermit,
      );
      return node;
    }
    const input = this.eventCommitInput(
      { type: 'node_created', data: { node: { ...base } }, namespace: base.namespace },
      permit as WritePermit,
      (localEvents) => {
        const event = localEvents[0]!;
        return { puts: [withEventClock(base, event)] };
      },
      'graph_create_node',
    );
    const result = await this.storage.commitDurableBatch(input, permit as WritePermit);
    const event = result.localEvents?.[0];
    return event ? withEventClock(base, event) : base;
  }

  async updateNode(id: string, updates: Partial<Node>, permit: WritePermit): Promise<Node | null> {
    this.coordinator.assertWriteLocked(permit as WritePermit);
    const existing = await this.storage.getNode(id);
    if (!existing) return null;
    const now = Date.now();
    const base: Node = {
      ...existing,
      ...updates,
      id,
      updatedAt: now,
      updatedBy: this.author,
      createdAt: existing.createdAt,
      validFrom: existing.validFrom,
      validTo: existing.validTo,
      tags: existing.tags,
      namespace: updates.namespace !== undefined ? normalizeNamespace(updates.namespace) : existing.namespace,
    };
    delete base.clocks;
    delete base.vectorClock;
    if (!this.eventLog) {
      const updated = this.localOnlyClock(base);
      await this.storage.commitDurableBatch(
        { puts: [updated], author: this.author, operation: 'graph_update_node' },
        permit as WritePermit,
      );
      return updated;
    }
    const input = this.eventCommitInput(
      { type: 'node_updated', data: { nodeId: id, newVersion: { ...base } }, namespace: base.namespace },
      permit as WritePermit,
      (localEvents) => ({ puts: [withEventClock(base, localEvents[0]!)] }),
      'graph_update_node',
    );
    const result = await this.storage.commitDurableBatch(input, permit as WritePermit);
    const event = result.localEvents?.[0];
    return event ? withEventClock(base, event) : base;
  }

  async updateNodeValidity(
    id: string,
    validTo: number,
    metadata: Record<string, unknown> | undefined,
    expectedUpdatedAt: number | undefined,
    permit: WritePermit,
  ): Promise<Node | null> {
    this.coordinator.assertWriteLocked(permit as WritePermit);
    const existing = await this.storage.getNode(id);
    if (!existing) return null;
    if (existing.deletedAt) return null;
    if (typeof validTo !== 'number' || !Number.isFinite(validTo)) return null;
    if (expectedUpdatedAt !== undefined && existing.updatedAt !== expectedUpdatedAt) return null;
    const now = Date.now();
    const base: Node = {
      ...existing,
      id,
      validTo,
      ...(metadata !== undefined ? { metadata: { ...(existing.metadata ?? {}), ...metadata } } : {}),
      updatedAt: now,
      updatedBy: this.author,
      createdAt: existing.createdAt,
      validFrom: existing.validFrom,
      tags: existing.tags,
    };
    delete base.clocks;
    delete base.vectorClock;
    if (!this.eventLog) {
      const updated = this.localOnlyClock(base);
      await this.storage.commitDurableBatch(
        { puts: [updated], author: this.author, operation: 'graph_update_node_validity' },
        permit as WritePermit,
      );
      return updated;
    }
    const input = this.eventCommitInput(
      { type: 'node_updated', data: { nodeId: id, newVersion: { ...base } }, namespace: base.namespace },
      permit as WritePermit,
      (localEvents) => ({ puts: [withEventClock(base, localEvents[0]!)] }),
      'graph_update_node_validity',
    );
    const result = await this.storage.commitDurableBatch(input, permit as WritePermit);
    const event = result.localEvents?.[0];
    return event ? withEventClock(base, event) : base;
  }

  async deleteNode(id: string, permit: WritePermit, opts?: DeleteNodeOptions): Promise<boolean> {
    this.coordinator.assertWriteLocked(permit as WritePermit);
    const existing = await this.storage.getNode(id);
    if (!existing) return false;
    const now = opts?.deletedAt !== undefined && Number.isFinite(opts.deletedAt) ? opts.deletedAt : Date.now();
    const base: Node = {
      ...existing,
      ...(opts?.metadata !== undefined ? { metadata: { ...(existing.metadata ?? {}), ...opts.metadata } } : {}),
      deletedAt: now,
      deletedBy: this.author,
      validTo: now,
      updatedAt: now,
    };
    delete base.clocks;
    delete base.vectorClock;
    if (!this.eventLog) {
      const deleted = this.localOnlyClock(base);
      await this.storage.commitDurableBatch(
        { puts: [deleted], author: this.author, operation: 'graph_delete_node' },
        permit as WritePermit,
      );
      return true;
    }
    const internal = isInternalNodeMeta(existing);
    const internalKind = internalKindOfNode(existing);
    const deleteData = {
      nodeId: id,
      deletionTime: now,
      ...(internal ? { internal: true } : {}),
      ...(internalKind ? { internalObjectKind: internalKind } : {}),
      ...(opts?.data ?? {}),
    };
    const input = this.eventCommitInput(
      {
        type: 'node_deleted',
        data: deleteData,
        namespace: base.namespace,
      },
      permit as WritePermit,
      (localEvents) => {
        const event = localEvents[0]!;
        const mirror = buildDeletionMirrorMetadata(deleteData, event.id);
        const nodeBase = mirror
          ? { ...base, metadata: { ...(base.metadata && typeof base.metadata === 'object' ? base.metadata as Record<string, unknown> : {}), ...mirror } }
          : base;
        return { puts: [withEventClock(nodeBase, event)] };
      },
      'graph_delete_node',
    );
    await this.storage.commitDurableBatch(input, permit as WritePermit);
    return true;
  }

  async getNode(id: string): Promise<Node | null> {
    return this.storage.getNode(id);
  }

  async listNodes(filter?: NodeFilter): Promise<Node[]> {
    return this.storage.listNodes(filter || {});
  }

  async createEdge(
    source: string,
    target: string,
    relation: string,
    labels: string[] | undefined,
    options: { namespace?: string } | undefined,
    permit: WritePermit,
  ): Promise<Edge> {
    this.coordinator.assertWriteLocked(permit as WritePermit);
    const now = Date.now();
    const sourceNode = await this.storage.getNode(source);
    const namespace = normalizeNamespace(options?.namespace ?? sourceNode?.namespace);
    const base: Edge = {
      id: ulid(),
      type: 'edge',
      source,
      target,
      relation,
      createdBy: this.author,
      signature: '',
      createdAt: now,
      updatedAt: now,
      labels: labels || [],
      validFrom: now,
      validTo: 9999999999999,
      namespace,
    };
    if (!this.eventLog) {
      const edge = this.localOnlyClock(base);
      await this.storage.commitDurableBatch(
        { edgePuts: [edge], author: this.author, operation: 'graph_create_edge' },
        permit as WritePermit,
      );
      return edge;
    }
    const input = this.eventCommitInput(
      { type: 'edge_created', data: { edge: { ...base } }, namespace: base.namespace },
      permit as WritePermit,
      (localEvents) => ({ edgePuts: [withEventClock(base, localEvents[0]!)] }),
      'graph_create_edge',
    );
    const result = await this.storage.commitDurableBatch(input, permit as WritePermit);
    const event = result.localEvents?.[0];
    return event ? withEventClock(base, event) : base;
  }

  async updateEdge(id: string, updates: Partial<Edge>, permit: WritePermit): Promise<Edge | null> {
    this.coordinator.assertWriteLocked(permit as WritePermit);
    const existing = await this.storage.getEdge(id);
    if (!existing) return null;
    const now = Date.now();
    const base: Edge = {
      ...existing,
      ...updates,
      id,
      updatedAt: now,
      updatedBy: this.author,
      createdAt: existing.createdAt,
      validFrom: existing.validFrom,
      validTo: existing.validTo,
      namespace: updates.namespace !== undefined ? normalizeNamespace(updates.namespace) : existing.namespace,
    };
    delete base.clocks;
    delete base.vectorClock;
    if (!this.eventLog) {
      const updated = this.localOnlyClock(base);
      await this.storage.commitDurableBatch(
        { edgePuts: [updated], author: this.author, operation: 'graph_update_edge' },
        permit as WritePermit,
      );
      return updated;
    }
    const input = this.eventCommitInput(
      { type: 'edge_updated', data: { edgeId: id, newVersion: { ...base } }, namespace: base.namespace },
      permit as WritePermit,
      (localEvents) => ({ edgePuts: [withEventClock(base, localEvents[0]!)] }),
      'graph_update_edge',
    );
    const result = await this.storage.commitDurableBatch(input, permit as WritePermit);
    const event = result.localEvents?.[0];
    return event ? withEventClock(base, event) : base;
  }

  async deleteEdge(id: string, permit: WritePermit): Promise<boolean> {
    this.coordinator.assertWriteLocked(permit as WritePermit);
    const existing = await this.storage.getEdge(id);
    if (!existing) return false;
    const now = Date.now();
    const base: Edge = {
      ...existing,
      deletedAt: now,
      deletedBy: this.author,
      validTo: now,
      updatedAt: now,
    };
    delete base.clocks;
    delete base.vectorClock;
    if (!this.eventLog) {
      const deleted = this.localOnlyClock(base);
      await this.storage.commitDurableBatch(
        { edgePuts: [deleted], author: this.author, operation: 'graph_delete_edge' },
        permit as WritePermit,
      );
      return true;
    }
    const input = this.eventCommitInput(
      { type: 'edge_deleted', data: { edgeId: id, deletionTime: now }, namespace: base.namespace },
      permit as WritePermit,
      (localEvents) => ({ edgePuts: [withEventClock(base, localEvents[0]!)] }),
      'graph_delete_edge',
    );
    await this.storage.commitDurableBatch(input, permit as WritePermit);
    return true;
  }

  /** 为节点添加标签（spec-003 AddTag；幂等） */
  async addTag(nodeId: string, tag: string, permit: WritePermit): Promise<Node | null> {
    this.coordinator.assertWriteLocked(permit as WritePermit);
    const existing = await this.storage.getNode(nodeId);
    if (!existing) return null;
    if ((existing.tags ?? []).includes(tag)) return existing;
    const now = Date.now();
    const base: Node = {
      ...existing,
      tags: [...(existing.tags ?? []), tag],
      updatedAt: now,
      updatedBy: this.author,
    };
    delete base.clocks;
    delete base.vectorClock;
    if (!this.eventLog) {
      const updated = this.localOnlyClock(base);
      await this.storage.commitDurableBatch(
        { puts: [updated], author: this.author, operation: 'graph_add_tag' },
        permit as WritePermit,
      );
      return updated;
    }
    const input = this.eventCommitInput(
      { type: 'tag_added', data: { nodeId, tag }, namespace: base.namespace },
      permit as WritePermit,
      (localEvents) => ({ puts: [withEventClock(base, localEvents[0]!)] }),
      'graph_add_tag',
    );
    const result = await this.storage.commitDurableBatch(input, permit as WritePermit);
    const event = result.localEvents?.[0];
    return event ? withEventClock(base, event) : base;
  }

  /** 移除节点标签（spec-003 RemoveTag；幂等） */
  async removeTag(nodeId: string, tag: string, permit: WritePermit): Promise<Node | null> {
    this.coordinator.assertWriteLocked(permit as WritePermit);
    const existing = await this.storage.getNode(nodeId);
    if (!existing) return null;
    if (!(existing.tags ?? []).includes(tag)) return existing;
    const now = Date.now();
    const base: Node = {
      ...existing,
      tags: (existing.tags ?? []).filter((t) => t !== tag),
      updatedAt: now,
      updatedBy: this.author,
    };
    delete base.clocks;
    delete base.vectorClock;
    if (!this.eventLog) {
      const updated = this.localOnlyClock(base);
      await this.storage.commitDurableBatch(
        { puts: [updated], author: this.author, operation: 'graph_remove_tag' },
        permit as WritePermit,
      );
      return updated;
    }
    const input = this.eventCommitInput(
      { type: 'tag_removed', data: { nodeId, tag }, namespace: base.namespace },
      permit as WritePermit,
      (localEvents) => ({ puts: [withEventClock(base, localEvents[0]!)] }),
      'graph_remove_tag',
    );
    const result = await this.storage.commitDurableBatch(input, permit as WritePermit);
    const event = result.localEvents?.[0];
    return event ? withEventClock(base, event) : base;
  }

  async getEdge(id: string): Promise<Edge | null> {
    return this.storage.getEdge(id);
  }

  async listEdges(filter?: EdgeFilter): Promise<Edge[]> {
    return this.storage.listEdges(filter || {});
  }

  async getNeighbors(nodeId: string, direction?: 'incoming' | 'outgoing' | 'both'): Promise<Edge[]> {
    const filter: EdgeFilter = { limit: 100 };
    if (direction === 'incoming') {
      filter.target = nodeId;
    } else if (direction === 'outgoing') {
      filter.source = nodeId;
    } else {
      const incoming = await this.storage.listEdges({ target: nodeId });
      const outgoing = await this.storage.listEdges({ source: nodeId });
      return [...incoming, ...outgoing];
    }
    return this.storage.listEdges(filter);
  }

  /**
   * 图遍历（spec-004 TraverseOptions）：从起点 BFS，
   * 支持深度/边类型/方向/删除过滤，visited 集合防环。
   */
  async traverse(startId: string, options: TraverseOptions = {}): Promise<TraverseResult> {
    const maxDepth = options.maxDepth ?? 3;
    const direction = options.direction ?? 'both';
    const includeDeleted = options.includeDeleted ?? false;
    const visited = options.visited ?? new Set<string>();
    const namespaceFilter = options.namespace;
    const result: TraverseResult = { visitedNodes: [], visitedEdges: [], path: [] };
    const start = await this.storage.getNode(startId);
    if (
      !start
      || (!includeDeleted && start.deletedAt)
      || !matchesNamespace(start.namespace, namespaceFilter)
      || visited.has(startId)
    ) {
      return result;
    }
    visited.add(startId);
    result.visitedNodes.push(start);
    result.path.push({ nodeId: startId });
    let frontier: Array<{ nodeId: string; depth: number }> = [{ nodeId: startId, depth: 0 }];
    while (frontier.length > 0) {
      const next: Array<{ nodeId: string; depth: number }> = [];
      for (const { nodeId, depth } of frontier) {
        if (depth >= maxDepth) continue;
        const edges = await this.getNeighbors(nodeId, direction);
        for (const edge of edges) {
          if (!includeDeleted && edge.deletedAt) continue;
          if (options.edgeTypes && !options.edgeTypes.includes(edge.relation)) continue;
          if (!matchesNamespace(edge.namespace, namespaceFilter)) continue;
          const otherId = edge.source === nodeId ? edge.target : edge.source;
          if (visited.has(otherId)) continue;
          const other = await this.storage.getNode(otherId);
          if (!other || (!includeDeleted && other.deletedAt) || !matchesNamespace(other.namespace, namespaceFilter)) {
            continue;
          }
          visited.add(otherId);
          result.visitedEdges.push(edge);
          result.visitedNodes.push(other);
          result.path.push({ nodeId: otherId, edgeId: edge.id });
          next.push({ nodeId: otherId, depth: depth + 1 });
        }
      }
      frontier = next;
    }
    return result;
  }

  /** 批量新增节点（单个逻辑写单 batch；超过 500 ops/1MiB 整体拒绝 413，不静默分片）。 */
  async batchAddNodes(
    nodes: Array<{ type: string; content: Record<string, unknown>; labels?: string[] }>,
    permit: WritePermit,
  ): Promise<Node[]> {
    this.coordinator.assertWriteLocked(permit as WritePermit);
    if (!Array.isArray(nodes) || nodes.length === 0) return [];
    // 2 ops/item（eventSpec + putNode projection）；入口预检避免做无谓工作
    const opCount = nodes.length * 2;
    const now = Date.now();
    const bases: Node[] = nodes.map((nodeData) => ({
      id: ulid(),
      type: nodeData.type,
      content: nodeData.content,
      labels: nodeData.labels || [],
      createdBy: this.author,
      signature: '',
      createdAt: now,
      updatedAt: now,
      validFrom: now,
      validTo: 9999999999999,
      tags: [],
      namespace: normalizeNamespace(),
    }));
    if (!this.eventLog) {
      const created = bases.map((base) => this.localOnlyClock(base));
      await this.storage.commitDurableBatch(
        { puts: created, author: this.author, operation: 'graph_batch_add_nodes' },
        permit as WritePermit,
      );
      return created;
    }
    const specs: InternalEventSpec[] = bases.map((base) => ({
      type: 'node_created',
      data: { node: { ...base } },
      namespace: base.namespace,
    }));
    const input = {
      eventSpecs: specs,
      author: this.eventLog.getDeviceId(),
      materializer: this.eventLog.getMaterializer(),
      operation: 'graph_batch_add_nodes',
      prepareProjections: ({ localEvents }: { localEvents: Event[] }) => ({
        puts: bases.map((base, index) => withEventClock(base, localEvents[index]!)),
      }),
    };
    const result = await this.storage.commitDurableBatch(input, permit as WritePermit);
    const localEvents = result.localEvents ?? [];
    if (localEvents.length !== bases.length) {
      throw new ValidationError('batchAddNodes projection event 数量不一致');
    }
    void opCount;
    return bases.map((base, index) => withEventClock(base, localEvents[index]!));
  }

  /** 批量新增边（单个逻辑写单 batch；超过 500 ops/1MiB 整体拒绝 413，不静默分片）。 */
  async batchAddEdges(
    edges: Array<{ source: string; target: string; relation: string; labels?: string[] }>,
    permit: WritePermit,
  ): Promise<Edge[]> {
    this.coordinator.assertWriteLocked(permit as WritePermit);
    if (!Array.isArray(edges) || edges.length === 0) return [];
    const now = Date.now();
    const bases: Edge[] = [];
    for (const edgeData of edges) {
      const sourceNode = await this.storage.getNode(edgeData.source);
      bases.push({
        id: ulid(),
        type: 'edge',
        source: edgeData.source,
        target: edgeData.target,
        relation: edgeData.relation,
        createdBy: this.author,
        signature: '',
        createdAt: now,
        updatedAt: now,
        labels: edgeData.labels || [],
        validFrom: now,
        validTo: 9999999999999,
        namespace: normalizeNamespace(sourceNode?.namespace),
      });
    }
    if (!this.eventLog) {
      const created = bases.map((base) => this.localOnlyClock(base));
      await this.storage.commitDurableBatch(
        { edgePuts: created, author: this.author, operation: 'graph_batch_add_edges' },
        permit as WritePermit,
      );
      return created;
    }
    const specs: InternalEventSpec[] = bases.map((base) => ({
      type: 'edge_created',
      data: { edge: { ...base } },
      namespace: base.namespace,
    }));
    const input = {
      eventSpecs: specs,
      author: this.eventLog.getDeviceId(),
      materializer: this.eventLog.getMaterializer(),
      operation: 'graph_batch_add_edges',
      prepareProjections: ({ localEvents }: { localEvents: Event[] }) => ({
        edgePuts: bases.map((base, index) => withEventClock(base, localEvents[index]!)),
      }),
    };
    const result = await this.storage.commitDurableBatch(input, permit as WritePermit);
    const localEvents = result.localEvents ?? [];
    if (localEvents.length !== bases.length) {
      throw new ValidationError('batchAddEdges projection event 数量不一致');
    }
    return bases.map((base, index) => withEventClock(base, localEvents[index]!));
  }
}
