// Outbox item 编解码/脱敏/定义比较（纯函数）。
import { OUTBOX_FAILURE_HISTORY_MAX, type OutboxAmbiguity } from '../outbox-rotation.js';
import { B1_NORMALIZATION_UNICODE_VERSION, B1_NORMALIZATION_VERSION } from '../normalization.js';
import { redactText } from '../text.js';
import { computeB1StaticTrustScore } from '../trust-score.js';
import { canonicalJsonV1 } from '../hmac-canonical.js';
import { computeWriteItemDigests, computeDetailItemDigests } from '../provenance-attestation.js';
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

/**
 * S2 §3.4 能力端写校验单一规则镜像（纯函数、无 IO、不 import mcp/core 内部模块）。
 * 逐条对齐 memory-capability.mjs 的 validateWriteItem / validateDetailItem /
 * assertDomainWrite / normalizeWriteContent / parseActor / parseThreadId 与
 * provenance-authority.mjs 的 validateAttestedWriteProvenance /
 * validateAndFinalizeAttestedDetailProvenance / validateDerivedRoleRules /
 * parseProvenanceInput / canonicalJsonV1。
 * 预检（checkRebuildFields=false）跳过 rebuild 会确定性重算/重写的字段，终检（true）全量硬核。
 */
export interface RebatchActorContext {
  type: 'agent' | 'user' | 'system';
  agentId?: string;
  displayName?: string;
  userId?: string;
}

export interface RebatchValidationContext {
  actor?: RebatchActorContext;
  requestThreadId?: string | null;
  mode?: 'attested' | 'legacy';
  checkRebuildFields?: boolean;
  userId?: string;
}

const RB_WRITE_KINDS = new Set(['fact', 'preference', 'episode', 'observation', 'skill', 'entity']);
const RB_EPISODE_KINDS = new Set(['conversation', 'task', 'decision', 'error', 'observation', 'other']);
const RB_ENTITY_KINDS = new Set(['user', 'project', 'tool', 'concept', 'organization', 'location', 'other']);
const RB_RESERVED_DOMAINS = new Set(['user', 'default', 'shared', 'system']);
const RB_AGENT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const RB_THREAD_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const RB_CLIENT_ITEM_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const RB_USER_ID_RE = /^u_[A-Za-z0-9._:-]{1,128}$/;
const RB_LEGACY_SOURCE_VALUES = new Set(['mcp', 'runtime', 'host', 'import', 'legacy']);
const RB_LEGACY_EXTRACTOR_VALUES = new Set(['user', 'heuristic', 'local', 'host', 'api']);
const RB_CONFIRMATIONS = new Set(['explicit', 'policy', 'none']);
const RB_STATIC_EVIDENCE_STATUSES = new Set(['verified', 'partial', 'summary_only', 'legacy_unverified']);
const RB_DETAIL_KINDS = new Set(['raw_chunk', 'message', 'tool_output', 'document_slice']);
const RB_DETAIL_ROLES = new Set(['user', 'assistant', 'system', 'tool']);
const RB_DETAIL_MIMES = new Set(['text/plain', 'text/markdown', 'application/json']);
const RB_DETAIL_RETENTION = new Set(['conversation', 'tool_output', 'document_slice', 'pinned']);
const RB_DETAIL_RETENTION_DAYS: Record<string, number> = { conversation: 30, tool_output: 7, document_slice: 90 };
const RB_DETAIL_RETENTION_MAX_DAYS: Record<string, number> = { conversation: 365, tool_output: 7, document_slice: 90 };
const RB_DAY_MS = 24 * 60 * 60 * 1000;
const RB_DETAIL_PINNED_MAX_DAYS = 3650;
const RB_PROTECTED_METADATA_KEYS = new Set([
'mebularEnvelope', 'mebularProvenanceAuthority',
  'internal',
  'internalObject',
  'provenance',
  'owner',
  'ownerType',
  'ownerId',
  'archivedAt',
  'domain',
  'namespace',
  'kind',
  'contentHash',
  'contentHashValidFrom',
  'clientItemId',
  'updatedBy',
  'supersededBy',
  'supersededAt',
  'supersededReason',
  'supersededByActor',
  'previousValidTo',
  'lifecycleState',
  'mergedInto',
  'mergedAt',
  'retiredAt',
  'retiredBy',
  'retiredReason',
  'sourceIds',
  'extractorVersion',
  'observedAt',
  'recordedAt',
]);
const RB_B1_ITEM_PRIVILEGED_KEYS = new Set([
  'evidenceVersion', 'evidence', 'spans', 'evidenceRefs', 'quoteHash',
  'sourceChunkId', 'verification', 'detailRef', 'trustScore', 'evidenceStatus',
  'trustPolicyVersion', 'extraction', 'provenanceDigest', 'evidenceDigest',
]);
const RB_B1_PROV_PRIVILEGED_KEYS = new Set([
  'evidenceVersion', 'evidence', 'evidenceStatus', 'trustScore', 'trustPolicyVersion',
  'extraction', 'spans', 'evidenceRefs', 'quoteHash', 'sourceChunkId',
  'normalizationVersion', 'unicodeVersion', 'verification', 'detailRef',
]);
const RB_MAX_CONTENT_BYTES = 256 * 1024;
const RB_MAX_PROVENANCE_BYTES = 8192;
const RB_MAX_JSON_FIELD_BYTES = 16 * 1024;
const RB_MAX_DETAIL_TEXT_BYTES = 256 * 1024;
const RB_MAX_DETAIL_RECORD_IDS = 200;
const RB_B1_MAX_EVIDENCE_PER_CANDIDATE = 4;
const RB_B1_EVIDENCE_BLOCK_BYTES = 4096;

