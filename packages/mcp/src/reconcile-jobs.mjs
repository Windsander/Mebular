// C2.1 paged reconcile job / conflict marker 持久化（仅 IDs/hashes/enums/counters/timestamps/cursor）。
// 位置：<dataDir>/reconcile/{jobs,conflicts,done}/；目录 0700、文件 0600。

import { randomBytes } from 'node:crypto';
import { readdir, readFile, rm, open, rename, chmod } from 'node:fs/promises';
import { dirname, join } from 'node:path';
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
} from './reconcile-safe-lock.mjs';
import { factConflictIdFor } from './fact-resolve.mjs';
import {
  RECONCILE_CONFIDENCES,
  RECONCILE_FALLBACK_REASONS,
  RECONCILE_INPUT_RELATIONS,
  RECONCILE_OUTPUT_RELATIONS,
  RECONCILE_RATIONALE_CODES,
  isPlannerAdvisoryJobKind,
} from '@mebular/memory-runtime';
import {
  FACT_CONFLICT_HEX64_RE,
  FACT_CONFLICT_ID_RE,
  FACT_CONFLICT_MARKER_MAX_BYTES,
  FACT_CONFLICT_MARKER_PARAM_RE,
  FACT_CONFLICT_MARKER_REASON,
  FACT_CONFLICT_SIDE_ID_RE,
  buildFactConflictMarker,
  factConflictSideIdsHash,
} from './fact-conflict-contract.mjs';
import { isFactConflictMarkerShape } from './fact-conflict-shape.mjs';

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
export const MAX_JOB_PLANNER_BYTES = 512;
export const MAX_JOB_DONE_BYTES = 2048;
export const MAX_JOB_FILE_BYTES = 4096;
export const PLANNER_POLICY_VERSION = 1;
export const QUIESCE_WINDOW_LEGACY = 'c1_rotation_legacy';

const HEX64 = /^[0-9a-f]{64}$/;
const JOB_ID_RE = /^rj_[0-9a-f]{32}$/;
const PLANNER_AUDIT_KEYS = new Set([
  'v', 'gate', 'status', 'attemptKeyHash', 'reason', 'source', 'relation', 'result',
  'confidence', 'rationale', 'calls', 'queueWaitMs', 'latencyMs', 'at', 'advisoryMismatch',
]);
const PLANNER_SOURCES = new Set(['none', 'heuristic', 'local', 'api', 'host']);

/** Validate compact planner audit schema + canonical ≤512B. Throws validation_error. */
export function assertValidPlannerAudit(planner) {
  if (planner === null || planner === undefined) return null;
  if (typeof planner !== 'object' || Array.isArray(planner)) {
    throw Object.assign(new Error('planner 审计必须是对象'), { code: 'validation_error' });
  }
  for (const key of Object.keys(planner)) {
    if (!PLANNER_AUDIT_KEYS.has(key)) {
      throw Object.assign(new Error(`planner 审计含未知字段 ${key}`), { code: 'validation_error' });
    }
  }
  if (planner.v !== 1) throw Object.assign(new Error('planner.v 必须为 1'), { code: 'validation_error' });
  if (!['off', 'heuristic', 'model'].includes(planner.gate)) {
    throw Object.assign(new Error('planner.gate 非法'), { code: 'validation_error' });
  }
  if (!['in_progress', 'completed', 'fallback'].includes(planner.status)) {
    throw Object.assign(new Error('planner.status 非法'), { code: 'validation_error' });
  }
  if (typeof planner.attemptKeyHash !== 'string' || !HEX64.test(planner.attemptKeyHash)) {
    throw Object.assign(new Error('planner.attemptKeyHash 必须 64hex'), { code: 'validation_error' });
  }
  if (planner.reason !== undefined && planner.reason !== null
    && !RECONCILE_FALLBACK_REASONS.includes(planner.reason)) {
    throw Object.assign(new Error('planner.reason 不在冻结枚举内'), { code: 'validation_error' });
  }
  if (!PLANNER_SOURCES.has(planner.source)) {
    throw Object.assign(new Error('planner.source 非法'), { code: 'validation_error' });
  }
  if (planner.relation !== undefined && planner.relation !== null
    && !RECONCILE_INPUT_RELATIONS.includes(planner.relation)) {
    throw Object.assign(new Error('planner.relation 非法'), { code: 'validation_error' });
  }
  if (planner.result !== undefined && planner.result !== null
    && !RECONCILE_OUTPUT_RELATIONS.includes(planner.result)) {
    throw Object.assign(new Error('planner.result 非法'), { code: 'validation_error' });
  }
  if (planner.confidence !== undefined && planner.confidence !== null
    && !RECONCILE_CONFIDENCES.includes(planner.confidence)) {
    throw Object.assign(new Error('planner.confidence 非法'), { code: 'validation_error' });
  }
  if (planner.rationale !== undefined && planner.rationale !== null
    && !RECONCILE_RATIONALE_CODES.includes(planner.rationale)) {
    throw Object.assign(new Error('planner.rationale 非法'), { code: 'validation_error' });
  }
  if (planner.calls !== 0 && planner.calls !== 1) {
    throw Object.assign(new Error('planner.calls 必须为 0/1'), { code: 'validation_error' });
  }
  for (const field of ['queueWaitMs', 'latencyMs', 'at']) {
    if (typeof planner[field] !== 'number' || !Number.isFinite(planner[field]) || planner[field] < 0) {
      throw Object.assign(new Error(`planner.${field} 必须是非负有限数字`), { code: 'validation_error' });
    }
  }
  if (planner.advisoryMismatch !== undefined && typeof planner.advisoryMismatch !== 'boolean') {
    throw Object.assign(new Error('planner.advisoryMismatch 必须是布尔值'), { code: 'validation_error' });
  }
  const canonical = canonicalJson(planner);
  const canonicalBytes = Buffer.byteLength(canonical, 'utf8');
  const jsonBytes = Buffer.byteLength(JSON.stringify(planner), 'utf8');
  if (canonicalBytes > MAX_JOB_PLANNER_BYTES || jsonBytes > MAX_JOB_PLANNER_BYTES) {
    throw Object.assign(new Error('planner 审计超过 512B'), { code: 'validation_error', details: { maxBytes: MAX_JOB_PLANNER_BYTES } });
  }
  return planner;
}

