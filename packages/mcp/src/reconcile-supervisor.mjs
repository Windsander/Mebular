// C2.1 daemon-side reconcile worker supervisor（fork/私有 IPC token+proofKey/看门狗/gate/
// capability.settle/internalCommit/settlementHold.* 执行）。

import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCapabilityToken, readCapabilityTokenHistory, tokenIdForToken } from './memory-runtime-token.mjs';
import {
  canonicalJson,
  ensurePrivateDir,
  fsyncDir,
  pidAlive,
  readJsonSafe,
  sha256Hex,
  writeJsonDurable,
} from './reconcile-safe-lock.mjs';
import {
  REBUILD_SCAN_GENESIS,
  pageDigestOf,
  validateEvidenceItem,
} from './reconcile-proof-protocol.mjs';
import {
  createProcessIdentityProvider,
  evaluateMaintenanceGate,
  isMaintenanceLockShape,
  maintenancePaths,
  processIdentityMatchesRecord,
  readMaintenanceLock,
} from './reconcile-maintenance.mjs';
import {
  BarrierError,
  openCapabilityBarrier,
  withBarrierFence,
} from './reconcile-barrier.mjs';
import {
  validateFactConflictIpcPayload,
  validateRelationEvidenceIpcPayload,
  validateConflictScanIpcPayload,
} from './fact-runtime.mjs';
import {
  validatePlannerGatePayload,
  validatePlannerPlanPayload,
  RECONCILE_DEFAULT_TIMEOUT_MS,
  RECONCILE_DEFAULT_MAX_INPUT_SIDES,
  RECONCILE_TIMEOUT_MIN_MS,
  RECONCILE_TIMEOUT_MAX_MS,
  RECONCILE_MAX_INPUT_SIDES,
} from './reconcile-planner.mjs';

const WORKER_ENTRY_REL = 'packages/mcp/src/reconcile-worker.mjs';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function supervisorSnapshotSafe(supervisor) {
  if (!supervisor || typeof supervisor !== 'object') return null;
  try {
    if (typeof supervisor.snapshot === 'function') return supervisor.snapshot();
    if (supervisor.statusState && typeof supervisor.statusState === 'object') return supervisor.statusState;
  } catch { /* ignore */ }
  return null;
}

class SupervisorError extends Error {
  constructor(code, message, retryable = false) {
    super(message ?? code);
    this.name = 'SupervisorError';
    this.code = code;
    this.retryable = retryable;
  }
}

export class ReconcileSupervisor {
  constructor(options = {}) {
    this.home = options.home;
    this.dataDir = options.dataDir;
    this.getApp = options.getApp ?? (() => null);
    this.capability = options.capability ?? null;
    this.sidecarSupervisor = options.sidecarSupervisor ?? null;
    this.getConfig = options.getConfig ?? (() => null);
    this.now = options.now ?? (() => Date.now());
    this.env = options.env ?? process.env;
    this.workerEntryPath = options.workerEntryPath
      ?? fileURLToPath(new URL('./reconcile-worker.mjs', import.meta.url));
    this.provider = options.provider ?? createProcessIdentityProvider();
    this.tickIntervalMs = options.tickIntervalMs;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 90_000;
    this.tickTimeoutMs = options.tickTimeoutMs ?? 300_000;
    this.disposed = false;
    this.stopping = false;
    this.child = null;
    this.childPid = null;
    this.workerToken = null;
    this.proofKey = null;
    this.gate = null;
    this.lastHeartbeatAt = null;
    this.spawnedAt = null;
    this.tickStartedAt = null;
    this.restartTimer = null;
    this.watchdogTimer = null;
    this.startPromise = null;
    this.barrierFallback = null;
    this.sidecarStoppedByWorker = false;
    this.sidecarRestoredOnDispose = false;
    this.disposeWorkerExited = false;
    this.sidecarRestoreTimer = null;
    this.sidecarRestoreAttempts = 0;
    this.pendingRequests = new Map();
    this.requestSeq = 0;
    this.lastError = null;
    this.lastTickError = null;
    this.lastTickResult = null;
    this.lastWorkerStderr = '';
    this.stuckPollMs = Math.max(100, Number(options.stuckPollMs) || 500);
    this.stuckPollTimer = null;
    this.stuckPollInFlight = false;
    this.stuckPollController = null;
    this.stuckRestartInProgress = false;
    this.stuckRestartAttempts = 0;
    this.stuckRestartCooldownUntil = 0;
    this.stuckRestartLastWarning = null;
    this.stuckRestartLastResult = null;
    this.RECONCILE_STUCK_GATE_WAIT_MS = options.stuckGateWaitMs ?? 5000;
    this.RECONCILE_STUCK_RESTART_WAIT_MS = options.stuckRestartWaitMs ?? 2000;
  }

