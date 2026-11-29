export interface DedupeOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

/**
 * Bounded envelope-id dedupe cache. Multi-relay subscriptions deliver the same
 * envelope once per relay; the transport must process it exactly once.
 */
export class EnvelopeDedupe {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, number>();
  private lastPrune = 0;

  constructor(options: DedupeOptions = {}) {
    this.ttlMs = options.ttlMs ?? 10 * 60_000;
    this.maxEntries = options.maxEntries ?? 20_000;
    this.now = options.now ?? (() => Date.now());
  }

  /** Record the id. Returns true for a new id, false for a duplicate. */
  accept(id: string): boolean {
    if (typeof id !== 'string' || id.length === 0) return false;
    const now = this.now();
    this.prune(now);
    const expiresAt = this.entries.get(id);
    if (expiresAt !== undefined && expiresAt > now) return false;
    this.entries.set(id, now + this.ttlMs);
    if (this.entries.size > this.maxEntries) this.prune(now, true);
    return true;
  }

  has(id: string): boolean {
    const expiresAt = this.entries.get(id);
    return expiresAt !== undefined && expiresAt > this.now();
  }

  get size(): number {
    this.prune(this.now());
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  private prune(now: number, force = false): void {
    if (!force && now - this.lastPrune < 30_000) return;
    this.lastPrune = now;
    for (const [id, expiresAt] of this.entries) {
      if (expiresAt <= now) this.entries.delete(id);
    }
    if (this.entries.size <= this.maxEntries) return;
    // Map preserves insertion order; drop the oldest entries.
    const excess = this.entries.size - this.maxEntries;
    let dropped = 0;
    for (const id of this.entries.keys()) {
      this.entries.delete(id);
      dropped += 1;
      if (dropped >= excess) break;
    }
  }
}
