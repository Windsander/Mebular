// Outbox item 编解码/脱敏/定义比较（纯函数）。
import { OUTBOX_FAILURE_HISTORY_MAX, type OutboxAmbiguity } from '../outbox-rotation.js';
import { redactText } from '../text.js';
import { type OutboxCommitted, type OutboxCommittedObject, type OutboxDetailFailure, type OutboxEnqueueInput, type OutboxFailureView, type OutboxItem, type OutboxReplacementIntent, type StoredRevivalIntent } from './types.js';

export const SENSITIVE_FIELD_RE = /^(?:authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|credential|private[-_]?key)$/i;

export function isReplacementIntent(value: unknown): value is OutboxReplacementIntent<OutboxItem> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const intent = value as Partial<OutboxReplacementIntent<OutboxItem>>;
  return intent.version === 1
    && intent.accepted === true
    && intent.reason === 'permanent_mixed'
    && typeof intent.parentId === 'string'
    && typeof intent.lineageRootId === 'string'
    && typeof intent.generation === 'number'
    && typeof intent.childBodyHash === 'string'
    && typeof intent.childRequestId === 'string'
    && typeof intent.error === 'string'
    && intent.failure !== undefined
    && intent.child !== undefined;
}

export function revivalIntentOf(value: unknown): StoredRevivalIntent | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const intent = value as Partial<StoredRevivalIntent>;
  return intent.version === 1
    && typeof intent.id === 'string'
    && typeof intent.createdAt === 'number'
    && typeof intent.lineageRootId === 'string'
    && (intent.kind === undefined || intent.kind === 'revival' || intent.kind === 'reenqueue')
    && isOutboxItem(intent.originalDead)
    && isOutboxItem(intent.revived)
    ? intent as StoredRevivalIntent
    : null;
}

export function itemBytes(item: unknown): number {
  return Buffer.byteLength(JSON.stringify(item), 'utf8');
}

export function sameEnqueueDefinition(existing: OutboxItem, input: OutboxEnqueueInput, id: string): boolean {
  const endpoint = input.endpoint.startsWith('/') ? input.endpoint : `/${input.endpoint}`;
  return existing.id === id
    && existing.requestId === (input.requestId ?? id)
    && existing.endpoint === endpoint
    && existing.method === (input.method ?? 'POST')
    && stableJson(existing.body) === stableJson(minimizeOutboxValue(input.body));
}

