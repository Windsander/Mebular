// Durable redo journal for large outbox lineage normalization batches.
//
// Why: normalize may rewrite 10k+ item files. Per-file fsync serializes at
// filesystem flush latency (~10k flushes), whereas a redo journal needs one
// fsync per journal batch. Protocol:
// - before any target is renamed, the full desired content + pre-image hash
//   is appended as a self-validating record to a single journal file and the
//   journal file data (and, for the first record, its directory entry) is
//   fsync'd;
// - targets are then materialized with same-directory temp + chmod 0600 +
//   atomic rename (no per-file fsync);
// - the durable journal remains on disk until the next normalize/recovery
//   replays it under the mutation lock: matching normalized targets are
//   fsync'd, old/torn/corrupt targets are durably restored from the journal
//   (temp + chmod + fsync + rename + directory fsync), externally modified
//   valid targets and later moved/deleted targets are preserved, then the
//   journal is removed.
//
// Crash guarantees: a crash before a journal record is durable never renames
// its targets; a crash after it is durable leaves a replayable record that
// restores/idempotently confirms the normalized state before outbox work
// proceeds (recoverRotations/normalize run under the mutation lock at
// startup). Torn journal tails are ignored because no target was materialized
// from an un-fsynced record; corrupt complete records fail closed.

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { lstat, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { mapWithConcurrency } from './async-utils.js';
import { isOutboxItem } from './codec.js';
import { fsyncDirectoriesOnce } from './durable-write.js';
import { type OutboxHost } from './host.js';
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

interface NormalizeJournalEntry {
  target: string;
  beforeHash: string;
  content: string;
}

const JOURNAL_FILE = '.normalize-journal.json';
const JOURNAL_PREFIX = 'NORM1 ';
const TEMP_PREFIX = `${process.pid}-${randomUUID().slice(0, 8)}`;
const MATERIALIZE_WRITE_OPTIONS = { encoding: 'utf8', flag: 'wx', mode: 0o600 } as const;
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
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Atomic temp + chmod 0600 + rename without per-file fsync (journal covers durability). */
export function writeNormalizedFileNoFsyncSync(path: string, content: string): void {
  const tmp = nextTempPathFor(path);
  try {
    writeFileSync(tmp, content, MATERIALIZE_WRITE_OPTIONS);
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* best effort cleanup */ }
    throw error;
  }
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
    handle = await open(targetPath, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw error;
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

function encodeJournalRecord(entries: readonly JournalEntryWire[]): string {
  const payload = JSON.stringify(entries);
  const length = Buffer.byteLength(payload, 'utf8');
  const hash = hashNormalizeContent(payload);
  return `${JOURNAL_PREFIX}${length} ${hash} ${payload}\n`;
}

function decodeJournalRecord(line: string): JournalEntryWire[] {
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
  if (!Number.isInteger(length) || length <= 0 || secondSpace <= 0) {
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
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new LocalLayerError('storage_full', 'normalize journal record entries 非法');
  }
  const entries: JournalEntryWire[] = [];
  for (const raw of parsed) {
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
  return entries;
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

  writeBatch(writes: readonly NormalizeJournalWrite[]): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closed) return Promise.reject(new Error('outbox normalize journal is closed'));
    if (writes.length === 0) return Promise.resolve();
    const entries: JournalEntryWire[] = writes.map((write) => ({
      t: journalTargetOf(this.host.root, write.path),
      h: write.beforeHash,
      c: write.text,
    }));
    return new Promise<void>((resolvePromise, rejectPromise) => {
      this.pending.push({ entries, resolve: resolvePromise, reject: rejectPromise });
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
    // an existing outbox, so create it lazily with the private-dir contract.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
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

  private flushPending(): void {
    if (this.pending.length === 0) return;
    const batches = this.pending.splice(0);
    try {
      this.ensureJournalFile();
      const entries: JournalEntryWire[] = [];
      for (const batch of batches) entries.push(...batch.entries);
      const line = encodeJournalRecord(entries);
      const buffer = Buffer.from(line, 'utf8');
      let written = 0;
      while (written < buffer.length) {
        written += writeSync(this.fd!, buffer, written, buffer.length - written, this.offset + written);
      }
      this.offset += buffer.length;
      fsyncSync(this.fd!);
      if (!this.directorySynced) {
        fsyncDirectoryStrictSync(this.host.locksRoot);
        this.directorySynced = true;
      }
      this.committedRecords += 1;
      for (const batch of batches) batch.resolve();
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.failure = failure;
      for (const batch of batches) batch.reject(failure);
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

async function processJournalLine(
  host: OutboxHost,
  line: string,
  directories: Set<string>,
): Promise<number> {
  const rawEntries = decodeJournalRecord(line);
  const entries: NormalizeJournalEntry[] = rawEntries.map((entry) => ({
    target: entry.t,
    beforeHash: entry.h,
    content: entry.c,
  }));
  for (const entry of entries) resolveJournalTarget(host.root, entry.target);
  const restored = await mapWithConcurrency(entries, 16, async (entry) => {
    const targetPath = resolveJournalTarget(host.root, entry.target);
    let currentText: string | null = null;
    try {
      currentText = await readFile(targetPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    }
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
    let currentValid = false;
    try {
      currentValid = isOutboxItem(JSON.parse(currentText) as unknown);
    } catch {
      currentValid = false;
    }
    if (!currentValid || hashNormalizeContent(currentText) === entry.beforeHash) {
      await writeDurableFileRestore(targetPath, entry.content);
      directories.add(dirname(targetPath));
      return 1;
    }
    // Valid target changed externally after journal creation: preserve newer state.
    return 0;
  });
  let repaired = 0;
  for (const count of restored) repaired += count;
  return repaired;
}

/**
 * Replay the durable normalize journal under the mutation lock: fsync already
 * normalized targets, durably restore old/torn targets, preserve externally
 * changed valid targets and later moved/deleted targets, fsync affected
 * directories, then remove the journal. Returns the number of targets durably
 * restored.
 */
export async function replayNormalizeJournal(host: OutboxHost): Promise<number> {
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
      repaired += await processJournalLine(host, line, directories);
    }
  }
  // `pending` is an uncommitted torn tail (no terminating newline): fsync had
  // not returned for it, so no target was materialized from those entries.
  if (directories.size > 0) await fsyncDirectoriesOnce(directories);
  await rm(journalPath, { force: true });
  await fsyncDirectoriesOnce([host.locksRoot]);
  return repaired;
}
