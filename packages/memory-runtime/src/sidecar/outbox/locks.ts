// Outbox 跨进程锁（mutation/lineage/reclaim guard）与进程身份判定。
import { execFileSync } from 'node:child_process';
import { chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { link, open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ensurePrivateDir, readJsonFile, writeJsonAtomic } from '../atomic-json.js';
import { type OutboxHost, type OutboxTransientLockRecord } from './host.js';
import { OUTBOX_LINEAGE_LOCKS_DIR, OUTBOX_ROTATION_LOCK_LEASE_MS, OUTBOX_ROTATION_RECLAIM_LEASE_MS, type OutboxReaderHeartbeat, type OutboxRotationArm, type OutboxRotationLockRecord, type OutboxRotationReclaimGuard } from '../outbox-rotation.js';
import { SafeLockError, type SafeLockHandle, acquireSafeLock, fsyncParentDirectory, publishLinkNoClobber, readSafeLock } from '../safe-lock.js';
import { LINEAGE_LOCK_WAIT_MS } from './paths.js';
import { LocalLayerError } from './types.js';
import { beginOutboxDurableActivity, bumpOutboxStateVersion, endOutboxDurableActivity, invalidateOutboxIndex, observeOutboxIndexPrePublish } from './state-index.js';

/** 进程启动时间近似值：用于识别 PID 复用，不依赖平台命令。 */
export const PROCESS_START_TIME = Math.floor(Date.now() - process.uptime() * 1000);

// Same-process callers reclaiming different stale locks share the single safe-lock
// reclaim guard path; serialize stale reclaim within this process to avoid guard
// contention stalls (cross-process races still fenced by the guard identity checks).
const activeWriterRegistrations = new Map<string, { markerId: string; track: boolean }>();
type TransientFastLockRegistration =
  | { mode: 'sync' }
  | { mode: 'shared'; dev: bigint; ino: bigint };
const transientFastLocks = new Map<string, TransientFastLockRegistration>();

interface PendingDurableRelease {
  host: OutboxHost;
  path: string;
  key: string;
  owner: string;
  markerId: string;
  track: boolean;
  afterUnlink?: () => void | Promise<void>;
  timer: NodeJS.Timeout | null;
  inFlight: boolean;
  attempts: number;
  released: boolean;
}

// Durable releases whose completion state-version bump failed: the lock file is
// retained (blocking other writers) until a later retry can persist the
// completion bump and then unlink it. Timers are unref'd; if the process exits,
// stale reclaim acquisition is marked non-fast-path so normalize re-reads.
const pendingDurableReleases = new Map<string, PendingDurableRelease>();

const TRANSIENT_LOCK_TEMP_OPTIONS = { encoding: 'utf8', flag: 'wx', mode: 0o600 } as const;

const TRANSIENT_LOCK_UNSUPPORTED_CODES = new Set([
  'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EACCES', 'EXDEV', 'EINVAL', 'EROFS',
]);

/**
 * Synchronous no-clobber fast path for fresh transient (durable:false) lineage
 * locks. Ambient reclaim-guard presence and EEXIST fall back to the full async
 * lock protocol (live/stale reclaim, bounded waits); success preserves the exact
 * temp + hard-link publication with no half-written fixed-path record.
 */
function tryAcquireTransientLockFast(
  host: OutboxHost,
  path: string,
  record: OutboxRotationLockRecord,
): 'acquired' | 'fallback' | null {
  try {
    if (lstatSync(host.reclaimGuardPath(), { throwIfNoEntry: false }) !== undefined) return 'fallback';
  } catch {
    return 'fallback';
  }
  const content = `${JSON.stringify(record)}\n`;
  const publish = (allowMkdirRetry: boolean): 'acquired' | 'fallback' => {
    const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
    let created = false;
    try {
      try {
        writeFileSync(tmp, content, TRANSIENT_LOCK_TEMP_OPTIONS);
        created = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' && allowMkdirRetry) {
          mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
          chmodSync(dirname(path), 0o700);
          return publish(false);
        }
        if (code === 'ENOENT' || code === 'EEXIST') return 'fallback';
        try { unlinkSync(tmp); } catch { /* best effort temp cleanup */ }
        throw error;
      }
      try {
        linkSync(tmp, path);
      } catch (linkError) {
        const code = (linkError as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST') return 'fallback';
        if (code === 'ENOENT' && allowMkdirRetry) {
          mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
          chmodSync(dirname(path), 0o700);
          return publish(false);
        }
        if (code && TRANSIENT_LOCK_UNSUPPORTED_CODES.has(code)) {
          throw new LocalLayerError(
            'rotation_lock_held',
            `outbox 锁文件原子发布不可用（${code}）：拒绝 unsafe wx fallback`,
          );
        }
        throw linkError;
      }
      return 'acquired';
    } finally {
      if (created) {
        try { unlinkSync(tmp); } catch { /* best effort temp cleanup */ }
      }
    }
  };
  try {
    return publish(true);
  } catch (error) {
    if (error instanceof LocalLayerError) throw error;
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST' || code === 'ENOENT') return 'fallback';
    throw error;
  }
}

/**
 * Create one complete immutable lock record for a batch of transient lineage
 * locks (normalize). Each lineage lock path is then published as a single
 * hard-link to this already-written complete record: fixed paths still only
 * ever expose a complete record (no-clobber, no half-written wx fallback), while
 * per-lock publication drops from open/write/close/link/unlink to one link.
 * The record file is hidden under locks/lineage and disposed after the batch;
 * a crash leaves only an unreferenced hidden record file (cleaned by the next
 * normalize for dead pids; stale lock reclaim still observes the normal
 * live/stale lock record at the fixed path). The shared record omits the
 * optional per-lineage diagnostic lineageRootId (lockRecordOf does not require
 * it; the returned in-memory record still carries it); fixed lock paths derive
 * their fencing identity from the lineage lock filename hash.
 */
export function createTransientLineageLockBatch(
  host: OutboxHost,
  owner: string,
  now: number,
): OutboxTransientLockRecord {
  const dir = join(host.root, OUTBOX_LINEAGE_LOCKS_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const record: OutboxRotationLockRecord = {
    version: 1,
    owner,
    pid: process.pid,
    processStartTime: PROCESS_START_TIME,
    acquiredAt: now,
    leaseUntil: now + OUTBOX_ROTATION_LOCK_LEASE_MS,
    heartbeatAt: now,
    kind: 'lineage',
  };
  const recordPath = join(dir, `.lock-record-${process.pid}-${randomUUID()}.json`);
  try {
    writeFileSync(recordPath, `${JSON.stringify(record)}\n`, TRANSIENT_LOCK_TEMP_OPTIONS);
    const stats = statSync(recordPath, { bigint: true });
    return {
      kind: 'lineage',
      owner,
      acquiredAt: now,
      recordPath,
      dev: stats.dev,
      ino: stats.ino,
    };
  } catch (error) {
    try { unlinkSync(recordPath); } catch { /* best effort cleanup */ }
    throw error;
  }
}

export function disposeTransientLineageLockBatch(batch: OutboxTransientLockRecord): void {
  try { unlinkSync(batch.recordPath); } catch { /* best effort cleanup */ }
}

function tryAcquireTransientLockSharedFast(
  host: OutboxHost,
  path: string,
  batch: OutboxTransientLockRecord,
): 'acquired' | 'fallback' {
  try {
    if (lstatSync(host.reclaimGuardPath(), { throwIfNoEntry: false }) !== undefined) return 'fallback';
  } catch {
    return 'fallback';
  }
  try {
    linkSync(batch.recordPath, path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST' || code === 'ENOENT') return 'fallback';
    if (code && TRANSIENT_LOCK_UNSUPPORTED_CODES.has(code)) {
      throw new LocalLayerError(
        'rotation_lock_held',
        `outbox 锁文件原子发布不可用（${code}）：拒绝 unsafe wx fallback`,
      );
    }
    throw error;
  }
  return 'acquired';
}

function registrationKey(path: string, owner: string): string {
  return `${path}\u0000${owner}`;
}

async function releaseOwnedLockWithRetry(
  host: OutboxHost,
  path: string,
  owner: string,
): Promise<boolean> {
  let lastCode = 'unknown';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await host.releaseRotationLock(path, owner);
      return true;
    } catch (error) {
      lastCode = (error as NodeJS.ErrnoException)?.code ?? 'unknown';
    }
  }
  process.stderr.write(
    `[outbox] warning: owner-scoped lock release failed after publish finalize error (code=${lastCode})\n`,
  );
  return false;
}

let staleReclaimTail: Promise<void> = Promise.resolve();
function serializeStaleReclaim<T>(operation: () => Promise<T>): Promise<T> {
  const run = staleReclaimTail.then(operation, operation);
  staleReclaimTail = run.then(() => undefined, () => undefined);
  return run;
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 当前进程启动时间的可比容差；ps 精度与 Date.now()-uptime 近似值不会完全相等。 */
export const PROCESS_START_TOLERANCE_MS = 5_000;

/**
 * 取得指定 PID 的启动时间。当前进程直接使用本进程近似值；其他进程用 POSIX
 * `ps -o lstart=` 探测。Windows/探测失败返回 null：此时绝不因 lease 过期回收活进程。
 */
export function processStartTimeOf(pid: number): number | null {
  if (pid === process.pid) return PROCESS_START_TIME;
  if (process.platform === 'win32') return null;
  try {
    const output = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 1_000,
    }).trim();
    if (output.length === 0) return null;
    const parsed = Date.parse(output);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * PID 存活且 processStartTime 匹配才是同一 reader/holder。lease 不参与身份判定：
 * 过期 heartbeat 只说明漏发，不能把仍活着的进程当作已停止；lease 只用于清理已死 PID。
 */
export function processIdentityLive(pid: number, recordedStartTime: number): boolean {
  if (!pidAlive(pid)) return false;
  const actual = processStartTimeOf(pid);
  if (actual === null) return true;
  return Math.abs(actual - recordedStartTime) <= PROCESS_START_TOLERANCE_MS;
}

export function lockRecordOf(value: unknown): OutboxRotationLockRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Partial<OutboxRotationLockRecord>;
  return record.version === 1
    && typeof record.owner === 'string'
    && typeof record.pid === 'number'
    && typeof record.processStartTime === 'number'
    && typeof record.acquiredAt === 'number'
    && typeof record.leaseUntil === 'number'
    && typeof record.heartbeatAt === 'number'
    && (record.kind === 'mutation' || record.kind === 'lineage')
    ? record as OutboxRotationLockRecord
    : null;
}

export function sameLockIdentity(left: OutboxRotationLockRecord | null, right: OutboxRotationLockRecord | null): boolean {
  if (!left || !right) return left === right;
  return left.owner === right.owner
    && left.pid === right.pid
    && left.processStartTime === right.processStartTime
    && left.acquiredAt === right.acquiredAt
    && left.kind === right.kind
    && left.lineageRootId === right.lineageRootId;
}

export function sameReclaimGuard(left: OutboxRotationReclaimGuard, right: OutboxRotationReclaimGuard): boolean {
  return left.owner === right.owner
    && left.pid === right.pid
    && left.processStartTime === right.processStartTime
    && left.acquiredAt === right.acquiredAt;
}

export function armRecordOf(value: unknown): OutboxRotationArm | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const arm = value as Partial<OutboxRotationArm>;
  if (!(arm.version === 1
    && typeof arm.armedAt === 'number'
    && typeof arm.expiresAt === 'number'
    && arm.readersStopped === true)) return null;
  return {
    version: 1,
    // 旧 arm 文件无 id/generation：用稳定派生值兼容；新 heartbeat 绑定当前 arm。
    id: typeof arm.id === 'string' && arm.id.length > 0
      ? arm.id : `arm_legacy_${arm.armedAt}_${arm.expiresAt}`,
    generation: Number.isInteger(arm.generation) && (arm.generation as number) >= 0
      ? arm.generation as number : 0,
    armedAt: arm.armedAt,
    expiresAt: arm.expiresAt,
    readersStopped: true,
  };
}

