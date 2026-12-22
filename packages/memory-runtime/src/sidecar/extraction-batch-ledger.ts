// Durable write-ahead ledger for B1 extraction batches.
//
// `extraction-batch-ledger.jsonl` is a local-only, append-only audit/WAL store:
// - directory 0700 / file 0600;
// - canonical JSONL lines chained with seq / prevHash / sha256 checksum;
// - every append writes one full line with O_APPEND + fsync(file) + fsync(parent);
// - rotation/compaction writes a temp file (0600) + fsync + rename + fsync(parent),
//   validates the new file, and only then deletes the old snapshot;
// - a torn tail is quarantined and truncated; middle-line corruption or an
//   unreadable store marks the ledger unavailable (fail-closed, never not_found).
//
// Only IDs, hashes, enums, timestamps and counts are stored. No chunks, quote,
// candidate, body text, path or secret ever enters this ledger.

import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const EXTRACTION_BATCH_LEDGER_FILE = 'extraction-batch-ledger.jsonl';
export const EXTRACTION_BATCH_LEDGER_TTL_MS = 72 * 60 * 60 * 1000;
export const EXTRACTION_BATCH_LEDGER_TERMINAL_MARGIN_MS = 24 * 60 * 60 * 1000;
export const EXTRACTION_BATCH_LEDGER_ROTATE_BYTES = 16 * 1024 * 1024;
export const EXTRACTION_BATCH_LEDGER_GENESIS_HASH = '0'.repeat(64);
export const EXTRACTION_BATCH_LEDGER_MAX_LINE_BYTES = 64 * 1024;

const BATCH_ID_RE = /^[A-Za-z0-9_.:-]{1,160}$/u;
const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{1,256}$/u;
const HASH_RE = /^[0-9a-f]{64}$/u;

export type ExtractionBatchTerminalOutcome = 'completed' | 'terminal_failed' | 'queued';
export type ExtractionBatchRecordedOutcome = ExtractionBatchTerminalOutcome | 'failed';
export type ExtractionBatchMode = 'host' | 'fallback';

export type ExtractionBatchEvent =
  | 'received'
  | 'staging'
  | 'ingesting'
  | 'pending'
  | 'outcome'
  | 'terminal'
  | 'aborted';

export interface ExtractionBatchLedgerRecord {
  recordType: 'batch';
  ledgerVersion: 1;
  seq: number;
  prevHash: string;
  checksum: string;
  event: ExtractionBatchEvent;
  batchId: string;
  requestId: string;
  mode: ExtractionBatchMode;
  at: number;
  receivedAt?: number;
  immutableBodyHash?: string;
  bodyHash?: string;
  stagingRef?: string | null;
  outboxRef?: string | null;
  clientItemId?: string | null;
  sourceChunkIds?: string[];
  pendingExtractionId?: string;
  outcome?: ExtractionBatchRecordedOutcome | 'prewrite_rejected';
  fallbackEligible?: boolean;
  terminalOutcome?: ExtractionBatchRecordedOutcome;
  recordsCount?: number;
  detailCount?: number;
  queued?: boolean;
  reason?: string | null;
}

export interface ExtractionBatchTornTail {
  bytes: number;
  quarantineName: string;
  truncatedTo: number;
}

export interface ExtractionBatchLedgerInitResult {
  ok: boolean;
  state: 'healthy' | 'unavailable';
  unavailableReason: string | null;
  quarantinedTorn: ExtractionBatchTornTail | null;
  records: number;
  rotated: boolean;
}

export interface ExtractionBatchLedgerStatus {
  state: 'healthy' | 'unavailable';
  unavailableReason: string | null;
  records: number;
  fileBytes: number;
  quarantinedTorn: number;
  maintenanceError: string | null;
}

export interface ExtractionBatchRequestOutcome {
  requestId: string;
  mode: ExtractionBatchMode;
  state:
    | 'received'
    | 'staging'
    | 'ingesting'
    | 'pending'
    | 'prewrite_rejected'
    | 'terminal';
  terminalOutcome?: ExtractionBatchTerminalOutcome;
  outcome?: ExtractionBatchRecordedOutcome | 'prewrite_rejected';
  fallbackEligible?: boolean;
  pendingExtractionId?: string;
  at: number;
  recordsCount?: number;
  detailCount?: number;
  queued?: boolean;
  reason?: string | null;
}

export interface ExtractionBatchSummary {
  batchId: string;
  createdAt: number;
  updatedAt: number;
  terminal: boolean;
  state: 'terminal' | 'pending' | 'unknown';
  inflight: boolean;
  terminalOutcome: ExtractionBatchTerminalOutcome | null;
  terminalRequestId: string | null;
  pendingExtractionId: string | null;
  outcomes: { h?: ExtractionBatchRequestOutcome; fb?: ExtractionBatchRequestOutcome };
  requests: ExtractionBatchRequestOutcome[];
  expiresAt: number | null;
  hasReceived: boolean;
  hasStaging: boolean;
  hasIngesting: boolean;
  hasPending: boolean;
  hasTerminal: boolean;
}

