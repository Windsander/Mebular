// Replay/duplicate cache for envelopes. See docs/MOBILE_CONTRACT.md §5.2.

export interface ReplayCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

/**
 * Tracks nonces and envelope ids with a TTL. Multi-relay delivery can duplicate
 * the same envelope; callers should `checkAndAdd('id:' + envelope.id)` first and
 * drop duplicates. Nonces are checked after a successful open.
 */
export class ReplayCache {
  private readonly entries = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: ReplayCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? 10 * 60_000;
    this.maxEntries = options.maxEntries ?? 20_000;
    this.now = options.now ?? Date.now;
  }

  /** Returns true when the key was not present (and records it). */
  checkAndAdd(key: string): boolean {
    this.prune();
    const at = this.now();
    const existing = this.entries.get(key);
    if (existing !== undefined && at - existing <= this.ttlMs) return false;
    this.entries.set(key, at);
    if (this.entries.size > this.maxEntries) this.prune(true);
    return true;
  }

  has(key: string): boolean {
    this.prune();
    return this.entries.has(key);
  }

  clear(): void {
    this.entries.clear();
  }

  size(): number {
    this.prune();
    return this.entries.size;
  }

  private prune(force = false): void {
    const at = this.now();
    for (const [key, recordedAt] of this.entries) {
      if (at - recordedAt > this.ttlMs) this.entries.delete(key);
    }
    if (!force || this.entries.size <= this.maxEntries) return;
    const sorted = [...this.entries.entries()].sort((a, b) => a[1] - b[1]);
    const remove = sorted.length - this.maxEntries;
    for (let i = 0; i < remove; i += 1) this.entries.delete(sorted[i]![0]);
  }
}

export function envelopeDedupeKey(envelope: { id: string }): string {
  return `id:${envelope.id}`;
}

export function nonceDedupeKey(envelope: { from: { id: string }; nonce: string }): string {
  return `nonce:${envelope.from.id}:${envelope.nonce}`;
}