export function isBoundReadOnlyHeartbeat(
  reader: OutboxReaderHeartbeat,
  arm: OutboxRotationArm | null,
): boolean {
  return reader.version === 'C1'
    && reader.readOnly === true
    && arm !== null
    && reader.armId === arm.id
    && reader.armGeneration === arm.generation
    && reader.armExpiresAt === arm.expiresAt;
}

// ---------------------------------------------------------------------------
  // C1 lineage / rotation / reader heartbeat
  // ---------------------------------------------------------------------------
export function lockIsAlive(host: OutboxHost, record: Pick<OutboxRotationLockRecord, 'pid' | 'processStartTime'> | null,
    _now: number,): boolean {
    if (!record) return false;
    // 活 PID 的 lease 过期不能成为抢锁理由；只有 PID 死亡/复用（startTime 不匹配）才 stale。
    return processIdentityLive(record.pid, record.processStartTime);
  }

export async function mutationLockActive(host: OutboxHost, now = host.now()): Promise<boolean> {
    const record = lockRecordOf(await readJsonFile<unknown>(host.rotationLockPath()));
    return host.lockIsAlive(record, now);
  }

export async function readReclaimGuard(host: OutboxHost): Promise<OutboxRotationReclaimGuard | null> {
    const observed = await readSafeLock(host.reclaimGuardPath());
    if (observed.state !== 'live' || !observed.record) return null;
    const record = observed.record;
    return {
      version: 1,
      owner: record.ownerToken,
      pid: record.pid,
      processStartTime: record.processStartTime,
      acquiredAt: record.acquiredAt,
      leaseUntil: record.leaseUntil,
      heartbeatAt: typeof record.heartbeatAt === 'number' ? record.heartbeatAt : record.acquiredAt,
    };
  }

