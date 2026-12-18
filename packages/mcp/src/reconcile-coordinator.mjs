// C2.1 production maintenance coordinator（运行在 daemon fork 的受监督 worker 子进程内）。
//
// 只做 outbox/reconcile 编排：直接持有 LCK-3/outbox LCK-5/6/reconcile 本地元数据文件；
// 不打开 storage adapter、不读写 L2/FactIndex/marker/opIndex；所有 capability 查询、
// barrier 安装/confirmRenew/release、storage 条件提交与 sidecar 停止/启动都经 daemon 私有 IPC。

import { createHmac, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { readdir, readFile as readFileText, rm } from 'node:fs/promises';
import {
  canonicalJson,
  ensurePrivateDir,
  fsyncDir,
  readJsonSafe,
  sha256Hex,
  writeJsonDurable,
} from './reconcile-safe-lock.mjs';
import { streamRepairScan, validateReintentTerminalSummary } from './reconcile-proof-protocol.mjs';
import { readMaintenanceLock } from './reconcile-maintenance.mjs';
import { scanFactConflictsForTick } from './fact-reconcile-job.mjs';
import { ReconcileJobStore } from './reconcile-jobs.mjs';
import {
  MemoryReconcilePlanner,
  createReconcilePlannerQueue,
  RECONCILE_DEFAULT_TIMEOUT_MS,
  RECONCILE_DEFAULT_MAX_INPUT_SIDES,
  RECONCILE_TICK_PLANNER_CAP_MS,
  RECONCILE_TICK_WORK_BUDGET_MS,
  RECONCILE_TICK_PLANNER_RESERVE_MS,
  RECONCILE_PHASE_S_BUDGET_MS,
} from './reconcile-planner.mjs';
import {
  processFactConflictJobAttempt,
  attemptKeyHashFor,
  expectedResolverDecisionHash,
  FACT_TERMINAL_PROVENANCE,
} from './reconcile-fact-attempt.mjs';
import { runFactConflictScanPhase } from './reconcile-fact-phase-s.mjs';
import {
  loadPhaseQState,
  savePhaseQState,
  loadPhaseSScanCursor,
  savePhaseSScanCursor,
  loadCleanupCursor,
  saveCleanupCursor,
} from './reconcile-c23-state.mjs';
import { classifyQuiescePage, QUIESCE_WINDOW_LEGACY, QUIESCE_CLASSIFIER_PAGE_SIZE } from './reconcile-quiesce-classifier.mjs';
import { runQuiesceJob } from './reconcile-quiesce-runner.mjs';

let outboxModulesPromise = null;

export async function loadOutboxModules() {
  if (!outboxModulesPromise) {
    outboxModulesPromise = (async () => {
      const workerHostUrl = new URL('../../memory-runtime/dist/sidecar/outbox/worker-host.js', import.meta.url);
      const reintentUrl = new URL('../../memory-runtime/dist/sidecar/outbox/reintent.js', import.meta.url);
      const holdUrl = new URL('../../memory-runtime/dist/sidecar/outbox/reconcile-hold.js', import.meta.url);
      const [workerHost, reintent, hold] = await Promise.all([
        import(workerHostUrl.href),
        import(reintentUrl.href),
        import(holdUrl.href),
      ]);
      return { workerHost, reintent, hold };
    })();
  }
  return outboxModulesPromise;
}

const BACKOFF_BASE_MS = 2000;
const BACKOFF_CAP_MS = 300_000;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorCode(error) {
  return typeof error?.code === 'string' ? error.code : 'coordinator_error';
}

function errorRetryable(error) {
  if (error?.retryable === true) return true;
  const code = errorCode(error);
  return code === 'stale_generation'
    || code === 'stale_settlement_hold'
    || code === 'maintenance_fence_failed'
    || code === 'maintenance_fence_required'
    || code === 'maintenance_guard_busy'
    || code === 'idempotency_authority_unavailable'
    || code === 'barrier_corrupt'
    || code === 'proof_consumption_corrupt'
    || code === 'terminal_archive_full'
    || code === 'maintenance_guard_busy'
    || code === 'rotation_lock_held'
    || code === 'BARRIER_CORRUPT_RETRY'
    || code === 'ipc_unavailable'
    || code === 'reconcile_retry';
}

const RECOVERABLE_INTENT_STATUSES = new Set([
  'old-retired', 'ab-committed', 'new-active', 'authority_committed', 'rolled_back',
]);

function isRecoverableIntentStatus(status) {
  return typeof status === 'string' && RECOVERABLE_INTENT_STATUSES.has(status);
}

export class ReconcileCoordinator {
  constructor(options = {}) {
    this.dataDir = options.dataDir;
    this.home = options.home;
    this.now = options.now ?? (() => Date.now());
    this.ipc = options.ipc;
    this.proofKey = options.proofKey ?? null;
    this.maxJobsPerTick = options.maxJobsPerTick ?? 4;
    this.repairPageSize = options.repairPageSize ?? 40;
    this.log = options.log ?? (() => undefined);
    this.factConflictScanCursor = null;
    this.factConflictScanCursorLoaded = false;
    this.requestSidecarStop = typeof options.requestSidecarStop === 'function'
      ? options.requestSidecarStop : null;
    this.requestSidecarStart = typeof options.requestSidecarStart === 'function'
      ? options.requestSidecarStart : null;
    this.getPlannerGateSnapshot = typeof options.getPlannerGateSnapshot === 'function'
      ? options.getPlannerGateSnapshot : null;
    this.plannerQueue = options.plannerQueue ?? createReconcilePlannerQueue({ now: this.now });
    this.plannerCallContext = null;
    this.planner = new MemoryReconcilePlanner({
      now: this.now,
      queue: this.plannerQueue,
      invokePlan: async (request, ctx) => this.#invokePlannerPlan(request, ctx),
    });
    this.lastWarnings = [];
    this.quiesceRotationFault = options.quiesceRotationFault ?? null;
    this.quiesceDataDirReaderLocks = options.quiesceDataDirReaderLocks ?? [];
    this.tickSidecarStopped = false;
  }

  #gateAvailable(snapshot) {
    if (!snapshot || snapshot.degraded === true) return false;
    if (snapshot.gate === 'heuristic') return true;
    return snapshot.gate === 'model'
      && typeof snapshot.configFingerprint === 'string'
      && /^[0-9a-f]{64}$/.test(snapshot.configFingerprint);
  }

  #plannerPolicyCandidate(job, now) {
    if (!job || job.kind !== 'fact_conflict') return false;
    if (typeof job.evidenceHash !== 'string' || !/^[0-9a-f]{64}$/.test(job.evidenceHash)) return false;
    if (!['pending', 'blocked'].includes(job.status)) {
      if (!(job.status === 'leased' && !this.jobStore?.leaseLive(job, now))) return false;
    }
    if ((job.notBefore ?? 0) > now || (typeof job.expiresAt === 'number' && job.expiresAt <= now)) return false;
    const options = job.options ?? {};
    if (options.quiesceWindow === QUIESCE_WINDOW_LEGACY) return false;
    if (options.plannerPolicyVersion === 1) {
      return options.allowPlanner === true;
    }
    if (options.plannerPolicyVersion === undefined || options.plannerPolicyVersion === null
      || !(Number(options.plannerPolicyVersion) >= 1)) {
      return true; // legacy C2.2 policy (including old allowPlanner:false) eligible for Phase J upgrade
    }
    return false;
  }

  #isAuthorityOrQuiesceJob(job) {
    if (!job) return true;
    if (job.options?.quiesceWindow === QUIESCE_WINDOW_LEGACY) return true;
    const authorityKinds = new Set(['idempotency_unknown', 'replay_unavailable', 'ambiguous',
      'generation_exhausted', 'legacy_outbox']);
    return authorityKinds.has(job.kind);
  }



  async #invokePlannerPlan(request) {
    const context = this.plannerCallContext;
    if (!context?.job || !context?.session) {
      return { ok: false, code: 'provider_unavailable', retryable: false };
    }
    const { job, session } = context;
    const payload = {
      v: 1,
      requestId: `planner_${this.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`.slice(0, 64),
      jobIdHash: sha256Hex(job.jobId),
      attemptKeyHash: request.attemptKeyHash,
      expectedGateFingerprint: request.expectedGateFingerprint,
      timeoutMs: Math.max(1, Math.min(2000, Math.floor(request.timeoutMs))),
      deadlineAt: request.deadlineAt,
      input: request.input,
      ownerToken: session.ownerToken,
      epoch: session.epoch,
      workerSession: session.sessionId,
      workerPid: session.pid,
      workerStartTime: session.processStartTime,
      workerTokenHash: session.workerTokenHash,
      fence: { ownerToken: session.ownerToken, epoch: session.epoch },
    };
    try {
      const response = await this.ipc.request('planner.plan', payload);
      if (!response?.ok) {
        const rawCode = response?.error?.code ?? 'provider_unavailable';
        return {
          ok: false,
          code: rawCode,
          retryable: response?.error?.retryable === true,
          ...(typeof response?.error?.sourceClass === 'string'
            && ['local', 'api', 'host'].includes(response.error.sourceClass)
            ? { sourceClass: response.error.sourceClass } : {}),
        };
      }
      return { ok: true, ...(response.result ?? {}) };
    } catch (error) {
      return {
        ok: false,
        code: typeof error?.code === 'string' ? error.code : 'provider_unavailable',
        retryable: error?.retryable === true,
      };
    }
  }

  async #fetchPlannerGate(session, now, tickStart, tickPlannerDeadlineAt, tickWorkDeadlineAt, configSnapshot) {
    if (this.getPlannerGateSnapshot) {
      try {
        const injected = await this.getPlannerGateSnapshot({
          session, now, tickStart, tickPlannerDeadlineAt, tickWorkDeadlineAt,
        });
        if (injected && typeof injected === 'object') return injected;
      } catch { /* fallthrough */ }
    }
    const deadlineAt = Math.min(
      now + 200,
      tickPlannerDeadlineAt,
      tickWorkDeadlineAt,
    );
    const timeoutMs = Math.max(1, Math.min(200, deadlineAt - now));
    const requestId = `gate_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`.slice(0, 64);
    const payload = {
      v: 1,
      requestId,
      deadlineAt,
      tickStartAt: tickStart,
      remainingTickBudgetMs: Math.max(0, tickWorkDeadlineAt - now),
      timeoutMs,
      ownerToken: session.ownerToken,
      epoch: session.epoch,
      workerSession: session.sessionId,
      workerPid: session.pid,
      workerStartTime: session.processStartTime,
      workerTokenHash: session.workerTokenHash,
      fence: { ownerToken: session.ownerToken, epoch: session.epoch },
    };
    try {
      const response = await this.ipc.request('planner.gate', payload);
      if (!response?.ok) {
        return {
          v: 1, gate: 'off', source: 'none', sourcePresent: false,
          degraded: true, reason: 'sidecar_unavailable', configFingerprint: null,
          timeoutMs: configSnapshot.timeoutMs,
          maxInputSides: configSnapshot.maxInputSides,
        };
      }
      const snapshot = response.result;
      if (!snapshot || typeof snapshot !== 'object') return null;
      return {
        ...snapshot,
        timeoutMs: Number.isInteger(snapshot.timeoutMs) ? snapshot.timeoutMs : configSnapshot.timeoutMs,
        maxInputSides: Number.isInteger(snapshot.maxInputSides) ? snapshot.maxInputSides : configSnapshot.maxInputSides,
      };
    } catch {
      return {
        v: 1, gate: 'off', source: 'none', sourcePresent: false,
        degraded: true, reason: 'sidecar_unavailable', configFingerprint: null,
        timeoutMs: configSnapshot.timeoutMs,
        maxInputSides: configSnapshot.maxInputSides,
      };
    }
  }

  async #phaseQState(now) {
    const markerPath = join(this.dataDir, 'outbox', 'reconcile', 'terminal-archive-full.json');
    const markerPresent = (await readJsonSafe(markerPath, null)) !== null;
    let terminalIntents = 0;
    const intentDir = join(this.dataDir, 'outbox', 'reintent');
    for (const entry of await readdir(intentDir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
      const intent = await readJsonSafe(join(intentDir, entry.name), null);
      if (intent && intent.status === 'conflict_terminal') terminalIntents += 1;
    }
    let capacityFull = markerPresent;
    try {
      const modules = await loadOutboxModules();
      const host = modules.workerHost.createOutboxWorkerHost({ dataDir: this.dataDir, now: this.now });
      capacityFull = await modules.reintent.isTerminalArchiveFull(host);
    } catch {
      capacityFull = markerPresent;
    }
    const state = await loadPhaseQState(this.dataDir);
    const trigger = terminalIntents > 0 || markerPresent || capacityFull;
    const archiveBackpressure = capacityFull || markerPresent;
    return {
      terminalIntents, markerPresent, capacityFull, trigger, archiveBackpressure,
      state, now,
    };
  }

  async #retryTerminalArchivesWithCleanup(session, { now, markerPresent, capacityFull }) {
    const beforeState = await this.#phaseQState(now);
    const beforeIntents = beforeState.terminalIntents;
    let archived = 0;
    let retryError = null;
    try {
      const retry = await this.retryTerminalArchives(session);
      archived = retry?.archived ?? 0;
      if (retry?.error) retryError = retry.error;
    } catch (error) {
      retryError = error?.code ?? 'terminal_archive_retry_failed';
    }
    const modules = await loadOutboxModules();
    const { workerHost, reintent } = modules;
    const host = workerHost.createOutboxWorkerHost({ dataDir: this.dataDir, now: this.now });
    const fence = this.#fenceFor(session);
    const needCleanup = markerPresent || capacityFull || await this.#terminalArchiveFull();
    if (needCleanup) {
      const owner = `terminal_cleanup_${session.ownerToken}_${randomBytes(4).toString('hex')}`;
      try {
        await workerHost.withOutboxMutationLock(host, owner, now, async () => {
          await fence.assert();
          await reintent.cleanupTerminalArchive(host, now, { now, fence });
        });
      } catch (error) {
        if (error?.code === 'terminal_archive_cleanup_blocked') { /* best-effort cleanup */ }
      }
    }
    const afterState = await this.#phaseQState(this.now());
    const markerCleared = markerPresent && !afterState.markerPresent;
    const capacityFreed = capacityFull && !afterState.capacityFull;
    const progress = archived > 0 || markerCleared || capacityFreed
      || afterState.terminalIntents < beforeIntents;
    return {
      archived,
      full: afterState.archiveBackpressure,
      markerPresentAfter: afterState.markerPresent,
      capacityFullAfter: afterState.capacityFull,
      terminalIntentsAfter: afterState.terminalIntents,
      progress,
      ...(retryError ? { error: retryError } : {}),
    };
  }

  async #runCleanupPaged(now, deadlineAt) {
    const cursor = await loadCleanupCursor(this.dataDir);
    const store = await this.ensureJobStore();
    if (now > deadlineAt) return { removed: 0, deferred: true };
    try {
      const result = await store.cleanupPaged({
        now,
        deadlineAt,
        maxEntriesPerDirPage: 100,
        cursor: { dir: cursor.dir, afterEntry: cursor.afterEntry },
      });
      const next = result?.nextCursor ?? { v: 1, dir: 'done', afterEntry: null };
      await saveCleanupCursor(this.dataDir, {
        v: 1, dir: next.dir, afterEntry: next.afterEntry ?? null, updatedAt: now,
      }).catch(() => undefined);
      return {
        removed: result?.removed ?? 0,
        ...(result?.completed === false ? { deferred: true } : {}),
        ...(Array.isArray(result?.warnings) && result.warnings.length > 0
          ? { warnings: result.warnings, invalid: result.warnings.length }
          : {}),
      };
    } catch {
      return { removed: 0, error: 'cleanup_failed' };
    }
  }



  #factConflictScanCursorPath() {
    if (typeof this.dataDir !== 'string' || this.dataDir.length === 0) return null;
    return join(this.dataDir, 'reconcile', 'fact-scan-cursor.json');
  }

  async #loadFactConflictScanCursor() {
    if (this.factConflictScanCursorLoaded) return this.factConflictScanCursor;
    this.factConflictScanCursorLoaded = true;
    const path = this.#factConflictScanCursorPath();
    if (!path) return null;
    const raw = await readJsonSafe(path, null);
    const cursor = raw && raw.version === 1 && typeof raw.cursor === 'string'
      && /^[0-9a-f]{64}$/.test(raw.cursor)
      ? raw.cursor
      : null;
    this.factConflictScanCursor = cursor;
    return cursor;
  }

  async #persistFactConflictScanCursor(cursor) {
    const path = this.#factConflictScanCursorPath();
    if (!path) return;
    try {
      if (typeof cursor === 'string' && /^[0-9a-f]{64}$/.test(cursor)) {
        await ensurePrivateDir(join(this.dataDir, 'reconcile'));
        await writeJsonDurable(path, { version: 1, cursor });
      } else {
        await rm(path, { force: true });
      }
    } catch {
      // cursor 仅用于跨 worker 重启公平性；持久化失败不阻断 tick（退化为从页首重扫，job 去重幂等）。
    }
  }

  async scanFactConflicts(session, store) {
    await this.#loadFactConflictScanCursor();
    const result = await scanFactConflictsForTick({
      store,
      dataDir: this.dataDir,
      session,
      callIpc: (method, payload) => this.#ipcOrThrow(method, payload),
      now: this.now,
      afterKeyHash: this.factConflictScanCursor,
    });
    const nextCursor = typeof result?.cursor === 'string' && /^[0-9a-f]{64}$/.test(result.cursor)
      ? result.cursor
      : null;
    this.factConflictScanCursor = nextCursor;
    await this.#persistFactConflictScanCursor(nextCursor);
    return result;
  }

  async runFactConflictJobs(session, store, now) {
    const jobs = await store.listJobs();
    const runnable = jobs.filter((job) => (
      job.kind === 'fact_conflict'
      && (job.status === 'pending' || job.status === 'blocked' || job.status === 'leased')
      && (job.notBefore ?? 0) <= now
      && job.expiresAt > now
    )).slice(0, this.maxJobsPerTick);
    const processed = [];
    for (const job of runnable) {
      const fresh = await store.readJob(job.jobId);
      if (!fresh) continue;
      if (fresh.status === 'leased' && store.leaseLive(fresh, now)) continue;
      const result = await this.runJobWithRetry(fresh, session);
      processed.push({ jobId: job.jobId, ...result });
    }
    return processed;
  }

  async ensureJobStore() {
    if (!this.jobStore) {
      this.jobStore = new ReconcileJobStore({ dataDir: this.dataDir, now: this.now });
      await this.jobStore.init();
    }
    return this.jobStore;
  }

  /**
   * 轻量预检：是否存在需要停止 sidecar 进行 outbox/reconcile 维护的工作。
   * 无工作时 worker 不打断 sidecar，仅运行 proof 维护，避免周期性停止 sidecar 造成宿主请求失败。
   */
  async hasPendingReconcileWork() {
    const now = this.now();
    const store = await this.ensureJobStore();
    const jobs = await store.listJobs();
    if (jobs.some((job) => (
      job.kind !== 'fact_conflict'
      && ['pending', 'blocked', 'leased'].includes(job.status)
      && (job.notBefore ?? 0) <= now
      && job.expiresAt > now
    ))) return true;
    const outboxRoot = join(this.dataDir, 'outbox');
    const dirHasWork = async (dir, area) => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const item = await readJsonSafe(join(dir, entry.name), null);
        if (!item || item.version !== 1 || typeof item.id !== 'string') continue;
        if (item.meta?.lineageNormalizationError) continue;
        if (area === 'dead' && item.error === 'reconcile_conflict_ambiguous') continue;
        const ambiguous = item.ambiguousUnresolved?.possibleCommit === true
          || item.lastFailure?.possibleCommit === true;
        const held = item.reconcileHold?.version === 1;
        let intentBound = item.reintentIntent?.version === 1 || item.reintentPrepared !== undefined;
        if (intentBound) {
          const markerKey = typeof item.reintentIntent?.reintentKey === 'string'
            ? item.reintentIntent.reintentKey
            : (typeof item.reintentPrepared?.reintentKey === 'string' ? item.reintentPrepared.reintentKey : null);
          if (markerKey) {
            const done = await readJsonSafe(join(outboxRoot, 'reconcile', 'done', `reintent-${markerKey}.json`), null);
            if (done && (done.outcome === 'completed' || done.outcome === 'authority_committed')) intentBound = false;
          }
        }
        const retryableDead = area === 'dead' && typeof item.error === 'string'
          && ['generation_exhausted', 'rebuild_generation_exhausted', 'replay_unavailable', 'state_unknown', 'idempotency_unknown'].includes(item.error);
        if (ambiguous || held || intentBound || retryableDead) return true;
      }
      return false;
    };
    if (await dirHasWork(outboxRoot, 'active')) return true;
    if (await dirHasWork(join(outboxRoot, 'dead'), 'dead')) return true;
    for (const dir of [join(outboxRoot, 'reintent'), join(outboxRoot, 'reintent-terminal')]) {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      if (entries.some((entry) => entry.isFile() && entry.name.endsWith('.json') && !entry.name.startsWith('.'))) {
        return true;
      }
    }
    return false;
  }

  async scanAmbiguousOutbox(options = {}) {
    if (options.allowNewJobs === false) return;
    const store = await this.ensureJobStore();
    const outboxRoot = join(this.dataDir, 'outbox');
    const scanDir = async (dir, area) => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const item = await readJsonSafe(join(dir, entry.name), null);
        if (!item || item.version !== 1 || typeof item.id !== 'string') continue;
        if (item.meta?.lineageNormalizationError) continue;
        if (area === 'dead' && item.error === 'reconcile_conflict_ambiguous') continue;
        const ambiguous = item.ambiguousUnresolved?.possibleCommit === true
          || item.lastFailure?.possibleCommit === true;
        const held = item.reconcileHold?.version === 1;
        let intentBound = item.reintentIntent?.version === 1 || item.reintentPrepared !== undefined;
        let reintentTerminalCompleted = false;
        if (intentBound) {
          const markerKey = typeof item.reintentIntent?.reintentKey === 'string'
            ? item.reintentIntent.reintentKey
            : (typeof item.reintentPrepared?.reintentKey === 'string' ? item.reintentPrepared.reintentKey : null);
          if (markerKey) {
            const done = await readJsonSafe(join(outboxRoot, 'reconcile', 'done', `reintent-${markerKey}.json`), null);
            if (done && (done.outcome === 'completed' || done.outcome === 'authority_committed')) {
              intentBound = false;
              reintentTerminalCompleted = true;
            }
          }
        }
        // CI race：旧 dead/replaced 上的 reintent marker 在 done completed/authority_committed 落盘后
        // 不得因 retryableDead 再创建第二个 intent_bound/generation_exhausted job。
        if (reintentTerminalCompleted) continue;
        const retryableDead = area === 'dead' && typeof item.error === 'string'
          && ['generation_exhausted', 'rebuild_generation_exhausted', 'replay_unavailable', 'state_unknown', 'idempotency_unknown'].includes(item.error);
        if (!ambiguous && !held && !intentBound && !retryableDead) continue;
        const scopeHash = typeof item.meta?.capabilityScope?.scopeHash === 'string'
          ? item.meta.capabilityScope.scopeHash
          : null;
        const jobKind = ambiguous
          ? 'ambiguous'
          : retryableDead
            ? (item.error === 'generation_exhausted' || item.error === 'rebuild_generation_exhausted'
              ? 'generation_exhausted'
              : item.error === 'replay_unavailable' ? 'replay_unavailable' : 'idempotency_unknown')
            : 'idempotency_unknown';
        // evidenceHash 不含易变 holdToken/updatedAt：hold 写入后同一逻辑 job 仍复用 dedupeKey。
        const evidenceHash = sha256Hex(canonicalJson({
          v: 1,
          kind: jobKind === 'ambiguous' ? 'ambiguous' : (intentBound ? 'intent_bound' : jobKind),
          scopeHash,
          itemId: item.id,
          lineageRootId: item.lineageRootId ?? item.id,
          reintentKey: item.reintentIntent?.reintentKey ?? null,
        }));
        await store.createOrGetJob({
          kind: jobKind,
          scopeHash,
          lineageRootId: item.lineageRootId ?? item.id,
          evidenceHash,
        });
      }
    };
    await scanDir(outboxRoot, 'active');
    await scanDir(join(outboxRoot, 'dead'), 'dead');
  }

  #holdReleasePayload(session, hold, releaseReason, evidence, attemptOverride) {
    return {
      v: 1,
      scopeHash: hold.scopeHash,
      oldRequestId: hold.oldRequestId,
      holdToken: hold.holdToken,
      attempt: attemptOverride ?? hold.attempt,
      ownerToken: session.ownerToken,
      workerEpoch: session.epoch,
      workerPid: session.pid,
      workerStartTime: session.processStartTime,
      workerSession: session.sessionId,
      workerTokenHash: session.workerTokenHash,
      releaseReason,
      evidence,
      fence: { ownerToken: session.ownerToken, epoch: session.epoch },
    };
  }

  async #releaseBarrierRecovery(session, fence, hold, releaseReason, evidence, onAdopted = null) {
    const basePayload = this.#holdReleasePayload(session, hold, releaseReason, evidence);
    try {
      return await this.#ipcOrThrow('settlementHold.release', basePayload);
    } catch (error) {
      if (!['stale_settlement_hold', 'maintenance_fence_failed', 'stale_generation'].includes(error?.code)) throw error;
      let adopted = null;
      try {
        adopted = await this.#ipcOrThrow('settlementHold.adopt', {
          v: 1,
          scopeHash: hold.scopeHash,
          oldRequestId: hold.oldRequestId,
          holdToken: hold.holdToken,
          attempt: hold.attempt,
          ...(hold.reintentKey ? { reintentKey: hold.reintentKey } : {}),
          ...(hold.oldLineageRootId ? { oldLineageRootId: hold.oldLineageRootId } : {}),
          workerSession: session.sessionId,
          workerTokenHash: session.workerTokenHash,
          ownerToken: session.ownerToken,
          epoch: session.epoch,
          workerPid: session.pid,
          workerStartTime: session.processStartTime,
          fence: { ownerToken: session.ownerToken, epoch: session.epoch },
        });
      } catch (adoptError) {
        if (adoptError?.code === 'barrier_corrupt') {
          // 行可能已被前一轮释放但审计不存在/attempt 不同：再按权威 release audit 幂等尝试一次。
          try {
            return await this.#ipcOrThrow('settlementHold.release', basePayload);
          } catch { /* fallthrough */ }
        }
        throw adoptError;
      }
      const proof = adopted?.proof;
      if (!proof) {
        throw Object.assign(new Error(adopted?.reason ?? 'adopt_no_proof'), {
          code: adopted?.reason ?? 'stale_settlement_hold', retryable: true,
        });
      }
      if (onAdopted) await onAdopted(proof, adopted);
      const retryPayload = this.#holdReleasePayload(session, {
        ...hold,
        scopeHash: proof.scopeHash ?? hold.scopeHash,
        oldRequestId: proof.oldRequestId ?? hold.oldRequestId,
        holdToken: proof.holdToken ?? hold.holdToken,
        attempt: proof.attempt ?? hold.attempt,
      }, releaseReason, evidence);
      return await this.#ipcOrThrow('settlementHold.release', retryPayload);
    }
  }

  async #releaseIntentBarrier(session, fence, intent, releaseReason, evidence) {
    const hold = intent?.settlementHold;
    if (!hold || hold.phase === 'installing' || !hold.holdToken || !hold.scopeHash) return { skipped: true };
    const modules = await loadOutboxModules();
    const { workerHost, reintent } = modules;
    const host = workerHost.createOutboxWorkerHost({ dataDir: this.dataDir, now: this.now });
    const result = await this.#releaseBarrierRecovery(session, fence, {
      scopeHash: hold.scopeHash,
      oldRequestId: hold.oldRequestId,
      holdToken: hold.holdToken,
      attempt: hold.attempt,
      reintentKey: hold.reintentKey ?? intent.reintentKey,
      oldLineageRootId: hold.oldLineageRootId ?? intent.oldLineageRootId,
    }, releaseReason, evidence, async (proof) => {
      await this.#withOutboxLocks(host, workerHost, session, intent.oldLineageRootId, fence, 'intent_release_adopt', async () => {
        await reintent.updateReintentIntent(host, intent.oldLineageRootId, (current) => ({
          ...current,
          settlementHold: {
            ...current.settlementHold,
            holdToken: proof.holdToken,
            attempt: proof.attempt,
            scopeHash: proof.scopeHash,
            boundWorker: {
              ownerToken: fence.ownerToken,
              epoch: proof.workerEpoch,
              sessionId: proof.workerSession,
              pid: proof.workerPid,
              startTime: proof.workerStartTime,
              workerTokenHash: proof.workerTokenHash,
            },
            updatedAt: this.now(),
          },
          updatedAt: this.now(),
        }), { now: this.now(), fence });
      });
    });
    return result;
  }

  async #finalizeTerminalOldLeaf(session, fence, intent, now) {
    const modules = await loadOutboxModules();
    const { workerHost, reintent } = modules;
    const host = workerHost.createOutboxWorkerHost({ dataDir: this.dataDir, now: this.now });
    return this.#withOutboxLocks(host, workerHost, session, intent.oldLineageRootId, fence, 'terminal_leaf_cleanup', async () => {
      const oldId = intent.old.leafId;
      const activePath = host.pathFor(oldId);
      const deadPath = host.deadPathFor(oldId);
      const replacedPath = host.replacedPathFor(oldId);
      const active = await readJsonSafe(activePath, null);
      await fence.assert();
      if (active) {
        const base = intent.old.oldSnapshot ?? active;
        const dead = {
          ...base,
          state: 'dead',
          deadAt: typeof base.deadAt === 'number' ? base.deadAt : now,
          error: 'reconcile_conflict_ambiguous',
          meta: { ...(base.meta ?? {}) },
        };
        delete dead.reconcileHold;
        delete dead.reintentIntent;
        delete dead.reintentPrepared;
        delete dead.replacedBy;
        await fence.assert();
        await writeJsonDurable(deadPath, dead);
        await fence.assert();
        await rm(activePath, { force: true }).catch(() => undefined);
        await fsyncDir(host.root).catch(() => undefined);
      } else {
        const dead = await readJsonSafe(deadPath, null);
        await fence.assert();
        if (dead) {
          const next = { ...dead, state: 'dead' };
          delete next.reconcileHold;
          delete next.reintentIntent;
          delete next.reintentPrepared;
          await fence.assert();
          await writeJsonDurable(deadPath, next);
        }
      }
      await fence.assert();
      const replaced = await readJsonSafe(replacedPath, null);
      await fence.assert();
      if (replaced) {
        const next = { ...replaced, state: 'replaced' };
        delete next.reconcileHold;
        delete next.reintentIntent;
        delete next.reintentPrepared;
        await fence.assert();
        await writeJsonDurable(replacedPath, next);
      }
      await fence.assert();
      const deadExists = await readJsonSafe(deadPath, null);
      await fence.assert();
      if (deadExists || intent.old.leafStateBefore === 'dead') {
        const deadAt = typeof intent.old.oldSnapshot?.deadAt === 'number' ? intent.old.oldSnapshot.deadAt : now;
        const existing = await reintent.readProtectedRecord(host.reconcileRoot, oldId);
        await fence.assert();
        await reintent.writeProtectedRecord(host, {
          version: 1,
          oldId,
          lineageRootId: intent.oldLineageRootId,
          reintentKey: intent.reintentKey,
          deadAt,
          terminalAt: now,
          protectionUntil: Math.max(existing?.protectionUntil ?? 0, now + 30 * 24 * 60 * 60 * 1000),
        }, { now, fence });
      }
    });
  }

  #validateTerminalSummaryForIntent(intent, summary, rawText = null) {
    const expected = {
      reintentKey: intent.reintentKey,
      oldLineageRootId: intent.oldLineageRootId,
      oldLeafId: intent.old.leafId,
      oldLeafStateBefore: intent.old.leafStateBefore,
      newId: intent.new.id,
      hashes: {
        oldSnapshotHash: this.#outboxSnapshotHash(intent.old.oldSnapshot),
        newBodyHash: intent.new.bodyHash,
        definitionDigest: this.#outboxDefinitionDigest(intent.old.oldSnapshot),
      },
    };
    try {
      validateReintentTerminalSummary(summary, expected);
    } catch (error) {
      throw Object.assign(new Error('terminal_summary_invalid'), {
        code: 'terminal_summary_invalid', retryable: true, cause: error,
      });
    }
    if (rawText !== null && rawText !== JSON.stringify(summary)) {
      throw Object.assign(new Error('terminal_summary_invalid'), {
        code: 'terminal_summary_invalid', retryable: true,
      });
    }
    return summary;
  }

  #outboxBodyDigest(body) {
    return sha256Hex(canonicalJson(body === undefined ? null : body));
  }

  #outboxDefinitionProjection(snapshot) {
    return {
      v: 1,
      id: snapshot.id,
      requestId: snapshot.requestId,
      endpoint: snapshot.endpoint,
      method: snapshot.method,
      bodyHash: this.#outboxBodyDigest(snapshot.body),
    };
  }

  #outboxDefinitionDigest(snapshot) {
    if (!snapshot) return null;
    return sha256Hex(canonicalJson(this.#outboxDefinitionProjection(snapshot)));
  }

  #stripReintentMeta(meta) {
    if (!isObject(meta)) return {};
    const copy = { ...meta };
    delete copy.reintentRetired;
    delete copy.reintentIntent;
    delete copy.reintentPrepared;
    delete copy.reintentCommittedSettled;
    delete copy.deadSettlement;
    delete copy.reintentOf;
    delete copy.supersedesLineageRootId;
    delete copy.reintentKey;
    return copy;
  }

  #outboxSnapshotHash(snapshot) {
    if (!snapshot) return null;
    return sha256Hex(canonicalJson({
      v: 1,
      kind: 'reintent_old_snapshot',
      projection: this.#outboxDefinitionProjection(snapshot),
      bodyHash: this.#outboxBodyDigest(snapshot.body),
      meta: this.#stripReintentMeta(snapshot.meta),
    }));
  }

  async #readTerminalSummaryFile(modules, outboxRoot, intent) {
    const summaryPath = modules.reintent.reintentTerminalSummaryPath(outboxRoot, intent.reintentKey);
    let rawText = null;
    try {
      rawText = await readFileText(summaryPath, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw Object.assign(new Error('terminal_summary_invalid'), {
          code: 'terminal_summary_invalid', retryable: true,
        });
      }
    }
    if (rawText === null) return null;
    let summary;
    try { summary = JSON.parse(rawText); } catch {
      throw Object.assign(new Error('terminal_summary_invalid'), {
        code: 'terminal_summary_invalid', retryable: true,
      });
    }
    return this.#validateTerminalSummaryForIntent(intent, summary, rawText);
  }

  async #completeCommittedIntentFromAudit(session, fence, audit, modules, host, workerHost, now) {
    if (audit.outcome !== 'committed') return;
    const { reintent } = modules;
    const intents = await reintent.listReintentIntents(host.root);
    const matches = intents.filter((intent) => (
      intent.old?.leafId === audit.itemId
      || intent.oldLineageRootId === audit.itemId
      || (intent.settlementHold && intent.settlementHold.phase !== 'installing'
        && intent.settlementHold.scopeHash === audit.scopeHash
        && intent.settlementHold.holdToken === audit.holdToken
        && intent.settlementHold.attempt === audit.attempt)
    ));
    if (matches.length > 1) {
      throw Object.assign(new Error('ambiguous intent for settle audit'), {
        code: 'stale_settlement_hold', retryable: true,
      });
    }
    const intent = matches[0] ?? null;
    if (!intent) return;
    if (!isRecoverableIntentStatus(intent.status) && intent.status !== 'prepared') {
      if (intent.status === 'conflict_terminal') {
        throw Object.assign(new Error('recoverable_intent_present'), {
          code: 'stale_settlement_hold', retryable: true,
        });
      }
      return;
    }
    const hold = intent.settlementHold;
    if (!hold || hold.phase === 'installing'
      || hold.scopeHash !== audit.scopeHash
      || hold.holdToken !== audit.holdToken
      || hold.attempt !== audit.attempt
      || hold.evidenceHash !== audit.evidenceHash) {
      throw Object.assign(new Error('audit/intent hold mismatch'), {
        code: 'stale_settlement_hold', retryable: true,
      });
    }
    const area = audit.location?.area === 'dead' || audit.location?.area === 'replaced'
      ? audit.location.area : 'active';
    if (intent.old?.leafId !== audit.itemId) {
      throw Object.assign(new Error('audit/intent leaf mismatch'), {
        code: 'stale_settlement_hold', retryable: true,
      });
    }
    await this.#withOutboxLocks(host, workerHost, session, intent.oldLineageRootId, fence, 'audit_intent_cleanup', async () => {
      const leafPath = area === 'dead' ? host.deadPathFor(audit.itemId)
        : area === 'replaced' ? host.replacedPathFor(audit.itemId) : host.pathFor(audit.itemId);
      const leaf = await readJsonSafe(leafPath, null);
      if (area === 'active') {
        if (leaf) {
          throw Object.assign(new Error('active committed leaf still present during audit recovery'), {
            code: 'reconcile_retry', retryable: true,
          });
        }
      } else {
        const settled = leaf?.meta?.reintentCommittedSettled;
        if (!leaf || !isObject(settled) || settled.auditDigest !== audit.auditDigest) {
          throw Object.assign(new Error('intent committed leaf not applied during audit recovery'), {
            code: 'reconcile_retry', retryable: true,
          });
        }
      }
      const doneFile = await reintent.readReintentDone({ reconcileRoot: host.reconcileRoot }, intent.reintentKey);
      if (doneFile) {
        if (doneFile.outcome !== 'authority_committed' || doneFile.settledCommitted !== true
          || doneFile.auditDigest !== audit.auditDigest) {
          throw Object.assign(new Error('authority_committed done mismatch'), {
            code: 'stale_settlement_hold', retryable: true,
          });
        }
      } else {
        const oldSnap = intent.old.oldSnapshot;
        const snapshotDeadAt = typeof oldSnap?.deadAt === 'number' ? oldSnap.deadAt : null;
        const protectionMs = 30 * 24 * 60 * 60 * 1000;
        const deadAt = typeof leaf?.deadAt === 'number' ? leaf.deadAt : (snapshotDeadAt ?? audit.at ?? now);
        const protectionUntil = area === 'replaced' ? undefined
          : area === 'dead'
            ? Math.max(deadAt, audit.at ?? now) + protectionMs
            : (snapshotDeadAt ?? audit.at ?? now) + protectionMs;
        const done = {
          version: 1,
          kind: 'reintent_done',
          reintentKey: intent.reintentKey,
          outcome: 'authority_committed',
          status: 'authority_committed',
          oldLineageRootId: intent.oldLineageRootId,
          oldLeafId: intent.old.leafId,
          oldLeafStateBefore: area === 'dead' ? 'dead' : area === 'replaced' ? 'active' : intent.old.leafStateBefore,
          newId: intent.new.id,
          ...(intent.ab?.opId ? { opId: intent.ab.opId } : {}),
          settledCommitted: true,
          auditDigest: audit.auditDigest,
          evidenceHash: audit.evidenceHash,
          terminalAt: audit.at ?? now,
          ...(protectionUntil !== undefined ? { protectionUntil } : {}),
          createdAt: now,
          updatedAt: now,
        };
        await fence.assert();
        await reintent.writeReintentDone(host, done, { now, fence });
        if (area === 'dead') {
          const existingProtected = await reintent.readProtectedRecord(host.reconcileRoot, audit.itemId);
          await fence.assert();
          await reintent.writeProtectedRecord(host, {
            version: 1,
            oldId: audit.itemId,
            lineageRootId: intent.oldLineageRootId,
            reintentKey: intent.reintentKey,
            deadAt,
            terminalAt: Math.max(existingProtected?.terminalAt ?? 0, audit.at ?? now),
            protectionUntil: Math.max(existingProtected?.protectionUntil ?? 0, protectionUntil),
          }, { now, fence });
        }
      }
      await fence.assert();
      await reintent.deleteReintentRawIntent(host, intent, { now, fence, allowOldRetiredCommit: true });
    });
  }

  async #recoverMissingJobItem(job, session, lease, store, now) {
    const itemId = typeof job.lineageRootId === 'string' ? job.lineageRootId : null;
    const fence = this.#fenceFor(session);
    const auditDir = join(this.dataDir, 'reconcile', 'done');
    const auditEntries = await readdir(auditDir, { withFileTypes: true }).catch(() => []);
    let audit = null;
    for (const entry of auditEntries) {
      if (!entry.isFile() || !entry.name.startsWith('settled-') || !entry.name.endsWith('.json')) continue;
      const raw = await readJsonSafe(join(auditDir, entry.name), null);
      if (!raw || raw.kind !== 'settle_audit') continue;
      if (itemId && raw.itemId === itemId) { audit = raw; break; }
      if (!audit && job.scopeHash && raw.scopeHash === job.scopeHash) audit = raw;
    }
    if (audit) {
      const modules = await loadOutboxModules();
      const { workerHost, reintent } = modules;
      const host = workerHost.createOutboxWorkerHost({ dataDir: this.dataDir, now: this.now() });
      void reintent;
      await this.#completeCommittedIntentFromAudit(session, fence, audit, modules, host, workerHost, now);
      const releaseReason = audit.outcome === 'committed'
        ? 'settled_committed'
        : (audit.location?.area === 'dead' || audit.outcomeKind === 'restore_dead' ? 'restore_dead' : 'restore_active_retry');
      await this.#releaseBarrierRecovery(session, fence, {
        scopeHash: audit.scopeHash,
        oldRequestId: audit.oldRequestId,
        holdToken: audit.holdToken,
        attempt: audit.attempt,
      }, releaseReason, {
        auditDigest: audit.auditDigest,
        evidenceHash: audit.evidenceHash,
      });
      await store.finishJob({
        jobId: job.jobId,
        ownerToken: session.ownerToken,
        fencingToken: lease.fencingToken,
        status: 'done',
        outcome: 'completed',
        result: {
          outcome: 'settled',
          outboxId: itemId,
          location: audit.location?.area ?? null,
          decision: audit.outcomeKind ?? 'recovered_from_settle_audit',
          auditDigest: audit.auditDigest ?? null,
        },
        now,
      });
      return { status: 'settled', itemId, recoveredFromAudit: true, auditDigest: audit.auditDigest };
    }
    // terminal 摘要已落盘但 job 未完成：幂等收口 barrier/旧 leaf/raw，并 job done conflict_terminal。
    const terminalDir = join(this.dataDir, 'outbox', 'reintent-terminal');
    const termEntries = await readdir(terminalDir, { withFileTypes: true }).catch(() => []);
    let summary = null;
    let summaryRawText = null;
    for (const entry of termEntries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const path = join(terminalDir, entry.name);
      let rawText;
      try { rawText = await readFileText(path, 'utf8'); } catch { continue; }
      let raw;
      try { raw = JSON.parse(rawText); } catch {
        if (itemId && entry.name === `${itemId}.json`) {
          throw Object.assign(new Error('terminal_summary_invalid'), { code: 'terminal_summary_invalid', retryable: true });
        }
        continue;
      }
      if (!raw || raw.kind !== 'reintent_terminal_summary') continue;
      try { validateReintentTerminalSummary(raw); } catch {
        throw Object.assign(new Error('terminal_summary_invalid'), { code: 'terminal_summary_invalid', retryable: true });
      }
      if (itemId && (raw.oldLeafId === itemId || raw.oldLineageRootId === itemId)) {
        summary = raw; summaryRawText = rawText; break;
      }
    }
    if (summary) {
      const modules = await loadOutboxModules();
      const { workerHost, reintent } = modules;
      const host = workerHost.createOutboxWorkerHost({ dataDir: this.dataDir, now: this.now });
      const allIntents = await reintent.listReintentIntents(host.root);
      const rawIntent = allIntents.find((candidate) => candidate.reintentKey === summary.reintentKey)
        ?? (itemId ? await reintent.readReintentIntent(host.root, summary.oldLineageRootId ?? itemId) : null);
      const intentLike = rawIntent ?? {
        oldLineageRootId: summary.oldLineageRootId,
        reintentKey: summary.reintentKey,
        old: { leafId: summary.oldLeafId, leafStateBefore: summary.oldLeafStateBefore, oldSnapshot: null },
      };
      if (rawIntent) {
        this.#validateTerminalSummaryForIntent(rawIntent, summary, summaryRawText);
      } else if (summaryRawText !== JSON.stringify(summary)) {
        throw Object.assign(new Error('terminal_summary_invalid'), { code: 'terminal_summary_invalid', retryable: true });
      }
      if (rawIntent && isRecoverableIntentStatus(rawIntent.status)) {
        // P0-1：可恢复 S2/S3 evidence 的 raw intent 绝不因摘要存在被删除/归档。
        throw Object.assign(new Error('recoverable_intent_present'), {
          code: 'stale_settlement_hold', retryable: true,
        });
      }
      // P2：先写 durable conflict marker 再执行 terminal release（release 授权需要 marker 证据）。
      const conflictId = `cf_${sha256Hex(`${job.jobId}:${summary.reintentKey}`).slice(0, 32)}`;
      const conflictKeyHash = rawIntent?.settlementHold && rawIntent.settlementHold.phase !== 'installing'
        ? rawIntent.settlementHold.scopeHash
        : (rawIntent?.oldLineageRootId
          ? sha256Hex(rawIntent.oldLineageRootId)
          : (job.scopeHash ?? sha256Hex(summary.oldLineageRootId)));
      await store.writeConflict({
        conflictId,
        keyHash: conflictKeyHash,
        sideIds: [summary.oldLeafId],
        state: 'conflict_terminal',
        reason: summary.reason ?? 'reconcile_conflict',
        jobId: job.jobId,
        now,
      });
      if (rawIntent?.status === 'conflict_terminal') {
        await this.#releaseIntentBarrier(session, fence, rawIntent, 'terminal', {
          terminalDigest: sha256Hex(canonicalJson(summary)),
        });
        await this.#finalizeTerminalOldLeaf(session, fence, rawIntent, now);
      } else {
        // 已有摘要但 raw 已删：若 active 残留仍清理（幂等）。
        const activeOld = await readJsonSafe(host.pathFor(summary.oldLeafId), null);
        if (activeOld) await this.#finalizeTerminalOldLeaf(session, fence, intentLike, now);
      }
      if (rawIntent) {
        try {
          await this.#withOutboxLocks(host, workerHost, session, rawIntent.oldLineageRootId, fence, 'terminal_missing_delete', async () => {
            const fresh = await reintent.readReintentIntent(host.root, rawIntent.oldLineageRootId);
            if (!fresh) return;
            if (isRecoverableIntentStatus(fresh.status)) {
              throw Object.assign(new Error('recoverable_intent_present'), {
                code: 'stale_settlement_hold', retryable: true,
              });
            }
            if (fresh.status !== 'conflict_terminal') {
              throw Object.assign(new Error('raw intent status changed'), {
                code: 'stale_settlement_hold', retryable: true,
              });
            }
            await reintent.deleteReintentRawIntent(host, fresh, { now: this.now(), fence });
          });
        } catch (error) {
          if (error?.code === 'outbox_conflict' || error?.retryable === true) {
            throw Object.assign(new Error('raw intent cleanup failed'), {
              code: 'stale_settlement_hold', retryable: true,
            });
          }
          throw error;
        }
      }
      await store.finishJob({
        jobId: job.jobId,
        ownerToken: session.ownerToken,
        fencingToken: lease.fencingToken,
        status: 'conflict_terminal',
        outcome: 'conflict_terminal',
        conflictTerminal: true,
        result: { outcome: 'conflict_terminal', outboxId: summary.oldLeafId },
        reopenCondition: 'evidence_changed',
        now,
      });
      return { status: 'conflict_terminal', itemId: summary.oldLeafId, recoveredFromTerminal: true };
    }
    return null;
  }

  async findJobItem(job) {
    const outboxRoot = join(this.dataDir, 'outbox');
    const dirs = [
      { dir: outboxRoot, area: 'active' },
      { dir: join(outboxRoot, 'dead'), area: 'dead' },
      { dir: join(outboxRoot, 'replaced'), area: 'replaced' },
    ];
    for (const { dir, area } of dirs) {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const item = await readJsonSafe(join(dir, entry.name), null);
        if (!item || item.version !== 1) continue;
        if (item.id === job.lineageRootId || item.lineageRootId === job.lineageRootId) {
          const intentBound = item.reintentIntent?.version === 1 || item.reintentPrepared !== undefined;
          const retryableDead = area === 'dead' && typeof item.error === 'string'
            && ['generation_exhausted', 'rebuild_generation_exhausted', 'replay_unavailable', 'state_unknown', 'idempotency_unknown'].includes(item.error);
          if (item.reconcileHold?.version === 1
            || intentBound
            || retryableDead
            || item.ambiguousUnresolved?.possibleCommit === true
            || item.lastFailure?.possibleCommit === true
            || (job.kind !== 'ambiguous' && area !== 'replaced')) {
            return { item, area };
          }
        }
      }
    }
    return null;
  }

  async #processQuiesceJobAttempt(job, session, lease, leaseGuard = null) {
    const store = await this.ensureJobStore();
    const fence = this.#fenceFor(session);
    const leaseLost = () => leaseGuard?.isLeaseLost?.() === true;
    const reschedule = async (code, { retryable = true, extraDelayMs = 0, notBefore } = {}) => {
      if (leaseLost()) return { status: 'skipped', jobId: job.jobId, reason: 'stale_generation' };
      const at = this.now();
      if (retryable && typeof job.maxAttempts === 'number' && (job.attempts ?? 0) >= job.maxAttempts) {
        try {
          await store.finishJob({
            jobId: job.jobId,
            ownerToken: session.ownerToken,
            fencingToken: lease.fencingToken,
            status: 'conflict_terminal',
            outcome: 'conflict_terminal',
            conflictTerminal: true,
            result: { outcome: 'conflict_terminal', reason: code },
            now: at,
          });
        } catch (error) {
          if (error?.code === 'stale_generation') return { status: 'skipped', jobId: job.jobId, reason: 'stale_generation' };
          throw error;
        }
        return { status: 'conflict_terminal', jobId: job.jobId, code };
      }
      const backoff = Math.min(300_000, 2000 * (2 ** Math.max(0, (job.attempts ?? 1) - 1)));
      const target = typeof notBefore === 'number' ? notBefore : at + backoff + extraDelayMs;
      try {
        await store.rescheduleJob({
          jobId: job.jobId,
          ownerToken: session.ownerToken,
          fencingToken: lease.fencingToken,
          code,
          retryable,
          notBefore: target,
          now: at,
        });
      } catch (error) {
        if (error?.code === 'stale_generation') return { status: 'skipped', jobId: job.jobId, reason: 'stale_generation' };
        throw error;
      }
      return { status: 'retry', jobId: job.jobId, code, notBefore: target };
    };
    try {
      await fence.assert();
    } catch (error) {
      return { status: 'skipped', jobId: job.jobId, reason: error?.code ?? 'maintenance_fence_failed' };
    }
    if (typeof this.requestSidecarStop !== 'function') {
      return reschedule('sidecar_stop_failed');
    }
    try {
      await this.requestSidecarStop({ session, timeoutMs: 5000 });
    } catch (error) {
      this.tickSidecarStopped = true;
      return reschedule('sidecar_stop_failed', { extraDelayMs: 3000 });
    }
    this.tickSidecarStopped = true;
    const at = this.now();
    let outcome;
    try {
      const result = await runQuiesceJob({
        dataDir: this.dataDir,
        home: this.home,
        job,
        session,
        callIpc: (method, payload) => this.#ipcOrThrow(method, payload),
        now: this.now,
        ...(typeof this.quiesceRotationFault === 'function' ? { rotationFault: this.quiesceRotationFault } : {}),
        ...(Array.isArray(this.quiesceDataDirReaderLocks) ? { dataDirReaderLocks: this.quiesceDataDirReaderLocks } : {}),
        fenceAssert: async () => { await fence.assert(); },
      });
      outcome = result;
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'rotation_failed';
      return reschedule(code, {
        notBefore: Math.max(at + 2000, typeof error?.leaseUntil === 'number' ? error.leaseUntil : 0),
      });
    }
    if (outcome.status === 'done') {
      try {
        await fence.assert();
      } catch (error) {
        return { status: 'skipped', jobId: job.jobId, reason: error?.code ?? 'maintenance_fence_failed' };
      }
      await store.finishJob({
        jobId: job.jobId,
        ownerToken: session.ownerToken,
        fencingToken: lease.fencingToken,
        status: 'done',
        outcome: 'completed',
        result: {
          outcome: 'rotation_recovered',
          lineageRootId: outcome.lineageRootId,
          parentId: outcome.parentId,
          childId: outcome.childId,
          requestId: outcome.requestId,
          generation: outcome.generation,
        },
        now: this.now(),
      });
      return { status: 'done', jobId: job.jobId, outcome: 'rotation_recovered' };
    }
    if (outcome.status === 'terminal') {
      await fence.assert().catch(() => undefined);
      await store.finishJob({
        jobId: job.jobId,
        ownerToken: session.ownerToken,
        fencingToken: lease.fencingToken,
        status: 'conflict_terminal',
        outcome: 'conflict_terminal',
        conflictTerminal: true,
        result: { outcome: 'conflict_terminal', reason: outcome.code },
        now: this.now(),
      });
      return { status: 'conflict_terminal', jobId: job.jobId, code: outcome.code };
    }
    const leaseUntil = typeof outcome.leaseUntil === 'number' ? outcome.leaseUntil : 0;
    return reschedule(outcome.code ?? 'rotation_retry', {
      notBefore: Math.max(this.now() + 2000, leaseUntil),
    });
  }

  async processJob(job, session, lease, leaseGuard = null, attemptContext = null) {
    if (job.kind === 'fact_conflict') {
      const store = await this.ensureJobStore();
      const context = attemptContext ?? {};
      this.plannerCallContext = { job, session };
      try {
        return await processFactConflictJobAttempt({
          job,
          store,
          session,
          lease,
          callIpc: (method, payload) => this.#ipcOrThrow(method, payload),
          fenceAssert: async () => {
            if (leaseGuard?.isLeaseLost?.()) {
              const error = new Error('job_lease_lost');
              error.code = 'stale_generation';
              error.retryable = true;
              throw error;
            }
            await this.#fenceFor(session).assert();
          },
          now: this.now,
          gateSnapshot: context.gateSnapshot ?? null,
          gateAvailable: context.gateAvailable === true,
          postLeaseBudgetOk: context.postLeaseBudgetOk !== false,
          reservedPlannerDeadlineAt: context.reservedPlannerDeadlineAt ?? null,
          planner: this.planner,
          maxInputSides: Number.isInteger(context.maxInputSides)
            ? context.maxInputSides : RECONCILE_DEFAULT_MAX_INPUT_SIDES,
          plannerSelected: context.plannerSelected === true,
          signal: context.signal,
        });
      } finally {
        this.plannerCallContext = null;
      }
    }
    if (job.kind === 'legacy_outbox' && job.options?.quiesceWindow === QUIESCE_WINDOW_LEGACY) {
      return this.#processQuiesceJobAttempt(job, session, lease, leaseGuard);
    }
    const store = await this.ensureJobStore();
    const now = this.now();
    const fence = {
      ownerToken: session.ownerToken,
      epoch: session.epoch,
      assert: async () => {
        if (leaseGuard?.isLeaseLost?.()) {
          const error = new Error('job_lease_lost');
          error.code = 'stale_generation';
          error.retryable = true;
          throw error;
        }
        if (session.fenced || session.lost || session.expired) {
          const error = new Error('maintenance_fence_failed');
          error.code = 'maintenance_fence_failed';
          error.retryable = true;
          throw error;
        }
        const at = this.now();
        const lock = await readMaintenanceLock(this.dataDir);
        if (!lock || lock.ownerToken !== session.ownerToken || lock.epoch !== session.epoch
          || lock.fenced === true || (lock.revokedAt !== null && lock.revokedAt !== undefined)
          || lock.leaseUntil - at <= 5000) {
          session.fenced = true;
          session.lost = true;
          const error = new Error('maintenance_fence_failed');
          error.code = 'maintenance_fence_failed';
          error.retryable = true;
          throw error;
        }
      },
    };
    await fence.assert();
    const found = await this.findJobItem(job);
    if (found && job.kind === 'legacy_outbox' && job.options?.quiesceWindow !== QUIESCE_WINDOW_LEGACY
      && found.item.rotationIntent && found.item.rotationIntent.accepted === true) {
      const error = Object.assign(new Error('quiesce_option_required'), {
        code: 'quiesce_option_required', retryable: true,
      });
      throw error;
    }
    if (!found) {
      // P1-6：item 消失后先查 durable settle audit / terminal summary，幂等释放 barrier 并收口 job，
      // 不能直接 cancel 把 active barrier 永久遗留。
      const recovered = await this.#recoverMissingJobItem(job, session, lease, store, this.now());
      if (recovered) return recovered;
      await store.finishJob({
        jobId: job.jobId,
        ownerToken: session.ownerToken,
        fencingToken: lease.fencingToken,
        status: 'done',
        outcome: 'completed',
        result: { outcome: 'cancelled', outboxId: null, reason: 'item_missing' },
        now: this.now(),
      });
      return { status: 'cancelled', itemId: null };
    }
    const modules = await loadOutboxModules();
    const { workerHost, reintent, hold: holdModule } = modules;
    const host = workerHost.createOutboxWorkerHost({ dataDir: this.dataDir, now: this.now });
    const intentRoot = found.item.lineageRootId ?? found.item.id;
    const existingIntent = await reintent.readReintentIntent(host.root, intentRoot);
    if (existingIntent
      || found.item.reintentIntent?.version === 1
      || found.item.reintentPrepared !== undefined
      || found.item.state === 'replaced'
      || (job.kind !== 'ambiguous' && found.item.reconcileHold?.version !== 1)) {
      return this.processReintentJob(job, session, lease, found, modules);
    }
    let item = found.item;
    let area = found.area;
    const scopeInfo = await this.#ensureItemCapabilityScope(session, fence, host, workerHost, item, area, modules);
    item = scopeInfo.item;
    const scopeHash = scopeInfo.scopeHash
      ?? (typeof job.scopeHash === 'string' ? job.scopeHash : null);
    if (!scopeHash || !/^[0-9a-f]{64}$/.test(scopeHash)) {
      const error = new Error('old_scope_unresolvable');
      error.code = 'old_scope_unresolvable';
      error.terminal = true;
      throw error;
    }
    const oldRequestId = scopeInfo.oldRequestId ?? item.meta?.capabilityScope?.requestId ?? item.requestId;
    const lineageRoot = item.lineageRootId ?? item.id;

    // Step 1: LCK-5/6 写 pending/dead + reconcileHold（若不存在）；已有 hold 则校验/接管。
    if (item.reconcileHold?.version !== 1) {
      await workerHost.withOutboxMutationLock(host, `coord_s1_${session.ownerToken}`, this.now(), async () => (
        workerHost.withOutboxLineageLocks(host, [lineageRoot], `coord_s1_${session.ownerToken}`, this.now(), async () => {
          await fence.assert();
          const path = area === 'dead' ? host.deadPathFor(item.id) : host.pathFor(item.id);
          const current = await readJsonSafe(path, null);
          if (!current || current.version !== 1) throw Object.assign(new Error('item changed'), { code: 'reconcile_retry', retryable: true });
          if (typeof current.replayLeaseUntil === 'number' && current.replayLeaseUntil > now) {
            throw Object.assign(new Error('live replay lease'), { code: 'reconcile_retry', retryable: true });
          }
          if (current.reconcileHold?.version === 1) {
            item = current;
            return;
          }
          const definitionDigest = reintent.definitionDigestOf(current);
          const latchSnapshot = sha256Hex(canonicalJson({
            v: 1,
            ambiguousUnresolved: current.ambiguousUnresolved ?? null,
            lastFailurePossible: current.lastFailure?.possibleCommit === true,
          }));
          const attempt = 1;
          const hold = holdModule.buildReconcileHold({
            scopeHash,
            oldRequestId,
            requestId: current.requestId,
            oldState: area === 'dead' ? 'dead' : 'active',
            baseRevision: typeof current.updatedAt === 'number' ? current.updatedAt : undefined,
            definitionDigest,
            latchSnapshot,
            attempt,
            boundWorker: {
              ownerToken: session.ownerToken,
              epoch: session.epoch,
              sessionId: session.sessionId,
              pid: session.pid,
              startTime: session.processStartTime,
              workerTokenHash: session.workerTokenHash,
            },
            now,
          });
          const updated = await holdModule.applyReconcileHold(host, current, area, hold, { fence, now });
          item = updated;
        })
      ));
    } else {
      const existingHold = item.reconcileHold;
      if (existingHold.boundWorker.ownerToken !== session.ownerToken
        || existingHold.boundWorker.epoch !== session.epoch) {
        // stale hold CAS 接管：仅当旧 epoch < 当前 epoch（当前已成功取得 LCK-3 新 epoch）或旧 pid dead。
        const oldAlive = existingHold.boundWorker.pid
          && (() => {
            try { process.kill(existingHold.boundWorker.pid, 0); return true; } catch { return false; }
          })();
        if (oldAlive && session.epoch <= existingHold.boundWorker.epoch) {
          throw Object.assign(new Error('live reconcileHold authorization'), { code: 'reconcile_retry', retryable: true });
        }
        await workerHost.withOutboxMutationLock(host, `coord_takeover_${session.ownerToken}`, this.now(), async () => (
          workerHost.withOutboxLineageLocks(host, [lineageRoot], `coord_takeover_${session.ownerToken}`, this.now(), async () => {
            await fence.assert();
            const path = area === 'dead' ? host.deadPathFor(item.id) : host.pathFor(item.id);
            const current = await readJsonSafe(path, null);
            if (!current?.reconcileHold || current.reconcileHold.version !== 1) {
              throw Object.assign(new Error('hold changed'), { code: 'reconcile_retry', retryable: true });
            }
            if (current.reconcileHold.holdToken !== existingHold.holdToken
              || current.reconcileHold.attempt !== existingHold.attempt
              || current.reconcileHold.updatedAt !== existingHold.updatedAt) {
              throw Object.assign(new Error('hold CAS failed'), { code: 'reconcile_retry', retryable: true });
            }
            const nextHold = {
              ...existingHold,
              attempt: existingHold.attempt + 1,
              originalAttempt: existingHold.originalAttempt ?? existingHold.attempt,
              boundWorker: {
                ownerToken: session.ownerToken,
                epoch: session.epoch,
                sessionId: session.sessionId,
                pid: session.pid,
                startTime: session.processStartTime,
                workerTokenHash: session.workerTokenHash,
              },
              updatedAt: now,
              heartbeatAt: now,
              holdExpiresAt: now + 5 * 60 * 1000,
            };
            const updated = await holdModule.applyReconcileHold(host, current, area, nextHold, { fence, now });
            item = updated;
          })
        ));
      }
    }
    const activeHold = item.reconcileHold;
    if (!activeHold || activeHold.version !== 1) {
      throw Object.assign(new Error('reconcileHold missing'), { code: 'reconcile_retry', retryable: true });
    }

    // Step 2: 不持 LCK-5/6 发 IPC capability.settle。
    const settleResp = await this.ipc.request('capability.settle', {
      scopeHash,
      oldRequestId,
      requestId: item.requestId,
      expectedRequestHash: this.#requestHashOfBody(item.body),
      holdToken: activeHold.holdToken,
      attempt: activeHold.attempt,
      ownerToken: session.ownerToken,
      epoch: session.epoch,
      sessionId: session.sessionId,
      workerPid: session.pid,
      workerStartTime: session.processStartTime,
      workerTokenHash: session.workerTokenHash,
      fence: { ownerToken: session.ownerToken, epoch: session.epoch },
    });
    if (!settleResp?.ok) {
      const code = settleResp?.error?.code ?? 'capability_settle_failed';
      const error = new Error(code);
      error.code = code;
      error.retryable = settleResp?.error?.retryable !== false;
      throw error;
    }

    // Step 3: 不持 LCK-5/6 调 confirmRenew 取完整 proof，本地 proofKey 校验。
    const confirmResp = await this.ipc.request('settlementHold.confirmRenew', {
      v: 1,
      scopeHash,
      holdToken: activeHold.holdToken,
      oldRequestId,
      expectedRequestHash: this.#requestHashOfBody(item.body),
      ownerToken: session.ownerToken,
      epoch: session.epoch,
      workerPid: session.pid,
      workerStartTime: session.processStartTime,
      workerSession: session.sessionId,
      workerTokenHash: session.workerTokenHash,
      fence: { ownerToken: session.ownerToken, epoch: session.epoch },
    });
    if (!confirmResp?.ok) {
      const code = confirmResp?.error?.code ?? 'confirm_renew_failed';
      const error = new Error(code);
      error.code = code;
      error.retryable = confirmResp?.error?.retryable !== false;
      throw error;
    }
    const confirmResult = confirmResp.result;
    if (!confirmResult?.valid || !confirmResult.proof) {
      const error = new Error(confirmResult?.reason ?? 'proof_invalid');
      error.code = confirmResult?.reason === 'evidence_pending' ? 'reconcile_retry' : (confirmResult?.reason ?? 'stale_settlement_hold');
      error.retryable = true;
      throw error;
    }
    const proof = confirmResult.proof;
    if (!this.proofKey) {
      throw Object.assign(new Error('worker proofKey missing'), { code: 'ipc_unauthorized', retryable: false });
    }
    if (!holdModule.verifyReconcileProofMac(proof, this.proofKey)
      || !holdModule.verifyReconcileProofShape(proof)
      || proof.issuedAt > this.now() || this.now() > proof.expiresAt) {
      throw Object.assign(new Error('proof local verify failed'), { code: 'stale_settlement_hold', retryable: true });
    }

    // Step 4: 立即取 LCK-5/6 调 settleReconcileHold（唯一维护原语）。
    let settleResult;
    await workerHost.withOutboxMutationLock(host, `coord_settle_${session.ownerToken}`, this.now(), async () => (
      workerHost.withOutboxLineageLocks(host, [lineageRoot], `coord_settle_${session.ownerToken}`, this.now(), async () => {
        await fence.assert();
        const path = area === 'dead' ? host.deadPathFor(item.id) : host.pathFor(item.id);
        const current = await readJsonSafe(path, null);
        if (!current) throw Object.assign(new Error('item missing during settle'), { code: 'reconcile_retry', retryable: true });
        const decision = proof.outcome === 'committed'
          ? undefined
          : (area === 'dead' ? 'restore_dead' : 'restore_active');
        settleResult = await holdModule.settleReconcileHold(host, fence, {
          scopeHash,
          holdToken: activeHold.holdToken,
          ...(activeHold.baseRevision !== undefined ? { baseRevision: activeHold.baseRevision } : {}),
          attempt: activeHold.attempt,
          definitionDigest: activeHold.definitionDigest,
          latchSnapshot: activeHold.latchSnapshot,
          oldState: activeHold.oldState,
          location: { area, itemId: item.id },
          outcome: proof.outcome,
          evidenceIds: confirmResult.evidenceIds ?? settleResp.result?.evidenceIds ?? [],
          evidenceHashes: confirmResult.evidenceHashes ?? settleResp.result?.evidenceHashes ?? [],
          evidenceHash: proof.evidenceHash,
          ...(decision ? { decision } : {}),
          proof,
        }, {
          proofKey: this.proofKey,
          now: this.now(),
          verifyBarrier: async (check) => {
            const p = check?.proof;
            if (!p || !this.proofKey) return false;
            return holdModule.verifyReconcileProofShape(p)
              && holdModule.verifyReconcileProofMac(p, this.proofKey)
              && p.scopeHash === check.scopeHash
              && p.holdToken === check.holdToken
              && p.attempt === check.attempt
              && p.outcome === check.outcome
              && p.evidenceHash === check.evidenceHash;
          },
        });
      })
    ));
    if (settleResult?.status === 'conflict') {
      const error = new Error(settleResult.reason);
      error.code = settleResult.code ?? settleResult.reason ?? 'settle_conflict';
      error.retryable = true;
      throw error;
    }
    const auditDigest = settleResult?.auditDigest;
    // Step 5: 显式授权 release barrier（不持 LCK-5/6）。
    const releaseReason = proof.outcome === 'committed'
      ? 'settled_committed'
      : (area === 'dead' ? 'restore_dead' : 'restore_active_retry');
    const releaseResp = await this.ipc.request('settlementHold.release', {
      v: 1,
      scopeHash,
      oldRequestId,
      holdToken: activeHold.holdToken,
      ownerToken: session.ownerToken,
      workerEpoch: session.epoch,
      workerPid: session.pid,
      workerStartTime: session.processStartTime,
      workerSession: session.sessionId,
      workerTokenHash: session.workerTokenHash,
      releaseReason,
      evidence: {
        ...(typeof auditDigest === 'string' ? { auditDigest } : {}),
        ...(typeof proof.evidenceHash === 'string' ? { evidenceHash: proof.evidenceHash } : {}),
        ...(activeHold.reintentKey ? { reintentKey: activeHold.reintentKey } : {}),
      },
      fence: { ownerToken: session.ownerToken, epoch: session.epoch },
    });
    if (!releaseResp?.ok) {
      const code = releaseResp?.error?.code ?? 'release_failed';
      const error = new Error(code);
      error.code = code;
      error.retryable = releaseResp?.error?.retryable !== false;
      throw error;
    }
    await store.finishJob({
      jobId: job.jobId,
      ownerToken: session.ownerToken,
      fencingToken: lease.fencingToken,
      status: 'done',
      outcome: 'completed',
      result: {
        outcome: proof.outcome === 'committed' ? 'settled' : (area === 'dead' ? 'requeued' : 'settled'),
        outboxId: item.id,
        location: area,
        decision: settleResult?.decision ?? (proof.outcome === 'committed' ? 'committed_settled' : 'restore_active'),
        auditDigest: auditDigest ?? null,
      },
      now: this.now(),
    });
    return {
      status: 'settled',
      itemId: item.id,
      outcome: proof.outcome,
      auditDigest,
    };
  }


  async #findSettleAuditDigest(scopeHash, holdToken, attempt, expectedOutcome) {
    const dir = join(this.dataDir, 'reconcile', 'done');
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile() || !entry.name.startsWith('settled-') || !entry.name.endsWith('.json')) continue;
      const raw = await readJsonSafe(join(dir, entry.name), null);
      if (!raw || raw.kind !== 'settle_audit') continue;
      if (raw.scopeHash === scopeHash && raw.holdToken === holdToken
        && raw.attempt === attempt && raw.outcome === expectedOutcome
        && typeof raw.auditDigest === 'string') {
        return raw.auditDigest;
      }
    }
    return null;
  }

  #fenceFor(session) {
    const dataDir = this.dataDir;
    const now = () => this.now();
    return {
      ownerToken: session.ownerToken,
      epoch: session.epoch,
      assert: async () => {
        if (session.fenced || session.lost || session.expired) {
          const error = new Error('maintenance_fence_failed');
          error.code = 'maintenance_fence_failed';
          error.retryable = true;
          throw error;
        }
        const at = now();
        const lock = await readMaintenanceLock(dataDir);
        if (!lock || lock.ownerToken !== session.ownerToken || lock.epoch !== session.epoch
          || lock.fenced === true || (lock.revokedAt !== null && lock.revokedAt !== undefined)
          || lock.leaseUntil - at <= 5000) {
          session.fenced = true;
          session.lost = true;
          const error = new Error('maintenance_fence_failed');
          error.code = 'maintenance_fence_failed';
          error.retryable = true;
          throw error;
        }
      },
    };
  }

  async #withOutboxLocks(host, workerHost, session, lineageRoot, fence, label, fn) {
    const owner = `coord_${label}_${session.ownerToken}_${randomBytes(4).toString('hex')}`;
    await fence.assert();
    return workerHost.withOutboxMutationLock(host, owner, this.now(), async () => (
      workerHost.withOutboxLineageLocks(host, [lineageRoot], owner, this.now(), async () => {
        await fence.assert();
        return fn();
      })
    ));
  }

  #workerScopeFields(session, _fence) {
    return {
      workerPid: session.pid,
      workerStartTime: session.processStartTime,
      workerSession: session.sessionId,
      workerTokenHash: session.workerTokenHash,
      ownerToken: session.ownerToken,
      epoch: session.epoch,
      fence: { ownerToken: session.ownerToken, epoch: session.epoch },
    };
  }

  async #resolveCapabilityScopeViaIpc(session, fence, route, requestId, options = {}) {
    const resolved = await this.#ipcOrThrow('capability.resolveLegacyScope', {
      v: 1,
      route,
      requestId,
      ...(options.legacy === true ? { mode: 'legacy' } : {}),
      ...(typeof options.expectedRequestHash === 'string' ? { expectedRequestHash: options.expectedRequestHash } : {}),
      ...this.#workerScopeFields(session, fence),
    });
    if (!resolved || !/^[0-9a-f]{64}$/.test(String(resolved.scopeHash ?? ''))) {
      const error = new Error('old_scope_unresolvable');
      error.code = 'old_scope_unresolvable';
      error.terminal = true;
      throw error;
    }
    return {
      scopeHash: resolved.scopeHash,
      ...(typeof resolved.tokenId === 'string' && resolved.tokenId.length > 0 ? { tokenId: resolved.tokenId } : {}),
    };
  }

  async #ensureItemCapabilityScope(session, fence, host, workerHost, item, area, modules) {
    const requestId = item.requestId;
    const bodyHash = sha256Hex(canonicalJson(item.body ?? {}));
    const route = modules.reintent.capabilityRouteForItem(item);
    const existing = item.meta?.capabilityScope;
    const validExisting = isObject(existing) && existing.v === 1
      && /^[0-9a-f]{64}$/.test(String(existing.scopeHash ?? ''))
      && existing.route === route && existing.requestId === requestId && existing.bodyHash === bodyHash;
    if (validExisting) {
      return { item, scopeHash: existing.scopeHash, oldRequestId: existing.requestId ?? item.requestId, migrated: false };
    }
    const hold = item.reconcileHold;
    if (hold?.version === 1 && /^[0-9a-f]{64}$/.test(String(hold.scopeHash ?? ''))) {
      const fallbackScope = typeof route === 'string' && route ? {
        v: 1, scopeHash: hold.scopeHash, route, requestId, bodyHash,
      } : null;
      return {
        item, scopeHash: hold.scopeHash, oldRequestId: hold.oldRequestId ?? item.requestId,
        capabilityScope: fallbackScope, migrated: false,
      };
    }
    if (typeof route !== 'string' || !route) {
      const error = new Error('old_scope_unresolvable');
      error.code = 'old_scope_unresolvable';
      error.terminal = true;
      throw error;
    }
    const resolved = await this.#resolveCapabilityScopeViaIpc(session, fence, route, requestId, {
      legacy: true, expectedRequestHash: bodyHash,
    });
    const scope = {
      v: 1,
      scopeHash: resolved.scopeHash,
      route,
      requestId,
      bodyHash,
      ...(resolved.tokenId ? { tokenId: resolved.tokenId } : {}),
    };
    const lineageRoot = item.lineageRootId ?? item.id;
    let migratedItem = item;
    await workerHost.withOutboxMutationLock(host, `coord_legacy_scope_${session.ownerToken}`, this.now(), async () => (
      workerHost.withOutboxLineageLocks(host, [lineageRoot], `coord_legacy_scope_${session.ownerToken}`, this.now(), async () => {
        await fence.assert();
        const path = area === 'dead' ? host.deadPathFor(item.id) : host.pathFor(item.id);
        const current = await readJsonSafe(path, null);
        if (!current || current.version !== 1) {
          throw Object.assign(new Error('legacy item changed'), { code: 'reconcile_retry', retryable: true });
        }
        if (current.reconcileHold?.version === 1) {
          migratedItem = current;
          return;
        }
        if (current.requestId !== requestId || sha256Hex(canonicalJson(current.body ?? {})) !== bodyHash) {
          throw Object.assign(new Error('legacy item body changed'), { code: 'reconcile_retry', retryable: true });
        }
        const curScope = current.meta?.capabilityScope;
        if (isObject(curScope) && curScope.v === 1 && curScope.scopeHash === scope.scopeHash
          && curScope.route === route && curScope.requestId === requestId && curScope.bodyHash === bodyHash) {
          migratedItem = current;
          return;
        }
        await fence.assert();
        const next = {
          ...current,
          meta: { ...(current.meta ?? {}), capabilityScope: scope },
        };
        await writeJsonDurable(path, next);
        await fsyncDir(host.root).catch(() => undefined);
        migratedItem = next;
      })
    ));
    return {
      item: migratedItem,
      scopeHash: migratedItem.meta?.capabilityScope?.scopeHash ?? scope.scopeHash,
      oldRequestId: migratedItem.meta?.capabilityScope?.requestId ?? requestId,
      capabilityScope: migratedItem.meta?.capabilityScope ?? scope,
      migrated: true,
    };
  }

  async #ensureIntentNewCapabilityScope(session, fence, intent, host, workerHost, modules) {
    const requestId = intent.new.requestId;
    const bodyHash = sha256Hex(canonicalJson(intent.new.body ?? {}));
    const route = modules.reintent.capabilityRouteForItem({
      endpoint: intent.new.endpoint,
      body: intent.new.body,
      meta: { capabilityScope: intent.old.capabilityScope },
    });
    if (typeof route !== 'string' || !route) return intent;
    const existing = intent.new.meta?.capabilityScope;
    if (isObject(existing) && existing.v === 1
      && /^[0-9a-f]{64}$/.test(String(existing.scopeHash ?? ''))
      && existing.route === route && existing.requestId === requestId && existing.bodyHash === bodyHash
      && typeof existing.tokenId === 'string') {
      const expected = sha256Hex(canonicalJson({
        v: 1, scope: 'capability-idempotency', tokenId: existing.tokenId, route, key: requestId,
      }));
      if (expected === existing.scopeHash) return intent;
    }
    const resolved = await this.#resolveCapabilityScopeViaIpc(session, fence, route, requestId);
    const nextScope = {
      v: 1,
      scopeHash: resolved.scopeHash,
      route,
      requestId,
      bodyHash,
      ...(resolved.tokenId ? { tokenId: resolved.tokenId } : {}),
    };
    if (isObject(existing) && existing.v === 1 && existing.scopeHash === nextScope.scopeHash
      && existing.route === route && existing.requestId === requestId && existing.bodyHash === bodyHash) {
      return intent;
    }
    await this.#withOutboxLocks(host, workerHost, session, intent.oldLineageRootId, fence, 'new_scope_rebase', async () => {
      await modules.reintent.updateReintentIntent(host, intent.oldLineageRootId, (current) => ({
        ...current,
        new: {
          ...current.new,
          meta: {
            ...(current.new.meta ?? {}),
            capabilityScope: nextScope,
          },
        },
        updatedAt: this.now(),
      }), { now: this.now(), fence, expectedReintentKey: intent.reintentKey });
    });
    return (await modules.reintent.readReintentIntent(host.root, intent.oldLineageRootId)) ?? intent;
  }

  #requestHashOfBody(body) {
    return sha256Hex(canonicalJson(body ?? {}));
  }

  #intentRequestHash(intent) {
    return this.#requestHashOfBody(intent?.old?.oldSnapshot?.body ?? {});
  }

  async #ipcOrThrow(method, payload, retryableDefault = true) {
    const resp = await this.ipc.request(method, payload);
    if (!resp?.ok) {
      const code = resp?.error?.code ?? `${method.replace('.', '_')}_failed`;
      const error = new Error(code);
      error.code = code;
      error.retryable = resp?.error?.retryable ?? retryableDefault;
      throw error;
    }
    return resp.result;
  }

  async #ensureIntentAuth(session, fence, intent, host, workerHost, modules) {
    const hold = intent.settlementHold;
    if (!hold || hold.phase === 'installing') {
      throw Object.assign(new Error('intent settlementHold missing/installing'), { code: 'reconcile_retry', retryable: true });
    }
    const result = await this.#ipcOrThrow('settlementHold.adopt', {
      v: 1,
      scopeHash: hold.scopeHash,
      oldRequestId: hold.oldRequestId,
      expectedRequestHash: this.#intentRequestHash(intent),
      holdToken: hold.holdToken,
      reintentKey: intent.reintentKey,
      oldLineageRootId: intent.oldLineageRootId,
      attempt: hold.attempt,
      workerSession: session.sessionId,
      workerTokenHash: session.workerTokenHash,
      ownerToken: session.ownerToken,
      epoch: session.epoch,
      workerPid: session.pid,
      workerStartTime: session.processStartTime,
      fence: { ownerToken: session.ownerToken, epoch: session.epoch },
    });
    if (!result?.valid || !result.proof) {
      const error = new Error(result?.reason ?? 'adopt_invalid');
      error.code = result?.reason === 'evidence_pending' ? 'reconcile_retry' : (result?.reason ?? 'stale_settlement_hold');
      error.retryable = true;
      throw error;
    }
    const proof = result.proof;
    if (proof.attempt !== hold.attempt
      || proof.holdToken !== hold.holdToken
      || proof.outcome !== hold.outcome
      || proof.evidenceHash !== hold.evidenceHash
      || (proof.outcome === 'committed' && hold.phase !== 'reintent-authority-committed')
      || proof.workerEpoch !== hold.boundWorker.epoch
      || proof.workerPid !== hold.boundWorker.pid
      || Math.abs(proof.workerStartTime - hold.boundWorker.startTime) > 5000
      || proof.workerSession !== hold.boundWorker.sessionId
      || proof.workerTokenHash !== hold.boundWorker.workerTokenHash) {
      await this.#withOutboxLocks(host, workerHost, session, intent.oldLineageRootId, fence, 'adopt', async () => {
        await this.#bindIntentHoldFromProofUnlocked(session, fence, intent, proof, host, modules, {
          verifyDefinition: true,
        });
      });
    }
    return result;
  }

  async #confirmIntentProof(session, fence, hold, expectedRequestHash) {
    const result = await this.#ipcOrThrow('settlementHold.confirmRenew', {
      v: 1,
      scopeHash: hold.scopeHash,
      holdToken: hold.holdToken,
      oldRequestId: hold.oldRequestId,
      expectedRequestHash,
      ownerToken: session.ownerToken,
      epoch: session.epoch,
      workerPid: session.pid,
      workerStartTime: session.processStartTime,
      workerSession: session.sessionId,
      workerTokenHash: session.workerTokenHash,
      fence: { ownerToken: session.ownerToken, epoch: session.epoch },
    });
    if (!result?.valid || !result.proof) {
      const error = new Error(result?.reason ?? 'proof_invalid');
      error.code = result?.reason === 'evidence_pending' ? 'reconcile_retry' : (result?.reason ?? 'stale_settlement_hold');
      error.retryable = true;
      throw error;
    }
    return result;
  }

  async #bindIntentHoldFromProofUnlocked(session, fence, intent, proof, host, modules, options = {}) {
    const current = await modules.reintent.readReintentIntent(host.root, intent.oldLineageRootId);
    if (!current || current.reintentKey !== intent.reintentKey) {
      throw Object.assign(new Error('intent missing during proof rebind'), {
        code: 'stale_settlement_hold', retryable: true,
      });
    }
    if (options.verifyDefinition !== false) {
      const originalSnap = intent.old?.oldSnapshot;
      const currentSnap = current.old?.oldSnapshot;
      if (!originalSnap || !currentSnap
        || modules.reintent.oldSnapshotHashOf(currentSnap) !== modules.reintent.oldSnapshotHashOf(originalSnap)
        || modules.reintent.definitionDigestOf(currentSnap) !== modules.reintent.definitionDigestOf(originalSnap)) {
        throw Object.assign(new Error('intent definition changed during proof rebind'), {
          code: 'stale_settlement_hold', retryable: true,
        });
      }
    }
    const hold = current.settlementHold;
    if (!hold || hold.phase === 'installing') {
      throw Object.assign(new Error('intent hold missing/installing'), {
        code: 'reconcile_retry', retryable: true,
      });
    }
    const nextOutcome = proof.outcome ?? hold.outcome;
    const nextEvidenceHash = proof.evidenceHash ?? hold.evidenceHash;
    let nextPhase = hold.phase;
    if (nextOutcome === 'committed') nextPhase = 'reintent-authority-committed';
    const changed = hold.attempt !== proof.attempt
      || hold.holdToken !== proof.holdToken
      || hold.outcome !== nextOutcome
      || hold.evidenceHash !== nextEvidenceHash
      || hold.phase !== nextPhase
      || hold.boundWorker?.epoch !== proof.workerEpoch
      || hold.boundWorker?.sessionId !== proof.workerSession
      || hold.boundWorker?.pid !== proof.workerPid
      || Math.abs((hold.boundWorker?.startTime ?? 0) - proof.workerStartTime) > 5000
      || hold.boundWorker?.workerTokenHash !== proof.workerTokenHash;
    if (!changed) return current;
    await fence.assert();
    return modules.reintent.updateReintentIntent(host, intent.oldLineageRootId, (cur) => ({
      ...cur,
      settlementHold: {
        ...cur.settlementHold,
        holdToken: proof.holdToken,
        attempt: proof.attempt,
        outcome: nextOutcome,
        evidenceHash: nextEvidenceHash,
        phase: nextPhase,
        boundWorker: {
          ownerToken: fence.ownerToken,
          epoch: proof.workerEpoch,
          sessionId: proof.workerSession,
          pid: proof.workerPid,
          startTime: proof.workerStartTime,
          workerTokenHash: proof.workerTokenHash,
        },
        updatedAt: this.now(),
      },
      updatedAt: this.now(),
    }), { now: this.now(), fence, expectedReintentKey: intent.reintentKey });
  }

  async #finishIntentBoundCommitted(job, session, lease, intent, hold, proofResult, location, modules, host, workerHost, fence, _now) {
    const store = await this.ensureJobStore();
    const holdModule = modules.hold;
    if (!this.proofKey) throw Object.assign(new Error('proofKey missing'), { code: 'ipc_unauthorized' });
    const proof = proofResult.proof;
    if (!holdModule.verifyReconcileProofMac(proof, this.proofKey)
      || !holdModule.verifyReconcileProofShape(proof) || proof.outcome !== 'committed') {
      throw Object.assign(new Error('intent-bound committed proof invalid'), { code: 'stale_settlement_hold', retryable: true });
    }
    const snapshot = intent.old.oldSnapshot;
    const input = {
      scopeHash: hold.scopeHash,
      holdToken: hold.holdToken,
      attempt: hold.attempt,
      definitionDigest: modules.reintent.definitionDigestOf(snapshot),
      latchSnapshot: sha256Hex(canonicalJson({ v: 1, intent: intent.reintentKey, phase: hold.phase })),
      oldState: intent.old.leafStateBefore === 'dead' ? 'dead' : 'active',
      location: { area: location, itemId: intent.old.leafId },
      outcome: 'committed',
      evidenceIds: proofResult.evidenceIds ?? [],
      evidenceHashes: proofResult.evidenceHashes ?? [],
      evidenceHash: proof.evidenceHash,
      proof,
    };
    let settleResult;
    await this.#withOutboxLocks(host, workerHost, session, intent.oldLineageRootId, fence, 'intent_settle', async () => {
      intent = await this.#bindIntentHoldFromProofUnlocked(session, fence, intent, proof, host, modules, {
        verifyDefinition: true,
      });
      input.scopeHash = proof.scopeHash ?? input.scopeHash;
      input.holdToken = proof.holdToken ?? input.holdToken;
      input.attempt = proof.attempt ?? input.attempt;
      settleResult = await holdModule.settleReconcileHold(host, fence, input, {
        proofKey: this.proofKey,
        now: this.now(),
        verifyBarrier: async (check) => {
          const p = check?.proof;
          if (!p || !this.proofKey) return false;
          return holdModule.verifyReconcileProofShape(p)
            && holdModule.verifyReconcileProofMac(p, this.proofKey)
            && p.scopeHash === check.scopeHash
            && p.holdToken === check.holdToken
            && p.attempt === check.attempt
            && p.outcome === check.outcome
            && p.evidenceHash === check.evidenceHash;
        },
      });
    });
    if (settleResult.status === 'conflict') {
      const error = new Error(settleResult.reason);
      error.code = settleResult.code ?? settleResult.reason ?? 'stale_settlement_hold';
      error.retryable = true;
      throw error;
    }
    await this.#releaseIntentBarrier(session, fence, intent, 'settled_committed', {
      evidenceHash: proof.evidenceHash,
      ...(typeof settleResult.auditDigest === 'string' ? { auditDigest: settleResult.auditDigest } : {}),
      reintentKey: intent.reintentKey,
    });
    await store.finishJob({
      jobId: job.jobId,
      ownerToken: session.ownerToken,
      fencingToken: lease.fencingToken,
      status: 'done',
      outcome: 'completed',
      result: {
        outcome: 'reintent',
        outboxId: intent.old.leafId,
        newId: intent.new.id,
        authorityCommitted: true,
        auditDigest: settleResult.auditDigest ?? null,
      },
      now: this.now(),
    });
    return { status: 'settled', itemId: intent.old.leafId, outcome: 'committed', authorityCommitted: true };
  }

  async processReintentJob(job, session, lease, found, modules) {
    const store = await this.ensureJobStore();
    const now = this.now();
    const fence = this.#fenceFor(session);
    await fence.assert();
    const { workerHost, reintent } = modules;
    const host = workerHost.createOutboxWorkerHost({ dataDir: this.dataDir, now: this.now });
    const outboxRoot = host.root;
    const lineageRoot = found.item.lineageRootId ?? found.item.id;
    const oldId = found.item.id;
    let item = found.item;
    let area = found.area;
    let intent = await reintent.readReintentIntent(outboxRoot, lineageRoot);

    if (!intent) {
      const markerKey = typeof item.reintentIntent?.reintentKey === 'string'
        ? item.reintentIntent.reintentKey
        : (typeof item.reintentPrepared?.reintentKey === 'string' ? item.reintentPrepared.reintentKey : null);
      if (markerKey) {
        const done = await reintent.readReintentDone({ reconcileRoot: host.reconcileRoot }, markerKey);
        if (done && (done.outcome === 'completed' || done.outcome === 'authority_committed')) {
          await store.finishJob({
            jobId: job.jobId,
            ownerToken: session.ownerToken,
            fencingToken: lease.fencingToken,
            status: 'done',
            outcome: 'completed',
            result: { outcome: 'reintent', outboxId: item.id, newId: done.newId ?? null, alreadyDone: true },
            now,
          });
          return { status: 'done', itemId: item.id, alreadyDone: true };
        }
      }
      if (item.state === 'replaced' || area === 'replaced') {
        const done = await store.finishJob({
          jobId: job.jobId,
          ownerToken: session.ownerToken,
          fencingToken: lease.fencingToken,
          status: 'done',
          outcome: 'completed',
          result: { outcome: 'reintent', outboxId: item.id, alreadyRetired: true },
          now,
        });
        void done;
        return { status: 'done', itemId: item.id, alreadyRetired: true };
      }
      let capabilityScope = item.meta?.capabilityScope;
      if (!capabilityScope?.scopeHash || !/^[0-9a-f]{64}$/.test(capabilityScope.scopeHash)) {
        // P1(B1)：direct reintent（非 ambiguous dead/generation_exhausted）同样必须先安全派生/持久迁移 legacy scope。
        const scopeInfo = await this.#ensureItemCapabilityScope(session, fence, host, workerHost, item, area, modules);
        item = scopeInfo.item;
        capabilityScope = scopeInfo.capabilityScope ?? item.meta?.capabilityScope;
      }
      if (!capabilityScope?.scopeHash || !/^[0-9a-f]{64}$/.test(capabilityScope.scopeHash)) {
        const error = new Error('old_scope_unresolvable');
        error.code = 'old_scope_unresolvable';
        error.terminal = true;
        throw error;
      }
      if (area !== 'dead' && item.state !== 'active' && item.state !== 'pending') {
        const error = new Error('unsupported_reintent_leaf_state');
        error.code = 'outbox_conflict';
        error.terminal = true;
        throw error;
      }
      const reasonMap = {
        ambiguous: 'ambiguous_not_committed',
        generation_exhausted: 'generation_exhausted',
        replay_unavailable: 'replay_unavailable',
        state_unknown: 'state_unknown',
        idempotency_unknown: 'state_unknown',
      };
      const reason = reasonMap[job.kind] ?? 'state_unknown';
      const installNonce = `in_${randomBytes(8).toString('hex')}`;
      await this.#withOutboxLocks(host, workerHost, session, lineageRoot, fence, 's0', async () => {
        const path = area === 'dead' ? host.deadPathFor(item.id) : host.pathFor(item.id);
        const current = await readJsonSafe(path, null);
        if (!current || current.version !== 1) throw Object.assign(new Error('item changed'), { code: 'reconcile_retry', retryable: true });
        await reintent.writePreparedReintentIntent(host, {
          oldItem: current,
          reason,
          now: this.now(),
          leafStateBefore: area === 'dead' ? 'dead' : 'active',
          capabilityScope,
        }, { now: this.now(), fence });
        await reintent.setReintentInstallingHold(host, lineageRoot, {
          installNonce,
          attempt: 1,
          now: this.now(),
        }, { now: this.now(), fence });
      });
      intent = await reintent.readReintentIntent(outboxRoot, lineageRoot);
    }

    // 进程中断恢复：missing/installing 占位 → installOrdinaryIntentBound → 最终 settlementHold
    if (intent.status === 'prepared' && (!intent.settlementHold || intent.settlementHold.phase === 'installing')) {
      if (!intent.settlementHold || intent.settlementHold.phase === 'installing') {
        const installNonce = intent.settlementHold?.phase === 'installing'
          ? intent.settlementHold.installNonce
          : `in_${randomBytes(8).toString('hex')}`;
        if (!intent.settlementHold) {
          await this.#withOutboxLocks(host, workerHost, session, lineageRoot, fence, 's0_placeholder', async () => {
            await reintent.setReintentInstallingHold(host, lineageRoot, { installNonce, attempt: 1, now: this.now() }, { now: this.now(), fence });
          });
          intent = await reintent.readReintentIntent(outboxRoot, lineageRoot);
        }
        let capabilityScope = intent.old.capabilityScope ?? item.meta?.capabilityScope;
        if (!capabilityScope?.scopeHash && !intent.old.oldScopeHash) {
          const scopeInfo = await this.#ensureItemCapabilityScope(session, fence, host, workerHost, item, area, modules);
          item = scopeInfo.item;
          capabilityScope = scopeInfo.capabilityScope ?? item.meta?.capabilityScope ?? capabilityScope;
        }
        const oldScopeHash = capabilityScope?.scopeHash ?? intent.old.oldScopeHash;
        if (!oldScopeHash) {
          const error = new Error('old_scope_unresolvable');
          error.code = 'old_scope_unresolvable';
          error.terminal = true;
          throw error;
        }
        const oldRequestId = intent.old.oldRequestId ?? capabilityScope?.requestId ?? intent.old.requestId;
        const installed = await this.#ipcOrThrow('settlementHold.installOrdinaryIntentBound', {
          v: 1,
          mode: 'ordinary_s0',
          capabilityScope,
          oldScopeHash,
          oldRequestId,
          expectedRequestHash: this.#intentRequestHash(intent),
          reintentKey: intent.reintentKey,
          oldLineageRootId: intent.oldLineageRootId,
          oldSnapshotHash: reintent.oldSnapshotHashOf(intent.old.oldSnapshot),
          definitionDigest: reintent.definitionDigestOf(intent.old.oldSnapshot),
          attempt: intent.settlementHold?.attempt ?? 1,
          installNonce,
          workerSession: session.sessionId,
          workerTokenHash: session.workerTokenHash,
          ownerToken: session.ownerToken,
          epoch: session.epoch,
          workerPid: session.pid,
          workerStartTime: session.processStartTime,
          fence: { ownerToken: session.ownerToken, epoch: session.epoch },
        });
        if (!installed?.valid || !installed.proof) {
          const error = new Error(installed?.reason ?? 'install_intent_bound_invalid');
          error.code = installed?.reason ?? 'stale_settlement_hold';
          error.retryable = true;
          throw error;
        }
        const proof = installed.proof;
        const holdFinal = {
          holdToken: proof.holdToken,
          scopeHash: installed.oldScopeHash ?? proof.scopeHash,
          oldRequestId: proof.oldRequestId,
          evidenceHash: proof.evidenceHash,
          outcome: proof.outcome,
          phase: proof.outcome === 'committed' ? 'reintent-authority-committed' : 'reintent-prepare',
          reintentKey: intent.reintentKey,
          oldLineageRootId: intent.oldLineageRootId,
          oldRoot: intent.oldLineageRootId,
          attempt: proof.attempt,
          boundWorker: {
            ownerToken: fence.ownerToken,
            epoch: proof.workerEpoch,
            sessionId: proof.workerSession,
            pid: proof.workerPid,
            startTime: proof.workerStartTime,
            workerTokenHash: proof.workerTokenHash,
          },
          updatedAt: this.now(),
        };
        await this.#withOutboxLocks(host, workerHost, session, lineageRoot, fence, 's0_final', async () => {
          await reintent.installReintentFinalHold(host, lineageRoot, {
            settlementHold: holdFinal,
            oldScopeHash: installed.oldScopeHash ?? proof.scopeHash,
            oldRequestId: proof.oldRequestId,
            s0Stage: 'installed',
          }, { now: this.now(), fence, expectedInstallNonce: installNonce, expectedReintentKey: intent.reintentKey });
        });
        intent = await reintent.readReintentIntent(outboxRoot, lineageRoot);
        if (proof.outcome === 'committed') {
          const hold = intent.settlementHold;
          const confirmed = await this.#confirmIntentProof(session, fence, hold, this.#intentRequestHash(intent));
          return this.#finishIntentBoundCommitted(job, session, lease, intent, hold, confirmed, area === 'dead' ? 'dead' : (item.state === 'replaced' ? 'replaced' : 'active'), modules, host, workerHost, fence, now);
        }
      }
    }

    if (intent.status === 'prepared' && intent.settlementHold && intent.settlementHold.phase !== 'installing') {
      if (intent.settlementHold.outcome === 'committed') {
        const hold = intent.settlementHold;
        const confirmed = await this.#confirmIntentProof(session, fence, hold, this.#intentRequestHash(intent));
        return this.#finishIntentBoundCommitted(job, session, lease, intent, hold, confirmed, area === 'dead' ? 'dead' : (item.state === 'replaced' ? 'replaced' : 'active'), modules, host, workerHost, fence, now);
      }
      // 进入 S1。先补齐 C1p/C1i 可能缺失的旧 leaf 转换（active→pending+reintentIntent / dead markers）。
      await this.#withOutboxLocks(host, workerHost, session, lineageRoot, fence, 's0_convert', async () => {
        await reintent.ensurePreparedOldLeafConverted(host, lineageRoot, {
          now: this.now(), fence, expectedReintentKey: intent.reintentKey,
        });
      });
      await this.#withOutboxLocks(host, workerHost, session, lineageRoot, fence, 's1', async () => {
        await reintent.runReintentS1(host, lineageRoot, { now: this.now(), fence, expectedReintentKey: intent.reintentKey });
      });
      intent = await reintent.readReintentIntent(outboxRoot, lineageRoot);
    }

    if (intent.status === 'conflict_terminal') {
      let summary = await this.#readTerminalSummaryFile(modules, outboxRoot, intent);
      if (!summary) {
        const archived = await this.#withOutboxLocks(host, workerHost, session, lineageRoot, fence, 'terminal', async () => (
          reintent.archiveReintentTerminalSummary(host, intent, {
            reason: intent.lastError?.code ?? 'reconcile_conflict',
            opId: intent.ab?.opId,
            terminalAt: intent.updatedAt,
          }, { now: this.now(), fence })
        ));
        if (!archived.ok) {
          throw Object.assign(new Error('terminal_archive_full'), { code: 'terminal_archive_full', retryable: true });
        }
        summary = archived.summary;
      }
      const conflictId = `cf_${sha256Hex(`${job.jobId}:${intent.reintentKey}`).slice(0, 32)}`;
      await store.writeConflict({
        conflictId,
        keyHash: intent.settlementHold && intent.settlementHold.phase !== 'installing'
          ? intent.settlementHold.scopeHash
          : sha256Hex(intent.oldLineageRootId),
        sideIds: [intent.old.leafId],
        state: 'conflict_terminal',
        reason: intent.lastError?.code ?? 'reconcile_conflict',
        jobId: job.jobId,
        now: this.now(),
      });
      await this.#releaseIntentBarrier(session, fence, intent, 'terminal', {
        terminalDigest: sha256Hex(canonicalJson(summary)),
      });
      await this.#finalizeTerminalOldLeaf(session, fence, intent, this.now());
      await this.#withOutboxLocks(host, workerHost, session, lineageRoot, fence, 'terminal_delete', async () => {
        await reintent.deleteReintentRawIntent(host, intent, { now: this.now(), fence });
      });
      await store.finishJob({
        jobId: job.jobId,
        ownerToken: session.ownerToken,
        fencingToken: lease.fencingToken,
        status: 'conflict_terminal',
        outcome: 'conflict_terminal',
        conflictTerminal: true,
        result: { outcome: 'conflict_terminal', outboxId: intent.old.leafId },
        reopenCondition: 'evidence_changed',
        now: this.now(),
      });
      return { status: 'conflict_terminal', itemId: intent.old.leafId, summary: true };
    }

    if (intent.status === 'authority_committed' || intent.status === 'new-active' || intent.status === 'rolled_back') {
      if (intent.status === 'new-active') {
        await this.#withOutboxLocks(host, workerHost, session, lineageRoot, fence, 's4', async () => {
          await reintent.runReintentS4(host, lineageRoot, { now: this.now(), fence, expectedReintentKey: intent.reintentKey });
        });
        intent = await reintent.readReintentIntent(outboxRoot, lineageRoot);
      }
      if (intent && (intent.status === 'authority_committed' || intent.status === 'rolled_back')) {
        await this.#withOutboxLocks(host, workerHost, session, lineageRoot, fence, 'cleanup_raw', async () => {
          await reintent.deleteReintentRawIntent(host, intent, { now: this.now(), fence });
        });
      }
      const hold = intent?.settlementHold;
      if (hold && hold.phase !== 'installing') {
        const releaseReason = intent?.status === 'authority_committed' ? 'settled_committed' : 's2_supersedes';
        let evidence;
        if (intent?.status === 'authority_committed') {
          const done = intent.reintentKey
            ? await reintent.readReintentDone({ reconcileRoot: host.reconcileRoot }, intent.reintentKey)
            : null;
          const auditDigest = typeof done?.auditDigest === 'string'
            ? done.auditDigest
            : await this.#findSettleAuditDigest(hold.scopeHash, hold.holdToken, hold.attempt, 'committed');
          evidence = {
            evidenceHash: hold.evidenceHash,
            ...(auditDigest ? { auditDigest } : {}),
          };
        } else {
          evidence = { reintentOpId: intent?.ab?.opId };
        }
        if (releaseReason === 'settled_committed' || evidence.reintentOpId) {
          await this.#releaseIntentBarrier(session, fence, intent, releaseReason, evidence);
        }
      }
      await store.finishJob({
        jobId: job.jobId,
        ownerToken: session.ownerToken,
        fencingToken: lease.fencingToken,
        status: 'done',
        outcome: 'completed',
        result: { outcome: 'reintent', outboxId: oldId, newId: intent?.new.id ?? null, alreadyDone: true },
        now: this.now(),
      });
      return { status: 'done', itemId: oldId, alreadyDone: true };
    }

    if (intent.status === 'old-retired') {
      // 重绑/取得当前 authorization proof（若 barrier 行已标记 authority committed → settle）。
      let auth;
      try {
        auth = await this.#ensureIntentAuth(session, fence, intent, host, workerHost, modules);
      } catch (error) {
        if (error?.code === 'stale_settlement_hold' || error?.code === 'reconcile_retry') {
          // barrier 行缺失/授权失效：经 installIntentBound 重装（仅持 LCK-3 IPC）。
          const capabilityScope = intent.old.capabilityScope;
          const oldScopeHash = intent.old.oldScopeHash ?? capabilityScope?.scopeHash;
          if (!oldScopeHash) {
            const terminalError = new Error('old_scope_unresolvable');
            terminalError.code = 'old_scope_unresolvable';
            terminalError.terminal = true;
            throw terminalError;
          }
          auth = await this.#ipcOrThrow('settlementHold.installIntentBound', {
            v: 1,
            mode: intent.s0Stage === 'installed' ? 'step3' : 'ordinary_s0',
            capabilityScope,
            oldScopeHash,
            oldRequestId: intent.old.oldRequestId ?? intent.old.requestId,
            expectedRequestHash: this.#intentRequestHash(intent),
            reintentKey: intent.reintentKey,
            oldLineageRootId: intent.oldLineageRootId,
            oldSnapshotHash: reintent.oldSnapshotHashOf(intent.old.oldSnapshot),
            definitionDigest: reintent.definitionDigestOf(intent.old.oldSnapshot),
            attempt: intent.settlementHold?.attempt ?? 1,
            workerSession: session.sessionId,
            workerTokenHash: session.workerTokenHash,
            ownerToken: session.ownerToken,
            epoch: session.epoch,
            workerPid: session.pid,
            workerStartTime: session.processStartTime,
            fence: { ownerToken: session.ownerToken, epoch: session.epoch },
          });
        } else {
          throw error;
        }
      }
      // 持久化 adopt/installIntentBound 返回的最新 proof 绑定（attempt/holdToken/boundWorker）并重读。
      intent = await reintent.readReintentIntent(outboxRoot, lineageRoot);
      if (auth?.proof && intent?.settlementHold && intent.settlementHold.phase !== 'installing') {
        const currentHold = intent.settlementHold;
        const proof = auth.proof;
        if (currentHold.attempt !== proof.attempt
          || currentHold.holdToken !== proof.holdToken
          || currentHold.outcome !== proof.outcome
          || currentHold.evidenceHash !== proof.evidenceHash
          || (proof.outcome === 'committed' && currentHold.phase !== 'reintent-authority-committed')
          || currentHold.boundWorker.epoch !== proof.workerEpoch
          || currentHold.boundWorker.sessionId !== proof.workerSession
          || currentHold.boundWorker.pid !== proof.workerPid
          || Math.abs(currentHold.boundWorker.startTime - proof.workerStartTime) > 5000
          || currentHold.boundWorker.workerTokenHash !== proof.workerTokenHash) {
          await this.#withOutboxLocks(host, workerHost, session, lineageRoot, fence, 'intent_rebind', async () => {
            await this.#bindIntentHoldFromProofUnlocked(session, fence, intent, proof, host, modules, {
              verifyDefinition: true,
            });
          });
          intent = await reintent.readReintentIntent(outboxRoot, lineageRoot);
        }
      }
      if (auth?.proof && (auth.outcome === 'committed' || auth.proof.outcome === 'committed' || auth.authorityCommitted === true)) {
        return this.#finishIntentBoundCommitted(
          job, session, lease, intent, intent.settlementHold, auth,
          intent.old.leafStateBefore === 'dead' ? 'dead' : 'replaced',
          modules, host, workerHost, fence, now,
        );
      }
    }

    if (intent.status === 'old-retired' || intent.status === 'ab-committed' || intent.status === 'new-active') {
      // old-retired → S2；ab-committed → S3；new-active → S4
      if (intent.status === 'old-retired') {
        // 确保持久 final hold 与当前 authorization 对齐（若 adopt 更新 attempt）。
        const hold = intent.settlementHold;
        if (!hold || hold.phase === 'installing') {
          throw Object.assign(new Error('intent settlementHold invalid'), { code: 'reconcile_retry', retryable: true });
        }
        const data = reintent.reintentOpDataForIntent(intent, this.now());
        const commitResult = await this.#ipcOrThrow('capability.internalCommit', {
          requestKind: 'reintent',
          data,
          oldScopeHash: hold.scopeHash,
          oldRequestId: hold.oldRequestId,
          expectedRequestHash: this.#intentRequestHash(intent),
          holdToken: hold.holdToken,
          attempt: hold.attempt,
          reintentKey: intent.reintentKey,
          oldLineageRootId: intent.oldLineageRootId,
          workerSession: session.sessionId,
          workerTokenHash: session.workerTokenHash,
          ownerToken: session.ownerToken,
          epoch: session.epoch,
          workerPid: session.pid,
          workerStartTime: session.processStartTime,
          fence: { ownerToken: session.ownerToken, epoch: session.epoch },
        });
        if (commitResult?.status === 'conflict' && commitResult.code === 'reconcile_authority_committed') {
          const confirmed = await this.#confirmIntentProof(session, fence, hold, this.#intentRequestHash(intent));
          return this.#finishIntentBoundCommitted(
            job, session, lease, intent, hold, {
              ...confirmed,
              evidenceIds: commitResult.evidenceIds ?? confirmed.evidenceIds,
              evidenceHashes: commitResult.evidenceHashes ?? confirmed.evidenceHashes,
              proof: { ...confirmed.proof, evidenceHash: commitResult.evidenceHash ?? confirmed.proof.evidenceHash },
            },
            intent.old.leafStateBefore === 'dead' ? 'dead' : 'replaced',
            modules, host, workerHost, fence, now,
          );
        }
        const opId = commitResult.opId ?? data.opId;
        await this.#withOutboxLocks(host, workerHost, session, lineageRoot, fence, 's2_mark', async () => {
          await reintent.markReintentAbCommitted(host, lineageRoot, {
            opId,
            scopeHash: data.scopeHash,
            requestHash: data.requestHash,
          }, { now: this.now(), fence });
        });
        intent = await reintent.readReintentIntent(outboxRoot, lineageRoot);
      }
      if (intent.status === 'ab-committed') {
        // 旧 key SupersessionIndex 映射已随 internalCommit 持久化；幂等 release s2_supersedes（含 crash 后重试）。
        const abOpId = intent.ab?.opId;
        if (!abOpId) {
          throw Object.assign(new Error('ab_committed_op_missing'), { code: 'stale_settlement_hold', retryable: true });
        }
        await this.#releaseIntentBarrier(session, fence, intent, 's2_supersedes', { reintentOpId: abOpId });
        intent = await this.#ensureIntentNewCapabilityScope(session, fence, intent, host, workerHost, modules);
        await this.#withOutboxLocks(host, workerHost, session, lineageRoot, fence, 's3', async () => {
          await reintent.runReintentS3(host, lineageRoot, { now: this.now(), fence, expectedReintentKey: intent.reintentKey });
        });
        intent = await reintent.readReintentIntent(outboxRoot, lineageRoot);
      }
      if (intent.status === 'new-active') {
        const done = await this.#withOutboxLocks(host, workerHost, session, lineageRoot, fence, 's4', async () => (
          reintent.runReintentS4(host, lineageRoot, { now: this.now(), fence, expectedReintentKey: intent.reintentKey })
        ));
        await store.finishJob({
          jobId: job.jobId,
          ownerToken: session.ownerToken,
          fencingToken: lease.fencingToken,
          status: 'done',
          outcome: 'completed',
          result: {
            outcome: 'reintent',
            outboxId: oldId,
            newId: intent.new.id,
            opId: intent.ab?.opId ?? null,
            protectionUntil: done.protectionUntil ?? null,
          },
          now: this.now(),
        });
        return { status: 'done', itemId: oldId, newId: intent.new.id, opId: intent.ab?.opId };
      }
    }
    throw Object.assign(new Error(`unhandled intent status ${intent.status}`), { code: 'reconcile_retry', retryable: true });
  }

  #terminalArchiveMarkerPath() {
    return join(this.dataDir, 'outbox', 'reconcile', 'terminal-archive-full.json');
  }

  async #terminalArchiveFull() {
    return (await readJsonSafe(this.#terminalArchiveMarkerPath(), null)) !== null;
  }

  async #markIntentConflictTerminal(session, lineageRoot, code, now) {
    if (!lineageRoot) return null;
    const modules = await loadOutboxModules();
    const { workerHost, reintent } = modules;
    const host = workerHost.createOutboxWorkerHost({ dataDir: this.dataDir, now: this.now });
    const fence = this.#fenceFor(session);
    return this.#withOutboxLocks(host, workerHost, session, lineageRoot, fence, 'intent_terminal_mark', async () => {
      const intent = await reintent.readReintentIntent(host.root, lineageRoot);
      if (!intent) return null;
      if (intent.status === 'conflict_terminal') return intent;
      if (isRecoverableIntentStatus(intent.status)) {
        // P0-1：old-retired/ab-committed 等可恢复 S2/S3 证据绝不能归档摘要并删除 raw intent。
        return intent;
      }
      return reintent.updateReintentIntent(host, lineageRoot, (current) => ({
        ...current,
        status: 'conflict_terminal',
        lastError: { code, at: now, retryable: false },
        updatedAt: now,
      }), { now, fence });
    }).catch(() => null);
  }

  async #archiveIntentTerminal(session, intent, code, now) {
    const modules = await loadOutboxModules();
    const { workerHost, reintent } = modules;
    const host = workerHost.createOutboxWorkerHost({ dataDir: this.dataDir, now: this.now });
    const fence = this.#fenceFor(session);
    let summary = await this.#readTerminalSummaryFile(modules, host.root, intent);
    if (!summary) {
      const archived = await this.#withOutboxLocks(host, workerHost, session, intent.oldLineageRootId, fence, 'terminal_archive', async () => (
        reintent.archiveReintentTerminalSummary(host, intent, {
          reason: code,
          opId: intent.ab?.opId,
          terminalAt: intent.updatedAt ?? now,
        }, { now, fence })
      ));
      if (!archived.ok) return { ok: false, code: 'terminal_archive_full' };
      summary = archived.summary;
    }
    // P1-6：terminal 完成必须显式 release(terminal) + 清理旧 pending+reintentIntent 残留，再删 raw。
    await this.#releaseIntentBarrier(session, fence, intent, 'terminal', {
      terminalDigest: sha256Hex(canonicalJson(summary)),
    });
    await this.#finalizeTerminalOldLeaf(session, fence, intent, now);
    await this.#withOutboxLocks(host, workerHost, session, intent.oldLineageRootId, fence, 'terminal_raw_delete', async () => {
      await reintent.deleteReintentRawIntent(host, intent, { now, fence });
    });
    return { ok: true, summary };
  }

  async retryTerminalArchives(session) {
    const modules = await loadOutboxModules();
    const { workerHost, reintent } = modules;
    const host = workerHost.createOutboxWorkerHost({ dataDir: this.dataDir, now: this.now });
    const store = await this.ensureJobStore();
    const now = this.now();
    const intents = await reintent.listReintentIntents(host.root);
    let archived = 0;
    let full = false;
    for (const intent of intents) {
      if (intent.status !== 'conflict_terminal') continue;
      const conflictId = `cf_${sha256Hex(`terminal:${intent.reintentKey}`).slice(0, 32)}`;
      await store.writeConflict({
        conflictId,
        keyHash: intent.old?.oldScopeHash
          ?? (intent.settlementHold && intent.settlementHold.phase !== 'installing'
            ? intent.settlementHold.scopeHash
            : sha256Hex(intent.oldLineageRootId)),
        sideIds: [intent.old.leafId],
        state: 'conflict_terminal',
        reason: intent.lastError?.code ?? 'reconcile_conflict',
        jobId: null,
        now,
      });
      const result = await this.#archiveIntentTerminal(session, intent, intent.lastError?.code ?? 'reconcile_conflict', now)
        .catch((error) => ({ ok: false, code: error?.code === 'terminal_archive_full' ? 'terminal_archive_full' : (error?.code ?? 'terminal_archive_failed') }));
      if (result.ok) archived += 1;
      else if (result.code === 'terminal_archive_full') full = true;
    }
    if (await this.#terminalArchiveFull()) {
      const fence = this.#fenceFor(session);
      const owner = `terminal_cleanup_${session.ownerToken}_${randomBytes(4).toString('hex')}`;
      await workerHost.withOutboxMutationLock(host, owner, now, async () => {
        await fence.assert();
        await reintent.cleanupTerminalArchive(host, now, { now, fence }).catch(() => undefined);
      }).catch(() => undefined);
      full = await this.#terminalArchiveFull();
    }
    return { archived, full };
  }

  async runJobWithRetry(job, session, attemptContext = null) {
    const store = await this.ensureJobStore();
    const now = this.now();
    const leaseResult = await store.leaseJob({
      jobId: job.jobId,
      owner: 'coordinator',
      ownerToken: session.ownerToken,
      pid: session.pid,
      processStartTime: session.processStartTime,
      now,
    });
    if (!leaseResult.ok) return { skipped: leaseResult.reason };
    const lease = leaseResult;
    const leasedJob = leaseResult.job;
    let leaseLost = false;
    const leaseHeartbeat = setInterval(() => {
      store.renewJobLease({
        jobId: leasedJob.jobId,
        ownerToken: session.ownerToken,
        fencingToken: lease.fencingToken,
        now: this.now(),
      }).then((renewed) => {
        if (!renewed?.ok) leaseLost = true;
      }).catch(() => { leaseLost = true; });
    }, Math.max(100, Math.min(10_000, Math.floor(
      (((lease.job?.lease?.leaseUntil ?? now + 30_000) - this.now()) / 3),
    ))));
    leaseHeartbeat.unref?.();
    try {
      const result = await this.processJob(
        leasedJob,
        session,
        lease,
        { isLeaseLost: () => leaseLost },
        attemptContext,
      );
      return result;
    } catch (error) {
      const code = errorCode(error);
      const retryable = error.retryable === true || errorRetryable(error);
      if (leasedJob.kind === 'fact_conflict') {
        if (code === 'stale_generation' || leaseLost || code === 'maintenance_fence_failed'
          || code === 'maintenance_fence_required' || code === 'ipc_unauthorized'
          || code === 'worker_fence_failed') {
          return { status: 'skipped', code };
        }
        if (code === 'barrier_corrupt' || code === 'planner_paused') {
          try {
            await store.rescheduleJob({
              jobId: leasedJob.jobId,
              ownerToken: session.ownerToken,
              fencingToken: lease.fencingToken,
              code,
              retryable: true,
              notBefore: now + Math.min(300_000, 2000 * (2 ** Math.max(0, leasedJob.attempts - 1))),
              barrierRepairRequired: true,
              now,
            });
            return { status: 'retry', code, barrierRepairRequired: true };
          } catch {
            return { status: 'skipped', code };
          }
        }
        const nonRetryableCode = ['evidence_hash_missing', 'conflict_evidence_corrupt',
          'unsupported_version', 'legacy_conflict_identity_invalid'].includes(code);
        const attemptsExhausted = leasedJob.attempts >= leasedJob.maxAttempts
          || (typeof leasedJob.expiresAt === 'number' && leasedJob.expiresAt <= now);
        if (retryable && !nonRetryableCode && !attemptsExhausted && error?.terminal !== true) {
          try {
            await store.rescheduleJob({
              jobId: leasedJob.jobId,
              ownerToken: session.ownerToken,
              fencingToken: lease.fencingToken,
              code,
              retryable: true,
              notBefore: now + Math.min(300_000, 2000 * (2 ** Math.max(0, leasedJob.attempts - 1))),
              plannerAuditFailed: true,
              now,
            });
            return { status: 'retry', code };
          } catch {
            return { status: 'skipped', code };
          }
        }
        // Terminal catch split: no legacy marker/outbox/intent writes for fact_conflict.
        // Only private provenance attached by this attempt's finishJob failure path is trusted,
        // with exact jobId/evidenceHash/conflictId/attempts/attemptKeyHash match; public optional
        // error fields (factAppliedMarkerState/factJobId) are never sufficient.
        const provenance = error?.[FACT_TERMINAL_PROVENANCE];
        const expectedAttemptKey = attemptKeyHashFor(leasedJob);
        const expectedProvenanceAction = provenance?.markerState === 'terminal'
          ? 'mark_conflict_terminal'
          : (provenance?.markerState === 'pending' ? 'mark_conflict_pending' : null);
        const expectedProvenanceDecision = expectedProvenanceAction === null ? null
          : expectedResolverDecisionHash({
            action: expectedProvenanceAction,
            markerState: provenance.markerState,
            conflictId: leasedJob.conflictId ?? null,
            version: 1,
          }, leasedJob, leasedJob.evidenceHash);
        const provenanceValid = Boolean(provenance && typeof provenance === 'object'
          && provenance.jobId === leasedJob.jobId
          && provenance.evidenceHash === (leasedJob.evidenceHash ?? null)
          && provenance.conflictId === (leasedJob.conflictId ?? null)
          && provenance.attempts === leasedJob.attempts
          && provenance.attemptKeyHash === expectedAttemptKey
          && (provenance.markerState === 'terminal' || provenance.markerState === 'pending')
          && typeof provenance.decisionHash === 'string'
          && /^[0-9a-f]{64}$/.test(provenance.decisionHash)
          && typeof expectedProvenanceDecision === 'string'
          && provenance.decisionHash === expectedProvenanceDecision);
        let markerState = provenanceValid ? provenance.markerState : 'none';
        try {
          if (markerState === 'terminal') {
            await store.finishJob({
              jobId: leasedJob.jobId,
              ownerToken: session.ownerToken,
              fencingToken: lease.fencingToken,
              status: 'conflict_terminal',
              outcome: 'conflict_terminal',
              conflictTerminal: true,
              result: { outcome: 'conflict_terminal', outboxId: null, reason: code },
              reopenCondition: leasedJob.reopenCondition ?? 'evidence_changed',
              plannerAuditFailed: true,
              now,
            });
            return { status: 'conflict_terminal', code };
          }
          await store.finishJob({
            jobId: leasedJob.jobId,
            ownerToken: session.ownerToken,
            fencingToken: lease.fencingToken,
            status: 'cancelled',
            outcome: 'cancelled',
            result: {
              outcome: 'cancelled',
              reason: markerState === 'pending' ? 'pending_marker_reconcile_required' : 'job_terminal_error',
              code,
              currentEvidenceHash: leasedJob.evidenceHash ?? null,
            },
            reopenCondition: null,
            plannerAuditFailed: true,
            now,
          });
          return { status: 'cancelled', code };
        } catch {
          return { status: 'skipped', code };
        }
      }
      let rawIntentStatus = null;
      try {
        const outboxRoot = join(this.dataDir, 'outbox');
        const intentDir = join(outboxRoot, 'reintent');
        for (const entry of await readdir(intentDir, { withFileTypes: true }).catch(() => [])) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
          const candidate = await readJsonSafe(join(intentDir, entry.name), null);
          if (candidate?.oldLineageRootId === leasedJob.lineageRootId) {
            rawIntentStatus = candidate.status ?? null;
            break;
          }
        }
      } catch { /* ignore */ }
      const recoverableIntent = isRecoverableIntentStatus(rawIntentStatus);
      const neverTerminal = recoverableIntent
        || code === 'barrier_corrupt' || code === 'proof_consumption_corrupt'
        || code === 'terminal_archive_full'
        || code === 'maintenance_fence_failed' || code === 'idempotency_authority_unavailable'
        || code === 'maintenance_guard_busy';
      const terminal = !neverTerminal && (error.terminal === true || !retryable || leasedJob.attempts >= leasedJob.maxAttempts);
      if (terminal) {
        const conflictId = `cf_${sha256Hex(`${leasedJob.jobId}:${code}`).slice(0, 32)}`;
        try {
          const found = await this.findJobItem(leasedJob);
          await store.writeConflict({
            conflictId,
            keyHash: leasedJob.scopeHash ?? sha256Hex(leasedJob.lineageRootId ?? leasedJob.jobId),
            sideIds: found ? [found.item.id] : [],
            state: 'conflict_terminal',
            reason: code,
            jobId: leasedJob.jobId,
            now,
          });
        } catch {
          // conflict marker 写失败不掩盖 job 终态
        }
        await store.finishJob({
          jobId: leasedJob.jobId,
          ownerToken: session.ownerToken,
          fencingToken: lease.fencingToken,
          status: 'conflict_terminal',
          outcome: 'conflict_terminal',
          conflictTerminal: true,
          result: { outcome: 'conflict_terminal', outboxId: leasedJob.lineageRootId ?? null, reason: code },
          reopenCondition: code === 'old_scope_unresolvable' ? 'evidence_changed' : null,
          now,
        }).catch(() => undefined);
        try {
          const intent = await this.#markIntentConflictTerminal(session, leasedJob.lineageRootId, code, now);
          if (intent && intent.status === 'conflict_terminal') {
            const archived = await this.#archiveIntentTerminal(session, intent, code, now);
            if (!archived.ok) {
              // terminal_archive_full：保留 raw conflict_terminal / marker / job done + blocked；下一 tick 重试归档。
            }
          }
        } catch {
          // 终态归档失败不破坏 job 终态；下一 tick retryTerminalArchives 继续。
        }
        return { status: 'conflict_terminal', code };
      }
      const backoffMs = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * (2 ** Math.max(0, leasedJob.attempts - 1)));
      const barrierRepairRequired = code === 'barrier_corrupt' || code === 'proof_consumption_corrupt';
      await store.rescheduleJob({
        jobId: leasedJob.jobId,
        ownerToken: session.ownerToken,
        fencingToken: lease.fencingToken,
        code,
        retryable: true,
        notBefore: now + backoffMs,
        barrierRepairRequired,
        now,
      }).catch(() => undefined);
      return {
        status: 'retry',
        code,
        notBefore: now + backoffMs,
        ...(barrierRepairRequired ? { barrierRepairRequired: true } : {}),
      };
    } finally {
      clearInterval(leaseHeartbeat);
    }
  }

  async repairBarrierOnce(session) {
    const basePayload = {
      v: 1,
      workerPid: session.pid,
      workerStartTime: session.processStartTime,
      workerSession: session.sessionId,
      workerTokenHash: session.workerTokenHash,
      ownerToken: session.ownerToken,
      epoch: session.epoch,
      fence: { ownerToken: session.ownerToken, epoch: session.epoch },
    };
    // P1-1：先让当前 worker 在 fenced 上下文恢复 pending journal / 可 reconcile DB-file 差异；
    // 只有不可恢复（db 不可用/结构性 corrupt）才继续走证据扫描 + rebuild，避免销毁可恢复 journal。
    try {
      const recovered = await this.#ipcOrThrow('settlementHold.recoverBarrier', basePayload, false);
      if (recovered?.healthy === true) {
        return {
          recovered: recovered.recovered === true,
          alreadyHealthy: true,
          rebuilt: false,
          ...(recovered.pending ? { pending: recovered.pending } : {}),
        };
      }
    } catch (error) {
      if (error?.code !== 'barrier_corrupt') throw error;
    }
    let lastResult = null;
    for await (const page of streamRepairScan(this.dataDir, {
      now: this.now(),
      pageSize: this.repairPageSize,
    })) {
      const payload = {
        ...basePayload,
        scanId: page.scanId,
        pageIndex: page.pageIndex,
        pageCount: page.pageCount,
        prevPageDigest: page.prevPageDigest,
        items: page.items,
        pageDigest: page.pageDigest,
        isFinalPage: page.isFinalPage,
        ...(page.isFinalPage ? { scanProof: page.scanProof } : {}),
      };
      const result = await this.#ipcOrThrow('settlementHold.rebuildBarrier', payload, false);
      lastResult = result;
      if (!page.isFinalPage && !result?.acceptedPage) {
        throw Object.assign(new Error('barrier rebuild page rejected'), { code: 'barrier_repair_evidence_invalid', retryable: false });
      }
    }
    if (!lastResult?.rebuilt && !lastResult?.alreadyHealthy) {
      throw Object.assign(new Error('barrier_rebuild_failed'), { code: 'barrier_corrupt', retryable: true });
    }
    return lastResult;
  }

  #verifyRecoveryManifest(session, plan, manifest) {
    if (!manifest || manifest.v !== 1 || manifest.cleanupId !== plan.cleanupId
      || manifest.barrierDbId !== plan.barrierDbId
      || !Array.isArray(manifest.files)
      || typeof manifest.issuedAt !== 'number' || typeof manifest.expiresAt !== 'number'
      || manifest.expiresAt <= manifest.issuedAt || manifest.expiresAt - manifest.issuedAt > 60_000
      || this.now() > manifest.expiresAt + 60_000 || !this.proofKey) return false;
    const { manifestMac, ...body } = manifest;
    const expected = createHmac('sha256', this.proofKey).update(canonicalJson(body), 'utf8').digest('hex');
    return expected === manifestMac;
  }

  #verifyPlanMac(plan) {
    if (!this.proofKey) return false;
    const fields = {
      v: 1,
      cleanupId: plan.cleanupId,
      planKind: plan.planKind,
      barrierDbId: plan.barrierDbId,
      barrierGeneration: plan.barrierGeneration,
      repairGeneration: plan.repairGeneration,
      manifestHash: plan.manifest.manifestHash,
      leaseUntil: plan.leaseUntil,
    };
    const expected = createHmac('sha256', this.proofKey).update(canonicalJson(fields), 'utf8').digest('hex');
    return expected === plan.manifestMac;
  }

  async #verifyBarrierGenerationMirror(plan) {
    const mirror = await readJsonSafe(
      join(this.dataDir, 'reconcile', 'capability-barriers.generation.json'), null);
    if (!mirror) return false;
    return mirror.barrierDbId === plan.barrierDbId
      && mirror.barrierGeneration === plan.barrierGeneration
      && mirror.repairGeneration === plan.repairGeneration;
  }

  #resolveReconcileRel(rel) {
    if (typeof rel !== 'string' || rel.includes('..') || rel.startsWith('/') || rel.includes('\\')) {
      throw Object.assign(new Error('invalid relative path'), { code: 'proof_cleanup_manifest_invalid' });
    }
    return join(this.dataDir, 'reconcile', ...rel.split('/'));
  }

  async #restoreQuarantineFiles(session, manifest, cleanupId) {
    const fence = this.#fenceFor(session);
    const modules = await loadOutboxModules();
    const { workerHost } = modules;
    const host = workerHost.createOutboxWorkerHost({ dataDir: this.dataDir, now: this.now });
    const owner = `proof_restore_${session.ownerToken}_${randomBytes(4).toString('hex')}`;
    const now = this.now();
    await workerHost.withOutboxMutationLock(host, owner, now, async () => {
      await fence.assert();
      for (const file of manifest.files ?? []) {
        await fence.assert();
        const rel = `proof-consumption/history/${file.fileName}`;
        if (sha256Hex(rel) !== file.originalPathHash) continue;
        const qrel = `proof-consumption/.quarantine/${cleanupId}/${file.fileName}`;
        if (sha256Hex(qrel) !== file.quarantinePathHash) continue;
        const src = this.#resolveReconcileRel(qrel);
        const dst = this.#resolveReconcileRel(rel);
        const bytes = await (await import('node:fs/promises')).readFile(src).catch(() => null);
        if (!bytes) continue;
        if (sha256Hex(bytes) !== file.fileHash) continue;
        const { writePrivateTextDurable } = await import('./reconcile-safe-lock.mjs');
        const existing = await (await import('node:fs/promises')).readFile(dst).catch(() => null);
        if (existing && sha256Hex(existing) !== file.fileHash) continue;
        if (!existing) {
          await fence.assert();
          await writePrivateTextDurable(dst, bytes.toString('utf8'));
        }
        await fence.assert();
        await (await import('node:fs/promises')).rm(src, { force: true }).catch(() => undefined);
      }
    });
  }

  async runProofCleanup(session) {
    const fence = { ownerToken: session.ownerToken, epoch: session.epoch };
    const planResp = await this.#ipcOrThrow('proofConsumption.planCleanup', {
      v: 1,
      workerPid: session.pid,
      workerStartTime: session.processStartTime,
      workerSession: session.sessionId,
      workerTokenHash: session.workerTokenHash,
      ownerToken: session.ownerToken,
      epoch: session.epoch,
      fence,
    });
    if (!planResp?.plan) return { skipped: true };
    const plan = planResp.plan;
    if (!this.#verifyPlanMac(plan) || !(await this.#verifyBarrierGenerationMirror(plan))) {
      const abortResp = await this.#ipcOrThrow('proofConsumption.abortCleanup', {
        v: 1, cleanupId: plan.cleanupId, reason: 'manifest_invalid', fence,
      }).catch(() => null);
      if (abortResp?.recoveryManifest) await this.#restoreQuarantineFiles(session, abortResp.recoveryManifest, plan.cleanupId);
      throw Object.assign(new Error('proof cleanup manifest/generation invalid'), { code: 'proof_cleanup_manifest_invalid', retryable: true });
    }
    const modules = await loadOutboxModules();
    const { workerHost } = modules;
    const host = workerHost.createOutboxWorkerHost({ dataDir: this.dataDir, now: this.now });
    const owner = `proof_cleanup_${session.ownerToken}_${randomBytes(4).toString('hex')}`;
    const moved = [];
    try {
      await workerHost.withOutboxMutationLock(host, owner, this.now(), async () => {
        await this.#fenceFor(session).assert();
        for (const c of plan.manifest.candidates) {
          await this.#fenceFor(session).assert();
          const rel = `proof-consumption/history/${c.fileName}`;
          if (sha256Hex(rel) !== c.pathHash) throw Object.assign(new Error('candidate pathHash mismatch'), { code: 'proof_repair_evidence_invalid' });
          const src = this.#resolveReconcileRel(rel);
          const bytes = await (await import('node:fs/promises')).readFile(src).catch(() => null);
          if (!bytes) throw Object.assign(new Error('candidate missing'), { code: 'proof_cleanup_plan_expired' });
          if (sha256Hex(bytes) !== c.fileHash || bytes.length !== c.fileSize) {
            throw Object.assign(new Error('candidate hash mismatch'), { code: 'proof_repair_evidence_invalid' });
          }
          const qDir = this.#resolveReconcileRel(`proof-consumption/.quarantine/${plan.cleanupId}`);
          await this.#fenceFor(session).assert();
          await (await import('node:fs/promises')).mkdir(qDir, { recursive: true, mode: 0o700 });
          const dst = join(qDir, c.fileName);
          const { writePrivateTextDurable } = await import('./reconcile-safe-lock.mjs');
          await this.#fenceFor(session).assert();
          await writePrivateTextDurable(dst, bytes.toString('utf8'));
          await this.#fenceFor(session).assert();
          await (await import('node:fs/promises')).rm(src, { force: true });
          moved.push({ src, dst });
        }
      });
      const finalizeResp = await this.#ipcOrThrow('proofConsumption.finalizeCleanup', {
        v: 1,
        cleanupId: plan.cleanupId,
        manifestMac: plan.manifestMac,
        fence,
      });
      return { cleanupId: plan.cleanupId, ...finalizeResp };
    } catch (error) {
      const abortResp = await this.#ipcOrThrow('proofConsumption.abortCleanup', {
        v: 1, cleanupId: plan.cleanupId, reason: error?.code ?? 'cleanup_failed', fence,
      }).catch(() => null);
      if (abortResp?.alreadyFinalized || abortResp?.state === 'finalized') {
        return { cleanupId: plan.cleanupId, finalized: true, alreadyFinalized: true };
      }
      if (abortResp?.recoveryManifest
        && (abortResp.state === 'aborted' || abortResp.state === 'expired')
        && this.#verifyRecoveryManifest(session, plan, abortResp.recoveryManifest)) {
        await this.#restoreQuarantineFiles(session, abortResp.recoveryManifest, plan.cleanupId);
      }
      throw error;
    }
  }

  async runProofCompaction(session) {
    const fence = { ownerToken: session.ownerToken, epoch: session.epoch };
    const planResp = await this.#ipcOrThrow('proofConsumption.planCompaction', {
      v: 1,
      workerPid: session.pid,
      workerStartTime: session.processStartTime,
      workerSession: session.sessionId,
      workerTokenHash: session.workerTokenHash,
      ownerToken: session.ownerToken,
      epoch: session.epoch,
      fence,
    });
    if (!planResp?.plan) return { skipped: true };
    const plan = planResp.plan;
    if (!this.#verifyPlanMac(plan) || !(await this.#verifyBarrierGenerationMirror(plan))) {
      const abortResp = await this.#ipcOrThrow('proofConsumption.abortCleanup', {
        v: 1, cleanupId: plan.cleanupId, reason: 'manifest_invalid', fence,
      }).catch(() => null);
      if (abortResp?.recoveryManifest) await this.#restoreQuarantineFiles(session, abortResp.recoveryManifest, plan.cleanupId);
      throw Object.assign(new Error('proof compaction manifest/generation invalid'), { code: 'proof_cleanup_manifest_invalid', retryable: true });
    }
    const modules = await loadOutboxModules();
    const { workerHost } = modules;
    const host = workerHost.createOutboxWorkerHost({ dataDir: this.dataDir, now: this.now });
    const owner = `proof_compact_${session.ownerToken}_${randomBytes(4).toString('hex')}`;
    const createdChunks = [];
    try {
      await workerHost.withOutboxMutationLock(host, owner, this.now(), async () => {
        await this.#fenceFor(session).assert();
        const candidatesByKey = new Map(plan.manifest.candidates.map((c) => [c.keyHash, c]));
        const chunkDir = join(this.dataDir, 'reconcile', 'proof-compacted');
        const existingChunkCounts = new Map();
        for (const entry of await (await import('node:fs/promises')).readdir(chunkDir, { withFileTypes: true }).catch(() => [])) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
          const match = /^([0-9a-f]{64})-\d{8}\.json$/.exec(entry.name);
          if (match) existingChunkCounts.set(match[1], (existingChunkCounts.get(match[1]) ?? 0) + 1);
        }
        const plannedChunkCounts = new Map();
        for (const target of plan.chunkTargets ?? []) {
          plannedChunkCounts.set(target.hostHash, (plannedChunkCounts.get(target.hostHash) ?? 0) + 1);
        }
        for (const target of plan.chunkTargets ?? []) {
          await this.#fenceFor(session).assert();
          const chunkCount = (existingChunkCounts.get(target.hostHash) ?? 0) + (plannedChunkCounts.get(target.hostHash) ?? 0);
          const entries = [];
          for (const keyHash of target.sourceKeyHashes) {
            const c = candidatesByKey.get(keyHash);
            if (!c) throw Object.assign(new Error('compaction source missing in manifest'), { code: 'proof_compaction_invalid' });
            const rel = `proof-consumption/history/${c.fileName}`;
            if (sha256Hex(rel) !== c.pathHash) throw Object.assign(new Error('compaction pathHash mismatch'), { code: 'proof_repair_evidence_invalid' });
            const src = this.#resolveReconcileRel(rel);
            const bytes = await (await import('node:fs/promises')).readFile(src).catch(() => null);
            if (!bytes) throw Object.assign(new Error('compaction source missing'), { code: 'proof_compaction_invalid' });
            if (sha256Hex(bytes) !== c.fileHash || bytes.length !== c.fileSize) {
              throw Object.assign(new Error('compaction source hash mismatch'), { code: 'proof_repair_evidence_invalid' });
            }
            const rec = JSON.parse(bytes.toString('utf8'));
            entries.push({
              nonceDigest: rec.nonceDigest,
              attempt: rec.attempt,
              outcome: rec.outcome,
              evidenceHash: rec.evidenceHash,
              auditDigest: rec.auditDigest,
              consumedAt: rec.consumedAt,
            });
          }
          const { sealCompactedChunk, validateCompactedChunk } = await import('./reconcile-proof-protocol.mjs');
          const record = sealCompactedChunk({
            version: 1,
            kind: 'proof_compacted',
            chunkSeq: target.chunkSeq,
            chunkCount,
            hostHash: target.hostHash,
            scopeHash: target.scopeHash,
            holdToken: target.holdToken,
            cleanupId: plan.cleanupId,
            cleanupManifestHash: plan.manifest.manifestHash,
            tier: 'history',
            entries,
          });
          validateCompactedChunk(record, `${target.hostHash}-${String(target.chunkSeq).padStart(8, '0')}.json`);
          await this.#fenceFor(session).assert();
          await (await import('node:fs/promises')).mkdir(chunkDir, { recursive: true, mode: 0o700 });
          const chunkPath = join(chunkDir, `${target.hostHash}-${String(target.chunkSeq).padStart(8, '0')}.json`);
          const { writeJsonDurable } = await import('./reconcile-safe-lock.mjs');
          try {
            const existing = await (await import('node:fs/promises')).readFile(chunkPath, 'utf8');
            const existingRec = JSON.parse(existing);
            if (sha256Hex(canonicalJson(existingRec)) !== sha256Hex(canonicalJson(record))) {
              throw Object.assign(new Error('compacted chunk 冲突'), { code: 'proof_compaction_invalid' });
            }
          } catch (error) {
            if (error?.code === 'ENOENT') {
              await this.#fenceFor(session).assert();
              await writeJsonDurable(chunkPath, record);
              createdChunks.push(chunkPath);
            } else if (error?.code !== 'proof_compaction_invalid') {
              throw error;
            } else {
              throw error;
            }
          }
          // Move source files to quarantine.
          const qDir = this.#resolveReconcileRel(`proof-consumption/.quarantine/${plan.cleanupId}`);
          await this.#fenceFor(session).assert();
          await (await import('node:fs/promises')).mkdir(qDir, { recursive: true, mode: 0o700 });
          for (const keyHash of target.sourceKeyHashes) {
            await this.#fenceFor(session).assert();
            const c = candidatesByKey.get(keyHash);
            const rel = `proof-consumption/history/${c.fileName}`;
            const src = this.#resolveReconcileRel(rel);
            const bytes = await (await import('node:fs/promises')).readFile(src);
            const dst = join(qDir, c.fileName);
            const { writePrivateTextDurable } = await import('./reconcile-safe-lock.mjs');
            await this.#fenceFor(session).assert();
            await writePrivateTextDurable(dst, bytes.toString('utf8'));
            await this.#fenceFor(session).assert();
            await (await import('node:fs/promises')).rm(src, { force: true });
          }
        }
      });
      const finalizeResp = await this.#ipcOrThrow('proofConsumption.finalizeCompaction', {
        v: 1,
        cleanupId: plan.cleanupId,
        manifestMac: plan.manifestMac,
        fence,
      });
      return { cleanupId: plan.cleanupId, ...finalizeResp };
    } catch (error) {
      // P1/P1-P：finalize 响应丢失/abort 不可用时结果未知，必须保留 canonical chunk/proof；
      // 仅当显式确认 finalized（保留）或显式确认 aborted/expired + 验证 manifest（非 canonical 恢复）才处理文件。
      const abortResp = await this.#ipcOrThrow('proofConsumption.abortCleanup', {
        v: 1, cleanupId: plan.cleanupId, reason: error?.code ?? 'compaction_failed', fence,
      }).catch(() => null);
      if (abortResp?.alreadyFinalized || abortResp?.state === 'finalized') {
        return { cleanupId: plan.cleanupId, finalized: true, alreadyFinalized: true };
      }
      if (!abortResp || (abortResp.state !== 'aborted' && abortResp.state !== 'expired')) {
        // 未知结果：保留 createdChunks（可能已是唯一 canonical proof）以及 source/quarantine。
        throw error;
      }
      if (!this.#verifyRecoveryManifest(session, plan, abortResp.recoveryManifest)) {
        throw Object.assign(new Error('recovery manifest invalid'), { code: 'proof_repair_evidence_invalid', retryable: true });
      }
      await this.#restoreQuarantineFiles(session, abortResp.recoveryManifest, plan.cleanupId);
      for (const path of createdChunks) await (await import('node:fs/promises')).rm(path, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async #scanAmbiguousOutboxPhase({ store, now, deadlineAt, allowNewJobs, cursor }) {
    const order = ['active', 'dead'];
    const outboxRoot = join(this.dataDir, 'outbox');
    const dirFor = (dir) => (dir === 'dead' ? join(outboxRoot, 'dead') : outboxRoot);
    let startIndex = 0;
    let afterEntry = null;
    if (cursor && ['active', 'dead'].includes(cursor.dir)) {
      startIndex = order.indexOf(cursor.dir);
      afterEntry = typeof cursor.afterEntry === 'string' ? cursor.afterEntry : null;
    }
    let created = 0;
    for (let idx = startIndex; idx < order.length; idx += 1) {
      const dirName = order[idx];
      const dir = dirFor(dirName);
      const entries = (await readdir(dir, { withFileTypes: true }).catch(() => []))
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json') && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .sort();
      for (const name of entries) {
        if (afterEntry !== null && name <= afterEntry) continue;
        if (now() > deadlineAt) {
          return { created, paused: true, cursor: { dir: dirName, afterEntry } };
        }
        const item = await readJsonSafe(join(dir, name), null);
        if (!item || item.version !== 1 || typeof item.id !== 'string') {
          afterEntry = name;
          continue;
        }
        if (item.meta?.lineageNormalizationError) { afterEntry = name; continue; }
        if (dirName === 'dead' && item.error === 'reconcile_conflict_ambiguous') { afterEntry = name; continue; }
        const ambiguous = item.ambiguousUnresolved?.possibleCommit === true
          || item.lastFailure?.possibleCommit === true;
        const held = item.reconcileHold?.version === 1;
        let intentBound = item.reintentIntent?.version === 1 || item.reintentPrepared !== undefined;
        let reintentTerminalCompleted = false;
        if (intentBound) {
          const markerKey = typeof item.reintentIntent?.reintentKey === 'string'
            ? item.reintentIntent.reintentKey
            : (typeof item.reintentPrepared?.reintentKey === 'string' ? item.reintentPrepared.reintentKey : null);
          if (markerKey) {
            const done = await readJsonSafe(join(outboxRoot, 'reconcile', 'done', `reintent-${markerKey}.json`), null);
            if (done && (done.outcome === 'completed' || done.outcome === 'authority_committed')) {
              intentBound = false;
              reintentTerminalCompleted = true;
            }
          }
        }
        const retryableDead = dirName === 'dead' && typeof item.error === 'string'
          && ['generation_exhausted', 'rebuild_generation_exhausted', 'replay_unavailable',
            'state_unknown', 'idempotency_unknown'].includes(item.error);
        const needsJob = !reintentTerminalCompleted && (ambiguous || held || intentBound || retryableDead);
        if (!needsJob) { afterEntry = name; continue; }
        if (allowNewJobs !== true) {
          return { created, paused: true, backpressure: true, cursor: { dir: dirName, afterEntry } };
        }
        const scopeHash = typeof item.meta?.capabilityScope?.scopeHash === 'string'
          ? item.meta.capabilityScope.scopeHash : null;
        const jobKind = ambiguous ? 'ambiguous'
          : retryableDead
            ? (item.error === 'generation_exhausted' || item.error === 'rebuild_generation_exhausted'
              ? 'generation_exhausted'
              : item.error === 'replay_unavailable' ? 'replay_unavailable' : 'idempotency_unknown')
            : 'idempotency_unknown';
        const evidenceHash = sha256Hex(canonicalJson({
          v: 1,
          kind: jobKind === 'ambiguous' ? 'ambiguous' : (intentBound ? 'intent_bound' : jobKind),
          scopeHash,
          itemId: item.id,
          lineageRootId: item.lineageRootId ?? item.id,
          reintentKey: item.reintentIntent?.reintentKey ?? null,
        }));
        try {
          await store.createOrGetJob({
            kind: jobKind,
            scopeHash,
            lineageRootId: item.lineageRootId ?? item.id,
            evidenceHash,
          });
          created += 1;
        } catch (error) {
          if (error?.code === 'reconcile_jobs_full') {
            return { created, paused: true, full: true, cursor: { dir: dirName, afterEntry } };
          }
          throw error;
        }
        afterEntry = name;
      }
      afterEntry = null;
    }
    return { created, paused: false, cursor: null };
  }

  async runTick(session, options = {}) {
    const store = await this.ensureJobStore();
    const tickStart = this.now();
    const reconcilePhase = options.reconcile !== false;
    const legacyNoStop = typeof this.requestSidecarStop !== 'function';
    const tickPlannerDeadlineAt = tickStart + RECONCILE_TICK_PLANNER_CAP_MS;
    const tickWorkDeadlineAt = tickStart + RECONCILE_TICK_WORK_BUDGET_MS;
    const tickErrors = [];
    const warnings = [];
    let processed = [];
    let scannedJobs = 0;
    let terminalArchiveRetry = null;
    let factConflicts = null;
    let phaseQOutcome = null;
    let archiveBackpressure = false;
    let jobCleanup = null;
    let phaseSOutbox = null;
    let phaseSClassifier = null;
    this.tickSidecarStopped = false;

    // Phase Q (terminal archive retry + capacity-full cleanup/backoff/backpressure).
    if (reconcilePhase) {
      let phaseQ = await this.#phaseQState(tickStart);
      archiveBackpressure = phaseQ.archiveBackpressure;
      phaseQOutcome = {
        trigger: phaseQ.trigger,
        markerPresent: phaseQ.markerPresent,
        capacityFull: phaseQ.capacityFull,
        archiveBackpressure: phaseQ.archiveBackpressure,
      };
      let skipAfterPhaseQ = false;
      if (phaseQ.trigger) {
        if (!legacyNoStop && tickStart < phaseQ.state.nextAttemptAt) {
          warnings.push('terminal_archive_full_backoff');
          phaseQOutcome.backoff = true;
        } else if (!legacyNoStop) {
          let stopOk = true;
          try {
            await this.requestSidecarStop({ session, timeoutMs: 5000 });
          } catch {
            stopOk = false;
            tickErrors.push({ area: 'sidecar_stop', code: 'sidecar_stop_failed' });
          }
          if (!stopOk) {
            const at = this.now();
            await savePhaseQState(this.dataDir, {
              nextAttemptAt: at + 5000,
              noProgressCount: (phaseQ.state.noProgressCount ?? 0) + 1,
              lastAttemptAt: at,
              lastOutcome: 'stop_failed',
              updatedAt: at,
            }).catch(() => undefined);
            terminalArchiveRetry = { archived: 0, full: phaseQ.archiveBackpressure, error: 'sidecar_stop_failed' };
            skipAfterPhaseQ = true;
          } else {
            this.tickSidecarStopped = true;
            const result = await this.#retryTerminalArchivesWithCleanup(session, {
              now: this.now(),
              markerPresent: phaseQ.markerPresent,
              capacityFull: phaseQ.capacityFull,
            });
            terminalArchiveRetry = {
              archived: result.archived,
              full: result.full,
              ...(result.progress ? { progress: true } : {}),
            };
            if (result.error) tickErrors.push({ area: 'terminal_archive_retry', code: result.error });
            const after = await this.#phaseQState(this.now());
            const at = this.now();
            if (after.trigger && !result.progress) {
              const count = (phaseQ.state.noProgressCount ?? 0) + 1;
              const delays = [30_000, 120_000, 600_000, 1_800_000, 3_600_000];
              const delay = delays[Math.min(delays.length - 1, count - 1)];
              await savePhaseQState(this.dataDir, {
                nextAttemptAt: at + delay,
                noProgressCount: count,
                lastAttemptAt: at,
                lastOutcome: 'still_full',
                updatedAt: at,
              }).catch(() => undefined);
              warnings.push('terminal_archive_cleanup_blocked_capacity_full');
              tickErrors.push({ area: 'terminal_archive', code: 'terminal_archive_full' });
            } else if (after.trigger) {
              await savePhaseQState(this.dataDir, {
                nextAttemptAt: at,
                noProgressCount: 0,
                lastAttemptAt: at,
                lastOutcome: result.archived > 0 ? 'archived' : 'cleaned',
                updatedAt: at,
              }).catch(() => undefined);
            } else {
              await savePhaseQState(this.dataDir, {
                nextAttemptAt: 0,
                noProgressCount: 0,
                lastAttemptAt: at,
                lastOutcome: result.archived > 0 ? 'archived' : 'cleaned',
                updatedAt: at,
              }).catch(() => undefined);
            }
            archiveBackpressure = after.archiveBackpressure;
            phaseQOutcome.archiveBackpressureAfter = archiveBackpressure;
            skipAfterPhaseQ = true;
          }
        } else {
          // Legacy direct runTick (no sidecar stop callback): preserve C2.1 test surface,
          // execute retryTerminalArchives + in-place cleanup directly.
          try {
            terminalArchiveRetry = await this.retryTerminalArchives(session);
          } catch (error) {
            const code = error?.code ?? 'terminal_archive_retry_failed';
            terminalArchiveRetry = { archived: 0, full: false, error: code };
            tickErrors.push({ area: 'terminal_archive_retry', code });
          }
          phaseQ = await this.#phaseQState(this.now());
          archiveBackpressure = phaseQ.archiveBackpressure;
          phaseQOutcome.archiveBackpressureAfter = archiveBackpressure;
        }
      } else if (legacyNoStop) {
        // Compatibility with direct runTick tests that inject retryTerminalArchives errors
        // even on an otherwise empty tick.
        try {
          terminalArchiveRetry = await this.retryTerminalArchives(session);
        } catch (error) {
          const code = error?.code ?? 'terminal_archive_retry_failed';
          terminalArchiveRetry = { archived: 0, full: false, error: code };
          tickErrors.push({ area: 'terminal_archive_retry', code });
        }
      }

      if (!skipAfterPhaseQ) {
        // Phase S: conflictScan dual streams + incremental ambiguous/classifier (250ms budget).
        const phaseSDeadlineAt = tickStart + RECONCILE_PHASE_S_BUDGET_MS;
        try {
          factConflicts = await runFactConflictScanPhase({
            store,
            dataDir: this.dataDir,
            session,
            callIpc: (method, payload) => this.#ipcOrThrow(method, payload),
            now: this.now,
            deadlineAt: phaseSDeadlineAt,
            archiveBackpressure,
          });
          if (factConflicts.error) tickErrors.push({ area: 'fact_conflict_scan', code: factConflicts.error });
          if (Array.isArray(factConflicts.warnings)) warnings.push(...factConflicts.warnings);
        } catch (error) {
          tickErrors.push({ area: 'fact_conflict_scan', code: errorCode(error) });
        }
        try {
          const phaseSCursor = await loadPhaseSScanCursor(this.dataDir);
          phaseSOutbox = await this.#scanAmbiguousOutboxPhase({
            store,
            now: this.now,
            deadlineAt: phaseSDeadlineAt,
            allowNewJobs: archiveBackpressure !== true,
            cursor: phaseSCursor.outbox,
          });
          phaseSCursor.outbox = phaseSOutbox.cursor;
          phaseSCursor.updatedAt = this.now();
          await savePhaseSScanCursor(this.dataDir, phaseSCursor).catch(() => undefined);
          const classifierCursorState = await loadPhaseSScanCursor(this.dataDir);
          phaseSClassifier = await classifyQuiescePage({
            dataDir: this.dataDir,
            store,
            cursor: classifierCursorState.classifier,
            pageSize: QUIESCE_CLASSIFIER_PAGE_SIZE,
            now: this.now,
            deadlineAt: phaseSDeadlineAt,
            allowNewJobs: archiveBackpressure !== true,
          });
          if (Array.isArray(phaseSClassifier.warnings)) warnings.push(...phaseSClassifier.warnings);
          const nextCursor = await loadPhaseSScanCursor(this.dataDir);
          nextCursor.classifier = phaseSClassifier.cursor;
          nextCursor.updatedAt = this.now();
          await savePhaseSScanCursor(this.dataDir, nextCursor).catch(() => undefined);
        } catch (error) {
          tickErrors.push({ area: 'phase_s_scan', code: errorCode(error) });
        }

        // Phase G: lazy gate snapshot only when a plannerCandidate exists.
        let gateSnapshot = null;
        let gateAvailable = false;
        const jobsAfterScan = await store.listJobs();
        const hasCandidate = jobsAfterScan.some((job) => (
          this.#plannerPolicyCandidate(job, this.now())
          && (job.status === 'pending' || job.status === 'blocked'
            || (job.status === 'leased' && !store.leaseLive(job, this.now())))
        ));
        if (hasCandidate || typeof this.getPlannerGateSnapshot === 'function') {
          const gateNow = this.now();
          gateSnapshot = await this.#fetchPlannerGate(
            session,
            gateNow,
            tickStart,
            tickPlannerDeadlineAt,
            tickWorkDeadlineAt,
            { timeoutMs: RECONCILE_DEFAULT_TIMEOUT_MS, maxInputSides: RECONCILE_DEFAULT_MAX_INPUT_SIDES },
          );
          gateAvailable = this.#gateAvailable(gateSnapshot);
        }

        // Phase J: quiesce-priority, <=1 planner per tick, max 4 jobs total, single lease/attempt.
        const runnable = jobsAfterScan.filter((job) => (
          (job.status === 'pending' || job.status === 'blocked' || job.status === 'leased')
          && (job.notBefore ?? 0) <= this.now()
          && job.expiresAt > this.now()
        ));
        scannedJobs = jobsAfterScan.length;
        const quiesceJobs = runnable.filter((job) => (
          job.kind === 'legacy_outbox' && job.options?.quiesceWindow === QUIESCE_WINDOW_LEGACY
        )).sort((a, b) => (a.createdAt - b.createdAt) || a.jobId.localeCompare(b.jobId));
        let selectedJobs = [];
        if (quiesceJobs.length > 0) {
          selectedJobs = [quiesceJobs[0]];
        } else {
          selectedJobs = [...runnable].sort((a, b) => (
            ((a.planner?.at ?? 0) - (b.planner?.at ?? 0))
            || ((a.createdAt ?? 0) - (b.createdAt ?? 0))
            || a.jobId.localeCompare(b.jobId)
          ));
        }
        let plannerQuotaUsed = false;
        let processedCount = 0;
        for (const job of selectedJobs) {
          if (processedCount >= this.maxJobsPerTick) break;
          if (this.tickSidecarStopped) break;
          if (this.now() >= tickWorkDeadlineAt - 200) break;
          const fresh = await store.readJob(job.jobId);
          if (!fresh) continue;
          if (fresh.status === 'leased' && store.leaseLive(fresh, this.now())) continue;
          if ((fresh.notBefore ?? 0) > this.now() || fresh.expiresAt <= this.now()) continue;
          let attemptContext = null;
          if (fresh.kind === 'fact_conflict') {
            const prospective = this.#plannerPolicyCandidate(fresh, this.now()) && gateAvailable;
            if (prospective) {
              if (plannerQuotaUsed) continue; // defer without lease/attempts/write
              plannerQuotaUsed = true;
              const reservationAt = this.now();
              const configuredTimeout = Number.isInteger(gateSnapshot?.timeoutMs)
                ? gateSnapshot.timeoutMs : RECONCILE_DEFAULT_TIMEOUT_MS;
              const reservedPlannerDeadlineAt = Math.min(
                reservationAt + configuredTimeout,
                tickPlannerDeadlineAt,
                tickWorkDeadlineAt - 200,
              );
              const reservedBudget = reservedPlannerDeadlineAt - reservationAt;
              if (reservedBudget < RECONCILE_TICK_PLANNER_RESERVE_MS) continue; // defer next tick
              attemptContext = {
                gateSnapshot,
                gateAvailable: true,
                postLeaseBudgetOk: true,
                reservedPlannerDeadlineAt,
                plannerSelected: true,
                maxInputSides: Number.isInteger(gateSnapshot?.maxInputSides)
                  ? gateSnapshot.maxInputSides : RECONCILE_DEFAULT_MAX_INPUT_SIDES,
              };
            } else {
              attemptContext = {
                gateSnapshot,
                gateAvailable,
                postLeaseBudgetOk: true,
                reservedPlannerDeadlineAt: null,
                plannerSelected: false,
                maxInputSides: Number.isInteger(gateSnapshot?.maxInputSides)
                  ? gateSnapshot.maxInputSides : RECONCILE_DEFAULT_MAX_INPUT_SIDES,
              };
            }
          }
          const isQuiesceJob = fresh.kind === 'legacy_outbox'
            && fresh.options?.quiesceWindow === QUIESCE_WINDOW_LEGACY;
          const result = await this.runJobWithRetry(fresh, session, attemptContext);
          processed.push({ jobId: job.jobId, ...result });
          processedCount += 1;
          if (isQuiesceJob) break;
        }
        // Phase B post-J paged cleanup (30d fact_conflict terminal retention handled by store).
        try {
          jobCleanup = await this.#runCleanupPaged(this.now(), tickWorkDeadlineAt - 50);
        } catch {
          jobCleanup = { removed: 0, error: 'cleanup_failed' };
        }
      }
    } else {
      // Non-reconcile tick (repair-only compatibility): proof maintenance only.
      jobCleanup = await store.cleanup(this.now()).then((cleanup) => ({
        removed: cleanup?.removed ?? 0,
        ...(Array.isArray(cleanup?.warnings) && cleanup.warnings.length > 0
          ? { warnings: cleanup.warnings, invalid: cleanup.warnings.length } : {}),
      })).catch(() => ({ removed: 0 }));
    }

    // Proof maintenance runs on every tick (including Phase R/Q-only ticks).
    const proofMaintenance = {};
    const maintenanceErrors = [];
    const foldBase = {
      v: 1,
      workerPid: session.pid,
      workerStartTime: session.processStartTime,
      workerSession: session.sessionId,
      workerTokenHash: session.workerTokenHash,
      ownerToken: session.ownerToken,
      epoch: session.epoch,
      fence: { ownerToken: session.ownerToken, epoch: session.epoch },
    };
    try {
      try {
        const fold = await this.#ipcOrThrow('proofConsumption.foldSpill', { ...foldBase, mode: 'fold' });
        proofMaintenance.fold = fold;
      } catch (error) {
        if (error?.code === 'proof_compaction_history_overflow') {
          const refresh = await this.#ipcOrThrow('proofConsumption.foldSpill', { ...foldBase, mode: 'refresh' });
          const fold = await this.#ipcOrThrow('proofConsumption.foldSpill', { ...foldBase, mode: 'fold' });
          proofMaintenance.fold = fold;
          proofMaintenance.refresh = refresh;
        } else {
          throw error;
        }
      }
    } catch (error) {
      maintenanceErrors.push(error);
      proofMaintenance.foldError = error?.code ?? 'proof_maintenance_failed';
    }
    try {
      proofMaintenance.cleanup = await this.runProofCleanup(session);
    } catch (error) {
      maintenanceErrors.push(error);
      proofMaintenance.cleanupError = error?.code ?? 'proof_maintenance_failed';
    }
    try {
      proofMaintenance.compaction = await this.runProofCompaction(session);
    } catch (error) {
      maintenanceErrors.push(error);
      proofMaintenance.compactionError = error?.code ?? 'proof_maintenance_failed';
    }
    if (maintenanceErrors.length > 0) {
      proofMaintenance.error = maintenanceErrors[0]?.code ?? 'proof_maintenance_failed';
    }
    this.lastWarnings = warnings;
    return {
      processed,
      scannedJobs,
      proofMaintenance,
      jobCleanup,
      ...(factConflicts ? { factConflicts } : {}),
      ...(terminalArchiveRetry ? { terminalArchiveRetry } : {}),
      ...(phaseQOutcome ? { phaseQ: phaseQOutcome } : {}),
      ...(phaseSOutbox ? { phaseSOutbox } : {}),
      ...(phaseSClassifier ? { phaseSClassifier: phaseSClassifier.scanned !== undefined
        ? { scanned: phaseSClassifier.scanned, created: phaseSClassifier.created,
          upgraded: phaseSClassifier.upgraded, paused: phaseSClassifier.paused } : null } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(tickErrors.length > 0 ? { tickErrors } : {}),
    };
  }

}

export async function createReconcileCoordinator(options) {
  return new ReconcileCoordinator(options);
}
