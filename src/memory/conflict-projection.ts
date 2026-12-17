// C2.2 ConflictProjection（core 纯逻辑/端口，不依赖 MCP）。
//
// 边界：
// - 只定义共享接口/units 分页算法与 ConservativeConflictProvider；
// - 不写图/事件/outbox/L2；不提供自动选单侧/删除能力；
// - 权限过滤在 provider 内完成：forbidden 域/节点绝不进入 groups/sideNodes/sideCount。

import { createHash } from 'node:crypto';
import type { Node, NodeFilter } from '../types/index.js';
import type { ConsistentReadView, StorageAdapter } from '../storage/StorageAdapter.js';
import { domainOfNamespace } from '../core/namespace.js';
import { isInternalNode } from './visibility.js';
import { isLifecycleInactive } from './MemoryStore.js';

export interface ConflictGroupView {
  conflictId: string;
  keyHash: string;
  domain: string;
  state: 'pending' | 'terminal';
  cardinality: 'functional' | 'multi' | 'unknown';
  sideIds: string[];
  sideCount: number;
  truncated: boolean;
  sides: Record<string, {
    subject: string;
    predicate: string;
    object: string;
    nodeId: string;
    provenance: unknown;
    validFrom?: number;
    validTo?: number;
    lifecycleState: string;
  }>;
}

export interface ConflictProviderResult {
  state: 'ready' | 'stale' | 'unavailable';
  groups: ConflictGroupView[];
  sideNodes: Record<string, Node>;
  retryable: boolean;
  /** 可选稳定 warning 码（例如 cardinality_unknown）。 */
  warnings?: string[];
}

export interface ConflictAccess {
  allowedDomains: ReadonlySet<string>;
  canRead(node: Node): boolean;
  /** 解析后的 actor userId（legacy 自由文本 note 历史兼容判定用；缺省 provider legacyFreeformUserId）。 */
  userId?: string;
}

export interface ConflictProvider {
  readonly kind: 'fact-index' | 'conservative';
  findGroupsForCandidateNodes(input: {
    candidates: readonly Node[];
    domains: readonly string[];
    access: ConflictAccess;
    deadlineAt: number;
  }): Promise<ConflictProviderResult>;
  forKeys(input: {
    keys: readonly { domain: string; subject: string; predicate: string }[];
    domains: readonly string[];
    access: ConflictAccess;
    deadlineAt: number;
  }): Promise<ConflictProviderResult>;
}

export interface ConflictRecordMeta {
  conflictId: string;
  state: 'pending' | 'terminal';
  sideCount: number;
  truncated?: boolean;
}

export type ConflictAnnotatedNode = Node & { conflict?: ConflictRecordMeta };

export interface ConflictUnitOptions {
  offset: number;
  limit: number;
  maxSidesPerGroup: number;
}

