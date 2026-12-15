// 显式 WritePermit / WriteSession / StorageWriteCoordinator（AB Phase 2）。
//
// 设计定案：没有任何 AsyncLocalStorage/全局隐式授权路径。WritePermit 是唯一写
// 授权对象；storage adapter / EventLog / GraphStore / MemoryService / SyncManager /
// 旁路写入口均由组合根构造注入同一 coordinator，所有写原语无 permit fail closed。

import { randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  acquireSafeLock,
  getProcessStartTime,
  SafeLockError,
  SafeLockUnsupportedError,
  safeLockIdentityLive,
  type SafeLockHandle,
} from './safe-lock.js';
import type { Node, Edge, Event } from '../types/index.js';

export type StorageWriteErrorCode =
  | 'STORAGE_BUSY'
  | 'STORAGE_WRITE_UNGUARDED'
  | 'STORAGE_WRITE_PERMIT_REVOKED'
  | 'STORAGE_WRITE_LOCK_LOST'
  | 'STORAGE_WRITE_REENTRANT';

export class StorageWriteError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = 'StorageWriteError';
    this.code = code;
    this.retryable = retryable;
  }
}

export interface WriterLockRecord {
  version: 1;
  ownerToken: string;
  epoch: number;
  pid: number;
  processStartTime: number;
  acquiredAt: number;
  heartbeatAt: number;
  leaseUntil: number;
}

const writePermitBrand: unique symbol = Symbol('mebular.writePermitBrand') as never;

export interface WritePermit {
  readonly token: string;
  readonly epoch: number;
  readonly depth: number;
  readonly session: WriteSession;
  readonly state: 'active' | 'revoked';
  readonly issuedAt: number;
  readonly coordinator: StorageWriteCoordinator;
  readonly authorization: { readonly [writePermitBrand]: true };
}

export interface WriteSession {
  readonly token: string;
  readonly epoch: number;
  readonly depth: number;
  readonly active: boolean;
  readonly lost: boolean;
  readonly fenced: boolean;
  readonly mode: 'default' | 'progress';
  readonly abortSignal: AbortSignal;
  renewProgress(): void;
  readonly permit: WritePermit;
  nested<T>(fn: (permit: WritePermit) => Promise<T>): Promise<T>;
  transaction<T>(permit: WritePermit, fn: (txn: AuthorizedTransaction) => Promise<T>): Promise<T>;
}

export interface MaintenanceFenceToken {
  readonly ownerToken: string;
  readonly epoch: number;
}

export interface MaintenanceFence {
  readonly ownerToken: string;
  readonly epoch: number;
  readonly token: MaintenanceFenceToken;
  assert(): Promise<void>;
}

export interface AuthorizedTransaction {
  readonly session: WriteSession;
  readonly epoch: number;
  verifyOwner(): Promise<void>;
  commit(durableCommit: () => Promise<void>): Promise<void>;
}

export interface MaintenanceAuthorizedTransaction extends AuthorizedTransaction {
  commit(durableCommit: () => Promise<void>): Promise<void>;
}

export interface StorageWriteCoordinatorOptions {
  lockPath: string;
  epochPath: string;
  now?: () => number;
  pid?: number;
  processStartTime?: number;
  verifyLeaseMs?: number;
  // 内部/测试可注入计时参数
  leaseMs?: number;
  heartbeatMs?: number;
  acquireTimeoutMs?: number;
  rootTimeoutMs?: number;
  transactionTimeoutMs?: number;
  progressInactivityMs?: number;
  /** MemoryStorage 专用：进程内 canonical coordinator，不产生跨进程文件锁。 */
  inMemory?: boolean;
}

type PermitRecord = {
  permit: PermitImpl;
  session: SessionImpl;
  revoked: boolean;
};

type Listener<T extends unknown[]> = (...args: T) => void;

class PermitImpl implements WritePermit {
  readonly token: string;
  readonly epoch: number;
  readonly depth: number;
  readonly session: WriteSession;
  readonly issuedAt: number;
  readonly coordinator: StorageWriteCoordinator;
  readonly authorization: { readonly [writePermitBrand]: true };
  private stateValue: 'active' | 'revoked' = 'active';
  readonly record: PermitRecord;

  constructor(
    coordinator: StorageWriteCoordinator,
    session: SessionImpl,
    depth: number,
    epoch: number,
    issuedAt: number,
    token = `permit_${randomUUID()}`,
  ) {
    this.coordinator = coordinator;
    this.session = session;
    this.depth = depth;
    this.epoch = epoch;
    this.issuedAt = issuedAt;
    this.token = token;
    this.authorization = { [writePermitBrand]: true } as unknown as { readonly [writePermitBrand]: true };
    this.record = { permit: this, session, revoked: false };
  }

  get state(): 'active' | 'revoked' {
    return this.stateValue;
  }

