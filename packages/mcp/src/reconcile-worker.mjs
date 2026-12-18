// C2.1 受监督 reconcile coordinator worker 入口（daemon fork 的专用子进程）。
//
// 只做 outbox/reconcile 编排并只直接持有/操作 LCK-3、outbox 内部文件与 LCK-5/6、
// reconcile 本地元数据；不打开 storage adapter、不读写 L2/FactIndex/marker/opIndex。
// daemon 通过私有 IPC 下发 per-worker token（env）与 proofKey（仅内存）。

import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { sha256Hex } from './reconcile-safe-lock.mjs';
import {
  MAINTENANCE_HEARTBEAT_MS,
  MAINTENANCE_LEASE_MS,
  MAINTENANCE_TICK_TIMEOUT_MS,
  acquireMaintenanceLease,
  canonicalizeArgv,
  computeWorkerIdentityHashes,
  createProcessIdentityProvider,
  getProcessStartTime,
  maintenancePaths,
} from './reconcile-maintenance.mjs';
import { ReconcileCoordinator } from './reconcile-coordinator.mjs';

const token = process.env.MEBULAR_RECONCILE_WORKER_TOKEN ?? '';
const home = resolve(process.env.MEBULAR_RECONCILE_HOME ?? '');
const dataDir = resolve(process.env.MEBULAR_RECONCILE_DATA_DIR ?? '');
const workerEntry = process.env.MEBULAR_RECONCILE_WORKER_ENTRY ?? 'packages/mcp/src/reconcile-worker.mjs';
const initialPpid = process.ppid;
const now = () => Date.now();

if (!token || !home || !dataDir) {
  process.exit(2);
}

let proofKey = null;
let tickIntervalMs = Number(process.env.MEBULAR_RECONCILE_TICK_MS ?? '') || 30_000;
let heartbeatMs = Number(process.env.MEBULAR_RECONCILE_HEARTBEAT_MS ?? '') || MAINTENANCE_HEARTBEAT_MS;
const leaseMs = Number(process.env.MEBULAR_RECONCILE_LEASE_MS ?? '') || MAINTENANCE_LEASE_MS;
const tickTimeoutMs = Number(process.env.MEBULAR_RECONCILE_TICK_TIMEOUT_MS ?? '') || MAINTENANCE_TICK_TIMEOUT_MS;
const repairPageSize = Number(process.env.MEBULAR_RECONCILE_REPAIR_PAGE_SIZE ?? '') || 40;
const workerTokenHash = sha256Hex(token);
const provider = createProcessIdentityProvider();
const preflight = provider.selfCheck();
if (!preflight.ok) {
  process.exit(3);
}
const selfProcess = provider.readProcess(process.pid);
const selfArgv = selfProcess?.argv ?? canonicalizeArgv(process.argv);
const identityHashes = computeWorkerIdentityHashes({
  execPath: selfArgv[0] ?? process.execPath,
  argv: selfArgv,
  workerEntry,
  home,
  dataDir,
});
void getProcessStartTime;

let stopped = false;
let started = false;
let tickRunning = false;
let repairBarrierRequested = false;
let tickPending = false;
let tickTimer = null;
let repairRetryTimer = null;
let heartbeatTimer = null;
let ppidTimer = null;
let activeSession = null;
let activeHeartbeatTimer = null;
let activeTickTimeoutTimer = null;
let sessionId = `rws_${randomBytes(12).toString('hex')}`;
const pending = new Map();
let requestSeq = 0;

function send(message) {
  if (!process.connected) return false;
  try {
    process.send({ ...message, token });
    return true;
  } catch {
    return false;
  }
}

function request(method, payload) {
  if (!process.connected) {
    return Promise.reject(Object.assign(new Error('ipc unavailable'), { code: 'ipc_unavailable', retryable: true }));
  }
  const requestId = `req_${++requestSeq}_${randomBytes(4).toString('hex')}`;
  return new Promise((resolvePromise, rejectPromise) => {
    pending.set(requestId, { resolve: resolvePromise, reject: rejectPromise });
    const ok = send({ type: 'request', requestId, method, payload });
    if (!ok) {
      pending.delete(requestId);
      rejectPromise(Object.assign(new Error('ipc send failed'), { code: 'ipc_unavailable', retryable: true }));
    }
  });
}

