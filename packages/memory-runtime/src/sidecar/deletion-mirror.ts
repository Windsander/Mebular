// Local read-only deletion ledger mirror for sidecar staging/outbox filtering.
//
// Reads `<dataDir>/deletion-ledger.jsonl` without opening the capability graph;
// corrupt/unreadable files fail closed (available=false) so callers can refuse
// to stage/replay content when deletion evidence cannot be verified.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJsonV1 } from './hmac-canonical.js';

export interface DeletionMirrorEntry {
  state: 'committed' | 'pending_intent';
  recordId: string | null;
  detailId: string | null;
  clientItemId: string | null;
  contentHash: string | null;
  batchIds: string[];
  requestIds: string[];
  sourceChunkIds: string[];
  domain: string | null;
  threadId: string | null;
  scope: string | null;
  deletedAt: number | null;
}

export interface DeletionMirrorLoad {
  available: boolean;
  reason: string | null;
  entries: DeletionMirrorEntry[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === 'string' && entry.length > 0 && !out.includes(entry)) out.push(entry);
  }
  return out;
}

function viewRecord(
  record: Record<string, unknown>,
  state: 'committed' | 'pending_intent',
): DeletionMirrorEntry {
  return {
    state,
    recordId: typeof record.recordId === 'string' ? record.recordId : null,
    detailId: typeof record.detailId === 'string' ? record.detailId : null,
    clientItemId: typeof record.clientItemId === 'string' ? record.clientItemId : null,
    contentHash: typeof record.contentHash === 'string' ? record.contentHash : null,
    batchIds: strings(record.batchIds),
    requestIds: strings(record.requestIds),
    sourceChunkIds: strings(record.sourceChunkIds),
    domain: typeof record.domain === 'string' ? record.domain : null,
    threadId: typeof record.threadId === 'string' ? record.threadId : null,
    scope: typeof record.scope === 'string' ? record.scope : null,
    deletedAt: typeof record.deletedAt === 'number'
      ? record.deletedAt
      : (typeof record.requestedAt === 'number' ? record.requestedAt : null),
  };
}

const DELETION_LEDGER_VERSION = 1;
const DELETION_LEDGER_GENESIS_HASH = '0'.repeat(64);
const DELETION_HASH_RE = /^[0-9a-f]{64}$/u;
const DELETION_MAX_LINE_BYTES = 64 * 1024;
const DELETION_SCOPES = new Set(['record', 'detail', 'domain', 'thread']);
const DELETION_REASONS = new Set([
  'record_deleted', 'detail_deleted', 'delete', 'user_requested', 'checkpoint_deleted',
  'quota_evicted', 'retention_expired', 'remote_delete', 'thread_delete', 'domain_delete',
  'graph_tombstone_rebuild', 'deletion_recovery',
]);
const DELETION_ABORT_REASONS = new Set([
  'aborted', 'zero_changes', 'graph_commit_failed', 'detail_delete_failed', 'no_detail_deleted',
  'partial_detail_delete', 'commit_precheck_failed', 'idempotency_conflict',
  'idempotency_state_unknown', 'recovery_rejected', 'recovery_unauthorized_targets',
]);

function isSafeTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validateDeletionRecord(record: Record<string, unknown>): string | null {
  if (record.ledgerVersion !== DELETION_LEDGER_VERSION) return 'deletion_ledger_invalid_version';
  if (record.recordType === 'meta') {
    if (!isSafeTime(record.createdAt)) return 'deletion_ledger_invalid_meta';
    if (record.schema !== undefined && record.schema !== 1) return 'deletion_ledger_invalid_meta';
    return null;
  }
  if (record.recordType !== 'deletion') return 'deletion_ledger_invalid_record';
  if (!['delete_intent', 'committed', 'aborted'].includes(String(record.event))) return 'deletion_ledger_invalid_event';
  if (typeof record.operationId !== 'string' || record.operationId.length === 0) return 'deletion_ledger_invalid_record';
  if (record.event === 'delete_intent') {
    if (!isSafeTime(record.requestedAt)) return 'deletion_ledger_invalid_intent';
    if (!DELETION_SCOPES.has(String(record.scope))) return 'deletion_ledger_invalid_intent';
    if (typeof record.domain !== 'string' || record.domain.length === 0) return 'deletion_ledger_invalid_intent';
    if (!Array.isArray(record.targets)) return 'deletion_ledger_invalid_intent';
    for (const target of record.targets) {
      if (!isObject(target) || typeof target.targetId !== 'string' || target.targetId.length === 0) {
        return 'deletion_ledger_invalid_intent';
      }
      if (target.targetType !== 'record' && target.targetType !== 'detail') return 'deletion_ledger_invalid_intent';
      if (target.tombstoneId !== undefined
        && (typeof target.tombstoneId !== 'string' || target.tombstoneId.length === 0)) {
        return 'deletion_ledger_invalid_intent';
      }
    }
    if (record.deletionEpoch !== undefined
      && (!Number.isSafeInteger(record.deletionEpoch) || (record.deletionEpoch as number) < 0)) {
      return 'deletion_ledger_invalid_intent';
    }
    if (record.reason !== undefined && !DELETION_REASONS.has(String(record.reason))) return 'deletion_ledger_invalid_intent';
    return null;
  }
  if (record.event === 'aborted') {
    if (!isSafeTime(record.abortedAt)) return 'deletion_ledger_invalid_record';
    if (record.reason !== undefined && !DELETION_ABORT_REASONS.has(String(record.reason))) return 'deletion_ledger_invalid_record';
    return null;
  }
  if (typeof record.tombstoneId !== 'string' || record.tombstoneId.length === 0) return 'deletion_ledger_invalid_tombstone';
  if (!DELETION_SCOPES.has(String(record.scope))) return 'deletion_ledger_invalid_tombstone';
  if (typeof record.domain !== 'string' || record.domain.length === 0) return 'deletion_ledger_invalid_tombstone';
  if (!isSafeTime(record.deletedAt)) return 'deletion_ledger_invalid_tombstone';
  if (record.expiresAt !== undefined && record.expiresAt !== null && !isSafeTime(record.expiresAt)) {
    return 'deletion_ledger_invalid_tombstone';
  }
  if (record.deletionEpoch !== undefined
    && (!Number.isSafeInteger(record.deletionEpoch) || (record.deletionEpoch as number) < 0)) {
    return 'deletion_ledger_invalid_tombstone';
  }
  if (record.sourceChunkIds !== undefined && !Array.isArray(record.sourceChunkIds)) return 'deletion_ledger_invalid_tombstone';
  if (record.batchIds !== undefined && !Array.isArray(record.batchIds)) return 'deletion_ledger_invalid_tombstone';
  if (record.requestIds !== undefined && !Array.isArray(record.requestIds)) return 'deletion_ledger_invalid_tombstone';
  if (record.reason !== undefined && !DELETION_REASONS.has(String(record.reason))) return 'deletion_ledger_invalid_tombstone';
  if (record.targetType !== undefined && record.targetType !== 'record' && record.targetType !== 'detail') {
    return 'deletion_ledger_invalid_tombstone';
  }
  return null;
}

