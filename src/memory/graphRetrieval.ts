// 图感知召回（P1）：在 P0 词法/向量候选之上做**一跳**实体关系扩展。
//
// 约束（issue #359）：
// - fact → entity 只是**派生映射**，从 content.subject/object/relatedEntities 解析
//   实体键，不创建/改写任何节点或边；
// - 实体键先做 NFKC/case/空白归一化，再与既有 entity 的 name/alias/entityKey
//   精确匹配；找不到实体时 fail-open（跳过，不造节点）；
// - 只沿显式白名单关系扩展一跳，种子数量、实体数、扫描边数与候选数都有硬上限；
// - 扩展结果必须再次经过调用方的 ACL/namespace/type/archived/internal 过滤，
//   且不得重新引入词法 must_not 命中的内容；
// - 返回顺序、理由与 provenance 全部确定性（按种子、实体、边 id 稳定排序）。
//
// 本模块只读图，不写 event log / sync / task。

import type { Edge, Node } from '../types/index.js';
import type { GraphStore } from '../core/GraphStore.js';
import type { NamespaceFilter } from '../core/namespace.js';
import { matchesNamespace } from '../core/namespace.js';
import { nodeSearchText } from './text.js';
import { EdgeTypes } from './types.js';

/** 参与一跳扩展的种子上限（防止一次查询从过多命中扩散）。 */
export const MAX_GRAPH_SEEDS = 24;
/** 单次查询最多解析的实体数。 */
export const MAX_GRAPH_ENTITIES = 24;
/** 单个实体最多纳入的**通过 neighbor accept 的边**数（入/出合并、过滤排序后计数）。 */
export const MAX_GRAPH_EDGES_PER_ENTITY = 96;
/** 单次查询最多纳入的**通过 neighbor accept 的边**总数；这也是候选总数的硬预算。 */
export const MAX_GRAPH_EDGE_SCAN = 256;
/** 原始边分页大小；只约束单次 listEdges 读取量。 */
export const MAX_GRAPH_RAW_PAGE_SIZE = 128;
/**
 * 单次查询最多读取的原始边数（含 deleted/非白名单/被 ACL 拒绝的边）。
 * 独立于 accepted edge 预算；达到时 `truncated=true`。
 */
export const MAX_GRAPH_RAW_EDGES = 512;
/**
 * 候选硬上限：与 accepted edge 扫描预算一致，不再额外截断。
 * 这样 `totalMatches` 不会把 40 条扩展误报成完整总数。
 */
export const MAX_GRAPH_CANDIDATES = MAX_GRAPH_EDGE_SCAN;
/** 每个候选保留的最大解释条数。 */
export const MAX_GRAPH_REASONS = 3;

/**
 * 一跳扩展关系白名单。
 *
 * 刻意排除 `supersedes`（时间修正不是语义相关）、`conflicts_with`（冲突不是
 * 召回证据）以及同步/内部关系（synced_from / conflict_resolved / indexes）。
 */
export const GRAPH_EXPANSION_RELATIONS: readonly string[] = [
  EdgeTypes.RELATED_TO,
  EdgeTypes.USES,
  EdgeTypes.WORKS_ON,
  EdgeTypes.OWNS,
  EdgeTypes.KNOWS,
  EdgeTypes.PART_OF,
  EdgeTypes.BELONGS_TO,
  EdgeTypes.DEPENDS_ON,
  EdgeTypes.SOLVES,
  EdgeTypes.EXTENDS,
  EdgeTypes.PREREQUISITE_OF,
  EdgeTypes.TAGS,
  EdgeTypes.LOCATED_IN,
  EdgeTypes.PREFERS,
  EdgeTypes.CONSTITUTES,
];

const RELATION_PRIORITY = new Map<string, number>(
  GRAPH_EXPANSION_RELATIONS.map((relation, index) => [relation, index]),
);

export type GraphSeedSource = 'lexical' | 'vector';

export interface GraphExpansionSeed {
  node: Node;
  source: GraphSeedSource;
  /** 该通道内的稳定名次（0-based）。 */
  rank: number;
}

