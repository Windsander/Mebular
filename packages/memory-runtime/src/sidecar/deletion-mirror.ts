// Local read-only deletion ledger mirror for sidecar staging/outbox filtering.
//
// Reads `<dataDir>/deletion-ledger.jsonl` without opening the capability graph;
// corrupt/unreadable/canonical-chain-invalid files fail closed (available=false).
// Matching mirrors frozen deletion-origin-v1 semantics (typed hashes, scope
// createdAt fail-closed, detail/record isolation, single/plural origin aliases).

import { hash as cryptoHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJsonV1 } from './hmac-canonical.js';

export type DeletionHashKind = 'chunk_text' | 'detail_text' | 'record_semantic';

export interface DeletionMirrorEntry {
  state: 'committed' | 'pending_intent';
  targetType: 'record' | 'detail';
  recordId: string | null;
  detailId: string | null;
  recordIds: string[];
  clientItemId: string | null;
  contentHash: string | null;
  hashKind: DeletionHashKind | null;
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

export interface DeletionOrigin {
  recordId?: string | null;
  detailId?: string | null;
  recordIds?: readonly string[] | null;
  clientItemId?: string | null;
  contentHash?: string | null;
  hashKind?: DeletionHashKind | null;
  requestIds?: readonly string[] | null;
  requestId?: string | null;
  batchIds?: readonly string[] | null;
  batchId?: string | null;
  sourceChunkIds?: readonly string[] | null;
  sourceChunkId?: string | null;
  domain?: string | null;
  threadId?: string | null;
  createdAt?: number | null;
  b1?: boolean;
  isB1?: boolean;
  extraction?: boolean;
  rebatch?: boolean;
  sourceKind?: string;
  explicit?: boolean;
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
const HASH_KINDS = new Set<DeletionHashKind>(['chunk_text', 'detail_text', 'record_semantic']);

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSafeTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function safeString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

const EMPTY_STRINGS: string[] = [];

function strings(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) return EMPTY_STRINGS;
  let clean = true;
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (typeof entry !== 'string' || entry.length === 0) {
      clean = false;
      break;
    }
  }
  if (clean) return value as string[];
  let out: string[] | null = null;
  for (const entry of value) {
    if (typeof entry === 'string' && entry.length > 0 && !(out ?? EMPTY_STRINGS).includes(entry)) {
      if (out === null) out = [];
      out.push(entry);
    }
  }
  return out ?? EMPTY_STRINGS;
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  let out: string[] | null = null;
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0 && !(out ?? EMPTY_STRINGS).includes(value)) {
      if (out === null) out = [];
      out.push(value);
    }
  }
  return out ?? EMPTY_STRINGS;
}

function inferTargetType(record: Record<string, unknown>): 'record' | 'detail' {
  if (record.targetType === 'detail') return 'detail';
  if (record.targetType === 'record') return 'record';
  if (record.scope === 'detail') return 'detail';
  if (record.scope === 'domain' || record.scope === 'thread') return 'record';
  if (safeString(record.detailId) && !safeString(record.recordId)) return 'detail';
  return 'record';
}

