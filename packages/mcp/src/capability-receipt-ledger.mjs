// Durable CapabilityReceiptLedger + cross-process pin/lease metadata.
//
// `capability-receipt-ledger.jsonl` records:
// - receipts: `seen` persisted before any capability side effect and
//   `committed` persisted after a durable commit and before the response;
// - pin events: pin_acquire / pin_renew / pin_release / pin_reclaim with
//   holderId, refs, leaseTtlMs (default 300000ms, max 1800000ms) and
//   pinZombieGraceMs (24h).
//
// Query semantics follow the r12 contract:
// - time fields are epoch-ms safe integers; seq fields are safe integers and
//   are never compared with time fields;
// - no compaction sentinel: `hasCompaction:false, compactedBeforeCreatedAt:null,
//   compactedBeforeSeq:0`;
// - with compaction `compactedBeforeCreatedAt = T` is an inclusive deleted
//   boundary: `effectiveSince <= T` must return unknown, never none;
// - `none` requires a healthy ledger, consistent sentinel,
//   `effectiveSince >= coverageStart`, `!hasCompaction || effectiveSince > T`,
//   no retained matching seen/committed receipt, and no active or
//   expired-unreclaimed pin covering the queried keys;
// - corrupt/unreadable/retention-exhausted/compacted/pinned queries never
//   return none.

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  DurableJsonlLedger,
  DurableLedgerError,
  canonicalJsonStrict,
} from './ledger-jsonl.mjs';

export const CAPABILITY_RECEIPT_LEDGER_FILE = 'capability-receipt-ledger.jsonl';
export const CAPABILITY_RECEIPT_LEDGER_VERSION = 1;
export const CAPABILITY_RECEIPT_LEDGER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const CAPABILITY_RECEIPT_PIN_DEFAULT_TTL_MS = 300_000;
export const CAPABILITY_RECEIPT_PIN_MAX_TTL_MS = 1_800_000;
export const CAPABILITY_RECEIPT_PIN_ZOMBIE_GRACE_MS = 24 * 60 * 60 * 1000;
export const CAPABILITY_RECEIPT_MAX_REFS = 512;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;

export class ReceiptLedgerError extends Error {
  constructor(status, code, message, details, retryable = false) {
    super(message);
    this.name = 'ReceiptLedgerError';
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

function stringRefs(value, field, { strict = false } = {}) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    if (strict) throw new ReceiptLedgerError(422, 'validation_failed', `${field} 必须是字符串数组`, { field });
    return [];
  }
  const out = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > 256) {
      if (strict) throw new ReceiptLedgerError(422, 'validation_failed', `${field} 含非法值`, { field });
      continue;
    }
    if (!out.includes(entry)) out.push(entry);
    if (out.length >= CAPABILITY_RECEIPT_MAX_REFS) break;
  }
  return out;
}

export function validateReceiptLedgerRecord(record) {
  if (!isObject(record)) return 'ledger_invalid_record';
  if (record.ledgerVersion !== CAPABILITY_RECEIPT_LEDGER_VERSION) return 'ledger_invalid_version';
  if (record.recordType === 'meta') {
    if (!isSafeTime(record.ledgerCreatedAt)) return 'ledger_invalid_meta';
    if (typeof record.hasCompaction !== 'boolean') return 'ledger_invalid_meta';
    const t = record.compactedBeforeCreatedAt;
    if (t !== null && !isSafeTime(t)) return 'ledger_invalid_meta';
    if (typeof record.compactedBeforeSeq !== 'number' || !Number.isSafeInteger(record.compactedBeforeSeq)
      || record.compactedBeforeSeq < 0) return 'ledger_invalid_meta';
    const compacted = record.hasCompaction === true;
    if (compacted !== (t !== null) || compacted !== (record.compactedBeforeSeq > 0)) {
      return 'ledger_invalid_compaction_sentinel';
    }
    return null;
  }
  if (record.recordType === 'receipt') {
    if (record.event !== 'seen' && record.event !== 'committed') return 'ledger_invalid_receipt';
    if (typeof record.requestId !== 'string' || record.requestId.length === 0 || record.requestId.length > 256) {
      return 'ledger_invalid_receipt';
    }
    if (!isSafeTime(record.createdAt) || !isSafeTime(record.seenAt)) return 'ledger_invalid_receipt';
    if (record.committedAt !== undefined && record.committedAt !== null && !isSafeTime(record.committedAt)) {
      return 'ledger_invalid_receipt';
    }
    if (record.expiresAt !== undefined && record.expiresAt !== null && !isSafeTime(record.expiresAt)) {
      return 'ledger_invalid_receipt';
    }
    if (record.clientItemIds !== undefined && !Array.isArray(record.clientItemIds)) return 'ledger_invalid_receipt';
    if (record.batchIds !== undefined && !Array.isArray(record.batchIds)) return 'ledger_invalid_receipt';
    if (record.capabilityMode !== 'b1' && record.capabilityMode !== 'legacy') return 'ledger_invalid_receipt';
    if (typeof record.route !== 'string' || record.route.length === 0) return 'ledger_invalid_receipt';
    if (typeof record.bodyHash !== 'string') return 'ledger_invalid_receipt';
    return null;
  }
  if (record.recordType === 'pin') {
    const allowedEvents = new Set(['pin_acquire', 'pin_renew', 'pin_release', 'pin_reclaim']);
    if (!allowedEvents.has(record.event)) return 'ledger_invalid_pin';
    if (typeof record.pinId !== 'string' || record.pinId.length === 0) return 'ledger_invalid_pin';
    if (typeof record.holderId !== 'string' || record.holderId.length === 0) return 'ledger_invalid_pin';
    if (!['sidecar', 'plugin', 'other'].includes(record.owner)) return 'ledger_invalid_pin';
    if (!isSafeTime(record.acquiredAt) || !isSafeTime(record.leaseExpiresAt)) return 'ledger_invalid_pin';
    if (typeof record.leaseTtlMs !== 'number' || !Number.isSafeInteger(record.leaseTtlMs) || record.leaseTtlMs <= 0) {
      return 'ledger_invalid_pin';
    }
    if (typeof record.renewalSeq !== 'number' || !Number.isSafeInteger(record.renewalSeq) || record.renewalSeq < 1) {
      return 'ledger_invalid_pin';
    }
    if (record.requestIds !== undefined && !Array.isArray(record.requestIds)) return 'ledger_invalid_pin';
    if (record.clientItemIds !== undefined && !Array.isArray(record.clientItemIds)) return 'ledger_invalid_pin';
    if (record.batchIds !== undefined && !Array.isArray(record.batchIds)) return 'ledger_invalid_pin';
    if (record.releasedAt !== undefined && record.releasedAt !== null && !isSafeTime(record.releasedAt)) {
      return 'ledger_invalid_pin';
    }
    if (record.reclaimedAt !== undefined && record.reclaimedAt !== null && !isSafeTime(record.reclaimedAt)) {
      return 'ledger_invalid_pin';
    }
    return null;
  }
  return 'ledger_invalid_record';
}