export function parseRebatchActorValue(value: unknown): RebatchActorContext | null {
  if (!codecPlainObject(value)) return null;
  if (value.type === 'agent') {
    const agentId = typeof value.agentId === 'string' ? value.agentId.trim() : '';
    if (!RB_AGENT_ID_RE.test(agentId)) return null;
    return {
      type: 'agent',
      agentId,
      ...(typeof value.displayName === 'string' && value.displayName.length > 0
        ? { displayName: value.displayName.slice(0, 128) } : {}),
    };
  }
  if (value.type === 'user') {
    return {
      type: 'user',
      ...(typeof value.userId === 'string' && RB_USER_ID_RE.test(value.userId) ? { userId: value.userId } : {}),
      ...(typeof value.displayName === 'string' && value.displayName.length > 0
        ? { displayName: value.displayName.slice(0, 128) } : {}),
    };
  }
  if (value.type === 'system') return { type: 'system' };
  return null;
}

export function parseRebatchThreadIdField(value: unknown): { ok: true; threadId: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, threadId: null };
  if (typeof value !== 'string' || !RB_THREAD_ID_RE.test(value)) return { ok: false };
  return { ok: true, threadId: value };
}

export function normalizeRebatchDomainCanonical(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const domain = value.trim();
  if (domain.length === 0 || domain.length > 128 || domain.startsWith('__')) return null;
  if (RB_RESERVED_DOMAINS.has(domain)) return domain;
  if (domain.startsWith('agent:')) return RB_AGENT_ID_RE.test(domain.slice('agent:'.length)) ? domain : null;
  if (domain.startsWith('task:')) return RB_THREAD_ID_RE.test(domain.slice('task:'.length)) ? domain : null;
  if (/[\u0000-\u001f\u007f/\\]/u.test(domain)) return null;
  return domain;
}

function rbByteSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
}

function rbNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

function rbOptionalString(value: unknown, maxChars = 4096): boolean {
  if (value === undefined || value === null) return true;
  return typeof value === 'string' && value.length <= maxChars;
}

function rbOptionalNumber(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  return typeof value === 'number' && Number.isFinite(value);
}

function rbStringArray(value: unknown, maxItems: number, maxChars: number): boolean {
  if (value === undefined || value === null) return true;
  if (!Array.isArray(value) || value.length > maxItems) return false;
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > maxChars) return false;
  }
  return true;
}

export function hasRebatchB1PrivilegedFields(item: Record<string, unknown>): boolean {
  for (const key of RB_B1_ITEM_PRIVILEGED_KEYS) {
    if (Object.prototype.hasOwnProperty.call(item, key) && item[key] !== undefined) return true;
  }
  if (codecPlainObject(item.provenance)) {
    for (const key of RB_B1_PROV_PRIVILEGED_KEYS) {
      if (Object.prototype.hasOwnProperty.call(item.provenance, key) && item.provenance[key] !== undefined) return true;
    }
  }
  return false;
}

function rbValidateContentMirror(kind: string, raw: unknown): string | null {
  if (!codecPlainObject(raw)) return 'content_invalid';
  if (rbByteSize(raw) > RB_MAX_CONTENT_BYTES) return 'content_payload_too_large';
  if (kind === 'fact') {
    if (!rbNonEmptyString(raw.subject) || !rbNonEmptyString(raw.predicate) || !rbNonEmptyString(raw.object)) return 'content_fact_triple_invalid';
    const conf = raw.confidence;
    if (conf !== undefined && conf !== null && (typeof conf !== 'number' || !Number.isFinite(conf) || conf < 0 || conf > 1)) return 'content_confidence_invalid';
    if (!rbOptionalString(raw.source, 4096)) return 'content_source_invalid';
    return null;
  }
  if (kind === 'preference') {
    if (!rbNonEmptyString(raw.entity) || !rbNonEmptyString(raw.preferenceType) || !rbNonEmptyString(raw.value)) return 'content_preference_triple_invalid';
    const conf = raw.confidence;
    if (conf !== undefined && conf !== null && (typeof conf !== 'number' || !Number.isFinite(conf) || conf < 0 || conf > 1)) return 'content_confidence_invalid';
    if (!rbOptionalString(raw.source, 4096)) return 'content_source_invalid';
    return null;
  }
  if (kind === 'observation') {
    return rbNonEmptyString(raw.content) ? null : 'content_observation_text_invalid';
  }
  if (kind === 'episode') {
    if (!rbNonEmptyString(raw.episodeType) || !RB_EPISODE_KINDS.has(raw.episodeType as string)) return 'content_episodeType_invalid';
    if (!rbNonEmptyString(raw.content)) return 'content_episode_text_invalid';
    if (!rbOptionalString(raw.title, 512) || !rbOptionalString(raw.context, 512)) return 'content_episode_optional_string_invalid';
    if (!rbOptionalNumber(raw.startTime) || !rbOptionalNumber(raw.endTime)) return 'content_episode_time_invalid';
    return null;
  }
  if (kind === 'skill') {
    if (!rbNonEmptyString(raw.name) || !rbNonEmptyString(raw.description) || !rbNonEmptyString(raw.category)) return 'content_skill_required_invalid';
    for (const field of ['steps', 'commands', 'toolReferences', 'prerequisites', 'relatedEntities']) {
      if (!rbStringArray(raw[field], 64, 1024)) return 'content_skill_array_invalid';
    }
    return null;
  }
  if (kind === 'entity') {
    if (!rbNonEmptyString(raw.entityType) || !RB_ENTITY_KINDS.has(raw.entityType as string)) return 'content_entityType_invalid';
    if (!rbNonEmptyString(raw.name)) return 'content_entity_name_invalid';
    if (!rbOptionalString(raw.description, 4096)) return 'content_entity_description_invalid';
    if (raw.properties !== undefined && raw.properties !== null) {
      if (!codecPlainObject(raw.properties)) return 'content_properties_not_object';
      if (rbByteSize(raw.properties) > RB_MAX_JSON_FIELD_BYTES) return 'content_properties_too_large';
    }
    return null;
  }
  return 'kind_invalid';
}

function rbValidateTagsAndRelated(item: Record<string, unknown>): string | null {
  if (!rbStringArray(item.tags, 32, 128)) return 'tags_invalid';
  if (Array.isArray(item.tags)) {
    for (const tag of item.tags) if (typeof tag === 'string' && tag.startsWith('mebular:runtime:')) return 'tags_reserved_prefix';
  }
  if (!rbStringArray(item.relatedTo, 32, 128)) return 'relatedTo_invalid';
  return null;
}