export interface ConflictUnitsResult {
  records: Node[];
  groups: ConflictGroupView[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  truncated: boolean;
  warnings: string[];
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** 与 FactIndex `byDomainKey` / §5.5 注释一致：sha256(domain\0subjectKey\0predicateKey)。 */
export function conflictKeyHash(domain: string, subjectKey: string, predicateKey: string): string {
  return sha256Hex(`${domain}\u0000${subjectKey}\u0000${predicateKey}`);
}

/**
 * 稳定 conflictId：既有 reconcile marker 命名空间 `cf_<32hex>`。
 * 冻结公式：cf_ + sha256(keyHash \0 sorted unique sideIds joined by \0).slice(0, 32)。
 */
export function conflictIdFor(keyHash: string, sideIds: readonly string[]): string {
  const sorted = [...new Set(sideIds)].sort();
  return `cf_${sha256Hex(`${keyHash}\u0000${sorted.join('\u0000')}`).slice(0, 32)}`;
}

export interface FactTripleLike {
  subject: string;
  predicate: string;
  object: string;
}

/** factTriple 语义：兼容 entity/preferenceType/value。 */
export function conflictFactTriple(content: unknown): FactTripleLike | null {
  if (!content || typeof content !== 'object' || Array.isArray(content)) return null;
  const record = content as Record<string, unknown>;
  const subject = typeof record.subject === 'string'
    ? record.subject
    : typeof record.entity === 'string' ? record.entity : null;
  const predicate = typeof record.predicate === 'string'
    ? record.predicate
    : typeof record.preferenceType === 'string' ? record.preferenceType : null;
  const object = typeof record.object === 'string'
    ? record.object
    : typeof record.value === 'string' ? record.value : null;
  if (subject === null || predicate === null || object === null) return null;
  return { subject, predicate, object };
}

export function conflictLifecycleState(node: Node): string {
  const metadata = (node.metadata ?? {}) as Record<string, unknown>;
  const explicit = metadata.lifecycleState;
  if (typeof explicit === 'string' && explicit.length > 0) return explicit;
  if (typeof metadata.retiredAt === 'number') return 'retired';
  if (typeof metadata.supersededBy === 'string') return 'superseded';
  return 'active';
}

/** 活跃事实判定（resolver/ConflictProjection 共用）：未删除/非内部/非 __* 域/lifecycle active/validTo>now。 */
export function isActiveConflictFactNode(node: Node | null | undefined, now: number): boolean {
  if (!node) return false;
  if (node.type !== 'fact' && node.type !== 'preference') return false;
  if (typeof node.deletedAt === 'number') return false;
  if (isInternalNode(node)) return false;
  const domain = domainOfNamespace(node.namespace);
  if (domain.startsWith('__')) return false;
  if (isLifecycleInactive(node)) return false;
  const validTo = typeof node.validTo === 'number' ? node.validTo : 9999999999999;
  if (!(validTo > now)) return false;
  return conflictFactTriple(node.content) !== null;
}

function displaySide(node: Node, triple: FactTripleLike, now: number): {
  subject: string;
  predicate: string;
  object: string;
  nodeId: string;
  provenance: unknown;
  validFrom: number;
  validTo: number;
  lifecycleState: string;
} {
  void now;
  const metadata = (node.metadata ?? {}) as Record<string, unknown>;
  const stored = metadata.provenance;
  return {
    subject: triple.subject,
    predicate: triple.predicate,
    object: triple.object,
    nodeId: node.id,
    provenance: stored && typeof stored === 'object' && !Array.isArray(stored)
      ? { ...(stored as Record<string, unknown>) }
      : { source: 'legacy' },
    validFrom: typeof node.validFrom === 'number' ? node.validFrom : 0,
    validTo: typeof node.validTo === 'number' ? node.validTo : 9999999999999,
    lifecycleState: conflictLifecycleState(node),
  };
}

function normalizeGroupForOutput(group: ConflictGroupView, maxSides: number): ConflictGroupView {
  const limit = Math.max(1, maxSides);
  const allIds = [...new Set(group.sideIds)].sort();
  const shownIds = allIds.slice(0, limit);
  const sides: ConflictGroupView['sides'] = {};
  for (const id of shownIds) {
    const side = group.sides?.[id];
    if (side) sides[id] = side;
  }
  const sideCount = Number.isFinite(group.sideCount) ? group.sideCount : allIds.length;
  return {
    conflictId: group.conflictId,
    keyHash: group.keyHash,
    domain: group.domain,
    state: group.state === 'terminal' ? 'terminal' : 'pending',
    cardinality: group.cardinality === 'functional' || group.cardinality === 'multi'
      ? group.cardinality
      : 'unknown',
    sideIds: shownIds,
    sideCount: Math.max(sideCount, shownIds.length),
    truncated: group.truncated === true || sideCount > limit,
    sides,
  };
}

/**
 * query/search 冲突组原子单元算法（§5.5）：
 * - 冲突组不可分页；offset 落组内向下对齐；limit 不足时整组返回或停止于组前；
 * - 不修改输入 Node，不写任何数据；stale/unavailable 时不做分组，保留原记录并带警告。
 */
export function buildConflictUnits(
  records: readonly Node[],
  result: ConflictProviderResult,
  opts: ConflictUnitOptions,
): ConflictUnitsResult {
  const offsetInput = Number.isFinite(opts.offset) ? Math.max(0, Math.trunc(opts.offset)) : 0;
  const limit = Number.isFinite(opts.limit) ? Math.max(0, Math.trunc(opts.limit)) : records.length;
  const maxSides = Number.isFinite(opts.maxSidesPerGroup) && opts.maxSidesPerGroup > 0
    ? Math.trunc(opts.maxSidesPerGroup)
    : 64;
  const warnings: string[] = [];
  if (result.state !== 'ready') {
    const warning = result.state === 'stale' ? 'conflict_projection_stale' : 'conflict_projection_unavailable';
    const sliced = limit === 0 ? [] : records.slice(offsetInput, offsetInput + limit);
    return {
      records: [...sliced],
      groups: [],
      total: records.length,
      offset: offsetInput,
      limit,
      hasMore: offsetInput + sliced.length < records.length,
      truncated: false,
      warnings: [warning],
    };
  }

  const groups = (result.groups ?? []).map((group) => normalizeGroupForOutput(group, maxSides));
  const memberGroupByNode = new Map<string, ConflictGroupView>();
  for (const group of groups) {
    for (const id of group.sideIds) {
      if (!memberGroupByNode.has(id)) memberGroupByNode.set(id, group);
    }
  }
  const recordById = new Map(records.map((record) => [record.id, record]));
  const sideNodes = result.sideNodes ?? {};

  const groupUnitNodes = (group: ConflictGroupView): ConflictAnnotatedNode[] => {
    const out: ConflictAnnotatedNode[] = [];
    for (const id of [...group.sideIds].sort()) {
      const node = sideNodes[id] ?? recordById.get(id);
      if (!node) continue;
      out.push({
        ...node,
        conflict: {
          conflictId: group.conflictId,
          state: group.state,
          sideCount: group.sideCount,
          ...(group.truncated ? { truncated: true } : {}),
        },
      });
    }
    return out;
  };

  type Unit = { kind: 'record'; nodes: Node[]; group?: undefined } | { kind: 'group'; nodes: Node[]; group: ConflictGroupView };
  const units: Unit[] = [];
  const emittedGroups = new Set<string>();
  for (const record of records) {
    const group = memberGroupByNode.get(record.id);
    if (!group) {
      units.push({ kind: 'record', nodes: [record] });
      continue;
    }
    if (emittedGroups.has(group.conflictId)) continue;
    emittedGroups.add(group.conflictId);
    const nodes = groupUnitNodes(group);
    if (nodes.length === 0) continue;
    units.push({ kind: 'group', nodes, group });
  }

  let cursor = 0;
  const positioned = units.map((unit) => {
    const start = cursor;
    cursor += unit.nodes.length;
    return { unit, start, end: cursor };
  });
  const total = cursor;

  let alignedOffset = offsetInput;
  if (alignedOffset > total) alignedOffset = total;
  for (const entry of positioned) {
    if (entry.unit.kind !== 'group') continue;
    if (alignedOffset > entry.start && alignedOffset < entry.end) {
      alignedOffset = entry.start;
      if (!warnings.includes('offset_adjusted_to_conflict_group')) {
        warnings.push('offset_adjusted_to_conflict_group');
      }
      break;
    }
  }

  const pageNodes: ConflictAnnotatedNode[] = [];
  const pageGroups = new Map<string, ConflictGroupView>();
  let hasMore = false;
  if (limit > 0) {
    let started = false;
    for (let i = 0; i < positioned.length; i += 1) {
      const entry = positioned[i]!;
      if (entry.end <= alignedOffset) continue;
      started = true;
      const unitSize = entry.unit.nodes.length;
      if (pageNodes.length === 0) {
        if (entry.unit.kind === 'group' && unitSize > limit) {
          if (!warnings.includes('conflict_group_exceeds_limit')) warnings.push('conflict_group_exceeds_limit');
          pageNodes.push(...(entry.unit.nodes as ConflictAnnotatedNode[]));
          if (entry.unit.group) pageGroups.set(entry.unit.group.conflictId, entry.unit.group);
          if (i + 1 < positioned.length) hasMore = true;
          break;
        }
        if (unitSize > limit) {
          // 普通记录 unit 长度为 1，limit>=1 不会到这里；防御性保留整 unit。
          pageNodes.push(...(entry.unit.nodes as ConflictAnnotatedNode[]));
          if (i + 1 < positioned.length) hasMore = true;
          break;
        }
        pageNodes.push(...(entry.unit.nodes as ConflictAnnotatedNode[]));
        if (entry.unit.group) pageGroups.set(entry.unit.group.conflictId, entry.unit.group);
      } else if (pageNodes.length + unitSize > limit) {
        hasMore = true;
        break;
      } else {
        pageNodes.push(...(entry.unit.nodes as ConflictAnnotatedNode[]));
        if (entry.unit.group) pageGroups.set(entry.unit.group.conflictId, entry.unit.group);
      }
    }
    void started;
  } else if (alignedOffset < total) {
    hasMore = true;
  }

  let truncated = false;
  for (const group of pageGroups.values()) {
    if (group.truncated) {
      truncated = true;
      if (!warnings.includes('conflict_group_truncated')) warnings.push('conflict_group_truncated');
    }
    if (group.state === 'terminal') {
      if (!warnings.includes('conflict_terminal')) warnings.push('conflict_terminal');
    }
    if (!warnings.includes('conflict_unresolved')) warnings.push('conflict_unresolved');
    if (group.cardinality === 'unknown') {
      if (!warnings.includes('cardinality_unknown')) warnings.push('cardinality_unknown');
    }
  }

  return {
    records: pageNodes as unknown as Node[],
    groups: [...pageGroups.values()],
    total,
    offset: alignedOffset,
    limit,
    hasMore,
    truncated,
    warnings,
  };
}

/**
 * 公共 memory_write(type='fact') 的 legacy 自由文本信封固定落为
 * content:{subject:userId, predicate:'note', object:text}；多条自由文本笔记是独立笔记，
 * 不构成同一结构化谓词的单值断言冲突。仅排除该 legacy 信封（新写入带 marker；历史数据
 * 走严格 subject/namespace/非 preference/无 provenance 兼容形状），不得按 predicate 名称
 * 全局豁免结构化 fact(note) 或 preferenceType='note'。
 */
export const LEGACY_FREEFORM_NOTE_ENVELOPE_KEY = 'mebularEnvelope';
export const LEGACY_FREEFORM_NOTE_ENVELOPE_VALUE = 'legacy-freeform-note-v1';

function isLegacyFreeformNoteNode(node: Node, triple: FactTripleLike, userId: string): boolean {
  if (node.type !== 'fact' || triple.predicate !== 'note') return false;
  const metadata = (node.metadata ?? {}) as Record<string, unknown>;
  if (metadata[LEGACY_FREEFORM_NOTE_ENVELOPE_KEY] === LEGACY_FREEFORM_NOTE_ENVELOPE_VALUE) {
    return true;
  }
  // 历史数据（marker 引入前）：仅匹配严格 legacy envelope 形状，避免误伤结构化 note/preference(note)。
  if (Array.isArray(node.tags) && node.tags.includes('preference')) return false;
  if ((node.namespace ?? 'default') !== 'default') return false;
  if (metadata.provenance !== undefined || metadata.internal === true) return false;
  if (triple.subject !== userId) return false;
  return typeof triple.object === 'string' && triple.object.trim().length > 0;
}

export interface ConservativeConflictProviderOptions {
  storage?: Pick<StorageAdapter, 'beginConsistentRead'> | null;
  mebular?: { storage?: Pick<StorageAdapter, 'beginConsistentRead'> | null } | null;
  now?: () => number;
  budgetNodes?: number;
  budgetMs?: number;
  pageSize?: number;
  /** 历史 legacy freeform note 兼容判定的默认 subject（缺省 'user'；MemoryService 会经 access.userId 传入实际值）。 */
  legacyFreeformUserId?: string;
}

interface ScannedFact {
  node: Node;
  domain: string;
  triple: FactTripleLike;
}

/**
 * stdio/core 无 capability host 时的保守 provider：
 * - durable consistent read 全量分页扫描（预算 5000 nodes / 200ms）；
 * - 只按 allowedDomains + access.canRead 过滤后分组；
 * - 无 cardinality registry：同一 key >1 个不同 object 视为 conflict group（pending）；
 * - 不完整/失败返回 unavailable/stale，绝不返回单侧确定性结论。
 */
export class ConservativeConflictProvider implements ConflictProvider {
  readonly kind = 'conservative' as const;
  private readonly storage: Pick<StorageAdapter, 'beginConsistentRead'> | null;
  private readonly now: () => number;
  private readonly budgetNodes: number;
  private readonly budgetMs: number;
  private readonly pageSize: number;
  private readonly legacyFreeformUserId: string;

  constructor(options: ConservativeConflictProviderOptions = {}) {
    this.storage = options.storage ?? options.mebular?.storage ?? null;
    this.now = options.now ?? (() => Date.now());
    this.budgetNodes = Math.max(1, Math.trunc(options.budgetNodes ?? 5000));
    this.budgetMs = Math.max(1, Math.trunc(options.budgetMs ?? 200));
    this.pageSize = Math.max(1, Math.trunc(options.pageSize ?? 500));
    this.legacyFreeformUserId = typeof options.legacyFreeformUserId === 'string'
      && options.legacyFreeformUserId.length > 0
      ? options.legacyFreeformUserId
      : 'user';
  }

  #conflictableTriple(node: Node, access: ConflictAccess): FactTripleLike | null {
    const triple = conflictFactTriple(node.content);
    if (!triple) return null;
    const userId = typeof access.userId === 'string' && access.userId.length > 0
      ? access.userId
      : this.legacyFreeformUserId;
    return isLegacyFreeformNoteNode(node, triple, userId) ? null : triple;
  }

  private async scanGroups(input: {
    keys: readonly { domain: string; subject: string; predicate: string }[];
    domains: readonly string[];
    access: ConflictAccess;
    deadlineAt: number;
  }): Promise<ConflictProviderResult> {
    const storage = this.storage;
    if (!storage) {
      return { state: 'unavailable', groups: [], sideNodes: {}, retryable: false };
    }
    const startedAt = this.now();
    const budgetDeadline = Math.min(input.deadlineAt, startedAt + this.budgetMs);
    const allowedDomains = input.access?.allowedDomains;
    if (!allowedDomains || typeof input.access.canRead !== 'function') {
      return { state: 'unavailable', groups: [], sideNodes: {}, retryable: false };
    }
    const domainFilter = input.domains && input.domains.length > 0 ? new Set(input.domains) : null;
    const wantedKeys = new Set(input.keys.map((key) => (
      conflictKeyHash(key.domain, key.subject, key.predicate)
    )));
    let view: ConsistentReadView | null = null;
    let closed = false;
    try {
      if (this.now() > budgetDeadline) {
        return { state: 'unavailable', groups: [], sideNodes: {}, retryable: false };
      }
      view = await storage.beginConsistentRead();
      const frozenEpoch = view.frozenEpoch;
      const grouped = new Map<string, { domain: string; keyHash: string; triple: FactTripleLike; facts: ScannedFact[] }>();
      let scanned = 0;
      let offset = 0;
      for (;;) {
        if (this.now() > budgetDeadline) {
          await view.end().catch(() => undefined);
          closed = true;
          return { state: 'unavailable', groups: [], sideNodes: {}, retryable: false };
        }
        const filter: NodeFilter = { limit: this.pageSize, offset };
        const page = await view.listNodes(filter);
        if (!Array.isArray(page) || page.length === 0) break;
        for (const node of page) {
          scanned += 1;
          if (scanned > this.budgetNodes) {
            await view.end().catch(() => undefined);
            closed = true;
            return { state: 'unavailable', groups: [], sideNodes: {}, retryable: false };
          }
          if (!isActiveConflictFactNode(node, this.now())) continue;
          const domain = domainOfNamespace(node.namespace);
          if (domainFilter && !domainFilter.has(domain)) continue;
          if (!allowedDomains.has(domain)) continue;
          let readable = false;
          try {
            readable = input.access.canRead(node) === true;
          } catch {
            readable = false;
          }
          if (!readable) continue;
          const triple = this.#conflictableTriple(node, input.access);
          if (!triple) continue;
          const keyHash = conflictKeyHash(domain, triple.subject, triple.predicate);
          if (!wantedKeys.has(keyHash)) continue;
          let bucket = grouped.get(keyHash);
          if (!bucket) {
            bucket = { domain, keyHash, triple, facts: [] };
            grouped.set(keyHash, bucket);
          }
          bucket.facts.push({ node, domain, triple });
        }
        if (page.length < this.pageSize) break;
        offset += page.length;
        await new Promise<void>((resolve) => { setImmediate(resolve); });
        if (this.now() > budgetDeadline) {
          await view.end().catch(() => undefined);
          closed = true;
          return { state: 'unavailable', groups: [], sideNodes: {}, retryable: false };
        }
      }
      const end = await view.end();
      closed = true;
      if (!end || end.consistent !== true || end.epoch !== frozenEpoch) {
        return { state: 'stale', groups: [], sideNodes: {}, retryable: true };
      }
      const groups: ConflictGroupView[] = [];
      const sideNodes: Record<string, Node> = {};
      const warnings = new Set<string>();
      for (const bucket of grouped.values()) {
        const distinctObjects = new Set(bucket.facts.map((fact) => fact.triple.object));
        if (distinctObjects.size <= 1) continue;
        const sortedFacts = [...bucket.facts].sort((a, b) => (a.node.id < b.node.id ? -1 : a.node.id > b.node.id ? 1 : 0));
        const allIds = [...new Set(sortedFacts.map((fact) => fact.node.id))].sort();
        const shown = allIds.slice(0, 64);
        const sides: ConflictGroupView['sides'] = {};
        for (const fact of sortedFacts) {
          if (!shown.includes(fact.node.id)) continue;
          sides[fact.node.id] = displaySide(fact.node, fact.triple, this.now());
          if (!sideNodes[fact.node.id]) sideNodes[fact.node.id] = fact.node;
        }
        groups.push({
          conflictId: conflictIdFor(bucket.keyHash, allIds),
          keyHash: bucket.keyHash,
          domain: bucket.domain,
          state: 'pending',
          cardinality: 'unknown',
          sideIds: shown,
          sideCount: allIds.length,
          truncated: allIds.length > shown.length,
          sides,
        });
        warnings.add('cardinality_unknown');
        warnings.add('conflict_unresolved');
      }
      groups.sort((a, b) => a.keyHash.localeCompare(b.keyHash) || a.conflictId.localeCompare(b.conflictId));
      return {
        state: 'ready',
        groups,
        sideNodes,
        retryable: false,
        ...(warnings.size > 0 ? { warnings: [...warnings] } : {}),
      };
    } catch {
      if (view && !closed) await view.end().catch(() => undefined);
      return { state: 'unavailable', groups: [], sideNodes: {}, retryable: false };
    }
  }

  async findGroupsForCandidateNodes(input: {
    candidates: readonly Node[];
    domains: readonly string[];
    access: ConflictAccess;
    deadlineAt: number;
  }): Promise<ConflictProviderResult> {
    const keys: Array<{ domain: string; subject: string; predicate: string }> = [];
    for (const node of input.candidates ?? []) {
      if (!isActiveConflictFactNode(node, this.now())) continue;
      const domain = domainOfNamespace(node.namespace);
      if (!input.access.allowedDomains.has(domain)) continue;
      if (input.domains?.length && !input.domains.includes(domain)) continue;
      const triple = this.#conflictableTriple(node, input.access);
      if (!triple) continue;
      keys.push({ domain, subject: triple.subject, predicate: triple.predicate });
    }
    if (keys.length === 0) {
      return { state: 'ready', groups: [], sideNodes: {}, retryable: false };
    }
    return this.scanGroups({
      keys,
      domains: input.domains,
      access: input.access,
      deadlineAt: input.deadlineAt,
    });
  }

  async forKeys(input: {
    keys: readonly { domain: string; subject: string; predicate: string }[];
    domains: readonly string[];
    access: ConflictAccess;
    deadlineAt: number;
  }): Promise<ConflictProviderResult> {
    // 不按 predicate 名称过滤 keys：legacy envelope 判定必须基于节点 marker/历史严格形状，
    // 统一由 scanGroups 的 #conflictableTriple（与 findGroupsForCandidateNodes 同一 helper）执行。
    const allowed = new Set(input.domains?.length ? input.domains : []);
    const filtered = (input.keys ?? []).filter((key) => (
      input.access.allowedDomains.has(key.domain)
      && (allowed.size === 0 || allowed.has(key.domain))
      && typeof key.subject === 'string'
      && typeof key.predicate === 'string'
    ));
    if (filtered.length === 0) {
      return { state: 'ready', groups: [], sideNodes: {}, retryable: false };
    }
    return this.scanGroups({
      keys: filtered,
      domains: input.domains,
      access: input.access,
      deadlineAt: input.deadlineAt,
    });
  }
}