function receiptKeyRefsMatch(query, { requestId, clientItemIds, batchIds }) {
  if (query.requestIds.length > 0 && query.requestIds.includes(requestId)) return true;
  const cis = new Set(clientItemIds);
  for (const value of query.clientItemIds) if (cis.has(value)) return true;
  const bids = new Set(batchIds);
  for (const value of query.batchIds) if (bids.has(value)) return true;
  return false;
}

function pinMatchesKeys(pin, { requestIds, clientItemIds, batchIds }) {
  if (requestIds.length === 0 && clientItemIds.length === 0 && batchIds.length === 0) return false;
  if (requestIds.some((value) => pin.requestIds.includes(value))) return true;
  if (clientItemIds.some((value) => pin.clientItemIds.includes(value))) return true;
  if (batchIds.some((value) => pin.batchIds.includes(value))) return true;
  return false;
}

export class CapabilityReceiptLedger {
  constructor(options = {}) {
    if (!options.dataDir && !options.filePath && !options.ledgerPath) {
      throw new TypeError('CapabilityReceiptLedger requires dataDir or filePath');
    }
    this.dataDir = options.dataDir ?? null;
    this.filePath = options.filePath ?? options.ledgerPath
      ?? join(options.dataDir, CAPABILITY_RECEIPT_LEDGER_FILE);
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.retentionMs = Number.isSafeInteger(options.retentionMs) && options.retentionMs > 0
      ? options.retentionMs
      : CAPABILITY_RECEIPT_LEDGER_RETENTION_MS;
    this.zombieGraceMs = Number.isSafeInteger(options.zombieGraceMs) && options.zombieGraceMs >= 0
      ? options.zombieGraceMs
      : CAPABILITY_RECEIPT_PIN_ZOMBIE_GRACE_MS;
    this.capabilityRefPredicate = typeof options.capabilityRefPredicate === 'function'
      ? options.capabilityRefPredicate
      : null;
    this.ledger = new DurableJsonlLedger({
      filePath: this.filePath,
      now: this.now,
      validateRecord: validateReceiptLedgerRecord,
      ...(options.rotateBytes !== undefined ? { rotateBytes: options.rotateBytes } : {}),
    });
    this.initialized = false;
    this.initPromise = null;
    this.compacting = false;
    this.maintenanceError = null;
    this.pinReclaimedExpired = 0;
    this.compactQueue = Promise.resolve();
    this._receiptsCache = null;
  }

