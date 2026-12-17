import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ReconcileJobStore,
  jobDedupeKey,
  jobIdOf,
  openReconcileJobStore,
  randomConflictId,
  readConflictMarker,
  jobDonePath,
} from '../../packages/mcp/src/reconcile-jobs.mjs';

const cleanups = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'c21-jobs-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
});

const SCOPE = 'a'.repeat(64);
const EVIDENCE = 'b'.repeat(64);

describe('C2.1 paged reconcile job / conflict marker 持久化（真实 FS）', () => {
  it('dedupeKey/jobId 确定；pending job 幂等复用；done completed 24h 复用；conflict_terminal 不算 completed', async () => {
    const dataDir = await tempDir();
    let now = 10_000;
    const store = await openReconcileJobStore({ dataDir, now: () => now });
    const dedupeKey = jobDedupeKey({ kind: 'ambiguous', scopeHash: SCOPE, lineageRootId: 'ob_1', evidenceHash: EVIDENCE });
    expect(dedupeKey).toMatch(/^[0-9a-f]{64}$/);
    const jobId = jobIdOf(dedupeKey);
    expect(jobId).toMatch(/^rj_[0-9a-f]{32}$/);
    const created = await store.createOrGetJob({ kind: 'ambiguous', scopeHash: SCOPE, lineageRootId: 'ob_1', evidenceHash: EVIDENCE });
    expect(created.reused).toBe(false);
    expect(created.job).toMatchObject({
      version: 1, jobId, dedupeKey, kind: 'ambiguous', status: 'pending', phase: 'scan',
      cursor: { afterId: null, pageIndex: 0, scanned: 0, matched: 0 },
      lease: null, attempts: 0, maxAttempts: 8, outcome: null, result: null,
    });
    const path = join(dataDir, 'reconcile', 'jobs', `${jobId}.json`);
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
    const reused = await store.createOrGetJob({ kind: 'ambiguous', scopeHash: SCOPE, lineageRootId: 'ob_1', evidenceHash: EVIDENCE });
    expect(reused.reused).toBe(true);
    expect(reused.job.jobId).toBe(jobId);

    // lease + cursor + finish completed
    const lease1 = await store.leaseJob({
      jobId, owner: 'coord', ownerToken: 'owner_1', pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000), now, leaseMs: 30_000,
    });
    expect(lease1.ok).toBe(true);
    expect(lease1.fencingToken).toBe(1);
    const secondLease = await store.leaseJob({
      jobId, owner: 'coord2', ownerToken: 'owner_2', pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000), now: now + 10,
    });
    expect(secondLease).toMatchObject({ ok: false, reason: 'leased' });
    const updated = await store.updateJob({
      jobId, ownerToken: 'owner_1', fencingToken: 1,
      cursor: { afterId: 'node_50', pageIndex: 1, scanned: 100, matched: 3 },
      phase: 'resolve', now: now + 100,
    });
    expect(updated.cursor).toMatchObject({ afterId: 'node_50', pageIndex: 1, scanned: 100, matched: 3 });
    const done = await store.finishJob({
      jobId, ownerToken: 'owner_1', fencingToken: 1,
      status: 'done', outcome: 'completed',
      result: { outcome: 'settled', outboxId: 'ob_1' }, now: now + 200,
    });
    expect(done.done).toBe(true);
    const doneFile = JSON.parse(await readFile(jobDonePath(dataDir, jobId), 'utf8'));
    expect(doneFile).toMatchObject({
      kind: 'reconcile_job_done', outcome: 'completed', status: 'done',
      expiresAt: now + 200 + 24 * 60 * 60 * 1000,
    });
    // 24h 内 done completed 复用，不再执行
    const reusedDone = await store.createOrGetJob({ kind: 'ambiguous', scopeHash: SCOPE, lineageRootId: 'ob_1', evidenceHash: EVIDENCE });
    expect(reusedDone.reused).toBe(true);
    expect(reusedDone.completed).toBe(true);
    // 过期后重新创建
    now = doneFile.expiresAt + 1;
    const recreated = await store.createOrGetJob({ kind: 'ambiguous', scopeHash: SCOPE, lineageRootId: 'ob_1', evidenceHash: EVIDENCE });
    expect(recreated.reused).toBe(false);
    expect(recreated.job.status).toBe('pending');

    // conflict_terminal 不是 completed：同 evidenceHash 被终态阻塞，不视为 completed
    const terminalJob = await store.createOrGetJob({ kind: 'fact_conflict', conflictId: 'cf_self', evidenceHash: EVIDENCE });
    const leaseT = await store.leaseJob({
      jobId: terminalJob.job.jobId, owner: 'coord', ownerToken: 'owner_term', pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000), now,
    });
    await store.finishJob({
      jobId: terminalJob.job.jobId, ownerToken: 'owner_term', fencingToken: leaseT.fencingToken,
      status: 'conflict_terminal', outcome: 'conflict_terminal', conflictTerminal: true,
      result: { outcome: 'conflict_terminal' }, now: now + 10,
    });
    const terminalAgain = await store.createOrGetJob({ kind: 'fact_conflict', conflictId: 'cf_self', evidenceHash: EVIDENCE });
    expect(terminalAgain.reused).toBe(true);
    expect(terminalAgain.terminal).toBe(true);
    expect(terminalAgain.completed).toBeUndefined();
  });

  it('lease fencingToken 单调递增；过期/owner dead 可接管；旧 token 更新/finish 抛 stale_generation 零写', async () => {
    const dataDir = await tempDir();
    let now = 20_000;
    const store = await openReconcileJobStore({ dataDir, now: () => now });
    const { job } = await store.createOrGetJob({ kind: 'ambiguous', scopeHash: SCOPE, evidenceHash: EVIDENCE });
    const lease1 = await store.leaseJob({
      jobId: job.jobId, owner: 'coord', ownerToken: 'owner_1', pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000), now, leaseMs: 1000,
    });
    expect(lease1.fencingToken).toBe(1);
    // 续租成功；过期后不能续租
    const renewed = await store.renewJobLease({
      jobId: job.jobId, ownerToken: 'owner_1', fencingToken: 1, now: now + 500, leaseMs: 5000,
    });
    expect(renewed.ok).toBe(true);
    expect(renewed.job.lease.leaseUntil).toBe(now + 5500);
    const staleRenew = await store.renewJobLease({
      jobId: job.jobId, ownerToken: 'owner_1', fencingToken: 1, now: now + 6000,
    });
    expect(staleRenew).toMatchObject({ ok: false, reason: 'lease_expired' });
    // 新 owner 接管：fencingToken+1
    const lease2 = await store.leaseJob({
      jobId: job.jobId, owner: 'coord2', ownerToken: 'owner_2', pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000), now: now + 6001, leaseMs: 5000,
    });
    expect(lease2.ok).toBe(true);
    expect(lease2.fencingToken).toBe(2);
    // 旧 fencingToken 更新/finish 被拒绝且零写
    await expect(store.updateJob({
      jobId: job.jobId, ownerToken: 'owner_1', fencingToken: 1, phase: 'apply', now: now + 6002,
    })).rejects.toMatchObject({ code: 'stale_generation' });
    await expect(store.finishJob({
      jobId: job.jobId, ownerToken: 'owner_1', fencingToken: 1, status: 'done', outcome: 'completed', now: now + 6003,
    })).rejects.toMatchObject({ code: 'stale_generation' });
    // 新 token 更新成功
    const fresh = await store.updateJob({
      jobId: job.jobId, ownerToken: 'owner_2', fencingToken: 2,
      cursor: { pageIndex: 2, scanned: 200 }, phase: 'apply', now: now + 6004,
    });
    expect(fresh.cursor.pageIndex).toBe(2);
    // notBefore backoff 阻止提前 lease
    await store.rescheduleJob({
      jobId: job.jobId, ownerToken: 'owner_2', fencingToken: 2,
      code: 'reconcile_retry', retryable: true, notBefore: now + 10_000, now: now + 6010,
    });
    const early = await store.leaseJob({
      jobId: job.jobId, owner: 'coord3', ownerToken: 'owner_3', pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000), now: now + 7000,
    });
    expect(early).toMatchObject({ ok: false, reason: 'backoff' });
    const onTime = await store.leaseJob({
      jobId: job.jobId, owner: 'coord3', ownerToken: 'owner_3', pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000), now: now + 10_001,
    });
    expect(onTime.ok).toBe(true);
    expect(onTime.fencingToken).toBe(3);
  });

  it('无正文/隐私：job/conflict/done 仅 IDs/hashes/enums/cursor/timestamps；conflict 状态机与 cleanup', async () => {
    const dataDir = await tempDir();
    let now = 30_000;
    const store = await new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    const conflictId = randomConflictId();
    const conflict = await store.writeConflict({
      conflictId,
      keyHash: 'c'.repeat(64),
      sideIds: ['node_a', 'node_b', 'node_a'],
      state: 'reconcile_pending',
      reason: 'functional_multiple_values',
      jobId: 'rj_1',
      now,
    });
    expect(conflict).toMatchObject({
      version: 1, conflictId, keyHash: 'c'.repeat(64), sideIds: ['node_a', 'node_b'],
      state: 'reconcile_pending', sideCount: 2, jobId: 'rj_1', createdAt: now, updatedAt: now,
    });
    const conflictPath = join(dataDir, 'reconcile', 'conflicts', `${conflictId}.json`);
    const rawText = await readFile(conflictPath, 'utf8');
    expect(rawText).not.toContain('SECRET_CONTENT');
    if (process.platform !== 'win32') expect((await stat(conflictPath)).mode & 0o777).toBe(0o600);
    expect(await readConflictMarker(dataDir, conflictId)).toMatchObject({ state: 'reconcile_pending' });
    await store.writeConflict({
      conflictId, keyHash: 'c'.repeat(64), sideIds: ['node_a', 'node_b'],
      state: 'conflict_terminal', reason: 'budget_exhausted', jobId: 'rj_1', now: now + 100,
    });
    const counts = await store.counts(now + 100);
    expect(counts.conflicts.terminal).toBe(1);
    expect((await store.listConflicts()).length).toBe(1);
    // done cleanup 24h 后删除
    const { job } = await store.createOrGetJob({ kind: 'fact_conflict', conflictId, evidenceHash: EVIDENCE });
    const lease = await store.leaseJob({
      jobId: job.jobId, owner: 'coord', ownerToken: 'owner_1', pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000), now,
    });
    await store.finishJob({
      jobId: job.jobId, ownerToken: 'owner_1', fencingToken: lease.fencingToken,
      status: 'conflict_terminal', outcome: 'conflict_terminal', conflictTerminal: true, now,
    });
    expect((await store.cleanup(now + 1000)).removed).toBe(0);
    expect((await store.cleanup(now + 24 * 60 * 60 * 1000 + 1)).removed).toBeGreaterThanOrEqual(1);
    // conflict_terminal marker 30d 后清理；reconcile_pending 不在此路径清理
    const pendingConflictId = randomConflictId();
    await store.writeConflict({
      conflictId: pendingConflictId, keyHash: 'd'.repeat(64), sideIds: ['node_c'],
      state: 'reconcile_pending', reason: 'budget_exhausted', jobId: 'rj_2', now,
    });
    expect((await store.cleanup(now + 29 * 24 * 60 * 60 * 1000)).removed).toBe(0);
    const removed30d = await store.cleanup(now + 100 + 30 * 24 * 60 * 60 * 1000);
    expect(removed30d.removed).toBeGreaterThanOrEqual(1);
    await expect(stat(conflictPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(join(dataDir, 'reconcile', 'conflicts', `${pendingConflictId}.json`))).resolves.toBeTruthy();
    // open jobs 达到上限拒绝新建（默认硬上限 1000，测试用小上限验证同一路径）
    const dataDir2 = await tempDir();
    const store2 = await openReconcileJobStore({ dataDir: dataDir2, now: () => now, maxOpenJobs: 2 });
    await store2.createOrGetJob({ kind: 'ambiguous', scopeHash: 'a'.repeat(64), lineageRootId: 'ob_0', evidenceHash: 'b'.repeat(64) });
    await store2.createOrGetJob({ kind: 'ambiguous', scopeHash: 'a'.repeat(64), lineageRootId: 'ob_1', evidenceHash: 'b'.repeat(64) });
    await expect(store2.createOrGetJob({
      kind: 'ambiguous', scopeHash: 'a'.repeat(64), lineageRootId: 'ob_overflow', evidenceHash: 'b'.repeat(64),
    })).rejects.toMatchObject({ code: 'reconcile_jobs_full', retryable: true });
  });
});
