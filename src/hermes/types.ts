// Hermes 集成接口类型（spec-004 Hermes 集成节）
//
// FactInput/EpisodeInput/SkillInput 直接复用 memory 模块的输入类型
// （与 spec-004 同形）；StoredMemory 在 spec 中被引用但未定义，
// 此处按实现补齐（记录于 project-status 决策记录）。

import type {
  FactInput,
  EpisodeInput,
  SkillInput,
  EpisodeType,
} from '../memory/types.js';
import type { ConflictGroupView } from '../memory/conflict-projection.js';

export type { FactInput, EpisodeInput, SkillInput } from '../memory/types.js';

// ---------- 会话与抽取 ----------

export interface HermesMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: number;
}

export interface HermesSessionData {
  sessionId: string;
  userId: string;
  messages: HermesMessage[];
  startTime: number;
  endTime?: number;
  context?: string;
}

export interface PreferenceInput {
  entity: string;
  preferenceType: string;
  value: string;
  confidence?: number;
  source?: string;
}

export interface ObservationInput {
  type: string;
  content: string;
  confidence?: number;
  source?: string;
  tags?: string[];
}

export interface ExtractionResult {
  facts: FactInput[];
  episodes: EpisodeInput[];
  skills: SkillInput[];
  preferences: PreferenceInput[];
  observations: ObservationInput[];
}

/**
 * 深抽取策略（LLM 在 Hermes 侧）：注入后 extractMemory 先跑规则化浅抽取，
 * 再合并抽取器返回的结构化结果。
 */
export type MemoryExtractor = (
  session: HermesSessionData,
) => Promise<Partial<ExtractionResult>>;

// ---------- 写入 ----------

export interface MemoryInput {
  type: 'fact' | 'episode' | 'skill' | 'preference' | 'observation';
  content: string;
  metadata?: {
    source?: string;
    confidence?: number;
    tags?: string[];
    relatedTo?: string[];
    expiresAt?: number;
    /** episode 专用：情节子类型（缺省按 type 映射） */
    episodeType?: EpisodeType;
    /** skill 专用：分类（缺省 'general'） */
    category?: string;
    /** skill 专用：名称（缺省取 content 首行） */
    name?: string;
    /** preference 专用：偏好类型（缺省 'general'） */
    preferenceType?: string;
    /** 记忆分区（缺省 'default'）；可选，向后兼容 */
    namespace?: string;
  };
}

/** spec-004 引用但未定义的类型，按实现补齐 */
export interface StoredMemory {
  id: string;
  type: string;
  createdAt: number;
}

// ---------- 检索 ----------

export interface MemoryQuery {
  types?: ('fact' | 'episode' | 'skill' | 'preference' | 'observation')[];
  /** 自然语言查询：配置向量索引时走向量，否则退回关键词匹配 */
  query?: string;
  filters?: {
    tags?: string[];
    createdAfter?: number;
    createdBefore?: number;
    entity?: string;
    minConfidence?: number;
    /** 单分区或分区列表；缺省不过滤 */
    namespace?: string | string[];
  };
  limit?: number;
  offset?: number;
  includeHistory?: boolean;
  /**
   * 评估 fact 有效性的时间点（Unix ms）。缺省当前时间。
   * 只影响 `validFrom <= asOf < validTo` 的“当前事实”判断；`includeHistory`
   * 仍可把已失效事实作为历史证据返回。
   */
  asOf?: number;
}

/** 召回命中来源（稳定顺序：lexical → vector → graph）。 */
export type RetrievalSource = 'lexical' | 'vector' | 'graph';

export interface RetrievalProvenance {
  /** 命中该条目的读路径，去重且顺序稳定。 */
  sources: RetrievalSource[];
  /** 可解释的命中原因（词法分数、向量相似度、图扩展路径）。 */
  reasons: string[];
  /** 是否为图扩展（而非直接词法/向量）命中。 */
  expanded?: boolean;
  /**
   * relevance 的算法来源：
   * - lexical：单路词法相对最高分归一化；
   * - rrf：多路排名融合分；
   * - vector：向量 cosine 相似度。
   * 图扩展/纯图命中在默认 post-fusion 下没有 relevance，因此不带该字段。
   */
  relevanceKind?: 'lexical' | 'rrf' | 'vector';
}

