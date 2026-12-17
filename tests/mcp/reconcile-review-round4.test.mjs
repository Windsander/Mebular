import { describe, it, expect, afterEach } from '@jest/globals';
import { open, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCapabilityBarrier } from '../../packages/mcp/src/reconcile-barrier.mjs';
import { ReconcileJobStore } from '../../packages/mcp/src/reconcile-jobs.mjs';
import { ReconcileSupervisor } from '../../packages/mcp/src/reconcile-supervisor.mjs';
import { canonicalJson, sha256Hex, writeJsonDurable } from '../../packages/mcp/src/reconcile-safe-lock.mjs';
import { maintenancePaths } from '../../packages/mcp/src/reconcile-maintenance.mjs';

const cleanups = [];
async function tempHome() {
  const home = await mkdtemp(join(tmpdir(), 'c21-round4-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const dataDir = join(home, 'memory-runtime');
  await mkdir(join(dataDir, 'outbox', 'dead'), { recursive: true, mode: 0o700 });
  await mkdir(join(dataDir, 'outbox', 'reconcile'), { recursive: true, mode: 0o700 });
  await mkdir(join(dataDir, 'reconcile'), { recursive: true, mode: 0o700 });
  return { home, dataDir };
}
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
});
function hex(label) { return sha256Hex(`round4-${label}`); }

function fakeLock(overrides = {}) {
  const now = Date.now();
  return {
    version: 1, ownerToken: 'maint_owner_4', epoch: 1, sessionId: 'ses_worker_4',
    pid: process.pid, processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
    workerTokenHash: sha256Hex('worker-token'), workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
    commandHash: '1'.repeat(64), argsFingerprint: '2'.repeat(64), homeHash: '3'.repeat(64), dataDirHash: '4'.repeat(64),
    acquiredAt: now, heartbeatAt: now, leaseUntil: now + 600_000, fenced: false, ...overrides,
  };
}

