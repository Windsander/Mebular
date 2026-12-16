// Outbox C1 reader 心跳、rotation arm/quiesce/barrier。
import { randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { readJsonFile, writeJsonAtomic } from '../atomic-json.js';
import { type BoundedOutbox } from '../local-layer.js';
import { OUTBOX_READER_LEASE_MS, OUTBOX_ROTATION_ARM_TTL_MS, type OutboxReaderHeartbeat, type OutboxRotationArm } from '../outbox-rotation.js';
import { isOutboxItem } from './codec.js';
import { PROCESS_START_TIME, isBoundReadOnlyHeartbeat, lockRecordOf, processIdentityLive } from './locks.js';
import { LocalLayerError, type OutboxItem, type OutboxReaderQuiesceBlocker, type OutboxReaderQuiesceOptions, type OutboxReaderQuiesceResult, type OutboxRotationStatus } from './types.js';

export function heartbeatOf(value: unknown): OutboxReaderHeartbeat | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const heartbeat = value as Partial<OutboxReaderHeartbeat>;
  return typeof heartbeat.version === 'string'
    && typeof heartbeat.instanceId === 'string'
    && typeof heartbeat.pid === 'number'
    && typeof heartbeat.processStartTime === 'number'
    && typeof heartbeat.startedAt === 'number'
    && typeof heartbeat.heartbeatAt === 'number'
    && typeof heartbeat.leaseUntil === 'number'
    ? { ...heartbeat, readOnly: heartbeat.readOnly === true } as OutboxReaderHeartbeat
    : null;
}

/** C1 reader 心跳；rotation arm 期间启动的 reader 只读，不执行 outbox。 */
export async function registerReader(host: BoundedOutbox, instanceId: string,
    { now = host.now() }: { now?: number } = {},): Promise<OutboxReaderHeartbeat> {
    await host.init();
    const arm = await host.readRotationArm(now);
    const heartbeat: OutboxReaderHeartbeat = {
      version: 'C1',
      instanceId,
      pid: process.pid,
      processStartTime: PROCESS_START_TIME,
      startedAt: now,
      heartbeatAt: now,
      leaseUntil: now + OUTBOX_READER_LEASE_MS,
      readOnly: arm !== null,
      ...(arm ? { armId: arm.id, armGeneration: arm.generation, armExpiresAt: arm.expiresAt } : {}),
    };
    await writeJsonAtomic(host.readerPathFor(instanceId), heartbeat);
    return heartbeat;
  }

export async function heartbeatReader(host: BoundedOutbox, instanceId: string,
    { now = host.now() }: { now?: number } = {},): Promise<OutboxReaderHeartbeat> {
    const existing = heartbeatOf(await readJsonFile<unknown>(host.readerPathFor(instanceId)));
    if (!existing || existing.pid !== process.pid || existing.processStartTime !== PROCESS_START_TIME) {
      return host.registerReader(instanceId, { now });
    }
    const arm = await host.readRotationArm(now);
    const desiredReadOnly = arm !== null;
    const bindingUnchanged = existing.readOnly === desiredReadOnly
      && existing.armId === (arm?.id)
      && existing.armGeneration === (arm?.generation)
      && existing.armExpiresAt === (arm?.expiresAt);
    // 状态/arm 绑定未变且 lease 仍充足时跳过 fsync 写盘（高频 replayOnce 刷新）。
    if (bindingUnchanged && existing.leaseUntil > now + Math.floor(OUTBOX_READER_LEASE_MS / 2)) {
      return existing;
    }
    const heartbeat: OutboxReaderHeartbeat = {
      ...existing,
      heartbeatAt: now,
      leaseUntil: now + OUTBOX_READER_LEASE_MS,
      readOnly: desiredReadOnly,
      ...(arm ? { armId: arm.id, armGeneration: arm.generation, armExpiresAt: arm.expiresAt } : {}),
    };
    // arm 过期/更换后 readOnly 身份失效：清掉旧绑定，避免 stale readOnly 被误放行。
    if (!arm) {
      delete heartbeat.armId;
      delete heartbeat.armGeneration;
      delete heartbeat.armExpiresAt;
    }
    await writeJsonAtomic(host.readerPathFor(instanceId), heartbeat);
    return heartbeat;
  }

export async function unregisterReader(host: BoundedOutbox, instanceId: string): Promise<void> {
    await rm(host.readerPathFor(instanceId), { force: true }).catch(() => undefined);
  }

