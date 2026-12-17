// Durable redo journal for large outbox lineage normalization batches.
//
// Why: normalize may rewrite 10k+ item files. Per-file fsync serializes at
// filesystem flush latency (~10k flushes), whereas a redo journal needs one
// fsync per journal batch. Protocol:
// - before any target is renamed, the full desired content + pre-image hash
//   and the batch's lineage lock roots are appended as a self-validating record
//   to a single journal file; the journal file data (and, for the first record,
//   its directory entry + lazy-created locksRoot parent entry) is fsync'd;
// - targets are then materialized with same-directory temp + chmod 0600 +
//   atomic rename (no per-file fsync);
// - the durable journal remains on disk until the next normalize/recovery
//   replays it under the mutation lock: for each record replay acquires the
//   sorted lineage locks (mutation -> sorted lineage), re-reads under lock,
//   fsyncs matching normalized targets, durably restores old/torn/corrupt
//   targets (temp + chmod + fsync + rename + directory fsync), preserves
//   externally modified valid targets and later moved/deleted targets, then
//   removes the journal.
//
// Retention / durability disclosure: a successful normalize leaves the journal
// in place until a later normalize or startup recovery (local.init ->
// recoverRotations) replays it and checkpoints target fsyncs. Per-file fsync
// cost is therefore deferred to recovery/next normalize, not eliminated; until
// checkpoint the journal retains full item JSON bodies (already-redacted
// outbox payloads, 0600 inside 0700 locksRoot) on disk. Recovery cost is one
// fsync/restore pass proportional to journal entries.
//
// Crash/failure guarantees: a crash before a journal record is durable never
// renames its targets; a crash after it is durable leaves a replayable record
// that restores/idempotently confirms the normalized state before outbox work
// proceeds. Torn journal tails are ignored because no target was materialized
// from an un-fsynced record; corrupt complete records fail closed. A failed
// journal append/fsync is rolled back via ftruncate+fsync (or sealed with an
// invalid poison record if rollback itself fails) so an aborted batch is not
// treated as committed.

import * as nodeCrypto from 'node:crypto';

