// C2.1 daemon-side reconcile worker supervisor（fork/私有 IPC token+proofKey/看门狗/gate/
// capability.settle/internalCommit/settlementHold.* 执行）。

import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  maintenancePaths,
  processIdentityMatchesRecord,
  readMaintenanceLock,
} from './reconcile-maintenance.mjs';
import {
  BarrierError,
  openCapabilityBarrier,
} from './reconcile-barrier.mjs';

const WORKER_ENTRY_REL = 'packages/mcp/src/reconcile-worker.mjs';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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
    this.pendingRequests = new Map();
    this.requestSeq = 0;
    this.lastError = null;
    this.lastTickError = null;
    this.lastTickResult = null;
    this.lastWorkerStderr = '';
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
    };
  }

  async requireBarrier() {
    let barrier = null;
    if (this.capability && typeof this.capability.barrier === 'function') {
      barrier = this.capability.barrier();
      if (!barrier && typeof this.capability.ensureBarrier === 'function') {
        barrier = await this.capability.ensureBarrier();
      }
    }
    if (!barrier) {
      if (!this.barrierFallback) {
        this.barrierFallback = await openCapabilityBarrier({ dataDir: this.dataDir, now: this.now });
      }
      barrier = this.barrierFallback;
    }
    if (!barrier) throw new SupervisorError('barrier_corrupt', 'barrier runtime unavailable');
    return barrier;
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
      this.#spawnWorker();
      this.#startWatchdog();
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
        // P1-6：worker 在 tick 中 SIGKILL 后 sidecar 可能仍停在 quiesce；由 supervisor 负责恢复启动。
        if (this.sidecarStoppedByWorker && !this.disposed && !this.stopping) {
          this.sidecarStoppedByWorker = false;
          setTimeout(() => {
            if (this.disposed || this.stopping) return;
            if (this.sidecarSupervisor && typeof this.sidecarSupervisor.start === 'function') {
              void this.sidecarSupervisor.start().catch(() => undefined);
            }
          }, 100).unref?.();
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
    if (!child) return;
    this.stopping = true;
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    const deadline = this.now() + 1000;
    while (child.exitCode === null && this.now() < deadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    }
    if (child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    }
    if (this.child === child) {
      this.child = null;
      this.childPid = null;
    }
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
      response = { ok: false, error: { code, retryable } };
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
    const pageRecord = { version: 1, scanId, pageIndex, pageCount, pageDigest: payload.pageDigest, items };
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
    const mergedItems = [];
    for (let index = 0; index < pageCount - 1; index += 1) {
      const expectedDigest = pageDigests[String(index)];
      const page = await this.#readRebuildPage(scanId, index, expectedDigest);
      mergedItems.push(...page.items);
    }
    mergedItems.push(...items);
    try {
      await this.#withVerifiedWorkerFence(payload);
      const rawRebuild = await barrier.rebuildBarrier({
        v: 1,
        scanId,
        pageIndex,
        pageCount,
        prevPageDigest: payload.prevPageDigest,
        items: mergedItems,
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
    if (!lock
      || lock.ownerToken !== fence.ownerToken
      || lock.epoch !== fence.epoch
      || lock.fenced === true
      || (lock.revokedAt !== null && lock.revokedAt !== undefined)
      || !(now < lock.leaseUntil)) {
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
          || !(at < current.leaseUntil)
          || current.pid !== lock.pid
          || Math.abs(current.processStartTime - lock.processStartTime) > 5000
          || current.workerTokenHash !== expectedTokenHash) {
          throw new SupervisorError('maintenance_fence_failed', 'maintenance fence assert 失败', true);
        }
      },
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
    const text = JSON.stringify(page);
    if (Buffer.byteLength(text, 'utf8') > 4 * 1024 * 1024) {
      throw new SupervisorError('barrier_repair_evidence_invalid', 'rebuild page 超过 4MiB', false);
    }
    await writeJsonDurable(path, page);
  }

  async #readRebuildPage(scanId, pageIndex, expectedDigest) {
    const page = await readJsonSafe(this.#rebuildPagePath(scanId, pageIndex), null);
    if (!page || page.scanId !== scanId || page.pageIndex !== pageIndex
      || !Array.isArray(page.items) || page.pageDigest !== expectedDigest) {
      throw new SupervisorError('barrier_repair_evidence_invalid', 'rebuild staging page 缺失/损坏', false);
    }
    return page;
  }

  async #deleteRebuildStaging(scanId) {
    await rm(this.#rebuildScanPath(scanId), { force: true }).catch(() => undefined);
    await rm(join(this.dataDir, 'reconcile', 'rebuild-scan', scanId), { recursive: true, force: true }).catch(() => undefined);
  }

  async handleRequest(method, payload, child, token) {
    // P0-2：仅当前在运行的 worker 子进程 + 当前 plaintext token 可进入任意 mutation handler；
    // 旧 worker 晚到消息一律 ipc_unauthorized 零写（即使 async 链路在 restart 后才继续）。
    if (!child || child !== this.child || typeof token !== 'string'
      || this.workerToken === null || token !== this.workerToken) {
      throw new SupervisorError('ipc_unauthorized', '非当前 worker 请求', false);
    }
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
          return { stopped: true, skipped: true, wasRunning: false };
        }
        const wasRunning = typeof this.sidecarSupervisor.snapshot === 'function'
          && this.sidecarSupervisor.snapshot()?.running === true;
        await this.sidecarSupervisor.stop({
          includeAttached: true,
          timeoutMs: typeof payload.timeoutMs === 'number' ? payload.timeoutMs : 5000,
        });
        this.sidecarStoppedByWorker = wasRunning;
        return { stopped: true, wasRunning };
      }
      case 'sidecar.start': {
        await this.#withVerifiedWorkerFence(payload);
        if (!this.sidecarSupervisor || typeof this.sidecarSupervisor.start !== 'function') {
          this.sidecarStoppedByWorker = false;
          return { started: true, skipped: true };
        }
        await this.sidecarSupervisor.start().catch(() => undefined);
        this.sidecarStoppedByWorker = false;
        return { started: true };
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
      case 'settlementHold.rebuildBarrier':
      case 'settlementHold.repairFromEvidence': {
        const { lock } = await this.#withVerifiedWorkerFence({ ...payload, fence: payload.fence });
        void lock;
        const barrier = await this.requireBarrier();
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
    const lock = await readMaintenanceLock(this.dataDir);
    if (!lock) return true;
    const now = this.now();
    // LCK-3 live 判定：lease 新鲜且未 fenced/revoked；过期/显式 fence/revokedAt 均按无锁处理。
    const leaseLive = typeof lock.leaseUntil === 'number' && now < lock.leaseUntil
      && lock.fenced !== true && (lock.revokedAt === null || lock.revokedAt === undefined);
    if (!leaseLive) return true;
    // worker pid dead/start mismatch：gate 立即失效（不等 lease 90s）。
    let pidAlive = false;
    try { process.kill(lock.pid, 0); pidAlive = true; } catch (error) { pidAlive = error?.code === 'EPERM'; }
    if (!pidAlive) return true;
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

  async dispose() {
    this.disposed = true;
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    await this.#killChild();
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
