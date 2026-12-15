// MemoryStore - GraphStore 之上的类型化记忆层（phase-4-plan 4.1）
//
// 职责：类型安全的写入（校验必填字段与枚举）、按类型/标签/时间窗查询。
// 所有写入经 GraphStore，自动进入事件日志参与同步；
// Fact 的时间有效性语义（validFrom/validTo）与 Phase 3 冲突规则贯通。

import type { GraphStore } from '../core/GraphStore.js';
import type { WritePermit } from '../storage/WritePermit.js';
import type { Node, NodeFilter } from '../types/index.js';
import type { NamespaceFilter } from '../core/namespace.js';
import { ValidationError } from '../errors.js';
import { isInternalNode } from './visibility.js';
import type { VectorIndex, VectorIndexHit } from './VectorIndex.js';
import { scoreLexicalCandidatesWithTotal, type LexicalHit } from './lexical.js';
import {
  ENTITY_TYPES,
  EPISODE_TYPES,
  META_TYPES,
  type EntityContent,
  type EntityInput,
  type EntityNode,
  type EpisodeContent,
  type EpisodeInput,
  type EpisodeNode,
  type FactContent,
  type FactInput,
  type FactNode,
  type MetaContent,
  type MetaInput,
  type MetaNode,
  type SkillContent,
  type SkillInput,
  type SkillNode,
} from './types.js';

/**
 * 写入收尾选项（MemoryService 统一写入路径使用）。
 *
 * `deferVectorIndex`：先落图/元数据/标签，等调用方合并完 metadata 与 relatedTo 后
 * 再统一刷新一次向量索引，避免同一节点被重复索引。
 */
export interface MemoryWriteOptions {
  deferVectorIndex?: boolean;
  permit?: WritePermit;
}

export interface MemoryListFilter {
  tags?: string[];
  createdAfter?: number;
  createdBefore?: number;
  includeDeleted?: boolean;
  /**
   * G-ML-1：是否包含**已归档**节点（`metadata.archivedAt` 非空）。
   * 默认 false = 归档不参与召回；显式 true 才可见（可逆、无损）。
   */
  includeArchived?: boolean;
  /** 单分区或分区列表；缺省不过滤 */
  namespace?: NamespaceFilter;
  /**
   * 内部对象（`metadata.internal=true` 或保留 namespace）默认排除。
   * 仅管理面/调试面显式 true；普通记忆查询不得开启。
   */
  includeInternal?: boolean;
  limit?: number;
}

/** G-ML-1：节点是否已归档（`metadata.archivedAt` 为数字）。 */
export function isArchived(node: { metadata?: Record<string, unknown> } | null | undefined): boolean {
  const value = node?.metadata?.archivedAt;
  return typeof value === 'number';
}

/**
 * P1b-2-1：生命周期是否已离开 active。
 *
 * - 显式 `metadata.lifecycleState` 非 `active`（superseded/retired/merged/deleted/未知值）；
 * - base/0.2 legacy 形状没有 lifecycleState，只看 `metadata.supersededBy` / `metadata.retiredAt`。
 *
 * 归档（`archivedAt`）是正交标志，不属于 lifecycle inactive。
 */
export function isLifecycleInactive(
  node: { metadata?: Record<string, unknown> } | null | undefined,
): boolean {
  const metadata = node?.metadata;
  if (!metadata) return false;
  const lifecycleState = metadata.lifecycleState;
  if (typeof lifecycleState === 'string' && lifecycleState !== 'active') return true;
  return typeof metadata.supersededBy === 'string' || typeof metadata.retiredAt === 'number';
}

export class MemoryStore {
  private graph: GraphStore;
  private vectorIndex: VectorIndex | null;
  /** 索引可能落后于图（初始化/同步后）；true 时下次向量查询先增量回填 */
  private vectorIndexStale = true;

  constructor(graph: GraphStore, vectorIndex?: VectorIndex) {
    this.graph = graph;
    this.vectorIndex = vectorIndex ?? null;
  }

  /** 底层 GraphStore（边操作、traverse 等直接使用） */
  getGraph(): GraphStore {
    return this.graph;
  }

  /** 是否配置了向量检索（未配置时检索走关键词基线；lexical relevance 由 MemoryService 归一化传播） */
  hasVectorIndex(): boolean {
    return this.vectorIndex !== null;
  }

  // ---------- 写入 ----------