export interface GraphExpansionOptions {
  seeds: readonly GraphExpansionSeed[];
  /** 已按 namespace/archived/internal/deleted 过滤的实体节点。 */
  entities: readonly Node[];
  graph: Pick<GraphStore, 'listEdges' | 'getNode'>;
  /** 调用方的完整候选过滤（type/ACL/tags/有效性等）。 */
  accept: (node: Node) => boolean;
  /** 词法查询解析出的内容级否定词；扩展候选命中即丢弃。 */
  negatedTerms?: readonly string[];
  namespace?: NamespaceFilter;
}

export interface GraphExpandedHit {
  node: Node;
  graphRank: number;
  reasons: string[];
}

export interface GraphExpansionResult {
  hits: GraphExpandedHit[];
  /**
   * 是否因种子/实体/边/候选预算而没有扫描完整图。
   * true 时调用方不得把 `totalMatches` 当作完整总数。
   */
  truncated: boolean;
}

/** 实体键归一化：NFKC、小写、压缩空白、去掉首尾引号/括号/标点。 */
export function normalizeEntityKey(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^[\s"'`「」『』()（）[\]{}<>《》]+|[\s"'`「」『』()（）[\]{}<>《》]+$/g, '')
    .trim();
}

function stringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === 'string');
  }
  return typeof value === 'string' ? [value] : [];
}

/**
 * 实体可匹配键：name + alias + entityKey。
 *
 * 兼容写入侧没有独立 alias 字段的现实形状：
 * - `content.name`
 * - `content.aliases` / `content.alias`
 * - `content.properties.aliases` / `content.properties.alias`
 * - `metadata.aliases` / `metadata.alias`
 * - `content.entityKey` / `metadata.entityKey`
 */
export function entityAliasKeys(entity: Node): string[] {
  if (!entity || entity.type !== 'entity') return [];
  const content = (entity.content && typeof entity.content === 'object')
    ? entity.content as Record<string, unknown>
    : {};
  const properties = (content.properties && typeof content.properties === 'object')
    ? content.properties as Record<string, unknown>
    : {};
  const metadata = (entity.metadata && typeof entity.metadata === 'object')
    ? entity.metadata as Record<string, unknown>
    : {};

  const raw: unknown[] = [
    content.name,
    content.entityKey,
    content.aliases,
    content.alias,
    properties.entityKey,
    properties.aliases,
    properties.alias,
    metadata.entityKey,
    metadata.aliases,
    metadata.alias,
  ];
  const keys: string[] = [];
  for (const value of raw) {
    for (const key of stringArray(value)) {
      const normalized = normalizeEntityKey(key);
      if (normalized.length > 0 && !keys.includes(normalized)) keys.push(normalized);
    }
  }
  return keys;
}

/** 实体展示名（解释用；不参与匹配）。 */
export function entityDisplayName(entity: Node): string {
  const content = (entity.content && typeof entity.content === 'object')
    ? entity.content as Record<string, unknown>
    : {};
  const name = content.name;
  return typeof name === 'string' && name.trim().length > 0 ? name.trim() : entity.id;
}

/**
 * fact → entity 的派生键（不写回图）。
 *
 * 只从明确的实体字段取键：fact 的 subject/object（以及其他 content.entity）、
 * relatedEntities；skill 的 relatedEntities。episode 不猜测实体。
 */
export function derivedEntityKeys(node: Node): Array<{ key: string; field: string }> {
  if (!node) return [];
  if (node.type === 'entity') {
    const name = normalizeEntityKey(entityDisplayName(node));
    return name.length > 0 ? [{ key: name, field: 'entity.name' }] : [];
  }
  const content = (node.content && typeof node.content === 'object')
    ? node.content as Record<string, unknown>
    : {};

  const out: Array<{ key: string; field: string }> = [];
  const seen = new Set<string>();
  const push = (value: unknown, field: string): void => {
    const key = normalizeEntityKey(value);
    if (key.length === 0 || seen.has(key)) return;
    seen.add(key);
    out.push({ key, field });
  };

  if (node.type === 'fact') {
    push(content.subject, 'subject');
    push(content.object, 'object');
    push(content.entity, 'entity');
  }
  for (const value of stringArray(content.relatedEntities)) {
    push(value, 'relatedEntities');
  }
  return out;
}

