import { describe, it, expect, afterEach } from '@jest/globals';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acquireMaintenanceLease,
  clearMaintenanceGate,
  computeWorkerIdentityHashes,
  confirmMaintenanceGate,
  createProcessIdentityProvider,
  evaluateMaintenanceGate,
  maintenancePaths,
  processIdentityMatchesRecord,
  readMaintenanceEpoch,
  readMaintenanceLock,
  readMaintenanceGate,
  sessionValid,
  MaintenanceFenceError,
} from '../../packages/mcp/src/reconcile-maintenance.mjs';
import {
  acquireSafeLock,
  sha256Hex,
  writeJsonDurable,
} from '../../packages/mcp/src/reconcile-safe-lock.mjs';

const MODULE_URL = new URL('../../packages/mcp/src/reconcile-maintenance.mjs', import.meta.url).href;
const cleanups = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'c21-maint-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
});

const BASE_IDENTITY = {
  workerTokenHash: sha256Hex('worker-token-1'),
  workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
  commandHash: '1'.repeat(64),
  argsFingerprint: '2'.repeat(64),
  homeHash: '3'.repeat(64),
  dataDirHash: '4'.repeat(64),
};

async function lease(dataDir, overrides = {}) {
  return acquireMaintenanceLease({
    dataDir,
    sessionId: overrides.sessionId ?? 'ses_worker_1',
    workerTokenHash: overrides.workerTokenHash ?? BASE_IDENTITY.workerTokenHash,
    workerEntry: BASE_IDENTITY.workerEntry,
    commandHash: BASE_IDENTITY.commandHash,
    argsFingerprint: BASE_IDENTITY.argsFingerprint,
    homeHash: BASE_IDENTITY.homeHash,
    dataDirHash: BASE_IDENTITY.dataDirHash,
    now: overrides.now ?? (() => Date.now()),
    leaseMs: overrides.leaseMs ?? 90_000,
    guardTimeoutMs: overrides.guardTimeoutMs ?? 200,
    ...overrides,
  });
}