function cleanupSessionTimers() {
  if (activeHeartbeatTimer) {
    clearInterval(activeHeartbeatTimer);
    activeHeartbeatTimer = null;
  }
  if (activeTickTimeoutTimer) {
    clearTimeout(activeTickTimeoutTimer);
    activeTickTimeoutTimer = null;
  }
}

async function stopSession() {
  cleanupSessionTimers();
  const session = activeSession;
  activeSession = null;
  if (!session) return;
  try {
    session.stopHeartbeat?.();
  } catch { /* ignore */ }
  try {
    if (session.fenced || session.lost) {
      // 已显式 fence/失主：不续租；仍尝试清理自己仍持有的 lock record。
    }
  } catch { /* ignore */ }
  try {
    await session.release();
  } catch { /* ignore */ }
  try {
    await request('gate.clear', {
      ownerToken: session.ownerToken,
      epoch: session.epoch,
      fence: { ownerToken: session.ownerToken, epoch: session.epoch },
    });
  } catch { /* ignore */ }
}

async function shutdown(code = 0) {
  if (stopped) return;
  stopped = true;
  if (tickTimer) clearInterval(tickTimer);
  if (repairRetryTimer) clearTimeout(repairRetryTimer);
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (ppidTimer) clearInterval(ppidTimer);
  const session = activeSession;
  if (session) {
    try { session.fenced = true; session.lost = true; } catch { /* ignore */ }
    try { await session.fence('parent_disconnect'); } catch { /* ignore */ }
  }
  await stopSession();
  for (const [, entry] of pending) {
    try {
      entry.reject(Object.assign(new Error('worker stopping'), { code: 'ipc_unavailable', retryable: true }));
    } catch { /* ignore */ }
  }
  pending.clear();
  process.exit(code);
}