interface RbParsedLegacyProv {
  source?: string;
  threadId?: string;
  confirmation?: string;
}

function rbParseLegacyProvenanceFields(provRaw: unknown): { ok: true; input: RbParsedLegacyProv } | { ok: false; reason: string } {
  if (provRaw === undefined || provRaw === null) return { ok: true, input: {} };
  if (!codecPlainObject(provRaw)) return { ok: false, reason: 'provenance_invalid' };
  const out: RbParsedLegacyProv = {};
  if (provRaw.source !== undefined) {
    if (!RB_LEGACY_SOURCE_VALUES.has(provRaw.source as string)) return { ok: false, reason: 'provenance_source_invalid' };
    out.source = provRaw.source as string;
  }
  if (provRaw.extractor !== undefined && !RB_LEGACY_EXTRACTOR_VALUES.has(provRaw.extractor as string)) {
    return { ok: false, reason: 'provenance_extractor_legacy_invalid' };
  }
  if (provRaw.model !== undefined && provRaw.model !== null
    && (typeof provRaw.model !== 'string' || provRaw.model.length > 128)) {
    return { ok: false, reason: 'provenance_model_invalid' };
  }
  if (provRaw.threadId !== undefined && provRaw.threadId !== null) {
    if (typeof provRaw.threadId !== 'string' || !RB_THREAD_ID_RE.test(provRaw.threadId)) {
      return { ok: false, reason: 'provenance_thread_id_invalid' };
    }
    out.threadId = provRaw.threadId;
  }
  if (provRaw.confirmation !== undefined) {
    if (!RB_CONFIRMATIONS.has(provRaw.confirmation as string)) return { ok: false, reason: 'provenance_confirmation_invalid' };
    out.confirmation = provRaw.confirmation as string;
  }
  if (provRaw.agentName !== undefined && provRaw.agentName !== null
    && (typeof provRaw.agentName !== 'string' || provRaw.agentName.length > 128)) {
    return { ok: false, reason: 'provenance_agent_name_invalid' };
  }
  for (const field of ['messageIds', 'rawChunkIds']) {
    if (!rbStringArray(provRaw[field], 64, 256)) return { ok: false, reason: `provenance_${field}_invalid` };
  }
  return { ok: true, input: out };
}

function rbAssertDomainWriteMirror(
  actor: RebatchActorContext,
  domain: string,
  provInput: RbParsedLegacyProv,
  requestThreadId: string | null,
): string | null {
  if (actor.type === 'system' || actor.type === 'user') return null;
  if (domain === 'user') {
    if (provInput.confirmation !== 'explicit' || typeof provInput.source !== 'string' || provInput.source.length === 0) {
      return 'domain_write_user_requires_explicit_source';
    }
    return null;
  }
  if (domain === 'system') return 'domain_write_agent_system_forbidden';
  if (domain.startsWith('agent:')) {
    if (domain !== `agent:${actor.agentId ?? ''}`) return 'domain_write_other_agent_forbidden';
    return null;
  }
  if (domain.startsWith('task:')) {
    const threadId = domain.slice('task:'.length);
    const claimed = provInput.threadId ?? requestThreadId;
    if (claimed !== threadId) return 'domain_write_task_thread_mismatch';
  }
  return null;
}

function rbOwnerMismatchMirror(item: Record<string, unknown>, domain: string, userId = 'user'): string | null {
  const expected = domain === 'user'
    ? { ownerType: 'user', ownerId: userId }
    : domain.startsWith('agent:')
      ? { ownerType: 'agent', ownerId: domain.slice('agent:'.length) }
      : { ownerType: 'other', ownerId: domain };
  if (item.ownerType !== undefined && item.ownerType !== null && item.ownerType !== expected.ownerType) return 'owner_type_mismatch';
  if (item.ownerId !== undefined && item.ownerId !== null && item.ownerId !== expected.ownerId) return 'owner_id_mismatch';
  return null;
}

function rbCountVerifiedEvidence(evidence: readonly Record<string, unknown>[]): { verifiedUserQuoteCount: number; verifiedAssistantToolQuoteCount: number } {
  let verifiedUserQuoteCount = 0;
  let verifiedAssistantToolQuoteCount = 0;
  for (const entry of evidence) {
    if (entry.verification !== 'verified') continue;
    if (entry.role === 'user') verifiedUserQuoteCount += 1;
    else if (entry.role === 'assistant' || entry.role === 'tool') verifiedAssistantToolQuoteCount += 1;
  }
  return { verifiedUserQuoteCount, verifiedAssistantToolQuoteCount };
}

