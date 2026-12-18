// C2.3 shared BoundedPlannerQueue (intervention/reconcile/fleet lanes).
//
// In-process only: no persistence, no cross-process queue, no file locks, no content logs.
// Caller settles immediately on timeout/cancel but the running slot stays occupied until
// the underlying task promise truly settles (late results are swallowed and counted).

export type PlannerLane = 'intervention' | 'reconcile' | 'fleet' | string;
export type PlannerPriority = 'high' | 'normal' | 'low';
export type PlannerOverflowPolicy = 'drop-oldest' | 'reject-new';

export type PlannerQueueEvent =
  | 'enqueued'
  | 'started'
  | 'finished'
  | 'dropped'
  | 'cancelled-pending'
  | 'timeout-pending';

export interface BoundedPlannerQueueOptions {
  lane: PlannerLane;
  concurrency: number;
  maxQueue: number;
  priority: PlannerPriority;
  overflow: PlannerOverflowPolicy;
  now?: () => number;
  /** Optional read-only state-transition observer (admission integration). */
  onEvent?: (event: PlannerQueueEvent) => void;
}

export type PlannerQueueStatus = 'completed' | 'timeout' | 'overflow' | 'failed' | 'cancelled';

export interface PlannerQueueTaskContext {
  signal: AbortSignal;
  deadlineAt: number;
  lane: PlannerLane;
}

export type PlannerQueueResult<T> =
  | { status: 'completed'; value: T }
  | { status: 'timeout' }
  | { status: 'overflow' }
  | { status: 'failed'; error: unknown }
  | { status: 'cancelled' };

export interface PlannerQueueMetrics {
  lane: PlannerLane;
  concurrency: number;
  maxQueue: number;
  priority: PlannerPriority;
  overflowPolicy: PlannerOverflowPolicy;
  queued: number;
  running: number;
  completed: number;
  timeout: number;
  overflow: number;
  failed: number;
  cancelled: number;
  invalidOutput: number;
  fallback: number;
  lateIgnored: number;
  avgMs: number;
  p95Ms: number;
}

export interface PlannerQueueEnqueueOptions {
  enqueuedAt?: number;
  timeoutMs?: number;
  deadlineAt?: number;
  startBy?: number;
  /** Intervention compatibility only: startBy = deadlineAt - reserveMs. */
  reserveMs?: number;
  signal?: AbortSignal;
}

interface QueueEntry {
  task: (ctx: PlannerQueueTaskContext) => Promise<unknown>;
  enqueuedAt: number;
  timeoutMs: number | undefined;
  deadlineAt: number | undefined;
  startBy: number | undefined;
  controller: AbortController;
  externalSignal?: AbortSignal;
  onExternalAbort?: () => void;
  resolve: (result: PlannerQueueResult<unknown>) => void;
  settled: boolean;
  started: boolean;
  startTimer: ReturnType<typeof setTimeout> | null;
  deadlineTimer: ReturnType<typeof setTimeout> | null;
  doneTimer: ReturnType<typeof setTimeout> | null;
  enqueuedMonotonic: number;
}

const SAMPLE_LIMIT = 128;

export class BoundedPlannerQueue {
  private readonly lane: PlannerLane;
  private readonly concurrency: number;
  private readonly maxQueue: number;
  private readonly priority: PlannerPriority;
  private readonly overflowPolicy: PlannerOverflowPolicy;
  private readonly now: () => number;
  private readonly onEvent?: (event: PlannerQueueEvent) => void;
  private readonly pending: QueueEntry[] = [];
  private running = 0;
  private completed = 0;
  private timedOut = 0;
  private overflowed = 0;
  private failed = 0;
  private cancelled = 0;
  private invalidOutputCount = 0;
  private fallbackCount = 0;
  private lateIgnoredCount = 0;
  private readonly samples: number[] = [];
  private disposed = false;

