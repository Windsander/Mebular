// Durable DeletionLedger (P1-4): write-ahead delete_intent → graph commit →
// committed tombstones, durable query, replay/tombstone matching, deletion
// epoch CAS and retention/purge guards.
//
// Storage: `<dataDir>/deletion-ledger.jsonl` (0700/0600), canonical JSONL
// chain with seq/prevHash/checksum via DurableJsonlLedger. Only IDs, hashes,
// enums, timestamps and counts are stored — never record/detail text.

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  DurableJsonlLedger,
  DurableLedgerError,
  LEDGER_ROTATE_BYTES,
  canonicalJsonStrict as ledgerCanonicalJson,
  ledgerSha256Hex,
} from './ledger-jsonl.mjs';

export const DELETION_LEDGER_FILE = 'deletion-ledger.jsonl';
export const DELETION_LEDGER_VERSION = 1;
export const DELETION_LEDGER_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const DELETION_LEDGER_MIN_RETENTION_MS = DELETION_LEDGER_RETENTION_MS;
export const DELETION_LEDGER_GENESIS_HASH = '0'.repeat(64);
export const DELETION_LEDGER_REASONS = Object.freeze([
  'record_deleted',
  'detail_deleted',
  'delete',
  'user_requested',
  'checkpoint_deleted',
  'quota_evicted',
  'retention_expired',
  'remote_delete',
  'thread_delete',
  'domain_delete',
  'graph_tombstone_rebuild',
  'deletion_recovery',
]);

export const DELETION_LEDGER_ABORT_REASONS = Object.freeze([
  'aborted',
  'zero_changes',
  'graph_commit_failed',
  'detail_delete_failed',
  'no_detail_deleted',
  'partial_detail_delete',
  'commit_precheck_failed',
  'idempotency_conflict',
  'idempotency_state_unknown',
  'recovery_rejected',
  'recovery_unauthorized_targets',
]);

function normalizeDeletionReason(value, fallback = 'delete') {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'string' && DELETION_LEDGER_REASONS.includes(value)) return value;
  throw new DeletionLedgerError(422, 'validation_failed', 'reason 非法', { field: 'reason' }, false);
}

function normalizeAbortReason(value) {
  if (value === undefined || value === null || value === '') return 'aborted';
  if (typeof value === 'string' && DELETION_LEDGER_ABORT_REASONS.includes(value)) return value;
  throw new DeletionLedgerError(422, 'validation_failed', 'abort reason 非法', { field: 'reason' }, false);
}

export class DeletionLedgerError extends Error {
  constructor(status, code, message, details, retryable = false) {
    super(message);
    this.name = 'DeletionLedgerError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryable = retryable;
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSafeTime(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function normalizeStringList(value, field, { strict = false } = {}) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    if (strict) throw new DeletionLedgerError(422, 'validation_failed', `${field} 必须是数组`, { field });
    return [];
  }
  const out = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > 256) {
      if (strict) throw new DeletionLedgerError(422, 'validation_failed', `${field} 含非法值`, { field });
      continue;
    }
    if (!out.includes(entry)) out.push(entry);
    if (out.length >= 512) break;
  }
  return out;
}

function normalizeOrigin(origin) {
  const value = isObject(origin) ? origin : {};
  const source = value.source === 'sync' ? 'sync' : 'local';
  const out = { source };
  if (typeof value.deviceId === 'string' && value.deviceId.length > 0) out.deviceId = value.deviceId.slice(0, 160);
  if (typeof value.actorId === 'string' && value.actorId.length > 0) out.actorId = value.actorId.slice(0, 160);
  if (typeof value.idempotencyKey === 'string' && value.idempotencyKey.length > 0) {
    out.idempotencyKey = value.idempotencyKey.slice(0, 256);
  }
  return out;
}

export function validateDeletionLedgerRecord(record) {
  if (!isObject(record)) return 'ledger_invalid_record';
  if (record.ledgerVersion !== DELETION_LEDGER_VERSION) return 'ledger_invalid_version';
  if (record.recordType === 'meta') {
    if (!isSafeTime(record.createdAt)) return 'ledger_invalid_meta';
    if (record.schema !== undefined && record.schema !== 1) return 'ledger_invalid_meta';
    return null;
  }
  if (record.recordType !== 'deletion') return 'ledger_invalid_record';
  if (!['delete_intent', 'committed', 'aborted'].includes(record.event)) return 'ledger_invalid_event';
  if (typeof record.operationId !== 'string' || record.operationId.length === 0) return 'ledger_invalid_record';
  if (record.event === 'delete_intent') {
    if (!isSafeTime(record.requestedAt)) return 'ledger_invalid_intent';
    if (!['record', 'detail', 'domain', 'thread'].includes(record.scope)) return 'ledger_invalid_intent';
    if (typeof record.domain !== 'string' || record.domain.length === 0) return 'ledger_invalid_intent';
    if (!Array.isArray(record.targets)) return 'ledger_invalid_intent';
    if (record.deletionEpoch !== undefined && (!Number.isSafeInteger(record.deletionEpoch) || record.deletionEpoch < 0)) {
      return 'ledger_invalid_intent';
    }
    if (record.reason !== undefined && !DELETION_LEDGER_REASONS.includes(record.reason)) return 'ledger_invalid_intent';
    return null;
  }
  if (record.event === 'aborted') {
    if (!isSafeTime(record.abortedAt)) return 'ledger_invalid_record';
    if (record.reason !== undefined && !DELETION_LEDGER_ABORT_REASONS.includes(record.reason)) return 'ledger_invalid_record';
    return null;
  }
  // committed tombstone
  if (typeof record.tombstoneId !== 'string' || record.tombstoneId.length === 0) return 'ledger_invalid_tombstone';
  if (!['record', 'detail', 'domain', 'thread'].includes(record.scope)) return 'ledger_invalid_tombstone';
  if (typeof record.domain !== 'string' || record.domain.length === 0) return 'ledger_invalid_tombstone';
  if (!isSafeTime(record.deletedAt)) return 'ledger_invalid_tombstone';
  if (record.expiresAt !== undefined && record.expiresAt !== null && !isSafeTime(record.expiresAt)) return 'ledger_invalid_tombstone';
  if (record.deletionEpoch !== undefined && (!Number.isSafeInteger(record.deletionEpoch) || record.deletionEpoch < 0)) {
    return 'ledger_invalid_tombstone';
  }
  if (record.sourceChunkIds !== undefined && !Array.isArray(record.sourceChunkIds)) return 'ledger_invalid_tombstone';
  if (record.batchIds !== undefined && !Array.isArray(record.batchIds)) return 'ledger_invalid_tombstone';
  if (record.requestIds !== undefined && !Array.isArray(record.requestIds)) return 'ledger_invalid_tombstone';
  if (record.reason !== undefined && !DELETION_LEDGER_REASONS.includes(record.reason)) return 'ledger_invalid_tombstone';
  return null;
}

