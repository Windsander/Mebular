// Outbox item 编解码/脱敏/定义比较（纯函数）。
import { OUTBOX_FAILURE_HISTORY_MAX, type OutboxAmbiguity } from '../outbox-rotation.js';
import { B1_NORMALIZATION_UNICODE_VERSION, B1_NORMALIZATION_VERSION } from '../normalization.js';
import { redactText } from '../text.js';
import { type OutboxCommitted, type OutboxCommittedObject, type OutboxDetailFailure, type OutboxEnqueueInput, type OutboxFailureView, type OutboxItem, type OutboxReplacementIntent, type StoredRevivalIntent } from './types.js';
import * as deletionCore from './types.js';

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

// ---------------------------------------------------------------------------
// S2 deletion classification shared core（online 409 与 outbox replay 共用）
// ---------------------------------------------------------------------------

export interface DeletionBatchMirrorView {
  available: boolean;
  ledgerState: string;
  index: any;
  incompleteNamespaces?: Record<string, unknown>;
}

export interface DeletionBatchAuditEntry {
  index: number;
  clientItemId: string | null;
  reason: string;
}

export interface DeletionBatchClassification {
  mirrorUnavailable: boolean;
  scopeGuardIncomplete: boolean;
  removed: number[];
  kept: number[];
  audit: DeletionBatchAuditEntry[];
  removedSourceIds: Set<string>;
  liveParentIds: Map<string, string[]>;
  removedStagingIds: string[];
  prunedDetailIndices: number[];
}

function codecPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 统一 outbox/online item 的 deletion origin 构造（§1.3 outbox 规则）。 */
export function buildDeletionOriginForItem(
  endpoint: 'write' | 'detail',
  inner: Record<string, unknown>,
  item: OutboxItem,
): Record<string, unknown> {
  const body = codecPlainObject(item.body) ? item.body : {};
  const meta = (codecPlainObject(item.meta) ? item.meta : {}) as Record<string, unknown>;
  const prov = codecPlainObject(inner.provenance) ? inner.provenance : {};
  const metadata = codecPlainObject(inner.metadata) ? inner.metadata : {};
  const metaDomain = deletionCore.normalizeDomainValue(meta.domain);
  const domain = deletionCore.normalizeDomainValue(inner.domain)
    ?? (metaDomain !== undefined && meta.domain !== meta.threadId ? metaDomain : undefined);
  const threadId = deletionCore.safeStr(inner.threadId, 160)
    ?? deletionCore.safeStr(prov.threadId, 160)
    ?? deletionCore.safeStr(meta.threadId, 160);
  const clientItemId = deletionCore.safeStr(deletionCore.extractClientItemIdFromMetadata(metadata), 256)
    ?? deletionCore.safeStr(inner.clientItemId, 256);
  const pushStrings = (target: string[], value: unknown): void => {
    if (typeof value === 'string' && value.length > 0) target.push(value);
    else if (Array.isArray(value)) {
      for (const entry of value) if (typeof entry === 'string' && entry.length > 0) target.push(entry);
    }
  };
  const sourceChunkIds: string[] = [];
  pushStrings(sourceChunkIds, prov.sourceChunkId);
  pushStrings(sourceChunkIds, prov.sourceChunkIds);
  pushStrings(sourceChunkIds, inner.sourceChunkIds);
  for (const key of ['spans', 'evidenceRefs', 'evidence']) {
    const list = Array.isArray(prov[key]) ? prov[key] as unknown[] : (Array.isArray(inner[key]) ? inner[key] as unknown[] : []);
    for (const entry of list) {
      if (!codecPlainObject(entry)) continue;
      pushStrings(sourceChunkIds, entry.sourceChunkId);
      if (codecPlainObject(entry.detailRef)) pushStrings(sourceChunkIds, entry.detailRef.sourceChunkId);
    }
  }
  const ledgerBatchId = typeof meta.ledgerBatchId === 'string' ? meta.ledgerBatchId : undefined;
  const batchIdsRaw: string[] = [];
  const b1Extraction = codecPlainObject(meta.b1Extraction) ? meta.b1Extraction : {};
  pushStrings(batchIdsRaw, b1Extraction.batchId);
  pushStrings(batchIdsRaw, body.batchId);
  pushStrings(batchIdsRaw, inner.batchId);
  pushStrings(batchIdsRaw, codecPlainObject(prov.extraction) ? prov.extraction.batchId : undefined);
  pushStrings(batchIdsRaw, prov.batchId);
  pushStrings(batchIdsRaw, meta.batchId);
  pushStrings(batchIdsRaw, metadata.batchId);
  if (codecPlainObject(metadata.idempotency)) pushStrings(batchIdsRaw, metadata.idempotency.batchId);
  const batchIds = deletionCore.uniqSorted(
    ledgerBatchId ? batchIdsRaw.filter((id) => id !== ledgerBatchId) : batchIdsRaw,
    256,
  ).slice(0, 32);
  const ledgerRequestId = typeof meta.ledgerRequestId === 'string' ? meta.ledgerRequestId : undefined;
  const requestIdsRaw: string[] = [];
  pushStrings(requestIdsRaw, item.requestId);
  pushStrings(requestIdsRaw, body.requestId);
  pushStrings(requestIdsRaw, inner.requestId);
  pushStrings(requestIdsRaw, meta.requestId);
  pushStrings(requestIdsRaw, metadata.requestId);
  if (codecPlainObject(metadata.idempotency)) pushStrings(requestIdsRaw, metadata.idempotency.requestId);
  const requestIds = deletionCore.uniqSorted(
    ledgerRequestId ? requestIdsRaw.filter((id) => id !== ledgerRequestId) : requestIdsRaw,
    256,
  ).slice(0, 16);
  const evidenceTimes: unknown[] = [];
  for (const key of ['spans', 'evidenceRefs', 'evidence']) {
    const list = Array.isArray(prov[key]) ? prov[key] as unknown[] : (Array.isArray(inner[key]) ? inner[key] as unknown[] : []);
    for (const entry of list) if (codecPlainObject(entry)) evidenceTimes.push(entry.at);
  }
  let createdAt: number | undefined;
  for (const candidate of [
    meta.originCreatedAt,
    item.createdAt,
    inner.createdAt,
    body.originCreatedAt,
    prov.at,
    ...evidenceTimes,
  ]) {
    if (!deletionCore.isSafeTime(candidate)) continue;
    const candidateAt = candidate as number;
    if (createdAt === undefined || candidateAt < createdAt) createdAt = candidateAt;
  }
  const b1 = prov.evidenceVersion === 1
    || (codecPlainObject(body.provenance) && body.provenance.evidenceVersion === 1);
  const explicit = b1 ? false : meta.originExplicit === true;
  const recordId = deletionCore.safeStr(inner.recordId, 256);
  const detailId = endpoint === 'detail' ? deletionCore.safeStr(inner.detailId, 256) : undefined;
  return deletionCore.omitUndefinedKeys({
    domain,
    threadId,
    clientItemId,
    ...(recordId !== undefined ? { recordId } : {}),
    ...(detailId !== undefined ? { detailId } : {}),
    batchIds,
    requestIds,
    sourceChunkIds: deletionCore.uniqSorted(sourceChunkIds, 256).slice(0, 128),
    ...(createdAt !== undefined ? { createdAt } : {}),
    b1,
    explicit,
  }) as Record<string, unknown>;
}

