// Thin runtime wiring for CapabilityReceiptLedger (+ DeletionLedger in PR-3b
// slice 3) used by memory-capability.mjs so the router stays thin.

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  CAPABILITY_RECEIPT_LEDGER_RETENTION_MS,
  CapabilityReceiptLedger,
  DurableLedgerError,
  ReceiptLedgerError,
  validateReceiptLedgerRecord,
} from './capability-receipt-ledger.mjs';
import { DELETION_LEDGER_REASONS, DeletionLedger, DeletionLedgerError, normalizeDeletionOrigin } from './deletion-ledger.mjs';
import { LEDGER_GENESIS_HASH, canonicalJsonStrict, ledgerSha256Hex } from './ledger-jsonl.mjs';

const MAX_INTERNAL_COMMIT_OPS = 500;
const MAX_INTERNAL_COMMIT_BYTES = 1024 * 1024;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function earliestTrustedTime(...values) {
  let earliest;
  for (const value of values) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      && (earliest === undefined || value < earliest)) earliest = value;
  }
  return earliest;
}

function canonicalizeLedgerValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry) => canonicalizeLedgerValue(entry));
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = canonicalizeLedgerValue(value[key]);
  }
  return out;
}

function strictCanonicalJson(value) {
  return JSON.stringify(canonicalizeLedgerValue(value));
}

function detailContentHashOf(text) {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

function domainOfNode(node) {
  return typeof node?.namespace === 'string' && node.namespace.trim().length > 0
    ? node.namespace.trim()
    : 'default';
}

function collectNodeDeletionOrigin(node, targetTypeHint = null) {
  const metadata = isObject(node?.metadata) ? node.metadata : {};
  const provenance = isObject(metadata.provenance) ? metadata.provenance : {};
  const identity = isObject(metadata.idempotency) ? metadata.idempotency : {};
  const internalObject = isObject(metadata.internalObject) ? metadata.internalObject : {};
  const content = isObject(node?.content) ? node.content : {};
  const isDetail = targetTypeHint === 'detail' || node?.type === 'detail_record';
  const clientItemId = typeof metadata.clientItemId === 'string' && metadata.clientItemId.length > 0
    ? metadata.clientItemId
    : (typeof identity.clientItemId === 'string' && identity.clientItemId.length > 0 ? identity.clientItemId : undefined);
  const contentHash = typeof metadata.contentHash === 'string' && metadata.contentHash.length > 0
    ? metadata.contentHash
    : (typeof internalObject.contentHash === 'string' && internalObject.contentHash.length > 0
      ? internalObject.contentHash
      : (typeof content.contentHash === 'string' && content.contentHash.length > 0 ? content.contentHash : undefined));
  const batchIds = [];
  if (isObject(provenance.extraction) && typeof provenance.extraction.batchId === 'string' && provenance.extraction.batchId.length > 0) {
    batchIds.push(provenance.extraction.batchId);
  }
  if (typeof provenance.batchId === 'string' && provenance.batchId.length > 0) batchIds.push(provenance.batchId);
  if (typeof metadata.batchId === 'string' && metadata.batchId.length > 0) batchIds.push(metadata.batchId);
  if (typeof identity.batchId === 'string' && identity.batchId.length > 0) batchIds.push(identity.batchId);
  const requestIds = [];
  if (typeof identity.requestId === 'string' && identity.requestId.length > 0) requestIds.push(identity.requestId);
  if (typeof metadata.requestId === 'string' && metadata.requestId.length > 0) requestIds.push(metadata.requestId);
  const sourceChunkIds = [];
  if (typeof provenance.sourceChunkId === 'string' && provenance.sourceChunkId.length > 0) {
    sourceChunkIds.push(provenance.sourceChunkId);
  }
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
  const threadId = typeof content.threadId === 'string' && content.threadId.length > 0
    ? content.threadId
    : (typeof internalObject.threadId === 'string' && internalObject.threadId.length > 0
      ? internalObject.threadId
      : (typeof provenance.threadId === 'string' && provenance.threadId.length > 0 ? provenance.threadId : undefined));
  const recordIds = Array.isArray(content.recordIds)
    ? content.recordIds.filter((value) => typeof value === 'string' && value.length > 0)
    : [];
  const recordId = !isDetail && typeof node?.id === 'string' && node.id.length > 0 ? node.id : undefined;
  const detailId = isDetail && typeof node?.id === 'string' && node.id.length > 0 ? node.id : undefined;
  const hashKind = contentHash ? (isDetail ? 'detail_text' : 'record_semantic') : undefined;
  return {
    ...(node ? { domain: domainOfNode(node) } : {}),
    ...(recordId ? { recordId } : {}),
    ...(detailId ? { detailId } : {}),
    ...(isDetail && recordIds.length > 0 ? { recordIds: [...new Set(recordIds)] } : {}),
    ...(clientItemId ? { clientItemId } : {}),
    ...(contentHash ? { contentHash, ...(hashKind ? { hashKind } : {}) } : {}),
    ...(batchIds.length > 0 ? { batchIds: [...new Set(batchIds)] } : {}),
    ...(requestIds.length > 0 ? { requestIds: [...new Set(requestIds)] } : {}),
    ...(sourceChunkIds.length > 0 ? { sourceChunkIds: [...new Set(sourceChunkIds)].slice(0, 128) } : {}),
    ...(threadId ? { threadId } : {}),
  };
}

function collectItemOrigin(route, item, key, requestId, payload = null) {
  if (!isObject(item)) return null;
  const provenance = isObject(item.provenance) ? item.provenance : {};
  const batchIds = [];
  if (typeof item.batchId === 'string' && item.batchId.length > 0) batchIds.push(item.batchId);
  if (typeof payload?.batchId === 'string' && payload.batchId.length > 0) batchIds.push(payload.batchId);
  if (isObject(item.extraction) && typeof item.extraction.batchId === 'string') batchIds.push(item.extraction.batchId);
  if (typeof provenance.batchId === 'string' && provenance.batchId.length > 0) batchIds.push(provenance.batchId);
  if (isObject(provenance.extraction) && typeof provenance.extraction.batchId === 'string' && provenance.extraction.batchId.length > 0) {
    batchIds.push(provenance.extraction.batchId);
  }
  const sourceChunkIds = [];
  if (Array.isArray(item.sourceChunkIds)) {
    for (const value of item.sourceChunkIds) {
      if (typeof value === 'string' && value.length > 0) sourceChunkIds.push(value);
    }
  }
  if (Array.isArray(provenance.sourceChunkIds)) {
    for (const value of provenance.sourceChunkIds) {
      if (typeof value === 'string' && value.length > 0) sourceChunkIds.push(value);
    }
  }
  if (typeof provenance.sourceChunkId === 'string' && provenance.sourceChunkId.length > 0) {
    sourceChunkIds.push(provenance.sourceChunkId);
  }
  for (const field of ['evidence', 'spans', 'evidenceRefs']) {
    if (!Array.isArray(provenance[field])) continue;
    for (const entry of provenance[field]) {
      if (isObject(entry) && typeof entry.sourceChunkId === 'string' && entry.sourceChunkId.length > 0) {
        sourceChunkIds.push(entry.sourceChunkId);
      }
    }
  }
  const requestIds = [];
  for (const value of [
    key,
    requestId,
    typeof item.requestId === 'string' ? item.requestId : null,
    typeof provenance.requestId === 'string' ? provenance.requestId : null,
    typeof payload?.requestId === 'string' ? payload.requestId : null,
  ]) {
    if (typeof value === 'string' && value.length > 0 && !requestIds.includes(value)) requestIds.push(value);
  }
  const domain = typeof item.domain === 'string' && item.domain.length > 0
    ? item.domain
    : (typeof payload?.domain === 'string' && payload.domain.length > 0 ? payload.domain : undefined);
  const threadId = typeof item.threadId === 'string' && item.threadId.length > 0
    ? item.threadId
    : (typeof provenance.threadId === 'string' && provenance.threadId.length > 0
      ? provenance.threadId
      : (typeof payload?.threadId === 'string' && payload.threadId.length > 0 ? payload.threadId : undefined));
  const common = {
    requestIds,
    batchIds: [...new Set(batchIds)],
    sourceChunkIds: [...new Set(sourceChunkIds)],
    ...(domain ? { domain } : {}),
    ...(threadId ? { threadId } : {}),
  };
  if (route === 'detail:write') {
    const recordIds = Array.isArray(item.recordIds)
      ? item.recordIds.filter((value) => typeof value === 'string' && value.length > 0)
      : [];
    const hasClientItemId = typeof item.clientItemId === 'string' && item.clientItemId.length > 0;
    const contentHash = typeof item.text === 'string' ? detailContentHashOf(item.text) : undefined;
    return {
      ...common,
      ...(hasClientItemId ? { clientItemId: item.clientItemId } : {}),
      ...(contentHash ? { contentHash, hashKind: 'detail_text' } : {}),
      recordIds,
    };
  }
  const hasClientItemId = typeof item.clientItemId === 'string' && item.clientItemId.length > 0;
  return {
    ...common,
    ...(hasClientItemId ? { clientItemId: item.clientItemId } : {}),
  };
}

function intentActor(intent) {
  if (isObject(intent?.actor) && typeof intent.actor.type === 'string') {
    const type = intent.actor.type;
    if (type === 'agent') {
      return typeof intent.actor.agentId === 'string' && intent.actor.agentId.length > 0
        ? { type: 'agent', agentId: intent.actor.agentId }
        : null;
    }
    if (type === 'user' || type === 'system') return { type };
    return null;
  }
  const label = typeof intent?.origin?.actorId === 'string' && intent.origin.actorId.length > 0
    ? intent.origin.actorId
    : (typeof intent?.deletedBy === 'string' ? intent.deletedBy : '');
  if (label === 'user' || label === 'system') return { type: label };
  if (label.startsWith('agent:')) return { type: 'agent', agentId: label.slice('agent:'.length) };
  if (label.startsWith('agent:') === false && label.length > 0 && !label.includes(':') && intent?.scope === 'detail') {
    return { type: 'agent', agentId: label };
  }
  return null;
}

function canRecoverTarget(intent, target, node) {
  const actor = intentActor(intent);
  if (!actor) return false;
  if (actor.type === 'user' || actor.type === 'system') return true;
  if (actor.type !== 'agent') return false;
  if (domainOfNode(node) !== `agent:${actor.agentId}`) return false;
  const provenance = isObject(node?.metadata?.provenance) ? node.metadata.provenance : {};
  return provenance.writerId === actor.agentId;
}

function isConfirmedPreCommitError(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (!code) return false;
  return new Set([
    'DURABLE_BATCH_TOO_LARGE',
    'validation_failed',
    'progress_conflict',
    'progress_missing',
    'progress_expired',
    'progress_capacity_exceeded',
    'op_purge_filters_full',
    'STORAGE_META_FULL',
    'invalid_namespace',
    'STORAGE_WRITE_REENTRANT',
    'STORAGE_WRITE_PERMIT_REVOKED',
    'maintenance_fence_required',
  ]).has(code);
}

const LEDGER_HASH_RE = /^[0-9a-f]{64}$/u;
const LEDGER_MAX_LINE_BYTES = 64 * 1024;

function validateExtractionBatchLedgerRecord(record) {
  if (!isObject(record)) return 'ledger_invalid_record';
  if (record.recordType !== 'batch' || record.ledgerVersion !== 1) return 'ledger_invalid_record';
  if (typeof record.seq !== 'number' || !Number.isSafeInteger(record.seq) || record.seq <= 0) return 'ledger_invalid_seq';
  if (typeof record.prevHash !== 'string' || !LEDGER_HASH_RE.test(record.prevHash)) return 'ledger_invalid_prev_hash';
  if (typeof record.event !== 'string'
    || !['received', 'staging', 'ingesting', 'pending', 'outcome', 'terminal', 'aborted'].includes(record.event)) {
    return 'ledger_invalid_event';
  }
  if (typeof record.batchId !== 'string' || record.batchId.length === 0
    || typeof record.requestId !== 'string' || record.requestId.length === 0
    || (record.mode !== 'host' && record.mode !== 'fallback')
    || typeof record.at !== 'number' || !Number.isSafeInteger(record.at)) {
    return 'ledger_invalid_record';
  }
  if (record.event === 'terminal'
    && !['completed', 'terminal_failed', 'queued'].includes(record.terminalOutcome)) {
    return 'ledger_invalid_terminal';
  }
  if (record.event === 'pending' && typeof record.pendingExtractionId !== 'string') return 'ledger_invalid_record';
  return null;
}

function readTextFileOrMissing(path) {
  try {
    return { ok: true, text: readFileSync(path, 'utf8') };
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, text: null };
    return { ok: false, text: null };
  }
}