describe('C2.1 LCK-3 maintenance lease / guard / epoch / heartbeat / fencing / gate', () => {
  it('acquire→心跳续租→release：epoch 单调持久不回退；第二实例 lease_active 让位', async () => {
    const dataDir = await tempDir();
    let now = 1_000_000;
    const first = await lease(dataDir, { now: () => now, leaseMs: 90_000 });
    expect(first.acquired).toBe(true);
    const session1 = first.session;
    expect(session1.epoch).toBe(1);
    let lock = await readMaintenanceLock(dataDir);
    expect(lock).toMatchObject({
      version: 1, ownerToken: session1.ownerToken, epoch: 1, sessionId: 'ses_worker_1',
      pid: process.pid, fenced: false, leaseUntil: 1_000_000 + 90_000,
    });
    expect(lock.workerTokenHash).toBe(BASE_IDENTITY.workerTokenHash);
    expect(await readMaintenanceEpoch(dataDir)).toBe(1);
    const second = await lease(dataDir, { now: () => now });
    expect(second.acquired).toBe(false);
    expect(second.reason).toBe('lease_active');
    expect((await readMaintenanceLock(dataDir)).ownerToken).toBe(session1.ownerToken);

    now += 15_000;
    expect(await session1.heartbeat({ now })).toBe(true);
    lock = await readMaintenanceLock(dataDir);
    expect(lock.leaseUntil).toBe(now + 90_000);
    expect(lock.heartbeatAt).toBe(now);

    expect(await session1.release()).toBe(true);
    expect(await readMaintenanceLock(dataDir)).toBeNull();
    expect(await readMaintenanceEpoch(dataDir)).toBe(1);
    const third = await lease(dataDir, { now: () => now });
    expect(third.acquired).toBe(true);
    expect(third.session.epoch).toBe(2);
    expect(await readMaintenanceEpoch(dataDir)).toBe(2);
    await third.session.release();
  });

  it('lease 过期 heartbeat/assert 绝不续租复活；新 acquire 接管 epoch+1；旧 session 晚到写被 fence', async () => {
    const dataDir = await tempDir();
    let now = 2_000_000;
    const first = await lease(dataDir, { now: () => now, leaseMs: 1000 });
    expect(first.acquired).toBe(true);
    const oldSession = first.session;
    const before = await readMaintenanceLock(dataDir);
    now += 1001;
    expect(await oldSession.heartbeat({ now })).toBe(false);
    const after = await readMaintenanceLock(dataDir);
    expect(after.leaseUntil).toBe(before.leaseUntil);
    expect(after.heartbeatAt).toBe(before.heartbeatAt);
    expect(oldSession.fenced).toBe(true);
    await expect(oldSession.assert({ now })).rejects.toMatchObject({ code: 'maintenance_fence_failed' });
    expect(await oldSession.heartbeat({ now: now + 1 })).toBe(false);

    // 新 worker takeover（即使旧 pid 仍活，lease 过期即 stale）
    const second = await lease(dataDir, {
      now: () => now,
      leaseMs: 90_000,
      sessionId: 'ses_worker_2',
      workerTokenHash: sha256Hex('worker-token-2'),
    });
    expect(second.acquired).toBe(true);
    expect(second.session.epoch).toBe(2);
    expect(await oldSession.release()).toBe(false);
    const current = await readMaintenanceLock(dataDir);
    expect(current.ownerToken).toBe(second.session.ownerToken);
    expect(current.epoch).toBe(2);
    await expect(oldSession.assert({ now })).rejects.toBeInstanceOf(MaintenanceFenceError);
    await second.session.assert({ now });
    await second.session.release();
  });

  it('assert 提交前安全余量：不足 5s 经 maintenance.guard 续租；成功续租后有效', async () => {
    const dataDir = await tempDir();
    let now = 3_000_000;
    const acquired = await lease(dataDir, { now: () => now, leaseMs: 6000 });
    const session = acquired.session;
    expect((await readMaintenanceLock(dataDir)).leaseUntil).toBe(3_006_000);
    await session.assert({ now: now + 400 }); // remaining 5600 > 5000 不续租
    expect((await readMaintenanceLock(dataDir)).leaseUntil).toBe(3_006_000);
    await session.assert({ now: now + 1500 }); // remaining 4500 <= 5000 → 续租
    const renewed = await readMaintenanceLock(dataDir);
    expect(renewed.leaseUntil).toBe(now + 1500 + 6000);
    // 续租失败：fenced 后 assert 中止
    await session.fence('explicit');
    await expect(session.assert({ now: now + 1600 })).rejects.toMatchObject({ code: 'maintenance_fence_failed' });
    expect((await readMaintenanceLock(dataDir)).fenced).toBe(true);
    await session.release();
  });

  it('fence/revokedAt 使 gate 立即无效（不等 lease 过期）；owner finally/lease 过期 gate 自动失效', async () => {
    const dataDir = await tempDir();
    let now = 4_000_000;
    const acquired = await lease(dataDir, { now: () => now, leaseMs: 90_000 });
    const session = acquired.session;
    const lock = await readMaintenanceLock(dataDir);
    const gate = await confirmMaintenanceGate(dataDir, session, {
      workerPid: lock.pid,
      workerStartTime: lock.processStartTime,
      workerTokenHash: lock.workerTokenHash,
    }, now);
    expect(await readMaintenanceGate(dataDir)).toMatchObject({ ownerToken: session.ownerToken, epoch: 1 });
    expect(evaluateMaintenanceGate({ dataDir, lock, gate, now: now + 10 })).toBe(true);
    // 动态 lease 过期无效（不依赖缓存快照）
    expect(evaluateMaintenanceGate({ dataDir, lock, gate, now: lock.leaseUntil })).toBe(false);
    // 显式 fence 写 lockRecord.fenced=true/revokedAt 后立即无效（lease 尚未过期）
    expect(await session.fence('tick_timeout')).toBe(true);
    const fencedLock = await readMaintenanceLock(dataDir);
    expect(fencedLock.fenced).toBe(true);
    expect(fencedLock.revokedAt).toBe(now);
    expect(evaluateMaintenanceGate({ dataDir, lock: fencedLock, gate, now: now + 1 })).toBe(false);
    await expect(session.assert({ now })).rejects.toMatchObject({ code: 'maintenance_fence_failed' });

    // 第二个 lease + gate：release/owner finally 后 gate 清理且无效
    now += 10;
    const second = await lease(dataDir, { now: () => now, sessionId: 'ses_2' });
    expect(second.acquired).toBe(true);
    const lock2 = await readMaintenanceLock(dataDir);
    const gate2 = await confirmMaintenanceGate(dataDir, second.session, {
      workerPid: lock2.pid,
      workerStartTime: lock2.processStartTime,
      workerTokenHash: lock2.workerTokenHash,
    }, now);
    expect(evaluateMaintenanceGate({ dataDir, lock: lock2, gate: gate2, now: now + 1 })).toBe(true);
    await second.session.release();
    expect(await readMaintenanceGate(dataDir)).toBeNull();
    expect(evaluateMaintenanceGate({ dataDir, lock: await readMaintenanceLock(dataDir), gate: gate2, now: now + 1 })).toBe(false);
  });

  it('maintenance.guard 使用 safe-lock：活 guard 持有者时 acquire skip（不抢占）；释放后可获取', async () => {
    const dataDir = await tempDir();
    const paths = maintenancePaths(dataDir);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(paths.reconcileDir, { recursive: true, mode: 0o700 });
    const guard = await acquireSafeLock(paths.guardPath, {
      ownerToken: 'mguard_live_test',
      kind: 'maintenance-guard',
      leaseMs: 30_000,
      timeoutMs: 500,
    });
    const skipped = await lease(dataDir, { guardTimeoutMs: 80 });
    expect(skipped.acquired).toBe(false);
    expect(skipped.reason).toBe('maintenance_guard_busy');
    expect(await readMaintenanceLock(dataDir)).toBeNull();
    await guard.release();
    const ok = await lease(dataDir, { guardTimeoutMs: 500 });
    expect(ok.acquired).toBe(true);
    await ok.session.release();
  });

  it('heartbeat guard busy：续租失败立即 fence/lost（不续 lease、后续 assert 拒绝）', async () => {
    const dataDir = await tempDir();
    const paths = maintenancePaths(dataDir);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(paths.reconcileDir, { recursive: true, mode: 0o700 });
    const held = await lease(dataDir);
    expect(held.acquired).toBe(true);
    const guard = await acquireSafeLock(paths.guardPath, {
      ownerToken: 'mguard_other_holder',
      kind: 'maintenance-guard',
      leaseMs: 30_000,
      timeoutMs: 1000,
    });
    const renewed = await held.session.heartbeat();
    expect(renewed).toBe(false);
    expect(held.session.fenced).toBe(true);
    expect(held.session.lost).toBe(true);
    expect(held.session.fenceError).toMatchObject({ reason: 'heartbeat_guard_busy' });
    await expect(held.session.assert()).rejects.toBeInstanceOf(MaintenanceFenceError);
    await guard.release();
  });

  it('真实多进程：子进程持有 LCK-3 → 父 acquire lease_active；SIGKILL 后按 pid dead 立即回收 epoch+1', async () => {
    const dataDir = await tempDir();
    const code = `
      import { acquireMaintenanceLease, createProcessIdentityProvider, computeWorkerIdentityHashes, canonicalizeArgv } from ${JSON.stringify(MODULE_URL)};
      import { sha256Hex } from ${JSON.stringify(new URL('../../packages/mcp/src/reconcile-safe-lock.mjs', import.meta.url).href)};
      const dataDir = process.env.C21_DATA_DIR;
      const provider = createProcessIdentityProvider();
      const self = provider.readProcess(process.pid);
      const argv = self?.argv ?? canonicalizeArgv(process.argv);
      const hashes = computeWorkerIdentityHashes({ execPath: argv[0] ?? process.execPath, argv, workerEntry: 'packages/mcp/src/reconcile-worker.mjs', home: process.env.C21_HOME, dataDir });
      const result = await acquireMaintenanceLease({
        dataDir, sessionId: 'ses_child', workerTokenHash: sha256Hex('child-token'),
        workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
        commandHash: hashes.commandHash, argsFingerprint: hashes.argsFingerprint,
        homeHash: hashes.homeHash, dataDirHash: hashes.dataDirHash,
        now: () => Date.now(), leaseMs: 90000,
      });
      if (result.acquired) {
        process.stdout.write('ACQUIRED\\n');
        setInterval(() => { void result.session.heartbeat(); }, 1000);
      } else {
        process.stdout.write('BUSY:' + result.reason + '\\n');
        process.exit(0);
      }
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, C21_DATA_DIR: dataDir, C21_HOME: join(dataDir, 'home') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    cleanups.push(async () => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    });
    const output = await new Promise((resolvePromise, rejectPromise) => {
      let buf = '';
      const timer = setTimeout(() => rejectPromise(new Error(`child timeout: ${buf}`)), 10_000);
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString();
        if (buf.includes('ACQUIRED') || buf.includes('BUSY:')) {
          clearTimeout(timer);
          resolvePromise(buf);
        }
      });
      child.stderr.on('data', (chunk) => { buf += chunk.toString(); });
      child.on('exit', (code) => {
        if (!buf.includes('ACQUIRED')) {
          clearTimeout(timer);
          rejectPromise(new Error(`child exited ${code}: ${buf}`));
        }
      });
    });
    expect(output).toContain('ACQUIRED');
    const lockChild = await readMaintenanceLock(dataDir);
    expect(lockChild.pid).toBe(child.pid);
    expect(lockChild.epoch).toBe(1);
    const busy = await lease(dataDir, { sessionId: 'ses_parent' });
    expect(busy.acquired).toBe(false);
    expect(busy.reason).toBe('lease_active');
    // kill -9：pid dead 立即 stale，无需等 90s lease。
    child.kill('SIGKILL');
    await new Promise((resolvePromise) => child.on('exit', resolvePromise));
    const takeover = await lease(dataDir, { sessionId: 'ses_parent', now: () => Date.now(), leaseMs: 90_000 });
    expect(takeover.acquired).toBe(true);
    expect(takeover.session.epoch).toBe(2);
    expect((await readMaintenanceLock(dataDir)).ownerToken).toBe(takeover.session.ownerToken);
    await takeover.session.release();
  });

  it('worker 身份 provider：selfCheck、身份 hash 规范化、匹配/篡改不一致', async () => {
    const dataDir = await tempDir();
    const home = join(dataDir, 'home');
    const provider = createProcessIdentityProvider();
    const preflight = provider.selfCheck();
    expect(preflight.ok).toBe(true);
    if (!preflight.ok) return;
    const own = provider.readProcess(process.pid);
    expect(own?.pid).toBe(process.pid);
    expect(Array.isArray(own.argv)).toBe(true);
    const hashes = computeWorkerIdentityHashes({
      execPath: own.argv[0],
      argv: own.argv,
      workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
      home,
      dataDir,
    });
    const lock = {
      version: 1,
      ownerToken: 'maint_1', epoch: 1, sessionId: 'ses_1',
      pid: process.pid, processStartTime: own.processStartTime,
      workerTokenHash: sha256Hex('tok'),
      workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
      ...hashes,
      acquiredAt: Date.now(), heartbeatAt: Date.now(), leaseUntil: Date.now() + 60_000,
      fenced: false,
    };
    expect(processIdentityMatchesRecord({
      processInfo: own, record: lock, home, dataDir, workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
    })).toBe(true);
    expect(processIdentityMatchesRecord({
      processInfo: { ...own, argv: [...own.argv, '--tampered'] }, record: lock, home, dataDir,
      workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
    })).toBe(false);
    expect(processIdentityMatchesRecord({
      processInfo: own, record: { ...lock, homeHash: 'f'.repeat(64) }, home, dataDir,
      workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
    })).toBe(false);
    const gate = {
      version: 1, ownerToken: lock.ownerToken, epoch: lock.epoch, sessionId: lock.sessionId,
      workerPid: lock.pid, workerStartTime: lock.processStartTime, workerTokenHash: lock.workerTokenHash,
      confirmedAt: 1, updatedAt: 1,
    };
    expect(evaluateMaintenanceGate({ dataDir, lock, gate, now: Date.now() })).toBe(true);
    expect(evaluateMaintenanceGate({
      dataDir, lock, gate, now: Date.now(),
      identity: { ...hashes, workerEntry: lock.workerEntry, workerPid: lock.pid, workerStartTime: lock.processStartTime, workerTokenHash: lock.workerTokenHash },
    })).toBe(true);
    expect(evaluateMaintenanceGate({
      dataDir, lock, gate, now: Date.now(),
      identity: { ...hashes, argsFingerprint: 'f'.repeat(64), workerEntry: lock.workerEntry, workerPid: lock.pid, workerStartTime: lock.processStartTime, workerTokenHash: lock.workerTokenHash },
    })).toBe(false);
    expect(sessionValid({ ownerToken: 'a', epoch: 1, fenced: false, lost: false }, lock, Date.now())).toBe(false);
    // clear gate matching owner only
    await writeJsonDurable(maintenancePaths(dataDir).gatePath, gate);
    expect(await clearMaintenanceGate(dataDir, { ownerToken: 'other' })).toBe(false);
    expect(await clearMaintenanceGate(dataDir, { ownerToken: lock.ownerToken, epoch: 1 })).toBe(true);
  });
});