// B1 嵌套 provenance 字段级校验（对齐 capability validateEvidenceMetaStrict /
// validateDetailSpan / validateEvidenceRef 的必填字段与类型；legacy 无 evidence 不误杀）。
const B1_SOURCE_CHUNK_ID_RE = /^c_[0-9a-f]{40}$/u;
const B1_SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
const B1_EVIDENCE_ALLOWED_KEYS = new Set([
  'sourceChunkId', 'messageId', 'role', 'at', 'chunkIndex', 'contentHash',
  'quoteHash', 'spanStart', 'spanEnd', 'quoteLength', 'normalizationVersion',
  'unicodeVersion', 'detailRef', 'verification', 'quoteKind',
]);
const B1_DETAIL_REF_KEYS = new Set([
  'detailDomain', 'detailKind', 'threadId', 'chunkIndex', 'contentHash',
  'sourceChunkId', 'messageId', 'role',
]);
const B1_FORBIDDEN_PLAINTEXT_KEYS = new Set([
  'quote', 'text', 'content', 'rawText', 'snippet', 'body', 'plaintext', 'contentText',
]);
const B1_SPAN_ALLOWED_KEYS = new Set([
  'recordId', 'sourceChunkId', 'messageId', 'role', 'spanStart', 'spanEnd',
  'quoteLength', 'quoteHash', 'normalizationVersion', 'unicodeVersion',
]);
const B1_REF_ALLOWED_KEYS = new Set([
  'recordId', 'sourceChunkId', 'messageId', 'role', 'quoteHash', 'quoteLength',
]);
const B1_ALLOWED_ROLES = new Set(['user', 'assistant']);
const B1_OPEN_VALID_TO = 9_999_999_999_999;

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validateB1WriteEvidenceEntry(
  raw: unknown,
  itemDomain: string | undefined,
): { ok: true } | { ok: false; reason: string } {
  if (!codecPlainObject(raw)) return { ok: false, reason: 'b1_evidence_invalid' };
  const entry = raw;
  for (const key of Object.keys(entry)) {
    if (B1_FORBIDDEN_PLAINTEXT_KEYS.has(key)) return { ok: false, reason: 'b1_evidence_plaintext_key' };
    if (!B1_EVIDENCE_ALLOWED_KEYS.has(key)) return { ok: false, reason: 'b1_evidence_unknown_key' };
  }
  if (typeof entry.sourceChunkId !== 'string' || !B1_SOURCE_CHUNK_ID_RE.test(entry.sourceChunkId)) {
    return { ok: false, reason: 'b1_evidence_source_chunk_id_invalid' };
  }
  if (typeof entry.messageId !== 'string' || entry.messageId.length === 0 || entry.messageId.length > 256) {
    return { ok: false, reason: 'b1_evidence_message_id_invalid' };
  }
  if (typeof entry.role !== 'string' || !B1_ALLOWED_ROLES.has(entry.role)) {
    return { ok: false, reason: 'b1_evidence_role_invalid' };
  }
  if (!isPositiveSafeInt(entry.at)) return { ok: false, reason: 'b1_evidence_at_invalid' };
  if (!isNonNegativeSafeInt(entry.chunkIndex)) return { ok: false, reason: 'b1_evidence_chunk_index_invalid' };
  if (typeof entry.contentHash !== 'string' || !B1_SHA256_HEX_RE.test(entry.contentHash)) {
    return { ok: false, reason: 'b1_evidence_content_hash_invalid' };
  }
  if (entry.normalizationVersion !== B1_NORMALIZATION_VERSION) {
    return { ok: false, reason: 'b1_evidence_normalization_invalid' };
  }
  if (entry.unicodeVersion !== B1_NORMALIZATION_UNICODE_VERSION) {
    return { ok: false, reason: 'b1_evidence_unicode_invalid' };
  }
  if (entry.quoteKind !== 'quote' && entry.quoteKind !== 'summary') {
    return { ok: false, reason: 'b1_evidence_quote_kind_invalid' };
  }
  if (entry.verification !== 'verified' && entry.verification !== 'summary_only' && entry.verification !== 'unverified') {
    return { ok: false, reason: 'b1_evidence_verification_invalid' };
  }
  if (!isNonNegativeSafeInt(entry.spanStart)
    || !isNonNegativeSafeInt(entry.spanEnd)
    || !isNonNegativeSafeInt(entry.quoteLength)) {
    return { ok: false, reason: 'b1_evidence_span_invalid' };
  }
  if (entry.spanEnd < entry.spanStart || entry.spanEnd - entry.spanStart !== entry.quoteLength) {
    return { ok: false, reason: 'b1_evidence_span_invalid' };
  }
  if (entry.quoteKind === 'quote') {
    if (entry.quoteLength <= 0) return { ok: false, reason: 'b1_evidence_span_invalid' };
    if (typeof entry.quoteHash !== 'string' || !B1_SHA256_HEX_RE.test(entry.quoteHash)) {
      return { ok: false, reason: 'b1_evidence_quote_hash_invalid' };
    }
  } else if (entry.quoteHash !== null && entry.quoteHash !== undefined) {
    if (typeof entry.quoteHash !== 'string' || !B1_SHA256_HEX_RE.test(entry.quoteHash)) {
      return { ok: false, reason: 'b1_evidence_quote_hash_invalid' };
    }
  }
  if (!codecPlainObject(entry.detailRef)) return { ok: false, reason: 'b1_evidence_detail_ref_missing' };
  const detailRef = entry.detailRef;
  for (const key of Object.keys(detailRef)) {
    if (!B1_DETAIL_REF_KEYS.has(key)) return { ok: false, reason: 'b1_evidence_detail_ref_invalid' };
  }
  if (!isNonNegativeSafeInt(detailRef.chunkIndex)) {
    return { ok: false, reason: 'b1_evidence_detail_ref_invalid' };
  }
  if (detailRef.sourceChunkId !== entry.sourceChunkId
    || detailRef.messageId !== entry.messageId
    || detailRef.role !== entry.role
    || detailRef.chunkIndex !== entry.chunkIndex
    || detailRef.contentHash !== entry.contentHash) {
    return { ok: false, reason: 'b1_evidence_detail_ref_mismatch' };
  }
  if (typeof detailRef.detailDomain !== 'string' || detailRef.detailDomain.length === 0) {
    return { ok: false, reason: 'b1_evidence_detail_ref_invalid' };
  }
  if (itemDomain !== undefined && detailRef.detailDomain !== itemDomain) {
    return { ok: false, reason: 'b1_evidence_detail_ref_domain_mismatch' };
  }
  if (typeof detailRef.detailKind !== 'string' || detailRef.detailKind.length === 0) {
    return { ok: false, reason: 'b1_evidence_detail_ref_invalid' };
  }
  if (typeof detailRef.threadId !== 'string' || detailRef.threadId.length === 0) {
    return { ok: false, reason: 'b1_evidence_detail_ref_invalid' };
  }
  return { ok: true };
}

