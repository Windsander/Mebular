// Shared durable canonical JSONL ledger primitives for capability ledgers
// (CapabilityReceiptLedger and DeletionLedger).
//
// Guarantees:
// - directory 0700 / file 0600;
// - canonical JSON lines chained with seq / prevHash / sha256 checksum;
// - append is a single O_APPEND write of one complete line followed by
//   fsync(file) + fsync(parent directory);
// - torn tail is truncated and quarantined; middle corruption or an unreadable
//   store fails closed (unavailable);
// - rewrite/compaction writes temp 0600 + fsync + rename + parent fsync, keeps
//   the previous snapshot as .bak until the new file is read back and validated.

import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export const LEDGER_GENESIS_HASH = '0'.repeat(64);
export const LEDGER_MAX_LINE_BYTES = 64 * 1024;
export const LEDGER_ROTATE_BYTES = 16 * 1024 * 1024;
const HASH_RE = /^[0-9a-f]{64}$/u;

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function compareUtf8Keys(a, b) {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const ca = a.charCodeAt(index);
    const cb = b.charCodeAt(index);
    if (ca === cb) continue;
    if (ca < 0x80 && cb < 0x80) return ca - cb;
    return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  }
  return a.length - b.length;
}

export function canonicalJsonStrict(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('non-finite number');
    if (Object.is(value, -0)) return '0';
    if (!Number.isSafeInteger(value)) throw new TypeError('unsafe integer');
    return String(value);
  }
  if (Array.isArray(value)) {
    let out = '[';
    for (let index = 0; index < value.length; index += 1) {
      const entry = value[index];
      if (entry === undefined) throw new TypeError('undefined array entry');
      if (index > 0) out += ',';
      out += canonicalJsonStrict(entry);
    }
    return `${out}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined);
    keys.sort(compareUtf8Keys);
    let out = '{';
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      if (index > 0) out += ',';
      out += `${JSON.stringify(key)}:${canonicalJsonStrict(value[key])}`;
    }
    return `${out}}`;
  }
  throw new TypeError(`unsupported type ${type}`);
}

export function ledgerSha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

export async function ensureLedgerDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => undefined);
}

export async function syncLedgerDir(dir) {
  if (process.platform === 'win32') return;
  const handle = await open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export class DurableLedgerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DurableLedgerError';
    this.code = code;
    this.retryable = code === 'ledger_write_failed';
  }
}

export class DurableJsonlLedger {
  constructor(options) {
    if (!options || typeof options.filePath !== 'string' || options.filePath.length === 0) {
      throw new TypeError('DurableJsonlLedger requires filePath');
    }
    this.filePath = options.filePath;
    this.dir = dirname(options.filePath);
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.validateRecord = typeof options.validateRecord === 'function' ? options.validateRecord : () => null;
    this.maxLineBytes = Number.isSafeInteger(options.maxLineBytes) && options.maxLineBytes > 0
      ? options.maxLineBytes
      : LEDGER_MAX_LINE_BYTES;
    this.rotateBytes = Number.isSafeInteger(options.rotateBytes) && options.rotateBytes > 0
      ? options.rotateBytes
      : LEDGER_ROTATE_BYTES;
    this.allowSeqGaps = options.allowSeqGaps === true;
    this.records = [];
    this.meta = null;
    this.unavailableReason = null;
    this.initialized = false;
    this.quarantinedTorn = 0;
    this.fileBytes = 0;
    this.queue = Promise.resolve();
  }

  get available() {
    return this.unavailableReason === null;
  }

  status() {
    return {
      state: this.unavailableReason === null ? 'healthy' : 'unavailable',
      unavailableReason: this.unavailableReason,
      records: this.records.length,
      fileBytes: this.fileBytes,
      quarantinedTorn: this.quarantinedTorn,
      hasFile: this.fileBytes > 0 || this.records.length > 0,
    };
  }

  _serialize(operation) {
    const run = this.queue.then(operation, operation);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  _parseRecordLine(line) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { ok: false, reason: 'ledger_invalid_json' };
    }
    if (!isPlainObject(parsed)) return { ok: false, reason: 'ledger_invalid_record' };
    const checksum = parsed.checksum;
    if (typeof checksum !== 'string' || !HASH_RE.test(checksum)) {
      return { ok: false, reason: 'ledger_checksum_missing' };
    }
    let expected;
    delete parsed.checksum;
    try {
      expected = ledgerSha256Hex(canonicalJsonStrict(parsed));
      parsed.checksum = checksum;
    } catch {
      parsed.checksum = checksum;
      return { ok: false, reason: 'ledger_invalid_record' };
    }
    if (expected !== checksum) return { ok: false, reason: 'ledger_checksum_mismatch' };
    if (typeof parsed.seq !== 'number' || !Number.isSafeInteger(parsed.seq) || parsed.seq < 0) {
      return { ok: false, reason: 'ledger_invalid_seq' };
    }
    if (typeof parsed.prevHash !== 'string' || !HASH_RE.test(parsed.prevHash)) {
      return { ok: false, reason: 'ledger_invalid_prev_hash' };
    }
    if (Buffer.byteLength(line, 'utf8') > this.maxLineBytes) {
      return { ok: false, reason: 'ledger_line_too_large' };
    }
    const invalid = this.validateRecord(parsed);
    if (invalid) return { ok: false, reason: invalid };
    return { ok: true, record: parsed };
  }

  _parseBytes(bytes) {
    if (bytes.length === 0) {
      return { meta: null, records: [], unavailableReason: null, tornTail: null };
    }
    const lines = [];
    let start = 0;
    for (let index = 0; index < bytes.length; index += 1) {
      if (bytes[index] === 0x0a) {
        lines.push({ start, end: index + 1, text: bytes.subarray(start, index).toString('utf8'), hasNewline: true });
        start = index + 1;
      }
    }
    if (start < bytes.length) {
      lines.push({ start, end: bytes.length, text: bytes.subarray(start).toString('utf8'), hasNewline: false });
    }
    const parsedRecords = [];
    let meta = null;
    let previousSeq = -1;
    let previousHash = LEDGER_GENESIS_HASH;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const isLast = index === lines.length - 1;
      if (isLast && !line.hasNewline) {
        return { meta, records: parsedRecords, unavailableReason: null, tornTail: { bytes: bytes.subarray(line.start), offset: line.start } };
      }
      const parsed = this._parseRecordLine(line.text);
      if (!parsed.ok) {
        return { meta: null, records: [], unavailableReason: parsed.reason, tornTail: null };
      }
      const record = parsed.record;
      if (index === 0 && record.recordType === 'meta') {
        if (record.seq !== 0) {
          return { meta: null, records: [], unavailableReason: 'ledger_invalid_meta', tornTail: null };
        }
        if (record.prevHash !== LEDGER_GENESIS_HASH) {
          return { meta: null, records: [], unavailableReason: 'ledger_chain_mismatch', tornTail: null };
        }
        meta = record;
        previousSeq = 0;
        previousHash = record.checksum;
        continue;
      }
      if (record.recordType === 'meta') {
        return { meta: null, records: [], unavailableReason: 'ledger_invalid_meta', tornTail: null };
      }
      const expectedSeq = previousSeq + 1;
      if (record.seq <= previousSeq || (!this.allowSeqGaps && record.seq !== expectedSeq)) {
        return { meta: null, records: [], unavailableReason: 'ledger_chain_mismatch', tornTail: null };
      }
      if (record.prevHash !== previousHash) {
        return { meta: null, records: [], unavailableReason: 'ledger_chain_mismatch', tornTail: null };
      }
      previousSeq = record.seq;
      previousHash = record.checksum;
      parsedRecords.push(record);
    }
    return { meta, records: parsedRecords, unavailableReason: null, tornTail: null };
  }

  async _writeQuarantine(bytes) {
    const name = `${basename(this.filePath)}.torn-${this.now()}-${randomUUID().slice(0, 8)}`;
    const target = join(this.dir, name);
    const handle = await open(target, 'wx', 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(target, 0o600).catch(() => undefined);
    return name;
  }

  async init() {
    return this._serialize(() => this._load());
  }

  async reload() {
    this.unavailableReason = null;
    return this._serialize(() => this._load());
  }

  async _load() {
    let quarantinedTorn = null;
    try {
      await ensureLedgerDir(this.dir);
      let bytes;
      try {
        bytes = await readFile(this.filePath);
      } catch (error) {
        if (error?.code === 'ENOENT') {
          this.records = [];
          this.meta = null;
          this.unavailableReason = null;
          this.initialized = true;
          this.fileBytes = 0;
          return { ok: true, state: 'healthy', unavailableReason: null, quarantinedTorn: null, records: 0, meta: null };
        }
        throw error;
      }
      const parsed = this._parseBytes(bytes);
      if (parsed.unavailableReason !== null) {
        this.records = [];
        this.meta = null;
        this.unavailableReason = parsed.unavailableReason;
        this.initialized = true;
        this.fileBytes = bytes.length;
        return { ok: false, state: 'unavailable', unavailableReason: parsed.unavailableReason, quarantinedTorn: null, records: 0, meta: null };
      }
      if (parsed.tornTail) {
        const quarantineName = await this._writeQuarantine(parsed.tornTail.bytes);
        const handle = await open(this.filePath, 'r+');
        try {
          await handle.truncate(parsed.tornTail.offset);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await syncLedgerDir(this.dir);
        this.quarantinedTorn += 1;
        quarantinedTorn = { bytes: parsed.tornTail.bytes.length, quarantineName, truncatedTo: parsed.tornTail.offset };
      }
      this.records = parsed.records;
      this.meta = parsed.meta;
      this.unavailableReason = null;
      this.initialized = true;
      this.fileBytes = parsed.tornTail ? parsed.tornTail.offset : bytes.length;
      return {
        ok: true,
        state: 'healthy',
        unavailableReason: null,
        quarantinedTorn,
        records: this.records.length,
        meta: this.meta,
      };
    } catch {
      this.records = [];
      this.meta = null;
      this.unavailableReason = 'ledger_unreadable';
      this.initialized = true;
      return { ok: false, state: 'unavailable', unavailableReason: 'ledger_unreadable', quarantinedTorn: null, records: 0, meta: null };
    }
  }

  _lastSeq() {
    const last = this.records[this.records.length - 1];
    return last ? last.seq : 0;
  }

  async append(fields) {
    return this._serialize(async () => {
      if (!this.initialized) await this._load();
      if (this.unavailableReason !== null) {
        throw new DurableLedgerError('ledger_unavailable', 'ledger unavailable');
      }
      const seq = this._lastSeq() + 1;
      const prevHash = this.records.length > 0
        ? this.records[this.records.length - 1].checksum
        : (this.meta ? this.meta.checksum : LEDGER_GENESIS_HASH);
      const record = { ...fields, seq, prevHash };
      const checksum = ledgerSha256Hex(canonicalJsonStrict(record));
      const full = { ...record, checksum };
      const line = `${canonicalJsonStrict(full)}\n`;
      if (Buffer.byteLength(line, 'utf8') > this.maxLineBytes) {
        throw new TypeError('ledger line exceeds bounded size');
      }
      await ensureLedgerDir(this.dir);
      let handle = null;
      try {
        handle = await open(this.filePath, 'a', 0o600);
        await handle.writeFile(line, 'utf8');
        await handle.sync();
        await handle.close();
        handle = null;
        await chmod(this.filePath, 0o600).catch(() => undefined);
        await syncLedgerDir(this.dir);
      } catch {
        if (handle) await handle.close().catch(() => undefined);
        await this._load();
        throw new DurableLedgerError('ledger_write_failed', 'ledger append failed');
      }
      this.records.push(full);
      this.fileBytes += Buffer.byteLength(line, 'utf8');
      this.initialized = true;
      return full;
    });
  }

  /**
   * Atomically rewrite the ledger preserving record seq values and replaying the
   * hash chain. `meta` (optional) is written as the first seq=0 record.
   */
  async rewrite({ records, meta = null } = {}) {
    return this._serialize(async () => {
      if (!this.initialized) await this._load();
      if (this.unavailableReason !== null) {
        throw new DurableLedgerError('ledger_unavailable', 'ledger unavailable');
      }
      const events = [...(records ?? this.records)].sort((a, b) => a.seq - b.seq);
      const nextMeta = meta ?? this.meta;
      await ensureLedgerDir(this.dir);
      const tempPath = join(this.dir, `${basename(this.filePath)}.tmp-${process.pid}-${randomUUID()}`);
      const lines = [];
      let previousHash = LEDGER_GENESIS_HASH;
      let metaRecord = null;
      if (nextMeta) {
        const { checksum: _c, prevHash: _p, seq: _s, recordType: _t, ...metaFields } = nextMeta;
        const base = { ...metaFields, recordType: 'meta', seq: 0, prevHash: LEDGER_GENESIS_HASH };
        const checksum = ledgerSha256Hex(canonicalJsonStrict(base));
        metaRecord = { ...base, checksum };
        lines.push(`${canonicalJsonStrict(metaRecord)}\n`);
        previousHash = checksum;
      }
      const rebuilt = [];
      for (const original of events) {
        if (original.recordType === 'meta') continue;
        const { checksum: _c, prevHash: _p, ...rest } = original;
        const base = { ...rest, prevHash: previousHash };
        const checksum = ledgerSha256Hex(canonicalJsonStrict(base));
        const full = { ...base, checksum };
        lines.push(`${canonicalJsonStrict(full)}\n`);
        previousHash = checksum;
        rebuilt.push(full);
      }
      const content = lines.join('');
      const handle = await open(tempPath, 'wx', 0o600);
      try {
        await handle.writeFile(content, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await chmod(tempPath, 0o600).catch(() => undefined);
      const readback = this._parseBytes(Buffer.from(content, 'utf8'));
      if (readback.unavailableReason !== null || readback.tornTail || readback.records.length !== rebuilt.length) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        throw new DurableLedgerError('ledger_write_failed', 'ledger rewrite verification failed');
      }
      let backupPath = null;
      try {
        let exists = false;
        try {
          await stat(this.filePath);
          exists = true;
        } catch {
          exists = false;
        }
        if (exists) {
          backupPath = join(this.dir, `${basename(this.filePath)}.bak-${this.now()}-${randomUUID().slice(0, 8)}`);
          await rename(this.filePath, backupPath);
        }
        await rename(tempPath, this.filePath);
        await syncLedgerDir(this.dir);
        const verify = this._parseBytes(await readFile(this.filePath));
        if (verify.unavailableReason !== null || verify.tornTail || verify.records.length !== rebuilt.length) {
          throw new DurableLedgerError('ledger_write_failed', 'ledger rewrite readback failed');
        }
        if (backupPath) {
          await unlink(backupPath).catch(() => undefined);
          backupPath = null;
          await syncLedgerDir(this.dir);
        }
        this.meta = metaRecord ?? this.meta;
        this.records = rebuilt;
        this.fileBytes = Buffer.byteLength(content, 'utf8');
        this.initialized = true;
        return { rewritten: true, records: this.records.length, meta: this.meta, bytes: this.fileBytes };
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        if (backupPath) {
          try {
            await stat(this.filePath);
          } catch {
            await rename(backupPath, this.filePath).catch(() => undefined);
            await syncLedgerDir(this.dir).catch(() => undefined);
          }
        }
        throw error;
      }
    });
  }
}