function parseCanonicalLedgerJsonl(path, { validateRecord, allowLeadingMeta = false, firstSeq = 0 } = {}) {
  const read = readTextFileOrMissing(path);
  if (!read.ok) return { ok: false, records: [] };
  if (read.text === null || read.text.length === 0) return { ok: true, records: [] };
  if (!read.text.endsWith('\n')) return { ok: false, records: [] };
  const lines = read.text.slice(0, -1).split('\n');
  const records = [];
  let previousSeq = firstSeq === 1 ? 0 : -1;
  let previousHash = LEDGER_GENESIS_HASH;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line || Buffer.byteLength(line, 'utf8') > LEDGER_MAX_LINE_BYTES) return { ok: false, records: [] };
    let parsed;
    try { parsed = JSON.parse(line); } catch { return { ok: false, records: [] }; }
    if (!isObject(parsed)) return { ok: false, records: [] };
    const checksum = parsed.checksum;
    if (typeof checksum !== 'string' || !LEDGER_HASH_RE.test(checksum)) return { ok: false, records: [] };
    let expected;
    delete parsed.checksum;
    try { expected = ledgerSha256Hex(canonicalJsonStrict(parsed)); } catch { return { ok: false, records: [] }; }
    parsed.checksum = checksum;
    if (expected !== checksum) return { ok: false, records: [] };
    if (typeof parsed.seq !== 'number' || !Number.isSafeInteger(parsed.seq) || parsed.seq < 0) return { ok: false, records: [] };
    if (typeof parsed.prevHash !== 'string' || !LEDGER_HASH_RE.test(parsed.prevHash)) return { ok: false, records: [] };
    const invalid = validateRecord(parsed);
    if (invalid) return { ok: false, records: [] };
    if (index === 0 && parsed.recordType === 'meta') {
      if (!allowLeadingMeta || parsed.seq !== 0 || parsed.prevHash !== LEDGER_GENESIS_HASH) return { ok: false, records: [] };
      previousSeq = 0;
      previousHash = checksum;
      continue;
    }
    if (parsed.recordType === 'meta') return { ok: false, records: [] };
    if (parsed.seq !== previousSeq + 1) return { ok: false, records: [] };
    if (parsed.prevHash !== previousHash) return { ok: false, records: [] };
    previousSeq = parsed.seq;
    previousHash = checksum;
    records.push(parsed);
  }
  return { ok: true, records };
}

function readStagingChunkRefs(path) {
  const read = readTextFileOrMissing(path);
  if (!read.ok) return { ok: false, entries: [] };
  if (read.text === null || read.text.length === 0) return { ok: true, entries: [] };
  if (!read.text.endsWith('\n')) return { ok: false, entries: [] };
  const entries = [];
  for (const line of read.text.slice(0, -1).split('\n')) {
    if (!line) return { ok: false, entries: [] };
    let parsed;
    try { parsed = JSON.parse(line); } catch { return { ok: false, entries: [] }; }
    if (!isObject(parsed)) return { ok: false, entries: [] };
    const chunk = isObject(parsed.chunk) ? parsed.chunk : parsed;
    if (!isObject(chunk)) return { ok: false, entries: [] };
    const hasRef = ['batchId', 'requestId', 'clientItemId', 'sourceChunkId', 'id'].some((field) => (
      typeof chunk[field] === 'string' && chunk[field].length > 0
    ));
    if (!hasRef) return { ok: false, entries: [] };
    entries.push({
      batchId: typeof chunk.batchId === 'string' ? chunk.batchId : null,
      requestId: typeof chunk.requestId === 'string' ? chunk.requestId : null,
      clientItemId: typeof chunk.clientItemId === 'string' ? chunk.clientItemId : null,
    });
  }
  return { ok: true, entries };
}

