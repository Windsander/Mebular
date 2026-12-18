// Bounded per-session extraction scheduler.
//
// - AsyncSemaphore(1) global execution + per-session single lane.
// - Global waiting queue bounded to 8. Overflow is never a silent drop: the
//   caller/spool keeps the already-persisted entry and marks retry_wait.
// - Pending same-session jobs merge by sourceChunkId/message fingerprint.
// - cancel/dispose only cancels in-memory execution; spool entries stay for
//   recovery/retry (PR-1 does not send).

import { AsyncSemaphore } from './internal-generation-coordinator.js';

export const HOST_EXTRACTION_SCHEDULER_MAX_QUEUE = 8;

function fingerprintsOf(input = {}) {
  const out = new Set();
  for (const value of [
    ...(Array.isArray(input.fingerprints) ? input.fingerprints : []),
    ...(Array.isArray(input.sourceChunkIds) ? input.sourceChunkIds : []),
    ...(Array.isArray(input.messageIds) ? input.messageIds : []),
  ]) {
    if (typeof value === 'string' && value.length > 0) out.add(value);
  }
  return out;
}

export class HostExtractionScheduler {
  constructor(options = {}) {
    this.spool = options.spool ?? null;
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.setTimeoutFn = typeof options.setTimeoutFn === 'function' ? options.setTimeoutFn : setTimeout;
    this.clearTimeoutFn = typeof options.clearTimeoutFn === 'function' ? options.clearTimeoutFn : clearTimeout;
    this.maxQueue = Number.isFinite(options.maxQueue) ? options.maxQueue : HOST_EXTRACTION_SCHEDULER_MAX_QUEUE;
    this.disposeWaitMs = Number.isFinite(options.disposeWaitMs) ? options.disposeWaitMs : 1000;
    this.semaphore = new AsyncSemaphore(1);
    this.jobs = [];
    this.activeJob = null;
    this.sessionRunning = new Set();
    this.pumping = false;
    this.disposed = false;
    this.activeRunPromises = new Set();
    this.stats = {
      enqueued: 0,
      merged: 0,
      deduplicated: 0,
      started: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      queueOverflow: 0,
      queueWaitMs: 0,
      maxQueueDepth: 0,
      disposed: 0,
    };
  }

  enqueue(input = {}) {
    if (this.disposed) {
      return Promise.resolve({ ok: false, code: 'disposed', spooled: Boolean(input.batchId) });
    }
    if (typeof input.run !== 'function') {
      return Promise.resolve({ ok: false, code: 'run_missing' });
    }
    const sessionKey = String(input.sessionKey ?? 'default');
    const fingerprints = fingerprintsOf(input);
    const existing = this.jobs.find((job) => job.sessionKey === sessionKey);
    if (existing) {
      // Same-session pending merge by sourceChunkId/message fingerprint:
      // fingerprints already covered by the pending job are deduplicated.
      const newFingerprints = [...fingerprints].filter((fp) => !existing.fingerprints.has(fp));
      if (fingerprints.size > 0 && newFingerprints.length === 0) {
        this.stats.merged += 1;
        this.stats.deduplicated += 1;
        this.stats.enqueued += 1;
        const base = existing.items[0]?.promise
          ?? Promise.resolve({ ok: true, spooled: Boolean(input.batchId) });
        return base.then((result) => (
          result && typeof result === 'object'
            ? { ...result, merged: true, deduplicated: true }
            : { ok: true, result, merged: true, deduplicated: true }
        ));
      }
      for (const fp of newFingerprints) existing.fingerprints.add(fp);
      const item = this.makeItem(input, sessionKey, new Set(newFingerprints));
      existing.items.push(item);
      this.stats.merged += 1;
      this.stats.enqueued += 1;
      return item.promise;
    }
    if (this.jobs.length >= this.maxQueue) {
      this.stats.queueOverflow += 1;
      if (this.spool && typeof input.batchId === 'string') {
        try {
          const current = this.spool.getEntry(input.batchId);
          if (current && current.state !== 'retry_wait') {
            const transition = this.spool.transition(input.batchId, 'retry_wait', {
              reason: 'queue_overflow',
              nextAttemptAt: this.now() + 1000,
            }, { now: this.now() });
            if (!transition.ok) {
              // Keep the already-persisted spool entry untouched.
            }
          }
        } catch {
          // Spool preservation is best-effort; entry is never deleted here.
        }
      }
      return Promise.resolve({
        ok: false,
        code: 'queue_overflow',
        fallback: true,
        spooled: Boolean(input.batchId),
        spoolState: 'retry_wait',
      });
    }
    const item = this.makeItem(input, sessionKey, fingerprints);
    const job = {
      sessionKey,
      items: [item],
      fingerprints,
      enqueuedAt: this.now(),
      abortController: typeof AbortController === 'function' ? new AbortController() : null,
      state: 'waiting',
      cancelled: false,
      release: null,
    };
    this.jobs.push(job);
    this.stats.enqueued += 1;
    this.stats.maxQueueDepth = Math.max(this.stats.maxQueueDepth, this.jobs.length);
    this.pump();
    return item.promise;
  }

  makeItem(input, sessionKey, fingerprints) {
    let resolve;
    const promise = new Promise((res) => {
      resolve = res;
    });
    return {
      sessionKey,
      batchId: input.batchId ?? null,
      fingerprints,
      run: input.run,
      resolve,
      promise,
      settled: false,
      startedAt: null,
      signal: input.signal ?? null,
    };
  }

