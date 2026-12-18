// C2.3 ModelCallAdmission: existing model consumers keep their concurrency while
// registering activity/deadlines/AbortSignals; reconcile is the single exclusive
// low-priority channel, preemptable by existing high/normal calls with bounded waiters.

export const MAX_ADMISSION_WAITERS = 32;
export const RECONCILE_ABORT_SETTLE_GRACE_MS = 500;
export const MIN_EXISTING_DEADLINE_MS = 1;

export type ModelCallKind =
  | 'intervention'
  | 'extraction'
  | 'summary'
  | 'queryPlan'
  | 'prefetch'
  | 'legacy'
  | 'reconcile';
export type ExistingKind = Exclude<ModelCallKind, 'reconcile'>;
export type ModelCallPriority = 'high' | 'normal' | 'background' | 'low';

export interface InferenceCallContext {
  kind: ExistingKind;
  priority: ModelCallPriority;
  deadlineAt: number;
  timeoutMs?: number;
  signal: AbortSignal;
}

export interface ModelCallLease {
  id: string;
  kind: ModelCallKind;
  priority: ModelCallPriority;
  signal: AbortSignal;
  deadlineAt: number;
  readonly abortedReason: string | null;
  release(): void;
}

export interface ModelCallAdmissionSnapshot {
  existingActive: number;
  existingWaiting: number;
  backgroundActive: number;
  interventionQueued: number;
  interventionRunning: number;
  reconcileActive: boolean;
  reconcileProviderInFlight: boolean;
  plannerProviderStuck: boolean;
  maxWaiters: number;
}

export interface ModelCallAdmissionOptions {
  now?: () => number;
  maxWaiters?: number;
  abortSettleGraceMs?: number;
  onStuckChange?: (stuck: boolean) => void;
}

interface InternalLease extends ModelCallLease {
  internalAbort(reason: string): void;
  cleanup(): void;
}

interface Waiter {
  id: string;
  kind: ExistingKind;
  priority: 'high' | 'normal' | 'background';
  deadlineAt: number;
  externalSignal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
  timer: ReturnType<typeof setTimeout> | null;
  resolve: (result:
    | { ok: true; lease: ModelCallLease }
    | { ok: false; reason: 'deadline' | 'cancelled' | 'overflow' | 'unavailable' }) => void;
  done: boolean;
}

let leaseCounter = 0;

export class ModelCallAdmission {
  private readonly now: () => number;
  private readonly maxWaiters: number;
  private readonly abortSettleGraceMs: number;
  private readonly onStuckChange?: (stuck: boolean) => void;
  private existingActive = 0;
  private backgroundActive = 0;
  private interventionQueued = 0;
  private interventionRunning = 0;
  private reconcileLease: InternalLease | null = null;
  private reconcileAbortController: AbortController | null = null;
  private reconcileDeadlineAt = 0;
  private reconcileStuckTimer: ReturnType<typeof setTimeout> | null = null;
  private plannerStuck = false;
  private waiters: Waiter[] = [];
  private disposed = false;

  constructor(options: ModelCallAdmissionOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxWaiters = Math.max(1, Math.floor(options.maxWaiters ?? MAX_ADMISSION_WAITERS));
    this.abortSettleGraceMs = Math.max(1, Math.floor(options.abortSettleGraceMs ?? RECONCILE_ABORT_SETTLE_GRACE_MS));
    this.onStuckChange = options.onStuckChange;
  }

  snapshot(): ModelCallAdmissionSnapshot {
    return {
      existingActive: this.existingActive,
      existingWaiting: this.waiters.length,
      backgroundActive: this.backgroundActive,
      interventionQueued: this.interventionQueued,
      interventionRunning: this.interventionRunning,
      reconcileActive: this.reconcileLease !== null,
      reconcileProviderInFlight: this.reconcileLease !== null,
      plannerProviderStuck: this.plannerStuck,
      maxWaiters: this.maxWaiters,
    };
  }

