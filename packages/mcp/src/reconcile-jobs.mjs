// C2.1 paged reconcile job / conflict marker 持久化（仅 IDs/hashes/enums/counters/timestamps/cursor）。
// 位置：<dataDir>/reconcile/{jobs,conflicts,done}/；目录 0700、文件 0600。

import { randomBytes } from 'node:crypto';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  SafeLockBusyError,
  acquireSafeLock,
  canonicalJson,
  ensurePrivateDir,
  fsyncDir,
  identityLive,
  pidAlive,
  processStartTimeOf,
  readJsonSafe,
  sha256Hex,
  writeJsonDurable,
} from './reconcile-safe-lock.mjs';

export const JOB_KINDS = new Set([
  'idempotency_unknown',
  'replay_unavailable',
  'ambiguous',
  'fact_conflict',
  'generation_exhausted',
  'legacy_outbox',
]);
export const JOB_STATUSES = new Set(['pending', 'leased', 'blocked', 'conflict_terminal', 'done', 'cancelled']);
export const JOB_PHASES = new Set(['scan', 'resolve', 'decide', 'apply', 'verify']);
export const MAX_OPEN_JOBS = 1000;
export const JOB_LEASE_MS = 30_000;
export const JOB_DONE_RETENTION_MS = 24 * 60 * 60 * 1000;
export const JOB_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

const HEX64 = /^[0-9a-f]{64}$/;

export function reconcileJobPaths(dataDir) {
  const root = join(dataDir, 'reconcile');
  return {
    root,
    jobsDir: join(root, 'jobs'),
    conflictsDir: join(root, 'conflicts'),
    doneDir: join(root, 'done'),
  };
}

export function jobDedupeKey(input) {
  return sha256Hex(canonicalJson({
    v: 1,
    kind: input.kind,
    scopeHash: input.scopeHash ?? null,
    lineageRootId: input.lineageRootId ?? null,
    conflictId: input.conflictId ?? null,
    evidenceHash: input.evidenceHash ?? null,
  }));
}

export function jobIdOf(dedupeKey) {
  return `rj_${sha256Hex(dedupeKey).slice(0, 32)}`;
}

export function jobPath(dataDir, jobId) {
  return join(reconcileJobPaths(dataDir).jobsDir, `${jobId}.json`);
}

export function conflictPath(dataDir, conflictId) {
  return join(reconcileJobPaths(dataDir).conflictsDir, `${conflictId}.json`);
}

export function jobDonePath(dataDir, jobId) {
  return join(reconcileJobPaths(dataDir).doneDir, `rj_${jobId}.json`);
}

async function atomicWrite(path, value, maxBytes = 4096) {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw Object.assign(new Error('reconcile 元数据超过硬上限'), {
      code: 'validation_error',
      details: { maxBytes },
    });
  }
  await writeJsonDurable(path, value);
}

const jobMutationLocks = new Map();

async function withJobMutationLock(key, fn) {
  const prev = jobMutationLocks.get(key) ?? Promise.resolve();
  let release;
  const gate = new Promise((resolvePromise) => { release = resolvePromise; });
  const tail = prev.then(() => gate);
  jobMutationLocks.set(key, tail);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (jobMutationLocks.get(key) === tail) jobMutationLocks.delete(key);
  }
}

export class ReconcileJobStore {
  constructor(options = {}) {
    this.dataDir = options.dataDir;
    this.now = options.now ?? (() => Date.now());
    this.pidAlive = options.pidAlive ?? pidAlive;
    this.startTimeOf = options.startTimeOf ?? processStartTimeOf;
    this.paths = reconcileJobPaths(this.dataDir);
    this.maxOpenJobs = Math.max(1, Math.floor(Number(options.maxOpenJobs) || MAX_OPEN_JOBS));
  }

