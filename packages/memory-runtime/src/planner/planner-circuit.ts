// C2.3 isolated planner circuit (independent from shared provider/gateway circuit/status).

export const PLANNER_CIRCUIT_THRESHOLD = 5;
export const PLANNER_CIRCUIT_WINDOW_MS = 60_000;
export const PLANNER_CIRCUIT_COOLDOWN_MS = 30_000;

export type PlannerCircuitState = 'closed' | 'open';

export interface PlannerCircuitSnapshot {
  state: PlannerCircuitState;
  consecutiveFailures: number;
  failuresInWindow: number;
  windowMs: number;
  threshold: number;
  cooldownMs: number;
  openUntil: number | null;
  lastFailureCode: string | null;
  lastFailureAt: number | null;
  lastResetAt: number | null;
  lastResetReason: string | null;
}

export interface PlannerCircuitOptions {
  now?: () => number;
  threshold?: number;
  windowMs?: number;
  cooldownMs?: number;
}

export class PlannerCircuit {
  private readonly now: () => number;
  private readonly threshold: number;
  private readonly windowMs: number;
  private readonly cooldownMs: number;
  private failureTimes: number[] = [];
  private consecutiveFailures = 0;
  private openUntil: number | null = null;
  private lastFailureCode: string | null = null;
  private lastFailureAt: number | null = null;
  private lastResetAt: number | null = null;
  private lastResetReason: string | null = null;
  private halfOpenProbe = false;

  constructor(options: PlannerCircuitOptions = {}) {
    this.now = options.now ?? Date.now;
    this.threshold = Math.max(1, Math.floor(options.threshold ?? PLANNER_CIRCUIT_THRESHOLD));
    this.windowMs = Math.max(1, Math.floor(options.windowMs ?? PLANNER_CIRCUIT_WINDOW_MS));
    this.cooldownMs = Math.max(1, Math.floor(options.cooldownMs ?? PLANNER_CIRCUIT_COOLDOWN_MS));
  }

  /** Pure read-only check; does not prune/mutate state. */
  isOpen(nowMs = this.now()): boolean {
    return this.openUntil !== null && nowMs < this.openUntil;
  }

  /** Explicit read-only alias used by planner code (never mutates). */
  peekCircuitOpen(nowMs = this.now()): boolean {
    return this.isOpen(nowMs);
  }

  snapshot(nowMs = this.now()): PlannerCircuitSnapshot {
    const state: PlannerCircuitState = this.openUntil !== null && nowMs < this.openUntil ? 'open' : 'closed';
    const cutoff = nowMs - this.windowMs;
    const inWindow = this.failureTimes.filter((at) => at >= cutoff).length;
    return {
      state,
      consecutiveFailures: this.consecutiveFailures,
      failuresInWindow: inWindow,
      windowMs: this.windowMs,
      threshold: this.threshold,
      cooldownMs: this.cooldownMs,
      openUntil: state === 'open' ? this.openUntil : null,
      lastFailureCode: this.lastFailureCode,
      lastFailureAt: this.lastFailureAt,
      lastResetAt: this.lastResetAt,
      lastResetReason: this.lastResetReason,
    };
  }

  /** True planner real request failure was actually sent and failed. */
  recordFailure(code: string, nowMs = this.now()): void {
    this.failureTimes.push(nowMs);
    const cutoff = nowMs - this.windowMs;
    this.failureTimes = this.failureTimes.filter((at) => at >= cutoff);
    this.consecutiveFailures += 1;
    this.lastFailureCode = typeof code === 'string' ? code.slice(0, 64) : 'failed';
    this.lastFailureAt = nowMs;
    if (this.failureTimes.length >= this.threshold) {
      this.openUntil = nowMs + this.cooldownMs;
      this.halfOpenProbe = false;
    }
  }

  /** Success closes breaker; only half-open success updates lastResetAt/reason. */
  recordSuccess(nowMs = this.now()): void {
    const wasOpenExpired = this.openUntil !== null && nowMs >= this.openUntil;
    const wasHalfOpen = wasOpenExpired || this.halfOpenProbe;
    this.failureTimes = [];
    this.consecutiveFailures = 0;
    this.openUntil = null;
    this.halfOpenProbe = false;
    if (wasHalfOpen) {
      this.lastResetAt = nowMs;
      this.lastResetReason = 'half_open_success';
    }
  }

  /** Called when an open cooldown elapsed, allowing a single half-open probe. */
  beginHalfOpen(nowMs = this.now()): boolean {
    if (this.openUntil !== null && nowMs >= this.openUntil) {
      this.halfOpenProbe = true;
      return true;
    }
    return false;
  }

  reset(reason: string, nowMs = this.now()): void {
    this.failureTimes = [];
    this.consecutiveFailures = 0;
    this.openUntil = null;
    this.halfOpenProbe = false;
    this.lastResetAt = nowMs;
    this.lastResetReason = reason;
  }

  isHalfOpen(nowMs = this.now()): boolean {
    return this.openUntil !== null && nowMs >= this.openUntil;
  }
}