export async function listReaders(host: BoundedOutbox, _now = host.now(),
    { cleanup = true }: { cleanup?: boolean } = {},): Promise<OutboxReaderHeartbeat[]> {
    const entries = await readdir(host.readersRoot, { withFileTypes: true }).catch(() => []);
    const readers: OutboxReaderHeartbeat[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const path = join(host.readersRoot, entry.name);
      const heartbeat = heartbeatOf(await readJsonFile<unknown>(path));
      if (!heartbeat) {
        if (cleanup) await rm(path, { force: true }).catch(() => undefined);
        continue;
      }
      // lease 过期只说明心跳漏发；PID+startTime 仍匹配时 reader 仍必须视为 live。
      const alive = processIdentityLive(heartbeat.pid, heartbeat.processStartTime);
      if (!alive) {
        if (cleanup) await rm(path, { force: true }).catch(() => undefined);
        continue;
      }
      readers.push(heartbeat);
    }
    return readers.sort((a, b) => a.startedAt - b.startedAt || a.instanceId.localeCompare(b.instanceId));
  }

/**
   * 操作员确认旧 reader 已停止后的 10 分钟 quiet window。
   * 没有 readersStopped 确认、仍有心跳、或 sidecar/daemon 锁存活时拒绝。
   */
export async function armRotation(host: BoundedOutbox, {
    readersStopped,
    now = host.now(),
    ttlMs = OUTBOX_ROTATION_ARM_TTL_MS,
    hostLockPaths = host.hostLockPaths,
  }: {
    readersStopped: boolean;
    now?: number;
    ttlMs?: number;
    hostLockPaths?: string[];
  }): Promise<OutboxRotationArm> {
    await host.init();
    if (!readersStopped) {
      throw new LocalLayerError('rotation_arm_required', 'rotation arm 需要显式 readersStopped 确认');
    }
    const readers = await host.listReaders(now);
    if (readers.length > 0) {
      throw new LocalLayerError(
        'rotation_readers_running',
        `仍有 ${readers.length} 个活跃 C1 reader；请先停止 sidecar`,
      );
    }
    if (await host.readRotationArm(now)) {
      throw new LocalLayerError('rotation_arm_active', 'rotation 已完成 arm；等待过期或执行 rotation');
    }
    const lockPaths = [join(host.root, '..', 'start.lock'), ...hostLockPaths];
    for (const path of lockPaths) {
      if (await host.liveLockPid(path) !== null) {
        throw new LocalLayerError(
          'rotation_readers_running',
          'sidecar/daemon 仍在运行：拒绝 arm（先停止所有旧 reader）',
        );
      }
    }
    const arm: OutboxRotationArm = {
      version: 1,
      id: `arm_${randomUUID()}`,
      generation: host.lifecycle?.generation() ?? 0,
      armedAt: now,
      expiresAt: now + Math.max(1, Math.floor(ttlMs)),
      readersStopped: true,
    };
    await writeJsonAtomic(host.rotationArmPath(), arm);
    return arm;
  }

/**
   * C1.1 自动 quiesce：EXTERNAL-CONTROLLER PRIMITIVE。
   * 不得在持有 reader heartbeat / start.lock / host lock 的 sidecar 进程内调用；
   * C2.1 必须在独立 maintenance 进程（或自排除后的外部控制器）调用并补端到端测试。
   * 检测到 self reader/live lock 时返回 external_controller_required / self_lock_active blocked。
   * - readOnly C1 (external) reader 及其 start/host lock 可安全放行；
   * - pre-C1 reader 心跳或无法归属到 C1 reader 的存活启动锁：绝不在存活时自动 arm；
   * - 非 readOnly C1 reader/相关 start.lock/rotation.lock：有界等待其消失；
   * - parentId 指定时存在 live replay lease 也 blocked 不 arm；
   * - lease 过期本身不算停止：PID+processStartTime 仍匹配时必须继续等待。
   */