function normalizeJobOptionsForCreate(kind, input) {
  const raw = input?.options && typeof input.options === 'object' ? input.options : {};
  const pageSize = Math.max(1, Math.min(1000, Number(raw.pageSize) || 100));
  if (kind === 'fact_conflict') {
    if (input.legacyFactPolicy === true) {
      return { allowPlanner: raw.allowPlanner === true, pageSize };
    }
    const policyVersion = raw.plannerPolicyVersion;
    if (policyVersion === PLANNER_POLICY_VERSION) {
      const allowPlanner = raw.allowPlanner === false ? false : true;
      return { allowPlanner, plannerPolicyVersion: PLANNER_POLICY_VERSION, pageSize };
    }
    // Missing/<1 legacy C2.2 policy (including allowPlanner:false) normalizes to true+policyVersion 1.
    return { allowPlanner: true, plannerPolicyVersion: PLANNER_POLICY_VERSION, pageSize };
  }
  const options = {
    allowPlanner: false,
    pageSize,
  };
  if (raw.quiesceWindow !== undefined) {
    if (raw.quiesceWindow !== QUIESCE_WINDOW_LEGACY) {
      throw Object.assign(new Error('quiesceWindow 非法'), { code: 'validation_error' });
    }
    options.quiesceWindow = QUIESCE_WINDOW_LEGACY;
  }
  void isPlannerAdvisoryJobKind;
  return options;
}

function normalizeJobOptionsPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw Object.assign(new Error('job options patch 非法'), { code: 'validation_error' });
  }
  const out = {};
  for (const key of Object.keys(patch)) {
    if (!['pageSize', 'quiesceWindow', 'allowPlanner', 'plannerPolicyVersion', 'evidenceHash'].includes(key)) {
      throw Object.assign(new Error(`job options 未知字段 ${key}`), { code: 'validation_error' });
    }
  }
  if (patch.pageSize !== undefined) {
    if (!Number.isInteger(patch.pageSize) || patch.pageSize < 1 || patch.pageSize > 1000) {
      throw Object.assign(new Error('pageSize 必须在 1..1000'), { code: 'validation_error' });
    }
    out.pageSize = patch.pageSize;
  }
  if (patch.quiesceWindow !== undefined) {
    if (patch.quiesceWindow !== null && patch.quiesceWindow !== QUIESCE_WINDOW_LEGACY) {
      throw Object.assign(new Error('quiesceWindow 非法'), { code: 'validation_error' });
    }
    out.quiesceWindow = patch.quiesceWindow;
  }
  if (patch.allowPlanner !== undefined) {
    if (typeof patch.allowPlanner !== 'boolean') {
      throw Object.assign(new Error('allowPlanner 必须是布尔值'), { code: 'validation_error' });
    }
    out.allowPlanner = patch.allowPlanner;
  }
  if (patch.plannerPolicyVersion !== undefined) {
    if (patch.plannerPolicyVersion !== PLANNER_POLICY_VERSION) {
      throw Object.assign(new Error('plannerPolicyVersion 非法'), { code: 'validation_error' });
    }
    out.plannerPolicyVersion = PLANNER_POLICY_VERSION;
  }
  if (patch.evidenceHash !== undefined) {
    if (typeof patch.evidenceHash !== 'string' || !HEX64.test(patch.evidenceHash)) {
      throw Object.assign(new Error('evidenceHash 必须是 64hex'), { code: 'validation_error' });
    }
    out.evidenceHash = patch.evidenceHash;
  }
  return out;
}

function withoutInProgressPlanner(job, plannerAuditFailed = false) {
  if (!job || !job.planner) return job;
  if (plannerAuditFailed || job.planner.status === 'in_progress') {
    const next = { ...job };
    delete next.planner;
    return next;
  }
  return job;
}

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

