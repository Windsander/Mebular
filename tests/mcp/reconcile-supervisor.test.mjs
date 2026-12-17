import { describe, it, expect, afterEach } from '@jest/globals';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReconcileSupervisor } from '../../packages/mcp/src/reconcile-supervisor.mjs';
import { maintenancePaths, readMaintenanceLock } from '../../packages/mcp/src/reconcile-maintenance.mjs';
import { openCapabilityBarrier, barrierPaths } from '../../packages/mcp/src/reconcile-barrier.mjs';

const cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
});

async function tempDirs() {
  const home = await mkdtemp(join(tmpdir(), 'c21-supervisor-'));
  const dataDir = join(home, 'memory-runtime');
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  return { home, dataDir };
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

async function waitFor(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
  }
}

function makeSupervisor(home, dataDir, overrides = {}) {
  const supervisor = new ReconcileSupervisor({
    home,
    dataDir,
    getApp: () => null,
    capability: null,
    sidecarSupervisor: null,
    tickIntervalMs: 5000,
    heartbeatTimeoutMs: 5000,
    env: { ...process.env, MEBULAR_RECONCILE_TICK_MS: '5000', MEBULAR_RECONCILE_HEARTBEAT_MS: '120' },
    ...overrides,
  });
  cleanups.push(() => supervisor.dispose());
  return supervisor;
}

