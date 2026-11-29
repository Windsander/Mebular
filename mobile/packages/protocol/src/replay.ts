// Replay/duplicate cache and sender-scoped sequence guard.
// See docs/MOBILE_CONTRACT.md §5.2.

import { MobileError } from './errors.js';

export interface ReplayCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

/**
 * Tracks nonces and envelope ids with a TTL. Multi-relay delivery can duplicate
 * the same envelope; callers should authenticate before treating an id as a
 * duplicate. Nonces are checked after a successful open.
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
    if (this.entries.size >= this.maxEntries) throw new MobileError('REPLAY', 'replay cache is full');
    this.entries.set(key, at);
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

  private prune(): void {
    const at = this.now();
    for (const [key, recordedAt] of this.entries) {
      if (at - recordedAt > this.ttlMs) this.entries.delete(key);
    }
  }
}

export interface ReplayReservation {
  /** Release a reservation when authentication/decryption fails. */
  release(): void;
  /** Commit a successfully authenticated envelope. */
  commit(envelopeId: string): void;
}

export interface EnvelopeReplayGuard {
  reserve(fromId: string, nonce: string, seq: number, ts: number): ReplayReservation;
}

interface SenderState {
  lastSeq: number;
  nonces: Map<string, number>;
  pendingSeqs: Set<number>;
  ids: Map<string, number>;
}

/**
 * Sender-scoped, synchronous atomic sequence/nonce guard for a process.
 * Production MAS should back this with its durable replay store; this class is
 * the reference implementation and app/test double.
 */
export class SequenceReplayGuard implements EnvelopeReplayGuard {
  private readonly senders = new Map<string, SenderState>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly maxSenders: number;
  private readonly maxEntriesPerSender: number;

  constructor(options: {
    ttlMs?: number;
    now?: () => number;
    /** Bounded sender table; new senders fail closed when full. */
    maxSenders?: number;
    /** Bounded per-sender nonce/id table; new entries fail closed when full. */
    maxEntriesPerSender?: number;
  } = {}) {
    this.ttlMs = options.ttlMs ?? 10 * 60_000;
    this.now = options.now ?? Date.now;
    this.maxSenders = options.maxSenders ?? 10_000;
    this.maxEntriesPerSender = options.maxEntriesPerSender ?? 20_000;
  }

  reserve(fromId: string, nonce: string, seq: number, ts: number): ReplayReservation {
    const at = this.now();
    if (Math.abs(at - ts) > this.ttlMs) throw new MobileError('CLOCK_SKEW', 'envelope timestamp outside replay window');
    const state = this.stateFor(fromId);
    this.prune(state, at);
    if (state.nonces.has(nonce)) throw new MobileError('REPLAY', 'envelope nonce already seen');
    if (seq <= state.lastSeq || state.pendingSeqs.has(seq)) {
      throw new MobileError('REPLAY', 'envelope seq is not above the high-water mark');
    }
    if (state.nonces.size >= this.maxEntriesPerSender) {
      throw new MobileError('REPLAY', 'replay guard entry table is full');
    }
    state.nonces.set(nonce, at);
    state.pendingSeqs.add(seq);
    let done = false;
    return {
      release: () => {
        if (done) return;
        done = true;
        state.nonces.delete(nonce);
        state.pendingSeqs.delete(seq);
      },
      commit: (envelopeId: string) => {
        if (done) return;
        // Duplicate ids must fail before any state mutation so the caller can
        // release and retry without the sequence high-water mark advancing.
        if (state.ids.has(envelopeId)) throw new MobileError('REPLAY', 'envelope id already seen');
        if (state.ids.size >= this.maxEntriesPerSender) {
          throw new MobileError('REPLAY', 'replay guard id table is full');
        }
        done = true;
        state.pendingSeqs.delete(seq);
        state.lastSeq = Math.max(state.lastSeq, seq);
        state.ids.set(envelopeId, at);
      },
    };
  }

  private stateFor(fromId: string): SenderState {
    const existing = this.senders.get(fromId);
    if (existing !== undefined) return existing;
    if (this.senders.size >= this.maxSenders) {
      throw new MobileError('REPLAY', 'replay guard sender table is full');
    }
    const created: SenderState = { lastSeq: 0, nonces: new Map(), pendingSeqs: new Set(), ids: new Map() };
    this.senders.set(fromId, created);
    return created;
  }

  private prune(state: SenderState, now: number): void {
    for (const [nonce, at] of state.nonces) if (now - at > this.ttlMs) state.nonces.delete(nonce);
    for (const [id, at] of state.ids) if (now - at > this.ttlMs) state.ids.delete(id);
  }
}

export function envelopeDedupeKey(envelope: { id: string }): string {
  return `id:${envelope.id}`;
}

export function nonceDedupeKey(envelope: { from: { id: string }; nonce: string }): string {
  return `nonce:${envelope.from.id}:${envelope.nonce}`;
}
