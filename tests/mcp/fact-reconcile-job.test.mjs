// C2.2 paged fact_conflict reconcile job：状态机/分页预算/取消/幂等/lease fencing/扫描 reopening 上限 + 真实 worker E2E。
import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ReconcileJobStore,
  conflictPath,
  jobDonePath,
  jobDedupeKey,
  jobIdOf,
  readConflictMarker,
} from '../../packages/mcp/src/reconcile-jobs.mjs';
import {
  FACT_CONFLICT_PAGE_BUDGET_MS,
  processFactConflictJob,
  scanFactConflictsForTick,
} from '../../packages/mcp/src/fact-reconcile-job.mjs';

const cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
});

async function tempDir(prefix = 'c22-job-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const KEY_HASH = 'a'.repeat(64);
const CONFLICT_ID = 'b'.repeat(64);
const EVIDENCE_HASH = 'c'.repeat(64);
const session = {
  ownerToken: 'owner_1',
  epoch: 1,
  sessionId: 'ses_1',
  pid: process.pid,
  processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
  workerTokenHash: 'd'.repeat(64),
};

async function createLeasedJob(store, now, overrides = {}) {
  const created = await store.createOrGetJob({
    kind: 'fact_conflict',
    scopeHash: overrides.scopeHash ?? KEY_HASH,
    conflictId: overrides.conflictId ?? CONFLICT_ID,
    evidenceHash: overrides.evidenceHash ?? EVIDENCE_HASH,
    options: { allowPlanner: false, pageSize: 100 },
    reopenCondition: 'evidence_changed',
  });
  const job = created.job;
  const lease = await store.leaseJob({
    jobId: job.jobId,
    owner: 'coordinator',
    ownerToken: session.ownerToken,
    pid: session.pid,
    processStartTime: session.processStartTime,
    now,
  });
  return { job: lease.job, lease, jobId: job.jobId };
}

function inspectPayload(overrides = {}) {
  return {
    state: 'ready',
    complete: true,
    retryable: false,
    conflict: true,
    keyHash: KEY_HASH,
    conflictId: CONFLICT_ID,
    sideIds: ['n_side_b', 'n_side_a'],
    sideCount: 2,
    distinctObjects: 2,
    cardinality: 'functional',
    evidenceHash: EVIDENCE_HASH,
    ...overrides,
  };
}

describe('C2.2 fact_conflict paged job runner（unit/real FS）', () => {
  it('确认 functional 冲突：写 conflict_terminal marker（≤1KiB/IDs only）并 job conflict_terminal + done 摘要；不改图', async () => {
    const dataDir = await tempDir();
    let now = 10_000;
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const { job, lease, jobId } = await createLeasedJob(store, now);
    const result = await processFactConflictJob({
      job,
      store,
      session,
      lease,
      callIpc: async (method, payload) => {
        expect(method).toBe('capability.factConflictInspect');
        expect(payload.fence).toEqual({ ownerToken: session.ownerToken, epoch: session.epoch });
        expect(payload.conflictKeyHash).toBe(KEY_HASH);
        return inspectPayload();
      },
      fenceAssert: async () => undefined,
      now: () => now,
    });
    expect(result).toMatchObject({
      status: 'conflict_terminal', jobId, conflictId: CONFLICT_ID, sideCount: 2,
    });
    now += 100;
    const finished = await store.readJob(jobId);
    expect(finished).toMatchObject({
      status: 'conflict_terminal',
      outcome: 'conflict_terminal',
      phase: 'verify',
      reopenCondition: 'evidence_changed',
      cursor: { pageIndex: 1, scanned: 2, matched: 2 },
      result: { outcome: 'conflict_terminal', outboxId: null, reason: 'functional_multiple_values' },
    });
    const marker = await readConflictMarker(dataDir, CONFLICT_ID);
    expect(marker).toMatchObject({
      version: 1,
      conflictId: CONFLICT_ID,
      keyHash: KEY_HASH,
      state: 'conflict_terminal',
      reason: 'functional_multiple_values',
      jobId,
      sideIds: ['n_side_a', 'n_side_b'],
      sideCount: 2,
    });
    const markerRaw = await readFile(conflictPath(dataDir, CONFLICT_ID), 'utf8');
    expect(Buffer.byteLength(markerRaw, 'utf8')).toBeLessThanOrEqual(1024);
    expect(markerRaw).not.toContain('subject');
    if (process.platform !== 'win32') {
      expect((await stat(conflictPath(dataDir, CONFLICT_ID))).mode & 0o777).toBe(0o600);
    }
    const done = JSON.parse(await readFile(jobDonePath(dataDir, jobId), 'utf8'));
    expect(done).toMatchObject({
      kind: 'reconcile_job_done', status: 'conflict_terminal', outcome: 'conflict_terminal',
      result: { outcome: 'conflict_terminal', outboxId: null },
      reopenCondition: 'evidence_changed',
    });
  });

  it('单页 200ms 预算超限：保存 cursor/phase 回 pending，不写 marker；下一 tick 完成', async () => {
    const dataDir = await tempDir();
    let now = 20_000;
    let slow = true;
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const { job, lease, jobId } = await createLeasedJob(store, now);
    const callIpc = async () => {
      if (slow) now += FACT_CONFLICT_PAGE_BUDGET_MS + 50;
      return inspectPayload();
    };
    const first = await processFactConflictJob({
      job, store, session, lease, callIpc, fenceAssert: async () => undefined, now: () => now,
    });
    expect(first).toMatchObject({ status: 'retry', code: 'fact_page_budget_exceeded' });
    const pending = await store.readJob(jobId);
    expect(pending).toMatchObject({
      status: 'pending',
      phase: 'resolve',
      notBefore: now,
      lastError: { code: 'fact_page_budget_exceeded', retryable: true },
      cursor: { pageIndex: 1, scanned: 2, matched: 2 },
    });
    await expect(stat(conflictPath(dataDir, CONFLICT_ID))).rejects.toThrow();
    slow = false;
    const lease2 = await store.leaseJob({
      jobId, owner: 'coordinator', ownerToken: session.ownerToken, pid: session.pid,
      processStartTime: session.processStartTime, now,
    });
    expect(lease2.ok).toBe(true);
    const second = await processFactConflictJob({
      job: lease2.job, store, session, lease: lease2, callIpc,
      fenceAssert: async () => undefined, now: () => now,
    });
    expect(second.status).toBe('conflict_terminal');
    expect((await store.readJob(jobId)).cursor).toMatchObject({ pageIndex: 2, scanned: 4, matched: 4 });
  });

  it('冲突已消失/证据变化：job done completed 不写冲突 marker；不自动重排；冲突变化产生新 dedupeKey', async () => {
    const dataDir = await tempDir();
    let now = 30_000;
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const resolved = await createLeasedJob(store, now);
    const res1 = await processFactConflictJob({
      job: resolved.job, store, session, lease: resolved.lease,
      callIpc: async () => inspectPayload({ conflict: false, reason: 'resolved_or_non_functional' }),
      fenceAssert: async () => undefined, now: () => now,
    });
    expect(res1).toMatchObject({ status: 'done', reason: 'resolved_or_non_functional' });
    const doneJob = await store.readJob(resolved.jobId);
    expect(doneJob).toMatchObject({ status: 'done', outcome: 'completed', result: { outcome: 'settled' } });
    await expect(stat(conflictPath(dataDir, CONFLICT_ID))).rejects.toThrow();

    const changed = await createLeasedJob(store, now, {
      conflictId: 'e'.repeat(64),
      evidenceHash: 'f'.repeat(64),
    });
    const res2 = await processFactConflictJob({
      job: changed.job, store, session, lease: changed.lease,
      callIpc: async () => inspectPayload({
        conflictId: '1'.repeat(64), evidenceHash: '2'.repeat(64),
      }),
      fenceAssert: async () => undefined, now: () => now,
    });
    expect(res2).toMatchObject({ status: 'done', reason: 'evidence_changed' });
    expect((await store.readJob(changed.jobId)).status).toBe('done');
  });

  it('cancel 语义：未终态可取消并写 done cancelled；重复幂等；终态拒绝；lease guard 拒绝旧 token 且零写', async () => {
    const dataDir = await tempDir();
    let now = 40_000;
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const { jobId } = await createLeasedJob(store, now);
    await expect(store.cancelJob({
      jobId, ownerToken: 'wrong', fencingToken: 1, now,
    })).rejects.toMatchObject({ code: 'stale_generation' });
    expect((await store.readJob(jobId)).status).toBe('leased');
    const cancelled = await store.cancelJob({
      jobId, ownerToken: session.ownerToken, fencingToken: 1, reason: 'test_cancel', now,
    });
    expect(cancelled).toMatchObject({ cancelled: true, duplicate: false });
    expect(cancelled.job).toMatchObject({
      status: 'cancelled', outcome: 'cancelled',
      result: { outcome: 'cancelled', outboxId: null, reason: 'test_cancel' },
      lease: { leaseUntil: 0 },
    });
    const done = JSON.parse(await readFile(jobDonePath(dataDir, jobId), 'utf8'));
    expect(done).toMatchObject({ status: 'cancelled', outcome: 'cancelled' });
    const again = await store.cancelJob({ jobId, now: now + 1 });
    expect(again).toMatchObject({ cancelled: true, duplicate: true });
    // 终态不可取消
    const terminal = await store.cancelJob({ jobId: 'rj_' + '0'.repeat(32), now });
    expect(terminal).toMatchObject({ cancelled: false, reason: 'not_found' });
    // cancelled job 不再执行/不写 marker
    const cancelledJob = await store.readJob(jobId);
    let ipcCalls = 0;
    const skipped = await processFactConflictJob({
      job: cancelledJob, store, session, lease: { fencingToken: 1 },
      callIpc: async () => { ipcCalls += 1; return inspectPayload(); },
      fenceAssert: async () => undefined, now: () => now,
    });
    expect(skipped).toMatchObject({ status: 'skipped', reason: 'cancelled' });
    expect(ipcCalls).toBe(0);
    await expect(stat(conflictPath(dataDir, CONFLICT_ID))).rejects.toThrow();
  });

  it('lease fencing：过期/被接管/旧 token 的 apply 校验失败零写 marker；writeConflict lease guard 拒绝', async () => {
    const dataDir = await tempDir();
    let now = 50_000;
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const { job, lease, jobId } = await createLeasedJob(store, now);
    // 旧 owner 在 inspect 时 lease 已过期（now 前进 >30s），且被新 owner 接管
    let ipcDone = false;
    const result = await processFactConflictJob({
      job, store, session, lease,
      callIpc: async () => {
        ipcDone = true;
        now += 40_000;
        return inspectPayload();
      },
      fenceAssert: async () => undefined,
      now: () => now,
    });
    expect(ipcDone).toBe(true);
    expect(result).toMatchObject({ status: 'skipped', reason: 'stale_generation' });
    await expect(stat(conflictPath(dataDir, CONFLICT_ID))).rejects.toThrow();
    const stale = await store.readJob(jobId);
    expect(stale.status).toBe('leased');
    // 新 owner 接管后 fencingToken+1；旧 token writeConflict lease guard 拒绝
    const lease2 = await store.leaseJob({
      jobId, owner: 'coordinator2', ownerToken: 'owner_2', pid: process.pid,
      processStartTime: session.processStartTime, now,
    });
    expect(lease2.ok).toBe(true);
    expect(lease2.fencingToken).toBe(2);
    await expect(store.writeConflict({
      conflictId: CONFLICT_ID,
      keyHash: KEY_HASH,
      sideIds: ['n_a'],
      state: 'conflict_terminal',
      reason: 'x',
      jobId,
      now,
      lease: { jobId, ownerToken: session.ownerToken, fencingToken: 1 },
    })).rejects.toMatchObject({ code: 'stale_generation' });
    await expect(stat(conflictPath(dataDir, CONFLICT_ID))).rejects.toThrow();
  });

  it('attempt/TTL/页数耗尽 -> conflict_terminal marker 终态；inspect 失败 retryable 退避、非 retryable 终态', async () => {
    const dataDir = await tempDir();
    let now = 60_000;
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const { job, lease, jobId } = await createLeasedJob(store, now);
    const exhausted = { ...job, attempts: 9 };
    const terminal = await processFactConflictJob({
      job: exhausted, store, session, lease,
      callIpc: async () => inspectPayload(),
      fenceAssert: async () => undefined, now: () => now,
    });
    expect(terminal).toMatchObject({ status: 'conflict_terminal', code: 'fact_job_limits_exhausted' });
    const marker = await readConflictMarker(dataDir, CONFLICT_ID);
    expect(marker).toMatchObject({ state: 'conflict_terminal', reason: 'fact_job_limits_exhausted' });
    expect((await store.readJob(jobId)).status).toBe('conflict_terminal');

    // retryable IPC 错误 -> reschedule pending 保留 cursor；不断重试直到 attempts max 后终态
    const dir2 = await tempDir();
    const store2 = new ReconcileJobStore({ dataDir: dir2, now: () => now });
    await store2.init();
    const { job: job2, lease: lease2, jobId: jobId2 } = await createLeasedJob(store2, now, {
      conflictId: '3'.repeat(64), evidenceHash: '4'.repeat(64),
    });
    const retry = await processFactConflictJob({
      job: job2, store: store2, session, lease: lease2,
      callIpc: async () => { throw Object.assign(new Error('stale'), { code: 'index_stale', retryable: true }); },
      fenceAssert: async () => undefined, now: () => now,
    });
    expect(retry).toMatchObject({ status: 'retry', code: 'index_stale' });
    const rescheduled = await store2.readJob(jobId2);
    expect(rescheduled).toMatchObject({
      status: 'pending', lastError: { code: 'index_stale', retryable: true },
    });
    expect(rescheduled.notBefore).toBeGreaterThan(now);
  });

  it('scanFactConflictsForTick：分页扫描幂等创建 fact_conflict job；marker terminal 跳过；reopen 上限（1+3/24h）', async () => {
    const dataDir = await tempDir();
    let now = 70_000;
    const store = new ReconcileJobStore({ dataDir, now: () => now, maxOpenJobs: 10 });
    await store.init();
    const conflicts = [
      { keyHash: KEY_HASH, conflictId: CONFLICT_ID, sideIds: ['n_a', 'n_b'], sideCount: 2, evidenceHash: EVIDENCE_HASH },
      { keyHash: '5'.repeat(64), conflictId: '6'.repeat(64), sideIds: ['n_c', 'n_d'], sideCount: 2, evidenceHash: '7'.repeat(64) },
    ];
    const calls = [];
    const callIpc = async (method, payload) => {
      calls.push(payload);
      expect(method).toBe('capability.factConflicts');
      expect(payload.fence).toEqual({ ownerToken: session.ownerToken, epoch: session.epoch });
      return {
        state: 'ready',
        retryable: false,
        conflicts: payload.afterKeyHash ? [] : conflicts,
        nextAfterKeyHash: null,
        hasMore: false,
      };
    };
    const result = await scanFactConflictsForTick({
      store, dataDir, session, callIpc, now: () => now,
    });
    expect(result).toMatchObject({ created: 2, reused: 0, skipped: 0, pages: 1, cursor: null });
    expect(calls[0].limit).toBe(100);
    const jobs = await store.listJobs();
    expect(jobs).toHaveLength(2);
    for (const conflict of conflicts) {
      const dedupeKey = jobDedupeKey({
        kind: 'fact_conflict',
        scopeHash: conflict.keyHash,
        conflictId: conflict.conflictId,
        evidenceHash: conflict.evidenceHash,
      });
      const job = jobs.find((entry) => entry.jobId === jobIdOf(dedupeKey));
      expect(job).toMatchObject({
        kind: 'fact_conflict',
        scopeHash: conflict.keyHash,
        conflictId: conflict.conflictId,
        evidenceHash: conflict.evidenceHash,
        status: 'pending',
        phase: 'scan',
        maxAttempts: 8,
        reopenCondition: 'evidence_changed',
        options: { allowPlanner: false, pageSize: 100 },
      });
    }
    // 重复扫描：open job 幂等复用
    const again = await scanFactConflictsForTick({
      store, dataDir, session, callIpc, now: () => now,
    });
    expect(again).toMatchObject({ created: 0, reused: 2 });
    // marker terminal 已存在且同 conflictId -> skip（不重建 job）
    await store.writeConflict({
      conflictId: conflictId('8'),
      keyHash: '9'.repeat(64),
      sideIds: ['n_e', 'n_f'],
      state: 'conflict_terminal',
      reason: 'functional_multiple_values',
      jobId: null,
      now,
    });
    const markerConflict = {
      keyHash: '9'.repeat(64), conflictId: conflictId('8'),
      sideIds: ['n_e', 'n_f'], sideCount: 2, evidenceHash: '0'.repeat(64),
    };
    conflicts.push(markerConflict);
    const skippedResult = await scanFactConflictsForTick({
      store, dataDir, session, callIpc, now: () => now,
    });
    expect(skippedResult).toMatchObject({ created: 0, skipped: 1 });
    // marker 移除后走 reopen 上限（同 keyHash 24h 最多 4 个 job）
    await rm(conflictPath(dataDir, conflictId('8')));
    for (let i = 0; i < 4; i += 1) {
      conflicts[2] = {
        keyHash: '9'.repeat(64),
        conflictId: conflictId(`a${i}`),
        sideIds: [`n_${i}`, `m_${i}`],
        sideCount: 2,
        evidenceHash: '0'.repeat(63) + String(i),
      };
      const r = await scanFactConflictsForTick({
        store, dataDir, session, callIpc, now: () => now,
      });
      expect(r.created + r.reused + r.skipped + (r.full ? 1 : 0)).toBeGreaterThanOrEqual(1);
      if (i < 3) expect(r.created).toBe(1);
    }
    // 第 5 个同 key marker 缺失但 24h reopen 达到上限 -> skip（或 open jobs full）
    conflicts[2] = {
      keyHash: '9'.repeat(64),
      conflictId: conflictId('af'),
      sideIds: ['n_f1', 'm_f1'],
      sideCount: 2,
      evidenceHash: 'f'.repeat(64),
    };
    const limitResult = await scanFactConflictsForTick({
      store, dataDir, session, callIpc, now: () => now,
    });
    expect(limitResult.created).toBe(0);
    expect(limitResult.skipped + (limitResult.full ? 1 : 0)).toBeGreaterThanOrEqual(1);
  });
});

function conflictId(prefix) {
  return String(prefix).padStart(64, '0').slice(-64).replace(/[^0-9a-f]/g, '0');
}
