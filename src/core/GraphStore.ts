// GraphStore - 图存储核心实现
//
// 签名语义（D11，Phase 6.0 收口）：实体不逐条签名（signature 字段保留
// 为空串），真实性由事件日志的内容寻址 ID + 事件级签名承载（Phase 3+）。
// 旧版 signatureManager 缝隙与 snapshot()/merge() 遗留已移除。

import type { StorageAdapter } from '../storage/StorageAdapter.js';
import type { Node, Edge, NodeFilter, EdgeFilter, TraverseOptions, TraverseResult } from '../types/index.js';
import type { EventLog } from '../eventlog/EventLog.js';
import { VectorClock } from '../sync/index.js';
import { matchesNamespace, normalizeNamespace } from './namespace.js';
import { ulid } from 'ulid';

export interface GraphStoreConfig {
  storage: StorageAdapter;
  author: string;
  /** 配置后，所有图变更自动写入带签名的事件日志（Phase 3 同步的前提） */
  eventLog?: EventLog;
}

export class GraphStore {
  private storage: StorageAdapter;
  private author: string;
  private clock: VectorClock;
  private eventLog?: EventLog;

  constructor(config: GraphStoreConfig) {
    this.storage = config.storage;
    this.author = config.author;
    this.clock = new VectorClock();
    this.eventLog = config.eventLog;
  }

  async createNode(
    type: string,
    content: Record<string, unknown>,
    labels?: string[],
    options?: { validFrom?: number; validTo?: number; namespace?: string; metadata?: Record<string, unknown> },
  ): Promise<Node> {
    const now = Date.now();
    const node: Node = {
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
      // 可选的创建期 metadata：internal 对象（plan/card）必须在**写入事件前**带标记，
      // 避免「先建后补 metadata」的窗口里被默认列表/同步对端当成普通记忆。
      ...(options?.metadata !== undefined ? { metadata: { ...options.metadata } } : {}),
    };

    this.clock.increment(this.author);
    node.clocks = this.clock.toJSON();
    node.vectorClock = this.clock.toJSON();

    // 单一时钟源（D10 收口）：事件日志存在时，实体时钟以事件时钟为准；
    // 载荷用快照拷贝，避免随后的时钟盖写突变已被内容寻址的事件内容
    if (this.eventLog) {
      const event = await this.eventLog.append({
        type: 'node_created',
        data: { node: { ...node } },
        namespace: node.namespace,
      });
      node.clocks = { ...event.vectorClock };
      node.vectorClock = { ...event.vectorClock };
    }

    await this.storage.putNode(node);
    return node;
  }

  async updateNode(id: string, updates: Partial<Node>): Promise<Node | null> {
    const existing = await this.storage.getNode(id);
    if (!existing) {
      return null;
    }

    const now = Date.now();
    const updated = {
      ...existing,
      ...updates,
      id,
      updatedAt: now,
      updatedBy: this.author,
      createdAt: existing.createdAt,
      validFrom: existing.validFrom,
      validTo: existing.validTo,
      tags: existing.tags,
      vectorClock: this.clock.toJSON(),
    };

    this.clock.increment(this.author);
    updated.clocks = this.clock.toJSON();
    updated.vectorClock = this.clock.toJSON();

    if (this.eventLog) {
      const event = await this.eventLog.append({
        type: 'node_updated',
        data: { nodeId: id, newVersion: { ...updated } },
        namespace: updated.namespace,
      });
      updated.clocks = { ...event.vectorClock };
      updated.vectorClock = { ...event.vectorClock };
    }

    await this.storage.putNode(updated);
    return updated;
  }

