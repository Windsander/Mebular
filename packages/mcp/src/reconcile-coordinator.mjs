// C2.1 production maintenance coordinator（运行在 daemon fork 的受监督 worker 子进程内）。
//
// 只做 outbox/reconcile 编排：直接持有 LCK-3/outbox LCK-5/6/reconcile 本地元数据文件；
// 不打开 storage adapter、不读写 L2/FactIndex/marker/opIndex；所有 capability 查询、
// barrier 安装/confirmRenew/release、storage 条件提交与 sidecar 停止/启动都经 daemon 私有 IPC。

import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { readdir } from 'node:fs/promises';
import {
  canonicalJson,
  readJsonSafe,
  sha256Hex,
} from './reconcile-safe-lock.mjs';
import { ReconcileJobStore } from './reconcile-jobs.mjs';
import { readMaintenanceLock } from './reconcile-maintenance.mjs';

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
    || code === 'terminal_archive_full'
    || code === 'maintenance_guard_busy'
    || code === 'rotation_lock_held'
    || code === 'BARRIER_CORRUPT_RETRY'
    || code === 'ipc_unavailable'
    || code === 'reconcile_retry';
}

export class ReconcileCoordinator {
  constructor(options = {}) {
    this.dataDir = options.dataDir;
    this.home = options.home;
    this.now = options.now ?? (() => Date.now());
    this.ipc = options.ipc;
    this.proofKey = options.proofKey ?? null;
    this.maxJobsPerTick = options.maxJobsPerTick ?? 4;
    this.log = options.log ?? (() => undefined);
  }

  async ensureJobStore() {
    if (!this.jobStore) {
      this.jobStore = new ReconcileJobStore({ dataDir: this.dataDir, now: this.now });
      await this.jobStore.init();
    }
    return this.jobStore;
  }