  #setError(error) {
    this.lastError = {
      code: typeof error?.code === 'string' ? error.code : 'supervisor_error',
      at: this.now(),
    };
  }

  snapshot() {
    const lock = this.lockSnapshot;
    return {
      running: Boolean(this.child && this.child.exitCode === null),
      pid: this.childPid,
      workerTokenHash: this.workerToken ? sha256Hex(this.workerToken) : null,
      lastHeartbeatAt: this.lastHeartbeatAt,
      tickStartedAt: this.tickStartedAt,
      gate: this.gate ? { ownerToken: this.gate.ownerToken, epoch: this.gate.epoch } : null,
      lastError: this.lastError,
      lastTickError: this.lastTickError,
      lastTickResult: this.lastTickResult,
      lastWorkerStderr: this.lastWorkerStderr.slice(-1000),
      lock: lock ? { ownerToken: lock.ownerToken, epoch: lock.epoch, leaseUntil: lock.leaseUntil } : null,
      stuckRestart: {
        inProgress: this.stuckRestartInProgress,
        attempts: this.stuckRestartAttempts,
        cooldownUntil: this.stuckRestartCooldownUntil,
        lastWarning: this.stuckRestartLastWarning,
        lastResult: this.stuckRestartLastResult,
      },
    };
  }

  async requireBarrier(options = {}) {
    let barrier = null;
    if (this.capability && typeof this.capability.barrier === 'function') {
      barrier = this.capability.barrier();
      if (!barrier && typeof this.capability.ensureBarrier === 'function') {
        barrier = await this.capability.ensureBarrier();
      }
    }
    if (!barrier) {
      if (!this.barrierFallback) {
        this.barrierFallback = await openCapabilityBarrier({
          dataDir: this.dataDir, now: this.now, requireFence: true,
        });
      }
      barrier = this.barrierFallback;
    }
    if (!barrier) throw new SupervisorError('barrier_corrupt', 'barrier runtime unavailable');
    // P1-1：strict open 留下的 recovery_pending 在当前 worker fence context 内自动恢复（journal/reconcile），
    // 使已打开 fallback barrier 或重启后首次 fenced 操作即可自愈；专用 recover/rebuild 入口自行控制时机。
    if (options.autoRecover !== false && barrier.state === 'recovery_pending'
      && typeof barrier.recoverPendingState === 'function') {
      try {
        await barrier.recoverPendingState({ now: this.now() });
      } catch (error) {
        if (error instanceof BarrierError) throw new SupervisorError(error.code, error.message, error.retryable);
        throw error;
      }
    }
    return barrier;
  }

  /** Read-only barrier probe for planner endpoints: no autoRecover/ensureBarrier/write. */
  async #assertPlannerBarrierReadOnly() {
    let barrier = null;
    if (this.capability && typeof this.capability.barrier === 'function') {
      barrier = this.capability.barrier();
    }
    if (!barrier) barrier = this.barrierFallback;
    if (!barrier) return;
    if (barrier.state === 'recovery_pending') {
      throw new SupervisorError('planner_paused', 'barrier recovery_pending; planner read-only rejected', true);
    }
    if (typeof barrier.isHealthy === 'function' && !barrier.isHealthy()) {
      throw new SupervisorError('barrier_corrupt', 'barrier 损坏; planner read-only rejected', false);
    }
  }

  #plannerRuntimeConfig() {
    let raw = null;
    try {
      const cfg = typeof this.getConfig === 'function' ? this.getConfig() : null;
      raw = cfg && typeof cfg === 'object' ? (cfg.memoryRuntime ?? null) : null;
    } catch {
      raw = null;
    }
    const enabled = raw?.enabled === true;
    const rp = raw && typeof raw.reconcilePlanner === 'object' && raw.reconcilePlanner
      ? raw.reconcilePlanner : {};
    const timeoutRaw = rp.timeoutMs;
    const timeoutMs = Number.isInteger(timeoutRaw)
      && timeoutRaw >= RECONCILE_TIMEOUT_MIN_MS && timeoutRaw <= RECONCILE_TIMEOUT_MAX_MS
      ? timeoutRaw : RECONCILE_DEFAULT_TIMEOUT_MS;
    const maxRaw = rp.maxInputSides;
    const maxInputSides = Number.isInteger(maxRaw)
      && maxRaw >= 2 && maxRaw <= RECONCILE_MAX_INPUT_SIDES
      ? maxRaw : RECONCILE_DEFAULT_MAX_INPUT_SIDES;
    const warnings = [];
    if (rp.enabled !== undefined || rp.mode !== undefined) warnings.push('reconcile_planner_gate_ignored');
    if (timeoutMs > 750) warnings.push('reconcile_planner_timeout_above_tick_cap');
    return { enabled, timeoutMs, maxInputSides, warnings };
  }

  async #plannerGateReadOnly(payload) {
    const config = this.#plannerRuntimeConfig();
    const base = {
      v: 1,
      degraded: false,
      reason: null,
      configFingerprint: null,
      timeoutMs: config.timeoutMs,
      maxInputSides: config.maxInputSides,
    };
    if (config.enabled !== true) {
      return {
        ...base,
        gate: 'off',
        source: 'none',
        sourcePresent: false,
        ...(config.warnings.length > 0 ? { warnings: config.warnings } : {}),
      };
    }
    const supervisor = this.sidecarSupervisor;
    if (!supervisor || typeof supervisor.getReconcilePlannerMeta !== 'function') {
      return {
        ...base,
        gate: 'off',
        source: 'none',
        sourcePresent: false,
        degraded: true,
        reason: 'sidecar_unavailable',
      };
    }
    const now = this.now();
    const remaining = Math.max(1, Math.min(
      150,
      payload.deadlineAt - now,
      payload.timeoutMs > 0 ? payload.timeoutMs : 150,
    ));
    const controller = new AbortController();
    const timer = setTimeout(() => {
      try { controller.abort('deadline'); } catch { /* ignore */ }
    }, remaining);
    timer.unref?.();
    try {
      const result = await supervisor.getReconcilePlannerMeta({
        timeoutMs: remaining,
        signal: controller.signal,
      });
      if (!result || result.ok !== true || !result.meta
        || !['off', 'heuristic', 'model'].includes(result.meta.gate)
        || typeof result.meta.source !== 'string'
        || typeof result.meta.sourcePresent !== 'boolean'
        || (result.meta.configFingerprint !== null
          && (typeof result.meta.configFingerprint !== 'string'
            || !/^[0-9a-f]{64}$/.test(result.meta.configFingerprint)))) {
        return {
          ...base,
          gate: 'off',
          source: 'none',
          sourcePresent: false,
          degraded: true,
          reason: 'sidecar_unavailable',
        };
      }
      const meta = result.meta;
      return {
        ...base,
        gate: meta.gate,
        source: meta.source,
        sourcePresent: meta.sourcePresent === true,
        configFingerprint: meta.configFingerprint ?? null,
        ...(config.warnings.length > 0 ? { warnings: config.warnings } : {}),
      };
    } catch {
      return {
        ...base,
        gate: 'off',
        source: 'none',
        sourcePresent: false,
        degraded: true,
        reason: 'sidecar_unavailable',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async #plannerPlanReadOnly(payload) {
    const config = this.#plannerRuntimeConfig();
    if (config.enabled !== true) {
      throw new SupervisorError('planner_gate_changed', 'memoryRuntime disabled', false);
    }
    if (payload.input?.sides?.length > config.maxInputSides) {
      throw new SupervisorError('planner_input_invalid', 'input sides exceed maxInputSides', false);
    }
    await this.#assertPlannerBarrierReadOnly();
    const supervisor = this.sidecarSupervisor;
    if (!supervisor || typeof supervisor.requestReconcilePlan !== 'function') {
      throw new SupervisorError('planner_sidecar_unavailable', 'sidecar broker unavailable', true);
    }
    const now = this.now();
    const timeoutMs = Math.max(1, Math.min(payload.timeoutMs, payload.deadlineAt - now));
    const controller = new AbortController();
    const timer = setTimeout(() => {
      try { controller.abort('deadline'); } catch { /* ignore */ }
    }, Math.max(1, payload.deadlineAt - now));
    timer.unref?.();
    try {
      const result = await supervisor.requestReconcilePlan({
        body: {
          v: 1,
          requestId: payload.requestId,
          deadlineAt: payload.deadlineAt,
          timeoutMs,
          expectedGateFingerprint: payload.expectedGateFingerprint,
          input: payload.input,
        },
        deadlineAt: payload.deadlineAt,
        timeoutMs,
        signal: controller.signal,
      });
      if (!result || result.ok !== true) {
        const code = typeof result?.code === 'string' ? result.code : 'planner_sidecar_unavailable';
        const error = new SupervisorError(code, 'planner plan failed', result?.retryable === true);
        if (typeof result?.sourceClass === 'string' && ['local', 'api', 'host'].includes(result.sourceClass)) {
          error.sourceClass = result.sourceClass;
        }
        throw error;
      }
      const data = result.data ?? result;
      if (!data || typeof data !== 'object' || !data.plan || typeof data.plan !== 'object') {
        throw new SupervisorError('planner_invalid_output', 'planner response schema invalid', false);
      }
      return {
        plan: data.plan,
        meta: data.meta && typeof data.meta === 'object'
          ? {
              sourceClass: data.meta.sourceClass === 'api' ? 'api' : 'local',
              latencyMs: typeof data.meta.latencyMs === 'number' && Number.isFinite(data.meta.latencyMs)
                ? Math.max(0, data.meta.latencyMs) : 0,
            }
          : { sourceClass: 'local', latencyMs: 0 },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async #maintenanceLockOwnership(payload) {
    await this.#withVerifiedWorkerFence(payload);
    await this.#assertPlannerBarrierReadOnly();
    if (payload.v !== 1 || !Array.isArray(payload.paths) || payload.paths.length > 8) {
      throw new SupervisorError('validation_error', 'lockOwnership payload 非法', false);
    }
    for (const key of Object.keys(payload)) {
      if (!['v', 'requestId', 'paths', 'ownerToken', 'epoch', 'workerSession', 'workerPid',
        'workerStartTime', 'workerTokenHash', 'fence'].includes(key)) {
        throw new SupervisorError('validation_error', `lockOwnership 未知字段 ${key}`, false);
      }
    }
    const canonicalBytes = Buffer.byteLength(canonicalJson(payload), 'utf8');
    if (canonicalBytes > 512) throw new SupervisorError('validation_error', 'lockOwnership payload 超过 512B', false);
    const { join, resolve } = await import('node:path');
    const { processStartTimeOf } = await import('./reconcile-safe-lock.mjs');
    const allowed = new Set([
      resolve(join(this.home, 'runtime', 'runtime-start.lock')),
      resolve(join(this.dataDir, 'daemon.lock')),
      resolve(join(this.home, 'lock')),
    ]);
    const selfPids = new Set([process.pid]);
    try {
      const snap = supervisorSnapshotSafe(this.sidecarSupervisor);
      if (snap && Number.isInteger(snap.pid)) selfPids.add(snap.pid);
    } catch { /* ignore */ }
    const ownedByParent = [];
    for (const rawPath of payload.paths) {
      let owned = false;
      if (typeof rawPath === 'string' && rawPath.length > 0 && rawPath.length <= 256
        && !rawPath.includes('\0') && !rawPath.split(/[\\/]/).includes('..')) {
        const normalized = resolve(rawPath);
        if (allowed.has(normalized)) {
          const record = await readJsonSafe(normalized, null);
          if (record && typeof record === 'object' && Number.isInteger(record.pid) && record.pid > 0
            && selfPids.has(record.pid)) {
            let live = false;
            try {
              process.kill(record.pid, 0);
              live = true;
            } catch (error) {
              live = error?.code === 'EPERM';
            }
            if (live) {
              const actual = processStartTimeOf(record.pid);
              const recordedStart = typeof record.processStartTime === 'number'
                && Number.isFinite(record.processStartTime)
                ? record.processStartTime
                : (typeof record.startedAt === 'string' && Number.isFinite(Date.parse(record.startedAt))
                  ? Date.parse(record.startedAt) : null);
              if (recordedStart !== null
                && (actual === null || actual === undefined
                  || Math.abs(actual - recordedStart) <= 5000)) {
                owned = true;
              }
            }
          }
        }
      }
      ownedByParent.push(owned);
    }
    return { v: 1, ownedByParent };
  }

  async #reclaimOrphanBeforeFork() {
    const lock = await readMaintenanceLock(this.dataDir);
    if (!lock || typeof lock.pid !== 'number') return;
    let alive = false;
    try { process.kill(lock.pid, 0); alive = true; } catch (error) { alive = error?.code === 'EPERM'; }
    if (!alive) return;
    if (lock.pid === process.pid) return;
    // 身份 provider 校验；不可读 fail-safe：不盲杀、不并行 fork。
    let processInfo;
    try {
      processInfo = await this.provider.readIdentity(lock.pid, 2);
    } catch {
      const error = new SupervisorError('worker_identity_unverifiable', '旧 worker 身份无法校验', true);
      throw error;
    }
    if (!processInfo) {
      const error = new SupervisorError('worker_identity_unverifiable', '旧 worker 身份读取失败/已退出', true);
      throw error;
    }
    const matches = processIdentityMatchesRecord({
      processInfo,
      record: lock,
      home: this.home,
      dataDir: this.dataDir,
      workerEntry: WORKER_ENTRY_REL,
    });
    if (!matches) {
      // PID 复用或不同 home/dataDir 同名 worker：绝不终止，按旧已死处理。
      return;
    }
    try { process.kill(lock.pid, 'SIGTERM'); } catch { /* ignore */ }
    const deadline = this.now() + 1500;
    while (this.now() < deadline) {
      try { process.kill(lock.pid, 0); } catch { return; }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    }
    try { process.kill(lock.pid, 'SIGKILL'); } catch { /* ignore */ }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }

  async start() {
    if (this.disposed) return this.snapshot();
    if (this.startPromise) return this.startPromise;
    this.startPromise = (async () => {
      const preflight = this.provider.selfCheck();
      if (!preflight.ok) {
        this.#setError({ code: 'worker_identity_provider_unavailable' });
        const error = new SupervisorError('worker_identity_provider_unavailable', 'OS 进程表 provider 不可用', false);
        throw error;
      }
      this.stopping = false;
      await this.#reclaimOrphanBeforeFork();
      await this.#cleanupAllRebuildScans();
      this.#spawnWorker();
      this.#startWatchdog();
      this.#startStuckWatch();
      return this.snapshot();
    })().catch((error) => {
      this.#setError(error);
      throw error;
    }).finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  #spawnWorker() {
    const workerToken = randomBytes(32).toString('hex');
    const proofKey = randomBytes(32).toString('hex');
    this.workerToken = workerToken;
    this.proofKey = Buffer.from(proofKey, 'hex');
    this.lastHeartbeatAt = null;
    this.spawnedAt = this.now();
    this.tickStartedAt = null;
    const child = fork(this.workerEntryPath, [], {
      env: {
        ...this.env,
        MEBULAR_RECONCILE_WORKER_TOKEN: workerToken,
        MEBULAR_RECONCILE_WORKER_ENTRY: WORKER_ENTRY_REL,
        MEBULAR_RECONCILE_HOME: this.home,
        MEBULAR_RECONCILE_DATA_DIR: this.dataDir,
        ...(this.tickIntervalMs ? { MEBULAR_RECONCILE_TICK_MS: String(this.tickIntervalMs) } : {}),
        ...(this.env.MEBULAR_RECONCILE_TICK_MS ? { MEBULAR_RECONCILE_TICK_MS: this.env.MEBULAR_RECONCILE_TICK_MS } : {}),
        ...(this.heartbeatTimeoutMs ? { MEBULAR_RECONCILE_HEARTBEAT_TIMEOUT_MS: String(this.heartbeatTimeoutMs) } : {}),
      },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      serialization: 'json',
    });
    child.stderr?.on('data', (chunk) => {
      this.lastWorkerStderr = `${this.lastWorkerStderr}${String(chunk)}`.slice(-2000);
    });
    child.on('error', () => { /* IPC channel closed during shutdown */ });
    this.child = child;
    this.childPid = child.pid;
    const boundToken = workerToken;
    child.on('message', (message) => {
      if (this.child !== child) return;
      this.#handleWorkerMessage(child, boundToken, message).catch(() => undefined);
    });
    child.on('exit', () => {
      if (this.child === child) {
        this.child = null;
        this.childPid = null;
        if (this.gate && this.gate.workerPid === child.pid) {
          this.gate = null;
          void rm(maintenancePaths(this.dataDir).gatePath, { force: true }).catch(() => undefined);
        }
        // P1-6/P1-4：worker 在 tick 中退出后 sidecar 可能仍停在 quiesce；持久 pending restore。
        if (this.sidecarStoppedByWorker && !this.disposed && !this.stopping) {
          this.#scheduleSidecarRestore(100);
        }
      }
      if (!this.disposed && !this.stopping) {
        this.#setError({ code: 'worker_exited' });
        if (!this.restartTimer) {
          this.restartTimer = setTimeout(() => {
            this.restartTimer = null;
            if (!this.disposed && !this.stopping && !this.child) {
              this.start().catch(() => undefined);
            }
          }, 250);
          this.restartTimer.unref?.();
        }
      }
    });
    // 私有 IPC 握手：proofKey 只经 IPC 下发并仅双方内存保存。
    try {
      child.send({
        type: 'worker.init',
        token: workerToken,
        proofKey,
        tickIntervalMs: this.tickIntervalMs,
      });
      const barrier = this.capability && typeof this.capability.barrier === 'function'
        ? this.capability.barrier()
        : null;
      if (barrier && !barrier.isHealthy()) {
        child.send({ type: 'worker.repairBarrier', token: workerToken });
      }
    } catch {
      // child may already be gone; exit handler restarts.
    }
    void writeJsonDurable;
  }

  #startWatchdog() {
    if (this.watchdogTimer) return;
    const interval = Math.max(50, Math.min(5000, Math.floor(this.heartbeatTimeoutMs / 4)));
    this.watchdogTimer = setInterval(() => {
      if (this.disposed || this.stopping) return;
      const child = this.child;
      if (!child || child.exitCode !== null) return;
      const now = this.now();
      const heartbeatBase = this.lastHeartbeatAt ?? this.spawnedAt;
      const heartbeatStale = heartbeatBase !== null
        && now - heartbeatBase > this.heartbeatTimeoutMs;
      const tickStale = this.tickStartedAt !== null
        && now - this.tickStartedAt > this.tickTimeoutMs;
      if (heartbeatStale || tickStale) {
        this.#setError({ code: tickStale ? 'tick_timeout' : 'heartbeat_timeout' });
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        const killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }, 500);
        killTimer.unref?.();
      }
    }, interval);
    this.watchdogTimer.unref?.();
  }

  async #killChild() {
    const child = this.child;
    if (!child) return true;
    this.stopping = true;
    const pid = child.pid;
    const hasPid = Number.isInteger(pid) && pid > 0;
    const isGone = () => child.exitCode !== null || (hasPid && !pidAlive(pid));
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    const deadline = this.now() + 1000;
    while (!isGone() && this.now() < deadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    }
    if (!isGone()) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      const killDeadline = this.now() + 500;
      while (!isGone() && this.now() < killDeadline) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
      }
    }
    const confirmed = isGone();
    if (this.child === child && confirmed) {
      this.child = null;
      this.childPid = null;
    }
    return confirmed;
  }

  #sidecarIsPendingStart() {
    const sup = this.sidecarSupervisor;
    if (!sup) return false;
    if (typeof sup.isPendingStart === 'function') {
      try { return sup.isPendingStart() === true; } catch { return false; }
    }
    return false;
  }

  #sidecarIsRunning() {
    const sup = this.sidecarSupervisor;
    if (!sup) return false;
    if (typeof sup.isRunning === 'function') {
      try { return sup.isRunning() === true; } catch { return false; }
    }
    if (typeof sup.snapshot === 'function') {
      try {
        const snap = sup.snapshot();
        if (!snap) return false;
        if (typeof snap.running === 'boolean') return snap.running;
        return snap.available === true && (snap.state === 'ready' || snap.state === 'degraded');
      } catch {
        return false;
      }
    }
    return false;
  }

  /** 读取 LCK-3 lock：损坏/无法证明非 live 时 fail-closed 视为仍占用。 */
  async #maintenanceLockBlocksStart() {
    const lockPath = maintenancePaths(this.dataDir).lockPath;
    let text;
    try {
      text = await readFile(lockPath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      return true;
    }
    let lock;
    try { lock = JSON.parse(text); } catch { return true; }
    if (!isMaintenanceLockShape(lock)) return true;
    const now = this.now();
    if (lock.fenced === true || (lock.revokedAt !== null && lock.revokedAt !== undefined)
      || !(now < lock.leaseUntil)) return false;
    if (!pidAlive(lock.pid)) return false;
    try {
      const started = this.provider.readProcess?.(lock.pid);
      if (started && Math.abs(started.processStartTime - lock.processStartTime) > 5000) return false;
    } catch {
      return true;
    }
    return true;
  }

  #clearSidecarRestoreTimer() {
    if (this.sidecarRestoreTimer) {
      clearTimeout(this.sidecarRestoreTimer);
      this.sidecarRestoreTimer = null;
    }
  }

  #scheduleSidecarRestore(delayMs = 250) {
    if (this.disposed || this.stopping || !this.sidecarStoppedByWorker) return;
    if (this.sidecarRestoreTimer) return;
    if (this.sidecarRestoreAttempts >= 20) return;
    this.sidecarRestoreTimer = setTimeout(() => {
      this.sidecarRestoreTimer = null;
      void this.#tryRestorePendingSidecar().catch(() => undefined);
    }, Math.max(10, delayMs));
    this.sidecarRestoreTimer.unref?.();
  }

  async #tryRestorePendingSidecar() {
    if (this.disposed || this.stopping || !this.sidecarStoppedByWorker) return false;
    const sup = this.sidecarSupervisor;
    if (!sup || typeof sup.start !== 'function') {
      this.sidecarStoppedByWorker = false;
      this.sidecarRestoreAttempts = 0;
      return true;
    }
    if (await this.#maintenanceLockBlocksStart()) {
      this.#scheduleSidecarRestore(250);
      return false;
    }
    this.sidecarRestoreAttempts += 1;
    try {
      await sup.start();
    } catch {
      this.#scheduleSidecarRestore(Math.min(5000, 250 * (2 ** Math.min(5, this.sidecarRestoreAttempts))));
      return false;
    }
    if (this.#sidecarIsRunning()) {
      this.sidecarStoppedByWorker = false;
      this.sidecarRestoreAttempts = 0;
      this.#clearSidecarRestoreTimer();
      return true;
    }
    this.#scheduleSidecarRestore(Math.min(5000, 250 * (2 ** Math.min(5, this.sidecarRestoreAttempts))));
    return false;
  }

  async #handleWorkerMessage(child, token, message) {
    if (!isObject(message)) return;
    if (message.token !== token || child !== this.child) return;
    if (message.type === 'worker.heartbeat') {
      this.lastHeartbeatAt = typeof message.at === 'number' ? message.at : this.now();
      if (message.tickRunning === true) {
        if (this.tickStartedAt === null) this.tickStartedAt = this.lastHeartbeatAt;
      } else {
        this.tickStartedAt = null;
      }
      return;
    }
    if (message.type === 'tick.start') {
      this.tickStartedAt = this.now();
      return;
    }
    if (message.type === 'tick.end') {
      this.tickStartedAt = null;
      if (this.sidecarStoppedByWorker) {
        this.sidecarRestoreAttempts = 0;
        this.#scheduleSidecarRestore(150);
      }
      return;
    }
    if (message.type === 'tick.error') {
      this.lastTickError = { ...(message.error ?? {}), at: this.now() };
      return;
    }
    if (message.type === 'tick.result') {
      this.lastTickResult = { result: message.result ?? null, at: this.now() };
      return;
    }
    if (message.type !== 'request' || typeof message.requestId !== 'string') return;
    let response;
    try {
      const result = await this.handleRequest(message.method, message.payload ?? {}, child, token);
      response = { ok: true, result };
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'supervisor_error';
      const retryable = error?.retryable === true;
      const sourceClass = typeof error?.sourceClass === 'string' && ['local', 'api', 'host'].includes(error.sourceClass)
        ? error.sourceClass : null;
      response = { ok: false, error: { code, retryable, ...(sourceClass ? { sourceClass } : {}) } };
    }
    try {
      if (!child.connected) return;
      child.send({
        type: 'response',
        token,
        requestId: message.requestId,
        ...response,
      });
    } catch {
      // worker gone
    }
  }

  async #handleRebuildBarrierPage(barrier, payload) {
    const now = this.now();
    const scanId = payload.scanId;
    const pageIndex = payload.pageIndex;
    const pageCount = payload.pageCount;
    if (typeof scanId !== 'string' || !Number.isInteger(pageIndex) || !Number.isInteger(pageCount)
      || pageIndex < 0 || pageCount < 1 || pageIndex >= pageCount) {
      throw new SupervisorError('barrier_repair_evidence_invalid', 'rebuild page 参数非法', false);
    }
    const items = Array.isArray(payload.items) ? payload.items : null;
    if (!items) throw new SupervisorError('barrier_repair_evidence_invalid', 'rebuild page items 缺失', false);
    if (items.length > 100) {
      throw new SupervisorError('barrier_repair_evidence_invalid', 'rebuild page items 超过 100', false);
    }
    if (Buffer.byteLength(JSON.stringify(items), 'utf8') > 64 * 1024) {
      throw new SupervisorError('barrier_repair_evidence_invalid', 'rebuild page items 超过 64KiB', false);
    }
    try {
      for (const item of items) validateEvidenceItem(item);
    } catch (error) {
      throw new SupervisorError('barrier_repair_evidence_invalid', error?.message ?? '证据项非法', false);
    }
    let staging = await this.#readRebuildStaging(scanId);
    if (staging && now - (staging.createdAt ?? 0) > 60 * 60 * 1000) {
      await this.#deleteRebuildStaging(scanId);
      staging = null;
    }
    if (staging) {
      if (staging.workerPid !== this.childPid || staging.workerSession !== payload.workerSession
        || staging.workerTokenHash !== payload.workerTokenHash) {
        throw new SupervisorError('barrier_repair_in_progress', '并发 rebuild scan 冲突', true);
      }
      if (staging.pageCount !== pageCount) {
        throw new SupervisorError('barrier_repair_evidence_invalid', 'pageCount 变化', false);
      }
      if (pageIndex < staging.nextPage) {
        const prevDigest = staging.pageDigests?.[String(pageIndex)];
        if (prevDigest && prevDigest === payload.pageDigest) {
          return { acceptedPage: true, pageIndex, rebuilt: false, duplicate: true };
        }
        throw new SupervisorError('barrier_repair_evidence_invalid', '重复页 digest 冲突', false);
      }
      if (pageIndex !== staging.nextPage) {
        throw new SupervisorError('barrier_repair_evidence_invalid', 'rebuild 页乱序/缺页', false);
      }
      if (payload.prevPageDigest !== staging.lastDigest) {
        throw new SupervisorError('barrier_repair_evidence_invalid', 'prevPageDigest 链断裂', false);
      }
    } else {
      if (pageIndex !== 0) {
        throw new SupervisorError('barrier_repair_evidence_invalid', '缺少首页', false);
      }
      if (payload.prevPageDigest !== REBUILD_SCAN_GENESIS && payload.prevPageDigest !== sha256Hex('genesis')) {
        throw new SupervisorError('barrier_repair_evidence_invalid', '首页 prevPageDigest 非 genesis', false);
      }
      await this.#cleanupAllRebuildScans(scanId);
    }
    const expectedDigest = pageDigestOf({
      scanId,
      pageIndex,
      pageCount,
      prevPageDigest: payload.prevPageDigest,
      items,
    });
    if (expectedDigest !== payload.pageDigest) {
      throw new SupervisorError('barrier_repair_evidence_invalid', 'pageDigest 不一致', false);
    }
    const pageDigests = { ...(staging?.pageDigests ?? {}), [String(pageIndex)]: payload.pageDigest };
    const pageRecord = {
      version: 1, scanId, pageIndex, pageCount,
      prevPageDigest: payload.prevPageDigest,
      pageDigest: payload.pageDigest, items,
    };
    await this.#writeRebuildPage(scanId, pageIndex, pageRecord);
    if (!payload.isFinalPage || pageIndex < pageCount - 1) {
      await this.#writeRebuildStaging(scanId, {
        version: 1,
        scanId,
        workerPid: this.childPid,
        workerSession: payload.workerSession,
        workerTokenHash: payload.workerTokenHash,
        pageCount,
        nextPage: pageIndex + 1,
        lastDigest: payload.pageDigest,
        pageDigests,
        createdAt: staging?.createdAt ?? now,
        updatedAt: now,
      });
      return { acceptedPage: true, pageIndex, pageCount, rebuilt: false };
    }
    if (pageIndex !== pageCount - 1) {
      throw new SupervisorError('barrier_repair_evidence_invalid', 'final page index 非末页', false);
    }
    const scanProof = payload.scanProof;
    if (!scanProof || (scanProof.scanId && scanProof.scanId !== scanId)) {
      throw new SupervisorError('barrier_repair_evidence_invalid', '末页缺少匹配 scanProof', false);
    }
    // C7：不在此处 mergedItems 全量读取/拼接；barrier 按页从 staging 文件流式读取/验证。
    try {
      await this.#withVerifiedWorkerFence(payload);
      const rawRebuild = await barrier.rebuildBarrier({
        v: 1,
        scanId,
        pageIndex,
        pageCount,
        prevPageDigest: payload.prevPageDigest,
        items,
        stagedPages: { scanId, pageCount },
        pageDigest: payload.pageDigest,
        isFinalPage: true,
        scanProof,
        now,
      });
      const result = rawRebuild?.ok ? rawRebuild.result : rawRebuild;
      await this.#deleteRebuildStaging(scanId);
      return result;
    } catch (error) {
      await this.#deleteRebuildStaging(scanId).catch(() => undefined);
      if (error instanceof BarrierError) throw new SupervisorError(error.code, error.message, error.retryable);
      throw error;
    }
  }

  async #readLock() {
    return readMaintenanceLock(this.dataDir);
  }

  async #withVerifiedWorkerFence(payload, requireSessionMatch = true) {
    if (!this.child || this.child.exitCode !== null) {
      throw new SupervisorError('ipc_unauthorized', 'worker 不在运行');
    }
    if (this.workerToken === null) throw new SupervisorError('ipc_unauthorized', 'worker token 缺失');
    const lock = await this.#readLock();
    const fence = payload.fence;
    if (!isObject(fence) || typeof fence.ownerToken !== 'string' || typeof fence.epoch !== 'number') {
      throw new SupervisorError('maintenance_fence_required', '缺少 maintenance fence', false);
    }
    const now = this.now();
    const expectedTokenHash = sha256Hex(this.workerToken);
    const commitBudgetMs = Number.isFinite(payload.commitBudgetMs) ? Math.max(0, payload.commitBudgetMs) : 0;
    if (!lock
      || lock.ownerToken !== fence.ownerToken
      || lock.epoch !== fence.epoch
      || lock.fenced === true
      || (lock.revokedAt !== null && lock.revokedAt !== undefined)
      || lock.leaseUntil - now <= Math.max(5000, commitBudgetMs)) {
      throw new SupervisorError('maintenance_fence_failed', 'maintenance fence 无效/过期/被接管', true);
    }
    if (lock.pid !== this.childPid || lock.workerTokenHash !== expectedTokenHash
      || !pidAlive(lock.pid)) {
      throw new SupervisorError('maintenance_fence_failed', 'maintenance lock 与当前 worker 不匹配/已死亡', true);
    }
    if (requireSessionMatch) {
      if (payload.workerSession !== undefined && payload.workerSession !== lock.sessionId) {
        throw new SupervisorError('stale_settlement_hold', 'workerSession 与 maintenance lock 不匹配', false);
      }
      if (payload.workerTokenHash !== undefined && payload.workerTokenHash !== expectedTokenHash) {
        throw new SupervisorError('ipc_unauthorized', 'workerTokenHash 不匹配', false);
      }
      if (payload.workerPid !== undefined && payload.workerPid !== lock.pid) {
        throw new SupervisorError('ipc_unauthorized', 'workerPid 不匹配', false);
      }
      if (payload.workerStartTime !== undefined
        && Math.abs(payload.workerStartTime - lock.processStartTime) > 5000) {
        throw new SupervisorError('ipc_unauthorized', 'workerStartTime 不匹配', false);
      }
    }
    return { lock, tokenHash: expectedTokenHash };
  }

  #makeMaintenanceFence(lock, expectedTokenHash) {
    const dataDir = this.dataDir;
    const now = this.now;
    const ownerToken = lock.ownerToken;
    const epoch = lock.epoch;
    return {
      ownerToken,
      epoch,
      token: { ownerToken, epoch },
      async assert() {
        const current = await readMaintenanceLock(dataDir);
        const at = now();
        if (!current
          || current.ownerToken !== ownerToken
          || current.epoch !== epoch
          || current.fenced === true
          || (current.revokedAt !== null && current.revokedAt !== undefined)
          || current.leaseUntil - at <= 5000
          || current.pid !== lock.pid
          || Math.abs(current.processStartTime - lock.processStartTime) > 5000
          || current.workerTokenHash !== expectedTokenHash) {
          throw new SupervisorError('maintenance_fence_failed', 'maintenance fence assert 失败', true);
        }
      },
    };
  }

  #scopeHashForTokenId(tokenId, route, requestId) {
    return sha256Hex(canonicalJson({
      v: 1, scope: 'capability-idempotency', tokenId, route, key: requestId,
    }));
  }

  async #resolveCurrentCapabilityTokenId() {
    let currentTokenId = this.capability && typeof this.capability.tokenId === 'function'
      ? this.capability.tokenId() : null;
    let tokenRecord = null;
    if (this.home) {
      try {
        tokenRecord = await readCapabilityToken({ home: this.home, env: this.env, now: this.now() });
      } catch { tokenRecord = null; }
    }
    if ((typeof currentTokenId !== 'string' || currentTokenId.length === 0)
      && tokenRecord && !tokenRecord.expired && typeof tokenRecord.token === 'string' && tokenRecord.token.length > 0) {
      currentTokenId = tokenIdForToken(tokenRecord.token);
    }
    return { currentTokenId, tokenRecord };
  }

  async #discoverDurableScopeHashesForRequest(requestHash, storage) {
    if (typeof requestHash !== 'string' || !/^[0-9a-f]{64}$/.test(requestHash)) return null;
    const app = this.getApp();
    const store = storage ?? app?.storage ?? null;
    if (!store || typeof store.listNodes !== 'function' || typeof store.listEvents !== 'function') return null;
    const nodes = await store.listNodes();
    const events = await store.listEvents();
    const scopes = new Set();
    for (const node of Array.isArray(nodes) ? nodes : []) {
      const marker = node?.metadata?.idempotency;
      if (marker && marker.requestHash === requestHash
        && typeof marker.scopeHash === 'string' && /^[0-9a-f]{64}$/.test(marker.scopeHash)) {
        scopes.add(marker.scopeHash);
      }
    }
    for (const event of Array.isArray(events) ? events : []) {
      if (event?.type !== 'internal_object_op') continue;
      const data = event.data;
      if (data && data.requestHash === requestHash
        && typeof data.scopeHash === 'string' && /^[0-9a-f]{64}$/.test(data.scopeHash)) {
        scopes.add(data.scopeHash);
      }
    }
    return scopes;
  }

  async #resolveLegacyScopeSafe({ payload, currentTokenId, tokenRecord }) {
    const route = payload.route;
    const requestId = payload.requestId;
    const expectedRequestHash = typeof payload.expectedRequestHash === 'string'
      && /^[0-9a-f]{64}$/.test(payload.expectedRequestHash) ? payload.expectedRequestHash : null;
    if (payload.expectedRequestHash !== undefined && payload.expectedRequestHash !== null && !expectedRequestHash) {
      throw new SupervisorError('validation_error', 'legacy scope expectedRequestHash 非法', false);
    }
    let history;
    try {
      history = this.home
        ? await readCapabilityTokenHistory({ home: this.home })
        : { present: false, entries: [], bootstrapUnknown: false };
    } catch {
      throw new SupervisorError('old_scope_unresolvable', 'capability token history 不可验证', false);
    }
    const candidateTokenIds = new Set();
    if (history.present) for (const entry of history.entries) candidateTokenIds.add(entry.tokenId);
    candidateTokenIds.add(currentTokenId);
    const candidates = new Map();
    for (const tokenId of candidateTokenIds) {
      candidates.set(tokenId, this.#scopeHashForTokenId(tokenId, route, requestId));
    }
    const scopeToToken = new Map();
    for (const [tokenId, scopeHash] of candidates) scopeToToken.set(scopeHash, tokenId);

    // 1) 可验证旧证据优先：storage 中同一 requestHash 的 durable marker/op event 精确唯一 scopeHash。
    const durableScopes = await this.#discoverDurableScopeHashesForRequest(expectedRequestHash, this.getApp()?.storage);
    if (durableScopes) {
      if (durableScopes.size > 1) {
        throw new SupervisorError('old_scope_unresolvable', 'legacy scope 存在多个 durable 候选，拒绝猜测', false);
      }
      if (durableScopes.size === 1) {
        const [scopeHash] = [...durableScopes];
        // P1：durable evidence 仅按 requestHash 发现，必须再用 route/key 绑定的历史 token 候选校验 scope；
        // 同 canonical body 不同 key/route 的另一 operation 不得使未提交 legacy 项被误判 committed。
        const tokenId = scopeToToken.get(scopeHash);
        if (!tokenId) {
          throw new SupervisorError(
            'old_scope_unresolvable',
            'durable evidence scope 不属于该 route/key 的历史 token 候选，拒绝猜测',
            false,
          );
        }
        return { scopeHash, route, requestId, tokenId, source: 'durable_evidence' };
      }
    }
    // 2) 无 durable 证据：仅历史 tokenId 注册表证明唯一候选（或 env/测试注入单一 token）才允许派生；
    //    当前 token 不能替代历史 token（token 轮换后无法确定旧 scope 必须 fail-closed）。
    const historyPresent = history.present === true;
    const sourceIsEnv = tokenRecord?.source === 'env';
    const hasInProcessInjected = Boolean(this.capability && typeof this.capability.tokenId === 'function'
      && typeof this.capability.tokenId() === 'string' && this.capability.tokenId().length > 0 && !tokenRecord);
    const singleCandidate = candidateTokenIds.size === 1;
    // 旧 token 文件不可解析时已记录 bootstrapUnknown：历史不完整，无 durable evidence 必须 fail-closed，
    // 不得把当前新 token 当作唯一历史证明。
    const canDerive = singleCandidate && history.bootstrapUnknown !== true
      && (historyPresent || sourceIsEnv || hasInProcessInjected);
    if (!canDerive) {
      throw new SupervisorError('old_scope_unresolvable', '无法确定 legacy 历史 tokenId/scope（token 轮换或历史注册表缺失）', false);
    }
    const [tokenId] = [...candidateTokenIds];
    return {
      scopeHash: this.#scopeHashForTokenId(tokenId, route, requestId),
      route,
      requestId,
      tokenId,
      source: historyPresent ? 'token_history' : 'single_token',
    };
  }

  async #authoritativeRefreshHold(barrier, hold, now, expectedRequestHash, assertFence = null) {
    const storage = this.getApp()?.storage;
    if (!storage || !hold) return hold;
    // 崩溃恢复的 release/adopt 可能只持 durable audit（无原始 bodyHash）：仍允许重绑 authorization，
    // 但任何来自普通 settle/confirm/adopt 的权威证据刷新必须绑定 expectedRequestHash。
    if (typeof expectedRequestHash !== 'string' || !/^[0-9a-f]{64}$/.test(expectedRequestHash)) return hold;
    const evidence = await this.#readAuthorityEvidence(storage, hold.scopeHash, hold.oldRequestId, expectedRequestHash);
    let phase = hold.phase;
    const reintentBound = Boolean(hold.reintentKey || hold.oldLineageRootId || hold.phase?.startsWith('reintent-'));
    if (evidence.outcome === 'committed' && reintentBound
      && hold.phase !== 'reintent-authority-committed' && hold.phase !== 'reintent-ab-committed') {
      phase = 'reintent-authority-committed';
    }
    if (assertFence) await assertFence();
    await barrier.updateHoldPhase({
      scopeHash: hold.scopeHash,
      holdToken: hold.holdToken,
      attempt: hold.attempt,
      outcome: evidence.outcome,
      evidenceHash: evidence.evidenceHash,
      evidenceIds: evidence.evidenceIds,
      evidenceHashes: evidence.evidenceHashes,
      phase,
      now,
    });
    return (await barrier.getHoldByToken({
      scopeHash: hold.scopeHash,
      holdToken: hold.holdToken,
      attempt: hold.attempt,
    })) ?? hold;
  }

  async #verifySupersessionRelease(payload) {
    const opId = payload?.evidence?.reintentOpId;
    if (typeof opId !== 'string' || opId.length === 0) {
      throw new SupervisorError('hold_release_not_authorized', 's2_supersedes 缺少 reintentOpId', false);
    }
    if (this.capability && typeof this.capability.verifySupersessionMapping === 'function') {
      const ok = await this.capability.verifySupersessionMapping({
        oldScopeHash: payload.scopeHash,
        oldRequestId: payload.oldRequestId,
        reintentOpId: opId,
      }).catch(() => false);
      if (!ok) throw new SupervisorError('hold_release_not_authorized', 's2_supersedes SupersessionIndex 映射不可验证', false);
      return;
    }
    const storage = this.getApp()?.storage;
    if (!storage) throw new SupervisorError('hold_release_not_authorized', 's2_supersedes 缺少权威 storage', false);
    const events = await storage.listEvents();
    const matched = events.some((event) => event?.type === 'internal_object_op'
      && event.data?.op === 'reintent'
      && event.data?.opId === opId
      && event.data?.oldScopeHash === payload.scopeHash
      && event.data?.oldRequestId === payload.oldRequestId);
    if (!matched) throw new SupervisorError('hold_release_not_authorized', 's2_supersedes op record 映射不匹配', false);
  }

  async #readAuthorityEvidence(storage, scopeHash, oldRequestId, expectedRequestHash) {
    if (typeof expectedRequestHash !== 'string' || !/^[0-9a-f]{64}$/.test(expectedRequestHash)) {
      throw new SupervisorError('validation_error', 'expectedRequestHash 缺失/非法', false);
    }
    const nodes = await storage.listNodes();
    const events = await storage.listEvents();
    const markerNodes = nodes.filter((node) => {
      const marker = node?.metadata?.idempotency;
      return marker?.scopeHash === scopeHash && marker?.requestHash === expectedRequestHash;
    });
    const opEvents = events.filter((event) => event?.type === 'internal_object_op'
      && event.data && event.data.scopeHash === scopeHash
      && event.data.requestHash === expectedRequestHash);
    const evidenceIds = [];
    const evidenceHashes = [];
    for (const node of markerNodes) {
      evidenceIds.push(`node:${node.id}`);
      evidenceHashes.push(String(node.metadata.idempotency.requestHash ?? ''));
    }
    for (const event of opEvents) {
      evidenceIds.push(`op:${event.data.opId ?? event.id}`);
      evidenceHashes.push(String(event.data.requestHash ?? ''));
    }
    evidenceIds.sort();
    evidenceHashes.sort();
    const committed = evidenceIds.length > 0;
    const outcome = committed ? 'committed' : 'not_committed';
    const evidenceHash = sha256Hex(canonicalJson({
      v: 1,
      kind: 'capability_settle_evidence',
      scopeHash,
      oldRequestId: oldRequestId ?? null,
      requestHash: expectedRequestHash,
      outcome,
      evidenceIds,
      evidenceHashes,
    }));
    return { outcome, evidenceIds, evidenceHashes, evidenceHash };
  }

  async #withStorageWrite(fn) {
    const app = this.getApp();
    const storage = app?.storage ?? null;
    if (!storage) throw new SupervisorError('idempotency_authority_unavailable', 'storage 不可用', true);
    const coordinator = storage.getCoordinator?.() ?? null;
    if (!coordinator) throw new SupervisorError('idempotency_authority_unavailable', 'storage coordinator 不可用', true);
    return coordinator.withWriteLock(fn, { mode: 'default' });
  }

  async #withOptionalStorageWrite(fn) {
    const app = this.getApp();
    const storage = app?.storage ?? null;
    if (!storage) return fn();
    const coordinator = storage.getCoordinator?.() ?? null;
    if (!coordinator) return fn();
    return coordinator.withWriteLock(fn, { mode: 'default' });
  }

  #rebuildScanPath(scanId) {
    if (!/^scan_[0-9a-f]{16,64}$/.test(String(scanId ?? ''))) {
      throw new SupervisorError('barrier_repair_evidence_invalid', 'scanId 非法', false);
    }
    return join(this.dataDir, 'reconcile', 'rebuild-scan', `${scanId}.json`);
  }

  #rebuildPagePath(scanId, pageIndex) {
    return join(this.dataDir, 'reconcile', 'rebuild-scan', scanId, `page-${String(pageIndex).padStart(6, '0')}.json`);
  }

  async #readRebuildStaging(scanId) {
    return readJsonSafe(this.#rebuildScanPath(scanId), null);
  }

  async #writeRebuildStaging(scanId, staging) {
    const path = this.#rebuildScanPath(scanId);
    await ensurePrivateDir(join(this.dataDir, 'reconcile', 'rebuild-scan'));
    const text = JSON.stringify(staging);
    if (Buffer.byteLength(text, 'utf8') > 4 * 1024 * 1024) {
      throw new SupervisorError('barrier_repair_evidence_invalid', 'rebuild-scan manifest 超过 4MiB', false);
    }
    await writeJsonDurable(path, staging);
  }

  async #writeRebuildPage(scanId, pageIndex, page) {
    const path = this.#rebuildPagePath(scanId, pageIndex);
    await ensurePrivateDir(join(this.dataDir, 'reconcile', 'rebuild-scan', scanId));
    if (!Array.isArray(page.items) || page.items.length > 100) {
      throw new SupervisorError('barrier_repair_evidence_invalid', 'rebuild page items 超过 100', false);
    }
    const text = JSON.stringify(page);
    if (Buffer.byteLength(text, 'utf8') > 64 * 1024) {
      throw new SupervisorError('barrier_repair_evidence_invalid', 'rebuild page 超过 64KiB', false);
    }
    await writeJsonDurable(path, page);
  }

  async #readRebuildPage(scanId, pageIndex, expectedDigest) {
    const page = await readJsonSafe(this.#rebuildPagePath(scanId, pageIndex), null);
    if (!page || page.scanId !== scanId || page.pageIndex !== pageIndex
      || !Array.isArray(page.items) || page.items.length > 100
      || Buffer.byteLength(JSON.stringify(page), 'utf8') > 64 * 1024
      || page.pageDigest !== expectedDigest
      || typeof page.prevPageDigest !== 'string') {
      throw new SupervisorError('barrier_repair_evidence_invalid', 'rebuild staging page 缺失/损坏/超限', false);
    }
    return page;
  }

  async #deleteRebuildStaging(scanId) {
    await rm(this.#rebuildScanPath(scanId), { force: true }).catch(() => undefined);
    await rm(join(this.dataDir, 'reconcile', 'rebuild-scan', scanId), { recursive: true, force: true }).catch(() => undefined);
  }

  async #cleanupAllRebuildScans(exceptScanId = null) {
    const dir = join(this.dataDir, 'reconcile', 'rebuild-scan');
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (exceptScanId) {
        if (entry.name === exceptScanId || entry.name === `${exceptScanId}.json`) continue;
      }
      await rm(join(dir, entry.name), { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async handleRequest(method, payload, child, token) {
    // P0-2：仅当前在运行的 worker 子进程 + 当前 plaintext token 可进入任意 mutation handler；
    // 旧 worker 晚到消息一律 ipc_unauthorized 零写（即使 async 链路在 restart 后才继续）。
    if (!child || child !== this.child || typeof token !== 'string'
      || this.workerToken === null || token !== this.workerToken) {
      throw new SupervisorError('ipc_unauthorized', '非当前 worker 请求', false);
    }
    // P0-2 correction：fence verifier 注入 barrier/migration 异步临界区（commitMutation/重建/文件写
    // 前立即复核当前 child+token+session+fresh LCK-3），不仅限于 wrapper/entry。
    if (payload && isObject(payload.fence)) {
      return withBarrierFence(
        () => this.#withVerifiedWorkerFence(payload),
        () => this.#dispatchRequest(method, payload, child, token),
      );
    }
    return this.#dispatchRequest(method, payload, child, token);
  }

  async #dispatchRequest(method, payload, child, token) {
    switch (method) {
      case 'gate.confirm': {
        const { lock } = await this.#withVerifiedWorkerFence({
          ...payload,
          fence: payload.fence ?? { ownerToken: payload.ownerToken, epoch: payload.epoch },
        }, false);
        const now = this.now();
        if (payload.workerPid !== lock.pid
          || Math.abs(payload.workerStartTime - lock.processStartTime) > 5000
          || payload.workerTokenHash !== sha256Hex(token)
          || payload.workerSession !== lock.sessionId) {
          throw new SupervisorError('ipc_unauthorized', 'gate worker 身份不匹配', false);
        }
        const paths = maintenancePaths(this.dataDir);
        const record = {
          version: 1,
          ownerToken: lock.ownerToken,
          epoch: lock.epoch,
          sessionId: lock.sessionId,
          workerPid: lock.pid,
          workerStartTime: lock.processStartTime,
          workerTokenHash: lock.workerTokenHash,
          confirmedAt: now,
          updatedAt: now,
        };
        await writeJsonDurable(paths.gatePath, record);
        this.gate = record;
        return { confirmed: true, ownerToken: record.ownerToken, epoch: record.epoch };
      }
      case 'gate.clear': {
        const now = this.now();
        const lock = await this.#readLock();
        if (lock && payload.ownerToken !== lock.ownerToken) {
          return { cleared: false };
        }
        const paths = maintenancePaths(this.dataDir);
        await rm(paths.gatePath, { force: true });
        await fsyncDir(paths.reconcileDir);
        this.gate = null;
        void now;
        return { cleared: true };
      }
      case 'sidecar.stop': {
        await this.#withVerifiedWorkerFence(payload);
        if (!this.sidecarSupervisor || typeof this.sidecarSupervisor.stop !== 'function') {
          return { stopped: true, skipped: true, wasRunning: false, restorePending: false };
        }
        const wasRunning = this.#sidecarIsRunning();
        const wasPendingStart = this.#sidecarIsPendingStart();
        const stopResult = await this.sidecarSupervisor.stop({
          includeAttached: true,
          timeoutMs: typeof payload.timeoutMs === 'number' ? payload.timeoutMs : 5000,
        });
        const markRestorePending = () => {
          this.sidecarStoppedByWorker = true;
          this.sidecarRestoreAttempts = 0;
          this.#clearSidecarRestoreTimer();
        };
        if (stopResult && stopResult.error
          && ['stop_incomplete', 'disable_incomplete'].includes(stopResult.error.code)) {
          // P1(C3)：stop_incomplete 也必须先记录 pending restore（进程可能已退出但 discovery/lock cleanup 失败），
          // 否则下轮 wasRunning=false 永远不会恢复 sidecar。
          const stillRunning = this.#sidecarIsRunning();
          if (wasRunning || wasPendingStart || !stillRunning || stopResult?.state === 'stopped') {
            markRestorePending();
            this.#scheduleSidecarRestore(250);
          }
          throw new SupervisorError('sidecar_stop_incomplete', 'sidecar 未完整停止，拒绝执行维护', true);
        }
        if (wasRunning || wasPendingStart || this.sidecarStoppedByWorker) {
          markRestorePending();
        }
        return { stopped: true, wasRunning, restorePending: this.sidecarStoppedByWorker };
      }
      case 'sidecar.start': {
        let fenceError = null;
        try {
          await this.#withVerifiedWorkerFence(payload);
        } catch (error) {
          fenceError = error;
        }
        if (fenceError) {
          // P1-4：tick 内 session 被 fence/lost 后旧 fence 的 sidecar.start 仍允许在无其它 live
          // maintenance lock 时恢复本 worker 暂停的 sidecar；否则保留 pending 等待新 session/重试。
          if (this.sidecarStoppedByWorker && !(await this.#maintenanceLockBlocksStart())) {
            fenceError = null;
          } else {
            throw fenceError;
          }
        }
        if (!this.sidecarSupervisor || typeof this.sidecarSupervisor.start !== 'function') {
          this.sidecarStoppedByWorker = false;
          this.sidecarRestoreAttempts = 0;
          return { started: true, skipped: true };
        }
        try {
          await this.sidecarSupervisor.start();
        } catch (error) {
          this.#scheduleSidecarRestore(250);
          throw new SupervisorError(
            error?.code ?? 'sidecar_start_failed',
            'sidecar 启动失败，保持 pending 恢复重试',
            true,
          );
        }
        if (!this.#sidecarIsRunning()) {
          this.#scheduleSidecarRestore(250);
          throw new SupervisorError('sidecar_start_pending', 'sidecar 尚未就绪，保持 pending 恢复重试', true);
        }
        this.sidecarStoppedByWorker = false;
        this.sidecarRestoreAttempts = 0;
        this.#clearSidecarRestoreTimer();
        return { started: true };
      }
      case 'capability.resolveLegacyScope': {
        await this.#withVerifiedWorkerFence(payload);
        if (typeof payload.route !== 'string' || !/^[a-z][a-z0-9:_-]{0,64}$/.test(payload.route)
          || typeof payload.requestId !== 'string' || payload.requestId.length === 0 || payload.requestId.length > 512) {
          throw new SupervisorError('validation_error', 'legacy scope route/requestId 非法', false);
        }
        const { currentTokenId, tokenRecord } = await this.#resolveCurrentCapabilityTokenId();
        if (typeof currentTokenId !== 'string' || currentTokenId.length === 0) {
          throw new SupervisorError('idempotency_authority_unavailable', 'capability tokenId 不可用', true);
        }
        if (payload.mode !== 'legacy') {
          const scopeHash = this.#scopeHashForTokenId(currentTokenId, payload.route, payload.requestId);
          return { scopeHash, route: payload.route, requestId: payload.requestId, tokenId: currentTokenId };
        }
        return this.#resolveLegacyScopeSafe({
          payload, currentTokenId, tokenRecord,
        });
      }
      case 'barrier.probe': {
        await this.#withVerifiedWorkerFence(payload);
        await this.#assertPlannerBarrierReadOnly();
        return { healthy: true };
      }
      case 'planner.gate': {
        await this.#withVerifiedWorkerFence(payload);
        let validated;
        try {
          validated = validatePlannerGatePayload(payload, { now: () => this.now() });
        } catch (error) {
          throw new SupervisorError('validation_error', error?.message ?? 'planner.gate payload 非法', false);
        }
        await this.#assertPlannerBarrierReadOnly();
        return this.#plannerGateReadOnly(validated);
      }
      case 'planner.plan': {
        await this.#withVerifiedWorkerFence(payload);
        let validated;
        try {
          const cfg = this.#plannerRuntimeConfig();
          validated = validatePlannerPlanPayload(payload, {
            now: () => this.now(),
            maxInputSides: cfg.maxInputSides,
          });
        } catch (error) {
          throw new SupervisorError(
            error?.message?.includes('input') ? 'planner_input_invalid' : 'validation_error',
            error?.message ?? 'planner.plan payload 非法',
            false,
          );
        }
        return this.#plannerPlanReadOnly(validated);
      }
      case 'capability.relationEvidence': {
        await this.#withVerifiedWorkerFence(payload);
        await this.#assertPlannerBarrierReadOnly();
        let validated;
        try {
          validated = validateRelationEvidenceIpcPayload(payload, { now: () => this.now() });
        } catch (error) {
          throw new SupervisorError('validation_error', error?.message ?? 'relationEvidence payload 非法', false);
        }
        const runtime = this.capability?.factRuntime;
        if (!runtime || typeof runtime.relationEvidence !== 'function') {
          return {
            v: 1, available: false, stale: false, reason: 'authority_unavailable',
            ...(validated.legacyEvidenceUpgrade ? { legacyEvidenceUpgradeApplied: false } : {}),
          };
        }
        return await runtime.relationEvidence(validated);
      }
      case 'capability.conflictScan': {
        await this.#withVerifiedWorkerFence(payload);
        await this.#assertPlannerBarrierReadOnly();
        let validated;
        try {
          validated = validateConflictScanIpcPayload(payload, { now: () => this.now() });
        } catch (error) {
          throw new SupervisorError('validation_error', error?.message ?? 'conflictScan payload 非法', false);
        }
        const runtime = this.capability?.factRuntime;
        if (!runtime || typeof runtime.conflictScan !== 'function') {
          return {
            v: 1, available: false, stale: false, reason: 'authority_unavailable', stream: validated.stream,
            items: [], nextAfter: null, hasMore: false, streamDone: false, warningCodes: [],
          };
        }
        return await runtime.conflictScan(validated);
      }
      case 'maintenance.lockOwnership': {
        return this.#maintenanceLockOwnership(payload);
      }
      case 'capability.factConflicts': {
        await this.#withVerifiedWorkerFence(payload);
        let validated;
        try {
          validated = validateFactConflictIpcPayload('capability.factConflicts', payload, { now: () => this.now() });
        } catch (error) {
          throw new SupervisorError('validation_error', error?.message ?? 'factConflicts payload 非法', false);
        }
        const runtime = this.capability?.factRuntime;
        if (!runtime || typeof runtime.listConflictsPage !== 'function') {
          return { state: 'ready', retryable: false, conflicts: [], nextAfterKeyHash: null, hasMore: false };
        }
        return await runtime.listConflictsPage({
          afterKeyHash: typeof validated.afterKeyHash === 'string' ? validated.afterKeyHash : null,
          limit: validated.limit ?? 100,
          deadlineAt: validated.deadlineAt,
        });
      }
      case 'capability.factConflictInspect': {
        await this.#withVerifiedWorkerFence(payload);
        let validated;
        try {
          validated = validateFactConflictIpcPayload('capability.factConflictInspect', payload, { now: () => this.now() });
        } catch (error) {
          throw new SupervisorError('validation_error', error?.message ?? 'factConflictInspect payload 非法', false);
        }
        const runtime = this.capability?.factRuntime;
        if (!runtime || typeof runtime.inspectConflict !== 'function') {
          return { state: 'ready', complete: true, conflict: false, reason: 'runtime_unavailable' };
        }
        return await runtime.inspectConflict({
          conflictId: validated.conflictId,
          keyHash: validated.conflictKeyHash,
          deadlineAt: validated.deadlineAt,
        });
      }
      case 'capability.settle': {
        const { lock, tokenHash } = await this.#withVerifiedWorkerFence(payload);
        const barrier = await this.requireBarrier();
        if (!barrier.isHealthy()) throw new SupervisorError('barrier_corrupt', 'barrier 损坏', false);
        const now = this.now();
        return this.#withStorageWrite(async () => {
          await this.#withVerifiedWorkerFence(payload);
          const evidence = await this.#readAuthorityEvidence(this.getApp().storage, payload.scopeHash, payload.oldRequestId, payload.expectedRequestHash);
          const existing = await barrier.findActiveHold({
            scopeHash: payload.scopeHash,
            oldRequestId: payload.oldRequestId,
          });
          let allowReplace = false;
          if (existing) {
            if (existing.oldRequestId !== payload.oldRequestId) {
              throw new SupervisorError('stale_settlement_hold', '同 scope active barrier oldRequestId 不匹配', false);
            }
            const sameWorker = existing.ownerToken === lock.ownerToken
              && existing.workerEpoch === lock.epoch
              && existing.workerSession === lock.sessionId
              && existing.workerTokenHash === tokenHash
              && existing.workerPid === lock.pid
              && Math.abs(existing.workerStartTime - lock.processStartTime) <= 5000;
            if (sameWorker) {
              allowReplace = true;
            } else {
              let oldPidDead = false;
              try { process.kill(existing.workerPid, 0); } catch (error) { oldPidDead = error?.code !== 'EPERM'; }
              if (!oldPidDead) {
                try {
                  const info = this.provider.readProcess?.(existing.workerPid);
                  if (info && Math.abs(info.processStartTime - existing.workerStartTime) > 5000) oldPidDead = true;
                } catch { /* conservative */ }
              }
              const supersededEpoch = lock.epoch > existing.workerEpoch;
              const graceExpired = typeof existing.orphanSince === 'number' && existing.orphanSince + 30_000 <= now;
              if (!oldPidDead && !supersededEpoch && !graceExpired) {
                throw new SupervisorError('stale_generation', '旧 reconcileHold authorization 仍有效，拒绝并发 settle', false);
              }
              allowReplace = true;
            }
          }
          try {
            await this.#withVerifiedWorkerFence(payload);
            await barrier.installHold({
              scopeHash: payload.scopeHash,
              oldRequestId: payload.oldRequestId,
              holdToken: payload.holdToken,
              state: 'active',
              outcome: evidence.outcome,
              evidenceIds: evidence.evidenceIds,
              evidenceHashes: evidence.evidenceHashes,
              evidenceHash: evidence.evidenceHash,
              phase: payload.phase ?? (payload.reintentKey ? 'reintent-prepare' : 'reconciling'),
              reintentKey: payload.reintentKey ?? null,
              oldLineageRootId: payload.oldLineageRootId ?? null,
              ownerToken: lock.ownerToken,
              workerEpoch: lock.epoch,
              workerPid: lock.pid,
              workerStartTime: lock.processStartTime,
              workerTokenHash: tokenHash,
              workerSession: lock.sessionId,
              attempt: payload.attempt ?? 1,
              now,
              expiresAt: now + 60_000,
              allowReplace,
            });
          } catch (error) {
            if (error instanceof BarrierError) throw new SupervisorError(error.code, error.message, error.retryable);
            throw error;
          }
          await this.#withVerifiedWorkerFence(payload);
          if (this.capability && typeof this.capability.clearIdempotencyScope === 'function') {
            await this.capability.clearIdempotencyScope(payload.scopeHash);
          }
          return {
            outcome: evidence.outcome,
            evidenceIds: evidence.evidenceIds,
            evidenceHashes: evidence.evidenceHashes,
            evidenceHash: evidence.evidenceHash,
            holdToken: payload.holdToken,
            expiresAt: now + 60_000,
            workerEpoch: lock.epoch,
            leaseUntil: lock.leaseUntil,
            attempt: payload.attempt ?? 1,
          };
        });
      }
      case 'settlementHold.confirmRenew': {
        const { lock, tokenHash } = await this.#withVerifiedWorkerFence(payload);
        const barrier = await this.requireBarrier();
        if (!barrier.isHealthy()) throw new SupervisorError('barrier_corrupt', 'barrier 损坏', false);
        try {
          const renewed = await this.#withOptionalStorageWrite(async () => {
            await this.#withVerifiedWorkerFence(payload);
            const now = this.now();
            const hold = await barrier.getHoldByToken({
              scopeHash: payload.scopeHash,
              holdToken: payload.holdToken,
              attempt: payload.attempt,
            });
            if (hold && hold.state !== 'released' && hold.revokedAt === null) {
              await this.#authoritativeRefreshHold(barrier, hold, now, payload.expectedRequestHash,
                () => this.#withVerifiedWorkerFence(payload));
            }
            await this.#withVerifiedWorkerFence(payload);
            return barrier.confirmRenew({
              ...payload,
              currentWorkerTokenHash: tokenHash,
              lockRecord: lock,
              proofKey: this.proofKey,
              now,
            });
          });
          return renewed?.ok ? renewed.result : renewed;
        } catch (error) {
          if (error instanceof BarrierError) throw new SupervisorError(error.code, error.message, error.retryable);
          throw error;
        }
      }
      case 'settlementHold.adopt': {
        const { lock, tokenHash } = await this.#withVerifiedWorkerFence(payload);
        const barrier = await this.requireBarrier();
        if (!barrier.isHealthy()) throw new SupervisorError('barrier_corrupt', 'barrier 损坏', false);
        try {
          const adopted = await this.#withOptionalStorageWrite(async () => {
            await this.#withVerifiedWorkerFence(payload);
            const now = this.now();
            let hold = await barrier.getHoldByToken({
              scopeHash: payload.scopeHash,
              holdToken: payload.holdToken,
              attempt: payload.attempt,
            });
            if (!hold) {
              hold = await barrier.getHoldByToken({
                scopeHash: payload.scopeHash,
                holdToken: payload.holdToken,
              });
            }
            if (hold && hold.state !== 'released' && hold.revokedAt === null) {
              await this.#authoritativeRefreshHold(barrier, hold, now, payload.expectedRequestHash,
                () => this.#withVerifiedWorkerFence(payload));
            }
            await this.#withVerifiedWorkerFence(payload);
            return barrier.adopt({
              ...payload,
              currentWorkerTokenHash: tokenHash,
              lockRecord: lock,
              proofKey: this.proofKey,
              now,
            });
          });
          return adopted?.ok ? adopted.result : adopted;
        } catch (error) {
          if (error instanceof BarrierError) throw new SupervisorError(error.code, error.message, error.retryable);
          throw error;
        }
      }
      case 'settlementHold.installIntentBound':
      case 'settlementHold.installOrdinaryIntentBound': {
        const { lock, tokenHash } = await this.#withVerifiedWorkerFence(payload);
        const barrier = await this.requireBarrier();
        if (!barrier.isHealthy()) throw new SupervisorError('barrier_corrupt', 'barrier 损坏', false);
        const oldScopeHash = payload.capabilityScope?.scopeHash ?? payload.oldScopeHash ?? null;
        if (!oldScopeHash || !/^[0-9a-f]{64}$/.test(oldScopeHash)) {
          throw new SupervisorError('old_scope_unresolvable', '无法唯一派生 oldScopeHash', false);
        }
        const now = this.now();
        return this.#withStorageWrite(async () => {
          await this.#withVerifiedWorkerFence(payload);
          const evidence = await this.#readAuthorityEvidence(this.getApp().storage, oldScopeHash, payload.oldRequestId, payload.expectedRequestHash);
          const existing = await barrier.findActiveHold({ scopeHash: oldScopeHash, oldRequestId: payload.oldRequestId });
          let holdToken;
          let attempt;
          let allowReplace = false;
          if (existing) {
            const sameWorker = existing.ownerToken === lock.ownerToken
              && existing.workerEpoch === lock.epoch
              && existing.workerSession === lock.sessionId
              && existing.workerTokenHash === tokenHash;
            if (sameWorker) {
              holdToken = existing.holdToken;
              attempt = existing.attempt;
            } else {
              let oldAlive = false;
              try { process.kill(existing.workerPid, 0); oldAlive = true; } catch (error) { oldAlive = error?.code === 'EPERM'; }
              const graceExpired = typeof existing.orphanSince === 'number' && existing.orphanSince + 30_000 <= now;
              if (oldAlive && lock.epoch <= existing.workerEpoch && !graceExpired) {
                throw new SupervisorError('stale_generation', '旧 authorization 仍有效，拒绝并发 install', false);
              }
              holdToken = `hold_${randomBytes(16).toString('hex')}`;
              attempt = existing.attempt + 1;
              allowReplace = true;
            }
          } else {
            holdToken = `hold_${randomBytes(16).toString('hex')}`;
            attempt = typeof payload.attempt === 'number' ? payload.attempt : 1;
          }
          const outcome = evidence.outcome;
          const phase = outcome === 'committed'
            ? 'reintent-authority-committed'
            : (payload.mode === 'ordinary_s0' ? 'reintent-prepare' : (payload.phase ?? 'reintent-prepare'));
          try {
            await this.#withVerifiedWorkerFence(payload);
            await barrier.installHold({
              scopeHash: oldScopeHash,
              oldRequestId: payload.oldRequestId,
              holdToken,
              state: 'active',
              outcome,
              evidenceIds: evidence.evidenceIds,
              evidenceHashes: evidence.evidenceHashes,
              evidenceHash: evidence.evidenceHash,
              phase,
              reintentKey: payload.reintentKey ?? null,
              oldLineageRootId: payload.oldLineageRootId ?? null,
              ownerToken: lock.ownerToken,
              workerEpoch: lock.epoch,
              workerPid: lock.pid,
              workerStartTime: lock.processStartTime,
              workerTokenHash: tokenHash,
              workerSession: lock.sessionId,
              attempt,
              now,
              expiresAt: now + 300_000,
              allowReplace,
            });
          } catch (error) {
            if (error instanceof BarrierError) throw new SupervisorError(error.code, error.message, error.retryable);
            throw error;
          }
          await this.#withVerifiedWorkerFence(payload);
          const renew = await barrier.confirmRenew({
            scopeHash: oldScopeHash,
            holdToken,
            attempt,
            oldRequestId: payload.oldRequestId,
            ownerToken: lock.ownerToken,
            epoch: lock.epoch,
            workerPid: lock.pid,
            workerStartTime: lock.processStartTime,
            workerSession: lock.sessionId,
            workerTokenHash: tokenHash,
            currentWorkerTokenHash: tokenHash,
            lockRecord: lock,
            proofKey: this.proofKey,
            now,
          });
          if (!renew?.result?.valid) {
            throw new SupervisorError(renew?.result?.reason ?? 'stale_settlement_hold', 'proof 签发失败', true);
          }
          return {
            valid: true,
            proof: renew.result.proof,
            holdToken,
            attempt,
            workerEpoch: lock.epoch,
            oldScopeHash,
            oldRequestId: payload.oldRequestId,
            outcome,
            phase,
            evidenceIds: evidence.evidenceIds,
            evidenceHashes: evidence.evidenceHashes,
            evidenceHash: evidence.evidenceHash,
            leaseUntil: lock.leaseUntil,
            expiresAt: renew.result.expiresAt,
            ...(outcome === 'committed' ? { authorityCommitted: true } : {}),
          };
        });
      }
      case 'settlementHold.release': {
        const { lock } = await this.#withVerifiedWorkerFence(payload);
        const barrier = await this.requireBarrier();
        if (!barrier.isHealthy()) throw new SupervisorError('barrier_corrupt', 'barrier 损坏', false);
        try {
          return await this.#withOptionalStorageWrite(async () => {
            await this.#withVerifiedWorkerFence(payload);
            if (payload.releaseReason === 's2_supersedes') {
              await this.#verifySupersessionRelease(payload);
            }
            await this.#withVerifiedWorkerFence(payload);
            return barrier.release({
            scopeHash: payload.scopeHash,
            oldRequestId: payload.oldRequestId,
            holdToken: payload.holdToken,
            attempt: payload.attempt ?? (await barrier.getHoldByToken({
              scopeHash: payload.scopeHash,
              holdToken: payload.holdToken,
            }))?.attempt,
            ownerToken: lock.ownerToken,
            workerEpoch: lock.epoch,
            workerPid: lock.pid,
            workerStartTime: lock.processStartTime,
            workerSession: lock.sessionId,
            workerTokenHash: lock.workerTokenHash,
            releaseReason: payload.releaseReason,
            evidence: payload.evidence ?? {},
            lockRecord: lock,
            now: this.now(),
            });
          });
        } catch (error) {
          if (error instanceof BarrierError) throw new SupervisorError(error.code, error.message, error.retryable);
          throw error;
        }
      }
      case 'settlementHold.recoverBarrier': {
        await this.#withVerifiedWorkerFence(payload);
        const barrier = await this.requireBarrier({ autoRecover: false });
        try {
          await this.#withVerifiedWorkerFence(payload);
          return await barrier.recoverPendingState({ now: this.now() });
        } catch (error) {
          if (error instanceof BarrierError) throw new SupervisorError(error.code, error.message, error.retryable);
          throw error;
        }
      }
      case 'settlementHold.rebuildBarrier':
      case 'settlementHold.repairFromEvidence': {
        const { lock } = await this.#withVerifiedWorkerFence({ ...payload, fence: payload.fence });
        void lock;
        const barrier = await this.requireBarrier({ autoRecover: false });
        const result = await this.#withOptionalStorageWrite(async () => {
          await this.#withVerifiedWorkerFence(payload);
          return this.#handleRebuildBarrierPage(barrier, payload);
        });
        // 重建成功后轮换 proofKey，旧 proof 全部失效（worker 重新握手）。
        if (result?.rebuilt) {
          await this.#withVerifiedWorkerFence(payload);
          const nextProofKey = randomBytes(32).toString('hex');
          this.proofKey = Buffer.from(nextProofKey, 'hex');
          if (this.child?.connected) {
            try {
              this.child.send({ type: 'worker.proofKey', token: this.workerToken, proofKey: nextProofKey });
            } catch { /* ignore */ }
          }
        }
        return result;
      }
      case 'proofConsumption.planCleanup':
      case 'proofConsumption.planCompaction':
      case 'proofConsumption.finalizeCleanup':
      case 'proofConsumption.finalizeCompaction':
      case 'proofConsumption.abortCleanup':
      case 'proofConsumption.foldSpill': {
        await this.#withVerifiedWorkerFence({ ...payload, fence: payload.fence });
        const barrier = await this.requireBarrier();
        if (!barrier.isHealthy()) throw new SupervisorError('barrier_corrupt', 'barrier 损坏', false);
        const now = this.now();
        try {
          const guarded = (fn) => this.#withOptionalStorageWrite(async () => {
            await this.#withVerifiedWorkerFence(payload);
            return fn();
          });
          if (method === 'proofConsumption.planCleanup') {
            return await guarded(() => barrier.planProofCleanup({ proofKey: this.proofKey, now }));
          }
          if (method === 'proofConsumption.planCompaction') {
            return await guarded(() => barrier.planProofCompaction({ proofKey: this.proofKey, now }));
          }
          if (method === 'proofConsumption.finalizeCleanup') {
            return await guarded(() => barrier.finalizeProofCleanup({
              cleanupId: payload.cleanupId, manifestMac: payload.manifestMac, proofKey: this.proofKey, now,
            }));
          }
          if (method === 'proofConsumption.finalizeCompaction') {
            return await guarded(() => barrier.finalizeProofCompaction({
              cleanupId: payload.cleanupId, manifestMac: payload.manifestMac, proofKey: this.proofKey, now,
            }));
          }
          if (method === 'proofConsumption.foldSpill') {
            const mode = payload.mode === 'refresh' ? 'refresh' : 'fold';
            return await guarded(() => barrier.foldProofSpill({ mode, now }));
          }
          return await guarded(() => barrier.abortProofCleanup({
            cleanupId: payload.cleanupId, reason: payload.reason, proofKey: this.proofKey, now,
          }));
        } catch (error) {
          if (error instanceof BarrierError) throw new SupervisorError(error.code, error.message, error.retryable);
          throw error;
        }
      }
      case 'capability.internalCommit': {
        const { lock, tokenHash } = await this.#withVerifiedWorkerFence(payload);
        if (payload.requestKind !== 'reintent') {
          throw new SupervisorError('validation_error', '仅支持 reintent internalCommit', false);
        }
        const barrier = await this.requireBarrier();
        if (!barrier.isHealthy()) throw new SupervisorError('barrier_corrupt', 'barrier 损坏', false);
        const hold = await barrier.getHoldByToken({
          scopeHash: payload.oldScopeHash,
          holdToken: payload.holdToken,
          attempt: payload.attempt,
        });
        if (!hold || hold.state === 'released' || hold.revokedAt !== null) {
          throw new SupervisorError('stale_settlement_hold', 'barrier 行缺失/已释放', false);
        }
        if (hold.ownerToken !== lock.ownerToken || hold.workerEpoch !== lock.epoch
          || hold.workerSession !== lock.sessionId || hold.workerTokenHash !== tokenHash
          || hold.workerPid !== lock.pid
          || Math.abs(hold.workerStartTime - lock.processStartTime) > 5000) {
          throw new SupervisorError('stale_settlement_hold', 'barrier authorization 不匹配', false);
        }
        if (hold.scopeHash !== payload.oldScopeHash
          || (payload.oldRequestId && hold.oldRequestId !== payload.oldRequestId)
          || (payload.reintentKey && hold.reintentKey && hold.reintentKey !== payload.reintentKey)
          || (payload.oldLineageRootId && hold.oldLineageRootId && hold.oldLineageRootId !== payload.oldLineageRootId)) {
          throw new SupervisorError('stale_settlement_hold', 'barrier 绑定不匹配', false);
        }
        const data = payload.data;
        if (!isObject(data) || data.op !== 'reintent' || data.v !== 1) {
          throw new SupervisorError('validation_error', 'reintent op data 非法', false);
        }
        if (data.oldScopeHash !== payload.oldScopeHash || data.oldRequestId !== payload.oldRequestId) {
          throw new SupervisorError('validation_error', 'reintent op oldScope/oldRequest 不匹配', false);
        }
        const maintenanceFence = this.#makeMaintenanceFence(lock, tokenHash);
        const now = this.now();
        return this.#withStorageWrite(async (session) => {
          await this.#withVerifiedWorkerFence(payload);
          await maintenanceFence.assert();
          const storage = this.getApp().storage;
          const evidence = await this.#readAuthorityEvidence(storage, payload.oldScopeHash, payload.oldRequestId, payload.expectedRequestHash);
          if (evidence.outcome === 'committed') {
            await this.#withVerifiedWorkerFence(payload);
            await maintenanceFence.assert();
            await barrier.updateHoldPhase({
              scopeHash: payload.oldScopeHash,
              holdToken: payload.holdToken,
              attempt: payload.attempt,
              outcome: 'committed',
              evidenceHash: evidence.evidenceHash,
              phase: 'reintent-authority-committed',
              reintentKey: payload.reintentKey ?? hold.reintentKey,
              oldLineageRootId: payload.oldLineageRootId ?? hold.oldLineageRootId,
              now,
            });
            return {
              status: 'conflict',
              code: 'reconcile_authority_committed',
              outcome: 'committed',
              evidenceIds: evidence.evidenceIds,
              evidenceHashes: evidence.evidenceHashes,
              evidenceHash: evidence.evidenceHash,
            };
          }
          if (evidence.outcome !== 'not_committed') {
            throw new SupervisorError('idempotency_authority_unavailable', '旧 key 权威状态未定', true);
          }
          if (hold.outcome !== 'not_committed') {
            await this.#withVerifiedWorkerFence(payload);
            await maintenanceFence.assert();
            await barrier.updateHoldPhase({
              scopeHash: payload.oldScopeHash,
              holdToken: payload.holdToken,
              attempt: payload.attempt,
              outcome: 'not_committed',
              evidenceHash: evidence.evidenceHash,
              phase: hold.phase,
              now,
            });
          }
          await this.#withVerifiedWorkerFence(payload);
          await maintenanceFence.assert();
          const commitResult = await storage.commitMaintenanceInternalObject({
            eventSpecs: [{ type: 'internal_object_op', data }],
            puts: [],
            tombstones: [],
            opRecord: { scopeHash: data.scopeHash, requestHash: data.requestHash },
            expect: { marker: null },
          }, session.permit, maintenanceFence);
          const opId = commitResult.opId ?? data.opId;
          await this.#withVerifiedWorkerFence(payload);
          await barrier.updateHoldPhase({
            scopeHash: payload.oldScopeHash,
            holdToken: payload.holdToken,
            attempt: payload.attempt,
            outcome: 'not_committed',
            evidenceHash: evidence.evidenceHash,
            phase: 'reintent-ab-committed',
            reintentKey: payload.reintentKey ?? hold.reintentKey,
            oldLineageRootId: payload.oldLineageRootId ?? hold.oldLineageRootId,
            reintentOpId: opId,
            releaseEligible: true,
            now: this.now(),
          });
          return {
            status: commitResult.status,
            opId,
            opAt: commitResult.opAt ?? null,
            result: commitResult.result ?? null,
            storageWriteEpoch: commitResult.storageWriteEpoch ?? null,
          };
        });
      }
      default:
        throw new SupervisorError('validation_error', `未知 IPC method ${String(method)}`, false);
    }
  }

  requestBarrierRepair() {
    if (!this.child?.connected) return false;
    try {
      this.child.send({ type: 'worker.repairBarrier', token: this.workerToken });
      return true;
    } catch {
      return false;
    }
  }

  notify(job) {
    if (!this.child?.connected) return false;
    try {
      this.child.send({ type: 'job.notify', token: this.workerToken, payload: job ?? null });
      return true;
    } catch {
      return false;
    }
  }

  async canAutoStartSidecar() {
    // 仅当 dispose 已确认 worker 真正退出并清理 gate 后才放行，避免 worker 仍活时并发自动启动 sidecar。
    if (this.disposed) return this.disposeWorkerExited === true;
    const lockPath = maintenancePaths(this.dataDir).lockPath;
    let text;
    try {
      text = await readFile(lockPath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return true;
      return false; // P2：lock 读取失败 fail-closed
    }
    let lock;
    try { lock = JSON.parse(text); } catch { return false; } // 损坏 JSON fail-closed
    if (!isMaintenanceLockShape(lock)) return false; // 缺失 pid/字段损坏不得误判无锁
    const now = this.now();
    // LCK-3 live 判定：lease 新鲜且未 fenced/revoked；过期/显式 fence/revokedAt 均按无锁处理。
    const leaseLive = typeof lock.leaseUntil === 'number' && now < lock.leaseUntil
      && lock.fenced !== true && (lock.revokedAt === null || lock.revokedAt === undefined);
    if (!leaseLive) return true;
    // worker pid dead/start mismatch：gate 立即失效（不等 lease 90s）。
    if (!pidAlive(lock.pid)) return true;
    // 身份 provider 读取 startTime；若可读且 mismatch 视为旧 worker 已死/被复用。
    try {
      const started = this.provider.readProcess?.(lock.pid);
      if (started && Math.abs(started.processStartTime - lock.processStartTime) > 5000) return true;
    } catch {
      // provider 暂不可读时按 lease 仍 live 处理（保守阻断自动启动）。
    }
    // P1-6：只要 LCK-3 仍被存活 worker 持有，任何缺失/不匹配/损坏 gate 都必须 fail-closed 阻断，
    // 不得因为 gate identity mismatch 返回 true 让 sidecar 与 maintenance worker 并发启动。
    const gate = await readJsonSafe(maintenancePaths(this.dataDir).gatePath, null);
    if (!gate) return false;
    evaluateMaintenanceGate({
      dataDir: this.dataDir,
      lock,
      gate,
      now,
    });
    return false;
  }

  #startStuckWatch() {
    if (this.stuckPollTimer) return;
    if (!this.sidecarSupervisor || typeof this.sidecarSupervisor.readReconcilePlannerStuck !== 'function') return;
    const poll = async () => {
      if (this.disposed || this.stuckPollInFlight) return;
      this.stuckPollInFlight = true;
      const controller = new AbortController();
      this.stuckPollController = controller;
      const timer = setTimeout(() => {
        try { controller.abort('poll_timeout'); } catch { /* ignore */ }
      }, 500);
      timer.unref?.();
      try {
        const result = await this.sidecarSupervisor.readReconcilePlannerStuck({
          timeoutMs: 500,
          signal: controller.signal,
        });
        if (result?.available === true && result?.confirmed === true) {
          if (!this.stuckRestartInProgress) void this.#handleStuckRestart();
        }
      } catch { /* status read errors are tolerated */ } finally {
        clearTimeout(timer);
        if (this.stuckPollController === controller) this.stuckPollController = null;
        this.stuckPollInFlight = false;
      }
    };
    this.stuckPollTimer = setInterval(() => { void poll(); }, this.stuckPollMs);
    this.stuckPollTimer.unref?.();
  }

  #isManagedSidecarInstance() {
    const supervisor = this.sidecarSupervisor;
    if (!supervisor) return false;
    try {
      const snap = typeof supervisor.snapshot === 'function' ? supervisor.snapshot() : null;
      if (typeof supervisor.isManagedInstance === 'function') {
        if (supervisor.isManagedInstance() === true) return true;
      }
      if (snap && typeof snap === 'object') {
        return snap.managed === true && snap.attached === false
          && snap.manualStart !== true && snap.detached !== true;
      }
    } catch { /* ignore */ }
    return false;
  }

  async #captureManagedEngineInfo() {
    const supervisor = this.sidecarSupervisor;
    let packId = null;
    let enginePid = null;
    let engineStartedAt = null;
    try {
      const snap = typeof supervisor.snapshot === 'function' ? supervisor.snapshot() : null;
      if (snap && typeof snap === 'object') {
        packId = typeof snap.activePackId === 'string' ? snap.activePackId
          : (typeof snap.inference?.active?.packId === 'string' ? snap.inference.active.packId : null);
        const pid = snap.enginePid ?? snap.inference?.active?.engine?.pid ?? snap.inference?.engine?.pid;
        if (Number.isInteger(pid)) enginePid = pid;
        const started = snap.engineProcessStartTime
          ?? snap.inference?.active?.engine?.processStartTime
          ?? snap.inference?.engine?.processStartTime
          ?? snap.engineStartedAt
          ?? snap.inference?.active?.engine?.startedAt
          ?? snap.inference?.engine?.startedAt;
        if (typeof started === 'number') engineStartedAt = started;
      }
    } catch { /* ignore */ }
    if ((!packId || !enginePid) && typeof supervisor.inferenceStatus === 'function') {
      try {
        const inf = await supervisor.inferenceStatus();
        const data = inf?.data ?? inf;
        if (!packId && typeof data?.active?.packId === 'string') packId = data.active.packId;
        const pid = data?.active?.engine?.pid ?? data?.engine?.pid;
        if (!enginePid && Number.isInteger(pid)) enginePid = pid;
        const started = data?.active?.engine?.processStartTime
          ?? data?.engine?.processStartTime
          ?? data?.active?.engine?.startedAt
          ?? data?.engine?.startedAt;
        if (engineStartedAt === null && typeof started === 'number') engineStartedAt = started;
      } catch { /* ignore */ }
    }
    // Always capture the OS process start identity at capture time (never health-ready time);
    // falls back to ps lstart when view lacks processStartTime.
    if (Number.isInteger(enginePid) && enginePid > 0) {
      let actual = null;
      try {
        const mod = await import('./reconcile-safe-lock.mjs');
        if (typeof mod.processStartTimeOf === 'function') actual = mod.processStartTimeOf(enginePid);
      } catch { actual = null; }
      if (typeof actual === 'number' && Number.isFinite(actual)) engineStartedAt = actual;
      else if (typeof engineStartedAt === 'number' && Number.isFinite(engineStartedAt)) {
        // Legacy health-ready timestamp: convert only if ps is unavailable; keep as fallback.
      } else {
        engineStartedAt = null;
      }
    }
    return { packId, enginePid, engineStartedAt };
  }

  #stuckStartSucceeded(result) {
    if (!result || typeof result !== 'object') return false;
    if (result.error) return false;
    const stateOk = result.state === 'ready'
      || (result.state === 'degraded' && result.available === true)
      || (result.running === true && result.state === undefined);
    if (!stateOk) return false;
    if (Object.prototype.hasOwnProperty.call(result, 'managed')
      && !(result.managed === true && result.attached !== true)) return false;
    return true;
  }

  async #handleStuckRestart() {
    if (this.disposed || this.stuckRestartInProgress) return;
    const supervisor = this.sidecarSupervisor;
    if (!supervisor) return;
    if (this.now() < this.stuckRestartCooldownUntil) return;
    if (!this.#isManagedSidecarInstance()) {
      this.stuckRestartLastResult = { status: 'external_not_managed' };
      return;
    }
    const stillStuckConfirmed = async () => {
      try {
        if (typeof supervisor.readReconcilePlannerStuck !== 'function') return true;
        const latest = await supervisor.readReconcilePlannerStuck({
          timeoutMs: 500, signal: AbortSignal.timeout(500),
        });
        if (latest?.available === true && latest?.confirmed === false) return false;
        return true;
      } catch { return true; }
    };
    // Re-check before stopping: provider may have settled since the watcher poll.
    if (!(await stillStuckConfirmed())) {
      this.stuckRestartLastResult = { status: 'stuck_cleared' };
      return;
    }
    this.stuckRestartInProgress = true;
    this.stuckRestartAttempts += 1;
    this.stuckRestartLastWarning = null;
    try {
      if (typeof supervisor.setAutoRestartSuspended === 'function') {
        supervisor.setAutoRestartSuspended(true);
      }
      if (!(await stillStuckConfirmed())) {
        this.stuckRestartLastResult = { status: 'stuck_cleared' };
        return;
      }
      const { packId, enginePid, engineStartedAt } = await this.#captureManagedEngineInfo();
      if (packId && typeof supervisor.stopEngineWithTimeout === 'function') {
        try {
          await supervisor.stopEngineWithTimeout(packId, {
            timeoutMs: 1500,
            signal: AbortSignal.timeout(1500),
          });
        } catch { /* continue to sidecar stop */ }
      }
      if (!(await stillStuckConfirmed())) {
        this.stuckRestartLastResult = { status: 'stuck_cleared' };
        return;
      }
      let stopResult = null;
      let stopError = null;
      try {
        if (typeof supervisor.stopManagedSidecarWithEngineCleanup === 'function') {
          stopResult = await supervisor.stopManagedSidecarWithEngineCleanup({
            stopTimeoutMs: 5000,
            enginePid,
            engineStartedAt,
          });
        } else if (typeof supervisor.stop === 'function') {
          stopResult = await supervisor.stop({ includeAttached: false, timeoutMs: 5000 });
        }
      } catch (error) {
        stopError = error?.code ?? 'stop_failed';
      }
      const stopCode = stopError ?? (stopResult?.error?.code ?? null);
      const stopState = stopResult?.state;
      if (stopCode || (stopState !== 'stopped' && stopState !== undefined)) {
        this.stuckRestartLastWarning = 'reconcile_stuck_restart_failed';
        this.stuckRestartLastResult = {
          status: 'stop_failed',
          code: stopCode ?? stopState ?? 'stop_incomplete',
          attempts: this.stuckRestartAttempts,
        };
        this.stuckRestartCooldownUntil = this.now() + 30_000;
        return;
      }
      // Wait for maintenance gate/LCK-3 release before any start (never start while worker holds LCK-3).
      const gateDeadline = this.now() + this.RECONCILE_STUCK_GATE_WAIT_MS;
      let gateOpen = false;
      for (;;) {
        let canStart = false;
        try {
          canStart = typeof this.canAutoStartSidecar === 'function'
            ? await this.canAutoStartSidecar() === true
            : true;
        } catch {
          canStart = false;
        }
        if (canStart) { gateOpen = true; break; }
        if (this.disposed) break;
        if (this.now() >= gateDeadline) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (!gateOpen) {
        this.stuckRestartLastWarning = 'planner_stuck_gate_wait';
        this.stuckRestartLastResult = { status: 'gate_wait_timeout', attempts: this.stuckRestartAttempts };
        this.stuckRestartCooldownUntil = this.now() + 30_000;
        return;
      }
      let started = false;
      let lastStartCode = null;
      const retries = [0, 250, 500, 1000];
      for (let attempt = 0; attempt < retries.length; attempt += 1) {
        if (retries[attempt] > 0) {
          await new Promise((resolve) => setTimeout(resolve, retries[attempt]));
        }
        if (this.disposed) break;
        try {
          const startedNow = typeof this.canAutoStartSidecar === 'function'
            ? await this.canAutoStartSidecar() === true
            : true;
          if (!startedNow) {
            if (lastStartCode === null) lastStartCode = 'gate_closed';
            continue;
          }
          const startResult = await supervisor.start();
          if (this.#stuckStartSucceeded(startResult)) {
            started = true;
            lastStartCode = null;
            break;
          }
          lastStartCode = startResult?.error?.code
            ?? (typeof startResult?.state === 'string' ? startResult.state : 'start_failed');
        } catch (error) {
          lastStartCode = error?.code ?? 'start_failed';
        }
      }
      if (started) {
        this.stuckRestartLastResult = { status: 'restarted' };
        this.stuckRestartLastWarning = null;
        this.stuckRestartCooldownUntil = 0;
        this.stuckRestartAttempts = 0;
      } else {
        this.stuckRestartLastWarning = 'reconcile_stuck_restart_failed';
        this.stuckRestartLastResult = {
          status: 'start_failed',
          code: lastStartCode ?? 'start_failed',
          attempts: this.stuckRestartAttempts,
        };
        this.stuckRestartCooldownUntil = this.now() + 30_000;
      }
    } finally {
      if (typeof supervisor.setAutoRestartSuspended === 'function') {
        supervisor.setAutoRestartSuspended(false);
      }
      this.stuckRestartInProgress = false;
    }
  }

  async dispose() {
    this.disposed = true;
    this.stopping = true;
    this.disposeWorkerExited = false;
    this.sidecarRestoredOnDispose = false;
    this.#clearSidecarRestoreTimer();
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.stuckPollTimer) {
      clearInterval(this.stuckPollTimer);
      this.stuckPollTimer = null;
    }
    if (this.stuckPollController) {
      try { this.stuckPollController.abort('dispose'); } catch { /* ignore */ }
      this.stuckPollController = null;
    }
    const workerExited = await this.#killChild();
    this.disposeWorkerExited = workerExited === true;
    if (this.disposeWorkerExited) {
      this.gate = null;
      await rm(maintenancePaths(this.dataDir).gatePath, { force: true }).catch(() => undefined);
    }
    if (this.sidecarStoppedByWorker && this.disposeWorkerExited) {
      // P1-3：dispose 时若仍有被维护暂停的 sidecar 未恢复，收口前恢复一次并清除 pending，
      // 避免 attached 外部 sidecar 因 worker 退出/关闭永久停摆。使用 manual 启动使其不随本进程退出被父监督杀死。
      try {
        if (this.sidecarSupervisor && typeof this.sidecarSupervisor.start === 'function') {
          await this.sidecarSupervisor.start({ manual: true });
          this.sidecarRestoredOnDispose = this.#sidecarIsRunning();
        }
      } catch { /* dispose 不抛出 */ }
      this.sidecarStoppedByWorker = false;
      this.sidecarRestoreAttempts = 0;
    }
    if (this.barrierFallback) {
      await this.barrierFallback.close().catch(() => undefined);
      this.barrierFallback = null;
    }
    this.gate = null;
  }
}

export async function createReconcileSupervisor(options) {
  const supervisor = new ReconcileSupervisor(options);
  await supervisor.start();
  return supervisor;
}

export { SupervisorError, WORKER_ENTRY_REL };