export interface Memory {
  id: string;
  type: string;
  content: string;
  metadata: {
    createdAt: number;
    createdBy: string;
    tags?: string[];
    confidence?: number;
    source?: string;
    validFrom?: number;
    validTo?: number;
    /** 记忆分区（缺失按 'default' 理解） */
    namespace?: string;
  };
  /**
   * 检索相关度，0-1：
   * - 词法单路：按本次词法窗口最高分相对归一化（raw BM25F 分数保留在 provenance.reasons）；
   * - 词法+向量/仅向量：RRF 融合分或向量 cosine 相似度；
   * - 图扩展/纯图命中：缺省（不伪造、不补 0）。
   */
  relevance?: number;
  /** 命中来源与解释；仅查询读路径提供，顺序稳定。 */
  provenance?: RetrievalProvenance;
  /** C2.2 冲突组元数据（记录属于冲突组时）。 */
  conflict?: { conflictId: string; state: 'pending' | 'terminal'; sideCount: number; truncated?: boolean };
  /** C2.2 冲突投影未核验/状态标注（provider stale/unavailable 时）。 */
  conflictState?: 'pending' | 'terminal' | 'unknown' | 'none';
  conflictUnverified?: boolean;
  conflictId?: string | null;
}

export interface RetrievalResult {
  memories: Memory[];
  queryTimeMs: number;
  totalMatches: number;
  /**
   * 图扩展预算被截断时为 true：`totalMatches` 只是预算内可见数，
   * 不代表完整匹配总数；分页 `hasMore` 必须继续为 true。
   */
  truncated?: boolean;
  conflictProjection?: 'ready' | 'stale' | 'unavailable';
  conflicts?: ConflictGroupView[];
  warnings?: string[];
  complete?: boolean;
  offset?: number;
  hasMore?: boolean;
}

// ---------- 用户画像 ----------

export interface Preference {
  id: string;
  type: string;
  value: string;
  confidence: number;
  validFrom: number;
  validTo?: number;
  conflictState?: 'pending' | 'terminal' | 'unknown' | 'none';
  conflictUnverified?: boolean;
  conflictId?: string | null;
}

export interface UserProfile {
  userId: string;
  preferences: Preference[];
  properties: Record<string, unknown>;
  updatedAt: number;
  conflicts?: ConflictGroupView[];
  warnings?: string[];
  conflictProjection?: 'ready' | 'stale' | 'unavailable';
  complete?: boolean;
}

// ---------- 技能 ----------

export interface SkillFilter {
  category?: string;
  search?: string;
  tags?: string[];
}

/** spec-004 的 Skill 形状（字段平铺，面向 Hermes 侧消费） */
export interface Skill {
  id: string;
  type: 'skill';
  name: string;
  description: string;
  category: string;
  steps?: string[];
  commands?: string[];
  toolReferences?: string[];
  prerequisites?: string[];
  relatedEntities?: string[];
  createdAt: number;
  createdBy: string;
  signature: string;
  tags?: string[];
}

// ---------- 搜索 ----------

export interface SearchQuery {
  query: string;
  types?: string[];
  /** 是否包含已结束有效期的历史事实（默认 false，只返回当前事实）。 */
  includeHistory?: boolean;
  filters?: {
    tags?: string[];
    createdAfter?: number;
    createdBefore?: number;
    entity?: string;
    minConfidence?: number;
    /** 单分区或分区列表；缺省不过滤 */
    namespace?: string | string[];
  };
  limit?: number;
  /** 是否包含命中节点的相关关系（traverse 一跳） */
  includeRelations?: boolean;
  /** 评估 fact 有效性的时间点（Unix ms）；缺省当前时间。 */
  asOf?: number;
}

export interface Relation {
  sourceId: string;
  targetId: string;
  edgeType: string;
  reason?: string;
}

export interface SearchResult {
  memories: Memory[];
  relations: Relation[];
  queryTimeMs: number;
  /** 图扩展预算被截断时为 true；结果不是完整候选集。 */
  truncated?: boolean;
  conflictProjection?: 'ready' | 'stale' | 'unavailable';
  conflicts?: ConflictGroupView[];
  warnings?: string[];
  complete?: boolean;
  total?: number;
  hasMore?: boolean;
}

// ---------- 会话历史 ----------

export interface ConversationFilters {
  sessionIds?: string[];
  startTime?: number;
  endTime?: number;
  limit?: number;
  offset?: number;
  topic?: string;
}

export interface ConversationHistory {
  episodes: import('../memory/types.js').EpisodeNode[];
  totalCount: number;
}