  async addEntity(input: EntityInput, options: MemoryWriteOptions = {}): Promise<EntityNode> {
    if (!options.permit) {
      return this.graph.getCoordinator().withWriteLock((session) => this.addEntity(input, { ...options, permit: session.permit }));
    }
    const permit = options.permit;
    requireNonEmpty(input.name, 'entity.name');
    if (!ENTITY_TYPES.includes(input.entityType)) {
      throw new ValidationError(`非法 entityType：${input.entityType}`, { entityType: input.entityType });
    }
    const content: EntityContent = {
      entityType: input.entityType,
      name: input.name,
    };
    if (input.description !== undefined) content.description = input.description;
    if (input.properties !== undefined) content.properties = input.properties;
    const node = await this.graph.createNode('entity', content, input.labels, {
      ...(input.validFrom !== undefined ? { validFrom: input.validFrom } : {}),
      ...(input.validTo !== undefined ? { validTo: input.validTo } : {}),
      ...(input.namespace !== undefined ? { namespace: input.namespace } : {}),
    }, permit);
    if (input.tags?.length) {
      for (const tag of input.tags) {
        await this.graph.addTag(node.id, tag, permit);
      }
    }
    return this.finishWrite<EntityNode>(node.id, options);
  }

  async addFact(input: FactInput, options: MemoryWriteOptions = {}): Promise<FactNode> {
    if (!options.permit) {
      return this.graph.getCoordinator().withWriteLock((session) => this.addFact(input, { ...options, permit: session.permit }));
    }
    const permit = options.permit;
    requireNonEmpty(input.subject, 'fact.subject');
    requireNonEmpty(input.predicate, 'fact.predicate');
    requireNonEmpty(input.object, 'fact.object');
    if (input.confidence !== undefined && (input.confidence < 0 || input.confidence > 1)) {
      throw new ValidationError('confidence 须在 [0,1] 区间', { confidence: input.confidence });
    }
    const validFrom = input.validFrom ?? Date.now();
    const validTo = input.validTo ?? 9999999999999;
    if (input.validTo !== undefined && input.validTo < validFrom) {
      throw new ValidationError('validTo 早于 validFrom', { validFrom, validTo: input.validTo });
    }

    const content: FactContent = {
      subject: input.subject,
      predicate: input.predicate,
      object: input.object,
    };
    if (input.confidence !== undefined) content.confidence = input.confidence;
    if (input.source !== undefined) content.source = input.source;

    const node = await this.graph.createNode('fact', content, input.labels, {
      validFrom,
      validTo,
      ...(input.namespace !== undefined ? { namespace: input.namespace } : {}),
    }, permit);
    if (input.tags?.length) {
      for (const tag of input.tags) {
        await this.graph.addTag(node.id, tag, permit);
      }
    }
    return this.finishWrite<FactNode>(node.id, options);
  }

  async addEpisode(input: EpisodeInput, options: MemoryWriteOptions = {}): Promise<EpisodeNode> {
    if (!options.permit) {
      return this.graph.getCoordinator().withWriteLock((session) => this.addEpisode(input, { ...options, permit: session.permit }));
    }
    const permit = options.permit;
    requireNonEmpty(input.content, 'episode.content');
    if (!EPISODE_TYPES.includes(input.episodeType)) {
      throw new ValidationError(`非法 episodeType：${input.episodeType}`, { episodeType: input.episodeType });
    }
    const content: EpisodeContent = {
      episodeType: input.episodeType,
      content: input.content,
    };
    if (input.title !== undefined) content.title = input.title;
    if (input.contentHash !== undefined) content.contentHash = input.contentHash;
    if (input.startTime !== undefined) content.startTime = input.startTime;
    if (input.endTime !== undefined) content.endTime = input.endTime;
    if (input.context !== undefined) content.context = input.context;
    const node = await this.graph.createNode('episode', content, input.labels, {
      ...(input.validFrom !== undefined ? { validFrom: input.validFrom } : {}),
      ...(input.validTo !== undefined ? { validTo: input.validTo } : {}),
      ...(input.namespace !== undefined ? { namespace: input.namespace } : {}),
    }, permit);
    if (input.tags?.length) {
      for (const tag of input.tags) {
        await this.graph.addTag(node.id, tag, permit);
      }
    }
    return this.finishWrite<EpisodeNode>(node.id, options);
  }