/**
   * 无覆盖恢复：目标已存在（新 guard/lock）或 link 失败时保留 aside、绝不 clobber 新 owner。
   * 任何失败都绝不删除 aside：保留现场供重试/人工恢复，避免丢失 live guard/lock。
   */
export async function restoreFileNoClobber(host: OutboxHost, aside: string, target: string): Promise<void> {
    try {
      // hard link 在同一目录内是原子且不覆盖已存在目标的（EEXIST）；禁止 wx 半写 fallback。
      await host.restoreFault?.('link');
      await publishLinkNoClobber(aside, target);
      await rm(aside, { force: true }).catch(() => undefined);
      await fsyncParentDirectory(target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') {
        // 新 owner 已存在：保留 aside 现场，绝不覆盖/删除目标，也不静默删除 aside。
        throw new LocalLayerError(
          'rotation_lock_held',
          '锁文件无覆盖恢复遇到已存在目标；已保留 aside 不删除',
        );
      }
      throw new LocalLayerError(
        'rotation_lock_held',
        `锁文件无覆盖恢复失败（${code ?? 'unknown'}）；已保留 aside 不删除，拒绝覆盖目标`,
      );
    }
  }

export async function restoreReclaimGuard(host: OutboxHost, aside: string): Promise<void> {
    await host.restoreFileNoClobber(aside, host.reclaimGuardPath());
  }

