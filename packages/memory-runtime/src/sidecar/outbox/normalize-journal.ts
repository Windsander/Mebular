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
  hash?: (algorithm: string, data: string | Uint8Array, outputEncoding: 'hex') => string;
}).hash;
import { createReadStream } from 'node:fs';
import { Worker } from 'node:worker_threads';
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
import { forEachWithConcurrency, mapWithConcurrency } from './async-utils.js';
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

export function hashNormalizeContent(text: string | Uint8Array): string {
  if (typeof cryptoHash === 'function') return cryptoHash('sha256', text, 'hex');
  return createHash('sha256').update(text).digest('hex');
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

export interface NormalizeMaterializeFile {
  path: string;
  text: string;
}

const MATERIALIZE_POOL_SIZE = 8;
const MATERIALIZE_POOL_IDLE_MS = 180_000;
// Workers keep a bounded small heap for RSS. Prepared JSON payloads larger than
// this stay on the main-thread callback path so a legal large outbox item can
// never trigger a fatal V8 worker deserialization OOM.
const MATERIALIZE_WORKER_MAX_FILE_CHARS = 256 * 1024;
const MATERIALIZE_WORKER_MAX_TASK_CHARS = 256 * 1024;
const MATERIALIZE_FALLBACK_CONCURRENCY = 8;

const MATERIALIZE_WORKER_SCRIPT = `
(async () => {
  const { parentPort } = await import('node:worker_threads');
  const { writeFileSync, chmodSync, renameSync, unlinkSync } = await import('node:fs');
  parentPort.on('message', (task) => {
    if (task === null) {
      parentPort.close();
      return;
    }
    let done = 0;
    try {
      for (const file of task.files) {
        try {
          writeFileSync(file.tmp, file.text, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
          if (task.forceChmod) chmodSync(file.tmp, 0o600);
          renameSync(file.tmp, file.path);
          done += 1;
        } catch (error) {
          try { unlinkSync(file.tmp); } catch {}
          throw error;
        }
      }
      parentPort.postMessage({ id: task.id, ok: true, done });
    } catch (error) {
      parentPort.postMessage({
        id: task.id,
        ok: false,
        done,
        code: error && error.code ? String(error.code) : null,
        message: error && error.message ? String(error.message) : String(error),
      });
    }
  });
})();
`;

interface MaterializePoolFile {
  path: string;
  tmp: string;
  text: string;
}

interface MaterializePoolTask {
  id: number;
  files: MaterializePoolFile[];
  forceChmod: boolean;
}

interface PendingMaterializeTask {
  resolve: () => void;
  reject: (error: Error) => void;
  tmpPaths: string[];
}

interface MaterializePoolFailure extends Error {
  workerPoolUnavailable: true;
  code: string;
}

function materializePoolFailure(error: unknown): MaterializePoolFailure {
  const message = error instanceof Error ? error.message : String(error);
  const failure = new Error(message) as MaterializePoolFailure;
  failure.workerPoolUnavailable = true;
  failure.code = 'normalize_worker_unavailable';
  return failure;
}

function isMaterializePoolFailure(error: unknown): error is MaterializePoolFailure {
  return Boolean(error && typeof error === 'object'
    && (error as { workerPoolUnavailable?: unknown }).workerPoolUnavailable === true);
}

async function cleanupMaterializeTemps(tmpPaths: readonly string[]): Promise<void> {
  if (tmpPaths.length === 0) return;
  const unique = [...new Set(tmpPaths)];
  await forEachWithConcurrency(unique, 16, async (path) => {
    await rm(path, { force: true }).catch(() => undefined);
  });
}

export class NormalizeMaterializePool {
  private readonly workers: Worker[] = [];
  private readonly idle: Worker[] = [];
  private readonly pending = new Map<number, PendingMaterializeTask>();
  private readonly queue: MaterializePoolTask[] = [];
  private readonly currentTask = new Map<Worker, number>();
  private nextTaskId = 1;
  private closed = false;

  constructor(private readonly size: number = MATERIALIZE_POOL_SIZE) {}

  isClosed(): boolean {
    return this.closed;
  }

  writeBatch(files: readonly NormalizeMaterializeFile[], forceChmod: boolean): Promise<void> {
    if (this.closed) return Promise.reject(materializePoolFailure('normalize materialize pool is closed'));
    if (files.length === 0) return Promise.resolve();
    const poolFiles: MaterializePoolFile[] = files.map((file) => ({
      path: file.path,
      tmp: nextTempPathFor(file.path),
      text: file.text,
    }));
    const task: MaterializePoolTask = { id: this.nextTaskId, files: poolFiles, forceChmod };
    this.nextTaskId += 1;
    return new Promise<void>((resolvePromise, rejectPromise) => {
      this.pending.set(task.id, {
        resolve: resolvePromise,
        reject: rejectPromise,
        tmpPaths: poolFiles.map((file) => file.tmp),
      });
      this.queue.push(task);
      this.pump();
    });
  }

  private createWorker(): Worker {
    const worker = new Worker(MATERIALIZE_WORKER_SCRIPT, {
      eval: true,
      // Node 26 V8 can fatal-OOM while deserializing the isolate startup
      // snapshot under an 8MiB old-gen limit. Keep a bounded heap with enough
      // headroom for legal runtime startup; oversized payloads are routed to
      // the callback path and never depend on worker heap growth.
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 4 },
    });
    worker.on('message', (message: { id: number; ok: boolean; code?: string | null; message?: string }) => {
      this.handleResult(worker, message);
    });
    worker.on('error', (error) => {
      this.handleWorkerFailure(worker, error);
    });
    worker.on('exit', (code) => {
      this.handleWorkerFailure(worker, materializePoolFailure(`normalize materialize worker exited (${code})`));
    });
    // Workers are referenced only while they own a task; listeners are added
    // before unref because registering a listener refs the worker.
    worker.unref();
    this.workers.push(worker);
    return worker;
  }

  private pump(): void {
    while (!this.closed && this.queue.length > 0) {
      let worker: Worker | undefined;
      if (this.idle.length > 0) {
        worker = this.idle.pop();
      } else if (this.workers.length < this.size) {
        try {
          worker = this.createWorker();
        } catch (error) {
          this.failPool(materializePoolFailure(error));
          return;
        }
      } else {
        break;
      }
      if (!worker) break;
      const task = this.queue.shift()!;
      this.currentTask.set(worker, task.id);
      worker.ref();
      try {
        worker.postMessage(task);
      } catch (error) {
        this.currentTask.delete(worker);
        this.failPool(materializePoolFailure(error));
        return;
      }
    }
  }

  private handleResult(
    worker: Worker,
    message: { id: number; ok: boolean; code?: string | null; message?: string },
  ): void {
    if (!this.workers.includes(worker)) return;
    this.currentTask.delete(worker);
    const pending = this.pending.get(message.id);
    this.pending.delete(message.id);
    if (pending) {
      if (message.ok) {
        pending.resolve();
      } else {
        const error = new Error(message.message ?? 'normalize materialize failed') as NodeJS.ErrnoException;
        if (message.code) error.code = message.code;
        void cleanupMaterializeTemps(pending.tmpPaths).then(
          () => pending.reject(error),
          () => pending.reject(error),
        );
      }
    }
    if (!this.closed) {
      this.idle.push(worker);
      this.pump();
      if (!this.currentTask.has(worker)) {
        try { worker.unref(); } catch { /* best effort */ }
      }
    } else {
      try { worker.unref(); } catch { /* best effort */ }
    }
  }

  private handleWorkerFailure(worker: Worker, error: unknown): void {
    if (this.closed) {
      const index = this.workers.indexOf(worker);
      if (index >= 0) this.workers.splice(index, 1);
      const idleIndex = this.idle.indexOf(worker);
      if (idleIndex >= 0) this.idle.splice(idleIndex, 1);
      this.currentTask.delete(worker);
      try { worker.unref(); } catch { /* best effort */ }
      return;
    }
    if (!this.workers.includes(worker)) return;
    this.failPool(isMaterializePoolFailure(error) ? error : materializePoolFailure(error));
  }

  private failPool(error: MaterializePoolFailure): void {
    if (this.closed) return;
    this.closed = true;
    const workers = this.workers.splice(0);
    this.idle.length = 0;
    this.currentTask.clear();
    this.queue.length = 0;
    const pendingEntries = [...this.pending.values()];
    this.pending.clear();
    for (const worker of workers) {
      try { worker.unref(); } catch { /* best effort */ }
      void worker.terminate().catch(() => undefined);
    }
    const tmpPaths = pendingEntries.flatMap((pending) => pending.tmpPaths);
    void cleanupMaterializeTemps(tmpPaths).then(
      () => { for (const pending of pendingEntries) pending.reject(error); },
      () => { for (const pending of pendingEntries) pending.reject(error); },
    );
  }

  async close(): Promise<void> {
    if (this.closed && this.workers.length === 0) return;
    if (!this.closed) {
      this.closed = true;
      const pendingEntries = [...this.pending.values()];
      const queued = this.queue.splice(0);
      this.pending.clear();
      this.currentTask.clear();
      this.idle.length = 0;
      const tmpPaths = [
        ...pendingEntries.flatMap((pending) => pending.tmpPaths),
        ...queued.flatMap((task) => task.files.map((file) => file.tmp)),
      ];
      const error = new Error('normalize materialize pool closed with pending writes');
      await cleanupMaterializeTemps(tmpPaths);
      for (const pending of pendingEntries) pending.reject(error);
    }
    const workers = this.workers.splice(0);
    this.idle.length = 0;
    this.currentTask.clear();
    await Promise.all(workers.map(async (worker) => {
      try { worker.unref(); } catch { /* best effort */ }
      try {
        await worker.terminate();
      } catch {
        // best effort
      }
    }));
  }
}