function rbValidateDerivedRoleRulesMirror(params: {
  kind: string;
  domain: string;
  confirmation: string;
  evidence: readonly Record<string, unknown>[];
  actor?: RebatchActorContext;
}): string | null {
  const { kind, domain, confirmation, evidence, actor } = params;
  const counts = rbCountVerifiedEvidence(evidence);
  const hasUserVerified = evidence.some((e) => e.role === 'user' && e.verification === 'verified' && e.quoteKind === 'quote');
  const hasToolOrSystem = evidence.some((e) => e.role === 'tool' || e.role === 'system');
  const hasNonUser = evidence.some((e) => e.role !== 'user');
  if (evidence.length === 0) return 'derived_evidence_empty';
  if (kind === 'fact' || kind === 'preference') {
    if (domain !== 'user') return 'derived_fact_domain_must_be_user';
    if (confirmation !== 'explicit') return 'derived_fact_confirmation_must_be_explicit';
    if (hasToolOrSystem) return 'derived_fact_tool_system_forbidden';
    if (!hasUserVerified || counts.verifiedUserQuoteCount < 1) return 'derived_fact_requires_verified_user_quote';
  }
  if (kind === 'episode') {
    if (domain !== 'default' && !domain.startsWith('task:')) return 'derived_episode_domain_invalid';
    if (confirmation !== 'none') return 'derived_episode_confirmation_must_be_none';
    if (hasToolOrSystem) return 'derived_episode_tool_system_forbidden';
  }
  if (kind === 'observation') {
    if (!domain.startsWith('agent:')) return 'derived_observation_domain_must_be_agent';
    if (actor?.type === 'agent' && domain !== `agent:${actor.agentId ?? ''}`) return 'derived_observation_self_agent_only';
    if (confirmation !== 'none') return 'derived_observation_confirmation_must_be_none';
    if (hasToolOrSystem) return 'derived_observation_tool_system_forbidden';
  }
  if (kind === 'skill') {
    if (hasNonUser) return 'derived_skill_user_only_evidence';
    if (!hasUserVerified || counts.verifiedUserQuoteCount < 1) return 'derived_skill_requires_verified_user_directive';
    if (!domain.startsWith('agent:')) return 'derived_skill_domain_must_be_agent';
    if (actor?.type === 'agent' && domain !== `agent:${actor.agentId ?? ''}`) return 'derived_skill_self_agent_only';
    if (actor?.type === 'user' || actor?.type === 'system') {
      const target = domain.slice('agent:'.length);
      if (target.length === 0 || target === 'user' || target === 'system') return 'derived_skill_agent_target_invalid';
    }
    if (confirmation !== 'policy' && confirmation !== 'none') return 'derived_skill_confirmation_policy_or_none';
  }
  if (kind === 'entity') {
    if (confirmation !== 'none') return 'derived_entity_confirmation_must_be_none';
    if (hasToolOrSystem) return 'derived_entity_tool_system_forbidden';
    if (domain !== 'default' && !domain.startsWith('agent:')) return 'derived_entity_domain_default_or_agent';
  }
  return null;
}

function rbValidateAttestedWriteProvenanceMirror(
  item: Record<string, unknown>,
  actor: RebatchActorContext | undefined,
  checkRebuildFields: boolean,
  userId: string,
): string | null {
  const provenanceRaw = item.provenance;
  if (!codecPlainObject(provenanceRaw)) return 'attested_provenance_missing';
  for (const key of Object.keys(provenanceRaw)) {
    if (B1_FORBIDDEN_PLAINTEXT_KEYS.has(key)) return 'b1_prov_plaintext_key';
  }
  if (provenanceRaw.evidenceVersion !== 1) return 'b1_evidence_version_must_be_1';
  if (checkRebuildFields && provenanceRaw.trustPolicyVersion !== 'b1-trust-v1') return 'b1_trust_policy_version_invalid';
  const evidenceRaw = provenanceRaw.evidence;
  if (!Array.isArray(evidenceRaw)) return 'b1_evidence_not_array';
  if (evidenceRaw.length > RB_B1_MAX_EVIDENCE_PER_CANDIDATE) return 'b1_evidence_count_over_4';
  const entries: Record<string, unknown>[] = [];
  const seenEvidence = new Set<string>();
  for (const entryRaw of evidenceRaw) {
    const checked = validateB1WriteEvidenceEntry(entryRaw, typeof item.domain === 'string' ? item.domain : undefined);
    if (!checked.ok) return checked.reason;
    const ev = entryRaw as Record<string, unknown>;
    const key = [ev.sourceChunkId, ev.messageId, ev.role, ev.quoteKind, ev.spanStart, ev.spanEnd, ev.quoteHash].join('\u0000');
    if (seenEvidence.has(key)) return 'b1_evidence_duplicate';
    seenEvidence.add(key);
    entries.push(ev);
  }
  const evidenceStatus = provenanceRaw.evidenceStatus;
  if (typeof evidenceStatus !== 'string' || !RB_STATIC_EVIDENCE_STATUSES.has(evidenceStatus)) return 'b1_evidence_status_invalid';
  if (evidenceStatus === 'verified' && (entries.length === 0
    || entries.some((e) => e.verification !== 'verified' || e.quoteKind !== 'quote'))) return 'b1_evidence_status_invalid';
  if (evidenceStatus === 'summary_only' && entries.some((e) => e.quoteKind === 'quote' && e.verification === 'verified')) return 'b1_evidence_status_invalid';

  const extraction = provenanceRaw.extraction;
  if (!codecPlainObject(extraction)) return 'b1_extraction_invalid';
  if (checkRebuildFields && extraction.schemaVersion !== 'b1') return 'b1_extraction_schema_version_invalid';
  if (!['host', 'local', 'api', 'heuristic'].includes(extraction.extractor as string)) return 'b1_extraction_extractor_invalid';
  if (typeof extraction.degraded !== 'boolean') return 'b1_extraction_degraded_invalid';
  if (extraction.fallbackReason !== null && typeof extraction.fallbackReason !== 'string') return 'b1_extraction_fallback_invalid';

  const confirmation = provenanceRaw.confirmation;
  if (typeof confirmation !== 'string' || !RB_CONFIRMATIONS.has(confirmation)) return 'b1_confirmation_invalid';
  if (Object.prototype.hasOwnProperty.call(item, 'confirmation')
    && item.confirmation !== undefined && item.confirmation !== confirmation) return 'confirmation_mismatch';

  const counts = rbCountVerifiedEvidence(entries);
  const sourceRole = item.kind === 'observation'
    ? (entries.some((e) => e.role === 'assistant' || e.role === 'tool') ? 'assistant' : (entries.some((e) => e.role === 'user') ? 'user' : 'assistant'))
    : (entries.some((e) => e.role === 'user') ? 'user' : 'assistant');
  if (checkRebuildFields) {
    const expectedTrust = computeB1StaticTrustScore({
      kind: String(item.kind ?? ''),
      sourceRole,
      verifiedUserQuoteCount: counts.verifiedUserQuoteCount,
      verifiedAssistantToolQuoteCount: counts.verifiedAssistantToolQuoteCount,
      confirmation: confirmation as 'explicit' | 'policy' | 'none',
      evidenceStatus: evidenceStatus as 'verified' | 'partial' | 'summary_only' | 'legacy_unverified',
      degraded: extraction.degraded === true || Boolean(extraction.fallbackReason),
      fallbackReason: (extraction.fallbackReason as string | null) ?? null,
      legacy: evidenceStatus === 'legacy_unverified',
    });
    if (typeof provenanceRaw.trustScore !== 'string' || !/^[0-9]+\.[0-9]{4}$/u.test(provenanceRaw.trustScore)) return 'b1_trust_score_format_invalid';
    if (provenanceRaw.trustScore !== expectedTrust) return 'b1_trust_score_formula_mismatch';
  }

  const domain = normalizeRebatchDomainCanonical(item.domain);
  if (!domain) return 'domain_invalid';
  const derived = rbValidateDerivedRoleRulesMirror({
    kind: String(item.kind),
    domain,
    confirmation,
    evidence: entries,
    ...(actor ? { actor } : {}),
  });
  if (derived) return derived;

  const userAts = entries
    .filter((e) => e.role === 'user' && e.quoteKind === 'quote')
    .map((e) => e.at)
    .filter((at) => isPositiveSafeInt(at));
  if (checkRebuildFields) {
    if (userAts.length > 0) {
      if (typeof item.validFrom !== 'number' || item.validFrom !== Math.min(...userAts)) return 'b1_valid_from_formula_mismatch';
    } else if (typeof item.validFrom !== 'number' || !isPositiveSafeInt(item.validFrom)) return 'b1_valid_from_invalid_post';
  }
  if (item.validTo !== undefined && item.validTo !== null && item.validTo !== B1_OPEN_VALID_TO) return 'b1_valid_to_invalid';

  // parseProvenanceInput is called inside validateAttestedWriteProvenance too (fields validated by outer caller).
  try {
    const digests = computeWriteItemDigests(item);
    if (checkRebuildFields) {
      if (typeof item.provenanceDigest === 'string' && item.provenanceDigest !== digests.provenanceDigest) return 'item_provenance_digest_mismatch';
      if (typeof item.evidenceDigest === 'string' && item.evidenceDigest !== digests.evidenceDigest) return 'item_evidence_digest_mismatch';
    }
    if (Buffer.byteLength(JSON.stringify(entries), 'utf8') > RB_B1_EVIDENCE_BLOCK_BYTES) return 'b1_evidence_block_bytes_over_4096';
    if (Buffer.byteLength(JSON.stringify(provenanceRaw), 'utf8') > RB_MAX_PROVENANCE_BYTES) return 'b1_prov_bytes_over_8192';
  } catch {
    return 'b1_canonical_encode_failed';
  }
  void userId;
  return null;
}