/**
 * 短生命周期锁文件的无 fsync 发布路径：仍坚持 temp + hard-link no-clobber，
 * 固定路径永远解析为完整 record；仅省去锁记录数据/父目录的 fsync。
 * 锁不是持久业务数据（进程/SIGKILL 崩溃时页缓存完整可见；掉电后无存活 holder，
 * 既有 live-PID/startTime/reclaim-guard 逻辑会安全回收 missing/corrupt stale 锁）。
 * 用于 normalize 批量逐 lineage 锁与 enqueue 的 lineage 锁（mutation 锁仍 durable），
 * 避免每次短生命周期 lineage 锁额外 2 次 fsync；发布仍是完整 record 无半写窗口。
 */
async function createExclusiveJsonFileTransient(path: string, value: unknown): Promise<void> {
    const content = `${JSON.stringify(value)}\n`;
    const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
    try {
      const handle = await open(tmp, 'wx', 0o600);
      try {
        await handle.writeFile(content, 'utf8');
      } finally {
        await handle.close();
      }
      try {
        await link(tmp, path);
      } catch (linkError) {
        const code = (linkError as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST') throw linkError;
        throw new LocalLayerError(
          'rotation_lock_held',
          `outbox 锁文件原子发布不可用（${code ?? 'unknown'}）；拒绝 unsafe wx fallback`,
        );
      }
      await rm(tmp, { force: true }).catch(() => undefined);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

/** 原子独占创建 JSON 文件：temp + hard-link no-clobber，避免读者看到半写空文件。 */
export async function createExclusiveJsonFile(host: OutboxHost, path: string, value: unknown): Promise<void> {
    await observeOutboxIndexPrePublish(host);
    const content = `${JSON.stringify(value)}\n`;
    const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
    try {
      const handle = await open(tmp, 'wx', 0o600);
      try {
        await handle.writeFile(content, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        // 仅允许 safe-lock hard link 原子无覆盖发布（含父目录 fsync；EEXIST 原样上抛）；不支持时 fail-closed。
        await publishLinkNoClobber(tmp, path);
      } catch (linkError) {
        const code = (linkError as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST') throw linkError;
        throw new LocalLayerError(
          'rotation_lock_held',
          `outbox 锁文件原子发布不可用（${code ?? 'unknown'}）；拒绝 unsafe wx fallback`,
        );
      }
      // publishLinkNoClobber 已 fsync 目标父目录；删除同目录临时文件不影响已发布锁记录的持久性。
      await rm(tmp, { force: true }).catch(() => undefined);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

/** 原子 reclaim guard（LCK-6b）：统一 safe-lock 完整 record + symlink/link 原子发布。 */
export async function acquireReclaimGuard(host: OutboxHost, owner: string, now: number): Promise<OutboxRotationReclaimGuard> {
    const path = host.reclaimGuardPath();
    await ensurePrivateDir(dirname(path));
    let handle: SafeLockHandle;
    try {
      handle = await acquireSafeLock(path, {
        ownerToken: owner,
        kind: 'reclaim',
        now,
        pid: process.pid,
        processStartTime: PROCESS_START_TIME,
        leaseMs: OUTBOX_ROTATION_RECLAIM_LEASE_MS,
      }, { timeoutMs: 60, pollMs: 10 });
    } catch (error) {
      if (error instanceof SafeLockError) {
        throw new LocalLayerError(
          'rotation_lock_held',
          `outbox stale-lock reclaim guard 不可用/被持有（${error.code}）`,
        );
      }
      throw error;
    }
    host.reclaimGuardHandles.set(owner, handle);
    return {
      version: 1,
      owner,
      pid: process.pid,
      processStartTime: PROCESS_START_TIME,
      acquiredAt: now,
      leaseUntil: now + OUTBOX_ROTATION_RECLAIM_LEASE_MS,
      heartbeatAt: now,
    };
  }

export async function releaseReclaimGuard(host: OutboxHost, owner: string): Promise<void> {
    const handle = host.reclaimGuardHandles.get(owner);
    if (handle) {
      host.reclaimGuardHandles.delete(owner);
      await handle.release().catch(() => false);
      return;
    }
    const existing = await host.readReclaimGuard();
    if (!existing || existing.owner !== owner) return;
    // 无 handle 的兜底：仅在固定路径仍解析到同 owner 时移除。
    await rm(host.reclaimGuardPath(), { force: true }).catch(() => undefined);
  }

export async function acquireRotationLock(host: OutboxHost, path: string,
    kind: 'mutation' | 'lineage',
    owner: string,
    now: number,
    lineageRootId?: string,
    options?: {
      durable?: boolean;
      sharedRecord?: OutboxTransientLockRecord;
      beforePublish?: () => void | Promise<void>;
      afterPublish?: () => void | Promise<void>;
    },): Promise<OutboxRotationLockRecord> {
    const record: OutboxRotationLockRecord = {
      version: 1,
      owner,
      pid: process.pid,
      processStartTime: PROCESS_START_TIME,
      acquiredAt: now,
      leaseUntil: now + OUTBOX_ROTATION_LOCK_LEASE_MS,
      heartbeatAt: now,
      kind,
      ...(lineageRootId !== undefined ? { lineageRootId } : {}),
    };
    if (
      options?.durable === false
      && !options?.beforePublish
      && !options?.afterPublish
    ) {
      const shared = options.sharedRecord;
      if (
        shared
        && kind === 'lineage'
        && shared.kind === 'lineage'
        && shared.owner === owner
        && shared.acquiredAt === now
      ) {
        const fast = tryAcquireTransientLockSharedFast(host, path, shared);
        if (fast === 'acquired') {
          transientFastLocks.set(registrationKey(path, owner), {
            mode: 'shared',
            dev: shared.dev,
            ino: shared.ino,
          });
          return record;
        }
      } else {
        const fast = tryAcquireTransientLockFast(host, path, record);
        if (fast === 'acquired') {
          transientFastLocks.set(registrationKey(path, owner), { mode: 'sync' });
          return record;
        }
      }
    }
    for (let attempt = 0; attempt < 6; attempt += 1) {
      // 新锁写入前先检查 reclaim guard；活 guard 时不直接写锁（短暂等待后重试，
      // 避免 stale 回收 guard 释放的微任务窗口误伤另一个合法 owner）。
      const guardObserved = await readSafeLock(host.reclaimGuardPath());
      if (guardObserved.state === 'live') {
        if (attempt < 5) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 20);
          });
          continue;
        }
        throw new LocalLayerError('rotation_lock_held', 'outbox stale-lock reclaim guard 正在被运行中的进程持有');
      }
      if (guardObserved.state === 'stale' || guardObserved.state === 'corrupt') {
        const cleanupOwner = `guard_cleanup_${randomUUID()}`;
        const cleaned = await host.acquireReclaimGuard(cleanupOwner, now);
        await host.releaseReclaimGuard(cleaned.owner);
      }

      const publish = options?.durable === false
        ? (target: string, value: unknown) => createExclusiveJsonFileTransient(target, value)
        : (target: string, value: unknown) => host.createExclusiveJsonFile(target, value);
      const publishOnce = async (): Promise<void> => {
        await options?.beforePublish?.();
        await publish(path, record);
        let pendingMarkerId: string | null = null;
        const trackActivity = kind === 'mutation';
        try {
          // Verify external protocol activity BEFORE own token bump overwrites it.
          await options?.afterPublish?.();
          if (options?.durable !== false) {
            pendingMarkerId = await beginOutboxDurableActivity(host, owner, trackActivity);
            try {
              await bumpOutboxStateVersion(host);
            } catch (bumpError) {
              await endOutboxDurableActivity(host, pendingMarkerId, trackActivity).catch(() => undefined);
              pendingMarkerId = null;
              throw bumpError;
            }
            activeWriterRegistrations.set(registrationKey(path, owner), {
              markerId: pendingMarkerId,
              track: trackActivity,
            });
            pendingMarkerId = null;
          }
        } catch (finalizeError) {
          if (pendingMarkerId) {
            await endOutboxDurableActivity(host, pendingMarkerId, trackActivity).catch(() => undefined);
          }
          // Owner-scoped release with one retry; never hide a residual live lock.
          const released = await releaseOwnedLockWithRetry(host, path, owner);
          if (finalizeError instanceof LocalLayerError) {
            if (!released) throw new LocalLayerError(finalizeError.code, `${finalizeError.message}；锁释放重试失败`);
            throw finalizeError;
          }
          const finalizeCode = (finalizeError as NodeJS.ErrnoException)?.code ?? 'storage_error';
          throw new LocalLayerError(
            'storage_full',
            `outbox state-version 写入/锁校验失败（${finalizeCode}）${released ? '' : '；锁释放重试失败，保留现场'}：拒绝继续写入`,
          );
        }
      };
      try {
        await publishOnce();
        return record;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          // 目录通常已由 init 建好；避免每次取锁都 mkdir+chmod 的固定开销。
          await ensurePrivateDir(dirname(path));
          try {
            await publishOnce();
            return record;
          } catch (retryError) {
            if ((retryError as NodeJS.ErrnoException).code !== 'EEXIST') throw retryError;
          }
        } else if (code !== 'EEXIST') {
          throw error;
        }
      }

      const existing = lockRecordOf(await readJsonFile<unknown>(path));
      if (existing && host.lockIsAlive(existing, now)) {
        throw new LocalLayerError('rotation_lock_held', `outbox ${kind} lock 正在被运行中的进程持有`);
      }
      await host.rotationLockFault?.('stale-observed');

      await serializeStaleReclaim(async () => {
        const reclaimOwner = `reclaim_${randomUUID()}`;
        const reclaimGuard = await host.acquireReclaimGuard(reclaimOwner, now);
        try {
          // fault hook 也必须在 try/finally 内；抛错时释放 guard，绝不泄漏 live guard。
          await host.rotationLockFault?.('reclaim-guard-acquired');
          const guardNow = await host.readReclaimGuard();
          if (!guardNow || !sameReclaimGuard(guardNow, reclaimGuard)) {
            throw new LocalLayerError('rotation_lock_held', 'outbox stale-lock reclaim guard 已被替换/丢失');
          }
          const current = lockRecordOf(await readJsonFile<unknown>(path));
          if (current && host.lockIsAlive(current, now)) {
            throw new LocalLayerError('rotation_lock_held', `outbox ${kind} lock 正在被运行中的进程持有`);
          }
          if (existing && current && !sameLockIdentity(existing, current)) {
            throw new LocalLayerError('rotation_lock_held', 'outbox rotation lock 在回收前已被其他进程替换');
          }
          if (!existing && current) {
            // 初次读为空/损坏，但 guard 内看到新锁：不能按旧快照删除。
            throw new LocalLayerError('rotation_lock_held', 'outbox rotation lock 在回收前出现新持有者');
          }
          if (current) {
            const aside = `${path}.stale-${process.pid}-${randomUUID()}`;
            try {
              await rename(path, aside);
              const claimed = lockRecordOf(await readJsonFile<unknown>(aside));
              if (!claimed || !existing || !sameLockIdentity(existing, claimed)
                || host.lockIsAlive(claimed, now)) {
                // rename 到的是新锁或身份不符：无覆盖恢复，绝不误删新 owner。
                await host.restoreFileNoClobber(aside, path);
                throw new LocalLayerError('rotation_lock_held', 'outbox rotation lock 回收身份复核失败');
              }
              await rm(aside, { force: true }).catch(() => undefined);
            } catch (error) {
              if (error instanceof LocalLayerError) throw error;
              // 其他进程已回收；下一轮重试。
            }
          } else {
            // 损坏文件：同样只在 guard 内尝试移除；若 rename 到新锁则恢复。
            const aside = `${path}.stale-${process.pid}-${randomUUID()}`;
            try {
              await rename(path, aside);
              const claimed = lockRecordOf(await readJsonFile<unknown>(aside));
              if (claimed && host.lockIsAlive(claimed, now)) {
                await host.restoreFileNoClobber(aside, path);
                throw new LocalLayerError('rotation_lock_held', 'outbox rotation lock 在回收前出现新持有者');
              }
              await rm(aside, { force: true }).catch(() => undefined);
            } catch (error) {
              if (error instanceof LocalLayerError) throw error;
            }
          }
        } finally {
          await host.releaseReclaimGuard(reclaimGuard.owner);
        }

      });
    }
    throw new LocalLayerError('rotation_lock_held', '无法取得 outbox rotation lock');
  }

async function attemptDurableCompletionBump(host: OutboxHost, attempts: number): Promise<Error | null> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await bumpOutboxStateVersion(host);
      return null;
    } catch (error) {
      lastError = error;
    }
  }
  return lastError instanceof Error ? lastError : new Error(String(lastError ?? 'unknown'));
}

