// MemoryService（G6.1 / D33）：记忆能力的唯一实现
//
// 检索/写入逻辑只在这里；HermesMemoryProvider 与 MCP 层均为薄壳委托。
// 复用 MemoryStore（类型化写入 + 关键词/向量检索），不重复实现。

import type { Mebular } from '../mebular.js';
import { createHash, randomUUID } from 'node:crypto';
import { getBoundDeletionGuard, isDeletionGuardRequired } from '../sync/apply.js';
import { ulid } from 'ulid';
import type { StorageWriteCoordinator, WritePermit } from '../storage/WritePermit.js';
import { DurableBatchError, type InternalEventSpec } from '../storage/StorageAdapter.js';
import { MemoryStore, isArchived, isLifecycleInactive } from './MemoryStore.js';
import type { GraphMutationBatch } from '../core/GraphStore.js';
import {
  EdgeTypes,
  ENTITY_TYPES,
  EPISODE_TYPES,
  type EntityType,
  type EpisodeNode,
  type EpisodeType,
  type FactNode,
  type SkillNode,
} from './types.js';
import type { VectorIndex } from './VectorIndex.js';
import { isInternalNode } from './visibility.js';
import {
  DEFAULT_DETAIL_QUOTA_LIMITS,
  DETAIL_NODE_TYPE,
  DetailQuotaError,
  MAX_DETAIL_BATCH_ITEMS,
  MAX_DETAIL_LIST_LIMIT,
  MAX_DETAIL_MESSAGE_ID_CHARS,
  MAX_DETAIL_RECORD_IDS,
  MAX_DETAIL_TEXT_BYTES,
  buildDetailContent,
  detailBytes,
  detailContent,
  detailContentHash,
  detailExpiresAt,
  detailInternalObject,
  detailListView,
  detailMatchesFilters,
  detailRecordIds,
  detailRetentionClass,
  detailTextBytes,
  detailView,
  deriveDetailOwner,
  isDetailDeleteReason,
  isDetailExpired,
  isDetailKind,
  isDetailMime,
  isDetailNode,
  isDetailRetentionClass,
  isDetailRole,
  normalizeRedaction,
  removeRecordRefsFromDetailMetadata,
  resolveDetailExpiresAt,
  type DetailDeleteOptions,
  type DetailDeleteReason,
  type DetailDeleteResult,
  type DetailKind,
  type DetailListOptions,
  type DetailListResult,
  type DetailQuotaLimits,
  type DetailReadOptions,
  type DetailRetentionClass,
  type DetailView,
  type DetailWriteBatchResult,
  type DetailWriteInput,
  type DetailWriteResultEntry,
} from './detail.js';
import { ValidationError, ErrorCodes, MebularError, SyncError } from '../errors.js';
import type { Edge, Node, TraverseOptions, TraverseResult } from '../types/index.js';
import { domainOfNamespace, matchesNamespace, normalizeNamespace } from '../core/namespace.js';
import type { NamespaceFilter } from '../core/namespace.js';
import { computeStateHash, computeStateHashByNamespace } from '../core/stateHash.js';
import { createBuiltinAdapterRegistry } from '../exchange/index.js';
import type { AdapterImportReport, AdapterSource } from '../exchange/adapter.js';
import type { SyncResult } from '../sync/syncmgr/SyncManager.js';
import {
  expandMemoryTypes,
  isUserMemoryRecordNodeType,
  matchesMemoryTypes,
  semanticKindOf,
} from './semantics.js';
import { rrfFuse } from './fusion.js';
import { analyzeQuery } from './lexical.js';
import type { LexicalHit } from './lexical.js';
import {
  entityAliasKeys,
  expandGraphCandidates,
  nodeContainsNegatedTerm,
  type GraphExpandedHit,
} from './graphRetrieval.js';
import { normalizeEntityKey } from './entityKey.js';
import {
  MEMORY_ENVELOPE_METADATA_KEY,
  LEGACY_FREEFORM_NOTE_ENVELOPE,
  STRUCTURED_RECORD_ENVELOPE,
} from './envelope.js';
import {
  PROVENANCE_AUTHORITY_METADATA_KEY,
  mergeDetailProvenance,
  sanitizeUntrustedProvenance,
} from './provenance.js';
import {
  buildConflictUnits,
  type ConflictAccess,
  type ConflictAnnotatedNode,
  type ConflictGroupView,
  type ConflictProvider,
  type ConflictProviderResult,
} from './conflict-projection.js';
import type {
  ConversationFilters,
  ConversationHistory,
  ExtractionResult,
  Memory,
  MemoryInput,
  MemoryQuery,
  Preference,
  RetrievalProvenance,
  RetrievalResult,
  SearchQuery,
  SearchResult,
  Skill,
  SkillFilter,
  StoredMemory,
  UserProfile,
  Relation,
} from '../hermes/types.js';

/** @internal 仅供 buildPublicRecord 标记公开 memory_write fact 自由文本信封（Symbol 不可从输入 metadata 伪造）。 */
const LEGACY_FREEFORM_NOTE_RECORD = Symbol('mebularLegacyFreeformNoteRecord');

/**
 * 内部检索图融合模式（P1c-1，不暴露为 MCP 参数）：
 * - `off`：不做图扩展（A4 消融 arm）；
 * - `rrf`：历史等权 RRF，graph 作为 rank list 参与融合（A5a 回归 arm）；
 * - `post-fusion`：默认 A5b，graph 不进入 base RRF，只在 base 之后追加 graph-only。
 */
export type GraphFusionMode = 'off' | 'rrf' | 'post-fusion';

export interface MemoryServiceDeletionGuard {
  refreshIfFileChanged?: () => unknown;
  evaluateDeletion?: (
    rawOrigin: Record<string, unknown>,
    guardCtx?: Record<string, unknown>,
  ) => {
    action?: string;
    code?: string;
    state?: string;
    matchedClass?: string;
    retryable?: boolean;
    [key: string]: unknown;
  };
  evaluateForLocalWrite?: (origin: Record<string, unknown>) => {
    action?: string;
    code?: string;
    state?: string;
    matchedClass?: string;
    retryable?: boolean;
    [key: string]: unknown;
  };
  ensureAvailable?: () => unknown;
  buildLocalDeletionTarget?: (node: Node, options?: Record<string, unknown>) => Record<string, unknown>;
  beginLocalDeletionPlan?: (options?: Record<string, unknown>) => Record<string, unknown>;
  commitLocalDeletionPlan?: (plan: Record<string, unknown>, options?: Record<string, unknown>) => unknown;
  abortLocalDeletionPlan?: (plan: Record<string, unknown>, options?: Record<string, unknown>) => unknown;
  [key: string]: unknown;
}

export interface MemoryServiceOptions {
  /** 用户实体名（preference/profile 的主体锚点，缺省 'user'） */
  userId?: string;
  /** W2：可选写前删除守卫（失败零图写，类型化错误 fail-closed）。 */
  deletionGuard?: MemoryServiceDeletionGuard;
  /** 向量索引（可插拔；缺省回落到门面 semantic 索引） */
  vectorIndex?: VectorIndex;
  /** 同步等待超时（ms，缺省 30s） */
  syncTimeoutMs?: number;
  /**
   * @internal P1c-1 图融合模式（缺省 `post-fusion`）。
   * 不是公共 MCP 参数，也不允许运行时按请求自由选择。
   */
  graphFusion?: GraphFusionMode;
  /** C2.2 冲突投影端口（组合根注入：capability host=FactIndexProvider；stdio/core=Conservative）。 */
  conflictProvider?: ConflictProvider;
}

/** 统一 MemoryRecord 语义类型（observation 始终落为 episode）。 */
export type StructuredMemoryKind = 'fact' | 'preference' | 'episode' | 'observation' | 'skill' | 'entity';

/**
 * 结构化记忆写入输入（MemoryService 的统一落库形状）。
 *
 * 公共 `memory_write` 与内部 capability `/write` 各自保留自己的 API 形状，
 * 但最终都构造本结构并交给 `MemoryService.writeRecords`；不允许再有第二条
 * 直接 `GraphStore.createNode` 的普通 MemoryRecord 写入路径。
 *
 * - fact/preference：content 使用 subject/predicate/object（preference 也兼容
 *   entity/preferenceType/value，由服务归一化），preference 自动带 `preference` 标签；
 * - episode/observation：content 需有 content 正文；observation 强制 episodeType=observation；
 * - skill/entity：content 使用对应的结构化字段。
 */
export interface StructuredMemoryRecord {
  kind: StructuredMemoryKind;
  content: Record<string, unknown>;
  namespace?: string;
  tags?: string[];
  labels?: string[];
  validFrom?: number;
  validTo?: number;
  /** fact/preference：优先于 content.confidence */
  confidence?: number;
  /** fact/preference：优先于 content.source */
  source?: string;
  /** 只链接已存在、未删除且非内部的节点 */
  relatedTo?: string[];
  /** 节点创建后合并的 metadata（kind/provenance/contentHash/clientItemId 等） */
  metadata?: Record<string, unknown>;
  /**
   * @internal 仅公共 `memory_write` 使用：`metadata.expiresAt` 派生的 validFrom
   * 不是调用方显式输入，因此不得进入 contentHash（与 capability「显式 validFrom
   * 才进 hash」完全一致）。
   */
  contentHashIncludesValidFrom?: boolean;
  /** capability `/write supersedes`：同批原子更新旧 fact + 创建 supersedes 边。 */
  supersedes?: string[];
  supersedeOptions?: {
    validTo?: number;
    reason?: string;
    actor?: string;
    now?: number;
  };
}

export interface ExistingSupersedeRequest {
  ids: string[];
  supersededBy: string;
  supersedeOptions?: StructuredMemoryRecord['supersedeOptions'];
  /** commit 成功后在返回前回调（失败/回滚不回调）。 */
  onResolved?: (result: SupersedeRecordsResult) => void;
}

export interface WriteRecordsOptions {
  /** AB：显式 WritePermit（capability/调用方外层 LCK-4 session 必传；无 permit fail-closed）。 */
  permit: WritePermit;
  /** @internal capability attested write only: server-owned provenance authority marker. */
  trustedProvenanceAuthority?: 'local-attested';
  /**
   * 向量索引刷新失败时不回滚图写入，仅在结果里标记 vectorIndexed=false。
   * 公共工具保持默认（失败即报错）；capability 用 true 保留 warning 语义。
   */
  tolerateVectorIndexFailure?: boolean;
  /**
   * capability /write 单批协议：将已存在 duplicate 记录的 supersedes 生命周期更新 + edge
   * 并入本次同一个 commitDurableBatch（超 500ops/1MiB 整体 413 零写）。
   */
  extraSupersedes?: ExistingSupersedeRequest[];
}

/** capability 写前 canonical entity lookup 的固定单域输入。 */
export interface CanonicalEntityLookup {
  keys: readonly string[];
  namespace: string;
}

/**
 * 写前实体解析与查询期 filter 展开刻意分离：这里绝不把无命中/歧义折叠成 literal。
 * `unavailable` 表示 eligible entity 读取失败，调用方必须按可重试失败处理，不能创建。
 */
export type CanonicalEntityResolution =
  | { status: 'none' }
  | { status: 'unique'; entity: Node }
  | { status: 'ambiguous'; entityIds: string[]; ambiguousKeys: string[] }
  | { status: 'unavailable' };

/**
 * @internal capability `/write` 批量 canonical entity 的请求内索引。
 *
 * 只对单 domain 的 eligible entity 做一次懒加载快照，之后 resolve 只查内存；
 * 同批真实 create 后用 `add` 把新实体键并入索引。索引不持久化、不跨请求复用、不写图。
 */
export interface CanonicalEntityWriteIndex {
  /** 加载快照；读取失败时抛出，调用方必须 fail-closed。多次调用共享同一次读取。 */
  load(): Promise<void>;
  /** 与 `resolveCanonicalEntityForWrite` 相同的 none/unique/ambiguous/empty/unavailable 语义。 */
  resolve(keys: readonly string[]): Promise<CanonicalEntityResolution>;
  /** 实际 create 成功后把新实体 keys 加入当前请求索引；NOOP 不得调用。 */
  add(entity: Node): void;
}

/** 把 keys 归一化并去重；空 key 不参与解析。 */
function normalizeCanonicalKeys(keys: readonly string[]): string[] {
  return [...new Set(keys.map(normalizeEntityKey).filter((key) => key.length > 0))];
}

/** 用已构建的 key -> entities 映射求唯一/歧义；resolver 与批量索引共用同一实现。 */
function resolveCanonicalKeys(
  entitiesByKey: Map<string, Map<string, Node>>,
  keys: readonly string[],
): CanonicalEntityResolution {
  const normalized = normalizeCanonicalKeys(keys);
  if (normalized.length === 0) return { status: 'none' };

  const matchedById = new Map<string, Node>();
  const ambiguousKeys: string[] = [];
  for (const key of normalized) {
    const matches = entitiesByKey.get(key);
    if (!matches) continue;
    if (matches.size > 1) ambiguousKeys.push(key);
    for (const [id, entity] of matches) matchedById.set(id, entity);
  }
  const entityIds = [...matchedById.keys()].sort();
  if (ambiguousKeys.length > 0 || entityIds.length > 1) {
    return { status: 'ambiguous', entityIds, ambiguousKeys };
  }
  if (entityIds.length === 0) return { status: 'none' };
  const entity = matchedById.get(entityIds[0]!);
  return entity ? { status: 'unique', entity } : { status: 'unavailable' };
}

class CanonicalEntityWriteIndexImpl implements CanonicalEntityWriteIndex {
  private readonly namespace: string;
  private readonly loadEntities: (namespace: string) => Promise<Node[]>;
  private entitiesByKey: Map<string, Map<string, Node>> | null = null;
  private loadPromise: Promise<void> | null = null;
  /** load 前 add 的实体（正常顺序不会发生）；加载完成后并入快照。 */
  private pending: Node[] = [];

  constructor(namespace: string, loadEntities: (namespace: string) => Promise<Node[]>) {
    this.namespace = namespace;
    this.loadEntities = loadEntities;
  }

  async load(): Promise<void> {
    if (this.entitiesByKey) return;
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        const entities = await this.loadEntities(this.namespace);
        const byKey = new Map<string, Map<string, Node>>();
        for (const entity of entities) this.insert(byKey, entity);
        for (const entity of this.pending) this.insert(byKey, entity);
        this.pending = [];
        this.entitiesByKey = byKey;
      })();
    }
    try {
      await this.loadPromise;
    } catch (error) {
      // 读取失败不保留 rejected promise，下一次显式 load 可重新尝试。
      this.loadPromise = null;
      throw error;
    }
  }

  async resolve(keys: readonly string[]): Promise<CanonicalEntityResolution> {
    const normalized = normalizeCanonicalKeys(keys);
    if (normalized.length === 0) return { status: 'none' };
    try {
      await this.load();
    } catch {
      return { status: 'unavailable' };
    }
    return resolveCanonicalKeys(this.entitiesByKey!, normalized);
  }

  add(entity: Node): void {
    if (!entity || entity.type !== 'entity') return;
    if (entity.deletedAt || isInternalNode(entity) || isReservedNamespaceNode(entity)
      || isArchived(entity) || isLifecycleInactive(entity)) return;
    if (!this.entitiesByKey) {
      this.pending.push(entity);
      return;
    }
    this.insert(this.entitiesByKey, entity);
  }

  private insert(byKey: Map<string, Map<string, Node>>, entity: Node): void {
    for (const key of entityAliasKeys(entity)) {
      let matches = byKey.get(key);
      if (!matches) {
        matches = new Map<string, Node>();
        byKey.set(key, matches);
      }
      matches.set(entity.id, entity);
    }
  }
}

/** 统一写入结果；`node` 供 capability 构造响应，`type` 是实际节点类型。 */
export interface StoredStructuredMemory {
  id: string;
  type: Node['type'];
  kind: StructuredMemoryKind;
  createdAt: number;
  node: Node;
  /** relatedTo 目标不存在、已删除或为内部对象而未创建边 */
  skippedRelatedTo: string[];
  /** 配置了向量索引时是否刷新成功；未配置索引视为 true */
  vectorIndexed: boolean;
  /**
   * 内部写结果：同内容命中去重索引时为 duplicate（调用方保留自己的响应形状）。
   * 公共 `memory_write` 不暴露该字段。
   */
  status?: 'created' | 'duplicate';
  /** 同批已处理的 supersedes 结果（仅 capability `/write` 使用）。 */
  superseded?: string[];
  supersededSkipped?: string[];
}

export interface UpdateMemoryRecordInput {
  id: string;
  content?: Record<string, unknown>;
  tags?: string[];
  metadata?: Record<string, unknown>;
  /**
   * 受控修正：只允许结束 fact 的有效期（validTo）；普通字段更新仍保持时间不可变。
   * capability `/update` 与 `/write supersedes` 使用同一入口。
   */
  validTo?: number;
}

export interface SupersedeRecordsOptions {
  permit: WritePermit;
  /** 旧事实结束时间；通常等于新事实 validFrom/now。 */
  validTo: number;
  /** 新事实 id；写入 `supersedes` 边与 metadata.by。 */
  supersededBy: string;
  now?: number;
  /** 审计原因（metadata.supersededReason）；不改变公共 schema。 */
  reason?: string;
  /** 审计 actor（metadata.supersededByActor）；不改变公共 schema。 */
  actor?: string;
}

export interface SupersedeRecordsResult {
  /** 实际结束或已是结束状态的旧事实。 */
  superseded: string[];
  /** 缺失、墓碑、内部对象、非 fact、已 retired 或被其他记录 supersede 的跳过项。 */
  skipped: string[];
}

export interface RetireRecordsOptions {
  permit: WritePermit;
  marker?: Record<string, unknown>;
  now?: number;
  /** 审计原因（metadata.retiredReason）。 */
  reason?: string;
  /** 审计 actor（metadata.retiredBy）。 */
  actor?: string;
}

export interface RetireRecordsResult {
  /** 本次实际新写入 retired 状态的记录。 */
  retired: string[];
  /** 缺失/墓碑/内部/不支持类型，或已 retired、legacy 已转移等幂等跳过项。 */
  skipped: string[];
}

export interface UpdatedMemoryRecord {
  node: Node;
  vectorIndexed: boolean;
}

/** 批量 update 的单条结果（失败项不阻断同批成功项，但全部成功项合入同一 commitDurableBatch）。 */
export type UpdateMemoryRecordBatchItem =
  | { ok: true; id: string; node: Node; vectorIndexed: boolean }
  | { ok: false; id: string; notFound?: boolean; error?: unknown };

/**
 * G-ML-1 生命周期选项：**默认不召回已归档**（`metadata.archivedAt`）；显式 `includeArchived: true` 才可见。
 * 以交叉类型方式挂在查询参数上——不改动 Hermes/工具侧的既有类型定义。
 */
export interface LifecycleOptions {
  includeArchived?: boolean;
  /**
   * 评估 fact 有效性的时间点（Unix ms）；缺省当前时间。
   * 只影响“当前事实”过滤，不改变 `includeHistory` 的历史证据语义。
   * P1b-2-1：非 fact 的 asOf 不回卷 lifecycle（retired/superseded 仍默认不可见）。
   */
  asOf?: number;
  /**
   * 显式历史：返回 lifecycle inactive（superseded/retired/merged）记录。
   * 默认 false；graph 等显式历史读面也复用同一语义。
   */
  includeHistory?: boolean;
  /** C2.2 单次读路径冲突投影覆盖（优先于构造注入端口）。 */
  conflictProvider?: ConflictProvider;
  conflictAccess?: ConflictAccess;
  conflictDeadlineAt?: number;
}

/**
 * 授权域读选项：适配器（capability）只负责确定“可读哪些域”，
 * 具体 namespace/域过滤、分页与内部/归档过滤由 MemoryService 执行。
 */
export interface ReadScopeOptions {
  /** 单域或域列表；缺省不过滤（公共工具全局读）。 */
  domains?: string[];
}

/** 按域统计（capability /status、/namespaces 与公共 memory_status 共用）。 */
export interface MemoryDomainStats {
  domain: string;
  count: number;
  memoryRecords: number;
  internalObjects: number;
  internalKinds: Record<string, number>;
  /** 域内未删除详情正文的 UTF-8 字节数。 */
  detailBytes: number;
  lastUpdatedAt: number;
}

/**
 * 管理读面（Console /admin/api/memories、排障与审计）的统一记录列表选项。
 *
 * 默认可见性与公共查询一致：内部对象、归档、墓碑都隐藏；只有显式 flag 才返回。
 * `namespace` 支持单域或域列表，归一化/匹配复用 core 规则。
 */
export interface MemoryRecordListOptions {
  includeDeleted?: boolean;
  includeArchived?: boolean;
  includeInternal?: boolean;
  /**
   * 显式历史：返回 lifecycle inactive（superseded/retired/merged）记录。
   * 管理面默认仍保留 valid-time 历史（`validTo <= now`）；传 false 时只返回当前有效事实。
   */
  includeHistory?: boolean;
  namespace?: NamespaceFilter;
  /** 截断过滤后的列表；`total` 仍是过滤后的完整计数。 */
  limit?: number;
}

/** 管理读面统一记录列表：`total` 不随 `limit` 截断。 */
export interface MemoryRecordList {
  total: number;
  nodes: Node[];
}

/** 管理面域统计选项。 */
export interface NamespaceStatsOptions {
  /**
   * 是否包含 `__*` 保留域（默认 false，与 stats() / capability 一致）。
   * Console 域列表沿用「显示本机所有 namespace」的旧行为时显式开启。
   */
  includeReserved?: boolean;
}

export interface DetailWriteOptions {
  permit: WritePermit;
  marker?: Record<string, unknown>;
  /** @internal capability attested detail write only: server-owned authority marker. */
  trustedProvenanceAuthority?: 'local-attested';
  /** 服务端身份（owner 推导；capability 传入）。 */
  userId?: string;
  /** 测试/维护可注入的时钟。 */
  now?: number;
  /** 配额（默认 256 MiB/域、1 GiB/云、64 MiB/thread；测试可收紧）。 */
  detailLimits?: Partial<DetailQuotaLimits>;
}

export interface PruneDetailsOptions {
  permit: WritePermit;
  now?: number;
  /** 每完成一个有界 prune batch 提交后回调（维护循环用于 session.renewProgress）。 */
  onBatchCommitted?: () => void;
}

export interface MemoryStats {
  nodeCount: number;
  edgeCount: number;
  counts: {
    nodes: number;
    memoryRecords: number;
    compacts: number;
    checkpoints: number;
    selfRecords: number;
    details: number;
    detailBytes: number;
  };
  /** 默认详情配额（capability /status 只读展示）。 */
  detailQuota: DetailQuotaLimits;
  domains: MemoryDomainStats[];
}

/** 统一同步状态（公共 memory_status、capability /status 与 /sync GET 共用）。 */
export interface MemorySyncStatus {
  running: boolean;
  pendingEventCount: number;
  lastSyncAt: number | null;
  isSyncing: boolean;
  peerId: string | null;
}

/** G-ML-1 删除结果（墓碑；随 `node_deleted` 事件同步传播）。 */
export interface DeleteResult {
  deleted: string[];
  notFound: string[];
  /** 内部对象默认拒绝普通删除（需管理端点） */
  internal?: string[];
  /** 记录删除级联墓碑的 DetailRecord id（随 node_deleted 同步）。 */
  detailsDeleted?: string[];
}

/** G-ML-1 归档结果（`metadata.archivedAt` 标记，可逆；随 `node_updated` 事件同步传播）。 */
export interface ArchiveResult {
  archived: string[];
  unarchived: string[];
  notFound: string[];
  /** 墓碑节点：不可归档（删除不可逆于归档语义） */
  skipped: string[];
  /** 内部对象默认拒绝普通归档/解除归档 */
  internal?: string[];
}

export interface MemoryStatus {
  deviceId: string;
  peerId: string | null;
  running: boolean;
  listenAddrs: string[];
  relays: string[];
  /** 全图节点总数（诊断口径；不是用户记忆记录数）。 */
  nodeCount: number;
  edgeCount: number;
  /** 与 stats().counts 同源的计数；memoryRecords = 有效用户记忆记录数（默认 listRecords 口径）。 */
  counts: MemoryStats['counts'];
  /** 全局状态哈希（兼容保留）；不同授权域的两端天然不同，跨端自检请比 `stateHashByNamespace` 的共同域 */
  stateHash: string;
  /** 按分区的状态哈希（①）：跨端一致性自检只比共同授权域 */
  stateHashByNamespace: Record<string, string>;
  atRest: boolean;
  semantic: boolean;
  /** 待发事件数（尚未送达对端的事件；源自 SyncManager.getSyncStatus().pendingCount） */
  pendingEventCount: number;
  /** C3/F-NET-1：LAN 设备发现状态；禁用时带原因（其余传输不受影响） */
  lan: {
    enabled: boolean;
    discovery: { running: boolean; disabled: boolean; reason: string | null };
  } | null;
}

export type ImportInput = AdapterSource;
export type ImportResult = AdapterImportReport;

const PREFERENCE_TAG = 'preference';
const OPEN_VALID_TO = 9999999999999;
/**
 * 图扩展种子的固定直接命中窗口（按通道，词法/向量各自前 N 条）。
 * 与分页 limit/offset 解耦：翻页只影响 base 的返回窗口，不改变 graph seed/候选。
 */
const GRAPH_SEED_WINDOW = 200;
/** contentHash 索引缓存上限：超过即淘汰最久未访问的 namespace / 单域条目。 */
const MAX_CONTENT_HASH_CACHE_NAMESPACES = 64;
const MAX_CONTENT_HASH_CACHE_ENTRIES_PER_NAMESPACE = 50_000;
const THREAD_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const DETAIL_PROTECTED_METADATA_KEYS = new Set([
  MEMORY_ENVELOPE_METADATA_KEY,
  PROVENANCE_AUTHORITY_METADATA_KEY,
  'internal',
  'internalObject',
  'provenance',
  'owner',
  'ownerType',
  'ownerId',
  'domain',
  'namespace',
  'kind',
  'type',
  'contentHash',
  'contentHashValidFrom',
  'clientItemId',
  'updatedBy',
  'deletedAt',
  'deletedBy',
  'deletedReason',
  'detailAvailable',
  'expiresAt',
  'detailKind',
  'recordIds',
]);

interface DetailWritePlan {
  index: number;
  domain: string;
  detailKind: DetailKind;
  text: string;
  contentHash: string;
  chunkIndex: number;
  threadId: string | null;
  recordIds: string[];
  retentionClass: DetailRetentionClass;
  expiresAt: number;
  ownerType: string;
  ownerId: string;
  content: Record<string, unknown>;
  provenance: Record<string, unknown>;
  safeMetadata: Record<string, unknown>;
  trustedAuthority?: 'local-attested';
  clientItemId?: string;
}

function buildUpdateMetadata(
  existing: Node,
  inputMetadata: Record<string, unknown> | undefined,
  contentChanged: boolean,
): Record<string, unknown> | undefined {
  const existingMetadata = isRecord(existing.metadata) ? existing.metadata : {};
  let metadata: Record<string, unknown> | undefined;
  if (inputMetadata !== undefined) {
    const incoming: Record<string, unknown> = { ...inputMetadata };
    delete incoming[MEMORY_ENVELOPE_METADATA_KEY];
    delete incoming[PROVENANCE_AUTHORITY_METADATA_KEY];
    delete incoming.provenanceAuthority;
    if (incoming.provenance !== undefined) {
      incoming.provenance = sanitizeUntrustedProvenance(incoming.provenance).provenance;
    }
    metadata = { ...existingMetadata, ...incoming };
    if (inputMetadata.provenance !== undefined) delete metadata[PROVENANCE_AUTHORITY_METADATA_KEY];
  }
  if (contentChanged) {
    // Content mutation without fresh B1 attestation invalidates the
    // server-owned authority marker and B1 privileged provenance.
    metadata = { ...(metadata ?? existingMetadata) };
    delete metadata[PROVENANCE_AUTHORITY_METADATA_KEY];
    delete metadata.provenanceAuthority;
    if (metadata.provenance !== undefined) {
      metadata.provenance = sanitizeUntrustedProvenance(metadata.provenance).provenance;
    }
  }
  return metadata;
}

function normalizeUpdateMetadataForWrite(
  existing: Node,
  input: UpdateMemoryRecordInput,
  metadata: Record<string, unknown> | undefined,
  contentChanged: boolean,
): Record<string, unknown> | undefined {
  const existingMetadata = isRecord(existing.metadata) ? existing.metadata : {};
  let next = metadata;
  if (contentChanged) {
    const contentHash = contentHashForUpdatedNode(existing, input.content ?? {});
    if (contentHash !== undefined) {
      next = { ...(next ?? existingMetadata), contentHash };
    } else if (next !== undefined) {
      next = { ...next };
      delete next.contentHash;
    }
  } else if (input.metadata !== undefined
    && Object.prototype.hasOwnProperty.call(input.metadata, 'contentHash')
    && next !== undefined) {
    const keepHash = typeof existingMetadata.contentHash === 'string'
      ? existingMetadata.contentHash
      : contentHashForUpdatedNode(existing, isRecord(existing.content) ? existing.content : {});
    if (keepHash !== undefined) next = { ...next, contentHash: keepHash };
    else {
      next = { ...next };
      delete next.contentHash;
    }
  }
  if (next === undefined) return undefined;
  return canonicalJson(next) === canonicalJson(existingMetadata) ? undefined : next;
}