/** 只用于内部 outbox 定义对账；键序不同但语义相同的 JSON 必须判等。 */
export function stableJson(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) {
    let out = '[';
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0) out += ',';
      out += stableJson(value[index]);
    }
    return `${out}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort((left, right) => left.localeCompare(right));
  let out = '{';
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]!;
    if (index > 0) out += ',';
    out += `${JSON.stringify(key)}:${stableJson(record[key])}`;
  }
  return `${out}}`;
}

/**
 * outbox 的最后持久化边界：保留重放所需结构，但脱敏所有字符串并覆盖显式机密字段。
 * 认证材料本应只在 Authorization 头中；若调用方误放进 body，也绝不落盘。
 */
export function minimizeOutboxValue(value: unknown, key?: string): unknown {
  if (typeof value === 'string') {
    if (key && SENSITIVE_FIELD_RE.test(key)) return '[redacted]';
    return redactText(value).text;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry) => minimizeOutboxValue(entry));
  const out: Record<string, unknown> = {};
  for (const [entryKey, entryValue] of Object.entries(value as Record<string, unknown>)) {
    if (entryValue !== undefined) out[entryKey] = minimizeOutboxValue(entryValue, entryKey);
  }
  return out;
}

export function mergeCommitted(
  existing: OutboxCommitted | undefined,
  update: OutboxCommitted | undefined,
): OutboxCommitted | undefined {
  if (!update) return existing;
  const mergeList = (
    current: OutboxCommittedObject[] | undefined,
    next: OutboxCommittedObject[] | undefined,
  ): OutboxCommittedObject[] | undefined => {
    if (!next || next.length === 0) return current;
    const merged = new Map<string, OutboxCommittedObject>();
    for (const entry of current ?? []) merged.set(`${entry.kind ?? ''}\u0000${entry.id}`, { ...entry });
    for (const entry of next) {
      const key = `${entry.kind ?? ''}\u0000${entry.id}`;
      merged.set(key, { ...merged.get(key), ...entry });
    }
    return [...merged.values()];
  };
  return {
    ...(existing?.records || update.records ? { records: mergeList(existing?.records, update.records) } : {}),
    ...(existing?.details || update.details ? { details: mergeList(existing?.details, update.details) } : {}),
    ...(existing?.objects || update.objects ? { objects: mergeList(existing?.objects, update.objects) } : {}),
  };
}

export function mergeDetailFailures(
  existing: OutboxDetailFailure[] | undefined,
  update: readonly OutboxDetailFailure[] | undefined,
): OutboxDetailFailure[] | undefined {
  if (!update || update.length === 0) return existing;
  const merged = new Map<string, OutboxDetailFailure>();
  for (const failure of [...(existing ?? []), ...update]) {
    if (typeof failure.code !== 'string' || failure.code.length === 0) continue;
    merged.set(`${failure.code}\u0000${failure.retryable}`, {
      code: failure.code,
      retryable: failure.retryable === true,
    });
  }
  return [...merged.values()];
}

export function finalizeSnapshot(source: OutboxItem): OutboxItem {
  return {
    version: 1,
    id: source.id,
    requestId: source.requestId,
    endpoint: source.endpoint,
    method: source.method,
    body: {},
    createdAt: source.createdAt,
    attempts: source.attempts,
    lastAttemptAt: source.lastAttemptAt,
    lastError: source.lastError,
    ...(source.lastFailure ? { lastFailure: minimizeOutboxValue(source.lastFailure) as OutboxItem['lastFailure'] } : {}),
    ...(source.failureStage ? { failureStage: source.failureStage } : {}),
    ...(source.meta ? { meta: minimizeOutboxValue(source.meta) as OutboxItem['meta'] } : {}),
    ...(source.committed
      ? { committed: minimizeOutboxValue(source.committed) as OutboxItem['committed'] }
      : {}),
    ...(source.detailUnknown !== undefined ? { detailUnknown: source.detailUnknown } : {}),
    ...(source.detailFailures
      ? { detailFailures: minimizeOutboxValue(source.detailFailures) as OutboxItem['detailFailures'] }
      : {}),
    ...(source.lineageRootId ? { lineageRootId: source.lineageRootId } : {}),
    ...(source.generation !== undefined ? { generation: source.generation } : {}),
    ...(source.splitDepth !== undefined ? { splitDepth: source.splitDepth } : {}),
    ...(source.parentId !== undefined ? { parentId: source.parentId } : {}),
    ...(source.replacedBy ? { replacedBy: source.replacedBy } : {}),
    ...(source.state ? { state: source.state } : {}),
    ...(source.ambiguousUnresolved
      ? { ambiguousUnresolved: minimizeOutboxValue(source.ambiguousUnresolved) as OutboxItem['ambiguousUnresolved'] }
      : {}),
    ...(source.replayLeaseOwner ? { replayLeaseOwner: source.replayLeaseOwner } : {}),
    ...(blockedByParentOf(source) ? { blockedByParent: blockedByParentOf(source) } : {}),
  } as OutboxItem;
}

export function isOutboxItem(value: unknown): value is OutboxItem {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Partial<OutboxItem>;
  return item.version === 1
    && typeof item.id === 'string'
    && typeof item.requestId === 'string'
    && typeof item.endpoint === 'string'
    && (item.method === 'GET' || item.method === 'POST')
    && typeof item.createdAt === 'number'
    && typeof item.attempts === 'number';
}

/**
 * S2 deletion rebatch 子项在父项完成替换前不可租/不可重放：
 * `blockedByParent` 是持久化在 item JSON 上的临时 lineage fence（不进入 wire/body）。
 * OutboxItem 类型由 S0 冻结（types.ts 不在 S2 修改面），因此通过窄访问器读写。
 */
export function blockedByParentOf(item: unknown): string | undefined {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
  const value = (item as Record<string, unknown>).blockedByParent;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function withBlockedByParent(item: OutboxItem, parentId: string): OutboxItem {
  return { ...item, blockedByParent: parentId } as OutboxItem;
}

export function withoutBlockedByParent(item: OutboxItem): OutboxItem {
  if (blockedByParentOf(item) === undefined) return item;
  const copy: Record<string, unknown> = { ...(item as unknown as Record<string, unknown>) };
  delete copy.blockedByParent;
  return copy as unknown as OutboxItem;
}

/** 父项被 deletion rebatch 退休：清正文/证据/staging，只保留无正文审计与替换指针。 */
export function deletionReplacedParent(
  item: OutboxItem,
  childIds: readonly string[],
  now: number,
): OutboxItem {
  const meta = item.meta ? { ...item.meta } : undefined;
  if (meta) {
    delete meta.evidence;
    delete meta.stagingChunkIds;
  }
  const record: Record<string, unknown> = {
    ...(item as unknown as Record<string, unknown>),
    body: {},
    state: 'replaced',
    replacedBy: childIds.length === 1 ? childIds[0]! : childIds.join(','),
    replacedReason: 'deletion_rebatch',
    replacedAt: now,
    replacedChildren: [...childIds],
    meta: meta ?? {},
  };
  delete record.replacementIntent;
  delete record.rotationIntent;
  delete record.replayLeaseUntil;
  delete record.replayLeaseOwner;
  delete record.replayLeaseMs;
  delete record.replayLeaseGeneration;
  delete record.blockedByParent;
  return record as unknown as OutboxItem;
}

export function isAmbiguousItem(item: OutboxItem | null | undefined): boolean {
  if (!item) return false;
  return item.ambiguousUnresolved?.possibleCommit === true
    || item.lastFailure?.possibleCommit === true;
}

export function ambiguityOfFailure(failure: OutboxFailureView | undefined, at: number): OutboxAmbiguity | null {
  if (!failure?.possibleCommit) return null;
  return {
    code: failure.code,
    at: failure.at ?? at,
    possibleCommit: true,
  };
}

export function appendFailureHistory(
  item: OutboxItem,
  failure: OutboxFailureView | undefined,
): OutboxFailureView[] | undefined {
  if (!failure) return item.failures;
  const entry = minimizeOutboxValue({
    ...failure,
    code: redactText(failure.code).text.slice(0, 128),
    ...(failure.message ? { message: redactText(failure.message).text.slice(0, 256) } : {}),
  }) as OutboxFailureView;
  return [...(item.failures ?? []), entry].slice(-OUTBOX_FAILURE_HISTORY_MAX);
}
