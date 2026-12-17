// C2.2 fact_conflict 分页 reconcile job runner（coordinator worker 进程内）。
//
// 边界：
// - worker 不访问 storage/FactIndex/resolver；只经 daemon 私有 IPC capability.factConflicts /
//   capability.factConflictInspect 读取 IDs/hashes/enums；
// - 只写本地 reconcile marker/job 元数据（IDs/hashes/enums/timestamps，无记忆内容），
//   不写 graph/event/outbox/L2/barrier；不自动 retire/supersede/delete 事实；
// - 单页确定性预算 200ms（超出保存 cursor 回 pending 下一 tick），maxAttempts 8 / pages 200 / TTL 24h；
// - lease fencingToken 失效后零写；支持 cancel（只取消未终态 job）。

import {
  JOB_DONE_RETENTION_MS,
  jobDedupeKey,
  jobIdOf,
  readConflictMarker,
} from './reconcile-jobs.mjs';

export const FACT_CONFLICT_PAGE_BUDGET_MS = 200;
export const FACT_CONFLICT_PAGE_SIZE = 100;
export const FACT_CONFLICT_MAX_RECORDS = 256;
export const FACT_CONFLICT_MAX_SCAN_BYTES = 64 * 1024;
export const FACT_CONFLICT_MAX_PAGES = 200;
export const FACT_CONFLICT_REOPEN_LIMIT = 3;
export const FACT_CONFLICT_MAX_JOBS_PER_KEY_24H = 1 + FACT_CONFLICT_REOPEN_LIMIT;
export const FACT_CONFLICT_MARKER_REASON = 'functional_multiple_values';