export class MemoryService {
  private readonly mebular: Mebular;
  private readonly memory: MemoryStore;
  private readonly userId: string;
  private readonly syncTimeoutMs: number;
  private readonly graphFusion: GraphFusionMode;
  private readonly conflictProvider: ConflictProvider | null;
  private readonly deletionGuard: MemoryServiceDeletionGuard | null;

  constructor(mebular: Mebular, options: MemoryServiceOptions = {}) {
    this.mebular = mebular;
    this.memory = new MemoryStore(
      mebular.graph,
      options.vectorIndex ?? mebular.semanticVectorIndex ?? undefined,
    );
    this.userId = options.userId ?? 'user';
    this.syncTimeoutMs = options.syncTimeoutMs ?? 30_000;
    // 内部实验开关只有三个合法值；非法/缺省一律回落到安全的 A5b 默认。
    this.graphFusion = options.graphFusion === 'off' || options.graphFusion === 'rrf'
      ? options.graphFusion
      : 'post-fusion';
    this.conflictProvider = options.conflictProvider ?? null;
    this.deletionGuard = options.deletionGuard ?? null;

    // 同步应用远端事件后索引可能落后：标记失效，下次向量查询增量回填（G2-R）
    try {
      mebular.sync.on('sync-completed', () => {
        this.memory.markVectorIndexStale();
        this.invalidateContentHashIndex();
      });
    } catch {
      // 门面未初始化时 sync 不可访问；调用方应先 initialize 再构造服务
    }
  }

  // ---------- C2.2 冲突投影（只读端口；不写数据） ----------

  private async requestConflictProjects(
    nodes: Node[],
    options: LifecycleOptions & ReadScopeOptions,
  ): Promise<{ result: ConflictProviderResult; access: ConflictAccess; deadlineAt: number } | null> {
    const provider = options.conflictProvider ?? this.conflictProvider;
    if (!provider) return null;
    const rawDomains = options.domains ?? (options as { filters?: { namespace?: string | string[] } }).filters?.namespace;
    const domainList = Array.isArray(rawDomains)
      ? rawDomains
      : typeof rawDomains === 'string' ? [rawDomains] : [];
    const access = options.conflictAccess ?? (() => {
      const allowedDomains = new Set(domainList.length > 0
        ? domainList
        : nodes.map((node) => domainOfNamespace(node.namespace)).filter((domain) => !domain.startsWith('__')));
      return {
        allowedDomains,
        userId: this.userId,
        canRead(node: Node): boolean {
          if (!node || isInternalNode(node)) return false;
          const domain = domainOfNamespace(node.namespace);
          return allowedDomains.has(domain) && !domain.startsWith('__');
        },
      };
    })();
    const deadlineAt = options.conflictDeadlineAt ?? (Date.now() + 500);
    const domains = [...access.allowedDomains];
    let result = await provider.findGroupsForCandidateNodes({
      candidates: nodes,
      domains,
      access,
      deadlineAt,
    });
    if ((result.state === 'stale' || result.state === 'unavailable')
      && result.retryable === true && Date.now() < deadlineAt) {
      result = await provider.findGroupsForCandidateNodes({
        candidates: nodes,
        domains,
        access,
        deadlineAt,
      });
    }
    return { result, access, deadlineAt };
  }

  private static isConflictFactNode(node: Node): boolean {
    return node.type === 'fact' || node.type === 'preference';
  }

  // ---------- 写入 ----------

  private makeDeletionError(
    code: string,
    message: string,
    options: { status?: number; retryable?: boolean; details?: Record<string, unknown> } = {},
  ): MebularError {
    const status = options.status ?? (code.startsWith('deletion_ledger_') ? 503 : 409);
    const error = new MebularError(message, code);
    Object.assign(error, {
      status,
      httpStatus: status,
      retryable: options.retryable === true || status === 503,
      details: {
        ...(options.details ?? {}),
        writesGraphAllowed: false,
      },
    });
    return error;
  }

  private wrapDeletionGuardError(error: unknown): MebularError {
    if (error instanceof MebularError) return error;
    const record = isRecord(error) ? error : {};
    const code = typeof record.code === 'string' ? record.code : 'deletion_ledger_unavailable';
    const status = typeof record.status === 'number' ? record.status
      : (typeof record.httpStatus === 'number' ? record.httpStatus : 503);
    const details = isRecord(record.details) ? record.details : undefined;
    const wrapped = this.makeDeletionError(code, typeof record.message === 'string' ? record.message : code, {
      status,
      retryable: record.retryable === true || status === 503,
      ...(details ? { details } : {}),
    });
    return wrapped;
  }

  private resolveDeletionGuard(): { guard: MemoryServiceDeletionGuard | null; required: boolean } {
    const bound = getBoundDeletionGuard(this.mebular.storage) as MemoryServiceDeletionGuard | undefined;
    const guard = (this.deletionGuard as MemoryServiceDeletionGuard | null) ?? bound ?? null;
    const required = isDeletionGuardRequired(this.mebular.storage);
    if (required && !guard) {
      throw this.makeDeletionError('deletion_ledger_unavailable', '删除账本不可用', { status: 503, retryable: true });
    }
    return { guard, required };
  }

  private collectGuardOriginFields(metaInput: unknown, namespace: string): Record<string, unknown> {
    const meta = isRecord(metaInput) ? metaInput : {};
    const prov = isRecord(meta.provenance) ? meta.provenance : {};
    const internal = isRecord(meta.internalObject) ? meta.internalObject : {};
    const idem = isRecord(meta.idempotency) ? meta.idempotency : {};
    const batchIds: string[] = [];
    const requestIds: string[] = [];
    const sourceChunkIds: string[] = [];
    const push = (out: string[], value: unknown): void => {
      if (Array.isArray(value)) {
        for (const entry of value) if (typeof entry === 'string' && entry.length > 0) out.push(entry);
      } else if (typeof value === 'string' && value.length > 0) {
        out.push(value);
      }
    };
    const extraction = isRecord(prov.extraction) ? prov.extraction : {};
    push(batchIds, extraction.batchId);
    push(batchIds, prov.batchId);
    push(batchIds, meta.batchId);
    push(batchIds, idem.batchId);
    push(requestIds, idem.requestId);
    push(requestIds, meta.requestId);
    push(requestIds, prov.requestId);
    for (const container of [prov, meta]) {
      push(sourceChunkIds, container.sourceChunkId);
      push(sourceChunkIds, container.sourceChunkIds);
      push(sourceChunkIds, container.stagingChunkId);
      push(sourceChunkIds, container.stagingChunkIds);
      for (const field of ['evidence', 'spans', 'evidenceRefs']) {
        const list = container[field];
        if (!Array.isArray(list)) continue;
        for (const entry of list) if (isRecord(entry)) push(sourceChunkIds, entry.sourceChunkId);
      }
      if (isRecord(container.detailRef)) push(sourceChunkIds, container.detailRef.sourceChunkId);
    }
    const uniq = (list: string[]): string[] => [...new Set(list)].sort();
    const ci = typeof meta.clientItemId === 'string' && meta.clientItemId.length > 0
      ? meta.clientItemId
      : (typeof idem.clientItemId === 'string' && idem.clientItemId.length > 0 ? idem.clientItemId : undefined);
    const threadId = typeof prov.threadId === 'string' && prov.threadId.length > 0
      ? prov.threadId
      : (typeof internal.threadId === 'string' && internal.threadId.length > 0 ? internal.threadId : undefined);
    const provEvidence = Array.isArray(prov.evidence) ? prov.evidence : [];
    const createdAtCandidates = [
      typeof prov.at === 'number' && Number.isSafeInteger(prov.at) && prov.at >= 0 ? prov.at : undefined,
      ...provEvidence.map((entry) => (isRecord(entry) && typeof entry.at === 'number' && Number.isSafeInteger(entry.at) && entry.at >= 0 ? entry.at : undefined)),
    ].filter((value): value is number => value !== undefined);
    const createdAt = createdAtCandidates.length > 0 ? Math.min(...createdAtCandidates) : undefined;
    return {
      domain: normalizeNamespace(namespace),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(ci !== undefined ? { clientItemId: ci } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      ...(batchIds.length > 0 ? { batchIds: uniq(batchIds) } : {}),
      ...(requestIds.length > 0 ? { requestIds: uniq(requestIds) } : {}),
      ...(sourceChunkIds.length > 0 ? { sourceChunkIds: uniq(sourceChunkIds).slice(0, 128) } : {}),
      explicit: false,
      ...(prov.evidenceVersion === 1 ? { b1: true } : {}),
    };
  }

  private guardOriginForRecord(record: StructuredMemoryRecord): Record<string, unknown> {
    return this.collectGuardOriginFields(record.metadata, record.namespace ?? 'default');
  }

  private guardOriginForNode(node: Node): Record<string, unknown> {
    const nodeId = String((node as { id?: unknown }).id ?? '');
    const detail = isDetailNode(node);
    return {
      ...this.collectGuardOriginFields(node.metadata, node.namespace ?? 'default'),
      ...(detail ? { detailId: nodeId } : { recordId: nodeId }),
      ...(detail ? { relatedRecordIds: detailRecordIds(node) } : {}),
    };
  }

  private async assertDeletionGuard(origins: Array<Record<string, unknown>>): Promise<void> {
    const { guard } = this.resolveDeletionGuard();
    if (!guard || origins.length === 0) return;
    if (typeof guard.refreshIfFileChanged === 'function') {
      try { await guard.refreshIfFileChanged(); } catch (error) { throw this.wrapDeletionGuardError(error); }
    }
    for (const origin of origins) {
      let decision: Record<string, unknown> | undefined;
      try {
        decision = typeof guard.evaluateForLocalWrite === 'function'
          ? guard.evaluateForLocalWrite(origin)
          : (typeof guard.evaluateDeletion === 'function' ? guard.evaluateDeletion(origin, {}) : undefined);
      } catch (error) {
        throw this.wrapDeletionGuardError(error);
      }
      if (!decision || typeof decision !== 'object') continue;
      const unavailable = decision.action === 'unavailable' || decision.code === 'deletion_ledger_unavailable';
      const blocked = decision.action === 'block' || decision.code === 'scope_guard_incomplete'
        || decision.code === 'deleted_tombstone_prevents_resurrection';
      if (!unavailable && !blocked) continue;
      const code = unavailable ? 'deletion_ledger_unavailable'
        : (typeof decision.code === 'string' ? decision.code : 'deleted_tombstone_prevents_resurrection');
      const status = unavailable ? 503 : 409;
      throw this.makeDeletionError(
        code,
        unavailable ? '删除账本不可用' : '目标已删除或 scope guard 不完整',
        {
          status,
          retryable: unavailable,
          details: {
            ...(typeof decision.state === 'string' ? { state: decision.state } : {}),
            ...(typeof decision.matchedClass === 'string' ? { matchedClass: decision.matchedClass } : {}),
            ...(typeof decision.tombstoneId === 'string' ? { tombstoneId: decision.tombstoneId } : {}),
            ...(typeof decision.operationId === 'string' ? { operationId: decision.operationId } : {}),
          },
        },
      );
    }
  }

  private async ensureDeletionLedgerReady(guard: MemoryServiceDeletionGuard | null): Promise<void> {
    if (!guard) return;
    try {
      if (typeof guard.ensureAvailable === 'function') await guard.ensureAvailable();
      else if (typeof guard.refreshIfFileChanged === 'function') await guard.refreshIfFileChanged();
    } catch (error) {
      throw this.wrapDeletionGuardError(error);
    }
  }

  private buildDeletionTargetDescriptor(
    guard: MemoryServiceDeletionGuard | null,
    node: Node,
    options: { operationId: string; reason: string; deletionEpoch: number; deleteRequestId?: string; targetType?: 'record' | 'detail' },
  ): Record<string, unknown> | null {
    if (!guard || typeof guard.buildLocalDeletionTarget !== 'function') return null;
    try {
      return guard.buildLocalDeletionTarget(node, options) as Record<string, unknown>;
    } catch (error) {
      throw this.wrapDeletionGuardError(error);
    }
  }

  private beginDeletionPlan(
    guard: MemoryServiceDeletionGuard | null,
    descriptors: Array<Record<string, unknown> | null>,
    options: {
      parentOperationId: string;
      requestedAt: number;
      deletionEpoch: number;
      reason: string;
      deleteRequestId?: string;
      actor?: Record<string, unknown>;
    },
  ): Record<string, unknown> | null {
    if (!guard || typeof guard.beginLocalDeletionPlan !== 'function') return null;
    const targets = descriptors.filter((entry): entry is Record<string, unknown> => entry !== null);
    if (targets.length === 0) return null;
    try {
      return guard.beginLocalDeletionPlan({
        parentOperationId: options.parentOperationId,
        requestedAt: options.requestedAt,
        deletionEpoch: options.deletionEpoch,
        reason: options.reason,
        ...(options.deleteRequestId !== undefined ? { deleteRequestId: options.deleteRequestId } : {}),
        ...(options.actor !== undefined ? { actor: options.actor } : {}),
        deviceId: this.mebular.deviceId,
        targets,
      }) as Record<string, unknown>;
    } catch (error) {
      throw this.wrapDeletionGuardError(error);
    }
  }

  private commitDeletionPlan(
    guard: MemoryServiceDeletionGuard | null,
    plan: Record<string, unknown> | null,
    deletedAt: number,
    deletedBy: string,
  ): void {
    if (!guard || !plan || typeof guard.commitLocalDeletionPlan !== 'function') return;
    try {
      guard.commitLocalDeletionPlan(plan, { deletedAt, deletedBy });
    } catch (error) {
      const wrapped = this.wrapDeletionGuardError(error);
      if (wrapped.code === 'deletion_ledger_committed_failed') throw wrapped;
      throw this.makeDeletionError('deletion_ledger_committed_failed', '删除账本提交确认失败', {
        status: 503,
        retryable: true,
      });
    }
  }

  private abortDeletionPlan(
    guard: MemoryServiceDeletionGuard | null,
    plan: Record<string, unknown> | null,
    reason: string,
  ): void {
    if (!guard || !plan || typeof guard.abortLocalDeletionPlan !== 'function') return;
    try { guard.abortLocalDeletionPlan(plan, { reason }); } catch { /* leave pending for recovery */ }
  }

  private async confirmDeletionTargetsUntouched(targetIds: string[], deletedAtBefore: Map<string, number | undefined>): Promise<boolean> {
    for (const id of targetIds) {
      try {
        const node = await this.mebular.graph.getNode(id);
        const before = deletedAtBefore.get(id);
        if (!node) continue;
        if (before === undefined && node.deletedAt !== undefined) return false;
        if (before !== undefined && node.deletedAt !== before) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  /** 组合根/服务代理获取显式写锁协调器（只读访问器；不绕过显式 WritePermit 契约）。 */
  getStorageCoordinator(): StorageWriteCoordinator {
    return this.mebular.storage.getCoordinator();
  }

  /**
   * W2：共享域写锁入口。持有同一 coordinator permit 时与 capability 写/删共用同一临界区；
   * 未持 permit 时按 coordinator 写锁进入，多域按规范化字典序加锁。
   */
  async runInDomainWriteLock<T>(
    namespaces: string[],
    fn: (permit?: WritePermit) => Promise<T>,
    options?: { permit?: WritePermit },
  ): Promise<T> {
    const list = Array.isArray(namespaces) ? namespaces : [namespaces];
    if (options?.permit) {
      this.mebular.storage.getCoordinator().assertWriteLocked(options.permit);
      return this.withWriteLocks(list, () => fn(options.permit));
    }
    return this.mebular.storage.getCoordinator().withWriteLock(
      async (session) => this.withWriteLocks(list, () => fn(session.permit)),
      { mode: 'default' },
    );
  }

  /** 批量写入（MCP 层钳制 batch ≤ 100；公共工具的唯一写入入口） */
  async write(items: MemoryInput[], options: { permit: WritePermit }): Promise<StoredMemory[]> {
    if (!Array.isArray(items) || items.length === 0) return [];
    // 先构造全部 record，再一次进入 writeRecords：去重索引/写锁只建立一次，
    // 避免每个 item 各自全图扫描（N 次 O(graph)）。
    const records = items.map((item) => this.buildPublicRecord(item));
    const stored = await this.writeRecords(records, { permit: options?.permit as WritePermit });
    return stored.map((entry, index) => ({
      id: entry.id,
      type: items[index]!.type,
      createdAt: entry.createdAt,
    }));
  }

  /**
   * 统一 MemoryRecord 落库（公共 `memory_write` / capability `/write` / 抽取结果共用）。
   *
   * 只通过 MemoryStore 的类型化写入方法落图；metadata 在节点创建后合并，
   * relatedTo 由服务统一跳过缺失/墓碑/内部对象，最后统一刷新向量索引。
   *
   * 写路径幂等下沉到 core：按 namespace 加写锁，锁内构建一次 active-only
   * contentHash 索引（旧记录无 contentHash 不回填），同内容直接 NOOP。
   */
  private async withPermit<T>(
    permit: WritePermit | undefined,
    fn: (permit: WritePermit) => Promise<T>,
  ): Promise<T> {
    // 显式 WritePermit 契约：无 permit fail-closed（禁止生产代码隐式 withWriteLock fallback）。
    this.mebular.storage.getCoordinator().assertWriteLocked(permit as WritePermit);
    return fn(permit as WritePermit);
  }

  async writeRecords(
    records: StructuredMemoryRecord[],
    options: WriteRecordsOptions,
  ): Promise<StoredStructuredMemory[]> {
    const extraSupersedes = Array.isArray(options?.extraSupersedes) ? options.extraSupersedes : [];
    if ((!Array.isArray(records) || records.length === 0) && extraSupersedes.length === 0) return [];
    records = Array.isArray(records) ? records : [];
    for (const record of records) {
      const namespace = normalizeNamespace(record.namespace);
      if (namespace.startsWith('__')) {
        throw new ValidationError(`namespace 非法：不能使用保留域 ${namespace}`, {
          field: 'namespace',
          namespace,
        });
      }
    }
    return this.withPermit(options?.permit, async (permit) => {
      const namespaceSet = new Set<string>(records.map((record) => normalizeNamespace(record.namespace)));
      // P2：extraSupersedes-only 路径也必须按 LCK-4 → namespace 锁顺序覆盖 replacement/target 所在 namespace。
      for (const group of extraSupersedes) {
        if (typeof group.supersededBy === 'string' && group.supersededBy.length > 0) {
          const replacement = await this.mebular.graph.getNode(group.supersededBy);
          if (replacement?.namespace) namespaceSet.add(normalizeNamespace(replacement.namespace));
        }
        for (const id of Array.isArray(group.ids) ? group.ids : []) {
          if (typeof id !== 'string' || id.length === 0) continue;
          const target = await this.mebular.graph.getNode(id);
          if (target?.namespace) namespaceSet.add(normalizeNamespace(target.namespace));
        }
      }
      const namespaces = [...namespaceSet].sort();
      return this.withWriteLocks(namespaces, async () => {
        await this.assertDeletionGuard(records.map((record) => this.guardOriginForRecord(record)));
        const now = Date.now();
        const author = this.mebular.deviceId;
        const eventLog = this.mebular.eventLog;
        const storage = this.mebular.storage;
        // P1：all-entity 快速路径也必须使用按 durable storageWriteEpoch 代际校验的索引；
        // 缓存 miss / epoch 变化必须从 durable fresh 视图重建，避免重复/跨进程旧缓存。
        const currentEpoch = await storage.getCommittedWriteEpoch();
        const hashIndex = await this.buildContentHashIndex(namespaces, currentEpoch);
        const cacheEpochBeforeCommit = new Map<string, boolean>(
          namespaces.map((namespace) => [
            normalizeNamespace(namespace),
            this.contentHashIndexBuiltEpochs.get(normalizeNamespace(namespace)) === currentEpoch,
          ]),
        );

        interface Draft {
          recordIndex: number;
          record: StructuredMemoryRecord;
          baseNode: Node;
          contentHash: string;
          hashKey: string;
          skippedRelatedTo: string[];
          superseded: string[];
          skippedSupersedes: string[];
        }
        const results: Array<StoredStructuredMemory | null> = new Array(records.length).fill(null);
        const drafts: Draft[] = [];
        const pendingByKey = new Map<string, Draft>();

        const buildDraftNode = (record: StructuredMemoryRecord, contentHash: string, hashValidFrom: number | undefined): Node => {
          if (!isRecord(record.content)) {
            throw new ValidationError('content 必须是对象', { kind: record.kind });
          }
          if (record.validFrom !== undefined && record.validTo !== undefined && record.validTo < record.validFrom) {
            throw new ValidationError('validTo 早于 validFrom', { validFrom: record.validFrom, validTo: record.validTo });
          }
          const content = record.content;
          const namespace = normalizeNamespace(record.namespace);
          const tags = record.tags !== undefined ? uniqueStrings(record.tags) : [];
          const common = {
            ...(tags.length > 0 ? { tags } : {}),
            ...(record.labels !== undefined && record.labels.length > 0 ? { labels: record.labels } : {}),
            ...(record.namespace !== undefined ? { namespace: record.namespace } : {}),
            ...(record.validFrom !== undefined ? { validFrom: record.validFrom } : {}),
            ...(record.validTo !== undefined ? { validTo: record.validTo } : {}),
          };
          let type: string;
          let nodeContent: Record<string, unknown>;
          let nodeTags: string[] = [...tags];
          let validFrom: number | undefined = record.validFrom;
          let validTo: number | undefined = record.validTo;
          switch (record.kind) {
            case 'fact':
            case 'preference': {
              const fact = factContentFrom(content);
              if (fact.subject.trim() === '') throw new ValidationError('fact.subject 不能为空', { field: 'fact.subject' });
              if (fact.predicate.trim() === '') throw new ValidationError('fact.predicate 不能为空', { field: 'fact.predicate' });
              if (fact.object.trim() === '') throw new ValidationError('fact.object 不能为空', { field: 'fact.object' });
              const confidence = record.confidence ?? numberValue(content.confidence);
              if (confidence !== undefined && (confidence < 0 || confidence > 1)) {
                throw new ValidationError('confidence 须在 [0,1] 区间', { confidence });
              }
              const source = record.source ?? stringValue(content.source);
              validFrom = record.validFrom ?? now;
              validTo = record.validTo ?? 9999999999999;
              if (record.validTo !== undefined && record.validTo < validFrom) {
                throw new ValidationError('validTo 早于 validFrom', { validFrom, validTo: record.validTo });
              }
              nodeContent = {
                subject: fact.subject,
                predicate: fact.predicate,
                object: fact.object,
                ...(confidence !== undefined ? { confidence } : {}),
                ...(source !== undefined ? { source } : {}),
              };
              type = 'fact';
              if (record.kind === 'preference') {
                nodeTags = uniqueStrings([...nodeTags, PREFERENCE_TAG]);
              }
              break;
            }
            case 'episode':
            case 'observation': {
              const rawContent = stringValue(content.content);
              if (rawContent === undefined || rawContent.trim() === '') {
                throw new ValidationError('episode.content 不能为空', { field: 'episode.content' });
              }
              const episodeType = record.kind === 'observation'
                ? 'observation'
                : ((stringValue(content.episodeType) ?? 'other') as EpisodeType);
              if (!EPISODE_TYPES.includes(episodeType)) {
                throw new ValidationError(`非法 episodeType：${episodeType}`, { episodeType });
              }
              const title = stringValue(content.title);
              const contentHash2 = stringValue(content.contentHash);
              const startTime = numberValue(content.startTime);
              const endTime = numberValue(content.endTime);
              const context = stringValue(content.context);
              nodeContent = {
                episodeType,
                content: rawContent,
                ...(title !== undefined ? { title } : {}),
                ...(contentHash2 !== undefined ? { contentHash: contentHash2 } : {}),
                ...(startTime !== undefined ? { startTime } : {}),
                ...(endTime !== undefined ? { endTime } : {}),
                ...(context !== undefined ? { context } : {}),
              };
              type = 'episode';
              break;
            }
            case 'skill': {
              const description = stringValue(content.description) ?? '';
              const name = stringValue(content.name) ?? firstLine(description);
              const category = stringValue(content.category) ?? 'general';
              if (name.trim() === '') throw new ValidationError('skill.name 不能为空', { field: 'skill.name' });
              if (description.trim() === '') throw new ValidationError('skill.description 不能为空', { field: 'skill.description' });
              if (category.trim() === '') throw new ValidationError('skill.category 不能为空', { field: 'skill.category' });
              const steps = optionalStringArray(content.steps);
              const commands = optionalStringArray(content.commands);
              const toolReferences = optionalStringArray(content.toolReferences);
              const prerequisites = optionalStringArray(content.prerequisites);
              const relatedEntities = optionalStringArray(content.relatedEntities);
              nodeContent = {
                name,
                description,
                category,
                ...(steps !== undefined ? { steps } : {}),
                ...(commands !== undefined ? { commands } : {}),
                ...(toolReferences !== undefined ? { toolReferences } : {}),
                ...(prerequisites !== undefined ? { prerequisites } : {}),
                ...(relatedEntities !== undefined ? { relatedEntities } : {}),
              };
              type = 'skill';
              break;
            }
            case 'entity': {
              const name = stringValue(content.name) ?? '';
              if (name.trim() === '') throw new ValidationError('entity.name 不能为空', { field: 'entity.name' });
              const entityType = stringValue(content.entityType) ?? '';
              if (!ENTITY_TYPES.includes(entityType as EntityType)) {
                throw new ValidationError(`非法 entityType：${entityType}`, { entityType });
              }
              const description = stringValue(content.description);
              nodeContent = {
                entityType,
                name,
                ...(description !== undefined ? { description } : {}),
                ...(isRecord(content.properties) ? { properties: content.properties } : {}),
              };
              type = 'entity';
              break;
            }
            default:
              throw new ValidationError(`Unknown memory kind: ${record.kind as string}`);
          }
          const rawMetadata = (record.metadata ?? {}) as Record<string, unknown>;
          // 保留 marker 不可由调用方 metadata 伪造：剥离输入中的 marker，仅内部 marker 生成。
          const metadata: Record<string, unknown> = { ...rawMetadata };
          delete metadata[MEMORY_ENVELOPE_METADATA_KEY];
          delete metadata[PROVENANCE_AUTHORITY_METADATA_KEY];
          delete metadata.provenanceAuthority;
          const trustedLocal = options?.trustedProvenanceAuthority === 'local-attested';
          const rawProvenance = isRecord(metadata.provenance) ? metadata.provenance : metadata.provenance;
          if (trustedLocal) {
            if (isRecord(rawProvenance)) {
              const clean = { ...rawProvenance };
              delete clean.provenanceAuthority;
              delete clean.provenanceOrigin;
              metadata.provenance = clean;
            }
            metadata[PROVENANCE_AUTHORITY_METADATA_KEY] = 'local-attested';
          } else if (rawProvenance !== undefined) {
            const sanitized = sanitizeUntrustedProvenance(rawProvenance);
            if (sanitized.changed) metadata.provenance = sanitized.provenance;
          }
          const isLegacyFreeformNote = record.kind === 'fact'
            && (record as unknown as Record<symbol, unknown>)[LEGACY_FREEFORM_NOTE_RECORD] === true;
          const envelope = isLegacyFreeformNote
            ? LEGACY_FREEFORM_NOTE_ENVELOPE
            : (record.kind === 'fact' || record.kind === 'preference'
              ? STRUCTURED_RECORD_ENVELOPE
              : null);
          const writeMetadata: Record<string, unknown> = {
            ...metadata,
            ...(envelope !== null ? { [MEMORY_ENVELOPE_METADATA_KEY]: envelope } : {}),
            contentHash,
            ...(hashValidFrom !== undefined ? { contentHashValidFrom: hashValidFrom } : {}),
          };
          void common;
          return {
            id: ulid(),
            type,
            content: nodeContent,
            labels: record.labels || [],
            createdBy: author,
            signature: '',
            createdAt: now,
            updatedAt: now,
            validFrom: validFrom ?? now,
            validTo: validTo ?? 9999999999999,
            tags: nodeTags,
            namespace,
            metadata: writeMetadata,
          };
        };

        for (let index = 0; index < records.length; index += 1) {
          const record = records[index]!;
          if (!isRecord(record.content)) {
            throw new ValidationError('content 必须是对象', { kind: record.kind });
          }
          if (record.validFrom !== undefined && record.validTo !== undefined && record.validTo < record.validFrom) {
            throw new ValidationError('validTo 早于 validFrom', { validFrom: record.validFrom, validTo: record.validTo });
          }
          const namespace = normalizeNamespace(record.namespace);
          const metadata = (record.metadata ?? {}) as Record<string, unknown>;
          const providedHash = stringValue(metadata.contentHash);
          const contentHash = providedHash ?? structuredContentHash(record);
          const hashValidFrom = providedHash === undefined && record.contentHashIncludesValidFrom !== false
            ? record.validFrom
            : undefined;
          const key = contentHashIndexKey(namespace, contentHash);
          const pending = pendingByKey.get(key);
          if (pending) {
            results[index] = {
              id: pending.baseNode.id,
              type: pending.baseNode.type,
              kind: record.kind,
              createdAt: pending.baseNode.createdAt,
              node: pending.baseNode,
              skippedRelatedTo: [],
              vectorIndexed: true,
              status: 'duplicate',
            };
            continue;
          }
          const existing = await this.resolveContentHashHit(hashIndex, namespace, key, contentHash, Date.now());
          if (existing) {
            results[index] = {
              id: existing.id,
              type: existing.type,
              kind: record.kind,
              createdAt: existing.createdAt,
              node: existing,
              skippedRelatedTo: [],
              vectorIndexed: true,
              status: 'duplicate',
            };
            continue;
          }
          const baseNode = buildDraftNode(record, contentHash, hashValidFrom);
          const draft: Draft = {
            recordIndex: index,
            record,
            baseNode,
            contentHash,
            hashKey: key,
            skippedRelatedTo: [],
            superseded: [],
            skippedSupersedes: [],
          };
          drafts.push(draft);
          pendingByKey.set(key, draft);
        }

        if (drafts.length === 0 && extraSupersedes.length === 0) {
          return results.map((entry) => entry!) as StoredStructuredMemory[];
        }

        // 构造 eventSpecs / projections（单逻辑请求单 batch）
        const eventSpecs: InternalEventSpec[] = [];
        for (const draft of drafts) {
          eventSpecs.push({
            type: 'node_created',
            data: { node: { ...draft.baseNode } },
            namespace: draft.baseNode.namespace,
          });
        }
        interface EdgeDraft {
          draftIndex: number;
          baseEdge: Edge;
        }
        const edgeDrafts: EdgeDraft[] = [];
        for (let draftIndex = 0; draftIndex < drafts.length; draftIndex += 1) {
          const draft = drafts[draftIndex]!;
          const seenTargets = new Set<string>();
          for (const targetId of draft.record.relatedTo ?? []) {
            if (seenTargets.has(targetId)) continue;
            seenTargets.add(targetId);
            const target = await this.mebular.graph.getNode(targetId);
            if (!target || target.deletedAt || isInternalNode(target)) {
              draft.skippedRelatedTo.push(targetId);
              continue;
            }
            const edge: Edge = {
              id: ulid(),
              type: 'edge',
              source: draft.baseNode.id,
              target: targetId,
              relation: EdgeTypes.RELATED_TO,
              createdBy: author,
              signature: '',
              createdAt: now,
              updatedAt: now,
              labels: [],
              validFrom: now,
              validTo: 9999999999999,
              namespace: normalizeNamespace(draft.baseNode.namespace),
            };
            edgeDrafts.push({ draftIndex, baseEdge: edge });
            eventSpecs.push({
              type: 'edge_created',
              data: { edge: { ...edge } },
              namespace: edge.namespace,
            });
          }
        }
        // AB：同一记录的 supersedes 旧 fact 生命周期更新 + supersedes 边并入同一 durable batch。
        const supersedeProjectionEntries: Array<
          { kind: 'node'; base: Node } | { kind: 'edge'; base: Edge }
        > = [];
        // P2：同一 batch 内多个新记录不得共同 supersede 同一旧事实（否则双 supersedes 边/矛盾链）。
        const claimedSupersedes = new Map<string, string>();
        const applySupersedeTargets = async (
          targetIdsRaw: string[],
          replacement: Node,
          opts: NonNullable<StructuredMemoryRecord['supersedeOptions']>,
          sNow: number,
          sValidTo: number,
        ): Promise<{ superseded: string[]; skipped: string[] }> => {
          const superseded: string[] = [];
          const skipped: string[] = [];
          const targetIds = [...new Set(targetIdsRaw)];
          const replacementActive = !replacement.deletedAt
            && !isInternalNode(replacement)
            && replacement.type === 'fact'
            && this.isActiveContentHashNode(replacement, sNow);
          if (!replacementActive) {
            skipped.push(...targetIds);
            return { superseded, skipped };
          }
          for (const id of targetIds) {
            const claimedBy = claimedSupersedes.get(id);
            if (claimedBy !== undefined && claimedBy !== replacement.id) {
              skipped.push(id);
              continue;
            }
            const node = await this.mebular.graph.getNode(id);
            if (!node || node.deletedAt || isInternalNode(node) || node.type !== 'fact') {
              skipped.push(id);
              continue;
            }
            const metadata = (node.metadata ?? {}) as Record<string, unknown>;
            const lifecycleState = metadata.lifecycleState;
            const claimedSameReplacement = claimedBy === replacement.id;
            const alreadyMarked = metadata.supersededBy === replacement.id || claimedSameReplacement;
            if (lifecycleState === 'retired' || lifecycleState === 'merged' || lifecycleState === 'deleted'
              || typeof metadata.retiredAt === 'number') {
              skipped.push(id);
              continue;
            }
            if (lifecycleState === 'superseded') {
              if (!alreadyMarked) { skipped.push(id); continue; }
            } else if (typeof lifecycleState === 'string' && lifecycleState !== 'active') {
              skipped.push(id);
              continue;
            }
            if (typeof metadata.supersededBy === 'string' && !alreadyMarked) {
              skipped.push(id);
              continue;
            }
            const currentValidTo = node.validTo ?? OPEN_VALID_TO;
            const target = Math.min(currentValidTo, sValidTo);
            if (target < (node.validFrom ?? 0)) {
              skipped.push(id);
              continue;
            }
            claimedSupersedes.set(id, replacement.id);
            if (!alreadyMarked) {
              const patch: Record<string, unknown> = {
                lifecycleState: 'superseded',
                supersededBy: replacement.id,
                supersededAt: typeof metadata.supersededAt === 'number' ? metadata.supersededAt : sNow,
                previousValidTo: currentValidTo,
                ...(opts.reason !== undefined ? { supersededReason: opts.reason } : {}),
                ...(opts.actor !== undefined ? { supersededByActor: opts.actor } : {}),
              };
              const updatedBase: Node = {
                ...node,
                validTo: target,
                metadata: { ...(node.metadata ?? {}), ...patch },
                updatedAt: now,
                updatedBy: author,
                createdAt: node.createdAt,
                validFrom: node.validFrom,
                tags: node.tags,
              };
              delete updatedBase.clocks;
              delete updatedBase.vectorClock;
              eventSpecs.push({
                type: 'node_updated',
                data: { nodeId: id, newVersion: { ...updatedBase } },
                namespace: updatedBase.namespace,
              });
              supersedeProjectionEntries.push({ kind: 'node', base: updatedBase });
            }
            const existingEdge = claimedSameReplacement
              ? [{}]
              : await this.mebular.graph.listEdges({
                source: replacement.id,
                target: id,
                relation: EdgeTypes.SUPERSEDES,
                limit: 1,
              });
            if (existingEdge.length === 0) {
              const edge: Edge = {
                id: ulid(),
                type: 'edge',
                source: replacement.id,
                target: id,
                relation: EdgeTypes.SUPERSEDES,
                createdBy: author,
                signature: '',
                createdAt: now,
                updatedAt: now,
                labels: [],
                validFrom: now,
                validTo: 9999999999999,
                namespace: normalizeNamespace(replacement.namespace),
              };
              eventSpecs.push({
                type: 'edge_created',
                data: { edge: { ...edge } },
                namespace: edge.namespace,
              });
              supersedeProjectionEntries.push({ kind: 'edge', base: edge });
            }
            superseded.push(id);
          }
          return { superseded, skipped };
        };
        for (const draft of drafts) {
          const targetIds = [...new Set(draft.record.supersedes ?? [])];
          if (targetIds.length === 0) continue;
          const opts = draft.record.supersedeOptions ?? {};
          const sNow = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : now;
          const sValidTo = typeof opts.validTo === 'number' && Number.isFinite(opts.validTo)
            ? opts.validTo
            : (typeof draft.baseNode.validFrom === 'number' ? draft.baseNode.validFrom : now);
          const applied = await applySupersedeTargets(targetIds, draft.baseNode, opts, sNow, sValidTo);
          draft.superseded.push(...applied.superseded);
          draft.skippedSupersedes.push(...applied.skipped);
        }
        const extraSupersedeResults: SupersedeRecordsResult[] = [];
        for (const group of extraSupersedes) {
          const ids = Array.isArray(group.ids) ? group.ids : [];
          const uniqueIds = [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0))];
          const opts = group.supersedeOptions ?? {};
          const sNow = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : now;
          const replacement = await this.mebular.graph.getNode(group.supersededBy);
          if (!replacement) {
            extraSupersedeResults.push({ superseded: [], skipped: uniqueIds });
            continue;
          }
          const sValidTo = typeof opts.validTo === 'number' && Number.isFinite(opts.validTo)
            ? opts.validTo
            : (typeof replacement.validFrom === 'number' ? replacement.validFrom : now);
          const applied = await applySupersedeTargets(uniqueIds, replacement, opts, sNow, sValidTo);
          extraSupersedeResults.push(applied);
        }
        if (drafts.length === 0 && eventSpecs.length === 0) {
          for (let groupIndex = 0; groupIndex < extraSupersedes.length; groupIndex += 1) {
            extraSupersedes[groupIndex]!.onResolved?.(extraSupersedeResults[groupIndex]!);
          }
          return results.map((entry) => entry!) as StoredStructuredMemory[];
        }
        let projectedNodes: Node[] = [];
        let projectedEdges: Edge[] = [];
        let projectedSupersedeNodes: Node[] = [];
        let projectedSupersedeEdges: Edge[] = [];
        const result = await storage.commitDurableBatch({
          eventSpecs,
          author: eventLog.getDeviceId(),
          materializer: eventLog.getMaterializer(),
          operation: 'memory_write_records',
          prepareProjections: ({ localEvents }) => {
            projectedNodes = drafts.map((draft, index) => ({
              ...draft.baseNode,
              clocks: { ...localEvents[index]!.vectorClock },
              vectorClock: { ...localEvents[index]!.vectorClock },
            }));
            const edgeOffset = drafts.length;
            projectedEdges = edgeDrafts.map((edgeDraft, index) => {
              const event = localEvents[edgeOffset + index]!;
              return {
                ...edgeDraft.baseEdge,
                clocks: { ...event.vectorClock },
                vectorClock: { ...event.vectorClock },
              };
            });
            // P1：supersede node_updated/edge_created 在 eventSpecs 中按 target 交错 push；
            // 投影必须逐事件按实际 push 顺序取 localEvents[i].vectorClock，不能按分组偏移。
            const supersedeOffset = edgeOffset + edgeDrafts.length;
            projectedSupersedeNodes = [];
            projectedSupersedeEdges = [];
            for (let entryIndex = 0; entryIndex < supersedeProjectionEntries.length; entryIndex += 1) {
              const entry = supersedeProjectionEntries[entryIndex]!;
              const event = localEvents[supersedeOffset + entryIndex]!;
              if (entry.kind === 'node') {
                const base = entry.base as Node;
                projectedSupersedeNodes.push({
                  ...base,
                  clocks: { ...event.vectorClock },
                  vectorClock: { ...event.vectorClock },
                });
              } else {
                const base = entry.base as Edge;
                projectedSupersedeEdges.push({
                  ...base,
                  clocks: { ...event.vectorClock },
                  vectorClock: { ...event.vectorClock },
                });
              }
            }
            return {
              puts: [...projectedNodes, ...projectedSupersedeNodes],
              edgePuts: [...projectedEdges, ...projectedSupersedeEdges],
            };
          },
        }, permit);
        if (projectedNodes.length !== drafts.length) {
          throw new ValidationError('writeRecords 投影结果缺失');
        }
        for (let groupIndex = 0; groupIndex < extraSupersedes.length; groupIndex += 1) {
          extraSupersedes[groupIndex]!.onResolved?.(extraSupersedeResults[groupIndex]!);
        }
        const draftById = new Map<string, { index: number; draft: Draft }>();
        drafts.forEach((draft, index) => draftById.set(draft.baseNode.id, { index, draft }));
        for (let draftIndex = 0; draftIndex < drafts.length; draftIndex += 1) {
          const draft = drafts[draftIndex]!;
          const node = projectedNodes[draftIndex]!;
          const skippedRelatedTo = [...draft.skippedRelatedTo];
          const vectorIndexed = await this.memory.indexNode(node.id, {
            tolerateFailure: options.tolerateVectorIndexFailure === true,
          });
          hashIndex.set(draft.hashKey, node);
          const committedEpoch = typeof result.storageWriteEpoch === 'number'
            ? result.storageWriteEpoch
            : await storage.getCommittedWriteEpoch();
          const draftNs = normalizeNamespace(draft.baseNode.namespace);
          // 仅当 commit 前该 namespace 的缓存已按当前 durable epoch 有效时才增量维护；
          // 冷/失效/构建失败状态留待下一次写从 durable fresh 重建，绝不安装残缺缓存。
          if (cacheEpochBeforeCommit.get(draftNs) === true) {
            this.rememberContentHashNode(draftNs, draft.hashKey, node, committedEpoch);
          }
          results[draft.recordIndex] = {
            id: node.id,
            type: node.type,
            kind: draft.record.kind,
            createdAt: node.createdAt,
            node,
            skippedRelatedTo,
            vectorIndexed,
            status: 'created',
            superseded: [...draft.superseded],
            supersededSkipped: [...draft.skippedSupersedes],
          };
        }
        // 同批 duplicate 指向已创建的 draft：回填其最终节点（含 event clock）
        for (let index = 0; index < records.length; index += 1) {
          const entry = results[index];
          if (!entry) continue;
          if (entry.status === 'duplicate') {
            const created = draftById.get(entry.id);
            if (created) {
              const node = projectedNodes[created.index]!;
              results[index] = {
                ...entry,
                node,
                createdAt: node.createdAt,
                type: node.type,
              };
            }
          }
        }
        void result;
        return results.map((entry) => entry!) as StoredStructuredMemory[];
      });
    });
  }

  /** namespace 级写锁尾（只串行同 namespace 的服务内写入，不跨进程/设备）。 */
  private readonly writeLockTails = new Map<string, Promise<void>>();

  /**
   * 进程内 contentHash 索引缓存：per-namespace Map，单 MemoryService 实例共享。
   *
   * - 首次访问某 namespace 时扫描一次图，之后由写路径增量维护；
   * - generation/epoch 保证 build 期间发生 invalidate（sync/update/delete/
   *   lifecycle）时不会把旧快照安装进缓存，下一次写会重新扫描；
   * - 同一 namespace 的 build 有 in-flight 互斥，不同 namespace 可并行且
   *   各自独立，A/B 并发首次写不会互相覆盖；
   * - namespace 数与单 namespace entries 均有上限，超限淘汰/清空；
   * - 命中仍回读节点复核 active/删除/contentHash，避免旧缓存错误 NOOP。
   *
   * 单写者边界：外部绕过 MemoryService 的直接图写不会主动通知缓存；仅靠
   * 命中回读兜底，不承诺多写者强一致。
   */
  private readonly contentHashIndexCaches = new Map<string, Map<string, Node>>();
  private readonly contentHashIndexBuilds = new Map<string, Promise<Map<string, Node>>>();
  private readonly contentHashIndexBuiltEpochs = new Map<string, number>();
  /** 全局 epoch：任何 invalidate 都会递增；build 捕获旧 epoch 时不安装缓存。 */
  private contentHashIndexEpoch = 0;

  private invalidateContentHashIndex(namespaces?: string[]): void {
    this.contentHashIndexEpoch += 1;
    if (namespaces === undefined) {
      this.contentHashIndexCaches.clear();
      this.contentHashIndexBuilds.clear();
      this.contentHashIndexBuiltEpochs.clear();
      return;
    }
    for (const namespace of namespaces) {
      const key = normalizeNamespace(namespace);
      this.contentHashIndexCaches.delete(key);
      this.contentHashIndexBuilds.delete(key);
      this.contentHashIndexBuiltEpochs.delete(key);
    }
  }

  /**
   * 依次获取多个 namespace 的写锁（内部归一化/排序/去重，避免死锁）；返回时按逆序释放。
   *
   * 单写者边界：锁只在当前 MemoryService 实例内串行同一 namespace 的
   * `writeRecords/updateRecord/supersede/retire/delete`。跨进程并发仍由
   * GraphStore 事件与同步规则收敛；`updateNodeValidity` 的 tombstone/CAS
   * 检查只作为第二道保护，不承诺分布式锁。
   */
  private async withWriteLocks<T>(namespaces: string[], fn: () => Promise<T>): Promise<T> {
    const keys = [...new Set(namespaces.map((namespace) => normalizeNamespace(namespace)))].sort();
    const releases: Array<() => void> = [];
    try {
      for (const namespace of keys) {
        releases.push(await this.acquireWriteLock(namespace));
      }
      return await fn();
    } finally {
      for (const release of releases.reverse()) release();
    }
  }

  private acquireWriteLock(namespace: string): Promise<() => void> {
    const previous = this.writeLockTails.get(namespace) ?? Promise.resolve();
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const tail = previous.then(() => gate);
    this.writeLockTails.set(namespace, tail);
    return previous.then(() => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        releaseGate();
        if (this.writeLockTails.get(namespace) === tail) {
          this.writeLockTails.delete(namespace);
        }
      };
    });
  }