function collectOutboxRefs(outboxDir) {
  let entries;
  try {
    entries = readdirSync(outboxDir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, entries: [] };
    return { ok: false, entries: [] };
  }
  const refs = [];
  const walk = (value, depth) => {
    if (depth > 8 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry, depth + 1);
      return;
    }
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'requestId' && typeof entry === 'string' && entry.length > 0) refs.push({ kind: 'req', value: entry });
      else if (key === 'requestIds' && Array.isArray(entry)) {
        for (const item of entry) if (typeof item === 'string' && item.length > 0) refs.push({ kind: 'req', value: item });
      } else if (key === 'clientItemId' && typeof entry === 'string' && entry.length > 0) refs.push({ kind: 'ci', value: entry });
      else if (key === 'clientItemIds' && Array.isArray(entry)) {
        for (const item of entry) if (typeof item === 'string' && item.length > 0) refs.push({ kind: 'ci', value: item });
      } else if (key === 'batchId' && typeof entry === 'string' && entry.length > 0) refs.push({ kind: 'batch', value: entry });
      else if (key === 'batchIds' && Array.isArray(entry)) {
        for (const item of entry) if (typeof item === 'string' && item.length > 0) refs.push({ kind: 'batch', value: item });
      } else if (entry && typeof entry === 'object') walk(entry, depth + 1);
    }
  };
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(join(outboxDir, entry.name), 'utf8'));
    } catch {
      return { ok: false, entries: [] };
    }
    if (!isObject(parsed)) return { ok: false, entries: [] };
    walk(parsed, 0);
  }
  return { ok: true, entries: refs };
}

export async function resolveCapabilityRequestCreatedAt({
  key,
  tokenId,
  payload,
  requestAttestation,
  makeScopeHash,
  sha256Hex,
  canonicalJson,
  stripTimeFields,
  l1CacheGet,
  getL2,
  getStorage,
  ensureIndexesCurrent,
  lookupMarkers,
  getReceiptCreatedAt,
}) {
  if (key === null) return null;
  const scopeHash = await makeScopeHash(tokenId);
  const hashPayload = requestAttestation?.route === '/write'
    ? stripTimeFields(payload, '/write')
    : payload;
  const requestHash = sha256Hex(canonicalJson(hashPayload));
  const l1 = l1CacheGet(scopeHash, requestHash);
  if (l1 && Number.isFinite(l1.createdAt)) return l1.createdAt;
  const l2 = typeof getL2 === 'function' ? getL2() : null;
  if (l2) {
    try {
      const receipt = await l2.lookup(scopeHash);
      if (receipt && receipt.request_hash === requestHash && Number.isFinite(receipt.created_at)) {
        return receipt.created_at;
      }
    } catch {
      // Fall through to marker lookup; broken storage fails closed later.
    }
  }
  const storage = typeof getStorage === 'function' ? getStorage() : null;
  if (storage) {
    try {
      await ensureIndexesCurrent(storage);
      const markers = lookupMarkers(scopeHash);
      let earliest = null;
      for (const marker of markers) {
        if (marker?.requestHash !== requestHash) continue;
        const at = marker?.marker?.at;
        if (typeof at === 'number' && Number.isSafeInteger(at) && at >= 0
          && (earliest === null || at < earliest)) {
          earliest = at;
        }
      }
      if (earliest !== null) return earliest;
    } catch {
      // Keep requestStartedAt fallback; permission/limit checks still follow.
    }
  }
  if (typeof getReceiptCreatedAt === 'function') {
    try {
      const receiptAt = await getReceiptCreatedAt(key, requestHash);
      if (typeof receiptAt === 'number' && Number.isSafeInteger(receiptAt) && receiptAt >= 0) return receiptAt;
    } catch {
      // Fall through to requestStartedAt fallback.
    }
  }
  return null;
}

export function createCapabilityRefPredicate(dataDir, options = {}) {
  const batchLedgerPath = join(dataDir, 'extraction-batch-ledger.jsonl');
  const stagingPath = join(dataDir, 'staging', 'chunks.jsonl');
  const outboxDir = join(dataDir, 'outbox');
  const receiptLedgerPath = join(dataDir, 'capability-receipt-ledger.jsonl');
  const nowFn = typeof options?.now === 'function' ? options.now : () => Date.now();

  const buildSnapshot = () => {
    const sets = { req: new Set(), ci: new Set(), batch: new Set() };
    const add = (kind, value) => {
      if (typeof value === 'string' && value.length > 0) sets[kind].add(value);
    };
    // Active sidecar extraction batches (non-terminal, including pending/prewrite_rejected).
    const batchFile = parseCanonicalLedgerJsonl(batchLedgerPath, {
      validateRecord: validateExtractionBatchLedgerRecord,
      firstSeq: 1,
    });
    if (!batchFile.ok) return null;
    const batches = new Map();
    for (const record of batchFile.records) {
      let entry = batches.get(record.batchId);
      if (!entry) {
        entry = { terminal: false, batchId: record.batchId, req: new Set(), ci: new Set() };
        batches.set(record.batchId, entry);
      }
      if (record.event === 'terminal') entry.terminal = true;
      if (typeof record.requestId === 'string') entry.req.add(record.requestId);
      if (typeof record.clientItemId === 'string') entry.ci.add(record.clientItemId);
    }
    for (const entry of batches.values()) {
      if (entry.terminal) continue;
      add('batch', entry.batchId);
      for (const value of entry.req) add('req', value);
      for (const value of entry.ci) add('ci', value);
    }
    // Local staging chunks still awaiting settlement.
    const stagingFile = readStagingChunkRefs(stagingPath);
    if (!stagingFile.ok) return null;
    for (const entry of stagingFile.entries) {
      add('batch', entry.batchId);
      add('req', entry.requestId);
      add('ci', entry.clientItemId);
    }
    // Active outbox entries (dead/ subdir excluded).
    const outbox = collectOutboxRefs(outboxDir);
    if (!outbox.ok) return null;
    for (const ref of outbox.entries) add(ref.kind, ref.value);
    // Capability receipt ledger canonical chain (receipts + pins).
    const receiptFile = parseCanonicalLedgerJsonl(receiptLedgerPath, {
      validateRecord: validateReceiptLedgerRecord,
      allowLeadingMeta: true,
      firstSeq: 0,
    });
    if (!receiptFile.ok) return null;
    const now = nowFn();
    const receiptState = new Map();
    const pins = new Map();
    for (const record of receiptFile.records) {
      if (record.recordType === 'receipt') {
        if (record.event === 'committed') {
          receiptState.set(record.requestId, { state: 'committed', expiresAt: record.expiresAt ?? record.createdAt + CAPABILITY_RECEIPT_LEDGER_RETENTION_MS });
        } else if (record.event === 'seen' && receiptState.get(record.requestId)?.state !== 'committed') {
          receiptState.set(record.requestId, {
            state: 'seen',
            expiresAt: typeof record.expiresAt === 'number'
              ? record.expiresAt
              : record.createdAt + CAPABILITY_RECEIPT_LEDGER_RETENTION_MS,
          });
        }
        continue;
      }
      if (record.recordType === 'pin') {
        let pin = pins.get(record.pinId);
        if (!pin) {
          pin = { released: false, reclaimed: false, leaseExpiresAt: record.leaseExpiresAt, req: new Set(), ci: new Set(), batch: new Set() };
          pins.set(record.pinId, pin);
        }
        pin.leaseExpiresAt = Math.max(pin.leaseExpiresAt, record.leaseExpiresAt);
        for (const value of record.requestIds ?? []) pin.req.add(value);
        for (const value of record.clientItemIds ?? []) pin.ci.add(value);
        for (const value of record.batchIds ?? []) pin.batch.add(value);
        if (record.event === 'pin_release') pin.released = true;
        else if (record.event === 'pin_reclaim') pin.reclaimed = true;
      }
    }
    for (const [requestId, state] of receiptState) {
      // P1-1: only an in-flight, unexpired seen-without-committed receipt is a
      // real external capability reference. Expired orphan seen records must not
      // permanently protect themselves from compaction.
      if (state.state === 'seen' && state.expiresAt > now) add('req', requestId);
    }
    for (const pin of pins.values()) {
      if (pin.released || pin.reclaimed || !(pin.leaseExpiresAt > now)) continue;
      for (const value of pin.req) add('req', value);
      for (const value of pin.ci) add('ci', value);
      for (const value of pin.batch) add('batch', value);
    }
    return sets;
  };

  let cachedSnapshot = null;
  const getSnapshot = () => {
    if (cachedSnapshot !== null) return cachedSnapshot.snapshot;
    const snapshot = buildSnapshot();
    cachedSnapshot = { snapshot };
    queueMicrotask(() => {
      if (cachedSnapshot && cachedSnapshot.snapshot === snapshot) cachedSnapshot = null;
    });
    return snapshot;
  };

  return (view) => {
    const req = (Array.isArray(view?.requestIds) ? view.requestIds : []).filter((v) => typeof v === 'string' && v.length > 0);
    const ci = (Array.isArray(view?.clientItemIds) ? view.clientItemIds : []).filter((v) => typeof v === 'string' && v.length > 0);
    const batch = (Array.isArray(view?.batchIds) ? view.batchIds : []).filter((v) => typeof v === 'string' && v.length > 0);
    if (req.length === 0 && ci.length === 0 && batch.length === 0) return false;
    try {
      const snapshot = getSnapshot();
      if (!snapshot) return true;
      if (req.some((value) => snapshot.req.has(value))) return true;
      if (ci.some((value) => snapshot.ci.has(value))) return true;
      if (batch.some((value) => snapshot.batch.has(value))) return true;
      return false;
    } catch {
      return true;
    }
  };
}

