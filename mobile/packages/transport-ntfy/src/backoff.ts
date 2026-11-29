export interface BackoffOptions {
  initialMs?: number;
  maxMs?: number;
  multiplier?: number;
  /** 0..1 fraction of the computed delay added randomly. */
  jitter?: number;
}

const DEFAULTS: Required<BackoffOptions> = {
  initialMs: 500,
  maxMs: 30_000,
  multiplier: 2,
  jitter: 0.2,
};

/** Exponential backoff with bounded jitter. `attempt` is 0-based. */
export function backoffDelay(
  attempt: number,
  options: BackoffOptions = {},
  random: () => number = Math.random,
): number {
  const cfg = { ...DEFAULTS, ...options };
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  const base = Math.min(cfg.maxMs, cfg.initialMs * cfg.multiplier ** safeAttempt);
  const jitter = Math.min(1, Math.max(0, cfg.jitter));
  const factor = 1 + (random() * 2 - 1) * jitter;
  return Math.max(1, Math.round(base * factor));
}