  /**
   * 锁内获取 contentHash 去重索引。
   *
   * 单 namespace 直接返回该 namespace 的缓存 Map（写路径增量维护）；多 namespace
   * 返回合并视图（写入缓存的维护仍由 rememberContentHashNode 负责）。旧记录没有
   * metadata.contentHash 时不回填、不参与去重（M4 边界）。
   */
  private async buildContentHashIndex(namespaces: string[], epoch?: number): Promise<Map<string, Node>> {
    const keys = [...new Set(namespaces.map((namespace) => normalizeNamespace(namespace)))].sort();
    if (keys.length === 0) return new Map();
    const currentEpoch = epoch ?? await this.mebular.storage.getCommittedWriteEpoch();
    const maps = await Promise.all(keys.map((namespace) => this.getNamespaceContentHashIndex(namespace, currentEpoch)));
    if (keys.length === 1) return maps[0]!;
    const merged = new Map<string, Node>();
    for (const map of maps) {
      for (const [key, node] of map) merged.set(key, node);
    }
    return merged;
  }

  private async getNamespaceContentHashIndex(namespace: string, currentEpoch: number): Promise<Map<string, Node>> {
    const cached = this.contentHashIndexCaches.get(namespace);
    if (cached && this.contentHashIndexBuiltEpochs.get(namespace) === currentEpoch) {
      this.contentHashIndexCaches.delete(namespace);
      this.contentHashIndexCaches.set(namespace, cached);
      return cached;
    }
    if (cached) {
      this.contentHashIndexCaches.delete(namespace);
      this.contentHashIndexBuiltEpochs.delete(namespace);
    }
    const inflight = this.contentHashIndexBuilds.get(namespace);
    if (inflight) {
      const map = await inflight;
      if (this.contentHashIndexBuiltEpochs.get(namespace) === currentEpoch) return map;
    }
    const build = this.buildNamespaceContentHashIndex(namespace, currentEpoch);
    this.contentHashIndexBuilds.set(namespace, build);
    void build.then(
      () => {
        if (this.contentHashIndexBuilds.get(namespace) === build) {
          this.contentHashIndexBuilds.delete(namespace);
        }
      },
      () => {
        if (this.contentHashIndexBuilds.get(namespace) === build) {
          this.contentHashIndexBuilds.delete(namespace);
        }
      },
    );
    return build;
  }