  async scanAmbiguousOutbox() {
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
        if (intentBound) {
          const markerKey = typeof item.reintentIntent?.reintentKey === 'string'
            ? item.reintentIntent.reintentKey
            : (typeof item.reintentPrepared?.reintentKey === 'string' ? item.reintentPrepared.reintentKey : null);
          if (markerKey) {
            const done = await readJsonSafe(join(outboxRoot, 'reconcile', 'done', `reintent-${markerKey}.json`), null);
            if (done && (done.outcome === 'completed' || done.outcome === 'authority_committed')) {
              intentBound = false;
            }
          }
        }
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

  async processJob(job, session, lease) {
    const store = await this.ensureJobStore();
    const now = this.now();
    const fence = {
      ownerToken: session.ownerToken,
      epoch: session.epoch,
      assert: async () => {
        if (session.fenced || session.lost || session.expired) {
          const error = new Error('maintenance_fence_failed');
          error.code = 'maintenance_fence_failed';
          error.retryable = true;
          throw error;
        }
        const lock = await readMaintenanceLock(this.dataDir);
        if (!lock || lock.ownerToken !== session.ownerToken || lock.epoch !== session.epoch
          || lock.fenced === true || (lock.revokedAt !== null && lock.revokedAt !== undefined)
          || !(now < lock.leaseUntil)) {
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
    if (!found) {
      // item 已消失（例如已被外部结算）：job 完成/取消。
      await store.finishJob({
        jobId: job.jobId,
        ownerToken: session.ownerToken,
        fencingToken: lease.fencingToken,
        status: 'done',
        outcome: 'completed',
        result: { outcome: 'cancelled', outboxId: null, reason: 'item_missing' },
        now,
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
    const scopeHash = item.meta?.capabilityScope?.scopeHash
      ?? (typeof job.scopeHash === 'string' ? job.scopeHash : null);
    if (!scopeHash || !/^[0-9a-f]{64}$/.test(scopeHash)) {
      const error = new Error('old_scope_unresolvable');
      error.code = 'old_scope_unresolvable';
      error.terminal = true;
      throw error;
    }
    const oldRequestId = item.meta?.capabilityScope?.requestId ?? item.requestId;
    const lineageRoot = item.lineageRootId ?? item.id;

    // Step 1: LCK-5/6 写 pending/dead + reconcileHold（若不存在）；已有 hold 则校验/接管。
    if (item.reconcileHold?.version !== 1) {
      await workerHost.withOutboxMutationLock(host, `coord_s1_${session.ownerToken}`, now, async () => (
        workerHost.withOutboxLineageLocks(host, [lineageRoot], `coord_s1_${session.ownerToken}`, now, async () => {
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
        await workerHost.withOutboxMutationLock(host, `coord_takeover_${session.ownerToken}`, now, async () => (
          workerHost.withOutboxLineageLocks(host, [lineageRoot], `coord_takeover_${session.ownerToken}`, now, async () => {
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
    await workerHost.withOutboxMutationLock(host, `coord_settle_${session.ownerToken}`, now, async () => (
      workerHost.withOutboxLineageLocks(host, [lineageRoot], `coord_settle_${session.ownerToken}`, now, async () => {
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
          || !(at < lock.leaseUntil)) {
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
    return workerHost.withOutboxMutationLock(host, owner, this.now(), async () => (
      workerHost.withOutboxLineageLocks(host, [lineageRoot], owner, this.now(), async () => {
        await fence.assert();
        return fn();
      })
    ));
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
      || proof.workerEpoch !== hold.boundWorker.epoch
      || proof.workerPid !== hold.boundWorker.pid
      || Math.abs(proof.workerStartTime - hold.boundWorker.startTime) > 5000
      || proof.workerSession !== hold.boundWorker.sessionId
      || proof.workerTokenHash !== hold.boundWorker.workerTokenHash) {
      await this.#withOutboxLocks(host, workerHost, session, intent.oldLineageRootId, fence, 'adopt', async () => {
        await modules.reintent.updateReintentIntent(host, intent.oldLineageRootId, (current) => ({
          ...current,
          settlementHold: {
            ...current.settlementHold,
            holdToken: proof.holdToken,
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
          },
          updatedAt: this.now(),
        }), { now: this.now(), fence });
      });
    }
    void proof;
    return result;
  }

  async #confirmIntentProof(session, fence, hold) {
    const result = await this.#ipcOrThrow('settlementHold.confirmRenew', {
      v: 1,
      scopeHash: hold.scopeHash,
      holdToken: hold.holdToken,
      oldRequestId: hold.oldRequestId,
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
      settleResult = await holdModule.settleReconcileHold(host, fence, input, {
        proofKey: this.proofKey,
        now: this.now(),
      });
    });
    if (settleResult.status === 'conflict') {
      const error = new Error(settleResult.reason);
      error.code = settleResult.code ?? settleResult.reason ?? 'stale_settlement_hold';
      error.retryable = true;
      throw error;
    }
    await this.#ipcOrThrow('settlementHold.release', {
      v: 1,
      scopeHash: hold.scopeHash,
      oldRequestId: hold.oldRequestId,
      holdToken: hold.holdToken,
      attempt: hold.attempt,
      ownerToken: session.ownerToken,
      workerEpoch: session.epoch,
      workerPid: session.pid,
      workerStartTime: session.processStartTime,
      workerSession: session.sessionId,
      workerTokenHash: session.workerTokenHash,
      releaseReason: 'settled_committed',
      evidence: {
        evidenceHash: proof.evidenceHash,
        ...(typeof settleResult.auditDigest === 'string' ? { auditDigest: settleResult.auditDigest } : {}),
        reintentKey: intent.reintentKey,
      },
      fence: { ownerToken: session.ownerToken, epoch: session.epoch },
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
      const capabilityScope = item.meta?.capabilityScope;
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
        const capabilityScope = intent.old.capabilityScope ?? item.meta?.capabilityScope;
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
          const confirmed = await this.#confirmIntentProof(session, fence, hold);
          return this.#finishIntentBoundCommitted(job, session, lease, intent, hold, confirmed, area === 'dead' ? 'dead' : (item.state === 'replaced' ? 'replaced' : 'active'), modules, host, workerHost, fence, now);
        }
      }
    }

    if (intent.status === 'prepared' && intent.settlementHold && intent.settlementHold.phase !== 'installing') {
      if (intent.settlementHold.outcome === 'committed') {
        const hold = intent.settlementHold;
        const confirmed = await this.#confirmIntentProof(session, fence, hold);
        return this.#finishIntentBoundCommitted(job, session, lease, intent, hold, confirmed, area === 'dead' ? 'dead' : (item.state === 'replaced' ? 'replaced' : 'active'), modules, host, workerHost, fence, now);
      }
      // 进入 S1。
      await this.#withOutboxLocks(host, workerHost, session, lineageRoot, fence, 's1', async () => {
        await reintent.runReintentS1(host, lineageRoot, { now: this.now(), fence, expectedReintentKey: intent.reintentKey });
      });
      intent = await reintent.readReintentIntent(outboxRoot, lineageRoot);
    }

    if (intent.status === 'conflict_terminal') {
      const summaryPath = reintent.reintentTerminalSummaryPath(outboxRoot, intent.reintentKey);
      let summary = await readJsonSafe(summaryPath, null);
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
      await this.#withOutboxLocks(host, workerHost, session, lineageRoot, fence, 'terminal_delete', async () => {
        await reintent.deleteReintentRawIntent(host, intent, { now: this.now(), fence });
      });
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
      return { status: 'conflict_terminal', itemId: intent.old.leafId, summary: Boolean(summary) };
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
        await this.#ipcOrThrow('settlementHold.release', {
          v: 1,
          scopeHash: hold.scopeHash,
          oldRequestId: hold.oldRequestId,
          holdToken: hold.holdToken,
          attempt: hold.attempt,
          ownerToken: session.ownerToken,
          workerEpoch: session.epoch,
          workerPid: session.pid,
          workerStartTime: session.processStartTime,
          workerSession: session.sessionId,
          workerTokenHash: session.workerTokenHash,
          releaseReason: intent?.status === 'authority_committed' ? 'settled_committed' : 's2_supersedes',
          evidence: intent?.status === 'authority_committed' ? { evidenceHash: hold.evidenceHash } : { reintentOpId: intent.ab?.opId },
          fence: { ownerToken: session.ownerToken, epoch: session.epoch },
        }).catch(() => undefined);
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
          || currentHold.boundWorker.epoch !== proof.workerEpoch
          || currentHold.boundWorker.sessionId !== proof.workerSession
          || currentHold.boundWorker.pid !== proof.workerPid
          || Math.abs(currentHold.boundWorker.startTime - proof.workerStartTime) > 5000
          || currentHold.boundWorker.workerTokenHash !== proof.workerTokenHash) {
          await this.#withOutboxLocks(host, workerHost, session, lineageRoot, fence, 'intent_rebind', async () => {
            await reintent.updateReintentIntent(host, lineageRoot, (current) => ({
              ...current,
              settlementHold: {
                ...current.settlementHold,
                holdToken: proof.holdToken,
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
              },
              updatedAt: this.now(),
            }), { now: this.now(), fence });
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
          const confirmed = await this.#confirmIntentProof(session, fence, hold);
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
        // 旧 key 的 SupersessionIndex 映射已随 internalCommit 持久化：立即显式 release s2_supersedes。
        await this.#ipcOrThrow('settlementHold.release', {
          v: 1,
          scopeHash: hold.scopeHash,
          oldRequestId: hold.oldRequestId,
          holdToken: hold.holdToken,
          attempt: hold.attempt,
          ownerToken: session.ownerToken,
          workerEpoch: session.epoch,
          workerPid: session.pid,
          workerStartTime: session.processStartTime,
          workerSession: session.sessionId,
          workerTokenHash: session.workerTokenHash,
          releaseReason: 's2_supersedes',
          evidence: { reintentOpId: opId },
          fence: { ownerToken: session.ownerToken, epoch: session.epoch },
        });
      }
      if (intent.status === 'ab-committed') {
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

  async runJobWithRetry(job, session) {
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
    try {
      const result = await this.processJob(leasedJob, session, lease);
      return result;
    } catch (error) {
      const code = errorCode(error);
      const retryable = error.retryable === true || errorRetryable(error);
      const neverTerminal = code === 'barrier_corrupt' || code === 'terminal_archive_full'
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
        return { status: 'conflict_terminal', code };
      }
      const backoffMs = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * (2 ** Math.max(0, leasedJob.attempts - 1)));
      await store.rescheduleJob({
        jobId: leasedJob.jobId,
        ownerToken: session.ownerToken,
        fencingToken: lease.fencingToken,
        code,
        retryable: true,
        notBefore: now + backoffMs,
        now,
      }).catch(() => undefined);
      return { status: 'retry', code, notBefore: now + backoffMs };
    }
  }

  async repairBarrierOnce(session) {
    const outboxRoot = join(this.dataDir, 'outbox');
    const reconcileRoot = join(this.dataDir, 'reconcile');
    const items = [];
    const scanJsonFile = async (path, label) => {
      const raw = await readJsonSafe(path, null);
      if (!raw) return null;
      let bytes;
      try { bytes = await (await import('node:fs/promises')).readFile(path); } catch { return null; }
      return { raw, hash: sha256Hex(bytes), size: bytes.length, label };
    };
    const outboxDirs = [
      { dir: outboxRoot, area: 'active' },
      { dir: join(outboxRoot, 'dead'), area: 'dead' },
      { dir: join(outboxRoot, 'replaced'), area: 'replaced' },
    ];
    for (const { dir, area } of outboxDirs) {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const item = await readJsonSafe(join(dir, entry.name), null);
        if (!item || item.version !== 1) continue;
        if (item.reconcileHold?.version === 1) {
          const hold = item.reconcileHold;
          const bound = hold.boundWorker ?? {};
          items.push({
            kind: 'reconcile_hold',
            location: { area, itemId: item.id },
            scopeHash: hold.scopeHash,
            oldRequestId: hold.oldRequestId,
            requestId: hold.requestId,
            holdToken: hold.holdToken,
            attempt: hold.attempt,
            oldState: hold.oldState,
            baseRevision: hold.baseRevision ?? null,
            definitionDigest: hold.definitionDigest,
            latchSnapshot: hold.latchSnapshot,
            boundWorker: {
              ownerToken: bound.ownerToken ?? '',
              epoch: typeof bound.epoch === 'number' ? bound.epoch : 0,
              sessionId: bound.sessionId ?? '',
              pid: typeof bound.pid === 'number' ? bound.pid : 0,
              startTime: typeof bound.startTime === 'number' ? bound.startTime : 0,
              workerTokenHash: bound.workerTokenHash ?? '',
            },
            latestAttempt: hold.attempt,
            phase: 'reconciling',
            outcome: item.ambiguousUnresolved?.possibleCommit === true ? 'pending' : 'not_committed',
            evidenceIds: [],
            evidenceHashes: [],
            evidenceHash: sha256Hex(canonicalJson({ scopeHash: hold.scopeHash, oldRequestId: hold.oldRequestId, holdToken: hold.holdToken })),
            holdExpiresAt: hold.holdExpiresAt,
            heartbeatAt: hold.heartbeatAt,
            createdAt: hold.createdAt,
            updatedAt: hold.updatedAt,
            orphanSince: hold.updatedAt,
          });
        }
      }
    }
    const intentEntries = await readdir(join(outboxRoot, 'reintent'), { withFileTypes: true }).catch(() => []);
    for (const entry of intentEntries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const intent = await readJsonSafe(join(outboxRoot, 'reintent', entry.name), null);
      if (!intent || intent.version !== 1 || !intent.settlementHold || intent.settlementHold.phase === 'installing') continue;
      const hold = intent.settlementHold;
      const bound = hold.boundWorker ?? {};
      items.push({
        kind: 'intent_bound',
        location: { area: intent.old?.leafStateBefore === 'dead' ? 'dead' : 'replaced', itemId: intent.old?.leafId ?? '' },
        scopeHash: hold.scopeHash,
        oldScopeHash: intent.old?.oldScopeHash ?? hold.scopeHash,
        oldRequestId: hold.oldRequestId,
        oldLineageRootId: intent.oldLineageRootId,
        reintentKey: intent.reintentKey,
        holdToken: hold.holdToken,
        attempt: hold.attempt,
        phase: hold.phase,
        outcome: hold.outcome,
        reintentIntentHash: sha256Hex(canonicalJson(intent.new ?? {})),
        boundWorker: {
          ownerToken: bound.ownerToken ?? '',
          epoch: typeof bound.epoch === 'number' ? bound.epoch : 0,
          sessionId: bound.sessionId ?? '',
          pid: typeof bound.pid === 'number' ? bound.pid : 0,
          startTime: typeof bound.startTime === 'number' ? bound.startTime : 0,
          workerTokenHash: bound.workerTokenHash ?? '',
        },
        latestAttempt: hold.attempt,
        evidenceIds: [],
        evidenceHashes: [],
        evidenceHash: hold.evidenceHash,
        createdAt: intent.createdAt,
        updatedAt: intent.updatedAt,
        orphanSince: intent.updatedAt,
      });
    }
    for (const area of ['active', 'history']) {
      const dir = join(reconcileRoot, 'proof-consumption', area);
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const audit = await readJsonSafe(join(dir, entry.name), null);
        if (!audit || audit.kind !== 'proof_consumption' || typeof audit.nonce !== 'string') continue;
        items.push({
          kind: 'proof_consumption',
          nonce: audit.nonce,
          nonceDigest: audit.nonceDigest ?? sha256Hex(audit.nonce),
          scopeHash: audit.scopeHash,
          oldScopeHash: audit.oldScopeHash ?? null,
          oldRequestId: audit.oldRequestId ?? null,
          holdToken: audit.holdToken,
          attempt: audit.attempt,
          outcome: audit.outcome,
          evidenceHash: audit.evidenceHash,
          proofMac: audit.proofMac,
          issuedAt: audit.issuedAt,
          expiresAt: audit.expiresAt,
          consumedAt: audit.consumedAt,
          auditDigest: audit.auditDigest,
          tier: area,
          location: audit.location ?? { area: 'active', itemId: audit.itemId ?? '' },
          itemId: audit.itemId ?? audit.location?.itemId ?? '',
          fileNameHash: sha256Hex(entry.name),
          fileHash: sha256Hex(canonicalJson(audit)),
        });
      }
    }
    for (const dirName of ['done', 'protected', 'cleanup-plans', 'barrier-released/active', 'barrier-released/history', 'barrier-released/.compacted']) {
      const dir = join(reconcileRoot, ...dirName.split('/'));
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const scanned = await scanJsonFile(join(dir, entry.name), dirName);
        if (!scanned) continue;
        const raw = scanned.raw;
        items.push({
          kind: 'terminal_evidence',
          source: dirName,
          itemId: typeof raw.itemId === 'string' ? raw.itemId : (typeof raw.oldId === 'string' ? raw.oldId : null),
          scopeHash: typeof raw.scopeHash === 'string' ? raw.scopeHash : null,
          oldRequestId: typeof raw.oldRequestId === 'string' ? raw.oldRequestId : null,
          outcome: typeof raw.outcome === 'string' ? raw.outcome : null,
          releaseReason: typeof raw.releaseReason === 'string' ? raw.releaseReason : undefined,
          releaseIdHash: typeof raw.releaseIdHash === 'string' ? raw.releaseIdHash : null,
          barrierDbId: typeof raw.barrierDbId === 'string' ? raw.barrierDbId : null,
          auditDigest: sha256Hex(canonicalJson(raw)),
          fileHash: scanned.hash,
          fileSize: scanned.size,
        });
      }
    }
    const proofCount = items.filter((item) => item.kind === 'proof_consumption').length;
    const holdCount = items.filter((item) => item.kind === 'reconcile_hold' || item.kind === 'intent_bound').length;
    const payload = {
      v: 1,
      scanId: `scan_${randomBytes(8).toString('hex')}`,
      pageIndex: 0,
      pageCount: 1,
      prevPageDigest: sha256Hex('genesis'),
      items,
      pageDigest: sha256Hex(canonicalJson(items)),
      isFinalPage: true,
      scanProof: {
        scannedAt: this.now(),
        roots: {},
        counts: { total: items.length, holds: holdCount, proofConsumption: proofCount },
        rootDigests: {},
        durableHoldCount: holdCount,
        proofConsumptionCount: proofCount,
        noDurableReferences: items.length === 0,
      },
      workerPid: session.pid,
      workerStartTime: session.processStartTime,
      workerSession: session.sessionId,
      workerTokenHash: session.workerTokenHash,
      ownerToken: session.ownerToken,
      epoch: session.epoch,
      fence: { ownerToken: session.ownerToken, epoch: session.epoch },
    };
    const result = await this.#ipcOrThrow('settlementHold.rebuildBarrier', payload, false);
    if (!result?.rebuilt && !result?.alreadyHealthy) {
      throw Object.assign(new Error('barrier_rebuild_failed'), { code: 'barrier_corrupt', retryable: true });
    }
    return result;
  }

  async runTick(session) {
    const store = await this.ensureJobStore();
    const now = this.now();
    await store.cleanup(now);
    await this.scanAmbiguousOutbox();
    const jobs = await store.listJobs();
    const runnable = jobs.filter((job) => (
      (job.status === 'pending' || job.status === 'blocked' || job.status === 'leased')
      && (job.notBefore ?? 0) <= now
      && job.expiresAt > now
    )).slice(0, this.maxJobsPerTick);
    const processed = [];
    for (const job of runnable) {
      // 重新读取，避免中间状态变化。
      const fresh = await store.readJob(job.jobId);
      if (!fresh) continue;
      if (fresh.status === 'leased' && store.leaseLive(fresh, now)) continue;
      const result = await this.runJobWithRetry(fresh, session);
      processed.push({ jobId: job.jobId, ...result });
    }
    return { processed, scannedJobs: jobs.length };
  }
}

export async function createReconcileCoordinator(options) {
  return new ReconcileCoordinator(options);
}