export async function quiesceReadersAndArmRotation(host: BoundedOutbox, {
    timeoutMs = OUTBOX_READER_LEASE_MS + 5_000,
    pollIntervalMs = 250,
    hostLockPaths = host.hostLockPaths,
    parentId,
  }: OutboxReaderQuiesceOptions = {}): Promise<OutboxReaderQuiesceResult> {
    // release gate：自动 arm 只允许 readerFloor=C1；否则无法证明不存在 pre-C1 reader。
    if (host.readerFloor !== 'C1') {
      return {
        status: 'blocked',
        code: 'rotation_blocked_reader_upgrade',
        reason: 'release_gate_not_c1',
        message: '自动 quiesce 需要 readerFloor=C1：当前 release gate 未满足，拒绝自动 arm',
        retryable: true,
        waitedMs: 0,
        blockers: [{ kind: 'release_gate' }],
      };
    }
    await host.init();
    const startedAt = host.now();
    const deadline = startedAt + Math.max(0, Math.floor(timeoutMs));
    const interval = Math.max(1, Math.floor(pollIntervalMs));
    const knownActiveC1Pids = new Set<number>();
    const lockTargets: Array<{ kind: 'start_lock' | 'host_lock'; path: string }> = [
      { kind: 'start_lock', path: join(host.root, '..', 'start.lock') },
      ...hostLockPaths.map((path) => ({ kind: 'host_lock' as const, path })),
    ];

    const parentLeaseBlocker = async (
      at: number,
    ): Promise<OutboxReaderQuiesceBlocker | null> => {
      if (!parentId) return null;
      const parent = await readJsonFile<OutboxItem>(host.pathFor(parentId));
      if (!isOutboxItem(parent) || typeof parent.replayLeaseUntil !== 'number'
        || parent.replayLeaseUntil <= at) return null;
      return { kind: 'parent_replay_lease', leaseUntil: parent.replayLeaseUntil };
    };

    for (;;) {
      const now = host.now();
      const readers = await host.listReaders(now);
      const selfReader = readers.find((reader) => reader.pid === process.pid);
      if (selfReader) {
        return {
          status: 'blocked',
          code: 'rotation_blocked_reader_upgrade',
          reason: 'external_controller_required',
          message: 'quiesce 是 external-controller primitive：检测到当前进程持活的 reader heartbeat，拒绝 arm',
          retryable: false,
          waitedMs: Math.max(0, now - startedAt),
          blockers: [{
            kind: 'self_reader',
            pid: selfReader.pid,
            instanceId: selfReader.instanceId,
            version: selfReader.version,
            leaseUntil: selfReader.leaseUntil,
          }],
        };
      }
      const preC1Readers = readers.filter((reader) => reader.version !== 'C1');
      if (preC1Readers.length > 0) {
        return {
          status: 'blocked',
          code: 'rotation_blocked_reader_upgrade',
          reason: 'pre_c1_reader',
          message: '存在非 C1 reader 心跳：无法证明 pre-C1 reader 已停止，拒绝自动 arm；C2 应等待或进入明确终态',
          retryable: false,
          waitedMs: Math.max(0, now - startedAt),
          blockers: preC1Readers.map((reader) => ({
            kind: 'pre_c1_reader',
            pid: reader.pid,
            instanceId: reader.instanceId,
            version: reader.version,
            leaseUntil: reader.leaseUntil,
          })),
        };
      }

      const arm = await host.readRotationArm(now);
      const c1Readers = readers.filter((reader) => reader.version === 'C1');
      const activeC1Readers = c1Readers.filter((reader) => !isBoundReadOnlyHeartbeat(reader, arm));
      const readOnlyC1Pids = new Set(
        c1Readers.filter((reader) => isBoundReadOnlyHeartbeat(reader, arm)).map((reader) => reader.pid),
      );
      const activeC1Pids = new Set(activeC1Readers.map((reader) => reader.pid));
      for (const pid of activeC1Pids) knownActiveC1Pids.add(pid);
      const blockers: OutboxReaderQuiesceBlocker[] = activeC1Readers.map((reader) => ({
        kind: 'c1_reader',
        pid: reader.pid,
        instanceId: reader.instanceId,
        version: reader.version,
        leaseUntil: reader.leaseUntil,
      }));

      const unmatchedLocks: OutboxReaderQuiesceBlocker[] = [];
      for (const target of lockTargets) {
        const pid = await host.liveLockPid(target.path);
        if (pid === null) continue;
        if (pid === process.pid) {
          return {
            status: 'blocked',
            code: 'rotation_blocked_reader_upgrade',
            reason: 'self_lock_active',
            message: 'quiesce 是 external-controller primitive：当前进程持活 start/host lock，拒绝 arm',
            retryable: false,
            waitedMs: Math.max(0, now - startedAt),
            blockers: [{ kind: 'self_lock', pid }],
          };
        }
        // readOnly C1 reader 不执行 outbox；它的 start/host lock 不阻塞自动 arm。
        if (readOnlyC1Pids.has(pid) && !activeC1Pids.has(pid)) continue;
        const blocker: OutboxReaderQuiesceBlocker = { kind: target.kind, pid };
        blockers.push(blocker);
        // 没有对应 C1 heartbeat 的存活启动锁可能是 pre-C1 reader：等待它退出，
        // 但绝不据此自动 arm；超时后返回不可自动重试的 blocked。
        if (!activeC1Pids.has(pid) && !knownActiveC1Pids.has(pid)) unmatchedLocks.push(blocker);
      }

      const rotationLock = lockRecordOf(await readJsonFile<unknown>(host.rotationLockPath()));
      if (host.lockIsAlive(rotationLock, now)) {
        blockers.push({ kind: 'rotation_lock', pid: rotationLock?.pid });
      }
      const parentLease = await parentLeaseBlocker(now);
      if (parentLease) blockers.push(parentLease);

      if (blockers.length === 0) {
        const existing = await host.readRotationArm(now);
        if (existing) {
          return {
            status: 'armed',
            arm: existing,
            reused: true,
            waitedMs: Math.max(0, now - startedAt),
          };
        }
        const owner = `rot_quiesce_${randomUUID()}`;
        let acquired = false;
        try {
          // 最后检查与写 arm 必须在同一 rotation 临界区；否则检查后新出现的
          // start.lock/pre-C1 reader 会被漏掉。
          await host.acquireRotationLock(host.rotationLockPath(), 'mutation', owner, host.now());
          acquired = true;
          const lockedNow = host.now();
          const lockedReaders = await host.listReaders(lockedNow);
          const lockedSelfReader = lockedReaders.find((reader) => reader.pid === process.pid);
          if (lockedSelfReader) {
            return {
              status: 'blocked',
              code: 'rotation_blocked_reader_upgrade',
              reason: 'external_controller_required',
              message: '写 arm 前发现当前进程 reader heartbeat：external-controller primitive 拒绝 arm',
              retryable: false,
              waitedMs: Math.max(0, lockedNow - startedAt),
              blockers: [{
                kind: 'self_reader',
                pid: lockedSelfReader.pid,
                instanceId: lockedSelfReader.instanceId,
                version: lockedSelfReader.version,
                leaseUntil: lockedSelfReader.leaseUntil,
              }],
            };
          }
          const lockedPreC1 = lockedReaders.filter((reader) => reader.version !== 'C1');
          if (lockedPreC1.length > 0) {
            return {
              status: 'blocked',
              code: 'rotation_blocked_reader_upgrade',
              reason: 'pre_c1_reader',
              message: '写 arm 前发现非 C1 reader 心跳：无法证明 pre-C1 reader 已停止，拒绝自动 arm',
              retryable: false,
              waitedMs: Math.max(0, lockedNow - startedAt),
              blockers: lockedPreC1.map((reader) => ({
                kind: 'pre_c1_reader',
                pid: reader.pid,
                instanceId: reader.instanceId,
                version: reader.version,
                leaseUntil: reader.leaseUntil,
              })),
            };
          }

          const lockedArm = await host.readRotationArm(lockedNow);
          const lockedC1Readers = lockedReaders.filter((reader) => reader.version === 'C1');
          const lockedActiveReaders = lockedC1Readers.filter((reader) => (
            !isBoundReadOnlyHeartbeat(reader, lockedArm)
          ));
          const lockedReadOnlyPids = new Set(
            lockedC1Readers.filter((reader) => isBoundReadOnlyHeartbeat(reader, lockedArm))
              .map((reader) => reader.pid),
          );
          const lockedActivePids = new Set(lockedActiveReaders.map((reader) => reader.pid));
          const lockedBlockers: OutboxReaderQuiesceBlocker[] = lockedActiveReaders.map((reader) => ({
            kind: 'c1_reader',
            pid: reader.pid,
            instanceId: reader.instanceId,
            version: reader.version,
            leaseUntil: reader.leaseUntil,
          }));
          const lockedUnmatchedLocks: OutboxReaderQuiesceBlocker[] = [];
          for (const target of lockTargets) {
            const pid = await host.liveLockPid(target.path);
            if (pid === null) continue;
            if (pid === process.pid) {
              return {
                status: 'blocked',
                code: 'rotation_blocked_reader_upgrade',
                reason: 'self_lock_active',
                message: '写 arm 前发现当前进程持活 start/host lock：external-controller primitive 拒绝 arm',
                retryable: false,
                waitedMs: Math.max(0, lockedNow - startedAt),
                blockers: [{ kind: 'self_lock', pid }],
              };
            }
            if (lockedReadOnlyPids.has(pid) && !lockedActivePids.has(pid)) continue;
            const blocker: OutboxReaderQuiesceBlocker = { kind: target.kind, pid };
            lockedBlockers.push(blocker);
            if (!lockedActivePids.has(pid) && !knownActiveC1Pids.has(pid)) {
              lockedUnmatchedLocks.push(blocker);
            }
          }
          const lockedParentLease = await parentLeaseBlocker(lockedNow);
          if (lockedBlockers.length === 0 && lockedParentLease) {
            return {
              status: 'blocked',
              code: 'rotation_readers_running',
              reason: 'parent_replay_lease_active',
              message: '写 arm 前 parent replay lease 仍有效：拒绝自动 arm',
              retryable: true,
              waitedMs: Math.max(0, lockedNow - startedAt),
              blockers: [lockedParentLease],
            };
          }
          if (lockedBlockers.length > 0) {
            if (lockedUnmatchedLocks.length > 0) {
              return {
                status: 'blocked',
                code: 'rotation_blocked_reader_upgrade',
                reason: 'unattributed_lock',
                message: '写 arm 前发现无法归属到 C1 reader 的存活启动锁：无法证明 pre-C1 reader 已停止，拒绝自动 arm',
                retryable: false,
                waitedMs: Math.max(0, lockedNow - startedAt),
                blockers: lockedBlockers,
              };
            }
            const hasStartLock = lockedBlockers.some((blocker) => blocker.kind === 'start_lock'
              || blocker.kind === 'host_lock');
            return {
              status: 'blocked',
              code: 'rotation_readers_running',
              reason: hasStartLock ? 'start_lock_active' : 'c1_readers_running',
              message: hasStartLock
                ? '写 arm 前发现 sidecar/daemon 启动锁仍存活；拒绝自动 arm'
                : '写 arm 前发现 C1 reader 心跳仍存活；拒绝自动 arm',
              retryable: true,
              waitedMs: Math.max(0, lockedNow - startedAt),
              blockers: lockedBlockers,
            };
          }

          const existingAfterLock = await host.readRotationArm(lockedNow);
          if (existingAfterLock) {
            return {
              status: 'armed',
              arm: existingAfterLock,
              reused: true,
              waitedMs: Math.max(0, lockedNow - startedAt),
            };
          }
          const arm: OutboxRotationArm = {
            version: 1,
            id: `arm_${randomUUID()}`,
            generation: host.lifecycle?.generation() ?? 0,
            armedAt: lockedNow,
            expiresAt: lockedNow + OUTBOX_ROTATION_ARM_TTL_MS,
            readersStopped: true,
          };
          await writeJsonAtomic(host.rotationArmPath(), arm);
          return {
            status: 'armed',
            arm,
            reused: false,
            waitedMs: Math.max(0, lockedNow - startedAt),
          };
        } catch (error) {
          if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') {
            const held = lockRecordOf(await readJsonFile<unknown>(host.rotationLockPath()));
            return {
              status: 'blocked',
              code: 'rotation_lock_held',
              reason: 'rotation_lock_held',
              message: 'outbox rotation lock 被占用：未写 arm；C2 应等待或进入明确终态',
              retryable: true,
              waitedMs: Math.max(0, host.now() - startedAt),
              blockers: held ? [{ kind: 'rotation_lock', pid: held.pid }] : [],
            };
          }
          throw error;
        } finally {
          if (acquired) await host.releaseRotationLock(host.rotationLockPath(), owner);
        }
      }

      if (now >= deadline) {
        const waitedMs = Math.max(0, now - startedAt);
        if (unmatchedLocks.length > 0) {
          return {
            status: 'blocked',
            code: 'rotation_blocked_reader_upgrade',
            reason: 'unattributed_lock',
            message: '存在无法归属到 C1 reader 的存活启动锁：无法证明 pre-C1 reader 已停止，拒绝自动 arm；C2 应等待或进入明确终态',
            retryable: false,
            waitedMs,
            blockers,
          };
        }
        const hasReaders = blockers.some((blocker) => blocker.kind === 'c1_reader');
        const hasStartLock = blockers.some((blocker) => blocker.kind === 'start_lock'
          || blocker.kind === 'host_lock');
        const hasRotationLock = blockers.some((blocker) => blocker.kind === 'rotation_lock');
        const hasParentLease = blockers.some((blocker) => blocker.kind === 'parent_replay_lease');
        if (!hasReaders && !hasStartLock && hasRotationLock) {
          return {
            status: 'blocked',
            code: 'rotation_lock_held',
            reason: 'rotation_lock_held',
            message: 'outbox rotation lock 仍由存活进程持有；等待超时，C2 应继续等待或进入明确终态',
            retryable: true,
            waitedMs,
            blockers,
          };
        }
        if (!hasReaders && !hasStartLock && !hasRotationLock && hasParentLease) {
          return {
            status: 'blocked',
            code: 'rotation_readers_running',
            reason: 'parent_replay_lease_active',
            message: 'parent replay lease 仍有效；等待超时，C2 应继续等待或进入明确终态',
            retryable: true,
            waitedMs,
            blockers,
          };
        }
        const reason = hasStartLock ? 'start_lock_active' : 'c1_readers_running';
        return {
          status: 'blocked',
          code: 'rotation_readers_running',
          reason,
          message: hasStartLock
            ? 'C1 reader sidecar/daemon 启动锁仍存活；等待超时，C2 应继续等待或进入明确终态'
            : 'C1 reader 心跳仍存活；等待超时，C2 应继续等待或进入明确终态',
          retryable: true,
          waitedMs,
          blockers,
        };
      }

      await host.sleep(Math.min(interval, Math.max(1, deadline - now)));
    }
  }

