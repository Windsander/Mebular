// Capability receipt ledger: server-first-seen receipts and pin records (JSONL, 0600/0700, canonical chain).
// Used by the deletion guard for IN fresh proofs (serverFirstSeenAt / stagingReceivedAt) and compact window pins.
import fs from 'node:fs';
import path from 'node:path';
import {
  canonicalJsonStrict, sha256Hex, encodeLedgerLine, parseLedgerBytes, appendLineDurable, writeFileAtomicDurable,
  ensureDir0700, statSignature,
} from './ledger-jsonl.mjs';
import { isPlainObject, isSafeTime, safeStr, normalizeDomainValue, omitUndefinedKeys } from './deletion-origin-v2.mjs';

export const RECEIPT_LEDGER_FILE = 'capability-receipt-ledger.jsonl';
export const RECEIPT_LEDGER_RECORD_TYPE = 'capability-receipt';
export const RECEIPT_LEDGER_VERSION = 1;
export const RECEIPT_KINDS = Object.freeze(['write', 'detail', 'internal_object', 'upgrade']);

const _LOCAL_FORBIDDEN_KEYS = new Set([
  'content', 'text', 'quote', 'path', 'credential', 'credentials', 'token', 'password', 'secret',
  'prompt', 'body', 'message', 'raw',
]);
const _LOCAL_RECEIPT_KEYS = new Set([
  'event', 'recordType', 'ledgerVersion', 'seq', 'prevHash', 'checksum', 'receiptKind', 'targetKey',
  'clientItemId', 'requestId', 'operationId', 'domain', 'idempotencyKeyHash', 'requestHash',
  'serverFirstSeenAt', 'stagingReceivedAt',
]);
const _LOCAL_PIN_KEYS = new Set([
  'event', 'recordType', 'ledgerVersion', 'seq', 'prevHash', 'checksum', 'pinId', 'targetKey',
  'clientItemId', 'requestId', 'owner', 'createdAt', 'until', 'note',
]);
const _LOCAL_PIN_RELEASE_KEYS = new Set([
  'event', 'recordType', 'ledgerVersion', 'seq', 'prevHash', 'checksum', 'pinId', 'releasedAt',
]);
const _LOCAL_META_KEYS = new Set(['event', 'recordType', 'ledgerVersion', 'schema', 'seq', 'prevHash', 'checksum', 'createdAt']);

function _localRejectForbidden(record) {
  for (const key of Object.keys(record)) if (_LOCAL_FORBIDDEN_KEYS.has(key)) return `forbidden_key:${key}`;
  return null;
}