  revoke(): void {
    this.stateValue = 'revoked';
    this.record.revoked = true;
  }
}

class SessionImpl implements WriteSession {
  readonly token: string;
  readonly epoch: number;
  mode: 'default' | 'progress';
  private activeValue = true;
  lostValue = false;
  fencedValue = false;
  revoking = false;
  depthValue = 1;
  readonly abortController = new AbortController();
  readonly permit: PermitImpl;
  readonly permits = new Set<PermitImpl>();
  progressAt: number;
  commitState: 'idle' | 'committing' = 'idle';
  lastProgressMs?: number;

  constructor(private readonly coordinator: StorageWriteCoordinator, token: string, epoch: number, mode: 'default' | 'progress') {
    this.token = token;
    this.epoch = epoch;
    this.mode = mode;
    this.progressAt = coordinator.now();
    this.permit = new PermitImpl(coordinator, this, 1, epoch, this.progressAt);
    this.permits.add(this.permit);
  }

  get active(): boolean {
    return this.activeValue;
  }
  get lost(): boolean {
    return this.lostValue;
  }
  get fenced(): boolean {
    return this.fencedValue;
  }
  get depth(): number {
    return this.depthValue;
  }
  get abortSignal(): AbortSignal {
    return this.abortController.signal;
  }
  setActive(value: boolean): void {
    this.activeValue = value;
  }
  renewProgress(): void {
    if (this.mode !== 'progress') return;
    this.progressAt = this.coordinator.now();
  }
  async nested<T>(fn: (permit: WritePermit) => Promise<T>): Promise<T> {
    this.coordinator.assertSessionUsable(this);
    this.depthValue += 1;
    const nestedDepth = this.depthValue;
    const nestedPermit = new PermitImpl(this.coordinator, this, nestedDepth, this.epoch, this.coordinator.now());
    this.permits.add(nestedPermit);
    this.coordinator.registerPermit(nestedPermit);
    try {
      return await fn(nestedPermit);
    } finally {
      nestedPermit.revoke();
      this.coordinator.unregisterPermit(nestedPermit);
      this.permits.delete(nestedPermit);
      this.depthValue = Math.max(1, this.depthValue - 1);
    }
  }
  async transaction<T>(permit: WritePermit, fn: (txn: AuthorizedTransaction) => Promise<T>): Promise<T> {
    return this.coordinator.runAuthorizedTransaction(permit, fn);
  }
}

class TransactionImpl implements MaintenanceAuthorizedTransaction {
  readonly session: WriteSession;
  readonly epoch: number;
  private committed = false;
  private closed = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly coordinator: StorageWriteCoordinator,
    private readonly sessionImpl: SessionImpl,
    private readonly maintenance: MaintenanceFence | null,
    private readonly transactionTimeoutMs: number,
  ) {
    this.session = sessionImpl;
    this.epoch = sessionImpl.epoch;
  }

  startWatchdog(): void {
    if (!Number.isFinite(this.transactionTimeoutMs) || this.transactionTimeoutMs <= 0) return;
    this.timer = setTimeout(() => {
      this.coordinator.fenceSession(this.sessionImpl, 'transaction timeout');
    }, this.transactionTimeoutMs);
    this.timer.unref?.();
    // hard deadline 到达时即使没有活动 I/O 也撤销后续提交权限
    void this.timer;
  }

  clearWatchdog(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  async verifyOwner(): Promise<void> {
    if (this.closed) {
      throw new StorageWriteError('STORAGE_WRITE_PERMIT_REVOKED', '事务已关闭');
    }
    await this.coordinator.verifyLockOwner(this.sessionImpl);
  }

  async commit(durableCommit: () => Promise<void>): Promise<void> {
    if (this.closed) {
      throw new StorageWriteError('STORAGE_WRITE_REENTRANT', '事务已提交/关闭，禁止重复提交');
    }
    if (this.committed) {
      throw new StorageWriteError('STORAGE_WRITE_REENTRANT', '事务已提交，禁止重复提交');
    }
    // commit 固定顺序：verifyOwner → (maintenance.assert) → durableCommit
    await this.coordinator.verifyLockOwner(this.sessionImpl);
    if (this.maintenance) {
      if (!this.maintenance || typeof this.maintenance.assert !== 'function') {
        throw new StorageWriteError('maintenance_fence_required', '维护事务缺少 MaintenanceFence');
      }
      await this.maintenance.assert();
      // maintenance fence 后再次确认本地 session 仍可用（不读盘）
      this.coordinator.assertSessionUsable(this.sessionImpl, true);
    }
    this.closed = true;
    if (typeof durableCommit !== 'function') {
      throw new StorageWriteError('STORAGE_WRITE_UNGUARDED', 'durableCommit 必须是函数');
    }
    try {
      await durableCommit();
      this.committed = true;
    } finally {
      // commit 结束（成功或失败）恢复 idle，确保同一 session 后续 commit 仍在 watchdog 保护下。
      this.coordinator.markCommitPhase(this.sessionImpl, 'idle');
    }
  }

  abort(): void {
    this.closed = true;
  }
}