  /**
   * 受控更新时间有效性（仅用于修正/替代路径）。
   *
   * 普通 `updateNode` 保持 `validFrom/validTo` 不可变；记录级修正需要把旧事实
   * `validTo` 结束在新事实 `validFrom`，但同样必须经过事件日志与同步。
   * 这里是唯一允许修改 `validTo` 的入口，调用方（MemoryService）负责校验
   * 记录类型、时间窗口与权限。
   *
   * `metadata` 可选：与既有 metadata 合并后和 validTo 一起落库，只发一条
   * `node_updated`（生命周期状态与失效时间必须原子传播，避免半个 SUPERSEDE）。
   *
   * `expectedUpdatedAt` 可选 CAS：与当前 `updatedAt` 不一致时返回 null，避免
   * 其他写者已更新后仍把旧判断结果写回。墓碑节点一律拒绝（不能靠 validity
   * 更新复活已删除记录）。单 MemoryService 实例内的并发安全由上层 namespace
   * 写锁保证；跨进程仍是单写者边界，最终以同步事件收敛。
   */
  async updateNodeValidity(
    id: string,
    validTo: number,
    metadata?: Record<string, unknown>,
    expectedUpdatedAt?: number,
  ): Promise<Node | null> {
    const existing = await this.storage.getNode(id);
    if (!existing) {
      return null;
    }
    if (existing.deletedAt) {
      return null;
    }
    if (typeof validTo !== 'number' || !Number.isFinite(validTo)) {
      return null;
    }
    if (expectedUpdatedAt !== undefined && existing.updatedAt !== expectedUpdatedAt) {
      return null;
    }

    const now = Date.now();
    const updated: Node = {
      ...existing,
      id,
      validTo,
      ...(metadata !== undefined
        ? { metadata: { ...(existing.metadata ?? {}), ...metadata } }
        : {}),
      updatedAt: now,
      updatedBy: this.author,
      createdAt: existing.createdAt,
      validFrom: existing.validFrom,
      tags: existing.tags,
      vectorClock: this.clock.toJSON(),
    };

    this.clock.increment(this.author);
    updated.clocks = this.clock.toJSON();
    updated.vectorClock = this.clock.toJSON();

    if (this.eventLog) {
      const event = await this.eventLog.append({
        type: 'node_updated',
        data: { nodeId: id, newVersion: { ...updated } },
        namespace: updated.namespace,
      });
      updated.clocks = { ...event.vectorClock };
      updated.vectorClock = { ...event.vectorClock };
    }

    await this.storage.putNode(updated);
    return updated;
  }