  async addSkill(input: SkillInput, options: MemoryWriteOptions = {}): Promise<SkillNode> {
    if (!options.permit) {
      return this.graph.getCoordinator().withWriteLock((session) => this.addSkill(input, { ...options, permit: session.permit }));
    }
    const permit = options.permit;
    requireNonEmpty(input.name, 'skill.name');
    requireNonEmpty(input.description, 'skill.description');
    requireNonEmpty(input.category, 'skill.category');
    const content: SkillContent = {
      name: input.name,
      description: input.description,
      category: input.category,
    };
    if (input.steps !== undefined) content.steps = input.steps;
    if (input.commands !== undefined) content.commands = input.commands;
    if (input.toolReferences !== undefined) content.toolReferences = input.toolReferences;
    if (input.prerequisites !== undefined) content.prerequisites = input.prerequisites;
    if (input.relatedEntities !== undefined) content.relatedEntities = input.relatedEntities;
    const node = await this.graph.createNode('skill', content, input.labels, {
      ...(input.validFrom !== undefined ? { validFrom: input.validFrom } : {}),
      ...(input.validTo !== undefined ? { validTo: input.validTo } : {}),
      ...(input.namespace !== undefined ? { namespace: input.namespace } : {}),
    }, permit);
    if (input.tags?.length) {
      for (const tag of input.tags) {
        await this.graph.addTag(node.id, tag, permit);
      }
    }
    return this.finishWrite<SkillNode>(node.id, options);
  }

  async addMeta(input: MetaInput, options: MemoryWriteOptions = {}): Promise<MetaNode> {
    if (!options.permit) {
      return this.graph.getCoordinator().withWriteLock((session) => this.addMeta(input, { ...options, permit: session.permit }));
    }
    const permit = options.permit;
    requireNonEmpty(input.name, 'meta.name');
    if (!META_TYPES.includes(input.metaType)) {
      throw new ValidationError(`非法 metaType：${input.metaType}`, { metaType: input.metaType });
    }
    const content: MetaContent = { metaType: input.metaType, name: input.name };
    if (input.value !== undefined) content.value = input.value;
    const node = await this.graph.createNode('meta', content, input.labels, {
      ...(input.namespace !== undefined ? { namespace: input.namespace } : {}),
    }, permit);
    if (input.tags?.length) {
      for (const tag of input.tags) {
        await this.graph.addTag(node.id, tag, permit);
      }
    }
    return this.finishWrite<MetaNode>(node.id);
  }

  /**
   * 合并节点 metadata（写入服务在节点创建后附加 kind/provenance/contentHash 等）。
   * 走 GraphStore.updateNode → `node_updated` 事件；默认同时刷新向量索引，可按需延后。
   */
  async mergeMetadata(
    id: string,
    metadata: Record<string, unknown>,
    options: MemoryWriteOptions = {},
  ): Promise<Node> {
    if (!options.permit) {
      return this.graph.getCoordinator().withWriteLock((session) => this.mergeMetadata(id, metadata, { ...options, permit: session.permit }));
    }
    const permit = options.permit;
    const existing = await this.graph.getNode(id);
    if (!existing) {
      throw new ValidationError('节点写入后读取失败', { id });
    }
    const merged = { ...(existing.metadata ?? {}), ...metadata };
    await this.graph.updateNode(id, { metadata: merged }, permit);
    return this.finishWrite<Node>(id, options);
  }

  /**
   * 刷新单个节点的向量索引；返回是否索引成功。
   * `tolerateFailure=true` 时向量索引失败不抛出（图数据已写入），并标记索引待重建。
   */
  async indexNode(id: string, { tolerateFailure = false } = {}): Promise<boolean> {
    const node = await this.graph.getNode(id);
    if (!node) {
      throw new ValidationError('节点写入后读取失败', { id });
    }
    if (!this.vectorIndex) {
      return true;
    }
    try {
      await this.vectorIndex.index(node);
      return true;
    } catch (error) {
      this.vectorIndexStale = true;
      if (tolerateFailure) {
        return false;
      }
      throw error;
    }
  }

  // ---------- 查询 ----------

  async getEntity(id: string): Promise<EntityNode | null> {
    return this.getTyped(id, 'entity');
  }

  async getFact(id: string): Promise<FactNode | null> {
    return this.getTyped(id, 'fact');
  }

  async getEpisode(id: string): Promise<EpisodeNode | null> {
    return this.getTyped(id, 'episode');
  }