/** 内容级否定：与 lexical 相同的 normalized 子串判定。 */
export function nodeContainsNegatedTerm(node: Node, negatedTerms: readonly string[]): boolean {
  if (negatedTerms.length === 0) return false;
  const text = nodeSearchText(node).normalize('NFKC').toLowerCase();
  return negatedTerms.some((term) => term.length > 0 && text.includes(term));
}

function buildEntityIndex(entities: readonly Node[]): Map<string, Node[]> {
  const index = new Map<string, Node[]>();
  const sorted = [...entities].sort((left, right) => left.id.localeCompare(right.id));
  for (const entity of sorted) {
    for (const key of entityAliasKeys(entity)) {
      const list = index.get(key);
      if (list) {
        list.push(entity);
      } else {
        index.set(key, [entity]);
      }
    }
  }
  return index;
}

function dedupeSeeds(seeds: readonly GraphExpansionSeed[]): {
  seeds: GraphExpansionSeed[];
  truncated: boolean;
} {
  const seen = new Set<string>();
  const out: GraphExpansionSeed[] = [];
  let truncated = false;
  for (const seed of seeds) {
    if (seen.has(seed.node.id)) continue;
    if (out.length >= MAX_GRAPH_SEEDS) {
      truncated = true;
      break;
    }
    seen.add(seed.node.id);
    out.push(seed);
  }
  return { seeds: out, truncated };
}

function compareEdges(left: Edge, right: Edge): number {
  const leftPriority = RELATION_PRIORITY.get(left.relation) ?? Number.MAX_SAFE_INTEGER;
  const rightPriority = RELATION_PRIORITY.get(right.relation) ?? Number.MAX_SAFE_INTEGER;
  return leftPriority - rightPriority
    || left.id.localeCompare(right.id);
}

function expansionReason(
  seed: GraphExpansionSeed,
  key: string,
  field: string,
  entity: Node,
  edge: Edge,
): string {
  return `graph:${seed.source}#${seed.rank} → ${field}「${key}」→ entity「${entityDisplayName(entity)}」--${edge.relation}-->`;
}

/**
 * 执行一跳图扩展。
 *
 * 扩展只有一个层级：种子 → 派生实体 → 白名单边邻居。邻居不会再作为种子，
 * 因此不存在递归/图爆炸。所有失败都向上抛给调用方做 failure-open 处理。
 */