  settleItem(item, result) {
    if (item.settled) return;
    item.settled = true;
    item.resolve(result);
  }

  pump() {
    if (this.pumping || this.disposed) return;
    if (this.activeJob !== null) return;
    this.pumping = true;
    try {
      for (let index = 0; index < this.jobs.length; index += 1) {
        const job = this.jobs[index];
        if (!job) continue;
        if (this.sessionRunning.has(job.sessionKey)) continue;
        const release = this.semaphore.tryAcquire();
        if (!release) break;
        this.jobs.splice(index, 1);
        index -= 1;
        this.startJob(job, release);
        break;
      }
    } finally {
      this.pumping = false;
    }
  }

  startJob(job, release) {
    job.state = 'running';
    job.startedAt = this.now();
    job.release = release;
    this.activeJob = job;
    this.sessionRunning.add(job.sessionKey);
    this.stats.started += 1;
    this.stats.queueWaitMs += Math.max(0, job.startedAt - job.enqueuedAt);
    const runAll = (async () => {
      let allOk = true;
      for (const item of job.items) {
        if (job.cancelled || this.disposed) {
          this.settleItem(item, { ok: false, code: this.disposed ? 'disposed' : 'cancelled', spooled: Boolean(item.batchId) });
          continue;
        }
        item.startedAt = this.now();
        if (item.signal?.aborted) {
          this.stats.cancelled += 1;
          this.settleItem(item, { ok: false, code: 'cancelled', spooled: Boolean(item.batchId) });
          continue;
        }
        try {
          const result = await item.run({
            sessionKey: job.sessionKey,
            batchId: item.batchId,
            signal: job.abortController?.signal,
            job,
          });
          if (job.cancelled || this.disposed) {
            this.settleItem(item, { ok: false, code: this.disposed ? 'disposed' : 'cancelled', spooled: Boolean(item.batchId) });
          } else {
            this.settleItem(item, result ?? { ok: true });
            if (!result || result.ok !== false) this.stats.completed += 1;
            else {
              this.stats.failed += 1;
              allOk = false;
            }
          }
        } catch (error) {
          this.stats.failed += 1;
          allOk = false;
          this.settleItem(item, {
            ok: false,
            code: 'execution_failed',
            errorCode: typeof error?.code === 'string' ? error.code : 'execution_error',
            spooled: Boolean(item.batchId),
          });
        }
      }
      return allOk;
    })();
    this.activeRunPromises.add(runAll);
    void runAll.finally(() => {
      this.activeRunPromises.delete(runAll);
      this.sessionRunning.delete(job.sessionKey);
      if (this.activeJob === job) this.activeJob = null;
      job.state = 'done';
      const releaseOnce = job.release;
      job.release = null;
      if (releaseOnce) releaseOnce();
      this.pump();
    });
  }

  cancelSession(sessionKey) {
    let cancelled = 0;
    for (const job of this.jobs.slice()) {
      if (job.sessionKey !== sessionKey) continue;
      this.jobs.splice(this.jobs.indexOf(job), 1);
      job.cancelled = true;
      this.stats.cancelled += 1;
      for (const item of job.items) {
        this.settleItem(item, { ok: false, code: 'cancelled', spooled: Boolean(item.batchId) });
        cancelled += 1;
      }
    }
    if (this.activeJob && this.activeJob.sessionKey === sessionKey) {
      const job = this.activeJob;
      job.cancelled = true;
      try {
        job.abortController?.abort();
      } catch {
        // Best effort.
      }
      this.stats.cancelled += 1;
      for (const item of job.items) {
        if (!item.settled) {
          this.settleItem(item, { ok: false, code: 'cancelled', spooled: Boolean(item.batchId) });
          cancelled += 1;
        }
      }
      // Callers settle immediately (cancelled), but activeJob/session lane and
      // global semaphore MUST stay held until the real run promise settles.
    }
    return cancelled;
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.stats.disposed += 1;
    for (const job of this.jobs.splice(0)) {
      job.cancelled = true;
      for (const item of job.items) {
        this.settleItem(item, { ok: false, code: 'disposed', spooled: Boolean(item.batchId) });
      }
    }
    if (this.activeJob) {
      const job = this.activeJob;
      job.cancelled = true;
      try {
        job.abortController?.abort();
      } catch {
        // Best effort.
      }
      for (const item of job.items) {
        this.settleItem(item, { ok: false, code: 'disposed', spooled: Boolean(item.batchId) });
      }
      // The active slot/semaphore remain held until the real run settles.
    }
    if (this.activeRunPromises.size > 0) {
      let disposeTimer = null;
      const timeout = new Promise((resolve) => {
        disposeTimer = this.setTimeoutFn(() => resolve(null), Math.max(1, this.disposeWaitMs));
        disposeTimer?.unref?.();
      });
      try {
        await Promise.race([
          Promise.allSettled([...this.activeRunPromises]),
          timeout,
        ]);
      } finally {
        if (disposeTimer !== null) this.clearTimeoutFn(disposeTimer);
      }
    }
    this.semaphore.dispose();
  }

  snapshot() {
    return {
      waiting: this.jobs.length,
      active: this.activeJob !== null,
      sessions: [...this.sessionRunning],
      semaphoreActive: this.semaphore.active,
      stats: { ...this.stats },
      maxQueue: this.maxQueue,
    };
  }
}
