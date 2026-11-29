import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { MobileError } from '@mebular/mobile-protocol';
import { appendJsonLine, ensurePrivateDir, readJsonFile, withFileLock, writeJsonFileAtomic } from './fsutil.js';

/** Small serialized JSON store (0600) used for public/operational state only. */
export class JsonStore<T extends { v: 1 }> {
  private data: T | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    readonly path: string,
    private readonly initial: () => T,
  ) {}

  async load(): Promise<T> {
    if (this.data !== null) return this.data;
    const stored = await readJsonFile<T>(this.path);
    if (stored === null) {
      this.data = this.initial();
      await this.save();
      return this.data;
    }
    if (stored.v !== 1) throw new Error(`state file has unsupported version: ${this.path}`);
    this.data = stored;
    return stored;
  }

  get current(): T {
    if (this.data === null) throw new Error('state store not loaded');
    return this.data;
  }

  async save(): Promise<void> {
    const snapshot = this.current;
    this.writeChain = this.writeChain.catch(() => undefined).then(() => writeJsonFileAtomic(this.path, snapshot, 0o600));
    await this.writeChain;
  }

  /** Mutate and persist under the store's write chain. */
  async update(mutator: (data: T) => void | Promise<void>): Promise<T> {
    const data = await this.load();
    await mutator(data);
    await this.save();
    return data;
  }
}

interface ReplayState {
  v: 1;
  localSeq: number;
  seq: Record<string, number>;
  nonces: Record<string, number>;
  messageIds: Record<string, number>;
  approvals: Record<string, { requestId: string; expiresAt: number }>;
}

export interface ReplaySettings {
  retentionMs: number;
  clockWindowMs: number;
}

export class ReplayGuard {
  private readonly path: string;
  private readonly lockPath: string;
  private state: ReplayState;

  constructor(stateDir: string, private readonly settings: ReplaySettings) {
    this.path = join(stateDir, 'replay.json');
    this.lockPath = join(stateDir, 'replay.lock');
    this.state = {
      v: 1,
      localSeq: 0,
      seq: {},
      nonces: {},
      messageIds: {},
      approvals: {},
    };
  }

  async load(): Promise<void> {
    await this.mutate(() => undefined);
  }

  private initial(): ReplayState {
    return { v: 1, localSeq: 0, seq: {}, nonces: {}, messageIds: {}, approvals: {} };
  }

  /**
   * Read-modify-write under an exclusive cross-process lock, then atomically
   * replace the state file. This is the replay reservation: it happens before
   * the command handler runs, so a crash cannot make a nonce reusable.
   */
  private async mutate<T>(operation: (state: ReplayState) => T | Promise<T>): Promise<T> {
    return withFileLock(this.lockPath, async () => {
      const state = await readJsonFile<ReplayState>(this.path) ?? this.initial();
      if (state.v !== 1) throw new Error('replay state has unsupported version');
      const now = Date.now();
      for (const table of [state.nonces, state.messageIds] as Array<Record<string, number>>) {
        for (const [key, expiresAt] of Object.entries(table)) if (expiresAt <= now) delete table[key];
      }
      for (const [key, record] of Object.entries(state.approvals)) if (record.expiresAt <= now) delete state.approvals[key];
      const result = await operation(state);
      this.state = state;
      await writeJsonFileAtomic(this.path, state, 0o600);
      return result;
    });
  }

  async nextSeq(): Promise<number> {
    const state = await this.mutate((data) => {
      data.localSeq += 1;
      return data.localSeq;
    });
    return state;
  }

  nonceSeen(senderId: string, nonce: string): boolean {
    const key = `${senderId}\u0000${nonce}`;
    const expiresAt = this.state.nonces[key];
    return expiresAt !== undefined && expiresAt > Date.now();
  }

  seqHighWater(senderId: string): number {
    return this.state.seq[senderId] ?? 0;
  }

  assertSeqNew(senderId: string, seq: number): void {
    if (!Number.isSafeInteger(seq) || seq <= 0) throw new MobileError('BAD_REQUEST', 'invalid envelope seq');
    if (seq <= this.seqHighWater(senderId)) throw new MobileError('REPLAY', 'envelope seq reused');
  }