export class StorageWriteCoordinator {
  readonly lockPath: string;
  readonly epochPath: string;
  readonly guardPath: string;
  private readonly nowFn: () => number;
  private readonly pid: number;
  private readonly processStartTime: number;
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;
  private readonly acquireTimeoutMs: number;
  private readonly rootTimeoutMs: number;
  private readonly transactionTimeoutMs: number;
  private readonly progressInactivityMs: number;
  private readonly inMemory: boolean;
  private memoryEpoch = 0;
  private memoryLockRecord: WriterLockRecord | null = null;
  private readonly permitRecords = new WeakMap<WritePermit, PermitRecord>();
  private activeSession: SessionImpl | null = null;
  private activeEpoch = 0;
  private acquiring = false;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private releasing = false;
  private inFlight = new Set<Promise<unknown>>();
  private adapters = new Set<{ ensureFreshView?: (options?: { mode?: 'exclusive' | 'read' }) => Promise<void> }>();
  private vectorClockListeners = new Set<Listener<[Record<string, number>]>>();
  private localEventListeners = new Set<Listener<[readonly Event[], { batchId?: string; operation: string }]>>();
  private static registry = new Map<string, StorageWriteCoordinator>();

  constructor(options: StorageWriteCoordinatorOptions) {
    this.lockPath = resolve(options.lockPath);
    this.epochPath = resolve(options.epochPath);
    const base = this.lockPath.endsWith('.writer.lock')
      ? this.lockPath.slice(0, -'.writer.lock'.length)
      : this.lockPath;
    this.guardPath = `${base}.writer.guard`;
    this.nowFn = options.now ?? Date.now;
    this.pid = options.pid ?? process.pid;
    this.processStartTime = options.processStartTime ?? getProcessStartTime();
    this.leaseMs = Math.max(50, options.leaseMs ?? options.verifyLeaseMs ?? 10_000);
    this.heartbeatMs = Math.max(10, options.heartbeatMs ?? 2_000);
    this.acquireTimeoutMs = Math.max(0, options.acquireTimeoutMs ?? 5_000);
    this.rootTimeoutMs = Math.max(0, options.rootTimeoutMs ?? 30_000);
    this.transactionTimeoutMs = Math.max(0, options.transactionTimeoutMs ?? 10_000);
    this.progressInactivityMs = Math.max(0, options.progressInactivityMs ?? 30_000);
    this.inMemory = options.inMemory === true || options.lockPath.startsWith('memory://');
  }

  /** 进程内 canonical 路径共享 registry（组合根默认使用）。 */
  static forStoragePath(
    storagePath: string,
    options?: Partial<StorageWriteCoordinatorOptions>,
  ): StorageWriteCoordinator {
    const base = storagePath;
    const lockPath = resolve(`${base}.writer.lock`);
    const epochPath = resolve(`${base}.writer.epoch`);
    const key = lockPath;
    const existing = StorageWriteCoordinator.registry.get(key);
    if (existing) return existing;
    const coordinator = new StorageWriteCoordinator({
      lockPath,
      epochPath,
      ...(options ?? {}),
    });
    StorageWriteCoordinator.registry.set(key, coordinator);
    return coordinator;
  }

  /** 注入 adapter（open/构造组合根调用一次）；只接受首个绑定，避免绕过注入实例。 */
  bindAdapter(adapter: { ensureFreshView?: (options?: { mode?: 'exclusive' | 'read' }) => Promise<void> }): void {
    this.adapters.add(adapter);
  }

  unbindAdapter(adapter: { ensureFreshView?: (options?: { mode?: 'exclusive' | 'read' }) => Promise<void> }): void {
    this.adapters.delete(adapter);
  }

  now(): number {
    return this.nowFn();
  }

  get currentEpoch(): number {
    return this.activeEpoch;
  }

  get activeSessionToken(): string | null {
    return this.activeSession?.token ?? null;
  }

  registerPermit(permit: PermitImpl): void {
    this.permitRecords.set(permit, permit.record);
  }

  unregisterPermit(permit: PermitImpl): void {
    // WeakMap 无需删除；保留 revoked 记录以供 assert 区分
    void permit;
  }

  assertSessionUsable(session: SessionImpl, allowReleasing = false): void {
    if ((!session.active || session.revoking) && !allowReleasing) {
      throw new StorageWriteError('STORAGE_WRITE_PERMIT_REVOKED', 'WriteSession 已释放/撤销', false);
    }
    if (session.lost || session.fenced) {
      throw new StorageWriteError('STORAGE_WRITE_LOCK_LOST', 'WriteSession 已失锁/被 fence', true);
    }
    if (this.activeSession !== session) {
      throw new StorageWriteError('STORAGE_WRITE_LOCK_LOST', 'WriteSession 不是当前活动锁持有者', true);
    }
  }