function rbValidateDetailBaseMirror(
  item: unknown,
  actor: RebatchActorContext | undefined,
  requestThreadId: string | null,
  now: number,
  checkRebuildFields: boolean,
): { ok: true; domain: string; provenanceInput: RbParsedLegacyProv } | { ok: false; reason: string } {
  if (!codecPlainObject(item)) return { ok: false, reason: 'item_not_object' };
  for (const key of ['internal', 'internalObject', 'owner']) {
    if (item[key] !== undefined && item[key] !== null) return { ok: false, reason: `detail_protected_${key}` };
  }
  if (item.type !== undefined && item.type !== null && item.type !== 'detail_record') return { ok: false, reason: 'detail_type_invalid' };
  if (item.kind !== undefined && item.kind !== null && item.kind !== 'detail_record') return { ok: false, reason: 'detail_kind_field_invalid' };
  const domain = normalizeRebatchDomainCanonical(item.domain);
  if (!domain) return { ok: false, reason: 'domain_invalid' };
  if (item.namespace !== undefined && item.namespace !== null && item.namespace !== domain) return { ok: false, reason: 'detail_namespace_mismatch' };
  if (typeof item.detailKind !== 'string' || !RB_DETAIL_KINDS.has(item.detailKind)) return { ok: false, reason: 'detail_kind_invalid' };
  if (typeof item.text !== 'string' || item.text.trim() === '') return { ok: false, reason: 'detail_text_empty' };
  if (Buffer.byteLength(item.text, 'utf8') > RB_MAX_DETAIL_TEXT_BYTES) return { ok: false, reason: 'detail_text_too_large' };
  const expectedHash = `sha256:${deletionCore.sha256Hex(item.text)}`;
  if (item.contentHash !== undefined && item.contentHash !== null && item.contentHash !== expectedHash) return { ok: false, reason: 'detail_content_hash_mismatch' };
  if (item.mime !== undefined && item.mime !== null && !RB_DETAIL_MIMES.has(item.mime as string)) return { ok: false, reason: 'detail_mime_invalid' };
  if (item.role !== undefined && item.role !== null && !RB_DETAIL_ROLES.has(item.role as string)) return { ok: false, reason: 'detail_role_invalid' };
  if (item.detailKind === 'raw_chunk' && (item.role === undefined || item.role === null)) return { ok: false, reason: 'detail_raw_chunk_role_required' };
  if (item.role === 'tool' && item.detailKind !== 'tool_output') return { ok: false, reason: 'detail_tool_role_requires_tool_output' };
  if (item.detailKind === 'tool_output' && item.role !== undefined && item.role !== null && item.role !== 'tool') return { ok: false, reason: 'detail_tool_output_requires_tool_role' };
  if (item.messageId !== undefined && item.messageId !== null && (typeof item.messageId !== 'string' || item.messageId.length > 256)) return { ok: false, reason: 'detail_message_id_invalid' };
  if (item.chunkIndex !== undefined && item.chunkIndex !== null && (!Number.isInteger(item.chunkIndex) || (item.chunkIndex as number) < 0)) return { ok: false, reason: 'detail_chunk_index_invalid' };
  if (item.turn !== undefined && item.turn !== null && (!Number.isInteger(item.turn) || (item.turn as number) < 0)) return { ok: false, reason: 'detail_turn_invalid' };
  if (item.retentionClass !== undefined && item.retentionClass !== null && !RB_DETAIL_RETENTION.has(item.retentionClass as string)) return { ok: false, reason: 'detail_retention_class_invalid' };
  if (item.role === 'tool' && item.detailKind === 'document_slice') return { ok: false, reason: 'detail_tool_role_document_slice_forbidden' };
  const retentionClass = (item.retentionClass === undefined || item.retentionClass === null ? undefined : item.retentionClass) as string | undefined;
  const expectedRetention = item.role === 'tool' || item.detailKind === 'tool_output'
    ? 'tool_output' : item.detailKind === 'document_slice' ? 'document_slice' : 'conversation';
  if (retentionClass === 'pinned' && actor && actor.type !== 'user' && actor.type !== 'system') return { ok: false, reason: 'detail_pinned_requires_user_or_system' };
  if (retentionClass !== undefined && retentionClass !== 'pinned' && retentionClass !== expectedRetention) return { ok: false, reason: 'detail_retention_class_mismatch' };
  if (item.expiresAt !== undefined && item.expiresAt !== null
    && (typeof item.expiresAt !== 'number' || !Number.isFinite(item.expiresAt) || item.expiresAt < 0)) return { ok: false, reason: 'detail_expires_at_invalid' };
  const effectiveRetention = retentionClass ?? expectedRetention;
  const requestedAt = (item.expiresAt as number | undefined) ?? 0;
  if (effectiveRetention !== 'pinned' && requestedAt !== 0) {
    const maxAt = now + (RB_DETAIL_RETENTION_MAX_DAYS[effectiveRetention] ?? 0) * RB_DAY_MS;
    if (requestedAt > maxAt) return { ok: false, reason: 'detail_expires_at_over_policy_max' };
  }
  void RB_DETAIL_RETENTION_DAYS;
  void RB_DETAIL_PINNED_MAX_DAYS;
  if (item.redaction !== undefined && item.redaction !== null) {
    const red = item.redaction;
    if (!codecPlainObject(red)) return { ok: false, reason: 'detail_redaction_invalid' };
    if (red.applied !== undefined && typeof red.applied !== 'boolean') return { ok: false, reason: 'detail_redaction_applied_invalid' };
    if (red.rules !== undefined && !rbStringArray(red.rules, 64, 256)) return { ok: false, reason: 'detail_redaction_rules_invalid' };
  }
  if (item.clientItemId !== undefined && item.clientItemId !== null
    && (typeof item.clientItemId !== 'string' || !RB_CLIENT_ITEM_ID_RE.test(item.clientItemId))) return { ok: false, reason: 'client_item_id_invalid' };
  if (item.metadata !== undefined && item.metadata !== null) {
    if (!codecPlainObject(item.metadata)) return { ok: false, reason: 'detail_metadata_not_object' };
    for (const key of Object.keys(item.metadata)) {
      if (RB_PROTECTED_METADATA_KEYS.has(key) || ['expiresAt', 'detailKind', 'recordIds', 'deletedReason', 'detailAvailable'].includes(key)) {
        return { ok: false, reason: 'detail_metadata_protected_key' };
      }
    }
  }
  if (!Array.isArray(item.recordIds) || item.recordIds.length === 0) return { ok: false, reason: 'record_ids_empty_or_invalid' };
  if (item.recordIds.length > RB_MAX_DETAIL_RECORD_IDS) return { ok: false, reason: 'record_ids_too_many' };
  if (item.recordIds.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 128)) return { ok: false, reason: 'record_ids_item_invalid' };
  const parsedProv = rbParseLegacyProvenanceFields(item.provenance);
  if (!parsedProv.ok) return parsedProv;
  let detailThreadId: string | null = item.threadId !== undefined && item.threadId !== null ? item.threadId as string : null;
  if (item.threadId !== undefined && item.threadId !== null && (typeof item.threadId !== 'string' || !RB_THREAD_ID_RE.test(item.threadId))) {
    return { ok: false, reason: 'detail_thread_id_invalid' };
  }
  if (detailThreadId === null && typeof parsedProv.input.threadId === 'string') detailThreadId = parsedProv.input.threadId;
  if (detailThreadId === null && requestThreadId !== null) detailThreadId = requestThreadId;
  if (typeof parsedProv.input.threadId === 'string' && detailThreadId !== null && parsedProv.input.threadId !== detailThreadId) {
    return { ok: false, reason: 'detail_provenance_thread_mismatch' };
  }
  if (domain.startsWith('task:')) {
    const expected = domain.slice('task:'.length);
    if (detailThreadId !== null && detailThreadId !== expected) {
      if (actor?.type === 'agent' || !actor) return { ok: false, reason: 'domain_write_task_thread_mismatch' };
      return { ok: false, reason: 'detail_task_thread_mismatch' };
    }
    detailThreadId = expected;
  }
  const mergedInput: RbParsedLegacyProv = { ...parsedProv.input, ...(detailThreadId !== null ? { threadId: detailThreadId } : {}) };
  if (actor) {
    const domainDenied = rbAssertDomainWriteMirror(actor, domain, mergedInput, requestThreadId);
    if (domainDenied) return { ok: false, reason: domainDenied };
  }
  void checkRebuildFields;
  return { ok: true, domain, provenanceInput: mergedInput };
}

