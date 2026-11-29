import type { Clock, JsonStore } from './types';

export interface OutboxEntry<T> {
  key: string;
  networkId: string;
  payload: T;
  createdAt: number;
  attempts: number;
  nextAttemptAt: number;
  expiresAt?: number;
}

export interface AddOutboxInput<T> {
  key: string;
  networkId: string;
  payload: T;
  createdAt: number;
  expiresAt?: number;
}

export interface AddOutboxResult<T> {
  added: boolean;
  entry: OutboxEntry<T>;
}

export interface OutboxSnapshot<T> {
  entries: OutboxEntry<T>[];
}

const MAX_RETRY_DELAY_MS = 60_000;

export function retryDelayMs(attempts: number): number {
  const exponent = Math.max(0, Math.min(attempts, 6));
  return Math.min(MAX_RETRY_DELAY_MS, 1000 * 2 ** exponent);
}

/**
 * Persistent command queue. Content is encrypted at rest by the JsonStore
 * implementation supplied by the runtime. Deduplication is by idempotency key,
 * so a task keeps its clientRequestId across retries and reconnects.
 */
export class Outbox<T> {
  private lock: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: JsonStore,
    private readonly storageKey: string,
    private readonly clock: Clock,
  ) {}

  private async load(): Promise<OutboxSnapshot<T>> {
    const snapshot = await this.store.read<OutboxSnapshot<T>>(this.storageKey);
    if (snapshot === null || !Array.isArray(snapshot.entries)) return { entries: [] };
    return {
      entries: snapshot.entries.filter((entry) => isValidEntry(entry)),
    };
  }

  private async save(snapshot: OutboxSnapshot<T>): Promise<void> {
    await this.store.write(this.storageKey, snapshot);
  }

  private serial<TResult>(operation: () => Promise<TResult>): Promise<TResult> {
    const next = this.lock.then(operation, operation);
    this.lock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  add(input: AddOutboxInput<T>): Promise<AddOutboxResult<T>> {
    return this.serial(async () => {
      const snapshot = await this.load();
      const existing = snapshot.entries.find((entry) => entry.key === input.key);
      if (existing !== undefined) return { added: false, entry: existing };
      const now = this.clock.now();
      const entry: OutboxEntry<T> = {
        key: input.key,
        networkId: input.networkId,
        payload: input.payload,
        createdAt: input.createdAt,
        attempts: 0,
        nextAttemptAt: now,
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      };
      snapshot.entries.push(entry);
      await this.save(snapshot);
      return { added: true, entry };
    });
  }

  due(networkId: string): Promise<OutboxEntry<T>[]> {
    return this.serial(async () => {
      const now = this.clock.now();
      const snapshot = await this.load();
      return snapshot.entries
        .filter((entry) => entry.networkId === networkId)
        .filter((entry) => entry.expiresAt === undefined || entry.expiresAt > now)
        .filter((entry) => entry.nextAttemptAt <= now)
        .sort((a, b) => a.createdAt - b.createdAt);
    });
  }

  markAttempt(key: string, retryable: boolean): Promise<OutboxEntry<T> | null> {
    return this.serial(async () => {
      const now = this.clock.now();
      const snapshot = await this.load();
      const entry = snapshot.entries.find((candidate) => candidate.key === key);
      if (entry === undefined) return null;
      entry.attempts += 1;
      entry.nextAttemptAt = retryable ? now + retryDelayMs(entry.attempts) : now;
      await this.save(snapshot);
      return entry;
    });
  }

  makeDue(key: string): Promise<void> {
    return this.serial(async () => {
      const snapshot = await this.load();
      const entry = snapshot.entries.find((candidate) => candidate.key === key);
      if (entry === undefined) return;
      entry.nextAttemptAt = this.clock.now();
      entry.attempts = 0;
      await this.save(snapshot);
    });
  }

  remove(key: string): Promise<OutboxEntry<T> | null> {
    return this.serial(async () => {
      const snapshot = await this.load();
      const index = snapshot.entries.findIndex((entry) => entry.key === key);
      if (index < 0) return null;
      const [removed] = snapshot.entries.splice(index, 1);
      await this.save(snapshot);
      return removed ?? null;
    });
  }

  pruneExpired(): Promise<OutboxEntry<T>[]> {
    return this.serial(async () => {
      const now = this.clock.now();
      const snapshot = await this.load();
      const expired = snapshot.entries.filter(
        (entry) => entry.expiresAt !== undefined && entry.expiresAt <= now,
      );
      if (expired.length === 0) return [];
      snapshot.entries = snapshot.entries.filter(
        (entry) => entry.expiresAt === undefined || entry.expiresAt > now,
      );
      await this.save(snapshot);
      return expired;
    });
  }

  removeForNetwork(networkId: string): Promise<OutboxEntry<T>[]> {
    return this.serial(async () => {
      const snapshot = await this.load();
      const removed = snapshot.entries.filter((entry) => entry.networkId === networkId);
      if (removed.length === 0) return [];
      snapshot.entries = snapshot.entries.filter((entry) => entry.networkId !== networkId);
      await this.save(snapshot);
      return removed;
    });
  }

  list(): Promise<OutboxEntry<T>[]> {
    return this.serial(async () => (await this.load()).entries);
  }

  clear(): Promise<void> {
    return this.serial(async () => {
      await this.save({ entries: [] });
    });
  }
}

function isValidEntry<T>(value: unknown): value is OutboxEntry<T> {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.key === 'string' &&
    typeof entry.networkId === 'string' &&
    typeof entry.createdAt === 'number' &&
    typeof entry.attempts === 'number' &&
    typeof entry.nextAttemptAt === 'number' &&
    'payload' in entry
  );
}