  private async buildNamespaceContentHashIndex(namespace: string, expectedEpoch: number): Promise<Map<string, Node>> {
    // epoch 在扫描前后一致才允许安装；invalidate/durable epoch 交错时重扫（有限次），
    // 仍不稳定则返回不安装的临时视图，保证下一写重新扫描。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const generation = this.contentHashIndexEpoch;
      const view = await this.mebular.storage.beginConsistentRead();
      try {
        const meta = await view.getStorageMeta();
        const metaEpoch = typeof meta.storageWriteEpoch === 'number' ? meta.storageWriteEpoch : 0;
        if (metaEpoch !== view.frozenEpoch) {
          await view.end().catch(() => undefined);
          continue;
        }
        const nodes = await view.listNodes({ namespace });
        const end = await view.end();
        if (!end.consistent || end.epoch !== view.frozenEpoch) continue;
        if (generation !== this.contentHashIndexEpoch) continue;
        const now = Date.now();
        const index = new Map<string, Node>();
        for (const node of nodes) {
          if (!this.isActiveContentHashNode(node, now)) continue;
          const metadata = (node.metadata ?? {}) as Record<string, unknown>;
          const contentHash = metadata.contentHash;
          if (typeof contentHash !== 'string' || contentHash.length === 0) continue;
          index.set(contentHashIndexKey(namespace, contentHash), node);
        }
        if (index.size > MAX_CONTENT_HASH_CACHE_ENTRIES_PER_NAMESPACE) {
          this.contentHashIndexCaches.delete(namespace);
          this.contentHashIndexBuiltEpochs.delete(namespace);
          return index;
        }
        this.contentHashIndexCaches.set(namespace, index);
        this.contentHashIndexBuiltEpochs.set(namespace, view.frozenEpoch);
        this.evictContentHashNamespaces();
        return index;
      } catch (error) {
        try { await view.end(); } catch { /* ignore */ }
        throw error;
      }
    }
    // 回退路径不得使用未校验快照：必须再次校验 metaEpoch/end consistent/epoch，否则 fail-closed。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const snapshot = await this.mebular.storage.beginConsistentRead();
      try {
        const meta = await snapshot.getStorageMeta();
        const metaEpoch = typeof meta.storageWriteEpoch === 'number' ? meta.storageWriteEpoch : 0;
        if (metaEpoch !== snapshot.frozenEpoch) {
          await snapshot.end().catch(() => undefined);
          continue;
        }
        const nodes = await snapshot.listNodes({ namespace });
        const end = await snapshot.end();
        if (!end.consistent || end.epoch !== snapshot.frozenEpoch) continue;
        const now = Date.now();
        const fallback = new Map<string, Node>();
        for (const node of nodes) {
          if (!this.isActiveContentHashNode(node, now)) continue;
          const metadata = (node.metadata ?? {}) as Record<string, unknown>;
          const contentHash = metadata.contentHash;
          if (typeof contentHash !== 'string' || contentHash.length === 0) continue;
          fallback.set(contentHashIndexKey(namespace, contentHash), node);
        }
        void expectedEpoch;
        return fallback;
      } catch (error) {
        try { await snapshot.end(); } catch { /* ignore */ }
        throw error;
      }
    }
    throw new DurableBatchError('idempotency_authority_unavailable', 'contentHash 索引重建期间 storage 持续变化', {
      namespace,
      attempts: 3,
    }, true);
  }

  private evictContentHashNamespaces(): void {
    while (this.contentHashIndexCaches.size > MAX_CONTENT_HASH_CACHE_NAMESPACES) {
      const oldest = this.contentHashIndexCaches.keys().next().value;
      if (oldest === undefined) return;
      this.contentHashIndexCaches.delete(oldest);
      this.contentHashIndexBuiltEpochs.delete(oldest);
    }
  }

  private rememberContentHashNode(namespace: string, key: string, node: Node, epoch?: number): void {
    let cached = this.contentHashIndexCaches.get(namespace);
    if (!cached) {
      cached = new Map();
      this.contentHashIndexCaches.set(namespace, cached);
    }
    cached.set(key, node);
    if (typeof epoch === 'number') this.contentHashIndexBuiltEpochs.set(namespace, epoch);
    if (cached.size > MAX_CONTENT_HASH_CACHE_ENTRIES_PER_NAMESPACE) {
      this.contentHashIndexCaches.delete(namespace);
      this.contentHashIndexBuilds.delete(namespace);
      this.contentHashIndexBuiltEpochs.delete(namespace);
    }
  }

  private forgetContentHashNode(namespace: string, key: string): void {
    this.contentHashIndexCaches.get(namespace)?.delete(key);
  }

  /** contentHash 索引可复用判定（含 base 形状 lifecycle metadata 兼容）。 */
  private isActiveContentHashNode(node: Node | null | undefined, now: number): boolean {
    if (!node || node.deletedAt || isInternalNode(node) || isReservedNamespaceNode(node)) return false;
    const metadata = (node.metadata ?? {}) as Record<string, unknown>;
    const lifecycleState = metadata.lifecycleState;
    if (typeof lifecycleState === 'string' && lifecycleState !== 'active') return false;
    if (hasLegacyLifecycleTransition(metadata)) return false;
    if (node.type === 'fact') {
      const validTo = typeof node.validTo === 'number' ? node.validTo : OPEN_VALID_TO;
      if (validTo <= now) return false;
    }
    return true;
  }

  /**
   * 缓存命中后回读复核；任何 lifecycle/删除/内容 hash 变化都当作 miss，
   * 并清掉旧 key（含 per-namespace 缓存），避免跨请求缓存覆盖审计链。
   */
  private async resolveContentHashHit(
    index: Map<string, Node>,
    namespace: string,
    key: string,
    contentHash: string,
    now: number,
  ): Promise<Node | null> {
    const cached = index.get(key);
    if (!cached) return null;
    const current = await this.mebular.graph.getNode(cached.id);
    if (!current
      || !this.isActiveContentHashNode(current, now)
      || (current.metadata as Record<string, unknown> | undefined)?.contentHash !== contentHash) {
      index.delete(key);
      this.forgetContentHashNode(namespace, key);
      return null;
    }
    index.set(key, current);
    this.rememberContentHashNode(namespace, key, current);
    return current;
  }

  /**
   * @internal capability `/write` 的 canonical entity 写前解析；不是公共 memory_write 行为。
   *
   * eligible 集合固定为单一 namespace 内未删除、非内部、未归档的 entity。每个 incoming
   * key 都独立求实体集合，再取 ID 并集；任一 key 多命中或并集多 ID 都是 ambiguous。
   * 本方法只读，不做 filter literal 折叠、创建、MERGE、事件、边或索引写入。
   *
   * 单条调用保留此入口；批量 capability 写入使用 `createCanonicalEntityWriteIndex` 复用一次快照。
   */
  async resolveCanonicalEntityForWrite(
    input: CanonicalEntityLookup,
  ): Promise<CanonicalEntityResolution> {
    const keys = normalizeCanonicalKeys(input.keys);
    if (keys.length === 0) return { status: 'none' };

    try {
      const entities = await this.memory.listByType('entity', { namespace: input.namespace });
      const entitiesByKey = new Map<string, Map<string, Node>>();
      for (const entity of entities) {
        if (isLifecycleInactive(entity)) continue;
        for (const key of entityAliasKeys(entity)) {
          let matches = entitiesByKey.get(key);
          if (!matches) {
            matches = new Map<string, Node>();
            entitiesByKey.set(key, matches);
          }
          matches.set(entity.id, entity);
        }
      }
      return resolveCanonicalKeys(entitiesByKey, keys);
    } catch {
      return { status: 'unavailable' };
    }
  }

  /**
   * @internal capability `/write` 单 domain 批量 canonical entity 索引。
   *
   * 每次调用创建一个请求级索引：首次 `load`/`resolve` 才读取该 namespace 的 eligible
   * entity 快照，之后批量 item 共享同一份 key 映射；create 后由调用方 `add`。
   */
  createCanonicalEntityWriteIndex(namespace: string): CanonicalEntityWriteIndex {
    return new CanonicalEntityWriteIndexImpl(
      namespace,
      async (domain) => (await this.memory.listByType('entity', { namespace: domain }))
        .filter((entity) => !isLifecycleInactive(entity)),
    );
  }

  /** 结构化抽取结果落图（provider 薄壳的使用路径；复用 writeRecords） */
  async storeExtraction(result: ExtractionResult, options: { permit: WritePermit }): Promise<StoredMemory[]> {
    const records: StructuredMemoryRecord[] = [];
    for (const fact of result.facts) {
      records.push({
        kind: 'fact',
        content: {
          subject: fact.subject,
          predicate: fact.predicate,
          object: fact.object,
          ...(fact.confidence !== undefined ? { confidence: fact.confidence } : {}),
          ...(fact.source !== undefined ? { source: fact.source } : {}),
        },
        ...(fact.validFrom !== undefined ? { validFrom: fact.validFrom } : {}),
        ...(fact.validTo !== undefined ? { validTo: fact.validTo } : {}),
        ...(fact.tags !== undefined ? { tags: fact.tags } : {}),
        ...(fact.labels !== undefined ? { labels: fact.labels } : {}),
        ...(fact.namespace !== undefined ? { namespace: fact.namespace } : {}),
      });
    }
    for (const episode of result.episodes) {
      records.push({
        kind: 'episode',
        content: {
          episodeType: episode.episodeType,
          content: episode.content,
          ...(episode.title !== undefined ? { title: episode.title } : {}),
          ...(episode.contentHash !== undefined ? { contentHash: episode.contentHash } : {}),
          ...(episode.startTime !== undefined ? { startTime: episode.startTime } : {}),
          ...(episode.endTime !== undefined ? { endTime: episode.endTime } : {}),
          ...(episode.context !== undefined ? { context: episode.context } : {}),
        },
        ...(episode.validFrom !== undefined ? { validFrom: episode.validFrom } : {}),
        ...(episode.validTo !== undefined ? { validTo: episode.validTo } : {}),
        ...(episode.tags !== undefined ? { tags: episode.tags } : {}),
        ...(episode.labels !== undefined ? { labels: episode.labels } : {}),
        ...(episode.namespace !== undefined ? { namespace: episode.namespace } : {}),
      });
    }
    for (const skill of result.skills) {
      records.push({
        kind: 'skill',
        content: {
          name: skill.name,
          description: skill.description,
          category: skill.category,
          ...(skill.steps !== undefined ? { steps: skill.steps } : {}),
          ...(skill.commands !== undefined ? { commands: skill.commands } : {}),
          ...(skill.toolReferences !== undefined ? { toolReferences: skill.toolReferences } : {}),
          ...(skill.prerequisites !== undefined ? { prerequisites: skill.prerequisites } : {}),
          ...(skill.relatedEntities !== undefined ? { relatedEntities: skill.relatedEntities } : {}),
        },
        ...(skill.validFrom !== undefined ? { validFrom: skill.validFrom } : {}),
        ...(skill.validTo !== undefined ? { validTo: skill.validTo } : {}),
        ...(skill.tags !== undefined ? { tags: skill.tags } : {}),
        ...(skill.labels !== undefined ? { labels: skill.labels } : {}),
        ...(skill.namespace !== undefined ? { namespace: skill.namespace } : {}),
      });
    }
    for (const preference of result.preferences) {
      records.push({
        kind: 'preference',
        content: {
          subject: preference.entity,
          predicate: preference.preferenceType,
          object: preference.value,
          ...(preference.confidence !== undefined ? { confidence: preference.confidence } : {}),
          ...(preference.source !== undefined ? { source: preference.source } : {}),
        },
      });
    }
    for (const observation of result.observations) {
      records.push({
        kind: 'observation',
        content: { content: observation.content },
        ...(observation.tags !== undefined ? { tags: observation.tags } : {}),
      });
    }
    // 显式 WritePermit 契约：无 permit fail-closed（不隐式开启写锁）。
    this.mebular.storage.getCoordinator().assertWriteLocked(options?.permit as WritePermit);
    const storedList = await this.writeRecords(records, { permit: options?.permit as WritePermit });
    return storedList.map((stored) => ({
      id: stored.id,
      type: stored.kind,
      createdAt: stored.createdAt,
    }));
  }

  // ---------- 检索 ----------

  async query(query: MemoryQuery & LifecycleOptions & ReadScopeOptions): Promise<RetrievalResult> {
    const startedAt = Date.now();
    const candidateTypes = expandMemoryTypes(query.types);
    const includeArchived = query.includeArchived === true;
    const includeHistory = query.includeHistory === true;
    const asOf = resolveAsOf(query.asOf);
    const namespace = query.domains ?? query.filters?.namespace;
    const entityFilterKeys = await this.resolveEntityFilterKeys(query.filters?.entity, {
      includeArchived,
      ...(namespace !== undefined ? { namespace } : {}),
    });

    let totalMatchesHint: number | null = null;
    let graphTruncated = false;
    let nodes: Array<{ node: Node; relevance?: number; provenance?: RetrievalProvenance }>;

    if (query.query) {
      const requestedOffset = query.offset ?? 0;
      const hasLimit = query.limit !== undefined;
      const requested = query.limit ?? 0;
      // 有 limit 时候选窗口覆盖 offset+limit；省略 limit 表示返回 offset 后全部匹配。
      const windowSize = hasLimit
        ? Math.max(requested + requestedOffset, requested * 4)
        : Number.POSITIVE_INFINITY;
      // 图扩展种子固定从更大的直接命中窗口里取，避免分页改变扩展顺序。
      const seedWindowSize = Math.max(windowSize, 200);
      const accept = (node: Node): boolean => (
        matchesMemoryTypes(node, query.types)
        && matchesNamespace(node.namespace, namespace)
        && this.passFilters(node, query, entityFilterKeys)
        && !node.deletedAt
        && !isInternalNode(node)
        && !isReservedNamespaceNode(node)
        && (includeArchived || !isArchived(node))
        // 修正/retire 后旧记录保留为历史证据，但默认不再作为“当前事实”召回；
        // fact/preference 的 asOf 只回卷 valid time，非 fact 不回卷 lifecycle。
        && isReadableAtRecall(node, includeHistory, asOf)
      );

      const provenance = new Map<string, RetrievalProvenance>();
      const addProvenance = (
        node: Node,
        source: RetrievalProvenance['sources'][number],
        reason: string,
      ): void => {
        const existing = provenance.get(node.id);
        if (!existing) {
          provenance.set(node.id, {
            sources: [source],
            reasons: [reason],
            ...(source === 'graph' ? { expanded: true } : {}),
          });
          return;
        }
        if (!existing.sources.includes(source)) existing.sources.push(source);
        if (!existing.reasons.includes(reason)) existing.reasons.push(reason);
        if (source === 'graph') existing.expanded = true;
      };

      // 词法与向量是独立的读路径信号：任一失败都只降级该信号，不向上抛错。
      let lexicalHits: LexicalHit[] = [];
      let lexicalIds: string[] = [];
      let lexicalTotal = 0;
      try {
        const lexical = await this.memory.searchScoredWithTotal(query.query, {
          types: candidateTypes,
          namespace,
          includeArchived,
          ...(query.filters?.tags !== undefined ? { tags: query.filters.tags } : {}),
          ...(query.filters?.createdAfter !== undefined ? { createdAfter: query.filters.createdAfter } : {}),
          ...(query.filters?.createdBefore !== undefined ? { createdBefore: query.filters.createdBefore } : {}),
        }, { limit: seedWindowSize, accept });
        lexicalHits = lexical.hits;
        lexicalIds = lexical.matchedIds;
        lexicalTotal = lexical.totalMatches;
      } catch {
        lexicalHits = [];
      }

      let vectorHits: Array<{ node: Node; score: number }> = [];
      let vectorIds: string[] = [];
      let vectorTotal = 0;
      if (this.memory.hasVectorIndex()) {
        try {
          const vector = await this.memory.vectorQueryWithTotal(query.query, seedWindowSize, {
            includeArchived,
            // type/ACL/entity/minConfidence/current-valid 全部在候选预算前生效。
            filter: accept,
          });
          vectorHits = vector.hits;
          vectorIds = vector.matchedIds;
          vectorTotal = vector.totalMatches;
        } catch {
          vectorHits = [];
        }
      }

      for (const hit of lexicalHits) {
        addProvenance(
          hit.node,
          'lexical',
          hit.exactMatched
            ? `lexical:exact score=${hit.score} coverage=${hit.coverage}`
            : `lexical:score=${hit.score} coverage=${hit.coverage}`,
        );
      }
      for (const hit of vectorHits) {
        addProvenance(hit.node, 'vector', `vector:similarity=${hit.score.toFixed(6)}`);
      }

      // 图扩展：种子只取固定窗口内的直接命中，沿实体白名单边扩一跳；任何失败都降级为空。
      // 默认 post-fusion 下 graph 不进入 base RRF，只在 base 之后追加 graph-only。
      let graphHits: GraphExpandedHit[] = [];
      if (this.graphFusion !== 'off') {
        try {
          // 种子窗口与分页 limit/offset 解耦：翻页不能改变 graph 候选或 total。
          const lexicalSeedHits = lexicalHits.slice(0, GRAPH_SEED_WINDOW);
          const vectorSeedHits = vectorHits.slice(0, GRAPH_SEED_WINDOW);
          const seeds = [
            ...lexicalSeedHits.map((hit, rank) => ({ node: hit.node, source: 'lexical' as const, rank })),
            ...vectorSeedHits.map((hit, rank) => ({
              node: hit.node,
              source: 'vector' as const,
              rank: lexicalSeedHits.length + rank,
            })),
          ];
          if (seeds.length > 0) {
            const entities = (await this.memory.listByType('entity', {
              includeArchived,
              ...(namespace !== undefined ? { namespace } : {}),
            })).filter((entity) => !isLifecycleInactive(entity));
            const negatedTerms = analyzeQuery(query.query).negatedTerms;
            const graph = await expandGraphCandidates({
              seeds,
              entities,
              graph: this.mebular.graph,
              accept,
              negatedTerms,
              ...(namespace !== undefined ? { namespace } : {}),
            });
            // 审计要求：图候选进入排序前再次执行完整 accept（type/namespace/filters/
            // entity/minConfidence/deleted/internal/archived/lifecycle/asOf），并保持否定词。
            // 图模块内部已做同样的过滤，这里是防御性二次校验，不得放宽任何条件。
            graphHits = graph.hits.filter((hit) => (
              accept(hit.node) && !nodeContainsNegatedTerm(hit.node, negatedTerms)
            ));
            graphTruncated = graph.truncated;
          }
        } catch {
          graphHits = [];
        }
      }
      for (const hit of graphHits) {
        for (const reason of hit.reasons) addProvenance(hit.node, 'graph', reason);
      }

      // 只把实际进入 base 候选窗口的 hits 当作 base；matchedIds 包含窗口外的
      // 全部匹配，若拿它排除 graph-only，会丢掉“图扩展到但未进 base top-window”的候选。
      const baseIds = new Set([
        ...lexicalHits.map((hit) => hit.node.id),
        ...vectorHits.map((hit) => hit.node.id),
      ]);
      const graphOnlyHits = graphHits.filter((hit) => !baseIds.has(hit.node.id));
      const unionTotal = new Set([
        ...lexicalIds,
        ...vectorIds,
        ...graphHits.map((hit) => hit.node.id),
      ]).size;
      totalMatchesHint = Math.max(unionTotal, lexicalTotal, vectorTotal);

      const lists: Array<{ name: string; items: Array<{ node: Node }> }> = [];
      if (lexicalHits.length > 0) lists.push({ name: 'lexical', items: lexicalHits });
      if (vectorHits.length > 0) lists.push({ name: 'vector', items: vectorHits });
      // A5a 回归：只有 rrf 模式复现历史 equal-RRF；默认 post-fusion 不把 graph 当 rank list。
      if (this.graphFusion === 'rrf' && graphHits.length > 0) {
        lists.push({ name: 'graph', items: graphHits });
      }

      let baseNodes: typeof nodes;
      if (lists.length > 1) {
        // 多路命中：RRF 只使用排名，避免 BM25 与 cosine 量纲不可比。
        const fused = rrfFuse(
          lists,
          (entry) => entry.node.id,
          { limit: Math.max(windowSize, 200) },
        );
        const best = fused[0]?.score ?? 1;
        // 同分时直接命中优先于纯图扩展（expanded 只是补充证据，不应压过直接命中）。
        const decorated = fused.map((entry) => {
          const entryProvenance = provenance.get(entry.item.node.id);
          // RRF 分数与单路 lexical relevance 语义不同，必须显式标记，
          // 避免下游把融合分误当成本次新增的 lexical-only 归一化分。
          if (entryProvenance) entryProvenance.relevanceKind = 'rrf';
          return { entry, provenance: entryProvenance };
        });
        const graphOnly = (entry: typeof decorated[number]): number => (
          entry.provenance?.sources.length === 1 && entry.provenance.sources[0] === 'graph' ? 1 : 0
        );
        decorated.sort((left, right) => (
          right.entry.score - left.entry.score
          || graphOnly(left) - graphOnly(right)
          || left.entry.rank - right.entry.rank
          || left.entry.item.node.id.localeCompare(right.entry.item.node.id)
        ));
        baseNodes = decorated.map((entry) => ({
          node: entry.entry.item.node,
          relevance: Number((entry.entry.score / best).toFixed(4)),
          ...(entry.provenance !== undefined ? { provenance: entry.provenance } : {}),
        }));
      } else if (lexicalHits.length > 0) {
        // lexical-only：把真实 BM25F/exact 分数按“本次词法窗口内最高分”归一化后
        // 写入 relevance（最高 1，其余按比例），不把无界 raw BM25 直接当 0-1，
        // 也不截断到 1。raw score 仍保留在 provenance.reasons，可回算核对。
        const lexicalBest = lexicalHits[0]!.score;
        baseNodes = lexicalHits.map((hit) => {
          const hitProvenance = provenance.get(hit.node.id);
          if (hitProvenance) hitProvenance.relevanceKind = 'lexical';
          return {
            node: hit.node,
            ...(lexicalBest > 0
              ? { relevance: Number((hit.score / lexicalBest).toFixed(4)) }
              : {}),
            ...(hitProvenance !== undefined ? { provenance: hitProvenance } : {}),
          };
        });
      } else if (vectorHits.length > 0) {
        baseNodes = vectorHits.map(({ node, score }) => {
          const nodeProvenance = provenance.get(node.id);
          if (nodeProvenance) nodeProvenance.relevanceKind = 'vector';
          return {
            node,
            relevance: score,
            ...(nodeProvenance !== undefined ? { provenance: nodeProvenance } : {}),
          };
        });
      } else {
        // 两路都没有可用结果（含单路失败）：失败开放为诚实空结果，不阻塞调用方。
        baseNodes = [];
      }

      if (this.graphFusion === 'post-fusion') {
        // A5b：base RRF 完成后只追加真正 graph-only 的候选；不重排、不加权、
        // 不伪造 relevance，因此 graph 不挤占 base top-k，也不改变 base 分数。
        nodes = [
          ...baseNodes,
          ...graphOnlyHits.map((hit) => ({
            node: hit.node,
            ...(provenance.has(hit.node.id) ? { provenance: provenance.get(hit.node.id)! } : {}),
          })),
        ];
      } else {
        nodes = baseNodes;
      }
    } else {
      const collected: Node[] = [];
      for (const type of candidateTypes) {
        collected.push(...(await this.memory.listByType(type, {
          includeDeleted: includeHistory,
          includeArchived,
          ...(namespace !== undefined ? { namespace } : {}),
        })));
      }
      nodes = collected.map((node) => ({ node }));
    }

    const filtered = nodes.filter(({ node }) =>
      !node.deletedAt
      && this.passFilters(node, query, entityFilterKeys)
      && !isInternalNode(node)
      && !isReservedNamespaceNode(node)
      // 防御性收口：即使上游某个通道漏了 archived，最终 filtered 也不得放行。
      && (includeArchived || !isArchived(node))
      && matchesMemoryTypes(node, query.types)
      // 修正/retire 后旧记录保留为历史证据，但默认不再作为“当前事实”召回。
      && isReadableAtRecall(node, includeHistory, asOf));

    const offset = query.offset ?? 0;
    const conflictBundle = await this.requestConflictProjects(
      filtered.map(({ node }) => node),
      query as MemoryQuery & LifecycleOptions & ReadScopeOptions,
    );
    if (conflictBundle) {
      if (conflictBundle.result.state === 'ready') {
        const units = buildConflictUnits(
          filtered.map(({ node }) => node),
          conflictBundle.result,
          {
            offset,
            limit: query.limit !== undefined ? query.limit : filtered.length,
            maxSidesPerGroup: 64,
          },
        );
        const metaById = new Map(filtered.map(({ node, relevance, provenance }) => [
          node.id,
          { relevance, provenance },
        ]));
        const memories = units.records.map((record) => {
          const meta = metaById.get(record.id);
          const memory = toMemory(record, meta?.relevance, meta?.provenance);
          const conflict = (record as ConflictAnnotatedNode).conflict;
          if (conflict) memory.conflict = conflict;
          return memory;
        });
        return {
          memories,
          queryTimeMs: Date.now() - startedAt,
          totalMatches: units.total,
          ...(graphTruncated || units.truncated ? { truncated: true } : {}),
          conflictProjection: 'ready',
          conflicts: units.groups,
          warnings: units.warnings,
          complete: true,
          offset: units.offset,
          hasMore: units.hasMore,
        };
      }
      const projection = conflictBundle.result.state === 'stale' ? 'stale' : 'unavailable';
      const limited = query.limit !== undefined
        ? filtered.slice(offset, offset + query.limit)
        : filtered.slice(offset);
      const memories = limited.map(({ node, relevance, provenance }) => {
        const memory = toMemory(node, relevance, provenance);
        if (MemoryService.isConflictFactNode(node)) {
          memory.conflictState = 'unknown';
          memory.conflictUnverified = true;
          memory.conflictId = null;
        }
        return memory;
      });
      return {
        memories,
        queryTimeMs: Date.now() - startedAt,
        totalMatches: query.query ? Math.max(filtered.length, totalMatchesHint ?? 0) : filtered.length,
        ...(graphTruncated ? { truncated: true } : {}),
        conflictProjection: projection,
        conflicts: [],
        warnings: [projection === 'stale' ? 'conflict_projection_stale' : 'conflict_projection_unavailable'],
        complete: false,
        offset,
      };
    }
    const totalMatches = query.query
      ? Math.max(filtered.length, totalMatchesHint ?? 0)
      : filtered.length;
    const limited = query.limit !== undefined
      ? filtered.slice(offset, offset + query.limit)
      : filtered.slice(offset);

    return {
      memories: limited.map(({ node, relevance, provenance }) => toMemory(node, relevance, provenance)),
      queryTimeMs: Date.now() - startedAt,
      totalMatches,
      ...(graphTruncated ? { truncated: true } : {}),
    };
  }

  async search(query: SearchQuery & LifecycleOptions & ReadScopeOptions): Promise<SearchResult> {
    const startedAt = Date.now();
    const includeArchived = query.includeArchived === true;
    const includeHistory = query.includeHistory === true;
    const asOf = resolveAsOf(query.asOf);
    const namespace = query.domains ?? query.filters?.namespace;
    const entityFilterKeys = await this.resolveEntityFilterKeys(query.filters?.entity, {
      includeArchived,
      ...(namespace !== undefined ? { namespace } : {}),
    });
    const accept = (node: Node): boolean => (
      matchesMemoryTypes(node, query.types)
      && matchesNamespace(node.namespace, namespace)
      && matchesQueryRecordFilters(node, query.filters, entityFilterKeys)
      && !node.deletedAt
      && !isInternalNode(node)
      && !isReservedNamespaceNode(node)
      && (includeArchived || !isArchived(node))
      && isReadableAtRecall(node, includeHistory, asOf)
    );
    let hits: LexicalHit[] = [];
    try {
      // 与 query 一致：eligibility 在词法候选 limit 前生效，避免过期高分记录挤占窗口。
      const lexical = await this.memory.searchScored(query.query, {
        types: expandMemoryTypes(query.types),
        tags: query.filters?.tags,
        createdAfter: query.filters?.createdAfter,
        createdBefore: query.filters?.createdBefore,
        namespace,
        includeArchived,
      }, { accept });
      hits = lexical;
    } catch {
      // 读路径失败开放：词法信号失败时返回诚实空结果，而不是让 search/recall 整体失败。
      hits = [];
    }
    const direct = hits.filter((hit) => accept(hit.node));
    // 与 query 的 lexical-only 分支同一口径：只对真实词法命中做相对最高分归一化；
    // 图扩展结果不补 relevance。raw score 保留在 provenance.reasons。
    // 归一化基准取“通过 accept 的直接命中窗口”最高分，而不是原始 lexical 窗口：
    // 被 ACL/lifecycle/type 过滤掉的高分记录不能压低可见结果的 relevance。
    const lexicalBest = direct[0]?.score ?? 0;
    const lexicalRelevance = new Map<string, number>();
    if (lexicalBest > 0) {
      for (const hit of direct) {
        lexicalRelevance.set(hit.node.id, Number((hit.score / lexicalBest).toFixed(4)));
      }
    }

    const provenance = new Map<string, RetrievalProvenance>();
    for (const hit of direct) {
      provenance.set(hit.node.id, {
        sources: ['lexical'],
        reasons: [`lexical:search hit score=${hit.score} coverage=${hit.coverage}`],
        relevanceKind: 'lexical',
      });
    }

    // 与 query 相同的图扩展：直接命中 → 派生实体 → 一跳白名单邻居。失败降级为空。
    let expanded: Node[] = [];
    let graphTruncated = false;
    try {
      if (direct.length > 0) {
        const entities = (await this.memory.listByType('entity', {
          includeArchived,
          ...(namespace !== undefined ? { namespace } : {}),
        })).filter((entity) => !isLifecycleInactive(entity));
        const graph = await expandGraphCandidates({
          seeds: direct.map((hit, rank) => ({ node: hit.node, source: 'lexical' as const, rank })),
          entities,
          graph: this.mebular.graph,
          accept,
          negatedTerms: analyzeQuery(query.query).negatedTerms,
          ...(namespace !== undefined ? { namespace } : {}),
        });
        graphTruncated = graph.truncated;
        const graphHits = graph.hits;
        const directIds = new Set(direct.map((hit) => hit.node.id));
        for (const hit of graphHits) {
          if (directIds.has(hit.node.id)) continue;
          const entry = provenance.get(hit.node.id) ?? { sources: [], reasons: [] };
          entry.sources = ['graph'];
          entry.reasons = [...hit.reasons];
          entry.expanded = true;
          provenance.set(hit.node.id, entry);
          expanded.push(hit.node);
        }
      }
    } catch {
      expanded = [];
    }

    const filtered = [...direct.map((hit) => hit.node), ...expanded];
    const conflictBundle = await this.requestConflictProjects(
      filtered,
      query as SearchQuery & LifecycleOptions & ReadScopeOptions,
    );
    let limited: Node[];
    let conflictExtras: Partial<SearchResult> = {};
    if (conflictBundle) {
      if (conflictBundle.result.state === 'ready') {
        const units = buildConflictUnits(filtered, conflictBundle.result, {
          offset: 0,
          limit: query.limit !== undefined ? query.limit : filtered.length,
          maxSidesPerGroup: 64,
        });
        limited = units.records;
        conflictExtras = {
          conflictProjection: 'ready',
          conflicts: units.groups,
          warnings: units.warnings,
          complete: true,
          total: units.total,
          hasMore: units.hasMore,
          ...(units.truncated ? { truncated: true } : {}),
        };
      } else {
        const projection = conflictBundle.result.state === 'stale' ? 'stale' : 'unavailable';
        limited = query.limit !== undefined ? filtered.slice(0, query.limit) : filtered;
        conflictExtras = {
          conflictProjection: projection,
          conflicts: [],
          warnings: [projection === 'stale' ? 'conflict_projection_stale' : 'conflict_projection_unavailable'],
          complete: false,
        };
      }
    } else {
      limited = query.limit !== undefined ? filtered.slice(0, query.limit) : filtered;
    }

    const relations: Relation[] = [];
    if (query.includeRelations) {
      const seenEdges = new Set<string>();
      for (const hit of limited) {
        const traversal = await this.mebular.graph.traverse(hit.id, {
          maxDepth: 1,
          ...(namespace !== undefined ? { namespace } : {}),
        });
        for (const edge of traversal.visitedEdges) {
          if (seenEdges.has(edge.id)) continue;
          const [sourceNode, targetNode] = await Promise.all([
            this.mebular.graph.getNode(edge.source),
            this.mebular.graph.getNode(edge.target),
          ]);
          // 防御性过滤：内部/保留域/归档对象不得经关系端点泄漏给普通 search。
          const visible = (node: Node | null): boolean =>
            node !== null
            && !isInternalNode(node)
            && !isReservedNamespaceNode(node)
            && (includeArchived || !isArchived(node))
            && isReadableAtRecall(node, includeHistory, asOf);
          if (!visible(sourceNode) || !visible(targetNode)) {
            continue;
          }
          seenEdges.add(edge.id);
          relations.push({
            sourceId: edge.source,
            targetId: edge.target,
            edgeType: edge.relation,
            reason: `与命中节点 ${hit.id} 一跳相关`,
          });
        }
      }
    }

    const memories = limited.map((node) => {
      const memory = toMemory(
        node,
        lexicalRelevance.get(node.id),
        provenance.get(node.id),
      );
      const conflict = (node as ConflictAnnotatedNode).conflict;
      if (conflict) memory.conflict = conflict;
      if (conflictBundle && conflictBundle.result.state !== 'ready'
        && MemoryService.isConflictFactNode(node)) {
        memory.conflictState = 'unknown';
        memory.conflictUnverified = true;
        memory.conflictId = null;
      }
      return memory;
    });
    return {
      memories,
      relations,
      queryTimeMs: Date.now() - startedAt,
      ...(graphTruncated ? { truncated: true } : {}),
      ...conflictExtras,
    };
  }

  /**
   * 管理读面统一记录列表（Console /admin/api/memories 与管理排障共用）。
   *
   * 默认只返回用户记忆记录白名单类型（fact/episode/skill/entity/meta；
   * preference/observation 为 fact/episode 的语义 kind），并过滤 deletedAt、
   * isArchived、isInternalNode、保留域（`__*`，含 `__policy__`）与 lifecycle inactive；
   * Fleet 消息（chatter_message 等）和 Runtime 内部对象（detail_record/context_checkpoint 等）
   * 不进入默认记忆列表。
   * 显式 `includeDeleted` / `includeArchived` / `includeInternal` 才放开对应集合；
   * `includeInternal` 是管理诊断面，可查看非白名单内部对象但仍不包含 Fleet 消息。
   * 排序与旧 Console 读面一致（createdAt 倒序），`limit` 在过滤/排序后截断。
   */
  async listRecords(options: MemoryRecordListOptions = {}): Promise<MemoryRecordList> {
    const nodes = await this.allStorageNodes();
    // 管理面默认保留 valid-time 历史（旧 Console 行为），但 lifecycle inactive
    // 必须显式 includeHistory 才返回；默认与公共 query/search 的召回口径一致。
    const includeHistory = options.includeHistory !== false;
    const includeLifecycleHistory = options.includeHistory === true;
    const now = Date.now();
    const filtered = nodes.filter((node) => {
      const reservedNamespace = isReservedNamespaceNode(node);
      const internalLike = isInternalNode(node) || reservedNamespace;
      const allowedType = isUserMemoryRecordNodeType(node.type)
        || (options.includeInternal === true && internalLike);
      if (!allowedType) return false;
      if (!options.includeDeleted && node.deletedAt) return false;
      if (!options.includeArchived && isArchived(node)) return false;
      if (!options.includeInternal && internalLike) return false;
      if (!includeLifecycleHistory && isLifecycleInactive(node)) return false;
      if (!includeHistory && !isCurrentlyValidFact(node, now)) return false;
      if (options.namespace !== undefined && !matchesNamespace(node.namespace, options.namespace)) {
        return false;
      }
      return true;
    });
    filtered.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    const limit = typeof options.limit === 'number' && Number.isFinite(options.limit)
      ? Math.max(0, Math.trunc(options.limit))
      : undefined;
    return {
      total: filtered.length,
      nodes: limit !== undefined ? filtered.slice(0, limit) : filtered,
    };
  }

  // ---------- 画像 / 技能 / 历史 ----------

  async profile(options: LifecycleOptions & ReadScopeOptions = {}): Promise<UserProfile> {
    const includeArchived = options.includeArchived === true;
    const namespace = options.domains;
    const entities = (await this.memory.listByType('entity', {
      includeArchived,
      ...(namespace !== undefined ? { namespace } : {}),
    })).filter((entity) => !isLifecycleInactive(entity));
    const userEntity = entities.find(
      (node) => (node.content as { entityType?: string }).entityType === 'user'
        && (node.content as { name?: string }).name === this.userId,
    );

    const preferenceFacts = (await this.memory.listActiveFacts({
      includeArchived,
      ...(namespace !== undefined ? { namespace } : {}),
    })).filter((fact) => (fact.tags ?? []).includes(PREFERENCE_TAG));

    const conflictBundle = await this.requestConflictProjects(
      preferenceFacts as unknown as Node[],
      options,
    );
    let visibleFacts = preferenceFacts;
    let conflictExtras: Partial<UserProfile> = {};
    if (conflictBundle) {
      if (conflictBundle.result.state === 'ready') {
        const conflicted = new Set(conflictBundle.result.groups.flatMap((group) => group.sideIds));
        visibleFacts = preferenceFacts.filter((fact) => !conflicted.has(fact.id));
        const warnings = new Set<string>();
        for (const group of conflictBundle.result.groups) {
          warnings.add('conflict_unresolved');
          if (group.state === 'terminal') warnings.add('conflict_terminal');
        }
        conflictExtras = {
          conflicts: conflictBundle.result.groups,
          warnings: [...warnings],
          conflictProjection: 'ready',
          complete: true,
        };
      } else {
        const projection = conflictBundle.result.state === 'stale' ? 'stale' : 'unavailable';
        conflictExtras = {
          conflicts: [],
          warnings: [projection === 'stale' ? 'conflict_projection_stale' : 'conflict_projection_unavailable'],
          conflictProjection: projection,
          complete: false,
        };
      }
    }
    const preferences: Preference[] = visibleFacts.map((fact) => ({
      id: fact.id,
      type: fact.content.predicate,
      value: fact.content.object,
      confidence: fact.content.confidence ?? 1,
      validFrom: fact.validFrom ?? fact.createdAt,
      validTo: fact.validTo === 9999999999999 ? undefined : fact.validTo,
      ...(conflictBundle && conflictBundle.result.state !== 'ready'
        ? { conflictState: 'unknown' as const, conflictUnverified: true, conflictId: null }
        : {}),
    }));

    return {
      userId: this.userId,
      preferences,
      properties: (userEntity?.content as { properties?: Record<string, unknown> })?.properties ?? {},
      updatedAt: Date.now(),
      ...conflictExtras,
    };
  }

  async skills(filter?: SkillFilter & LifecycleOptions & ReadScopeOptions & { limit?: number }): Promise<Skill[]> {
    return (await this.skillPage(filter)).skills;
  }

  /**
   * 技能列表 + 过滤后总数（capability /skills 需要 total；公共工具只取 skills）。
   * 域、归档、内部对象、分类/关键词与分页都在这里统一执行。
   */
  async skillPage(
    filter?: SkillFilter & LifecycleOptions & ReadScopeOptions & { limit?: number },
  ): Promise<{ skills: Skill[]; total: number }> {
    const namespace = filter?.domains;
    let nodes = await this.memory.listByType('skill', {
      tags: filter?.tags,
      includeArchived: filter?.includeArchived === true,
      ...(namespace !== undefined ? { namespace } : {}),
    });
    nodes = nodes.filter((node) => !isLifecycleInactive(node));
    if (filter?.category) {
      nodes = nodes.filter((node) => (node.content as { category?: string }).category === filter.category);
    }
    if (filter?.search) {
      const needle = filter.search.toLowerCase();
      nodes = nodes.filter((node) => {
        const content = node.content as { name?: string; description?: string };
        return content.name?.toLowerCase().includes(needle)
          || content.description?.toLowerCase().includes(needle);
      });
    }
    const total = nodes.length;
    const limited = filter?.limit !== undefined ? nodes.slice(0, filter.limit) : nodes;
    return { skills: limited.map((node) => toSpecSkill(node as SkillNode)), total };
  }

  async history(filters: ConversationFilters & LifecycleOptions & ReadScopeOptions): Promise<ConversationHistory> {
    let episodes = (await this.memory.listByType('episode', { includeArchived: filters.includeArchived === true })) as EpisodeNode[];
    episodes = episodes.filter((episode) => episode.content.episodeType === 'conversation');
    if (filters.domains !== undefined) {
      episodes = episodes.filter((episode) => matchesNamespace(episode.namespace, filters.domains));
    }

    if (filters.sessionIds?.length) {
      episodes = episodes.filter((episode) =>
        filters.sessionIds!.includes(episode.content.context ?? ''));
    }
    if (filters.startTime !== undefined) {
      episodes = episodes.filter((episode) =>
        (episode.content.startTime ?? episode.createdAt) >= filters.startTime!);
    }
    if (filters.endTime !== undefined) {
      episodes = episodes.filter((episode) =>
        (episode.content.endTime ?? episode.content.startTime ?? episode.createdAt) <= filters.endTime!);
    }
    if (filters.topic) {
      const needle = filters.topic.toLowerCase();
      episodes = episodes.filter((episode) =>
        episode.content.content.toLowerCase().includes(needle)
        || episode.content.title?.toLowerCase().includes(needle));
    }

    episodes.sort((a, b) => (b.content.startTime ?? b.createdAt) - (a.content.startTime ?? a.createdAt));

    const totalCount = episodes.length;
    const offset = filters.offset ?? 0;
    const limited = filters.limit !== undefined
      ? episodes.slice(offset, offset + filters.limit)
      : episodes.slice(offset);

    return { episodes: limited, totalCount };
  }

  // ---------- 生命周期：删除 / 归档（G-ML-1） ----------

  /**
   * 删除：复用 GraphStore 既有墓碑 API（`deleteNode` → `deletedAt` + `node_deleted` 事件）。
   * 删除后默认不参与任何召回，且**随图事件同步**到各端（D1a：墓碑传播；对端旧快照无法强制回收）。
   *
   * 与写生命周期共享 namespace 写锁：锁内重新读取目标再判定，删除优先于并发
   * supersede/retire/update；已删除项幂等返回，但只有 `newlyDeleted` 参与详情级联。
   */
  async delete(ids: string[], options: { permit: WritePermit }): Promise<DeleteResult> {
    return this.withPermit(options?.permit, (permit) => this.deleteAuthorized(ids, permit));
  }

  private async deleteAuthorized(ids: string[], permit: WritePermit): Promise<DeleteResult> {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) return { deleted: [], notFound: [] };

    const initial = await Promise.all(uniqueIds.map((id) => this.mebular.graph.getNode(id)));
    const namespaces = initial
      .filter((node): node is Node => node !== null)
      .map((node) => normalizeNamespace(node.namespace));

    const committed = await this.withWriteLocks(namespaces, async () => {
      const { guard } = this.resolveDeletionGuard();
      await this.ensureDeletionLedgerReady(guard);
      const T0 = Date.now();
      const parentOperationId = `delop_${randomUUID()}`;
      const deleted: string[] = [];
      const notFound: string[] = [];
      const internal: string[] = [];
      const recordTargets: Array<{ id: string; node: Node }> = [];
      const detailsDeleted: string[] = [];
      for (const id of uniqueIds) {
        const node = await this.mebular.graph.getNode(id);
        if (!node) { notFound.push(id); continue; }
        if (isInternalNode(node)) { internal.push(id); continue; }
        if (node.deletedAt) {
          deleted.push(id);
          continue;
        }
        recordTargets.push({ id, node });
        deleted.push(id);
      }
      const newlyDeletedSet = new Set(recordTargets.map((entry) => entry.id));
      const detailActions: Array<
        | { kind: 'update'; detail: Node; content: Record<string, unknown>; metadata: Record<string, unknown> }
        | { kind: 'delete'; detail: Node; metadata: Record<string, unknown> }
      > = [];
      if (newlyDeletedSet.size > 0) {
        for (const detail of await this.detailNodes()) {
          if (detail.deletedAt) continue;
          const refs = detailRecordIds(detail);
          if (!refs.some((id) => newlyDeletedSet.has(id))) continue;
          let hasLiveOther = false;
          for (const otherId of refs) {
            if (newlyDeletedSet.has(otherId)) continue;
            const other = await this.mebular.graph.getNode(otherId);
            if (!other || other.deletedAt) continue;
            const internalKind = other.metadata?.internalObject && typeof other.metadata.internalObject === 'object'
              ? (other.metadata.internalObject as { kind?: unknown }).kind
              : null;
            if (!isInternalNode(other)
              || internalKind === 'context_checkpoint'
              || internalKind === 'detail_record') {
              hasLiveOther = true;
              break;
            }
          }
          if (hasLiveOther) {
            const removedIds = refs.filter((id) => newlyDeletedSet.has(id));
            if (removedIds.length > 0) {
              let nextContent = isRecord(detail.content) ? detail.content : {};
              let nextMetadata = isRecord(detail.metadata) ? detail.metadata : {};
              for (const removedId of removedIds) {
                const updated = removeRecordRefsFromDetailMetadata(nextContent, nextMetadata, removedId);
                nextContent = updated.content;
                nextMetadata = updated.metadata;
              }
              detailActions.push({ kind: 'update', detail, content: nextContent, metadata: nextMetadata });
            }
            continue;
          }
          const metadata = {
            ...(isRecord(detail.metadata) ? detail.metadata : {}),
            deletedReason: 'record_deleted',
          };
          detailActions.push({ kind: 'delete', detail, metadata });
          detailsDeleted.push(detail.id);
        }
      }
      const recordDescriptors: Array<Record<string, unknown> | null> = [];
      for (let i = 0; i < recordTargets.length; i += 1) {
        const entry = recordTargets[i]!;
        recordDescriptors.push(this.buildDeletionTargetDescriptor(guard, entry.node, {
          operationId: recordTargets.length === 1 ? parentOperationId : `${parentOperationId}:t${i}`,
          reason: 'user_requested',
          targetType: 'record',
          deletionEpoch: T0,
        }));
      }
      const detailDeleteDescriptors: Array<Record<string, unknown> | null> = [];
      let detailDeleteIndex = 0;
      for (const action of detailActions) {
        if (action.kind !== 'delete') continue;
        detailDeleteDescriptors.push(this.buildDeletionTargetDescriptor(guard, action.detail, {
          operationId: `${parentOperationId}:d${detailDeleteIndex}`,
          reason: 'record_deleted',
          targetType: 'detail',
          deletionEpoch: T0,
        }));
        detailDeleteIndex += 1;
      }
      let plan: Record<string, unknown> | null = null;
      const beforeDeletedAt = new Map<string, number | undefined>();
      for (const entry of recordTargets) beforeDeletedAt.set(entry.id, entry.node.deletedAt);
      for (const action of detailActions) {
        if (action.kind === 'delete') beforeDeletedAt.set(action.detail.id, action.detail.deletedAt);
      }
      const batch = this.mebular.graph.createMutationBatch();
      let deleteDescriptorIndex = 0;
      for (const entry of recordTargets) {
        const descriptor = recordDescriptors[recordTargets.indexOf(entry)];
        const originV1 = descriptor && isRecord(descriptor.deletionOriginV1) ? descriptor.deletionOriginV1 : undefined;
        const ok = await batch.deleteNode(entry.id, descriptor && originV1
          ? { deletedAt: T0, data: { deletionOriginV1: originV1 } }
          : { deletedAt: T0 });
        if (!ok) {
          const idx = deleted.indexOf(entry.id);
          if (idx >= 0) deleted.splice(idx, 1);
          notFound.push(entry.id);
        }
      }
      let detailDeletePlanIndex = 0;
      for (const action of detailActions) {
        if (action.kind === 'update') {
          await batch.updateNode(action.detail.id, { content: action.content, metadata: action.metadata });
          continue;
        }
        await batch.updateNode(action.detail.id, { metadata: action.metadata });
        const descriptor = detailDeleteDescriptors[detailDeletePlanIndex] ?? null;
        const originV1 = descriptor && isRecord(descriptor.deletionOriginV1) ? descriptor.deletionOriginV1 : undefined;
        if (await batch.deleteNode(action.detail.id, originV1 ? { deletedAt: T0, data: { deletionOriginV1: originV1 } } : { deletedAt: T0 })) {
          detailDeletePlanIndex += 1;
        }
        deleteDescriptorIndex += 1;
      }
      if (!batch.isEmpty) {
        batch.precheckLimits();
        plan = this.beginDeletionPlan(
          guard,
          [...recordDescriptors, ...detailDeleteDescriptors],
          {
            parentOperationId,
            requestedAt: T0,
            deletionEpoch: T0,
            reason: 'user_requested',
            actor: { type: 'system' },
          },
        );
        try {
          await batch.commit(permit, 'memory_delete_records');
        } catch (error) {
          const untouched = await this.confirmDeletionTargetsUntouched([...beforeDeletedAt.keys()], beforeDeletedAt);
          if (untouched) this.abortDeletionPlan(guard, plan, 'graph_commit_failed');
          throw error;
        }
      }
      if (plan) {
        try {
          this.commitDeletionPlan(guard, plan, T0, this.mebular.deviceId);
        } catch (error) {
          throw error;
        }
      }
      void deleteDescriptorIndex;
      return { deleted, notFound, internal, newlyDeleted: recordTargets.map((entry) => entry.id), detailsDeleted };
    });

    if (committed.newlyDeleted.length > 0) this.invalidateContentHashIndex(namespaces);
    const result: DeleteResult = committed.internal.length > 0
      ? { deleted: committed.deleted, notFound: committed.notFound, internal: committed.internal }
      : { deleted: committed.deleted, notFound: committed.notFound };
    if (committed.detailsDeleted.length > 0) result.detailsDeleted = committed.detailsDeleted;
    return result;
  }

  /**
   * 归档 / 解除归档：节点级 `metadata.archivedAt` 标记（走 `updateNode` → `node_updated` 事件）。
   * 可逆、无损；默认不参与召回，`includeArchived: true` 可查。墓碑节点跳过（skipped）。
   * G-ML-1r：归档不改内容但改变「是否可召回」，标记向量索引失效 → 下次向量查询
   * 按最新图自愈（`listAllNodes` 含归档，故归档条目保留、解除后即可再召回）。
   *
   * 与写生命周期共享 namespace 写锁：锁内重新读取并基于当前 metadata 合并，
   * 避免并发 supersede/retire 的 lifecycle/validTo 被旧快照擦掉；delete 优先时
   * 归档只进入 skipped，不会复活墓碑。
   */
  async archive(ids: string[], archived: boolean, options: { permit: WritePermit; marker?: Record<string, unknown> }): Promise<ArchiveResult> {
    return this.withPermit(options?.permit, (permit) => this.archiveAuthorized(ids, archived, permit, options?.marker));
  }

  private async archiveAuthorized(ids: string[], archived: boolean, permit: WritePermit, marker?: Record<string, unknown>): Promise<ArchiveResult> {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) {
      return { archived: [], unarchived: [], notFound: [], skipped: [] };
    }
    const initial = await Promise.all(uniqueIds.map((id) => this.mebular.graph.getNode(id)));
    const namespaces = initial
      .filter((node): node is Node => node !== null)
      .map((node) => normalizeNamespace(node.namespace));

    const committed = await this.withWriteLocks(namespaces, async () => {
      const batch = this.mebular.graph.createMutationBatch();
      const archivedIds: string[] = [];
      const unarchivedIds: string[] = [];
      const notFound: string[] = [];
      const skipped: string[] = [];
      const internal: string[] = [];
      for (const id of uniqueIds) {
        const node = await this.mebular.graph.getNode(id);
        if (!node) { notFound.push(id); continue; }
        if (isInternalNode(node)) { internal.push(id); continue; }
        if (node.deletedAt) { skipped.push(id); continue; }
        const raw = (node.metadata ?? {}) as Record<string, unknown>;
        const { archivedAt: _drop, ...rest } = raw;
        const metadata = {
          ...(archived ? { ...rest, archivedAt: Date.now() } : rest),
          ...(marker ? { idempotency: marker } : {}),
        };
        const updated = await batch.updateNode(id, { metadata });
        if (!updated) { skipped.push(id); continue; }
        (archived ? archivedIds : unarchivedIds).push(id);
      }
      if (!batch.isEmpty) await batch.commit(permit, 'memory_archive_records');
      return { archivedIds, unarchivedIds, notFound, skipped, internal };
    });
    if (committed.archivedIds.length > 0 || committed.unarchivedIds.length > 0) {
      this.memory.markVectorIndexStale();
    }
    return committed.internal.length > 0
      ? {
        archived: committed.archivedIds,
        unarchived: committed.unarchivedIds,
        notFound: committed.notFound,
        skipped: committed.skipped,
        internal: committed.internal,
      }
      : {
        archived: committed.archivedIds,
        unarchived: committed.unarchivedIds,
        notFound: committed.notFound,
        skipped: committed.skipped,
      };
  }

  // ---------- 域内详情（DetailRecord / RawChunk，0.3.0 §2） ----------

  /**
   * 批量写入详情（capability `/detail op=write` 的唯一落库入口）。
   *
   * - 校验原子：所有 item 的域、recordIds、retention、大小先全部通过；
   * - 落库逐项：配额失败只影响该项（结果 code=detail_quota_exceeded），不静默丢弃；
   * - 复用现有图 + 事件日志，不建第二套存储/同步。
   */
  private detailWriteTail: Promise<void> = Promise.resolve();

  async writeDetails(
    inputs: DetailWriteInput[],
    options: DetailWriteOptions,
  ): Promise<DetailWriteBatchResult> {
    return this.withPermit(options?.permit, async (permit) => {
      const run = this.detailWriteTail.then(
        () => this.writeDetailsLocked(inputs, options, permit),
        () => this.writeDetailsLocked(inputs, options, permit),
      );
      this.detailWriteTail = run.then(() => undefined, () => undefined);
      return run;
    });
  }

  private async writeDetailsLocked(
    inputs: DetailWriteInput[],
    options: DetailWriteOptions,
    permit: WritePermit,
  ): Promise<DetailWriteBatchResult> {
    if (!Array.isArray(inputs) || inputs.length === 0) {
      throw new ValidationError('items 必须是非空数组', { field: 'items' });
    }
    if (inputs.length > MAX_DETAIL_BATCH_ITEMS) {
      throw new ValidationError(`items 最多 ${MAX_DETAIL_BATCH_ITEMS} 条`, {
        field: 'items',
        maxBatchItems: MAX_DETAIL_BATCH_ITEMS,
      });
    }
    const now = options.now ?? Date.now();
    const userId = options.userId ?? 'user';
    await this.assertDeletionGuard(inputs.flatMap((input) => {
      const raw = input as unknown as Record<string, unknown>;
      const domain = normalizeNamespace(typeof raw.domain === 'string' ? raw.domain : 'default');
      const prov = isRecord(raw.provenance) ? raw.provenance : {};
      const meta = {
        provenance: prov,
        ...(typeof raw.clientItemId === 'string' ? { clientItemId: raw.clientItemId } : {}),
        idempotency: {
          ...(typeof raw.requestId === 'string' ? { requestId: raw.requestId } : {}),
          ...(typeof raw.batchId === 'string' ? { batchId: raw.batchId } : {}),
        },
      };
      const origin = this.collectGuardOriginFields(meta, domain);
      const parents = (Array.isArray(raw.recordIds) ? raw.recordIds : [])
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
        .map((id) => ({ recordId: id, domain, explicit: false }));
      return [origin, ...parents];
    }));
    const limits: DetailQuotaLimits = {
      ...DEFAULT_DETAIL_QUOTA_LIMITS,
      ...(options.detailLimits ?? {}),
    };

    const trustedDetailAuthority = options.trustedProvenanceAuthority === 'local-attested';
    const plans: DetailWritePlan[] = [];
    for (let index = 0; index < inputs.length; index += 1) {
      plans.push(await this.validateDetailWrite(inputs[index]!, index, now, userId, trustedDetailAuthority));
    }

    const live = (await this.detailNodes()).filter((node) => !node.deletedAt);
    const { guard: detailWriteGuard } = this.resolveDeletionGuard();
    const T0 = now;
    const quotaParentOperationId = `delop_${randomUUID()}`;
    const evictionDescriptors: Array<Record<string, unknown> | null> = [];
    const dedupe = new Map<string, Node>();
    for (const node of live) {
      const content = isRecord(node.content) ? node.content : {};
      const domain = domainOfNamespace(node.namespace);
      const key = detailDedupeKey({
        domain,
        detailKind: content.detailKind as DetailKind,
        contentHash: typeof content.contentHash === 'string' ? content.contentHash : '',
        chunkIndex: typeof content.chunkIndex === 'number' ? content.chunkIndex : 0,
      });
      dedupe.set(key, node);
      const clientItemId = node.metadata?.clientItemId;
      if (typeof clientItemId === 'string') {
        dedupe.set(detailClientDedupeKey(domain, clientItemId), node);
      }
    }

    const results: DetailWriteResultEntry[] = [];
    const evicted: string[] = [];
    let created = 0;
    let duplicates = 0;
    let failed = 0;
    const batch = this.mebular.graph.createMutationBatch();

    const removeDedupeFor = (id: string): void => {
      for (const [key, node] of [...dedupe.entries()]) {
        if (node.id === id) dedupe.delete(key);
      }
    };

    for (const plan of plans) {
      const contentKey = detailDedupeKey(plan);
      const clientKey = plan.clientItemId !== undefined
        ? detailClientDedupeKey(plan.domain, plan.clientItemId)
        : null;
      let existing = (clientKey !== null ? dedupe.get(clientKey) : undefined) ?? dedupe.get(contentKey);
      if (existing) {
        const existingRecordIds = detailRecordIds(existing);
        const missingRecordIds = plan.recordIds.filter((id) => !existingRecordIds.includes(id));
        const existingMeta = isRecord(existing.metadata) ? existing.metadata : {};
        const existingProvenance = isRecord(existingMeta.provenance) ? existingMeta.provenance : {};
        const b1Existing = existingProvenance.evidenceVersion === 1
          || Array.isArray(existingProvenance.spans)
          || Array.isArray(existingProvenance.evidenceRefs);
        const planIsB1 = plan.trustedAuthority === 'local-attested' && (
          plan.provenance.evidenceVersion === 1
          || Array.isArray(plan.provenance.spans)
          || Array.isArray(plan.provenance.evidenceRefs)
        );
        const currentContent = detailContent(existing);
        const fieldChanged = (
          currentContent.text !== plan.text
          || (currentContent.role ?? null) !== (plan.content.role ?? null)
          || (currentContent.messageId ?? null) !== (plan.content.messageId ?? null)
          || (currentContent.chunkIndex ?? 0) !== (plan.content.chunkIndex ?? 0)
          || (currentContent.turn ?? null) !== (plan.content.turn ?? null)
          || currentContent.retentionClass !== plan.content.retentionClass
        );
        const legacyFieldChanged = (b1Existing || planIsB1) && fieldChanged;
        if (missingRecordIds.length > 0 || legacyFieldChanged || planIsB1) {
          const existingId = existing.id;
          // Attested B1 inbound and legacy shared details union recordIds;
          // an old-client update on an existing B1 detail keeps its old
          // recordIds replacement behavior while preserving B1 provenance.
          const recordIds = planIsB1 || !b1Existing
            ? [...new Set([...existingRecordIds, ...missingRecordIds])]
            : [...new Set(plan.recordIds)];
          if (recordIds.length > MAX_DETAIL_RECORD_IDS) {
            // 单条详情超限不能拖垮整批：按 item 返回永久失败，其他成功项仍逐项披露。
            failed += 1;
            results.push({
              ...(plan.clientItemId !== undefined ? { clientItemId: plan.clientItemId } : {}),
              status: 'failed',
              domain: plan.domain,
              detailKind: plan.detailKind,
              contentHash: plan.contentHash,
              ownerType: plan.ownerType,
              ownerId: plan.ownerId,
              code: 'detail_record_ids_exceeded',
              retryable: false,
              message: `recordIds 最多 ${MAX_DETAIL_RECORD_IDS} 项`,
              details: { field: 'recordIds', maxItems: MAX_DETAIL_RECORD_IDS },
            });
            continue;
          }
          const current = (await batch.getNode(existing.id)) ?? existing;
          const currentMeta = isRecord(current.metadata) ? current.metadata : {};
          const currentInternal = detailInternalObject(current);
          const nextContent = legacyFieldChanged
            ? { ...detailContent(current), ...plan.content, recordIds }
            : { ...detailContent(current), recordIds };
          let nextProvenance: Record<string, unknown> | undefined;
          let nextMarker: unknown;
          if (planIsB1) {
            // Authenticated B1 shared-detail update: merge spans/evidenceRefs
            // for all linked records and keep the union of recordIds.
            nextProvenance = mergeDetailProvenance(currentMeta.provenance, plan.provenance);
            nextMarker = 'local-attested';
          } else if (b1Existing) {
            // Legacy old-client update must NOT rewrite B1 authority provenance
            // (spans/evidenceRefs/sourceChunkId/quoteHash/versions remain original).
            nextProvenance = isRecord(currentMeta.provenance) ? currentMeta.provenance : existingProvenance;
            nextMarker = currentMeta[PROVENANCE_AUTHORITY_METADATA_KEY];
          }
          const updated = await batch.updateNode(existing.id, {
            content: nextContent,
            metadata: {
              ...currentMeta,
              internalObject: {
                ...currentInternal,
                recordIds,
                ...(legacyFieldChanged ? {
                  contentHash: plan.contentHash,
                  ...(plan.domain !== undefined ? { detailKind: plan.detailKind } : {}),
                  ...(plan.threadId !== null ? { threadId: plan.threadId } : {}),
                  expiresAt: plan.expiresAt,
                } : {}),
              },
              ...(nextProvenance ? { provenance: nextProvenance } : {}),
              ...(nextMarker !== undefined ? { [PROVENANCE_AUTHORITY_METADATA_KEY]: nextMarker } : {}),
            },
          });
          if (!updated) {
            throw new ValidationError('duplicate Detail 关联补齐后读取失败', {
              index: plan.index,
              id: existing.id,
              field: 'recordIds',
            });
          }
          existing = updated;
          const liveIndex = live.findIndex((node) => node.id === existingId);
          if (liveIndex >= 0) live[liveIndex] = updated;
          for (const [alias, node] of dedupe) {
            if (node.id === existingId) dedupe.set(alias, updated);
          }
          if (legacyFieldChanged) {
            dedupe.set(contentKey, updated);
            if (clientKey !== null) dedupe.set(clientKey, updated);
          }
        }
        duplicates += 1;
        results.push(detailResultEntry('duplicate', plan, existing.id));
        continue;
      }
      let evictedNodes: Node[];
      try {
        // 先在内存中验证配额可满足并选中淘汰项；失败项不改动共享 batch。
        evictedNodes = this.planDetailQuota(plan, live, limits);
      } catch (error) {
        if (error instanceof DetailQuotaError) {
          failed += 1;
          results.push({
            ...(plan.clientItemId !== undefined ? { clientItemId: plan.clientItemId } : {}),
            status: 'failed',
            domain: plan.domain,
            detailKind: plan.detailKind,
            contentHash: plan.contentHash,
            ownerType: plan.ownerType,
            ownerId: plan.ownerId,
            code: 'detail_quota_exceeded',
            retryable: false,
            message: error.message,
            details: error.details,
          });
          continue;
        }
        throw error;
      }
      // 单逻辑写单 commit：配额淘汰墓碑与新 create 必须同一 GraphMutationBatch；
      // 超过 500 ops/1MiB 时由 precheckLimits/commit 整体 DURABLE_BATCH_TOO_LARGE (413) 零写，
      // 不得内部静默分批。客户端需拆成有界批次 + 独立幂等键提交。
      for (const evictedNode of evictedNodes) {
        const descriptor = this.buildDeletionTargetDescriptor(detailWriteGuard, evictedNode, {
          operationId: `${quotaParentOperationId}:q${evictionDescriptors.length}`,
          reason: 'quota_evicted',
          targetType: 'detail',
          deletionEpoch: T0,
        });
        const originV1 = descriptor && isRecord(descriptor.deletionOriginV1) ? descriptor.deletionOriginV1 : undefined;
        const ok = await this.tombstoneDetailInBatch(batch, evictedNode, 'quota_evicted', undefined, {
          deletedAt: T0,
          ...(originV1 ? { deletionOriginV1: originV1 } : {}),
        });
        if (ok) {
          evictionDescriptors.push(descriptor);
          evicted.push(evictedNode.id);
          removeDedupeFor(evictedNode.id);
        }
      }
      const marker = options.marker ? {
        ...options.marker,
        ...(plan.clientItemId !== undefined ? { clientItemId: plan.clientItemId } : {}),
        contentHash: plan.contentHash,
        domain: plan.domain,
        detailKind: plan.detailKind,
        ownerType: plan.ownerType,
        ownerId: plan.ownerId,
      } : undefined;
      const detailMetadata = {
        ...this.detailMetadata(plan),
        ...(marker ? { idempotency: marker } : {}),
      };
      const node = await batch.createNode(DETAIL_NODE_TYPE, plan.content, undefined, {
        namespace: plan.domain,
        metadata: detailMetadata,
      });
      live.push(node);
      dedupe.set(contentKey, node);
      if (clientKey !== null) dedupe.set(clientKey, node);
      created += 1;
      results.push(detailResultEntry('created', plan, node.id));
    }

    if (!batch.isEmpty) {
      batch.precheckLimits();
      const evictionPlan = this.beginDeletionPlan(detailWriteGuard, evictionDescriptors, {
        parentOperationId: quotaParentOperationId,
        requestedAt: T0,
        deletionEpoch: T0,
        reason: 'quota_evicted',
        actor: { type: 'system' },
      });
      try {
        await batch.commit(permit, 'memory_write_details');
      } catch (error) {
        this.abortDeletionPlan(detailWriteGuard, evictionPlan, 'graph_commit_failed');
        throw error;
      }
      if (evictionPlan) this.commitDeletionPlan(detailWriteGuard, evictionPlan, T0, this.mebular.deviceId);
    }
    return {
      results,
      created,
      duplicates,
      failed,
      partial: failed > 0,
      evicted,
    };
  }

  /** capability `/detail op=get`：返回详情视图（是否过期/删除由 availability 表达）。 */
  async getDetail(id: string, options: DetailReadOptions = {}): Promise<DetailView | null> {
    const node = await this.mebular.graph.getNode(id);
    if (!isDetailNode(node)) return null;
    return detailView(node, { userId: options.userId ?? 'user', ...options });
  }

  /** capability `/detail op=list`：默认只返回未过期、未删除详情；list 不带正文。 */
  async listDetails(options: DetailListOptions = {}): Promise<DetailListResult> {
    const now = options.now ?? Date.now();
    const userId = options.userId ?? 'user';
    const nodes = (await this.detailNodes())
      .filter((node) => detailMatchesFilters(node, options, now))
      .sort((a, b) => {
        const delta = (b.createdAt ?? 0) - (a.createdAt ?? 0);
        if (delta !== 0) return delta;
        return String(b.id).localeCompare(String(a.id));
      });
    const total = nodes.length;
    const offset = typeof options.offset === 'number' && Number.isFinite(options.offset)
      ? Math.max(0, Math.trunc(options.offset))
      : 0;
    const limit = typeof options.limit === 'number' && Number.isFinite(options.limit)
      ? Math.min(Math.max(1, Math.trunc(options.limit)), MAX_DETAIL_LIST_LIMIT)
      : 20;
    const page = nodes.slice(offset, offset + limit);
    return {
      details: page.map((node) => detailListView(node, {
        userId,
        includeDeleted: options.includeDeleted === true,
        includeExpired: options.includeExpired === true,
        now,
      })),
      total,
      offset,
      limit,
      hasMore: offset + page.length < total,
    };
  }

  /**
   * capability `/detail op=delete`：写墓碑，不删除 MemoryRecord。
   * agent 只能删除自己域内、自己写入的详情；user/system 可治理全部。
   */
  async deleteDetails(ids: string[], options: DetailDeleteOptions & { permit: WritePermit }): Promise<DetailDeleteResult> {
    return this.withPermit(options?.permit, (permit) => this.deleteDetailsAuthorized(ids, options, permit));
  }

  private async deleteDetailsAuthorized(ids: string[], options: DetailDeleteOptions, permit: WritePermit): Promise<DetailDeleteResult> {
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new ValidationError('ids 必须是非空数组', { field: 'ids' });
    }
    const reason = options.reason ?? 'user_requested';
    if (!isDetailDeleteReason(reason)) {
      throw new ValidationError('reason 非法', { field: 'reason', reason });
    }
    const actorType = options.actorType ?? 'system';
    const deleted: string[] = [];
    const notFound: string[] = [];
    const notFoundPresent: string[] = [];
    const forbidden: string[] = [];
    const batch = this.mebular.graph.createMutationBatch();
    const markerBase = (options as { marker?: Record<string, unknown> }).marker;
    const uniqueIds = [...new Set(ids)];
    const candidates: Node[] = [];
    for (const id of uniqueIds) {
      const node = await this.mebular.graph.getNode(id);
      if (!isDetailNode(node) || node.deletedAt) {
        notFound.push(id);
        // 记录原本存在节点（墓碑/非详情）的 notFound ID，便于后续识别 namespace purge 物理清除。
        if (node) notFoundPresent.push(id);
        continue;
      }
      if (!this.canGovernDetail(actorType, options.agentId, node)) {
        forbidden.push(id);
        continue;
      }
      candidates.push(node);
    }
    // P1：detail:delete marker 必须携带完整请求分类快照，才能在同 key 重放时
    // 重建 deleted/notFound/forbidden/partial，而不是落回 execute 篡改响应。
    // P2：完整快照只保存到首个实际墓碑节点（primary），其余 tombstone 仅保留最小
    // scope/request 映射，避免 100 条批量 delete 把完整 ID 数组复制 100 份超 1MiB。
    // P1-3：只持久化无法由 marker 节点集/payload 推导的分类字段（notFound/forbidden）；
    // deleted ID 由墓碑 marker 推导、requested IDs 由 payload 复核，避免 100 条 ULID 批量复制放大。
    // P2：新格式 marker 带 snapshotVersion + snapshotNodeId + snapshotDigest；primary snapshot 节点被 purge 后，
    // 其余 minimal marker 仍能证明快照曾存在并定位被清掉的 primary；摘要同时防篡改 notFound/forbidden 分类。
    // 旧版本 marker 缺能力字段/摘要一律 fail-closed。
    const snapshotDigest = createHash('sha256').update(canonicalJson({
      notFoundIds: notFound,
      forbiddenIds: forbidden,
      notFoundPresentIds: notFoundPresent,
    }), 'utf8').digest('hex');
    const { guard } = this.resolveDeletionGuard();
    if (candidates.length > 0) await this.ensureDeletionLedgerReady(guard);
    const T0 = Date.now();
    const parentOperationId = `delop_${randomUUID()}`;
    const descriptors: Array<Record<string, unknown> | null> = candidates.map((node, index) => this.buildDeletionTargetDescriptor(guard, node, {
      operationId: candidates.length === 1 ? parentOperationId : `${parentOperationId}:d${index}`,
      reason,
      targetType: 'detail',
      deletionEpoch: T0,
    }));
    let plan: Record<string, unknown> | null = null;
    const beforeDeletedAt = new Map<string, number | undefined>();
    for (const node of candidates) beforeDeletedAt.set(node.id, node.deletedAt);
    let wroteSnapshot = false;
    let primarySnapshotId: string | null = null;
    for (let i = 0; i < candidates.length; i += 1) {
      const node = candidates[i]!;
      let marker: Record<string, unknown> | undefined;
      if (markerBase) {
        marker = wroteSnapshot
          ? {
            ...markerBase,
            snapshotVersion: 2,
            snapshotNodeId: primarySnapshotId ?? node.id,
            snapshotDigest,
          }
          : {
            ...markerBase,
            snapshotVersion: 2,
            snapshotNodeId: node.id,
            snapshotDigest,
            notFoundIds: [...notFound],
            forbiddenIds: [...forbidden],
            notFoundPresentIds: [...notFoundPresent],
          };
      }
      const descriptor = descriptors[i];
      const originV1 = descriptor && isRecord(descriptor.deletionOriginV1) ? descriptor.deletionOriginV1 : undefined;
      const ok = await this.tombstoneDetailInBatch(batch, node, reason, marker, { deletedAt: T0, ...(originV1 ? { deletionOriginV1: originV1 } : {}) });
      if (ok) {
        if (!wroteSnapshot) primarySnapshotId = node.id;
        wroteSnapshot = true;
      }
      (ok ? deleted : notFound).push(node.id);
    }
    if (!batch.isEmpty) {
      batch.precheckLimits();
      plan = this.beginDeletionPlan(guard, descriptors, {
        parentOperationId,
        requestedAt: T0,
        deletionEpoch: T0,
        reason,
        actor: { type: actorType, ...(options.agentId !== undefined ? { agentId: options.agentId } : {}) },
      });
      try {
        await batch.commit(permit, 'memory_delete_details');
      } catch (error) {
        const untouched = await this.confirmDeletionTargetsUntouched([...beforeDeletedAt.keys()], beforeDeletedAt);
        if (untouched) this.abortDeletionPlan(guard, plan, 'graph_commit_failed');
        throw error;
      }
    }
    if (plan) this.commitDeletionPlan(guard, plan, T0, this.mebular.deviceId);
    return {
      deleted,
      notFound,
      forbidden,
      partial: notFound.length > 0 || forbidden.length > 0,
    };
  }

  /** 可观测性：当前剩余过期详情数量与最老到期时间（供 detail-maintenance 状态/续跑决策）。 */
  async detailRetentionBacklog(options: { now?: number } = {}): Promise<{ remaining: number; oldestExpiredAt: number | null }> {
    const now = options.now ?? Date.now();
    const expired = (await this.detailNodes()).filter((node) => !node.deletedAt && isDetailExpired(node, now));
    let oldestExpiredAt: number | null = null;
    for (const node of expired) {
      const expiresAt = detailExpiresAt(node);
      if (typeof expiresAt === 'number' && expiresAt > 0 && (oldestExpiredAt === null || expiresAt < oldestExpiredAt)) {
        oldestExpiredAt = expiresAt;
      }
    }
    return { remaining: expired.length, oldestExpiredAt };
  }

  /** 维护：按 retention 过期写墓碑（不做模型摘要，不做第二套存储）。 */
  async pruneExpiredDetails(options: PruneDetailsOptions): Promise<string[]> {
    return this.withPermit(options?.permit, (permit) => this.pruneExpiredDetailsAuthorized(options, permit));
  }

  private async pruneExpiredDetailsAuthorized(options: PruneDetailsOptions, permit: WritePermit): Promise<string[]> {
    const now = options.now ?? Date.now();
    const pruned: string[] = [];
    // P1：内部维护每次调用只处理一个有界分片（最旧 ≤100 条且估算 ≤1MiB），单 commit；
    // 完整 backlog 由调用方/detail-maintenance 在后续 tick 继续续跑，不在单次调用内 while 吞完。
    const pruneMaxItems = 100;
    const pruneMaxBytes = 900 * 1024;
    const expired = (await this.detailNodes())
      .filter((node) => !node.deletedAt && isDetailExpired(node, now))
      .sort((a, b) => {
        const aExp = typeof (a.content as { expiresAt?: unknown })?.expiresAt === 'number'
          ? (a.content as { expiresAt: number }).expiresAt : a.createdAt ?? 0;
        const bExp = typeof (b.content as { expiresAt?: unknown })?.expiresAt === 'number'
          ? (b.content as { expiresAt: number }).expiresAt : b.createdAt ?? 0;
        if (aExp !== bExp) return aExp - bExp;
        return (a.createdAt ?? 0) - (b.createdAt ?? 0) || String(a.id).localeCompare(String(b.id));
      });
    const { guard } = this.resolveDeletionGuard();
    if (expired.length > 0) await this.ensureDeletionLedgerReady(guard);
    const T0 = Date.now();
    const parentOperationId = `delop_${randomUUID()}`;
    const descriptors: Array<Record<string, unknown> | null> = [];
    const batch = this.mebular.graph.createMutationBatch();
    let batchCount = 0;
    let batchEstimate = 0;
    for (const node of expired) {
      if (batchCount >= pruneMaxItems) break;
      const estimate = Buffer.byteLength(JSON.stringify(node), 'utf8') * 3 + 1024;
      if (batchCount > 0 && batchEstimate + estimate > pruneMaxBytes) break;
      const descriptor = this.buildDeletionTargetDescriptor(guard, node, {
        operationId: `${parentOperationId}:d${descriptors.length}`,
        reason: 'retention_expired',
        targetType: 'detail',
        deletionEpoch: T0,
      });
      const originV1 = descriptor && isRecord(descriptor.deletionOriginV1) ? descriptor.deletionOriginV1 : undefined;
      if (await this.tombstoneDetailInBatch(batch, node, 'retention_expired', undefined, {
        deletedAt: T0,
        ...(originV1 ? { deletionOriginV1: originV1 } : {}),
      })) {
        descriptors.push(descriptor);
        pruned.push(node.id);
      }
      batchCount += 1;
      batchEstimate += estimate;
    }
    if (!batch.isEmpty) {
      batch.precheckLimits();
      const plan = this.beginDeletionPlan(guard, descriptors, {
        parentOperationId,
        requestedAt: T0,
        deletionEpoch: T0,
        reason: 'retention_expired',
        actor: { type: 'system' },
      });
      try {
        await batch.commit(permit, 'memory_prune_details');
      } catch (error) {
        this.abortDeletionPlan(guard, plan, 'graph_commit_failed');
        throw error;
      }
      if (plan) this.commitDeletionPlan(guard, plan, T0, this.mebular.deviceId);
      options.onBatchCommitted?.();
    }
    return pruned;
  }

  /**
   * 读面派生 `detailAvailable`：详情是否存在，只在读取时计算。
   *
   * 不把派生标记写回 MemoryRecord —— `updateNode` 会推进 `updatedAt`，
   * 而旧 Compact（没有 sourceHashes）用 `source.updatedAt > compact.createdAt`
   * 判 stale；写/删详情不应该让 Compact 变 stale（契约 §2.7/§2.9）。
   *
   * 批量读取一次 detail 节点集合后按 recordIds 建索引，避免逐记录 N+1。
   * 过期但尚未 tombstone 的详情同样视为不可用；墓碑/过期原因由 `/detail` 表达。
   */
  async detailAvailabilityForRecords(
    recordIds: string[],
    options: { now?: number } = {},
  ): Promise<Map<string, boolean>> {
    const unique = [...new Set(recordIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
    const availability = new Map<string, boolean>();
    for (const id of unique) availability.set(id, false);
    if (unique.length === 0) return availability;
    const now = options.now ?? Date.now();
    const wanted = new Set(unique);
    for (const detail of await this.detailNodes()) {
      if (detail.deletedAt || isDetailExpired(detail, now)) continue;
      for (const recordId of detailRecordIds(detail)) {
        if (wanted.has(recordId)) availability.set(recordId, true);
      }
    }
    return availability;
  }

  // ---------- 图 / 导入 / 状态 / 同步 ----------


  async graph(
    startId: string,
    options?: TraverseOptions & LifecycleOptions & ReadScopeOptions,
  ): Promise<TraverseResult> {
    const includeArchived = options?.includeArchived === true;
    const includeHistory = options?.includeHistory === true;
    const asOf = resolveAsOf(options?.asOf);
    const namespace = options?.namespace ?? options?.domains;
    const start = await this.mebular.graph.getNode(startId);
    // 内部对象/保留域不是公共记忆图的一部分；从内部 id 起遍历直接拒绝（不返回部分图）。
    if (start && (isInternalNode(start) || isReservedNamespaceNode(start))) {
      throw new MebularError('内部对象不可通过记忆图访问', 'INTERNAL_OBJECT');
    }
    const result = await this.mebular.graph.traverse(startId, {
      ...options,
      ...(namespace !== undefined ? { namespace } : {}),
    });
    // G-ML-1：归档默认不参与遍历（节点与边按端点过滤；起点的归档由 core 侧决定）
    // P1b-2-1：lifecycle inactive 默认不参与；显式 includeHistory 才保留历史节点，
    // 非 fact 的 asOf 不回卷 lifecycle（与 query/search 同口径）。
    // 内部对象无论 includeArchived 与否都不可见。
    const keep = (node: Node): boolean =>
      !isInternalNode(node)
      && !isReservedNamespaceNode(node)
      && (includeArchived || !isArchived(node))
      && isReadableAtRecall(node, includeHistory, asOf);
    const keptNodes = result.visitedNodes.filter(keep);
    const keptIds = new Set(keptNodes.map((n) => n.id));
    const visitedEdges = result.visitedEdges.filter((e) => keptIds.has(e.source) && keptIds.has(e.target));
    const conflictBundle = await this.requestConflictProjects(
      keptNodes.filter((node) => MemoryService.isConflictFactNode(node)),
      options ?? {},
    );
    if (!conflictBundle) {
      return {
        ...result,
        visitedNodes: keptNodes,
        visitedEdges,
      };
    }
    if (conflictBundle.result.state === 'ready') {
      const groups = conflictBundle.result.groups;
      const conflictByNode = new Map<string, ConflictGroupView>();
      for (const group of groups) {
        for (const id of group.sideIds) conflictByNode.set(id, group);
      }
      const cloned: Node[] = keptNodes.map((node) => {
        const group = conflictByNode.get(node.id);
        if (!group) return node;
        return {
          ...node,
          conflict: {
            conflictId: group.conflictId,
            state: group.state,
            sideCount: group.sideCount,
            ...(group.truncated ? { truncated: true } : {}),
          },
        } as ConflictAnnotatedNode;
      });
      const present = new Set(cloned.map((node) => node.id));
      const added: Node[] = [];
      for (const group of groups) {
        for (const id of [...group.sideIds].sort()) {
          if (present.has(id)) continue;
          const side = conflictBundle.result.sideNodes[id];
          if (!side) continue;
          present.add(id);
          added.push({
            ...side,
            conflict: {
              conflictId: group.conflictId,
              state: group.state,
              sideCount: group.sideCount,
              ...(group.truncated ? { truncated: true } : {}),
            },
          } as ConflictAnnotatedNode);
        }
      }
      const warnings = new Set<string>();
      for (const group of groups) {
        warnings.add('conflict_unresolved');
        if (group.state === 'terminal') warnings.add('conflict_terminal');
        if (group.truncated) warnings.add('conflict_group_truncated');
        if (group.cardinality === 'unknown') warnings.add('cardinality_unknown');
      }
      return {
        ...result,
        visitedNodes: [...cloned, ...added],
        visitedEdges,
        conflicts: groups,
        conflictProjection: 'ready',
        complete: true,
        warnings: [...warnings],
      } as TraverseResult;
    }
    const projection = conflictBundle.result.state === 'stale' ? 'stale' : 'unavailable';
    const marked = keptNodes.map((node) => (
      MemoryService.isConflictFactNode(node)
        ? ({
          ...node,
          conflictState: 'unknown',
          conflictUnverified: true,
          conflictId: null,
        } as unknown as Node)
        : node
    ));
    return {
      ...result,
      visitedNodes: marked,
      visitedEdges,
      conflicts: [],
      conflictProjection: projection,
      complete: false,
      warnings: [projection === 'stale' ? 'conflict_projection_stale' : 'conflict_projection_unavailable'],
    } as TraverseResult;
  }

  async import(input: ImportInput): Promise<ImportResult> {
    const registry = createBuiltinAdapterRegistry();
    return registry.import(input, this.memory);
  }

  /**
   * 按域统计（管理读面，与 `stats()` 共用同一聚合规则）。
   *
   * 默认与 `stats()`/capability 一致，排除 `__*` 保留域；Console 域列表需要
   * 保留旧行为（本机所有 namespace 都显示）时显式传 `includeReserved: true`，
   * 避免静默丢掉保留域行。
   */
  async namespaceStats(options: NamespaceStatsOptions = {}): Promise<MemoryDomainStats[]> {
    const nodes = await this.allStorageNodes();
    return domainStatsFromNodes(nodes, { includeReserved: options.includeReserved === true });
  }

  /**
   * 统一状态/域统计（公共 `memory_status`、capability `/status` `/namespaces` 共用）。
   * 只读取一次图快照；不按域/类型复制第二套统计规则。
   */
  async stats(): Promise<MemoryStats> {
    const { nodes, edges } = await this.snapshot();
    const list = domainStatsFromNodes(nodes, { includeReserved: false });
    const counts = countsFromDomainStats(list);
    return {
      nodeCount: nodes.length,
      edgeCount: edges.length,
      counts,
      detailQuota: { ...DEFAULT_DETAIL_QUOTA_LIMITS },
      domains: list,
    };
  }

  /** 统一同步状态（状态、capability /status 与 /sync GET 共用）。 */
  async syncStatus(): Promise<MemorySyncStatus> {
    const node = this.mebular.node;
    let pendingEventCount = 0;
    let lastSyncAt: number | null = null;
    let isSyncing = false;
    try {
      const syncStatus = await this.mebular.sync.getSyncStatus();
      pendingEventCount = syncStatus.pendingCount;
      lastSyncAt = typeof syncStatus.lastSyncAt === 'number' ? syncStatus.lastSyncAt : null;
      isSyncing = syncStatus.isSyncing === true;
    } catch {
      // 门面未初始化时 sync 不可访问
    }
    return {
      running: node?.isRunning() ?? false,
      pendingEventCount,
      lastSyncAt,
      isSyncing,
      peerId: node?.peerId.id ?? null,
    };
  }

  async status(): Promise<MemoryStatus> {
    const { nodes, edges } = await this.snapshot();
    const counts = countsFromDomainStats(domainStatsFromNodes(nodes, { includeReserved: false }));
    const node = this.mebular.node;
    const lanStatus = node?.getLanStatus?.();
    const syncStatus = await this.syncStatus();
    return {
      deviceId: this.mebular.deviceId,
      peerId: node?.peerId.id ?? null,
      running: syncStatus.running,
      listenAddrs: node?.getLocalMultiaddrs() ?? [],
      relays: this.mebular.relayServers,
      nodeCount: nodes.length,
      edgeCount: edges.length,
      counts,
      stateHash: computeStateHash(nodes, edges),
      stateHashByNamespace: computeStateHashByNamespace(nodes, edges),
      atRest: this.mebular.atRestEncryption,
      semantic: this.mebular.semanticVectorIndex !== null,
      pendingEventCount: syncStatus.pendingEventCount,
      // F-NET-1（B）：发现层禁用时暴露「已禁用 + 原因」，其余传输不受影响
      lan: lanStatus
        ? {
            enabled: lanStatus.enabled,
            discovery: {
              running: lanStatus.running,
              disabled: !lanStatus.enabled,
              reason: lanStatus.lastError ?? null,
            },
          }
        : null,
    };
  }

  async sync(peerId: string, address?: string): Promise<SyncResult> {
    const node = this.mebular.node;
    if (!node || !node.isRunning()) {
      throw new MebularError('网络未启用，无法同步（network.enabled=false）', ErrorCodes.NETWORK_NOT_RUNNING);
    }
    const remote = { multihash: new Uint8Array(), pubKey: new Uint8Array(), id: peerId };
    const synced = new Promise<SyncResult>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new SyncError(`同步超时（${this.syncTimeoutMs}ms）`, ErrorCodes.SYNC_TIMEOUT)),
        this.syncTimeoutMs,
      );
      this.mebular.sync.once('sync-completed', (result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
    await node.connectToPeer(remote, address);
    return synced;
  }

  // ---------- 内部 ----------

  /** 公共 `memory_write` 形状 → 统一 MemoryRecord；语义保持不变。 */
  private buildPublicRecord(input: MemoryInput): StructuredMemoryRecord {
    const tags = input.metadata?.tags;
    const validTo = input.metadata?.expiresAt;
    const validFrom = validTo !== undefined ? Math.min(Date.now(), validTo) : undefined;
    const namespace = input.metadata?.namespace;
    const relatedTo = input.metadata?.relatedTo;
    const temporal = { ...(validFrom !== undefined ? { validFrom } : {}), ...(validTo !== undefined ? { validTo } : {}) };
    const derivedValidity = validTo !== undefined ? { contentHashIncludesValidFrom: false } : {};

    let record: StructuredMemoryRecord;
    switch (input.type) {
      case 'fact':
        record = {
          kind: 'fact',
          content: { subject: this.userId, predicate: 'note', object: input.content },
          confidence: input.metadata?.confidence,
          source: input.metadata?.source,
          ...temporal,
          ...derivedValidity,
          ...(tags !== undefined ? { tags } : {}),
          ...(namespace !== undefined ? { namespace } : {}),
          ...(relatedTo !== undefined ? { relatedTo } : {}),
        };
        break;
      case 'preference':
        record = {
          kind: 'preference',
          content: {
            subject: this.userId,
            predicate: input.metadata?.preferenceType ?? 'general',
            object: input.content,
          },
          confidence: input.metadata?.confidence,
          source: input.metadata?.source,
          ...temporal,
          ...derivedValidity,
          ...(tags !== undefined ? { tags } : {}),
          ...(namespace !== undefined ? { namespace } : {}),
          ...(relatedTo !== undefined ? { relatedTo } : {}),
        };
        break;
      case 'episode':
        record = {
          kind: 'episode',
          content: {
            episodeType: input.metadata?.episodeType ?? 'other',
            content: input.content,
          },
          ...(tags !== undefined ? { tags } : {}),
          ...(namespace !== undefined ? { namespace } : {}),
          ...(relatedTo !== undefined ? { relatedTo } : {}),
        };
        break;
      case 'observation':
        record = {
          kind: 'observation',
          content: { content: input.content },
          ...(tags !== undefined ? { tags } : {}),
          ...(namespace !== undefined ? { namespace } : {}),
          ...(relatedTo !== undefined ? { relatedTo } : {}),
        };
        break;
      case 'skill':
        record = {
          kind: 'skill',
          content: {
            name: input.metadata?.name ?? firstLine(input.content),
            description: input.content,
            category: input.metadata?.category ?? 'general',
          },
          ...(tags !== undefined ? { tags } : {}),
          ...(namespace !== undefined ? { namespace } : {}),
          ...(relatedTo !== undefined ? { relatedTo } : {}),
        };
        break;
      default:
        throw new ValidationError(`Unknown memory type: ${input.type as string}`);
    }
    if (input.type === 'fact') {
      (record as unknown as Record<symbol, unknown>)[LEGACY_FREEFORM_NOTE_RECORD] = true;
    }
    return record;
  }

  /**
   * 更新普通 MemoryRecord（capability `/update` 统一入口）。
   * 内部对象仍必须走内部对象接口；标签按差量同步；向量索引统一刷新。
   *
   * `validTo` 是受控修正字段：只允许 fact，且只能结束/缩短有效期，不能把已结束的
   * 事实重新打开；写入仍经 GraphStore 事件日志，不绕过同步。
   */
  async updateRecord(
    input: UpdateMemoryRecordInput,
    options: WriteRecordsOptions,
  ): Promise<UpdatedMemoryRecord | null> {
    return this.withPermit(options?.permit, (permit) => this.updateRecordAuthorized(input, options, permit));
  }

  /**
   * 批量更新普通 MemoryRecord：所有成功项合入同一 GraphMutationBatch/commitDurableBatch；
   * 校验/并发冲突项按项返回失败，不产生半写。
   */
  async updateRecords(
    inputs: UpdateMemoryRecordInput[],
    options: WriteRecordsOptions,
  ): Promise<UpdateMemoryRecordBatchItem[]> {
    if (!Array.isArray(inputs) || inputs.length === 0) return [];
    return this.withPermit(options?.permit, async (permit) => {
      const initial = await Promise.all(inputs.map((input) => this.mebular.graph.getNode(input.id)));
      const namespaces = initial
        .filter((node): node is Node => node !== null && node !== undefined)
        .map((node) => normalizeNamespace(node.namespace));
      return this.withWriteLocks(namespaces, async () => {
        const guardNodes = await Promise.all(inputs.map((input) => this.mebular.graph.getNode(input.id)));
        await this.assertDeletionGuard(
          guardNodes
            .filter((node): node is Node => node !== null && node !== undefined && !node.deletedAt)
            .map((node) => this.guardOriginForNode(node)),
        );
        const batch = this.mebular.graph.createMutationBatch();
        const outcomes: Array<UpdateMemoryRecordBatchItem> = new Array(inputs.length);
        const stagedIds: string[] = [];
        try {
          for (let index = 0; index < inputs.length; index += 1) {
            const input = inputs[index]!;
            let staged = false;
            try {
              const existing = await batch.getNode(input.id);
              if (!existing || existing.deletedAt) {
                outcomes[index] = { ok: false, id: input.id, notFound: true };
                continue;
              }
              if (isInternalNode(existing)) {
                throw new MebularError('内部对象必须通过内部对象接口更新', 'INTERNAL_OBJECT');
              }
              if (input.content !== undefined && isImmutableEpisodeContent(existing)) {
                throw new ValidationError('episode/observation content 不可变', {
                  id: input.id,
                  kind: semanticKindOf(existing),
                  code: 'immutable_content',
                });
              }
              if (input.validTo !== undefined) {
                if (typeof input.validTo !== 'number' || !Number.isFinite(input.validTo)) {
                  throw new ValidationError('validTo 必须是有限数字', { id: input.id, validTo: input.validTo });
                }
                if (existing.type !== 'fact') {
                  throw new ValidationError('validTo 仅适用于 fact 记录', {
                    id: input.id,
                    type: existing.type,
                    code: 'temporal_update_unsupported',
                  });
                }
                const validFrom = existing.validFrom ?? 0;
                if (input.validTo < validFrom) {
                  throw new ValidationError('validTo 早于 validFrom', {
                    id: input.id,
                    validFrom,
                    validTo: input.validTo,
                  });
                }
                const currentValidTo = existing.validTo ?? OPEN_VALID_TO;
                if (currentValidTo <= Date.now() && input.validTo > currentValidTo) {
                  throw new ValidationError('已结束的事实不能重新打开', {
                    id: input.id,
                    code: 'temporal_resurrection',
                    validTo: currentValidTo,
                  });
                }
              }
              if (input.metadata !== undefined
                && Object.prototype.hasOwnProperty.call(input.metadata, MEMORY_ENVELOPE_METADATA_KEY)
                && input.metadata[MEMORY_ENVELOPE_METADATA_KEY]
                  !== (existing.metadata as Record<string, unknown> | undefined)?.[MEMORY_ENVELOPE_METADATA_KEY]) {
                throw new ValidationError('metadata 含受保护字段', {
                  id: input.id,
                  field: MEMORY_ENVELOPE_METADATA_KEY,
                });
              }
              const contentChanged = input.content !== undefined
                && canonicalJson(input.content) !== canonicalJson(existing.content ?? {});
              const metadata = normalizeUpdateMetadataForWrite(
                existing,
                input,
                buildUpdateMetadata(existing, input.metadata, contentChanged),
                contentChanged,
              );
              let node = existing;
              if (contentChanged || metadata !== undefined) {
                const updated = await batch.updateNode(input.id, {
                  ...(contentChanged ? { content: input.content } : {}),
                  ...(metadata !== undefined ? { metadata } : {}),
                });
                if (!updated) {
                  outcomes[index] = { ok: false, id: input.id, notFound: true };
                  continue;
                }
                staged = true;
                node = updated;
              }
              if (input.tags !== undefined) {
                const current = (await batch.getNode(input.id)) ?? node;
                const currentTags = current.tags ?? existing.tags ?? [];
                const nextTags = uniqueStrings(input.tags);
                for (const tag of currentTags) {
                  if (!nextTags.includes(tag)) {
                    node = (await batch.removeTag(input.id, tag)) ?? node;
                    staged = true;
                  }
                }
                for (const tag of nextTags) {
                  if (!currentTags.includes(tag)) {
                    node = (await batch.addTag(input.id, tag)) ?? node;
                    staged = true;
                  }
                }
              }
              if (input.validTo !== undefined && input.validTo !== (existing.validTo ?? OPEN_VALID_TO)) {
                const current = (await batch.getNode(input.id)) ?? node;
                const updated = await batch.updateNodeValidity(
                  input.id,
                  input.validTo,
                  undefined,
                  current.updatedAt,
                );
                if (!updated) {
                  if (staged) {
                    throw new ValidationError('更新 validTo 时发生并发修改', {
                      id: input.id,
                      currentUpdatedAt: current.updatedAt,
                    });
                  }
                  const currentStored = await this.mebular.graph.getNode(input.id);
                  if (!currentStored || currentStored.deletedAt) {
                    outcomes[index] = { ok: false, id: input.id, notFound: true };
                    continue;
                  }
                  throw new ValidationError('更新 validTo 时发生并发修改', {
                    id: input.id,
                    currentUpdatedAt: currentStored.updatedAt,
                  });
                }
                staged = true;
                node = updated;
              }
              outcomes[index] = { ok: true, id: input.id, node, vectorIndexed: true };
              if (staged) stagedIds.push(input.id);
            } catch (error) {
              if (staged) throw error;
              outcomes[index] = { ok: false, id: input.id, error };
            }
          }
          if (!batch.isEmpty) {
            batch.precheckLimits();
            const committed = await batch.commit(permit, 'memory_update_records');
            const committedById = new Map(committed.nodes.map((node) => [node.id, node]));
            for (const id of stagedIds) {
              const committedNode = committedById.get(id);
              if (!committedNode) continue;
              for (let index = 0; index < outcomes.length; index += 1) {
                const outcome = outcomes[index];
                if (outcome && outcome.ok && outcome.id === id) {
                  outcomes[index] = { ...outcome, node: committedNode };
                }
              }
            }
          }
          for (let index = 0; index < outcomes.length; index += 1) {
            const outcome = outcomes[index];
            if (!outcome || !outcome.ok) continue;
            if (!stagedIds.includes(outcome.id)) {
              outcomes[index] = { ...outcome, vectorIndexed: true };
              continue;
            }
            let vectorIndexed = true;
            try {
              vectorIndexed = await this.memory.indexNode(outcome.id, {
                tolerateFailure: options.tolerateVectorIndexFailure === true,
              });
            } catch (error) {
              if (options.tolerateVectorIndexFailure !== true) throw error;
              vectorIndexed = false;
            }
            const finalNode = (await this.mebular.graph.getNode(outcome.id)) ?? outcome.node;
            outcomes[index] = { ...outcome, node: finalNode, vectorIndexed };
          }
          return outcomes;
        } finally {
          // contentHash / metadata 或索引异常时也必须失效，避免旧缓存残留。
          this.invalidateContentHashIndex(namespaces);
        }
      });
    });
  }

  private async updateRecordAuthorized(
    input: UpdateMemoryRecordInput,
    options: WriteRecordsOptions,
    permit: WritePermit,
  ): Promise<UpdatedMemoryRecord | null> {
    const initial = await this.mebular.graph.getNode(input.id);
    if (!initial) return null;
    const namespace = normalizeNamespace(initial.namespace);
    return this.withWriteLocks([namespace], async () => {
      try {
        const existing = await this.mebular.graph.getNode(input.id);
        if (!existing || existing.deletedAt) return null;
        if (isInternalNode(existing)) {
          throw new MebularError('内部对象必须通过内部对象接口更新', 'INTERNAL_OBJECT');
        }
        await this.assertDeletionGuard([this.guardOriginForNode(existing)]);
        if (input.content !== undefined && isImmutableEpisodeContent(existing)) {
          // P1b-1：原始 episode/observation content 整体不可变（不只是正文文本）；
          // 修正必须写新 episode + supersede/retire。capability 422 与本入口一致。
          throw new ValidationError('episode/observation content 不可变', {
            id: input.id,
            kind: semanticKindOf(existing),
            code: 'immutable_content',
          });
        }
        if (input.validTo !== undefined) {
          if (typeof input.validTo !== 'number' || !Number.isFinite(input.validTo)) {
            throw new ValidationError('validTo 必须是有限数字', { id: input.id, validTo: input.validTo });
          }
          if (existing.type !== 'fact') {
            throw new ValidationError('validTo 仅适用于 fact 记录', {
              id: input.id,
              type: existing.type,
              code: 'temporal_update_unsupported',
            });
          }
          const validFrom = existing.validFrom ?? 0;
          if (input.validTo < validFrom) {
            throw new ValidationError('validTo 早于 validFrom', {
              id: input.id,
              validFrom,
              validTo: input.validTo,
            });
          }
          const currentValidTo = existing.validTo ?? OPEN_VALID_TO;
          if (currentValidTo <= Date.now() && input.validTo > currentValidTo) {
            throw new ValidationError('已结束的事实不能重新打开', {
              id: input.id,
              code: 'temporal_resurrection',
              validTo: currentValidTo,
            });
          }
        }
        if (input.metadata !== undefined
          && Object.prototype.hasOwnProperty.call(input.metadata, MEMORY_ENVELOPE_METADATA_KEY)
          && input.metadata[MEMORY_ENVELOPE_METADATA_KEY]
            !== (existing.metadata as Record<string, unknown> | undefined)?.[MEMORY_ENVELOPE_METADATA_KEY]) {
          throw new ValidationError('metadata 含受保护字段', {
            id: input.id,
            field: MEMORY_ENVELOPE_METADATA_KEY,
          });
        }
        const contentChanged = input.content !== undefined
          && canonicalJson(input.content) !== canonicalJson(existing.content ?? {});
        const metadata = normalizeUpdateMetadataForWrite(
          existing,
          input,
          buildUpdateMetadata(existing, input.metadata, contentChanged),
          contentChanged,
        );
        // AB：单条记录更新的内容/metadata/tags/validTo 全部合入同一 commitDurableBatch。
        const batch = this.mebular.graph.createMutationBatch();
        let node = existing;
        if (contentChanged || metadata !== undefined) {
          const updated = await batch.updateNode(input.id, {
            ...(contentChanged ? { content: input.content } : {}),
            ...(metadata !== undefined ? { metadata } : {}),
          });
          if (!updated) return null;
          node = updated;
        }
        if (input.tags !== undefined) {
          const currentTags = (await batch.getNode(input.id))?.tags ?? existing.tags ?? [];
          const nextTags = uniqueStrings(input.tags);
          for (const tag of currentTags) {
            if (!nextTags.includes(tag)) {
              node = (await batch.removeTag(input.id, tag)) ?? node;
            }
          }
          for (const tag of nextTags) {
            if (!currentTags.includes(tag)) {
              node = (await batch.addTag(input.id, tag)) ?? node;
            }
          }
        }
        if (input.validTo !== undefined && input.validTo !== (existing.validTo ?? OPEN_VALID_TO)) {
          const current = await batch.getNode(input.id);
          const updated = await batch.updateNodeValidity(
            input.id,
            input.validTo,
            undefined,
            current?.updatedAt ?? node.updatedAt,
          );
          if (!updated) {
            const currentStored = await this.mebular.graph.getNode(input.id);
            if (!currentStored || currentStored.deletedAt) return null;
            throw new ValidationError('更新 validTo 时发生并发修改', {
              id: input.id,
              currentUpdatedAt: currentStored.updatedAt,
            });
          }
          node = updated;
        }
        const mutated = !batch.isEmpty;
        if (mutated) {
          const committed = await batch.commit(permit, 'memory_update_record');
          node = committed.nodes.find((entry) => entry.id === input.id) ?? node;
        }
        if (!mutated) return { node, vectorIndexed: true };
        const vectorIndexed = await this.memory.indexNode(input.id, {
          tolerateFailure: options.tolerateVectorIndexFailure === true,
        });
        node = (await this.mebular.graph.getNode(input.id)) ?? node;
        return { node, vectorIndexed };
      } finally {
        // contentHash / metadata 或索引异常时也必须失效，避免旧缓存残留。
        this.invalidateContentHashIndex([namespace]);
      }
    });
  }

  /**
   * 记录级修正：结束旧 fact 的 `validTo`，并写 `supersedes` 边。
   * 旧记录、详情、墓碑语义都保留；默认 query/recall 不再把它当当前事实。
   *
   * 生命周期状态与 validTo 在同一条 `node_updated` 中落库；已 retired 或已被
   * 其他记录 supersede 的目标跳过，避免覆盖审计链。同一新记录的重放只保证
   * 幂等，不移动既有 validTo。
   */
  async supersedeRecords(
    ids: string[],
    options: SupersedeRecordsOptions,
  ): Promise<SupersedeRecordsResult> {
    return this.withPermit(options?.permit, (permit) => this.supersedeRecordsAuthorized(ids, options, permit));
  }

  private async supersedeRecordsAuthorized(
    ids: string[],
    options: SupersedeRecordsOptions,
    permit: WritePermit,
  ): Promise<SupersedeRecordsResult> {
    const result: SupersedeRecordsResult = { superseded: [], skipped: [] };
    if (!Array.isArray(ids) || ids.length === 0) return result;
    if (typeof options.validTo !== 'number' || !Number.isFinite(options.validTo)) {
      throw new ValidationError('validTo 必须是有限数字', { validTo: options.validTo });
    }
    const uniqueIds = [...new Set(ids)];
    const now = options.now ?? Date.now();
    const initialTargets = await Promise.all(uniqueIds.map((id) => this.mebular.graph.getNode(id)));
    const initialNewRecord = await this.mebular.graph.getNode(options.supersededBy);
    const namespaces = [...initialTargets, initialNewRecord]
      .filter((node): node is Node => node !== undefined && node !== null)
      .map((node) => normalizeNamespace(node.namespace));

    return this.withWriteLocks(namespaces, async () => {
      const newRecord = await this.mebular.graph.getNode(options.supersededBy);
      const replacementActive = Boolean(newRecord)
        && !newRecord!.deletedAt
        && !isInternalNode(newRecord)
        && newRecord!.type === 'fact'
        && this.isActiveContentHashNode(newRecord, now);
      if (!replacementActive) {
        // fail-closed：replacement 缺失/墓碑/内部/非 fact/retired/superseded/过期时，
        // 不得标记旧记录，也不得建 supersedes 边。
        for (const id of uniqueIds) result.skipped.push(id);
        this.invalidateContentHashIndex(namespaces);
        return result;
      }
      // AB：全部 old fact 生命周期更新 + supersedes 边合入同一 commitDurableBatch。
      const batch = this.mebular.graph.createMutationBatch();
      const supersededIds: string[] = [];
      for (const id of uniqueIds) {
        const node = await this.mebular.graph.getNode(id);
        if (!node || node.deletedAt || isInternalNode(node) || node.type !== 'fact') {
          result.skipped.push(id);
          continue;
        }
        const metadata = (node.metadata ?? {}) as Record<string, unknown>;
        const lifecycleState = metadata.lifecycleState;
        const alreadyMarked = metadata.supersededBy === options.supersededBy;
        if (lifecycleState === 'retired' || lifecycleState === 'merged' || lifecycleState === 'deleted'
          || typeof metadata.retiredAt === 'number') {
          result.skipped.push(id);
          continue;
        }
        if (lifecycleState === 'superseded') {
          if (!alreadyMarked) {
            result.skipped.push(id);
            continue;
          }
        } else if (typeof lifecycleState === 'string' && lifecycleState !== 'active') {
          result.skipped.push(id);
          continue;
        }
        if (typeof metadata.supersededBy === 'string' && !alreadyMarked) {
          result.skipped.push(id);
          continue;
        }
        const currentValidTo = node.validTo ?? OPEN_VALID_TO;
        const target = Math.min(currentValidTo, options.validTo);
        if (target < (node.validFrom ?? 0)) {
          result.skipped.push(id);
          continue;
        }
        if (!alreadyMarked) {
          const patch: Record<string, unknown> = {
            lifecycleState: 'superseded',
            supersededBy: options.supersededBy,
            supersededAt: typeof metadata.supersededAt === 'number' ? metadata.supersededAt : now,
            previousValidTo: currentValidTo,
            ...(options.reason !== undefined ? { supersededReason: options.reason } : {}),
            ...(options.actor !== undefined ? { supersededByActor: options.actor } : {}),
          };
          const updated = await batch.updateNodeValidity(id, target, patch, node.updatedAt);
          if (!updated) {
            const current = await this.mebular.graph.getNode(id);
            if (!current || current.deletedAt || current.updatedAt !== node.updatedAt) {
              result.skipped.push(id);
              continue;
            }
            throw new ValidationError('supersede 更新 validTo 时发生并发修改', {
              id,
              currentUpdatedAt: current.updatedAt,
            });
          }
        }
        const existingEdge = await this.mebular.graph.listEdges({
          source: options.supersededBy,
          target: id,
          relation: EdgeTypes.SUPERSEDES,
          limit: 1,
        });
        if (existingEdge.length === 0) {
          await batch.createEdge(options.supersededBy, id, EdgeTypes.SUPERSEDES);
        }
        supersededIds.push(id);
      }
      if (!batch.isEmpty) {
        await batch.commit(permit, 'memory_supersede_records');
      }
      result.superseded.push(...supersededIds);
      // 生命周期 metadata 变化后索引必须失效；下一批写入重新懒扫描。
      this.invalidateContentHashIndex(namespaces);
      return result;
    });
  }

  /**
   * RETIRE：逻辑失效，无替代记录。
   *
   * - fact/preference/legacy observation fact：`validTo=retiredAt` + lifecycle metadata；
   * - episode/skill/entity（含新 observation episode）：metadata-only，不改 validTo，
   *   保留 archivedAt 等既有 metadata；
   * - 默认召回排除；`includeHistory` 可返回；fact 的 `asOf < retiredAt` 仍可按
   *   valid-time 历史返回，非 fact 的 asOf 不回卷 lifecycle；
   * - 幂等：重复 retire（含 legacy retiredAt/supersededBy）进入 skipped，不产生新事件；
   * - 已 superseded/merged 的目标跳过；
   * - 不物理删除，不新增边。
   */
  async retireRecords(
    ids: string[],
    options: RetireRecordsOptions,
  ): Promise<RetireRecordsResult> {
    return this.withPermit(options?.permit, (permit) => this.retireRecordsAuthorized(ids, options, permit));
  }

  private async retireRecordsAuthorized(
    ids: string[],
    options: RetireRecordsOptions,
    permit: WritePermit,
  ): Promise<RetireRecordsResult> {
    const result: RetireRecordsResult = { retired: [], skipped: [] };
    if (!Array.isArray(ids) || ids.length === 0) return result;
    const uniqueIds = [...new Set(ids)];
    const now = options.now ?? Date.now();
    const initialTargets = await Promise.all(uniqueIds.map((id) => this.mebular.graph.getNode(id)));
    const namespaces = initialTargets
      .filter((node): node is Node => node !== null)
      .map((node) => normalizeNamespace(node.namespace));

    return this.withWriteLocks(namespaces, async () => {
      const guardNodes = await Promise.all(uniqueIds.map((id) => this.mebular.graph.getNode(id)));
      await this.assertDeletionGuard(
        guardNodes
          .filter((node): node is Node => node !== null && node !== undefined && !node.deletedAt && !isInternalNode(node))
          .map((node) => this.guardOriginForNode(node)),
      );
      // AB：多 id retire 合入同一 commitDurableBatch。
      const batch = this.mebular.graph.createMutationBatch();
      const retiredIds: string[] = [];
      for (const id of uniqueIds) {
        const node = await this.mebular.graph.getNode(id);
        if (!node || node.deletedAt || isInternalNode(node) || !isRetirableNode(node)) {
          result.skipped.push(id);
          continue;
        }
        const metadata = (node.metadata ?? {}) as Record<string, unknown>;
        if (isLifecycleInactive(node)) {
          result.skipped.push(id);
          continue;
        }
        const patch: Record<string, unknown> = {
          lifecycleState: 'retired',
          retiredAt: now,
          ...(options.actor !== undefined ? { retiredBy: options.actor } : {}),
          ...(options.reason !== undefined ? { retiredReason: options.reason } : {}),
          ...(options.marker ? { idempotency: options.marker } : {}),
        };
        if (node.type === 'fact') {
          const currentValidTo = node.validTo ?? OPEN_VALID_TO;
          const target = Math.min(currentValidTo, now);
          if (target < (node.validFrom ?? 0)) {
            result.skipped.push(id);
            continue;
          }
          const updated = await batch.updateNodeValidity(id, target, patch, node.updatedAt);
          if (!updated) {
            const current = await this.mebular.graph.getNode(id);
            if (!current || current.deletedAt || current.updatedAt !== node.updatedAt) {
              result.skipped.push(id);
              continue;
            }
            throw new ValidationError('retire 更新 validTo 时发生并发修改', {
              id,
              currentUpdatedAt: current.updatedAt,
            });
          }
        } else {
          const updated = await batch.updateNode(id, { metadata: { ...metadata, ...patch } });
          if (!updated) {
            result.skipped.push(id);
            continue;
          }
        }
        retiredIds.push(id);
      }
      if (!batch.isEmpty) await batch.commit(permit, 'memory_retire_records');
      result.retired.push(...retiredIds);
      this.invalidateContentHashIndex(namespaces);
      return result;
    });
  }

  /**
   * 生命周期 validity 写入的 CAS 收口：锁内已重读；若仍因删除/其他写者更新导致
   * updateFactValidity 失败，则按 skip 处理（不把旧判断覆盖回去），其余错误继续抛。
   */
  private async applyLifecycleValidity(
    id: string,
    validTo: number,
    metadata: Record<string, unknown>,
    expectedUpdatedAt: number,
    permit: WritePermit,
  ): Promise<'applied' | 'skipped'> {
    try {
      await this.memory.updateFactValidity(id, validTo, metadata, expectedUpdatedAt, permit);
      return 'applied';
    } catch (error) {
      const current = await this.mebular.graph.getNode(id);
      if (!current || current.deletedAt || current.updatedAt !== expectedUpdatedAt) {
        return 'skipped';
      }
      throw error;
    }
  }

  /** `SUPERSEDES` 边（new → old）；幂等，随现有边事件同步。 */
  private async ensureSupersedesEdge(sourceId: string, targetId: string, permit: WritePermit): Promise<void> {
    const existing = await this.mebular.graph.listEdges({
      source: sourceId,
      target: targetId,
      relation: EdgeTypes.SUPERSEDES,
      limit: 1,
    });
    if (existing.length > 0) return;
    await this.mebular.graph.createEdge(sourceId, targetId, EdgeTypes.SUPERSEDES, undefined, undefined, permit);
  }

  private async validateDetailWrite(
    input: DetailWriteInput,
    index: number,
    now: number,
    userId: string,
    trustedDetailAuthority = false,
  ): Promise<DetailWritePlan> {
    if (!isRecord(input)) throw detailValidationError(index, 'item', 'item 必须是对象');
    const raw = input as unknown as Record<string, unknown>;
    if (typeof raw.domain !== 'string' || raw.domain.trim() === '') {
      throw detailValidationError(index, 'domain', 'domain 必填');
    }
    const domain = raw.domain.trim();
    if (domain.length > 128 || domain.startsWith('__')) {
      throw detailValidationError(index, 'domain', 'domain 非法', { domain });
    }
    if (!isDetailKind(raw.detailKind)) {
      throw detailValidationError(index, 'detailKind', 'detailKind 非法');
    }
    if (typeof raw.text !== 'string' || raw.text.trim() === '') {
      throw detailValidationError(index, 'text', 'text 必须是非空字符串');
    }
    if (detailTextBytes(raw.text) > MAX_DETAIL_TEXT_BYTES) {
      throw new ValidationError(`text 超过 ${MAX_DETAIL_TEXT_BYTES} 字节`, {
        index,
        field: 'text',
        maxBytes: MAX_DETAIL_TEXT_BYTES,
      });
    }
    const contentHash = detailContentHash(raw.text);
    if (raw.contentHash !== undefined && raw.contentHash !== contentHash) {
      throw detailValidationError(index, 'contentHash', 'contentHash 必须等于 sha256(text)', {
        expected: contentHash,
      });
    }
    if (raw.mime !== undefined && !isDetailMime(raw.mime)) {
      throw detailValidationError(index, 'mime', 'mime 非法');
    }
    if (raw.role !== undefined && !isDetailRole(raw.role)) {
      throw detailValidationError(index, 'role', 'role 非法');
    }
    if (raw.detailKind === 'raw_chunk' && raw.role === undefined) {
      throw detailValidationError(index, 'role', 'raw_chunk 需要 role');
    }
    if (raw.role === 'tool' && raw.detailKind !== 'tool_output') {
      throw detailValidationError(index, 'detailKind', 'tool role 必须使用 tool_output');
    }
    if (raw.detailKind === 'tool_output' && raw.role !== undefined && raw.role !== 'tool') {
      throw detailValidationError(index, 'role', 'tool_output 必须使用 tool role');
    }
    if (raw.messageId !== undefined
      && (typeof raw.messageId !== 'string' || raw.messageId.length > MAX_DETAIL_MESSAGE_ID_CHARS)) {
      throw detailValidationError(index, 'messageId', `messageId 需为 1–${MAX_DETAIL_MESSAGE_ID_CHARS} 字符`);
    }
    const chunkIndex = raw.chunkIndex === undefined ? 0 : raw.chunkIndex;
    if (typeof chunkIndex !== 'number' || !Number.isInteger(chunkIndex) || chunkIndex < 0) {
      throw detailValidationError(index, 'chunkIndex', 'chunkIndex 必须是非负整数');
    }
    if (raw.turn !== undefined
      && (typeof raw.turn !== 'number' || !Number.isInteger(raw.turn) || raw.turn < 0)) {
      throw detailValidationError(index, 'turn', 'turn 必须是非负整数');
    }

    let provenanceInput = isRecord(raw.provenance) ? { ...raw.provenance } : {};
    if (raw.provenance !== undefined && raw.provenance !== null && !isRecord(raw.provenance)) {
      throw detailValidationError(index, 'provenance', 'provenance 必须是对象');
    }
    if (trustedDetailAuthority) {
      delete provenanceInput.provenanceAuthority;
      delete provenanceInput.provenanceOrigin;
    } else {
      provenanceInput = sanitizeUntrustedProvenance(provenanceInput, { detail: true }).provenance;
    }
    let threadId: string | undefined;
    if (raw.threadId !== undefined && raw.threadId !== null && typeof raw.threadId !== 'string') {
      throw detailValidationError(index, 'threadId', 'threadId 必须是字符串');
    }
    if (typeof raw.threadId === 'string') threadId = raw.threadId;
    else if (typeof provenanceInput.threadId === 'string') threadId = provenanceInput.threadId;
    if (domain.startsWith('task:')) {
      const expected = domain.slice('task:'.length);
      if (threadId !== undefined && threadId !== expected) {
        throw detailValidationError(index, 'threadId', 'task 域详情 threadId 必须与域一致', {
          domain,
          expected,
        });
      }
      threadId = expected;
    }
    if (threadId !== undefined && !THREAD_ID_PATTERN.test(threadId)) {
      throw detailValidationError(index, 'threadId', 'threadId 格式非法');
    }
    if (typeof provenanceInput.threadId === 'string'
      && threadId !== undefined
      && provenanceInput.threadId !== threadId) {
      throw detailValidationError(index, 'provenance.threadId', 'provenance.threadId 与详情 threadId 不一致');
    }
    const provenance: Record<string, unknown> = {
      source: 'runtime',
      writerType: 'system',
      writerId: 'system',
      extractor: 'heuristic',
      model: null,
      version: '0.3.0',
      deviceId: null,
      hostId: null,
      threadId: threadId ?? null,
      agentId: null,
      agentName: null,
      messageIds: [],
      rawChunkIds: [],
      confirmation: 'none',
      at: now,
      ...provenanceInput,
    };
    provenance.threadId = threadId ?? provenance.threadId ?? null;

    if (!Array.isArray(raw.recordIds) || raw.recordIds.length === 0) {
      throw detailValidationError(index, 'recordIds', 'recordIds 必须是非空数组');
    }
    if (raw.recordIds.length > MAX_DETAIL_RECORD_IDS) {
      throw detailValidationError(index, 'recordIds', `recordIds 最多 ${MAX_DETAIL_RECORD_IDS} 项`);
    }
    const recordIds: string[] = [];
    for (const entry of raw.recordIds) {
      if (typeof entry !== 'string' || entry.length === 0 || entry.length > 128) {
        throw detailValidationError(index, 'recordIds', 'recordIds 含非法节点 id');
      }
      if (recordIds.includes(entry)) continue;
      const target = await this.mebular.graph.getNode(entry);
      if (!target || target.deletedAt) {
        throw detailValidationError(index, 'recordIds', 'recordIds 指向的记录不存在或已删除', { id: entry });
      }
      if (isInternalNode(target)) {
        const internalKind = target.metadata?.internalObject && typeof target.metadata.internalObject === 'object'
          ? (target.metadata.internalObject as { kind?: unknown }).kind
          : null;
        if (internalKind !== 'context_checkpoint' && internalKind !== 'detail_record') {
          throw detailValidationError(index, 'recordIds', 'recordIds 不能指向该内部对象', { id: entry });
        }
      }
      const targetDomain = domainOfNamespace(target.namespace);
      if (targetDomain !== domain) {
        throw detailValidationError(index, 'recordIds', 'recordIds 必须与详情同域', {
          id: entry,
          domain,
          recordDomain: targetDomain,
        });
      }
      recordIds.push(entry);
    }
    if (recordIds.length === 0) {
      throw detailValidationError(index, 'recordIds', '没有可链接的记录；详情不应写入');
    }

    const retentionClass: DetailRetentionClass = raw.retentionClass === undefined
      ? 'conversation'
      : raw.retentionClass as DetailRetentionClass;
    if (!isDetailRetentionClass(retentionClass)) {
      throw detailValidationError(index, 'retentionClass', 'retentionClass 非法');
    }
    let expiresAt: number;
    try {
      if (raw.expiresAt !== undefined && raw.expiresAt !== null
        && (typeof raw.expiresAt !== 'number' || !Number.isFinite(raw.expiresAt) || raw.expiresAt < 0)) {
        throw new RangeError('expiresAt 必须是非负有限数字');
      }
      expiresAt = resolveDetailExpiresAt(
        retentionClass,
        typeof raw.expiresAt === 'number' ? raw.expiresAt : undefined,
        now,
      );
    } catch (error) {
      throw detailValidationError(index, 'expiresAt', (error as Error).message);
    }

    const owner = deriveDetailOwner(domain, { userId });
    if (raw.ownerType !== undefined && raw.ownerType !== owner.ownerType) {
      throw detailValidationError(index, 'ownerType', 'ownerType 与服务端推导不一致', {
        expected: owner.ownerType,
      });
    }
    if (raw.ownerId !== undefined && raw.ownerId !== owner.ownerId) {
      throw detailValidationError(index, 'ownerId', 'ownerId 与服务端推导不一致', {
        expected: owner.ownerId,
      });
    }

    let clientItemId: string | undefined;
    if (raw.clientItemId !== undefined) {
      if (typeof raw.clientItemId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(raw.clientItemId)) {
        throw detailValidationError(index, 'clientItemId', 'clientItemId 格式非法');
      }
      clientItemId = raw.clientItemId;
    }

    const safeMetadata: Record<string, unknown> = isRecord(raw.metadata) ? { ...raw.metadata } : {};
    if (raw.metadata !== undefined && raw.metadata !== null && !isRecord(raw.metadata)) {
      throw detailValidationError(index, 'metadata', 'metadata 必须是对象');
    }
    if (raw.redaction !== undefined && raw.redaction !== null && !isRecord(raw.redaction)) {
      throw detailValidationError(index, 'redaction', 'redaction 必须是对象');
    }
    for (const key of Object.keys(safeMetadata)) {
      if (DETAIL_PROTECTED_METADATA_KEYS.has(key)) {
        throw detailValidationError(index, `metadata.${key}`, 'metadata 含受保护字段', { field: key });
      }
    }

    const content = buildDetailContent({
      ...input,
      detailKind: raw.detailKind,
      text: raw.text,
      mime: raw.mime as DetailWriteInput['mime'],
      role: raw.role as DetailWriteInput['role'],
      messageId: raw.messageId as string | undefined,
      chunkIndex,
      turn: raw.turn as number | undefined,
      threadId: threadId ?? undefined,
      recordIds,
      redaction: normalizeRedaction(input.redaction),
      retentionClass,
    }, {
      contentHash,
      expiresAt,
      threadId: threadId ?? null,
    });

    const isB1DetailProvenance = provenance.evidenceVersion === 1
      || Array.isArray(provenance.spans)
      || Array.isArray(provenance.evidenceRefs);
    return {
      index,
      domain,
      detailKind: raw.detailKind,
      text: raw.text,
      contentHash,
      chunkIndex,
      threadId: threadId ?? null,
      recordIds,
      retentionClass,
      expiresAt,
      ownerType: owner.ownerType,
      ownerId: owner.ownerId,
      content,
      provenance,
      safeMetadata,
      ...(trustedDetailAuthority && isB1DetailProvenance ? { trustedAuthority: 'local-attested' as const } : {}),
      ...(clientItemId !== undefined ? { clientItemId } : {}),
    };
  }

  private detailMetadata(plan: DetailWritePlan): Record<string, unknown> {
    return {
      internal: true,
      internalObject: {
        schema: 1,
        kind: 'detail_record',
        detailKind: plan.detailKind,
        ...(plan.threadId !== null ? { threadId: plan.threadId } : {}),
        recordIds: [...plan.recordIds],
        contentHash: plan.contentHash,
        expiresAt: plan.expiresAt,
      },
      provenance: plan.provenance,
      ...(plan.trustedAuthority ? { [PROVENANCE_AUTHORITY_METADATA_KEY]: plan.trustedAuthority } : {}),
      ...(plan.clientItemId !== undefined ? { clientItemId: plan.clientItemId } : {}),
      ...plan.safeMetadata,
    };
  }

  private async detailNodes(): Promise<Node[]> {
    let nodes: Node[];
    try {
      nodes = await this.mebular.graph.listNodes({ type: DETAIL_NODE_TYPE });
    } catch {
      nodes = [];
    }
    if (nodes.length === 0) {
      nodes = await this.allStorageNodes();
    }
    const seen = new Set<string>();
    const out: Node[] = [];
    for (const node of nodes) {
      if (!isDetailNode(node) || seen.has(node.id)) continue;
      seen.add(node.id);
      out.push(node);
    }
    return out;
  }

  private planDetailQuota(
    plan: DetailWritePlan,
    live: Node[],
    limits: DetailQuotaLimits,
  ): Node[] {
    const incoming = detailTextBytes(plan.text);
    const remaining = [...live];
    const evictedNodes: Node[] = [];
    const usageWhere = (predicate: (node: Node) => boolean): number =>
      remaining.reduce((sum, node) => sum + (predicate(node) ? detailBytes(node) : 0), 0);
    const domainUsage = (domain: string): number =>
      usageWhere((node) => domainOfNamespace(node.namespace) === domain);
    const threadUsage = (threadId: string): number =>
      usageWhere((node) => {
        const content = isRecord(node.content) ? node.content : {};
        return content.threadId === threadId;
      });
    const evictionPriority = (node: Node): number => {
      const retention = detailRetentionClass(node);
      if (retention === 'tool_output') return 0;
      if (retention === 'conversation') return 1;
      return 2;
    };

    const evictOldest = (
      scope: 'domain' | 'cloud' | 'thread',
      limit: number,
      used: () => number,
      matcher: (node: Node) => boolean,
      extra: Record<string, unknown>,
    ): void => {
      while (used() + incoming > limit) {
        const domainBytes = new Map<string, number>();
        if (scope === 'cloud') {
          for (const node of remaining) {
            const domain = domainOfNamespace(node.namespace);
            domainBytes.set(domain, (domainBytes.get(domain) ?? 0) + detailBytes(node));
          }
        }
        const candidates = remaining
          .filter((node) => !node.deletedAt && matcher(node) && evictionPriority(node) < 2)
          .sort((a, b) => {
            if (scope === 'cloud') {
              // 单云总量：按域公平淘汰（当前占用最大的域先让出空间）。
              const aDomain = domainOfNamespace(a.namespace);
              const bDomain = domainOfNamespace(b.namespace);
              const bytesDelta = (domainBytes.get(bDomain) ?? 0) - (domainBytes.get(aDomain) ?? 0);
              if (bytesDelta !== 0) return bytesDelta;
            }
            const priorityDelta = evictionPriority(a) - evictionPriority(b);
            if (priorityDelta !== 0) return priorityDelta;
            return (a.createdAt ?? 0) - (b.createdAt ?? 0) || String(a.id).localeCompare(String(b.id));
          });
        const candidate = candidates[0];
        if (!candidate) {
          throw new DetailQuotaError('详情配额超限且无法淘汰', {
            ...extra,
            limitBytes: limit,
            usedBytes: used(),
            requiredBytes: used() + incoming,
            evicted: [],
          });
        }
        const position = remaining.indexOf(candidate);
        if (position >= 0) remaining.splice(position, 1);
        evictedNodes.push(candidate);
      }
    };

    evictOldest(
      'domain',
      limits.domainBytes,
      () => domainUsage(plan.domain),
      (node) => domainOfNamespace(node.namespace) === plan.domain,
      { scope: 'domain', domain: plan.domain },
    );
    evictOldest(
      'cloud',
      limits.cloudBytes,
      () => usageWhere(() => true),
      () => true,
      { scope: 'cloud' },
    );
    if (plan.threadId !== null) {
      evictOldest(
        'thread',
        limits.threadBytes,
        () => threadUsage(plan.threadId!),
        (node) => {
          const content = isRecord(node.content) ? node.content : {};
          return content.threadId === plan.threadId;
        },
        { scope: 'thread', threadId: plan.threadId },
      );
    }
    live.splice(0, live.length, ...remaining);
    return evictedNodes;
  }

  private async tombstoneDetailInBatch(
    batch: GraphMutationBatch,
    node: Node,
    reason: DetailDeleteReason,
    marker?: Record<string, unknown>,
    deletionOpts?: { deletedAt?: number; deletionOriginV1?: Record<string, unknown> },
  ): Promise<boolean> {
    const current = (await batch.getNode(node.id)) ?? node;
    if (current.deletedAt) return false;
    const metadata = {
      ...(isRecord(current.metadata) ? current.metadata : {}),
      deletedReason: reason,
      ...(marker ? { idempotency: marker } : {}),
    };
    await batch.updateNode(node.id, { metadata });
    if (deletionOpts && (deletionOpts.deletedAt !== undefined || deletionOpts.deletionOriginV1)) {
      return batch.deleteNode(node.id, {
        ...(deletionOpts.deletedAt !== undefined ? { deletedAt: deletionOpts.deletedAt } : {}),
        ...(deletionOpts.deletionOriginV1 ? { data: { deletionOriginV1: deletionOpts.deletionOriginV1 } } : {}),
      });
    }
    return batch.deleteNode(node.id);
  }

  private canGovernDetail(
    actorType: 'agent' | 'user' | 'system',
    agentId: string | undefined,
    node: Node,
  ): boolean {
    if (actorType === 'user' || actorType === 'system') return true;
    if (actorType !== 'agent' || typeof agentId !== 'string') return false;
    if (domainOfNamespace(node.namespace) !== `agent:${agentId}`) return false;
    const provenance = isRecord(node.metadata?.provenance) ? node.metadata.provenance : {};
    return provenance.writerId === agentId;
  }

  private async cascadeDetailTombstones(recordIds: string[], permit: WritePermit): Promise<string[]> {
    const deletedIds = new Set(recordIds);
    if (deletedIds.size === 0) return [];
    const batch = this.mebular.graph.createMutationBatch();
    const detailsDeleted: string[] = [];
    for (const detail of await this.detailNodes()) {
      if (detail.deletedAt) continue;
      const refs = detailRecordIds(detail);
      if (!refs.some((id) => deletedIds.has(id))) continue;
      let hasLiveOther = false;
      for (const otherId of refs) {
        if (deletedIds.has(otherId)) continue;
        const other = await this.mebular.graph.getNode(otherId);
        if (!other || other.deletedAt) continue;
        const internalKind = other.metadata?.internalObject && typeof other.metadata.internalObject === 'object'
          ? (other.metadata.internalObject as { kind?: unknown }).kind
          : null;
        if (!isInternalNode(other)
          || internalKind === 'context_checkpoint'
          || internalKind === 'detail_record') {
          hasLiveOther = true;
          break;
        }
      }
      if (hasLiveOther) {
        const removedIds = refs.filter((id) => deletedIds.has(id));
        if (removedIds.length > 0) {
          const currentDetail = (await batch.getNode(detail.id)) ?? detail;
          let nextContent = isRecord(currentDetail.content) ? currentDetail.content : {};
          let nextMetadata = isRecord(currentDetail.metadata) ? currentDetail.metadata : {};
          for (const removedId of removedIds) {
            const updated = removeRecordRefsFromDetailMetadata(nextContent, nextMetadata, removedId);
            nextContent = updated.content;
            nextMetadata = updated.metadata;
          }
          await batch.updateNode(detail.id, { content: nextContent, metadata: nextMetadata });
        }
        continue;
      }
      if (await this.tombstoneDetailInBatch(batch, detail, 'record_deleted')) {
        detailsDeleted.push(detail.id);
      }
    }
    if (!batch.isEmpty) {
      batch.precheckLimits();
      await batch.commit(permit, 'memory_cascade_detail_tombstones');
    }
    return detailsDeleted;
  }

  private async allStorageNodes(): Promise<Node[]> {
    return this.mebular.storage.listNodes();
  }

  private async snapshot(): Promise<{ nodes: Node[]; edges: Edge[] }> {
    const [nodes, edges] = await Promise.all([
      this.allStorageNodes(),
      this.mebular.storage.listEdges(),
    ]);
    return { nodes, edges };
  }

  /**
   * 每次 query/search 只解析一次 filters.entity，并把同一结果用于所有候选通道与最终过滤。
   *
   * 只在当前请求可见的 eligible entity 集合中解析 name/alias/entityKey：namespace、
   * 墓碑、内部对象与归档规则均由 listByType 统一执行。唯一实体命中才展开全部 alias
   * keys；无命中或歧义命中都只保留 normalized literal，绝不跨实体合并或选边。
   */
  private async resolveEntityFilterKeys(
    entityFilter: string | null | undefined,
    options: { includeArchived: boolean; namespace?: NamespaceFilter },
  ): Promise<ReadonlySet<string> | undefined> {
    if (entityFilter === undefined) return undefined;
    const literal = normalizeEntityKey(entityFilter);
    // 空串、空白、纯包围标点与运行时 null 都不能变成“匹配所有 fact”的通配符。
    if (!literal) return new Set<string>();

    let entities: Node[];
    try {
      entities = (await this.memory.listByType('entity', {
        includeArchived: options.includeArchived,
        ...(options.namespace !== undefined ? { namespace: options.namespace } : {}),
      })).filter((entity) => !isLifecycleInactive(entity));
    } catch {
      // alias 索引读取失败时稳定退回 literal，不阻断原有读路径，也不猜测实体。
      return new Set([literal]);
    }

    const matches = entities.filter((entity) => entityAliasKeys(entity).includes(literal));
    if (matches.length !== 1) return new Set([literal]);
    return new Set([literal, ...entityAliasKeys(matches[0]!)]);
  }

  private passFilters(
    node: Node,
    query: MemoryQuery,
    entityFilterKeys: ReadonlySet<string> | undefined,
  ): boolean {
    return matchesQueryRecordFilters(node, query.filters, entityFilterKeys);
  }
}

/** 读路径共用的标签/时间窗/entity/minConfidence/namespace 过滤。 */
function matchesQueryRecordFilters(
  node: Node,
  filters: {
    tags?: string[];
    createdAfter?: number;
    createdBefore?: number;
    entity?: string;
    minConfidence?: number;
    namespace?: string | string[];
  } | undefined,
  entityFilterKeys: ReadonlySet<string> | undefined,
): boolean {
  if (!filters) return true;
  if (!matchesNamespace(node.namespace, filters.namespace)) {
    return false;
  }
  if (filters.tags?.length && !filters.tags.every((tag) => (node.tags ?? []).includes(tag))) {
    return false;
  }
  if (filters.createdAfter !== undefined && node.createdAt < filters.createdAfter) {
    return false;
  }
  if (filters.createdBefore !== undefined && node.createdAt > filters.createdBefore) {
    return false;
  }
  if (entityFilterKeys !== undefined && node.type === 'fact') {
    const content = (node as FactNode).content;
    const subject = normalizeEntityKey(content.subject);
    const object = normalizeEntityKey(content.object);
    // filters.entity 只约束 fact；entity/episode/skill 等节点保持既有行为。
    if (!entityFilterKeys.has(subject) && !entityFilterKeys.has(object)) {
      return false;
    }
  }
  if (filters.minConfidence !== undefined) {
    const confidence = (node.content as { confidence?: number }).confidence;
    if ((confidence ?? 1) < filters.minConfidence) {
      return false;
    }
  }
  return true;
}

// ---------- 写入归一化辅助 ----------

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * fact 是否仍是当前事实：`validFrom <= now < validTo`。
 * 只约束 fact（episode 的 validFrom/validTo 表示发生时间窗，不用于过期过滤）。
 */
function isCurrentlyValidFact(node: Node | null | undefined, now: number): boolean {
  if (!node) return false;
  if (node.type !== 'fact') return true;
  if ((node.validFrom ?? 0) > now) return false;
  return (node.validTo ?? OPEN_VALID_TO) > now;
}

/** 生命周期失效时刻（retiredAt/supersededAt）；legacy 缺时间戳时返回 null（fail-closed）。 */
function lifecycleInactiveSince(node: Node): number | null {
  const metadata = (node.metadata ?? {}) as Record<string, unknown>;
  if (typeof metadata.retiredAt === 'number' && Number.isFinite(metadata.retiredAt)) {
    return metadata.retiredAt;
  }
  if (typeof metadata.supersededAt === 'number' && Number.isFinite(metadata.supersededAt)) {
    return metadata.supersededAt;
  }
  return null;
}

/**
 * 读路径统一 lifecycle 可见性（P1b-2-1）：
 * - active：沿用 fact valid-time 判断；
 * - lifecycle inactive：`includeHistory` 显式返回；fact/preference 还允许
 *   `asOf < retiredAt/supersededAt` 的 valid-time 历史；非 fact 的 asOf 不回卷。
 */
function isReadableAtRecall(node: Node | null | undefined, includeHistory: boolean, asOf: number): boolean {
  if (!node) return false;
  // 显式历史优先于 valid-time 过滤（既有 query/search includeHistory 语义）。
  if (includeHistory) return true;
  if (!isLifecycleInactive(node)) return isCurrentlyValidFact(node, asOf);
  if (node.type !== 'fact') return false;
  if (!isCurrentlyValidFact(node, asOf)) return false;
  const inactiveSince = lifecycleInactiveSince(node);
  return inactiveSince !== null && asOf < inactiveSince;
}

/** RETIRE 覆盖的节点类型：fact/preference/legacy observation fact + episode/skill/entity。 */
function isRetirableNode(node: Node): boolean {
  return node.type === 'fact'
    || node.type === 'episode'
    || node.type === 'skill'
    || node.type === 'entity';
}

/**
 * 原始 episode/observation 的整体 content 不可变（不只是正文文本）。
 * capability `/update` 422 与 core updateRecord 共用同一语义。
 */
function isImmutableEpisodeContent(node: Node): boolean {
  const kind = semanticKindOf(node);
  return kind === 'episode' || kind === 'observation';
}

/**
 * base/0.2 形状可能只有 supersededBy 或 retiredAt，没有 lifecycleState。
 * 这类记录已经发生生命周期转移，不能再被当成 active 参与去重/retire。
 */
function hasLegacyLifecycleTransition(metadata: Record<string, unknown>): boolean {
  return typeof metadata.supersededBy === 'string' || typeof metadata.retiredAt === 'number';
}

/** asOf 只接受有限数字；非法/缺省回落到当前时间（读取失败开放）。 */
function resolveAsOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : Date.now();
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

function optionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function detailValidationError(
  index: number,
  field: string,
  message: string,
  extra?: Record<string, unknown>,
): ValidationError {
  return new ValidationError(message, { index, field, ...(extra ?? {}) });
}

function detailDedupeKey(value: {
  domain: string;
  detailKind: DetailKind;
  contentHash: string;
  chunkIndex: number;
}): string {
  return `content\u0000${value.domain}\u0000${value.detailKind}\u0000${value.contentHash}\u0000${value.chunkIndex}`;
}

function detailClientDedupeKey(domain: string, clientItemId: string): string {
  return `client\u0000${domain}\u0000${clientItemId}`;
}

function detailResultEntry(
  status: 'created' | 'duplicate',
  plan: DetailWritePlan,
  id: string,
): DetailWriteResultEntry {
  return {
    ...(plan.clientItemId !== undefined ? { clientItemId: plan.clientItemId } : {}),
    status,
    id,
    type: DETAIL_NODE_TYPE,
    kind: DETAIL_NODE_TYPE,
    domain: plan.domain,
    detailKind: plan.detailKind,
    contentHash: plan.contentHash,
    ownerType: plan.ownerType,
    ownerId: plan.ownerId,
    ...(status === 'duplicate' ? { duplicate: true } : {}),
  };
}

/** fact/preference 两种外部形状 → 统一三元组（preference 允许 entity/preferenceType/value）。 */
function factContentFrom(content: Record<string, unknown>): {
  subject: string;
  predicate: string;
  object: string;
} {
  return {
    subject: stringValue(content.subject) ?? stringValue(content.entity) ?? '',
    predicate: stringValue(content.predicate) ?? stringValue(content.preferenceType) ?? '',
    object: stringValue(content.object) ?? stringValue(content.value) ?? '',
  };
}

// ---------- contentHash（与 capability 的 canonicalJson/contentHashFor 完全一致） ----------

function contentHashIndexKey(namespace: string, contentHash: string): string {
  return `${namespace}\u0000${contentHash}`;
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry) => canonicalize(entry));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) out[key] = canonicalize(entry);
  }
  return out;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function contentHashFor(
  kind: StructuredMemoryKind,
  content: Record<string, unknown>,
  validFrom?: number,
): string {
  // observation 的节点正文是 episode {episodeType, content}；hash 仍只取语义正文，
  // 与 capability 的 contentHashFor 保持逐字节一致。
  const hashContent = kind === 'observation' && isRecord(content)
    ? { content: content.content }
    : content;
  return `sha256:${createHash('sha256').update(canonicalJson({
    kind,
    content: hashContent,
    ...(validFrom !== undefined ? { validFrom } : {}),
  }), 'utf8').digest('hex')}`;
}