export function validateReceiptRecord(record, index = -1, previous = null) {
  const errors = [];
  if (!isPlainObject(record)) return { ok: false, errors: ['record_not_object'] };
  if (record.recordType !== RECEIPT_LEDGER_RECORD_TYPE) errors.push('recordType_invalid');
  if (record.ledgerVersion !== RECEIPT_LEDGER_VERSION) errors.push('ledgerVersion_invalid');
  const forbidden = _localRejectForbidden(record);
  if (forbidden) errors.push(forbidden);
  if (index === 0) {
    if (record.event !== 'meta') errors.push('meta_required');
    if (record.schema !== 1) errors.push('meta_schema_invalid');
    if (record.seq !== 0 || record.prevHash !== '0'.repeat(64)) errors.push('meta_chain_invalid');
    for (const key of Object.keys(record)) if (!_LOCAL_META_KEYS.has(key)) errors.push(`meta_unknown_key:${key}`);
    return { ok: errors.length === 0, errors };
  }
  if (!previous) return { ok: false, errors: ['missing_previous'] };
  if (record.seq !== previous.seq + 1) errors.push('seq_not_incremental');
  if (record.prevHash !== previous.checksum) errors.push('prevHash_chain_mismatch');
  if (record.event === 'receipt') {
    for (const key of Object.keys(record)) if (!_LOCAL_RECEIPT_KEYS.has(key)) errors.push(`receipt_unknown_key:${key}`);
    if (!RECEIPT_KINDS.includes(record.receiptKind)) errors.push('receiptKind_invalid');
    if (!isSafeTime(record.serverFirstSeenAt)) errors.push('serverFirstSeenAt_invalid');
    if (record.stagingReceivedAt !== undefined && !isSafeTime(record.stagingReceivedAt)) errors.push('stagingReceivedAt_invalid');
    if (record.targetKey !== undefined && safeStr(record.targetKey, 512) === undefined) errors.push('targetKey_invalid');
    if (record.clientItemId !== undefined && safeStr(record.clientItemId, 256) === undefined) errors.push('clientItemId_invalid');
    if (record.requestId !== undefined && safeStr(record.requestId, 256) === undefined) errors.push('requestId_invalid');
    if (record.operationId !== undefined && safeStr(record.operationId, 160) === undefined) errors.push('operationId_invalid');
    if (record.domain !== undefined && normalizeDomainValue(record.domain) === undefined) errors.push('domain_invalid');
    if (record.idempotencyKeyHash !== undefined && safeStr(record.idempotencyKeyHash, 256) === undefined) errors.push('idempotencyKeyHash_invalid');
    if (record.requestHash !== undefined && safeStr(record.requestHash, 256) === undefined) errors.push('requestHash_invalid');
    if (!record.targetKey && !record.clientItemId && !record.requestId && !record.operationId) errors.push('receipt_identity_required');
  } else if (record.event === 'pin') {
    for (const key of Object.keys(record)) if (!_LOCAL_PIN_KEYS.has(key)) errors.push(`pin_unknown_key:${key}`);
    if (safeStr(record.pinId, 160) === undefined) errors.push('pinId_invalid');
    if (!isSafeTime(record.createdAt)) errors.push('pin_createdAt_invalid');
    if (!isSafeTime(record.until)) errors.push('pin_until_invalid');
    if (record.targetKey !== undefined && safeStr(record.targetKey, 512) === undefined) errors.push('pin_targetKey_invalid');
    if (record.clientItemId !== undefined && safeStr(record.clientItemId, 256) === undefined) errors.push('pin_clientItemId_invalid');
    if (record.requestId !== undefined && safeStr(record.requestId, 256) === undefined) errors.push('pin_requestId_invalid');
    if (record.owner !== undefined && safeStr(record.owner, 160) === undefined) errors.push('pin_owner_invalid');
    if (record.note !== undefined && safeStr(record.note, 512) === undefined) errors.push('pin_note_invalid');
  } else if (record.event === 'pin_release') {
    for (const key of Object.keys(record)) if (!_LOCAL_PIN_RELEASE_KEYS.has(key)) errors.push(`release_unknown_key:${key}`);
    if (safeStr(record.pinId, 160) === undefined) errors.push('release_pinId_invalid');
    if (!isSafeTime(record.releasedAt)) errors.push('release_releasedAt_invalid');
  } else {
    errors.push('event_invalid');
  }
  return { ok: errors.length === 0, errors };
}

export function validateReceiptRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return { ok: false, errors: ['empty_ledger'], metaSchema: null };
  const errors = [];
  let previous = null;
  for (let i = 0; i < rows.length; i += 1) {
    const result = validateReceiptRecord(rows[i], i, previous);
    if (!result.ok) for (const err of result.errors) errors.push(`row${i}:${err}`);
    previous = rows[i];
  }
  return { ok: errors.length === 0, errors, metaSchema: isPlainObject(rows[0]) ? rows[0].schema : null };
}

export function createReceiptKey(fields) {
  const input = isPlainObject(fields) ? fields : {};
  const clean = omitUndefinedKeys({
    targetKey: safeStr(input.targetKey, 512),
    clientItemId: safeStr(input.clientItemId, 256),
    requestId: safeStr(input.requestId, 256),
    operationId: safeStr(input.operationId, 160),
    domain: normalizeDomainValue(input.domain),
  });
  if (Object.keys(clean).length === 0) return undefined;
  return sha256Hex(canonicalJsonStrict(clean));
}

export function receiptMatchesCriteria(record, criteria) {
  if (!isPlainObject(record) || !isPlainObject(criteria)) return false;
  const fields = ['targetKey', 'clientItemId', 'requestId', 'operationId', 'domain'];
  let compared = 0;
  for (const field of fields) {
    if (criteria[field] === undefined) continue;
    compared += 1;
    if (record[field] !== criteria[field]) return false;
  }
  if (criteria.receiptKind !== undefined) {
    compared += 1;
    if (record.receiptKind !== criteria.receiptKind) return false;
  }
  return compared > 0;
}

export function summarizeReceiptRecords(records) {
  const list = Array.isArray(records) ? records : [];
  const receipts = list.filter((r) => isPlainObject(r) && r.event === 'receipt');
  const pinRecords = list.filter((r) => isPlainObject(r) && r.event === 'pin');
  const releases = new Map();
  for (const record of list) {
    if (isPlainObject(record) && record.event === 'pin_release' && typeof record.pinId === 'string') {
      if (!releases.has(record.pinId)) releases.set(record.pinId, record.releasedAt);
    }
  }
  const pins = pinRecords.map((pin) => ({
    ...pin,
    releasedAt: releases.has(pin.pinId) ? releases.get(pin.pinId) : undefined,
    released: releases.has(pin.pinId),
  }));
  return {
    receipts,
    pins,
    receiptCount: receipts.length,
    pinCount: pins.length,
    releasedPinCount: pins.filter((p) => p.released).length,
    unreclaimedPinCount: pins.filter((p) => !p.released).length,
  };
}