let materializePool: NormalizeMaterializePool | null = null;
let materializePoolIdleTimer: NodeJS.Timeout | null = null;

function touchMaterializePoolIdleTimer(): void {
  if (materializePoolIdleTimer) clearTimeout(materializePoolIdleTimer);
  materializePoolIdleTimer = setTimeout(() => {
    materializePoolIdleTimer = null;
    const pool = materializePool;
    materializePool = null;
    if (pool) void pool.close().catch(() => undefined);
  }, MATERIALIZE_POOL_IDLE_MS);
  materializePoolIdleTimer.unref?.();
}

/**
 * Materialize a lineage job's normalized files via the shared small worker pool.
 * Each worker writes a same-directory 0600 temp file and atomically renames it
 * (no per-file fsync; the durable normalize journal covers recovery). The pool
 * is created lazily on actual writes and each worker is spawned only when a
 * queued task needs it; oversized payloads and worker failures fall back to the
 * main-thread callback writer so a legal large item or a dead worker can never
 * hang normalize or wedge the host.
 */
function ensureMaterializePool(): NormalizeMaterializePool {
  if (!materializePool || materializePool.isClosed()) {
    materializePool = new NormalizeMaterializePool(MATERIALIZE_POOL_SIZE);
  }
  touchMaterializePoolIdleTimer();
  return materializePool;
}