/** 更新 content 时按节点语义 kind 重算 contentHash；不支持的类型返回 undefined。 */
function contentHashForUpdatedNode(node: Node, content: Record<string, unknown>): string | undefined {
  const kind = semanticKindOf(node);
  if (kind !== 'fact'
    && kind !== 'preference'
    && kind !== 'episode'
    && kind !== 'observation'
    && kind !== 'skill'
    && kind !== 'entity') {
    return undefined;
  }
  const metadata = (node.metadata ?? {}) as Record<string, unknown>;
  const validFrom = numberValue(metadata.contentHashValidFrom);
  return structuredContentHash({
    kind,
    content,
    ...(validFrom !== undefined ? { validFrom } : {}),
  });
}

/** 按 capability normalizeWriteContent 的最终形状构造 hash 输入，避免形状差异造出重复。 */
function structuredContentHash(record: StructuredMemoryRecord): string {
  const content = record.content;
  let hashContent: Record<string, unknown>;
  switch (record.kind) {
    case 'fact':
    case 'preference': {
      const confidence = record.confidence ?? numberValue(content.confidence);
      const source = record.source ?? stringValue(content.source);
      hashContent = {
        ...factContentFrom(content),
        ...(confidence !== undefined ? { confidence } : {}),
        ...(source !== undefined ? { source } : {}),
      };
      break;
    }
    case 'observation':
      hashContent = { content: stringValue(content.content) ?? '' };
      break;
    case 'episode': {
      const title = stringValue(content.title);
      const startTime = numberValue(content.startTime);
      const endTime = numberValue(content.endTime);
      const context = stringValue(content.context);
      hashContent = {
        episodeType: stringValue(content.episodeType) ?? 'other',
        content: stringValue(content.content) ?? '',
        ...(title !== undefined ? { title } : {}),
        ...(startTime !== undefined ? { startTime } : {}),
        ...(endTime !== undefined ? { endTime } : {}),
        ...(context !== undefined ? { context } : {}),
      };
      break;
    }
    case 'skill': {
      const steps = optionalStringArray(content.steps);
      const commands = optionalStringArray(content.commands);
      const toolReferences = optionalStringArray(content.toolReferences);
      const prerequisites = optionalStringArray(content.prerequisites);
      const relatedEntities = optionalStringArray(content.relatedEntities);
      hashContent = {
        name: stringValue(content.name) ?? firstLine(stringValue(content.description) ?? ''),
        description: stringValue(content.description) ?? '',
        category: stringValue(content.category) ?? 'general',
        ...(steps !== undefined ? { steps: uniqueStrings(steps) } : {}),
        ...(commands !== undefined ? { commands: uniqueStrings(commands) } : {}),
        ...(toolReferences !== undefined ? { toolReferences: uniqueStrings(toolReferences) } : {}),
        ...(prerequisites !== undefined ? { prerequisites: uniqueStrings(prerequisites) } : {}),
        ...(relatedEntities !== undefined ? { relatedEntities: uniqueStrings(relatedEntities) } : {}),
      };
      break;
    }
    case 'entity': {
      const description = stringValue(content.description);
      hashContent = {
        entityType: stringValue(content.entityType) ?? '',
        name: stringValue(content.name) ?? '',
        ...(description !== undefined ? { description } : {}),
        ...(isRecord(content.properties) ? { properties: content.properties } : {}),
      };
      break;
    }
    default:
      hashContent = content;
  }
  return contentHashFor(
    record.kind,
    hashContent,
    record.contentHashIncludesValidFrom === false ? undefined : record.validFrom,
  );
}