  async getSkill(id: string): Promise<SkillNode | null> {
    return this.getTyped(id, 'skill');
  }

  async getMeta(id: string): Promise<MetaNode | null> {
    return this.getTyped(id, 'meta');
  }

  /** 按类型列出记忆节点，支持标签/时间窗/删除过滤 */
  async listByType(type: Node['type'], filter: MemoryListFilter = {}): Promise<Node[]> {
    const nodeFilter: NodeFilter = { type };
    if (filter.tags?.length) {
      nodeFilter.tags = filter.tags;
    }
    if (filter.namespace !== undefined) {
      nodeFilter.namespace = filter.namespace;
    }
    if (filter.limit !== undefined) {
      nodeFilter.limit = filter.limit;
    }
    const nodes = await this.graph.listNodes(nodeFilter);
    return nodes.filter((node) => {
      if (!filter.includeDeleted && node.deletedAt) {
        return false;
      }
      // 内部对象默认不可见（metadata.internal + 保留域；core 不认识具体类型）
      if (!filter.includeInternal && isInternalNode(node)) {
        return false;
      }
      // G-ML-1：归档默认不参与召回（显式 includeArchived 才可见）；墓碑与归档相互独立
      if (!filter.includeArchived && isArchived(node)) {
        return false;
      }
      if (filter.createdAfter !== undefined && node.createdAt < filter.createdAfter) {
        return false;
      }
      if (filter.createdBefore !== undefined && node.createdAt > filter.createdBefore) {
        return false;
      }
      return true;
    });
  }

  /** 当前仍有效的事实（validFrom <= now < validTo、非 lifecycle inactive 且未删除） */
  async listActiveFacts(filter: MemoryListFilter = {}): Promise<FactNode[]> {
    const now = Date.now();
    const facts = await this.listByType('fact', filter);
    return facts
      .filter((node) => !isLifecycleInactive(node))
      .filter((node) => (node.validFrom ?? 0) <= now && (node.validTo ?? Infinity) > now)
      .map((node) => node as FactNode);
  }

  /**
   * 受控结束 fact 的有效期（修正/替代路径；普通 updateNode 保持时间字段不可变）。
   * 只允许缩短窗口，不允许把已结束的事实重新打开。
   *
   * `metadata` 与 validTo 合并成一次写入（单条 `node_updated`）；生命周期状态
   * （superseded/retired）与失效时间必须原子传播，不能出现半个转移。
   * `expectedUpdatedAt` 透传 GraphStore CAS，降低锁外写者覆盖风险。
   */
  async updateFactValidity(
    id: string,
    validTo: number,
    metadata?: Record<string, unknown>,
    expectedUpdatedAt?: number,
    permit?: WritePermit,
  ): Promise<FactNode> {
    if (!permit) {
      return this.graph.getCoordinator().withWriteLock((session) => this.updateFactValidity(id, validTo, metadata, expectedUpdatedAt, session.permit));
    }
    const existing = await this.graph.getNode(id);
    if (!existing || existing.type !== 'fact' || existing.deletedAt || isInternalNode(existing)) {
      throw new ValidationError('事实记录不存在或不可更新', { id });
    }
    if (typeof validTo !== 'number' || !Number.isFinite(validTo)) {
      throw new ValidationError('validTo 必须是有限数字', { id, validTo });
    }
    const validFrom = existing.validFrom ?? 0;
    if (validTo < validFrom) {
      throw new ValidationError('validTo 早于 validFrom', { id, validFrom, validTo });
    }
    const currentValidTo = existing.validTo ?? 9999999999999;
    if (currentValidTo <= Date.now() && validTo > currentValidTo) {
      throw new ValidationError('已结束的事实不能重新打开', {
        id,
        code: 'temporal_resurrection',
        validTo: currentValidTo,
      });
    }
    const node = await this.graph.updateNodeValidity(id, validTo, metadata, expectedUpdatedAt, permit);
    if (!node) {
      throw new ValidationError('事实记录更新时间有效性失败', {
        id,
        ...(expectedUpdatedAt !== undefined ? { code: 'update_conflict', expectedUpdatedAt } : {}),
      });
    }
    return node as FactNode;
  }

  // ---------- 检索 ----------