function schedulePendingDurableRelease(entry: PendingDurableRelease, delayMs = 20): void {
  if (entry.released || entry.timer !== null) return;
  const timer = setTimeout(() => {
    entry.timer = null;
    void retryPendingDurableRelease(entry).catch(() => undefined);
  }, delayMs);
  timer.unref?.();
  entry.timer = timer;
}

async function retryPendingDurableRelease(entry: PendingDurableRelease): Promise<void> {
  if (entry.released || entry.inFlight) return;
  entry.inFlight = true;
  entry.attempts += 1;
  try {
    const existing = lockRecordOf(await readJsonFile<unknown>(entry.path));
    if (!existing || existing.owner !== entry.owner) {
      // Lock disappeared or was replaced: stop retrying; clean our marker only.
      activeWriterRegistrations.delete(entry.key);
      pendingDurableReleases.delete(entry.key);
      entry.released = true;
      await endOutboxDurableActivity(entry.host, entry.markerId, entry.track).catch(() => undefined);
      return;
    }
    const bumpError = await attemptDurableCompletionBump(entry.host, 1);
    if (bumpError) {
      invalidateOutboxIndex(entry.host);
      schedulePendingDurableRelease(entry, 20);
      return;
    }
    activeWriterRegistrations.delete(entry.key);
    pendingDurableReleases.delete(entry.key);
    entry.released = true;
    await rm(entry.path, { force: true }).catch(() => undefined);
    try {
      await entry.afterUnlink?.();
    } catch {
      // Caller already received the release error; background finalize is best effort.
    } finally {
      await endOutboxDurableActivity(entry.host, entry.markerId, entry.track).catch(() => undefined);
    }
  } finally {
    entry.inFlight = false;
  }
}