  async #withFileLock(lockName, fn) {
    return withJobMutationLock(`${this.dataDir}:${lockName}`, async () => {
      const lockPath = join(this.paths.jobsDir, '.locks', `${lockName}.lock`);
      let guard;
      try {
        guard = await acquireSafeLock(lockPath, {
          ownerToken: `job_${process.pid}_${randomBytes(8).toString('hex')}`,
          kind: 'reconcile-job',
          now: this.now(),
          timeoutMs: 2000,
          pollMs: 10,
        });
      } catch (error) {
        if (error instanceof SafeLockBusyError || error?.code === 'SAFE_LOCK_BUSY') {
          throw Object.assign(new Error('job store 跨进程锁忙'), {
            code: 'reconcile_jobs_busy', retryable: true, cause: error,
          });
        }
        throw error;
      }
      try {
        return await fn();
      } finally {
        await guard.release().catch(() => false);
      }
    });
  }

  async #withStoreLock(fn) {
    return this.#withFileLock('store', fn);
  }

  #assertConflictId(conflictId) {
    if (typeof conflictId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(conflictId)
      || conflictId.includes('..')) {
      throw Object.assign(new Error('conflictId 非法'), { code: 'validation_error' });
    }
  }

  async #withConflictLock(conflictId, fn) {
    this.#assertConflictId(conflictId);
    // 文件名用 hash，避免跨平台非法/过长字符；逻辑仍按 conflictId 串行。
    return this.#withFileLock(`conflict-${sha256Hex(conflictId).slice(0, 32)}`, fn);
  }

  async #locked(jobId, fn) {
    if (typeof jobId !== 'string' || !/^rj_[0-9a-f]{32}$/.test(jobId)) {
      throw Object.assign(new Error('jobId 非法'), { code: 'validation_error' });
    }
    // 锁文件固定为 .locks/<jobId>.lock（既有跨进程契约/测试直接持锁路径）。
    return this.#withFileLock(jobId, fn);
  }

  async init() {
    await Promise.all([
      ensurePrivateDir(this.dataDir),
      ensurePrivateDir(this.paths.root),
      ensurePrivateDir(this.paths.jobsDir),
      ensurePrivateDir(this.paths.conflictsDir),
      ensurePrivateDir(this.paths.doneDir),
      ensurePrivateDir(join(this.paths.jobsDir, '.locks')),
    ]);
  }

  async readJob(jobId) {
    if (!/^rj_[0-9a-f]{32}$/.test(jobId)) return null;
    const raw = await readJsonSafe(jobPath(this.dataDir, jobId), null);
    return raw && raw.version === 1 && raw.jobId === jobId ? raw : null;
  }

  async readDone(jobId) {
    const raw = await readJsonSafe(jobDonePath(this.dataDir, jobId), null);
    return raw && raw.version === 1 && raw.jobId === jobId ? raw : null;
  }

  async listJobs() {
    const entries = await readdir(this.paths.jobsDir, { withFileTypes: true }).catch(() => []);
    const jobs = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const raw = await readJsonSafe(join(this.paths.jobsDir, entry.name), null);
      if (raw && raw.version === 1 && typeof raw.jobId === 'string') jobs.push(raw);
    }
    jobs.sort((a, b) => a.createdAt - b.createdAt || a.jobId.localeCompare(b.jobId));
    return jobs;
  }

  async createOrGetJob(input) {
    await this.init();
    if (!JOB_KINDS.has(input.kind)) throw Object.assign(new Error('job kind 非法'), { code: 'validation_error' });
    if (input.scopeHash !== undefined && input.scopeHash !== null && !HEX64.test(input.scopeHash)) {
      throw Object.assign(new Error('scopeHash 非法'), { code: 'validation_error' });
    }
    if (input.evidenceHash !== undefined && input.evidenceHash !== null && !HEX64.test(input.evidenceHash)) {
      throw Object.assign(new Error('evidenceHash 非法'), { code: 'validation_error' });
    }
    const dedupeKey = jobDedupeKey(input);
    const jobId = jobIdOf(dedupeKey);
    // 全局 store 锁串行化 openJobs 容量检查与跨 job 创建；内部再持对应 job 锁。
    return this.#withStoreLock(() => this.#locked(jobId, async () => {
      const existing = await this.readJob(jobId);
      if (existing && existing.status !== 'done' && existing.status !== 'cancelled'
        && existing.status !== 'conflict_terminal') {
        return { job: existing, reused: true };
      }
      const done = await this.readDone(jobId);
      const now = this.now();
      if (done && done.outcome === 'completed' && typeof done.expiresAt === 'number' && done.expiresAt > now) {
        return { job: existing ?? null, done, reused: true, completed: true };
      }
      // conflict_terminal/cancelled/rolled_back 不视为 completed；允许按 evidenceHash/reopen 规则新建。
      if (done && done.outcome === 'conflict_terminal'
        && done.reopenCondition === null
        && done.evidenceHash === (input.evidenceHash ?? null)
        && typeof done.expiresAt === 'number' && done.expiresAt > now) {
        return { job: existing ?? null, done, reused: true, terminal: true };
      }
      const openJobs = (await this.listJobs()).filter((job) => (
        job.status === 'pending' || job.status === 'leased' || job.status === 'blocked'
      ));
      if (openJobs.length >= this.maxOpenJobs) {
        throw Object.assign(new Error('reconcile open jobs 超过 1000'), { code: 'reconcile_jobs_full', retryable: true });
      }
      const at = now;
      const job = {
        version: 1,
        revision: 1,
        jobId,
        dedupeKey,
        kind: input.kind,
        scopeHash: input.scopeHash ?? null,
        lineageRootId: input.lineageRootId ?? null,
        conflictId: input.conflictId ?? null,
        evidenceHash: input.evidenceHash ?? null,
        status: 'pending',
        phase: 'scan',
        cursor: { afterId: null, pageIndex: 0, scanned: 0, matched: 0 },
        lease: null,
        attempts: 0,
        maxAttempts: typeof input.maxAttempts === 'number' ? input.maxAttempts : 8,
        notBefore: typeof input.notBefore === 'number' ? input.notBefore : 0,
        createdAt: at,
        updatedAt: at,
        expiresAt: at + (typeof input.ttlMs === 'number' ? input.ttlMs : JOB_DEFAULT_TTL_MS),
        options: {
          allowPlanner: input.options?.allowPlanner === true,
          pageSize: Math.max(1, Math.min(1000, Number(input.options?.pageSize) || 100)),
        },
        lastError: null,
        outcome: null,
        result: null,
        reopenCondition: input.reopenCondition ?? null,
      };
      await atomicWrite(jobPath(this.dataDir, jobId), job);
      return { job, reused: false };
    }));
  }

  leaseLive(job, now) {
    const lease = job?.lease;
    if (!lease) return false;
    if (lease.fencingToken === undefined) return false;
    if (!(now < lease.leaseUntil)) return false;
    if (!identityLive(lease.pid, lease.processStartTime, {
      pidAlive: this.pidAlive,
      startTimeOf: this.startTimeOf,
    })) return false;
    return true;
  }

  async leaseJob({ jobId, owner, ownerToken, pid = process.pid, processStartTime, now, leaseMs = JOB_LEASE_MS }) {
    return this.#locked(jobId, async () => {
      const at = now ?? this.now();
      const job = await this.readJob(jobId);
      if (!job) return { ok: false, reason: 'not_found' };
      if (job.status === 'done' || job.status === 'cancelled' || job.status === 'conflict_terminal') {
        return { ok: false, reason: 'terminal' };
      }
      if (job.notBefore && at < job.notBefore) return { ok: false, reason: 'backoff' };
      if (job.expiresAt <= at) return { ok: false, reason: 'expired' };
      if (this.leaseLive(job, at)) return { ok: false, reason: 'leased' };
      const prevToken = typeof job.lease?.fencingToken === 'number' ? job.lease.fencingToken : 0;
      const fencingToken = prevToken + 1;
      const lease = {
        owner,
        ownerToken,
        pid,
        processStartTime: processStartTime ?? Math.floor(Date.now() - process.uptime() * 1000),
        leaseUntil: at + leaseMs,
        heartbeatAt: at,
        fencingToken,
      };
      const next = {
        ...job,
        revision: (Number(job.revision) || 0) + 1,
        status: 'leased',
        lease,
        attempts: job.attempts + 1,
        updatedAt: at,
      };
      await atomicWrite(jobPath(this.dataDir, jobId), next);
      return { ok: true, job: next, fencingToken };
    });
  }

  async renewJobLease({ jobId, ownerToken, fencingToken, expectedRevision, now, leaseMs = JOB_LEASE_MS }) {
    return this.#locked(jobId, async () => {
      const at = now ?? this.now();
      const job = await this.readJob(jobId);
      if (!job || !job.lease) return { ok: false, reason: 'not_found' };
      if (job.status !== 'leased' && job.status !== 'blocked') return { ok: false, reason: 'not_leased' };
      if (job.lease.ownerToken !== ownerToken || job.lease.fencingToken !== fencingToken) {
        return { ok: false, reason: 'stale_generation' };
      }
      if (expectedRevision !== undefined && (Number(job.revision) || 0) !== expectedRevision) {
        return { ok: false, reason: 'stale_generation' };
      }
      if (!(at < job.lease.leaseUntil)) return { ok: false, reason: 'lease_expired' };
      if (!identityLive(job.lease.pid, job.lease.processStartTime, {
        pidAlive: this.pidAlive,
        startTimeOf: this.startTimeOf,
      })) return { ok: false, reason: 'owner_dead' };
      const next = {
        ...job,
        revision: (Number(job.revision) || 0) + 1,
        lease: { ...job.lease, leaseUntil: at + leaseMs, heartbeatAt: at },
        updatedAt: at,
      };
      await atomicWrite(jobPath(this.dataDir, jobId), next);
      return { ok: true, job: next };
    });
  }

  async updateJob({ jobId, ownerToken, fencingToken, expectedRevision, cursor, phase, status, lastError, notBefore, reopenCondition, now }) {
    return this.#locked(jobId, async () => {
      const at = now ?? this.now();
      const job = await this.readJob(jobId);
      if (!job || !job.lease) throw Object.assign(new Error('job 不存在'), { code: 'not_found' });
      if (job.lease.ownerToken !== ownerToken || job.lease.fencingToken !== fencingToken) {
        throw Object.assign(new Error('job lease fencingToken 不匹配'), { code: 'stale_generation' });
      }
      if (expectedRevision !== undefined && (Number(job.revision) || 0) !== expectedRevision) {
        throw Object.assign(new Error('job revision 不匹配'), { code: 'stale_generation' });
      }
      if (!(at < job.lease.leaseUntil)) {
        throw Object.assign(new Error('job lease 已过期'), { code: 'stale_generation' });
      }
      if (phase !== undefined && !JOB_PHASES.has(phase)) {
        throw Object.assign(new Error('job phase 非法'), { code: 'validation_error' });
      }
      if (status !== undefined && !JOB_STATUSES.has(status)) {
        throw Object.assign(new Error('job status 非法'), { code: 'validation_error' });
      }
      const next = {
        ...job,
        revision: (Number(job.revision) || 0) + 1,
        ...(cursor ? { cursor: { ...job.cursor, ...cursor } } : {}),
        ...(phase ? { phase } : {}),
        ...(status ? { status } : {}),
        ...(lastError !== undefined ? { lastError } : {}),
        ...(notBefore !== undefined ? { notBefore } : {}),
        ...(reopenCondition !== undefined ? { reopenCondition } : {}),
        updatedAt: at,
      };
      await atomicWrite(jobPath(this.dataDir, jobId), next);
      return next;
    });
  }

  async rescheduleJob({
    jobId, ownerToken, fencingToken, expectedRevision, code, retryable, notBefore, now,
    barrierRepairRequired = false,
  }) {
    return this.#locked(jobId, async () => {
      const at = now ?? this.now();
      const job = await this.readJob(jobId);
      if (!job || !job.lease) throw Object.assign(new Error('job 不存在'), { code: 'not_found' });
      if (job.lease.ownerToken !== ownerToken || job.lease.fencingToken !== fencingToken) {
        throw Object.assign(new Error('job lease fencingToken 不匹配'), { code: 'stale_generation' });
      }
      if (expectedRevision !== undefined && (Number(job.revision) || 0) !== expectedRevision) {
        throw Object.assign(new Error('job revision 不匹配'), { code: 'stale_generation' });
      }
      if (job.status === 'done' || job.status === 'cancelled' || job.status === 'conflict_terminal') {
        throw Object.assign(new Error('job 已终态'), { code: 'stale_generation' });
      }
      const next = {
        ...job,
        revision: (Number(job.revision) || 0) + 1,
        status: 'pending',
        lease: {
          ...job.lease,
          leaseUntil: 0,
          heartbeatAt: at,
        },
        lastError: {
          code,
          at,
          retryable: retryable === true,
          ...(barrierRepairRequired ? { barrierRepairRequired: true } : {}),
        },
        notBefore: typeof notBefore === 'number' ? notBefore : at,
        updatedAt: at,
      };
      await atomicWrite(jobPath(this.dataDir, jobId), next);
      return next;
    });
  }

  async finishJob({
    jobId,
    ownerToken,
    fencingToken,
    status,
    outcome,
    result,
    phase = 'verify',
    conflictTerminal = false,
    reopenCondition = null,
    expectedRevision,
    now,
  }) {
    return this.#locked(jobId, async () => {
      const at = now ?? this.now();
      const job = await this.readJob(jobId);
      if (!job || !job.lease) throw Object.assign(new Error('job 不存在'), { code: 'not_found' });
      if (ownerToken !== undefined && (job.lease.ownerToken !== ownerToken || job.lease.fencingToken !== fencingToken)) {
        throw Object.assign(new Error('job lease fencingToken 不匹配'), { code: 'stale_generation' });
      }
      if (expectedRevision !== undefined && (Number(job.revision) || 0) !== expectedRevision) {
        throw Object.assign(new Error('job revision 不匹配'), { code: 'stale_generation' });
      }
      const terminal = job.status === 'done' || job.status === 'cancelled' || job.status === 'conflict_terminal';
      if (terminal) {
        if (job.status === status && (ownerToken === undefined
          || (job.lease.ownerToken === ownerToken && job.lease.fencingToken === fencingToken))) {
          return { job, done: true, duplicate: true };
        }
        throw Object.assign(new Error('job 已终态/stale finish'), { code: 'stale_generation' });
      }
      if (!(at < job.lease.leaseUntil)) {
        throw Object.assign(new Error('job lease 已过期'), { code: 'stale_generation' });
      }
      const finalOutcome = outcome ?? (status === 'conflict_terminal' ? 'conflict_terminal' : status === 'done' ? 'completed' : null);
      const next = {
        ...job,
        revision: (Number(job.revision) || 0) + 1,
        status,
        phase,
        outcome: finalOutcome,
        result: result ?? null,
        reopenCondition: reopenCondition ?? (conflictTerminal ? (job.reopenCondition ?? null) : null),
        updatedAt: at,
      };
      await atomicWrite(jobPath(this.dataDir, jobId), next);
      if (status === 'done' || status === 'conflict_terminal' || status === 'cancelled') {
        const done = {
          version: 1,
          kind: 'reconcile_job_done',
          jobId,
          dedupeKey: job.dedupeKey,
          kindOfJob: job.kind,
          status,
          outcome: finalOutcome,
          result: result ?? null,
          evidenceHash: job.evidenceHash ?? null,
          reopenCondition: next.reopenCondition,
          finishedAt: at,
          createdAt: job.createdAt,
          updatedAt: at,
          expiresAt: at + JOB_DONE_RETENTION_MS,
        };
        await atomicWrite(jobDonePath(this.dataDir, jobId), done);
      }
      return { job: next, done: status === 'done' || status === 'conflict_terminal' || status === 'cancelled' };
    });
  }

  async writeConflict(input) {
    await this.init();
    const now = input.now ?? this.now();
    this.#assertConflictId(input.conflictId);
    if (!Array.isArray(input.sideIds) || input.sideIds.some((id) => typeof id !== 'string')) {
      throw Object.assign(new Error('sideIds 非法'), { code: 'validation_error' });
    }
    if (input.state !== undefined && input.state !== 'reconcile_pending' && input.state !== 'conflict_terminal') {
      throw Object.assign(new Error('conflict marker state 非法'), { code: 'validation_error' });
    }
    const write = () => this.#withConflictLock(input.conflictId, async () => {
      const existing = await readJsonSafe(conflictPath(this.dataDir, input.conflictId), null);
      const conflict = {
        version: 1,
        conflictId: input.conflictId,
        keyHash: input.keyHash,
        sideIds: [...new Set(input.sideIds)],
        state: input.state ?? existing?.state ?? 'reconcile_pending',
        reason: input.reason ?? existing?.reason ?? 'fact_conflict',
        jobId: input.jobId ?? existing?.jobId ?? null,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        sideCount: typeof input.sideCount === 'number' && Number.isFinite(input.sideCount)
          ? Math.max(new Set(input.sideIds).size, Math.trunc(input.sideCount))
          : new Set(input.sideIds).size,
        ...(typeof input.sideIdsHash === 'string' ? { sideIdsHash: input.sideIdsHash } : {}),
        ...(typeof input.truncated === 'boolean' ? { truncated: input.truncated } : {}),
      };
      await atomicWrite(conflictPath(this.dataDir, input.conflictId), conflict, 1024);
      return conflict;
    });
    if (input.lease) {
      const lease = input.lease;
      if (typeof lease.jobId !== 'string' || !/^rj_[0-9a-f]{32}$/.test(lease.jobId)) {
        throw Object.assign(new Error('jobId 非法'), { code: 'validation_error' });
      }
      return this.#locked(lease.jobId, async () => {
        const at = input.now ?? this.now();
        const job = await this.readJob(lease.jobId);
        if (!job || !job.lease || job.status === 'done' || job.status === 'cancelled'
          || job.status === 'conflict_terminal'
          || job.lease.ownerToken !== lease.ownerToken
          || job.lease.fencingToken !== lease.fencingToken
          || !this.leaseLive(job, at)) {
          throw Object.assign(new Error('job lease fencingToken 不匹配或已过期'), { code: 'stale_generation' });
        }
        return write();
      });
    }
    return write();
  }

  async readConflict(conflictId) {
    this.#assertConflictId(conflictId);
    const raw = await readJsonSafe(conflictPath(this.dataDir, conflictId), null);
    return raw && raw.version === 1 && raw.conflictId === conflictId ? raw : null;
  }

  /** 内部取消：仅未终态 job 可取消；重复取消幂等；终态拒绝；lease guard 可选。 */
  async cancelJob({ jobId, reason = 'cancelled', ownerToken, fencingToken, expectedRevision, now }) {
    return this.#locked(jobId, async () => {
      const at = now ?? this.now();
      const job = await this.readJob(jobId);
      if (!job) return { cancelled: false, reason: 'not_found', job: null };
      if (job.status === 'cancelled') return { cancelled: true, duplicate: true, job };
      if (job.status === 'done' || job.status === 'conflict_terminal') {
        return { cancelled: false, reason: 'terminal', job };
      }
      if (ownerToken !== undefined || fencingToken !== undefined) {
        if (!job.lease || job.lease.ownerToken !== ownerToken
          || job.lease.fencingToken !== fencingToken) {
          throw Object.assign(new Error('job lease fencingToken 不匹配'), { code: 'stale_generation' });
        }
      }
      if (expectedRevision !== undefined && (Number(job.revision) || 0) !== expectedRevision) {
        throw Object.assign(new Error('job revision 不匹配'), { code: 'stale_generation' });
      }
      const next = {
        ...job,
        revision: (Number(job.revision) || 0) + 1,
        status: 'cancelled',
        outcome: 'cancelled',
        result: { outcome: 'cancelled', outboxId: null, reason: typeof reason === 'string' ? reason : 'cancelled' },
        lease: job.lease ? { ...job.lease, leaseUntil: 0, heartbeatAt: at } : null,
        updatedAt: at,
      };
      await atomicWrite(jobPath(this.dataDir, jobId), next);
      const done = {
        version: 1,
        kind: 'reconcile_job_done',
        jobId,
        dedupeKey: job.dedupeKey,
        kindOfJob: job.kind,
        status: 'cancelled',
        outcome: 'cancelled',
        result: next.result,
        evidenceHash: job.evidenceHash ?? null,
        reopenCondition: null,
        finishedAt: at,
        createdAt: job.createdAt,
        updatedAt: at,
        expiresAt: at + JOB_DONE_RETENTION_MS,
      };
      await atomicWrite(jobDonePath(this.dataDir, jobId), done);
      return { cancelled: true, duplicate: false, job: next };
    });
  }

  async listConflicts() {
    const entries = await readdir(this.paths.conflictsDir, { withFileTypes: true }).catch(() => []);
    const conflicts = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const raw = await readJsonSafe(join(this.paths.conflictsDir, entry.name), null);
      if (raw && raw.version === 1) conflicts.push(raw);
    }
    conflicts.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || String(a.conflictId).localeCompare(String(b.conflictId)));
    return conflicts;
  }

  async counts(now = this.now()) {
    const jobs = await this.listJobs();
    const counts = {
      pending: 0, leased: 0, blocked: 0, conflictTerminal: 0, done: 0, cancelled: 0,
    };
    for (const job of jobs) {
      if (job.status === 'pending') counts.pending += 1;
      else if (job.status === 'leased') counts.leased += 1;
      else if (job.status === 'blocked') counts.blocked += 1;
      else if (job.status === 'conflict_terminal') counts.conflictTerminal += 1;
      else if (job.status === 'done') counts.done += 1;
      else if (job.status === 'cancelled') counts.cancelled += 1;
    }
    const conflicts = await this.listConflicts();
    const conflictCounts = {
      pending: conflicts.filter((c) => c.state === 'reconcile_pending').length,
      terminal: conflicts.filter((c) => c.state === 'conflict_terminal').length,
    };
    void now;
    return { jobs: counts, conflicts: conflictCounts };
  }

  async cleanup(now = this.now()) {
    return this.#withStoreLock(async () => {
      let removed = 0;
      const warnings = [];
      // 所有删除都在对应 job/conflict 跨进程锁内重新读取并 re-validate，避免扫描后到持锁前状态被改写。
      const entries = await readdir(this.paths.doneDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const path = join(this.paths.doneDir, entry.name);
        const raw = await readJsonSafe(path, null);
        if (!raw) continue;
        const jobId = typeof raw.jobId === 'string' ? raw.jobId : null;
        if (!jobId || !/^rj_[0-9a-f]{32}$/.test(jobId)) {
          warnings.push({ code: 'done_job_id_invalid', file: entry.name });
          continue;
        }
        if (entry.name !== `rj_${jobId}.json`) {
          warnings.push({ code: 'done_filename_mismatch', file: entry.name });
          continue;
        }
        if (typeof raw.expiresAt !== 'number' || raw.expiresAt > now) continue;
        await this.#locked(jobId, async () => {
          const fresh = await readJsonSafe(path, null);
          if (!fresh || fresh.jobId !== jobId || typeof fresh.expiresAt !== 'number' || fresh.expiresAt > now) return;
          await rm(path, { force: true });
          removed += 1;
        });
      }
      if (removed > 0) await fsyncDir(this.paths.doneDir);
      const jobs = await this.listJobs();
      for (const job of jobs) {
        if (job.status !== 'done' && job.status !== 'cancelled' && job.status !== 'conflict_terminal') continue;
        if (!/^rj_[0-9a-f]{32}$/.test(String(job.jobId))) continue;
        if (typeof job.expiresAt !== 'number' || job.expiresAt > now) continue;
        await this.#locked(job.jobId, async () => {
          const fresh = await readJsonSafe(jobPath(this.dataDir, job.jobId), null);
          if (!fresh || fresh.jobId !== job.jobId) return;
          if (!['done', 'cancelled', 'conflict_terminal'].includes(fresh.status)) return;
          if (typeof fresh.expiresAt !== 'number' || fresh.expiresAt > now) return;
          await rm(jobPath(this.dataDir, fresh.jobId), { force: true });
          removed += 1;
        });
      }
      const conflictRetentionMs = 30 * 24 * 60 * 60 * 1000;
      const conflictEntries = await readdir(this.paths.conflictsDir, { withFileTypes: true }).catch(() => []);
      for (const entry of conflictEntries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const path = join(this.paths.conflictsDir, entry.name);
        const raw = await readJsonSafe(path, null);
        if (!raw) continue;
        const conflictId = typeof raw.conflictId === 'string' ? raw.conflictId : '';
        try {
          this.#assertConflictId(conflictId);
        } catch {
          warnings.push({ code: 'conflict_id_invalid', file: entry.name });
          continue;
        }
        if (entry.name !== `${conflictId}.json`) {
          warnings.push({ code: 'conflict_filename_mismatch', file: entry.name });
          continue;
        }
        if (raw.state !== 'conflict_terminal') continue;
        const at = typeof raw.updatedAt === 'number' ? raw.updatedAt
          : typeof raw.createdAt === 'number' ? raw.createdAt : null;
        if (at === null || at + conflictRetentionMs > now) continue;
        await this.#withConflictLock(conflictId, async () => {
          const fresh = await readJsonSafe(path, null);
          if (!fresh || fresh.conflictId !== conflictId || fresh.state !== 'conflict_terminal') return;
          const freshAt = typeof fresh.updatedAt === 'number' ? fresh.updatedAt
            : typeof fresh.createdAt === 'number' ? fresh.createdAt : null;
          if (freshAt === null || freshAt + conflictRetentionMs > now) return;
          await rm(path, { force: true });
          removed += 1;
        });
      }
      return { removed, ...(warnings.length > 0 ? { warnings, invalid: warnings.length } : {}) };
    });
  }
}

export async function openReconcileJobStore(options) {
  const store = new ReconcileJobStore(options);
  await store.init();
  return store;
}

/** 测试/内部 helper：确定性小 id（无正文）。 */
export function randomConflictId() {
  return `cf_${randomBytes(16).toString('hex')}`;
}

export async function readConflictMarker(dataDir, conflictId) {
  return readJsonSafe(conflictPath(dataDir, conflictId), null);
}

export async function readJobRaw(dataDir, jobId) {
  try {
    const text = await readFile(jobPath(dataDir, jobId), 'utf8');
    return JSON.parse(text);
  } catch {
    return null;
  }
}
