// Canonical JSONL ledger primitives for the deletion ledger / receipt ledger.
// Deterministic serialization (UTF-8 sorted keys, safe integers only, no undefined/float/lone surrogates),
// seq/prevHash/checksum chain validation, durable 0600/0700 append/atomic-rewrite helpers.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { SCOPES, REASONS, isPlainObject, isSafeInt, isSafeTime, safeStr, normalizeDomainValue } from './deletion-origin-v2.mjs';

export const MAX_LEDGER_LINE_BYTES = 64 * 1024;

function _localHasLoneSurrogate(text) {
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

function _localUtf8Compare(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export function canonicalJsonStrict(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) throw new Error('canonicalJsonStrict number must be safe integer');
    return String(value);
  }
  if (t === 'string') {
    if (_localHasLoneSurrogate(value)) throw new Error('canonicalJsonStrict string has lone surrogate');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => {
      if (entry === undefined) throw new Error('canonicalJsonStrict array contains undefined');
      return canonicalJsonStrict(entry);
    }).join(',')}]`;
  }
  if (t === 'object') {
    const keys = Object.keys(value).sort(_localUtf8Compare);
    const parts = [];
    for (const key of keys) {
      const entry = value[key];
      if (entry === undefined) throw new Error(`canonicalJsonStrict undefined property: ${key}`);
      parts.push(`${JSON.stringify(key)}:${canonicalJsonStrict(entry)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new Error(`canonicalJsonStrict unsupported type: ${t}`);
}

export function sha256Hex(input) {
  const h = crypto.createHash('sha256');
  return typeof input === 'string' ? h.update(input, 'utf8').digest('hex') : h.update(input).digest('hex');
}

export function sha256File(filePath) {
  return sha256Hex(fs.readFileSync(filePath));
}

export function computeLineChecksum(rowWithoutChecksum) {
  return sha256Hex(canonicalJsonStrict(rowWithoutChecksum));
}

export function encodeLedgerLine(payload, seq, prevHash) {
  if (!isPlainObject(payload)) throw new Error('ledger payload must be object');
  if (!isSafeTime(seq)) throw new Error('ledger seq must be safe integer >= 0');
  if (typeof prevHash !== 'string' || !/^[0-9a-f]{64}$/.test(prevHash)) throw new Error('ledger prevHash must be 64 lowercase hex');
  const body = { ...payload, seq, prevHash };
  for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
  const checksum = computeLineChecksum(body);
  const row = { ...body, checksum };
  const line = canonicalJsonStrict(row);
  if (Buffer.byteLength(line, 'utf8') > MAX_LEDGER_LINE_BYTES) throw new Error('ledger line exceeds 64KiB');
  return { line: `${line}\n`, row, checksum };
}

export function parseLedgerLine(line) {
  if (typeof line !== 'string' || line.length === 0) return { ok: false, reason: 'empty_line' };
  if (line.includes('\n') || line.includes('\r')) return { ok: false, reason: 'line_contains_newline' };
  if (Buffer.byteLength(line, 'utf8') > MAX_LEDGER_LINE_BYTES) return { ok: false, reason: 'line_too_long' };
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  if (!isPlainObject(row)) return { ok: false, reason: 'line_not_object' };
  if (!isSafeTime(row.seq)) return { ok: false, reason: 'seq_invalid' };
  if (typeof row.prevHash !== 'string' || !/^[0-9a-f]{64}$/.test(row.prevHash)) return { ok: false, reason: 'prev_hash_invalid' };
  if (typeof row.checksum !== 'string' || !/^[0-9a-f]{64}$/.test(row.checksum)) return { ok: false, reason: 'checksum_invalid' };
  let canonical;
  try {
    canonical = canonicalJsonStrict(row);
  } catch {
    return { ok: false, reason: 'canonical_invalid' };
  }
  if (canonical !== line) return { ok: false, reason: 'not_canonical_line' };
  const withoutChecksum = { ...row };
  delete withoutChecksum.checksum;
  let expected;
  try {
    expected = computeLineChecksum(withoutChecksum);
  } catch {
    return { ok: false, reason: 'checksum_input_invalid' };
  }
  if (expected !== row.checksum) return { ok: false, reason: 'checksum_mismatch' };
  return { ok: true, row };
}