function _localNow(nowFn) {
  const value = typeof nowFn === 'function' ? nowFn() : 0;
  return isSafeTime(value) ? value : 0;
}

export function createCapabilityReceiptLedger(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : null;
  const filePath = opts.filePath ? path.resolve(opts.filePath) : (dataDir ? path.join(dataDir, RECEIPT_LEDGER_FILE) : null);
  if (!filePath) throw new Error('capability receipt ledger requires dataDir or filePath');
  const nowFn = typeof opts.now === 'function' ? opts.now : () => 0;
  const ledger = {
    filePath,
    dataDir: dataDir ?? path.dirname(filePath),
    available: false,
    missing: true,
    reason: 'not_loaded',
    records: [],
    receipts: [],
    pins: [],
    statSig: null,
    initialized: false,
  };

  function _rebuildViews() {
    const summary = summarizeReceiptRecords(ledger.records);
    ledger.receipts = summary.receipts;
    ledger.pins = summary.pins;
    const unreleased = new Map();
    for (const pin of ledger.pins) if (!pin.released) unreleased.set(pin.pinId, pin);
    ledger._unreleasedPins = unreleased;
    return summary;
  }

  ledger.refreshIfFileChanged = function refreshIfFileChanged() {
    const sig = statSignature(filePath);
    if (sig === ledger.statSig && ledger.reason !== 'not_loaded') return ledger;
    ledger.statSig = sig;
    if (sig === null) {
      ledger.available = false;
      ledger.missing = true;
      ledger.reason = 'missing';
      ledger.records = [];
      ledger.initialized = false;
      _rebuildViews();
      return ledger;
    }
    let buffer;
    try {
      buffer = fs.readFileSync(filePath);
    } catch (error) {
      ledger.available = false;
      ledger.missing = false;
      ledger.reason = `read_error:${String(error?.code ?? error?.message ?? error)}`;
      ledger.records = [];
      _rebuildViews();
      return ledger;
    }
    const parsed = parseLedgerBytes(buffer, { strictTail: true });
    if (!parsed.ok) {
      ledger.available = false;
      ledger.missing = false;
      ledger.reason = parsed.reason;
      ledger.records = [];
      _rebuildViews();
      return ledger;
    }
    const validation = validateReceiptRows(parsed.rows);
    if (!validation.ok) {
      ledger.available = false;
      ledger.missing = false;
      ledger.reason = `validation_failed:${validation.errors.slice(0, 5).join(';')}`;
      ledger.records = [];
      _rebuildViews();
      return ledger;
    }
    ledger.available = true;
    ledger.missing = false;
    ledger.reason = null;
    ledger.records = parsed.rows;
    ledger.initialized = true;
    _rebuildViews();
    return ledger;
  };

  ledger.ensureInitialized = function ensureInitialized(createdAt) {
    ledger.refreshIfFileChanged();
    if (!ledger.missing) return ledger;
    ensureDir0700(path.dirname(filePath));
    const meta = encodeLedgerLine({
      event: 'meta',
      recordType: RECEIPT_LEDGER_RECORD_TYPE,
      ledgerVersion: RECEIPT_LEDGER_VERSION,
      schema: 1,
      ...(isSafeTime(createdAt) ? { createdAt } : {}),
    }, 0, '0'.repeat(64));
    writeFileAtomicDurable(filePath, `${canonicalJsonStrict(meta.row)}\n`, { mode: 0o600 });
    ledger.statSig = null;
    ledger.reason = 'not_loaded';
    ledger.refreshIfFileChanged();
    if (!ledger.available) throw Object.assign(new Error(`receipt ledger unavailable after init: ${ledger.reason}`), { code: 'deletion_ledger_unavailable' });
    return ledger;
  };

  ledger.requireAvailable = function requireAvailable() {
    ledger.refreshIfFileChanged();
    if (!ledger.available) throw Object.assign(new Error(`receipt ledger unavailable: ${ledger.reason}`), { code: 'deletion_ledger_unavailable' });
    return ledger;
  };

  ledger.appendRecord = function appendRecord(payload) {
    ledger.refreshIfFileChanged();
    if (ledger.missing) ledger.ensureInitialized(payload.createdAt);
    if (!ledger.available) throw Object.assign(new Error(`receipt ledger unavailable: ${ledger.reason}`), { code: 'deletion_ledger_unavailable' });
    const last = ledger.records[ledger.records.length - 1];
    const line = encodeLedgerLine({ recordType: RECEIPT_LEDGER_RECORD_TYPE, ledgerVersion: RECEIPT_LEDGER_VERSION, ...payload }, last.seq + 1, last.checksum);
    const validation = validateReceiptRows([...ledger.records, line.row]);
    if (!validation.ok) throw new Error(`receipt ledger row invalid: ${validation.errors.join(';')}`);
    appendLineDurable(filePath, `${canonicalJsonStrict(line.row)}\n`);
    ledger.statSig = null;
    ledger.reason = 'not_loaded';
    ledger.refreshIfFileChanged();
    return line.row;
  };

  ledger.recordReceipt = function recordReceipt(entry) {
    const e = isPlainObject(entry) ? entry : {};
    const serverFirstSeenAt = isSafeTime(e.serverFirstSeenAt) ? e.serverFirstSeenAt : _localNow(nowFn);
    const payload = omitUndefinedKeys({
      event: 'receipt',
      receiptKind: e.receiptKind,
      targetKey: safeStr(e.targetKey, 512),
      clientItemId: safeStr(e.clientItemId, 256),
      requestId: safeStr(e.requestId, 256),
      operationId: safeStr(e.operationId, 160),
      domain: normalizeDomainValue(e.domain),
      idempotencyKeyHash: safeStr(e.idempotencyKeyHash, 256),
      requestHash: safeStr(e.requestHash, 256),
      serverFirstSeenAt,
      stagingReceivedAt: isSafeTime(e.stagingReceivedAt) ? e.stagingReceivedAt : undefined,
    });
    return ledger.appendRecord(payload);
  };

  ledger.addPin = function addPin(pin) {
    const p = isPlainObject(pin) ? pin : {};
    if (!isSafeTime(p.until)) {
      throw Object.assign(new Error('addPin requires safe integer until'), { code: 'deletion_ledger_unavailable' });
    }
    const createdAt = isSafeTime(p.createdAt) ? p.createdAt : _localNow(nowFn);
    const payload = omitUndefinedKeys({
      event: 'pin',
      pinId: safeStr(p.pinId, 160),
      targetKey: safeStr(p.targetKey, 512),
      clientItemId: safeStr(p.clientItemId, 256),
      requestId: safeStr(p.requestId, 256),
      owner: safeStr(p.owner, 160),
      note: safeStr(p.note, 512),
      createdAt,
      until: p.until,
    });
    return ledger.appendRecord(payload);
  };

  ledger.releasePin = function releasePin(pinId, releasedAt) {
    const payload = {
      event: 'pin_release',
      pinId: safeStr(pinId, 160),
      releasedAt: isSafeTime(releasedAt) ? releasedAt : _localNow(nowFn),
    };
    return ledger.appendRecord(payload);
  };

  ledger.receiptsFor = function receiptsFor(criteria) {
    ledger.refreshIfFileChanged();
    if (!ledger.available) return [];
    return ledger.receipts.filter((record) => receiptMatchesCriteria(record, criteria));
  };

  ledger.hasReceipt = function hasReceipt(criteria) {
    return ledger.receiptsFor(criteria).length > 0;
  };

  ledger.earliestServerFirstSeen = function earliestServerFirstSeen(criteria) {
    const matches = ledger.receiptsFor(criteria);
    if (matches.length === 0) return undefined;
    let min = matches[0].serverFirstSeenAt;
    for (const record of matches) if (record.serverFirstSeenAt < min) min = record.serverFirstSeenAt;
    return min;
  };

  ledger.latestServerFirstSeen = function latestServerFirstSeen(criteria) {
    const matches = ledger.receiptsFor(criteria);
    if (matches.length === 0) return undefined;
    let max = matches[0].serverFirstSeenAt;
    for (const record of matches) if (record.serverFirstSeenAt > max) max = record.serverFirstSeenAt;
    return max;
  };

  ledger.unreleasedPins = function unreleasedPins() {
    ledger.refreshIfFileChanged();
    if (!ledger.available) return [];
    return ledger.pins.filter((pin) => !pin.released);
  };

  ledger.activePins = function activePins(now = _localNow(nowFn)) {
    return ledger.unreleasedPins().filter((pin) => pin.until > now);
  };

  ledger.expiredUnreclaimedPins = function expiredUnreclaimedPins(now = _localNow(nowFn)) {
    return ledger.unreleasedPins().filter((pin) => pin.until <= now);
  };

  ledger.summary = function summary() {
    ledger.refreshIfFileChanged();
    const s = summarizeReceiptRecords(ledger.records);
    return {
      available: ledger.available,
      reason: ledger.reason,
      receiptCount: s.receiptCount,
      pinCount: s.pinCount,
      releasedPinCount: s.releasedPinCount,
      unreclaimedPinCount: s.unreclaimedPinCount,
    };
  };

  return ledger;
}

export function readCapabilityReceiptLedger(dataDir) {
  const ledger = createCapabilityReceiptLedger({ dataDir });
  ledger.refreshIfFileChanged();
  return ledger;
}