  assertNonceNew(senderId: string, nonce: string): void {
    if (typeof nonce !== 'string' || nonce.length === 0) throw new MobileError('BAD_REQUEST', 'invalid envelope nonce');
    if (this.nonceSeen(senderId, nonce)) throw new MobileError('REPLAY', 'envelope nonce already seen');
  }

  /** Record a successfully opened envelope. Idempotent for duplicate message IDs. */
  async recordEnvelope(senderId: string, envelope: { id: string; nonce: string; seq: number }): Promise<boolean> {
    return this.mutate((state) => {
      const now = Date.now();
      if ((state.messageIds[envelope.id] ?? 0) > now) return false;
      const nonceKey = `${senderId}\u0000${envelope.nonce}`;
      if ((state.nonces[nonceKey] ?? 0) > now) {
        throw new MobileError('REPLAY', 'envelope nonce already seen');
      }
      if (!Number.isSafeInteger(envelope.seq) || envelope.seq <= (state.seq[senderId] ?? 0)) {
        throw new MobileError('REPLAY', 'envelope seq reused');
      }
      state.seq[senderId] = envelope.seq;
      state.nonces[nonceKey] = now + this.settings.retentionMs;
      state.messageIds[envelope.id] = now + this.settings.retentionMs;
      return true;
    });
  }

  messageSeen(id: string): boolean {
    const expiresAt = this.state.messageIds[id];
    return expiresAt !== undefined && expiresAt > Date.now();
  }

  /**
   * One approval nonce per (grant, nonce). A retry of the same request is
   * idempotent; a different request reusing the nonce is a replay.
   */
  async checkApprovalNonce(grantId: string, nonce: string, requestId: string): Promise<'new' | 'same'> {
    return this.mutate((state) => {
      const key = `${grantId}\u0000${nonce}`;
      const now = Date.now();
      const existing = state.approvals[key];
      if (existing !== undefined && existing.expiresAt > now) {
        if (existing.requestId === requestId) return 'same';
        throw new MobileError('REPLAY', 'approval nonce reused for a different request');
      }
      state.approvals[key] = {
        requestId,
        expiresAt: now + Math.max(this.settings.retentionMs, 15 * 60_000),
      };
      return 'new';
    });
  }

  async resetForTests(): Promise<void> {
    await this.mutate((state) => {
      state.localSeq = 0;
      state.seq = {};
      state.nonces = {};
      state.messageIds = {};
      state.approvals = {};
    });
  }
}

export type AuditResult = 'ok' | 'denied' | 'error' | 'duplicate' | 'rate_limited' | 'busy';

export interface AuditEntry {
  at: number;
  kind: string;
  result: AuditResult;
  code?: string;
  requestId?: string;
  taskId?: string;
  clientRequestId?: string;
  grantId?: string;
  controllerId?: string;
  approvalId?: string;
}

/**
 * Append-only local audit. The shape is deliberately narrow: no intent, result,
 * token, name, device id, path or topology. IDs are opaque.
 */
export class AuditLog {
  private chain: Promise<void> = Promise.resolve();
  readonly path: string;

  constructor(stateDir: string) {
    this.path = join(stateDir, 'audit.jsonl');
  }

  async init(): Promise<void> {
    await ensurePrivateDir(dirname(this.path));
  }

  append(entry: Omit<AuditEntry, 'at'> & { at?: number }): Promise<void> {
    const record: AuditEntry = {
      at: entry.at ?? Date.now(),
      kind: entry.kind,
      result: entry.result,
      ...(entry.code !== undefined ? { code: entry.code } : {}),
      ...(entry.requestId !== undefined ? { requestId: entry.requestId } : {}),
      ...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}),
      ...(entry.clientRequestId !== undefined ? { clientRequestId: entry.clientRequestId } : {}),
      ...(entry.grantId !== undefined ? { grantId: entry.grantId } : {}),
      ...(entry.controllerId !== undefined ? { controllerId: entry.controllerId } : {}),
      ...(entry.approvalId !== undefined ? { approvalId: entry.approvalId } : {}),
    };
    this.chain = this.chain.catch(() => undefined).then(() => appendJsonLine(this.path, record, 0o600));
    return this.chain;
  }

  async read(): Promise<AuditEntry[]> {
    try {
      const text = await readFile(this.path, 'utf-8');
      return text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as AuditEntry);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
}