function tombstoneIdFor(targetType, targetId, suffix = '') {
  return `del_${ledgerSha256Hex(ledgerCanonicalJson({ targetType, targetId, suffix })).slice(0, 32)}`;
}

function entryPrimaryKeys(entry) {
  const keys = [];
  if (typeof entry.recordId === 'string' && !(entry.targetType === 'detail' && typeof entry.detailId === 'string')) {
    keys.push(['recordId', entry.recordId]);
  }
  if (typeof entry.detailId === 'string') keys.push(['detailId', entry.detailId]);
  if (typeof entry.clientItemId === 'string') keys.push(['clientItemId', entry.clientItemId]);
  for (const value of entry.requestIds ?? []) keys.push(['requestId', value]);
  if (typeof entry.requestId === 'string') keys.push(['requestId', entry.requestId]);
  for (const value of entry.batchIds ?? []) keys.push(['batchId', value]);
  if (typeof entry.batchId === 'string') keys.push(['batchId', entry.batchId]);
  for (const value of entry.sourceChunkIds ?? []) keys.push(['sourceChunkId', value]);
  if (typeof entry.sourceChunkId === 'string') keys.push(['sourceChunkId', entry.sourceChunkId]);
  return keys;
}

function intentTargets(intent) {
  if (Array.isArray(intent.targets) && intent.targets.length > 0) return intent.targets;
  if (typeof intent.recordId === 'string') {
    return [{ targetType: 'record', targetId: intent.recordId, tombstoneId: tombstoneIdFor('record', intent.recordId) }];
  }
  if (typeof intent.detailId === 'string') {
    return [{ targetType: 'detail', targetId: intent.detailId, tombstoneId: tombstoneIdFor('detail', intent.detailId) }];
  }
  return [];
}

function intentMatchesFilters(intent, filters) {
  const recordId = filters.recordId;
  const detailId = filters.detailId;
  const targets = intentTargets(intent);
  if (recordId !== undefined) {
    if (intent.recordId !== recordId && !targets.some((t) => t.targetType === 'record' && t.targetId === recordId)) return false;
  }
  if (detailId !== undefined) {
    if (intent.detailId !== detailId && !targets.some((t) => t.targetType === 'detail' && t.targetId === detailId)) return false;
  }
  if (filters.domain !== undefined && intent.domain !== filters.domain) return false;
  if (filters.threadId !== undefined && intent.threadId !== filters.threadId) return false;
  if (filters.clientItemId !== undefined && intent.clientItemId !== filters.clientItemId) return false;
  if (filters.batchId !== undefined && !(intent.batchIds ?? []).includes(filters.batchId)) return false;
  if (filters.requestId !== undefined && !(intent.requestIds ?? []).includes(filters.requestId)) return false;
  if (filters.sourceChunkId !== undefined && !(intent.sourceChunkIds ?? []).includes(filters.sourceChunkId)) return false;
  if (filters.contentHash !== undefined && intent.contentHash !== filters.contentHash) return false;
  return true;
}

function tombstoneMatchesFilters(entry, filters) {
  if (filters.recordId !== undefined && entry.recordId !== filters.recordId) return false;
  if (filters.detailId !== undefined && entry.detailId !== filters.detailId) return false;
  if (filters.domain !== undefined && entry.domain !== filters.domain) return false;
  if (filters.threadId !== undefined && entry.threadId !== filters.threadId) return false;
  if (filters.clientItemId !== undefined && entry.clientItemId !== filters.clientItemId) return false;
  if (filters.batchId !== undefined && !(entry.batchIds ?? []).includes(filters.batchId)) return false;
  if (filters.requestId !== undefined && !(entry.requestIds ?? []).includes(filters.requestId)) return false;
  if (filters.sourceChunkId !== undefined && !(entry.sourceChunkIds ?? []).includes(filters.sourceChunkId)) return false;
  if (filters.contentHash !== undefined && entry.contentHash !== filters.contentHash) return false;
  return true;
}