export async function releaseRotationLock(host: OutboxHost, path: string, owner: string,
    options?: { afterUnlink?: () => void | Promise<void> },): Promise<void> {
    const key = registrationKey(path, owner);
    const fastMode = transientFastLocks.get(key);
    if (fastMode !== undefined) {
      transientFastLocks.delete(key);
      if (fastMode.mode === 'shared') {
        let handled = false;
        try {
          if (process.platform === 'win32') {
            // Windows inode identity is not relied on; verify owner content.
            const raw = readFileSync(path, 'utf8');
            const existing = lockRecordOf(JSON.parse(raw) as unknown);
            if (!existing || existing.owner !== owner) return;
          } else {
            const stats = lstatSync(path, { throwIfNoEntry: false, bigint: true });
            if (stats === undefined) return;
            if (stats.dev !== fastMode.dev || stats.ino !== fastMode.ino) return;
          }
          try {
            unlinkSync(path);
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
          }
          handled = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
          // Fall through to async release for unexpected I/O/parse errors.
        }
        if (handled) {
          await options?.afterUnlink?.();
          return;
        }
      } else {
        let handled = false;
        try {
          const raw = readFileSync(path, 'utf8');
          const existing = lockRecordOf(JSON.parse(raw) as unknown);
          if (!existing || existing.owner !== owner) return;
          try {
            unlinkSync(path);
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
          }
          handled = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
          // Fall through to async release for unexpected I/O/parse errors.
        }
        if (handled) {
          await options?.afterUnlink?.();
          return;
        }
      }
    }
    const existing = lockRecordOf(await readJsonFile<unknown>(path));
    if (!existing || existing.owner !== owner) return;
    const registration = activeWriterRegistrations.get(key);
    if (registration) {
      // Cancel any scheduled background retry for this owner before retrying inline.
      const pending = pendingDurableReleases.get(key);
      if (pending) {
        if (pending.timer !== null) {
          clearTimeout(pending.timer);
          pending.timer = null;
        }
        if (!pending.inFlight) pendingDurableReleases.delete(key);
      }
      // Completion token must be durable BEFORE the lock is unlinked; otherwise a
      // fast-path normalize on another host could reuse a pre-write snapshot.
      const bumpError = await attemptDurableCompletionBump(host, 2);
      if (bumpError) {
        const code = (bumpError as NodeJS.ErrnoException)?.code ?? 'unknown';
        invalidateOutboxIndex(host);
        process.stderr.write(
          `[outbox] warning: state-version completion bump failed after retry (code=${code}); ` +
          'retaining durable lock for retry\n',
        );
        const pendingEntry: PendingDurableRelease = {
          host,
          path,
          key,
          owner,
          markerId: registration.markerId,
          track: registration.track,
          ...(options?.afterUnlink ? { afterUnlink: options.afterUnlink } : {}),
          timer: null,
          inFlight: false,
          attempts: 0,
          released: false,
        };
        pendingDurableReleases.set(key, pendingEntry);
        schedulePendingDurableRelease(pendingEntry);
        throw new LocalLayerError(
          'storage_full',
          `outbox state-version completion 写入失败（${code}）：保留 durable lock 并后台重试`,
        );
      }
      activeWriterRegistrations.delete(key);
    }
    await rm(path, { force: true }).catch(() => undefined);
    try {
      await options?.afterUnlink?.();
    } finally {
      if (registration) {
        await endOutboxDurableActivity(host, registration.markerId, registration.track).catch(() => undefined);
      }
    }
  }

