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
import { canonicalJson, sha256Hex } from './reconcile-safe-lock.mjs';

export const FACT_CONFLICT_PAGE_BUDGET_MS = 200;
export const FACT_CONFLICT_PAGE_SIZE = 100;
export const FACT_CONFLICT_MAX_RECORDS = 256;
export const FACT_CONFLICT_MAX_SCAN_BYTES = 64 * 1024;
export const FACT_CONFLICT_MAX_PAGES = 200;
export const FACT_CONFLICT_REOPEN_LIMIT = 3;
export const FACT_CONFLICT_MAX_JOBS_PER_KEY_24H = 1 + FACT_CONFLICT_REOPEN_LIMIT;
export const FACT_CONFLICT_MARKER_REASON = 'functional_multiple_values';
export const FACT_CONFLICT_MARKER_MAX_BYTES = 1024;
export const FACT_CONFLICT_MAX_MARKER_SIDES = 64;
export const FACT_CONFLICT_SIDE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const FACT_CONFLICT_ID_RE = /^cf_[0-9a-f]{32}$/;
export const FACT_CONFLICT_STATES = Object.freeze(['reconcile_pending', 'conflict_terminal']);

const HEX64 = /^[0-9a-f]{64}$/;
const HEAP_JOB_ID = /^rj_[0-9a-f]{32}$/;
const MARKER_PARAM_RE = /^[A-Za-z0-9._:-]{1,128}$/;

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

export class FactConflictMarkerError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'FactConflictMarkerError';
    this.code = code;
  }
}

/** sideIdsHash = sha256(canonicalJson(实际写入 marker 的 sorted sideIds 前缀))。 */
export function factConflictSideIdsHash(sideIds) {
  return sha256Hex(canonicalJson(sideIds));
}

/**
 * 冻结 fact_conflict marker 契约（≤1024 canonical/JSON bytes）：
 * {version:1, conflictId:'cf_<32hex>', keyHash:'<64hex>', sideIds:[sorted prefix],
 *  state:'reconcile_pending'|'conflict_terminal', reason, jobId, createdAt, updatedAt,
 *  sideCount: 真实总 sides 数, truncated: boolean, sideIdsHash: sha256(canonicalJson(sideIds前缀))}
 * - sideIds 必须为合法 ID 字符串、无重复、≤64；>64 / 非法 ID fail-closed（抛错）；
 * - 先按字典序排序，再取满足 ≤1024B 的最大前缀；sideCount 永远保留真实总数；
 * - sideIdsHash 仅覆盖实际写入的截断前缀。
 */
export function buildFactConflictMarker({
  conflictId,
  keyHash,
  jobId = null,
  reason = FACT_CONFLICT_MARKER_REASON,
  state = 'conflict_terminal',
  sideIds = [],
  createdAt,
  updatedAt,
} = {}) {
  if (typeof conflictId !== 'string' || !FACT_CONFLICT_ID_RE.test(conflictId)) {
    throw new FactConflictMarkerError('fact_conflict_marker_invalid', 'conflictId 非法');
  }
  if (typeof keyHash !== 'string' || !HEX64.test(keyHash)) {
    throw new FactConflictMarkerError('fact_conflict_marker_invalid', 'keyHash 非法');
  }
  if (!FACT_CONFLICT_STATES.includes(state)) {
    throw new FactConflictMarkerError('fact_conflict_marker_invalid', 'marker state 非法');
  }
  if (typeof reason !== 'string' || !MARKER_PARAM_RE.test(reason)) {
    throw new FactConflictMarkerError('fact_conflict_marker_invalid', 'reason 非法');
  }
  if (jobId !== null && (typeof jobId !== 'string' || !MARKER_PARAM_RE.test(jobId))) {
    throw new FactConflictMarkerError('fact_conflict_marker_invalid', 'jobId 非法');
  }
  if (!Array.isArray(sideIds)) {
    throw new FactConflictMarkerError('fact_conflict_marker_invalid', 'sideIds 必须是数组');
  }
  if (sideIds.length > FACT_CONFLICT_MAX_MARKER_SIDES) {
    throw new FactConflictMarkerError('fact_conflict_side_limit_exceeded', 'sideIds 超过 64 fail-closed');
  }
  const unique = new Set();
  for (const id of sideIds) {
    if (typeof id !== 'string' || !FACT_CONFLICT_SIDE_ID_RE.test(id)) {
      throw new FactConflictMarkerError('fact_conflict_side_id_invalid', 'sideId 非法 fail-closed');
    }
    if (unique.has(id)) {
      throw new FactConflictMarkerError('fact_conflict_side_id_invalid', 'sideId 重复 fail-closed');
    }
    unique.add(id);
  }
  const at = typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : Date.now();
  const created = typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : at;
  const sorted = [...sideIds].sort();
  const total = sorted.length;
  for (let n = total; n >= 0; n -= 1) {
    const prefix = sorted.slice(0, n);
    const marker = {
      version: 1,
      conflictId,
      keyHash,
      sideIds: prefix,
      state,
      reason,
      jobId,
      createdAt: created,
      updatedAt: at,
      sideCount: total,
      truncated: n < total,
      sideIdsHash: factConflictSideIdsHash(prefix),
    };
    const jsonBytes = Buffer.byteLength(JSON.stringify(marker), 'utf8');
    const canonicalBytes = Buffer.byteLength(canonicalJson(marker), 'utf8');
    if (jsonBytes <= FACT_CONFLICT_MARKER_MAX_BYTES && canonicalBytes <= FACT_CONFLICT_MARKER_MAX_BYTES) {
      return marker;
    }
  }
  throw new FactConflictMarkerError('fact_conflict_marker_too_large', 'marker 超过 1024B fail-closed');
}