function matchesEntry(entry, origin) {
  const originClient = typeof origin.clientItemId === 'string' && origin.clientItemId.length > 0
    ? origin.clientItemId
    : null;
  const originRequestIds = [
    typeof origin.requestId === 'string' && origin.requestId.length > 0 ? origin.requestId : null,
    ...(Array.isArray(origin.requestIds) ? origin.requestIds : []),
  ].filter((value) => typeof value === 'string' && value.length > 0);
  const entryClient = typeof entry.clientItemId === 'string' && entry.clientItemId.length > 0
    ? entry.clientItemId
    : null;
  const entryRequestIds = [
    ...(Array.isArray(entry.requestIds) ? entry.requestIds : []),
    typeof entry.requestId === 'string' ? entry.requestId : null,
  ].filter((value) => typeof value === 'string' && value.length > 0);
  const clientMatch = Boolean(originClient && entryClient && originClient === entryClient);
  const requestMatch = originRequestIds.some((value) => entryRequestIds.includes(value));
  let targetMatch = false;
  if (typeof origin.recordId === 'string' && origin.recordId.length > 0
    && entry.recordId === origin.recordId && entry.targetType !== 'detail') targetMatch = true;
  if (typeof origin.detailId === 'string' && origin.detailId.length > 0 && entry.detailId === origin.detailId) targetMatch = true;
  // 新显式重写豁免（r12）：全新的 clientItemId+requestId 且未命中
  // record/detail/client/request 主键，即使旧 batch/source 标识重叠也从
  // batch/source-only 匹配中豁免（旧规则保持）。
  const freshExplicit = Boolean(originClient && originRequestIds.length > 0
    && !clientMatch && !requestMatch && !targetMatch);
  if (entry.scope === 'domain' || entry.scope === 'thread') {
    if (entry.scope === 'domain' && origin.domain !== entry.domain) return false;
    if (entry.scope === 'thread') {
      if (entry.domain && origin.domain && origin.domain !== entry.domain) return false;
      if (entry.threadId && origin.threadId !== entry.threadId) return false;
    }
    const deletedAt = entry.deletedAt ?? entry.requestedAt ?? null;
    const createdAt = isSafeTime(origin.createdAt) ? origin.createdAt : null;
    if (deletedAt !== null && createdAt !== null) {
      // 同毫秒边界：旧请求（非 fresh explicit）仍阻断，fresh explicit 重写放行。
      if (createdAt < deletedAt || (createdAt === deletedAt && !freshExplicit)) return true;
    }
  }
  if (freshExplicit) {
    // New explicit rewrite (fresh clientItemId + fresh requestId, no
    // record/detail/client/request match) is exempt from batch/source matches.
    return false;
  }
  if (targetMatch || clientMatch || requestMatch) {
    if (entry.contentHash && entry.contentHash.length > 0
      && typeof origin.contentHash === 'string' && origin.contentHash.length > 0
      && origin.contentHash !== entry.contentHash) {
      return false;
    }
    return true;
  }
  const primaryKeys = entryPrimaryKeys(entry);
  let primaryMatched = false;
  for (const [kind, value] of primaryKeys) {
    if (kind === 'recordId' && origin.recordId === value) primaryMatched = true;
    if (kind === 'detailId' && origin.detailId === value) primaryMatched = true;
    if (kind === 'clientItemId' && origin.clientItemId === value) primaryMatched = true;
    if (kind === 'requestId' && (origin.requestId === value || (origin.requestIds ?? []).includes(value))) primaryMatched = true;
    if (kind === 'batchId' && (origin.batchId === value || (origin.batchIds ?? []).includes(value))) primaryMatched = true;
    if (kind === 'sourceChunkId' && (origin.sourceChunkIds ?? []).includes(value)) primaryMatched = true;
  }
  if (primaryMatched) {
    if (entry.contentHash && entry.contentHash.length > 0) {
      if (typeof origin.contentHash === 'string' && origin.contentHash.length > 0
        && origin.contentHash !== entry.contentHash) {
        return false;
      }
    }
    return true;
  }
  // contentHash alone is never a primary match.
  return false;
}

export class DeletionLedger {
  constructor(options = {}) {
    if (!options.dataDir && !options.filePath) throw new TypeError('DeletionLedger requires dataDir or filePath');
    this.dataDir = options.dataDir ?? null;
    this.filePath = options.filePath ?? join(options.dataDir, DELETION_LEDGER_FILE);
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.retentionMs = Number.isSafeInteger(options.retentionMs) && options.retentionMs > 0
      ? options.retentionMs
      : DELETION_LEDGER_RETENTION_MS;
    this.rotateBytes = Number.isSafeInteger(options.rotateBytes) && options.rotateBytes > 0
      ? options.rotateBytes
      : LEDGER_ROTATE_BYTES;
    this.ledger = new DurableJsonlLedger({
      filePath: this.filePath,
      now: this.now,
      validateRecord: validateDeletionLedgerRecord,
      ...(options.rotateBytes !== undefined ? { rotateBytes: options.rotateBytes } : {}),
    });
    this.initialized = false;
    this.initPromise = null;
    this.lastPurgeAt = null;
    this.purgedTotal = 0;
    this.forcedUnavailableReason = null;
  }

  markUnavailable(reason = 'ledger_unavailable') {
    this.forcedUnavailableReason = typeof reason === 'string' && reason.length > 0 ? reason : 'ledger_unavailable';
  }

  get available() {
    return this.initialized && this.ledger.available && this.forcedUnavailableReason === null;
  }

  get unavailableReason() {
    if (this.forcedUnavailableReason !== null) return this.forcedUnavailableReason;
    return this.initialized ? this.ledger.unavailableReason : 'ledger_uninitialized';
  }

  status() {
    return {
      ...this.ledger.status(),
      ...(this.forcedUnavailableReason !== null ? { state: 'unavailable', unavailableReason: this.forcedUnavailableReason } : {}),
      initialized: this.initialized,
      lastPurgeAt: this.lastPurgeAt,
      purgedTotal: this.purgedTotal,
    };
  }

  _meta() {
    return {
      recordType: 'meta',
      ledgerVersion: DELETION_LEDGER_VERSION,
      schema: 1,
      createdAt: this.ledger.meta?.createdAt ?? this.now(),
      ...(this.ledger.meta?.lastPurgeAt !== undefined ? { lastPurgeAt: this.ledger.meta.lastPurgeAt } : {}),
      ...(this.ledger.meta?.purgedTotal !== undefined ? { purgedTotal: this.ledger.meta.purgedTotal } : {}),
    };
  }