const { createHash, randomUUID } = nodeCrypto;
const cryptoHash = (nodeCrypto as unknown as {
  hash?: (algorithm: string, data: string, outputEncoding: 'hex') => string;
}).hash;
import { createReadStream } from 'node:fs';
import {
  chmod as chmodCallback,
  chmodSync,
  closeSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  rename as renameCallback,
  unlinkSync,
  writeFile as writeFileCallback,
  writeSync,
} from 'node:fs';
import { lstat, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { mapWithConcurrency } from './async-utils.js';
import { isOutboxItem } from './codec.js';
import { fsyncDirectoriesOnce } from './durable-write.js';
import { type OutboxHost } from './host.js';
import { LINEAGE_LOCK_WAIT_MS } from './paths.js';
import { LocalLayerError } from './types.js';

export interface NormalizeJournalWrite {
  path: string;
  text: string;
  beforeHash: string;
}

interface JournalEntryWire {
  t: string;
  h: string;
  c: string;
}

interface DecodedJournalRecord {
  /** Sorted lineage lock roots for new-format records; null for legacy array records. */
  locks: string[] | null;
  entries: JournalEntryWire[];
}

interface NormalizeJournalEntry {
  target: string;
  beforeHash: string;
  content: string;
}

const JOURNAL_FILE = '.normalize-journal.json';
const JOURNAL_PREFIX = 'NORM1 ';
const TEMP_PREFIX = `${process.pid}-${randomUUID().slice(0, 8)}`;
const MATERIALIZE_WRITE_OPTIONS = { encoding: 'utf8', flag: 'wx', mode: 0o600 } as const;
const MAX_JOURNAL_RECORD_BYTES = 32 * 1024 * 1024;

export function normalizeMaterializeRequiresChmod(): boolean {
  try {
    return (0o600 & ~process.umask()) !== 0o600;
  } catch {
    return true;
  }
}
let tempCounter = 0;

function nextTempPathFor(target: string): string {
  tempCounter += 1;
  // Matches ORPHAN_TEMP_RE (.json.tmp-<pid>-<hex>): safe for cleanupOrphanTempFiles.
  return `${target}.tmp-${TEMP_PREFIX}-${tempCounter.toString(16)}`;
}

const DIRECTORY_FSYNC_UNSUPPORTED_CODES = new Set([
  'EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR', 'EBADF', 'EPERM', 'EACCES', 'ENOENT',
]);

export function hashNormalizeContent(text: string): string {
  if (typeof cryptoHash === 'function') return cryptoHash('sha256', text, 'hex');
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Pre-image content fingerprint stored in the normalize journal. New records use
 * a compact 32-hex (128-bit) truncated SHA-256 digest, saving 32 bytes per entry
 * versus the legacy 64-hex full SHA-256 digest; both remain accepted during
 * replay so journals written by earlier versions recover correctly.
 */
export function hashNormalizeBeforeContent(text: string): string {
  return hashNormalizeContent(text).slice(0, 32);
}

function hashMatchesBeforeContent(text: string, expected: string): boolean {
  if (expected.length === 64) return hashNormalizeContent(text) === expected;
  return hashNormalizeBeforeContent(text) === expected;
}

/** Atomic temp + chmod 0600 + rename without per-file fsync (journal covers durability). */
export function writeNormalizedFileNoFsync(path: string, content: string, forceChmod = true): Promise<void> {
  const tmp = nextTempPathFor(path);
  return new Promise<void>((resolvePromise, rejectPromise) => {
    writeFileCallback(tmp, content, MATERIALIZE_WRITE_OPTIONS, (writeError) => {
      if (writeError) {
        rm(tmp, { force: true }).catch(() => undefined).finally(() => rejectPromise(writeError));
        return;
      }
      const finishRename = (): void => {
        renameCallback(tmp, path, (renameError) => {
          if (renameError) {
            rm(tmp, { force: true }).catch(() => undefined).finally(() => rejectPromise(renameError));
            return;
          }
          resolvePromise();
        });
      };
      // open(mode=0600) already yields 0600 under normal umasks; only pay the
      // extra chmod syscall when an unusual umask can strip owner bits.
      if (forceChmod) {
        chmodCallback(tmp, 0o600, (chmodError) => {
          if (chmodError) {
            rm(tmp, { force: true }).catch(() => undefined).finally(() => rejectPromise(chmodError));
            return;
          }
          finishRename();
        });
      } else {
        finishRename();
      }
    });
  });
}

export function fsyncDirectoryStrictSync(dir: string): void {
  let fd: number;
  try {
    fd = openSync(dir, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code ?? '';
    if (DIRECTORY_FSYNC_UNSUPPORTED_CODES.has(code)) return;
    throw error;
  }
  try {
    try {
      fsyncSync(fd);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code ?? '';
      if (!DIRECTORY_FSYNC_UNSUPPORTED_CODES.has(code)) throw error;
    }
  } finally {
    closeSync(fd);
  }
}

async function writeDurableFileRestore(targetPath: string, content: string): Promise<void> {
  const tmp = nextTempPathFor(targetPath);
  try {
    const handle = await open(tmp, 'wx', 0o600);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.chmod(0o600);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, targetPath);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function fsyncExistingFileDurable(targetPath: string): Promise<boolean> {
  let handle;
  try {
    // Windows FlushFileBuffers requires a writable handle; a read-only 'r'
    // handle throws EPERM/EACCES on fsync. Open 'r+' first; POSIX read-only
    // files may fall back to 'r' (POSIX fsync allows O_RDONLY).
    handle = await open(targetPath, 'r+');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return false;
    if (process.platform !== 'win32' && (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')) {
      try {
        handle = await open(targetPath, 'r');
      } catch (fallbackError) {
        if ((fallbackError as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
        throw fallbackError;
      }
    } else {
      throw error;
    }
  }
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  return true;
}

function journalTargetOf(root: string, path: string): string {
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  let rel: string;
  if (path.startsWith(rootPrefix)) rel = path.slice(rootPrefix.length);
  else rel = relative(root, path);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new LocalLayerError('storage_full', 'normalize journal target 路径非法');
  }
  return sep === '/' ? rel : rel.split(sep).join('/');
}

function resolveJournalTarget(root: string, target: string): string {
  if (
    target.length === 0
    || target.includes('\u0000')
    || isAbsolute(target)
    || target.split('/').includes('..')
    || !target.endsWith('.json')
  ) {
    throw new LocalLayerError('storage_full', 'normalize journal target 路径非法');
  }
  const nativeTarget = target.split('/').join(sep);
  const resolved = resolve(root, nativeTarget);
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (!resolved.startsWith(rootPrefix)) {
    throw new LocalLayerError('storage_full', 'normalize journal target 越界');
  }
  return resolved;
}

function encodeJournalRecord(entries: readonly JournalEntryWire[], locks: readonly string[]): string {
  const payload = JSON.stringify({ locks, entries });
  const length = Buffer.byteLength(payload, 'utf8');
  if (length > MAX_JOURNAL_RECORD_BYTES) {
    throw new LocalLayerError('storage_full', 'normalize journal record 超过字节上限');
  }
  const hash = hashNormalizeContent(payload);
  return `${JOURNAL_PREFIX}${length} ${hash} ${payload}\n`;
}

function decodeJournalRecord(line: string): DecodedJournalRecord {
  if (!line.startsWith(JOURNAL_PREFIX)) {
    throw new LocalLayerError('storage_full', 'normalize journal record 格式非法');
  }
  const rest = line.slice(JOURNAL_PREFIX.length);
  const firstSpace = rest.indexOf(' ');
  if (firstSpace <= 0) {
    throw new LocalLayerError('storage_full', 'normalize journal record 缺少长度/校验');
  }
  const length = Number(rest.slice(0, firstSpace));
  const afterLength = rest.slice(firstSpace + 1);
  const secondSpace = afterLength.indexOf(' ');
  if (!Number.isInteger(length) || length <= 0 || length > MAX_JOURNAL_RECORD_BYTES || secondSpace <= 0) {
    throw new LocalLayerError('storage_full', 'normalize journal record 头非法');
  }
  const expectedHash = afterLength.slice(0, secondSpace);
  const payload = afterLength.slice(secondSpace + 1);
  if (Buffer.byteLength(payload, 'utf8') !== length || hashNormalizeContent(payload) !== expectedHash) {
    throw new LocalLayerError('storage_full', 'normalize journal record 校验失败');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new LocalLayerError('storage_full', 'normalize journal record 无法解析');
  }
  let rawEntries: unknown;
  let locks: string[] | null = null;
  if (Array.isArray(parsed)) {
    // Legacy 92c59069 array records: derive lock roots from content/target on replay.
    rawEntries = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const record = parsed as { locks?: unknown; entries?: unknown };
    if (!Array.isArray(record.locks) || record.locks.length === 0
      || record.locks.some((root) => typeof root !== 'string' || root.length === 0)) {
      throw new LocalLayerError('storage_full', 'normalize journal record lineage locks 非法');
    }
    locks = [...new Set(record.locks as string[])].sort();
    rawEntries = record.entries;
  } else {
    throw new LocalLayerError('storage_full', 'normalize journal record 格式非法');
  }
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
    throw new LocalLayerError('storage_full', 'normalize journal record entries 非法');
  }
  const entries: JournalEntryWire[] = [];
  for (const raw of rawEntries) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new LocalLayerError('storage_full', 'normalize journal entry 格式非法');
    }
    const entry = raw as Partial<JournalEntryWire>;
    if (
      typeof entry.t !== 'string' || entry.t.length === 0
      || typeof entry.h !== 'string' || entry.h.length === 0
      || typeof entry.c !== 'string' || entry.c.length === 0
    ) {
      throw new LocalLayerError('storage_full', 'normalize journal entry 字段缺失');
    }
    entries.push({ t: entry.t, h: entry.h, c: entry.c });
  }
  return { locks, entries };
}

/**
 * Group-committing redo journal writer. writeBatch() queues all entries from a
 * lineage job; entries queued in the same event-loop turn share one durable
 * journal append+fsync. close() leaves the journal for later replay whenever at
 * least one durable record was committed; an empty/aborted journal is removed.
 */
export class NormalizeJournalWriter {
  private readonly journalPath: string;
  private fd: number | null = null;
  private offset = 0;
  private directorySynced = false;
  private readonly pending: Array<{
    entries: JournalEntryWire[];
    lockRoots: string[];
    resolve: () => void;
    reject: (error: Error) => void;
  }> = [];
  private flushScheduled = false;
  private closed = false;
  private created = false;
  private committedRecords = 0;
  private failure: Error | null = null;

  constructor(private readonly host: OutboxHost) {
    this.journalPath = join(host.locksRoot, JOURNAL_FILE);
  }

  writeBatch(writes: readonly NormalizeJournalWrite[], lockRoots: readonly string[]): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closed) return Promise.reject(new Error('outbox normalize journal is closed'));
    if (writes.length === 0) return Promise.resolve();
    const entries: JournalEntryWire[] = writes.map((write) => ({
      t: journalTargetOf(this.host.root, write.path),
      h: write.beforeHash,
      c: write.text,
    }));
    const roots = [...new Set(lockRoots.filter((root) => root.length > 0))];
    return new Promise<void>((resolvePromise, rejectPromise) => {
      this.pending.push({ entries, lockRoots: roots, resolve: resolvePromise, reject: rejectPromise });
      if (!this.flushScheduled) {
        this.flushScheduled = true;
        setImmediate(() => {
          this.flushScheduled = false;
          this.flushPending();
        });
      }
    });
  }

  private ensureJournalFile(): void {
    if (this.fd !== null) return;
    const dir = this.host.locksRoot;
    // init() normally creates locksRoot; normalize may be called before init on
    // an existing outbox, so create it lazily with the private-dir contract and
    // fsync the parent root directory when this creates the locksRoot entry.
    const existed = lstatSync(dir, { throwIfNoEntry: false }) !== undefined;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    if (!existed) fsyncDirectoryStrictSync(dirname(dir));
    let fd: number;
    try {
      fd = openSync(this.journalPath, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
        throw new LocalLayerError(
          'storage_full',
          'normalize journal 已存在但未被重放：拒绝覆盖待恢复记录',
        );
      }
      throw error;
    }
    this.fd = fd;
    this.created = true;
  }

  private rollbackFailedRecord(recordStart: number): Error | null {
    if (this.fd === null) return null;
    try {
      ftruncateSync(this.fd, recordStart);
      fsyncSync(this.fd);
      this.offset = recordStart;
      return null;
    } catch (error) {
      // Rollback itself failed: seal the journal from recordStart with a
      // complete invalid line so replay fails closed instead of applying the
      // aborted batch. Prior committed records before recordStart stay valid.
      try {
        const poison = Buffer.from(`${JOURNAL_PREFIX}CORRUPT-ROLLBACK\n`, 'utf8');
        let written = 0;
        while (written < poison.length) {
          written += writeSync(this.fd, poison, written, poison.length - written, recordStart + written);
        }
        this.offset = recordStart + poison.length;
        fsyncSync(this.fd);
      } catch {
        // Best effort; leave fd failure sticky and fail closed in normalize.
      }
      return error instanceof Error ? error : new Error(String(error));
    }
  }

  private flushPending(): void {
    if (this.pending.length === 0) return;
    const batches = this.pending.splice(0);
    const recordStart = this.offset;
    try {
      this.ensureJournalFile();
      const entries: JournalEntryWire[] = [];
      const lockRoots = new Set<string>();
      for (const batch of batches) {
        entries.push(...batch.entries);
        for (const root of batch.lockRoots) lockRoots.add(root);
      }
      if (lockRoots.size === 0) {
        throw new LocalLayerError('storage_full', 'normalize journal 缺少 lineage lock 域');
      }
      const line = encodeJournalRecord(entries, [...lockRoots].sort());
      const buffer = Buffer.from(line, 'utf8');
      let written = 0;
      const journalFault = this.host.normalizeJournalFault;
      if (journalFault && buffer.length > 1) {
        // Deterministic partial-write fault injection: write half the record,
        // run the hook, then finish on success (hook throws in failure tests).
        const partial = Math.max(1, Math.floor(buffer.length / 2));
        while (written < partial) {
          written += writeSync(this.fd!, buffer, written, partial - written, recordStart + written);
        }
        journalFault('partial-write');
      }
      while (written < buffer.length) {
        written += writeSync(this.fd!, buffer, written, buffer.length - written, recordStart + written);
      }
      journalFault?.('before-fsync');
      fsyncSync(this.fd!);
      if (!this.directorySynced) {
        journalFault?.('before-dir-fsync');
        fsyncDirectoryStrictSync(this.host.locksRoot);
        this.directorySynced = true;
      }
      this.offset = recordStart + buffer.length;
      this.committedRecords += 1;
      for (const batch of batches) batch.resolve();
    } catch (error) {
      const rollbackError = this.fd !== null ? this.rollbackFailedRecord(recordStart) : null;
      const failure = error instanceof Error ? error : new Error(String(error));
      const finalFailure = rollbackError
        ? new Error(`${failure.message}；normalize journal 回滚失败（${rollbackError.message}）`)
        : failure;
      this.failure = finalFailure;
      for (const batch of batches) batch.reject(finalFailure);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.pending.length > 0) {
      const failure = new Error('outbox normalize journal closed with pending writes');
      for (const batch of this.pending.splice(0)) batch.reject(failure);
    }
    if (this.fd !== null) {
      try { closeSync(this.fd); } catch { /* best effort */ }
      this.fd = null;
    }
    if (this.created && this.committedRecords === 0) {
      try { unlinkSync(this.journalPath); } catch { /* best effort */ }
      fsyncDirectoryStrictSync(this.host.locksRoot);
      this.created = false;
    }
  }
}

async function inferLegacyLockRoots(
  host: OutboxHost,
  entries: readonly NormalizeJournalEntry[],
): Promise<string[]> {
  const roots = new Set<string>();
  const addItemRoots = (value: unknown): void => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const item = value as { id?: unknown; lineageRootId?: unknown };
    if (typeof item.lineageRootId === 'string' && item.lineageRootId.length > 0) roots.add(item.lineageRootId);
    if (typeof item.id === 'string' && item.id.length > 0) roots.add(item.id);
  };
  for (const entry of entries) {
    try {
      addItemRoots(JSON.parse(entry.content) as unknown);
    } catch {
      // Content is validated by replay below; lock inference best-effort here.
    }
    try {
      const targetPath = resolveJournalTarget(host.root, entry.target);
      addItemRoots(JSON.parse(await readFile(targetPath, 'utf8')) as unknown);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT' || error instanceof SyntaxError) continue;
      throw error;
    }
  }
  if (roots.size === 0) {
    throw new LocalLayerError('storage_full', 'normalize journal 缺少 lineage lock 元数据');
  }
  return [...roots].sort();
}