export async function rotationStatus(host: BoundedOutbox, now = host.now()): Promise<OutboxRotationStatus> {
    const arm = await host.readRotationArm(now);
    const readers = await host.listReaders(now, { cleanup: false });
    const mutationLock = lockRecordOf(await readJsonFile<unknown>(host.rotationLockPath()));
    return {
      armed: arm !== null,
      arm,
      readers,
      readerFloor: host.readerFloor,
      mutationLock: host.lockIsAlive(mutationLock, now) ? mutationLock : null,
      startLockPid: await host.liveLockPid(join(host.root, '..', 'start.lock')),
    };
  }

/**
   * rotation 的 reader barrier：arm 只是准入之一；真正 rotate 前必须再确认
   * start.lock/host lock 与可归属的非 readOnly C1 reader 没有在 arm 后新出现。
   * readOnly C1 reader 不执行 outbox，可安全放行。
   */
export async function checkRotationBarrier(host: BoundedOutbox, _parent: OutboxItem, now: number): Promise<void> {
    const arm = await host.readRotationArm(now);
    if (!arm) {
      throw new LocalLayerError(
        'rotation_blocked_reader_upgrade',
        '无法证明旧 reader 已停止：rotation 拒绝',
      );
    }

    const readers = await host.listReaders(now);
    const legacyReaders = readers.filter((reader) => reader.version !== 'C1');
    if (legacyReaders.length > 0) {
      throw new LocalLayerError(
        'rotation_blocked_reader_upgrade',
        'arm 后存在非 C1 reader 心跳：无法证明 pre-C1 reader 已停止',
      );
    }
    // 只有绑定当前有效 arm 的 readOnly C1 heartbeat 才安全；stale/未绑定 arm 视为 active。
    const activeReaders = readers.filter((reader) => (
      reader.version === 'C1' && !isBoundReadOnlyHeartbeat(reader, arm)
    ));
    if (activeReaders.length > 0) {
      throw new LocalLayerError(
        'rotation_readers_running',
        'arm 后仍有非 readOnly 或 stale-readOnly C1 reader 心跳：rotation 拒绝',
      );
    }
    const readOnlyC1Pids = new Set(
      readers
        .filter((reader) => isBoundReadOnlyHeartbeat(reader, arm))
        .map((reader) => reader.pid),
    );
    for (const path of [join(host.root, '..', 'start.lock'), ...host.hostLockPaths]) {
      const pid = await host.liveLockPid(path);
      if (pid === null) continue;
      // 与 readOnly C1 reader 关联的 start/host lock 不执行 outbox，安全放行；
      // unattributed/pre-C1/非 readOnly C1 的锁仍阻止 rotation。
      if (readOnlyC1Pids.has(pid)) continue;
      throw new LocalLayerError(
        'rotation_readers_running',
        'arm 后 sidecar/daemon 启动锁仍存活：rotation 拒绝',
      );
    }
  }