async function atomicWrite(path, value, maxBytes = MAX_JOB_FILE_BYTES) {
  const text = JSON.stringify(value);
  const canonicalText = canonicalJson(value);
  if (Buffer.byteLength(text, 'utf8') > maxBytes
    || Buffer.byteLength(canonicalText, 'utf8') > maxBytes) {
    throw Object.assign(new Error('reconcile 元数据超过硬上限'), {
      code: 'validation_error',
      details: { maxBytes },
    });
  }
  await ensurePrivateDir(dirname(path));
  const tmp = join(dirname(path), `.tmp-${randomBytes(8).toString('hex')}`);
  try {
    const handle = await open(tmp, 'w', 0o600);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tmp, 0o600).catch(() => undefined);
    await rename(tmp, path);
    await chmod(path, 0o600).catch(() => undefined);
    await fsyncDir(dirname(path));
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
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
    return this.#withStoreLock(() => this.createOrGetJobUnlocked(input));
  }

  async createOrGetJobUnlocked(input, nowOverride) {
    if (!JOB_KINDS.has(input.kind)) throw Object.assign(new Error('job kind 非法'), { code: 'validation_error' });
    if (input.scopeHash !== undefined && input.scopeHash !== null && !HEX64.test(input.scopeHash)) {
      throw Object.assign(new Error('scopeHash 非法'), { code: 'validation_error' });
    }
    if (input.evidenceHash !== undefined && input.evidenceHash !== null && !HEX64.test(input.evidenceHash)) {
      throw Object.assign(new Error('evidenceHash 非法'), { code: 'validation_error' });
    }
    if (input.kind === 'fact_conflict' && input.legacyFactPolicy !== true
      && (typeof input.evidenceHash !== 'string' || !HEX64.test(input.evidenceHash))) {
      throw Object.assign(new Error('fact_conflict evidenceHash 必须为非空 64hex'), { code: 'validation_error' });
    }
    const options = normalizeJobOptionsForCreate(input.kind, input);
    const dedupeKey = jobDedupeKey(input);
    const jobId = jobIdOf(dedupeKey);
    return this.#locked(jobId, async () => {
      const existing = await this.readJob(jobId);
      if (existing && existing.status !== 'done' && existing.status !== 'cancelled'
        && existing.status !== 'conflict_terminal') {
        return { job: existing, reused: true };
      }
      const done = await this.readDone(jobId);
      const now = nowOverride ?? this.now();
      const forceRepair = input.forceRepair === true;
      if (!forceRepair && done && done.outcome === 'completed' && typeof done.expiresAt === 'number' && done.expiresAt > now) {
        return { job: existing ?? null, done, reused: true, completed: true };
      }
      if (!forceRepair && done && done.outcome === 'conflict_terminal'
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
        options,
        lastError: null,
        outcome: null,
        result: null,
        reopenCondition: input.reopenCondition ?? null,
      };
      await atomicWrite(jobPath(this.dataDir, jobId), job);
      return { job, reused: false };
    });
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

  async updateJob({ jobId, ownerToken, fencingToken, expectedRevision, cursor, phase, status, lastError, notBefore, reopenCondition, now, plannerAuditFailed = false }) {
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
      let next = {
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
      next = withoutInProgressPlanner(next, plannerAuditFailed);
      await atomicWrite(jobPath(this.dataDir, jobId), next);
      return next;
    });
  }

  async rescheduleJob({
    jobId, ownerToken, fencingToken, expectedRevision, code, retryable, notBefore, now,
    barrierRepairRequired = false, plannerAuditFailed = false,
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
      let next = {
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
      next = withoutInProgressPlanner(next, plannerAuditFailed);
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
    plannerAuditFailed = false,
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
      let next = {
        ...job,
        revision: (Number(job.revision) || 0) + 1,
        status,
        phase,
        outcome: finalOutcome,
        result: result ?? null,
        reopenCondition: reopenCondition ?? (conflictTerminal ? (job.reopenCondition ?? null) : null),
        updatedAt: at,
      };
      next = withoutInProgressPlanner(next, plannerAuditFailed);
      let donePlanner = null;
      if (next.planner && (next.planner.status === 'completed' || next.planner.status === 'fallback')) {
        donePlanner = assertValidPlannerAudit(next.planner);
      } else if (next.planner) {
        delete next.planner;
      }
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
          ...(donePlanner ? { planner: donePlanner } : {}),
        };
        await atomicWrite(jobDonePath(this.dataDir, jobId), done, MAX_JOB_DONE_BYTES);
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
      let next = {
        ...job,
        revision: (Number(job.revision) || 0) + 1,
        status: 'cancelled',
        outcome: 'cancelled',
        result: { outcome: 'cancelled', outboxId: null, reason: typeof reason === 'string' ? reason : 'cancelled' },
        lease: job.lease ? { ...job.lease, leaseUntil: 0, heartbeatAt: at } : null,
        updatedAt: at,
      };
      next = withoutInProgressPlanner(next, true);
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
      await atomicWrite(jobDonePath(this.dataDir, jobId), done, MAX_JOB_DONE_BYTES);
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

  async updateJobOptions({ jobId, ownerToken, fencingToken, patch, now }) {
    const patchOptions = normalizeJobOptionsPatch(patch);
    return this.#locked(jobId, async () => {
      const at = now ?? this.now();
      const job = await this.readJob(jobId);
      if (!job) throw Object.assign(new Error('job 不存在'), { code: 'not_found' });
      if (job.status === 'done' || job.status === 'cancelled' || job.status === 'conflict_terminal') {
        throw Object.assign(new Error('job 已终态'), { code: 'stale_generation' });
      }
      if (ownerToken !== undefined || fencingToken !== undefined) {
        if (!job.lease || job.lease.ownerToken !== ownerToken || job.lease.fencingToken !== fencingToken) {
          throw Object.assign(new Error('job lease fencingToken 不匹配'), { code: 'stale_generation' });
        }
        if (!(at < job.lease.leaseUntil)) {
          throw Object.assign(new Error('job lease 已过期'), { code: 'stale_generation' });
        }
      } else if (this.leaseLive(job, at)) {
        return { ok: false, job, changed: false, reason: 'lease_live' };
      }
      const current = job.options && typeof job.options === 'object' ? job.options : {};
      const nextOptions = { ...current };
      let warning = null;
      let evidenceHashPatch;
      for (const [key, value] of Object.entries(patchOptions)) {
        if (key === 'evidenceHash') {
          if (job.kind !== 'legacy_outbox'
            || (job.options?.quiesceWindow !== QUIESCE_WINDOW_LEGACY
              && nextOptions.quiesceWindow !== QUIESCE_WINDOW_LEGACY)) {
            throw Object.assign(new Error('evidenceHash 仅允许 legacy_outbox quiesce 绑定'), { code: 'validation_error' });
          }
          evidenceHashPatch = value;
          continue;
        }
        if (key === 'allowPlanner'
          && current.plannerPolicyVersion === PLANNER_POLICY_VERSION
          && current.allowPlanner !== value) {
          // Reused policyVersion 1 cannot downgrade/change allowPlanner (unless explicit new job).
          warning = 'planner_policy_version1_options_immutable';
          continue;
        }
        if (value === null) delete nextOptions[key];
        else nextOptions[key] = value;
        if (key === 'allowPlanner') {
          // quiesce/authority jobs remain non-advisory.
          nextOptions.allowPlanner = isPlannerAdvisoryJobKind(job.kind) && value === true;
        }
      }
      if (!isPlannerAdvisoryJobKind(job.kind)) {
        nextOptions.allowPlanner = false;
        if (nextOptions.plannerPolicyVersion !== undefined) delete nextOptions.plannerPolicyVersion;
      }
      const next = {
        ...job,
        ...(evidenceHashPatch !== undefined ? { evidenceHash: evidenceHashPatch } : {}),
        revision: (Number(job.revision) || 0) + 1,
        options: nextOptions,
        updatedAt: at,
      };
      await atomicWrite(jobPath(this.dataDir, jobId), next);
      return { ok: true, job: next, changed: true, ...(warning ? { warning } : {}) };
    });
  }

  async updateJobPlanner({ jobId, ownerToken, fencingToken, planner, now }) {
    const validated = assertValidPlannerAudit(planner);
    return this.#locked(jobId, async () => {
      const at = now ?? this.now();
      const job = await this.readJob(jobId);
      if (!job || !job.lease) throw Object.assign(new Error('job 不存在'), { code: 'not_found' });
      if (job.status === 'done' || job.status === 'cancelled' || job.status === 'conflict_terminal') {
        throw Object.assign(new Error('job 已终态'), { code: 'stale_generation' });
      }
      if (job.lease.ownerToken !== ownerToken || job.lease.fencingToken !== fencingToken) {
        throw Object.assign(new Error('job lease fencingToken 不匹配'), { code: 'stale_generation' });
      }
      if (!(at < job.lease.leaseUntil)) {
        throw Object.assign(new Error('job lease 已过期'), { code: 'stale_generation' });
      }
      const next = {
        ...job,
        revision: (Number(job.revision) || 0) + 1,
        updatedAt: at,
      };
      if (validated === null) delete next.planner;
      else next.planner = validated;
      await atomicWrite(jobPath(this.dataDir, jobId), next, MAX_JOB_FILE_BYTES);
      return { ok: true, job: next };
    });
  }

  async updateConflictMarkerState({ conflictId, fromState = 'reconcile_pending', toState = 'conflict_terminal', reason = 'conflict_resolved', now }) {
    await this.init();
    this.#assertConflictId(conflictId);
    if (fromState !== 'reconcile_pending' || toState !== 'conflict_terminal' || reason !== 'conflict_resolved') {
      throw Object.assign(new Error('updateConflictMarkerState 仅允许 pending→terminal conflict_resolved'), { code: 'validation_error' });
    }
    return this.#withConflictLock(conflictId, async () => {
      const at = now ?? this.now();
      const path = conflictPath(this.dataDir, conflictId);
      const existing = await readJsonSafe(path, null);
      if (!existing) return { marker: null, changed: false, noOp: true, warning: 'conflict_marker_missing' };
      if (existing.conflictId !== conflictId) {
        return { marker: existing, changed: false, noOp: true, warning: 'conflict_marker_id_mismatch' };
      }
      if (existing.state === 'conflict_terminal') {
        return { marker: existing, changed: false, noOp: true, warning: null };
      }
      if (existing.state !== 'reconcile_pending') {
        return { marker: existing, changed: false, noOp: true, warning: 'conflict_marker_state_invalid' };
      }
      if (!isFactConflictMarkerShape(existing) || existing.sideIds.length === 0) {
        return { marker: existing, changed: false, noOp: true, warning: 'legacy_conflict_marker_ignored' };
      }
      const next = {
        ...existing,
        state: 'conflict_terminal',
        reason: 'conflict_resolved',
        updatedAt: at,
      };
      const jsonBytes = Buffer.byteLength(JSON.stringify(next), 'utf8');
      const canonicalBytes = Buffer.byteLength(canonicalJson(next), 'utf8');
      if (jsonBytes > FACT_CONFLICT_MARKER_MAX_BYTES || canonicalBytes > FACT_CONFLICT_MARKER_MAX_BYTES) {
        throw Object.assign(new Error('conflict marker 超过 1024B'), { code: 'validation_error' });
      }
      await atomicWrite(path, next, FACT_CONFLICT_MARKER_MAX_BYTES);
      return { marker: next, changed: true, noOp: false, warning: null };
    });
  }

  async writeConflictResolverMarker(input = {}) {
    await this.init();
    const at = input.now ?? this.now();
    const resolver = (input.resolver && typeof input.resolver === 'object') ? input.resolver : input;
    const action = resolver.action ?? input.action ?? null;
    const markerState = resolver.markerState ?? input.markerState ?? null;
    const lease = input.lease && typeof input.lease === 'object'
      ? input.lease
      : (input.job?.lease && typeof input.job.lease === 'object' ? input.job.lease : null);
    const jobId = input.jobId ?? lease?.jobId ?? input.job?.jobId ?? resolver.jobId ?? null;
    if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId)) {
      throw Object.assign(new Error('resolver marker jobId 非法'), { code: 'validation_error' });
    }
    if (action === 'no_op' || (action === null && markerState === 'none')) {
      return { changed: false, noOp: true, marker: null };
    }
    if (action === 'clear_conflict_marker') {
      const targetId = resolver.conflictId ?? input.conflictId;
      this.#assertConflictId(targetId);
      const doWrite = async () => {
        return this.#withConflictLock(targetId, async () => {
          const path = conflictPath(this.dataDir, targetId);
          const existing = await readJsonSafe(path, null);
          if (!existing) return { changed: false, noOp: true, marker: null, warning: 'conflict_marker_missing' };
          if (existing.conflictId !== targetId) {
            throw Object.assign(new Error('conflict marker conflictId mismatch'), { code: 'validation_error' });
          }
          if (existing.state === 'conflict_terminal') {
            return { changed: false, noOp: true, marker: existing, warning: null };
          }
          if (existing.state !== 'reconcile_pending' || !isFactConflictMarkerShape(existing)
            || existing.sideIds.length === 0) {
            throw Object.assign(new Error('legacy/invalid conflict marker rejected'), { code: 'validation_error' });
          }
          if (!(await this.#resolverLeaseValid(jobId, lease, at))) {
            throw Object.assign(new Error('job lease fencingToken 不匹配或已过期'), { code: 'stale_generation' });
          }
          const next = {
            version: existing.version,
            conflictId: existing.conflictId,
            keyHash: existing.keyHash,
            sideIds: [...existing.sideIds],
            state: 'conflict_terminal',
            reason: 'conflict_resolved',
            jobId,
            createdAt: existing.createdAt,
            updatedAt: at,
            sideCount: existing.sideCount,
            truncated: existing.truncated,
            sideIdsHash: existing.sideIdsHash,
          };
          if (!isFactConflictMarkerShape(next)) {
            throw Object.assign(new Error('conflict marker 非法'), { code: 'validation_error' });
          }
          await atomicWrite(path, next, FACT_CONFLICT_MARKER_MAX_BYTES);
          return { changed: true, noOp: false, marker: next };
        });
      };
      if (lease) {
        return this.#locked(jobId, async () => {
          if (!(await this.#resolverLeaseValid(jobId, lease, at))) {
            throw Object.assign(new Error('job lease fencingToken 不匹配或已过期'), { code: 'stale_generation' });
          }
          return doWrite();
        });
      }
      return doWrite();
    }
    // mark_conflict_pending / mark_conflict_terminal
    let state;
    let reason;
    if (action === 'mark_conflict_pending' || (action === null && markerState === 'pending')) {
      state = 'reconcile_pending';
      reason = typeof input.reason === 'string' ? input.reason : 'fact_conflict';
    } else if (action === 'mark_conflict_terminal' || (action === null && markerState === 'terminal')) {
      state = 'conflict_terminal';
      reason = typeof input.reason === 'string' ? input.reason : FACT_CONFLICT_MARKER_REASON;
    } else {
      throw Object.assign(new Error('resolver action 非法'), { code: 'validation_error' });
    }
    if (typeof reason !== 'string' || !FACT_CONFLICT_MARKER_PARAM_RE.test(reason)) {
      throw Object.assign(new Error('reason 非法'), { code: 'validation_error' });
    }
    const conflictId = resolver.conflictId ?? input.conflictId;
    const keyHash = resolver.keyHash ?? input.keyHash;
    const sideIds = resolver.sideIds ?? input.sideIds;
    const sideCount = resolver.sideCount ?? input.sideCount;
    const truncated = resolver.truncated ?? input.truncated;
    const sideIdsHash = resolver.sideIdsHash ?? input.sideIdsHash;
    if (typeof conflictId !== 'string' || !FACT_CONFLICT_ID_RE.test(conflictId)) {
      throw Object.assign(new Error('conflictId 非法'), { code: 'validation_error' });
    }
    if (typeof keyHash !== 'string' || !FACT_CONFLICT_HEX64_RE.test(keyHash)) {
      throw Object.assign(new Error('keyHash 非法'), { code: 'validation_error' });
    }
    if (!Array.isArray(sideIds) || sideIds.length < 2 || sideIds.length > 64
      || !Number.isInteger(sideCount) || sideCount < 2 || sideCount > 64
      || truncated !== (sideCount > sideIds.length)
      || sideIdsHash !== factConflictSideIdsHash(sideIds)) {
      throw Object.assign(new Error('resolver sides 非法/非最大前缀'), { code: 'validation_error' });
    }
    let prev = null;
    for (const id of sideIds) {
      if (typeof id !== 'string' || !FACT_CONFLICT_SIDE_ID_RE.test(id) || id.startsWith('ob_')) {
        throw Object.assign(new Error('sideId 非法'), { code: 'validation_error' });
      }
      if (prev !== null && !(prev < id)) {
        throw Object.assign(new Error('sideIds 必须排序唯一'), { code: 'validation_error' });
      }
      prev = id;
    }
    const doWrite = async () => {
      return this.#withConflictLock(conflictId, async () => {
        const path = conflictPath(this.dataDir, conflictId);
        const existing = await readJsonSafe(path, null);
        if (!(await this.#resolverLeaseValid(jobId, lease, at))) {
          throw Object.assign(new Error('job lease fencingToken 不匹配或已过期'), { code: 'stale_generation' });
        }
        const createdAt = typeof existing?.createdAt === 'number' ? existing.createdAt : at;
        let built = {
          version: 1,
          conflictId,
          keyHash,
          sideIds: [...sideIds],
          state,
          reason,
          jobId,
          createdAt,
          updatedAt: at,
          sideCount,
          truncated,
          sideIdsHash,
        };
        // Untruncated normal branch: verify the C2.2 builder yields identical fields (no
        // projection/truncation). Truncated branch: resolver carries only the max prefix;
        // validate structural/prefix/hash/size invariants against the frozen C2.2 contract.
        if (!truncated && sideCount === sideIds.length) {
          try {
            const rebuilt = buildFactConflictMarker({
              conflictId,
              keyHash,
              jobId,
              reason,
              state,
              sideIds,
              createdAt,
              updatedAt: at,
            });
            if (rebuilt.sideCount !== sideCount || rebuilt.truncated !== false
              || rebuilt.sideIdsHash !== sideIdsHash || rebuilt.sideIds.length !== sideIds.length
              || rebuilt.sideIds.some((id, index) => id !== sideIds[index])) {
              throw Object.assign(new Error('resolver sides 与 C2.2 marker builder 不一致'), { code: 'validation_error' });
            }
            built = rebuilt;
          } catch (error) {
            if (error?.code === 'validation_error') throw error;
            throw Object.assign(new Error(error?.code ?? 'fact_conflict_marker_invalid'), {
              code: 'validation_error', cause: error,
            });
          }
        }
        if (truncated) {
          // Exact maximal-prefix proof: either full sorted sideIds (validated against canonical
          // conflictId + C2.2 builder exact rebuild) or compact daemon-HMAC sideProof attesting
          // the actual immediate successor + full-set hash/conflictId (used when full list would
          // exceed the 8192B response cap). No heuristics / no bare nextSideId.
          const fullSideIds = resolver.fullSideIds ?? input.fullSideIds ?? null;
          const sideProof = resolver.sideProof ?? input.sideProof ?? null;
          let omittedNextSideId = null;
          if (Array.isArray(fullSideIds)) {
            if (fullSideIds.length !== sideCount
              || fullSideIds.some((id) => typeof id !== 'string' || !FACT_CONFLICT_SIDE_ID_RE.test(id) || id.startsWith('ob_'))
              || new Set(fullSideIds).size !== fullSideIds.length
              || fullSideIds.some((id, index) => index > 0 && !(fullSideIds[index - 1] < id))
              || sideIds.length >= fullSideIds.length
              || sideIds.some((id, index) => fullSideIds[index] !== id)
              || factConflictIdFor(keyHash, fullSideIds) !== conflictId) {
              throw Object.assign(new Error('resolver truncated 缺少/非法 fullSideIds/conflictId 绑定'), { code: 'validation_error' });
            }
            const declaredNext = resolver.nextSideId ?? input.nextSideId ?? null;
            if (declaredNext !== null && declaredNext !== fullSideIds[sideIds.length]) {
              throw Object.assign(new Error('resolver nextSideId 与 fullSideIds 实际后继不一致'), { code: 'validation_error' });
            }
            let exact;
            try {
              exact = buildFactConflictMarker({
                conflictId, keyHash, jobId, reason, state, sideIds: fullSideIds, createdAt, updatedAt: at,
              });
            } catch {
              throw Object.assign(new Error('resolver fullSideIds builder 重建失败'), { code: 'validation_error' });
            }
            if (exact.truncated !== truncated || exact.sideCount !== sideCount
              || exact.sideIdsHash !== sideIdsHash || exact.sideIds.length !== sideIds.length
              || exact.sideIds.some((id, index) => id !== sideIds[index])) {
              throw Object.assign(new Error('resolver truncated prefix 非 C2.2 最大前缀'), { code: 'validation_error' });
            }
            omittedNextSideId = fullSideIds[sideIds.length];
          } else if (sideProof && typeof sideProof === 'object' && !Array.isArray(sideProof)) {
            const proofKeys = Object.keys(sideProof).sort().join(',');
            if (proofKeys !== 'conflictId,fullSideIdsHash,keyHash,mac,nextSideId,prefixSideIdsHash,sideCount,v'
              || sideProof.v !== 1 || sideProof.keyHash !== keyHash
              || sideProof.conflictId !== conflictId || sideProof.sideCount !== sideCount
              || sideProof.prefixSideIdsHash !== sideIdsHash
              || typeof sideProof.fullSideIdsHash !== 'string' || !HEX64.test(sideProof.fullSideIdsHash)
              || typeof sideProof.mac !== 'string' || !HEX64.test(sideProof.mac)
              || typeof sideProof.nextSideId !== 'string' || !FACT_CONFLICT_SIDE_ID_RE.test(sideProof.nextSideId)
              || sideProof.nextSideId.startsWith('ob_') || !(sideIds[sideIds.length - 1] < sideProof.nextSideId)) {
              throw Object.assign(new Error('resolver sideProof 非法'), { code: 'validation_error' });
            }
            const proofKey = input.sideProofKey ?? resolver.sideProofKey ?? null;
            if (typeof proofKey !== 'string' || proofKey.length < 16) {
              throw Object.assign(new Error('resolver sideProof 缺少验证 key'), { code: 'validation_error' });
            }
            const proofPayload = {
              v: 1, keyHash: sideProof.keyHash, conflictId: sideProof.conflictId,
              sideCount: sideProof.sideCount, prefixSideIdsHash: sideProof.prefixSideIdsHash,
              nextSideId: sideProof.nextSideId, fullSideIdsHash: sideProof.fullSideIdsHash,
            };
            const expectedMac = (await import('node:crypto')).createHmac('sha256', proofKey)
              .update(canonicalJson(proofPayload), 'utf8').digest('hex');
            if (expectedMac !== sideProof.mac) {
              throw Object.assign(new Error('resolver sideProof MAC 不匹配'), { code: 'validation_error' });
            }
            const declaredNext = resolver.nextSideId ?? input.nextSideId ?? null;
            if (declaredNext !== null && declaredNext !== sideProof.nextSideId) {
              throw Object.assign(new Error('resolver nextSideId 与 sideProof 不一致'), { code: 'validation_error' });
            }
            omittedNextSideId = sideProof.nextSideId;
          } else {
            throw Object.assign(new Error('resolver truncated 缺少 fullSideIds/sideProof 证明'), { code: 'validation_error' });
          }
          const nextSideIds = [...sideIds, omittedNextSideId];
          const nextTruncated = sideCount > nextSideIds.length;
          const hypothetical = {
            version: 1, conflictId, keyHash, sideIds: nextSideIds, state, reason, jobId,
            createdAt, updatedAt: at, sideCount, truncated: nextTruncated,
            sideIdsHash: factConflictSideIdsHash(nextSideIds),
          };
          const hypJson = Buffer.byteLength(JSON.stringify(hypothetical), 'utf8');
          const hypCanonical = Buffer.byteLength(canonicalJson(hypothetical), 'utf8');
          if (hypJson <= FACT_CONFLICT_MARKER_MAX_BYTES && hypCanonical <= FACT_CONFLICT_MARKER_MAX_BYTES) {
            throw Object.assign(new Error('resolver truncated prefix 非 C2.2 最大前缀'), { code: 'validation_error' });
          }
        }
        if (existing && existing.state === state
          && existing.conflictId === built.conflictId
          && existing.keyHash === built.keyHash
          && existing.reason === built.reason
          && existing.jobId === built.jobId
          && existing.sideCount === built.sideCount
          && existing.truncated === built.truncated
          && existing.sideIdsHash === built.sideIdsHash
          && Array.isArray(existing.sideIds)
          && existing.sideIds.length === built.sideIds.length
          && existing.sideIds.every((id, index) => id === built.sideIds[index])) {
          return { changed: false, noOp: true, marker: existing };
        }
        if (!isFactConflictMarkerShape(built)) {
          throw Object.assign(new Error('resolver marker shape 非法'), { code: 'validation_error' });
        }
        const jsonBytes = Buffer.byteLength(JSON.stringify(built), 'utf8');
        const canonicalBytes = Buffer.byteLength(canonicalJson(built), 'utf8');
        if (jsonBytes > FACT_CONFLICT_MARKER_MAX_BYTES || canonicalBytes > FACT_CONFLICT_MARKER_MAX_BYTES) {
          throw Object.assign(new Error('resolver marker 超过 1024B'), { code: 'validation_error' });
        }
        await atomicWrite(path, built, FACT_CONFLICT_MARKER_MAX_BYTES);
        return { changed: true, noOp: false, marker: built };
      });
    };
    if (lease) {
      return this.#locked(jobId, async () => {
        if (!(await this.#resolverLeaseValid(jobId, lease, at))) {
          throw Object.assign(new Error('job lease fencingToken 不匹配或已过期'), { code: 'stale_generation' });
        }
        return doWrite();
      });
    }
    return doWrite();
  }

  async #resolverLeaseValid(jobId, lease, at) {
    if (!lease) return true;
    const job = await this.readJob(jobId);
    if (!job || !job.lease || job.status === 'done' || job.status === 'cancelled'
      || job.status === 'conflict_terminal') return false;
    if (job.lease.ownerToken !== lease.ownerToken || job.lease.fencingToken !== lease.fencingToken) return false;
    return this.leaseLive(job, at);
  }

  async cancelLegacyFactConflictJob({ jobId, reason, currentEvidenceHash = null, now }) {
    await this.init();
    return this.#withStoreLock(() => this.#cancelLegacyFactConflictJobInStoreLock({
      jobId, reason, currentEvidenceHash, now,
    }));
  }

  async cancelLegacyFactConflictJobLocked(opts) {
    return this.cancelLegacyFactConflictJob(opts);
  }

  async #cancelLegacyFactConflictJobInStoreLock({ jobId, reason, currentEvidenceHash = null, now }) {
    return this.#locked(jobId, async () => {
      const at = now ?? this.now();
      const job = await this.readJob(jobId);
      if (!job) return { cancelled: false, reason: 'not_found', job: null };
      if (job.kind !== 'fact_conflict') {
        return { cancelled: false, reason: 'kind_mismatch', job };
      }
      if (job.status === 'cancelled') return { cancelled: true, duplicate: true, job };
      if (job.status === 'done' || job.status === 'conflict_terminal') {
        return { cancelled: false, reason: 'terminal', job };
      }
      if (this.leaseLive(job, at)) {
        return { cancelled: false, deferred: true, reason: 'lease_live', job };
      }
      const code = typeof reason === 'string' && reason.length > 0 ? reason : 'cancelled';
      const result = {
        outcome: 'cancelled',
        reason: code,
        ...(typeof currentEvidenceHash === 'string' ? { currentEvidenceHash } : {}),
      };
      let next = {
        ...job,
        revision: (Number(job.revision) || 0) + 1,
        status: 'cancelled',
        outcome: 'cancelled',
        result,
        lease: job.lease ? { ...job.lease, leaseUntil: 0, heartbeatAt: at } : null,
        reopenCondition: null,
        updatedAt: at,
      };
      next = withoutInProgressPlanner(next, true);
      await atomicWrite(jobPath(this.dataDir, jobId), next);
      const done = {
        version: 1,
        kind: 'reconcile_job_done',
        jobId,
        dedupeKey: job.dedupeKey,
        kindOfJob: job.kind,
        status: 'cancelled',
        outcome: 'cancelled',
        result,
        evidenceHash: job.evidenceHash ?? null,
        reopenCondition: null,
        finishedAt: at,
        createdAt: job.createdAt,
        updatedAt: at,
        expiresAt: at + JOB_DONE_RETENTION_MS,
      };
      await atomicWrite(jobDonePath(this.dataDir, jobId), done, MAX_JOB_DONE_BYTES);
      return { cancelled: true, duplicate: false, job: next, done };
    });
  }

  async migrateLegacyFactConflictJob({
    lineageKey, activeConflictId, currentEvidenceHash, newJobInput, now,
  }) {
    await this.init();
    const scopeHash = lineageKey?.scopeHash;
    if (typeof scopeHash !== 'string' || !HEX64.test(scopeHash)
      || (lineageKey?.lineageRootId ?? null) !== null
      || typeof activeConflictId !== 'string' || !FACT_CONFLICT_ID_RE.test(activeConflictId)
      || typeof currentEvidenceHash !== 'string' || !HEX64.test(currentEvidenceHash)) {
      throw Object.assign(new Error('migrateLegacyFactConflictJob 参数非法'), { code: 'validation_error' });
    }
    const at = now ?? this.now();
    return this.#withStoreLock(async () => {
      const jobs = (await this.listJobs()).filter((job) => (
        job.kind === 'fact_conflict'
        && job.scopeHash === scopeHash
        && (job.status === 'pending' || job.status === 'blocked' || job.status === 'leased')
        && (job.lineageRootId ?? null) === null
      ));
      const legacyNull = jobs.filter((job) => (
        job.evidenceHash === null
        && (job.conflictId === null || job.conflictId === activeConflictId)
      ));
      const nullConflictCandidates = legacyNull.filter((job) => job.conflictId === null);
      if (nullConflictCandidates.length > 1) {
        return {
          deferred: true,
          warning: 'legacy_fact_conflict_migration_ambiguous',
          cancelled: [],
          job: null,
        };
      }
      const oldIdentity = jobs.filter((job) => job.evidenceHash !== null && job.conflictId === null);
      const oldFormula = jobs.filter((job) => (
        job.evidenceHash !== null
        && job.conflictId !== null
        && (job.evidenceHash !== currentEvidenceHash || job.conflictId !== activeConflictId)
      ));
      const toCancel = [...legacyNull, ...oldIdentity, ...oldFormula];
      if (toCancel.some((job) => this.leaseLive(job, at))) {
        return { deferred: true, reason: 'lease_live', cancelled: [], job: null };
      }
      const cancelled = [];
      for (const job of legacyNull) {
        const res = await this.#cancelLegacyFactConflictJobInStoreLock({
          jobId: job.jobId,
          reason: 'legacy_evidence_migrated',
          currentEvidenceHash,
          now: at,
        });
        if (res.cancelled) cancelled.push({ jobId: job.jobId, reason: 'legacy_evidence_migrated' });
      }
      for (const job of oldIdentity) {
        const res = await this.#cancelLegacyFactConflictJobInStoreLock({
          jobId: job.jobId,
          reason: 'legacy_conflict_identity_invalid',
          currentEvidenceHash,
          now: at,
        });
        if (res.cancelled) cancelled.push({ jobId: job.jobId, reason: 'legacy_conflict_identity_invalid' });
      }
      for (const job of oldFormula) {
        const res = await this.#cancelLegacyFactConflictJobInStoreLock({
          jobId: job.jobId,
          reason: 'legacy_evidence_hash_migrated',
          currentEvidenceHash,
          now: at,
        });
        if (res.cancelled) cancelled.push({ jobId: job.jobId, reason: 'legacy_evidence_hash_migrated' });
      }
      const input = {
        ...newJobInput,
        kind: 'fact_conflict',
        scopeHash,
        lineageRootId: null,
        conflictId: activeConflictId,
        evidenceHash: currentEvidenceHash,
        ...(newJobInput?.forceRepair === true ? { forceRepair: true } : {}),
      };
      const created = await this.createOrGetJobUnlocked(input, at);
      return {
        deferred: false,
        cancelled,
        job: created.job,
        reused: created.reused === true,
        ...(created.completed ? { completed: true } : {}),
        ...(created.terminal ? { terminal: true } : {}),
      };
    });
  }

  async #factConflictTerminalRetainedByMarker(kindOfJob, status, jobId, conflictId) {
    if (kindOfJob !== 'fact_conflict' || status !== 'conflict_terminal') return false;
    let targetConflictId = typeof conflictId === 'string' ? conflictId : null;
    if (!targetConflictId) {
      const job = await this.readJob(jobId);
      if (job && typeof job.conflictId === 'string') targetConflictId = job.conflictId;
    }
    if (typeof targetConflictId === 'string' && targetConflictId.length > 0) {
      try {
        this.#assertConflictId(targetConflictId);
        const marker = await readJsonSafe(conflictPath(this.dataDir, targetConflictId), null);
        if (marker && marker.version === 1 && marker.state === 'conflict_terminal'
          && isFactConflictMarkerShape(marker)
          && (marker.jobId === jobId || marker.conflictId === targetConflictId)) {
          return true;
        }
      } catch { /* invalid id */ }
    }
    // Fallback: scan terminal markers for jobId binding.
    const entries = await readdir(this.paths.conflictsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const marker = await readJsonSafe(join(this.paths.conflictsDir, entry.name), null);
      if (marker && marker.version === 1 && marker.state === 'conflict_terminal'
        && isFactConflictMarkerShape(marker) && marker.jobId === jobId) return true;
    }
    return false;
  }

  async cleanupPaged({
    now = this.now(),
    deadlineAt = Number.POSITIVE_INFINITY,
    maxEntriesPerDirPage = 100,
    cursor = null,
  } = {}) {
    const dirs = ['done', 'jobs', 'conflicts'];
    const pageSize = Math.max(1, Math.min(100, Math.trunc(maxEntriesPerDirPage) || 100));
    let dirIndex = 0;
    let afterEntry = null;
    if (cursor && dirs.includes(cursor.dir)) {
      dirIndex = dirs.indexOf(cursor.dir);
      afterEntry = typeof cursor.afterEntry === 'string' ? cursor.afterEntry : null;
    }
    const removedByDir = { done: 0, jobs: 0, conflicts: 0 };
    const warnings = [];
    const conflictRetentionMs = 30 * 24 * 60 * 60 * 1000;
    for (; dirIndex < dirs.length; dirIndex += 1) {
      const dirName = dirs[dirIndex];
      const dirPath = dirName === 'done' ? this.paths.doneDir
        : dirName === 'jobs' ? this.paths.jobsDir : this.paths.conflictsDir;
      const names = (await readdir(dirPath, { withFileTypes: true }).catch(() => []))
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json')
          && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .sort();
      let processed = 0;
      for (const name of names) {
        if (afterEntry !== null && name <= afterEntry) continue;
        if (now > deadlineAt || processed >= pageSize) {
          return {
            removed: removedByDir.done + removedByDir.jobs + removedByDir.conflicts,
            removedByDir,
            warnings,
            nextCursor: { v: 1, dir: dirName, afterEntry },
            completed: false,
          };
        }
        const path = join(dirPath, name);
        processed += 1;
        if (dirName === 'done') {
          const raw = await readJsonSafe(path, null);
          if (raw) {
            const jobId = typeof raw.jobId === 'string' ? raw.jobId : null;
            if (!jobId || !/^rj_[0-9a-f]{32}$/.test(jobId)) {
              warnings.push({ code: 'done_job_id_invalid', file: name });
            } else if (name !== `rj_${jobId}.json`) {
              warnings.push({ code: 'done_filename_mismatch', file: name });
            } else if (typeof raw.expiresAt === 'number' && raw.expiresAt <= now
              && !(await this.#factConflictTerminalRetainedByMarker(raw.kindOfJob, raw.status, jobId, null))) {
              await this.#locked(jobId, async () => {
                const fresh = await readJsonSafe(path, null);
                if (!fresh || fresh.jobId !== jobId || typeof fresh.expiresAt !== 'number' || fresh.expiresAt > now) return;
                if (await this.#factConflictTerminalRetainedByMarker(fresh.kindOfJob, fresh.status, jobId, null)) return;
                await rm(path, { force: true });
                removedByDir.done += 1;
              });
            }
          }
        } else if (dirName === 'jobs') {
          const raw = await readJsonSafe(path, null);
          if (raw && typeof raw.jobId === 'string' && /^rj_[0-9a-f]{32}$/.test(raw.jobId)
            && ['done', 'cancelled', 'conflict_terminal'].includes(raw.status)
            && typeof raw.expiresAt === 'number' && raw.expiresAt <= now) {
            await this.#locked(raw.jobId, async () => {
              const fresh = await readJsonSafe(path, null);
              if (!fresh || fresh.jobId !== raw.jobId) return;
              if (!['done', 'cancelled', 'conflict_terminal'].includes(fresh.status)) return;
              if (typeof fresh.expiresAt !== 'number' || fresh.expiresAt > now) return;
              if (await this.#factConflictTerminalRetainedByMarker(fresh.kind, fresh.status, fresh.jobId, fresh.conflictId)) return;
              await rm(path, { force: true });
              removedByDir.jobs += 1;
            });
          }
        } else {
          const raw = await readJsonSafe(path, null);
          if (!raw) { afterEntry = name; continue; }
          const conflictId = typeof raw.conflictId === 'string' ? raw.conflictId : '';
          try {
            this.#assertConflictId(conflictId);
          } catch {
            warnings.push({ code: 'conflict_id_invalid', file: name });
            afterEntry = name;
            continue;
          }
          if (name !== `${conflictId}.json`) {
            warnings.push({ code: 'conflict_filename_mismatch', file: name });
            afterEntry = name;
            continue;
          }
          if (raw.state === 'conflict_terminal') {
            const at = typeof raw.updatedAt === 'number' ? raw.updatedAt
              : typeof raw.createdAt === 'number' ? raw.createdAt : null;
            if (at !== null && at + conflictRetentionMs <= now) {
              await this.#withConflictLock(conflictId, async () => {
                const fresh = await readJsonSafe(path, null);
                if (!fresh || fresh.conflictId !== conflictId || fresh.state !== 'conflict_terminal') return;
                const freshAt = typeof fresh.updatedAt === 'number' ? fresh.updatedAt
                  : typeof fresh.createdAt === 'number' ? fresh.createdAt : null;
                if (freshAt === null || freshAt + conflictRetentionMs > now) return;
                await rm(path, { force: true });
                removedByDir.conflicts += 1;
              });
            }
          }
        }
        afterEntry = name;
      }
      afterEntry = null;
    }
    return {
      removed: removedByDir.done + removedByDir.jobs + removedByDir.conflicts,
      removedByDir,
      warnings,
      nextCursor: { v: 1, dir: 'done', afterEntry: null },
      completed: true,
    };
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
        if (await this.#factConflictTerminalRetainedByMarker(raw.kindOfJob, raw.status, jobId, null)) continue;
        await this.#locked(jobId, async () => {
          const fresh = await readJsonSafe(path, null);
          if (!fresh || fresh.jobId !== jobId || typeof fresh.expiresAt !== 'number' || fresh.expiresAt > now) return;
          if (await this.#factConflictTerminalRetainedByMarker(fresh.kindOfJob, fresh.status, jobId, null)) return;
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
          if (await this.#factConflictTerminalRetainedByMarker(fresh.kind, fresh.status, fresh.jobId, fresh.conflictId)) return;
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