export async function refreshRotationLock(host: OutboxHost, path: string, owner: string, now: number): Promise<boolean> {
    const existing = lockRecordOf(await readJsonFile<unknown>(path));
    if (!existing || existing.owner !== owner) return false;
    const refreshed: OutboxRotationLockRecord = {
      ...existing,
      leaseUntil: now + OUTBOX_ROTATION_LOCK_LEASE_MS,
      heartbeatAt: now,
    };
    await writeJsonAtomic(path, refreshed);
    return true;
  }

export async function withLineageLock<T>(host: OutboxHost, lineageRootId: string,
    owner: string,
    now: number,
    operation: () => Promise<T>,
    options?: { durableLock?: boolean },): Promise<T> {
    const path = host.lineageLockPath(lineageRootId);
    await host.acquireRotationLock(
      path,
      'lineage',
      owner,
      now,
      lineageRootId,
      options?.durableLock === false ? { durable: false } : undefined,
    );
    try {
      return await operation();
    } finally {
      await host.releaseRotationLock(path, owner);
    }
  }

/**
   * 按字典序同时持有多个 lineage lock（去重），避免 old-root/canonical-root 两套 fencing
   * 域交叉与 ABBA 死锁；若锁被并发持有时有界等待，超时 fail closed rotation_lock_held。
   */
