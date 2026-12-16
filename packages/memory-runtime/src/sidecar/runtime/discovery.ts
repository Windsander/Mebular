// Sidecar 启动期 discovery 暂存/发布/回滚/清理控制器。
import { randomUUID } from 'node:crypto';
import { readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { type SidecarDiscovery, type SidecarMode, type SidecarState, clearDiscovery, readDiscovery, touchDiscovery, writeDiscovery } from '../discovery.js';
import { PROCESS_START_TIME, PROCESS_START_TOLERANCE_MS, type StartSidecarOptions, isProcessAlive, processStartTimeOfPid } from './types.js';

export function readyTempFilename(
  discoveryPath: string,
  startedAt: number,
): string {
  // 文件名携带 pid + processStartTime + startedAt：PID 复用后旧代临时文件可区分清理，
  // 同进程其他 live 实例（同 pid/processStartTime、不同 startedAt）保持不动。
  return `${discoveryPath}.ready-${process.pid}-${PROCESS_START_TIME}-${startedAt}-${randomUUID()}.tmp`;
}

export interface ReadyTempIdentity {
  pid: number;
  processStartTime: number | null;
  startedAt: number;
}

export function parseReadyTempIdentity(rest: string): ReadyTempIdentity | null {
  const tokens = rest.split('-');
  if (tokens.length < 3) return null;
  const pid = Number(tokens[0]);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  // 新格式：<pid>-<processStartTime>-<startedAt>-<uuid 5 段>（总计 8 段）。
  if (tokens.length >= 8) {
    const processStartTime = Number(tokens[1]);
    const startedAt = Number(tokens[2]);
    if (Number.isFinite(processStartTime) && Number.isFinite(startedAt)) {
      return { pid, processStartTime, startedAt };
    }
  }
  // 旧格式：<pid>-<startedAt>-<suffix>（无 processStartTime，保守处理）。
  const startedAt = Number(tokens[1]);
  if (!Number.isFinite(startedAt)) return null;
  return { pid, processStartTime: null, startedAt };
}

export function readyTempShouldRemove(
  identity: ReadyTempIdentity,
  currentStartedAt: number,
): boolean {
  const { pid, processStartTime, startedAt } = identity;
  if (pid === process.pid) {
    if (processStartTime === null) {
      // 旧格式无法区分 PID 复用与同进程其他 live 实例：只清理本实例。
      return startedAt === currentStartedAt;
    }
    // 同进程但不同 processStartTime：旧 PID 复用留下的死进程临时文件。
    if (Math.abs(processStartTime - PROCESS_START_TIME) > PROCESS_START_TOLERANCE_MS) return true;
    // 同进程同 processStartTime：仅清理当前 startedAt 本实例，保留其他 live 实例。
    return startedAt === currentStartedAt;
  }
  if (!isProcessAlive(pid)) return true;
  if (processStartTime === null) return false;
  const actual = processStartTimeOfPid(pid);
  if (actual === null) return false;
  // 活 PID 但启动时间不匹配：原 creator 已死且 PID 被复用，临时文件可清理。
  return Math.abs(actual - processStartTime) > PROCESS_START_TOLERANCE_MS;
}

/** 清理本实例或死 PID/PID 复用遗留的 staged ready discovery 临时文件。 */
export async function cleanupStaleReadyDiscoveryTemps(
  discoveryPath: string,
  startedAt: number,
): Promise<void> {
  const dir = dirname(discoveryPath);
  const base = basename(discoveryPath);
  const prefix = `${base}.ready-`;
  const entries = await readdir(dir).catch(() => [] as string[]);
  for (const name of entries) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
    const identity = parseReadyTempIdentity(name.slice(prefix.length, -4));
    if (!identity) continue;
    if (readyTempShouldRemove(identity, startedAt)) {
      await rm(join(dir, name), { force: true }).catch(() => undefined);
    }
  }
}

export interface StartupDiscoveryControllerDeps {
  discoveryPath: string;
  startedAt: number;
  discoveryFault?: StartSidecarOptions['discoveryFault'];
  discovery: SidecarDiscovery;
  isStopping: () => boolean;
  getEpoch: () => number;
  onOwnRollback: () => void;
  makeDiscovery: (mode: SidecarMode, state: SidecarState, isDegraded: boolean) => SidecarDiscovery;
}