async function runTickOnce() {
  if (stopped || tickRunning) return;
  if (!proofKey) {
    tickPending = true;
    return;
  }
  tickPending = false;
  tickRunning = true;
  send({ type: 'tick.start', at: now() });
  let sidecarRestoreNeeded = false;
  let sidecarRestoreFencePayload = null;
  try {
    const lease = await acquireMaintenanceLease({
      dataDir,
      sessionId,
      workerTokenHash,
      workerEntry,
      commandHash: identityHashes.commandHash,
      argsFingerprint: identityHashes.argsFingerprint,
      homeHash: identityHashes.homeHash,
      dataDirHash: identityHashes.dataDirHash,
      now,
      leaseMs,
      guardTimeoutMs: 300,
    });
    if (!lease.acquired) {
      return;
    }
    const session = lease.session;
    activeSession = session;
    const fenceOnHeartbeatFailure = (reason) => {
      session.fenced = true;
      session.lost = true;
      session.fenceError = { code: 'maintenance_fence_failed', reason, at: now() };
      cleanupSessionTimers();
      void session.fence(reason).catch(() => false);
      send({ type: 'tick.error', error: { code: 'maintenance_fence_failed' } });
    };
    activeHeartbeatTimer = setInterval(() => {
      session.heartbeat().then((ok) => {
        if (!ok) fenceOnHeartbeatFailure('heartbeat_failed');
      }).catch(() => fenceOnHeartbeatFailure('heartbeat_failed'));
    }, Math.max(25, Math.min(heartbeatMs, Math.floor(leaseMs / 3))));
    activeHeartbeatTimer.unref?.();
    activeTickTimeoutTimer = setTimeout(() => {
      session.fence('tick_timeout').catch(() => undefined);
    }, tickTimeoutMs);
    activeTickTimeoutTimer.unref?.();
    const gateResp = await request('gate.confirm', {
      ownerToken: session.ownerToken,
      epoch: session.epoch,
      sessionId: session.sessionId,
      workerPid: session.pid,
      workerStartTime: session.processStartTime,
      workerTokenHash: session.workerTokenHash,
      workerSession: session.sessionId,
      fence: { ownerToken: session.ownerToken, epoch: session.epoch },
    });
    if (!gateResp?.ok) {
      await session.fence('gate_confirm_failed').catch(() => undefined);
      return;
    }
    const fencePayload = {
      ownerToken: session.ownerToken,
      epoch: session.epoch,
      workerSession: session.sessionId,
      workerPid: session.pid,
      workerStartTime: session.processStartTime,
      workerTokenHash: session.workerTokenHash,
      fence: { ownerToken: session.ownerToken, epoch: session.epoch },
    };
    let barrierRepairError = null;
    const restoreIfNeeded = (result) => {
      if (result?.wasRunning === true || result?.restorePending === true) {
        sidecarRestoreNeeded = true;
        sidecarRestoreFencePayload = fencePayload;
      }
    };
    const stopSidecarForMaintenance = async (stopTimeoutMs = 5000) => {
      const stopResp = await request('sidecar.stop', { ...fencePayload, timeoutMs: stopTimeoutMs });
      if (!stopResp?.ok) {
        throw Object.assign(new Error(stopResp?.error?.code ?? 'sidecar_stop_failed'), {
          code: stopResp?.error?.code ?? 'sidecar_stop_failed',
        });
      }
      restoreIfNeeded(stopResp.result);
      return stopResp.result;
    };
    const coordinator = new ReconcileCoordinator({
      dataDir,
      home,
      now,
      ipc: { request: async (method, payload) => {
        const response = await request(method, payload);
        return response;
      } },
      proofKey,
      repairPageSize,
      requestSidecarStop: async ({ timeoutMs } = {}) => stopSidecarForMaintenance(timeoutMs ?? 5000),
    });
    let result;
    // Unified entry barrier probe: corrupt/recovery_pending must latch Phase R-only before
    // any Phase Q/S/G/J or write path (fail-closed until a repair succeeds).
    if (!repairBarrierRequested) {
      try {
        const probe = await request('barrier.probe', fencePayload);
        if (!probe?.ok) {
          const probeCode = probe?.error?.code;
          if (probeCode === 'barrier_corrupt' || probeCode === 'planner_paused') {
            repairBarrierRequested = true;
          } else {
            throw Object.assign(new Error(probeCode ?? 'barrier_probe_failed'), {
              code: probeCode ?? 'barrier_probe_failed',
              retryable: probe?.error?.retryable === true,
            });
          }
        }
      } catch (error) {
        if (error?.code === 'barrier_corrupt' || error?.code === 'planner_paused') {
          repairBarrierRequested = true;
        } else {
          throw error;
        }
      }
    }
    if (repairBarrierRequested) {
      // Phase R-only: stop sidecar -> repair barrier -> skip Phase Q/S/G/J -> restore.
      // Latch stays true until repair actually succeeds (independent of retry timer).
      try {
        await stopSidecarForMaintenance(5000);
        const repaired = await coordinator.repairBarrierOnce(session);
        repairBarrierRequested = false;
        if (repairRetryTimer) {
          clearTimeout(repairRetryTimer);
          repairRetryTimer = null;
        }
        send({ type: 'barrier.repaired', result: repaired });
        result = { processed: [], scannedJobs: 0, proofMaintenance: {}, phaseR: { repaired: true } };
      } catch (error) {
        repairBarrierRequested = true;
        barrierRepairError = {
          code: error?.code ?? 'barrier_repair_failed',
          retryable: error?.retryable === true,
        };
        send({ type: 'tick.error', error: barrierRepairError });
        send({ type: 'barrier.repaired', result: { repaired: false, error: barrierRepairError } });
        if (barrierRepairError.retryable) scheduleRepairRetry();
        result = { processed: [], scannedJobs: 0, proofMaintenance: {}, phaseR: { repaired: false, error: barrierRepairError } };
        result.barrierRepairError = barrierRepairError;
      }
    } else {
      // No global hasPendingReconcileWork stop: only Phase Q / quiesce-required jobs stop sidecar
      // via coordinator's bounded requestSidecarStop callback; empty/normal ticks leave sidecar running.
      result = await coordinator.runTick(session, { reconcile: true });
      if (barrierRepairError) result.barrierRepairError = barrierRepairError;
      const barrierHint = Array.isArray(result?.processed) && result.processed.some((entry) => (
        entry?.barrierRepairRequired === true
        || entry?.code === 'barrier_corrupt'
        || entry?.code === 'planner_paused'
      ));
      if (barrierHint) {
        repairBarrierRequested = true;
        tickPending = true;
      }
    }
    send({ type: 'tick.result', result });
  } catch (error) {
    send({ type: 'tick.error', error: { code: error?.code ?? 'tick_error' } });
  } finally {
    send({ type: 'tick.end', at: now() });
    // P1：必须先释放 LCK-3 并 gate.clear，再等待 sidecar.start；否则 maintenance gate 阻断启动。
    await stopSession();
    if (sidecarRestoreNeeded && sidecarRestoreFencePayload) {
      try {
        const startResp = await request('sidecar.start', sidecarRestoreFencePayload);
        if (!startResp?.ok) {
          send({ type: 'tick.error', error: { code: startResp?.error?.code ?? 'sidecar_start_failed', retryable: true } });
        }
      } catch (error) {
        send({ type: 'tick.error', error: { code: error?.code ?? 'sidecar_start_failed', retryable: true } });
      }
    }
    tickRunning = false;
    if (tickPending && !stopped) {
      tickPending = false;
      setTimeout(() => { void runTickOnce(); }, 0).unref?.();
    }
  }
}

