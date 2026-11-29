import type { Envelope } from '@mebular/mobile-protocol';

import { AppError } from './errors';
import type { Clock, JsonStore } from './types';

interface ReplayData {
  messages: Record<string, number>;
  nonces: Record<string, number>;
  seq: Record<string, number>;
}

const EMPTY: ReplayData = { messages: {}, nonces: {}, seq: {} };
const NONCE_TTL_MS = 10 * 60_000;
const MESSAGE_TTL_MS = 24 * 60 * 60_000;
const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Durable duplicate/replay protection: envelope ids dedupe multi-relay copies,
 * nonces reject replay for at least ten minutes, and the per-sender sequence
 * high-water mark is recorded for diagnostics. Timestamp window is checked
 * again when the envelope is opened.
 */
export class ReplayGuard {
  private lock: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: JsonStore,
    private readonly storageKey: string,
    private readonly clock: Clock,
  ) {}

  private async load(): Promise<ReplayData> {
    const stored = await this.store.read<ReplayData>(this.storageKey);
    if (stored === null) return { ...EMPTY, messages: {}, nonces: {}, seq: {} };
    return {
      messages: isNumberRecord(stored.messages) ? stored.messages : {},
      nonces: isNumberRecord(stored.nonces) ? stored.nonces : {},
      seq: isNumberRecord(stored.seq) ? stored.seq : {},
    };
  }

  private async save(data: ReplayData): Promise<void> {
    await this.store.write(this.storageKey, data);
  }

  private serial<TResult>(operation: () => Promise<TResult>): Promise<TResult> {
    const next = this.lock.then(operation, operation);
    this.lock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Returns false for a duplicate envelope id and throws on a replayed nonce. */
  begin(envelope: Envelope): Promise<boolean> {
    return this.serial(async () => {
      const now = this.clock.now();
      const data = await this.load();
      prune(data, now);
      if (data.messages[envelope.id] !== undefined) return false;
      if (data.nonces[`${envelope.from.id}:${envelope.nonce}`] !== undefined) {
        throw new AppError('REPLAY', 'Envelope nonce already seen');
      }
      if (Math.abs(now - envelope.ts) > CLOCK_SKEW_MS) {
        throw new AppError('REPLAY', 'Envelope timestamp outside the allowed window');
      }
      data.messages[envelope.id] = now;
      await this.save(data);
      return true;
    });
  }

  /** Called only after signature and AEAD verification succeed. */
  complete(envelope: Envelope): Promise<void> {
    return this.serial(async () => {
      const now = this.clock.now();
      const data = await this.load();
      prune(data, now);
      data.messages[envelope.id] = now;
      data.nonces[`${envelope.from.id}:${envelope.nonce}`] = now;
      data.seq[envelope.from.id] = Math.max(data.seq[envelope.from.id] ?? 0, envelope.seq);
      await this.save(data);
    });
  }

  highWaterSeq(senderId: string): Promise<number> {
    return this.serial(async () => (await this.load()).seq[senderId] ?? 0);
  }

  clear(): Promise<void> {
    return this.serial(async () => {
      await this.save({ messages: {}, nonces: {}, seq: {} });
    });
  }
}

function prune(data: ReplayData, now: number): void {
  for (const [key, timestamp] of Object.entries(data.messages)) {
    if (now - timestamp > MESSAGE_TTL_MS) delete data.messages[key];
  }
  for (const [key, timestamp] of Object.entries(data.nonces)) {
    if (now - timestamp > NONCE_TTL_MS) delete data.nonces[key];
  }
}

function isNumberRecord(value: unknown): value is Record<string, number> {
  if (typeof value !== 'object' || value === null) return false;
  return Object.values(value).every((entry) => typeof entry === 'number' && Number.isFinite(entry));
}