export interface StartupDiscoveryController {
  ownsDiscovery: (current: SidecarDiscovery | null) => boolean;
  rollbackOwnDiscovery: () => Promise<boolean>;
  publishDiscovery: (
    mode: SidecarMode,
    state: SidecarState,
    isDegraded: boolean,
    options?: { create?: boolean },
  ) => Promise<boolean>;
  stageReadyDiscovery: (
    isDegraded: boolean,
    options: { create: boolean },
  ) => Promise<{ commit: () => Promise<boolean>; abort: () => Promise<void> } | null>;
  touchDiscoveryGuarded: (
    touchOptions: Parameters<typeof touchDiscovery>[1],
  ) => Promise<boolean>;
}

export function createDiscoveryController({
  discoveryPath,
  startedAt,
  discoveryFault,
  discovery,
  isStopping,
  getEpoch,
  onOwnRollback,
  makeDiscovery,
}: StartupDiscoveryControllerDeps): StartupDiscoveryController {
  let discoveryTail: Promise<void> = Promise.resolve();
  const ownsDiscovery = (current: SidecarDiscovery | null) => current !== null
    && current.pid === process.pid
    && current.startedAt === startedAt;
  const withDiscoveryLock = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = discoveryTail.then(operation, operation);
    discoveryTail = run.then(() => undefined, () => undefined);
    return run;
  };
  const rollbackOwnDiscovery = async (): Promise<boolean> => {
    const current = await readDiscovery(discoveryPath).catch(() => null);
    if (current && ownsDiscovery(current)) {
      const cleared = await clearDiscovery(discoveryPath, { pid: process.pid, startedAt })
        .catch(() => false);
      if (cleared) onOwnRollback();
      return cleared;
    }
    return false;
  };
  const publishDiscovery = async (
    mode: SidecarMode,
    state: SidecarState,
    isDegraded: boolean,
    { create = true }: { create?: boolean } = {},
  ): Promise<boolean> => {
    const epoch = getEpoch();
    return await withDiscoveryLock(async () => {
      if (isStopping() || epoch !== getEpoch()) return false;
      const current = await readDiscovery(discoveryPath);
      if (current && !ownsDiscovery(current)) return false;
      if (!current && !create) return false;
      const next = makeDiscovery(mode, state, isDegraded);
      await discoveryFault?.('publish-before-write');
      if (isStopping() || epoch !== getEpoch()) return false;
      // hook 可能在等待期间删除/替换 discovery：create:false 不得重建缺失文件。
      const beforeWrite = await readDiscovery(discoveryPath).catch(() => null);
      if (beforeWrite && !ownsDiscovery(beforeWrite)) return false;
      if (!beforeWrite && !create) return false;
      let written = false;
      let committed = false;
      try {
        await writeDiscovery(discoveryPath, next);
        written = true;
        await discoveryFault?.('publish-after-write');
        if (isStopping() || epoch !== getEpoch()) {
          // 晚到 ready write：停止/新代际已开始，finally rollback 撤销 owned discovery。
          return false;
        }
        // post-write hook 删除/替换了本实例 discovery：视为撤销/失配，不提交 ready。
        const afterWrite = await readDiscovery(discoveryPath).catch(() => null);
        if (!afterWrite || !ownsDiscovery(afterWrite)) return false;
        Object.assign(discovery, next);
        committed = true;
        return true;
      } finally {
        // 包括 post-write hook 抛错/epoch 变化：未提交的 owned discovery 必须撤销。
        if (written && !committed) await rollbackOwnDiscovery();
      }
    });
  };
  /**
   * 为 immersive:ready 发布准备临时文件并运行 publish hooks/校验，但 commit 前不触碰真实
   * discovery（外部始终看到旧 mcp 基线或缺失）。commit 仅在 activate 成功后原子 rename。
   */
  const stageReadyDiscovery = async (
    isDegraded: boolean,
    { create }: { create: boolean },
  ): Promise<{
    commit: () => Promise<boolean>;
    abort: () => Promise<void>;
  } | null> => {
    const epoch = getEpoch();
    const staged = await withDiscoveryLock(async () => {
      if (isStopping() || epoch !== getEpoch()) return null;
      const current = await readDiscovery(discoveryPath).catch(() => null);
      if (current && !ownsDiscovery(current)) return null;
      if (!current && !create) return null;
      const initialOwned = current !== null;
      const next = makeDiscovery('immersive', 'ready', isDegraded);
      const tempPath = readyTempFilename(discoveryPath, startedAt);
      let tempWritten = false;
      let keepTemp = false;
      try {
        await discoveryFault?.('publish-before-write');
        if (isStopping() || epoch !== getEpoch()) return null;
        // hook 可能在等待期间删除/替换 discovery：create:false 不得重建缺失文件。
        const beforeWrite = await readDiscovery(discoveryPath).catch(() => null);
        if (beforeWrite && !ownsDiscovery(beforeWrite)) return null;
        if (!beforeWrite && !create) return null;
        await writeDiscovery(tempPath, next);
        tempWritten = true;
        await discoveryFault?.('publish-after-write');
        if (isStopping() || epoch !== getEpoch()) return null;
        // 真实 discovery 路径在 commit 前保持基线：缺失/被替换视为撤销/失配，不提交 ready。
        const afterWrite = await readDiscovery(discoveryPath).catch(() => null);
        if (afterWrite) {
          if (!ownsDiscovery(afterWrite)) return null;
        } else if (initialOwned) {
          return null;
        }
        keepTemp = true;
        return { next, tempPath, initialOwned };
      } finally {
        if (tempWritten && !keepTemp) {
          await rm(tempPath, { force: true }).catch(() => undefined);
          // 与旧 publishDiscovery 失败回滚一致：未提交的 owned discovery 撤销为空。
          await rollbackOwnDiscovery().catch(() => false);
        }
      }
    });
    if (!staged) return null;
    let committed = false;
    let aborted = false;
    const abort = async (): Promise<void> => {
      if (committed || aborted) return;
      aborted = true;
      await rm(staged.tempPath, { force: true }).catch(() => undefined);
      await rollbackOwnDiscovery().catch(() => false);
    };
    const commit = async (): Promise<boolean> => {
      if (committed) return true;
      if (aborted) return false;
      const ok = await withDiscoveryLock(async () => {
        if (isStopping() || epoch !== getEpoch()) {
          await rm(staged.tempPath, { force: true }).catch(() => undefined);
          await rollbackOwnDiscovery().catch(() => false);
          return false;
        }
        const current = await readDiscovery(discoveryPath).catch(() => null);
        if (current && !ownsDiscovery(current)) {
          await rm(staged.tempPath, { force: true }).catch(() => undefined);
          return false;
        }
        if (staged.initialOwned && (!current || !ownsDiscovery(current))) {
          await rm(staged.tempPath, { force: true }).catch(() => undefined);
          await rollbackOwnDiscovery().catch(() => false);
          return false;
        }
        try {
          await rename(staged.tempPath, discoveryPath);
          committed = true;
          Object.assign(discovery, staged.next);
          return true;
        } catch {
          await rm(staged.tempPath, { force: true }).catch(() => undefined);
          await rollbackOwnDiscovery().catch(() => false);
          return false;
        }
      });
      if (!ok) aborted = true;
      return ok;
    };
    return { commit, abort };
  };
  const touchDiscoveryGuarded = async (
    touchOptions: Parameters<typeof touchDiscovery>[1],
  ): Promise<boolean> => {
    const epoch = getEpoch();
    return await withDiscoveryLock(async () => {
      if (isStopping() || epoch !== getEpoch()) return false;
      await discoveryFault?.('touch-before-write');
      if (isStopping() || epoch !== getEpoch()) return false;
      let written = false;
      let committed = false;
      try {
        const touched = await touchDiscovery(discoveryPath, touchOptions);
        written = touched;
        await discoveryFault?.('touch-after-write');
        if (isStopping() || epoch !== getEpoch()) return false;
        committed = true;
        return touched;
      } finally {
        if (written && !committed) await rollbackOwnDiscovery();
      }
    });
  };
  return {
    ownsDiscovery,
    rollbackOwnDiscovery,
    publishDiscovery,
    stageReadyDiscovery,
    touchDiscoveryGuarded,
  };
}