  acquireExisting(input: {
    kind: ExistingKind;
    priority: 'high' | 'normal' | 'background';
    deadlineAt: number;
    signal?: AbortSignal;
  }): Promise<
    | { ok: true; lease: ModelCallLease }
    | { ok: false; reason: 'deadline' | 'cancelled' | 'overflow' | 'unavailable' }
  > {
    return new Promise((resolve) => {
      if (this.disposed) {
        resolve({ ok: false, reason: 'unavailable' });
        return;
      }
      if (this.plannerStuck) {
        resolve({ ok: false, reason: 'unavailable' });
        return;
      }
      const at = this.now();
      if (!(input.deadlineAt > at)) {
        resolve({ ok: false, reason: 'deadline' });
        return;
      }
      if (input.signal?.aborted) {
        resolve({ ok: false, reason: 'cancelled' });
        return;
      }
      if (!this.reconcileLease) {
        resolve({ ok: true, lease: this.grantExisting(input) });
        return;
      }
      // Reconcile active: preempt low channel and wait boundedly for true settle.
      if (this.waiters.length >= this.maxWaiters) {
        resolve({ ok: false, reason: 'overflow' });
        return;
      }
      this.preemptReconcile('priority_preempt');
      const waiter: Waiter = {
        id: `waiter_${++leaseCounter}`,
        kind: input.kind,
        priority: input.priority,
        deadlineAt: input.deadlineAt,
        externalSignal: input.signal,
        onAbort: undefined,
        timer: null,
        resolve,
        done: false,
      };
      const finish = (result:
        | { ok: true; lease: ModelCallLease }
        | { ok: false; reason: 'deadline' | 'cancelled' | 'overflow' | 'unavailable' }): void => {
        if (waiter.done) return;
        waiter.done = true;
        if (waiter.timer) { clearTimeout(waiter.timer); waiter.timer = null; }
        if (waiter.externalSignal && waiter.onAbort) {
          try { waiter.externalSignal.removeEventListener('abort', waiter.onAbort); } catch { /* ignore */ }
        }
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        waiter.resolve(result);
      };
      this.waiters.push(waiter);
      const remaining = Math.max(0, input.deadlineAt - at);
      waiter.timer = setTimeout(() => {
        finish({ ok: false, reason: 'deadline' });
      }, remaining);
      (waiter.timer as unknown as { unref?: () => void }).unref?.();
      if (input.signal) {
        waiter.onAbort = () => finish({ ok: false, reason: 'cancelled' });
        input.signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
    });
  }

  tryAcquireBackground(input: {
    kind: 'prefetch';
    deadlineAt: number;
    signal?: AbortSignal;
  }): { ok: true; lease: ModelCallLease } | { ok: false; reason: 'busy' | 'deadline' | 'cancelled' | 'unavailable' } {
    if (this.disposed || this.plannerStuck) return { ok: false, reason: 'unavailable' };
    if (this.reconcileLease) return { ok: false, reason: 'busy' };
    if (!(input.deadlineAt > this.now())) return { ok: false, reason: 'deadline' };
    if (input.signal?.aborted) return { ok: false, reason: 'cancelled' };
    const lease = this.grantBackground(input);
    return { ok: true, lease };
  }

  tryAcquireReconcile(input: {
    deadlineAt: number;
    signal?: AbortSignal;
    configFingerprint: string;
    generation: number;
  }): { ok: true; lease: ModelCallLease } | { ok: false; reason: 'planner_busy' | 'planner_busy_priority' | 'deadline' | 'unavailable' } {
    if (this.disposed) return { ok: false, reason: 'unavailable' };
    if (this.plannerStuck) return { ok: false, reason: 'unavailable' };
    if (this.reconcileLease) return { ok: false, reason: 'planner_busy' };
    if (this.existingActive > 0 || this.waiters.length > 0 || this.backgroundActive > 0
      || this.interventionQueued > 0 || this.interventionRunning > 0) {
      return { ok: false, reason: 'planner_busy_priority' };
    }
    const at = this.now();
    if (!(input.deadlineAt > at)) return { ok: false, reason: 'deadline' };
    if (input.signal?.aborted) return { ok: false, reason: 'deadline' };
    const controller = new AbortController();
    this.reconcileAbortController = controller;
    this.reconcileDeadlineAt = input.deadlineAt;
    const lease = this.createLease({
      kind: 'reconcile',
      priority: 'low',
      controller,
      externalSignal: input.signal,
      deadlineAt: input.deadlineAt,
      onRelease: () => {
        this.reconcileLease = null;
        this.reconcileAbortController = null;
        this.clearStuckTimer();
        this.setStuck(false);
        this.wakeWaitersAfterReconcile();
      },
      onDeadline: () => {
        this.abortLease(lease, 'deadline');
      },
      onAbort: () => {
        if (this.reconcileLease === lease) this.armReconcileStuckTimer();
      },
    });
    this.reconcileLease = lease;
    if (lease.signal.aborted) this.armReconcileStuckTimer();
    const timer = setTimeout(() => {
      this.abortLease(lease, 'deadline');
    }, Math.max(0, input.deadlineAt - at));
    (timer as unknown as { unref?: () => void }).unref?.();
    (lease as InternalLease & { deadlineTimer?: ReturnType<typeof setTimeout> }).deadlineTimer = timer;
    return { ok: true, lease };
  }

  noteInterventionEnqueued(): void {
    this.interventionQueued += 1;
  }

  noteInterventionDequeuedStarted(): void {
    if (this.interventionQueued > 0) this.interventionQueued -= 1;
    this.interventionRunning += 1;
  }

  noteInterventionDroppedOrCanceled(): void {
    if (this.interventionQueued > 0) this.interventionQueued -= 1;
  }

  noteInterventionFinished(): void {
    if (this.interventionRunning > 0) this.interventionRunning -= 1;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearStuckTimer();
    const waiters = [...this.waiters];
    for (const waiter of waiters) this.failWaiter(waiter, 'cancelled');
    this.waiters = [];
    if (this.reconcileAbortController) {
      try { this.reconcileAbortController.abort('dispose'); } catch { /* ignore */ }
    }
    if (this.reconcileLease) {
      this.reconcileLease.release();
    }
    this.existingActive = 0;
    this.backgroundActive = 0;
    this.interventionQueued = 0;
    this.interventionRunning = 0;
    this.setStuck(false);
  }

  private grantExisting(input: {
    kind: ExistingKind;
    priority: 'high' | 'normal' | 'background';
    deadlineAt: number;
    signal?: AbortSignal;
  }): ModelCallLease {
    this.existingActive += 1;
    const controller = new AbortController();
    const lease = this.createLease({
      kind: input.kind,
      priority: input.priority,
      controller,
      externalSignal: input.signal,
      deadlineAt: input.deadlineAt,
      onRelease: () => {
        this.existingActive = Math.max(0, this.existingActive - 1);
      },
      onDeadline: () => {
        this.abortLease(lease, 'deadline');
      },
    });
    const timer = setTimeout(() => {
      this.abortLease(lease, 'deadline');
    }, Math.max(0, input.deadlineAt - this.now()));
    (timer as unknown as { unref?: () => void }).unref?.();
    (lease as InternalLease & { deadlineTimer?: ReturnType<typeof setTimeout> }).deadlineTimer = timer;
    return lease;
  }

  private grantBackground(input: { kind: 'prefetch'; deadlineAt: number; signal?: AbortSignal }): ModelCallLease {
    this.backgroundActive += 1;
    const controller = new AbortController();
    const lease = this.createLease({
      kind: input.kind,
      priority: 'background',
      controller,
      externalSignal: input.signal,
      deadlineAt: input.deadlineAt,
      onRelease: () => {
        this.backgroundActive = Math.max(0, this.backgroundActive - 1);
      },
      onDeadline: () => {
        this.abortLease(lease, 'deadline');
      },
    });
    const timer = setTimeout(() => {
      this.abortLease(lease, 'deadline');
    }, Math.max(0, input.deadlineAt - this.now()));
    (timer as unknown as { unref?: () => void }).unref?.();
    (lease as InternalLease & { deadlineTimer?: ReturnType<typeof setTimeout> }).deadlineTimer = timer;
    return lease;
  }

  private createLease(args: {
    kind: ModelCallKind;
    priority: ModelCallPriority;
    controller: AbortController;
    externalSignal: AbortSignal | undefined;
    deadlineAt: number;
    onRelease: () => void;
    onDeadline: () => void;
    onAbort?: (reason: string) => void;
  }): InternalLease & { deadlineTimer?: ReturnType<typeof setTimeout> } {
    let released = false;
    let abortedReason: string | null = null;
    let abortNotified = false;
    let externalListener: (() => void) | null = null;
    const notifyAbort = (reason: string): void => {
      if (abortNotified) return;
      abortNotified = true;
      try { args.onAbort?.(reason); } catch { /* ignore */ }
    };
    const lease = {
      id: `mcl_${++leaseCounter}`,
      kind: args.kind,
      priority: args.priority,
      signal: args.controller.signal,
      deadlineAt: args.deadlineAt,
      get abortedReason(): string | null {
        return abortedReason;
      },
      release(): void {
        if (released) return;
        released = true;
        lease.cleanup();
        args.onRelease();
      },
      internalAbort(reason: string): void {
        if (abortedReason === null) abortedReason = reason;
        if (!args.controller.signal.aborted) {
          try { args.controller.abort(reason); } catch { /* ignore */ }
        }
        notifyAbort(reason);
      },
      cleanup(): void {
        if (lease.deadlineTimer) { clearTimeout(lease.deadlineTimer); lease.deadlineTimer = undefined; }
        if (args.externalSignal && externalListener) {
          try { args.externalSignal.removeEventListener('abort', externalListener); } catch { /* ignore */ }
        }
        externalListener = null;
      },
      deadlineTimer: undefined as ReturnType<typeof setTimeout> | undefined,
      _args: args,
    } as unknown as InternalLease & { deadlineTimer?: ReturnType<typeof setTimeout> };
    if (args.externalSignal) {
      externalListener = () => {
        // External caller deadline/cancel aborts lease signal; provider settles then release.
        if (abortedReason === null) abortedReason = 'cancelled';
        if (!args.controller.signal.aborted) {
          try { args.controller.abort('cancelled'); } catch { /* ignore */ }
        }
        notifyAbort('cancelled');
      };
      if (args.externalSignal.aborted) externalListener();
      else args.externalSignal.addEventListener('abort', externalListener, { once: true });
    }
    void args.onDeadline;
    return lease;
  }

  private abortLease(lease: InternalLease, reason: string): void {
    const primitive = lease as unknown as { internalAbort?: (r: string) => void };
    primitive.internalAbort?.(reason);
  }

  private preemptReconcile(reason: string): void {
    if (!this.reconcileLease) return;
    this.abortLease(this.reconcileLease, reason);
    this.armReconcileStuckTimer();
  }

  /** Any abort (preempt/deadline/external cancel) starts the same bounded settle-grace stuck check. */
  private armReconcileStuckTimer(): void {
    if (this.disposed || !this.reconcileLease || this.reconcileStuckTimer || this.plannerStuck) return;
    this.reconcileStuckTimer = setTimeout(() => {
      this.reconcileStuckTimer = null;
      if (this.reconcileLease) {
        this.setStuck(true);
        const waiters = [...this.waiters];
        this.waiters = [];
        for (const waiter of waiters) this.failWaiter(waiter, 'unavailable');
      }
    }, this.abortSettleGraceMs);
    (this.reconcileStuckTimer as unknown as { unref?: () => void }).unref?.();
  }

  private clearStuckTimer(): void {
    if (this.reconcileStuckTimer) {
      clearTimeout(this.reconcileStuckTimer);
      this.reconcileStuckTimer = null;
    }
  }

  private setStuck(stuck: boolean): void {
    if (this.plannerStuck === stuck) return;
    this.plannerStuck = stuck;
    try { this.onStuckChange?.(stuck); } catch { /* ignore */ }
  }

  private failWaiter(waiter: Waiter, reason: 'deadline' | 'cancelled' | 'overflow' | 'unavailable'): void {
    if (waiter.done) return;
    waiter.done = true;
    if (waiter.timer) { clearTimeout(waiter.timer); waiter.timer = null; }
    if (waiter.externalSignal && waiter.onAbort) {
      try { waiter.externalSignal.removeEventListener('abort', waiter.onAbort); } catch { /* ignore */ }
    }
    const index = this.waiters.indexOf(waiter);
    if (index >= 0) this.waiters.splice(index, 1);
    waiter.resolve({ ok: false, reason });
  }

  private wakeWaitersAfterReconcile(): void {
    const waiters = [...this.waiters];
    this.waiters = [];
    for (const waiter of waiters) {
      if (waiter.done) continue;
      if (waiter.timer) { clearTimeout(waiter.timer); waiter.timer = null; }
      if (waiter.externalSignal && waiter.onAbort) {
        try { waiter.externalSignal.removeEventListener('abort', waiter.onAbort); } catch { /* ignore */ }
      }
      waiter.done = true;
      if (!(waiter.deadlineAt > this.now())) {
        waiter.resolve({ ok: false, reason: 'deadline' });
        continue;
      }
      if (waiter.externalSignal?.aborted) {
        waiter.resolve({ ok: false, reason: 'cancelled' });
        continue;
      }
      waiter.resolve({ ok: true, lease: this.grantExisting({
        kind: waiter.kind,
        priority: waiter.priority,
        deadlineAt: waiter.deadlineAt,
        signal: waiter.externalSignal,
      }) });
    }
  }
}

export function legacyCallContext(
  kind: ExistingKind,
  now: number,
  defaultTimeoutMs: number,
  signal?: AbortSignal,
): InferenceCallContext {
  const priority: ModelCallPriority = kind === 'intervention'
    ? 'high'
    : kind === 'prefetch' || kind === 'legacy'
      ? 'background'
      : 'normal';
  return {
    kind,
    priority,
    deadlineAt: now + Math.max(1, defaultTimeoutMs),
    signal: signal ?? new AbortController().signal,
  };
}

export function validateInferenceCallContext(
  context: InferenceCallContext | undefined | null,
  now: number,
): { ok: true; context: InferenceCallContext } | { ok: false; code: 'invalid_input' } {
  if (!context || typeof context !== 'object') return { ok: false, code: 'invalid_input' };
  const validKind = ['intervention', 'extraction', 'summary', 'queryPlan', 'prefetch', 'legacy'].includes(context.kind);
  const validPriority = ['high', 'normal', 'background'].includes(context.priority);
  if (!validKind || !validPriority) return { ok: false, code: 'invalid_input' };
  if (typeof context.deadlineAt !== 'number' || !Number.isFinite(context.deadlineAt)
    || context.deadlineAt <= now) {
    return { ok: false, code: 'invalid_input' };
  }
  if (!context.signal || typeof context.signal.aborted !== 'boolean') {
    return { ok: false, code: 'invalid_input' };
  }
  return { ok: true, context };
}