  async deleteNode(id: string): Promise<boolean> {
    const existing = await this.storage.getNode(id);
    if (!existing) {
      return false;
    }

    const now = Date.now();
    const deleted = {
      ...existing,
      deletedAt: now,
      deletedBy: this.author,
      validTo: now,
      updatedAt: now,
    };

    this.clock.increment(this.author);
    deleted.clocks = this.clock.toJSON();
    deleted.vectorClock = this.clock.toJSON();

    if (this.eventLog) {
      const event = await this.eventLog.append({
        type: 'node_deleted',
        data: { nodeId: id, deletionTime: now },
        namespace: deleted.namespace,
      });
      deleted.clocks = { ...event.vectorClock };
      deleted.vectorClock = { ...event.vectorClock };
    }

    await this.storage.putNode(deleted);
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
    labels?: string[],
    options?: { namespace?: string },
  ): Promise<Edge> {
    const now = Date.now();
    // 边归属其源节点分区（未指定时）：保证边事件与快照按分区裁剪时一致
    const sourceNode = await this.storage.getNode(source);
    const namespace = normalizeNamespace(options?.namespace ?? sourceNode?.namespace);
    const edge: Edge = {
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

    this.clock.increment(this.author);
    edge.clocks = this.clock.toJSON();
    edge.vectorClock = this.clock.toJSON();

    if (this.eventLog) {
      const event = await this.eventLog.append({
        type: 'edge_created',
        data: { edge: { ...edge } },
        namespace: edge.namespace,
      });
      edge.clocks = { ...event.vectorClock };
      edge.vectorClock = { ...event.vectorClock };
    }

    await this.storage.putEdge(edge);
    return edge;
  }

  async updateEdge(id: string, updates: Partial<Edge>): Promise<Edge | null> {
    const existing = await this.storage.getEdge(id);
    if (!existing) {
      return null;
    }

    const now = Date.now();
    const updated = {
      ...existing,
      ...updates,
      id,
      updatedAt: now,
      updatedBy: this.author,
      createdAt: existing.createdAt,
      validFrom: existing.validFrom,
      validTo: existing.validTo,
      vectorClock: this.clock.toJSON(),
    };

    this.clock.increment(this.author);
    updated.clocks = this.clock.toJSON();
    updated.vectorClock = this.clock.toJSON();

    if (this.eventLog) {
      const event = await this.eventLog.append({
        type: 'edge_updated',
        data: { edgeId: id, newVersion: { ...updated } },
        namespace: updated.namespace,
      });
      updated.clocks = { ...event.vectorClock };
      updated.vectorClock = { ...event.vectorClock };
    }

    await this.storage.putEdge(updated);
    return updated;
  }

  async deleteEdge(id: string): Promise<boolean> {
    const existing = await this.storage.getEdge(id);
    if (!existing) {
      return false;
    }

    const now = Date.now();
    const deleted = {
      ...existing,
      deletedAt: now,
      deletedBy: this.author,
      validTo: now,
      updatedAt: now,
    };

    this.clock.increment(this.author);
    deleted.clocks = this.clock.toJSON();
    deleted.vectorClock = this.clock.toJSON();

    if (this.eventLog) {
      const event = await this.eventLog.append({
        type: 'edge_deleted',
        data: { edgeId: id, deletionTime: now },
        namespace: deleted.namespace,
      });
      deleted.clocks = { ...event.vectorClock };
      deleted.vectorClock = { ...event.vectorClock };
    }

    await this.storage.putEdge(deleted);
    return true;
  }

  /** 为节点添加标签（spec-003 AddTag；幂等） */
  async addTag(nodeId: string, tag: string): Promise<Node | null> {
    const existing = await this.storage.getNode(nodeId);
    if (!existing) {
      return null;
    }
    if ((existing.tags ?? []).includes(tag)) {
      return existing;
    }

    const now = Date.now();
    const updated: Node = {
      ...existing,
      tags: [...(existing.tags ?? []), tag],
      updatedAt: now,
      updatedBy: this.author,
    };

    this.clock.increment(this.author);
    updated.clocks = this.clock.toJSON();
    updated.vectorClock = this.clock.toJSON();

    if (this.eventLog) {
      const event = await this.eventLog.append({
        type: 'tag_added',
        data: { nodeId, tag },
        namespace: updated.namespace,
      });
      updated.clocks = { ...event.vectorClock };
      updated.vectorClock = { ...event.vectorClock };
    }

    await this.storage.putNode(updated);
    return updated;
  }

  /** 移除节点标签（spec-003 RemoveTag；幂等） */
  async removeTag(nodeId: string, tag: string): Promise<Node | null> {
    const existing = await this.storage.getNode(nodeId);
    if (!existing) {
      return null;
    }
    if (!(existing.tags ?? []).includes(tag)) {
      return existing;
    }

    const now = Date.now();
    const updated: Node = {
      ...existing,
      tags: (existing.tags ?? []).filter((t) => t !== tag),
      updatedAt: now,
      updatedBy: this.author,
    };

    this.clock.increment(this.author);
    updated.clocks = this.clock.toJSON();
    updated.vectorClock = this.clock.toJSON();

    if (this.eventLog) {
      const event = await this.eventLog.append({
        type: 'tag_removed',
        data: { nodeId, tag },
        namespace: updated.namespace,
      });
      updated.clocks = { ...event.vectorClock };
      updated.vectorClock = { ...event.vectorClock };
    }

    await this.storage.putNode(updated);
    return updated;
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
    // 分区隔离：指定 namespace 时，起点、邻居与边都必须落在该分区内
    const namespaceFilter = options.namespace;

    const result: TraverseResult = { visitedNodes: [], visitedEdges: [], path: [] };

    const start = await this.storage.getNode(startId);
    if (
      !start ||
      (!includeDeleted && start.deletedAt) ||
      !matchesNamespace(start.namespace, namespaceFilter) ||
      visited.has(startId)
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
        if (depth >= maxDepth) {
          continue;
        }
        const edges = await this.getNeighbors(nodeId, direction);
        for (const edge of edges) {
          if (!includeDeleted && edge.deletedAt) {
            continue;
          }
          if (options.edgeTypes && !options.edgeTypes.includes(edge.relation)) {
            continue;
          }
          if (!matchesNamespace(edge.namespace, namespaceFilter)) {
            continue;
          }
          const otherId = edge.source === nodeId ? edge.target : edge.source;
          if (visited.has(otherId)) {
            continue;
          }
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

  async batchAddNodes(nodes: Array<{ type: string; content: Record<string, unknown>; labels?: string[] }>): Promise<Node[]> {
    const created: Node[] = [];
    for (const nodeData of nodes) {
      const node = await this.createNode(nodeData.type, nodeData.content, nodeData.labels);
      created.push(node);
    }
    return created;
  }

  async batchAddEdges(edges: Array<{ source: string; target: string; relation: string; labels?: string[] }>): Promise<Edge[]> {
    const created: Edge[] = [];
    for (const edgeData of edges) {
      const edge = await this.createEdge(edgeData.source, edgeData.target, edgeData.relation, edgeData.labels);
      created.push(edge);
    }
    return created;
  }
}
