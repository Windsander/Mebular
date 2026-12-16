// Legacy standalone durable JSON writer (outbox normalizeLineages now uses the
// batch redo journal in normalize-journal.ts; this async/worker writer remains
// for direct utility/test coverage and existing callers).
//
// Durability contract (matches writePrivateText):
// - each item is written to a same-directory 0600 temp file, fchmod 0600, fsync'd,
//   closed, then atomically rename()d onto the target path;
// - a process crash at any point leaves either the old complete JSON or the new
//   complete JSON at the target path; orphan temp files are non-`.json` and ignored;
// - after the batch, each affected parent directory is fsync'd once (batch dir
//   fsync), which adds directory-entry durability without weakening per-file data
//   fsync semantics.
// For large batches (10k+ items) writes are dispatched to a small worker pool so
// independent fsync() calls can overlap instead of serializing on libuv's default
// threadpool; small batches use the async path with no worker startup cost.

import { randomUUID } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';

export interface DurableJsonWriter {
  readonly usesWorkerPool: boolean;
  write(path: string, value: unknown): Promise<void>;
  close(): Promise<void>;
}

const WORKER_SCRIPT = `
(async () => {
  const { parentPort } = await import('node:worker_threads');
  const fs = (await import('node:fs')).default;
  const { randomUUID } = await import('node:crypto');

  function writeTask(task) {
    const tmp = task.target + '.tmp-' + process.pid + '-' + randomUUID();
    let fd = null;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      const buffer = Buffer.from(task.text, 'utf8');
      let offset = 0;
      while (offset < buffer.length) {
        offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
      }
      fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmp, task.target);
      return { id: task.id, ok: true };
    } catch (error) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
      try { fs.unlinkSync(tmp); } catch {}
      return {
        id: task.id,
        ok: false,
        code: error && error.code ? String(error.code) : null,
        message: error && error.message ? String(error.message) : String(error),
      };
    }
  }

  parentPort.on('message', (message) => {
    if (message === null) {
      parentPort.close();
      return;
    }
    parentPort.postMessage(writeTask(message));
  });
})();
`;
interface WorkerTask {
  id: number;
  target: string;
  text: string;
}

const WORKER_POOL_SIZE = 6;
const ASYNC_WRITE_SLOTS = 4;
const SMALL_BATCH_ASYNC_SLOTS = 8;
const WORKER_WRITE_THRESHOLD = 512;

interface PendingWorkerTask {
  resolve: () => void;
  reject: (error: Error) => void;
}

class DurableWorkerPool implements DurableJsonWriter {
  readonly usesWorkerPool = true;
  private readonly workers: Worker[] = [];
  private readonly idle: Worker[] = [];
  private readonly pending = new Map<number, PendingWorkerTask>();
  private readonly queue: WorkerTask[] = [];
  private readonly currentTask = new Map<Worker, number>();
  private asyncActive = 0;
  private nextTaskId = 1;
  private closed = false;

  constructor(size: number) {
    for (let index = 0; index < size; index += 1) {
      const worker = new Worker(WORKER_SCRIPT, { eval: true });
      worker.on('message', (message: { id: number; ok: boolean; code?: string | null; message?: string }) => {
        this.handleResult(worker, message);
      });
      worker.on('error', (error) => {
        this.failWorker(worker, error instanceof Error ? error : new Error(String(error)));
      });
      worker.on('exit', (code) => {
        this.failWorker(worker, new Error(`outbox durable writer worker exited (${code})`));
      });
      this.workers.push(worker);
      this.idle.push(worker);
    }
  }

  write(path: string, value: unknown): Promise<void> {
    if (this.closed) return Promise.reject(new Error('outbox durable writer is closed'));
    const task: WorkerTask = {
      id: this.nextTaskId,
      target: path,
      text: JSON.stringify(value),
    };
    this.nextTaskId += 1;
    const promise = new Promise<void>((resolve, reject) => {
      this.pending.set(task.id, { resolve, reject });
    });
    this.queue.push(task);
    this.pump();
    return promise;
  }

  private pump(): void {
    while (this.queue.length > 0) {
      if (this.idle.length > 0) {
        const worker = this.idle.pop()!;
        const task = this.queue.shift()!;
        this.currentTask.set(worker, task.id);
        worker.postMessage(task);
        continue;
      }
      if (this.asyncActive < ASYNC_WRITE_SLOTS) {
        const task = this.queue.shift()!;
        const pending = this.pending.get(task.id);
        this.asyncActive += 1;
        writeSingleTextAtomic(task.target, task.text).then(
          () => {
            this.pending.delete(task.id);
            pending?.resolve();
          },
          (error: unknown) => {
            this.pending.delete(task.id);
            pending?.reject(error instanceof Error ? error : new Error(String(error)));
          },
        ).finally(() => {
          this.asyncActive -= 1;
          if (!this.closed) this.pump();
        });
        continue;
      }
      break;
    }
  }