export async function withLineageLocks<T>(host: OutboxHost, roots: readonly string[],
    owner: string,
    now: number,
    operation: (state: { fastPath: boolean }) => Promise<T>,
    options?: { durableLocks?: boolean; sharedLockRecord?: OutboxTransientLockRecord; waitMs?: number },): Promise<T> {
    let sorted: string[];
    if (roots.length === 0) return operation({ fastPath: false });
    if (roots.length === 1) {
      if (roots[0]!.length === 0) return operation({ fastPath: false });
      sorted = [roots[0]!];
    } else {
      sorted = [...new Set(roots.filter((root) => root.length > 0))].sort();
      if (sorted.length === 0) return operation({ fastPath: false });
    }
    const waitMs = options?.waitMs
      ?? (sorted.length > 1 ? Math.max(LINEAGE_LOCK_WAIT_MS, 3_000) : LINEAGE_LOCK_WAIT_MS);
    const deadline = Date.now() + waitMs;
    // Cache sha256 lock paths per acquisition; release uses the exact same path.
    const lockPaths = sorted.map((root) => host.lineageLockPath(root));
    for (;;) {
      const acquired: Array<{ root: string; path: string }> = [];
      let failure: unknown = null;
      let allFastPath = options?.durableLocks === false;
      for (let sortedIndex = 0; sortedIndex < sorted.length; sortedIndex += 1) {
        const root = sorted[sortedIndex]!;
        const lockPath = lockPaths[sortedIndex]!;
        try {
          await host.acquireRotationLock(
            lockPath,
            'lineage',
            owner,
            now,
            root,
            options?.durableLocks === false
              ? {
                durable: false,
                ...(options.sharedLockRecord ? { sharedRecord: options.sharedLockRecord } : {}),
              }
              : undefined,
          );
          if (!transientFastLocks.has(registrationKey(lockPath, owner))) allFastPath = false;
          acquired.push({ root, path: lockPath });
        } catch (error) {
          failure = error;
          break;
        }
      }
      if (!failure) {
        try {
          return await operation({ fastPath: allFastPath });
        } finally {
          for (let index = acquired.length - 1; index >= 0; index -= 1) {
            await host.releaseRotationLock(acquired[index]!.path, owner);
          }
        }
      }
      for (let index = acquired.length - 1; index >= 0; index -= 1) {
        await host.releaseRotationLock(acquired[index]!.path, owner);
      }
      const retryable = failure instanceof LocalLayerError
        && failure.code === 'rotation_lock_held';
      if (!retryable || Date.now() >= deadline) throw failure;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 20);
        timer.unref?.();
      });
    }
  }

export async function readRotationArm(host: OutboxHost, now = host.now()): Promise<OutboxRotationArm | null> {
    const arm = armRecordOf(await readJsonFile<unknown>(host.rotationArmPath()));
    if (!arm || arm.expiresAt <= now) return null;
    return arm;
  }

export async function rotationArmActive(host: OutboxHost, now = host.now()): Promise<boolean> {
    return (await host.readRotationArm(now)) !== null;
  }

export async function liveLockPid(host: OutboxHost, path: string): Promise<number | null> {
    const raw = await readJsonFile<Record<string, unknown>>(path);
    if (!raw) return null;
    const pid = typeof raw.pid === 'number' ? raw.pid : null;
    if (pid === null || !Number.isInteger(pid) || pid <= 0) return null;
    // C1 新锁若带 processStartTime，则按身份校验；旧 start.lock 没有该字段时退回 pidAlive。
    const live = typeof raw.processStartTime === 'number'
      ? processIdentityLive(pid, raw.processStartTime)
      : pidAlive(pid);
    return live ? pid : null;
  }
