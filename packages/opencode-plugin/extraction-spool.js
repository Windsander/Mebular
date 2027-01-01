// Crash-safe bounded extraction spool/journal (PR-1 storage/codec layer).
//
// Scope for PR-1:
// - 19-state authoritative spool schema, transitions, capability-loss mapping,
//   metadata reserve, cycle clocks, crash-safe atomic writes (temp 0600 +
//   fsync + rename + parent-dir fsync), dead-letter audit, recovery/cleanup.
// - Candidates codec: canonical JSON `candidatesJson` or deterministic
//   `gzip+base64-v1` (level 9, mtime 0, XFL 0, OS 255, RFC1952, RFC4648 padded),
//   final-entry JSON serialized byte caps, canonical round-trip/hash validation.
// - NO host `/ingest` send chain, NO pre-send persistence trigger, NO
//   crash-after-send retry, NO `_fb` send/recovery transitions, NO WAL /
//   BatchLedger / CapabilityReceiptLedger. Without those ledgers PR-1 keeps
//   fallback_metadata/_fb fail-closed unknown within TTL/cycle/capacity and only
//   dead-letters on the ordinary TTL/cycle/capacity/corruption boundaries.

import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
import { constants as zlibConstants, deflateRawSync, gunzipSync } from 'node:zlib';
import { B1_REDACTION_POLICY_VERSION } from './redaction.js';

export const B1_SPOOL_SCHEMA = 1;
export const B1_SPOOL_DIR_NAME = 'opencode-plugin-spool';
export const B1_PROMPT_VERSION = 'b1-prompt-v1';
export const B1_SCHEMA_VERSION = 'b1';
export const B1_INPUT_POLICY_VERSION = 'b1-input-v1';

export const B1_SPOOL_STATES = Object.freeze([
  'buffered',
  'generating',
  'generated',
  'candidates_stored',
  'ingesting_host',
  'sent',
  'unknown',
  'queued',
  'host_terminal',
  'ingesting_fallback',
  'prewrite_rejected',
  'terminal_failed',
  'reconcile_wait',
  'pending_extraction',
  'awaiting_b1_sidecar',
  'fallback_metadata',
  'retry_wait',
  'ack',
  'dead_letter',
]);

export const B1_SPOOL_TRANSITIONS = Object.freeze({
  buffered: Object.freeze(['generating', 'awaiting_b1_sidecar', 'fallback_metadata', 'retry_wait', 'dead_letter']),
  generating: Object.freeze(['generated', 'ingesting_fallback', 'retry_wait', 'awaiting_b1_sidecar', 'dead_letter']),
  generated: Object.freeze(['candidates_stored', 'ingesting_fallback', 'awaiting_b1_sidecar', 'dead_letter']),
  candidates_stored: Object.freeze(['ingesting_host', 'ingesting_fallback', 'awaiting_b1_sidecar', 'dead_letter']),
  ingesting_host: Object.freeze(['sent', 'host_terminal', 'prewrite_rejected', 'terminal_failed', 'unknown', 'reconcile_wait', 'dead_letter']),
  sent: Object.freeze(['host_terminal', 'terminal_failed', 'unknown', 'reconcile_wait']),
  unknown: Object.freeze(['reconcile_wait', 'dead_letter']),
  queued: Object.freeze(['ack', 'dead_letter']),
  host_terminal: Object.freeze(['ack', 'dead_letter']),
  ingesting_fallback: Object.freeze(['ack', 'unknown', 'retry_wait', 'dead_letter', 'awaiting_b1_sidecar']),
  prewrite_rejected: Object.freeze(['ingesting_fallback', 'awaiting_b1_sidecar', 'dead_letter']),
  terminal_failed: Object.freeze(['ack', 'dead_letter']),
  reconcile_wait: Object.freeze(['sent', 'ingesting_host', 'queued', 'host_terminal', 'ack', 'awaiting_b1_sidecar', 'dead_letter']),
  pending_extraction: Object.freeze(['ack', 'dead_letter', 'reconcile_wait']),
  awaiting_b1_sidecar: Object.freeze(['buffered', 'generated', 'candidates_stored', 'retry_wait', 'ingesting_fallback', 'dead_letter']),
  fallback_metadata: Object.freeze(['reconcile_wait', 'ingesting_fallback', 'ack', 'dead_letter', 'awaiting_b1_sidecar']),
  retry_wait: Object.freeze(['generating', 'ingesting_host', 'ingesting_fallback', 'awaiting_b1_sidecar', 'dead_letter']),
  ack: Object.freeze([]),
  dead_letter: Object.freeze([]),
});

export const B1_SPOOL_STATE_ALIASES = Object.freeze({
  deferred: 'retry_wait',
  host_ingesting: 'ingesting_host',
  fallback_ingesting: 'ingesting_fallback',
  failed: 'terminal_failed',
  failed_permanent: 'terminal_failed',
  validation_failed: 'terminal_failed',
});

export const B1_SPOOL_FALLBACK_OMISSION_REASONS = Object.freeze([
  'chunks_oversize',
  'capacity',
  'entry_oversize',
]);

export const B1_SPOOL_LIMITS = Object.freeze({
  spoolMaxEntries: 256,
  spoolMaxBytes: 2 * 1024 * 1024,
  spoolEntryTtlMs: 24 * 60 * 60 * 1000,
  spoolEntryMaxBytes: 384 * 1024,
  spoolMetadataReserveBytes: 16 * 1024,
  spoolMetadataReserveEntries: 4,
  spoolMetadataFallbackEntryMaxBytes: 4 * 1024,
  spoolDataMaxBytes: 2 * 1024 * 1024 - 16 * 1024,
  spoolDataMaxEntries: 252,
  chunksMaxBytes: 192 * 1024,
  candidatesAreaMaxBytes: 128 * 1024,
  candidatesUncompressedMaxBytes: 512 * 1024,
  candidatesDecodedMaxBytes: 512 * 1024,
  candidatesCompressedMaxBytes: 128 * 1024,
  cycleDeadlineMs: 35_000,
  maxCycles: 3,
  maxCycleAttempts: 3,
  maxCaptureMessages: 12,
});

export const B1_SPOOL_CHUNKS_MAX_BYTES = B1_SPOOL_LIMITS.chunksMaxBytes;
export const B1_SPOOL_ENTRY_MAX_BYTES = B1_SPOOL_LIMITS.spoolEntryMaxBytes;
export const B1_SPOOL_TTL_MS = B1_SPOOL_LIMITS.spoolEntryTtlMs;
export const B1_SPOOL_CANDIDATES_JSON_MAX_BYTES = B1_SPOOL_LIMITS.candidatesAreaMaxBytes;
export const B1_SPOOL_CANDIDATES_AREA_MAX_BYTES = B1_SPOOL_LIMITS.candidatesAreaMaxBytes;
export const B1_SPOOL_CANDIDATES_UNCOMPRESSED_MAX_BYTES = B1_SPOOL_LIMITS.candidatesUncompressedMaxBytes;
export const B1_SPOOL_CANDIDATES_DECODED_MAX_BYTES = B1_SPOOL_LIMITS.candidatesDecodedMaxBytes;
export const B1_SPOOL_CANDIDATES_COMPRESSED_MAX_BYTES = B1_SPOOL_LIMITS.candidatesCompressedMaxBytes;
export const B1_SPOOL_METADATA_RESERVE_BYTES = B1_SPOOL_LIMITS.spoolMetadataReserveBytes;
export const B1_SPOOL_METADATA_RESERVE_ENTRIES = B1_SPOOL_LIMITS.spoolMetadataReserveEntries;
export const B1_SPOOL_METADATA_ENTRY_MAX_BYTES = B1_SPOOL_LIMITS.spoolMetadataFallbackEntryMaxBytes;
export const B1_SPOOL_DATA_MAX_BYTES = B1_SPOOL_LIMITS.spoolDataMaxBytes;
export const B1_SPOOL_DATA_MAX_ENTRIES = B1_SPOOL_LIMITS.spoolDataMaxEntries;
export const B1_SPOOL_MAX_BYTES = B1_SPOOL_LIMITS.spoolMaxBytes;
export const B1_SPOOL_MAX_ENTRIES = B1_SPOOL_LIMITS.spoolMaxEntries;
export const B1_SPOOL_CYCLE_DEADLINE_MS = B1_SPOOL_LIMITS.cycleDeadlineMs;
export const B1_SPOOL_MAX_CYCLES = B1_SPOOL_LIMITS.maxCycles;
export const B1_SPOOL_MAX_CYCLE_ATTEMPTS = B1_SPOOL_LIMITS.maxCycleAttempts;

export const B1_DELIVERY_OUTCOMES = Object.freeze({
  DELIVERED: 'delivered',
  QUARANTINED: 'quarantined',
  DEFERRED: 'deferred',
});
export const B1_DELIVERY_TERMINAL_CONFLICT_CODES = Object.freeze([
  'deleted_tombstone_prevents_resurrection',
  'scope_guard_incomplete',
]);
export const B1_DELIVERY_ELIGIBLE_STATES = Object.freeze([
  'buffered',
  'generated',
  'candidates_stored',
  'retry_wait',
  'prewrite_rejected',
]);
export const B1_DELIVERY_BACKOFF_BASE_MS = 250;
export const B1_DELIVERY_BACKOFF_MAX_MS = 30_000;

const DEAD_LETTER_AUDIT_LIMIT = 128;
const DEAD_LETTER_AUDIT_MAX_BYTES = 8 * 1024;
const SAFE_BATCH_ID_RE = /^[A-Za-z0-9_-]{1,120}$/u;

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

export function spoolSha256Hex(value) {
  const input = Buffer.isBuffer(value) ? value : Buffer.from(String(value ?? ''), 'utf8');
  return createHash('sha256').update(input).digest('hex');
}

export function spoolByteLength(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return Buffer.byteLength(String(value ?? ''), 'utf8');
  }
}

/** Strict canonical JSON for candidates storage/round-trip (UTF-8 key order). */
export function canonicalJsonStrict(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonical JSON rejects non-finite numbers');
    if (Object.is(value, -0)) return '0';
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => {
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol' || typeof entry === 'bigint') {
        throw new TypeError('canonical JSON rejects non-JSON array values');
      }
      return canonicalJsonStrict(entry);
    }).join(',')}]`;
  }
  if (type === 'object') {
    const record = asObject(value);
    if (!record) throw new TypeError('canonical JSON rejects non-plain objects');
    const keys = Object.keys(record).sort((left, right) => Buffer.compare(
      Buffer.from(left, 'utf8'),
      Buffer.from(right, 'utf8'),
    ));
    const parts = [];
    for (const key of keys) {
      const entry = record[key];
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol' || typeof entry === 'bigint') {
        throw new TypeError('canonical JSON rejects non-JSON object values');
      }
      parts.push(`${JSON.stringify(key)}:${canonicalJsonStrict(entry)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new TypeError(`canonical JSON rejects type ${type}`);
}

// ---------- deterministic gzip (RFC1952) ----------
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = (CRC32_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Deterministic gzip: level=9, strategy=default, windowBits=15, memLevel=8,
 * MTIME=0, XFL=0, OS=255, no filename/comment/extra header.
 */
export function gzipDeterministic(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8');
  const raw = deflateRawSync(buffer, {
    level: 9,
    windowBits: 15,
    memLevel: 8,
    strategy: zlibConstants.Z_DEFAULT_STRATEGY,
  });
  const header = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff]);
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(crc32(buffer), 0);
  trailer.writeUInt32LE(buffer.length >>> 0, 4);
  return Buffer.concat([header, raw, trailer]);
}

export function decodeBase64Strict(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0) return null;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) return null;
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) return null;
  return decoded;
}