export function parseLedgerBytes(buffer, options = {}) {
  const strictTail = options.strictTail === true;
  if (!Buffer.isBuffer(buffer)) return { ok: false, reason: 'not_buffer', rows: [], tornTail: false };
  if (buffer.length === 0) return { ok: false, reason: 'empty', rows: [], tornTail: false };
  const chunks = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] === 0x0a) {
      chunks.push(buffer.subarray(start, i));
      start = i + 1;
    }
  }
  const tail = buffer.subarray(start);
  let tornTail = false;
  if (tail.length > 0) {
    if (strictTail) return { ok: false, reason: 'non_newline_tail', rows: [], tornTail: true };
    tornTail = true;
  }
  const rows = [];
  for (const chunk of chunks) {
    const text = chunk.toString('utf8');
    if (Buffer.compare(Buffer.from(text, 'utf8'), chunk) !== 0) return { ok: false, reason: 'invalid_utf8', rows: [], tornTail };
    const parsed = parseLedgerLine(text);
    if (!parsed.ok) return { ok: false, reason: parsed.reason, rows: [], tornTail };
    rows.push(parsed.row);
  }
  const validBytes = buffer.length - tail.length;
  return { ok: true, rows, tornTail, validBytes };
}

export function fsyncDir(dirPath) {
  let fd;
  try {
    fd = fs.openSync(dirPath, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Some filesystems do not support directory fsync; file fsync + rename remains durable.
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function ensureDir0700(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dirPath, 0o700); } catch { /* ignore */ }
}

let _localTmpCounter = 0;

export function writeFileAtomicDurable(filePath, data, options = {}) {
  const mode = options.mode ?? 0o600;
  const dir = path.dirname(filePath);
  ensureDir0700(dir);
  _localTmpCounter += 1;
  const tmpPath = `${filePath}.tmp-${process.pid}-${_localTmpCounter}`;
  let fd;
  try {
    fd = fs.openSync(tmpPath, 'wx', mode);
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    fs.writeSync(fd, buf, 0, buf.length, 0);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    try { fs.chmodSync(tmpPath, mode); } catch { /* ignore */ }
    fs.renameSync(tmpPath, filePath);
    fsyncDir(dir);
    try { fs.chmodSync(filePath, mode); } catch { /* ignore */ }
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

export function appendLineDurable(filePath, line) {
  const dir = path.dirname(filePath);
  ensureDir0700(dir);
  let fd;
  try {
    fd = fs.openSync(filePath, 'a', 0o600);
    fs.writeSync(fd, Buffer.from(line, 'utf8'));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    try { fs.chmodSync(filePath, 0o600); } catch { /* ignore */ }
    fsyncDir(dir);
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    throw error;
  }
}

export function writeJsonAtomicDurable(filePath, value, options = {}) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  writeFileAtomicDurable(filePath, text, options);
}

export function statSignature(filePath) {
  try {
    const st = fs.statSync(filePath, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return null;
  }
}

export function quarantineCorruptFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const target = `${filePath}.corrupt-quarantine`;
  fs.renameSync(filePath, target);
  try {
    fs.chmodSync(target, 0o600);
    fsyncDir(path.dirname(filePath));
  } catch (error) {
    try {
      if (!fs.existsSync(filePath) && fs.existsSync(target)) fs.renameSync(target, filePath);
    } catch { /* best effort restore; still fail closed */ }
    throw error;
  }
  return target;
}

const _LOCAL_DELETION_META_KEYS = new Set([
  'event', 'recordType', 'ledgerVersion', 'schema', 'seq', 'prevHash', 'checksum', 'createdAt',
]);
const _LOCAL_DELETION_DATA_KEYS = new Set([
  'event', 'recordType', 'ledgerVersion', 'seq', 'prevHash', 'checksum', 'scopeId', 'operationId',
  'tombstoneId', 'scope', 'targetType', 'domain', 'threadId', 'actor', 'origin', 'deleteRequestId',
  'reason', 'deletedBy', 'deletionEpoch', 'deletedAt', 'requestedAt', 'originIncomplete', 'recordId',
  'detailId', 'recordIds', 'clientItemId', 'sourceChunkIds', 'batchIds', 'requestIds', 'contentHash',
  'hashKind', 'targets',
]);
const _LOCAL_FORBIDDEN_CONTENT_KEYS = new Set([
  'content', 'text', 'quote', 'path', 'credential', 'credentials', 'token', 'password', 'secret',
  'prompt', 'body', 'message', 'raw', 'bodyText', 'contentText', 'quoteText',
]);
const _LOCAL_DELETION_EVENTS = new Set(['delete_intent', 'committed', 'aborted']);

function _localContainsForbiddenKey(row) {
  for (const key of Object.keys(row)) {
    if (_LOCAL_FORBIDDEN_CONTENT_KEYS.has(key)) return true;
  }
  if (Array.isArray(row.targets)) {
    for (const target of row.targets) {
      if (!isPlainObject(target)) continue;
      for (const key of Object.keys(target)) {
        if (_LOCAL_FORBIDDEN_CONTENT_KEYS.has(key)) return true;
      }
    }
  }
  return false;
}

function _localValidateActor(actor) {
  if (!isPlainObject(actor)) return false;
  if (!['user', 'agent', 'system'].includes(actor.type)) return false;
  if (actor.agentId !== undefined && safeStr(actor.agentId, 160) === undefined) return false;
  if (actor.userId !== undefined && safeStr(actor.userId, 160) === undefined) return false;
  return true;
}

function _localValidateTargets(targets) {
  if (!Array.isArray(targets)) return false;
  for (const target of targets) {
    if (!isPlainObject(target)) return false;
    if (target.targetType !== 'record' && target.targetType !== 'detail') return false;
    if (safeStr(target.targetId, 256) === undefined) return false;
    if (target.origin !== undefined && !isPlainObject(target.origin)) return false;
  }
  return true;
}

export function validateDeletionLedgerRow(row, previous, index) {
  const errors = [];
  if (!isPlainObject(row)) return { ok: false, errors: ['row_not_object'] };
  if (row.recordType !== 'deletion') errors.push('recordType_invalid');
  if (row.ledgerVersion !== 1) errors.push('ledgerVersion_invalid');
  if (_localContainsForbiddenKey(row)) errors.push('forbidden_content_key');
  if (index === 0) {
    if (row.event !== 'meta') errors.push('meta_event_required');
    if (row.seq !== 0) errors.push('meta_seq_must_be_zero');
    if (row.prevHash !== '0'.repeat(64)) errors.push('meta_prevhash_must_be_zero');
    if (row.schema !== 1 && row.schema !== 2) errors.push('meta_schema_invalid');
    for (const key of Object.keys(row)) if (!_LOCAL_DELETION_META_KEYS.has(key)) errors.push(`meta_unknown_key:${key}`);
    if (row.createdAt !== undefined && !isSafeTime(row.createdAt)) errors.push('meta_created_at_invalid');
    return { ok: errors.length === 0, errors };
  }
  if (!previous) return { ok: false, errors: ['missing_previous_row'] };
  for (const key of Object.keys(row)) if (!_LOCAL_DELETION_DATA_KEYS.has(key)) errors.push(`unknown_key:${key}`);
  if (!_LOCAL_DELETION_EVENTS.has(row.event)) errors.push('event_invalid');
  if (row.seq !== previous.seq + 1) errors.push('seq_not_incremental');
  if (row.prevHash !== previous.checksum) errors.push('prevHash_chain_mismatch');
  if (safeStr(row.operationId, 160) === undefined) errors.push('operationId_invalid');
  if (safeStr(row.tombstoneId, 160) === undefined) errors.push('tombstoneId_invalid');
  if (normalizeDomainValue(row.domain) === undefined) errors.push('domain_invalid');
  if (!SCOPES.includes(row.scope)) errors.push('scope_invalid');
  if (row.reason !== undefined && !REASONS.includes(row.reason)) errors.push('reason_invalid');
  if (row.event === 'committed') {
    if (!isSafeTime(row.deletedAt)) errors.push('committed_deletedAt_invalid');
    if (row.requestedAt !== undefined) errors.push('committed_requestedAt_forbidden');
  } else if (row.event === 'delete_intent') {
    if (!isSafeTime(row.requestedAt)) errors.push('intent_requestedAt_invalid');
    if (row.deletedAt !== undefined) errors.push('intent_deletedAt_forbidden');
  } else if (row.event === 'aborted') {
    if (row.requestedAt !== undefined) errors.push('requestedAt_only_intent');
    if (row.deletedAt !== undefined) errors.push('aborted_deletedAt_forbidden');
  }
  if (row.threadId !== undefined && safeStr(row.threadId, 160) === undefined) errors.push('threadId_invalid');
  if (row.actor !== undefined && !_localValidateActor(row.actor)) errors.push('actor_invalid');
  if (row.deletionEpoch !== undefined && !isSafeTime(row.deletionEpoch)) errors.push('deletionEpoch_invalid');
  if (row.originIncomplete !== undefined && typeof row.originIncomplete !== 'boolean') errors.push('originIncomplete_invalid');
  if (row.recordId !== undefined && safeStr(row.recordId, 256) === undefined) errors.push('recordId_invalid');
  if (row.detailId !== undefined && safeStr(row.detailId, 256) === undefined) errors.push('detailId_invalid');
  if (row.recordIds !== undefined && !Array.isArray(row.recordIds)) errors.push('recordIds_invalid');
  if (row.clientItemId !== undefined && safeStr(row.clientItemId, 256) === undefined) errors.push('clientItemId_invalid');
  for (const field of ['sourceChunkIds', 'batchIds', 'requestIds']) {
    if (row[field] === undefined) continue;
    if (!Array.isArray(row[field]) || row[field].some((v) => safeStr(v, 256) === undefined)) errors.push(`${field}_invalid`);
  }
  if (row.contentHash !== undefined && typeof row.contentHash !== 'string') errors.push('contentHash_invalid');
  if (row.hashKind !== undefined && typeof row.hashKind !== 'string') errors.push('hashKind_invalid');
  if (row.targets !== undefined && !_localValidateTargets(row.targets)) errors.push('targets_invalid');
  if (row.targetType !== undefined && row.targetType !== 'record' && row.targetType !== 'detail') errors.push('targetType_invalid');
  if (row.scopeId !== undefined && safeStr(row.scopeId, 160) === undefined) errors.push('scopeId_invalid');
  return { ok: errors.length === 0, errors };
}

export function validateDeletionLedgerRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return { ok: false, errors: ['empty_ledger'], metaSchema: null, events: 0, committed: 0, pending: 0, aborted: 0 };
  const errors = [];
  let previous = null;
  const opStates = new Map();
  const opTombstones = new Map();
  for (let i = 0; i < rows.length; i += 1) {
    const result = validateDeletionLedgerRow(rows[i], previous, i);
    if (!result.ok) for (const err of result.errors) errors.push(`row${i}:${err}`);
    const row = rows[i];
    if (i > 0 && isPlainObject(row)) {
      const op = row.operationId;
      const state = opStates.get(op) ?? new Set();
      const isTerminal = row.event === 'committed' || row.event === 'aborted';
      if (isTerminal && state.has(row.event)) errors.push(`row${i}:duplicate_terminal_event`);
      state.add(row.event);
      opStates.set(op, state);
      if (state.has('committed') && state.has('aborted')) errors.push(`row${i}:operation_committed_and_aborted`);
      if (isTerminal) {
        const prevTomb = opTombstones.get(op);
        if (prevTomb !== undefined && prevTomb !== row.tombstoneId) errors.push(`row${i}:op_tombstone_mismatch`);
        if (prevTomb === undefined) opTombstones.set(op, row.tombstoneId);
      }
    }
    previous = row;
  }
  const metaSchema = isPlainObject(rows[0]) ? rows[0].schema : null;
  return {
    ok: errors.length === 0,
    errors,
    metaSchema,
    events: rows.length - 1,
    committed: rows.filter((r) => isPlainObject(r) && r.event === 'committed').length,
    pending: rows.filter((r) => isPlainObject(r) && r.event === 'delete_intent').length,
    aborted: rows.filter((r) => isPlainObject(r) && r.event === 'aborted').length,
  };
}

export function serializeLedgerRows(rows, schema = 2) {
  if (!Array.isArray(rows)) throw new Error('rows must be array');
  const metaInput = rows[0] && rows[0].event === 'meta' ? rows[0] : { event: 'meta', recordType: 'deletion', ledgerVersion: 1, schema, createdAt: 0 };
  const metaBase = {
    event: 'meta',
    recordType: 'deletion',
    ledgerVersion: 1,
    schema,
    ...(metaInput.createdAt !== undefined ? { createdAt: metaInput.createdAt } : {}),
  };
  const encoded = [];
  const meta = encodeLedgerLine(metaBase, 0, '0'.repeat(64));
  encoded.push(meta.row);
  let prevHash = meta.checksum;
  let seq = 1;
  const dataRows = rows.filter((row) => isPlainObject(row) && row.event !== 'meta');
  for (const input of dataRows) {
    const payload = {};
    for (const [key, value] of Object.entries(input)) {
      if (key === 'seq' || key === 'prevHash' || key === 'checksum') continue;
      if (value === undefined) continue;
      payload[key] = value;
    }
    const line = encodeLedgerLine(payload, seq, prevHash);
    encoded.push(line.row);
    prevHash = line.checksum;
    seq += 1;
  }
  const validation = validateDeletionLedgerRows(encoded);
  if (!validation.ok) throw new Error(`ledger rows invalid: ${validation.errors.join(';')}`);
  const text = `${encoded.map((row) => canonicalJsonStrict(row)).join('\n')}\n`;
  return { text, rows: encoded, validation };
}

export function readLedgerFile(filePath, options = {}) {
  const strictTail = options.strictTail === true;
  if (!fs.existsSync(filePath)) return { available: false, missing: true, reason: 'missing', rows: [], tornTail: false };
  let buffer;
  try {
    buffer = fs.readFileSync(filePath);
  } catch (error) {
    return { available: false, missing: false, reason: `read_error:${String(error?.code ?? error?.message ?? error)}`, rows: [], tornTail: false };
  }
  const parsed = parseLedgerBytes(buffer, { strictTail });
  if (!parsed.ok) {
    return {
      available: false, missing: false, reason: parsed.reason, rows: [], tornTail: parsed.tornTail === true,
      fileSha256: sha256Hex(buffer), bytes: buffer.length,
    };
  }
  const validation = validateDeletionLedgerRows(parsed.rows);
  if (!validation.ok) {
    return {
      available: false, missing: false, reason: `validation_failed:${validation.errors.slice(0, 5).join(';')}`,
      rows: [], tornTail: parsed.tornTail, errors: validation.errors,
      fileSha256: sha256Hex(buffer), bytes: buffer.length,
    };
  }
  return {
    available: true,
    missing: false,
    reason: null,
    rows: parsed.rows,
    tornTail: parsed.tornTail,
    validBytes: parsed.validBytes,
    metaSchema: validation.metaSchema,
    events: validation.events,
    committed: validation.committed,
    pending: validation.pending,
    aborted: validation.aborted,
    fileSha256: sha256Hex(buffer),
    bytes: buffer.length,
  };
}

export function appendDeletionLedgerRow(filePath, payload, options = {}) {
  let state = null;
  if (fs.existsSync(filePath)) {
    state = readLedgerFile(filePath, { strictTail: false });
    if (!state.available) throw Object.assign(new Error(`deletion ledger unavailable: ${state.reason}`), { code: 'deletion_ledger_unavailable' });
    if (state.tornTail) {
      const buf = fs.readFileSync(filePath);
      writeFileAtomicDurable(filePath, buf.subarray(0, state.validBytes), { mode: 0o600 });
      state = readLedgerFile(filePath, { strictTail: false });
      if (!state.available) throw Object.assign(new Error('deletion ledger unavailable after torn-tail truncation'), { code: 'deletion_ledger_unavailable' });
    }
  }
  if (state === null) {
    const schema = options.schema === 1 ? 1 : 2;
    const meta = encodeLedgerLine({
      event: 'meta', recordType: 'deletion', ledgerVersion: 1, schema,
      ...(options.createdAt !== undefined ? { createdAt: options.createdAt } : {}),
    }, 0, '0'.repeat(64));
    const first = encodeLedgerLine(payload, 1, meta.checksum);
    const validation = validateDeletionLedgerRows([meta.row, first.row]);
    if (!validation.ok) throw new Error(`ledger row invalid: ${validation.errors.join(';')}`);
    const text = `${canonicalJsonStrict(meta.row)}\n${canonicalJsonStrict(first.row)}\n`;
    writeFileAtomicDurable(filePath, text, { mode: 0o600 });
    return { row: first.row, meta: meta.row, initialized: true };
  }
  if (state.metaSchema === 1 && options.allowSchema1Append !== true) {
    throw Object.assign(new Error('deletion ledger schema 1 requires atomic rewrite to schema 2 before first write'), { code: 'deletion_ledger_unavailable', needsMigration: true });
  }
  const last = state.rows[state.rows.length - 1];
  const line = encodeLedgerLine(payload, last.seq + 1, last.checksum);
  const candidate = [...state.rows, line.row];
  const validation = validateDeletionLedgerRows(candidate);
  if (!validation.ok) throw new Error(`ledger row invalid: ${validation.errors.join(';')}`);
  appendLineDurable(filePath, `${canonicalJsonStrict(line.row)}\n`);
  return { row: line.row, meta: state.rows[0], initialized: false };
}

export function rewriteDeletionLedgerFile(filePath, rows, schema = 2) {
  const { text, rows: encoded } = serializeLedgerRows(rows, schema);
  const dir = path.dirname(filePath);
  ensureDir0700(dir);
  _localTmpCounter += 1;
  const tmpPath = `${filePath}.tmp-${process.pid}-${_localTmpCounter}`;
  let fd;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    const buf = Buffer.from(text, 'utf8');
    fs.writeSync(fd, buf, 0, buf.length, 0);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    try { fs.chmodSync(tmpPath, 0o600); } catch { /* ignore */ }
    const tmpVerified = readLedgerFile(tmpPath, { strictTail: true });
    if (!tmpVerified.available || tmpVerified.rows.length !== encoded.length || tmpVerified.metaSchema !== schema) {
      throw Object.assign(new Error('ledger rewrite temp readback verification failed'), { code: 'deletion_ledger_unavailable' });
    }
    fs.renameSync(tmpPath, filePath);
    fsyncDir(dir);
    try { fs.chmodSync(filePath, 0o600); } catch { /* ignore */ }
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw error;
  }
  const verified = readLedgerFile(filePath, { strictTail: true });
  if (!verified.available || verified.rows.length !== encoded.length) {
    throw Object.assign(new Error('ledger rewrite readback verification failed'), { code: 'deletion_ledger_unavailable' });
  }
  return verified;
}

export function readJsonFileSafe(filePath) {
  if (!fs.existsSync(filePath)) return { ok: false, missing: true, value: null, reason: 'missing' };
  try {
    const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return { ok: true, missing: false, value, reason: null };
  } catch (error) {
    return { ok: false, missing: false, value: null, reason: `invalid_json:${String(error?.message ?? error)}` };
  }
}

export function isSafeJsonValue(value) {
  try {
    canonicalJsonStrict(value);
    return true;
  } catch {
    return false;
  }
}

export function normalizeFileModePath(relOrAbs) {
  return path.normalize(relOrAbs);
}

// Re-export shared predicates for ledger consumers (no duplicated implementations).
export { isPlainObject, isSafeInt, isSafeTime, safeStr, normalizeDomainValue };