  /**
   * 词法检索基线（P0）：NFKC + 中文 bigram/trigram + 字段加权 BM25F。
   * 覆盖名称/描述/事实三元组/正文/分类与标签；类型/分区/标签/时间窗在
   * 候选打分**之前**由 listByType 过滤，避免域外结果挤占候选预算。
   */
  async search(
    keyword: string,
    filter: MemoryListFilter & { types?: string[] } = {},
  ): Promise<Node[]> {
    const hits = await this.searchScored(keyword, filter);
    return hits.map((hit) => hit.node);
  }

  /** 与 {@link search} 相同，但保留词法分数与解释信息（RRF/审计用）。 */
  async searchScored(
    keyword: string,
    filter: MemoryListFilter & { types?: string[] } = {},
    options: { limit?: number; accept?: (node: Node) => boolean } = {},
  ): Promise<LexicalHit[]> {
    return (await this.searchScoredWithTotal(keyword, filter, options)).hits;
  }

  /**
   * 词法检索并返回**完整匹配数**；totalMatches 不受候选 limit 截断影响，
   * 供 MemoryService 正确计算分页总数。
   */
  async searchScoredWithTotal(
    keyword: string,
    filter: MemoryListFilter & { types?: string[] } = {},
    options: { limit?: number; accept?: (node: Node) => boolean } = {},
  ): Promise<{ hits: LexicalHit[]; totalMatches: number; matchedIds: string[] }> {
    const types = filter.types ?? ['entity', 'fact', 'episode', 'skill', 'meta'];
    const seen = new Set<string>();
    const nodes: Node[] = [];
    for (const type of types) {
      for (const node of await this.listByType(type, filter)) {
        if (seen.has(node.id)) continue;
        seen.add(node.id);
        nodes.push(node);
      }
    }
    return scoreLexicalCandidatesWithTotal(nodes, keyword, options);
  }

  /**
   * 标记向量索引可能落后于图（同步应用远端事件、外部写入后调用）。
   * 下一次向量查询会增量回填并剪枝墓碑。
   */
  markVectorIndexStale(): void {
    this.vectorIndexStale = true;
  }

  /**
   * 向量检索：配置了 VectorIndex 时返回带分数的命中；
   * 未配置时返回空数组（调用方据此退回关键词基线）。
   * 查询前确保索引与图一致（惰性增量回填 + 墓碑剪枝）——
   * 覆盖「重启后索引为空」与「同步入库节点未索引」两种静默失效场景。
   *
   * `filter` 用于把 ACL/type/namespace 限制前移到候选预算之前：
   * 先扩大底层检索窗口，再在进入结果集前过滤，避免域外高相似节点挤空
   * 有限域召回。
   */
  async vectorQueryWithTotal(
    text: string,
    k = 10,
    options: {
      includeArchived?: boolean;
      includeInternal?: boolean;
      filter?: (node: Node) => boolean;
    } = {},
  ): Promise<{ hits: Array<{ node: Node; score: number }>; totalMatches: number; matchedIds: string[] }> {
    if (!this.vectorIndex) {
      return { hits: [], totalMatches: 0, matchedIds: [] };
    }
    await this.ensureVectorIndex();
    const indexed = typeof this.vectorIndex.size === 'number'
      ? this.vectorIndex.size
      : this.vectorIndex.ids?.().length;
    let allHits: VectorIndexHit[];
    if (typeof this.vectorIndex.queryAll === 'function') {
      allHits = await this.vectorIndex.queryAll(text);
    } else if (indexed !== undefined) {
      // 旧实现提供 size/ids：一次请求完整集合。
      allHits = await this.vectorIndex.query(text, Math.max(1, indexed));
    } else {
      // 最老的 VectorIndex 只有 query(text,k)：用指数扩张 probe 探测到
      // 返回数 < probe 为止，保证不是把调用方窗口 k 误当全量扫描窗口。
      let probe = 1;
      let probed = await this.vectorIndex.query(text, probe);
      while (probed.length >= probe) {
        probe *= 2;
        if (!Number.isSafeInteger(probe)) break;
        probed = await this.vectorIndex.query(text, probe);
      }
      allHits = probed;
    }

    const hits: Array<{ node: Node; score: number }> = [];
    const matchedIds: string[] = [];
    let totalMatches = 0;
    for (const hit of allHits) {
      const node = await this.graph.getNode(hit.nodeId);
      const internalHidden = node !== null && options.includeInternal !== true && isInternalNode(node);
      // G-ML-1：归档节点默认可留在索引里（可逆），但**默认不出现在召回结果**中
      if (node && !node.deletedAt && !internalHidden
        && (options.includeArchived === true || !isArchived(node))
        && (options.filter === undefined || options.filter(node))) {
        totalMatches += 1;
        matchedIds.push(node.id);
        if (hits.length < k) hits.push({ node, score: hit.score });
      } else if (node && !node.deletedAt) {
        continue; // 归档/内部/范围外对象被过滤：保留索引条目，不进入结果
      } else {
        // 墓碑/缺失节点：从索引移除，避免陈旧向量驻留（G2-R）
        await this.vectorIndex.remove(hit.nodeId);
      }
    }
    return { hits, totalMatches, matchedIds };
  }