// ---------- 映射（与既有 provider 输出保持同形） ----------

function countsFromDomainStats(list: MemoryDomainStats[]): MemoryStats['counts'] {
  const counts = {
    nodes: 0,
    memoryRecords: 0,
    compacts: 0,
    checkpoints: 0,
    selfRecords: 0,
    details: 0,
    detailBytes: 0,
  };
  for (const entry of list) {
    counts.nodes += entry.count;
    counts.memoryRecords += entry.memoryRecords;
    counts.compacts += entry.internalKinds.compact ?? 0;
    counts.checkpoints += entry.internalKinds.context_checkpoint ?? 0;
    counts.selfRecords += entry.internalKinds.self_record ?? 0;
    counts.details += entry.internalKinds.detail_record ?? 0;
    counts.detailBytes += entry.detailBytes;
  }
  return counts;
}

/** 保留域（`__*`，含 `__policy__`）不是用户记忆域；普通记忆读写不得进入。 */
function isReservedNamespaceNode(node: Pick<Node, 'namespace'>): boolean {
  return domainOfNamespace(node.namespace).startsWith('__');
}

/** 有效用户记忆记录：白名单类型 + 默认 listRecords 可见性（非内部/保留域/归档/墓碑/lifecycle inactive）。 */
function isEffectiveUserMemoryRecord(node: Node): boolean {
  return isUserMemoryRecordNodeType(node.type)
    && !node.deletedAt
    && !isArchived(node)
    && !isInternalNode(node)
    && !isReservedNamespaceNode(node)
    && !isLifecycleInactive(node);
}