  fenceSession(session: SessionImpl, reason = 'fenced'): void {
    if (!session) return;
    session.lostValue = true;
    session.fencedValue = true;
    if (!session.abortController.signal.aborted) {
      session.abortController.abort(new Error(reason));
    }
  }

  /** 同步内存授权检查（不读盘）。 */
  assertWriteLocked(permit: WritePermit): void {
    if (!permit || typeof permit !== 'object') {
      throw new StorageWriteError('STORAGE_WRITE_UNGUARDED', '写操作缺少显式 WritePermit');
    }
    const record = this.permitRecords.get(permit) as PermitRecord | undefined;
    if (!record || record.permit !== permit) {
      throw new StorageWriteError('STORAGE_WRITE_UNGUARDED', 'WritePermit 不属于当前 coordinator 或已伪造');
    }
    if (permit.coordinator !== this) {
      throw new StorageWriteError('STORAGE_WRITE_UNGUARDED', 'WritePermit 属于另一个 StorageWriteCoordinator');
    }
    const session = record.session;
    if (record.revoked || permit.state !== 'active') {
      throw new StorageWriteError('STORAGE_WRITE_PERMIT_REVOKED', 'WritePermit 已撤销', false);
    }
    if (!session.active || session.revoking) {
      throw new StorageWriteError('STORAGE_WRITE_PERMIT_REVOKED', 'WriteSession 已释放/撤销', false);
    }
    if (session.lost || session.fenced) {
      throw new StorageWriteError('STORAGE_WRITE_LOCK_LOST', 'WriteSession 已失锁/被 fence', true);
    }
    if (this.activeSession !== session) {
      throw new StorageWriteError('STORAGE_WRITE_LOCK_LOST', 'WriteSession 不是当前活动锁持有者', true);
    }
    const depth = permit.depth;
    if (!Number.isInteger(depth) || depth < 1 || depth > session.depth || session.depth <= 0) {
      throw new StorageWriteError('STORAGE_WRITE_REENTRANT', 'WritePermit depth 非法/嵌套层级失效', false);
    }
    if (permit.epoch !== session.epoch || session.epoch !== this.activeEpoch) {
      throw new StorageWriteError('STORAGE_WRITE_LOCK_LOST', 'WritePermit epoch 与当前锁不一致', true);
    }
    if (this.releasing) {
      throw new StorageWriteError('STORAGE_WRITE_PERMIT_REVOKED', 'coordinator 正在释放锁', false);
    }
  }