  async init() {
    if (this.initialized) {
      return this.ledger.available
        ? { ok: true, state: 'healthy', unavailableReason: null }
        : { ok: false, state: 'unavailable', unavailableReason: this.ledger.unavailableReason };
    }
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      const loaded = await this.ledger.init();
      if (!loaded.ok) {
        this.initialized = true;
        return { ok: false, state: 'unavailable', unavailableReason: loaded.unavailableReason };
      }
      if (!this.ledger.meta) {
        try {
          await this.ledger.rewrite({ records: this.ledger.records, meta: this._meta() });
        } catch {
          this.initialized = true;
          return { ok: false, state: 'unavailable', unavailableReason: 'ledger_unavailable' };
        }
      }
      this.initialized = true;
      if (this.ledger.available && this.ledger.fileBytes > this.rotateBytes) {
        try { await this.rotate(); } catch { /* keep healthy; compaction can retry later */ }
      }
      return this.available
        ? { ok: true, state: 'healthy', unavailableReason: null }
        : { ok: false, state: 'unavailable', unavailableReason: this.unavailableReason };
    })().finally(() => { this.initPromise = null; });
    return this.initPromise;
  }

  async _appendWithRotation(fields) {
    if (!this.available) {
      throw new DeletionLedgerError(503, 'deletion_ledger_unavailable', 'DeletionLedger 不可用', undefined, true);
    }
    // P2: rotating/rewriting the full ledger on every append past the threshold is
    // O(n^2) and does not shrink the file without a proven purge window. Only
    // rotate on explicit maintenance/init; appends stay O(1) and fail-closed.
    return this.ledger.append(fields);
  }

  async _ensureReady() {
    if (!this.initialized) await this.init();
    if (!this.available || !this.ledger.available) {
      throw new DeletionLedgerError(503, 'deletion_ledger_unavailable', 'DeletionLedger 不可用', undefined, true);
    }
    if (!this.ledger.meta) await this.ledger.rewrite({ records: this.ledger.records, meta: this._meta() });
  }

  _deletions() {
    return this.ledger.records.filter((record) => record.recordType === 'deletion');
  }

  _committed() {
    return this._deletions().filter((record) => record.event === 'committed');
  }

  _pendingIntents() {
    const records = this._deletions();
    const committedByTombstone = new Set(this._committed().map((record) => record.tombstoneId));
    const abortedOperations = new Set(records.filter((record) => record.event === 'aborted').map((record) => record.operationId));
    const intents = records.filter((record) => record.event === 'delete_intent');
    const latestByOperation = new Map();
    for (const intent of intents) latestByOperation.set(intent.operationId, intent);
    return [...latestByOperation.values()]
      .filter((intent) => !abortedOperations.has(intent.operationId))
      .map((intent) => {
        const targets = intentTargets(intent);
        const missing = targets.filter((target) => !committedByTombstone.has(target.tombstoneId));
        return { intent, targets, missing };
      })
      .filter(({ targets, missing }) => targets.length === 0 || missing.length > 0)
      .map(({ intent, targets, missing }) => ({ ...intent, targets, missing }));
  }

  _epochOf(domain) {
    let max = 0;
    for (const record of this._deletions()) {
      if (record.domain !== domain) continue;
      if (record.event === 'committed' || record.event === 'delete_intent') {
        if (Number.isSafeInteger(record.deletionEpoch) && record.deletionEpoch > max) max = record.deletionEpoch;
      }
    }
    return max;
  }

  epochOf(domain) {
    if (!this.available) return null;
    return this._epochOf(String(domain ?? 'default'));
  }

  epochs() {
    if (!this.available) return null;
    const out = {};
    for (const record of this._deletions()) {
      if (record.domain && Number.isSafeInteger(record.deletionEpoch)) {
        out[record.domain] = Math.max(out[record.domain] ?? 0, record.deletionEpoch);
      }
    }
    return out;
  }

  /** 是否有 domain/thread 范围墓碑/意图（用于按需解析请求原始创建时间）。 */
  hasScopedTombstones() {
    if (!this.available) return true;
    return this._deletions().some((record) => (
      (record.event === 'committed' || record.event === 'delete_intent')
      && (record.scope === 'domain' || record.scope === 'thread')
    ));
  }

  async appendIntent(input = {}) {
    await this._ensureReady();
    const now = isSafeTime(input.requestedAt) ? input.requestedAt : this.now();
    const scope = ['record', 'detail', 'domain', 'thread'].includes(input.scope) ? input.scope : 'record';
    const domain = typeof input.domain === 'string' && input.domain.length > 0 ? input.domain.slice(0, 256) : 'default';
    const operationId = typeof input.operationId === 'string' && input.operationId.length > 0
      ? input.operationId.slice(0, 160)
      : `delop_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const recordIds = normalizeStringList(input.recordIds, 'recordIds');
    const detailIds = normalizeStringList(input.detailIds, 'detailIds');
    const targetList = [];
    if (Array.isArray(input.targets)) {
      for (const target of input.targets) {
        if (!isObject(target) || typeof target.targetId !== 'string' || target.targetId.length === 0) continue;
        const targetType = target.targetType === 'detail' ? 'detail' : 'record';
        const tombstoneId = typeof target.tombstoneId === 'string' && target.tombstoneId.length > 0
          ? target.tombstoneId
          : tombstoneIdFor(targetType, target.targetId);
        targetList.push({ targetType, targetId: target.targetId, tombstoneId });
      }
    }
    for (const id of recordIds) {
      if (!targetList.some((entry) => entry.targetType === 'record' && entry.targetId === id)) {
        targetList.push({ targetType: 'record', targetId: id, tombstoneId: tombstoneIdFor('record', id) });
      }
    }
    for (const id of detailIds) {
      if (!targetList.some((entry) => entry.targetType === 'detail' && entry.targetId === id)) {
        targetList.push({ targetType: 'detail', targetId: id, tombstoneId: tombstoneIdFor('detail', id) });
      }
    }
    const record = {
      recordType: 'deletion',
      ledgerVersion: DELETION_LEDGER_VERSION,
      event: 'delete_intent',
      operationId,
      scope,
      domain,
      ...(typeof input.threadId === 'string' && input.threadId.length > 0 ? { threadId: input.threadId.slice(0, 160) } : {}),
      ...(input.recordId !== undefined ? { recordId: String(input.recordId).slice(0, 256) } : {}),
      ...(input.detailId !== undefined ? { detailId: String(input.detailId).slice(0, 256) } : {}),
      ...(recordIds.length > 0 ? { recordIds } : {}),
      ...(detailIds.length > 0 ? { detailIds } : {}),
      targets: targetList,
      ...(typeof input.clientItemId === 'string' && input.clientItemId.length > 0 ? { clientItemId: input.clientItemId.slice(0, 256) } : {}),
      ...(typeof input.contentHash === 'string' ? { contentHash: input.contentHash.slice(0, 256) } : {}),
      ...(normalizeStringList(input.sourceChunkIds, 'sourceChunkIds').length > 0
        ? { sourceChunkIds: normalizeStringList(input.sourceChunkIds, 'sourceChunkIds') } : {}),
      ...(normalizeStringList(input.batchIds, 'batchIds').length > 0
        ? { batchIds: normalizeStringList(input.batchIds, 'batchIds') } : {}),
      ...(normalizeStringList(input.requestIds, 'requestIds').length > 0
        ? { requestIds: normalizeStringList(input.requestIds, 'requestIds') } : {}),
      origin: normalizeOrigin(input.origin),
      requestedAt: now,
      reason: normalizeDeletionReason(input.reason, recordIds.length > 0 ? 'record_deleted' : 'detail_deleted'),
      deletedBy: typeof input.deletedBy === 'string' ? input.deletedBy.slice(0, 160) : 'unknown',
      ...(isObject(input.actor) ? { actor: { type: String(input.actor.type ?? 'system').slice(0, 32), ...(typeof input.actor.agentId === 'string' ? { agentId: input.actor.agentId.slice(0, 160) } : {}), ...(typeof input.actor.userId === 'string' ? { userId: input.actor.userId.slice(0, 160) } : {}) } } : {}),
      deletionEpoch: this._epochOf(domain) + 1,
    };
    return this._appendWithRotation(record);
  }

  async appendCommitted(input = {}) {
    await this._ensureReady();
    const operationId = typeof input.operationId === 'string' && input.operationId.length > 0
      ? input.operationId
      : `delop_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const tombstones = Array.isArray(input.tombstones) ? input.tombstones : [];
    if (tombstones.length === 0) {
      throw new DeletionLedgerError(422, 'validation_failed', 'committed 至少需要一个 tombstone', undefined, false);
    }
    const existingTombstones = new Set(this._committed().map((record) => record.tombstoneId));
    const intent = this._deletions().find((record) => record.event === 'delete_intent' && record.operationId === operationId) ?? null;
    const out = [];
    const operationDomain = tombstones[0]?.domain ?? intent?.domain ?? 'default';
    const operationEpoch = Number.isSafeInteger(intent?.deletionEpoch)
      ? intent.deletionEpoch
      : this._epochOf(operationDomain) + 1;
    for (const raw of tombstones) {
      if (!isObject(raw)) continue;
      const targetType = raw.targetType === 'detail' || raw.detailId ? 'detail' : 'record';
      const targetId = typeof raw.targetId === 'string' && raw.targetId.length > 0
        ? raw.targetId
        : targetType === 'detail' ? raw.detailId : raw.recordId;
      if (typeof targetId !== 'string' || targetId.length === 0) continue;
      const tombstoneId = typeof raw.tombstoneId === 'string' && raw.tombstoneId.length > 0
        ? raw.tombstoneId
        : tombstoneIdFor(targetType, targetId);
      if (existingTombstones.has(tombstoneId)) continue;
      const deletedAt = isSafeTime(raw.deletedAt) ? raw.deletedAt : this.now();
      const scope = ['record', 'detail', 'domain', 'thread'].includes(raw.scope)
        ? raw.scope
        : (targetType === 'detail' ? 'detail' : 'record');
      const record = {
        recordType: 'deletion',
        ledgerVersion: DELETION_LEDGER_VERSION,
        event: 'committed',
        tombstoneId,
        operationId,
        scope,
        targetType,
        ...(targetType === 'record' ? { recordId: targetId } : { detailId: targetId }),
        ...(typeof raw.recordId === 'string' && targetType === 'detail' ? { recordId: raw.recordId } : {}),
        domain: typeof raw.domain === 'string' && raw.domain.length > 0 ? raw.domain.slice(0, 256) : operationDomain,
        ...(typeof raw.threadId === 'string' && raw.threadId.length > 0 ? { threadId: raw.threadId.slice(0, 160) } : {}),
        ...(normalizeStringList(raw.sourceChunkIds, 'sourceChunkIds').length > 0
          ? { sourceChunkIds: normalizeStringList(raw.sourceChunkIds, 'sourceChunkIds') } : {}),
        ...(typeof raw.contentHash === 'string' ? { contentHash: raw.contentHash.slice(0, 256) } : {}),
        ...(typeof raw.clientItemId === 'string' && raw.clientItemId.length > 0 ? { clientItemId: raw.clientItemId.slice(0, 256) } : {}),
        ...(normalizeStringList(raw.batchIds, 'batchIds').length > 0
          ? { batchIds: normalizeStringList(raw.batchIds, 'batchIds') } : {}),
        ...(normalizeStringList(raw.requestIds, 'requestIds').length > 0
          ? { requestIds: normalizeStringList(raw.requestIds, 'requestIds') } : {}),
        origin: normalizeOrigin(raw.origin ?? input.origin),
        deletedAt,
        deletedBy: typeof raw.deletedBy === 'string' ? raw.deletedBy.slice(0, 160) : (typeof input.deletedBy === 'string' ? input.deletedBy.slice(0, 160) : 'unknown'),
        reason: normalizeDeletionReason(raw.reason ?? input.reason, 'delete'),
        expiresAt: isSafeTime(raw.expiresAt) ? raw.expiresAt : deletedAt + this.retentionMs,
        deletionEpoch: Number.isSafeInteger(raw.deletionEpoch) ? raw.deletionEpoch : operationEpoch,
      };
      const appended = await this._appendWithRotation(record);
      existingTombstones.add(tombstoneId);
      out.push(appended);
    }
    return out;
  }

  async appendAborted(input = {}) {
    await this._ensureReady();
    if (typeof input.operationId !== 'string' || input.operationId.length === 0) {
      throw new DeletionLedgerError(422, 'validation_failed', 'operationId 必填', undefined, false);
    }
    const record = {
      recordType: 'deletion',
      ledgerVersion: DELETION_LEDGER_VERSION,
      event: 'aborted',
      operationId: input.operationId.slice(0, 160),
      abortedAt: isSafeTime(input.abortedAt) ? input.abortedAt : this.now(),
      reason: normalizeAbortReason(input.reason),
    };
    return this._appendWithRotation(record);
  }

  /**
   * Returns pending delete_intent operations (including missing tombstoneIds).
   */
  pendingIntents() {
    if (!this.available) return null;
    return this._pendingIntents();
  }

  /**
   * Blocking check used before writes/replays. Pending delete_intent entries
   * block exactly like committed tombstones (fail-closed), but are never
   * returned as completed tombstones by query().
   */
  matchesDeletion(origin = {}) {
    if (!this.initialized) {
      return { blocked: true, unavailable: true, reason: 'ledger_uninitialized', entry: null };
    }
    if (!this.available || !this.ledger.available) {
      return { blocked: true, unavailable: true, reason: this.unavailableReason ?? 'ledger_unavailable', entry: null };
    }
    const normalized = isObject(origin) ? origin : {};
    const committed = this._committed();
    for (const entry of committed) {
      if (matchesEntry(entry, normalized)) {
        return { blocked: true, state: 'committed', tombstoneId: entry.tombstoneId, operationId: entry.operationId, entry };
      }
    }
    for (const intent of this._pendingIntents()) {
      const view = { ...intent, scope: intent.scope, deletedAt: intent.requestedAt };
      if (matchesEntry(view, normalized)) {
        return { blocked: true, state: 'pending_intent', tombstoneId: intent.tombstoneId ?? null, operationId: intent.operationId, entry: intent };
      }
      if (Array.isArray(intent.missing)) {
        for (const target of intent.missing) {
          const targetView = {
            ...intent,
            recordId: target.targetType === 'record' ? target.targetId : intent.recordId,
            detailId: target.targetType === 'detail' ? target.targetId : intent.detailId,
            deletedAt: intent.requestedAt,
          };
          if (matchesEntry(targetView, normalized)) {
            return { blocked: true, state: 'pending_intent', tombstoneId: target.tombstoneId, operationId: intent.operationId, entry: intent };
          }
        }
      }
    }
    return { blocked: false, state: 'none', entry: null };
  }

  async query(filters = {}, options = {}) {
    if (!this.initialized) await this.init();
    const now = isSafeTime(options.now) ? options.now : this.now();
    if (!this.available || !this.ledger.available) {
      return {
        status: 'unavailable',
        ledgerState: 'unavailable',
        matches: [],
        committed: [],
        pendingIntents: [],
        contentHashCandidates: [],
        blocked: true,
        total: 0,
        limit: 50,
        offset: 0,
        hasMore: false,
        nextOffset: null,
        reason: this.unavailableReason ?? 'ledger_unavailable',
      };
    }
    const normalized = {
      since: filters.since,
      threadId: typeof filters.threadId === 'string' ? filters.threadId : undefined,
      domain: typeof filters.domain === 'string' ? filters.domain : undefined,
      recordId: typeof filters.recordId === 'string' ? filters.recordId : undefined,
      detailId: typeof filters.detailId === 'string' ? filters.detailId : undefined,
      contentHash: typeof filters.contentHash === 'string' ? filters.contentHash : undefined,
      clientItemId: typeof filters.clientItemId === 'string' ? filters.clientItemId : undefined,
      batchId: typeof filters.batchId === 'string' ? filters.batchId : undefined,
      requestId: typeof filters.requestId === 'string' ? filters.requestId : undefined,
      sourceChunkId: typeof filters.sourceChunkId === 'string' ? filters.sourceChunkId : undefined,
    };
    if (normalized.since !== undefined && normalized.since !== null && !isSafeTime(normalized.since)) {
      throw new DeletionLedgerError(422, 'validation_failed', 'since 必须是安全整数', { field: 'since' }, false);
    }
    const rawLimit = filters.limit;
    const rawOffset = filters.offset;
    if (rawLimit !== undefined && rawLimit !== null && (!Number.isSafeInteger(rawLimit) || rawLimit <= 0)) {
      throw new DeletionLedgerError(422, 'validation_failed', 'limit 必须是正整数', { field: 'limit' }, false);
    }
    if (rawOffset !== undefined && rawOffset !== null && (!Number.isSafeInteger(rawOffset) || rawOffset < 0)) {
      throw new DeletionLedgerError(422, 'validation_failed', 'offset 必须是非负整数', { field: 'offset' }, false);
    }
    const limit = rawLimit === undefined || rawLimit === null ? 50 : Math.min(rawLimit, 200);
    const offset = rawOffset === undefined || rawOffset === null ? 0 : rawOffset;
    const onlyContentHash = Object.entries(normalized)
      .filter(([key, value]) => key !== 'since' && value !== undefined)
      .every(([key]) => key === 'contentHash')
      && normalized.contentHash !== undefined;
    if (onlyContentHash) {
      const candidates = [];
      for (const entry of this._committed()) {
        if (normalized.since !== undefined && normalized.since !== null && entry.deletedAt < normalized.since) continue;
        if (!tombstoneMatchesFilters(entry, normalized)) continue;
        candidates.push({
          tombstoneId: entry.tombstoneId,
          operationId: entry.operationId,
          state: 'committed',
          scope: entry.scope,
          targetType: entry.targetType ?? (entry.detailId ? 'detail' : 'record'),
          recordId: entry.recordId ?? null,
          detailId: entry.detailId ?? null,
          domain: entry.domain,
          threadId: entry.threadId ?? null,
          sourceChunkIds: entry.sourceChunkIds ?? [],
          contentHash: entry.contentHash ?? null,
          clientItemId: entry.clientItemId ?? null,
          batchIds: entry.batchIds ?? [],
          requestIds: entry.requestIds ?? [],
          origin: entry.origin,
          deletedAt: entry.deletedAt,
          deletedBy: entry.deletedBy,
          reason: entry.reason,
          expiresAt: entry.expiresAt ?? null,
          deletionEpoch: entry.deletionEpoch ?? null,
          seq: entry.seq,
          contentHashOnly: true,
        });
      }
      const total = candidates.length;
      const page = candidates.slice(offset, offset + limit);
      return {
        status: 'ok',
        ledgerState: 'healthy',
        matches: [],
        committed: [],
        pendingIntents: [],
        contentHashCandidates: page,
        contentHashOnly: true,
        blocked: false,
        total,
        limit,
        offset,
        hasMore: offset + limit < total,
        nextOffset: offset + limit < total ? offset + limit : null,
        now,
      };
    }
    const committed = [];
    for (const entry of this._committed()) {
      if (normalized.since !== undefined && normalized.since !== null && entry.deletedAt < normalized.since) continue;
      if (!tombstoneMatchesFilters(entry, normalized)) continue;
      committed.push({
        tombstoneId: entry.tombstoneId,
        operationId: entry.operationId,
        state: 'committed',
        scope: entry.scope,
        targetType: entry.targetType ?? (entry.detailId ? 'detail' : 'record'),
        recordId: entry.recordId ?? null,
        detailId: entry.detailId ?? null,
        domain: entry.domain,
        threadId: entry.threadId ?? null,
        sourceChunkIds: entry.sourceChunkIds ?? [],
        contentHash: entry.contentHash ?? null,
        clientItemId: entry.clientItemId ?? null,
        batchIds: entry.batchIds ?? [],
        requestIds: entry.requestIds ?? [],
        origin: entry.origin,
        deletedAt: entry.deletedAt,
        deletedBy: entry.deletedBy,
        reason: entry.reason,
        expiresAt: entry.expiresAt ?? null,
        deletionEpoch: entry.deletionEpoch ?? null,
        seq: entry.seq,
      });
    }
    const pendingIntents = [];
    for (const intent of this._pendingIntents()) {
      if (normalized.since !== undefined && normalized.since !== null && intent.requestedAt < normalized.since) continue;
      if (!intentMatchesFilters(intent, normalized)) continue;
      pendingIntents.push({
        operationId: intent.operationId,
        tombstoneId: intent.tombstoneId ?? (intent.targets?.[0]?.tombstoneId ?? null),
        state: 'pending_intent',
        blocked: true,
        scope: intent.scope,
        targetType: intent.scope === 'detail' ? 'detail' : 'record',
        recordId: intent.recordId ?? (intent.targets ?? []).find((t) => t.targetType === 'record')?.targetId ?? null,
        detailId: intent.detailId ?? (intent.targets ?? []).find((t) => t.targetType === 'detail')?.targetId ?? null,
        targets: intent.targets ?? [],
        missingTargets: intent.missing ?? [],
        domain: intent.domain,
        threadId: intent.threadId ?? null,
        sourceChunkIds: intent.sourceChunkIds ?? [],
        contentHash: intent.contentHash ?? null,
        clientItemId: intent.clientItemId ?? null,
        batchIds: intent.batchIds ?? [],
        requestIds: intent.requestIds ?? [],
        origin: intent.origin,
        requestedAt: intent.requestedAt,
        deletedBy: intent.deletedBy ?? null,
        reason: intent.reason,
        deletionEpoch: intent.deletionEpoch ?? null,
        seq: intent.seq,
      });
    }
    const allMatches = [
      ...committed,
      ...pendingIntents,
    ].sort((a, b) => ((b.deletedAt ?? b.requestedAt) ?? 0) - ((a.deletedAt ?? a.requestedAt) ?? 0) || b.seq - a.seq);
    const total = allMatches.length;
    const matches = allMatches.slice(offset, offset + limit);
    return {
      status: 'ok',
      ledgerState: 'healthy',
      matches,
      committed: matches.filter((entry) => entry.state === 'committed'),
      pendingIntents: matches.filter((entry) => entry.state === 'pending_intent'),
      contentHashCandidates: [],
      contentHashOnly: false,
      blocked: allMatches.some((entry) => entry.state === 'pending_intent'),
      total,
      limit,
      offset,
      hasMore: offset + limit < total,
      nextOffset: offset + limit < total ? offset + limit : null,
      now,
    };
  }

  /**
   * Rebuild missing committed entries from existing graph tombstones.
   * Pending intents are left to recovery (never duplicated as completed).
   */
  async rotate() {
    if (!this.initialized) await this.init();
    if (!this.ledger.available) {
      throw new DeletionLedgerError(503, 'deletion_ledger_unavailable', 'DeletionLedger 不可用', undefined, true);
    }
    await this.ledger.rewrite({ records: this.ledger.records, meta: this._meta() });
    return { rotated: true, records: this.ledger.records.length, bytes: this.ledger.fileBytes };
  }

  async rebuildFromGraph(nodes = [], options = {}) {
    await this._ensureReady();
    if (!Array.isArray(nodes)) return { appended: 0 };
    const committed = this._committed();
    const covered = new Set();
    for (const entry of committed) {
      if (entry.recordId) covered.add(`record:${entry.recordId}`);
      if (entry.detailId) covered.add(`detail:${entry.detailId}`);
    }
    const pending = this._pendingIntents();
    for (const intent of pending) {
      for (const target of intent.targets ?? []) covered.add(`${target.targetType}:${target.targetId}`);
      if (intent.recordId) covered.add(`record:${intent.recordId}`);
      if (intent.detailId) covered.add(`detail:${intent.detailId}`);
    }
    let appended = 0;
    for (const node of nodes) {
      if (!isObject(node) || typeof node.id !== 'string' || !isSafeTime(node.deletedAt)) continue;
      const targetType = node.type === 'detail_record' ? 'detail' : 'record';
      if (covered.has(`${targetType}:${node.id}`)) continue;
      const namespace = typeof node.namespace === 'string' && node.namespace.length > 0 ? node.namespace : 'default';
      const content = isObject(node.content) ? node.content : {};
      const metadata = isObject(node.metadata) ? node.metadata : {};
      const provenance = isObject(metadata.provenance) ? metadata.provenance : {};
      const identity = isObject(metadata.idempotency) ? metadata.idempotency : {};
      const internalObject = isObject(metadata.internalObject) ? metadata.internalObject : null;
      const contentHash = typeof metadata.contentHash === 'string'
        ? metadata.contentHash
        : (typeof internalObject?.contentHash === 'string'
          ? internalObject.contentHash
          : (typeof content.contentHash === 'string' ? content.contentHash : undefined));
      const threadId = typeof content.threadId === 'string'
        ? content.threadId
        : (typeof provenance.threadId === 'string' ? provenance.threadId : undefined);
      const clientItemId = typeof metadata.clientItemId === 'string'
        ? metadata.clientItemId
        : (typeof identity.clientItemId === 'string' ? identity.clientItemId : undefined);
      const batchIds = [];
      if (isObject(provenance.extraction) && typeof provenance.extraction.batchId === 'string' && provenance.extraction.batchId.length > 0) {
        batchIds.push(provenance.extraction.batchId);
      }
      if (typeof metadata.batchId === 'string' && metadata.batchId.length > 0) batchIds.push(metadata.batchId);
      const requestIds = [];
      if (typeof identity.requestId === 'string' && identity.requestId.length > 0) requestIds.push(identity.requestId);
      const sourceChunkIds = [];
      if (Array.isArray(provenance.sourceChunkIds)) {
        for (const value of provenance.sourceChunkIds) {
          if (typeof value === 'string' && value.length > 0) sourceChunkIds.push(value);
        }
      }
      for (const field of ['evidence', 'spans', 'evidenceRefs']) {
        if (!Array.isArray(provenance[field])) continue;
        for (const entry of provenance[field]) {
          if (isObject(entry) && typeof entry.sourceChunkId === 'string' && entry.sourceChunkId.length > 0) {
            sourceChunkIds.push(entry.sourceChunkId);
          }
        }
      }
      const tombstone = {
        tombstoneId: `del_graph_${ledgerSha256Hex(node.id).slice(0, 24)}`,
        targetType,
        targetId: node.id,
        scope: targetType === 'detail' ? 'detail' : 'record',
        domain: namespace,
        ...(threadId ? { threadId } : {}),
        ...(contentHash ? { contentHash } : {}),
        ...(clientItemId ? { clientItemId } : {}),
        ...(batchIds.length > 0 ? { batchIds: [...new Set(batchIds)] } : {}),
        ...(requestIds.length > 0 ? { requestIds: [...new Set(requestIds)] } : {}),
        ...(sourceChunkIds.length > 0 ? { sourceChunkIds: [...new Set(sourceChunkIds)].slice(0, 128) } : {}),
        origin: { source: 'local', actorId: 'graph_rebuild' },
        deletedAt: node.deletedAt,
        deletedBy: typeof node.deletedBy === 'string' ? node.deletedBy : 'unknown',
        reason: 'graph_tombstone_rebuild',
        expiresAt: node.deletedAt + this.retentionMs,
      };
      const opId = options.operationId ?? `delop_rebuild_${ledgerSha256Hex(node.id).slice(0, 20)}`;
      const added = await this.appendCommitted({ operationId: opId, tombstones: [tombstone] });
      if (added.length > 0) appended += added.length;
      covered.add(`${targetType}:${node.id}`);
    }
    return { appended };
  }

  /**
   * Retention/purge: 30d lower bound AND proof that all local/multi-device
   * spool, staging, outbox and peer-sync replay windows are closed AND no
   * active references/pending intents remain. Fail-closed by default.
   */
  async compact(options = {}) {
    if (!this.initialized) await this.init();
    if (!this.ledger.available) {
      throw new DeletionLedgerError(503, 'deletion_ledger_unavailable', 'DeletionLedger 不可用', undefined, true);
    }
    const now = isSafeTime(options.now) ? options.now : this.now();
    const pending = this._pendingIntents();
    if (pending.length > 0) {
      return { purged: 0, retained: this.ledger.records.length, blockedReason: 'pending_intents', pendingIntents: pending.length };
    }
    const activeRefs = Array.isArray(options.activeRefs) ? options.activeRefs : [];
    if (activeRefs.length > 0) {
      return { purged: 0, retained: this.ledger.records.length, blockedReason: 'active_refs' };
    }
    if (options.windowsClosed !== true) {
      return { purged: 0, retained: this.ledger.records.length, blockedReason: 'replay_windows_open' };
    }
    const cutoff = now - this.retentionMs;
    const purgeTombstones = new Set();
    for (const entry of this._committed()) {
      const deletedAt = entry.deletedAt;
      if (deletedAt > cutoff) continue;
      purgeTombstones.add(entry.tombstoneId);
    }
    if (purgeTombstones.size === 0) {
      return { purged: 0, retained: this.ledger.records.length, blockedReason: 'retention_floor' };
    }
    const kept = [];
    let purged = 0;
    for (const record of this.ledger.records) {
      if (record.recordType === 'deletion' && record.event === 'committed' && purgeTombstones.has(record.tombstoneId)) {
        purged += 1;
        continue;
      }
      if (record.recordType === 'deletion' && record.event === 'aborted' && record.abortedAt <= cutoff) {
        purged += 1;
        continue;
      }
      if (record.recordType === 'deletion' && record.event === 'delete_intent') {
        // Keep resolved intent audit records until retention too.
        if (record.requestedAt > cutoff) kept.push(record);
        else {
          purged += 1;
        }
        continue;
      }
      if (record.recordType === 'meta') continue;
      kept.push(record);
    }
    const nextMeta = {
      ...this._meta(),
      lastPurgeAt: now,
      purgedTotal: (this.ledger.meta?.purgedTotal ?? 0) + purged,
    };
    // Renumber retained events to keep the strict +1 seq invariant after purge.
    const renumbered = kept
      .map((record, index) => ({ ...record, seq: index + 1 }))
      .map((record) => ({ ...record }));
    await this.ledger.rewrite({ records: renumbered, meta: nextMeta });
    this.lastPurgeAt = now;
    this.purgedTotal = nextMeta.purgedTotal;
    return { purged, retained: this.ledger.records.length, blockedReason: null, lastPurgeAt: now };
  }
}

export { DurableLedgerError, ledgerCanonicalJson, ledgerSha256Hex };