export interface ExtractionBatchLedgerAppendResult<T extends ExtractionBatchLedgerRecord> {
  appended: boolean;
  duplicate?: boolean;
  firstWins?: boolean;
  existing?: ExtractionBatchSummary | null;
  record?: T;
}

export class ExtractionBatchLedgerError extends Error {
  readonly code: 'ledger_unavailable' | 'ledger_write_failed';
  readonly retryable: boolean;

  constructor(code: 'ledger_unavailable' | 'ledger_write_failed', message: string) {
    super(message);
    this.name = 'ExtractionBatchLedgerError';
    this.code = code;
    this.retryable = true;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertSafeInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError(`${field} must be a safe integer`);
  }
  return value;
}

function canonicalJsonStrict(value: unknown): string {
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
    return `[${value.map((entry) => canonicalJsonStrict(entry)).join(',')}]`;
  }
  if (isObject(value)) {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJsonStrict(value[key])}`).join(',')}}`;
  }
  throw new TypeError(`unsupported type ${type}`);
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function normalizeTerminalOutcome(value: string): ExtractionBatchTerminalOutcome | null {
  if (value === 'completed') return 'completed';
  if (value === 'queued') return 'queued';
  if (value === 'failed' || value === 'terminal_failed') return 'terminal_failed';
  return null;
}

function modeOfRequest(requestId: string, explicit?: string): ExtractionBatchMode {
  if (explicit === 'host' || explicit === 'fallback') return explicit;
  if (requestId.endsWith('_fb')) return 'fallback';
  return 'host';
}

function outcomeSlot(mode: ExtractionBatchMode): 'h' | 'fb' {
  return mode === 'fallback' ? 'fb' : 'h';
}

export interface ExtractionBatchLedgerOptions {
  dataDir?: string;
  path?: string;
  now?: () => number;
  rotateBytes?: number;
  ttlMs?: number;
  terminalMarginMs?: number;
}

interface ParsedLedger {
  records: ExtractionBatchLedgerRecord[];
  unavailableReason: string | null;
  tornTail: { bytes: Buffer; offset: number } | null;
}