async function writeNormalizedFilesViaCallback(
  files: readonly NormalizeMaterializeFile[],
  forceChmod: boolean,
): Promise<void> {
  await forEachWithConcurrency(files, MATERIALIZE_FALLBACK_CONCURRENCY, async (file) => {
    await writeNormalizedFileNoFsync(file.path, file.text, forceChmod);
  });
}

function splitMaterializeWorkerTasks(
  files: readonly NormalizeMaterializeFile[],
): NormalizeMaterializeFile[][] {
  const tasks: NormalizeMaterializeFile[][] = [];
  let current: NormalizeMaterializeFile[] = [];
  let currentChars = 0;
  for (const file of files) {
    if (current.length > 0 && currentChars + file.text.length > MATERIALIZE_WORKER_MAX_TASK_CHARS) {
      tasks.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(file);
    currentChars += file.text.length;
  }
  if (current.length > 0) tasks.push(current);
  return tasks;
}

export async function writeNormalizedFilesNoFsync(
  files: readonly NormalizeMaterializeFile[],
  forceChmod = true,
): Promise<void> {
  if (files.length === 0) return;
  const callbackFiles: NormalizeMaterializeFile[] = [];
  const workerFiles: NormalizeMaterializeFile[] = [];
  for (const file of files) {
    if (file.text.length > MATERIALIZE_WORKER_MAX_FILE_CHARS) callbackFiles.push(file);
    else workerFiles.push(file);
  }
  const work: Array<Promise<void>> = [];
  if (callbackFiles.length > 0) {
    work.push(writeNormalizedFilesViaCallback(callbackFiles, forceChmod));
  }
  for (const task of splitMaterializeWorkerTasks(workerFiles)) {
    work.push((async () => {
      try {
        const pool = ensureMaterializePool();
        await pool.writeBatch(task, forceChmod);
      } catch (error) {
        if (!isMaterializePoolFailure(error)) throw error;
        await writeNormalizedFilesViaCallback(task, forceChmod);
      } finally {
        touchMaterializePoolIdleTimer();
      }
    })());
  }
  await Promise.all(work);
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

function encodeJournalRecordParts(
  entryJson: readonly string[],
  locks: readonly string[],
): { header: Buffer; payload: Buffer; newline: Buffer; totalLength: number } {
  // Same NORM1 wire format as JSON.stringify({ locks, entries }): entries are
  // pre-serialized fragments (t/h/c order preserved) so byte-based pre-splitting
  // and record encoding do not duplicate entry serialization.
  const payloadText = `{"locks":${JSON.stringify(locks)},"entries":[${entryJson.join(',')}]}`;
  const payload = Buffer.from(payloadText, 'utf8');
  const length = payload.length;
  if (length > MAX_JOURNAL_RECORD_BYTES) {
    throw new LocalLayerError('storage_full', 'normalize journal record 超过字节上限');
  }
  const hash = hashNormalizeContent(payload);
  const header = Buffer.from(`${JOURNAL_PREFIX}${length} ${hash} `, 'utf8');
  const newline = Buffer.from('\n', 'utf8');
  return { header, payload, newline, totalLength: header.length + payload.length + newline.length };
}

function journalRecordWrapperBaseBytes(locks: readonly string[]): number {
  return Buffer.byteLength(`{"locks":${JSON.stringify(locks)},"entries":[]}`, 'utf8');
}

interface PendingJournalBatch {
  entries: JournalEntryWire[];
  lockRoots: string[];
  resolve: () => void;
  reject: (error: Error) => void;
}

interface PlannedJournalRecord {
  entryJson: string[];
  lockRoots: string[];
}

/**
 * Pre-split pending journal entries by their encoded UTF-8 byte length before a
 * record is built. Each record keeps the sorted unique union of the lineage lock
 * roots of the batches contributing entries to it, and every legal single entry
 * that fits the 32MiB record cap remains accepted; only an individually
 * oversized entry still fails closed with storage_full.
 */
function planJournalRecords(batches: readonly PendingJournalBatch[]): PlannedJournalRecord[] {
  const allRoots = new Set<string>();
  for (const batch of batches) {
    for (const root of batch.lockRoots) {
      if (root.length > 0) allRoots.add(root);
    }
  }
  if (allRoots.size === 0) {
    throw new LocalLayerError('storage_full', 'normalize journal 缺少 lineage lock 域');
  }
  const fallbackRoots = [...allRoots].sort();
  const records: PlannedJournalRecord[] = [];
  let current: {
    entryJson: string[];
    locks: Set<string>;
    baseBytes: number;
    payloadBytes: number;
  } | null = null;
  const closeCurrent = (): void => {
    if (current && current.entryJson.length > 0) {
      records.push({
        entryJson: current.entryJson,
        lockRoots: [...current.locks].sort(),
      });
    }
    current = null;
  };
  for (const batch of batches) {
    const batchRoots = batch.lockRoots.filter((root) => root.length > 0);
    const effectiveRoots = batchRoots.length > 0 ? batchRoots : fallbackRoots;
    for (const entry of batch.entries) {
      const json = JSON.stringify(entry);
      const entryBytes = Buffer.byteLength(json, 'utf8');
      if (current && current.entryJson.length > 0) {
        let nextLocks = current.locks;
        let expanded = false;
        for (const root of effectiveRoots) {
          if (!nextLocks.has(root)) {
            if (!expanded) {
              nextLocks = new Set(current.locks);
              expanded = true;
            }
            nextLocks.add(root);
          }
        }
        const nextBaseBytes = expanded
          ? journalRecordWrapperBaseBytes([...nextLocks].sort())
          : current.baseBytes;
        const candidateBytes = current.payloadBytes - current.baseBytes
          + nextBaseBytes + 1 + entryBytes;
        if (candidateBytes <= MAX_JOURNAL_RECORD_BYTES) {
          current.entryJson.push(json);
          current.locks = nextLocks;
          current.baseBytes = nextBaseBytes;
          current.payloadBytes = candidateBytes;
          continue;
        }
        closeCurrent();
      }
      const locks = new Set<string>(effectiveRoots);
      const sortedLocks = [...locks].sort();
      const baseBytes = journalRecordWrapperBaseBytes(sortedLocks);
      const payloadBytes = baseBytes + entryBytes;
      if (payloadBytes > MAX_JOURNAL_RECORD_BYTES) {
        throw new LocalLayerError('storage_full', 'normalize journal record 超过字节上限');
      }
      current = {
        entryJson: [json],
        locks,
        baseBytes,
        payloadBytes,
      };
    }
  }
  closeCurrent();
  if (records.length === 0) {
    throw new LocalLayerError('storage_full', 'normalize journal record entries 非法');
  }
  return records;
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
  private readonly pending: PendingJournalBatch[] = [];
  private flushScheduled = false;
  private closed = false;
  private created = false;
  private committedRecords = 0;
  private failure: Error | null = null;
  private encodeMs = 0;
  private writeMs = 0;
  private fsyncMs = 0;
  private bytesWritten = 0;

  constructor(private readonly host: OutboxHost) {
    this.journalPath = join(host.locksRoot, JOURNAL_FILE);
  }

  private enqueueBatch(entries: JournalEntryWire[], roots: string[]): Promise<void> {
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
    return this.enqueueBatch(entries, roots);
  }

  /** Queue multiple lineage batches created in one synchronous wave turn as one group-commit record. */
  writeBatches(batches: ReadonlyArray<{
    writes: readonly NormalizeJournalWrite[];
    lockRoots: readonly string[];
  }>): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closed) return Promise.reject(new Error('outbox normalize journal is closed'));
    const entries: JournalEntryWire[] = [];
    const lockRootSet = new Set<string>();
    for (const batch of batches) {
      for (const write of batch.writes) {
        entries.push({
          t: journalTargetOf(this.host.root, write.path),
          h: write.beforeHash,
          c: write.text,
        });
      }
      for (const root of batch.lockRoots) {
        if (root.length > 0) lockRootSet.add(root);
      }
    }
    if (entries.length === 0) return Promise.resolve();
    return this.enqueueBatch(entries, [...lockRootSet]);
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
      const encodeStartedAt = performance.now();
      const plannedRecords = planJournalRecords(batches);
      const records = plannedRecords.map((planned) => (
        encodeJournalRecordParts(planned.entryJson, planned.lockRoots)
      ));
      this.encodeMs += performance.now() - encodeStartedAt;
      const journalFault = this.host.normalizeJournalFault;
      const writeStartedAt = performance.now();
      let groupTotalLength = 0;
      for (const record of records) {
        const recordStartWithinGroup = recordStart + groupTotalLength;
        if (journalFault) {
          // Deterministic partial-write fault injection: write half the record,
          // run the hook, then finish on success (hook throws in failure tests).
          const buffer = Buffer.concat([record.header, record.payload, record.newline], record.totalLength);
          const partial = Math.max(1, Math.floor(buffer.length / 2));
          let written = 0;
          while (written < partial) {
            written += writeSync(
              this.fd!,
              buffer,
              written,
              partial - written,
              recordStartWithinGroup + written,
            );
          }
          journalFault('partial-write');
          while (written < buffer.length) {
            written += writeSync(
              this.fd!,
              buffer,
              written,
              buffer.length - written,
              recordStartWithinGroup + written,
            );
          }
        } else {
          let position = recordStartWithinGroup;
          for (const part of [record.header, record.payload, record.newline]) {
            let offset = 0;
            while (offset < part.length) {
              offset += writeSync(this.fd!, part, offset, part.length - offset, position + offset);
            }
            position += part.length;
          }
        }
        groupTotalLength += record.totalLength;
      }
      this.writeMs += performance.now() - writeStartedAt;
      journalFault?.('before-fsync');
      const fsyncStartedAt = performance.now();
      fsyncSync(this.fd!);
      if (!this.directorySynced) {
        journalFault?.('before-dir-fsync');
        fsyncDirectoryStrictSync(this.host.locksRoot);
        this.directorySynced = true;
      }
      this.fsyncMs += performance.now() - fsyncStartedAt;
      this.offset = recordStart + groupTotalLength;
      this.bytesWritten += groupTotalLength;
      this.committedRecords += records.length;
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

  stats(): { records: number; bytes: number; encodeMs: number; writeMs: number; fsyncMs: number } {
    return {
      records: this.committedRecords,
      bytes: this.bytesWritten,
      encodeMs: this.encodeMs,
      writeMs: this.writeMs,
      fsyncMs: this.fsyncMs,
    };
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
