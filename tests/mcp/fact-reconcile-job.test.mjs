// C2.2 paged fact_conflict reconcile job：状态机/分页预算/取消/幂等/lease fencing/扫描 reopening 上限 + 真实 worker E2E。
import { describe, it, expect, afterEach } from '@jest/globals';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ReconcileJobStore,
  conflictPath,
  jobDonePath,
  jobDedupeKey,
  jobIdOf,
  readConflictMarker,
} from '../../packages/mcp/src/reconcile-jobs.mjs';
import { canonicalJson } from '../../packages/mcp/src/reconcile-safe-lock.mjs';
import { openCapabilityBarrier } from '../../packages/mcp/src/reconcile-barrier.mjs';
import { ReconcileCoordinator } from '../../packages/mcp/src/reconcile-coordinator.mjs';
import {
  FACT_CONFLICT_MARKER_MAX_BYTES,
  FACT_CONFLICT_PAGE_BUDGET_MS,
  FactConflictMarkerError,
  buildFactConflictMarker,
  factConflictSideIdsHash,
  processFactConflictJob,
  scanFactConflictsForTick,
} from '../../packages/mcp/src/fact-reconcile-job.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

const cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
});

async function tempDir(prefix = 'c22-job-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function waitForFile(path, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const st = await stat(path);
      if (st.isFile()) return;
    } catch { /* wait */ }
    if (Date.now() > deadline) throw new Error(`waitForFile timeout: ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const KEY_HASH = 'a'.repeat(64);
const CONFLICT_ID = `cf_${'b'.repeat(32)}`;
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
    // 先初始化独立 barrier DB（真实 fresh barrier 会拒绝已有 durable 引用，这是设计行为）。
    const initialBarrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    expect(initialBarrier.isHealthy()).toBe(true);
    await initialBarrier.close();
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
      sideIdsHash: factConflictSideIdsHash(['n_side_a', 'n_side_b']),
      sideCount: 2,
      truncated: false,
      createdAt: 10_000,
      updatedAt: 10_000,
    });
    const markerRaw = await readFile(conflictPath(dataDir, CONFLICT_ID), 'utf8');
    expect(Buffer.byteLength(markerRaw, 'utf8')).toBeLessThanOrEqual(FACT_CONFLICT_MARKER_MAX_BYTES);
    expect(Buffer.byteLength(canonicalJson(marker), 'utf8')).toBeLessThanOrEqual(FACT_CONFLICT_MARKER_MAX_BYTES);
    expect(markerRaw).not.toContain('subject');
    // conflictId 使用既有 cf_<32hex> marker 命名空间
    expect(marker.conflictId).toMatch(/^cf_[0-9a-f]{32}$/);
    // barrier 读取/状态健康（独立 barrier DB 不因 marker 字段不兼容损坏）
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    try {
      expect(barrier.isHealthy()).toBe(true);
      expect((await barrier.status()).state).toBe('ok');
    } finally {
      await barrier.close().catch(() => undefined);
    }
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

  it('预算在 decide 后超限（慢盘 recheck/写元数据）：保存 cursor/phase=decide 无退避回 pending，下一 tick 跳过重复 decide 写入完成', async () => {
    const dataDir = await tempDir();
    let now = 25_000;
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const { job, lease, jobId } = await createLeasedJob(store, now);
    let calls = 0;
    let slowRecheck = true;
    const callIpc = async () => {
      calls += 1;
      if (slowRecheck && calls === 2) now += FACT_CONFLICT_PAGE_BUDGET_MS + 50;
      return inspectPayload();
    };
    const first = await processFactConflictJob({
      job, store, session, lease, callIpc,
      fenceAssert: async () => undefined, now: () => now,
    });
    expect(first).toMatchObject({ status: 'retry', code: 'fact_page_budget_exceeded' });
    const pending = await store.readJob(jobId);
    expect(pending).toMatchObject({
      status: 'pending',
      phase: 'decide',
      cursor: { pageIndex: 1, scanned: 2, matched: 2 },
      lastError: { code: 'fact_page_budget_exceeded', retryable: true },
    });
    expect(pending.notBefore).toBe(now);
    await expect(stat(conflictPath(dataDir, CONFLICT_ID))).rejects.toThrow();
    slowRecheck = false;
    const lease2 = await store.leaseJob({
      jobId, owner: 'coordinator', ownerToken: session.ownerToken, pid: session.pid,
      processStartTime: session.processStartTime, now,
    });
    expect(lease2.ok).toBe(true);
    const second = await processFactConflictJob({
      job: lease2.job, store, session, lease: lease2, callIpc,
      fenceAssert: async () => undefined, now: () => now,
    });
    expect(second).toMatchObject({
      status: 'conflict_terminal', jobId, conflictId: CONFLICT_ID, sideCount: 2,
    });
    const marker = await readConflictMarker(dataDir, CONFLICT_ID);
    expect(marker).toMatchObject({
      conflictId: CONFLICT_ID, state: 'conflict_terminal', sideCount: 2,
    });
    // budgetResume 成功完成 marker/apply 前必须写回本次已完成 cursor（不能停留上一 attempt）。
    const finished = await store.readJob(jobId);
    expect(finished).toMatchObject({
      status: 'conflict_terminal',
      phase: 'verify',
      cursor: { afterId: 'n_side_b', pageIndex: 2, scanned: 4, matched: 4 },
    });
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
      conflictId: `cf_${'e'.repeat(32)}`,
      evidenceHash: 'f'.repeat(64),
    });
    const res2 = await processFactConflictJob({
      job: changed.job, store, session, lease: changed.lease,
      callIpc: async () => inspectPayload({
        conflictId: `cf_${'1'.repeat(32)}`, evidenceHash: '2'.repeat(64),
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
      conflictId: `cf_${'3'.repeat(32)}`, evidenceHash: '4'.repeat(64),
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
      { keyHash: '5'.repeat(64), conflictId: `cf_${'6'.repeat(32)}`, sideIds: ['n_c', 'n_d'], sideCount: 2, evidenceHash: '7'.repeat(64) },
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

  it('scanFactConflictsForTick：200ms 预算逐 conflict 检查，超限保存 last keyHash cursor 返回 budgetExceeded', async () => {
    const dataDir = await tempDir();
    const store = new ReconcileJobStore({ dataDir, now: () => 100_000, maxOpenJobs: 10 });
    await store.init();
    const conflicts = [1, 2, 3].map((n) => ({
      keyHash: String(n).repeat(64),
      conflictId: `cf_${String(n).repeat(32)}`,
      sideIds: [`n_${n}_a`, `n_${n}_b`],
      sideCount: 2,
      evidenceHash: String(n + 3).repeat(64),
    }));
    let nowCalls = 0;
    const now = () => {
      nowCalls += 1;
      return 100_000 + nowCalls * 90;
    };
    const result = await scanFactConflictsForTick({
      store,
      dataDir,
      session,
      now,
      budgetMs: 200,
      callIpc: async (method, payload) => {
        expect(method).toBe('capability.factConflicts');
        expect(payload.afterKeyHash).toBeNull();
        return {
          state: 'ready',
          retryable: false,
          conflicts,
          nextAfterKeyHash: null,
          hasMore: false,
        };
      },
    });
    expect(result).toMatchObject({
      created: 1,
      reused: 0,
      skipped: 0,
      pages: 0,
      cursor: conflicts[0].keyHash,
      budgetExceeded: true,
    });
    const jobs = await store.listJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      kind: 'fact_conflict',
      scopeHash: conflicts[0].keyHash,
      conflictId: conflicts[0].conflictId,
    });
  });

  it('scanFactConflictsForTick：invalid/reused/skipped 前缀也推进 cursor，慢盘预算耗尽不回退页首', async () => {
    const dataDir = await tempDir();
    const store = new ReconcileJobStore({ dataDir, now: () => 100_000, maxOpenJobs: 10 });
    await store.init();
    const invalidKey = '0'.repeat(64);
    const reusedKey = '1'.repeat(64);
    const markerKey = '2'.repeat(64);
    const nextKey = '3'.repeat(64);
    const conflictA = {
      keyHash: reusedKey,
      conflictId: `cf_${'a'.repeat(32)}`,
      sideIds: ['n_a', 'n_b'],
      sideCount: 2,
      evidenceHash: 'b'.repeat(64),
    };
    await store.createOrGetJob({
      kind: 'fact_conflict',
      scopeHash: reusedKey,
      conflictId: conflictA.conflictId,
      evidenceHash: conflictA.evidenceHash,
    });
    const markerConflict = {
      keyHash: markerKey,
      conflictId: `cf_${'c'.repeat(32)}`,
      sideIds: ['n_c', 'n_d'],
      sideCount: 2,
      evidenceHash: 'd'.repeat(64),
    };
    await store.writeConflict({
      conflictId: markerConflict.conflictId,
      keyHash: markerKey,
      sideIds: ['n_c', 'n_d'],
      state: 'conflict_terminal',
      reason: 'functional_multiple_values',
      jobId: null,
      now: 100_000,
    });
    const nextConflict = {
      keyHash: nextKey,
      conflictId: `cf_${'e'.repeat(32)}`,
      sideIds: ['n_e', 'n_f'],
      sideCount: 2,
      evidenceHash: 'f'.repeat(64),
    };
    const conflicts = [
      {
        keyHash: invalidKey,
        conflictId: 'cf_short',
        sideIds: ['n_x'],
        sideCount: 1,
        evidenceHash: '1'.repeat(64),
      },
      conflictA,
      markerConflict,
      nextConflict,
    ];
    let nowCalls = 0;
    const now = () => {
      nowCalls += 1;
      return nowCalls <= 5 ? 100_000 : 100_500;
    };
    const result = await scanFactConflictsForTick({
      store,
      dataDir,
      session,
      now,
      budgetMs: 200,
      callIpc: async () => ({
        state: 'ready',
        retryable: false,
        conflicts,
        nextAfterKeyHash: null,
        hasMore: false,
      }),
    });
    expect(result).toMatchObject({
      created: 0,
      reused: 1,
      skipped: 2,
      pages: 0,
      cursor: markerKey,
      budgetExceeded: true,
    });
    const jobs = await store.listJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      kind: 'fact_conflict',
      scopeHash: reusedKey,
      conflictId: conflictA.conflictId,
    });
    expect(jobs.some((job) => job.conflictId === nextConflict.conflictId)).toBe(false);
  });

  it('ReconcileCoordinator fact 扫描 cursor 持久化：worker 重启后携带 afterKeyHash 从 last keyHash 续扫，完成后清理', async () => {
    const dataDir = await tempDir();
    const store = new ReconcileJobStore({ dataDir, now: () => 50_000, maxOpenJobs: 10 });
    await store.init();
    const keyA = '1'.repeat(64);
    const keyB = '2'.repeat(64);
    const conflictA = {
      keyHash: keyA, conflictId: `cf_${'a'.repeat(32)}`,
      sideIds: ['n_a', 'n_b'], sideCount: 2, evidenceHash: 'b'.repeat(64),
    };
    const conflictB = {
      keyHash: keyB, conflictId: `cf_${'c'.repeat(32)}`,
      sideIds: ['n_c', 'n_d'], sideCount: 2, evidenceHash: 'd'.repeat(64),
    };
    let nowCalls = 0;
    const firstNow = () => {
      nowCalls += 1;
      return nowCalls <= 3 ? 10_000 : 20_000;
    };
    const firstPages = [];
    const coordinator1 = new ReconcileCoordinator({
      dataDir,
      now: firstNow,
      ipc: {
        request: async (method, payload) => {
          expect(method).toBe('capability.factConflicts');
          firstPages.push(payload);
          return {
            ok: true,
            result: {
              state: 'ready',
              retryable: false,
              conflicts: payload.afterKeyHash ? [] : [conflictA],
              nextAfterKeyHash: payload.afterKeyHash ? null : keyA,
              hasMore: !payload.afterKeyHash,
            },
          };
        },
      },
    });
    const first = await coordinator1.scanFactConflicts(session, store);
    expect(first.cursor).toBe(keyA);
    expect(firstPages[0].afterKeyHash).toBeNull();
    const cursorPath = join(dataDir, 'reconcile', 'fact-scan-cursor.json');
    expect(JSON.parse(await readFile(cursorPath, 'utf8'))).toEqual({ version: 1, cursor: keyA });

    const secondPages = [];
    const coordinator2 = new ReconcileCoordinator({
      dataDir,
      now: () => 30_000,
      ipc: {
        request: async (method, payload) => {
          expect(method).toBe('capability.factConflicts');
          secondPages.push(payload);
          return {
            ok: true,
            result: {
              state: 'ready',
              retryable: false,
              conflicts: payload.afterKeyHash === keyA ? [conflictB] : [],
              nextAfterKeyHash: null,
              hasMore: false,
            },
          };
        },
      },
    });
    const second = await coordinator2.scanFactConflicts(session, store);
    expect(secondPages[0].afterKeyHash).toBe(keyA);
    expect(second).toMatchObject({ created: 1, reused: 0, skipped: 0, pages: 1, cursor: null });
    await expect(stat(cursorPath)).rejects.toMatchObject({ code: 'ENOENT' });
    const jobs = await store.listJobs();
    expect(jobs).toHaveLength(2);
    expect(jobs.map((job) => job.scopeHash).sort()).toEqual([keyA, keyB].sort());
  });

  it('marker 冻结契约：17..64 侧确定性排序/截断前缀/sideIdsHash/truncated/≤1024B + read/cleanup/barrier；>64/非法 ID fail-closed', async () => {
    const dataDir = await tempDir();
    let now = 80_000;
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const initialBarrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    expect(initialBarrier.isHealthy()).toBe(true);
    await initialBarrier.close();
    for (const total of [17, 33, 64]) {
      // 80-byte 合法 ID（≤128）：17 侧即已超过 1KiB，必须真实截断。
      const rawIds = Array.from({ length: total }, (_, i) => (
        `node_${String(total - i).padStart(75, '0')}`
      ));
      const expectedSorted = [...rawIds].sort();
      const cid = `cf_${total.toString(16).padStart(32, '0')}`;
      const marker = buildFactConflictMarker({
        conflictId: cid,
        keyHash: KEY_HASH,
        jobId: `rj_${'1'.repeat(32)}`,
        reason: 'functional_multiple_values',
        state: 'conflict_terminal',
        sideIds: rawIds,
        createdAt: now,
        updatedAt: now,
      });
      expect(marker).toMatchObject({
        version: 1,
        conflictId: cid,
        keyHash: KEY_HASH,
        state: 'conflict_terminal',
        reason: 'functional_multiple_values',
        jobId: `rj_${'1'.repeat(32)}`,
        sideCount: total,
        createdAt: now,
        updatedAt: now,
      });
      expect(marker.sideIds).toEqual(expectedSorted.slice(0, marker.sideIds.length));
      expect(marker.sideIds.length).toBeLessThanOrEqual(total);
      expect(marker.truncated).toBe(marker.sideIds.length < total);
      expect(marker.sideIdsHash).toBe(factConflictSideIdsHash(marker.sideIds));
      expect(marker.sideIdsHash).toMatch(/^[0-9a-f]{64}$/);
      expect(Buffer.byteLength(JSON.stringify(marker), 'utf8')).toBeLessThanOrEqual(FACT_CONFLICT_MARKER_MAX_BYTES);
      expect(Buffer.byteLength(canonicalJson(marker), 'utf8')).toBeLessThanOrEqual(FACT_CONFLICT_MARKER_MAX_BYTES);
      // 17..64 侧必须真实发生截断（64/33/17 个 ID 均超过 1KiB 预算）
      if (total >= 17) expect(marker.truncated).toBe(true);
      await store.writeConflict({ ...marker, now, sideCount: total });
      const persisted = await store.readConflict(cid);
      expect(persisted).toMatchObject({
        version: 1,
        conflictId: cid,
        keyHash: KEY_HASH,
        state: 'conflict_terminal',
        reason: 'functional_multiple_values',
        jobId: `rj_${'1'.repeat(32)}`,
        sideCount: total,
        truncated: marker.truncated,
        sideIdsHash: marker.sideIdsHash,
        sideIds: marker.sideIds,
      });
      const rawBytes = await readFile(conflictPath(dataDir, cid), 'utf8');
      expect(Buffer.byteLength(rawBytes, 'utf8')).toBeLessThanOrEqual(FACT_CONFLICT_MARKER_MAX_BYTES);
      expect(rawBytes).not.toContain('subject');
    }
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    try {
      expect(barrier.isHealthy()).toBe(true);
      expect((await barrier.status()).state).toBe('ok');
    } finally {
      await barrier.close().catch(() => undefined);
    }
    // cleanup：30d 内保留，>=30d 清理 terminal marker（cleanup 精确识别 state/updatedAt）
    const cleanupId = `cf_${'c'.repeat(32)}`;
    await store.writeConflict({
      ...buildFactConflictMarker({
        conflictId: cleanupId,
        keyHash: KEY_HASH,
        jobId: null,
        reason: 'functional_multiple_values',
        state: 'conflict_terminal',
        sideIds: ['n_a', 'n_b'],
        createdAt: now,
        updatedAt: now,
      }),
      now,
    });
    expect((await store.cleanup(now + 29 * 24 * 60 * 60 * 1000)).removed).toBe(0);
    await expect(stat(conflictPath(dataDir, cleanupId))).resolves.toBeTruthy();
    const removed = await store.cleanup(now + 31 * 24 * 60 * 60 * 1000);
    expect(removed.removed).toBeGreaterThanOrEqual(1);
    await expect(stat(conflictPath(dataDir, cleanupId))).rejects.toMatchObject({ code: 'ENOENT' });

    // >64 sides fail-closed
    const tooMany = Array.from({ length: 65 }, (_, i) => `node_${String(i).padStart(3, '0')}`);
    expect(() => buildFactConflictMarker({
      conflictId: `cf_${'d'.repeat(32)}`,
      keyHash: KEY_HASH,
      sideIds: tooMany,
      now,
    })).toThrow(FactConflictMarkerError);
    try {
      buildFactConflictMarker({
        conflictId: `cf_${'d'.repeat(32)}`, keyHash: KEY_HASH, sideIds: tooMany, updatedAt: now,
      });
      throw new Error('expected fail-closed');
    } catch (error) {
      expect(error).toBeInstanceOf(FactConflictMarkerError);
      expect(error.code).toBe('fact_conflict_side_limit_exceeded');
    }
    for (const badIds of [
      ['bad id'],
      ['../evil'],
      [''],
      ['n_a', 'n_a'],
      ['n_a', 42],
    ]) {
      try {
        buildFactConflictMarker({
          conflictId: `cf_${'e'.repeat(32)}`, keyHash: KEY_HASH, sideIds: badIds, updatedAt: now,
        });
        throw new Error('expected fail-closed');
      } catch (error) {
        expect(error).toBeInstanceOf(FactConflictMarkerError);
        expect(['fact_conflict_side_id_invalid', 'fact_conflict_marker_invalid']).toContain(error.code);
      }
    }
    // processFactConflictJob 对非法/>64 侧 fail-closed：零 marker，job conflict_terminal 记录 code
    const { job, lease, jobId } = await createLeasedJob(store, now, {
      conflictId: `cf_${'f'.repeat(32)}`, evidenceHash: 'f'.repeat(64),
    });
    const failRes = await processFactConflictJob({
      job, store, session, lease,
      callIpc: async () => inspectPayload({
        conflictId: `cf_${'f'.repeat(32)}`, evidenceHash: 'f'.repeat(64),
        sideIds: tooMany.slice(0, 64), sideCount: 65,
      }),
      fenceAssert: async () => undefined, now: () => now,
    });
    expect(failRes).toMatchObject({ status: 'conflict_terminal', code: 'fact_conflict_side_limit_exceeded' });
    await expect(stat(conflictPath(dataDir, `cf_${'f'.repeat(32)}`))).rejects.toMatchObject({ code: 'ENOENT' });
    const failJob = await store.readJob(jobId);
    expect(failJob).toMatchObject({
      status: 'conflict_terminal',
      outcome: 'conflict_terminal',
      result: { outcome: 'conflict_terminal', reason: 'fact_conflict_side_limit_exceeded' },
    });
  });

  it('apply 前 fresh evidence 重校验：resolved/evidence_changed/sides 变化/lease 过期均零旧 marker/apply；stale 退避保留 cursor', async () => {
    const scenarios = [
      {
        name: 'resolved',
        second: () => inspectPayload({ conflict: false, reason: 'resolved_or_non_functional' }),
        expect: { status: 'done', reason: 'resolved_or_non_functional' },
        jobStatus: 'done',
        jobPhase: 'verify',
      },
      {
        name: 'evidence_changed',
        second: () => inspectPayload({
          conflictId: `cf_${'9'.repeat(32)}`, evidenceHash: '9'.repeat(64),
        }),
        expect: { status: 'done', reason: 'evidence_changed' },
        jobStatus: 'done',
        jobPhase: 'verify',
      },
      {
        name: 'sides_changed',
        second: () => inspectPayload({ sideIds: ['n_side_c', 'n_side_d'], sideCount: 2 }),
        expect: { status: 'done', reason: 'evidence_changed' },
        jobStatus: 'done',
        jobPhase: 'verify',
      },
      {
        name: 'stale_recheck',
        second: () => inspectPayload({
          state: 'stale', complete: false, retryable: true, code: 'index_stale',
        }),
        expect: { status: 'retry', code: 'index_stale' },
        jobStatus: 'pending',
        jobPhase: 'decide',
      },
    ];
    for (const scenario of scenarios) {
      const dataDir = await tempDir();
      let now = 90_000;
      const store = new ReconcileJobStore({ dataDir, now: () => now });
      await store.init();
      const { job, lease, jobId } = await createLeasedJob(store, now);
      let calls = 0;
      const res = await processFactConflictJob({
        job, store, session, lease,
        callIpc: async () => {
          calls += 1;
          return calls === 1 ? inspectPayload() : scenario.second();
        },
        fenceAssert: async () => undefined,
        now: () => now,
      });
      expect(res).toMatchObject(scenario.expect);
      expect(calls).toBe(2);
      const stored = await store.readJob(jobId);
      expect(stored).toMatchObject({
        status: scenario.jobStatus,
        phase: scenario.jobPhase,
        cursor: { pageIndex: 1, scanned: 2, matched: 2 },
      });
      await expect(stat(conflictPath(dataDir, CONFLICT_ID))).rejects.toMatchObject({ code: 'ENOENT' });
    }
    // fresh recheck 期间 lease 过期：skipped stale_generation，零 marker
    const dataDir = await tempDir();
    let now = 95_000;
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const { job, lease, jobId } = await createLeasedJob(store, now);
    let calls = 0;
    const expired = await processFactConflictJob({
      job, store, session, lease,
      callIpc: async () => {
        calls += 1;
        if (calls === 2) now += 40_000;
        return inspectPayload();
      },
      fenceAssert: async () => undefined,
      now: () => now,
    });
    expect(expired).toMatchObject({ status: 'skipped', reason: 'stale_generation' });
    await expect(stat(conflictPath(dataDir, CONFLICT_ID))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await store.readJob(jobId)).status).toBe('leased');
    // 新 owner 接管后完成且仅写一份 marker
    const lease2 = await store.leaseJob({
      jobId, owner: 'coord2', ownerToken: 'owner_2', pid: process.pid,
      processStartTime: session.processStartTime, now,
    });
    expect(lease2.ok).toBe(true);
    expect(lease2.fencingToken).toBe(2);
    const recovered = await processFactConflictJob({
      job: lease2.job, store,
      session: { ...session, ownerToken: 'owner_2' },
      lease: lease2,
      callIpc: async () => inspectPayload(),
      fenceAssert: async () => undefined,
      now: () => now,
    });
    expect(recovered.status).toBe('conflict_terminal');
    expect((await store.listConflicts()).filter((entry) => entry.conflictId === CONFLICT_ID)).toHaveLength(1);
  });

  it('SIGKILL/cursor 回归：apply 前 page kill -9 后新 lease 从持久 cursor/phase 接管，仅一份 marker/done', async () => {
    if (process.platform === 'win32') return;
    const dataDir = await tempDir();
    const readyFile = join(dataDir, 'ready.txt');
    const applyFile = join(dataDir, 'apply.txt');
    const scriptPath = join(dataDir, 'child-job.mjs');
    const jobsUrl = pathToFileURL(join(ROOT, 'packages/mcp/src/reconcile-jobs.mjs')).href;
    const jobRunnerUrl = pathToFileURL(join(ROOT, 'packages/mcp/src/fact-reconcile-job.mjs')).href;
    const inspectJson = JSON.stringify(inspectPayload());
    await writeFile(scriptPath, `
import { writeFile } from 'node:fs/promises';
import { ReconcileJobStore } from ${JSON.stringify(jobsUrl)};
import { processFactConflictJob } from ${JSON.stringify(jobRunnerUrl)};
const [dataDir, readyFile, applyFile] = process.argv.slice(2);
const now = () => Date.now();
const store = new ReconcileJobStore({ dataDir, now });
await store.init();
const session = {
  ownerToken: 'owner_sig', epoch: 1, sessionId: 'ses_sig', pid: process.pid,
  processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
  workerTokenHash: 'd'.repeat(64),
};
const created = await store.createOrGetJob({
  kind: 'fact_conflict', scopeHash: ${JSON.stringify(KEY_HASH)},
  conflictId: ${JSON.stringify(CONFLICT_ID)}, evidenceHash: ${JSON.stringify(EVIDENCE_HASH)},
  options: { allowPlanner: false, pageSize: 100 }, reopenCondition: 'evidence_changed',
});
const lease = await store.leaseJob({
  jobId: created.job.jobId, owner: 'coordinator', ownerToken: session.ownerToken,
  pid: session.pid, processStartTime: session.processStartTime, now: now(),
});
await writeFile(readyFile, created.job.jobId);
let calls = 0;
const callIpc = async () => {
  calls += 1;
  if (calls === 1) return ${inspectJson};
  await writeFile(applyFile, 'blocked-before-apply');
  setInterval(() => {}, 1000);
  await new Promise(() => {});
};
await processFactConflictJob({
  job: lease.job, store, session, lease, callIpc,
  fenceAssert: async () => undefined, now, pageBudgetMs: 60000,
});
`, { mode: 0o600 });
    const child = spawn(process.execPath, [scriptPath, dataDir, readyFile, applyFile], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let childStderr = '';
    child.stderr?.on('data', (chunk) => { childStderr += String(chunk); });
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    cleanups.push(async () => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    });
    try {
      await waitForFile(readyFile).catch((error) => {
        throw new Error(`${error.message}; childStderr=${childStderr.slice(-2000)}`);
      });
      await waitForFile(applyFile).catch((error) => {
        throw new Error(`${error.message}; childStderr=${childStderr.slice(-2000)}`);
      });
      const jobId = (await readFile(readyFile, 'utf8')).trim();
      expect(jobId).toMatch(/^rj_[0-9a-f]{32}$/);
      child.kill('SIGKILL');
      const exitInfo = await exited;
      expect(exitInfo.signal).toBe('SIGKILL');
      // 崩溃点：cursor/phase 已持久化，无 marker/apply 残留
      const store = new ReconcileJobStore({ dataDir, now: () => Date.now() });
      await store.init();
      const crashed = await store.readJob(jobId);
      expect(crashed).toMatchObject({
        status: 'leased',
        phase: 'decide',
        cursor: { pageIndex: 1, scanned: 2, matched: 2 },
      });
      await expect(stat(conflictPath(dataDir, CONFLICT_ID))).rejects.toMatchObject({ code: 'ENOENT' });
      // 新 owner 接管（旧 pid dead 立即可回收，不等 lease TTL），从 cursor 续跑完成
      const takeover = await store.leaseJob({
        jobId,
        owner: 'coordinator2',
        ownerToken: 'owner_after_sigkill',
        pid: process.pid,
        processStartTime: session.processStartTime,
        now: Date.now(),
      });
      expect(takeover.ok).toBe(true);
      expect(takeover.fencingToken).toBe(2);
      const recoveredSession = {
        ...session, ownerToken: 'owner_after_sigkill', pid: process.pid,
        workerTokenHash: 'e'.repeat(64),
      };
      const result = await processFactConflictJob({
        job: takeover.job,
        store,
        session: recoveredSession,
        lease: takeover,
        callIpc: async () => inspectPayload(),
        fenceAssert: async () => undefined,
        now: () => Date.now(),
        pageBudgetMs: 60000,
      });
      expect(result).toMatchObject({
        status: 'conflict_terminal', jobId, conflictId: CONFLICT_ID, sideCount: 2,
      });
      const finished = await store.readJob(jobId);
      expect(finished).toMatchObject({
        status: 'conflict_terminal',
        cursor: { pageIndex: 2, scanned: 4, matched: 4 },
      });
      const marker = await readConflictMarker(dataDir, CONFLICT_ID);
      expect(marker).toMatchObject({
        conflictId: CONFLICT_ID, state: 'conflict_terminal', sideCount: 2,
        sideIds: ['n_side_a', 'n_side_b'],
        sideIdsHash: factConflictSideIdsHash(['n_side_a', 'n_side_b']),
        truncated: false,
      });
      expect(await store.listConflicts()).toHaveLength(1);
      const done = JSON.parse(await readFile(jobDonePath(dataDir, jobId), 'utf8'));
      expect(done).toMatchObject({ status: 'conflict_terminal', outcome: 'conflict_terminal' });
    } finally {
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }
  }, 60000);
});

function conflictId(prefix) {
  const hex = String(prefix).replace(/[^0-9a-f]/g, '0');
  return `cf_${hex.padStart(32, '0').slice(-32)}`;
}