describe('C2.1 round4: job CAS, folded nonce, spill hard cap, journal fail-closed, supervisor guard/paging, move journal', () => {
  it('P1：job renew/finish/claim 使用 revision+fencingToken CAS；并发/旧 lease 不能把 done 写回 leased 或覆盖新 lease', async () => {
    const { dataDir } = await tempHome();
    let clock = 1000;
    const store = new ReconcileJobStore({ dataDir, now: () => clock });
    const procStart = Math.floor(Date.now() - process.uptime() * 1000);
    const created = await store.createOrGetJob({ kind: 'ambiguous', scopeHash: hex('job_scope'), lineageRootId: 'ob_job', evidenceHash: hex('job_ev') });
    const jobId = created.job.jobId;
    const l1 = await store.leaseJob({ jobId, owner: 'c1', ownerToken: 'owner_1', pid: process.pid, processStartTime: procStart, now: clock, leaseMs: 100 });
    expect(l1.ok).toBe(true);
    clock = 1050;
    // 并发 renew + finish：最终必为 done，renew 不得写回 leased
    const [renewRes, finishRes] = await Promise.all([
      store.renewJobLease({ jobId, ownerToken: 'owner_1', fencingToken: l1.fencingToken, now: clock, leaseMs: 100 }),
      store.finishJob({
        jobId, ownerToken: 'owner_1', fencingToken: l1.fencingToken,
        status: 'done', outcome: 'completed', result: { outcome: 'settled', outboxId: 'ob_job' }, now: clock,
      }),
    ]);
    expect(finishRes.done).toBe(true);
    const afterRace = await store.readJob(jobId);
    expect(afterRace.status).toBe('done');
    expect(renewRes.ok === true ? afterRace.lease.fencingToken === l1.fencingToken : true).toBe(true);
    // done 后 stale renew/finish/reschedule/update 被拒绝
    expect(await store.renewJobLease({ jobId, ownerToken: 'owner_1', fencingToken: l1.fencingToken, now: clock, leaseMs: 100 }))
      .toMatchObject({ ok: false });
    await expect(store.rescheduleJob({
      jobId, ownerToken: 'owner_1', fencingToken: l1.fencingToken, code: 'x', retryable: true, now: clock,
    })).rejects.toMatchObject({ code: 'stale_generation' });
    await expect(store.finishJob({
      jobId, ownerToken: 'owner_2', fencingToken: 2, status: 'done', outcome: 'completed', now: clock,
    })).rejects.toMatchObject({ code: 'stale_generation' });
    await expect(store.updateJob({
      jobId, ownerToken: 'owner_1', fencingToken: l1.fencingToken, expectedRevision: 0, phase: 'verify', now: clock,
    })).rejects.toMatchObject({ code: 'stale_generation' });

    // 新 lease claim 后旧 lease 的 renew/finish 不得覆盖新 lease
    const created2 = await store.createOrGetJob({ kind: 'ambiguous', scopeHash: hex('job_scope2'), lineageRootId: 'ob_job2', evidenceHash: hex('job_ev2') });
    const jobId2 = created2.job.jobId;
    clock = 2000;
    const a = await store.leaseJob({ jobId: jobId2, owner: 'c1', ownerToken: 'owner_a', pid: process.pid, processStartTime: procStart, now: clock, leaseMs: 100 });
    expect(a.ok).toBe(true);
    const revAfterA = (await store.readJob(jobId2)).revision;
    clock = 2200; // lease 过期
    const b = await store.leaseJob({ jobId: jobId2, owner: 'c2', ownerToken: 'owner_b', pid: process.pid, processStartTime: procStart, now: clock, leaseMs: 1000 });
    expect(b.ok).toBe(true);
    expect(b.fencingToken).toBeGreaterThan(a.fencingToken);
    expect((await store.readJob(jobId2)).revision).toBeGreaterThan(revAfterA);
    clock = 2201;
    expect(await store.renewJobLease({ jobId: jobId2, ownerToken: 'owner_a', fencingToken: a.fencingToken, now: clock, leaseMs: 1000 }))
      .toMatchObject({ ok: false, reason: 'stale_generation' });
    await expect(store.finishJob({
      jobId: jobId2, ownerToken: 'owner_a', fencingToken: a.fencingToken,
      status: 'done', outcome: 'completed', now: clock,
    })).rejects.toMatchObject({ code: 'stale_generation' });
    const stillB = await store.readJob(jobId2);
    expect(stillB.status).toBe('leased');
    expect(stillB.lease.ownerToken).toBe('owner_b');

    // 并发 claim 只一个赢家
    const created3 = await store.createOrGetJob({ kind: 'ambiguous', scopeHash: hex('job_scope3'), lineageRootId: 'ob_job3', evidenceHash: hex('job_ev3') });
    const jobId3 = created3.job.jobId;
    clock = 3000;
    const [c1, c2] = await Promise.all([
      store.leaseJob({ jobId: jobId3, owner: 'c1', ownerToken: 'owner_c1', pid: process.pid, processStartTime: procStart, now: clock, leaseMs: 1000 }),
      store.leaseJob({ jobId: jobId3, owner: 'c2', ownerToken: 'owner_c2', pid: process.pid, processStartTime: procStart, now: clock, leaseMs: 1000 }),
    ]);
    expect([c1.ok, c2.ok].filter(Boolean)).toHaveLength(1);
  });

  it('P1/P2：folded nonceDigests 加入全层唯一性（旧 nonce 重放/跨层冲突拒绝）；ledger bucketRootsMerkleRoot 对账；spill hard cap 含 incoming bytes/1024 段', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    cleanups.push(() => barrier.close());
    const nonce = '1'.repeat(32);
    const nonceDigest = sha256Hex(nonce);
    const entries = [{
      nonceDigest, attempt: 1, outcome: 'not_committed', evidenceHash: 'd'.repeat(64),
      auditDigest: hex('fold_audit'), consumedAt: now - 1000, scopeHash: hex('fold_scope'), holdToken: 'hold_fold_4',
    }];
    await barrier.appendSpillEntries(entries, { now });
    const folded = await barrier.foldProofSpill({ mode: 'fold', now });
    expect(folded.folded).toBe(1);
    const bucketsDir = join(dataDir, 'reconcile', 'proof-compacted', 'folded', 'buckets');
    const { readdir } = await import('node:fs/promises');
    const bucketFiles = (await readdir(bucketsDir)).filter((f) => f.startsWith('bucket-'));
    expect(bucketFiles.length).toBeGreaterThanOrEqual(1);
    const bucketRecords = [];
    for (const file of bucketFiles) {
      const bucket = JSON.parse(await (await import('node:fs/promises')).readFile(join(bucketsDir, file), 'utf8'));
      bucketRecords.push(bucket);
      // C5：folded nonce 改存分段链（bucket 不再内嵌无限 nonceDigests 数组）
      expect(bucket.nonceDigests).toBeUndefined();
      expect(bucket.nonceSegmentCount).toBeGreaterThanOrEqual(1);
    }
    const noncesDir = join(dataDir, 'reconcile', 'proof-compacted', 'folded', 'nonces');
    const { readdir: readdirNonces, readFile: readFileNonces } = await import('node:fs/promises');
    const segmentFiles = (await readdirNonces(noncesDir)).filter((f) => f.startsWith('bucket-'));
    expect(segmentFiles.length).toBeGreaterThanOrEqual(1);
    const segmentNonces = [];
    for (const file of segmentFiles) {
      const seg = JSON.parse(await readFileNonces(join(noncesDir, file), 'utf8'));
      segmentNonces.push(...seg.nonces);
    }
    expect(segmentNonces).toContain(nonceDigest);
    // 跨层旧 nonce 重放：在 hot history 写入同 nonce 不同绑定 -> scan fail-closed
    const scopeHash = hex('replay_scope');
    const location = { area: 'active', itemId: 'ob_replay' };
    const base = {
      v: 1, kind: 'proof_consumption', scopeHash, oldScopeHash: scopeHash, oldRequestId: 'req_replay',
      holdToken: 'hold_replay', attempt: 1, nonce, nonceDigest, outcome: 'not_committed',
      evidenceHash: 'd'.repeat(64), proofMac: 'c'.repeat(64), issuedAt: now - 10, expiresAt: now,
      location, itemId: 'ob_replay', consumedAt: now,
    };
    const rec = { ...base, auditDigest: sha256Hex(canonicalJson(base)) };
    const fileName = `${sha256Hex(canonicalJson({ v: 1, scopeHash, holdToken: 'hold_replay', attempt: 1, nonce }))}.json`;
    const historyDir = join(dataDir, 'reconcile', 'proof-consumption', 'history');
    await mkdir(historyDir, { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(historyDir, fileName), rec);
    await expect(barrier.reconcileProofConsumption({ now })).rejects.toMatchObject({ code: 'proof_consumption_corrupt' });
    await expect(barrier.recordProofConsumption({
      scopeHash, holdToken: 'hold_replay', attempt: 1, nonce, nonceDigest,
      outcome: 'not_committed', evidenceHash: 'd'.repeat(64), proofMac: 'c'.repeat(64),
      issuedAt: now, expiresAt: now + 10, consumedAt: now, auditDigest: 'a'.repeat(64),
      location, itemId: 'ob_replay',
    })).rejects.toMatchObject({ code: 'proof_consumption_corrupt' });
    await rm(join(historyDir, fileName), { force: true });

    // ledger bucketRootsMerkleRoot 篡改检测（重新 seal 后仍与 buckets 不一致）
    const ledgerPath = join(dataDir, 'reconcile', 'proof-compacted', 'folded', 'ledger.json');
    const ledger = JSON.parse(await (await import('node:fs/promises')).readFile(ledgerPath, 'utf8'));
    const tampered = { ...ledger, bucketRootsMerkleRoot: '0'.repeat(64), rootHash: '' };
    // 保持可校验的 seal 但 merkle 与实际 bucket 不一致
    const { sealFoldedLedger } = await import('../../packages/mcp/src/reconcile-proof-protocol.mjs');
    const { foldLedgerRootHash } = await import('../../packages/mcp/src/reconcile-proof-protocol.mjs');
    tampered.rootHash = foldLedgerRootHash(tampered);
    const sealedTampered = sealFoldedLedger(tampered);
    await writeJsonDurable(ledgerPath, sealedTampered);
    await expect(barrier.reconcileProofConsumption({ now })).rejects.toMatchObject({ code: 'proof_consumption_corrupt' });

    // spill hard cap：incoming planned bytes 计入（稀疏大文件 + incoming 小段超限）
    const dataDir2 = join(await tempHome().then((x) => x.home), 'memory-runtime');
    await mkdir(join(dataDir2, 'reconcile'), { recursive: true, mode: 0o700 });
    const barrier2 = await openCapabilityBarrier({ allowUnfenced: true, dataDir: dataDir2, now: () => now });
    cleanups.push(() => barrier2.close());
    const spillDir = join(dataDir2, 'reconcile', 'proof-compacted', 'spill');
    await mkdir(spillDir, { recursive: true, mode: 0o700 });
    const nearFullPath = join(spillDir, '00000001.json');
    const handle = await open(nearFullPath, 'w');
    await handle.truncate(256 * 1024 * 1024 - 512);
    await handle.close();
    const bigEntries = Array.from({ length: 16 }, (_, i) => ({
      nonceDigest: hex(`cap-${i}`), attempt: 1, outcome: 'not_committed', evidenceHash: 'd'.repeat(64),
      auditDigest: hex(`cap-audit-${i}`), consumedAt: now + i, scopeHash: hex('cap_scope'), holdToken: 'hold_cap',
    }));
    await expect(barrier2.appendSpillEntries(bigEntries, { now })).rejects.toMatchObject({ code: 'proof_compaction_history_overflow' });
    // 1024 段硬上限（即使字节很小）
    const dataDir3 = join(await tempHome().then((x) => x.home), 'memory-runtime');
    await mkdir(join(dataDir3, 'reconcile'), { recursive: true, mode: 0o700 });
    const barrier3 = await openCapabilityBarrier({ allowUnfenced: true, dataDir: dataDir3, now: () => now });
    cleanups.push(() => barrier3.close());
    const spillDir3 = join(dataDir3, 'reconcile', 'proof-compacted', 'spill');
    await mkdir(spillDir3, { recursive: true, mode: 0o700 });
    for (let i = 1; i <= 1024; i += 1) {
      await writeFile(join(spillDir3, `${String(i).padStart(8, '0')}.json`), '{}');
    }
    await expect(barrier3.appendSpillEntries([entries[0]], { now })).rejects.toMatchObject({ code: 'proof_compaction_history_overflow' });
  });

  it('P1：active_migration_journal malformed entries fail-closed 保留恢复记录；history→active 迁移 target_namespace=active 且 commit 后 generation 对齐', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    barrier.fault = async (phase) => {
      if (phase === 'after-proof-db-commit') throw new Error('fault-after-commit');
    };
    cleanups.push(() => barrier.close());
    const scopeHash = hex('move_scope');
    const holdToken = 'hold_move_4';
    await barrier.installHold({
      scopeHash, oldRequestId: 'req_move', holdToken, state: 'active', outcome: 'not_committed',
      evidenceIds: [], evidenceHashes: [], evidenceHash: 'd'.repeat(64), phase: 'reconciling',
      ownerToken: 'owner', workerEpoch: 1, workerPid: process.pid, workerStartTime: 1,
      workerTokenHash: 'a'.repeat(64), workerSession: 'ses', attempt: 1, now, expiresAt: now + 300_000,
    });
    const nonce = '2'.repeat(32);
    const location = { area: 'active', itemId: 'ob_move' };
    const base = {
      v: 1, kind: 'proof_consumption', scopeHash, oldScopeHash: scopeHash, oldRequestId: 'req_move',
      holdToken, attempt: 1, nonce, nonceDigest: sha256Hex(nonce), outcome: 'not_committed',
      evidenceHash: 'd'.repeat(64), proofMac: 'c'.repeat(64), issuedAt: now - 1000, expiresAt: now,
      location, itemId: 'ob_move', consumedAt: now,
    };
    const rec = { ...base, auditDigest: sha256Hex(canonicalJson(base)) };
    const fileName = `${sha256Hex(canonicalJson({ v: 1, scopeHash, holdToken, attempt: 1, nonce }))}.json`;
    const historyDir = join(dataDir, 'reconcile', 'proof-consumption', 'history');
    await mkdir(historyDir, { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(historyDir, fileName), rec);
    await expect(barrier.reconcileProofConsumption({ now })).rejects.toMatchObject({ message: 'fault-after-commit' });
    const row = barrier.db.prepare('SELECT * FROM active_migration_journal ORDER BY id DESC LIMIT 1').get();
    expect(row.state).toBe('committed');
    expect(row.target_namespace).toBe('active');
    expect(row.barrier_generation).toBe(barrier.barrierGeneration);
    await barrier.close();

    // malformed journal entries：重启 fail-closed 且保留 row
    const { dataDir: dataDir2 } = await tempHome();
    const barrier2 = await openCapabilityBarrier({ allowUnfenced: true, dataDir: dataDir2, now: () => now });
    barrier2.db.prepare(
      `INSERT INTO active_migration_journal(
        hold_token, scope_hash, attempt, barrier_generation, target_namespace,
        prepared_files_json, state, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run('h', hex('bad_scope'), 1, 1, 'history', '{malformed-json', 'prepared', now, now);
    await barrier2.close();
    const reopened = await openCapabilityBarrier({ allowUnfenced: true, dataDir: dataDir2, now: () => now });
    cleanups.push(() => reopened.close());
    expect(reopened.isHealthy()).toBe(false);
    const rawDb = new DatabaseSync(join(dataDir2, 'reconcile', 'capability-barriers.sqlite'), { readOnly: true });
    try {
      const rows = rawDb.prepare('SELECT COUNT(*) AS n FROM active_migration_journal').get();
      expect(Number(rows.n)).toBe(1);
    } finally {
      rawDb.close();
    }
  });

  it('P2：canAutoStartSidecar 对损坏/缺 pid/坏 JSON lock fail-closed；supervisor rebuild page 超过 100 items/64KiB 拒绝', async () => {
    const { home, dataDir } = await tempHome();
    const supervisor = new ReconcileSupervisor({
      home, dataDir, getApp: () => null, capability: null, sidecarSupervisor: null,
      provider: { readProcess: () => null },
      now: () => Date.now(),
    });
    const lockPath = maintenancePaths(dataDir).lockPath;
    const now = Date.now();
    await writeJsonDurable(lockPath, { version: 1, ownerToken: 'bad', leaseUntil: now + 60_000 });
    expect(await supervisor.canAutoStartSidecar()).toBe(false);
    await writeFile(lockPath, '{bad-json');
    expect(await supervisor.canAutoStartSidecar()).toBe(false);
    await writeJsonDurable(lockPath, fakeLock({ pid: 999_999_999, processStartTime: 1 }));
    expect(await supervisor.canAutoStartSidecar()).toBe(true);
    await writeJsonDurable(lockPath, fakeLock({ leaseUntil: now + 60_000, fenced: true }));
    expect(await supervisor.canAutoStartSidecar()).toBe(true);
    // 恢复 live lock + fake child 以测试 rebuild page 上限
    const token = 'r'.repeat(64);
    const lock = fakeLock({
      ownerToken: 'maint_page', epoch: 1, sessionId: 'ses_page', pid: process.pid,
      workerTokenHash: sha256Hex(token), leaseUntil: Date.now() + 600_000,
    });
    await writeJsonDurable(lockPath, lock);
    supervisor.child = { exitCode: null, connected: false, send() {}, kill() {} };
    supervisor.childPid = process.pid;
    supervisor.workerToken = token;
    const child = supervisor.child;
    const fencePayload = {
      v: 1, workerPid: lock.pid, workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
      workerTokenHash: lock.workerTokenHash, ownerToken: lock.ownerToken, epoch: lock.epoch,
      fence: { ownerToken: lock.ownerToken, epoch: lock.epoch },
    };
    const basePage = {
      ...fencePayload, scanId: `scan_${'a'.repeat(16)}`, pageIndex: 0, pageCount: 1,
      prevPageDigest: '0'.repeat(64), pageDigest: '0'.repeat(64), isFinalPage: true,
    };
    await expect(supervisor.handleRequest('settlementHold.rebuildBarrier', {
      ...basePage,
      items: Array.from({ length: 101 }, () => ({ kind: 'outbox_file' })),
    }, child, token)).rejects.toMatchObject({ code: 'barrier_repair_evidence_invalid' });
    await expect(supervisor.handleRequest('settlementHold.rebuildBarrier', {
      ...basePage,
      items: [{ kind: 'outbox_file', huge: 'x'.repeat(66 * 1024) }],
    }, child, token)).rejects.toMatchObject({ code: 'barrier_repair_evidence_invalid' });
    await supervisor.dispose();
  });
  it('P1：sidecar lifecycle fence 丢失后 pending restore 可恢复；start 失败 retryable 保留 pending；stop_incomplete 不报告 stopped', async () => {
    const { home, dataDir } = await tempHome();
    const sidecar = {
      running: true, stops: 0, starts: 0, failNextStart: false, stopResult: null,
      isRunning() { return this.running; },
      async stop() {
        this.stops += 1;
        if (this.stopResult) return this.stopResult;
        this.running = false;
        return { state: 'stopped', available: false, error: null };
      },
      async start() {
        this.starts += 1;
        if (this.failNextStart) {
          this.failNextStart = false;
          throw Object.assign(new Error('start_fail'), { code: 'sidecar_start_failed' });
        }
        this.running = true;
        return { state: 'ready', available: true };
      },
    };
    const token = 's'.repeat(64);
    const supervisor = new ReconcileSupervisor({
      home, dataDir, now: () => Date.now(),
      getApp: () => null, capability: null, sidecarSupervisor: sidecar,
      provider: { readProcess: () => null },
    });
    const child = { exitCode: null, connected: false, send() {}, kill() {} };
    supervisor.child = child;
    supervisor.childPid = process.pid;
    supervisor.workerToken = token;
    const lock = fakeLock({
      ownerToken: 'maint_side', epoch: 1, sessionId: 'ses_side', pid: process.pid,
      workerTokenHash: sha256Hex(token), leaseUntil: Date.now() + 600_000,
    });
    const fencePayload = {
      ownerToken: lock.ownerToken, epoch: lock.epoch,
      workerPid: lock.pid, workerStartTime: lock.processStartTime,
      workerSession: lock.sessionId, workerTokenHash: lock.workerTokenHash,
      fence: { ownerToken: lock.ownerToken, epoch: lock.epoch },
      timeoutMs: 100,
    };
    await writeJsonDurable(maintenancePaths(dataDir).lockPath, lock);
    const stopped = await supervisor.handleRequest('sidecar.stop', fencePayload, child, token);
    expect(stopped).toMatchObject({ stopped: true, wasRunning: true, restorePending: true });
    expect(sidecar.running).toBe(false);
    // tick 内 session 被 fence/revoked：旧 fence start 仍可恢复 pending sidecar（无其它 live lock）
    await writeJsonDurable(maintenancePaths(dataDir).lockPath, { ...lock, fenced: true, revokedAt: Date.now() });
    const started = await supervisor.handleRequest('sidecar.start', fencePayload, child, token);
    expect(started).toEqual({ started: true });
    expect(sidecar.running).toBe(true);
    expect(supervisor.sidecarStoppedByWorker).toBe(false);
    // start failure retryable：pending 保留，下一次重试成功
    await writeJsonDurable(maintenancePaths(dataDir).lockPath, lock);
    await supervisor.handleRequest('sidecar.stop', fencePayload, child, token);
    expect(supervisor.sidecarStoppedByWorker).toBe(true);
    await writeJsonDurable(maintenancePaths(dataDir).lockPath, { ...lock, fenced: true, revokedAt: Date.now() });
    sidecar.failNextStart = true;
    await expect(supervisor.handleRequest('sidecar.start', fencePayload, child, token))
      .rejects.toMatchObject({ code: 'sidecar_start_failed', retryable: true });
    expect(supervisor.sidecarStoppedByWorker).toBe(true);
    expect(sidecar.running).toBe(false);
    await expect(supervisor.handleRequest('sidecar.start', fencePayload, child, token)).resolves.toEqual({ started: true });
    expect(supervisor.sidecarStoppedByWorker).toBe(false);
    // stop_incomplete：不得报告 stopped/清除状态
    await writeJsonDurable(maintenancePaths(dataDir).lockPath, lock);
    sidecar.running = true;
    sidecar.stopResult = { state: 'degraded', available: false, error: { code: 'stop_incomplete' } };
    await expect(supervisor.handleRequest('sidecar.stop', fencePayload, child, token))
      .rejects.toMatchObject({ code: 'sidecar_stop_incomplete' });
    expect(sidecar.running).toBe(true);
  });
});