function validateB1DetailSpan(
  raw: unknown,
  recordIds: readonly string[],
): { ok: true } | { ok: false; reason: string } {
  if (!codecPlainObject(raw)) return { ok: false, reason: 'spans_invalid' };
  const span = raw;
  for (const key of Object.keys(span)) {
    if (B1_FORBIDDEN_PLAINTEXT_KEYS.has(key) || !B1_SPAN_ALLOWED_KEYS.has(key)) {
      return { ok: false, reason: 'spans_invalid' };
    }
  }
  if (typeof span.recordId !== 'string' || span.recordId.length === 0) {
    return { ok: false, reason: 'spans_invalid' };
  }
  if (recordIds.length > 0 && !recordIds.includes(span.recordId)) {
    return { ok: false, reason: 'spans_invalid' };
  }
  if (typeof span.sourceChunkId !== 'string' || !B1_SOURCE_CHUNK_ID_RE.test(span.sourceChunkId)) {
    return { ok: false, reason: 'spans_invalid' };
  }
  if (typeof span.messageId !== 'string' || span.messageId.length === 0) {
    return { ok: false, reason: 'spans_invalid' };
  }
  if (typeof span.role !== 'string' || !B1_ALLOWED_ROLES.has(span.role)) {
    return { ok: false, reason: 'spans_invalid' };
  }
  if (!isNonNegativeSafeInt(span.spanStart)
    || !isNonNegativeSafeInt(span.spanEnd)
    || !isNonNegativeSafeInt(span.quoteLength)) {
    return { ok: false, reason: 'spans_invalid' };
  }
  if (span.spanEnd <= span.spanStart || span.spanEnd - span.spanStart !== span.quoteLength) {
    return { ok: false, reason: 'spans_invalid' };
  }
  if (typeof span.quoteHash !== 'string' || !B1_SHA256_HEX_RE.test(span.quoteHash)) {
    return { ok: false, reason: 'spans_invalid' };
  }
  if (span.normalizationVersion !== B1_NORMALIZATION_VERSION || span.unicodeVersion !== B1_NORMALIZATION_UNICODE_VERSION) {
    return { ok: false, reason: 'spans_invalid' };
  }
  return { ok: true };
}

