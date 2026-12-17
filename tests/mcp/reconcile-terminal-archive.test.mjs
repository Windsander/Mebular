// C2.1 P1-6 terminal archive full：容量满保留 raw+marker/冲突标记、暂停新 job 但仍 drain 既有；
// TTL/清理释放容量后幂等归档、删 raw、清 marker，新 job 扫描恢复。

import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReconcileCoordinator, loadOutboxModules } from '../../packages/mcp/src/reconcile-coordinator.mjs';
import { sha256Hex, writeJsonDurable } from '../../packages/mcp/src/reconcile-safe-lock.mjs';

const cleanups = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'c21-terminal-archive-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
});

function oldItem(id) {
  const now = Date.now();
  return {
    version: 1, id, requestId: `req_${id}`, endpoint: '/write', method: 'POST',
    body: { items: [] }, createdAt: now - 1000, expiresAt: now + 30 * 24 * 60 * 60 * 1000,
    attempts: 1, lastAttemptAt: now - 500, lastError: null, state: 'active',
    lineageRootId: id, generation: 0, splitDepth: 0, parentId: null,
  };
}

describe('C2.1 terminal archive full 暂停新 job / 清理后归档恢复', () => {
  it('真实 FS：满时保留 raw conflict_terminal+conflict marker+marker、跳过 scan；TTL 清理后摘要落盘/raw 删除/新 job 恢复', async () => {
    const home = await tempDir();
    const dataDir = join(home, 'memory-runtime');
    await mkdir(join(dataDir, 'outbox', 'dead'), { recursive: true, mode: 0o700 });
    await mkdir(join(dataDir, 'outbox', 'reconcile'), { recursive: true, mode: 0o700 });
    await mkdir(join(dataDir, 'reconcile'), { recursive: true, mode: 0o700 });
    let current = Date.now();
    const now = () => current;
    const { workerHost, reintent } = await loadOutboxModules();
    const host = workerHost.createOutboxWorkerHost({ dataDir, now });
    await host.init();

    // 真实 raw conflict_terminal intent
    const old = oldItem('ob_term_full');
    await writeJsonDurable(join(dataDir, 'outbox', 'ob_term_full.json'), old);
    const prepared = await reintent.writePreparedReintentIntent(host, {
      oldItem: old, reason: 'state_unknown', now: current,
    }, { now: current });
    const terminalIntent = await reintent.updateReintentIntent(host, prepared.oldLineageRootId, (cur) => ({
      ...cur,
      status: 'conflict_terminal',
      lastError: { code: 'idempotency_conflict', at: current, retryable: false },
    }), { now: current });

    // 真实容量满：reintent-terminal 中 recent 大摘要占满 4MiB 配额（不可 TTL 删除）
    const terminalDir = join(dataDir, 'outbox', 'reintent-terminal');
    await mkdir(terminalDir, { recursive: true, mode: 0o700 });
    const filler = {
      version: 1, kind: 'reintent_terminal_summary', reintentKey: 'f'.repeat(64),
      oldLineageRootId: 'ob_filler', oldLeafId: 'ob_filler', oldLeafStateBefore: 'active',
      newId: 'ob_filler_new', status: 'conflict_terminal', reason: 'x'.repeat(4 * 1024 * 1024 - 100),
      terminalAt: current, protectionUntil: current + 1000,
      hashes: { oldSnapshotHash: 'a'.repeat(64), newBodyHash: 'b'.repeat(64), definitionDigest: 'd'.repeat(64) },
    };
    const fillerPath = join(terminalDir, `${filler.reintentKey}.json`);
    await writeFile(fillerPath, JSON.stringify(filler), { mode: 0o600 });

    // 新 ambiguous active 项：满时不得创建新 job
    const waiting = {
      ...oldItem('ob_waiting'),
      ambiguousUnresolved: { code: 'timeout', at: current, possibleCommit: true },
      meta: { capabilityScope: { v: 1, scopeHash: 'a'.repeat(64), route: 'write', requestId: 'req_ob_waiting', bodyHash: 'b'.repeat(64) } },
    };
    await writeJsonDurable(join(dataDir, 'outbox', 'ob_waiting.json'), waiting);

    // LCK-3 fence（worker session 已持维护锁）
    const session = {
      ownerToken: 'maint_terminal_test',
      epoch: 1,
      sessionId: 'ses_terminal_test',
      pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
      workerTokenHash: sha256Hex('worker-token'),
    };
    await writeJsonDurable(join(dataDir, 'reconcile', 'maintenance.lock'), {
      version: 1, ...session, workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
      commandHash: '1'.repeat(64), argsFingerprint: '2'.repeat(64), homeHash: '3'.repeat(64), dataDirHash: '4'.repeat(64),
      acquiredAt: current, heartbeatAt: current, leaseUntil: current + 600_000, fenced: false,
    });
    const ipcCalls = [];
    const coordinator = new ReconcileCoordinator({
      dataDir, home, now,
      maxJobsPerTick: 0,
      ipc: {
        request: async (method) => {
          ipcCalls.push(method);
          if (method === 'proofConsumption.planCleanup' || method === 'proofConsumption.planCompaction') {
            return { ok: true, result: { plan: null } };
          }
          return { ok: true, result: {} };
        },
      },
      proofKey: Buffer.alloc(32, 9),
    });

    const firstTick = await coordinator.runTick({ ...session, fenced: false, lost: false, expired: false });
    const markerPath = join(dataDir, 'outbox', 'reconcile', 'terminal-archive-full.json');
    await expect(stat(markerPath)).resolves.toBeTruthy();
    // raw 保留 + 摘要未写 + conflict marker 落盘
    expect(await reintent.readReintentIntent(join(dataDir, 'outbox'), terminalIntent.oldLineageRootId)).not.toBeNull();
    await expect(stat(join(terminalDir, `${terminalIntent.reintentKey}.json`))).rejects.toMatchObject({ code: 'ENOENT' });
    const conflictId = `cf_${sha256Hex(`terminal:${terminalIntent.reintentKey}`).slice(0, 32)}`;
    await expect(stat(join(dataDir, 'reconcile', 'conflicts', `${conflictId}.json`))).resolves.toBeTruthy();
    // 暂停新 job：scan 不创建任何 job（包括 waiting ambiguous）
    const jobDir = join(dataDir, 'reconcile', 'jobs');
    expect((await readdir(jobDir).catch(() => [])).filter((n) => n.endsWith('.json'))).toHaveLength(0);
    expect(firstTick.proofMaintenance.cleanup).toMatchObject({ skipped: true });
    expect(firstTick.proofMaintenance.compaction).toMatchObject({ skipped: true });

    // TTL 释放：filler 改为 31d 前；下一 tick 清理释放容量并幂等归档/删 raw/清 marker
    await writeFile(fillerPath, JSON.stringify({ ...filler, terminalAt: current - 31 * 24 * 60 * 60 * 1000 }), { mode: 0o600 });
    const secondTick = await coordinator.runTick({ ...session, fenced: false, lost: false, expired: false });
    expect(await reintent.readReintentIntent(join(dataDir, 'outbox'), terminalIntent.oldLineageRootId)).toBeNull();
    const summary = JSON.parse(await readFile(join(terminalDir, `${terminalIntent.reintentKey}.json`), 'utf8'));
    expect(summary).toMatchObject({
      kind: 'reintent_terminal_summary', status: 'conflict_terminal', reintentKey: terminalIntent.reintentKey,
    });
    await expect(stat(markerPath)).rejects.toMatchObject({ code: 'ENOENT' });
    // 新 job 扫描恢复：旧 pending+reintentIntent 已清理为 terminal dead（不重建 active/job），waiting ambiguous 产生新 job
    await expect(stat(join(dataDir, 'outbox', 'ob_term_full.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    const terminalDead = JSON.parse(await readFile(join(dataDir, 'outbox', 'dead', 'ob_term_full.json'), 'utf8'));
    expect(terminalDead).toMatchObject({ id: 'ob_term_full', state: 'dead', error: 'reconcile_conflict_ambiguous' });
    expect(terminalDead.reintentIntent).toBeUndefined();
    const jobFiles = (await readdir(jobDir)).filter((n) => n.endsWith('.json'));
    expect(jobFiles.length).toBeGreaterThanOrEqual(1);
    const jobs = [];
    for (const name of jobFiles) jobs.push(JSON.parse(await readFile(join(jobDir, name), 'utf8')));
    expect(jobs.some((job) => job.lineageRootId === 'ob_waiting' && job.status === 'pending')).toBe(true);
    expect(secondTick.scannedJobs).toBeGreaterThanOrEqual(1);
  }, 30000);
});