export class ExtractionBatchLedger {
  readonly path: string;
  readonly dataDir: string;
  private readonly now: () => number;
  private readonly rotateBytes: number;
  private readonly ttlMs: number;
  private readonly terminalMarginMs: number;
  private records: ExtractionBatchLedgerRecord[] = [];
  private unavailableReason: string | null = null;
  private initialized = false;
  private quarantinedTorn = 0;
  private maintenanceError: string | null = null;
  private fileBytes = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: ExtractionBatchLedgerOptions = {}) {
    if (!options.path && !options.dataDir) {
      throw new TypeError('ExtractionBatchLedger requires dataDir or path');
    }
    this.dataDir = options.dataDir ?? dirname(options.path as string);
    this.path = options.path ?? join(this.dataDir, EXTRACTION_BATCH_LEDGER_FILE);
    this.now = options.now ?? Date.now;
    this.rotateBytes = options.rotateBytes ?? EXTRACTION_BATCH_LEDGER_ROTATE_BYTES;
    this.ttlMs = options.ttlMs ?? EXTRACTION_BATCH_LEDGER_TTL_MS;
    this.terminalMarginMs = options.terminalMarginMs ?? EXTRACTION_BATCH_LEDGER_TERMINAL_MARGIN_MS;
  }

  get available(): boolean {
    return this.unavailableReason === null;
  }

  get isInitialized(): boolean {
    return this.initialized;
  }

  get unavailable(): string | null {
    return this.unavailableReason;
  }

  status(): ExtractionBatchLedgerStatus {
    return {
      state: this.unavailableReason === null ? 'healthy' : 'unavailable',
      unavailableReason: this.unavailableReason,
      records: this.records.length,
      fileBytes: this.fileBytes,
      quarantinedTorn: this.quarantinedTorn,
      maintenanceError: this.maintenanceError,
    };
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation, operation);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async ensurePrivateDir(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await chmod(this.dataDir, 0o700).catch(() => undefined);
  }

  private async syncDir(): Promise<void> {
    if (process.platform === 'win32') return;
    const handle = await open(this.dataDir, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  private async writeQuarantine(bytes: Buffer): Promise<string> {
    const name = `${EXTRACTION_BATCH_LEDGER_FILE}.torn-${this.now()}-${randomUUID().slice(0, 8)}`;
    const target = join(this.dataDir, name);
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

  private parseRecordLine(line: string): { ok: true; record: ExtractionBatchLedgerRecord } | { ok: false; reason: string } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      return { ok: false, reason: 'ledger_invalid_json' };
    }
    if (!isObject(parsed)) return { ok: false, reason: 'ledger_invalid_record' };
    const { checksum, ...rest } = parsed;
    if (typeof checksum !== 'string' || !HASH_RE.test(checksum)) {
      return { ok: false, reason: 'ledger_checksum_missing' };
    }
    let expected: string;
    try {
      expected = sha256Hex(canonicalJsonStrict(rest));
    } catch {
      return { ok: false, reason: 'ledger_invalid_record' };
    }
    if (expected !== checksum) return { ok: false, reason: 'ledger_checksum_mismatch' };
    if (parsed.recordType !== 'batch' || parsed.ledgerVersion !== 1) {
      return { ok: false, reason: 'ledger_invalid_record' };
    }
    if (typeof parsed.seq !== 'number' || !Number.isSafeInteger(parsed.seq) || parsed.seq <= 0) {
      return { ok: false, reason: 'ledger_invalid_seq' };
    }
    if (typeof parsed.prevHash !== 'string' || !HASH_RE.test(parsed.prevHash)) {
      return { ok: false, reason: 'ledger_invalid_prev_hash' };
    }
    if (typeof parsed.event !== 'string' || typeof parsed.batchId !== 'string'
      || typeof parsed.requestId !== 'string' || typeof parsed.mode !== 'string'
      || typeof parsed.at !== 'number' || !Number.isSafeInteger(parsed.at)) {
      return { ok: false, reason: 'ledger_invalid_record' };
    }
    if (parsed.event === 'terminal') {
      if (typeof parsed.terminalOutcome !== 'string'
        || normalizeTerminalOutcome(parsed.terminalOutcome) === null) {
        return { ok: false, reason: 'ledger_invalid_terminal' };
      }
    }
    if (parsed.event === 'pending' && typeof parsed.pendingExtractionId !== 'string') {
      return { ok: false, reason: 'ledger_invalid_record' };
    }
    if (Buffer.byteLength(line, 'utf8') > EXTRACTION_BATCH_LEDGER_MAX_LINE_BYTES) {
      return { ok: false, reason: 'ledger_line_too_large' };
    }
    return { ok: true, record: parsed as unknown as ExtractionBatchLedgerRecord };
  }

  private parseBytes(bytes: Buffer): ParsedLedger {
    if (bytes.length === 0) {
      return { records: [], unavailableReason: null, tornTail: null };
    }
    const lines: Array<{ start: number; end: number; text: string; hasNewline: boolean }> = [];
    let start = 0;
    for (let index = 0; index < bytes.length; index += 1) {
      if (bytes[index] === 0x0a) {
        lines.push({
          start,
          end: index + 1,
          text: bytes.subarray(start, index).toString('utf8'),
          hasNewline: true,
        });
        start = index + 1;
      }
    }
    if (start < bytes.length) {
      lines.push({
        start,
        end: bytes.length,
        text: bytes.subarray(start).toString('utf8'),
        hasNewline: false,
      });
    }
    const records: ExtractionBatchLedgerRecord[] = [];
    let previousSeq = 0;
    let previousHash = EXTRACTION_BATCH_LEDGER_GENESIS_HASH;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      const isLast = index === lines.length - 1;
      if (isLast && !line.hasNewline) {
        return { records, unavailableReason: null, tornTail: { bytes: bytes.subarray(line.start), offset: line.start } };
      }
      const parsed = this.parseRecordLine(line.text);
      if (!parsed.ok) {
        return { records: [], unavailableReason: parsed.reason, tornTail: null };
      }
      const record = parsed.record;
      if (record.seq !== previousSeq + 1) {
        return { records: [], unavailableReason: 'ledger_chain_mismatch', tornTail: null };
      }
      if (record.prevHash !== previousHash) {
        return { records: [], unavailableReason: 'ledger_chain_mismatch', tornTail: null };
      }
      previousSeq = record.seq;
      previousHash = record.checksum;
      records.push(record);
    }
    return { records, unavailableReason: null, tornTail: null };
  }

  async init(): Promise<ExtractionBatchLedgerInitResult> {
    return this.serialize(() => this.load(true));
  }

  private async load(rotateOnStart: boolean): Promise<ExtractionBatchLedgerInitResult> {
    let quarantinedTorn: ExtractionBatchTornTail | null = null;
    let rotated = false;
    try {
      await this.ensurePrivateDir();
      let bytes: Buffer;
      try {
        bytes = await readFile(this.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          this.records = [];
          this.unavailableReason = null;
          this.initialized = true;
          this.fileBytes = 0;
          return {
            ok: true,
            state: 'healthy',
            unavailableReason: null,
            quarantinedTorn: null,
            records: 0,
            rotated: false,
          };
        }
        throw error;
      }
      const parsed = this.parseBytes(bytes);
      if (parsed.unavailableReason !== null) {
        this.records = [];
        this.unavailableReason = parsed.unavailableReason;
        this.initialized = true;
        this.fileBytes = bytes.length;
        return {
          ok: false,
          state: 'unavailable',
          unavailableReason: parsed.unavailableReason,
          quarantinedTorn: null,
          records: 0,
          rotated: false,
        };
      }
      if (parsed.tornTail) {
        const quarantineName = await this.writeQuarantine(parsed.tornTail.bytes);
        const handle = await open(this.path, 'r+');
        try {
          await handle.truncate(parsed.tornTail.offset);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await this.syncDir();
        this.quarantinedTorn += 1;
        quarantinedTorn = {
          bytes: parsed.tornTail.bytes.length,
          quarantineName,
          truncatedTo: parsed.tornTail.offset,
        };
      }
      this.records = parsed.records;
      this.unavailableReason = null;
      this.initialized = true;
      this.fileBytes = parsed.tornTail ? parsed.tornTail.offset : bytes.length;
      if (rotateOnStart && this.records.length > 0 && this.fileBytes > this.rotateBytes) {
        try {
          await this.rotateUnlocked(this.now());
          rotated = true;
        } catch (error) {
          this.maintenanceError = error instanceof Error ? error.message.slice(0, 120) : 'rotate_failed';
        }
      }
      return {
        ok: true,
        state: 'healthy',
        unavailableReason: null,
        quarantinedTorn,
        records: this.records.length,
        rotated,
      };
    } catch (error) {
      this.records = [];
      this.unavailableReason = (error as NodeJS.ErrnoException)?.code === 'EACCES'
        || (error as NodeJS.ErrnoException)?.code === 'EPERM'
        ? 'ledger_unreadable'
        : 'ledger_unreadable';
      this.initialized = true;
      return {
        ok: false,
        state: 'unavailable',
        unavailableReason: this.unavailableReason,
        quarantinedTorn: null,
        records: 0,
        rotated: false,
      };
    }
  }

  async reload(): Promise<ExtractionBatchLedgerInitResult> {
    this.unavailableReason = null;
    return this.serialize(() => this.load(false));
  }

  private async appendUnlocked(build: () => Record<string, unknown>): Promise<ExtractionBatchLedgerRecord> {
    if (!this.initialized) {
      await this.load(false);
    }
    if (this.unavailableReason !== null) {
      throw new ExtractionBatchLedgerError('ledger_unavailable', 'extraction batch ledger unavailable');
    }
    const last = this.records[this.records.length - 1] ?? null;
    const seq = (last?.seq ?? 0) + 1;
    const prevHash = last?.checksum ?? EXTRACTION_BATCH_LEDGER_GENESIS_HASH;
    const extra = build();
    const fields: Record<string, unknown> = {
      recordType: 'batch',
      ledgerVersion: 1,
      seq,
      prevHash,
      ...extra,
    };
    if (typeof fields.batchId !== 'string' || !BATCH_ID_RE.test(fields.batchId)) {
      throw new TypeError('invalid batchId');
    }
    if (typeof fields.requestId !== 'string' || !REQUEST_ID_RE.test(fields.requestId)) {
      throw new TypeError('invalid requestId');
    }
    const checksum = sha256Hex(canonicalJsonStrict(fields));
    const record = { ...fields, checksum } as unknown as ExtractionBatchLedgerRecord;
    const line = `${canonicalJsonStrict(record)}\n`;
    if (Buffer.byteLength(line, 'utf8') > EXTRACTION_BATCH_LEDGER_MAX_LINE_BYTES) {
      throw new TypeError('ledger line exceeds bounded size');
    }
    await this.ensurePrivateDir();
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      handle = await open(this.path, 'a', 0o600);
      await handle.writeFile(line, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await chmod(this.path, 0o600).catch(() => undefined);
      await this.syncDir();
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined);
      // The file may now contain a partial/stale line: re-read before failing.
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'EACCES' || code === 'EPERM' || code === 'ENOSPC' || code === 'EROFS') {
        // open/write failed before any new durable line is acknowledged.
      }
      const reloaded = await this.load(false);
      if (!reloaded.ok && reloaded.state === 'unavailable') {
        // keep unavailable
      }
      throw new ExtractionBatchLedgerError('ledger_write_failed', 'extraction batch ledger append failed');
    }
    this.records.push(record);
    this.fileBytes += Buffer.byteLength(line, 'utf8');
    this.initialized = true;
    if (this.fileBytes > this.rotateBytes) {
      try {
        await this.rotateUnlocked(this.now());
      } catch (error) {
        this.maintenanceError = error instanceof Error ? error.message.slice(0, 120) : 'rotate_failed';
      }
    }
    return record;
  }

  private appendRecord<T extends ExtractionBatchLedgerRecord>(
    build: () => Record<string, unknown>,
  ): Promise<T> {
    return this.serialize(async () => (await this.appendUnlocked(build)) as T);
  }

  async recordReceived(input: {
    batchId: string;
    requestId: string;
    mode?: string;
    immutableBodyHash: string;
    stagingRef?: string | null;
    clientItemId?: string | null;
    sourceChunkIds?: string[];
    receivedAt?: number;
    at?: number;
  }): Promise<ExtractionBatchLedgerAppendResult<ExtractionBatchLedgerRecord>> {
    return this.serialize(async () => {
      if (!this.initialized) await this.load(false);
      if (this.unavailableReason !== null) {
        throw new ExtractionBatchLedgerError('ledger_unavailable', 'extraction batch ledger unavailable');
      }
      const mode = modeOfRequest(input.requestId, input.mode);
      const summary = this.summarizeUnsafe(input.batchId);
      if (summary?.terminal) {
        return { appended: false, duplicate: true, firstWins: true, existing: summary };
      }
      if (summary) {
        const existing = summary.requests.find((entry) => entry.requestId === input.requestId);
        if (existing && existing.state !== 'received') {
          return { appended: false, duplicate: true, existing: summary };
        }
        if (existing?.state === 'received') {
          return { appended: false, duplicate: true, existing: summary };
        }
      }
      const at = input.at ?? input.receivedAt ?? this.now();
      const record = await this.appendUnlocked(() => ({
        event: 'received',
        batchId: input.batchId,
        requestId: input.requestId,
        mode,
        at: assertSafeInteger(at, 'at'),
        receivedAt: assertSafeInteger(input.receivedAt ?? at, 'receivedAt'),
        immutableBodyHash: HASH_RE.test(input.immutableBodyHash) ? input.immutableBodyHash : sha256Hex(String(input.immutableBodyHash)),
        ...(input.stagingRef !== undefined ? { stagingRef: input.stagingRef } : {}),
        ...(input.clientItemId !== undefined ? { clientItemId: input.clientItemId } : {}),
        ...(Array.isArray(input.sourceChunkIds) ? { sourceChunkIds: input.sourceChunkIds.slice(0, 100) } : {}),
      }));
      return { appended: true, record, existing: this.summarizeUnsafe(input.batchId) };
    });
  }

  async recordStaging(input: {
    batchId: string;
    requestId: string;
    mode?: string;
    stagingRef: string;
    at?: number;
  }): Promise<ExtractionBatchLedgerAppendResult<ExtractionBatchLedgerRecord>> {
    return this.serialize(async () => {
      if (!this.initialized) await this.load(false);
      if (this.unavailableReason !== null) {
        throw new ExtractionBatchLedgerError('ledger_unavailable', 'extraction batch ledger unavailable');
      }
      const summary = this.summarizeUnsafe(input.batchId);
      if (summary?.terminal) {
        return { appended: false, duplicate: true, firstWins: true, existing: summary };
      }
      const existing = summary?.requests.find((entry) => entry.requestId === input.requestId);
      if (existing && ['staging', 'ingesting', 'pending', 'terminal'].includes(existing.state)) {
        return { appended: false, duplicate: true, existing: summary ?? null };
      }
      const record = await this.appendUnlocked(() => ({
        event: 'staging',
        batchId: input.batchId,
        requestId: input.requestId,
        mode: modeOfRequest(input.requestId, input.mode),
        at: assertSafeInteger(input.at ?? this.now(), 'at'),
        stagingRef: input.stagingRef,
      }));
      return { appended: true, record, existing: this.summarizeUnsafe(input.batchId) };
    });
  }

  async recordIngesting(input: {
    batchId: string;
    requestId: string;
    mode?: string;
    bodyHash: string;
    stagingRef?: string | null;
    outboxRef?: string | null;
    clientItemId?: string | null;
    at?: number;
  }): Promise<ExtractionBatchLedgerAppendResult<ExtractionBatchLedgerRecord>> {
    return this.serialize(async () => {
      if (!this.initialized) await this.load(false);
      if (this.unavailableReason !== null) {
        throw new ExtractionBatchLedgerError('ledger_unavailable', 'extraction batch ledger unavailable');
      }
      const summary = this.summarizeUnsafe(input.batchId);
      const existing = summary?.requests.find((entry) => entry.requestId === input.requestId);
      if (existing && ['ingesting', 'pending', 'terminal'].includes(existing.state)) {
        return { appended: false, duplicate: true, existing: summary ?? null };
      }
      if (summary?.terminal) {
        return { appended: false, duplicate: true, existing: summary };
      }
      const record = await this.appendUnlocked(() => ({
        event: 'ingesting',
        batchId: input.batchId,
        requestId: input.requestId,
        mode: modeOfRequest(input.requestId, input.mode),
        at: assertSafeInteger(input.at ?? this.now(), 'at'),
        bodyHash: HASH_RE.test(input.bodyHash) ? input.bodyHash : sha256Hex(String(input.bodyHash)),
        ...(input.stagingRef !== undefined ? { stagingRef: input.stagingRef } : {}),
        ...(input.outboxRef !== undefined ? { outboxRef: input.outboxRef } : {}),
        ...(input.clientItemId !== undefined ? { clientItemId: input.clientItemId } : {}),
      }));
      return { appended: true, record, existing: this.summarizeUnsafe(input.batchId) };
    });
  }

  async recordPending(input: {
    batchId: string;
    requestId: string;
    mode?: string;
    pendingExtractionId: string;
    at?: number;
  }): Promise<ExtractionBatchLedgerAppendResult<ExtractionBatchLedgerRecord>> {
    return this.serialize(async () => {
      if (!this.initialized) await this.load(false);
      if (this.unavailableReason !== null) {
        throw new ExtractionBatchLedgerError('ledger_unavailable', 'extraction batch ledger unavailable');
      }
      const summary = this.summarizeUnsafe(input.batchId);
      if (summary?.terminal) {
        return { appended: false, duplicate: true, firstWins: true, existing: summary };
      }
      if (summary?.pendingExtractionId === input.pendingExtractionId) {
        return { appended: false, duplicate: true, existing: summary };
      }
      const record = await this.appendUnlocked(() => ({
        event: 'pending',
        batchId: input.batchId,
        requestId: input.requestId,
        mode: modeOfRequest(input.requestId, input.mode),
        at: assertSafeInteger(input.at ?? this.now(), 'at'),
        pendingExtractionId: input.pendingExtractionId,
      }));
      return { appended: true, record, existing: this.summarizeUnsafe(input.batchId) };
    });
  }

  /**
   * Record `prewrite_rejected` only for the first host attempt of the batch with
   * no prior side-effect (staging/ingesting/pending/terminal) and no prior host
   * outcome. Never masquerades as a terminal outcome.
   */
  async recordPrewriteRejected(input: {
    batchId: string;
    requestId: string;
    mode?: string;
    reason?: string;
    at?: number;
  }): Promise<ExtractionBatchLedgerAppendResult<ExtractionBatchLedgerRecord> & { recorded: boolean }> {
    return this.serialize(async () => {
      if (!this.initialized) await this.load(false);
      if (this.unavailableReason !== null) {
        throw new ExtractionBatchLedgerError('ledger_unavailable', 'extraction batch ledger unavailable');
      }
      const summary = this.summarizeUnsafe(input.batchId);
      const mode = modeOfRequest(input.requestId, input.mode);
      if (mode !== 'host') {
        return { appended: false, recorded: false, existing: summary ?? null };
      }
      if (summary) {
        const priorHost = summary.requests.filter((entry) => entry.mode === 'host');
        const priorSideEffect = summary.hasStaging || summary.hasIngesting || summary.hasPending || summary.hasTerminal;
        const priorOutcome = priorHost.some((entry) => entry.outcome !== undefined);
        const anotherHost = priorHost.some((entry) => entry.requestId !== input.requestId);
        if (priorSideEffect || priorOutcome || anotherHost || summary.terminal) {
          return {
            appended: false,
            recorded: false,
            existing: summary,
            reason: 'prior_side_effect_or_outcome',
          } as ExtractionBatchLedgerAppendResult<ExtractionBatchLedgerRecord> & { recorded: boolean; reason: string };
        }
      }
      const record = await this.appendUnlocked(() => ({
        event: 'outcome',
        batchId: input.batchId,
        requestId: input.requestId,
        mode,
        at: assertSafeInteger(input.at ?? this.now(), 'at'),
        outcome: 'prewrite_rejected',
        fallbackEligible: true,
        reason: typeof input.reason === 'string' ? input.reason.slice(0, 120) : null,
      }));
      return {
        appended: true,
        recorded: true,
        record,
        existing: this.summarizeUnsafe(input.batchId),
      };
    });
  }

  async recordTerminal(input: {
    batchId: string;
    requestId: string;
    mode?: string;
    outcome: ExtractionBatchRecordedOutcome;
    recordsCount?: number;
    detailCount?: number;
    queued?: boolean;
    reason?: string | null;
    at?: number;
  }): Promise<ExtractionBatchLedgerAppendResult<ExtractionBatchLedgerRecord>> {
    return this.serialize(async () => {
      if (!this.initialized) await this.load(false);
      if (this.unavailableReason !== null) {
        throw new ExtractionBatchLedgerError('ledger_unavailable', 'extraction batch ledger unavailable');
      }
      const summary = this.summarizeUnsafe(input.batchId);
      if (summary?.terminal && summary.terminalOutcome) {
        return {
          appended: false,
          duplicate: true,
          firstWins: true,
          existing: summary,
        };
      }
      const normalized = normalizeTerminalOutcome(input.outcome);
      if (!normalized) throw new TypeError('invalid terminal outcome');
      const record = await this.appendUnlocked(() => ({
        event: 'terminal',
        batchId: input.batchId,
        requestId: input.requestId,
        mode: modeOfRequest(input.requestId, input.mode),
        at: assertSafeInteger(input.at ?? this.now(), 'at'),
        terminalOutcome: normalized,
        outcome: normalized,
        ...(typeof input.recordsCount === 'number' ? { recordsCount: input.recordsCount } : {}),
        ...(typeof input.detailCount === 'number' ? { detailCount: input.detailCount } : {}),
        ...(input.queued !== undefined ? { queued: input.queued === true } : {}),
        reason: typeof input.reason === 'string' ? input.reason.slice(0, 120) : null,
      }));
      return { appended: true, record, existing: this.summarizeUnsafe(input.batchId) };
    });
  }

  async recordAborted(input: {
    batchId: string;
    requestId: string;
    mode?: string;
    reason?: string;
    at?: number;
  }): Promise<ExtractionBatchLedgerAppendResult<ExtractionBatchLedgerRecord>> {
    return this.serialize(async () => {
      if (!this.initialized) await this.load(false);
      if (this.unavailableReason !== null) {
        throw new ExtractionBatchLedgerError('ledger_unavailable', 'extraction batch ledger unavailable');
      }
      const summary = this.summarizeUnsafe(input.batchId);
      if (summary?.hasStaging || summary?.hasIngesting || summary?.hasPending || summary?.terminal) {
        return { appended: false, duplicate: true, existing: summary ?? null };
      }
      const record = await this.appendUnlocked(() => ({
        event: 'aborted',
        batchId: input.batchId,
        requestId: input.requestId,
        mode: modeOfRequest(input.requestId, input.mode),
        at: assertSafeInteger(input.at ?? this.now(), 'at'),
        reason: typeof input.reason === 'string' ? input.reason.slice(0, 120) : null,
      }));
      return { appended: true, record, existing: this.summarizeUnsafe(input.batchId) };
    });
  }

  private summarizeUnsafe(batchId: string): ExtractionBatchSummary | null {
    const records = this.records.filter((record) => record.batchId === batchId);
    if (records.length === 0) return null;
    return this.summarizeRecords(batchId, records);
  }

  private summarizeRecords(batchId: string, records: ExtractionBatchLedgerRecord[]): ExtractionBatchSummary {
    let createdAt = Number.MAX_SAFE_INTEGER;
    let updatedAt = 0;
    const requestMap = new Map<string, ExtractionBatchRequestOutcome>();
    let terminalOutcome: ExtractionBatchTerminalOutcome | null = null;
    let terminalRequestId: string | null = null;
    let terminalAt: number | null = null;
    let pendingExtractionId: string | null = null;
    let hasReceived = false;
    let hasStaging = false;
    let hasIngesting = false;
    let hasPending = false;
    let hasTerminal = false;
    for (const record of records) {
      createdAt = Math.min(createdAt, record.receivedAt ?? record.at);
      updatedAt = Math.max(updatedAt, record.at);
      let entry = requestMap.get(record.requestId);
      if (!entry) {
        entry = {
          requestId: record.requestId,
          mode: record.mode,
          state: 'received',
          at: record.at,
        };
        requestMap.set(record.requestId, entry);
      }
      if (record.event === 'received') {
        hasReceived = true;
        entry.state = entry.state === 'received' ? 'received' : entry.state;
      } else if (record.event === 'staging') {
        hasStaging = true;
        if (entry.state === 'received') entry.state = 'staging';
        entry.at = record.at;
      } else if (record.event === 'ingesting') {
        hasIngesting = true;
        if (entry.state === 'received' || entry.state === 'staging') entry.state = 'ingesting';
        entry.at = record.at;
      } else if (record.event === 'pending') {
        hasPending = true;
        pendingExtractionId = record.pendingExtractionId ?? pendingExtractionId;
        entry.state = 'pending';
        entry.pendingExtractionId = record.pendingExtractionId;
        entry.at = record.at;
      } else if (record.event === 'outcome') {
        if (record.outcome === 'prewrite_rejected') {
          entry.state = 'prewrite_rejected';
          entry.outcome = 'prewrite_rejected';
          entry.fallbackEligible = record.fallbackEligible === true;
          entry.reason = record.reason ?? null;
          entry.at = record.at;
        }
      } else if (record.event === 'terminal') {
        hasTerminal = true;
        if (terminalOutcome === null) {
          terminalOutcome = normalizeTerminalOutcome(record.terminalOutcome ?? record.outcome ?? '');
          terminalRequestId = record.requestId;
          terminalAt = record.at;
        }
        entry.state = 'terminal';
        entry.terminalOutcome = normalizeTerminalOutcome(record.terminalOutcome ?? record.outcome ?? '') ?? undefined;
        entry.outcome = record.terminalOutcome ?? record.outcome;
        entry.at = record.at;
        if (typeof record.recordsCount === 'number') entry.recordsCount = record.recordsCount;
        if (typeof record.detailCount === 'number') entry.detailCount = record.detailCount;
        if (record.queued !== undefined) entry.queued = record.queued;
        entry.reason = record.reason ?? null;
      } else if (record.event === 'aborted') {
        entry.at = record.at;
        entry.reason = record.reason ?? null;
      }
    }
    const requests = [...requestMap.values()].map((entry) => ({ ...entry })).sort((a, b) => a.at - b.at);
    const outcomes: { h?: ExtractionBatchRequestOutcome; fb?: ExtractionBatchRequestOutcome } = {};
    for (const mode of ['host', 'fallback'] as const) {
      const matches = requests.filter((entry) => entry.mode === mode);
      const latest = matches[matches.length - 1];
      if (!latest) continue;
      const terminal = [...matches].reverse().find((entry) => entry.state === 'terminal');
      const prewrite = [...matches].reverse().find((entry) => entry.state === 'prewrite_rejected');
      const effective = terminal ?? latest;
      const copy: ExtractionBatchRequestOutcome = {
        ...effective,
        ...(prewrite && !terminal ? {
          state: 'prewrite_rejected',
          outcome: 'prewrite_rejected',
          fallbackEligible: prewrite.fallbackEligible === true,
          requestId: prewrite.requestId,
        } : {}),
      };
      outcomes[outcomeSlot(mode)] = copy;
    }
    const terminal = terminalOutcome !== null;
    const state: ExtractionBatchSummary['state'] = terminal
      ? 'terminal'
      : pendingExtractionId !== null
        ? 'pending'
        : 'unknown';
    const expiresAt = terminal && terminalAt !== null
      ? Math.max(createdAt + this.ttlMs, terminalAt + this.terminalMarginMs)
      : null;
    return {
      batchId,
      createdAt,
      updatedAt,
      terminal,
      state,
      inflight: !terminal,
      terminalOutcome,
      terminalRequestId,
      pendingExtractionId: terminal ? pendingExtractionId : pendingExtractionId,
      outcomes,
      requests,
      expiresAt,
      hasReceived,
      hasStaging,
      hasIngesting,
      hasPending,
      hasTerminal,
    };
  }

  getSummary(batchId: string): ExtractionBatchSummary | null {
    if (this.unavailableReason !== null) return null;
    if (typeof batchId !== 'string' || !BATCH_ID_RE.test(batchId)) return null;
    return this.summarizeUnsafe(batchId);
  }

  allSummaries(): ExtractionBatchSummary[] {
    if (this.unavailableReason !== null) return [];
    const ids = [...new Set(this.records.map((record) => record.batchId))];
    return ids
      .map((batchId) => this.summarizeUnsafe(batchId))
      .filter((entry): entry is ExtractionBatchSummary => entry !== null);
  }

  allRecords(): readonly ExtractionBatchLedgerRecord[] {
    return this.records;
  }

  private chainRecords(records: ExtractionBatchLedgerRecord[]): ExtractionBatchLedgerRecord[] {
    const out: ExtractionBatchLedgerRecord[] = [];
    let previousHash = EXTRACTION_BATCH_LEDGER_GENESIS_HASH;
    let seq = 0;
    for (const original of records) {
      seq += 1;
      const { checksum: _checksum, seq: _seq, prevHash: _prevHash, ...rest } = original;
      const fields = { ...rest, seq, prevHash: previousHash };
      const checksum = sha256Hex(canonicalJsonStrict(fields));
      const record = { ...fields, checksum } as ExtractionBatchLedgerRecord;
      out.push(record);
      previousHash = checksum;
    }
    return out;
  }

  private async writeTemp(records: ExtractionBatchLedgerRecord[]): Promise<string> {
    const tempPath = join(this.dataDir, `${EXTRACTION_BATCH_LEDGER_FILE}.tmp-${process.pid}-${randomUUID()}`);
    const lines = records.map((record) => `${canonicalJsonStrict(record)}\n`).join('');
    const handle = await open(tempPath, 'wx', 0o600);
    try {
      await handle.writeFile(lines, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tempPath, 0o600).catch(() => undefined);
    return tempPath;
  }

  private async rotateUnlocked(now: number): Promise<void> {
    if (this.unavailableReason !== null) {
      throw new ExtractionBatchLedgerError('ledger_unavailable', 'extraction batch ledger unavailable');
    }
    const summaries = this.allSummaries();
    const expired = new Set(summaries
      .filter((summary) => summary.terminal && summary.expiresAt !== null && summary.expiresAt <= now)
      .map((summary) => summary.batchId));
    const kept = this.records.filter((record) => !expired.has(record.batchId));
    const rechain = this.chainRecords(kept);
    await this.ensurePrivateDir();
    const tempPath = await this.writeTemp(rechain);
    let backupPath: string | null = null;
    try {
      const tempBytes = await readFile(tempPath);
      const verified = this.parseBytes(tempBytes);
      if (verified.unavailableReason !== null || verified.tornTail
        || verified.records.length !== rechain.length) {
        throw new Error('rotated ledger verification failed');
      }
      let exists = false;
      try {
        await stat(this.path);
        exists = true;
      } catch {
        exists = false;
      }
      if (exists) {
        backupPath = join(this.dataDir, `${EXTRACTION_BATCH_LEDGER_FILE}.bak-${now}-${randomUUID().slice(0, 8)}`);
        await rename(this.path, backupPath);
      }
      await rename(tempPath, this.path);
      await this.syncDir();
      const readback = this.parseBytes(await readFile(this.path));
      if (readback.unavailableReason !== null || readback.tornTail || readback.records.length !== rechain.length) {
        throw new Error('rotated ledger readback failed');
      }
      if (backupPath) {
        await unlink(backupPath).catch(() => undefined);
        backupPath = null;
        await this.syncDir();
      }
      this.records = rechain;
      this.fileBytes = rechain.reduce((sum, record) => sum + Buffer.byteLength(canonicalJsonStrict(record), 'utf8') + 1, 0);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      if (backupPath) {
        try {
          await stat(this.path);
        } catch {
          await rename(backupPath, this.path).catch(() => undefined);
          await this.syncDir().catch(() => undefined);
        }
      }
      throw error;
    }
  }

  async rotate(now = this.now()): Promise<{ rotated: boolean; records: number; bytes: number }> {
    return this.serialize(async () => {
      if (!this.initialized) await this.load(false);
      if (this.unavailableReason !== null) {
        throw new ExtractionBatchLedgerError('ledger_unavailable', 'extraction batch ledger unavailable');
      }
      await this.rotateUnlocked(now);
      return { rotated: true, records: this.records.length, bytes: this.fileBytes };
    });
  }

  async compact(now = this.now()): Promise<{ compacted: boolean; removed: number; records: number }> {
    return this.serialize(async () => {
      if (!this.initialized) await this.load(false);
      if (this.unavailableReason !== null) {
        throw new ExtractionBatchLedgerError('ledger_unavailable', 'extraction batch ledger unavailable');
      }
      const before = this.records.length;
      await this.rotateUnlocked(now);
      return { compacted: true, removed: before - this.records.length, records: this.records.length };
    });
  }
}