function scheduleRepairRetry(delayMs = 5000) {
  if (stopped || repairRetryTimer) return;
  repairRetryTimer = setTimeout(() => {
    repairRetryTimer = null;
    if (stopped) return;
    repairBarrierRequested = true;
    tickPending = true;
    if (!tickRunning) {
      tickPending = false;
      void runTickOnce();
    }
  }, Math.max(100, Number(delayMs) || 5000));
  repairRetryTimer.unref?.();
}

function scheduleTicks() {
  if (tickTimer) return;
  const period = Math.max(50, tickIntervalMs);
  tickTimer = setInterval(() => {
    if (stopped || tickRunning) return;
    const jitter = Math.floor((Math.random() * 2 - 1) * Math.min(3000, period * 0.1));
    setTimeout(() => { void runTickOnce(); }, Math.max(0, jitter)).unref?.();
  }, period);
  tickTimer.unref?.();
}

function startHeartbeat() {
  const sendHeartbeat = () => {
    send({
      type: 'worker.heartbeat',
      at: now(),
      tickRunning,
    });
  };
  sendHeartbeat();
  heartbeatTimer = setInterval(sendHeartbeat, Math.max(25, Math.min(heartbeatMs, 5000)));
  heartbeatTimer.unref?.();
}

function start() {
  if (started || stopped) return;
  started = true;
  startHeartbeat();
  scheduleTicks();
  ppidTimer = setInterval(() => {
    if (process.ppid !== initialPpid) {
      void shutdown(0);
    }
  }, 500);
  ppidTimer.unref?.();
  // 启动追赶 tick（异步，不阻塞 IPC 监听）。
  setTimeout(() => { void runTickOnce(); }, 0).unref?.();
}

process.on('message', (message) => {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'worker.init') {
    if (message.token !== token) return;
    if (typeof message.proofKey === 'string' && /^[0-9a-f]{64}$/.test(message.proofKey)) {
      proofKey = Buffer.from(message.proofKey, 'hex');
    }
    if (typeof message.tickIntervalMs === 'number' && message.tickIntervalMs > 0) {
      tickIntervalMs = message.tickIntervalMs;
    }
    if (typeof message.heartbeatMs === 'number' && message.heartbeatMs > 0) {
      heartbeatMs = message.heartbeatMs;
    }
    start();
    return;
  }
  if (message.type === 'worker.proofKey') {
    if (message.token !== token) return;
    if (typeof message.proofKey === 'string' && /^[0-9a-f]{64}$/.test(message.proofKey)) {
      proofKey = Buffer.from(message.proofKey, 'hex');
    }
    return;
  }
  if (message.type === 'worker.repairBarrier') {
    if (message.token !== token) return;
    repairBarrierRequested = true;
    tickPending = true;
    if (!tickRunning) {
      setTimeout(() => { void runTickOnce(); }, 0).unref?.();
    }
    return;
  }
  if (message.type === 'job.notify') {
    if (message.token !== token) return;
    tickPending = true;
    if (!tickRunning) {
      setTimeout(() => { void runTickOnce(); }, 0).unref?.();
    }
    return;
  }
  if (message.type === 'response' && typeof message.requestId === 'string') {
    if (message.token !== token) return;
    const entry = pending.get(message.requestId);
    if (!entry) return;
    pending.delete(message.requestId);
    if (message.ok) entry.resolve(message);
    else {
      const error = new Error(message.error?.code ?? 'ipc_error');
      error.code = message.error?.code ?? 'ipc_error';
      error.retryable = message.error?.retryable === true;
      entry.reject(error);
    }
  }
});

process.on('disconnect', () => { void shutdown(0); });
process.on('SIGTERM', () => { void shutdown(0); });
process.on('SIGINT', () => { void shutdown(0); });
process.on('uncaughtException', () => { void shutdown(1); });
process.on('unhandledRejection', () => { void shutdown(1); });
void maintenancePaths;
