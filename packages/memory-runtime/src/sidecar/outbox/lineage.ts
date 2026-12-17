// Outbox lineage 推导/投影/定义 fence 比较（纯函数，不读写磁盘）。
import { stableJson } from './codec.js';
import { type OutboxItem, type ProjectedOutboxLineage } from './types.js';

export interface NormalizedLineageValue {
  generation: number;
  splitDepth: number;
  lineageRootId: string;
  createdAt: number;
}

export interface LineageNormalizationResult {
  values: Map<string, NormalizedLineageValue>;
  resetRootIds: Set<string>;
  error?: string;
}

/**
 * 按真实 lineage edge 重算 generation/splitDepth：
 * - meta.replacementOf / parent dead + replacementOf -> splitDepth+1
 * - replacedBy -> generation+1
 * 旧 generation 不参与推导；无法判定 edge 类型/链断裂时整条 lineage fail closed。
 */
export function normalizeLineageMembers(members: readonly OutboxItem[]): LineageNormalizationResult {
  const byId = new Map(members.map((member) => [member.id, member]));
  const rotationParentsByChild = new Map<string, string[]>();
  for (const parent of members) {
    if (typeof parent.replacedBy !== 'string') continue;
    const parents = rotationParentsByChild.get(parent.replacedBy) ?? [];
    parents.push(parent.id);
    rotationParentsByChild.set(parent.replacedBy, parents);
  }
  const parentOf = new Map<string, { id: string; kind: 'rotation' | 'replacement' } | null>();
  const resetRootIds = new Set<string>();
  let error: string | undefined;

  for (const member of members) {
    if (typeof member.meta?.lineageResetAt === 'number'
      && (member.parentId === null || member.parentId === undefined)) {
      // 只承认真正的 reset 节点（parentId==null）；后代继承的 reset 字段不可绕过 generation cap。
      resetRootIds.add(member.id);
      parentOf.set(member.id, null);
      continue;
    }
    const candidates = new Map<string, Set<'rotation' | 'replacement'>>();
    const add = (parentId: string, kind: 'rotation' | 'replacement'): void => {
      const kinds = candidates.get(parentId) ?? new Set();
      kinds.add(kind);
      candidates.set(parentId, kinds);
    };
    if (typeof member.parentId === 'string') {
      if (!byId.has(member.parentId)) {
        error = `lineage chain broken：${member.id} parentId=${member.parentId} 不存在`;
      } else {
        // parentId 单独出现时，由 replacementOf / replacedBy 决定边类型。
        candidates.set(member.parentId, candidates.get(member.parentId) ?? new Set());
      }
    }
    if (typeof member.meta?.replacementOf === 'string') {
      if (!byId.has(member.meta.replacementOf)) {
        error = `lineage chain broken：${member.id} replacementOf=${member.meta.replacementOf} 不存在`;
      } else {
        add(member.meta.replacementOf, 'replacement');
      }
    }
    for (const parentId of rotationParentsByChild.get(member.id) ?? []) {
      add(parentId, 'rotation');
    }
    if (candidates.size > 1) {
      error = `lineage chain ambiguous：${member.id} 有多个 parent`;
      parentOf.set(member.id, null);
      continue;
    }
    if (candidates.size === 0) {
      parentOf.set(member.id, null);
      continue;
    }
    const [parentId, kinds] = [...candidates.entries()][0]!;
    if (kinds.size > 1) {
      error = `lineage edge ambiguous：${member.id} 同时像 rotation 与 replacement`;
      parentOf.set(member.id, null);
      continue;
    }
    const kind = kinds.size === 1 ? [...kinds][0]! : null;
    if (kind === null) {
      error = `lineage edge undecidable：${member.id} parentId=${parentId} 缺少 replacementOf/replacedBy`;
      parentOf.set(member.id, null);
      continue;
    }
    parentOf.set(member.id, { id: parentId, kind });
  }

  const children = new Map<string, string[]>();
  for (const [childId, parent] of parentOf) {
    if (!parent) continue;
    const list = children.get(parent.id) ?? [];
    list.push(childId);
    children.set(parent.id, list);
  }
  const roots = [...parentOf.entries()].filter(([, parent]) => parent === null).map(([id]) => id);
  if (roots.length === 0) {
    error = 'lineage 没有 root（可能存在环）';
  }
  const resetRoots = roots.filter((id) => typeof byId.get(id)?.meta?.lineageResetAt === 'number');
  if (roots.length > 1 && resetRoots.length === 0) {
    error = 'lineage 存在多个 root（链断裂或混合 lineage）';
  }

  const values = new Map<string, NormalizedLineageValue>();
  const queue: Array<{
    id: string;
    generation: number;
    splitDepth: number;
    lineageRootId: string;
    createdAt: number;
  }> = [];
  for (const rootId of roots) {
    const root = byId.get(rootId)!;
    const reset = resetRootIds.has(rootId);
    queue.push({
      id: rootId,
      // root 没有入边：保留既有正 generation（exhausted/reset 审计）与 splitDepth；
      // 有真实边的子节点完全按 edge 重算，不信任旧 generation。
      generation: reset ? 0
        : typeof root.generation === 'number' && root.generation >= 0
          ? root.generation
          : 0,
      splitDepth: typeof root.splitDepth === 'number' && root.splitDepth >= 0
        ? root.splitDepth
        : 0,
      lineageRootId: rootId,
      createdAt: root.createdAt,
    });
  }
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (values.has(current.id)) {
      error = `lineage 节点存在多父/环：${current.id}`;
      continue;
    }
    values.set(current.id, {
      generation: current.generation,
      splitDepth: current.splitDepth,
      lineageRootId: current.lineageRootId,
      createdAt: current.createdAt,
    });
    for (const childId of children.get(current.id) ?? []) {
      const edge = parentOf.get(childId);
      if (!edge) continue;
      const child = byId.get(childId)!;
      queue.push({
        id: childId,
        generation: current.generation + (edge.kind === 'rotation' ? 1 : 0),
        splitDepth: current.splitDepth + (edge.kind === 'replacement' ? 1 : 0),
        lineageRootId: current.lineageRootId,
        // 真实 58cb child 与 parent 同 createdAt；自动 replacement edge 归一化为严格递增，
        // 兼容旧 comparator 与 C1.1 tuple 复用校验。
        createdAt: edge.kind === 'replacement'
          ? Math.max(child.createdAt, current.createdAt + 1)
          : child.createdAt,
      });
    }
  }
  if (values.size !== members.length) {
    error ??= `lineage 存在不可达/孤立节点：${[...byId.keys()].filter((id) => !values.has(id)).join(',')}`;
  }
  return { values, resetRootIds, ...(error ? { error } : {}) };
}