function parseDeletionLedgerText(text: string): { ok: true; records: Record<string, unknown>[] } | { ok: false; reason: string } {
  if (text.length === 0) return { ok: true, records: [] };
  if (!text.endsWith('\n')) return { ok: false, reason: 'deletion_ledger_torn' };
  const lines = text.slice(0, -1).split('\n');
  const records: Record<string, unknown>[] = [];
  let previousSeq = -1;
  let previousHash = DELETION_LEDGER_GENESIS_HASH;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line || Buffer.byteLength(line, 'utf8') > DELETION_MAX_LINE_BYTES) {
      return { ok: false, reason: 'deletion_ledger_invalid_record' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { ok: false, reason: 'deletion_ledger_invalid_json' };
    }
    if (!isObject(parsed)) return { ok: false, reason: 'deletion_ledger_invalid_record' };
    const { checksum, ...rest } = parsed;
    if (typeof checksum !== 'string' || !DELETION_HASH_RE.test(checksum)) {
      return { ok: false, reason: 'deletion_ledger_checksum_missing' };
    }
    let expected: string;
    try {
      expected = createHash('sha256').update(canonicalJsonV1(rest), 'utf8').digest('hex');
    } catch {
      return { ok: false, reason: 'deletion_ledger_invalid_record' };
    }
    if (expected !== checksum) return { ok: false, reason: 'deletion_ledger_checksum_mismatch' };
    if (typeof parsed.seq !== 'number' || !Number.isSafeInteger(parsed.seq) || parsed.seq < 0) {
      return { ok: false, reason: 'deletion_ledger_invalid_seq' };
    }
    if (typeof parsed.prevHash !== 'string' || !DELETION_HASH_RE.test(parsed.prevHash)) {
      return { ok: false, reason: 'deletion_ledger_invalid_prev_hash' };
    }
    const invalid = validateDeletionRecord(parsed);
    if (invalid) return { ok: false, reason: invalid };
    if (index === 0 && parsed.recordType === 'meta') {
      if (parsed.seq !== 0 || parsed.prevHash !== DELETION_LEDGER_GENESIS_HASH) {
        return { ok: false, reason: 'deletion_ledger_chain_mismatch' };
      }
      previousSeq = 0;
      previousHash = checksum;
      continue;
    }
    if (parsed.recordType === 'meta') return { ok: false, reason: 'deletion_ledger_invalid_meta' };
    if (parsed.seq !== previousSeq + 1) return { ok: false, reason: 'deletion_ledger_chain_mismatch' };
    if (parsed.prevHash !== previousHash) return { ok: false, reason: 'deletion_ledger_chain_mismatch' };
    previousSeq = parsed.seq;
    previousHash = checksum;
    records.push(parsed);
  }
  return { ok: true, records };
}

export class LocalDeletionMirror {
  readonly path: string;

  constructor(dataDir: string) {
    this.path = join(dataDir, 'deletion-ledger.jsonl');
  }

  load(): DeletionMirrorLoad {
    let text: string;
    try {
      text = readFileSync(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { available: true, reason: null, entries: [] };
      }
      return { available: false, reason: 'deletion_ledger_unreadable', entries: [] };
    }
    const parsedLedger = parseDeletionLedgerText(text);
    if (!parsedLedger.ok) return { available: false, reason: parsedLedger.reason, entries: [] };
    const entries: DeletionMirrorEntry[] = [];
    const committedTargets = new Set<string>();
    const abortedOps = new Set<string>();
    const intentRecords: Array<Record<string, unknown>> = [];
    for (const parsed of parsedLedger.records) {
      if (parsed.recordType !== 'deletion') return { available: false, reason: 'deletion_ledger_invalid_record', entries: [] };
      if (parsed.event === 'aborted') {
        if (typeof parsed.operationId === 'string') abortedOps.add(parsed.operationId);
        continue;
      }
      if (parsed.event === 'committed') {
        const entry = viewRecord(parsed, 'committed');
        entries.push(entry);
        if (entry.recordId) committedTargets.add(`record:${entry.recordId}`);
        if (entry.detailId) committedTargets.add(`detail:${entry.detailId}`);
        const targets = Array.isArray(parsed.targets) ? parsed.targets : [];
        for (const target of targets) {
          if (isObject(target) && typeof target.targetId === 'string') {
            committedTargets.add(`${target.targetType === 'detail' ? 'detail' : 'record'}:${target.targetId}`);
          }
        }
        continue;
      }
      if (parsed.event === 'delete_intent') {
        intentRecords.push(parsed);
        continue;
      }
      return { available: false, reason: 'deletion_ledger_invalid_event', entries: [] };
    }
    for (const intent of intentRecords) {
      if (typeof intent.operationId === 'string' && abortedOps.has(intent.operationId)) continue;
      const targets = Array.isArray(intent.targets) ? intent.targets : [];
      const missing = targets.filter((target) => {
        if (!isObject(target) || typeof target.targetId !== 'string') return false;
        const kind = target.targetType === 'detail' ? 'detail' : 'record';
        return !committedTargets.has(`${kind}:${target.targetId}`);
      });
      if (targets.length > 0 && missing.length === 0) continue;
      const base = viewRecord(intent, 'pending_intent');
      if (targets.length === 0) {
        entries.push(base);
        continue;
      }
      for (const target of (missing.length > 0 ? missing : targets)) {
        if (!isObject(target) || typeof target.targetId !== 'string') continue;
        const targetType = target.targetType === 'detail' ? 'detail' : 'record';
        entries.push({
          ...base,
          recordId: targetType === 'record' ? target.targetId : base.recordId,
          detailId: targetType === 'detail' ? target.targetId : base.detailId,
        });
      }
    }
    return { available: true, reason: null, entries };
  }
}