function collectReceiptRefs(payload) {
  const clientItemIds = [];
  const batchIds = [];
  const push = (target, value) => {
    if (typeof value !== 'string' || value.length === 0 || value.length > 256) return;
    if (target.length >= 512 || target.includes(value)) return;
    target.push(value);
  };
  if (isObject(payload)) {
    push(batchIds, payload.batchId);
    if (isObject(payload.extraction)) push(batchIds, payload.extraction.batchId);
    push(clientItemIds, payload.clientItemId);
    if (isObject(payload.provenance)) {
      push(batchIds, payload.provenance.batchId);
      if (isObject(payload.provenance.extraction)) push(batchIds, payload.provenance.extraction.batchId);
    }
    if (Array.isArray(payload.items)) {
      for (const item of payload.items) {
        if (!isObject(item)) continue;
        push(clientItemIds, item.clientItemId);
        push(batchIds, item.batchId);
        if (isObject(item.extraction)) push(batchIds, item.extraction.batchId);
        if (isObject(item.provenance)) {
          push(batchIds, item.provenance.batchId);
          if (isObject(item.provenance.extraction)) push(batchIds, item.provenance.extraction.batchId);
        }
      }
    }
  }
  return { clientItemIds, batchIds };
}

function receiptActorLabel(payload) {
  const actor = isObject(payload) ? payload.actor : null;
  if (!isObject(actor)) return 'unknown';
  if (actor.type === 'agent' && typeof actor.agentId === 'string' && actor.agentId.length > 0) return `agent:${actor.agentId}`.slice(0, 160);
  if (actor.type === 'user') return 'user';
  if (actor.type === 'system') return 'system';
  return 'unknown';
}