function validateInspectSides(rawSideIds, rawSideCount) {
  if (!Array.isArray(rawSideIds)) {
    return { ok: false, code: 'fact_conflict_side_ids_invalid' };
  }
  const sideCount = typeof rawSideCount === 'number' && Number.isFinite(rawSideCount)
    ? Math.trunc(rawSideCount)
    : rawSideIds.length;
  if (sideCount > FACT_CONFLICT_MAX_MARKER_SIDES || rawSideIds.length > FACT_CONFLICT_MAX_MARKER_SIDES) {
    return { ok: false, code: 'fact_conflict_side_limit_exceeded' };
  }
  if (sideCount < rawSideIds.length) return { ok: false, code: 'fact_conflict_side_ids_invalid' };
  const unique = new Set();
  for (const id of rawSideIds) {
    if (typeof id !== 'string' || !FACT_CONFLICT_SIDE_ID_RE.test(id) || unique.has(id)) {
      return { ok: false, code: 'fact_conflict_side_ids_invalid' };
    }
    unique.add(id);
  }
  return { ok: true, sideIds: [...rawSideIds].sort(), sideCount: Math.max(sideCount, rawSideIds.length) };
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
  const finishCompleted = async (reason, { cursorPatch = null, reopenCondition = null } = {}) => {
    if (!(await safeFenceAssert(fenceAssert))) {
      return { status: 'skipped', jobId: current.jobId, reason: 'maintenance_fence_failed' };
    }
    const fresh = await freshLeaseValid();
    if (!fresh) return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
    try {
      if (cursorPatch) await updateJob({ ...cursorPatch, phase: 'verify' });
      else await updateJob({ phase: 'verify' });
      await store.finishJob({
        jobId: current.jobId,
        ownerToken,
        fencingToken,
        status: 'done',
        outcome: 'completed',
        result: { outcome: 'settled', outboxId: null, reason },
        ...(reopenCondition ? { reopenCondition } : {}),
        now: now(),
      });
    } catch (error) {
      if (error?.code === 'stale_generation') {
        return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
      }
      throw error;
    }
    return { status: 'done', jobId: current.jobId, reason };
  };
  const terminalize = async (code, reason, sideIds = [], { skipMarker = false } = {}) => {
    if (!(await safeFenceAssert(fenceAssert))) {
      return { status: 'skipped', jobId: current.jobId, reason: 'maintenance_fence_failed' };
    }
    const fresh = await freshLeaseValid();
    if (!fresh) return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
    const at = now();
    if (!skipMarker && typeof current.conflictId === 'string' && FACT_CONFLICT_ID_RE.test(current.conflictId)
      && typeof current.scopeHash === 'string' && HEX64.test(current.scopeHash)) {
      let marker = null;
      try {
        marker = buildFactConflictMarker({
          conflictId: current.conflictId,
          keyHash: current.scopeHash,
          jobId: current.jobId,
          reason,
          state: 'conflict_terminal',
          sideIds,
          createdAt: at,
          updatedAt: at,
        });
      } catch (error) {
        // 非法 ID/>64/超限 fail-closed：绝不写坏 marker；继续把 job 收口为终态（无 marker）。
        if (!(error instanceof FactConflictMarkerError)) throw error;
        marker = null;
      }
      if (marker) {
        try {
          await store.writeConflict({
            ...marker,
            now: at,
            lease: { jobId: current.jobId, ownerToken, fencingToken },
          });
        } catch (error) {
          if (error?.code === 'stale_generation') {
            return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
          }
          if (error?.code === 'validation_error') { /* conservative: finish terminal job without marker */ }
          else if (error?.retryable === true) return reschedule(error.code ?? 'marker_write_failed', { notBefore: now() + backoffMsFor(current.attempts) });
          else throw error;
        }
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
      return terminalize(code, 'fact_conflict_inspect_retry_exhausted', [], { skipMarker: true });
    }
    return reschedule(code, { notBefore: now() + backoffMsFor(current.attempts) });
  }
  if (inspect.conflict !== true) {
    const count = Number.isFinite(inspect.sideCount)
      ? Math.max(0, Math.trunc(inspect.sideCount))
      : (Array.isArray(inspect.sideIds) ? inspect.sideIds.length : 0);
    const lastId = Array.isArray(inspect.sideIds) && typeof inspect.sideIds[inspect.sideIds.length - 1] === 'string'
      ? inspect.sideIds[inspect.sideIds.length - 1]
      : (current.cursor?.afterId ?? null);
    const cursorFalse = {
      afterId: lastId,
      pageIndex: (Number(current.cursor?.pageIndex) || 0) + 1,
      scanned: (Number(current.cursor?.scanned) || 0) + count,
      matched: Number(current.cursor?.matched) || 0,
    };
    return finishCompleted(
      typeof inspect.reason === 'string' ? inspect.reason : 'conflict_resolved',
      { cursorPatch: cursorFalse },
    );
  }
  const sideValidation = validateInspectSides(inspect.sideIds, inspect.sideCount);
  if (!sideValidation.ok) {
    // 非法 ID / 重复 / >64 fail-closed：零 marker，job 终态记录错误码。
    return terminalize(sideValidation.code, sideValidation.code, [], { skipMarker: true });
  }
  const sideIds = sideValidation.sideIds;
  const totalSideCount = sideValidation.sideCount;
  // 预算超限后已持久化 cursor/phase=decide：下一 tick 直接续做 decide/apply（跳过重复的
  // cursor/phase=decide 元数据写），避免慢盘（fsync 慢）每 tick 都因预算回 pending 而无法推进；
  // 首次/crash 恢复（lastError 非 budget）仍按原语义在 decide 前持久化 cursor。
  const budgetResume = current.phase === 'decide'
    && current.lastError?.code === 'fact_page_budget_exceeded'
    && Number(current.cursor?.pageIndex) > 0;
  const pageIndex = (Number(current.cursor?.pageIndex) || 0) + 1;
  const scanned = (Number(current.cursor?.scanned) || 0) + totalSideCount;
  const matched = (Number(current.cursor?.matched) || 0) + totalSideCount;
  const cursor = {
    afterId: sideIds.length > 0 ? sideIds[sideIds.length - 1] : (current.cursor?.afterId ?? null),
    pageIndex,
    scanned,
    matched,
  };

  // 证据/冲突变化：当前 job 不再匹配；结束为 completed（由 scan 按新 evidence 新建 job，受 reopen 上限）。
  if (inspect.conflictId !== current.conflictId
    || (typeof inspect.evidenceHash === 'string'
      && typeof current.evidenceHash === 'string'
      && inspect.evidenceHash !== current.evidenceHash)) {
    return finishCompleted('evidence_changed', {
      cursorPatch: cursor,
      reopenCondition: 'evidence_changed',
    });
  }

  const elapsed = now() - startedAt;
  if (elapsed > pageBudgetMs) {
    // 单页预算超限：保存 cursor/phase 回 pending 等下一 tick，不写 marker（不丢进度）。
    if (!budgetResume) await updateJob({ cursor, phase: 'resolve' }).catch(() => current);
    return reschedule('fact_page_budget_exceeded', { notBefore: now() });
  }

  if (!budgetResume) await updateJob({ cursor, phase: 'decide' });
  const fresh = await freshLeaseValid();
  if (!fresh || !(await safeFenceAssert(fenceAssert))) {
    return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
  }
  // Apply 前 fresh evidence 重校验：stale/retryable 退避；冲突消失/证据或 sides 变化 → 零旧 marker/apply。
  const inspectRequest = () => callIpc('capability.factConflictInspect', {
    v: 1,
    conflictKeyHash: current.scopeHash,
    conflictId: current.conflictId,
    deadlineAt: startedAt + pageBudgetMs,
    ...workerScopeFields(session),
  });
  let recheck;
  try {
    recheck = await inspectRequest();
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'fact_conflict_recheck_failed';
    const retryable = error?.retryable === true
      || ['maintenance_fence_failed', 'ipc_unavailable', 'index_stale', 'reconcile_retry'].includes(code);
    if (!retryable || current.attempts >= current.maxAttempts) {
      return terminalize(code, 'fact_conflict_recheck_retry_exhausted', [], { skipMarker: true });
    }
    return reschedule(code, { notBefore: now() + backoffMsFor(current.attempts) });
  }
  if (!isObject(recheck)) {
    if (current.attempts >= current.maxAttempts) {
      return terminalize('fact_inspect_invalid', 'fact_conflict_recheck_invalid', [], { skipMarker: true });
    }
    return reschedule('fact_inspect_invalid', { notBefore: now() + backoffMsFor(current.attempts) });
  }
  if (recheck.state === 'stale' || recheck.retryable === true || recheck.complete === false) {
    const code = typeof recheck.code === 'string' ? recheck.code : 'index_stale';
    if (current.attempts >= current.maxAttempts) {
      return terminalize(code, 'fact_conflict_recheck_retry_exhausted', [], { skipMarker: true });
    }
    if (code === 'fact_page_budget_exceeded') {
      // 已保存 cursor/phase=decide；预算耗尽立即回 pending，下一 tick 续做（不做指数退避）。
      return reschedule(code, { notBefore: now() });
    }
    return reschedule(code, { notBefore: now() + backoffMsFor(current.attempts) });
  }
  if (!(await freshLeaseValid())) {
    return { status: 'skipped', jobId: current.jobId, reason: 'stale_generation' };
  }
  if (recheck.conflict !== true) {
    return finishCompleted(
      typeof recheck.reason === 'string' ? recheck.reason : 'conflict_resolved',
    );
  }
  if (recheck.conflictId !== current.conflictId
    || recheck.conflictId !== inspect.conflictId
    || (typeof recheck.evidenceHash === 'string'
      && typeof inspect.evidenceHash === 'string'
      && recheck.evidenceHash !== inspect.evidenceHash)
    || (typeof recheck.evidenceHash === 'string'
      && typeof current.evidenceHash === 'string'
      && recheck.evidenceHash !== current.evidenceHash)) {
    return finishCompleted('evidence_changed', { reopenCondition: 'evidence_changed' });
  }
  const recheckSides = validateInspectSides(recheck.sideIds, recheck.sideCount);
  if (!recheckSides.ok) {
    return terminalize(recheckSides.code, recheckSides.code, [], { skipMarker: true });
  }
  if (recheckSides.sideCount !== totalSideCount
    || recheckSides.sideIds.length !== sideIds.length
    || recheckSides.sideIds.some((id, index) => id !== sideIds[index])) {
    return finishCompleted('evidence_changed', { reopenCondition: 'evidence_changed' });
  }
  if (!(await safeFenceAssert(fenceAssert))) {
    return { status: 'skipped', jobId: current.jobId, reason: 'maintenance_fence_failed' };
  }
  if (now() - startedAt > pageBudgetMs) {
    await updateJob({ phase: 'decide' }).catch(() => current);
    return reschedule('fact_page_budget_exceeded', { notBefore: now() });
  }
  let marker;
  try {
    marker = buildFactConflictMarker({
      conflictId: inspect.conflictId,
      keyHash: inspect.keyHash ?? current.scopeHash,
      jobId: current.jobId,
      reason: FACT_CONFLICT_MARKER_REASON,
      state: 'conflict_terminal',
      sideIds,
      createdAt: now(),
      updatedAt: now(),
    });
  } catch (error) {
    if (!(error instanceof FactConflictMarkerError)) throw error;
    return terminalize(error.code, error.code, [], { skipMarker: true });
  }
  marker.sideCount = totalSideCount;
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
      return terminalize(code, 'fact_marker_write_failed', [], { skipMarker: true });
    }
    return reschedule(code, { notBefore: now() + backoffMsFor(current.attempts) });
  }
  if (!(await safeFenceAssert(fenceAssert))) {
    return { status: 'skipped', jobId: current.jobId, reason: 'maintenance_fence_failed' };
  }
  // budgetResume 跳过 decide 写入时，这里将本次 conflict 的已完成 cursor 持久化（apply/verify/finish 前）。
  await updateJob({ phase: 'apply', cursor }).catch(() => current);
  // verify marker（只读）：字段/截断/hash 精确匹配
  const written = await store.readConflict(inspect.conflictId).catch(() => null);
  const markerMatches = Boolean(written)
    && written.version === 1
    && written.conflictId === marker.conflictId
    && written.keyHash === marker.keyHash
    && written.state === 'conflict_terminal'
    && written.sideCount === marker.sideCount
    && written.truncated === marker.truncated
    && written.sideIdsHash === marker.sideIdsHash
    && Array.isArray(written.sideIds)
    && written.sideIds.length === marker.sideIds.length
    && written.sideIds.every((id, index) => id === marker.sideIds[index]);
  if (!markerMatches) {
    if (current.attempts >= current.maxAttempts) {
      return terminalize('fact_marker_verify_failed', 'fact_marker_verify_failed', [], { skipMarker: true });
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
    sideCount: totalSideCount,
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
    let lastProcessedKeyHash = null;
    // 每个合法 keyHash 的条目无论 create/reused/skipped/invalid 都在处理完成后推进 cursor，
    // 避免慢盘预算耗尽时因页面前缀全是跳过项而 cursor 停在页首导致下一 tick 重复扫描/饥饿。
    const advanceCursor = (entry) => {
      if (isObject(entry) && typeof entry.keyHash === 'string' && HEX64.test(entry.keyHash)) {
        lastProcessedKeyHash = entry.keyHash;
      }
    };
    for (const conflict of resp.conflicts) {
      if (now() > budgetDeadline) {
        // 单 tick 200ms 预算逐 conflict 检查：保存已完成 keyHash cursor，未处理项留待下一 tick。
        return {
          created,
          reused,
          skipped,
          pages,
          cursor: lastProcessedKeyHash ?? cursor,
          budgetExceeded: true,
        };
      }
      if (!isObject(conflict) || !HEX64.test(String(conflict.keyHash ?? ''))
        || !FACT_CONFLICT_ID_RE.test(String(conflict.conflictId ?? ''))
        || !HEX64.test(String(conflict.evidenceHash ?? ''))) {
        skipped += 1;
        advanceCursor(conflict);
        continue;
      }
      const scanSides = validateInspectSides(conflict.sideIds, conflict.sideCount);
      if (!scanSides.ok || scanSides.sideCount > FACT_CONFLICT_MAX_MARKER_SIDES) {
        skipped += 1;
        advanceCursor(conflict);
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
        advanceCursor(conflict);
        continue;
      }
      if (existing && existing.status === 'conflict_terminal'
        && existing.evidenceHash === conflict.evidenceHash
        && existing.conflictId === conflict.conflictId) {
        reused += 1;
        advanceCursor(conflict);
        continue;
      }
      if (!markerCache.has(conflict.conflictId)) {
        markerCache.set(conflict.conflictId, await readConflictMarker(dataDir, conflict.conflictId));
      }
      const marker = markerCache.get(conflict.conflictId);
      if (marker && marker.version === 1 && marker.conflictId === conflict.conflictId
        && marker.state === 'conflict_terminal') {
        skipped += 1;
        advanceCursor(conflict);
        continue;
      }
      const dayCount = countByKey.get(conflict.keyHash) ?? 0;
      if (dayCount >= FACT_CONFLICT_MAX_JOBS_PER_KEY_24H) {
        skipped += 1;
        advanceCursor(conflict);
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
      advanceCursor(conflict);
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