function validateB1DetailEvidenceRef(
  raw: unknown,
  recordIds: readonly string[],
): { ok: true } | { ok: false; reason: string } {
  if (!codecPlainObject(raw)) return { ok: false, reason: 'evidence_refs_invalid' };
  const ref = raw;
  for (const key of Object.keys(ref)) {
    if (B1_FORBIDDEN_PLAINTEXT_KEYS.has(key) || !B1_REF_ALLOWED_KEYS.has(key)) {
      return { ok: false, reason: 'evidence_refs_invalid' };
    }
  }
  if (typeof ref.recordId !== 'string' || ref.recordId.length === 0) {
    return { ok: false, reason: 'evidence_refs_invalid' };
  }
  if (recordIds.length > 0 && !recordIds.includes(ref.recordId)) {
    return { ok: false, reason: 'evidence_refs_invalid' };
  }
  if (typeof ref.sourceChunkId !== 'string' || !B1_SOURCE_CHUNK_ID_RE.test(ref.sourceChunkId)) {
    return { ok: false, reason: 'evidence_refs_invalid' };
  }
  if (ref.messageId !== undefined && typeof ref.messageId !== 'string') {
    return { ok: false, reason: 'evidence_refs_invalid' };
  }
  if (ref.role !== undefined && (typeof ref.role !== 'string' || !B1_ALLOWED_ROLES.has(ref.role))) {
    return { ok: false, reason: 'evidence_refs_invalid' };
  }
  if (ref.quoteHash !== undefined
    && (typeof ref.quoteHash !== 'string' || !B1_SHA256_HEX_RE.test(ref.quoteHash))) {
    return { ok: false, reason: 'evidence_refs_invalid' };
  }
  if (ref.quoteLength !== undefined && !isNonNegativeSafeInt(ref.quoteLength)) {
    return { ok: false, reason: 'evidence_refs_invalid' };
  }
  return { ok: true };
}