function candidatesAreaBytesJsonString(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * Encode candidates for an entry and decide JSON vs gzip+base64-v1.
 * Returns a structured outcome; never sends or regenerates.
 */
export function encodeCandidates(candidates, options = {}) {
  let canonical;
  try {
    canonical = canonicalJsonStrict(candidates);
  } catch (error) {
    return { ok: false, reason: 'candidates_not_canonicalizable', error: String(error?.message ?? error) };
  }
  const rawBytes = Buffer.byteLength(canonical, 'utf8');
  const candidatesHash = spoolSha256Hex(Buffer.from(canonical, 'utf8'));
  if (rawBytes > B1_SPOOL_CANDIDATES_UNCOMPRESSED_MAX_BYTES) {
    return {
      ok: false,
      reason: 'candidates_uncompressed_oversize',
      metric: 'spool_candidates_uncompressed_oversize_fallback_heuristic',
      fallbackHeuristic: true,
      rawBytes,
      maxRawBytes: B1_SPOOL_CANDIDATES_UNCOMPRESSED_MAX_BYTES,
      candidatesHash,
    };
  }
  const jsonAreaBytes = candidatesAreaBytesJsonString(canonical);
  if (options.forceGzip !== true
    && rawBytes <= B1_SPOOL_CANDIDATES_JSON_MAX_BYTES
    && jsonAreaBytes <= B1_SPOOL_CANDIDATES_AREA_MAX_BYTES) {
    return {
      ok: true,
      encoding: 'json',
      candidatesJson: canonical,
      candidatesBase64: null,
      candidatesHash,
      rawBytes,
      areaBytes: jsonAreaBytes,
      entryBytesWithoutBase: null,
    };
  }
  const compressed = gzipDeterministic(Buffer.from(canonical, 'utf8'));
  const base64 = compressed.toString('base64');
  const base64AreaBytes = candidatesAreaBytesJsonString(base64);
  if (compressed.length > B1_SPOOL_CANDIDATES_COMPRESSED_MAX_BYTES
    || base64AreaBytes > B1_SPOOL_CANDIDATES_AREA_MAX_BYTES) {
    return {
      ok: false,
      reason: 'candidates_storage_oversize',
      metric: 'spool_candidates_oversize_fallback_heuristic',
      fallbackHeuristic: true,
      rawBytes,
      compressedBytes: compressed.length,
      base64AreaBytes,
      candidatesHash,
    };
  }
  return {
    ok: true,
    encoding: 'gzip+base64-v1',
    candidatesJson: null,
    candidatesBase64: base64,
    candidatesHash,
    rawBytes,
    compressedBytes: compressed.length,
    areaBytes: base64AreaBytes,
  };
}

/**
 * Decode and validate candidates stored in a spool entry:
 * schema:1, encoding/hash/fields, serialized candidates area <=128KiB,
 * full entry JSON <=384KiB, raw canonical <=512KiB, gunzip maxOutputLength
 * 512KiB, canonical round-trip byte equality, sha256 === candidatesHash.
 */
export function decodeCandidatesFromEntry(entry) {
  if (!asObject(entry) || entry.schema !== B1_SPOOL_SCHEMA) {
    return { ok: false, reason: 'invalid_schema' };
  }
  const entryBytes = spoolByteLength(entry);
  if (entryBytes > B1_SPOOL_ENTRY_MAX_BYTES) return { ok: false, reason: 'entry_oversize' };
  const encoding = entry.candidatesEncoding;
  if (encoding !== 'json' && encoding !== 'gzip+base64-v1') {
    return { ok: false, reason: 'candidates_encoding_missing' };
  }
  if (typeof entry.candidatesHash !== 'string' || !/^[0-9a-f]{64}$/u.test(entry.candidatesHash)) {
    return { ok: false, reason: 'candidates_hash_invalid' };
  }
  if (encoding === 'json') {
    if (typeof entry.candidatesJson !== 'string' || entry.candidatesJson.length === 0
      || entry.candidatesBase64 !== null) {
      return { ok: false, reason: 'candidates_json_invalid' };
    }
    const areaBytes = candidatesAreaBytesJsonString(entry.candidatesJson);
    if (areaBytes > B1_SPOOL_CANDIDATES_AREA_MAX_BYTES) return { ok: false, reason: 'candidates_area_oversize' };
    const raw = Buffer.from(entry.candidatesJson, 'utf8');
    if (raw.length > B1_SPOOL_CANDIDATES_UNCOMPRESSED_MAX_BYTES) {
      return { ok: false, reason: 'candidates_uncompressed_oversize' };
    }
    const hash = spoolSha256Hex(raw);
    if (hash !== entry.candidatesHash) return { ok: false, reason: 'candidates_hash_mismatch' };
    let parsed;
    try {
      parsed = JSON.parse(entry.candidatesJson);
    } catch {
      return { ok: false, reason: 'candidates_json_parse_failed' };
    }
    let canonical;
    try {
      canonical = canonicalJsonStrict(parsed);
    } catch {
      return { ok: false, reason: 'candidates_roundtrip_invalid' };
    }
    if (Buffer.compare(Buffer.from(canonical, 'utf8'), raw) !== 0) {
      return { ok: false, reason: 'candidates_roundtrip_invalid' };
    }
    return {
      ok: true,
      encoding: 'json',
      candidates: parsed,
      candidatesHash: entry.candidatesHash,
      rawBytes: raw.length,
      areaBytes,
      entryBytes,
    };
  }
  if (typeof entry.candidatesBase64 !== 'string' || entry.candidatesBase64.length === 0
    || entry.candidatesJson !== null) {
    return { ok: false, reason: 'candidates_base64_invalid' };
  }
  const areaBytes = candidatesAreaBytesJsonString(entry.candidatesBase64);
  if (areaBytes > B1_SPOOL_CANDIDATES_AREA_MAX_BYTES) return { ok: false, reason: 'candidates_area_oversize' };
  const compressed = decodeBase64Strict(entry.candidatesBase64);
  if (!compressed) return { ok: false, reason: 'candidates_base64_invalid' };
  if (compressed.length > B1_SPOOL_CANDIDATES_COMPRESSED_MAX_BYTES) {
    return { ok: false, reason: 'candidates_compressed_oversize' };
  }
  let decompressed;
  try {
    decompressed = gunzipSync(compressed, {
      maxOutputLength: B1_SPOOL_CANDIDATES_DECODED_MAX_BYTES,
    });
  } catch {
    return { ok: false, reason: 'candidates_decompress_failed' };
  }
  if (decompressed.length > B1_SPOOL_CANDIDATES_DECODED_MAX_BYTES) {
    return { ok: false, reason: 'candidates_decoded_oversize' };
  }
  if (spoolSha256Hex(decompressed) !== entry.candidatesHash) {
    return { ok: false, reason: 'candidates_hash_mismatch' };
  }
  let parsed;
  try {
    parsed = JSON.parse(decompressed.toString('utf8'));
  } catch {
    return { ok: false, reason: 'candidates_json_parse_failed' };
  }
  let canonical;
  try {
    canonical = canonicalJsonStrict(parsed);
  } catch {
    return { ok: false, reason: 'candidates_roundtrip_invalid' };
  }
  if (Buffer.compare(Buffer.from(canonical, 'utf8'), decompressed) !== 0) {
    return { ok: false, reason: 'candidates_roundtrip_invalid' };
  }
  return {
    ok: true,
    encoding: 'gzip+base64-v1',
    candidates: parsed,
    candidatesHash: entry.candidatesHash,
    rawBytes: decompressed.length,
    areaBytes,
    entryBytes,
  };
}

export function normalizeSpoolState(state) {
  if (typeof state !== 'string') return null;
  if (B1_SPOOL_STATES.includes(state)) return state;
  const alias = B1_SPOOL_STATE_ALIASES[state];
  return alias ?? null;
}

export function canTransitionSpoolState(from, to) {
  const normalizedFrom = normalizeSpoolState(from);
  const normalizedTo = normalizeSpoolState(to);
  if (!normalizedFrom || !normalizedTo) return false;
  const allowed = B1_SPOOL_TRANSITIONS[normalizedFrom];
  return Array.isArray(allowed) && allowed.includes(normalizedTo);
}

export function applySpoolTransition(entry, to, patch = {}, options = {}) {
  if (!asObject(entry)) return { ok: false, reason: 'entry_invalid' };
  const from = normalizeSpoolState(entry.state);
  const target = normalizeSpoolState(to);
  if (!from) return { ok: false, reason: 'unknown_state' };
  if (!target) return { ok: false, reason: 'unknown_target_state' };
  if (!canTransitionSpoolState(from, target) && options.allowMigration !== true) {
    return { ok: false, reason: `transition_not_allowed:${from}->${target}` };
  }
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const next = {
    ...entry,
    ...patch,
    schema: B1_SPOOL_SCHEMA,
    state: target,
    updatedAt: now,
  };
  if (target === 'awaiting_b1_sidecar' && !Number.isFinite(next.awaitingSince)) {
    next.awaitingSince = now;
  }
  return { ok: true, from, to: target, entry: next };
}

/** All pre-send states (including prewrite_rejected/unsent `_fb`) -> awaiting on capability loss. */
export function applyCapabilityLoss(entry, options = {}) {
  if (!asObject(entry)) return { ok: false, reason: 'entry_invalid' };
  const state = normalizeSpoolState(entry.state);
  if (!state) return { ok: false, reason: 'unknown_state' };
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const hasBuffer = options.hasBuffer !== false;
  const hostSent = entry.sent === true || entry.hostSent === true || entry.sentAt !== undefined && entry.sentAt !== null;
  const fbSent = entry.fbSent === true || entry.fallbackSent === true || entry.fbSentAt !== undefined && entry.fbSentAt !== null;
  const fbTimedOut = entry.fbTimedOut === true;
  const fbUnknown = entry.fbUnknown === true || entry.fallbackUnknown === true;
  const hostUnknown = entry.unknown === true || entry.hostUnknown === true;
  const hostTimedOut = entry.hostTimedOut === true || entry.hostTimeout === true;
  const hostPostSend = hostSent || hostUnknown || hostTimedOut;
  const fbPostSend = fbSent || fbTimedOut || fbUnknown;

  if (['ingesting_host', 'sent', 'unknown', 'queued', 'host_terminal', 'terminal_failed', 'pending_extraction'].includes(state)) {
    return { ok: false, reason: 'post_send_capability_loss_forbidden', state };
  }
  if (state === 'reconcile_wait' && (hostPostSend || fbPostSend)) {
    return {
      ok: false,
      reason: hostPostSend ? 'post_send_capability_loss_forbidden' : 'fallback_already_sent_or_unknown',
      state,
    };
  }
  if (state === 'ingesting_fallback' && (fbPostSend || hostPostSend)) {
    return { ok: false, reason: 'fallback_already_sent_or_unknown', state };
  }
  if (state === 'fallback_metadata' && !hasBuffer) {
    return { ok: false, reason: 'fallback_buffer_not_retained', state };
  }
  if (state === 'fallback_metadata' && (hostPostSend || fbPostSend)) {
    return {
      ok: false,
      reason: hostPostSend ? 'post_send_capability_loss_forbidden' : 'fallback_already_sent_or_unknown',
      state,
    };
  }
  if (['buffered', 'generating', 'generated', 'candidates_stored', 'prewrite_rejected', 'retry_wait'].includes(state)
    && (hostPostSend || fbPostSend)) {
    return {
      ok: false,
      reason: hostPostSend ? 'post_send_capability_loss_forbidden' : 'fallback_already_sent_or_unknown',
      state,
    };
  }
  if (state === 'generating') {
    const next = {
      ...entry,
      schema: B1_SPOOL_SCHEMA,
      state: 'awaiting_b1_sidecar',
      awaitingSince: Number.isFinite(entry.awaitingSince) ? entry.awaitingSince : now,
      logicalCancelRequested: true,
      logicalCancelAt: now,
      lateGuardRequired: true,
      updatedAt: now,
    };
    return {
      ok: true,
      from: state,
      to: 'awaiting_b1_sidecar',
      entry: next,
      logicalCancel: true,
      lateGuard: true,
      metric: 'awaitingB1Sidecar',
    };
  }
  if (state === 'prewrite_rejected' || state === 'retry_wait' || state === 'buffered'
    || state === 'generated' || state === 'candidates_stored' || state === 'fallback_metadata'
    || state === 'reconcile_wait' || state === 'ingesting_fallback') {
    const next = {
      ...entry,
      schema: B1_SPOOL_SCHEMA,
      state: 'awaiting_b1_sidecar',
      awaitingSince: Number.isFinite(entry.awaitingSince) ? entry.awaitingSince : now,
      updatedAt: now,
    };
    return {
      ok: true,
      from: state,
      to: 'awaiting_b1_sidecar',
      entry: next,
      logicalCancel: false,
      lateGuard: false,
      metric: 'awaitingB1Sidecar',
    };
  }
  return { ok: false, reason: `capability_loss_state_not_pre_send:${state}`, state };
}

export function resumeFromAwaiting(entry, options = {}) {
  if (!asObject(entry)) return { ok: false, reason: 'entry_invalid' };
  if (normalizeSpoolState(entry.state) !== 'awaiting_b1_sidecar') {
    return { ok: false, reason: 'not_awaiting' };
  }
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  let target = options.target ?? null;
  if (!target) {
    if (typeof entry.candidatesEncoding === 'string' && entry.candidatesEncoding.length > 0 && entry.candidatesHash) {
      target = 'candidates_stored';
    } else if (Array.isArray(entry.chunks) && entry.chunks.length > 0) {
      target = entry.resumeState === 'retry_wait' || entry.deferred === true ? 'retry_wait' : 'buffered';
    } else if (entry.resumeState === 'retry_wait' || entry.deferred === true) {
      target = 'retry_wait';
    } else {
      return { ok: false, reason: 'awaiting_missing_payload' };
    }
  }
  if (!B1_SPOOL_TRANSITIONS.awaiting_b1_sidecar.includes(target)) {
    return { ok: false, reason: 'awaiting_resume_target_invalid' };
  }
  return {
    ok: true,
    entry: {
      ...entry,
      schema: B1_SPOOL_SCHEMA,
      state: target,
      resumeState: target,
      updatedAt: now,
    },
  };
}

export function computeBatchIdentity(input = {}) {
  const messages = (Array.isArray(input.chunks) ? input.chunks : [])
    .map((chunk) => ({
      sourceChunkId: chunk.sourceChunkId,
      messageId: chunk.messageId,
      role: chunk.role,
      chunkIndex: chunk.chunkIndex ?? 0,
      contentHash: chunk.contentHash,
    }))
    .sort((left, right) => {
      for (const key of ['sourceChunkId', 'messageId', 'role', 'chunkIndex', 'contentHash']) {
        const a = left[key];
        const b = right[key];
        if (a === b) continue;
        return a < b ? -1 : 1;
      }
      return 0;
    });
  const payload = {
    agentId: input.agentId,
    threadId: input.threadId,
    contract: 'host_b1',
    promptVersion: input.promptVersion ?? B1_PROMPT_VERSION,
    schemaVersion: input.schemaVersion ?? B1_SCHEMA_VERSION,
    inputPolicyVersion: input.inputPolicyVersion ?? B1_INPUT_POLICY_VERSION,
    redactionPolicyVersion: input.redactionPolicyVersion ?? B1_REDACTION_POLICY_VERSION,
    messages,
  };
  const batchKey = spoolSha256Hex(canonicalJsonStrict(payload));
  const batchId = `b_${batchKey.slice(0, 40)}`;
  return {
    batchKey,
    batchId,
    requestIdH: `opc_${batchKey}_h`,
    requestIdFb: `opc_${batchKey}_fb`,
  };
}

export function enrichChunksWithSourceIds(input = {}) {
  const agentId = String(input.agentId ?? 'opencode');
  const threadId = String(input.threadId ?? '');
  const chunks = Array.isArray(input.chunks) ? input.chunks : [];
  const counters = new Map();
  return chunks.map((chunk) => {
    const messageId = String(chunk.messageId ?? '');
    const role = String(chunk.role ?? '');
    const baseKey = `${messageId}\u0000${role}`;
    const chunkIndex = Number.isInteger(chunk.chunkIndex) ? chunk.chunkIndex : (counters.get(baseKey) ?? 0);
    counters.set(baseKey, Math.max(counters.get(baseKey) ?? 0, chunkIndex) + 1);
    const text = String(chunk.text ?? '');
    const contentHash = spoolSha256Hex(text);
    const sourceChunkId = `c_${spoolSha256Hex(`${agentId}\u0000${threadId}\u0000${messageId}\u0000${role}\u0000${chunkIndex}\u0000${contentHash}`).slice(0, 40)}`;
    return {
      ...chunk,
      sourceChunkId,
      messageId,
      role,
      chunkIndex,
      contentHash,
      text,
      ...(Number.isFinite(chunk.at) ? { at: chunk.at } : {}),
      ...(chunk.transcriptVisibleChars !== undefined ? { transcriptVisibleChars: chunk.transcriptVisibleChars } : {}),
      ...(chunk.transcriptTruncated !== undefined ? { transcriptTruncated: chunk.transcriptTruncated } : {}),
    };
  });
}

/**
 * Deterministic batch chunk selection: only user+assistant, newest N (<=12),
 * chronological order, trim oldest chunks until serialized JSON UTF-8 <=192KiB.
 */
export function prepareBatchChunks(input = {}) {
  const maxMessages = B1_SPOOL_LIMITS.maxCaptureMessages;
  const all = Array.isArray(input.chunks) ? input.chunks : [];
  const eligible = all
    .map((chunk, index) => ({ chunk, index }))
    .filter(({ chunk }) => chunk && (chunk.role === 'user' || chunk.role === 'assistant'))
    .map(({ chunk, index }) => ({
      ...chunk,
      at: Number.isFinite(chunk.at) ? chunk.at : index,
      _sortIndex: index,
    }))
    .sort((left, right) => (left.at - right.at) || (left._sortIndex - right._sortIndex));
  const rawEligible = eligible.map(({ _sortIndex, ...chunk }) => chunk);
  const enrichedEligible = enrichChunksWithSourceIds({
    agentId: input.agentId,
    threadId: input.threadId,
    chunks: rawEligible,
  });
  const splitIndex = Math.max(0, enrichedEligible.length - maxMessages);
  const droppedByWindow = enrichedEligible.slice(0, splitIndex);
  const selected = enrichedEligible.slice(splitIndex);
  const fingerprintOf = (chunk) => ({
    sourceChunkId: chunk.sourceChunkId,
    messageId: chunk.messageId,
    role: chunk.role,
    chunkIndex: chunk.chunkIndex,
    contentHash: chunk.contentHash,
  });
  const trimmedChunks = droppedByWindow.map(fingerprintOf);
  const deferredChunks = droppedByWindow.slice();
  let chunks = selected.slice();
  while (chunks.length > 0 && spoolByteLength(chunks) > B1_SPOOL_CHUNKS_MAX_BYTES) {
    const oldest = chunks.shift();
    if (oldest) {
      trimmedChunks.push(fingerprintOf(oldest));
      deferredChunks.push(oldest);
    }
  }
  if (chunks.length === 0) {
    return {
      ok: false,
      reason: 'chunks_oversize',
      omissionReason: 'chunks_oversize',
      chunks: [],
      trimmedChunks,
      deferredChunks: droppedByWindow.slice(),
      oversizeChunks: selected.slice(),
      metric: 'batch_chunks_trimmed_to_cap',
    };
  }
  return {
    ok: true,
    chunks,
    trimmedChunks,
    deferredChunks,
    chunksTrimmedToCap: trimmedChunks.length > 0,
    metric: trimmedChunks.length > 0 ? 'batch_chunks_trimmed_to_cap' : null,
  };
}

export function createFallbackMetadataInput(input = {}) {
  const now = Number.isFinite(input.now) ? input.now : Date.now();
  const createdAt = Number.isFinite(input.createdAt) ? input.createdAt : now;
  const expiresAt = Number.isFinite(input.expiresAt)
    ? input.expiresAt
    : Math.min(createdAt + B1_SPOOL_TTL_MS, now + B1_SPOOL_TTL_MS);
  const cycleStartedAt = Number.isFinite(input.cycleStartedAt) ? input.cycleStartedAt : now;
  const cycleDeadlineAt = Number.isFinite(input.cycleDeadlineAt)
    ? input.cycleDeadlineAt
    : Math.min(expiresAt, cycleStartedAt + B1_SPOOL_CYCLE_DEADLINE_MS);
  return {
    schema: B1_SPOOL_SCHEMA,
    batchId: input.batchId,
    requestIdH: input.requestIdH,
    requestIdFb: input.requestIdFb,
    state: 'fallback_metadata',
    omissionReason: input.omissionReason ?? 'capacity',
    attempts: Number.isInteger(input.attempts) ? input.attempts : 0,
    createdAt,
    expiresAt,
    cycleStartedAt,
    cycleDeadlineAt,
    cycleAttempts: Number.isInteger(input.cycleAttempts) ? input.cycleAttempts : 0,
    totalCycles: Number.isInteger(input.totalCycles) ? input.totalCycles : 0,
    fallbackReason: input.fallbackReason ?? 'metadata_only_fallback',
  };
}

const B1_FALLBACK_METADATA_FIELDS = new Set([
  'schema', 'batchId', 'requestIdH', 'requestIdFb', 'state', 'omissionReason',
  'attempts', 'createdAt', 'expiresAt', 'cycleStartedAt', 'cycleDeadlineAt',
  'cycleAttempts', 'totalCycles', 'fallbackReason',
]);

function validateFallbackMetadataEntry(entry, { requireClocks = true } = {}) {
  if (!asObject(entry)) return { ok: false, reason: 'entry_invalid' };
  if (entry.state !== 'fallback_metadata') return { ok: false, reason: 'not_fallback_metadata' };
  if (!B1_SPOOL_FALLBACK_OMISSION_REASONS.includes(entry.omissionReason)) {
    return { ok: false, reason: 'metadata_omission_reason_invalid' };
  }
  if (Array.isArray(entry.chunks) && entry.chunks.length > 0) return { ok: false, reason: 'metadata_contains_chunks' };
  if (entry.candidatesJson !== null && entry.candidatesJson !== undefined) return { ok: false, reason: 'metadata_contains_candidates' };
  if (entry.candidatesBase64 !== null && entry.candidatesBase64 !== undefined) return { ok: false, reason: 'metadata_contains_candidates' };
  if (entry.candidates !== undefined && entry.candidates !== null) return { ok: false, reason: 'metadata_contains_candidates' };
  for (const key of Object.keys(entry)) {
    if (!B1_FALLBACK_METADATA_FIELDS.has(key)) {
      return { ok: false, reason: 'metadata_extra_fields', field: key };
    }
  }
  if (!Number.isFinite(entry.createdAt) || !Number.isFinite(entry.expiresAt)) {
    return { ok: false, reason: 'metadata_times_invalid' };
  }
  if (requireClocks) {
    for (const key of ['cycleStartedAt', 'cycleDeadlineAt', 'cycleAttempts', 'totalCycles']) {
      if (!Number.isFinite(entry[key])) return { ok: false, reason: 'metadata_clocks_missing', field: key };
    }
  }
  if (typeof entry.batchId !== 'string' || entry.batchId.length === 0) return { ok: false, reason: 'metadata_batch_missing' };
  if (typeof entry.requestIdH !== 'string' || typeof entry.requestIdFb !== 'string') {
    return { ok: false, reason: 'metadata_request_ids_missing' };
  }
  if (spoolByteLength(entry) > B1_SPOOL_METADATA_ENTRY_MAX_BYTES) {
    return { ok: false, reason: 'metadata_entry_oversize' };
  }
  return { ok: true };
}

function validateEntryCommon(entry) {
  if (!asObject(entry)) return { ok: false, reason: 'entry_invalid' };
  if (entry.schema !== B1_SPOOL_SCHEMA) return { ok: false, reason: 'invalid_schema' };
  if (typeof entry.batchId !== 'string' || !SAFE_BATCH_ID_RE.test(entry.batchId)) {
    return { ok: false, reason: 'batch_id_invalid' };
  }
  const state = normalizeSpoolState(entry.state);
  if (!state) return { ok: false, reason: 'unknown_state' };
  return { ok: true, state };
}

/**
 * Extract the error code from a delivery response body. Only exact string
 * comparisons are used here (no stateful global regex).
 */
export function deliveryErrorCode(body) {
  const record = asObject(body);
  if (!record) return null;
  const error = asObject(record.error) ? record.error : null;
  if (error && typeof error.code === 'string' && error.code.length > 0) return error.code;
  if (typeof record.code === 'string' && record.code.length > 0) return record.code;
  const data = asObject(record.data) ? record.data : null;
  const nestedError = data && asObject(data.error) ? data.error : null;
  if (nestedError && typeof nestedError.code === 'string' && nestedError.code.length > 0) return nestedError.code;
  return null;
}

/**
 * Delivery result classifier for plugin spool entries. Hard invariants:
 * - delivered ONLY on HTTP 200 with body.status === 'ok';
 * - terminal local quarantine ONLY on HTTP 409 with one of the two deletion
 *   guard codes;
 * - everything else (503, pending, non-ok 200, transport error, other status)
 *   is a bounded-backoff deferral that keeps the record in the spool.
 */
export function classifySpoolDeliveryResponse(response, explicitBody = undefined) {
  if (response instanceof Error) {
    return {
      outcome: B1_DELIVERY_OUTCOMES.DEFERRED,
      delivered: false,
      quarantined: false,
      deferred: true,
      retryable: true,
      status: null,
      code: null,
      reason: 'transport_error',
    };
  }
  if (response === null || response === undefined) {
    return {
      outcome: B1_DELIVERY_OUTCOMES.DEFERRED,
      delivered: false,
      quarantined: false,
      deferred: true,
      retryable: true,
      status: null,
      code: null,
      reason: 'transport_error',
    };
  }
  const record = asObject(response) ? response : null;
  const rawStatus = explicitBody !== undefined
    ? (Number.isInteger(response) ? response : null)
    : (Number.isInteger(record?.status)
      ? record.status
      : (Number.isInteger(record?.httpStatus)
        ? record.httpStatus
        : (Number.isInteger(record?.statusCode) ? record.statusCode : null)));
  const status = rawStatus;
  let body = explicitBody !== undefined
    ? asObject(explicitBody)
    : (record && asObject(record.body) ? record.body : null);
  if (body === null && record && explicitBody === undefined) {
    const flat = {};
    if (record.error !== undefined) flat.error = record.error;
    if (record.code !== undefined) flat.code = record.code;
    if (record.data !== undefined) flat.data = record.data;
    if (record.status !== undefined && status !== null && typeof record.status === 'string') {
      flat.status = record.status;
    }
    if (Object.keys(flat).length > 0) body = flat;
  }
  if (status === 409) {
    const code = deliveryErrorCode(body);
    if (code && B1_DELIVERY_TERMINAL_CONFLICT_CODES.includes(code)) {
      return {
        outcome: B1_DELIVERY_OUTCOMES.QUARANTINED,
        delivered: false,
        quarantined: true,
        deferred: false,
        retryable: false,
        status,
        code,
        reason: code,
      };
    }
    return {
      outcome: B1_DELIVERY_OUTCOMES.DEFERRED,
      delivered: false,
      quarantined: false,
      deferred: true,
      retryable: true,
      status,
      code,
      reason: `http_409:${code ?? 'conflict'}`,
    };
  }
  if (status === 200 && body && body.pending === true) {
    return {
      outcome: B1_DELIVERY_OUTCOMES.DEFERRED,
      delivered: false,
      quarantined: false,
      deferred: true,
      retryable: true,
      status,
      code: deliveryErrorCode(body),
      reason: 'pending',
    };
  }
  if (status === 200 && body && body.status === 'ok') {
    return {
      outcome: B1_DELIVERY_OUTCOMES.DELIVERED,
      delivered: true,
      quarantined: false,
      deferred: false,
      retryable: false,
      status,
      code: null,
      reason: 'ok',
    };
  }
  if (status === 200) {
    const statusText = body && typeof body.status === 'string' ? body.status : 'status_missing';
    const pending = Boolean(body && body.status === 'pending');
    return {
      outcome: B1_DELIVERY_OUTCOMES.DEFERRED,
      delivered: false,
      quarantined: false,
      deferred: true,
      retryable: true,
      status,
      code: deliveryErrorCode(body),
      reason: pending ? 'pending' : `http_200:${statusText}`,
    };
  }
  if (status === 202) {
    return {
      outcome: B1_DELIVERY_OUTCOMES.DEFERRED,
      delivered: false,
      quarantined: false,
      deferred: true,
      retryable: true,
      status,
      code: null,
      reason: 'pending',
    };
  }
  if (status === 503) {
    return {
      outcome: B1_DELIVERY_OUTCOMES.DEFERRED,
      delivered: false,
      quarantined: false,
      deferred: true,
      retryable: true,
      status,
      code: deliveryErrorCode(body),
      reason: 'http_503',
    };
  }
  if (status === null || status === 0) {
    return {
      outcome: B1_DELIVERY_OUTCOMES.DEFERRED,
      delivered: false,
      quarantined: false,
      deferred: true,
      retryable: true,
      status: null,
      code: deliveryErrorCode(body),
      reason: 'transport_error',
    };
  }
  return {
    outcome: B1_DELIVERY_OUTCOMES.DEFERRED,
    delivered: false,
    quarantined: false,
    deferred: true,
    retryable: true,
    status,
    code: deliveryErrorCode(body),
    reason: `http_${status}`,
  };
}

export const classifyDeliveryResponse = classifySpoolDeliveryResponse;

export function deliveryBackoffDelayMs(attempts, options = {}) {
  const count = Number.isFinite(attempts) && attempts > 0 ? Math.floor(attempts) : 1;
  const base = Number.isFinite(options.baseMs) && options.baseMs > 0
    ? options.baseMs
    : B1_DELIVERY_BACKOFF_BASE_MS;
  const max = Number.isFinite(options.maxMs) && options.maxMs > 0
    ? options.maxMs
    : B1_DELIVERY_BACKOFF_MAX_MS;
  const exponential = base * 2 ** Math.min(10, Math.max(0, count - 1));
  const retryAfter = Number.isFinite(options.retryAfterMs) && options.retryAfterMs > 0
    ? options.retryAfterMs
    : 0;
  return Math.min(max, Math.max(exponential, retryAfter));
}

export function spoolTemporaryFilePath(dir, targetFile, options = {}) {
  const pathApi = asObject(options.path) ? options.path : {};
  const basenameFn = typeof pathApi.basename === 'function' ? pathApi.basename : basename;
  const joinFn = typeof pathApi.join === 'function' ? pathApi.join : join;
  const nonce = typeof options.nonce === 'string' && options.nonce.length > 0
    ? options.nonce
    : `${process.pid}-${Math.random().toString(16).slice(2)}`;
  return joinFn(dir, `.${basenameFn(String(targetFile))}.tmp-${nonce}`);
}

export class ExtractionSpool {
  constructor(options = {}) {
    if (!options.dir && !options.home) throw new TypeError('ExtractionSpool requires home or dir');
    this.home = options.home ?? null;
    this.dir = options.dir ?? join(options.home, B1_SPOOL_DIR_NAME);
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.auditFile = join(this.dir, '_dead-letter-audit.json');
    this.quarantineDir = join(this.dir, 'quarantine');
    this.platformExplicit = typeof options.platform === 'string' && options.platform.length > 0;
    this.platform = this.platformExplicit ? options.platform : process.platform;
    const directoryFs = asObject(options.directoryFs) ? options.directoryFs : {};
    this.directoryFs = {
      open: typeof directoryFs.open === 'function'
        ? directoryFs.open
        : (dirPath = this.dir) => openSync(dirPath, 'r'),
      fsync: typeof directoryFs.fsync === 'function'
        ? directoryFs.fsync
        : (fd) => fsyncSync(fd),
      close: typeof directoryFs.close === 'function'
        ? directoryFs.close
        : (fd) => closeSync(fd),
    };
    const directorySyncUnsupported = this.platform === 'win32';
    this.durability = {
      degraded: false,
      errors: 0,
      lastErrorCode: null,
      commitUnknown: false,
      directorySyncSupported: !directorySyncUnsupported,
      directorySyncUnsupported,
      directorySyncMode: directorySyncUnsupported ? 'unsupported_win32' : 'fsync_dir',
      directorySyncSkipped: 0,
    };
    this.commitUnknownFiles = new Map();
    this.deliveryChain = Promise.resolve();
    this.stats = {
      spoolWritten: 0,
      spoolAcked: 0,
      spoolExpired: 0,
      spoolDeadLetter: 0,
      spoolQuarantined: 0,
      spoolCorruptQuarantined: 0,
      spoolMetadataReserveFull: 0,
      spoolMetadataWriteFailed: 0,
      spoolCandidatesOversizeFallbackHeuristic: 0,
      spoolTemporaryCleaned: 0,
      spoolReadErrors: 0,
      spoolCommitUnknown: 0,
      fallbackChunksNotRetained: 0,
      spoolDeliveryAttempts: 0,
      spoolDelivered: 0,
      spoolDeliveryDelivered: 0,
      spoolDeliveryDeferred: 0,
      spoolDeliveryQuarantined: 0,
      spoolDeliveryErrors: 0,
    };
  }

  ensureDir() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.dir, 0o700);
    } catch {
      // Best effort on filesystems without POSIX chmod.
    }
  }

  recordDurabilityFailure(error) {
    this.durability.degraded = true;
    this.durability.errors += 1;
    this.durability.lastErrorCode = typeof error?.code === 'string' ? error.code : 'durability_error';
  }

  fsyncDir(dirPath = this.dir) {
    // Windows does not support fsync on directory handles (libuv fsync of a
    // directory fd returns EPERM). Skip ONLY the explicit win32 platform path
    // and expose the platform durability limitation instead of crashing or
    // pretending it succeeded.
    const effectivePlatform = this.platformExplicit
      ? this.platform
      : (this.platform === 'win32' ? 'win32' : process.platform);
    if (effectivePlatform === 'win32') {
      this.durability.directorySyncSupported = false;
      this.durability.directorySyncUnsupported = true;
      this.durability.directorySyncMode = 'unsupported_win32';
      this.durability.directorySyncSkipped += 1;
      return;
    }
    // POSIX: never classify errno as "unsupported" without a proven FS
    // capability; any directory open/fsync/close error is fail-closed.
    let fd = null;
    let primaryError = null;
    try {
      fd = this.directoryFs.open(dirPath);
      this.directoryFs.fsync(fd);
    } catch (error) {
      primaryError = error;
    } finally {
      if (fd !== null) {
        try {
          this.directoryFs.close(fd);
        } catch (closeError) {
          if (primaryError === null) primaryError = closeError;
        }
      }
    }
    if (primaryError !== null) {
      this.recordDurabilityFailure(primaryError);
      throw primaryError;
    }
  }

  chmodFile(file, mode) {
    chmodSync(file, mode);
  }

  atomicWrite(file, content) {
    this.ensureDir();
    const tmp = spoolTemporaryFilePath(this.dir, file);
    let fd = null;
    let renamed = false;
    try {
      fd = openSync(tmp, 'wx', 0o600);
      writeFileSync(fd, content, 'utf8');
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      renameSync(tmp, file);
      renamed = true;
      this.chmodFile(file, 0o600);
      this.fsyncDir();
    } catch (error) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch (cleanupError) {
        this.recordDurabilityFailure(cleanupError);
      }
      this.recordDurabilityFailure(error);
      if (renamed) {
        const commitError = error instanceof Error ? error : new Error(String(error));
        commitError.commitUnknown = true;
        commitError.atomicWritePhase = 'after_rename';
        commitError.causeCode = typeof error?.code === 'string' ? error.code : 'fsync_after_rename';
        this.commitUnknownFiles.set(file, {
          at: this.now(),
          causeCode: commitError.causeCode,
        });
        this.durability.commitUnknown = true;
        throw commitError;
      }
      throw error;
    }
  }

  commitUnknownErrorFor(file) {
    if (!this.commitUnknownFiles.has(file)) return null;
    return {
      ok: false,
      reason: 'commit_unknown_reconcile_required',
      commitUnknown: true,
      durable: false,
      durabilityDegraded: true,
      fileMayContainNewState: true,
    };
  }

  reconcileCommitUnknown(batchId) {
    const file = this.entryFile(batchId);
    if (!existsSync(file)) {
      this.commitUnknownFiles.delete(file);
      if (this.commitUnknownFiles.size === 0) this.durability.commitUnknown = false;
      return { ok: true, commitResolved: true, resolution: 'file_absent', entry: null };
    }
    let entry = null;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (asObject(parsed) && parsed.batchId === batchId) entry = parsed;
    } catch {
      entry = null;
    }
    if (!entry) {
      return {
        ok: false,
        reason: 'commit_unknown_corrupt',
        commitUnknown: true,
        entry: null,
      };
    }
    this.commitUnknownFiles.delete(file);
    if (this.commitUnknownFiles.size === 0) this.durability.commitUnknown = false;
    return {
      ok: true,
      commitResolved: true,
      resolution: 'file_readback',
      entry,
      state: entry.state,
    };
  }

  unlinkEntryFile(file) {
    if (!existsSync(file)) return false;
    try {
      unlinkSync(file);
      this.fsyncDir();
      return true;
    } catch (error) {
      this.recordDurabilityFailure(error);
      throw error;
    }
  }

  entryFile(batchId) {
    if (typeof batchId !== 'string' || !SAFE_BATCH_ID_RE.test(batchId)) {
      throw new TypeError('invalid spool batchId');
    }
    return join(this.dir, `${batchId}.json`);
  }

  cleanTemporaryFiles() {
    if (!existsSync(this.dir)) return 0;
    let removed = 0;
    try {
      for (const name of readdirSync(this.dir)) {
        if (!name.includes('.tmp-')) continue;
        unlinkSync(join(this.dir, name));
        removed += 1;
      }
      if (removed > 0) {
        this.fsyncDir();
        this.stats.spoolTemporaryCleaned += removed;
      }
    } catch (error) {
      this.recordDurabilityFailure(error);
      throw error;
    }
    return removed;
  }

  listEntryFiles() {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((name) => name.endsWith('.json') && !name.startsWith('_') && !name.includes('.corrupt') && !name.includes('.tmp-'))
      .sort();
  }

  readAudit() {
    try {
      if (!existsSync(this.auditFile)) return [];
      const parsed = JSON.parse(readFileSync(this.auditFile, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  recordDeadLetterAudit(summary) {
    const entry = {
      at: Number.isFinite(summary.at) ? summary.at : this.now(),
      batchId: String(summary.batchId ?? ''),
      state: String(summary.state ?? ''),
      reason: String(summary.reason ?? 'unknown'),
    };
    if (typeof summary.omissionReason === 'string') entry.omissionReason = summary.omissionReason;
    if (Number.isInteger(summary.chunksCount)) entry.chunkCount = summary.chunksCount;
    if (typeof summary.hasCandidates === 'boolean') entry.hasCandidates = summary.hasCandidates;
    const audit = this.readAudit();
    audit.push(entry);
    while (audit.length > DEAD_LETTER_AUDIT_LIMIT) audit.shift();
    let text = JSON.stringify(audit);
    while (Buffer.byteLength(text, 'utf8') > DEAD_LETTER_AUDIT_MAX_BYTES && audit.length > 1) {
      audit.shift();
      text = JSON.stringify(audit);
    }
    try {
      this.atomicWrite(this.auditFile, text);
    } catch {
      // Audit failure must not resurrect or hide the dead-letter count.
    }
    return entry;
  }

  getDeadLetterAudit() {
    return this.readAudit();
  }

  scanEntries() {
    const entries = [];
    const corrupt = [];
    for (const name of this.listEntryFiles()) {
      const file = join(this.dir, name);
      const batchIdFromName = name.slice(0, -'.json'.length);
      try {
        const raw = readFileSync(file, 'utf8');
        const parsed = JSON.parse(raw);
        if (!asObject(parsed)) {
          corrupt.push({ file, name, batchId: batchIdFromName, reason: 'corrupt_json', bytes: statSync(file).size });
          continue;
        }
        entries.push({
          file,
          name,
          batchId: typeof parsed.batchId === 'string' ? parsed.batchId : batchIdFromName,
          entry: parsed,
          bytes: statSync(file).size,
          rawJsonBytes: Buffer.byteLength(raw, 'utf8'),
        });
      } catch {
        corrupt.push({
          file,
          name,
          batchId: batchIdFromName,
          reason: 'corrupt_json',
          bytes: (() => {
            try {
              return statSync(file).size;
            } catch {
              return 0;
            }
          })(),
        });
      }
    }
    return { entries, corrupt };
  }

  auditDeadLetterEntry(entryOrBatchId, options = {}) {
    const now = Number.isFinite(options.now) ? options.now : this.now();
    const entry = asObject(entryOrBatchId) ? entryOrBatchId : null;
    const batchId = entry?.batchId ?? String(entryOrBatchId ?? '');
    const state = options.state ?? entry?.state ?? '';
    const reason = options.reason ?? 'dead_letter';
    const audit = this.recordDeadLetterAudit({
      at: now,
      batchId,
      state,
      reason,
      omissionReason: entry?.omissionReason,
      chunksCount: Array.isArray(entry?.chunks) ? entry.chunks.length : 0,
      hasCandidates: Boolean(entry && (entry.candidatesJson || entry.candidatesBase64)),
    });
    this.stats.spoolDeadLetter += 1;
    if (reason === 'expired') this.stats.spoolExpired += 1;
    if (reason === 'metadata_reserve_full') this.stats.spoolMetadataReserveFull += 1;
    if (reason === 'metadata_write_failed') this.stats.spoolMetadataWriteFailed += 1;
    if (reason === 'fallback_chunks_not_retained') this.stats.fallbackChunksNotRetained += 1;
    return { ok: true, deadLettered: true, audit };
  }

  deadLetterEntry(entryOrBatchId, options = {}) {
    const entry = asObject(entryOrBatchId) ? entryOrBatchId : null;
    const batchId = entry?.batchId ?? String(entryOrBatchId ?? '');
    if (options.deleteFile !== false) {
      if (typeof options.file === 'string' && options.file.length > 0 && existsSync(options.file)) {
        this.unlinkEntryFile(options.file);
      } else if (typeof batchId === 'string' && SAFE_BATCH_ID_RE.test(batchId)) {
        const file = this.entryFile(batchId);
        if (existsSync(file)) this.unlinkEntryFile(file);
      }
    }
    return this.auditDeadLetterEntry(entryOrBatchId, options);
  }

  getEntry(batchId) {
    const file = this.entryFile(batchId);
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      return asObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  listEntries() {
    this.ensureDir();
    const { entries } = this.scanEntries();
    return entries.map((item) => item.entry);
  }

  cleanupEligibleForCapacity(now = this.now()) {
    const cleaned = { corrupt: 0, acked: 0, expired: 0 };
    const { entries, corrupt } = this.scanEntries();
    for (const item of corrupt) {
      this.unlinkEntryFile(item.file);
      this.stats.spoolQuarantined += 1;
      this.stats.spoolCorruptQuarantined += 1;
      this.recordDeadLetterAudit({
        at: now,
        batchId: item.batchId,
        state: 'corrupt',
        reason: 'corrupt_json',
      });
      cleaned.corrupt += 1;
    }
    for (const item of entries) {
      if (this.commitUnknownFiles.has(item.file)) continue;
      const entry = item.entry;
      const state = normalizeSpoolState(entry.state);
      const expiresAt = Number.isFinite(entry.expiresAt)
        ? entry.expiresAt
        : (Number.isFinite(entry.createdAt) ? entry.createdAt + B1_SPOOL_TTL_MS : null);
      if (state === 'ack' || state === 'dead_letter') {
        this.unlinkEntryFile(item.file);
        this.stats.spoolAcked += 1;
        cleaned.acked += 1;
        continue;
      }
      if (expiresAt !== null && now >= expiresAt) {
        this.deadLetterEntry(entry, { now, file: item.file, reason: 'expired', state: state ?? entry.state });
        cleaned.expired += 1;
      }
    }
    return cleaned;
  }

  writeEntry(entry, options = {}) {
    if (!asObject(entry)) return { ok: false, reason: 'entry_invalid' };
    const now = Number.isFinite(options.now) ? options.now : this.now();
    const common = validateEntryCommon(entry);
    if (!common.ok) return { ok: false, reason: common.reason };
    if (common.state !== entry.state) return { ok: false, reason: 'state_alias_not_allowed_on_write' };
    if (common.state === 'ack' || common.state === 'dead_letter') {
      return { ok: false, reason: 'terminal_state_not_writable' };
    }
    const commitBlocked = this.commitUnknownErrorFor(this.entryFile(entry.batchId));
    if (commitBlocked) return commitBlocked;
    if (common.state === 'fallback_metadata') {
      return this.writeFallbackMetadata(entry, { now, ...options });
    }
    try {
      this.ensureDir();
    } catch {
      return { ok: false, reason: 'spool_dir_unavailable' };
    }
    const entryBytes = spoolByteLength(entry);
    if (entryBytes > B1_SPOOL_ENTRY_MAX_BYTES) {
      return {
        ok: false,
        reason: 'entry_oversize',
        omissionReason: 'entry_oversize',
        fallbackMetadataNeeded: true,
        entryBytes,
      };
    }
    if (Array.isArray(entry.chunks) && spoolByteLength(entry.chunks) > B1_SPOOL_CHUNKS_MAX_BYTES) {
      return {
        ok: false,
        reason: 'chunks_oversize',
        omissionReason: 'chunks_oversize',
        fallbackMetadataNeeded: true,
      };
    }
    if (entry.candidatesEncoding !== undefined && entry.candidatesEncoding !== null) {
      if (!['json', 'gzip+base64-v1'].includes(entry.candidatesEncoding)
        || typeof entry.candidatesHash !== 'string'
        || !/^[0-9a-f]{64}$/u.test(entry.candidatesHash)) {
        return { ok: false, reason: 'candidates_invalid' };
      }
      const candidateValue = entry.candidatesEncoding === 'json' ? entry.candidatesJson : entry.candidatesBase64;
      if (candidatesAreaBytesJsonString(candidateValue) > B1_SPOOL_CANDIDATES_AREA_MAX_BYTES) {
        return {
          ok: false,
          reason: 'candidates_area_oversize',
          fallbackMetadataNeeded: true,
          omissionReason: 'entry_oversize',
        };
      }
      const decoded = decodeCandidatesFromEntry(entry);
      if (!decoded.ok) return { ok: false, reason: decoded.reason, candidatesFailure: decoded.reason };
    }
    if (common.state === 'candidates_stored'
      && !(entry.candidatesEncoding && entry.candidatesHash)) {
      return { ok: false, reason: 'candidates_missing_for_state' };
    }
    this.cleanupEligibleForCapacity(now);
    const { entries } = this.scanEntries();
    let dataEntries = 0;
    let dataBytes = 0;
    let totalEntries = 0;
    let totalBytes = 0;
    for (const item of entries) {
      if (item.batchId === entry.batchId) continue;
      const state = normalizeSpoolState(item.entry.state);
      totalEntries += 1;
      totalBytes += item.bytes;
      if (state !== 'fallback_metadata') {
        dataEntries += 1;
        dataBytes += item.bytes;
      }
    }
    if (dataEntries + 1 > B1_SPOOL_DATA_MAX_ENTRIES
      || dataBytes + entryBytes > B1_SPOOL_DATA_MAX_BYTES
      || totalEntries + 1 > B1_SPOOL_MAX_ENTRIES
      || totalBytes + entryBytes > B1_SPOOL_MAX_BYTES) {
      return {
        ok: false,
        reason: 'capacity',
        omissionReason: 'capacity',
        fallbackMetadataNeeded: true,
      };
    }
    const file = this.entryFile(entry.batchId);
    try {
      this.atomicWrite(file, JSON.stringify(entry));
    } catch (error) {
      if (error?.commitUnknown) {
        this.stats.spoolCommitUnknown += 1;
        return {
          ok: false,
          reason: 'commit_unknown',
          commitUnknown: true,
          durable: false,
          durabilityDegraded: true,
          writeErrorCode: error.causeCode ?? 'fsync_after_rename',
          fileMayContainNewState: true,
          entry,
        };
      }
      return { ok: false, reason: error?.code === 'ENOSPC' ? 'enospc' : 'write_failed' };
    }
    this.stats.spoolWritten += 1;
    return { ok: true, entry, entryBytes, bytes: entryBytes, file };
  }

  writeFallbackMetadata(entryInput, options = {}) {
    if (!asObject(entryInput)) return { ok: false, reason: 'entry_invalid' };
    const now = Number.isFinite(options.now) ? options.now : this.now();
    const entry = { ...entryInput };
    if (entry.state !== 'fallback_metadata') return { ok: false, reason: 'not_fallback_metadata' };
    if (entry.schema === undefined) entry.schema = B1_SPOOL_SCHEMA;
    if (entry.schema !== B1_SPOOL_SCHEMA) return { ok: false, reason: 'invalid_schema' };
    if (typeof entry.batchId !== 'string' || !SAFE_BATCH_ID_RE.test(entry.batchId)) {
      return { ok: false, reason: 'batch_id_invalid' };
    }
    if (!Number.isFinite(entry.createdAt)) entry.createdAt = now;
    if (!Number.isFinite(entry.expiresAt)) entry.expiresAt = entry.createdAt + B1_SPOOL_TTL_MS;
    if (!Number.isFinite(entry.cycleStartedAt)) entry.cycleStartedAt = now;
    if (!Number.isFinite(entry.cycleDeadlineAt)) {
      entry.cycleDeadlineAt = Math.min(entry.expiresAt, entry.cycleStartedAt + B1_SPOOL_CYCLE_DEADLINE_MS);
    }
    if (!Number.isFinite(entry.cycleAttempts)) entry.cycleAttempts = 0;
    if (!Number.isFinite(entry.totalCycles)) entry.totalCycles = 0;
    if (!Number.isFinite(entry.attempts)) entry.attempts = 0;
    if (entry.fallbackReason === undefined) entry.fallbackReason = 'metadata_only_fallback';
    if (Array.isArray(entry.chunks) && entry.chunks.length === 0) delete entry.chunks;
    if (entry.candidatesJson === undefined) entry.candidatesJson = null;
    if (entry.candidatesBase64 === undefined) entry.candidatesBase64 = null;
    // Metadata-only entries carry no candidates at all.
    delete entry.candidatesJson;
    delete entry.candidatesBase64;
    const validation = validateFallbackMetadataEntry(entry);
    if (!validation.ok) return validation;
    const entryBytes = spoolByteLength(entry);
    if (entryBytes > B1_SPOOL_METADATA_ENTRY_MAX_BYTES) {
      return { ok: false, reason: 'metadata_entry_oversize' };
    }
    try {
      this.ensureDir();
    } catch {
      return { ok: false, reason: 'spool_dir_unavailable' };
    }
    const commitBlocked = this.commitUnknownErrorFor(this.entryFile(entry.batchId));
    if (commitBlocked) return commitBlocked;
    this.cleanupEligibleForCapacity(now);
    const targetFile = this.entryFile(entry.batchId);
    const targetExists = existsSync(targetFile);
    let existingTarget = null;
    if (targetExists) {
      try {
        existingTarget = JSON.parse(readFileSync(targetFile, 'utf8'));
      } catch {
        existingTarget = null;
      }
    }
    const existingIsMetadata = asObject(existingTarget)
      && normalizeSpoolState(existingTarget.state) === 'fallback_metadata';
    const { entries } = this.scanEntries();
    let metadataCount = 0;
    let metadataBytes = 0;
    let totalCount = 0;
    let totalBytes = 0;
    for (const item of entries) {
      if (item.batchId === entry.batchId) continue;
      const state = normalizeSpoolState(item.entry.state);
      totalCount += 1;
      totalBytes += item.bytes;
      if (state === 'fallback_metadata') {
        metadataCount += 1;
        metadataBytes += item.bytes;
      }
    }
    const reserveFull = metadataCount + 1 > B1_SPOOL_METADATA_RESERVE_ENTRIES
      || metadataBytes + entryBytes > B1_SPOOL_METADATA_RESERVE_BYTES
      || totalCount + 1 > B1_SPOOL_MAX_ENTRIES
      || totalBytes + entryBytes > B1_SPOOL_MAX_BYTES;
    if (reserveFull) {
      return {
        ok: false,
        deadLettered: true,
        existingPreserved: true,
        reason: 'metadata_reserve_full',
        omissionReason: 'metadata_reserve_full',
        telemetry: 'spool_metadata_reserve_full',
        deadLetter: this.auditDeadLetterEntry(entry, {
          now,
          reason: 'metadata_reserve_full',
          state: 'fallback_metadata',
        }),
      };
    }
    if (targetExists && !existingIsMetadata) {
      return {
        ok: false,
        deadLettered: false,
        reason: 'existing_entry_conflict',
        existingPreserved: true,
      };
    }
    const file = targetFile;
    try {
      this.atomicWrite(file, JSON.stringify(entry));
    } catch (error) {
      if (error?.commitUnknown) {
        this.stats.spoolCommitUnknown += 1;
        return {
          ok: false,
          deadLettered: false,
          existingPreserved: false,
          reason: 'commit_unknown',
          commitUnknown: true,
          durable: false,
          durabilityDegraded: true,
          writeErrorCode: error.causeCode ?? 'fsync_after_rename',
          fileMayContainNewState: true,
          entry,
        };
      }
      return {
        ok: false,
        deadLettered: true,
        existingPreserved: true,
        reason: 'metadata_write_failed',
        omissionReason: 'metadata_write_failed',
        telemetry: 'spool_metadata_write_failed',
        deadLetter: this.auditDeadLetterEntry(entry, {
          now,
          reason: 'metadata_write_failed',
          state: 'fallback_metadata',
        }),
        cause: error?.code ?? 'write_failed',
      };
    }
    this.stats.spoolWritten += 1;
    return { ok: true, entry, entryBytes, bytes: entryBytes, file };
  }

  transition(batchId, to, patch = {}, options = {}) {
    const target = normalizeSpoolState(to);
    if (!target) return { ok: false, reason: 'unknown_target_state' };
    const commitBlocked = this.commitUnknownErrorFor(this.entryFile(batchId));
    if (commitBlocked) return commitBlocked;
    const current = this.getEntry(batchId);
    if (!current) return { ok: false, reason: 'not_found' };
    const result = applySpoolTransition(current, target, patch, {
      now: options.now ?? this.now(),
      allowMigration: options.allowMigration,
    });
    if (!result.ok) return result;
    if (target === 'ack') {
      this.unlinkEntryFile(this.entryFile(batchId));
      this.stats.spoolAcked += 1;
      return { ok: true, state: 'ack', removed: true, entry: result.entry };
    }
    if (target === 'dead_letter') {
      const dead = this.deadLetterEntry(result.entry, {
        now: options.now ?? this.now(),
        reason: patch.reason ?? 'dead_letter',
        state: current.state,
      });
      return { ok: true, state: 'dead_letter', removed: true, deadLetter: dead.audit };
    }
    const write = this.writeEntry(result.entry, { now: options.now ?? this.now() });
    if (!write.ok) return write;
    return { ok: true, state: target, entry: result.entry };
  }

  storeCandidates(entry, candidates, options = {}) {
    const now = Number.isFinite(options.now) ? options.now : this.now();
    if (!asObject(entry) || typeof entry.batchId !== 'string' || !SAFE_BATCH_ID_RE.test(entry.batchId)) {
      return { ok: false, reason: 'entry_invalid' };
    }
    // Authoritative persisted state is required; an in-memory stale object
    // must never create/resurrect an entry that is absent after ack/dead-letter.
    const persistedFile = this.entryFile(entry.batchId);
    const commitBlocked = this.commitUnknownErrorFor(persistedFile);
    if (commitBlocked) return commitBlocked;
    const persisted = this.getEntry(entry.batchId);
    if (persisted === null) {
      return {
        ok: false,
        reason: 'persisted_entry_missing',
        persisted: false,
        currentState: entry.state ?? null,
      };
    }
    const current = persisted;
    const currentState = normalizeSpoolState(current.state);
    const postSendStates = new Set([
      'ingesting_host', 'sent', 'unknown', 'queued', 'host_terminal',
      'terminal_failed', 'reconcile_wait', 'pending_extraction',
      'ingesting_fallback', 'prewrite_rejected', 'fallback_metadata', 'dead_letter', 'ack',
    ]);
    if (!currentState || postSendStates.has(currentState)
      || current.sent === true || current.hostSent === true
      || (current.sentAt !== undefined && current.sentAt !== null)
      || current.unknown === true || current.hostUnknown === true
      || current.fbSent === true || current.fbTimedOut === true || current.fbUnknown === true
      || current.fallbackSent === true || current.fallbackUnknown === true) {
      return {
        ok: false,
        reason: `post_send_or_invalid_transition:${current.state}->candidates_stored`,
        currentState: current.state ?? null,
        persisted: persisted !== null,
      };
    }
    if (currentState !== 'generated' || !canTransitionSpoolState(currentState, 'candidates_stored')) {
      return {
        ok: false,
        reason: `transition_not_allowed:${currentState}->candidates_stored`,
        currentState,
        persisted: persisted !== null,
      };
    }
    const encoded = encodeCandidates(candidates);
    if (!encoded.ok) {
      this.stats.spoolCandidatesOversizeFallbackHeuristic += 1;
      return {
        ...encoded,
        fallbackHeuristic: true,
        spoolState: 'fallback_metadata',
        sameBatchId: current.batchId,
        sameRequestIdFb: current.requestIdFb ?? null,
      };
    }
    let chosen = encoded;
    const buildTransition = (candidateEncoding) => applySpoolTransition(current, 'candidates_stored', {
      candidatesEncoding: candidateEncoding.encoding,
      candidatesJson: candidateEncoding.candidatesJson,
      candidatesBase64: candidateEncoding.candidatesBase64,
      candidatesHash: candidateEncoding.candidatesHash,
    }, { now });
    let transitioned = buildTransition(chosen);
    if (!transitioned.ok) return transitioned;
    if (chosen.encoding === 'json' && spoolByteLength(transitioned.entry) > B1_SPOOL_ENTRY_MAX_BYTES) {
      // JSON branch does not fit the 384KiB final-entry cap: try gzip branch.
      const gzipEncoded = encodeCandidates(candidates, { forceGzip: true });
      if (!gzipEncoded.ok) {
        this.stats.spoolCandidatesOversizeFallbackHeuristic += 1;
        return {
          ...gzipEncoded,
          fallbackHeuristic: true,
          spoolState: 'fallback_metadata',
          sameBatchId: current.batchId,
          sameRequestIdFb: current.requestIdFb ?? null,
        };
      }
      chosen = gzipEncoded;
      transitioned = buildTransition(chosen);
      if (!transitioned.ok) return transitioned;
      if (spoolByteLength(transitioned.entry) > B1_SPOOL_ENTRY_MAX_BYTES) {
        this.stats.spoolCandidatesOversizeFallbackHeuristic += 1;
        return {
          ok: false,
          reason: 'entry_oversize',
          metric: 'spool_candidates_oversize_fallback_heuristic',
          fallbackHeuristic: true,
          fallbackMetadataNeeded: true,
          omissionReason: 'entry_oversize',
          sameBatchId: current.batchId,
          sameRequestIdFb: current.requestIdFb ?? null,
        };
      }
    }
    const next = transitioned.entry;
    const write = this.writeEntry(next, { now });
    if (!write.ok) {
      if (write.commitUnknown || write.reason === 'commit_unknown') {
        return {
          ok: false,
          reason: 'commit_unknown',
          commitUnknown: true,
          durable: false,
          durabilityDegraded: true,
          fileMayContainNewState: true,
          entry: next,
          sameBatchId: current.batchId,
          sameRequestIdFb: current.requestIdFb ?? null,
        };
      }
      return {
        ok: false,
        reason: write.reason,
        fallbackHeuristic: write.fallbackMetadataNeeded === true,
        fallbackMetadataNeeded: write.fallbackMetadataNeeded === true,
        omissionReason: write.omissionReason,
        sameBatchId: current.batchId,
        sameRequestIdFb: current.requestIdFb ?? null,
      };
    }
    return {
      ok: true,
      entry: next,
      encoding: chosen.encoding,
      candidatesHash: chosen.candidatesHash,
      rawBytes: chosen.rawBytes,
      areaBytes: chosen.areaBytes,
      entryBytes: write.entryBytes,
    };
  }

  verifyStoredCandidates(entry) {
    return decodeCandidatesFromEntry(entry);
  }

  /**
   * PR-1 recovery boundary (no WAL/BatchLedger/CapabilityReceiptLedger):
   * fallback_metadata/_fb stay fail-closed unknown within TTL/cycle/capacity;
   * only expiry/cycle/corruption/capacity boundaries dead-letter with audit.
   * Never executes ack/reconcile_wait/ingesting_fallback recovery transitions.
   */
  recover(options = {}) {
    const now = Number.isFinite(options.now) ? options.now : this.now();
    const summary = {
      recoveredAt: now,
      retained: [],
      failClosedUnknown: 0,
      awaiting: 0,
      deadLettered: 0,
      expired: 0,
      quarantined: 0,
      migrated: 0,
      acked: 0,
      actions: [],
    };
    this.ensureDir();
    const tempsCleaned = this.cleanTemporaryFiles();
    if (tempsCleaned > 0) {
      summary.actions.push({ action: 'stale_temp_cleaned', count: tempsCleaned });
    }
    const { entries, corrupt } = this.scanEntries();
    for (const item of corrupt) {
      this.unlinkEntryFile(item.file);
      this.stats.spoolQuarantined += 1;
      this.stats.spoolCorruptQuarantined += 1;
      summary.quarantined += 1;
      summary.deadLettered += 1;
      this.recordDeadLetterAudit({
        at: now,
        batchId: item.batchId,
        state: 'corrupt',
        reason: item.reason,
      });
      this.stats.spoolDeadLetter += 1;
      summary.actions.push({ batchId: item.batchId, state: 'corrupt', action: 'dead_letter', reason: item.reason });
    }
    for (const item of entries) {
      const entry = { ...item.entry };
      let changed = false;
      // Schema migration/validation.
      if (entry.schema === undefined && normalizeSpoolState(entry.state)) {
        entry.schema = B1_SPOOL_SCHEMA;
        changed = true;
        summary.migrated += 1;
      }
      if (entry.schema !== B1_SPOOL_SCHEMA) {
        this.deadLetterEntry({ ...entry, batchId: item.batchId }, { now, file: item.file, reason: 'unknown_schema', state: item.entry.state });
        summary.deadLettered += 1;
        summary.actions.push({ batchId: item.batchId, state: item.entry.state, action: 'dead_letter', reason: 'unknown_schema' });
        continue;
      }
      if (typeof entry.batchId !== 'string' || entry.batchId.length === 0) {
        entry.batchId = item.batchId;
        changed = true;
        summary.migrated += 1;
      }
      const normalizedState = normalizeSpoolState(entry.state);
      if (!normalizedState) {
        this.deadLetterEntry(entry, { now, file: item.file, reason: 'unknown_state', state: entry.state });
        summary.deadLettered += 1;
        summary.actions.push({ batchId: item.batchId, state: item.entry.state, action: 'dead_letter', reason: 'unknown_state' });
        continue;
      }
      if (normalizedState !== entry.state) {
        entry.state = normalizedState;
        changed = true;
        summary.migrated += 1;
        if (normalizedState === 'retry_wait') entry.deferredMigrated = true;
      }
      if (!Number.isFinite(entry.createdAt) && Number.isFinite(entry.expiresAt)) {
        entry.createdAt = entry.expiresAt - B1_SPOOL_TTL_MS;
        changed = true;
      }
      if (!Number.isFinite(entry.createdAt)) {
        this.deadLetterEntry(entry, { now, file: item.file, reason: 'entry_times_invalid', state: entry.state });
        summary.deadLettered += 1;
        summary.actions.push({ batchId: entry.batchId, state: entry.state, action: 'dead_letter', reason: 'entry_times_invalid' });
        continue;
      }
      if (!Number.isFinite(entry.expiresAt)) {
        entry.expiresAt = entry.createdAt + B1_SPOOL_TTL_MS;
        changed = true;
      }
      if (entry.state === 'fallback_metadata'
        && (!Number.isFinite(entry.cycleStartedAt) || !Number.isFinite(entry.cycleDeadlineAt)
          || !Number.isFinite(entry.cycleAttempts) || !Number.isFinite(entry.totalCycles))) {
        entry.cycleStartedAt = now;
        entry.cycleDeadlineAt = Math.min(entry.expiresAt, now + B1_SPOOL_CYCLE_DEADLINE_MS);
        entry.cycleAttempts = 0;
        entry.totalCycles = 0;
        changed = true;
        summary.migrated += 1;
        if (now >= entry.expiresAt) {
          this.deadLetterEntry(entry, { now, file: item.file, reason: 'expired', state: entry.state });
          summary.deadLettered += 1;
          summary.expired += 1;
          summary.actions.push({ batchId: entry.batchId, state: entry.state, action: 'dead_letter', reason: 'expired' });
          continue;
        }
      }
      if (now >= entry.expiresAt) {
        this.deadLetterEntry(entry, { now, file: item.file, reason: 'expired', state: entry.state });
        summary.deadLettered += 1;
        summary.expired += 1;
        summary.actions.push({ batchId: entry.batchId, state: entry.state, action: 'dead_letter', reason: 'expired' });
        continue;
      }
      if ((Number.isFinite(entry.totalCycles) && entry.totalCycles > B1_SPOOL_MAX_CYCLES)
        || (Number.isFinite(entry.cycleAttempts) && entry.cycleAttempts > B1_SPOOL_MAX_CYCLE_ATTEMPTS)) {
        this.deadLetterEntry(entry, { now, file: item.file, reason: 'cycle_exhausted', state: entry.state });
        summary.deadLettered += 1;
        summary.actions.push({ batchId: entry.batchId, state: entry.state, action: 'dead_letter', reason: 'cycle_exhausted' });
        continue;
      }
      if (spoolByteLength(entry) > B1_SPOOL_ENTRY_MAX_BYTES) {
        this.deadLetterEntry(entry, { now, file: item.file, reason: 'entry_oversize', state: entry.state });
        summary.deadLettered += 1;
        summary.actions.push({ batchId: entry.batchId, state: entry.state, action: 'dead_letter', reason: 'entry_oversize' });
        continue;
      }
      if (entry.state === 'fallback_metadata') {
        const validation = validateFallbackMetadataEntry(entry, { requireClocks: true });
        if (!validation.ok) {
          this.deadLetterEntry(entry, { now, file: item.file, reason: 'metadata_invalid', state: entry.state });
          summary.deadLettered += 1;
          summary.actions.push({ batchId: entry.batchId, state: entry.state, action: 'dead_letter', reason: 'metadata_invalid' });
          continue;
        }
        if (changed) {
          try {
            this.atomicWrite(item.file, JSON.stringify(entry));
          } catch {
            // Leave persisted entry for next recover; do not claim transition.
          }
        }
        summary.retained.push({ batchId: entry.batchId, state: entry.state });
        summary.failClosedUnknown += 1;
        summary.actions.push({
          batchId: entry.batchId,
          state: entry.state,
          action: 'retain_unknown_fail_closed',
          reason: 'pr1_no_wal_fail_closed',
        });
        continue;
      }
      if ((entry.candidatesEncoding !== undefined && entry.candidatesEncoding !== null)
        || entry.state === 'candidates_stored'
        || (entry.state === 'awaiting_b1_sidecar' && entry.candidatesHash && entry.candidatesEncoding)) {
        const decoded = decodeCandidatesFromEntry(entry);
        if (!decoded.ok) {
          this.deadLetterEntry(entry, { now, file: item.file, reason: `candidates_invalid:${decoded.reason}`, state: entry.state });
          summary.deadLettered += 1;
          summary.quarantined += 1;
          summary.actions.push({ batchId: entry.batchId, state: entry.state, action: 'dead_letter', reason: decoded.reason });
          continue;
        }
      }
      if (entry.state === 'awaiting_b1_sidecar') {
        const hasChunks = Array.isArray(entry.chunks) && entry.chunks.length > 0;
        const hasCandidates = typeof entry.candidatesEncoding === 'string' && entry.candidatesEncoding.length > 0 && entry.candidatesHash;
        if (!hasChunks && !hasCandidates) {
          this.deadLetterEntry(entry, { now, file: item.file, reason: 'awaiting_missing_payload', state: entry.state });
          summary.deadLettered += 1;
          summary.actions.push({ batchId: entry.batchId, state: entry.state, action: 'dead_letter', reason: 'awaiting_missing_payload' });
          continue;
        }
        if (changed) {
          try {
            this.atomicWrite(item.file, JSON.stringify(entry));
          } catch {
            // ignore
          }
        }
        summary.retained.push({ batchId: entry.batchId, state: entry.state });
        summary.awaiting += 1;
        summary.actions.push({ batchId: entry.batchId, state: entry.state, action: 'awaiting_retained' });
        continue;
      }
      if (entry.state === 'ack' || entry.state === 'host_terminal' || entry.state === 'queued') {
        this.unlinkEntryFile(item.file);
        this.stats.spoolAcked += 1;
        summary.acked += 1;
        summary.actions.push({ batchId: entry.batchId, state: entry.state, action: 'ack' });
        continue;
      }
      if (entry.state === 'dead_letter' || entry.state === 'terminal_failed') {
        this.deadLetterEntry(entry, { now, file: item.file, reason: entry.state === 'terminal_failed' ? 'terminal_failed' : 'dead_letter', state: entry.state });
        summary.deadLettered += 1;
        summary.actions.push({ batchId: entry.batchId, state: entry.state, action: 'dead_letter', reason: entry.state });
        continue;
      }
      if (entry.state === 'generating') {
        // Crash in generating is pre-send: never replay partial output or send.
        const next = {
          ...entry,
          state: 'retry_wait',
          resumeState: 'retry_wait',
          crashRecoveredAt: now,
          updatedAt: now,
        };
        try {
          this.atomicWrite(item.file, JSON.stringify(next));
        } catch {
          // Keep original; still never send in PR-1.
        }
        summary.retained.push({ batchId: entry.batchId, state: 'retry_wait' });
        summary.actions.push({ batchId: entry.batchId, state: 'generating', action: 'retry_wait_crash' });
        continue;
      }
      if (changed) {
        try {
          this.atomicWrite(item.file, JSON.stringify(entry));
        } catch {
          // ignore
        }
      }
      const isUnknownState = ['sent', 'unknown', 'ingesting_host', 'reconcile_wait', 'pending_extraction', 'ingesting_fallback', 'prewrite_rejected'].includes(entry.state);
      summary.retained.push({ batchId: entry.batchId, state: entry.state });
      if (isUnknownState) summary.failClosedUnknown += 1;
      summary.actions.push({
        batchId: entry.batchId,
        state: entry.state,
        action: isUnknownState ? 'retain_unknown_fail_closed' : 'retained',
        ...(isUnknownState ? { reason: 'pr1_no_wal_fail_closed' } : {}),
      });
    }
    this.enforceCapacity(now, summary);
    return summary;
  }

  enforceCapacity(now = this.now(), summary = null) {
    const { entries } = this.scanEntries();
    const items = entries.map((item) => ({
      item,
      state: normalizeSpoolState(item.entry.state),
      createdAt: Number.isFinite(item.entry.createdAt) ? item.entry.createdAt : 0,
    }));
    let data = items.filter((entry) => entry.state !== 'fallback_metadata');
    let metadata = items.filter((entry) => entry.state === 'fallback_metadata');
    const waitingStates = new Set(['awaiting_b1_sidecar']);
    const unknownStates = new Set(['fallback_metadata', 'sent', 'unknown', 'ingesting_host', 'reconcile_wait', 'pending_extraction', 'ingesting_fallback', 'prewrite_rejected']);
    const deadLetterIfOver = (list, maxCount, maxBytes, reason) => {
      let count = list.length;
      let bytes = list.reduce((sum, entry) => sum + entry.item.bytes, 0);
      const sorted = list.slice().sort((a, b) => (a.createdAt - b.createdAt)
        || a.item.batchId.localeCompare(b.item.batchId));
      while ((count > maxCount || bytes > maxBytes) && sorted.length > 0) {
        const victim = sorted.shift();
        bytes -= victim.item.bytes;
        count -= 1;
        this.deadLetterEntry(victim.item.entry, { now, file: victim.item.file, reason, state: victim.state });
        if (summary) {
          summary.deadLettered += 1;
          summary.actions.push({ batchId: victim.item.batchId, state: victim.state, action: 'dead_letter', reason });
          summary.retained = summary.retained.filter((entry) => entry.batchId !== victim.item.batchId);
          if (waitingStates.has(victim.state)) summary.awaiting = Math.max(0, summary.awaiting - 1);
          if (unknownStates.has(victim.state)) summary.failClosedUnknown = Math.max(0, summary.failClosedUnknown - 1);
        }
      }
    };
    deadLetterIfOver(metadata, B1_SPOOL_METADATA_RESERVE_ENTRIES, B1_SPOOL_METADATA_RESERVE_BYTES, 'capacity');
    deadLetterIfOver(data, B1_SPOOL_DATA_MAX_ENTRIES, B1_SPOOL_DATA_MAX_BYTES, 'capacity');
    // Total hard cap includes both normal and metadata entries.
    const remaining = this.scanEntries().entries.map((item) => ({
      item,
      state: normalizeSpoolState(item.entry.state),
      createdAt: Number.isFinite(item.entry.createdAt) ? item.entry.createdAt : 0,
    })).sort((a, b) => a.createdAt - b.createdAt);
    let totalBytes = remaining.reduce((sum, entry) => sum + entry.item.bytes, 0);
    let totalCount = remaining.length;
    for (const entry of remaining) {
      if (totalCount <= B1_SPOOL_MAX_ENTRIES && totalBytes <= B1_SPOOL_MAX_BYTES) break;
      this.deadLetterEntry(entry.item.entry, { now, file: entry.item.file, reason: 'capacity', state: entry.state });
      totalBytes -= entry.item.bytes;
      totalCount -= 1;
      if (summary) {
        summary.deadLettered += 1;
        summary.actions.push({ batchId: entry.item.batchId, state: entry.state, action: 'dead_letter', reason: 'capacity' });
        summary.retained = summary.retained.filter((retained) => retained.batchId !== entry.item.batchId);
        if (waitingStates.has(entry.state)) summary.awaiting = Math.max(0, summary.awaiting - 1);
        if (unknownStates.has(entry.state)) summary.failClosedUnknown = Math.max(0, summary.failClosedUnknown - 1);
      }
    }
  }

  ensureQuarantineDir() {
    mkdirSync(this.quarantineDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.quarantineDir, 0o700);
    } catch {
      // Best effort on filesystems without POSIX chmod.
    }
  }

  quarantineFile(batchId) {
    if (typeof batchId !== 'string' || !SAFE_BATCH_ID_RE.test(batchId)) {
      throw new TypeError('invalid spool batchId');
    }
    return join(this.quarantineDir, `${batchId}.json`);
  }

  atomicWriteQuarantine(file, content) {
    this.ensureQuarantineDir();
    const tmp = spoolTemporaryFilePath(this.quarantineDir, file);
    let fd = null;
    let renamed = false;
    try {
      fd = openSync(tmp, 'wx', 0o600);
      writeFileSync(fd, content, 'utf8');
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      renameSync(tmp, file);
      renamed = true;
      this.chmodFile(file, 0o600);
      this.fsyncDir(this.quarantineDir);
    } catch (error) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {
        // ignore
      }
      this.recordDurabilityFailure(error);
      if (renamed) {
        const commitError = error instanceof Error ? error : new Error(String(error));
        commitError.commitUnknown = true;
        commitError.atomicWritePhase = 'after_rename';
        commitError.causeCode = typeof error?.code === 'string' ? error.code : 'fsync_after_rename';
        throw commitError;
      }
      throw error;
    }
  }

  quarantineEntry(entry, classification = {}, options = {}) {
    if (!asObject(entry)) return { ok: false, reason: 'entry_invalid' };
    const now = Number.isFinite(options.now) ? options.now : this.now();
    const code = typeof classification.code === 'string' && classification.code.length > 0
      ? classification.code
      : 'deleted_tombstone_prevents_resurrection';
    const record = {
      schema: B1_SPOOL_SCHEMA,
      kind: 'b1-spool-quarantine-v1',
      status: 'quarantined',
      deliveryStatus: 'quarantined',
      delivered: false,
      terminal: true,
      batchId: entry.batchId,
      code,
      reason: typeof classification.reason === 'string' ? classification.reason : code,
      httpStatus: Number.isInteger(classification.status) ? classification.status : 409,
      quarantinedAt: now,
      deliveryAttempts: Number.isFinite(entry.deliveryAttempts) ? entry.deliveryAttempts + 1 : 1,
      originalEntry: entry,
      entry,
    };
    try {
      const file = this.quarantineFile(entry.batchId);
      this.atomicWriteQuarantine(file, JSON.stringify(record));
      return { ok: true, file, record };
    } catch (error) {
      return { ok: false, reason: error?.code === 'ENOSPC' ? 'enospc' : 'quarantine_write_failed' };
    }
  }

  listQuarantinedEntries() {
    if (!existsSync(this.quarantineDir)) return [];
    const out = [];
    let names = [];
    try {
      names = readdirSync(this.quarantineDir).filter((name) => name.endsWith('.json')).sort();
    } catch {
      return [];
    }
    for (const name of names) {
      try {
        const parsed = JSON.parse(readFileSync(join(this.quarantineDir, name), 'utf8'));
        if (asObject(parsed)) out.push(parsed);
      } catch {
        // Ignore unreadable quarantine audit files for listing; keep files on disk.
      }
    }
    return out;
  }

  listQuarantineEntries() {
    return this.listQuarantinedEntries();
  }

  getQuarantinedEntry(batchId) {
    try {
      const file = this.quarantineFile(batchId);
      if (!existsSync(file)) return null;
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      return asObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  quarantineCount() {
    return this.listQuarantinedEntries().length;
  }

  effectiveExpiresAt(entry) {
    if (!asObject(entry)) return null;
    if (Number.isFinite(entry.expiresAt)) return entry.expiresAt;
    if (Number.isFinite(entry.createdAt)) return entry.createdAt + B1_SPOOL_TTL_MS;
    return null;
  }

  isDeliveryEligible(entry, options = {}) {
    if (!asObject(entry)) return false;
    const state = normalizeSpoolState(entry.state);
    if (!state) return false;
    if (state === 'fallback_metadata' || state === 'ack' || state === 'dead_letter' || state === 'generating') return false;
    const now = Number.isFinite(options.now) ? options.now : this.now();
    const expiresAt = this.effectiveExpiresAt(entry);
    if (expiresAt === null || now >= expiresAt) return false;
    const eligibleStates = options.eligibleStates instanceof Set
      ? options.eligibleStates
      : new Set(options.eligibleStates ?? B1_DELIVERY_ELIGIBLE_STATES);
    if (state === 'awaiting_b1_sidecar') {
      if (options.includeAwaiting !== true) return false;
    } else if (!eligibleStates.has(state)) {
      return false;
    }
    const hasChunks = Array.isArray(entry.chunks) && entry.chunks.length > 0;
    const hasCandidates = typeof entry.candidatesEncoding === 'string'
      && entry.candidatesEncoding.length > 0
      && typeof entry.candidatesHash === 'string'
      && entry.candidatesHash.length > 0;
    if (!hasChunks && !hasCandidates) return false;
    if (typeof options.entryFilter === 'function' && !options.entryFilter(entry)) return false;
    return true;
  }

  deadLetterExpiredInDelivery(entry, now) {
    if (!asObject(entry) || typeof entry.batchId !== 'string') return false;
    try {
      const file = this.entryFile(entry.batchId);
      if (!existsSync(file)) return false;
      if (this.commitUnknownFiles.has(file)) return false;
      this.deadLetterEntry(entry, { now, reason: 'expired', state: entry.state });
      return true;
    } catch (error) {
      this.recordDurabilityFailure(error);
      this.stats.spoolDeliveryErrors += 1;
      return false;
    }
  }

  persistDeferral(entry, { reason, status, code, finishedNow, options, response }) {
    const attempts = (Number.isFinite(entry.deliveryAttempts) ? entry.deliveryAttempts : 0) + 1;
    const delayMs = deliveryBackoffDelayMs(attempts, {
      baseMs: options.backoffBaseMs,
      maxMs: options.backoffMaxMs,
      retryAfterMs: Number.isFinite(response?.retryAfterMs) ? response.retryAfterMs : 0,
    });
    const nextAttemptAt = finishedNow + delayMs;
    const next = {
      ...entry,
      attempts: (Number.isFinite(entry.attempts) ? entry.attempts : 0) + 1,
      deliveryAttempts: attempts,
      deliveryStatus: 'deferred',
      deliveryDeferred: true,
      lastDeliveryError: reason,
      lastDeliveryStatusCode: Number.isInteger(status) ? status : null,
      lastDeliveryAttemptAt: finishedNow,
      nextAttemptAt,
    };
    const write = this.writeEntry(next, { now: finishedNow });
    if (!write.ok) this.stats.spoolDeliveryErrors += 1;
    this.stats.spoolDeliveryDeferred += 1;
    let retained = write.ok === true;
    if (!retained) {
      try {
        retained = existsSync(this.entryFile(entry.batchId));
      } catch {
        retained = false;
      }
    }
    return {
      ok: write.ok === true,
      outcome: B1_DELIVERY_OUTCOMES.DEFERRED,
      deferred: true,
      retryable: true,
      status: Number.isInteger(status) ? status : null,
      ...(code ? { code } : {}),
      reason,
      attempts,
      delayMs,
      nextAttemptAt,
      retained,
      ...(write.ok ? {} : { retainError: write.reason ?? 'write_failed' }),
    };
  }

  enqueueDelivery(task) {
    const run = () => Promise.resolve().then(task);
    const next = this.deliveryChain.then(run, run);
    this.deliveryChain = next.catch(() => undefined);
    return next;
  }

  async deliverEntry(entryOrBatchId, options = {}) {
    return this.enqueueDelivery(() => this.deliverEntryInternal(entryOrBatchId, options));
  }

  async deliverEntryInternal(entryOrBatchId, options = {}) {
    const send = typeof options.send === 'function'
      ? options.send
      : (typeof options.transport === 'function' ? options.transport : null);
    if (!send) throw new TypeError('deliverEntry requires send/transport function');
    const batchId = typeof entryOrBatchId === 'string' ? entryOrBatchId : entryOrBatchId?.batchId;
    const current = typeof batchId === 'string' ? this.getEntry(batchId) : null;
    if (!current) return { ok: false, batchId: batchId ?? null, outcome: 'missing', reason: 'not_found' };
    const checkNow = Number.isFinite(options.now) ? options.now : this.now();
    const expiresAt = this.effectiveExpiresAt(current);
    if (expiresAt === null || checkNow >= expiresAt) {
      const deadLettered = this.deadLetterExpiredInDelivery(current, checkNow);
      return {
        ok: true,
        batchId,
        outcome: 'expired',
        reason: 'expired',
        deadLettered,
        sent: false,
        delivered: false,
        quarantined: false,
        deferred: false,
      };
    }
    if (!this.isDeliveryEligible(current, { ...options, now: checkNow })) {
      return {
        ok: true,
        batchId,
        outcome: 'skipped',
        reason: 'ineligible',
        sent: false,
      };
    }
    if (Number.isFinite(current.nextAttemptAt) && checkNow < current.nextAttemptAt && options.force !== true) {
      return {
        ok: true,
        batchId,
        outcome: 'skipped',
        reason: 'backoff_not_due',
        nextAttemptAt: current.nextAttemptAt,
      };
    }
    this.stats.spoolDeliveryAttempts += 1;
    let response = null;
    try {
      response = await send(current);
    } catch (error) {
      response = {
        status: 0,
        body: {
          status: 'unavailable',
          error: { code: typeof error?.code === 'string' ? error.code : 'transport_error' },
        },
      };
    }
    const finishedNow = Number.isFinite(options.now) ? options.now : this.now();
    const classification = classifySpoolDeliveryResponse(response);
    const latest = this.getEntry(batchId) ?? current;
    const expiresAfter = this.effectiveExpiresAt(latest);
    if (classification.outcome !== B1_DELIVERY_OUTCOMES.DELIVERED
      && (expiresAfter === null || finishedNow >= expiresAfter)) {
      const deadLettered = this.deadLetterExpiredInDelivery(latest, finishedNow);
      return {
        ok: true,
        batchId,
        outcome: 'expired',
        reason: 'expired',
        deadLettered,
        sent: true,
        retained: false,
        delivered: false,
        quarantined: false,
        deferred: false,
        status: classification.status,
      };
    }
    if (classification.outcome === B1_DELIVERY_OUTCOMES.DELIVERED) {
      let removed = false;
      try {
        removed = this.unlinkEntryFile(this.entryFile(batchId));
      } catch (error) {
        this.stats.spoolDeliveryErrors += 1;
        return {
          ok: false,
          batchId,
          outcome: B1_DELIVERY_OUTCOMES.DEFERRED,
          reason: 'ack_unlink_failed',
          retained: existsSync(this.entryFile(batchId)),
          status: classification.status,
          sent: true,
        };
      }
      if (!removed) {
        this.stats.spoolDeliveryErrors += 1;
        return {
          ok: false,
          batchId,
          outcome: 'missing',
          reason: 'ack_already_missing',
          delivered: false,
          sent: true,
          status: classification.status,
        };
      }
      this.stats.spoolDelivered += 1;
      this.stats.spoolDeliveryDelivered += 1;
      this.stats.spoolAcked += 1;
      return {
        ok: true,
        batchId,
        outcome: B1_DELIVERY_OUTCOMES.DELIVERED,
        delivered: true,
        sent: true,
        status: classification.status,
        reason: classification.reason,
      };
    }
    if (classification.outcome === B1_DELIVERY_OUTCOMES.QUARANTINED) {
      const quarantined = this.quarantineEntry(latest, classification, { now: finishedNow });
      if (quarantined.ok) {
        let removed = false;
        try {
          removed = this.unlinkEntryFile(this.entryFile(batchId));
        } catch (error) {
          this.stats.spoolDeliveryErrors += 1;
          return {
            ok: false,
            batchId,
            outcome: B1_DELIVERY_OUTCOMES.DEFERRED,
            reason: 'quarantine_unlink_failed',
            retained: existsSync(this.entryFile(batchId)),
            quarantineFile: quarantined.file,
            sent: true,
          };
        }
        if (!removed) {
          this.stats.spoolDeliveryErrors += 1;
          return {
            ok: false,
            batchId,
            outcome: 'missing',
            reason: 'quarantine_pending_already_missing',
            quarantineFile: quarantined.file,
            sent: true,
          };
        }
        this.stats.spoolDeliveryQuarantined += 1;
        this.stats.spoolQuarantined += 1;
        return {
          ok: true,
          batchId,
          outcome: B1_DELIVERY_OUTCOMES.QUARANTINED,
          quarantined: true,
          delivered: false,
          sent: true,
          code: classification.code,
          reason: classification.reason,
          status: classification.status,
          quarantineFile: quarantined.file,
        };
      }
      this.stats.spoolDeliveryErrors += 1;
      const persisted = this.persistDeferral(latest, {
        reason: quarantined.reason ?? 'quarantine_write_failed',
        status: classification.status,
        code: classification.code,
        finishedNow,
        options,
        response,
      });
      return {
        ...persisted,
        ok: false,
        sent: true,
        failedOutcome: B1_DELIVERY_OUTCOMES.QUARANTINED,
      };
    }
    if (classification.status === 403) {
      const policyReason = classification.code || 'policy_forbidden';
      try {
        this.deadLetterEntry(latest, {
          now: finishedNow,
          reason: policyReason,
          state: latest.state,
        });
        return {
          ok: true,
          batchId,
          outcome: 'dead_letter',
          deadLettered: true,
          delivered: false,
          quarantined: false,
          deferred: false,
          sent: true,
          status: 403,
          code: classification.code,
          reason: policyReason,
        };
      } catch (error) {
        this.recordDurabilityFailure(error);
        this.stats.spoolDeliveryErrors += 1;
      }
    }
    const persisted = this.persistDeferral(latest, {
      reason: classification.reason,
      status: classification.status,
      code: classification.code,
      finishedNow,
      options,
      response,
    });
    return { ...persisted, sent: true };
  }

  async deliverPending(options = {}) {
    return this.enqueueDelivery(() => this.deliverPendingInternal(options));
  }

  async deliverPendingInternal(options = {}) {
    const send = typeof options.send === 'function'
      ? options.send
      : (typeof options.transport === 'function' ? options.transport : null);
    if (!send) throw new TypeError('deliverPending requires send/transport function');
    const fixedNow = Number.isFinite(options.now) ? options.now : null;
    const summary = {
      ok: true,
      attempted: 0,
      delivered: 0,
      quarantined: 0,
      deferred: 0,
      deadLettered: 0,
      skipped: 0,
      errors: 0,
      results: [],
    };
    const cleaned = this.cleanupEligibleForCapacity(fixedNow ?? this.now());
    summary.deadLettered += cleaned.expired;
    const { entries } = this.scanEntries();
    const sorted = entries.slice().sort((left, right) => {
      const leftAt = Number.isFinite(left.entry?.createdAt) ? left.entry.createdAt : 0;
      const rightAt = Number.isFinite(right.entry?.createdAt) ? right.entry.createdAt : 0;
      if (leftAt !== rightAt) return leftAt - rightAt;
      return String(left.batchId).localeCompare(String(right.batchId));
    });
    for (const item of sorted) {
      if (options.signal?.aborted) break;
      const entry = item.entry;
      const loopNow = fixedNow ?? this.now();
      const expiresAt = this.effectiveExpiresAt(entry);
      if (expiresAt === null || loopNow >= expiresAt) {
        if (this.deadLetterExpiredInDelivery(entry, loopNow)) summary.deadLettered += 1;
        summary.skipped += 1;
        summary.results.push({ batchId: entry.batchId, outcome: 'expired', reason: 'expired' });
        continue;
      }
      if (!this.isDeliveryEligible(entry, { ...options, now: loopNow })) {
        summary.skipped += 1;
        continue;
      }
      const entryOptions = { ...options, send };
      if (fixedNow !== null) entryOptions.now = fixedNow;
      else delete entryOptions.now;
      const result = await this.deliverEntryInternal(entry.batchId, entryOptions);
      if (result.outcome === 'expired') {
        if (result.deadLettered) summary.deadLettered += 1;
        summary.skipped += 1;
        summary.results.push({ batchId: entry.batchId, outcome: 'expired', reason: 'expired' });
        continue;
      }
      if (result.outcome === 'missing') {
        summary.skipped += 1;
        continue;
      }
      if (result.outcome === 'skipped') {
        summary.skipped += 1;
        summary.results.push({ batchId: entry.batchId, outcome: 'skipped', reason: result.reason });
        continue;
      }
      summary.attempted += 1;
      if (result.outcome === B1_DELIVERY_OUTCOMES.DELIVERED) summary.delivered += 1;
      else if (result.outcome === B1_DELIVERY_OUTCOMES.QUARANTINED) summary.quarantined += 1;
      else if (result.outcome === 'dead_letter') summary.deadLettered += 1;
      else summary.deferred += 1;
      if (result.ok !== true) summary.errors += 1;
      summary.results.push({
        batchId: entry.batchId,
        outcome: result.outcome,
        ...(result.code ? { code: result.code } : {}),
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.quarantineFile ? { quarantineFile: result.quarantineFile } : {}),
        ...(Number.isFinite(result.nextAttemptAt) ? { nextAttemptAt: result.nextAttemptAt } : {}),
      });
    }
    return summary;
  }

  async deliverAll(options = {}) {
    return this.deliverPending(options);
  }

  async deliverEntries(options = {}) {
    return this.deliverPending(options);
  }

  async flushDelivery(options = {}) {
    return this.deliverPending(options);
  }

  snapshot() {
    this.ensureDir();
    const { entries, corrupt } = this.scanEntries();
    let totalBytes = 0;
    let dataEntries = 0;
    let dataBytes = 0;
    let metadataEntries = 0;
    let metadataBytes = 0;
    for (const item of entries) {
      totalBytes += item.bytes;
      if (normalizeSpoolState(item.entry.state) === 'fallback_metadata') {
        metadataEntries += 1;
        metadataBytes += item.bytes;
      } else {
        dataEntries += 1;
        dataBytes += item.bytes;
      }
    }
    const quarantineCount = this.quarantineCount();
    return {
      dir: this.dir,
      entries: entries.length,
      totalBytes,
      dataEntries,
      dataBytes,
      metadataEntries,
      metadataBytes,
      corrupt: corrupt.length,
      quarantineCount,
      deliveredCount: this.stats.spoolDelivered,
      delivery: {
        attempted: this.stats.spoolDeliveryAttempts,
        delivered: this.stats.spoolDelivered,
        deferred: this.stats.spoolDeliveryDeferred,
        quarantined: this.stats.spoolDeliveryQuarantined,
        errors: this.stats.spoolDeliveryErrors,
      },
      durability: { ...this.durability, pendingCommitUnknownFiles: this.commitUnknownFiles.size },
      stats: { ...this.stats },
      deadLetterCount: this.getDeadLetterAudit().length,
    };
  }
}