function inferEntryHashKind(record: Record<string, unknown>): DeletionHashKind | null {
  if (typeof record.hashKind === 'string' && HASH_KINDS.has(record.hashKind as DeletionHashKind)) {
    return record.hashKind as DeletionHashKind;
  }
  if (record.scope === 'domain' || record.scope === 'thread') return null;
  if (inferTargetType(record) === 'detail') return 'detail_text';
  if (record.scope === 'record' || record.targetType === 'record' || safeString(record.recordId)) return 'record_semantic';
  return null;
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
  if (record.hashKind !== undefined && (typeof record.hashKind !== 'string' || !HASH_KINDS.has(record.hashKind as DeletionHashKind))) {
    return 'deletion_ledger_invalid_record';
  }
  if (record.recordIds !== undefined && !Array.isArray(record.recordIds)) return 'deletion_ledger_invalid_record';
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
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line || Buffer.byteLength(line, 'utf8') > DELETION_MAX_LINE_BYTES) {
      return { ok: false, reason: 'deletion_ledger_invalid_record' };
    }
  }
  let batched: unknown[] | null = null;
  if (lines.length >= 128) {
    batched = [];
    const chunkSize = 500;
    try {
      for (let start = 0; start < lines.length; start += chunkSize) {
        const end = Math.min(start + chunkSize, lines.length);
        let block = '';
        for (let index = start; index < end; index += 1) {
          if (index > start) block += ',';
          block += lines[index]!;
        }
        const chunk = JSON.parse(`[${block}]`) as unknown[];
        for (let index = 0; index < chunk.length; index += 1) batched.push(chunk[index]);
      }
    } catch {
      batched = null;
    }
  }
  const records: Record<string, unknown>[] = [];
  let previousSeq = -1;
  let previousHash = DELETION_LEDGER_GENESIS_HASH;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    let parsed: unknown;
    if (batched) {
      parsed = batched[index];
    } else {
      try {
        parsed = JSON.parse(line);
      } catch {
        return { ok: false, reason: 'deletion_ledger_invalid_json' };
      }
    }
    if (!isObject(parsed)) return { ok: false, reason: 'deletion_ledger_invalid_record' };
    const checksum = parsed.checksum;
    if (typeof checksum !== 'string' || !DELETION_HASH_RE.test(checksum)) {
      return { ok: false, reason: 'deletion_ledger_checksum_missing' };
    }
    let expected: string;
    let canonicalLine: string;
    try {
      canonicalLine = canonicalJsonV1(parsed);
      const checksumToken = `"checksum":"${checksum}"`;
      const tokenStart = canonicalLine.indexOf(checksumToken);
      if (tokenStart < 0) return { ok: false, reason: 'deletion_ledger_non_canonical' };
      if (line !== canonicalLine) return { ok: false, reason: 'deletion_ledger_non_canonical' };
      const before = tokenStart > 0 ? canonicalLine[tokenStart - 1] : '';
      const afterIndex = tokenStart + checksumToken.length;
      const after = afterIndex < canonicalLine.length ? canonicalLine[afterIndex] : '';
      let canonicalRest: string;
      if (before === ',') canonicalRest = canonicalLine.slice(0, tokenStart - 1) + canonicalLine.slice(afterIndex);
      else if (after === ',') canonicalRest = canonicalLine.slice(0, tokenStart) + canonicalLine.slice(afterIndex + 1);
      else return { ok: false, reason: 'deletion_ledger_non_canonical' };
      expected = cryptoHash('sha256', canonicalRest, 'hex');
    } catch {
      return { ok: false, reason: 'deletion_ledger_non_canonical' };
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

function viewRecord(
  record: Record<string, unknown>,
  state: 'committed' | 'pending_intent',
): DeletionMirrorEntry {
  const targetType = inferTargetType(record);
  const batchIds = strings(record.batchIds);
  const batchId = safeString(record.batchId);
  const requestIds = strings(record.requestIds);
  const requestId = safeString(record.requestId);
  const sourceChunkIds = strings(record.sourceChunkIds);
  const sourceChunkId = safeString(record.sourceChunkId);
  const contentHash = safeString(record.contentHash);
  return {
    state,
    targetType,
    recordId: targetType === 'detail' ? null : safeString(record.recordId),
    detailId: targetType === 'detail' ? safeString(record.detailId) : null,
    recordIds: strings(record.recordIds),
    clientItemId: safeString(record.clientItemId),
    contentHash,
    hashKind: contentHash ? inferEntryHashKind(record) : null,
    batchIds: batchId ? uniqueStrings([...batchIds, batchId]) : batchIds,
    requestIds: requestId ? uniqueStrings([...requestIds, requestId]) : requestIds,
    sourceChunkIds: sourceChunkId ? uniqueStrings([...sourceChunkIds, sourceChunkId]) : sourceChunkIds,
    domain: safeString(record.domain),
    threadId: safeString(record.threadId),
    scope: safeString(record.scope),
    deletedAt: isSafeTime(record.deletedAt)
      ? record.deletedAt
      : (isSafeTime(record.requestedAt) ? record.requestedAt : null),
  };
}

export type DeletionMirrorIndexBucket = DeletionMirrorEntry | DeletionMirrorEntry[];
export interface DeletionMirrorIndex {
  entries: readonly DeletionMirrorEntry[];
  byRecordId: Map<string, DeletionMirrorIndexBucket>;
  byDetailId: Map<string, DeletionMirrorIndexBucket>;
  byClientItemId: Map<string, DeletionMirrorIndexBucket>;
  byRequestId: Map<string, DeletionMirrorIndexBucket>;
  byBatchId: Map<string, DeletionMirrorIndexBucket>;
  bySourceChunkId: Map<string, DeletionMirrorIndexBucket>;
  byDomain: Map<string, DeletionMirrorIndexBucket>;
  byThreadId: Map<string, DeletionMirrorIndexBucket>;
}

function indexPush(
  map: Map<string, DeletionMirrorIndexBucket>,
  key: string | null | undefined,
  entry: DeletionMirrorEntry,
): void {
  if (typeof key !== 'string' || key.length === 0) return;
  const existing = map.get(key);
  if (existing === undefined) map.set(key, entry);
  else if (Array.isArray(existing)) existing.push(entry);
  else map.set(key, [existing, entry]);
}

function createIndex(entries: readonly DeletionMirrorEntry[]): DeletionMirrorIndex {
  return {
    entries,
    byRecordId: new Map(),
    byDetailId: new Map(),
    byClientItemId: new Map(),
    byRequestId: new Map(),
    byBatchId: new Map(),
    bySourceChunkId: new Map(),
    byDomain: new Map(),
    byThreadId: new Map(),
  };
}

function addEntryToIndex(index: DeletionMirrorIndex, entry: DeletionMirrorEntry): void {
  if (entry.targetType === 'detail') {
    indexPush(index.byDetailId, entry.detailId, entry);
  } else {
    indexPush(index.byRecordId, entry.recordId, entry);
    if (entry.scope !== 'domain' && entry.scope !== 'thread') {
      for (const id of entry.recordIds) indexPush(index.byRecordId, id, entry);
    }
  }
  indexPush(index.byClientItemId, entry.clientItemId, entry);
  for (const id of entry.requestIds) indexPush(index.byRequestId, id, entry);
  for (const id of entry.batchIds) indexPush(index.byBatchId, id, entry);
  for (const id of entry.sourceChunkIds) indexPush(index.bySourceChunkId, id, entry);
  if (entry.scope === 'domain') indexPush(index.byDomain, entry.domain, entry);
  if (entry.scope === 'thread') indexPush(index.byThreadId, entry.threadId, entry);
}

export function buildDeletionIndex(entries: readonly DeletionMirrorEntry[]): DeletionMirrorIndex {
  const index = createIndex(entries);
  for (const entry of entries) addEntryToIndex(index, entry);
  return index;
}

export class LocalDeletionMirror {
  readonly path: string;
  private cache: { key: string; load: DeletionMirrorLoad; index: DeletionMirrorIndex } | null = null;

  constructor(dataDir: string) {
    this.path = join(dataDir, 'deletion-ledger.jsonl');
  }

  private statKey(): string | null {
    try {
      const stat = statSync(this.path, { bigint: true });
      return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing';
      return null;
    }
  }

  private cached(key: string): { load: DeletionMirrorLoad; index: DeletionMirrorIndex } {
    if (this.cache && this.cache.key === key) return this.cache;
    let load: DeletionMirrorLoad;
    let index: DeletionMirrorIndex;
    if (key === 'missing') {
      load = { available: true, reason: null, entries: [] };
      index = createIndex(load.entries);
    } else {
      ({ load, index } = this.readLedger());
    }
    const entry = { key, load, index };
    this.cache = entry;
    return entry;
  }

  private readLedger(): { load: DeletionMirrorLoad; index: DeletionMirrorIndex } {
    let text: string;
    try {
      text = readFileSync(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        const load: DeletionMirrorLoad = { available: true, reason: null, entries: [] };
        return { load, index: createIndex(load.entries) };
      }
      const load: DeletionMirrorLoad = { available: false, reason: 'deletion_ledger_unreadable', entries: [] };
      return { load, index: createIndex(load.entries) };
    }
    const parsedLedger = parseDeletionLedgerText(text);
    if (!parsedLedger.ok) {
      const load: DeletionMirrorLoad = { available: false, reason: parsedLedger.reason, entries: [] };
      return { load, index: createIndex(load.entries) };
    }
    const entries: DeletionMirrorEntry[] = [];
    const indexRef = createIndex(entries);
    const committedTargets = new Set<string>();
    const abortedOps = new Set<string>();
    const intentRecords: Array<Record<string, unknown>> = [];
    for (const parsed of parsedLedger.records) {
      if (parsed.recordType !== 'deletion') {
        const load: DeletionMirrorLoad = { available: false, reason: 'deletion_ledger_invalid_record', entries: [] };
        return { load, index: createIndex(load.entries) };
      }
      if (parsed.event === 'aborted') {
        if (typeof parsed.operationId === 'string') abortedOps.add(parsed.operationId);
        continue;
      }
      if (parsed.event === 'committed') {
        const entry = viewRecord(parsed, 'committed');
        entries.push(entry);
        addEntryToIndex(indexRef, entry);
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
      const load: DeletionMirrorLoad = { available: false, reason: 'deletion_ledger_invalid_event', entries: [] };
      return { load, index: createIndex(load.entries) };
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
        addEntryToIndex(indexRef, base);
        continue;
      }
      for (const target of (missing.length > 0 ? missing : targets)) {
        if (!isObject(target) || typeof target.targetId !== 'string') continue;
        const targetType = target.targetType === 'detail' ? 'detail' : 'record';
        const pendingEntry: DeletionMirrorEntry = {
          ...base,
          targetType,
          recordId: targetType === 'record' ? target.targetId : null,
          detailId: targetType === 'detail' ? target.targetId : null,
        };
        entries.push(pendingEntry);
        addEntryToIndex(indexRef, pendingEntry);
      }
    }
    return { load: { available: true, reason: null, entries }, index: indexRef };
  }

  load(): DeletionMirrorLoad {
    const key = this.statKey();
    if (key === null) {
      return { available: false, reason: 'deletion_ledger_unreadable', entries: [] };
    }
    return this.cached(key).load;
  }

  loadWithIndex(): { load: DeletionMirrorLoad; index: DeletionMirrorIndex } {
    const key = this.statKey();
    if (key === null) {
      const load: DeletionMirrorLoad = { available: false, reason: 'deletion_ledger_unreadable', entries: [] };
      return { load, index: buildDeletionIndex([]) };
    }
    return this.cached(key);
  }
}

function normalizeOrigin(origin: DeletionOrigin = {}): {
  recordId: string | null;
  detailId: string | null;
  clientItemId: string | null;
  requestIds: string[];
  batchIds: string[];
  sourceChunkIds: string[];
  domain: string | null;
  threadId: string | null;
  createdAt: number | null;
  contentHash: string | null;
  hashKind: DeletionHashKind | null;
  b1: boolean;
  explicit: boolean;
} {
  const createdAt = isSafeTime(origin.createdAt) ? origin.createdAt : null;
  const hashKind = typeof origin.hashKind === 'string' && HASH_KINDS.has(origin.hashKind as DeletionHashKind)
    ? origin.hashKind as DeletionHashKind
    : null;
  return {
    recordId: safeString(origin.recordId),
    detailId: safeString(origin.detailId),
    clientItemId: safeString(origin.clientItemId),
    requestIds: uniqueStrings([...(origin.requestIds ?? []), origin.requestId]),
    batchIds: uniqueStrings([...(origin.batchIds ?? []), origin.batchId]),
    sourceChunkIds: uniqueStrings([...(origin.sourceChunkIds ?? []), origin.sourceChunkId]),
    domain: safeString(origin.domain),
    threadId: safeString(origin.threadId),
    createdAt,
    contentHash: safeString(origin.contentHash),
    hashKind,
    b1: origin.b1 === true || origin.isB1 === true || origin.extraction === true || origin.rebatch === true
      || origin.sourceKind === 'b1_extraction' || origin.sourceKind === 'rebatch',
    explicit: origin.explicit === false ? false : true,
  };
}

export function typedHashRelation(entry: DeletionMirrorEntry, origin: DeletionOrigin): string {
  const originHash = safeString(origin.contentHash);
  if (!entry.contentHash || !originHash) return 'absent';
  const originKind = typeof origin.hashKind === 'string' && HASH_KINDS.has(origin.hashKind)
    ? origin.hashKind : null;
  if (!entry.hashKind || !originKind || entry.hashKind !== originKind) return 'incomparable';
  return entry.contentHash === originHash ? 'equal' : 'mismatch';
}

type NormalizedOrigin = ReturnType<typeof normalizeOrigin>;

function entryMatchesNormalized(entry: DeletionMirrorEntry, origin: NormalizedOrigin): boolean {
  const targetMatch = entry.targetType === 'detail'
    ? Boolean(origin.detailId && entry.detailId === origin.detailId)
    : Boolean(origin.recordId && (entry.recordId === origin.recordId
      || ((entry.scope !== 'domain' && entry.scope !== 'thread') && entry.recordIds.includes(origin.recordId))));
  const clientMatch = Boolean(origin.clientItemId && entry.clientItemId && origin.clientItemId === entry.clientItemId);
  const requestMatch = origin.requestIds.some((value) => entry.requestIds.includes(value));
  const batchMatch = origin.batchIds.some((value) => entry.batchIds.includes(value));
  const sourceMatch = origin.sourceChunkIds.some((value) => entry.sourceChunkIds.includes(value));
  const primary = targetMatch || clientMatch || requestMatch || batchMatch || sourceMatch;
  if (primary) return true;

  const freshExplicit = Boolean(
    origin.explicit && !origin.b1 && origin.clientItemId
    && origin.requestIds.length > 0
    && !origin.recordId && !origin.detailId
    && !primary,
  );
  if (entry.scope === 'domain' || entry.scope === 'thread') {
    if (entry.scope === 'domain') {
      if (!origin.domain || origin.domain !== entry.domain) return false;
    } else {
      if (entry.domain && origin.domain !== entry.domain) return false;
      if (!entry.threadId || origin.threadId !== entry.threadId) return false;
    }
    if (entry.deletedAt === null) return true;
    if (origin.createdAt === null) return true;
    if (origin.createdAt < entry.deletedAt) return true;
    if (origin.createdAt === entry.deletedAt) return !freshExplicit;
    if (origin.explicit && !origin.b1) return false;
    const provenNew = origin.batchIds.length > 0
      && origin.requestIds.length > 0
      && origin.sourceChunkIds.length > 0;
    return !provenNew;
  }
  return false;
}

export function deletionEntryMatches(entry: DeletionMirrorEntry, rawOrigin: DeletionOrigin): boolean {
  return entryMatchesNormalized(entry, normalizeOrigin(rawOrigin));
}

export function findDeletionMatch(
  entries: readonly DeletionMirrorEntry[],
  origin: DeletionOrigin,
): DeletionMirrorEntry | null {
  const normalized = normalizeOrigin(origin);
  for (const entry of entries) {
    if (entryMatchesNormalized(entry, normalized)) return entry;
  }
  return null;
}

export function findDeletionMatchIndexed(
  index: DeletionMirrorIndex,
  origin: DeletionOrigin,
): DeletionMirrorEntry | null {
  const normalized = normalizeOrigin(origin);
  const candidates = new Set<DeletionMirrorEntry>();
  const addFrom = (map: Map<string, DeletionMirrorIndexBucket>, key: string | null): void => {
    if (!key) return;
    const bucket = map.get(key);
    if (bucket === undefined) return;
    if (Array.isArray(bucket)) {
      for (const entry of bucket) candidates.add(entry);
    } else {
      candidates.add(bucket);
    }
  };
  addFrom(index.byRecordId, normalized.recordId);
  addFrom(index.byDetailId, normalized.detailId);
  addFrom(index.byClientItemId, normalized.clientItemId);
  for (const id of normalized.requestIds) addFrom(index.byRequestId, id);
  for (const id of normalized.batchIds) addFrom(index.byBatchId, id);
  for (const id of normalized.sourceChunkIds) addFrom(index.bySourceChunkId, id);
  addFrom(index.byDomain, normalized.domain);
  addFrom(index.byThreadId, normalized.threadId);
  if (candidates.size === 0) return null;
  for (const entry of candidates) {
    if (entryMatchesNormalized(entry, normalized)) return entry;
  }
  return null;
}