  constructor(options: BoundedPlannerQueueOptions) {
    this.lane = options.lane;
    this.concurrency = Math.max(1, Math.floor(options.concurrency || 1));
    this.maxQueue = Math.max(0, Math.floor(options.maxQueue ?? 0));
    this.priority = options.priority ?? 'normal';
    this.overflowPolicy = options.overflow === 'drop-oldest' ? 'drop-oldest' : 'reject-new';
    this.now = options.now ?? Date.now;
    this.onEvent = options.onEvent;
  }

  private emit(event: PlannerQueueEvent): void {
    try { this.onEvent?.(event); } catch { /* observer must not break queue */ }
  }

  enqueue<T>(
    task: (ctx: PlannerQueueTaskContext) => Promise<T>,
    opts: PlannerQueueEnqueueOptions = {},
  ): Promise<PlannerQueueResult<T>> {
    return new Promise<PlannerQueueResult<T>>((resolve) => {
      const monotonic = performance.now();
      const enqueuedAt = opts.enqueuedAt ?? this.now();
      const timeoutMs = opts.timeoutMs
        ?? (opts.deadlineAt !== undefined ? Math.max(0, opts.deadlineAt - enqueuedAt) : undefined);
      const deadlineAt = opts.deadlineAt
        ?? (timeoutMs !== undefined ? enqueuedAt + timeoutMs : undefined);
      const startBy = opts.startBy
        ?? (opts.reserveMs !== undefined && deadlineAt !== undefined
          ? deadlineAt - Math.max(0, opts.reserveMs)
          : deadlineAt !== undefined
            ? enqueuedAt + Math.min(250, Math.floor((timeoutMs ?? 0) / 3))
            : undefined);
      const controller = new AbortController();
      const entry: QueueEntry = {
        task: task as (ctx: PlannerQueueTaskContext) => Promise<unknown>,
        enqueuedAt,
        timeoutMs,
        deadlineAt,
        startBy,
        controller,
        ...(opts.signal ? { externalSignal: opts.signal } : {}),
        resolve: resolve as (result: PlannerQueueResult<unknown>) => void,
        settled: false,
        started: false,
        startTimer: null,
        deadlineTimer: null,
        doneTimer: null,
        enqueuedMonotonic: monotonic,
      };

      if (this.disposed) {
        entry.settled = true;
        entry.resolve({ status: 'cancelled' });
        return;
      }

      // External signal already aborted → cancelled immediately, never queued/run.
      if (opts.signal?.aborted) {
        entry.settled = true;
        this.cancelled += 1;
        entry.resolve({ status: 'cancelled' });
        return;
      }
      if (opts.signal) {
        entry.onExternalAbort = () => {
          this.cancelEntryForExternalSignal(entry, opts.signal?.reason);
        };
        opts.signal.addEventListener('abort', entry.onExternalAbort, { once: true });
      }

      // Deadline before start: timeout at startBy or deadlineAt, whichever first.
      if (entry.startBy !== undefined) {
        const triggerAt = entry.deadlineAt !== undefined
          ? Math.min(entry.startBy, entry.deadlineAt)
          : entry.startBy;
        entry.startTimer = this.armTimer(entry, triggerAt, () => {
          const index = this.pending.indexOf(entry);
          if (index < 0) return;
          this.pending.splice(index, 1);
          this.cleanupEntry(entry);
          this.timedOut += 1;
          this.emit('timeout-pending');
          this.settleEntry(entry, { status: 'timeout' });
          this.drain();
        });
      }

      // Queue capacity check before pushing new entry.
      if (this.pending.length >= this.maxQueue) {
        if (this.overflowPolicy === 'reject-new') {
          this.cleanupEntry(entry);
          this.overflowed += 1;
          this.settleEntry(entry, { status: 'overflow' });
          return;
        }
        while (this.pending.length >= this.maxQueue && this.pending.length > 0) {
          const dropped = this.pending.shift();
          if (!dropped) break;
          this.cleanupEntry(dropped);
          this.overflowed += 1;
          this.emit('dropped');
          this.settleEntry(dropped, { status: 'overflow' });
        }
      }
      this.pending.push(entry);
      this.emit('enqueued');
      this.drain();
    });
  }