export function createCapabilityReceiptRuntime({
  dataDir,
  now = () => Date.now(),
  makeError,
  getApp = () => null,
  getService = () => null,
}) {
  const capabilityRefPredicate = typeof dataDir === 'string' && dataDir.length > 0
    ? createCapabilityRefPredicate(dataDir, { now: () => now() })
    : null;
  const ledger = typeof dataDir === 'string' && dataDir.length > 0
    ? new CapabilityReceiptLedger({ dataDir, now: () => now(), ...(capabilityRefPredicate ? { capabilityRefPredicate } : {}) })
    : null;
  const enabled = ledger !== null;
  const deletionLedger = typeof dataDir === 'string' && dataDir.length > 0
    ? new DeletionLedger({ dataDir, now: () => now() })
    : null;
  const deletionEnabled = deletionLedger !== null;
  const fail503 = (message, details) => makeError(503, 'receipt_ledger_unavailable', message, details, true);
  const deletionFail503 = (message, code = 'deletion_ledger_unavailable', details) => makeError(503, code, message, details, true);

  function assertScope(record, required) {
    if (!record || !Array.isArray(record.scopes)) return;
    if (!record.scopes.includes(required)) {
      throw makeError(403, 'forbidden_scope', `能力令牌缺少 ${required} scope`, { required }, false);
    }
  }

  return {
    enabled,
    ledger,
    getLedger() { return ledger; },
    getReceiptCreatedAt(requestId, bodyHash) { return ledger?.requestCreatedAt?.(requestId, bodyHash) ?? null; },
    status() { return ledger?.status() ?? null; },
    compact(options = {}) { return ledger?.compact(options); },
    async init() {
      if (ledger) await ledger.init().catch(() => undefined);
      if (deletionLedger) await deletionLedger.init().catch(() => undefined);
    },
    getDeletionLedger() { return deletionLedger; },
    deletionLedgerStatus() { return deletionLedger?.status() ?? null; },
    compactDeletionLedger(options = {}) { return deletionLedger?.compact(options); },
    precheckCommitLimits({ eventSpecs = [], puts = [], tombstones = [], opRecord = null } = {}) {
      const ops = eventSpecs.length + puts.length + tombstones.length;
      if (ops > MAX_INTERNAL_COMMIT_OPS) {
        const error = new Error('durable batch 超过 500 ops / 1MiB 上限');
        error.code = 'DURABLE_BATCH_TOO_LARGE';
        error.details = { code: 'DURABLE_BATCH_TOO_LARGE', maxOps: MAX_INTERNAL_COMMIT_OPS, maxBytes: MAX_INTERNAL_COMMIT_BYTES, ops };
        throw error;
      }
      const bytes = Buffer.byteLength(strictCanonicalJson({
        eventSpecs,
        exactEvents: [],
        puts,
        edgePuts: [],
        deleteNodes: [],
        deleteEdges: [],
        tombstones,
        opRecord: opRecord ?? null,
        progress: null,
      }), 'utf8');
      if (bytes > MAX_INTERNAL_COMMIT_BYTES) {
        const error = new Error('durable batch 超过 500 ops / 1MiB 上限');
        error.code = 'DURABLE_BATCH_TOO_LARGE';
        error.details = { code: 'DURABLE_BATCH_TOO_LARGE', maxOps: MAX_INTERNAL_COMMIT_OPS, maxBytes: MAX_INTERNAL_COMMIT_BYTES, ops, bytes };
        throw error;
      }
    },
    isConfirmedPreCommitFailure(error) {
      return isConfirmedPreCommitError(error);
    },
    async rebuildDeletionLedgerFromGraph() {
      if (!deletionLedger) return { appended: 0 };
      if (!deletionLedger.initialized) await deletionLedger.init().catch(() => undefined);
      if (!deletionLedger.available) {
        if (deletionLedger.initialized) deletionLedger.markUnavailable(deletionLedger.unavailableReason ?? 'ledger_unavailable');
        return { appended: 0, unavailable: true };
      }
      const app = getApp();
      if (!app) return { appended: 0, deferred: true };
      const storage = app?.storage;
      if (!storage || typeof storage.listNodes !== 'function') {
        deletionLedger.markUnavailable('rebuild_storage_unavailable');
        return { appended: 0, failed: true };
      }
      try {
        const nodes = await storage.listNodes();
        if (!Array.isArray(nodes)) throw new Error('storage.listNodes did not return an array');
        const candidates = nodes.filter((node) => isObject(node)
          && typeof node.id === 'string'
          && typeof node.deletedAt === 'number'
          && !(isObject(node.metadata) && node.metadata.internal === true && node.type !== 'detail_record'));
        return await deletionLedger.rebuildFromGraph(candidates);
      } catch (error) {
        deletionLedger.markUnavailable(typeof error?.code === 'string' ? error.code : 'graph_rebuild_failed');
        return { appended: 0, failed: true };
      }
    },
    buildDeletionPlan({ payload, actor, nodes, recordIds = [], detailIds = [], domain, requestId = null } = {}) {
      if (!deletionLedger) return null;
      const nodeMap = nodes instanceof Map ? nodes : new Map();
      const targets = [];
      const targetMeta = new Map();
      for (const id of recordIds) {
        if (typeof id !== 'string' || id.length === 0) continue;
        targets.push({ targetType: 'record', targetId: id });
        targetMeta.set(`record:${id}`, collectNodeDeletionOrigin(nodeMap.get(id), 'record'));
      }
      for (const id of detailIds) {
        if (typeof id !== 'string' || id.length === 0) continue;
        if (targets.some((entry) => entry.targetId === id)) continue;
        targets.push({ targetType: 'detail', targetId: id });
        targetMeta.set(`detail:${id}`, collectNodeDeletionOrigin(nodeMap.get(id), 'detail'));
      }
      if (targets.length === 0) return null;
      const orderedMeta = targets.map((entry) => targetMeta.get(`${entry.targetType}:${entry.targetId}`) ?? {});
      const firstMeta = orderedMeta[0] ?? {};
      const scope = ['domain', 'thread'].includes(payload?.scope)
        ? payload.scope
        : (recordIds.length > 0 ? 'record' : 'detail');
      const domainValue = typeof domain === 'string' && domain.length > 0
        ? domain
        : (typeof payload?.domain === 'string' && payload.domain.length > 0 ? payload.domain : 'default');
      const threadId = typeof payload?.threadId === 'string' && payload.threadId.length > 0
        ? payload.threadId
        : firstMeta.threadId;
      const actorLabel = actor?.type === 'agent'
        ? `agent:${actor.agentId}`
        : actor?.type === 'user'
          ? 'user'
          : actor?.type === 'system' ? 'system' : 'unknown';
      const origin = {
        source: 'local',
        actorId: actorLabel,
        ...(typeof requestId === 'string' && requestId.length > 0 ? { idempotencyKey: requestId.slice(0, 256) } : {}),
      };
      const mergeField = (field, ...values) => {
        const out = [];
        for (const value of values) {
          if (Array.isArray(value)) {
            for (const item of value) if (typeof item === 'string' && item.length > 0 && !out.includes(item)) out.push(item);
          } else if (typeof value === 'string' && value.length > 0 && !out.includes(value)) {
            out.push(value);
          }
        }
        return out;
      };
      const batchIds = mergeField('batchIds', payload?.batchIds, ...orderedMeta.map((m) => m.batchIds));
      const sourceChunkIds = mergeField('sourceChunkIds', payload?.sourceChunkIds, ...orderedMeta.map((m) => m.sourceChunkIds));
      const requestIds = mergeField('requestIds', payload?.requestIds, requestId, ...orderedMeta.map((m) => m.requestIds));
      const clientItemId = typeof payload?.clientItemId === 'string' && payload.clientItemId.length > 0
        ? payload.clientItemId
        : orderedMeta.find((m) => typeof m.clientItemId === 'string')?.clientItemId;
      const contentHash = typeof payload?.contentHash === 'string' && payload.contentHash.length > 0
        ? payload.contentHash
        : orderedMeta.find((m) => typeof m.contentHash === 'string')?.contentHash;
      const reason = typeof payload?.reason === 'string' && DELETION_LEDGER_REASONS.includes(payload.reason)
        ? payload.reason
        : (recordIds.length > 0 ? 'record_deleted' : 'detail_deleted');
      const actorValue = actor?.type === 'agent'
        ? { type: 'agent', agentId: String(actor.agentId ?? '').slice(0, 160) }
        : actor?.type === 'user'
          ? { type: 'user', ...(typeof actor.userId === 'string' ? { userId: actor.userId.slice(0, 160) } : {}) }
          : { type: 'system' };
      const intent = {
        scope,
        domain: domainValue,
        ...(threadId ? { threadId } : {}),
        targets,
        ...(clientItemId ? { clientItemId } : {}),
        ...(contentHash ? { contentHash } : {}),
        ...(firstMeta.hashKind ? { hashKind: firstMeta.hashKind } : {}),
        ...(orderedMeta.some((m) => Array.isArray(m.recordIds) && m.recordIds.length > 0)
          ? { recordIds: [...new Set(orderedMeta.flatMap((m) => m.recordIds ?? []))] } : {}),
        ...(batchIds.length > 0 ? { batchIds } : {}),
        ...(sourceChunkIds.length > 0 ? { sourceChunkIds } : {}),
        ...(requestIds.length > 0 ? { requestIds } : {}),
        origin,
        actor: actorValue,
        requestedAt: now(),
        deletedBy: actorLabel,
        reason,
      };
      return {
        intent, targets, targetMeta, scope, domain: domainValue, threadId, origin, deletedBy: actorLabel, reason,
      };
    },
    async beginDeletionIntent(plan) {
      if (!deletionLedger || !plan) return null;
      if (!deletionLedger.initialized) await deletionLedger.init().catch(() => undefined);
      if (!deletionLedger.available) {
        throw deletionFail503('DeletionLedger 不可用，拒绝删除（零 graph 修改）');
      }
      try {
        return await deletionLedger.appendIntent(plan.intent);
      } catch (error) {
        if (error instanceof DeletionLedgerError && error.status === 422) {
          throw makeError(422, error.code, error.message, error.details, false);
        }
        throw deletionFail503('delete_intent 写入失败，拒绝删除（零 graph 修改）', 'deletion_ledger_unavailable', { reason: error?.code ?? 'write_failed' });
      }
    },
    buildCommittedTombstones(plan, { deletedAt = now(), deletedBy, reason } = {}) {
      if (!plan) return [];
      return plan.targets.map((target) => {
        const meta = plan.targetMeta.get(`${target.targetType}:${target.targetId}`) ?? {};
        return {
          targetType: target.targetType,
          targetId: target.targetId,
          ...(target.targetType === 'detail' ? { detailId: target.targetId } : { recordId: target.targetId }),
          scope: target.targetType === 'detail'
            ? (plan.scope === 'domain' || plan.scope === 'thread' ? plan.scope : 'detail')
            : (plan.scope === 'domain' || plan.scope === 'thread' ? plan.scope : 'record'),
          domain: typeof meta.domain === 'string' && meta.domain.length > 0 ? meta.domain : plan.domain,
          ...(target.targetType === 'record' && meta.recordId ? { recordId: meta.recordId } : {}),
          ...(target.targetType === 'detail' && Array.isArray(meta.recordIds) && meta.recordIds.length > 0
            ? { recordIds: [...new Set(meta.recordIds)] } : {}),
          ...(plan.threadId || meta.threadId ? { threadId: meta.threadId ?? plan.threadId } : {}),
          ...(meta.clientItemId ? { clientItemId: meta.clientItemId } : {}),
          ...(meta.contentHash ? { contentHash: meta.contentHash } : {}),
          ...(meta.hashKind ? { hashKind: meta.hashKind }
            : (target.targetType === 'detail'
              ? { hashKind: 'detail_text' }
              : { hashKind: 'record_semantic' })),
          ...(meta.batchIds?.length ? { batchIds: meta.batchIds } : {}),
          ...(meta.sourceChunkIds?.length ? { sourceChunkIds: meta.sourceChunkIds } : {}),
          ...(meta.requestIds?.length || plan.intent.requestIds?.length
            ? { requestIds: [...new Set([...(meta.requestIds ?? []), ...(plan.intent.requestIds ?? [])])] }
            : {}),
          origin: plan.origin,
          deletedAt,
          deletedBy: deletedBy ?? plan.deletedBy ?? 'unknown',
          reason: reason ?? plan.reason ?? 'delete',
        };
      });
    },
    async completeDeletionIntent({ operationId, plan, deletedAt, deletedBy, reason, extraTombstones = [] } = {}) {
      if (!deletionLedger || !operationId) return null;
      if (!deletionLedger.available) {
        throw deletionFail503('DeletionLedger 不可用，删除结果待恢复', 'deletion_ledger_committed_failed');
      }
      const tombstones = [
        ...this.buildCommittedTombstones(plan, { deletedAt, deletedBy, reason }),
        ...(Array.isArray(extraTombstones) ? extraTombstones : []),
      ];
      if (tombstones.length === 0) return [];
      try {
        return await deletionLedger.appendCommitted({ operationId, tombstones });
      } catch (error) {
        throw deletionFail503(
          '删除已提交但 committed 写入失败，保留 intent 等待恢复',
          'deletion_ledger_committed_failed',
          { operationId, reason: error?.code ?? 'write_failed' },
        );
      }
    },
    async completeDeletionIntentIfApplied({ operationId, plan, deletedAt, deletedBy, reason } = {}) {
      if (!deletionLedger || !operationId || !plan) return false;
      const storage = getApp()?.storage;
      if (!storage || typeof storage.getNode !== 'function') return false;
      try {
        for (const target of plan.targets ?? []) {
          const node = await storage.getNode(target.targetId);
          if (node && typeof node.deletedAt !== 'number') return false;
        }
        await this.completeDeletionIntent({ operationId, plan, deletedAt, deletedBy, reason });
        return true;
      } catch {
        return false;
      }
    },
    async completeDetailDeletion({ plan, intent, deletedIds = [], payload, actor, domain, requestId = null, nodes = null, deletedBy, deletedAt = now() } = {}) {
      if (!deletionLedger || !intent) return null;
      const uniqueDeleted = Array.isArray(deletedIds)
        ? [...new Set(deletedIds.filter((id) => typeof id === 'string' && id.length > 0))]
        : [];
      const plannedTargets = Array.isArray(plan?.targets) ? plan.targets : [];
      const plannedIds = new Set(plannedTargets.map((target) => target.targetId));
      if (uniqueDeleted.length === 0) {
        await this.abortDeletionIntent(intent.operationId, 'no_detail_deleted');
        return null;
      }
      const exact = plannedTargets.length === uniqueDeleted.length
        && uniqueDeleted.every((id) => plannedIds.has(id));
      const actualPlan = exact
        ? plan
        : this.buildDeletionPlan({
          payload,
          actor,
          nodes: nodes instanceof Map ? nodes : new Map(),
          detailIds: uniqueDeleted,
          domain,
          requestId,
        });
      if (!actualPlan) return null;
      const tombstones = this.buildCommittedTombstones(actualPlan, { deletedAt, deletedBy, reason: 'detail_deleted' });
      if (!deletionLedger.available) {
        throw deletionFail503('detail 删除已提交但 committed 写入失败，保留 intent', 'deletion_ledger_committed_failed');
      }
      let committed;
      try {
        committed = await deletionLedger.appendCommitted({ operationId: intent.operationId, tombstones });
      } catch (error) {
        throw deletionFail503('detail 删除已提交但 committed 写入失败，保留 intent', 'deletion_ledger_committed_failed', { reason: error?.code ?? 'write_failed' });
      }
      if (!exact) await this.abortDeletionIntent(intent.operationId, 'partial_detail_delete');
      return committed;
    },
    async settleDeletionAfterCommitError({ operationId, plan, deletedAt, deletedBy, reason, error } = {}) {
      if (!deletionLedger || !operationId) return;
      if (isConfirmedPreCommitError(error)) {
        await this.abortDeletionIntent(operationId, 'commit_precheck_failed');
        return;
      }
      await this.completeDeletionIntentIfApplied({ operationId, plan, deletedAt, deletedBy, reason });
    },
    async settleDetailDeletionAfterError({ plan, intent, error, payload, actor, domain, requestId = null, nodes = null, deletedBy, deletedAt = now() } = {}) {
      if (!deletionLedger || !intent) return;
      if (isConfirmedPreCommitError(error)) {
        await this.abortDeletionIntent(intent.operationId, 'commit_precheck_failed');
        return;
      }
      const storage = getApp()?.storage;
      const deletedIds = [];
      if (storage && typeof storage.getNode === 'function') {
        for (const target of plan?.targets ?? []) {
          try {
            const node = await storage.getNode(target.targetId);
            if (!node || typeof node.deletedAt === 'number') deletedIds.push(target.targetId);
          } catch {
            // Unknown state: keep pending intent for recovery.
          }
        }
      }
      if (deletedIds.length === 0) return;
      await this.completeDetailDeletion({
        plan, intent, deletedIds, payload, actor, domain, requestId, nodes, deletedBy, deletedAt,
      }).catch(() => undefined);
    },
    async abortDeletionIntent(operationId, reason = 'aborted') {
      if (!deletionLedger || !operationId) return null;
      if (!deletionLedger.initialized) await deletionLedger.init().catch(() => undefined);
      if (!deletionLedger.available) {
        throw deletionFail503('DeletionLedger 不可用，abort 失败 fail-closed', 'deletion_ledger_unavailable');
      }
      try {
        return await deletionLedger.appendAborted({ operationId, reason });
      } catch (error) {
        throw deletionFail503(
          'delete intent abort 写入失败，保留 fail-closed',
          'deletion_ledger_unavailable',
          { operationId, reason: error?.code ?? 'write_failed' },
        );
      }
    },
    async recoverDeletions() {
      if (!deletionLedger) return { recovered: 0 };
      if (!deletionLedger.initialized) await deletionLedger.init().catch(() => undefined);
      if (!deletionLedger.available) return { recovered: 0, unavailable: true };
      let pending;
      try { pending = deletionLedger.pendingIntents() ?? []; } catch { return { recovered: 0, unavailable: true }; }
      if (pending.length === 0) return { recovered: 0 };
      const app = getApp();
      const service = getService();
      const coordinator = app?.storage?.getCoordinator?.() ?? null;
      const storage = app?.storage;
      if (!coordinator || !storage) return { recovered: 0, deferred: true };
      const detailReasons = new Set(['user_requested', 'record_deleted', 'retention_expired', 'quota_evicted', 'checkpoint_deleted']);
      const tombstoneFor = (intent, target, node) => {
        const meta = node ? collectNodeDeletionOrigin(node, target.targetType) : {};
        const domain = typeof meta.domain === 'string' && meta.domain.length > 0
          ? meta.domain
          : (typeof node?.namespace === 'string' && node.namespace.length > 0 ? node.namespace : (intent.domain ?? 'default'));
        const deletedAt = typeof node?.deletedAt === 'number'
          ? node.deletedAt
          : (typeof intent.requestedAt === 'number' ? intent.requestedAt : now());
        const requestIds = [...new Set([...(meta.requestIds ?? []), ...(intent.requestIds ?? [])])];
        const batchIds = meta.batchIds?.length ? meta.batchIds : (intent.batchIds ?? []);
        const sourceChunkIds = meta.sourceChunkIds?.length ? meta.sourceChunkIds : (intent.sourceChunkIds ?? []);
        const clientItemId = meta.clientItemId ?? intent.clientItemId;
        const contentHash = meta.contentHash ?? intent.contentHash;
        const threadId = meta.threadId ?? intent.threadId;
        return {
          targetType: target.targetType,
          targetId: target.targetId,
          ...(target.targetType === 'detail' ? { detailId: target.targetId } : { recordId: target.targetId }),
          ...(target.targetType === 'detail' && Array.isArray(meta.recordIds) && meta.recordIds.length > 0
            ? { recordIds: [...new Set(meta.recordIds)] } : {}),
          scope: target.targetType === 'detail'
            ? (intent.scope === 'domain' || intent.scope === 'thread' ? intent.scope : 'detail')
            : (intent.scope === 'domain' || intent.scope === 'thread' ? intent.scope : 'record'),
          domain,
          ...(threadId ? { threadId } : {}),
          ...(contentHash ? { contentHash, hashKind: target.targetType === 'detail' ? 'detail_text' : 'record_semantic' } : {}),
          ...(clientItemId ? { clientItemId } : {}),
          ...(batchIds.length > 0 ? { batchIds } : {}),
          ...(sourceChunkIds.length > 0 ? { sourceChunkIds } : {}),
          ...(requestIds.length > 0 ? { requestIds } : {}),
          origin: intent.origin ?? { source: 'local', actorId: 'deletion_recovery' },
          deletedAt,
          deletedBy: intent.deletedBy ?? 'unknown',
          reason: intent.reason ?? 'delete',
        };
      };
      let recovered = 0;
      for (const intent of pending) {
        try {
          const result = await coordinator.withWriteLock(async (session) => {
            const targets = (Array.isArray(intent.targets) ? intent.targets : [])
              .filter((target) => target && typeof target.targetId === 'string' && target.targetId.length > 0);
            if (targets.length === 0) {
              await deletionLedger.appendAborted({ operationId: intent.operationId, reason: 'recovery_rejected' });
              return { resolved: true, tombstoned: 0 };
            }
            const before = new Map();
            const liveRecords = [];
            const liveDetails = [];
            const liveUnauthorized = [];
            for (const target of targets) {
              const key = `${target.targetType}:${target.targetId}`;
              const node = await storage.getNode(target.targetId);
              before.set(key, node);
              if (node && typeof node.deletedAt !== 'number') {
                if (canRecoverTarget(intent, target, node)) {
                  if (target.targetType === 'detail') liveDetails.push(target.targetId);
                  else liveRecords.push(target.targetId);
                } else {
                  liveUnauthorized.push(target);
                }
              }
            }
            let modified = false;
            let preCommitFailure = null;
            let extraDetails = [];
            if (liveRecords.length > 0 && typeof service?.delete === 'function') {
              try {
                const deleted = await service.delete(liveRecords, { permit: session.permit, skipDeletionLedger: true });
                modified = true;
                if (Array.isArray(deleted?.detailsDeleted)) {
                  extraDetails = deleted.detailsDeleted.filter((id) => typeof id === 'string');
                }
              } catch (error) {
                if (isConfirmedPreCommitError(error)) preCommitFailure = error;
                else throw error;
              }
            }
            if (liveDetails.length > 0 && typeof service?.deleteDetails === 'function') {
              const actor = intentActor(intent);
              const actorType = actor?.type ?? 'system';
              const agentId = actor?.type === 'agent' ? actor.agentId : undefined;
              try {
                const deleted = await service.deleteDetails(liveDetails, {
                  permit: session.permit,
                  reason: detailReasons.has(intent.reason) ? intent.reason : 'user_requested',
                  actorType,
                  ...(agentId ? { agentId } : {}),
                  skipDeletionLedger: true,
                });
                if (Array.isArray(deleted?.deleted) && deleted.deleted.length > 0) modified = true;
              } catch (error) {
                if (isConfirmedPreCommitError(error)) preCommitFailure = error;
                else throw error;
              }
            }
            const confirmed = [];
            const stillLiveAuthorized = [];
            const stillLiveUnauthorized = [];
            for (const target of targets) {
              const key = `${target.targetType}:${target.targetId}`;
              const prior = before.get(key);
              const node = await storage.getNode(target.targetId);
              const wasAuthorized = !prior || typeof prior.deletedAt === 'number'
                || canRecoverTarget(intent, target, prior);
              if (node && typeof node.deletedAt === 'number') {
                confirmed.push(tombstoneFor(intent, target, node));
              } else if (!node) {
                if (wasAuthorized && (modified || preCommitFailure === null)) {
                  confirmed.push(tombstoneFor(intent, target, null));
                } else if (!wasAuthorized) {
                  stillLiveUnauthorized.push(target);
                } else {
                  stillLiveAuthorized.push(target);
                }
              } else if (wasAuthorized) {
                stillLiveAuthorized.push(target);
              } else {
                stillLiveUnauthorized.push(target);
              }
            }
            const seenExtra = new Set(confirmed.map((entry) => entry.detailId).filter(Boolean));
            for (const id of extraDetails) {
              if (seenExtra.has(id)) continue;
              const node = await storage.getNode(id);
              if (!node || typeof node.deletedAt !== 'number') continue;
              confirmed.push(tombstoneFor(intent, { targetType: 'detail', targetId: id }, node));
            }
            if (confirmed.length > 0) {
              await deletionLedger.appendCommitted({ operationId: intent.operationId, tombstones: confirmed });
            }
            if (preCommitFailure !== null && confirmed.length === 0 && modified === false
              && stillLiveAuthorized.length > 0) {
              // P2: confirmed pre-commit failure = zero graph modification for
              // authorized live targets; abort instead of leaving a permanently
              // retrying pending intent. Unauthorized live targets are also
              // released fail-closed with explicit audit reason.
              await deletionLedger.appendAborted({
                operationId: intent.operationId,
                reason: stillLiveUnauthorized.length > 0 ? 'recovery_unauthorized_targets' : 'commit_precheck_failed',
              });
              return { resolved: true, tombstoned: 0 };
            }
            if (stillLiveAuthorized.length > 0) {
              return { resolved: false, tombstoned: confirmed.length };
            }
            if (stillLiveUnauthorized.length > 0) {
              await deletionLedger.appendAborted({ operationId: intent.operationId, reason: 'recovery_unauthorized_targets' });
              return { resolved: true, tombstoned: confirmed.length };
            }
            if (preCommitFailure !== null && confirmed.length === 0) {
              await deletionLedger.appendAborted({ operationId: intent.operationId, reason: 'recovery_rejected' });
              return { resolved: true, tombstoned: 0 };
            }
            if (confirmed.length === 0) {
              await deletionLedger.appendAborted({ operationId: intent.operationId, reason: 'recovery_rejected' });
              return { resolved: true, tombstoned: 0 };
            }
            return { resolved: true, tombstoned: confirmed.length };
          }, { mode: 'default' });
          if (result?.resolved) recovered += 1;
        } catch {
          // Fail-closed: keep the pending intent for the next recovery attempt.
        }
      }
      return { recovered };
    },
    wrapRun(context, runInner) {
      const { key, route, payload, requestAttestation, sha256Hex, canonicalJson, stripTimeFields } = context;
      const requestStartedAt = now();
      const requestEpochs = deletionEnabled && deletionLedger.initialized && deletionLedger.available
        ? (deletionLedger.epochs() ?? {})
        : null;
      const guardDeletion = async () => {
        if (!deletionEnabled) return;
        if (!deletionLedger.initialized) await deletionLedger.init().catch(() => undefined);
        if (!deletionLedger.available) {
          throw deletionFail503('DeletionLedger 不可用，写入 fail-closed');
        }
        const items = isObject(payload) && Array.isArray(payload.items) ? payload.items : [];
        const requestId = key ?? (isObject(payload) && typeof payload.requestId === 'string' ? payload.requestId : null);
        let originCreatedAt = requestStartedAt;
        if (deletionLedger.hasScopedTombstones?.() === true
          && (route === 'write' || route === 'detail:write' || route === 'internal-object')
          && typeof context.resolveRequestCreatedAt === 'function') {
          try {
            const resolved = await context.resolveRequestCreatedAt();
            if (typeof resolved === 'number' && Number.isSafeInteger(resolved) && resolved >= 0) {
              originCreatedAt = resolved;
            }
          } catch {
            // Keep requestStartedAt; later idempotency reads fail closed if storage is broken.
          }
        }
        if (route !== 'write' && route !== 'detail:write') {
          const guardedRoutes = new Set(['update', 'retire', 'internal-object']);
          if (!guardedRoutes.has(route)) return;
          const isInternal = route === 'internal-object';
          const op = isInternal && isObject(payload) && typeof payload.op === 'string' ? payload.op : null;
          const internalWrite = !isInternal || op === 'upsert' || op === 'delete';
          const internalKind = isInternal && isObject(payload) && typeof payload.kind === 'string' ? payload.kind : '';
          const ids = new Set();
          const addId = (value) => {
            if (typeof value === 'string' && value.length > 0) ids.add(value);
          };
          if (isObject(payload)) {
            if (typeof payload.id === 'string') addId(payload.id);
            for (const field of ['ids', 'recordIds', 'detailIds', 'sourceIds']) {
              if (Array.isArray(payload[field])) for (const value of payload[field]) addId(value);
            }
            if (Array.isArray(payload.items)) {
              for (const item of payload.items) if (isObject(item) && typeof item.id === 'string') addId(item.id);
            }
          }
          // context_checkpoint validates live/type/domain references itself and returns
          // the established 404 not_found contract for tombstoned references; scope
          // origin guard below still blocks old-scope replays.
          if (internalWrite && internalKind !== 'context_checkpoint') {
            for (const id of ids) {
              for (const query of [{ recordId: id }, { detailId: id }]) {
                const match = deletionLedger.matchesDeletion(query);
                if (match.blocked) {
                  throw makeError(409, 'deleted_tombstone_prevents_resurrection', '目标记录/详情已被删除或处于删除中，拒绝写入', {
                    state: match.state, operationId: match.operationId ?? null, tombstoneId: match.tombstoneId ?? null, id,
                  }, false);
                }
              }
            }
          }
          if (isInternal && internalWrite) {
            const kind = typeof payload?.kind === 'string' ? payload.kind : '';
            const payloadDomain = typeof payload?.domain === 'string' && payload.domain.length > 0
              ? payload.domain
              : (kind === 'self_record' && typeof payload?.agentId === 'string' && payload.agentId.length > 0
                ? `agent:${payload.agentId}` : undefined);
            const origin = normalizeDeletionOrigin({
              requestIds: [key, payload?.requestId].filter((value) => typeof value === 'string' && value.length > 0),
              batchIds: [
                payload?.batchId,
                isObject(payload?.extraction) ? payload.extraction.batchId : null,
                isObject(payload?.provenance) && isObject(payload.provenance.extraction)
                  ? payload.provenance.extraction.batchId : null,
              ].filter((value) => typeof value === 'string' && value.length > 0),
              clientItemId: typeof payload?.clientItemId === 'string' ? payload.clientItemId : undefined,
              domain: payloadDomain,
              threadId: typeof payload?.threadId === 'string' ? payload.threadId : undefined,
              createdAt: originCreatedAt,
              b1: false,
              explicit: true,
            });
            const match = deletionLedger.matchesDeletion(origin);
            if (match.blocked) {
              throw makeError(409, 'deleted_tombstone_prevents_resurrection', '旧 internal-object 写入命中删除墓碑', {
                state: match.state, operationId: match.operationId ?? null, tombstoneId: match.tombstoneId ?? null,
              }, false);
            }
          }
          return;
        }
        if (requestEpochs !== null) {
          const currentEpochs = deletionLedger.epochs() ?? {};
          const targetDomains = new Set();
          for (const item of items) {
            if (isObject(item) && typeof item.domain === 'string' && item.domain.length > 0) targetDomains.add(item.domain);
          }
          if (isObject(payload) && typeof payload.domain === 'string' && payload.domain.length > 0) targetDomains.add(payload.domain);
          for (const [domain, current] of Object.entries(currentEpochs)) {
            if (targetDomains.size > 0 && !targetDomains.has(domain)) continue;
            const previous = typeof requestEpochs[domain] === 'number' ? requestEpochs[domain] : 0;
            if (current > previous) {
              throw makeError(409, 'deletion_epoch_conflict', '删除 epoch 已变化，拒绝旧写请求', {
                domain, expectedEpoch: previous, currentEpoch: current,
              }, false);
            }
          }
        }
        for (const item of items) {
          const origin = collectItemOrigin(route, item, key, requestId, payload);
          if (!origin) continue;
          const attestedB1 = requestAttestation?.attested === true;
          const isB1Item = attestedB1 || isObject(payload?.extraction);
          const provenanceRaw = isObject(item) && isObject(item.provenance) ? item.provenance : {};
          const provenanceAt = attestedB1 && typeof provenanceRaw.at === 'number'
            && Number.isSafeInteger(provenanceRaw.at) && provenanceRaw.at >= 0 ? provenanceRaw.at : undefined;
          const itemCreatedAt = attestedB1
            ? earliestTrustedTime(originCreatedAt, provenanceAt)
            : originCreatedAt;
          const baseMatch = {
            ...(origin.clientItemId ? { clientItemId: origin.clientItemId } : {}),
            ...(origin.contentHash ? { contentHash: origin.contentHash } : {}),
            ...(origin.hashKind ? { hashKind: origin.hashKind } : {}),
            ...(origin.requestIds?.length ? { requestIds: origin.requestIds, requestId: origin.requestIds[0] } : {}),
            ...(origin.batchIds?.length ? { batchIds: origin.batchIds, batchId: origin.batchIds[0] } : {}),
            ...(origin.sourceChunkIds?.length ? { sourceChunkIds: origin.sourceChunkIds } : {}),
            ...(origin.domain ? { domain: origin.domain } : {}),
            ...(origin.threadId ? { threadId: origin.threadId } : {}),
            createdAt: itemCreatedAt,
            b1: isB1Item,
            explicit: isB1Item ? false : true,
          };
          if (route === 'detail:write') {
            const recordIds = Array.isArray(origin.recordIds) ? origin.recordIds : [];
            for (const recordId of recordIds) {
              const match = deletionLedger.matchesDeletion({ recordId });
              if (match.blocked) {
                throw makeError(409, 'deleted_tombstone_prevents_resurrection', '目标记录已被删除，拒绝引用已删记录', {
                  state: match.state, operationId: match.operationId ?? null, tombstoneId: match.tombstoneId ?? null, recordId,
                }, false);
              }
            }
            const detailMatch = deletionLedger.matchesDeletion({
              ...(origin.detailId ? { detailId: origin.detailId } : {}),
              ...baseMatch,
            });
            if (detailMatch.blocked) {
              throw makeError(409, 'deleted_tombstone_prevents_resurrection', '目标详情已被删除，拒绝旧请求重放', {
                state: detailMatch.state, operationId: detailMatch.operationId ?? null, tombstoneId: detailMatch.tombstoneId ?? null,
              }, false);
            }
            continue;
          }
          const match = deletionLedger.matchesDeletion(baseMatch);
          if (match.blocked) {
            throw makeError(409, 'deleted_tombstone_prevents_resurrection', '旧请求/来源命中删除墓碑或被删除 intent 阻断', {
              state: match.state,
              operationId: match.operationId ?? null,
              tombstoneId: match.tombstoneId ?? null,
              ...(origin.clientItemId ? { clientItemId: origin.clientItemId } : {}),
            }, false);
          }
        }
      };
      if (!deletionEnabled) return async (session) => runInner(session, null);
      if (!enabled || key === null) {
        return async (session) => {
          await guardDeletion();
          return runInner(session, null);
        };
      }
      const at = () => now();
      const hashPayload = requestAttestation?.route === '/write'
        ? stripTimeFields(payload, '/write')
        : payload;
      const requestHash = sha256Hex(canonicalJson(hashPayload));
      const refs = collectReceiptRefs(payload);
      const actor = receiptActorLabel(payload);
      const capabilityMode = requestAttestation?.attested === true ? 'b1' : 'legacy';
      return async (session) => {
        // r12 §5.7.5 (Chief ruling): deleted-origin replay is rejected before ANY
        // idempotency cache/opIndex/L1/L2/marker hit can return a cached 200.
        await guardDeletion();
        try {
          await ledger.recordSeen({
            requestId: key,
            clientItemIds: refs.clientItemIds,
            batchIds: refs.batchIds,
            actor,
            route,
            bodyHash: requestHash,
            capabilityMode,
            now: at(),
          });
        } catch (error) {
          if (error instanceof ReceiptLedgerError || error instanceof DurableLedgerError) {
            throw fail503('CapabilityReceiptLedger 不可用，拒绝执行写入');
          }
          throw error;
        }
        const result = await runInner(session, null);
        try {
          await ledger.recordCommitted({
            requestId: key,
            clientItemIds: refs.clientItemIds,
            batchIds: refs.batchIds,
            actor,
            route,
            bodyHash: requestHash,
            capabilityMode,
            capabilityResultDigest: sha256Hex(canonicalJson({ route, requestId: key, requestHash })).slice(0, 64),
            now: at(),
          });
        } catch (error) {
          if (error instanceof ReceiptLedgerError || error instanceof DurableLedgerError) {
            throw fail503('receipt committed 写入失败，结果需对账');
          }
          throw error;
        }
        return result;
      };
    },
    async handleRoute({ route, isPost, record, requireObjectBody, sendOk }) {
      if (route === 'deletions/query') {
        if (!isPost) throw makeError(405, 'method_not_allowed', 'deletions/query 仅接受 POST', undefined, false);
        assertScope(record, 'memory.read');
        if (!deletionLedger) {
          sendOk({ status: 'unavailable', ledgerState: 'unavailable', matches: [], committed: [], pendingIntents: [], contentHashCandidates: [], blocked: true });
          return true;
        }
        if (!deletionLedger.initialized) await deletionLedger.init().catch(() => undefined);
        const payload = requireObjectBody();
        if (deletionLedger.initialized && deletionLedger.available) {
          await this.rebuildDeletionLedgerFromGraph().catch(() => undefined);
        }
        const result = await deletionLedger.query(payload, { now: now() });
        sendOk(result);
        return true;
      }
      if (route !== 'receipts/query' && route !== 'receipts/pin') return false;
      if (!isPost) throw makeError(405, 'method_not_allowed', `${route} 仅接受 POST`, undefined, false);
      if (!ledger) {
        if (route === 'receipts/query') {
          sendOk({ status: 'unavailable', items: [], queryWindow: null, pins: [], pinnedUntil: null, ledgerState: 'unavailable' });
          return true;
        }
        throw fail503('CapabilityReceiptLedger 不可用');
      }
      if (route === 'receipts/query') {
        assertScope(record, 'memory.read');
        const payload = requireObjectBody();
        const result = await ledger.query(payload, { now: now() });
        sendOk(result);
        return true;
      }
      const payload = requireObjectBody();
      const action = typeof payload.action === 'string' ? payload.action : '';
      if (!['acquire', 'renew', 'release', 'query', 'reclaim'].includes(action)) {
        throw makeError(422, 'validation_failed', '未知 pin action', { field: 'action' }, false);
      }
      assertScope(record, action === 'query' ? 'memory.read' : 'memory.write');
      const result = await ledger.pin(payload, { now: now() });
      sendOk(result);
      return true;
    },
    mapError(error) {
      if (error instanceof ReceiptLedgerError) {
        return { status: error.status, code: error.code, message: error.message, details: error.details, retryable: error.retryable };
      }
      if (error instanceof DeletionLedgerError) {
        return { status: error.status, code: error.code, message: error.message, details: error.details, retryable: error.retryable };
      }
      if (error instanceof DurableLedgerError) {
        return { status: 503, code: 'receipt_ledger_unavailable', message: 'CapabilityReceiptLedger 不可用', details: undefined, retryable: true };
      }
      return null;
    },
  };
}