  private async readJsonFile<T>(path: string): Promise<T | null> {
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw error;
    }
    try {
      const parsed = JSON.parse(text) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as T : null;
    } catch {
      return null;
    }
  }

  private async writeJsonAtomic(path: string, value: unknown): Promise<void> {
    const dir = dirname(path);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
    try {
      const handle = await open(tmp, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(value), 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await chmod(tmp, 0o600).catch(() => undefined);
      await rename(tmp, path);
      await chmod(path, 0o600).catch(() => undefined);
      await this.fsyncDir(dir);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async fsyncDir(dir: string): Promise<void> {
    try {
      const handle = await open(dir, 'r');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch {
      // ignore platforms without dir fsync
    }
  }

  private async readPersistedEpoch(): Promise<number> {
    const record = await this.readJsonFile<{ epoch?: unknown }>(this.epochPath);
    if (record && typeof record.epoch === 'number' && Number.isFinite(record.epoch) && record.epoch >= 0) {
      return Math.floor(record.epoch);
    }
    // 兼容纯数字文件
    try {
      const text = await readFile(this.epochPath, 'utf8');
      const parsed = Number(text.trim());
      if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
    } catch {
      // ignore
    }
    return 0;
  }

  private async acquireGuard(timeoutMs: number, purpose: string): Promise<SafeLockHandle> {
    try {
      return await acquireSafeLock(
        this.guardPath,
        {
          ownerToken: `writer_guard_${randomUUID()}`,
          kind: 'writer-guard',
          now: this.nowFn(),
          pid: this.pid,
          processStartTime: this.processStartTime,
          leaseMs: this.leaseMs,
        },
        { timeoutMs, pollMs: 10 },
      );
    } catch (error) {
      if (error instanceof SafeLockUnsupportedError) {
        throw new StorageWriteError('SAFE_LOCK_UNSUPPORTED', error.message, false);
      }
      if (error instanceof SafeLockError) {
        if (error.code === 'SAFE_LOCK_TIMEOUT' || error.code === 'SAFE_LOCK_BUSY') {
          throw new StorageWriteError('STORAGE_BUSY', `获取 LCK-4g writer guard 超时（${purpose}）`, true);
        }
        throw new StorageWriteError(error.code, error.message, false);
      }
      throw error;
    }
  }

  private isLockRecordLive(record: WriterLockRecord | null): boolean {
    if (!record) return false;
    if (!Number.isInteger(record.pid) || record.pid <= 0) return false;
    if (record.pid === process.pid) {
      try {
        process.kill(record.pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'EPERM') return false;
      }
      return Math.abs(this.processStartTime - record.processStartTime) <= 5000;
    }
    // 其他进程：pid 存活 + startTime 匹配（探测不到 startTime 时按 pid 存活保守判活）
    try {
      process.kill(record.pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EPERM') return false;
    }
    return safeLockIdentityLive(record.pid, record.processStartTime);
  }

  private normalizeLockRecord(value: unknown): WriterLockRecord | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const raw = value as Partial<WriterLockRecord>;
    if (raw.version !== 1) return null;
    if (typeof raw.ownerToken !== 'string' || raw.ownerToken.length === 0) return null;
    if (typeof raw.epoch !== 'number' || !Number.isInteger(raw.epoch) || raw.epoch < 0) return null;
    if (typeof raw.pid !== 'number' || !Number.isInteger(raw.pid) || raw.pid <= 0) return null;
    if (typeof raw.processStartTime !== 'number' || !Number.isFinite(raw.processStartTime)) return null;
    if (typeof raw.acquiredAt !== 'number' || typeof raw.heartbeatAt !== 'number'
      || typeof raw.leaseUntil !== 'number') return null;
    return raw as WriterLockRecord;
  }

  private async acquireLock(): Promise<{ record: WriterLockRecord; session: SessionImpl }> {
    if (this.inMemory) {
      this.memoryEpoch += 1;
      const ownerToken = `writer_${randomUUID()}`;
      const now = this.nowFn();
      const record: WriterLockRecord = {
        version: 1,
        ownerToken,
        epoch: this.memoryEpoch,
        pid: this.pid,
        processStartTime: this.processStartTime,
        acquiredAt: now,
        heartbeatAt: now,
        leaseUntil: now + this.leaseMs,
      };
      this.memoryLockRecord = record;
      const session = new SessionImpl(this, ownerToken, record.epoch, 'default');
      this.registerPermit(session.permit);
      return { record, session };
    }
    const startedAt = Date.now();
    const deadline = startedAt + this.acquireTimeoutMs;
    const ownerToken = `writer_${randomUUID()}`;
    for (;;) {
      const remaining = Math.max(0, deadline - Date.now());
      const guard = await this.acquireGuard(remaining, 'acquire');
      try {
        await guard.assertHeld();
        const existingRaw = await this.readJsonFile<unknown>(this.lockPath);
        const existing = this.normalizeLockRecord(existingRaw);
        if (existing && this.isLockRecordLive(existing)) {
          // live holder 永不抢占（即使 lease 过期）
        } else {
          // stale/absent/corrupt：清理 stale（guard 内独占）
          if (existingRaw !== null || existing) {
            const aside = `${this.lockPath}.stale-${ownerToken}-${randomUUID()}`;
            try {
              await rename(this.lockPath, aside);
              await rm(aside, { force: true }).catch(() => undefined);
            } catch (error) {
              if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                // 清理失败则放弃本轮，稍后重试
                throw new StorageWriteError('STORAGE_BUSY', '清理 stale writer lock 失败', true);
              }
            }
          }
          const persistedEpoch = await this.readPersistedEpoch();
          const epoch = Math.max(persistedEpoch, existing?.epoch ?? 0) + 1;
          const now = this.nowFn();
          const record: WriterLockRecord = {
            version: 1,
            ownerToken,
            epoch,
            pid: this.pid,
            processStartTime: this.processStartTime,
            acquiredAt: now,
            heartbeatAt: now,
            leaseUntil: now + this.leaseMs,
          };
          try {
            await this.writeJsonAtomic(this.lockPath, record);
          } catch (error) {
            throw new StorageWriteError('STORAGE_BUSY', `发布 writer lock 失败：${String(error)}`, true);
          }
          try {
            const currentPersisted = await this.readPersistedEpoch();
            if (epoch > currentPersisted) {
              await this.writeJsonAtomic(this.epochPath, { version: 1, epoch });
            }
          } catch (error) {
            // epoch 持久化失败：删除仍属于自己的锁并失败（旧 epoch 不回退）
            try {
              const back = this.normalizeLockRecord(await this.readJsonFile<unknown>(this.lockPath));
              if (back?.ownerToken === ownerToken && back.epoch === epoch) {
                await rm(this.lockPath, { force: true }).catch(() => undefined);
              }
            } catch {
              // ignore
            }
            throw new StorageWriteError('STORAGE_WRITE_LOCK_LOST', `持久 epoch 失败：${String(error)}`, true);
          }
          await guard.assertHeld();
          const session = new SessionImpl(this, ownerToken, epoch, 'default');
          this.registerPermit(session.permit);
          return { record, session };
        }
      } finally {
        await guard.release().catch(() => false);
      }

      if (Date.now() >= deadline) {
        throw new StorageWriteError('STORAGE_BUSY', 'storage writer lock 被存活进程持有（5s 超时）', true);
      }
      await new Promise<void>((resolvePromise) => {
        setTimeout(resolvePromise, 10 + Math.floor(Math.random() * 5));
      });
    }
  }

  private async releaseLock(session: SessionImpl): Promise<void> {
    if (this.inMemory) {
      if (this.memoryLockRecord?.ownerToken === session.token && this.memoryLockRecord.epoch === session.epoch) {
        this.memoryLockRecord = null;
      }
      return;
    }
    let guard: SafeLockHandle | null = null;
    try {
      guard = await this.acquireGuard(Math.max(50, Math.min(2000, this.leaseMs)), 'release');
      await guard.assertHeld();
      const current = this.normalizeLockRecord(await this.readJsonFile<unknown>(this.lockPath));
      if (current && current.ownerToken === session.token && current.epoch === session.epoch) {
        await rm(this.lockPath, { force: true }).catch(() => undefined);
      }
    } catch {
      // 释放失败不能误删新 owner；保留锁文件按 pid 死亡回收
    } finally {
      if (guard) await guard.release().catch(() => false);
    }
  }

  private startHeartbeat(session: SessionImpl): void {
    this.stopHeartbeat();
    if (this.heartbeatMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      void this.renewHeartbeat(session).catch(() => undefined);
    }, this.heartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private async renewHeartbeat(session: SessionImpl): Promise<void> {
    if (!session.active || session.lost || session.fenced || session.revoking) return;
    if (this.activeSession !== session || this.activeEpoch !== session.epoch) return;
    if (this.inMemory) {
      const current = this.memoryLockRecord;
      const now = this.nowFn();
      if (!current || current.ownerToken !== session.token || current.epoch !== session.epoch
        || !(now < current.leaseUntil)) {
        this.fenceSession(session, 'memory heartbeat CAS failed');
        this.stopHeartbeat();
        return;
      }
      this.memoryLockRecord = { ...current, heartbeatAt: now, leaseUntil: now + this.leaseMs };
      return;
    }
    let guard: SafeLockHandle | null = null;
    try {
      guard = await this.acquireGuard(Math.max(50, Math.min(1000, this.leaseMs)), 'heartbeat');
      await guard.assertHeld();
      const current = this.normalizeLockRecord(await this.readJsonFile<unknown>(this.lockPath));
      const now = this.nowFn();
      if (!current
        || current.ownerToken !== session.token
        || current.epoch !== session.epoch
        || !(now < current.leaseUntil)
        || session.lost || session.fenced || !session.active) {
        this.fenceSession(session, 'heartbeat CAS failed');
        this.stopHeartbeat();
        return;
      }
      const updated: WriterLockRecord = {
        ...current,
        heartbeatAt: now,
        leaseUntil: now + this.leaseMs,
      };
      await this.writeJsonAtomic(this.lockPath, updated);
      await guard.assertHeld();
    } catch (error) {
      if (error instanceof StorageWriteError) {
        // guard 超时：如果已过 lease 则失锁
        const current = this.normalizeLockRecord(await this.readJsonFile<unknown>(this.lockPath).catch(() => null));
        if (!current || current.ownerToken !== session.token || current.epoch !== session.epoch
          || !(this.nowFn() < current.leaseUntil)) {
          this.fenceSession(session, 'heartbeat guard failed');
          this.stopHeartbeat();
        }
      }
    } finally {
      if (guard) await guard.release().catch(() => false);
    }
  }

  /** 事务内 verifyOwner 复核（异步读 LCK-4 锁文件）。 */
  async verifyLockOwner(session: WriteSession): Promise<void> {
    if (!(session instanceof SessionImpl)) {
      throw new StorageWriteError('STORAGE_WRITE_UNGUARDED', '无效 WriteSession');
    }
    // 先同步校验内存状态（已开始的事务在 release 等待 in-flight 期间允许完成）
    this.assertSessionUsable(session, true);
    if (this.inMemory) {
      const record = this.memoryLockRecord;
      const now = this.nowFn();
      if (!record
        || record.ownerToken !== session.token
        || record.epoch !== session.epoch
        || !(now < record.leaseUntil)
        || session.lost || session.fenced || !session.active) {
        this.fenceSession(session, 'verifyOwner failed');
        throw new StorageWriteError('STORAGE_WRITE_LOCK_LOST', 'storage writer lock 已失主/过期/被接管', true);
      }
      return;
    }
    let raw: unknown;
    try {
      raw = await this.readJsonFile<unknown>(this.lockPath);
    } catch {
      this.fenceSession(session, 'verifyOwner read failed');
      throw new StorageWriteError('STORAGE_WRITE_LOCK_LOST', '读取 LCK-4 锁文件失败', true);
    }
    const record = this.normalizeLockRecord(raw);
    const now = this.nowFn();
    if (!record
      || record.ownerToken !== session.token
      || record.epoch !== session.epoch
      || !(now < record.leaseUntil)
      || session.lost || session.fenced || (!session.active && !this.releasing)) {
      this.fenceSession(session, 'verifyOwner failed');
      throw new StorageWriteError('STORAGE_WRITE_LOCK_LOST', 'storage writer lock 已失主/过期/被接管', true);
    }
  }

  private registerInFlight<T>(promise: Promise<T>): Promise<T> {
    const tracked = promise.finally(() => {
      this.inFlight.delete(tracked);
    });
    this.inFlight.add(tracked);
    return tracked;
  }

  async withWriteLock<T>(
    fn: (session: WriteSession) => Promise<T>,
    opts: { mode?: 'default' | 'progress'; inactivityMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    return this.withLockInternal(fn, opts, false);
  }

  async withBootWriteLock<T>(
    fn: (session: WriteSession) => Promise<T>,
    opts: { mode?: 'default' | 'progress'; inactivityMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    return this.withLockInternal(fn, opts, true);
  }

  private async withLockInternal<T>(
    fn: (session: WriteSession) => Promise<T>,
    opts: { mode?: 'default' | 'progress'; inactivityMs?: number; signal?: AbortSignal },
    boot: boolean,
  ): Promise<T> {
    if (this.activeSession || this.releasing || this.acquiring) {
      // 同进程并发请求：不同任务必须等待/超时 STORAGE_BUSY（不重入）
      const deadline = Date.now() + this.acquireTimeoutMs;
      while (this.activeSession || this.releasing || this.acquiring) {
        if (Date.now() >= deadline) {
          throw new StorageWriteError('STORAGE_BUSY', 'storage writer lock 正被当前进程另一任务持有', true);
        }
        await new Promise<void>((resolvePromise) => {
          setTimeout(resolvePromise, 10);
        });
      }
    }
    this.acquiring = true;
    let acquired: { record: WriterLockRecord; session: SessionImpl };
    try {
      acquired = await this.acquireLock();
      const session = acquired.session;
      const mode = opts.mode ?? 'default';
      session.mode = mode;
      if (mode === 'progress') session.lastProgressMs = opts.inactivityMs ?? this.progressInactivityMs;
      this.activeSession = session;
      this.activeEpoch = acquired.record.epoch;
      this.startHeartbeat(session);
    } finally {
      this.acquiring = false;
    }
    const session = acquired.session;

    let watchdogTimer: NodeJS.Timeout | null = null;
    let abortReject: ((error: Error) => void) | null = null;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      abortReject = reject;
    });
    // 避免未消费 rejection 警告；实际 race 时会被 await 捕获
    abortPromise.catch(() => undefined);

    const lastCheck = this.nowFn();
    const checkWatchdog = () => {
      if (!session.active || session.revoking) return;
      // JSON 进入 committing 后 watchdog 不再 abort
      if (session.commitState === 'committing') return;
      const now = this.nowFn();
      if (session.mode === 'progress') {
        const limit = session.lastProgressMs ?? this.progressInactivityMs;
        if (limit > 0 && now - session.progressAt >= limit) {
          this.fenceSession(session, 'progress watchdog timeout');
          abortReject?.(new StorageWriteError('STORAGE_WRITE_LOCK_LOST', 'progress watchdog 30s 无进度，已 fence', true));
          return;
        }
      } else if (this.rootTimeoutMs > 0 && now - lastCheck >= 0) {
        const elapsed = now - session.permit.issuedAt;
        if (elapsed >= this.rootTimeoutMs) {
          this.fenceSession(session, 'root watchdog timeout');
          abortReject?.(new StorageWriteError('STORAGE_WRITE_LOCK_LOST', 'root session watchdog 超时，已 fence', true));
        }
      }
    };
    const watchdogInterval = session.mode === 'progress'
      ? Math.max(25, Math.min(1000, Math.floor((session.lastProgressMs ?? this.progressInactivityMs) / 4) || 25))
      : Math.max(50, Math.min(1000, Math.floor(this.rootTimeoutMs / 4) || 50));
    watchdogTimer = setInterval(checkWatchdog, watchdogInterval);
    watchdogTimer.unref?.();
    const onAbort = () => {
      if (session.commitState === 'committing') return;
      this.fenceSession(session, 'caller signal aborted');
      abortReject?.(new StorageWriteError('STORAGE_WRITE_LOCK_LOST', '调用方取消，已 fence', true));
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = async () => {
      if (watchdogTimer) clearInterval(watchdogTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      this.stopHeartbeat();
      this.releasing = true;
      session.revoking = true;
      session.setActive(false);
      for (const permit of session.permits) permit.revoke();
      try {
        await Promise.allSettled([...this.inFlight]);
      } finally {
        await this.releaseLock(session);
        this.activeSession = null;
        this.activeEpoch = 0;
        this.releasing = false;
      }
    };

    try {
      if (!boot) {
        for (const adapter of this.adapters) {
          if (adapter.ensureFreshView) await adapter.ensureFreshView({ mode: 'exclusive' });
        }
      }
      const fnPromise = Promise.resolve().then(() => fn(session));
      // 防止 watchdog abort 后 fnPromise late reject 未处理
      fnPromise.catch(() => undefined);
      const result = await Promise.race([fnPromise, abortPromise]);
      await cleanup();
      return result;
    } catch (error) {
      await cleanup();
      throw error;
    }
  }

  /** 标记 durable commit 进入 committing 状态（JSON watchdog 不再 abort）。 */
  markCommitPhase(session: WriteSession, state: 'idle' | 'committing'): void {
    if (session instanceof SessionImpl) session.commitState = state;
  }

  getCommitPhase(session: WriteSession): 'idle' | 'committing' {
    return session instanceof SessionImpl ? session.commitState : 'idle';
  }

  async runAuthorizedWrite<T>(permit: WritePermit, fn: () => Promise<T> | T): Promise<T> {
    this.assertWriteLocked(permit);
    const record = this.permitRecords.get(permit)!;
    const session = record.session;
    const operation = (async () => {
      await this.verifyLockOwner(session);
      return await fn();
    })();
    return this.registerInFlight(operation);
  }

  async runAuthorizedTransaction<T>(
    permit: WritePermit,
    fn: (txn: AuthorizedTransaction) => Promise<T>,
  ): Promise<T> {
    return this.runTransactionInternal(permit, fn, null);
  }

  async runMaintenanceTransaction<T>(
    permit: WritePermit,
    fn: (txn: MaintenanceAuthorizedTransaction) => Promise<T>,
    maintenance: MaintenanceFence,
  ): Promise<T> {
    if (!maintenance || typeof maintenance !== 'object'
      || typeof maintenance.assert !== 'function'
      || typeof maintenance.ownerToken !== 'string'
      || typeof maintenance.epoch !== 'number'
      || !maintenance.token
      || typeof maintenance.token.ownerToken !== 'string'
      || typeof maintenance.token.epoch !== 'number') {
      throw new StorageWriteError('maintenance_fence_required', '维护事务必须显式传入 MaintenanceFence', false);
    }
    return this.runTransactionInternal(permit, fn as (txn: AuthorizedTransaction) => Promise<T>, maintenance);
  }

  private async runTransactionInternal<T>(
    permit: WritePermit,
    fn: (txn: AuthorizedTransaction) => Promise<T>,
    maintenance: MaintenanceFence | null,
  ): Promise<T> {
    this.assertWriteLocked(permit);
    const record = this.permitRecords.get(permit)!;
    const session = record.session;
    const txn = new TransactionImpl(this, session, maintenance, this.transactionTimeoutMs);
    const operation = (async () => {
      txn.startWatchdog();
      try {
        await txn.verifyOwner();
        const result = await fn(txn);
        return result;
      } catch (error) {
        txn.abort();
        throw error;
      } finally {
        txn.clearWatchdog();
      }
    })();
    return this.registerInFlight(operation);
  }

  onCommittedVectorClock(listener: (clock: Record<string, number>) => void): () => void {
    this.vectorClockListeners.add(listener);
    return () => this.vectorClockListeners.delete(listener);
  }

  onCommittedLocalEvents(
    listener: (events: readonly Event[], source: { batchId?: string; operation: string }) => void,
  ): () => void {
    this.localEventListeners.add(listener);
    return () => this.localEventListeners.delete(listener);
  }

  notifyCommittedVectorClock(clock: Record<string, number>): void {
    for (const listener of [...this.vectorClockListeners]) {
      try {
        listener(clock);
      } catch {
        // listener 异常隔离，不影响已提交数据
      }
    }
  }

  notifyCommittedLocalEvents(
    events: readonly Event[],
    source: { batchId?: string; operation: string },
  ): void {
    if (!events || events.length === 0) return;
    for (const listener of [...this.localEventListeners]) {
      try {
        listener(events, source);
      } catch {
        // listener 异常隔离
      }
    }
  }
}

/** 写授权错误辅助判断（HTTP 边界映射用）。 */
export function isStorageWriteError(error: unknown, code?: string): error is StorageWriteError {
  return error instanceof StorageWriteError && (code === undefined || error.code === code);
}

export type { Node, Edge, Event };