export async function expandGraphCandidates(
  options: GraphExpansionOptions,
): Promise<GraphExpansionResult> {
  const deduped = dedupeSeeds(options.seeds);
  let truncated = deduped.truncated;
  const seeds = deduped.seeds;
  if (seeds.length === 0 || options.entities.length === 0) return { hits: [], truncated };

  const entityIndex = buildEntityIndex(options.entities);
  const matchedEntities: Array<{ entity: Node; seed: GraphExpansionSeed; key: string; field: string }> = [];
  const seenEntityIds = new Set<string>();
  let entityOverflow = false;

  for (const seed of seeds) {
    const derived = derivedEntityKeys(seed.node);
    for (const { key, field } of derived) {
      for (const entity of entityIndex.get(key) ?? []) {
        if (seenEntityIds.has(entity.id)) continue;
        if (entity.deletedAt) continue;
        if (!matchesNamespace(entity.namespace, options.namespace)) continue;
        if (matchedEntities.length >= MAX_GRAPH_ENTITIES) {
          entityOverflow = true;
          break;
        }
        seenEntityIds.add(entity.id);
        matchedEntities.push({ entity, seed, key, field });
      }
      if (entityOverflow) break;
    }
    if (entityOverflow) break;
  }
  if (entityOverflow) truncated = true;
  if (matchedEntities.length === 0) return { hits: [], truncated };

  const seedIds = new Set(seeds.map((seed) => seed.node.id));
  const candidates: GraphExpandedHit[] = [];
  const candidateByNodeId = new Map<string, GraphExpandedHit>();
  let acceptedEdges = 0;
  let rawEdgesFetched = 0;
  let rawTruncated = false;

  for (const { entity, seed, key, field } of matchedEntities) {
    if (acceptedEdges >= MAX_GRAPH_EDGE_SCAN) {
      // 还有实体没处理：accepted edge 预算截断了扩展。
      truncated = true;
      break;
    }

    // 有界分页读取原始边：raw cap 只约束 I/O/内存，不占 accepted 预算。
    const edgeFilterBase = {
      ...(options.namespace !== undefined ? { namespace: options.namespace } : {}),
    };
    const rawEdges: Edge[] = [];
    let outOffset = 0;
    let inOffset = 0;
    let outDone = false;
    let inDone = false;
    while (!outDone || !inDone) {
      if (rawEdgesFetched >= MAX_GRAPH_RAW_EDGES) {
        rawTruncated = true;
        break;
      }
      const pageLimit = MAX_GRAPH_RAW_PAGE_SIZE;
      const [outPage, inPage] = await Promise.all([
        outDone
          ? Promise.resolve([] as Edge[])
          : options.graph.listEdges({
            source: entity.id,
            ...edgeFilterBase,
            limit: pageLimit,
            offset: outOffset,
          }),
        inDone
          ? Promise.resolve([] as Edge[])
          : options.graph.listEdges({
            target: entity.id,
            ...edgeFilterBase,
            limit: pageLimit,
            offset: inOffset,
          }),
      ]);
      rawEdgesFetched += outPage.length + inPage.length;
      rawEdges.push(...outPage, ...inPage);
      if (outPage.length < pageLimit) outDone = true;
      else outOffset += outPage.length;
      if (inPage.length < pageLimit) inDone = true;
      else inOffset += inPage.length;
      if (rawEdgesFetched >= MAX_GRAPH_RAW_EDGES && (!outDone || !inDone)) {
        rawTruncated = true;
        break;
      }
    }
    if (rawTruncated) {
      // 已读取的这批边仍参与本次扩展；raw cap 只阻止继续读取更多边。
      truncated = true;
    }

    const validEdges = rawEdges
      .filter((edge) => !edge.deletedAt)
      .filter((edge) => RELATION_PRIORITY.has(edge.relation))
      .filter((edge) => matchesNamespace(edge.namespace, options.namespace))
      .sort(compareEdges);

    let acceptedForEntity = 0;
    for (const edge of validEdges) {
      // 只有通过 neighbor accept 的边才消耗预算；archived/internal/type/
      // 过期/否定邻居不挤占后续合法候选。
      if (
        acceptedForEntity >= MAX_GRAPH_EDGES_PER_ENTITY
        || acceptedEdges >= MAX_GRAPH_EDGE_SCAN
      ) {
        truncated = true;
        break;
      }

      const neighborId = edge.source === entity.id ? edge.target : edge.source;
      if (neighborId === entity.id) continue;
      // 直接命中的种子已经由 lexical/vector 解释，不再伪装成图扩展。
      if (seedIds.has(neighborId)) continue;
      // 扩展只跑一层；邻居即使是实体，也不再继续遍历它的边。
      const neighbor = await options.graph.getNode(neighborId);
      if (!neighbor || neighbor.deletedAt) continue;
      if (!matchesNamespace(neighbor.namespace, options.namespace)) continue;
      if (!options.accept(neighbor)) continue;
      if (nodeContainsNegatedTerm(neighbor, options.negatedTerms ?? [])) continue;

      acceptedForEntity += 1;
      acceptedEdges += 1;

      const reason = expansionReason(seed, key, field, entity, edge);
      const existing = candidateByNodeId.get(neighbor.id);
      if (existing) {
        if (existing.reasons.length < MAX_GRAPH_REASONS && !existing.reasons.includes(reason)) {
          existing.reasons.push(reason);
        }
        continue;
      }

      const hit: GraphExpandedHit = {
        node: neighbor,
        graphRank: candidates.length,
        reasons: [reason],
      };
      candidateByNodeId.set(neighbor.id, hit);
      candidates.push(hit);
    }

    if (rawTruncated) break;
  }

  if (candidates.length > MAX_GRAPH_CANDIDATES) truncated = true;
  const hits = candidates
    .sort((left, right) => (
      left.graphRank - right.graphRank || left.node.id.localeCompare(right.node.id)
    ))
    .slice(0, MAX_GRAPH_CANDIDATES);
  return { hits, truncated };
}