/**
 * 统一域聚合：`stats()`、`status()` 与管理面 `namespaceStats()` 共用，避免两套计数规则。
 * `count` = 非内部节点数（排除所有 `metadata.internal === true` / 保留 namespace 节点；
 * 仍含归档/墓碑）；`memoryRecords` 只统计有效用户记忆记录（类型白名单 + 默认 listRecords
 * 可见性，排除归档/墓碑/lifecycle inactive/Fleet 消息、保留域与内部对象），与默认列表
 * total 同口径；`internalObjects`/`internalKinds` 单独观测内部对象/保留域节点，不进入普通域计数。
 */
function domainStatsFromNodes(nodes: Node[], options: { includeReserved: boolean }): MemoryDomainStats[] {
  const domains = new Map<string, MemoryDomainStats>();
  for (const node of nodes) {
    const domain = domainOfNamespace(node.namespace);
    // `__policy__` 与其他 `__*` 保留域不是记忆域；capability 默认不读写。
    if (!options.includeReserved && domain.startsWith('__')) continue;
    let entry = domains.get(domain);
    if (!entry) {
      entry = {
        domain,
        count: 0,
        memoryRecords: 0,
        internalObjects: 0,
        internalKinds: {},
        detailBytes: 0,
        lastUpdatedAt: 0,
      };
      domains.set(domain, entry);
    }
    const reserved = domain.startsWith('__');
    const internal = isInternalNode(node) || reserved;
    if (!internal) entry.count += 1;
    if (isDetailNode(node) && !node.deletedAt) entry.detailBytes += detailBytes(node);
    if (internal) {
      const kind = internalObjectKindOf(node);
      entry.internalObjects += 1;
      if (kind) {
        entry.internalKinds[kind] = (entry.internalKinds[kind] ?? 0) + 1;
      }
    } else if (isEffectiveUserMemoryRecord(node)) {
      entry.memoryRecords += 1;
    }
    entry.lastUpdatedAt = Math.max(
      entry.lastUpdatedAt,
      typeof node.updatedAt === 'number' ? node.updatedAt : 0,
    );
  }
  return [...domains.values()];
}