  metrics(): PlannerQueueMetrics {
    const sorted = [...this.samples].sort((a, b) => a - b);
    const avgMs = sorted.length === 0
      ? 0
      : Number((sorted.reduce((sum, value) => sum + value, 0) / sorted.length).toFixed(3));
    const p95Ms = sorted.length === 0
      ? 0
      : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
    return {
      lane: this.lane,
      concurrency: this.concurrency,
      maxQueue: this.maxQueue,
      priority: this.priority,
      overflowPolicy: this.overflowPolicy,
      queued: this.pending.length,
      running: this.running,
      completed: this.completed,
      timeout: this.timedOut,
      overflow: this.overflowed,
      failed: this.failed,
      cancelled: this.cancelled,
      invalidOutput: this.invalidOutputCount,
      fallback: this.fallbackCount,
      lateIgnored: this.lateIgnoredCount,
      avgMs,
      p95Ms,
    };
  }

  // Read-only counter increments for planner outcome metrics (no content).
  noteInvalidOutput(count = 1): void {
    this.invalidOutputCount += Math.max(0, Math.floor(count));
  }

  noteFallback(count = 1): void {
    this.fallbackCount += Math.max(0, Math.floor(count));
  }

  noteLateIgnored(count = 1): void {
    this.lateIgnoredCount += Math.max(0, Math.floor(count));
  }

  cancelPending(_reason?: string): number {
    let cancelled = 0;
    while (this.pending.length > 0) {
      const entry = this.pending.shift();
      if (!entry) break;
      this.cleanupEntry(entry);
      this.cancelled += 1;
      cancelled += 1;
      this.emit('cancelled-pending');
      this.settleEntry(entry, { status: 'cancelled' });
    }
    return cancelled;
  }

  abortRunning(reason = 'aborted'): number {
    let aborted = 0;
    // Running entries are tracked via the active execution set.
    for (const entry of this.activeEntries) {
      if (entry.settled) {
        try { entry.controller.abort(reason); } catch { /* ignore */ }
        continue;
      }
      try { entry.controller.abort(reason); } catch { /* ignore */ }
      this.cancelled += 1;
      aborted += 1;
      this.settleEntry(entry, { status: 'cancelled' });
    }
    return aborted;
  }

  dispose(): void {
    this.disposed = true;
    this.cancelPending('disposed');
    this.abortRunning('disposed');
  }

  private readonly activeEntries = new Set<QueueEntry>();

  private settleEntry(entry: QueueEntry, result: PlannerQueueResult<unknown>): void {
    if (entry.settled) return;
    entry.settled = true;
    // Resolve asynchronously to avoid synchronous reentrancy surprises in callers.
    try { entry.resolve(result); } catch { /* ignore */ }
  }

  private cleanupEntry(entry: QueueEntry): void {
    if (entry.startTimer) { clearTimeout(entry.startTimer); entry.startTimer = null; }
    if (entry.deadlineTimer) { clearTimeout(entry.deadlineTimer); entry.deadlineTimer = null; }
    if (entry.doneTimer) { clearTimeout(entry.doneTimer); entry.doneTimer = null; }
    if (entry.externalSignal && entry.onExternalAbort) {
      try { entry.externalSignal.removeEventListener('abort', entry.onExternalAbort); } catch { /* ignore */ }
    }
    entry.externalSignal = undefined;
    entry.onExternalAbort = undefined;
  }