  private handleResult(
    worker: Worker,
    message: { id: number; ok: boolean; code?: string | null; message?: string },
  ): void {
    this.currentTask.delete(worker);
    const pending = this.pending.get(message.id);
    this.pending.delete(message.id);
    if (pending) {
      if (message.ok) {
        pending.resolve();
      } else {
        const error = new Error(message.message ?? 'outbox durable write failed') as NodeJS.ErrnoException;
        if (message.code) error.code = message.code;
        pending.reject(error);
      }
    }
    if (!this.closed) {
      this.idle.push(worker);
      this.pump();
    }
  }

  private failWorker(worker: Worker, error: Error): void {
    const index = this.workers.indexOf(worker);
    if (index >= 0) this.workers.splice(index, 1);
    const idleIndex = this.idle.indexOf(worker);
    if (idleIndex >= 0) this.idle.splice(idleIndex, 1);
    const taskId = this.currentTask.get(worker);
    this.currentTask.delete(worker);
    if (taskId !== undefined) {
      const pending = this.pending.get(taskId);
      this.pending.delete(taskId);
      pending?.reject(error);
    }
    if (this.workers.length === 0 && !this.closed) {
      this.failAllQueued(error);
    }
  }

  private failAllQueued(error: Error): void {
    while (this.queue.length > 0) {
      const task = this.queue.shift()!;
      const pending = this.pending.get(task.id);
      this.pending.delete(task.id);
      pending?.reject(error);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const error = new Error('outbox durable writer closed with pending writes');
    this.failAllQueued(error);
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    await Promise.all(this.workers.splice(0).map(async (worker) => {
      try {
        await worker.terminate();
      } catch {
        // best effort
      }
    }));
    this.idle.length = 0;
    this.currentTask.clear();
  }
}

async function writeSingleTextAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    const handle = await open(tmp, 'wx', 0o600);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.chmod(0o600);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

interface PendingAsyncWrite {
  path: string;
  text: string;
  resolve: () => void;
  reject: (error: Error) => void;
}

class AsyncDurableWriter implements DurableJsonWriter {
  readonly usesWorkerPool = false;
  private active = 0;
  private closed = false;
  private readonly queue: PendingAsyncWrite[] = [];

  write(path: string, value: unknown): Promise<void> {
    if (this.closed) return Promise.reject(new Error('outbox durable writer is closed'));
    const text = JSON.stringify(value);
    return new Promise<void>((resolve, reject) => {
      this.queue.push({ path, text, resolve, reject });
      this.pump();
    });
  }

  private pump(): void {
    while (this.active < SMALL_BATCH_ASYNC_SLOTS && this.queue.length > 0) {
      const task = this.queue.shift()!;
      this.active += 1;
      writeSingleTextAtomic(task.path, task.text).then(
        () => task.resolve(),
        (error: unknown) => task.reject(error instanceof Error ? error : new Error(String(error))),
      ).finally(() => {
        this.active -= 1;
        if (!this.closed) this.pump();
      });
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const error = new Error('outbox durable writer closed with pending writes');
    while (this.queue.length > 0) this.queue.shift()!.reject(error);
  }
}

export { WORKER_WRITE_THRESHOLD };

export function createDurableJsonWriter(pendingWrites: number): DurableJsonWriter {
  return pendingWrites > WORKER_WRITE_THRESHOLD
    ? new DurableWorkerPool(WORKER_POOL_SIZE)
    : new AsyncDurableWriter();
}

/** fsync each affected directory once (batch dir fsync); safe no-op if dir is absent/unsupported. */
const DIRECTORY_FSYNC_UNSUPPORTED_CODES = new Set([
  'EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EISDIR', 'EBADF', 'EPERM', 'EACCES', 'ENOENT',
]);

export async function fsyncDirectoriesOnce(directories: Iterable<string>): Promise<void> {
  const unique = [...new Set(directories)];
  await Promise.all(unique.map(async (dir) => {
    let handle;
    try {
      handle = await open(dir, 'r');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code ?? '';
      if (DIRECTORY_FSYNC_UNSUPPORTED_CODES.has(code)) return;
      throw error;
    }
    try {
      try {
        await handle.sync();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code ?? '';
        if (!DIRECTORY_FSYNC_UNSUPPORTED_CODES.has(code)) throw error;
      }
    } finally {
      await handle.close();
    }
  }));
}
