import { describe, it, expect, afterEach } from '@jest/globals';
import { spawn as realSpawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryRuntimeSupervisor } from '../../packages/mcp/src/memory-runtime-supervisor.mjs';
import { ReconcileSupervisor } from '../../packages/mcp/src/reconcile-supervisor.mjs';
import { maintenancePaths, evaluateMaintenanceGate } from '../../packages/mcp/src/reconcile-maintenance.mjs';
import { getProcessStartTime, sha256Hex, writeJsonDurable, pidAlive } from '../../packages/mcp/src/reconcile-safe-lock.mjs';

const FAKE = fileURLToPath(new URL('./fixtures/memory-runtime-fake-sidecar.mjs', import.meta.url));
const cleanups = [];
const dirs = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'c21-sidecar-gate-'));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()().catch(() => undefined);
  while (dirs.length) await rm(dirs.pop(), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
});
async function waitFor(check, { timeoutMs = 8000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error('waitFor timeout');
    await new Promise((resolvePromise) => setTimeout(resolvePromise, intervalMs));
  }
}
async function writeCapabilityToken(home, token = 'capability-secret-token') {
  const dir = join(home, 'memory-runtime');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, 'capability-token'), JSON.stringify({
    version: 1, token, issuedAt: Date.now(), expiresAt: 0, mcpPid: process.pid,
  }), { mode: 0o600 });
  return token;
}
function enabledConfig() {
  return {
    memoryRuntime: {
      enabled: true,
      command: FAKE,
      startTimeoutMs: 3000,
    },
  };
}
function envFor(home) {
  return { MEBULAR_HOME: home, PATH: '' };
}
async function writeLiveMaintenanceGate(dataDir, overrides = {}) {
  const paths = maintenancePaths(dataDir);
  await mkdir(paths.reconcileDir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  const record = {
    version: 1,
    ownerToken: 'maint_test_owner',
    epoch: 1,
    sessionId: 'ses_test',
    pid: process.pid,
    processStartTime: getProcessStartTime(),
    workerTokenHash: sha256Hex('worker-token'),
    workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
    commandHash: '1'.repeat(64),
    argsFingerprint: '2'.repeat(64),
    homeHash: '3'.repeat(64),
    dataDirHash: '4'.repeat(64),
    acquiredAt: now,
    heartbeatAt: now,
    leaseUntil: now + 60_000,
    fenced: false,
    ...overrides.lock,
  };
  const gate = {
    version: 1,
    ownerToken: record.ownerToken,
    epoch: record.epoch,
    sessionId: record.sessionId,
    workerPid: record.pid,
    workerStartTime: record.processStartTime,
    workerTokenHash: record.workerTokenHash,
    confirmedAt: now,
    updatedAt: now,
    ...overrides.gate,
  };
  await writeJsonDurable(paths.lockPath, record);
  await writeJsonDurable(paths.gatePath, gate);
  return { record, gate, paths };
}

async function makeReconcileStub(home, dataDir) {
  return new ReconcileSupervisor({
    home,
    dataDir,
    getApp: () => null,
    capability: null,
    sidecarSupervisor: null,
    tickIntervalMs: 60_000,
    now: () => Date.now(),
  });
}

describe('C2.1 supervisor maintenance gate -> MemoryRuntimeSupervisor auto-start/restart', () => {
  it('LCK-3 live + gate 有效：自动启动被阻断（不 spawn、state degraded/maintenance_active）；gate 清除后自动恢复 ready', async () => {
    const home = await tempDir();
    const dataDir = join(home, 'memory-runtime');
    await writeCapabilityToken(home);
    const reconcile = await makeReconcileStub(home, dataDir);
    const { record, gate, paths } = await writeLiveMaintenanceGate(dataDir);
    expect(evaluateMaintenanceGate({ dataDir, lock: record, gate, now: Date.now() })).toBe(true);
    expect(await reconcile.canAutoStartSidecar()).toBe(false);
    let spawns = 0;
    const supervisor = new MemoryRuntimeSupervisor({
      home,
      config: () => enabledConfig(),
      env: envFor(home),
      now: Date.now,
      restartOnFailure: true,
      restartBackoffMs: 50,
      maintenanceGate: () => reconcile.canAutoStartSidecar(),
      maintenanceGateRetryMs: 80,
      spawnImpl: (...args) => {
        spawns += 1;
        return realSpawn(...args);
      },
    });
    cleanups.push(() => supervisor.dispose());
    const blocked = await supervisor.start();
    expect(spawns).toBe(0);
    expect(blocked.state).toBe('degraded');
    expect(blocked.error?.code).toBe('maintenance_active');
    // 仍被阻断期间保持不 spawn
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
    expect(spawns).toBe(0);
    // 释放 gate/lock 后由 supervisor gate retry 自动启动并 ready
    await rm(paths.lockPath, { force: true });
    await rm(paths.gatePath, { force: true });
    await waitFor(() => spawns >= 1 && supervisor.snapshot().state === 'ready');
    expect(supervisor.snapshot().pid).toBeGreaterThan(0);
    await supervisor.stop({ includeAttached: true }).catch(() => undefined);
  });

  it('自动重启路径同样被 maintenance gate 阻断；gate clear 后恢复重启', async () => {
    const home = await tempDir();
    const dataDir = join(home, 'memory-runtime');
    await writeCapabilityToken(home);
    const reconcile = await makeReconcileStub(home, dataDir);
    let spawns = 0;
    const supervisor = new MemoryRuntimeSupervisor({
      home,
      config: () => enabledConfig(),
      env: envFor(home),
      now: Date.now,
      restartOnFailure: true,
      restartBackoffMs: 50,
      maxRestartsInWindow: 5,
      maintenanceGate: () => reconcile.canAutoStartSidecar(),
      maintenanceGateRetryMs: 80,
      spawnImpl: (...args) => {
        spawns += 1;
        return realSpawn(...args);
      },
    });
    cleanups.push(() => supervisor.dispose());
    await supervisor.start();
    await waitFor(() => supervisor.snapshot().state === 'ready' && spawns === 1);
    const childPid = supervisor.snapshot().pid;
    const { paths } = await writeLiveMaintenanceGate(dataDir);
    // 模拟 sidecar 崩溃：自动重启重新进入 #startOnce，应被 gate 阻断不 spawn。
    supervisor.child.kill('SIGKILL');
    await waitFor(() => !pidAlive(childPid));
    await waitFor(() => supervisor.snapshot().error?.code === 'maintenance_active');
    expect(spawns).toBe(1);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
    expect(spawns).toBe(1);
    // gate 清除 → 自动恢复重启 ready
    await rm(paths.lockPath, { force: true });
    await rm(paths.gatePath, { force: true });
    await waitFor(() => spawns >= 2 && supervisor.snapshot().state === 'ready');
  });

  it('fenced lock / dead pid / lease 过期时 gate 动态失效（不永久卡住 sidecar 启动）', async () => {
    const home = await tempDir();
    const dataDir = join(home, 'memory-runtime');
    const reconcile = await makeReconcileStub(home, dataDir);
    const first = await writeLiveMaintenanceGate(dataDir);
    expect(await reconcile.canAutoStartSidecar()).toBe(false);
    // 显式 fenced → 立即允许
    await writeJsonDurable(first.paths.lockPath, { ...first.record, fenced: true, revokedAt: Date.now() });
    expect(await reconcile.canAutoStartSidecar()).toBe(true);
    // 恢复 live 后 lease 过期 → 允许
    await writeJsonDurable(first.paths.lockPath, { ...first.record, leaseUntil: Date.now() - 1 });
    expect(await reconcile.canAutoStartSidecar()).toBe(true);
    // 恢复 live lease 但 pid dead → 立即允许（不等 90s lease）
    await writeJsonDurable(first.paths.lockPath, {
      ...first.record,
      pid: 999_999_999,
      processStartTime: 1,
      leaseUntil: Date.now() + 60_000,
    });
    expect(await reconcile.canAutoStartSidecar()).toBe(true);
    // gate 缺失但 worker pid 活/lease 新鲜 → 仍保守阻断（supervisor 不自动启动）
    await writeJsonDurable(first.paths.lockPath, first.record);
    await rm(first.paths.gatePath, { force: true });
    expect(await reconcile.canAutoStartSidecar()).toBe(false);
    // P1-6：live LCK-3 下 gate 与 lock 身份不匹配仍必须 fail-closed 阻断（不自动启动 sidecar）
    await writeJsonDurable(first.paths.gatePath, { ...first.gate, ownerToken: 'other' });
    expect(await reconcile.canAutoStartSidecar()).toBe(false);
  });
});