  private cancelEntryForExternalSignal(entry: QueueEntry, reason: unknown): void {
    if (entry.started) {
      if (!entry.settled) {
        try { entry.controller.abort(reason ?? 'cancelled'); } catch { /* ignore */ }
        this.cancelled += 1;
        this.settleEntry(entry, { status: 'cancelled' });
      }
      return;
    }
    const index = this.pending.indexOf(entry);
    if (index >= 0) this.pending.splice(index, 1);
    this.cleanupEntry(entry);
    if (!entry.settled) {
      this.cancelled += 1;
      this.emit('cancelled-pending');
      this.settleEntry(entry, { status: 'cancelled' });
    }
    this.drain();
  }

  private armTimer(entry: QueueEntry, at: number, callback: () => void): ReturnType<typeof setTimeout> {
    const remaining = at - this.now();
    const timer = setTimeout(callback, Math.max(0, remaining));
    (timer as unknown as { unref?: () => void }).unref?.();
    void entry;
    return timer;
  }

  private drain(): void {
    while (this.running < this.concurrency && this.pending.length > 0) {
      const entry = this.pending.shift();
      if (!entry) return;
      if (entry.settled) continue;
      if (entry.startTimer) { clearTimeout(entry.startTimer); entry.startTimer = null; }
      const at = this.now();
      if ((entry.startBy !== undefined && at >= entry.startBy)
        || (entry.deadlineAt !== undefined && at >= entry.deadlineAt)) {
        this.cleanupEntry(entry);
        this.timedOut += 1;
        this.emit('timeout-pending');
        this.settleEntry(entry, { status: 'timeout' });
        continue;
      }
      entry.started = true;
      this.running += 1;
      this.activeEntries.add(entry);
      this.emit('started');
      this.execute(entry);
    }
  }

  private execute(entry: QueueEntry): void {
    const startedMonotonic = performance.now();
    if (entry.deadlineAt !== undefined) {
      entry.deadlineTimer = this.armTimer(entry, entry.deadlineAt, () => {
        if (entry.settled) return;
        try { entry.controller.abort('timeout'); } catch { /* ignore */ }
        this.timedOut += 1;
        this.settleEntry(entry, { status: 'timeout' });
      });
    }
    const ctx: PlannerQueueTaskContext = {
      signal: entry.controller.signal,
      deadlineAt: entry.deadlineAt ?? Number.POSITIVE_INFINITY,
      lane: this.lane,
    };
    let taskPromise: Promise<unknown>;
    try {
      taskPromise = Promise.resolve(entry.task(ctx));
    } catch (error) {
      taskPromise = Promise.reject(error);
    }
    // Always attach handlers; late rejects are swallowed (no unhandled rejection).
    taskPromise.then((value) => {
      this.finishExecution(entry, startedMonotonic, { ok: true, value });
    }, (error) => {
      this.finishExecution(entry, startedMonotonic, { ok: false, error });
    });
  }

  private finishExecution(
    entry: QueueEntry,
    startedMonotonic: number,
    outcome: { ok: true; value: unknown } | { ok: false; error: unknown },
  ): void {
    const elapsed = Math.max(0, performance.now() - startedMonotonic);
    if (entry.deadlineTimer) { clearTimeout(entry.deadlineTimer); entry.deadlineTimer = null; }
    this.cleanupEntry(entry);
    this.activeEntries.delete(entry);
    this.emit('finished');
    if (entry.settled) {
      // Timeout/cancel already resolved the caller; count late settle without completed.
      this.lateIgnoredCount += 1;
    } else {
      if (outcome.ok) {
        this.completed += 1;
        this.recordSample(elapsed);
        this.settleEntry(entry, { status: 'completed', value: outcome.value });
      } else {
        // Existing adapter counted failed tasks as completed; keep both counters meaningful.
        this.failed += 1;
        this.completed += 1;
        this.recordSample(elapsed);
        this.settleEntry(entry, { status: 'failed', error: outcome.error });
      }
    }
    this.running = Math.max(0, this.running - 1);
    this.drain();
  }

  private recordSample(ms: number): void {
    this.samples.push(Number(ms.toFixed(3)));
    if (this.samples.length > SAMPLE_LIMIT) this.samples.shift();
  }
}