  async vectorQuery(
    text: string,
    k = 10,
    options: {
      includeArchived?: boolean;
      includeInternal?: boolean;
      filter?: (node: Node) => boolean;
    } = {},
  ): Promise<Array<{ node: Node; score: number }>> {
    return (await this.vectorQueryWithTotal(text, k, options)).hits;
  }

  /**
   * 用当前图中全部（未删除）节点重建向量索引，返回重建数量。
   * 显式 API；常规路径由 vectorQuery 惰性触发（见 ensureVectorIndex）。
   */
  async reindexVectorIndex(): Promise<number> {
    if (!this.vectorIndex) {
      return 0;
    }
    const nodes = await this.listAllNodes();
    for (const node of nodes) {
      await this.vectorIndex.index(node);
    }
    this.vectorIndexStale = false;
    return nodes.length;
  }

  /**
   * 列出全部**未删除**的记忆节点（去重）。
   * G-ML-1r：**显式包含归档**——归档可逆、向量条目应保留以便恢复。若这里用默认
   * 过滤（排除归档），ensureVectorIndex 会把归档节点当成「缺失」从索引剪除 →
   * `includeArchived` 查不到、解除归档后默认向量召回永久缺失。墓碑仍排除。
   */
  private async listAllNodes(): Promise<Node[]> {
    const types: Array<Node['type']> = ['entity', 'fact', 'episode', 'skill', 'meta'];
    const seen = new Set<string>();
    const nodes: Node[] = [];
    for (const type of types) {
      for (const node of await this.listByType(type, { includeArchived: true })) {
        if (seen.has(node.id)) {
          continue;
        }
        seen.add(node.id);
        nodes.push(node);
      }
    }
    return nodes;
  }

  /**
   * 惰性确保索引与图一致：回填缺失节点、剪除已删除/墓碑条目。
   * 有 has/ids 能力的索引走增量；否则退化为整图重建。
   */
  private async ensureVectorIndex(): Promise<void> {
    const index = this.vectorIndex;
    if (!index || !this.vectorIndexStale) {
      return;
    }
    const nodes = await this.listAllNodes();
    if (typeof index.has === 'function' && typeof index.ids === 'function') {
      const active = new Set<string>();
      for (const node of nodes) {
        active.add(node.id);
        if (!index.has(node.id)) {
          await index.index(node);
        }
      }
      for (const id of index.ids()) {
        if (!active.has(id)) {
          await index.remove(id);
        }
      }
    } else {
      for (const node of nodes) {
        await index.index(node);
      }
    }
    this.vectorIndexStale = false;
  }

  // ---------- 内部 ----------

  private async getTyped<T extends Node>(id: string, type: Node['type']): Promise<T | null> {
    const node = await this.graph.getNode(id);
    // 排除墓碑：与 listByType 默认（includeDeleted=false）行为一致（Phase 6.1 修复）
    // G-ML-1：归档同样默认不可取（显式列表路径可用 includeArchived 查看）
    if (!node || node.type !== type || node.deletedAt || isArchived(node) || isInternalNode(node)) {
      return null;
    }
    return node as T;
  }

  /** 写入收尾：读回节点、（配置后）更新向量索引 */
  private async finishWrite<T extends Node>(id: string, options: MemoryWriteOptions = {}): Promise<T> {
    const node = await this.graph.getNode(id);
    if (!node) {
      throw new ValidationError('节点写入后读取失败');
    }
    if (!options.deferVectorIndex) {
      await this.indexNode(id);
    }
    return node as T;
  }
}

function requireNonEmpty(value: string, field: string): void {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ValidationError(`${field} 不能为空`, { field });
  }
}