/** 逐项 schema 校验（非删除致坏 item 按项剔除并记无正文审计，不生成坏子项）。 */
export function validateDeletionBatchItem(
  endpoint: 'write' | 'detail',
  raw: unknown,
  now: number = Date.now(),
): { ok: true } | { ok: false; reason: string } {
  if (!codecPlainObject(raw)) return { ok: false, reason: 'item_not_object' };
  const item = raw;
  if (deletionCore.safeStr(item.clientItemId, 256) === undefined) return { ok: false, reason: 'client_item_id_invalid' };
  if (deletionCore.normalizeDomainValue(item.domain) === undefined) return { ok: false, reason: 'domain_invalid' };
  if (item.provenance !== undefined && !codecPlainObject(item.provenance)) {
    return { ok: false, reason: 'provenance_invalid' };
  }
  const prov = codecPlainObject(item.provenance) ? item.provenance : {};
  const itemDomain = typeof item.domain === 'string' ? item.domain : undefined;
  if (endpoint === 'write') {
    if (deletionCore.safeStr(item.kind, 64) === undefined) return { ok: false, reason: 'kind_invalid' };
    if (!codecPlainObject(item.content)) return { ok: false, reason: 'content_invalid' };
    // capability validateWriteItem 先于 provenance 校验有效时间：缺省 validFrom=now()/validTo=OPEN，且 validTo<validFrom 即 422。
    if (item.validFrom !== undefined && item.validFrom !== null
      && (typeof item.validFrom !== 'number' || !Number.isFinite(item.validFrom))) {
      return { ok: false, reason: 'valid_from_invalid' };
    }
    if (item.validTo !== undefined && item.validTo !== null
      && (typeof item.validTo !== 'number' || !Number.isFinite(item.validTo))) {
      return { ok: false, reason: 'valid_to_invalid' };
    }
    const capNow = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
    const capValidFrom = item.validFrom === undefined || item.validFrom === null
      ? capNow
      : item.validFrom as number;
    const capValidTo = item.validTo === undefined || item.validTo === null
      ? B1_OPEN_VALID_TO
      : item.validTo as number;
    if (capValidTo < capValidFrom) return { ok: false, reason: 'valid_to_before_valid_from' };
    if (prov.evidenceVersion === 1) {
      if (!Array.isArray(prov.evidence) || prov.evidence.length === 0) {
        return { ok: false, reason: 'b1_evidence_empty' };
      }
      const seenEvidence = new Set<string>();
      for (const entry of prov.evidence) {
        const checked = validateB1WriteEvidenceEntry(entry, itemDomain);
        if (!checked.ok) return checked;
        const ev = entry as Record<string, unknown>;
        const key = [
          String(ev.sourceChunkId ?? ''), String(ev.messageId ?? ''), String(ev.role ?? ''),
          String(ev.quoteKind ?? ''), String(ev.spanStart ?? ''), String(ev.spanEnd ?? ''),
          String(ev.quoteHash ?? ''),
        ].join('\u0000');
        if (seenEvidence.has(key)) return { ok: false, reason: 'b1_evidence_duplicate' };
        seenEvidence.add(key);
      }
      const evidenceStatus = prov.evidenceStatus === undefined ? 'summary_only' : prov.evidenceStatus;
      if (evidenceStatus !== 'verified' && evidenceStatus !== 'partial'
        && evidenceStatus !== 'summary_only' && evidenceStatus !== 'legacy_unverified') {
        return { ok: false, reason: 'b1_evidence_status_invalid' };
      }
      const entries = prov.evidence as Array<Record<string, unknown>>;
      if (evidenceStatus === 'verified' && entries.some((entry) => (
        entry.verification !== 'verified' || entry.quoteKind !== 'quote'
      ))) {
        return { ok: false, reason: 'b1_evidence_status_invalid' };
      }
      if (evidenceStatus === 'summary_only' && entries.some((entry) => (
        entry.quoteKind === 'quote' && entry.verification === 'verified'
      ))) {
        return { ok: false, reason: 'b1_evidence_status_invalid' };
      }
      const confirmation = prov.confirmation;
      if (confirmation !== 'explicit' && confirmation !== 'policy' && confirmation !== 'none') {
        return { ok: false, reason: 'b1_confirmation_invalid' };
      }
      if (Object.prototype.hasOwnProperty.call(item, 'confirmation')
        && item.confirmation !== undefined && item.confirmation !== confirmation) {
        return { ok: false, reason: 'confirmation_mismatch' };
      }
      if (!codecPlainObject(prov.extraction)) return { ok: false, reason: 'b1_extraction_invalid' };
      const extraction = prov.extraction;
      if (extraction.extractor !== 'host' && extraction.extractor !== 'local'
        && extraction.extractor !== 'api' && extraction.extractor !== 'heuristic') {
        return { ok: false, reason: 'b1_extraction_extractor_invalid' };
      }
      if (typeof extraction.degraded !== 'boolean') return { ok: false, reason: 'b1_extraction_degraded_invalid' };
      if (extraction.fallbackReason !== null && typeof extraction.fallbackReason !== 'string') {
        return { ok: false, reason: 'b1_extraction_fallback_invalid' };
      }
      if (item.validTo !== undefined && item.validTo !== null && item.validTo !== B1_OPEN_VALID_TO) {
        return { ok: false, reason: 'b1_valid_to_invalid' };
      }
      const userAts = entries
        .filter((entry) => entry.role === 'user' && entry.quoteKind === 'quote')
        .map((entry) => entry.at as number)
        .filter((at) => isPositiveSafeInt(at));
      const effectiveValidTo = item.validTo === undefined || item.validTo === null
        ? B1_OPEN_VALID_TO
        : item.validTo as number;
      if (userAts.length > 0) {
        // rebuildB1WriteItem/finalize 会把 item.validFrom 归一为 min(user quote evidence.at)。
        if (effectiveValidTo < Math.min(...userAts)) return { ok: false, reason: 'b1_valid_to_invalid' };
      } else {
        if (typeof item.validFrom !== 'number' || !Number.isSafeInteger(item.validFrom) || item.validFrom <= 0) {
          return { ok: false, reason: 'b1_valid_from_invalid' };
        }
        if (effectiveValidTo < item.validFrom) return { ok: false, reason: 'b1_valid_to_invalid' };
      }
    }
    return { ok: true };
  }
  if (deletionCore.safeStr(item.detailKind, 64) === undefined) return { ok: false, reason: 'detail_kind_invalid' };
  if (typeof item.text !== 'string') return { ok: false, reason: 'text_invalid' };
  if (!Array.isArray(item.recordIds)
    || item.recordIds.some((id) => deletionCore.safeStr(id, 256) === undefined)) {
    return { ok: false, reason: 'record_ids_invalid' };
  }
  if (prov.sourceChunkId !== undefined && deletionCore.safeStr(prov.sourceChunkId, 256) === undefined) {
    return { ok: false, reason: 'source_chunk_id_invalid' };
  }
  if (prov.evidenceVersion === 1) {
    if (deletionCore.safeStr(prov.sourceChunkId, 256) === undefined) {
      return { ok: false, reason: 'b1_source_chunk_id_missing' };
    }
    if (typeof prov.sourceChunkId !== 'string' || !B1_SOURCE_CHUNK_ID_RE.test(prov.sourceChunkId)) {
      return { ok: false, reason: 'b1_detail_source_chunk_id_invalid' };
    }
    for (const key of Object.keys(prov)) {
      if (B1_FORBIDDEN_PLAINTEXT_KEYS.has(key)) return { ok: false, reason: 'b1_detail_plaintext_key' };
    }
    if (typeof prov.messageId !== 'string' || prov.messageId.length === 0) {
      return { ok: false, reason: 'b1_detail_message_id_invalid' };
    }
    if (typeof prov.role !== 'string' || !B1_ALLOWED_ROLES.has(prov.role)) {
      return { ok: false, reason: 'b1_detail_role_invalid' };
    }
    if (prov.quoteHash !== null && prov.quoteHash !== undefined
      && (typeof prov.quoteHash !== 'string' || !B1_SHA256_HEX_RE.test(prov.quoteHash))) {
      return { ok: false, reason: 'b1_detail_quote_hash_invalid' };
    }
    if (prov.normalizationVersion !== B1_NORMALIZATION_VERSION) {
      return { ok: false, reason: 'b1_detail_normalization_invalid' };
    }
    if (prov.unicodeVersion !== B1_NORMALIZATION_UNICODE_VERSION) {
      return { ok: false, reason: 'b1_detail_unicode_invalid' };
    }
    const recordIds = Array.isArray(item.recordIds)
      ? (item.recordIds as unknown[]).filter((id): id is string => typeof id === 'string')
      : [];
    for (const field of ['spans', 'evidenceRefs']) {
      if (prov[field] === undefined) continue;
      if (!Array.isArray(prov[field])) return { ok: false, reason: `${field}_invalid` };
      for (const entry of prov[field] as unknown[]) {
        const checked = field === 'spans'
          ? validateB1DetailSpan(entry, recordIds)
          : validateB1DetailEvidenceRef(entry, recordIds);
        if (!checked.ok) return checked;
      }
    }
    return { ok: true };
  }
  for (const field of ['spans', 'evidenceRefs']) {
    if (prov[field] !== undefined
      && (!Array.isArray(prov[field]) || (prov[field] as unknown[]).some((entry) => !codecPlainObject(entry)))) {
      return { ok: false, reason: `${field}_invalid` };
    }
  }
  return { ok: true };
}