export interface DeletionOrigin {
  recordId?: string | null;
  detailId?: string | null;
  clientItemId?: string | null;
  contentHash?: string | null;
  requestIds?: readonly string[];
  batchIds?: readonly string[];
  sourceChunkIds?: readonly string[];
  domain?: string | null;
  threadId?: string | null;
  createdAt?: number | null;
}

export function deletionEntryMatches(entry: DeletionMirrorEntry, origin: DeletionOrigin): boolean {
  const requestIds = new Set(origin.requestIds ?? []);
  const batchIds = new Set(origin.batchIds ?? []);
  const sourceChunkIds = new Set(origin.sourceChunkIds ?? []);
  const originClient = typeof origin.clientItemId === 'string' && origin.clientItemId.length > 0
    ? origin.clientItemId
    : null;
  const originRequests = [...requestIds];
  const overlapClient = Boolean(originClient && entry.clientItemId && originClient === entry.clientItemId);
  const overlapRequest = entry.requestIds.some((value) => requestIds.has(value));
  const overlapBatch = entry.batchIds.some((value) => batchIds.has(value));
  const overlapSource = entry.sourceChunkIds.some((value) => sourceChunkIds.has(value));
  const overlapTarget = Boolean(
    (origin.recordId && entry.recordId === origin.recordId)
    || (origin.detailId && entry.detailId === origin.detailId)
  );
  const freshExplicit = Boolean(originClient && originRequests.length > 0
    && !overlapClient && !overlapRequest && !overlapTarget);
  if (entry.scope === 'domain' || entry.scope === 'thread') {
    if (entry.scope === 'domain' && origin.domain && entry.domain && entry.domain !== origin.domain) return false;
    if (entry.scope === 'thread') {
      if (entry.domain && origin.domain && entry.domain !== origin.domain) return false;
      if (entry.threadId && entry.threadId !== origin.threadId) return false;
    }
    const createdAt = typeof origin.createdAt === 'number' && Number.isSafeInteger(origin.createdAt)
      ? origin.createdAt
      : null;
    if (entry.deletedAt !== null && createdAt !== null) {
      if (createdAt < entry.deletedAt || (createdAt === entry.deletedAt && !freshExplicit)) return true;
    }
  }
  if (freshExplicit) return false;
  const primary = overlapClient || overlapRequest || overlapBatch || overlapSource || overlapTarget;
  if (primary) {
    if (entry.contentHash && origin.contentHash && entry.contentHash !== origin.contentHash) return false;
    return true;
  }
  // contentHash alone is never a primary match.
  return false;
}

export function findDeletionMatch(
  entries: readonly DeletionMirrorEntry[],
  origin: DeletionOrigin,
): DeletionMirrorEntry | null {
  for (const entry of entries) {
    if (deletionEntryMatches(entry, origin)) return entry;
  }
  return null;
}