function needsDurableRestore(currentText: string, entry: NormalizeJournalEntry): boolean {
  let currentValid = false;
  try {
    currentValid = isOutboxItem(JSON.parse(currentText) as unknown);
  } catch {
    currentValid = false;
  }
  if (!currentValid) return true;
  return hashMatchesBeforeContent(currentText, entry.beforeHash);
}

async function readTargetText(targetPath: string): Promise<string | null> {
  try {
    return await readFile(targetPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
}

async function processJournalLine(
  host: OutboxHost,
  line: string,
  directories: Set<string>,
  now: number,
): Promise<number> {
  const record = decodeJournalRecord(line);
  const entries: NormalizeJournalEntry[] = record.entries.map((entry) => ({
    target: entry.t,
    beforeHash: entry.h,
    content: entry.c,
  }));
  for (const entry of entries) resolveJournalTarget(host.root, entry.target);
  const lockRoots = record.locks !== null
    ? record.locks
    : await inferLegacyLockRoots(host, entries);
  const lineageOwner = `normalize_replay_${randomUUID()}`;
  return await host.withLineageLocks(lockRoots, lineageOwner, now, async () => {
    const restored = await mapWithConcurrency(entries, 16, async (entry) => {
      const targetPath = resolveJournalTarget(host.root, entry.target);
      let currentText = await readTargetText(targetPath);
      if (host.normalizeFault) await host.normalizeFault('replay-after-read', targetPath);
      // A missing target was moved/deleted by a later outbox mutation (e.g.
      // rotation/replace/dead-letter/removal); never resurrect it from the journal.
      // Normalize materialization itself is atomic rename, so an interrupted
      // normalize leaves old/new target files, never an absent target.
      if (currentText === null) return 0;
      if (currentText === entry.content) {
        const synced = await fsyncExistingFileDurable(targetPath);
        if (synced) {
          directories.add(dirname(targetPath));
          return 0;
        }
        // Removed between read and fsync: treat as subsequent deletion, do not restore.
        return 0;
      }
      if (!needsDurableRestore(currentText, entry)) {
        // Valid target changed externally/in-protocol after journal creation: preserve newer state.
        return 0;
      }
      // Re-read/recheck under the same lineage lock immediately before restore so
      // a newer valid write can never be overwritten with the stale journal image.
      currentText = await readTargetText(targetPath);
      if (currentText === null) return 0;
      if (currentText === entry.content) {
        const synced = await fsyncExistingFileDurable(targetPath);
        if (synced) {
          directories.add(dirname(targetPath));
          return 0;
        }
        return 0;
      }
      if (!needsDurableRestore(currentText, entry)) return 0;
      await writeDurableFileRestore(targetPath, entry.content);
      directories.add(dirname(targetPath));
      return 1;
    });
    let repaired = 0;
    for (const count of restored) repaired += count;
    return repaired;
  }, { durableLocks: false, waitMs: LINEAGE_LOCK_WAIT_MS });
}

/**
 * Replay the durable normalize journal under the mutation lock: per record
 * acquire sorted lineage locks (mutation -> sorted lineage), re-read/recheck
 * under lock, fsync already normalized targets, durably restore old/torn
 * targets, preserve externally changed valid targets and later moved/deleted
 * targets, fsync affected directories, then remove the journal. Returns the
 * number of targets durably restored.
 */
export async function replayNormalizeJournal(host: OutboxHost, now = host.now()): Promise<number> {
  const journalPath = join(host.locksRoot, JOURNAL_FILE);
  try {
    await lstat(journalPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 0;
    throw error;
  }
  let repaired = 0;
  const directories = new Set<string>();
  let pending = '';
  const stream = createReadStream(journalPath, { encoding: 'utf8' });
  for await (const chunk of stream) {
    pending += chunk;
    for (;;) {
      const newline = pending.indexOf('\n');
      if (newline < 0) break;
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (line.length === 0) {
        throw new LocalLayerError('storage_full', 'normalize journal 含空记录');
      }
      repaired += await processJournalLine(host, line, directories, now);
    }
  }
  // `pending` is an uncommitted torn tail (no terminating newline): fsync had
  // not returned for it, so no target was materialized from those entries.
  if (directories.size > 0) await fsyncDirectoriesOnce(directories);
  await rm(journalPath, { force: true });
  await fsyncDirectoriesOnce([host.locksRoot]);
  return repaired;
}