function rbValidateAttestedDetailProvMirror(
  item: Record<string, unknown>,
  domain: string,
  checkRebuildFields: boolean,
): string | null {
  const provenanceRaw = item.provenance;
  if (!codecPlainObject(provenanceRaw)) return 'attested_detail_provenance_missing';
  for (const key of Object.keys(provenanceRaw)) {
    if (B1_FORBIDDEN_PLAINTEXT_KEYS.has(key)) return 'b1_detail_plaintext_key';
  }
  if (provenanceRaw.evidenceVersion !== 1) return 'b1_detail_evidence_version_invalid';
  if (typeof provenanceRaw.sourceChunkId !== 'string' || !B1_SOURCE_CHUNK_ID_RE.test(provenanceRaw.sourceChunkId)) return 'b1_detail_source_chunk_id_invalid';
  if (typeof provenanceRaw.messageId !== 'string' || provenanceRaw.messageId.length === 0) return 'b1_detail_message_id_invalid';
  if (typeof provenanceRaw.role !== 'string' || !B1_ALLOWED_ROLES.has(provenanceRaw.role)) return 'b1_detail_role_invalid';
  if (provenanceRaw.quoteHash !== null && provenanceRaw.quoteHash !== undefined
    && (typeof provenanceRaw.quoteHash !== 'string' || !B1_SHA256_HEX_RE.test(provenanceRaw.quoteHash))) return 'b1_detail_quote_hash_invalid';
  if (provenanceRaw.normalizationVersion !== B1_NORMALIZATION_VERSION) return 'b1_detail_normalization_invalid';
  if (provenanceRaw.unicodeVersion !== B1_NORMALIZATION_UNICODE_VERSION) return 'b1_detail_unicode_invalid';
  if (checkRebuildFields && provenanceRaw.contentHash !== undefined
    && provenanceRaw.contentHash !== deletionCore.sha256Hex(String(item.text))) return 'b1_detail_text_content_hash_mismatch';
  if (provenanceRaw.spans !== undefined && !Array.isArray(provenanceRaw.spans)) return 'spans_invalid';
  if (provenanceRaw.evidenceRefs !== undefined && !Array.isArray(provenanceRaw.evidenceRefs)) return 'evidence_refs_invalid';
  const recordIds = (item.recordIds as string[]) ?? [];
  for (const span of (provenanceRaw.spans as unknown[]) ?? []) {
    const checked = validateB1DetailSpan(span, recordIds);
    if (!checked.ok) return checked.reason;
  }
  for (const ref of (provenanceRaw.evidenceRefs as unknown[]) ?? []) {
    const checked = validateB1DetailEvidenceRef(ref, recordIds);
    if (!checked.ok) return checked.reason;
  }
  try {
    computeDetailItemDigests(item);
    canonicalJsonV1(item.text);
    if (Buffer.byteLength(JSON.stringify(provenanceRaw), 'utf8') > RB_MAX_PROVENANCE_BYTES) return 'b1_detail_prov_bytes_over_8192';
  } catch {
    return 'b1_detail_canonical_encode_failed';
  }
  void domain;
  return null;
}