function internalObjectKindOf(node: Node): string | null {
  const metadata = node.metadata?.internalObject;
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    const kind = (metadata as { kind?: unknown }).kind;
    if (typeof kind === 'string' && kind.length > 0) return kind;
  }
  return node.type ?? null;
}

function toMemory(
  node: Node,
  relevance?: number,
  provenance?: RetrievalProvenance,
): Memory {
  const content = node.content as Record<string, unknown> | undefined;
  const memory: Memory = {
    id: node.id,
    type: node.type,
    content: renderContent(node),
    metadata: {
      createdAt: node.createdAt,
      createdBy: node.createdBy,
      tags: node.tags,
      confidence: content?.confidence as number | undefined,
      source: content?.source as string | undefined,
      validFrom: node.validFrom,
      validTo: node.validTo === 9999999999999 ? undefined : node.validTo,
      namespace: node.namespace,
    },
  };
  if (relevance !== undefined) {
    memory.relevance = relevance;
  }
  if (provenance !== undefined) {
    memory.provenance = {
      sources: [...provenance.sources],
      reasons: [...provenance.reasons],
      ...(provenance.expanded === true ? { expanded: true } : {}),
      ...(provenance.relevanceKind !== undefined
        ? { relevanceKind: provenance.relevanceKind }
        : {}),
    };
  }
  return memory;
}

function renderContent(node: Node): string {
  const content = node.content;
  if (typeof content === 'string') return content;
  if (!content) return '';
  const record = content as Record<string, unknown>;
  if (node.type === 'fact') {
    // capability `/write` 的 observation / legacy fact 可能只有 content，
    // 不能把缺失的 subject/predicate/object 渲染成 "undefined undefined undefined"。
    const parts = [record.subject, record.predicate, record.object]
      .filter((part): part is string => typeof part === 'string' && part.length > 0);
    if (parts.length > 0) return parts.join(' ');
  }
  return String(record.content ?? record.name ?? record.title ?? JSON.stringify(content));
}

function toSpecSkill(node: SkillNode): Skill {
  return {
    id: node.id,
    type: 'skill',
    name: node.content.name,
    description: node.content.description,
    category: node.content.category,
    steps: node.content.steps,
    commands: node.content.commands,
    toolReferences: node.content.toolReferences,
    prerequisites: node.content.prerequisites,
    relatedEntities: node.content.relatedEntities,
    createdAt: node.createdAt,
    createdBy: node.createdBy,
    signature: node.signature,
    tags: node.tags,
  };
}

function firstLine(text: string): string {
  const line = text.split('\n', 1)[0]?.trim() ?? '';
  return line === '' ? 'skill' : line.slice(0, 80);
}