  _serializeCompact(operation) {
    const run = this.compactQueue.then(operation, operation);
    this.compactQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  get unavailableReason() {
    return this.ledger.unavailableReason;
  }

  get available() {
    return this.initialized && this.ledger.available;
  }

  status() {
    return {
      ...this.ledger.status(),
      ledgerCreatedAt: this.ledger.meta?.ledgerCreatedAt ?? null,
      hasCompaction: this.ledger.meta?.hasCompaction === true,
      compactedBeforeCreatedAt: this.ledger.meta?.compactedBeforeCreatedAt ?? null,
      compactedBeforeSeq: this.ledger.meta?.compactedBeforeSeq ?? 0,
      pinReclaimedExpired: this.pinReclaimedExpired,
      maintenanceError: this.maintenanceError,
    };
  }

  _buildMeta(patch = {}) {
    const existing = this.ledger.meta ?? {};
    const led = this.now();
    return {
      recordType: 'meta',
      ledgerVersion: CAPABILITY_RECEIPT_LEDGER_VERSION,
      ledgerCreatedAt: existing.ledgerCreatedAt ?? led,
      hasCompaction: existing.hasCompaction === true,
      compactedBeforeCreatedAt: existing.hasCompaction === true ? existing.compactedBeforeCreatedAt ?? null : null,
      compactedBeforeSeq: existing.hasCompaction === true ? existing.compactedBeforeSeq ?? 0 : 0,
      ...patch,
    };
  }

  async init() {
    if (this.initialized) {
      if (!this.ledger.available) return { ok: false, state: 'unavailable', unavailableReason: this.ledger.unavailableReason };
      return { ok: true, state: 'healthy', unavailableReason: null };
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
          await this.ledger.rewrite({ records: this.ledger.records, meta: this._buildMeta() });
        } catch (error) {
          this.maintenanceError = error?.code ?? 'ledger_init_failed';
          this.initialized = true;
          return { ok: false, state: 'unavailable', unavailableReason: 'ledger_unavailable' };
        }
      }
      this.initialized = true;
      return { ok: true, state: 'healthy', unavailableReason: null };
    })().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  async _ensureReady() {
    if (!this.initialized) await this.init();
    if (!this.ledger.available) {
      throw new ReceiptLedgerError(503, 'receipt_ledger_unavailable', 'CapabilityReceiptLedger 不可用', undefined, true);
    }
    if (!this.ledger.meta) {
      await this.ledger.rewrite({ records: this.ledger.records, meta: this._buildMeta() });
    }
  }

  _foldReceiptRecord(map, record) {
    if (record.recordType !== 'receipt') return;
    let entry = map.get(record.requestId);
    if (!entry) {
      entry = {
        requestId: record.requestId,
        clientItemIds: [],
        batchIds: [],
        createdAt: record.createdAt,
        createdAtByBodyHash: new Map(),
        expiresAt: record.expiresAt ?? null,
        seen: null,
        committed: null,
        latestSeq: record.seq,
      };
      map.set(record.requestId, entry);
    }
    entry.createdAt = Math.min(entry.createdAt, record.createdAt);
    entry.latestSeq = Math.max(entry.latestSeq, record.seq);
    if (record.expiresAt !== undefined && record.expiresAt !== null) {
      entry.expiresAt = entry.expiresAt === null ? record.expiresAt : Math.max(entry.expiresAt, record.expiresAt);
    }
    for (const value of record.clientItemIds ?? []) {
      if (!entry.clientItemIds.includes(value)) entry.clientItemIds.push(value);
    }
    for (const value of record.batchIds ?? []) {
      if (!entry.batchIds.includes(value)) entry.batchIds.push(value);
    }
    if (record.event === 'seen') entry.seen = record;
    if (record.event === 'committed') entry.committed = record;
    if (record.event === 'seen' || record.event === 'committed') {
      const at = isSafeTime(record.createdAt) ? record.createdAt : record.seenAt;
      if (isSafeTime(at)) {
        const bodyHash = typeof record.bodyHash === 'string' ? record.bodyHash : '';
        const previous = entry.createdAtByBodyHash.get(bodyHash);
        if (previous === undefined || at < previous) entry.createdAtByBodyHash.set(bodyHash, at);
      }
    }
  }

  _receiptsByRequest() {
    const records = this.ledger.records;
    const cached = this._receiptsCache;
    let map;
    let startIndex = 0;
    if (cached
      && cached.recordsRef === records
      && records.length >= cached.length
      && (cached.length === 0 || records[cached.length - 1]?.checksum === cached.lastChecksum)) {
      map = cached.map;
      startIndex = cached.length;
    } else {
      map = new Map();
    }
    for (let index = startIndex; index < records.length; index += 1) {
      this._foldReceiptRecord(map, records[index]);
    }
    this._receiptsCache = {
      recordsRef: records,
      length: records.length,
      lastChecksum: records.length > 0 ? records[records.length - 1]?.checksum ?? null : null,
      map,
    };
    return map;
  }

  requestCreatedAt(requestId, bodyHash) {
    if (typeof requestId !== 'string' || requestId.length === 0) return null;
    const entry = this._receiptsByRequest().get(requestId);
    if (!entry) return null;
    if (typeof bodyHash === 'string' && bodyHash.length > 0) {
      return entry.createdAtByBodyHash.get(bodyHash) ?? null;
    }
    return entry.createdAt ?? null;
  }

  _receiptSummary(entry) {
    const status = entry.committed ? 'committed' : 'seen';
    return {
      requestId: entry.requestId,
      status,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
      seenAt: entry.seen?.seenAt ?? null,
      committedAt: entry.committed?.committedAt ?? entry.committed?.seenAt ?? null,
      clientItemIds: [...entry.clientItemIds],
      batchIds: [...entry.batchIds],
      route: (entry.committed ?? entry.seen)?.route ?? null,
      actor: (entry.committed ?? entry.seen)?.actor ?? null,
      capabilityMode: (entry.committed ?? entry.seen)?.capabilityMode ?? null,
      seq: entry.latestSeq,
    };
  }

  _pins(now) {
    const pins = new Map();
    for (const record of this.ledger.records) {
      if (record.recordType !== 'pin') continue;
      let pin = pins.get(record.pinId);
      if (!pin) {
        pin = {
          pinId: record.pinId,
          owner: record.owner,
          holderId: record.holderId,
          requestIds: [],
          clientItemIds: [],
          batchIds: [],
          leaseTtlMs: record.leaseTtlMs,
          acquiredAt: record.acquiredAt,
          leaseExpiresAt: record.leaseExpiresAt,
          renewalSeq: record.renewalSeq,
          releasedAt: null,
          reclaimedAt: null,
          lastSeq: record.seq,
        };
        pins.set(record.pinId, pin);
      }
      pin.owner = record.owner ?? pin.owner;
      pin.holderId = record.holderId ?? pin.holderId;
      pin.leaseTtlMs = record.leaseTtlMs ?? pin.leaseTtlMs;
      pin.leaseExpiresAt = record.leaseExpiresAt ?? pin.leaseExpiresAt;
      pin.renewalSeq = record.renewalSeq ?? pin.renewalSeq;
      pin.lastSeq = Math.max(pin.lastSeq, record.seq);
      for (const value of record.requestIds ?? []) if (!pin.requestIds.includes(value)) pin.requestIds.push(value);
      for (const value of record.clientItemIds ?? []) if (!pin.clientItemIds.includes(value)) pin.clientItemIds.push(value);
      for (const value of record.batchIds ?? []) if (!pin.batchIds.includes(value)) pin.batchIds.push(value);
      if (record.event === 'pin_acquire') {
        pin.unreleased = true;
        pin.requestIds = [...new Set([...pin.requestIds, ...(record.requestIds ?? [])])];
        pin.clientItemIds = [...new Set([...pin.clientItemIds, ...(record.clientItemIds ?? [])])];
        pin.batchIds = [...new Set([...pin.batchIds, ...(record.batchIds ?? [])])];
      } else if (record.event === 'pin_renew') {
        pin.renewalSeq = record.renewalSeq;
        pin.leaseExpiresAt = record.leaseExpiresAt;
      } else if (record.event === 'pin_release') {
        pin.releasedAt = record.releasedAt ?? now;
      } else if (record.event === 'pin_reclaim') {
        pin.reclaimedAt = record.reclaimedAt ?? now;
      }
    }
    for (const pin of pins.values()) {
      if (pin.reclaimedAt !== null) pin.status = 'reclaimed';
      else if (pin.releasedAt !== null) pin.status = 'released';
      else if (now <= pin.leaseExpiresAt) pin.status = 'active';
      else pin.status = 'expired';
    }
    return pins;
  }

  _pinView(pin) {
    return {
      pinId: pin.pinId,
      owner: pin.owner,
      holderId: pin.holderId,
      requestIds: [...pin.requestIds],
      clientItemIds: [...pin.clientItemIds],
      batchIds: [...pin.batchIds],
      leaseTtlMs: pin.leaseTtlMs,
      acquiredAt: pin.acquiredAt,
      leaseExpiresAt: pin.leaseExpiresAt,
      renewalSeq: pin.renewalSeq,
      releasedAt: pin.releasedAt,
      reclaimedAt: pin.reclaimedAt,
      status: pin.status,
      pinnedUntil: pin.status === 'active' ? pin.leaseExpiresAt : null,
    };
  }

  async _appendReceipt(entry) {
    const record = await this.ledger.append({
      recordType: 'receipt',
      ledgerVersion: CAPABILITY_RECEIPT_LEDGER_VERSION,
      ...entry,
    });
    await this._maybeAutoCompact();
    return record;
  }

  async _maybeAutoCompact() {
    if (this.ledger.fileBytes > this.ledger.rotateBytes) {
      try {
        await this.compact({ capabilityRefPredicate: this.capabilityRefPredicate ?? undefined });
      } catch (error) {
        this.maintenanceError = error?.code ?? 'auto_compact_failed';
      }
    }
  }

  async recordSeen(input) {
    await this._ensureReady();
    if (!isObject(input) || typeof input.requestId !== 'string' || input.requestId.length === 0) {
      throw new ReceiptLedgerError(422, 'validation_failed', 'requestId 必填', { field: 'requestId' });
    }
    const now = isSafeTime(input.now) ? input.now : this.now();
    const existing = this._receiptsByRequest().get(input.requestId);
    if (existing) {
      return { appended: false, duplicate: true, record: existing.committed ?? existing.seen, status: existing.committed ? 'committed' : 'seen' };
    }
    const record = await this._appendReceipt({
      event: 'seen',
      requestId: input.requestId,
      clientItemIds: stringRefs(input.clientItemIds, 'clientItemIds'),
      batchIds: stringRefs(input.batchIds, 'batchIds'),
      actor: typeof input.actor === 'string' ? input.actor.slice(0, 160) : 'unknown',
      route: typeof input.route === 'string' && input.route.length > 0 ? input.route.slice(0, 64) : '/write',
      bodyHash: typeof input.bodyHash === 'string' ? input.bodyHash : '',
      capabilityMode: input.capabilityMode === 'b1' ? 'b1' : 'legacy',
      createdAt: now,
      seenAt: now,
      expiresAt: now + this.retentionMs,
    });
    return { appended: true, duplicate: false, record, status: 'seen' };
  }

  async recordCommitted(input) {
    await this._ensureReady();
    if (!isObject(input) || typeof input.requestId !== 'string' || input.requestId.length === 0) {
      throw new ReceiptLedgerError(422, 'validation_failed', 'requestId 必填', { field: 'requestId' });
    }
    const now = isSafeTime(input.now) ? input.now : this.now();
    const existing = this._receiptsByRequest().get(input.requestId);
    if (existing?.committed) {
      return { appended: false, duplicate: true, record: existing.committed, status: 'committed' };
    }
    const createdAt = existing?.createdAt ?? now;
    const mergedClientIds = [...new Set([
      ...(existing?.clientItemIds ?? []),
      ...stringRefs(input.clientItemIds, 'clientItemIds'),
    ])];
    const mergedBatchIds = [...new Set([
      ...(existing?.batchIds ?? []),
      ...stringRefs(input.batchIds, 'batchIds'),
    ])];
    const record = await this._appendReceipt({
      event: 'committed',
      requestId: input.requestId,
      clientItemIds: mergedClientIds,
      batchIds: mergedBatchIds,
      actor: typeof input.actor === 'string' ? input.actor.slice(0, 160) : (existing?.seen?.actor ?? 'unknown'),
      route: typeof input.route === 'string' && input.route.length > 0
        ? input.route.slice(0, 64)
        : (existing?.seen?.route ?? '/write'),
      bodyHash: typeof input.bodyHash === 'string'
        ? input.bodyHash
        : (existing?.seen?.bodyHash ?? ''),
      capabilityMode: input.capabilityMode === 'b1'
        ? 'b1'
        : (input.capabilityMode === 'legacy' ? 'legacy' : (existing?.seen?.capabilityMode ?? 'legacy')),
      capabilityResultDigest: typeof input.capabilityResultDigest === 'string'
        ? input.capabilityResultDigest.slice(0, 128)
        : undefined,
      createdAt,
      seenAt: existing?.seen?.seenAt ?? createdAt,
      committedAt: now,
      expiresAt: existing?.expiresAt ?? (createdAt + this.retentionMs),
    });
    return { appended: true, duplicate: false, record, status: 'committed' };
  }

  _resolveQueryInput(input, now) {
    const requestIds = stringRefs(input?.requestIds, 'requestIds', { strict: true });
    const clientItemIds = stringRefs(input?.clientItemIds, 'clientItemIds', { strict: true });
    const batchIds = stringRefs(input?.batchIds, 'batchIds', { strict: true });
    let requestedSince = null;
    if (input?.since !== undefined && input?.since !== null) {
      if (!isSafeTime(input.since) || input.since > now) {
        throw new ReceiptLedgerError(422, 'invalid_since', 'since 必须是 0..now 的安全整数', { field: 'since' });
      }
      requestedSince = input.since;
    }
    return { requestIds, clientItemIds, batchIds, requestedSince };
  }

  async _appendPinEvent(fields) {
    await this._ensureReady();
    return this.ledger.append({
      recordType: 'pin',
      ledgerVersion: CAPABILITY_RECEIPT_LEDGER_VERSION,
      ...fields,
    });
  }

  _validatePinRefs(params) {
    const requestIds = stringRefs(params.requestIds, 'requestIds', { strict: true });
    const clientItemIds = stringRefs(params.clientItemIds, 'clientItemIds', { strict: true });
    const batchIds = stringRefs(params.batchIds, 'batchIds', { strict: true });
    return { requestIds, clientItemIds, batchIds };
  }

  _normalizeLeaseTtl(value, fallback) {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
      throw new ReceiptLedgerError(422, 'validation_failed', 'leaseTtlMs 必须是正整数', { field: 'leaseTtlMs' });
    }
    return Math.min(value, CAPABILITY_RECEIPT_PIN_MAX_TTL_MS);
  }

  async pin(params = {}, options = {}) {
    const action = params.action;
    await this._ensureReady();
    const now = isSafeTime(options.now) ? options.now : this.now();
    if (action === 'acquire') {
      const refs = this._validatePinRefs(params);
      if (refs.requestIds.length === 0 && refs.clientItemIds.length === 0 && refs.batchIds.length === 0) {
        throw new ReceiptLedgerError(422, 'validation_failed', 'pin 至少需要一个 ref', { field: 'refs' });
      }
      if (typeof params.holderId !== 'string' || params.holderId.length === 0 || params.holderId.length > 128) {
        throw new ReceiptLedgerError(422, 'validation_failed', 'holderId 必填', { field: 'holderId' });
      }
      const owner = ['sidecar', 'plugin', 'other'].includes(params.owner) ? params.owner : 'other';
      const leaseTtlMs = this._normalizeLeaseTtl(params.leaseTtlMs, CAPABILITY_RECEIPT_PIN_DEFAULT_TTL_MS);
      const pinId = typeof params.pinId === 'string' && params.pinId.length > 0 && params.pinId.length <= 128
        ? params.pinId
        : `pin_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
      if (this._pins(now).has(pinId)) {
        throw new ReceiptLedgerError(409, 'pin_conflict', 'pinId 已存在', { pinId });
      }
      const leaseExpiresAt = now + leaseTtlMs;
      await this._appendPinEvent({
        event: 'pin_acquire',
        pinId,
        owner,
        holderId: params.holderId,
        requestIds: refs.requestIds,
        clientItemIds: refs.clientItemIds,
        batchIds: refs.batchIds,
        leaseTtlMs,
        acquiredAt: now,
        leaseExpiresAt,
        renewalSeq: 1,
      });
      const pin = this._pins(now).get(pinId);
      return { status: 'active', ...this._pinView(pin) };
    }
    if (action === 'renew') {
      if (typeof params.pinId !== 'string' || params.pinId.length === 0) {
        throw new ReceiptLedgerError(422, 'validation_failed', 'pinId 必填', { field: 'pinId' });
      }
      if (typeof params.holderId !== 'string' || params.holderId.length === 0) {
        throw new ReceiptLedgerError(422, 'validation_failed', 'holderId 必填', { field: 'holderId' });
      }
      const pin = this._pins(now).get(params.pinId);
      if (!pin) throw new ReceiptLedgerError(404, 'pin_not_found', 'pin 不存在', { pinId: params.pinId });
      if (pin.holderId !== params.holderId) {
        throw new ReceiptLedgerError(403, 'forbidden_scope', '只有 holder 可以续租 pin', { pinId: params.pinId });
      }
      if (pin.status === 'released') throw new ReceiptLedgerError(409, 'pin_released', 'pin 已释放', { pinId: params.pinId });
      if (pin.status === 'reclaimed') throw new ReceiptLedgerError(409, 'pin_reclaimed', 'pin 已回收', { pinId: params.pinId });
      if (pin.status === 'expired') throw new ReceiptLedgerError(409, 'pin_expired', 'pin 已过期', { pinId: params.pinId });
      const leaseTtlMs = this._normalizeLeaseTtl(params.leaseTtlMs, pin.leaseTtlMs);
      const leaseExpiresAt = Math.max(pin.leaseExpiresAt, now + leaseTtlMs);
      const renewalSeq = pin.renewalSeq + 1;
      await this._appendPinEvent({
        event: 'pin_renew',
        pinId: pin.pinId,
        owner: pin.owner,
        holderId: pin.holderId,
        requestIds: pin.requestIds,
        clientItemIds: pin.clientItemIds,
        batchIds: pin.batchIds,
        leaseTtlMs,
        acquiredAt: pin.acquiredAt,
        leaseExpiresAt,
        renewalSeq,
      });
      const updated = this._pins(now).get(pin.pinId);
      return { status: updated.status, ...this._pinView(updated) };
    }
    if (action === 'release') {
      if (typeof params.pinId !== 'string' || params.pinId.length === 0) {
        throw new ReceiptLedgerError(422, 'validation_failed', 'pinId 必填', { field: 'pinId' });
      }
      if (typeof params.holderId !== 'string' || params.holderId.length === 0) {
        throw new ReceiptLedgerError(422, 'validation_failed', 'holderId 必填', { field: 'holderId' });
      }
      const pin = this._pins(now).get(params.pinId);
      if (!pin) throw new ReceiptLedgerError(404, 'pin_not_found', 'pin 不存在', { pinId: params.pinId });
      if (params.holderId !== pin.holderId) {
        throw new ReceiptLedgerError(403, 'forbidden_scope', '只有 holder 可以释放 pin', { pinId: params.pinId });
      }
      if (pin.status === 'released') {
        return { status: 'released', ...this._pinView(pin) };
      }
      if (pin.status === 'reclaimed') {
        throw new ReceiptLedgerError(409, 'pin_reclaimed', 'pin 已回收', { pinId: params.pinId });
      }
      await this._appendPinEvent({
        event: 'pin_release',
        pinId: pin.pinId,
        owner: pin.owner,
        holderId: pin.holderId,
        requestIds: pin.requestIds,
        clientItemIds: pin.clientItemIds,
        batchIds: pin.batchIds,
        leaseTtlMs: pin.leaseTtlMs,
        acquiredAt: pin.acquiredAt,
        leaseExpiresAt: pin.leaseExpiresAt,
        renewalSeq: pin.renewalSeq,
        releasedAt: now,
      });
      const updated = this._pins(now).get(pin.pinId);
      return { status: 'released', ...this._pinView(updated) };
    }
    if (action === 'query') {
      try {
        await this._sweepPins(now, options.capabilityRefPredicate ?? this.capabilityRefPredicate ?? undefined);
      } catch (error) {
        this.maintenanceError = error?.code ?? 'sweep_failed';
        throw new ReceiptLedgerError(503, 'receipt_ledger_unavailable', 'pin sweep 失败，fail-closed', undefined, true);
      }
      const pins = this._pins(now);
      const queryRefs = {
        requestIds: stringRefs(params.requestIds, 'requestIds'),
        clientItemIds: stringRefs(params.clientItemIds, 'clientItemIds'),
        batchIds: stringRefs(params.batchIds, 'batchIds'),
      };
      let list = [...pins.values()];
      if (typeof params.pinId === 'string' && params.pinId.length > 0) {
        list = list.filter((pin) => pin.pinId === params.pinId);
      } else if (queryRefs.requestIds.length > 0 || queryRefs.clientItemIds.length > 0 || queryRefs.batchIds.length > 0) {
        list = list.filter((pin) => pinMatchesKeys(pin, queryRefs));
      }
      const views = list.map((pin) => this._pinView(pin));
      const active = views.filter((pin) => pin.status === 'active');
      return {
        pins: views,
        activePins: active.length,
        pinnedUntil: active.reduce((max, pin) => Math.max(max, pin.leaseExpiresAt ?? 0), 0) || null,
      };
    }
    if (action === 'reclaim') {
      const swept = await this._sweepPins(now, options.capabilityRefPredicate ?? this.capabilityRefPredicate ?? undefined);
      const pin = typeof params.pinId === 'string' ? this._pins(now).get(params.pinId) : null;
      return {
        ...swept,
        ...(pin ? { pin: this._pinView(pin) } : {}),
      };
    }
    throw new ReceiptLedgerError(422, 'validation_failed', '未知 pin action', { field: 'action' });
  }

  async _sweepPins(now, capabilityRefPredicate) {
    const pins = this._pins(now);
    const reclaimed = [];
    for (const pin of pins.values()) {
      if (pin.status !== 'expired') continue;
      const pastGrace = now - pin.leaseExpiresAt >= this.zombieGraceMs;
      if (!pastGrace) continue;
      let hasRefs = false;
      if (typeof capabilityRefPredicate === 'function') {
        try {
          hasRefs = capabilityRefPredicate(this._pinView(pin)) === true;
        } catch {
          hasRefs = true;
        }
      }
      if (hasRefs) continue;
      await this._appendPinEvent({
        event: 'pin_reclaim',
        pinId: pin.pinId,
        owner: pin.owner,
        holderId: pin.holderId,
        requestIds: pin.requestIds,
        clientItemIds: pin.clientItemIds,
        batchIds: pin.batchIds,
        leaseTtlMs: pin.leaseTtlMs,
        acquiredAt: pin.acquiredAt,
        leaseExpiresAt: pin.leaseExpiresAt,
        renewalSeq: pin.renewalSeq,
        reclaimedAt: now,
      });
      this.pinReclaimedExpired += 1;
      reclaimed.push(pin.pinId);
    }
    return { reclaimed, pinnedUntil: this._activePinnedUntil(now) };
  }

  _activePinnedUntil(now) {
    let until = null;
    for (const pin of this._pins(now).values()) {
      if (pin.status !== 'active' && pin.status !== 'expired') continue;
      if (until === null || pin.leaseExpiresAt > until) until = pin.leaseExpiresAt;
    }
    return until;
  }

  async sweepPins({ now, capabilityRefPredicate } = {}) {
    const at = isSafeTime(now) ? now : this.now();
    if (!this.initialized) await this.init();
    if (!this.ledger.available) {
      return { reclaimed: [], pinnedUntil: null, unavailable: true };
    }
    try {
      return await this._sweepPins(at, capabilityRefPredicate);
    } catch (error) {
      this.maintenanceError = error?.code ?? 'sweep_failed';
      return { reclaimed: [], pinnedUntil: null, unavailable: true };
    }
  }

  async query(input = {}, options = {}) {
    if (!this.initialized) await this.init();
    const now = isSafeTime(options.now) ? options.now : this.now();
    const queryRefs = this._resolveQueryInput(input, now);
    if (!this.ledger.available || !this.ledger.meta) {
      return {
        status: 'unavailable',
        items: [],
        queryWindow: null,
        pins: [],
        pinnedUntil: null,
        ledgerState: 'unavailable',
        reason: this.ledger.unavailableReason ?? 'ledger_unavailable',
      };
    }
    if (options.autoReclaim !== false) {
      try {
        await this._sweepPins(now, options.capabilityRefPredicate ?? this.capabilityRefPredicate ?? undefined);
      } catch (error) {
        this.maintenanceError = error?.code ?? 'sweep_failed';
        return {
          status: 'unavailable',
          items: [],
          queryWindow: null,
          pins: [],
          pinnedUntil: null,
          ledgerState: 'unavailable',
          reason: 'ledger_maintenance_failed',
        };
      }
    }
    const meta = this.ledger.meta;
    const ledgerCreatedAt = meta.ledgerCreatedAt;
    const hasCompaction = meta.hasCompaction === true;
    const compactedBeforeCreatedAt = hasCompaction ? meta.compactedBeforeCreatedAt : null;
    const compactedBeforeSeq = hasCompaction ? meta.compactedBeforeSeq : 0;
    const sentinelValid = hasCompaction === (compactedBeforeCreatedAt !== null)
      && hasCompaction === (compactedBeforeSeq > 0);
    if (!sentinelValid) {
      return {
        status: 'unavailable',
        items: [],
        queryWindow: null,
        pins: [],
        pinnedUntil: null,
        ledgerState: 'unavailable',
        reason: 'ledger_invalid_compaction_sentinel',
      };
    }
    const retentionWatermark = Math.max(ledgerCreatedAt, now - this.retentionMs);
    let coverageStart;
    if (hasCompaction) {
      const t = compactedBeforeCreatedAt;
      coverageStart = t >= MAX_SAFE_INTEGER
        ? MAX_SAFE_INTEGER
        : Math.max(ledgerCreatedAt, retentionWatermark, t + 1);
    } else {
      coverageStart = Math.max(ledgerCreatedAt, retentionWatermark);
    }
    const coverageEnd = now;
    const requestedSince = queryRefs.requestedSince;
    const effectiveSince = requestedSince === null ? ledgerCreatedAt : Math.max(requestedSince, ledgerCreatedAt);
    const queryWindow = {
      requestedSince,
      effectiveSince,
      ledgerCreatedAt,
      retentionWatermark,
      hasCompaction,
      compactedBeforeCreatedAt: hasCompaction ? compactedBeforeCreatedAt : null,
      compactedBeforeSeq: hasCompaction ? compactedBeforeSeq : 0,
      coverageStart,
      coverageEnd,
    };
    const receipts = this._receiptsByRequest();
    const items = [];
    let matchedCommitted = false;
    let matchedSeen = false;
    for (const entry of receipts.values()) {
      if (entry.createdAt < effectiveSince) continue;
      if (!receiptKeyRefsMatch(queryRefs, entry)) continue;
      const summary = this._receiptSummary(entry);
      items.push(summary);
      if (summary.status === 'committed') matchedCommitted = true;
      else matchedSeen = true;
    }
    const pins = this._pins(now);
    const hasQueryKeys = queryRefs.requestIds.length > 0
      || queryRefs.clientItemIds.length > 0
      || queryRefs.batchIds.length > 0;
    const relevantPins = hasQueryKeys
      ? [...pins.values()].filter((pin) => pinMatchesKeys(pin, queryRefs)).map((pin) => this._pinView(pin))
      : [];
    const blockingPins = relevantPins.filter((pin) => pin.status === 'active' || pin.status === 'expired');
    const pinnedUntil = blockingPins.length > 0
      ? blockingPins.reduce((max, pin) => Math.max(max, pin.leaseExpiresAt ?? 0), 0)
      : null;
    if (matchedCommitted) {
      return { status: 'committed', items, queryWindow, pins: relevantPins, pinnedUntil, ledgerState: 'healthy' };
    }
    if (matchedSeen) {
      return { status: 'seen', items, queryWindow, pins: relevantPins, pinnedUntil, ledgerState: 'healthy' };
    }
    if (this.compacting) {
      return {
        status: 'unknown', items, queryWindow, pins: relevantPins, pinnedUntil,
        ledgerState: 'healthy', reason: 'ledger_compacting',
      };
    }
    if (blockingPins.length > 0) {
      return {
        status: 'unknown', items, queryWindow, pins: relevantPins, pinnedUntil,
        ledgerState: 'healthy', reason: 'pinned',
      };
    }
    const refPredicate = options.capabilityRefPredicate ?? this.capabilityRefPredicate ?? null;
    if (typeof refPredicate === 'function' && hasQueryKeys) {
      let referenced = false;
      try {
        referenced = refPredicate({
          requestIds: queryRefs.requestIds,
          clientItemIds: queryRefs.clientItemIds,
          batchIds: queryRefs.batchIds,
        }) === true;
      } catch {
        return {
          status: 'unknown', items, queryWindow, pins: relevantPins, pinnedUntil,
          ledgerState: 'healthy', reason: 'capability_refs_uncertain',
        };
      }
      if (referenced) {
        return {
          status: 'unknown', items, queryWindow, pins: relevantPins, pinnedUntil,
          ledgerState: 'healthy', reason: 'capability_refs',
        };
      }
    }
    if (effectiveSince < coverageStart) {
      return {
        status: 'unknown', items, queryWindow, pins: relevantPins, pinnedUntil,
        ledgerState: 'healthy', reason: 'coverage_window',
      };
    }
    if (hasCompaction) {
      const t = compactedBeforeCreatedAt;
      if (t >= MAX_SAFE_INTEGER || effectiveSince <= t) {
        return {
          status: 'unknown', items, queryWindow, pins: relevantPins, pinnedUntil,
          ledgerState: 'healthy', reason: 'compaction_boundary',
        };
      }
    }
    if (effectiveSince < retentionWatermark) {
      return {
        status: 'unknown', items, queryWindow, pins: relevantPins, pinnedUntil,
        ledgerState: 'healthy', reason: 'retention_exhausted',
      };
    }
    if (effectiveSince > coverageEnd) {
      return {
        status: 'unknown', items, queryWindow, pins: relevantPins, pinnedUntil,
        ledgerState: 'healthy', reason: 'since_in_future',
      };
    }
    return { status: 'none', items, queryWindow, pins: relevantPins, pinnedUntil, ledgerState: 'healthy' };
  }

  async compact({ now, capabilityRefPredicate } = {}) {
    if (!this.initialized) await this.init();
    const at = isSafeTime(now) ? now : this.now();
    if (!this.ledger.available || !this.ledger.meta) {
      throw new ReceiptLedgerError(503, 'receipt_ledger_unavailable', 'CapabilityReceiptLedger 不可用', undefined, true);
    }
    return this._serializeCompact(async () => {
      this.compacting = true;
      try {
        const refPredicate = capabilityRefPredicate ?? this.capabilityRefPredicate ?? null;
        await this._sweepPins(at, refPredicate ?? undefined);
        const meta = this.ledger.meta;
        const retentionWatermark = Math.max(meta.ledgerCreatedAt, at - this.retentionMs);
        const pins = this._pins(at);
        const protecting = [...pins.values()].filter((pin) => pin.status === 'active' || pin.status === 'expired');
        const receipts = this._receiptsByRequest();
        const removeRequestIds = new Set();
        let maxDeletedCreatedAt = null;
        let maxDeletedSeq = 0;
        let predicateError = false;
        let protectedByRefs = 0;
        for (const entry of receipts.values()) {
          if (entry.createdAt >= retentionWatermark) continue;
          const matchesPin = protecting.some((pin) => pinMatchesKeys(pin, {
            requestIds: [entry.requestId],
            clientItemIds: entry.clientItemIds,
            batchIds: entry.batchIds,
          }));
          if (matchesPin) continue;
          if (typeof refPredicate === 'function') {
            let referenced = false;
            try {
              referenced = refPredicate({
                requestIds: [entry.requestId],
                clientItemIds: entry.clientItemIds,
                batchIds: entry.batchIds,
              }) === true;
            } catch {
              // Predicate uncertainty (corrupt/unreadable ledger) fails closed for
              // the whole compaction: never remove anything without proof.
              predicateError = true;
              break;
            }
            if (referenced) {
              // P1-1: skip only this protected receipt and keep compacting other
              // eligible expired entries; never break the whole pass on first hit.
              protectedByRefs += 1;
              continue;
            }
          }
          removeRequestIds.add(entry.requestId);
          if (maxDeletedCreatedAt === null || entry.createdAt > maxDeletedCreatedAt) {
            maxDeletedCreatedAt = entry.createdAt;
          }
          for (const record of this.ledger.records) {
            if (record.recordType !== 'receipt') continue;
            if (record.requestId !== entry.requestId) continue;
            if (record.seq > maxDeletedSeq) maxDeletedSeq = record.seq;
          }
        }
        if (predicateError) {
          return {
            compacted: false,
            removedReceipts: 0,
            records: this.ledger.records.length,
            meta: this.ledger.meta,
            blockedReason: 'capability_refs',
          };
        }
        if (removeRequestIds.size === 0) {
          return {
            compacted: false,
            removedReceipts: 0,
            records: this.ledger.records.length,
            meta: this.ledger.meta,
            ...(protectedByRefs > 0 ? { blockedReason: 'capability_refs', protectedByRefs } : {}),
          };
        }
        const retained = this.ledger.records
          .filter((record) => record.recordType !== 'receipt' || !removeRequestIds.has(record.requestId))
          .sort((a, b) => a.seq - b.seq)
          .map((record, index) => ({ ...record, seq: index + 1 }));
        const previousHas = meta.hasCompaction === true;
        const nextT = previousHas && meta.compactedBeforeCreatedAt !== null
          ? Math.max(meta.compactedBeforeCreatedAt, maxDeletedCreatedAt ?? meta.compactedBeforeCreatedAt)
          : maxDeletedCreatedAt;
        const nextSeq = Math.max(previousHas ? meta.compactedBeforeSeq : 0, maxDeletedSeq);
        const nextMeta = {
          ...this._buildMeta(),
          hasCompaction: true,
          compactedBeforeCreatedAt: nextT,
          compactedBeforeSeq: nextSeq,
        };
        // Validate sentinel before rewriting.
        if (nextT === null || nextSeq <= 0) {
          throw new ReceiptLedgerError(503, 'receipt_ledger_unavailable', 'compaction boundary invalid', undefined, true);
        }
        await this.ledger.rewrite({ records: retained, meta: nextMeta });
        return {
          compacted: true,
          removedReceipts: removeRequestIds.size,
          records: this.ledger.records.length,
          meta: this.ledger.meta,
        };
      } finally {
        this.compacting = false;
      }
    });
  }
}

export { DurableLedgerError };
export { canonicalJsonStrict };