export function validateWriteItemCapabilityMirror(
  raw: unknown,
  context: RebatchValidationContext & { now: number },
): { ok: true } | { ok: false; reason: string } {
  if (!codecPlainObject(raw)) return { ok: false, reason: 'item_not_object' };
  const item = raw;
  const checkRebuildFields = context.checkRebuildFields !== false;
  const mode = context.mode ?? (codecPlainObject(item.provenance) && item.provenance.evidenceVersion === 1 ? 'attested' : 'legacy');
  if (item.domain === undefined || item.domain === null || (typeof item.domain === 'string' && item.domain.trim() === '')) return { ok: false, reason: 'domain_required' };
  const domain = normalizeRebatchDomainCanonical(item.domain);
  if (!domain) return { ok: false, reason: 'domain_invalid' };
  if (typeof item.kind !== 'string' || !RB_WRITE_KINDS.has(item.kind)) return { ok: false, reason: 'kind_invalid' };
  if (item.clientItemId !== undefined && item.clientItemId !== null
    && (typeof item.clientItemId !== 'string' || !RB_CLIENT_ITEM_ID_RE.test(item.clientItemId))) return { ok: false, reason: 'client_item_id_invalid' };
  if (mode === 'attested' && (typeof item.clientItemId !== 'string' || item.clientItemId.length === 0)) return { ok: false, reason: 'attested_client_item_id_required' };

  if (mode === 'legacy' && checkRebuildFields && hasRebatchB1PrivilegedFields(item)) return { ok: false, reason: 'legacy_item_carries_b1_privileged_fields' };

  const parsedProv = rbParseLegacyProvenanceFields(item.provenance);
  if (!parsedProv.ok) return parsedProv;
  if (context.actor) {
    // pre-check（checkRebuildFields=false）与 rebuildB1WriteItem 的缺省 source 回填保持一致：仅缺省 source 按 'runtime' 计算。
    const provInputForDomain: RbParsedLegacyProv = (!checkRebuildFields && parsedProv.input.source === undefined)
      ? { ...parsedProv.input, source: 'runtime' }
      : parsedProv.input;
    const denied = rbAssertDomainWriteMirror(context.actor, domain, provInputForDomain, context.requestThreadId ?? null);
    if (denied) return { ok: false, reason: denied };
  }
  const ownerReason = rbOwnerMismatchMirror(item, domain, context.userId ?? 'user');
  if (ownerReason) return { ok: false, reason: ownerReason };

  if (mode === 'attested') {
    const b1Reason = rbValidateAttestedWriteProvenanceMirror(item, context.actor, checkRebuildFields, context.userId ?? 'user');
    if (b1Reason) return { ok: false, reason: b1Reason };
    try {
      canonicalJsonV1({
        clientItemId: item.clientItemId,
        domain: item.domain,
        kind: item.kind,
        content: item.content,
        validFrom: item.validFrom ?? null,
        validTo: item.validTo ?? null,
        confirmation: item.provenance && codecPlainObject(item.provenance) && item.provenance.confirmation !== undefined
          ? item.provenance.confirmation : (item.confirmation ?? 'none'),
        tags: item.tags ?? [],
        relatedTo: item.relatedTo ?? [],
        provenanceDigest: null,
        evidenceDigest: null,
      });
    } catch {
      return { ok: false, reason: 'canonical_v1_item_not_encodable' };
    }
  }
  const contentReason = rbValidateContentMirror(item.kind, item.content);
  if (contentReason) return { ok: false, reason: contentReason };
  const tagsReason = rbValidateTagsAndRelated(item);
  if (tagsReason) return { ok: false, reason: tagsReason };
  if (!rbOptionalNumber(item.validFrom) || !rbOptionalNumber(item.validTo)) return { ok: false, reason: 'valid_time_not_finite' };
  const now = typeof context.now === 'number' && Number.isFinite(context.now) ? context.now : Date.now();
  const capValidFrom = item.validFrom === undefined || item.validFrom === null ? now : item.validFrom as number;
  const capValidTo = item.validTo === undefined || item.validTo === null ? B1_OPEN_VALID_TO : item.validTo as number;
  if (capValidTo < capValidFrom) return { ok: false, reason: 'valid_to_before_valid_from' };
  if (mode === 'legacy') {
    if (item.supersedes !== undefined && item.supersedes !== null) {
      if (!Array.isArray(item.supersedes)) return { ok: false, reason: 'supersedes_invalid' };
      // Rebuilt legacy items strip supersedes; if post-check sees supersedes still present validate shape.
      if (checkRebuildFields && !rbStringArray(item.supersedes, 16, 128)) return { ok: false, reason: 'supersedes_shape_invalid' };
    }
  }
  return { ok: true };
}