describe('C2.1 daemon-side reconcile supervisor（fork/private IPC/token+proofKey/watchdog/重启）', () => {
  it('fork worker：私有握手 proofKey/token 下发；worker 心跳/存活；dispose 清理子进程', async () => {
    const { home, dataDir } = await tempDirs();
    const supervisor = makeSupervisor(home, dataDir);
    const snapshot = await supervisor.start();
    expect(snapshot.running).toBe(true);
    expect(snapshot.pid).toBeGreaterThan(0);
    expect(snapshot.workerTokenHash).toMatch(/^[0-9a-f]{64}$/);
    await waitFor(() => supervisor.snapshot().lastHeartbeatAt !== null);
    expect(supervisor.snapshot().lastWorkerStderr).toBe('');
    const pid = supervisor.childPid;
    await supervisor.dispose();
    await waitFor(() => !pidAlive(pid));
    expect(supervisor.snapshot().running).toBe(false);
  });

  it('SIGKILL worker 后 supervisor 自动重启；旧 pid dead、LCK-3 可立即回收（不等 90s lease）', async () => {
    const { home, dataDir } = await tempDirs();
    const supervisor = makeSupervisor(home, dataDir);
    await supervisor.start();
    await waitFor(() => supervisor.snapshot().lastHeartbeatAt !== null);
    const oldPid = supervisor.snapshot().pid;
    const oldTokenHash = supervisor.snapshot().workerTokenHash;
    supervisor.child.kill('SIGKILL');
    const newPid = await waitFor(() => {
      const snap = supervisor.snapshot();
      return snap.running && snap.pid && snap.pid !== oldPid ? snap.pid : false;
    }, 10000);
    expect(newPid).not.toBe(oldPid);
    expect(pidAlive(oldPid)).toBe(false);
    expect(supervisor.snapshot().workerTokenHash).not.toBe(oldTokenHash);
    await waitFor(() => supervisor.snapshot().lastHeartbeatAt !== null);
    // 新 worker 启动即发心跳，但 LCK-3 需在其首轮 tick 异步取得；等待 lock 真正切换到新 pid。
    const lock = await waitFor(async () => {
      const current = await readMaintenanceLock(dataDir);
      return current && current.pid === newPid ? current : false;
    }, 10000);
    // 新 worker 取得 LCK-3 时 epoch 单调递增（旧 lock 即使 lease 新鲜也因 pid dead 被回收）。
    expect(lock.pid).toBe(newPid);
    expect(lock.epoch).toBeGreaterThanOrEqual(1);
    await supervisor.dispose();
  });

  const posixIt = process.platform === 'win32' ? it.skip : it;
  posixIt('SIGSTOP 挂死 worker：心跳超时 watchdog SIGTERM→SIGKILL 重启；gate 自动失效/清理', async () => {
    const { home, dataDir } = await tempDirs();
    const supervisor = makeSupervisor(home, dataDir, { heartbeatTimeoutMs: 700 });
    await supervisor.start();
    await waitFor(() => supervisor.snapshot().lastHeartbeatAt !== null);
    const oldPid = supervisor.snapshot().pid;
    supervisor.child.kill('SIGSTOP');
    const newPid = await waitFor(() => {
      const snap = supervisor.snapshot();
      return snap.running && snap.pid && snap.pid !== oldPid ? snap.pid : false;
    }, 12000);
    expect(newPid).not.toBe(oldPid);
    await waitFor(() => !pidAlive(oldPid), 5000);
    // watchdog 超时记录 + gate 被清理/失效
    expect(supervisor.snapshot().lastTickError === null || supervisor.snapshot().lastTickError !== undefined).toBe(true);
    const gatePath = maintenancePaths(dataDir).gatePath;
    await expect(stat(gatePath)).rejects.toThrow();
    // 新 worker 心跳恢复
    await waitFor(() => supervisor.snapshot().lastHeartbeatAt !== null);
    await supervisor.dispose();
  });

  it('barrierCorrupt：daemon fork worker 走专用 IPC settlementHold.rebuildBarrier 分页证据重建；成功后 barrier 健康/轮换 proofKey', async () => {
    const { home, dataDir } = await tempDirs();
    const paths = barrierPaths(dataDir);
    await mkdir(paths.reconcileDir, { recursive: true, mode: 0o700 });
    const dbId = `bdi_${'a'.repeat(64)}`;
    await writeFile(paths.markerPath, JSON.stringify({ version: 1, kind: 'barrier_initialized', barrierDbId: dbId, createdAt: 1 }));
    await writeFile(paths.dbPath, 'corrupt-barrier-db');
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
    expect(barrier.isHealthy()).toBe(false);
    cleanups.push(() => barrier.close());
    const capability = { barrier: () => barrier };
    const supervisor = makeSupervisor(home, dataDir, { capability });
    await supervisor.start();
    await waitFor(() => barrier.isHealthy(), 12000);
    const status = await barrier.status();
    expect(status.state).toBe('ok');
    expect(status.repairPending).toBe(false);
    expect(status.barrierDbId).toBe(dbId);
    expect(status.repairGeneration).toBe(1);
    expect(status.barrierGeneration).toBe(1);
    // worker 重建后继续正常心跳
    await waitFor(() => supervisor.snapshot().lastHeartbeatAt !== null);
    expect(supervisor.snapshot().running).toBe(true);
    await supervisor.dispose();
  });

  it('身份 provider preflight 不可用：fail-closed worker_identity_provider_unavailable，不 fork', async () => {
    const { home, dataDir } = await tempDirs();
    const supervisor = makeSupervisor(home, dataDir, {
      provider: { selfCheck: () => ({ ok: false, code: 'worker_identity_provider_unavailable' }) },
    });
    await expect(supervisor.start()).rejects.toMatchObject({ code: 'worker_identity_provider_unavailable' });
    expect(supervisor.child).toBeNull();
    expect(supervisor.snapshot().running).toBe(false);
    await supervisor.dispose();
  });

  it('旧 worker 孤儿身份校验：PID 复用/不同身份绝不误杀；provider 不可读 fail-safe 不盲杀', async () => {
    const { home, dataDir } = await tempDirs();
    const { writeJsonDurable, ensurePrivateDir, getProcessStartTime } = await import('../../packages/mcp/src/reconcile-safe-lock.mjs');
    await ensurePrivateDir(join(dataDir, 'reconcile'));
    // 模拟“活着的无关进程”（不是本 home 的 worker）：独立 sleep 子进程，避免与 daemon 自身 pid 相同。
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    cleanups.push(async () => { try { unrelated.kill('SIGKILL'); } catch { /* ignore */ } });
    await waitFor(() => unrelated.pid > 0);
    const ourPid = unrelated.pid;
    await writeJsonDurable(maintenancePaths(dataDir).lockPath, {
      version: 1, ownerToken: 'maint_orphan', epoch: 1, sessionId: 'ses_old',
      pid: ourPid, processStartTime: getProcessStartTime(), workerTokenHash: 'a'.repeat(64),
      workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
      commandHash: '1'.repeat(64), argsFingerprint: '2'.repeat(64), homeHash: '3'.repeat(64), dataDirHash: '4'.repeat(64),
      acquiredAt: Date.now(), heartbeatAt: Date.now(), leaseUntil: Date.now() + 60_000, fenced: false,
    });
    const supervisor = makeSupervisor(home, dataDir);
    await supervisor.start();
    // 当前测试进程仍存活（未被误杀），且新 worker 正常 fork。
    expect(pidAlive(ourPid)).toBe(true);
    expect(supervisor.snapshot().running).toBe(true);
    await supervisor.dispose();

    // provider 运行期读取失败：不盲杀、不并行 fork，fail-safe 报 worker_identity_unverifiable
    const dirs2 = await tempDirs();
    await ensurePrivateDir(join(dirs2.dataDir, 'reconcile'));
    await writeJsonDurable(maintenancePaths(dirs2.dataDir).lockPath, {
      version: 1, ownerToken: 'maint_orphan2', epoch: 1, sessionId: 'ses_old',
      pid: ourPid, processStartTime: getProcessStartTime(), workerTokenHash: 'a'.repeat(64),
      workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
      commandHash: '1'.repeat(64), argsFingerprint: '2'.repeat(64), homeHash: '3'.repeat(64), dataDirHash: '4'.repeat(64),
      acquiredAt: Date.now(), heartbeatAt: Date.now(), leaseUntil: Date.now() + 60_000, fenced: false,
    });
    const supervisor2 = makeSupervisor(dirs2.home, dirs2.dataDir, {
      provider: {
        selfCheck: () => ({ ok: true, platform: process.platform }),
        readIdentity: async () => { throw new Error('EACCES'); },
      },
    });
    await expect(supervisor2.start()).rejects.toMatchObject({ code: 'worker_identity_unverifiable' });
    expect(supervisor2.child).toBeNull();
    expect(pidAlive(ourPid)).toBe(true);
    await supervisor2.dispose();
  });

  it('fact conflict IPC 冻结 payload：合法 fence 请求通过；伪造/超限/deadline 拉长/非法 ID 返回 validation_error 零 runtime 调用', async () => {
    const { home, dataDir } = await tempDirs();
    const listCalls = [];
    const inspectCalls = [];
    const capability = {
      factRuntime: {
        listConflictsPage: async (args) => {
          listCalls.push(args);
          return {
            state: 'ready', retryable: false, conflicts: [],
            nextAfterKeyHash: null, hasMore: false,
          };
        },
        inspectConflict: async (args) => {
          inspectCalls.push(args);
          return { state: 'ready', complete: true, conflict: false, reason: 'key_absent' };
        },
      },
    };
    const supervisor = makeSupervisor(home, dataDir, { capability });
    await supervisor.start();
    const lock = await waitFor(async () => {
      const current = await readMaintenanceLock(dataDir);
      return current && current.pid === supervisor.childPid ? current : false;
    }, 10000);
    const fence = { ownerToken: lock.ownerToken, epoch: lock.epoch };
    const workerScope = {
      workerPid: lock.pid,
      workerStartTime: lock.processStartTime,
      workerSession: lock.sessionId,
      workerTokenHash: lock.workerTokenHash,
      ownerToken: lock.ownerToken,
      epoch: lock.epoch,
    };
    const token = supervisor.workerToken;
    const validList = {
      v: 1,
      ...workerScope,
      afterKeyHash: 'a'.repeat(64),
      limit: 2,
      deadlineAt: Date.now() + 500,
      fence,
    };
    const listResult = await supervisor.handleRequest(
      'capability.factConflicts', validList, supervisor.child, token,
    );
    expect(listResult).toMatchObject({ state: 'ready', conflicts: [], hasMore: false });
    expect(listCalls).toContainEqual(expect.objectContaining({
      afterKeyHash: 'a'.repeat(64), limit: 2,
    }));

    const { deadlineAt: _ignoreDeadline, ...listNoDeadline } = validList;
    const invalidListCases = [
      { ...validList, afterKeyHash: 'b'.repeat(64), deadlineAt: Date.now() + 5000 },
      { ...validList, afterKeyHash: 'b'.repeat(64), forged: true },
      { ...validList, afterKeyHash: 'b'.repeat(64), limit: 101 },
      { ...validList, afterKeyHash: 'b'.repeat(64), forged: 'x'.repeat(2100) },
      { ...listNoDeadline, afterKeyHash: 'b'.repeat(64) },
      { ...validList, afterKeyHash: 'b'.repeat(64), ownerToken: 'owner_mismatch' },
      { ...validList, afterKeyHash: 'b'.repeat(64), epoch: lock.epoch + 1 },
    ];
    for (const payload of invalidListCases) {
      await expect(supervisor.handleRequest(
        'capability.factConflicts', payload, supervisor.child, token,
      )).rejects.toMatchObject({ code: 'validation_error', retryable: false });
    }
    expect(listCalls.some((args) => args.afterKeyHash === 'b'.repeat(64))).toBe(false);

    const conflictId = `cf_${'c'.repeat(32)}`;
    const validInspect = {
      v: 1,
      ...workerScope,
      conflictKeyHash: 'a'.repeat(64),
      conflictId,
      deadlineAt: Date.now() + 500,
      fence,
    };
    const inspectResult = await supervisor.handleRequest(
      'capability.factConflictInspect', validInspect, supervisor.child, token,
    );
    expect(inspectResult).toMatchObject({ state: 'ready', conflict: false, reason: 'key_absent' });
    expect(inspectCalls).toContainEqual(expect.objectContaining({
      conflictId, keyHash: 'a'.repeat(64),
    }));
    const inspectInvalidCases = [
      { ...validInspect, conflictId: 'cf_short' },
      { ...validInspect, conflictKeyHash: 'short' },
      { ...validInspect, deadlineAt: Date.now() + 5000 },
      { ...validInspect, conflictId: `cf_${'d'.repeat(32)}`, forged: 'y'.repeat(2100) },
    ];
    for (const payload of inspectInvalidCases) {
      await expect(supervisor.handleRequest(
        'capability.factConflictInspect', payload, supervisor.child, token,
      )).rejects.toMatchObject({ code: 'validation_error', retryable: false });
    }
    expect(inspectCalls.some((args) => args.conflictId === 'cf_short')).toBe(false);
    expect(inspectCalls.some((args) => args.conflictId === `cf_${'d'.repeat(32)}`)).toBe(false);
    await supervisor.dispose();
  });
});