export function hasLegacyLineageMetadata(members: readonly OutboxItem[]): boolean {
  const byId = new Map(members.map((member) => [member.id, member]));
  return members.some((member) => (
    !(Number.isInteger(member.splitDepth) && (member.splitDepth as number) >= 0)
    || typeof member.meta?.lineageNormalizationError === 'string'
    || (typeof member.meta?.lineageResetAt === 'number'
      && member.parentId !== null && member.parentId !== undefined)
    || (typeof member.meta?.replacementOf === 'string'
      && byId.get(member.meta.replacementOf)?.createdAt !== undefined
      && member.createdAt <= byId.get(member.meta.replacementOf)!.createdAt)
  ));
}

/**
 * 只读投影：doctor/list/diagnostics 用它显示 legacy lineage 的推导值，但不写盘。
 * 持久化迁移只允许走 BoundedOutbox.normalizeLineages（mutation + lineage lock）。
 */
export function projectOutboxLineages(
  items: readonly OutboxItem[],
): Map<string, ProjectedOutboxLineage> {
  const projection = new Map<string, ProjectedOutboxLineage>();
  for (const item of items) {
    projection.set(item.id, {
      generation: Number.isInteger(item.generation) && (item.generation as number) >= 0
        ? item.generation as number : 0,
      splitDepth: Number.isInteger(item.splitDepth) && (item.splitDepth as number) >= 0
        ? item.splitDepth as number : 0,
      lineageRootId: typeof item.lineageRootId === 'string' && item.lineageRootId.length > 0
        ? item.lineageRootId : item.id,
      createdAt: item.createdAt,
      ...(typeof item.meta?.lineageNormalizationError === 'string'
        ? { normalizationError: item.meta.lineageNormalizationError } : {}),
    });
  }
  if (items.length === 0) return projection;
  const effectiveItems = [...items];
  const byId = new Map(effectiveItems.map((item) => [item.id, item]));
  const idCounts = new Map<string, number>();
  for (const item of effectiveItems) idCounts.set(item.id, (idCounts.get(item.id) ?? 0) + 1);
  const duplicates = new Set([...idCounts.entries()].filter(([, count]) => count > 1).map(([id]) => id));

  const rootParent = new Map<string, string>();
  for (const item of effectiveItems) rootParent.set(item.id, item.id);
  const find = (id: string): string => {
    let current = id;
    while (rootParent.get(current) !== current) current = rootParent.get(current)!;
    return current;
  };
  const union = (left: string, right: string): void => {
    const l = find(left);
    const r = find(right);
    if (l !== r) rootParent.set(r, l);
  };
  const childrenByReplacedBy = new Map<string, string[]>();
  for (const item of effectiveItems) {
    if (typeof item.replacedBy !== 'string') continue;
    const children = childrenByReplacedBy.get(item.replacedBy) ?? [];
    children.push(item.id);
    childrenByReplacedBy.set(item.replacedBy, children);
  }
  for (const item of effectiveItems) {
    const links = [
      typeof item.parentId === 'string' ? item.parentId : null,
      typeof item.meta?.replacementOf === 'string' ? item.meta.replacementOf : null,
      typeof item.replacedBy === 'string' ? item.replacedBy : null,
      ...(childrenByReplacedBy.get(item.id) ?? []),
    ];
    for (const link of links) {
      if (link && byId.has(link)) union(item.id, link);
    }
  }
  const components = new Map<string, OutboxItem[]>();
  for (const item of effectiveItems) {
    const key = find(item.id);
    const group = components.get(key) ?? [];
    group.push(item);
    components.set(key, group);
  }
  for (const members of components.values()) {
    if (members.some((member) => duplicates.has(member.id))) {
      for (const member of members) {
        projection.set(member.id, {
          ...projection.get(member.id)!,
          normalizationError: 'lineage id 同时存在于多个状态目录，拒绝跨状态覆盖',
        });
      }
      continue;
    }
    if (!hasLegacyLineageMetadata(members)) continue;
    const result = normalizeLineageMembers(members);
    for (const member of members) {
      if (result.error) {
        projection.set(member.id, {
          ...projection.get(member.id)!,
          normalizationError: result.error,
        });
      } else {
        const value = result.values.get(member.id);
        if (value) {
          projection.set(member.id, {
            generation: value.generation,
            splitDepth: value.splitDepth,
            lineageRootId: value.lineageRootId,
            createdAt: value.createdAt,
          });
        }
      }
    }
  }
  return projection;
}

function sameCanonicalJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return JSON.stringify(left) === JSON.stringify(right);
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!sameCanonicalJson(left[index], right[index])) return false;
    }
    return true;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined);
  const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(rightRecord, key) || rightRecord[key] === undefined) return false;
    if (!sameCanonicalJson(leftRecord[key], rightRecord[key])) return false;
  }
  return true;
}

export function sameNormalizationMemberDefinition(current: OutboxItem,
    expected: OutboxItem,): boolean {
    return current.id === expected.id
      && current.requestId === expected.requestId
      && current.endpoint === expected.endpoint
      && current.method === expected.method
      && sameCanonicalJson(current.body, expected.body)
      && current.createdAt === expected.createdAt
      && (current.expiresAt ?? null) === (expected.expiresAt ?? null)
      && (current.parentId ?? null) === (expected.parentId ?? null)
      && (current.meta?.replacementOf ?? null) === (expected.meta?.replacementOf ?? null)
      && (current.replacedBy ?? null) === (expected.replacedBy ?? null);
  }

export function sameRevivalDefinition(current: OutboxItem, expected: OutboxItem): boolean {
    const stableMeta = (item: OutboxItem): string => {
      const meta = { ...(item.meta ?? {}) };
      // normalize 在 partial rollback window 可能写下的诊断 marker 不属于定义 fence。
      delete meta.lineageNormalizationError;
      return stableJson(meta);
    };
    return current.id === expected.id
      && current.requestId === expected.requestId
      && current.endpoint === expected.endpoint
      && current.method === expected.method
      && stableJson(current.body) === stableJson(expected.body)
      && current.createdAt === expected.createdAt
      && (current.expiresAt ?? null) === (expected.expiresAt ?? null)
      && (current.lineageRootId ?? current.id) === (expected.lineageRootId ?? expected.id)
      && (current.parentId ?? null) === (expected.parentId ?? null)
      && (current.generation ?? 0) === (expected.generation ?? 0)
      && (current.splitDepth ?? 0) === (expected.splitDepth ?? 0)
      && (current.state ?? 'active') === (expected.state ?? 'active')
      && current.attempts === expected.attempts
      && (current.lastAttemptAt ?? null) === (expected.lastAttemptAt ?? null)
      && (current.lastError ?? null) === (expected.lastError ?? null)
      && (current.nextAttemptAt ?? null) === (expected.nextAttemptAt ?? null)
      && (current.deadAt ?? null) === (expected.deadAt ?? null)
      && (current.error ?? null) === (expected.error ?? null)
      && (current.failureStage ?? null) === (expected.failureStage ?? null)
      && stableJson(current.lastFailure ?? null) === stableJson(expected.lastFailure ?? null)
      && stableJson(current.failures ?? null) === stableJson(expected.failures ?? null)
      && stableJson(current.rotationIntent ?? null) === stableJson(expected.rotationIntent ?? null)
      && stableJson(current.replacementIntent ?? null) === stableJson(expected.replacementIntent ?? null)
      && stableMeta(current) === stableMeta(expected);
  }

/** 终端 dead（如 generation-exhausted dead-letter）与 revived 项同一身份，仅终态字段不同。 */
export function sameRevivalTerminalIdentity(current: OutboxItem, expected: OutboxItem): boolean {
    const stableMeta = (item: OutboxItem): string => {
      const meta = { ...(item.meta ?? {}) };
      delete meta.lineageNormalizationError;
      return stableJson(meta);
    };
    return current.id === expected.id
      && current.requestId === expected.requestId
      && current.endpoint === expected.endpoint
      && current.method === expected.method
      && stableJson(current.body) === stableJson(expected.body)
      && current.createdAt === expected.createdAt
      && (current.expiresAt ?? null) === (expected.expiresAt ?? null)
      && (current.lineageRootId ?? current.id) === (expected.lineageRootId ?? expected.id)
      && (current.parentId ?? null) === (expected.parentId ?? null)
      && current.state === 'dead'
      && stableMeta(current) === stableMeta(expected);
  }