const HEX64 = /^[0-9a-f]{64}$/;
const HEAP_JOB_ID = /^rj_[0-9a-f]{32}$/;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function workerScopeFields(session) {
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

function backoffMsFor(attempts) {
  const n = Math.max(0, Number(attempts) || 0);
  return Math.min(300_000, 2000 * (2 ** n));
}

function markerSideIdsForLimit({ conflictId, keyHash, jobId, reason, state, sideIds, now }) {
  let ids = [...new Set(Array.isArray(sideIds) ? sideIds.filter((id) => typeof id === 'string') : [])].sort();
  if (ids.length > 64) ids = ids.slice(0, 64);
  const build = (candidateIds) => ({
    version: 1,
    conflictId,
    keyHash,
    sideIds: candidateIds,
    state,
    reason,
    jobId,
    createdAt: now,
    updatedAt: now,
    sideCount: candidateIds.length,
  });
  while (ids.length > 0 && Buffer.byteLength(JSON.stringify(build(ids)), 'utf8') > 1024) {
    ids = ids.slice(0, -1);
  }
  const marker = build(ids);
  if (Buffer.byteLength(JSON.stringify(marker), 'utf8') > 1024) {
    return {
      version: 1, conflictId, keyHash, sideIds: [], state, reason, jobId,
      createdAt: now, updatedAt: now, sideCount: 0,
    };
  }
  return marker;
}

async function safeFenceAssert(fenceAssert) {
  if (typeof fenceAssert !== 'function') return true;
  try {
    await fenceAssert();
    return true;
  } catch {
    return false;
  }
}

/**
 * 处理当前 lease 的 fact_conflict job（协调器已取得 lease/fencingToken）：
 * 返回 {status:'done'|'conflict_terminal'|'retry'|'skipped', ...}。
 */
export async function processFactConflictJob({
  job,
  store,
  session,
  lease,
  callIpc,
  fenceAssert,
  now = () => Date.now(),
  pageBudgetMs = FACT_CONFLICT_PAGE_BUDGET_MS,
}) {
  let current = job;
  const ownerToken = session.ownerToken;
  const fencingToken = lease?.fencingToken ?? job?.lease?.fencingToken;
  if (!HEAP_JOB_ID.test(String(job?.jobId ?? '')) || typeof fencingToken !== 'number') {
    return { status: 'skipped', reason: 'invalid_job' };
  }
  const updateJob = async (patch) => {
    current = await store.updateJob({
      jobId: current.jobId,
      ownerToken,
      fencingToken,
      now: now(),
      ...patch,
    });
    return current;
  };
  const reschedule = async (code, { notBefore, retryable = true } = {}) => {
    const at = now();
    await store.rescheduleJob({
      jobId: current.jobId,
      ownerToken,
      fencingToken,
      code,
      retryable,
      notBefore: typeof notBefore === 'number' ? notBefore : at,
      now: at,
    });
    return { status: 'retry', jobId: current.jobId, code, notBefore: notBefore ?? at };
  };
  const freshLeaseValid = async () => {
    const fresh = await store.readJob(current.jobId);
    if (!fresh || !fresh.lease || fresh.status === 'cancelled'
      || fresh.status === 'done' || fresh.status === 'conflict_terminal') return null;
    if (fresh.lease.ownerToken !== ownerToken || fresh.lease.fencingToken !== fencingToken) return null;
    if (!(now() < fresh.lease.leaseUntil)) return null;
    return fresh;
  };
  const terminalize = async (code, reason, sideIds = []) => {
    if (!(await safeFenceAssert(fenceAssert))) {
      return { status: 'skipped', jobId: current.jobId, reason: 'maintenance_fence_failed' };
    }
    const fresh = await freshLeaseValid();
    if (!fresh) return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
    const at = now();
    if (typeof current.conflictId === 'string' && HEX64.test(current.conflictId)
      && typeof current.scopeHash === 'string' && HEX64.test(current.scopeHash)) {
      try {
        await store.writeConflict({
          ...markerSideIdsForLimit({
            conflictId: current.conflictId,
            keyHash: current.scopeHash,
            jobId: current.jobId,
            reason,
            state: 'conflict_terminal',
            sideIds,
            now: at,
          }),
          now: at,
          lease: { jobId: current.jobId, ownerToken, fencingToken },
        });
      } catch (error) {
        if (error?.code === 'stale_generation') {
          return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
        }
        if (error?.code === 'validation_error') { /* marker 超限不应发生（已截断）；保守继续 terminal job */ }
        else if (error?.retryable === true) return reschedule(error.code ?? 'marker_write_failed', { notBefore: now() + backoffMsFor(current.attempts) });
        else throw error;
      }
    }
    if (!(await safeFenceAssert(fenceAssert))) {
      return { status: 'skipped', jobId: current.jobId, reason: 'maintenance_fence_failed' };
    }
    const latest = await store.readJob(current.jobId);
    if (!latest || !latest.lease || latest.lease.ownerToken !== ownerToken
      || latest.lease.fencingToken !== fencingToken || latest.status === 'cancelled') {
      return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
    }
    try {
      await store.finishJob({
        jobId: current.jobId,
        ownerToken,
        fencingToken,
        status: 'conflict_terminal',
        outcome: 'conflict_terminal',
        conflictTerminal: true,
        result: { outcome: 'conflict_terminal', outboxId: null, reason: code },
        reopenCondition: 'evidence_changed',
        now: now(),
      });
    } catch (error) {
      if (error?.code === 'stale_generation') {
        return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
      }
      throw error;
    }
    return { status: 'conflict_terminal', jobId: current.jobId, code };
  };

  if (current.status === 'cancelled') return { status: 'skipped', jobId: current.jobId, reason: 'cancelled' };
  if (current.attempts > current.maxAttempts
    || (current.cursor?.pageIndex ?? 0) >= FACT_CONFLICT_MAX_PAGES
    || (typeof current.expiresAt === 'number' && current.expiresAt <= now())) {
    return terminalize('fact_job_limits_exhausted', 'fact_job_limits_exhausted', []);
  }
  if (!HEX64.test(String(current.scopeHash ?? ''))) {
    return terminalize('fact_key_hash_invalid', 'fact_key_hash_invalid', []);
  }

  const startedAt = now();
  if (!(await safeFenceAssert(fenceAssert))) {
    return { status: 'skipped', jobId: current.jobId, reason: 'maintenance_fence_failed' };
  }
  let inspect;
  try {
    inspect = await callIpc('capability.factConflictInspect', {
      v: 1,
      conflictKeyHash: current.scopeHash,
      conflictId: current.conflictId,
      deadlineAt: startedAt + pageBudgetMs,
      ...workerScopeFields(session),
    });
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'fact_conflict_inspect_failed';
    const retryable = error?.retryable === true
      || ['maintenance_fence_failed', 'ipc_unavailable', 'index_stale', 'reconcile_retry'].includes(code);
    if (!retryable || current.attempts >= current.maxAttempts) {
      return terminalize(code, 'fact_conflict_inspect_failed', []);
    }
    return reschedule(code, { notBefore: now() + backoffMsFor(current.attempts) });
  }
  if (!isObject(inspect)) {
    if (current.attempts >= current.maxAttempts) return terminalize('fact_inspect_invalid', 'fact_inspect_invalid', []);
    return reschedule('fact_inspect_invalid', { notBefore: now() + backoffMsFor(current.attempts) });
  }
  if (!(await freshLeaseValid())) {
    return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
  }
  if (inspect.state === 'stale' || inspect.retryable === true || inspect.complete === false) {
    const code = typeof inspect.code === 'string' ? inspect.code : 'index_stale';
    if (current.attempts >= current.maxAttempts) {
      return terminalize(code, 'fact_conflict_inspect_retry_exhausted', []);
    }
    return reschedule(code, { notBefore: now() + backoffMsFor(current.attempts) });
  }
  const sideIds = Array.isArray(inspect.sideIds)
    ? inspect.sideIds.filter((id) => typeof id === 'string').slice(0, 100)
    : [];
  const pageIndex = (Number(current.cursor?.pageIndex) || 0) + 1;
  const scanned = (Number(current.cursor?.scanned) || 0) + (Number(inspect.sideCount) || sideIds.length);
  const matched = (Number(current.cursor?.matched) || 0) + (inspect.conflict === true ? (Number(inspect.sideCount) || sideIds.length) : 0);
  const cursor = {
    afterId: sideIds.length > 0 ? sideIds[sideIds.length - 1] : (current.cursor?.afterId ?? null),
    pageIndex,
    scanned,
    matched,
  };

  if (inspect.conflict !== true) {
    if (!(await safeFenceAssert(fenceAssert))) {
      return { status: 'skipped', jobId: current.jobId, reason: 'maintenance_fence_failed' };
    }
    try {
      await updateJob({ cursor, phase: 'verify' });
      await store.finishJob({
        jobId: current.jobId,
        ownerToken,
        fencingToken,
        status: 'done',
        outcome: 'completed',
        result: {
          outcome: 'settled',
          outboxId: null,
          reason: typeof inspect.reason === 'string' ? inspect.reason : 'conflict_resolved',
        },
        now: now(),
      });
    } catch (error) {
      if (error?.code === 'stale_generation') {
        return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
      }
      throw error;
    }
    return { status: 'done', jobId: current.jobId, reason: inspect.reason ?? 'conflict_resolved' };
  }

  // 证据/冲突变化：当前 job 不再匹配；结束为 completed（由 scan 按新 evidence 新建 job，受 reopen 上限）。
  if (inspect.conflictId !== current.conflictId
    || (typeof inspect.evidenceHash === 'string'
      && typeof current.evidenceHash === 'string'
      && inspect.evidenceHash !== current.evidenceHash)) {
    if (!(await safeFenceAssert(fenceAssert))) {
      return { status: 'skipped', jobId: current.jobId, reason: 'maintenance_fence_failed' };
    }
    await updateJob({ cursor, phase: 'verify' }).catch(() => current);
    try {
      await store.finishJob({
        jobId: current.jobId,
        ownerToken,
        fencingToken,
        status: 'done',
        outcome: 'completed',
        result: { outcome: 'settled', outboxId: null, reason: 'evidence_changed' },
        reopenCondition: 'evidence_changed',
        now: now(),
      });
    } catch (error) {
      if (error?.code === 'stale_generation') {
        return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
      }
      throw error;
    }
    return { status: 'done', jobId: current.jobId, reason: 'evidence_changed' };
  }

  const elapsed = now() - startedAt;
  if (elapsed > pageBudgetMs) {
    // 单页预算超限：保存 cursor/phase 回 pending 等下一 tick，不写 marker（不丢进度）。
    await updateJob({ cursor, phase: 'resolve' }).catch(() => current);
    return reschedule('fact_page_budget_exceeded', { notBefore: now() });
  }

  await updateJob({ cursor, phase: 'decide' });
  const fresh = await freshLeaseValid();
  if (!fresh || !(await safeFenceAssert(fenceAssert))) {
    return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
  }
  const marker = markerSideIdsForLimit({
    conflictId: inspect.conflictId,
    keyHash: inspect.keyHash ?? current.scopeHash,
    jobId: current.jobId,
    reason: FACT_CONFLICT_MARKER_REASON,
    state: 'conflict_terminal',
    sideIds,
    now: now(),
  });
  marker.sideCount = Number(inspect.sideCount) || marker.sideIds.length;
  try {
    await store.writeConflict({
      ...marker,
      now: now(),
      lease: { jobId: current.jobId, ownerToken, fencingToken },
    });
  } catch (error) {
    if (error?.code === 'stale_generation') {
      return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
    }
    const code = typeof error?.code === 'string' ? error.code : 'marker_write_failed';
    if (current.attempts >= current.maxAttempts) {
      return terminalize(code, 'fact_marker_write_failed', sideIds);
    }
    return reschedule(code, { notBefore: now() + backoffMsFor(current.attempts) });
  }
  if (!(await safeFenceAssert(fenceAssert))) {
    return { status: 'skipped', jobId: current.jobId, reason: 'maintenance_fence_failed' };
  }
  await updateJob({ phase: 'apply' }).catch(() => current);
  // verify marker（只读）
  const written = await store.readConflict(inspect.conflictId).catch(() => null);
  if (!written || written.state !== 'conflict_terminal' || written.conflictId !== inspect.conflictId) {
    if (current.attempts >= current.maxAttempts) {
      return terminalize('fact_marker_verify_failed', 'fact_marker_verify_failed', sideIds);
    }
    return reschedule('fact_marker_verify_failed', { notBefore: now() + backoffMsFor(current.attempts) });
  }
  try {
    await updateJob({ phase: 'verify' });
    await store.finishJob({
      jobId: current.jobId,
      ownerToken,
      fencingToken,
      status: 'conflict_terminal',
      outcome: 'conflict_terminal',
      conflictTerminal: true,
      result: { outcome: 'conflict_terminal', outboxId: null, reason: FACT_CONFLICT_MARKER_REASON },
      reopenCondition: 'evidence_changed',
      now: now(),
    });
  } catch (error) {
    if (error?.code === 'stale_generation') {
      return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
    }
    throw error;
  }
  return {
    status: 'conflict_terminal',
    jobId: current.jobId,
    conflictId: inspect.conflictId,
    sideCount: Number(inspect.sideCount) || sideIds.length,
  };
}

/**
 * 扫描 FactIndex functional 冲突并幂等创建 fact_conflict job（单 tick 预算 200ms，分页 cursor 仅内存）。
 * 只经 daemon IPC 读取 IDs/hashes/enums；不写 graph/outbox。
 */
export async function scanFactConflictsForTick({
  store,
  dataDir,
  session,
  callIpc,
  now = () => Date.now(),
  budgetMs = FACT_CONFLICT_PAGE_BUDGET_MS,
  afterKeyHash = null,
}) {
  const startedAt = now();
  const budgetDeadline = startedAt + budgetMs;
  let cursor = typeof afterKeyHash === 'string' && HEX64.test(afterKeyHash) ? afterKeyHash : null;
  let created = 0;
  let reused = 0;
  let skipped = 0;
  let pages = 0;
  let full = false;
  const windowStart = startedAt - 24 * 60 * 60 * 1000;
  const jobs = await store.listJobs();
  const factJobs = jobs.filter((job) => job.kind === 'fact_conflict');
  const jobsById = new Map(factJobs.map((job) => [job.jobId, job]));
  const countByKey = new Map();
  for (const job of factJobs) {
    if (typeof job.scopeHash !== 'string') continue;
    if (typeof job.createdAt === 'number' && job.createdAt <= windowStart) continue;
    countByKey.set(job.scopeHash, (countByKey.get(job.scopeHash) ?? 0) + 1);
  }
  const markerCache = new Map();
  for (let pageCount = 0; pageCount < 20; pageCount += 1) {
    if (now() > budgetDeadline && pages > 0) break;
    let resp;
    try {
      resp = await callIpc('capability.factConflicts', {
        v: 1,
        afterKeyHash: cursor,
        limit: FACT_CONFLICT_PAGE_SIZE,
        deadlineAt: budgetDeadline,
        ...workerScopeFields(session),
      });
    } catch (error) {
      return { created, reused, skipped, pages, cursor, error: error?.code ?? 'fact_conflicts_scan_failed' };
    }
    if (isObject(resp) && resp.state === undefined && resp.conflicts === undefined) {
      // 兼容无 fact runtime 的宿主/测试 ipc：视为空冲突页（不产生 tickErrors）。
      cursor = null;
      break;
    }
    if (!isObject(resp) || resp.state !== 'ready' || !Array.isArray(resp.conflicts)) {
      return { created, reused, skipped, pages, cursor, error: resp?.state ? `fact_conflicts_${resp.state}` : 'fact_conflicts_scan_failed' };
    }
    for (const conflict of resp.conflicts) {
      if (!isObject(conflict) || !HEX64.test(String(conflict.keyHash ?? ''))
        || !HEX64.test(String(conflict.conflictId ?? ''))
        || !HEX64.test(String(conflict.evidenceHash ?? ''))) {
        skipped += 1;
        continue;
      }
      if (Array.isArray(conflict.sideIds) && conflict.sideIds.length > 100) {
        skipped += 1;
        continue;
      }
      const dedupe = jobDedupeKey({
        kind: 'fact_conflict',
        scopeHash: conflict.keyHash,
        conflictId: conflict.conflictId,
        evidenceHash: conflict.evidenceHash,
      });
      const jobId = jobIdOf(dedupe);
      const existing = jobsById.get(jobId) ?? await store.readJob(jobId);
      if (existing && !['done', 'cancelled', 'conflict_terminal'].includes(existing.status)) {
        reused += 1;
        continue;
      }
      if (existing && existing.status === 'conflict_terminal'
        && existing.evidenceHash === conflict.evidenceHash
        && existing.conflictId === conflict.conflictId) {
        reused += 1;
        continue;
      }
      if (!markerCache.has(conflict.conflictId)) {
        markerCache.set(conflict.conflictId, await readConflictMarker(dataDir, conflict.conflictId));
      }
      const marker = markerCache.get(conflict.conflictId);
      if (marker && marker.version === 1 && marker.conflictId === conflict.conflictId
        && marker.state === 'conflict_terminal') {
        skipped += 1;
        continue;
      }
      const dayCount = countByKey.get(conflict.keyHash) ?? 0;
      if (dayCount >= FACT_CONFLICT_MAX_JOBS_PER_KEY_24H) {
        skipped += 1;
        continue;
      }
      try {
        const createdResult = await store.createOrGetJob({
          kind: 'fact_conflict',
          scopeHash: conflict.keyHash,
          conflictId: conflict.conflictId,
          evidenceHash: conflict.evidenceHash,
          options: { allowPlanner: false, pageSize: FACT_CONFLICT_PAGE_SIZE },
          reopenCondition: 'evidence_changed',
        });
        if (createdResult.reused) {
          reused += 1;
        } else {
          created += 1;
          countByKey.set(conflict.keyHash, dayCount + 1);
          jobsById.set(createdResult.job.jobId, createdResult.job);
        }
      } catch (error) {
        if (error?.code === 'reconcile_jobs_full') {
          full = true;
          break;
        }
        throw error;
      }
    }
    pages += 1;
    if (full) break;
    if (resp.hasMore !== true || typeof resp.nextAfterKeyHash !== 'string'
      || resp.nextAfterKeyHash === cursor) {
      cursor = null;
      break;
    }
    cursor = resp.nextAfterKeyHash;
  }
  void FACT_CONFLICT_MAX_RECORDS;
  void FACT_CONFLICT_MAX_SCAN_BYTES;
  void JOB_DONE_RETENTION_MS;
  return {
    created,
    reused,
    skipped,
    pages,
    cursor,
    ...(full ? { full: true } : {}),
  };
}

export { jobDedupeKey, jobIdOf };