export function validateDetailItemCapabilityMirror(
  raw: unknown,
  context: RebatchValidationContext & { now: number },
): { ok: true } | { ok: false; reason: string } {
  const mode = context.mode ?? (codecPlainObject(raw) && codecPlainObject(raw.provenance) && raw.provenance.evidenceVersion === 1 ? 'attested' : 'legacy');
  const now = typeof context.now === 'number' && Number.isFinite(context.now) ? context.now : Date.now();
  const base = rbValidateDetailBaseMirror(raw, context.actor, context.requestThreadId ?? null, now, context.checkRebuildFields !== false);
  if (!base.ok) return base;
  const item = raw as Record<string, unknown>;
  const ownerReason = rbOwnerMismatchMirror(item, base.domain, context.userId ?? 'user');
  if (ownerReason) return { ok: false, reason: ownerReason };
  if (mode === 'legacy' && (context.checkRebuildFields !== false) && hasRebatchB1PrivilegedFields(item)) return { ok: false, reason: 'legacy_detail_carries_b1_privileged_fields' };
  if (mode === 'attested') {
    const b1Reason = rbValidateAttestedDetailProvMirror(item, base.domain, context.checkRebuildFields !== false);
    if (b1Reason) return { ok: false, reason: b1Reason };
  }
  try {
    canonicalJsonV1(item.text);
  } catch {
    return { ok: false, reason: 'canonical_v1_text_not_encodable' };
  }
  return { ok: true };
}


/** 逐项 schema 校验（非删除致坏 item 按项剔除并记无正文审计，不生成坏子项）。 */
export function validateDeletionBatchItem(
  endpoint: 'write' | 'detail',
  raw: unknown,
  now: number = Date.now(),
  context: RebatchValidationContext = {},
): { ok: true } | { ok: false; reason: string } {
  const prov = codecPlainObject(raw) && codecPlainObject(raw.provenance) ? (raw.provenance as Record<string, unknown>) : {};
  const mode = context.mode ?? (prov.evidenceVersion === 1 ? 'attested' : 'legacy');
  const nowMs = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  const ctx: RebatchValidationContext & { now: number } = {
    ...context,
    mode,
    now: nowMs,
    checkRebuildFields: context.checkRebuildFields !== false,
  };
  return endpoint === 'write'
    ? validateWriteItemCapabilityMirror(raw, ctx)
    : validateDetailItemCapabilityMirror(raw, ctx);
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
  // 1) 先裁决删除/scope 阻断（delete-wins：已删墓碑项永远是 removed 并进入 removedSourceIds，不被 schema 误拦）；再对未删项做 schema 校验。
  const parentBodyObj = codecPlainObject(item.body) ? item.body as Record<string, unknown> : {};
  const batchActor = parseRebatchActorValue(parentBodyObj.actor) ?? undefined;
  const batchThreadField = parseRebatchThreadIdField(parentBodyObj.threadId);
  const batchThreadId = batchThreadField.ok ? batchThreadField.threadId : null;
  for (let i = 0; i < items.length; i += 1) {
    const rawItemI = codecPlainObject(items[i]) ? items[i] as Record<string, unknown> : null;
    if (rawItemI && endpoint === 'detail') {
      const recordIds = Array.isArray(rawItemI.recordIds)
        ? (rawItemI.recordIds as unknown[]).filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [];
      const live = recordIds.filter((id) => !deletionCore.isRecordTargetDeleted(index, id, {
        ledgerState: state, incompleteNs,
      }));
      if (recordIds.length > 0 && live.length === 0) {
        status[i] = 'removed';
        originFor(i);
        continue;
      }
    }
    if (rawItemI) {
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
          status[i] = 'scope';
          base.scopeGuardIncomplete = true;
        }
        continue;
      }
    }
    const validation = validateDeletionBatchItem(endpoint, items[i], now, {
      ...(batchActor ? { actor: batchActor } : {}),
      requestThreadId: batchThreadId,
      mode: (rawItemI && codecPlainObject(rawItemI.provenance) && rawItemI.provenance.evidenceVersion === 1) ? 'attested' : 'legacy',
      checkRebuildFields: false,
    });
    if (!validation.ok) {
      status[i] = 'schema';
      const raw = codecPlainObject(items[i]) ? items[i] as Record<string, unknown> : {};
      audit.push({
        index: i,
        clientItemId: deletionCore.safeStr(raw.clientItemId, 256) ?? null,
        reason: validation.reason,
      });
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
  const keptStagingIds = new Set<string>();
  for (const indexKept of kept) {
    const innerKept = codecPlainObject(items[indexKept]) ? items[indexKept] as Record<string, unknown> : {};
    const ciKept = typeof innerKept.clientItemId === 'string' ? innerKept.clientItemId : '';
    const evKept = ciKept && codecPlainObject(evidence[ciKept]) ? evidence[ciKept] as Record<string, unknown> : null;
    if (evKept && Array.isArray(evKept.stagingChunkIds)) {
      for (const id of evKept.stagingChunkIds) if (typeof id === 'string') keptStagingIds.add(id);
    }
  }
  const removedStaging = new Set<string>();
  for (const indexRemoved of removed) {
    const inner = codecPlainObject(items[indexRemoved]) ? items[indexRemoved] as Record<string, unknown> : {};
    const ci = typeof inner.clientItemId === 'string' ? inner.clientItemId : '';
    const entry = ci && codecPlainObject(evidence[ci]) ? evidence[ci] as Record<string, unknown> : null;
    if (entry && Array.isArray(entry.stagingChunkIds)) {
      for (const id of entry.stagingChunkIds) if (typeof id === 'string' && !keptStagingIds.has(id)) removedStaging.add(id);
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