/** §3.4(5)：按 removedSourceIds 过滤 B1 write evidence（含 detailRef.sourceChunkId）。 */
export function filterB1WriteEvidence(
  evidence: unknown,
  removedSourceIds: ReadonlySet<string>,
): Array<Record<string, unknown>> {
  if (!Array.isArray(evidence)) return [];
  return evidence.filter(codecPlainObject).filter((entry) => {
    const sourceId = typeof entry.sourceChunkId === 'string' ? entry.sourceChunkId : '';
    if (sourceId && removedSourceIds.has(sourceId)) return false;
    if (codecPlainObject(entry.detailRef)) {
      const detailSourceId = typeof entry.detailRef.sourceChunkId === 'string' ? entry.detailRef.sourceChunkId : '';
      if (detailSourceId && removedSourceIds.has(detailSourceId)) return false;
    }
    return true;
  });
}

/** §3.4(6)：B1 detail spans/evidenceRefs 过滤已删父记录/已删 source。 */
export function filterDetailSpanEntries(
  entries: unknown,
  liveParentIds: ReadonlySet<string>,
  removedSourceIds: ReadonlySet<string>,
): Array<Record<string, unknown>> {
  if (!Array.isArray(entries)) return [];
  return entries.filter(codecPlainObject).filter((entry) => {
    const recordId = typeof entry.recordId === 'string' ? entry.recordId : '';
    if (recordId && !liveParentIds.has(recordId)) return false;
    const sourceId = typeof entry.sourceChunkId === 'string' ? entry.sourceChunkId : '';
    if (sourceId && removedSourceIds.has(sourceId)) return false;
    if (codecPlainObject(entry.detailRef)) {
      const detailSourceId = typeof entry.detailRef.sourceChunkId === 'string' ? entry.detailRef.sourceChunkId : '';
      if (detailSourceId && removedSourceIds.has(detailSourceId)) return false;
    }
    return true;
  });
}

function detailItemNeedsPrune(
  inner: Record<string, unknown>,
  liveParents: readonly string[],
  removedSourceIds: ReadonlySet<string>,
): boolean {
  const original = Array.isArray(inner.recordIds)
    ? inner.recordIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  if (original.length !== liveParents.length || original.some((id, index) => id !== liveParents[index])) {
    return true;
  }
  const prov = codecPlainObject(inner.provenance) ? inner.provenance : {};
  const liveSet = new Set(liveParents);
  for (const field of ['spans', 'evidenceRefs']) {
    if (!Array.isArray(prov[field])) continue;
    const list = prov[field] as unknown[];
    const filtered = filterDetailSpanEntries(list, liveSet, removedSourceIds);
    if (filtered.length !== list.length) return true;
  }
  return false;
}

/**
 * 共享 §3.4 fixpoint 分类：deleted_tombstone 精确判定（scope_guard_incomplete 不当作已删）；
 * detail 父全死/自身 sourceChunkId∈removedSourceIds、B1 write evidence 滤空迭代至稳定；
 * 非删除 schema 坏 item 逐项剔除并返回无正文 audit。
 */
export function classifyDeletionBatchItems(params: {
  endpoint: 'write' | 'detail';
  items: readonly unknown[];
  item: OutboxItem;
  mirror: DeletionBatchMirrorView;
  now?: number;
}): DeletionBatchClassification {
  const { endpoint, items, item, mirror, now } = params;
  const liveParentIds = new Map<string, string[]>();
  const audit: DeletionBatchAuditEntry[] = [];
  const base: DeletionBatchClassification = {
    mirrorUnavailable: false,
    scopeGuardIncomplete: false,
    removed: [],
    kept: [],
    audit,
    removedSourceIds: new Set(),
    liveParentIds,
    removedStagingIds: [],
    prunedDetailIndices: [],
  };
  if (!mirror || !mirror.available || mirror.ledgerState === 'unavailable') {
    return { ...base, mirrorUnavailable: true, kept: items.map((_, index) => index) };
  }
  const state = mirror.ledgerState;
  const index = mirror.index;
  const incompleteNs = codecPlainObject(mirror.incompleteNamespaces) ? mirror.incompleteNamespaces : {};
  const status: Array<'kept' | 'removed' | 'scope' | 'schema'> = new Array(items.length).fill('kept');
  const origins: Array<Record<string, unknown> | undefined> = new Array(items.length).fill(undefined);
  const originFor = (i: number): Record<string, unknown> => {
    if (!origins[i]) origins[i] = buildDeletionOriginForItem(endpoint, items[i] as Record<string, unknown>, item);
    return origins[i]!;
  };
  // 1) schema 校验 + 首轮 deletion 裁决
  for (let i = 0; i < items.length; i += 1) {
    const validation = validateDeletionBatchItem(endpoint, items[i], now);
    if (!validation.ok) {
      status[i] = 'schema';
      const raw = codecPlainObject(items[i]) ? items[i] as Record<string, unknown> : {};
      audit.push({
        index: i,
        clientItemId: deletionCore.safeStr(raw.clientItemId, 256) ?? null,
        reason: validation.reason,
      });
      continue;
    }
    const inner = items[i] as Record<string, unknown>;
    if (endpoint === 'detail') {
      const recordIds = Array.isArray(inner.recordIds)
        ? (inner.recordIds as unknown[]).filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [];
      const live = recordIds.filter((id) => !deletionCore.isRecordTargetDeleted(index, id, {
        ledgerState: state,
        incompleteNs,
      }));
      if (recordIds.length > 0 && live.length === 0) {
        status[i] = 'removed';
        originFor(i);
        continue;
      }
    }
    const origin = originFor(i);
    const evaluation = deletionCore.evaluateDeletion(index, origin, {
      ledgerState: state,
      incompleteNs,
      externalTombstoneViews: [],
    }) as Record<string, unknown>;
    if (evaluation.action === 'unavailable') {
      return { ...base, mirrorUnavailable: true, kept: items.map((_, idx) => idx) };
    }
    if (evaluation.action === 'block') {
      if (evaluation.code === 'scope_guard_incomplete') {
        status[i] = 'scope';
        base.scopeGuardIncomplete = true;
      } else if (evaluation.code === 'deleted_tombstone_prevents_resurrection') {
        status[i] = 'removed';
      } else {
        // 未知 block code 不得当作已删除；按隔离处理（不丢证据）。
        status[i] = 'scope';
        base.scopeGuardIncomplete = true;
      }
    }
  }
  // 2) §3.4(2) fixpoint：detail 自身 source / 父全死；B1 write evidence 滤空 → 移 removed
  let removedSourceIds = new Set<string>();
  let rounds = 0;
  let changed = true;
  const maxRounds = items.length + 2;
  while (changed && rounds < maxRounds) {
    changed = false;
    rounds += 1;
    const nextRemovedSources = new Set<string>();
    for (let i = 0; i < items.length; i += 1) {
      if (status[i] !== 'removed') continue;
      const origin = originFor(i);
      for (const sid of (origin.sourceChunkIds as string[] | undefined) ?? []) nextRemovedSources.add(sid);
    }
    removedSourceIds = nextRemovedSources;
    for (let i = 0; i < items.length; i += 1) {
      if (status[i] !== 'kept') continue;
      const inner = items[i] as Record<string, unknown>;
      const prov = codecPlainObject(inner.provenance) ? inner.provenance : {};
      if (endpoint === 'detail') {
        const recordIds = Array.isArray(inner.recordIds)
          ? (inner.recordIds as unknown[]).filter((id): id is string => typeof id === 'string' && id.length > 0)
          : [];
        const live = recordIds.filter((id) => !deletionCore.isRecordTargetDeleted(index, id, {
          ledgerState: state,
          incompleteNs,
        }));
        if (recordIds.length > 0 && live.length === 0) {
          status[i] = 'removed';
          changed = true;
          continue;
        }
        const detailSource = deletionCore.safeStr(prov.sourceChunkId, 256);
        if (detailSource !== undefined && removedSourceIds.has(detailSource)) {
          status[i] = 'removed';
          changed = true;
          continue;
        }
        if (typeof inner.clientItemId === 'string') liveParentIds.set(inner.clientItemId, live);
        continue;
      }
      if (prov.evidenceVersion === 1) {
        const filtered = filterB1WriteEvidence(prov.evidence, removedSourceIds);
        if (filtered.length === 0) {
          status[i] = 'removed';
          changed = true;
        }
      }
    }
  }
  // 3) 重新计算最终 removedSourceIds/liveParentIds/prunedDetailIndices
  const finalRemovedSources = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    if (status[i] !== 'removed') continue;
    const origin = originFor(i);
    for (const sid of (origin.sourceChunkIds as string[] | undefined) ?? []) finalRemovedSources.add(sid);
  }
  liveParentIds.clear();
  const removed: number[] = [];
  const kept: number[] = [];
  const prunedDetailIndices: number[] = [];
  for (let i = 0; i < items.length; i += 1) {
    if (status[i] === 'removed') {
      removed.push(i);
      continue;
    }
    if (status[i] !== 'kept') continue;
    kept.push(i);
    if (endpoint === 'detail') {
      const inner = items[i] as Record<string, unknown>;
      const recordIds = Array.isArray(inner.recordIds)
        ? (inner.recordIds as unknown[]).filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [];
      const live = recordIds.filter((id) => !deletionCore.isRecordTargetDeleted(index, id, {
        ledgerState: state,
        incompleteNs,
      }));
      if (typeof inner.clientItemId === 'string') liveParentIds.set(inner.clientItemId, live);
      if (detailItemNeedsPrune(inner, live, finalRemovedSources)) prunedDetailIndices.push(i);
    }
  }
  const meta = codecPlainObject(item.meta) ? item.meta as Record<string, unknown> : {};
  const evidence = codecPlainObject(meta.evidence) ? meta.evidence as Record<string, unknown> : {};
  const removedStaging = new Set<string>();
  for (const indexRemoved of removed) {
    const inner = codecPlainObject(items[indexRemoved]) ? items[indexRemoved] as Record<string, unknown> : {};
    const ci = typeof inner.clientItemId === 'string' ? inner.clientItemId : '';
    const entry = ci && codecPlainObject(evidence[ci]) ? evidence[ci] as Record<string, unknown> : null;
    if (entry && Array.isArray(entry.stagingChunkIds)) {
      for (const id of entry.stagingChunkIds) if (typeof id === 'string') removedStaging.add(id);
    }
  }
  return {
    mirrorUnavailable: false,
    scopeGuardIncomplete: base.scopeGuardIncomplete,
    removed,
    kept,
    audit,
    removedSourceIds: finalRemovedSources,
    liveParentIds,
    removedStagingIds: [...removedStaging],
    prunedDetailIndices,
  };
}
