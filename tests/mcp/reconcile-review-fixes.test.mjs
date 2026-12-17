// C2.1 二轮 review P0/P1 回归：P0-1 ab-committed/old-retired 保护、P0-2 stale worker/fence 重校验、
// P1-2 authority evidence requestHash 绑定、CI dead generation_exhausted done-marker 竞争、
// P1-5 跨层 nonce 冲突、P1-6 release 审计 compacted/rollup、自动 spill fold 维护。
import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { ReconcileCoordinator, loadOutboxModules } from '../../packages/mcp/src/reconcile-coordinator.mjs';
import { openCapabilityBarrier, barrierPaths, barrierReleaseIdHash } from '../../packages/mcp/src/reconcile-barrier.mjs';
import { ReconcileSupervisor } from '../../packages/mcp/src/reconcile-supervisor.mjs';
import { canonicalJson, sha256Hex, writeJsonDurable } from '../../packages/mcp/src/reconcile-safe-lock.mjs';
import { maintenancePaths } from '../../packages/mcp/src/reconcile-maintenance.mjs';
import {
  collectCanonicalRoots,
  sealCompactedChunk,
  validateCompactedChunk,
  validateReleasedCompactedChunk,
  validateReleasedRollup,
} from '../../packages/mcp/src/reconcile-proof-protocol.mjs';

const cleanups = [];
async function tempHome() {
  const home = await mkdtemp(join(tmpdir(), 'c21-review-fix-'));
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

const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);

function itemFor(id) {
  const now = Date.now();
  return {
    version: 1, id, requestId: `req_${id}`, endpoint: '/write', method: 'POST',
    body: { items: [] }, createdAt: now - 1000, expiresAt: now + 30 * 24 * 60 * 60 * 1000,
    attempts: 1, lastAttemptAt: now - 500, lastError: null, state: 'active',
    lineageRootId: id, generation: 0, splitDepth: 0, parentId: null,
  };
}

async function makeSessionLock(dataDir, current, overrides = {}) {
  const session = {
    ownerToken: 'maint_review_fix',
    epoch: 1,
    sessionId: 'ses_review_fix',
    pid: process.pid,
    processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
    workerTokenHash: sha256Hex('worker-token'),
    ...overrides,
  };
  const lock = {
    version: 1, ...session, workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
    commandHash: '1'.repeat(64), argsFingerprint: '2'.repeat(64), homeHash: '3'.repeat(64), dataDirHash: '4'.repeat(64),
    acquiredAt: current, heartbeatAt: current, leaseUntil: current + 600_000, fenced: false,
  };
  await writeJsonDurable(maintenancePaths(dataDir).lockPath, lock);
  return { session: { ...session, fenced: false, lost: false, expired: false }, lock };
}

describe('C2.1 二轮 review P0/P1 回归', () => {
  it('CI race：dead item 带 reintentIntent + generation_exhausted 且 done completed/authority_committed 已落盘时不再创建第二个 job', async () => {
    const { home, dataDir } = await tempHome();
    const { workerHost, reintent } = await loadOutboxModules();
    const host = workerHost.createOutboxWorkerHost({ dataDir, now: () => Date.now() });
    await host.init();
    for (const [suffix, outcome] of [['completed', 'completed'], ['auth', 'authority_committed']]) {
      const key = sha256Hex(`reintent-${suffix}`);
      const dead = {
        ...itemFor(`ob_dead_${suffix}`),
        state: 'dead',
        error: 'generation_exhausted',
        reintentIntent: { version: 1, reintentKey: key, oldLineageRootId: `ob_dead_${suffix}` },
      };
      await writeJsonDurable(host.deadPathFor(dead.id), dead);
      await writeJsonDurable(reintent.reintentDonePath(host, key), {
        version: 1, kind: 'reintent_done', reintentKey: key, outcome, status: outcome,
        oldLineageRootId: dead.id, oldLeafId: dead.id, oldLeafStateBefore: 'dead',
        newId: 'ob_unused', terminalAt: Date.now(), createdAt: Date.now(), updatedAt: Date.now(),
      });
    }
    const coordinator = new ReconcileCoordinator({ dataDir, home, now: () => Date.now(), ipc: { request: async () => ({ ok: true, result: {} }) } });
    await coordinator.scanAmbiguousOutbox();
    const jobs = (await readdir(join(dataDir, 'reconcile', 'jobs')).catch(() => [])).filter((n) => n.endsWith('.json'));
    expect(jobs).toHaveLength(0);
  });

  it('P0-1：ab-committed/old-retired raw intent 在 terminal catch 下不被归档/删除，job 保持可重试；deleteReintentRawIntent 拒绝保护状态', async () => {
    const { home, dataDir } = await tempHome();
    const { workerHost, reintent } = await loadOutboxModules();
    const host = workerHost.createOutboxWorkerHost({ dataDir, now: () => Date.now() });
    await host.init();
    const current = Date.now();

    for (const status of ['old-retired', 'ab-committed']) {
      const id = `ob_protect_${status}`;
      const old = itemFor(id);
      await writeJsonDurable(join(dataDir, 'outbox', `${id}.json`), old);
      const prepared = await reintent.writePreparedReintentIntent(host, {
        oldItem: old, reason: 'state_unknown', now: current,
      }, { now: current });
      const changed = await reintent.updateReintentIntent(host, prepared.oldLineageRootId, (cur) => ({
        ...cur,
        status,
        ...(status === 'ab-committed' ? { ab: { opId: 'op_test', scopeHash: HEX_A, requestHash: HEX_B } } : {}),
      }), { now: current });
      const rawPath = reintent.reintentIntentPath(join(dataDir, 'outbox'), changed.oldLineageRootId);
      const rawBefore = JSON.parse(await readFile(rawPath, 'utf8'));
      expect(rawBefore.status).toBe(status);

      await expect(reintent.deleteReintentRawIntent(host, changed, { now: current }))
        .rejects.toMatchObject({ code: 'outbox_conflict' });
      expect((await stat(rawPath)).isFile()).toBe(true);

      const { session } = await makeSessionLock(dataDir, current, {
        ownerToken: `maint_protect_${status}`, epoch: 1, sessionId: `ses_${status}`,
      });
      const coordinator = new ReconcileCoordinator({
        dataDir, home, now: () => current,
        ipc: { request: async () => ({ ok: true, result: {} }) },
      });
      const store = await coordinator.ensureJobStore();
      const { job } = await store.createOrGetJob({
        kind: 'ambiguous', scopeHash: HEX_A, lineageRootId: changed.oldLineageRootId, evidenceHash: HEX_B,
      });
      // 强制 processJob 抛出非 retryable terminal 错误，验证 terminal catch 不破坏可恢复 intent。
      coordinator.processJob = async () => {
        throw Object.assign(new Error('forced_terminal'), { code: 'validation_error', terminal: true, retryable: false });
      };
      const result = await coordinator.runJobWithRetry(job, session);
      expect(result.status).toBe('retry');
      const rawAfter = JSON.parse(await readFile(rawPath, 'utf8'));
      expect(rawAfter.status).toBe(status);
      await expect(stat(reintent.reintentTerminalSummaryPath(join(dataDir, 'outbox'), changed.reintentKey)))
        .rejects.toMatchObject({ code: 'ENOENT' });
      const jobAfter = await store.readJob(job.jobId);
      expect(jobAfter.status).not.toBe('conflict_terminal');
      expect(jobAfter.attempts).toBeGreaterThanOrEqual(1);
      // 清理该 status 的 maintenance lock 供下一轮使用
      await rm(maintenancePaths(dataDir).lockPath, { force: true });
    }
  });

  it('P1-6：release 审计 history→.compacted 压缩（checksum/entry schema）与 rollup 聚合（独立 terminal evidence 校验）', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    const paths = barrierPaths(dataDir);
    await mkdir(paths.releasedHistoryDir, { recursive: true, mode: 0o700 });
    await mkdir(join(dataDir, 'reconcile', 'done'), { recursive: true, mode: 0o700 });
    const audits = [];
    for (let i = 0; i < 3; i += 1) {
      const scopeHash = sha256Hex(`scope-${i}`);
      const idHash = barrierReleaseIdHash({
        barrierDbId: barrier.barrierDbId, scopeHash, oldRequestId: `req-${i}`,
        holdToken: `hold_${i}`, attempt: 1,
      });
      const audit = {
        version: 1, kind: 'barrier_release', releaseIdHash: idHash, barrierDbId: barrier.barrierDbId,
        scopeHash, oldRequestId: `req-${i}`, holdToken: `hold_${i}`, attempt: 1,
        outcome: 'committed', phase: 'reconciling', evidenceHash: 'd'.repeat(64),
        releaseReason: 'settled_committed', releaseEvidenceHash: sha256Hex(`e-${i}`),
        releasedAt: now - 5000 + i, barrierGeneration: 1,
      };
      await writeJsonDurable(join(paths.releasedHistoryDir, `${idHash}.json`), audit);
      audits.push(audit);
      await writeJsonDurable(join(dataDir, 'reconcile', 'done', `settled-${sha256Hex(audit.holdToken)}.json`), {
        version: 1, kind: 'settle_audit', location: { area: 'dead', itemId: `ob_${i}` }, itemId: `ob_${i}`,
        scopeHash, oldRequestId: `req-${i}`, holdToken: `hold_${i}`, attempt: 1,
        outcome: 'committed', evidenceHash: 'd'.repeat(64), proofNonce: 'n', proofAttempt: 1,
        auditDigest: sha256Hex(`audit-${i}`), outcomeKind: 'settled_committed', at: now - 5000,
      });
    }
    const compacted = await barrier.compactReleasedAudits({ force: true, now });
    expect(compacted).toBe(true);
    const chunkFiles = (await readdir(paths.releasedCompactedDir)).filter((n) => n.endsWith('.json'));
    expect(chunkFiles).toHaveLength(1);
    const chunk = JSON.parse(await readFile(join(paths.releasedCompactedDir, chunkFiles[0]), 'utf8'));
    expect(validateReleasedCompactedChunk(chunk, chunkFiles[0])).toMatchObject({
      kind: 'barrier_released_compacted', chunkSeq: 1, chunkCount: 3,
    });
    expect(chunk.entries.map((e) => e.releaseIdHash).sort()).toEqual(audits.map((a) => a.releaseIdHash).sort());
    expect((await readdir(paths.releasedHistoryDir)).filter((n) => n.endsWith('.json'))).toHaveLength(0);
    // 人工破坏 checksum 的 chunk 必须 fail-closed
    const bad = { ...chunk, chunkCount: 2 };
    expect(() => validateReleasedCompactedChunk(bad, chunkFiles[0])).toThrow();

    const rolled = await barrier.compactReleasedAudits({ rollup: true, now: now + 1000 });
    expect(rolled).toBe(true);
    const rollup = JSON.parse(await readFile(paths.releasedRollupPath, 'utf8'));
    expect(validateReleasedRollup(rollup)).toMatchObject({
      kind: 'barrier_released_rollup', rollupSeq: 1, rolledChunkCount: 1, lastRolledChunkSeq: 1,
    });
    expect((await readdir(paths.releasedCompactedDir)).filter((n) => n.endsWith('.json'))).toHaveLength(0);
    const status = await barrier.status();
    expect(status.releasedAudit.rollup).toMatchObject({ rollupSeq: 1, rolledChunkCount: 1 });
    await barrier.close();
  });

  it('P1-5：跨层 proof nonce 冲突（hot + compacted 不同绑定）fail-closed proof_consumption_corrupt', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    const nonce = '1'.repeat(32);
    const nonceDigest = sha256Hex(nonce);
    const scopeA = 'a'.repeat(64);
    const scopeB = 'b'.repeat(64);
    const location = { area: 'active', itemId: 'ob_nonce' };
    const base = {
      v: 1, kind: 'proof_consumption', scopeHash: scopeA, oldScopeHash: scopeA, oldRequestId: 'req_nonce',
      holdToken: 'hold_nonce', attempt: 1, nonce, nonceDigest, outcome: 'not_committed',
      evidenceHash: 'd'.repeat(64), proofMac: 'c'.repeat(64), issuedAt: now - 1000, expiresAt: now,
      location, itemId: 'ob_nonce', consumedAt: now,
    };
    const record = { ...base, auditDigest: sha256Hex(canonicalJson(base)) };
    const keyHash = sha256Hex(canonicalJson({
      v: 1, scopeHash: scopeA, holdToken: 'hold_nonce', attempt: 1, nonce,
    }));
    const activeDir = join(dataDir, 'reconcile', 'proof-consumption', 'active');
    await mkdir(activeDir, { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(activeDir, `${keyHash}.json`), record);
    const chunk = sealCompactedChunk({
      version: 1, kind: 'proof_compacted', chunkSeq: 1, chunkCount: 1,
      hostHash: sha256Hex(canonicalJson({ v: 1, scopeHash: scopeB, holdToken: 'hold_other' })),
      scopeHash: scopeB, holdToken: 'hold_other', cleanupId: 'cln_cross', cleanupManifestHash: 'e'.repeat(64),
      tier: 'history',
      entries: [{
        nonceDigest, attempt: 1, outcome: 'committed', evidenceHash: 'd'.repeat(64),
        auditDigest: sha256Hex('other-audit'), consumedAt: now - 10,
      }],
    });
    const chunkDir = join(dataDir, 'reconcile', 'proof-compacted');
    await mkdir(chunkDir, { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(chunkDir, `${chunk.hostHash}-00000001.json`), chunk);
    await expect(barrier.reconcileProofConsumption({ now })).rejects.toMatchObject({ code: 'proof_consumption_corrupt' });
    await barrier.close();
  });

  it('P0-2/P1-2：supervisor 拒绝非当前 worker/旧 fence；写事务内重校验 fence；authority evidence 绑定 expectedRequestHash', async () => {
    const { home, dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    cleanups.push(() => barrier.close());
    const scopeHash = 'a'.repeat(64);
    const storage = {
      nodes: [],
      events: [],
      listNodes: async () => storage.nodes,
      listEvents: async () => storage.events,
      getCoordinator: () => ({
        withWriteLock: async (fn) => {
          await storage.onWrite?.();
          return fn();
        },
      }),
    };
    const supervisor = new ReconcileSupervisor({
      home, dataDir, now: () => Date.now(),
      getApp: () => ({ storage }),
      capability: { barrier: () => barrier },
      sidecarSupervisor: null,
    });
    const child = { exitCode: null, connected: false, send() {}, kill() {} };
    supervisor.child = child;
    supervisor.childPid = process.pid;
    const token = 'w'.repeat(64);
    supervisor.workerToken = token;
    const { lock } = await makeSessionLock(dataDir, now, {
      ownerToken: 'maint_sup', epoch: 1, sessionId: 'ses_sup',
      workerTokenHash: sha256Hex(token),
    });
    const payload = (extra = {}) => ({
      v: 1, scopeHash, oldRequestId: 'req_sup', requestId: 'req_sup',
      holdToken: `hold_${'a'.repeat(32)}`, attempt: 1,
      ownerToken: lock.ownerToken, epoch: lock.epoch,
      workerPid: lock.pid, workerStartTime: lock.processStartTime,
      workerSession: lock.sessionId, workerTokenHash: lock.workerTokenHash,
      fence: { ownerToken: lock.ownerToken, epoch: lock.epoch },
      ...extra,
    });
    const requestHashA = sha256Hex(canonicalJson({ body: 'A' }));
    const requestHashB = sha256Hex(canonicalJson({ body: 'B' }));

    // P1-2：同 scope 不同 requestHash 的 marker 不得被判定 committed。
    storage.nodes = [{
      id: 'node_b', metadata: { idempotency: { scopeHash, requestHash: requestHashB } },
    }];
    await expect(supervisor.handleRequest('capability.settle', payload({ expectedRequestHash: requestHashA }), child, token))
      .resolves.toMatchObject({ outcome: 'not_committed' });
    let hold = await barrier.findActiveHold({ scopeHash, oldRequestId: 'req_sup' });
    expect(hold).toMatchObject({ outcome: 'not_committed' });
    await expect(supervisor.handleRequest('capability.settle', payload({ oldRequestId: 'req_sup_2' }), child, token))
      .rejects.toMatchObject({ code: 'validation_error' });
    // B 绑定在另一个 scope 上被判 committed
    storage.nodes = [{
      id: 'node_b', metadata: { idempotency: { scopeHash: 'b'.repeat(64), requestHash: requestHashB } },
    }];
    await expect(supervisor.handleRequest('capability.settle', payload({
      scopeHash: 'b'.repeat(64), oldRequestId: 'req_sup_b', expectedRequestHash: requestHashB,
    }), child, token)).resolves.toMatchObject({ outcome: 'committed' });

    // P0-2：非当前 child/token 一律 ipc_unauthorized 零写。
    await expect(supervisor.handleRequest('capability.settle', payload({ expectedRequestHash: requestHashA }), {}, token))
      .rejects.toMatchObject({ code: 'ipc_unauthorized' });
    await expect(supervisor.handleRequest('capability.settle', payload({ expectedRequestHash: requestHashA }), child, 'x'.repeat(64)))
      .rejects.toMatchObject({ code: 'ipc_unauthorized' });

    // P0-2：进入 LCK-4 写事务后 fence 被撤销 -> 事务内重校验拒绝，零 barrier 变更。
    const lockPath = maintenancePaths(dataDir).lockPath;
    const before = await barrier.findActiveHold({ scopeHash, oldRequestId: 'req_sup' });
    storage.onWrite = async () => {
      const revoked = { ...lock, fenced: true, revokedAt: Date.now() };
      await writeFile(lockPath, JSON.stringify(revoked));
    };
    await expect(supervisor.handleRequest('settlementHold.confirmRenew', payload({
      expectedRequestHash: requestHashA,
    }), child, token)).rejects.toMatchObject({ code: 'maintenance_fence_failed' });
    storage.onWrite = null;
    // 恢复 lock 后比较 barrier 行未变（无新 nonce/phase 修改）
    await writeJsonDurable(lockPath, lock);
    const after = await barrier.findActiveHold({ scopeHash, oldRequestId: 'req_sup' });
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.lastProofNonceDigest).toBe(before.lastProofNonceDigest);
    // 旧 ownerToken/epoch fence 同样拒绝
    await expect(supervisor.handleRequest('settlementHold.confirmRenew', payload({
      expectedRequestHash: requestHashA,
      fence: { ownerToken: 'maint_old', epoch: 1 }, ownerToken: 'maint_old',
    }), child, token)).rejects.toMatchObject({ code: 'maintenance_fence_failed' });
  });
});

describe('C2.1 review P1/P2 追加：canonical filesOnly / coordinator finalize-commit 歧义 / auto fold / barrier replace+adopt / sidecar lifecycle', () => {
  it('P0-3/P1-4：canonical outbox:active filesOnly 不递归子目录（避免重复计入 dead/nested）', async () => {
    const { dataDir } = await tempHome();
    await writeJsonDurable(join(dataDir, 'outbox', 'ob_active.json'), { id: 'ob_active' });
    await mkdir(join(dataDir, 'outbox', 'nested'), { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(dataDir, 'outbox', 'nested', 'ob_nested.json'), { id: 'ob_nested' });
    const roots = await collectCanonicalRoots(dataDir);
    expect(roots.counts['outbox:active'].files).toBe(1);
    expect(roots.counts['outbox:dead'].files).toBe(0);
  });

  it('P1-6/P1-5：runProofCompaction finalize 响应丢失但 COMMIT 已发生（abort alreadyFinalized）时保留 canonical chunk；runTick 自动 fold→refresh→fold', async () => {
    const { home, dataDir } = await tempHome();
    const now = Date.now();
    const { session } = await makeSessionLock(dataDir, now);
    const proofKey = Buffer.alloc(32, 7);
    const scopeHash = 'c'.repeat(64);
    const holdToken = 'hold_compact';
    const hostHash = sha256Hex(canonicalJson({ v: 1, scopeHash, holdToken }));
    const fileName = `${'d'.repeat(64)}.json`;
    const record = {
      v: 1, kind: 'proof_consumption', scopeHash, oldScopeHash: scopeHash, oldRequestId: 'req_compact',
      holdToken, attempt: 1, nonce: '2'.repeat(32), nonceDigest: sha256Hex('2'.repeat(32)),
      outcome: 'not_committed', evidenceHash: 'd'.repeat(64), proofMac: 'e'.repeat(64),
      issuedAt: now - 1000, expiresAt: now, location: { area: 'active', itemId: 'ob_compact' },
      itemId: 'ob_compact', consumedAt: now - 100,
    };
    record.auditDigest = sha256Hex(canonicalJson(record));
    const raw = JSON.stringify(record);
    const historyDir = join(dataDir, 'reconcile', 'proof-consumption', 'history');
    await mkdir(historyDir, { recursive: true, mode: 0o700 });
    await writeFile(join(historyDir, fileName), raw);
    const candidate = {
      keyHash: 'f'.repeat(64), fileName,
      pathHash: sha256Hex(`proof-consumption/history/${fileName}`),
      fileHash: sha256Hex(raw), fileSize: Buffer.byteLength(raw), kind: 'proof_consumption',
    };
    const barrierDbId = `bdi_${'a'.repeat(64)}`;
    const manifestHash = '1'.repeat(64);
    const leaseUntil = now + 60_000;
    const fields = {
      v: 1, cleanupId: 'cln_compact_fix', planKind: 'compaction', barrierDbId,
      barrierGeneration: 1, repairGeneration: 0, manifestHash, leaseUntil,
    };
    const manifestMac = createHmac('sha256', proofKey).update(canonicalJson(fields), 'utf8').digest('hex');
    const plan = {
      ...fields,
      manifest: { manifestHash, candidates: [candidate] },
      chunkTargets: [{
        hostHash, chunkSeq: 1, scopeHash, holdToken, sourceKeyHashes: [candidate.keyHash],
      }],
      manifestMac,
    };
    await writeJsonDurable(join(dataDir, 'reconcile', 'capability-barriers.generation.json'), {
      version: 1, barrierDbId, barrierGeneration: 1, repairGeneration: 0, updatedAt: now,
    });
    const calls = [];
    const coordinator = new ReconcileCoordinator({
      dataDir, home, now: () => now,
      proofKey,
      ipc: {
        request: async (method, payload) => {
          calls.push({ method, payload });
          if (method === 'proofConsumption.planCompaction') {
            const planCalls = calls.filter((c) => c.method === 'proofConsumption.planCompaction').length;
            return planCalls === 1 ? { ok: true, result: { plan } } : { ok: true, result: { plan: null } };
          }
          if (method === 'proofConsumption.planCleanup') return { ok: true, result: { plan: null } };
          if (method === 'proofConsumption.finalizeCompaction') {
            return { ok: false, error: { code: 'ipc_timeout', retryable: true } };
          }
          if (method === 'proofConsumption.abortCleanup') {
            return { ok: true, result: { ok: true, state: 'finalized', alreadyFinalized: true } };
          }
          if (method === 'proofConsumption.foldSpill') {
            const foldCalls = calls.filter((c) => c.method === 'proofConsumption.foldSpill').length;
            if (foldCalls === 1) return { ok: false, error: { code: 'proof_compaction_history_overflow', retryable: true } };
            if (payload.mode === 'refresh') return { ok: true, result: { refresh: true, refreshSeq: 1 } };
            return { ok: true, result: { folded: 2 } };
          }
          return { ok: true, result: {} };
        },
      },
    });
    const compaction = await coordinator.runProofCompaction(session);
    expect(compaction).toMatchObject({ cleanupId: 'cln_compact_fix', finalized: true, alreadyFinalized: true });
    const chunkPath = join(dataDir, 'reconcile', 'proof-compacted', `${hostHash}-00000001.json`);
    const chunk = JSON.parse(await readFile(chunkPath, 'utf8'));
    expect(validateCompactedChunk(chunk, `${hostHash}-00000001.json`)).toMatchObject({ kind: 'proof_compacted', tier: 'history' });
    // runTick：fold 溢出→refresh→fold（清理/压缩 plan null）
    const tick = await coordinator.runTick(session);
    expect(tick.proofMaintenance).toMatchObject({
      cleanup: { skipped: true }, compaction: { skipped: true },
      refresh: { refresh: true, refreshSeq: 1 }, fold: { folded: 2 },
    });
    expect(calls.filter((c) => c.method === 'proofConsumption.foldSpill').map((c) => c.payload.mode))
      .toEqual(expect.arrayContaining(['fold', 'refresh', 'fold']));
  });

  it('first-review P1-5：barrier installHold allowReplace 更新同 row；adopt 旧 attempt 回退 latest active 且保留 reintent_op_id/release_eligible', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    cleanups.push(() => barrier.close());
    const scopeHash = 'e'.repeat(64);
    const holdToken = 'hold_adopt';
    const base = {
      scopeHash, oldRequestId: 'req_adopt', holdToken, state: 'active', outcome: 'pending',
      evidenceIds: [], evidenceHashes: [], evidenceHash: '', phase: 'reconciling',
      ownerToken: 'owner_old', workerEpoch: 1, workerPid: 999999, workerStartTime: 1,
      workerTokenHash: 'a'.repeat(64), workerSession: 'ses_old', attempt: 1,
      now, expiresAt: now + 300_000,
    };
    await barrier.installHold(base);
    await barrier.updateHoldPhase({
      scopeHash, holdToken, attempt: 1, outcome: 'not_committed', evidenceHash: 'b'.repeat(64),
      phase: 'reintent-authority-committed', reintentOpId: 'op_keep', now,
    });
    // 同 holdToken/attempt 更新 row（attempt 不变，保留 reintent_op_id/release_eligible）
    await barrier.installHold({
      ...base, outcome: 'committed', evidenceHash: 'c'.repeat(64), phase: 'reintent-ab-committed',
    });
    const updated = await barrier.getHoldByToken({ scopeHash, holdToken, attempt: 1 });
    expect(updated).toMatchObject({ outcome: 'committed', evidenceHash: 'c'.repeat(64), phase: 'reintent-ab-committed' });
    // 不同 holdToken 无 allowReplace 拒绝；allowReplace 替换
    await expect(barrier.installHold({
      ...base, holdToken: 'hold_other', attempt: 1,
    })).rejects.toMatchObject({ code: 'stale_settlement_hold' });
    await barrier.installHold({
      ...base, holdToken: 'hold_other', attempt: 1, allowReplace: true,
      outcome: 'not_committed', evidenceHash: 'd'.repeat(64), phase: 'reintent-prepare',
    });
    expect(await barrier.getHoldByToken({ scopeHash, holdToken: 'hold_other', attempt: 1 }))
      .toMatchObject({ outcome: 'not_committed', evidenceHash: 'd'.repeat(64) });

    // 重新安装 hold_adopt 用于 adopt（旧 pid dead → attempt+1，保留 reintent_op_id/release_eligible）
    await barrier.installHold({ ...base, holdToken: 'hold_adopt', attempt: 1, allowReplace: true });
    await barrier.updateHoldPhase({
      scopeHash, holdToken: 'hold_adopt', attempt: 1, outcome: 'not_committed',
      evidenceHash: 'b'.repeat(64), phase: 'reintent-authority-committed', reintentOpId: 'op_keep', now,
    });
    const tokenHash = sha256Hex('token_new');
    const lockRecord = {
      fenced: false, revokedAt: null, leaseUntil: now + 60_000,
      ownerToken: 'owner_new', epoch: 2, sessionId: 'ses_new',
      pid: process.pid, processStartTime: 1, workerTokenHash: tokenHash,
    };
    const adoptInput = {
      scopeHash, holdToken: 'hold_adopt', attempt: 1,
      ownerToken: 'owner_new', epoch: 2, workerPid: process.pid, workerStartTime: 1,
      workerSession: 'ses_new', workerTokenHash: tokenHash, currentWorkerTokenHash: tokenHash,
      lockRecord, proofKey: Buffer.alloc(32, 5), now,
    };
    const first = await barrier.adopt(adoptInput);
    expect(first).toMatchObject({ ok: true, result: { valid: true, attempt: 2 } });
    let row = await barrier.getHoldByToken({ scopeHash, holdToken: 'hold_adopt', attempt: 2 });
    expect(row).toMatchObject({ attempt: 2, reintentOpId: 'op_keep', releaseEligible: true });
    // 旧 attempt=1 调用回退 latest active 行，仍返回 attempt=2 proof 且不丢字段
    const second = await barrier.adopt({ ...adoptInput, attempt: 1 });
    expect(second).toMatchObject({ ok: true, result: { valid: true, attempt: 2 } });
    row = await barrier.getHoldByToken({ scopeHash, holdToken: 'hold_adopt', attempt: 2 });
    expect(row).toMatchObject({ attempt: 2, reintentOpId: 'op_keep', releaseEligible: true });
  });

  it('P1-6：shepherd sidecar.stop/start 生命周期（wasRunning 计数与 sidecarStoppedByWorker 状态复位）', async () => {
    const { home, dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    cleanups.push(() => barrier.close());
    const sidecar = {
      running: true, stops: 0, starts: 0,
      snapshot() { return { running: this.running }; },
      async stop() { this.stops += 1; this.running = false; },
      async start() { this.starts += 1; this.running = true; },
    };
    const supervisor = new ReconcileSupervisor({
      home, dataDir, now: () => Date.now(),
      getApp: () => null, capability: { barrier: () => barrier }, sidecarSupervisor: sidecar,
    });
    const child = { exitCode: null, connected: false, send() {}, kill() {} };
    supervisor.child = child;
    supervisor.childPid = process.pid;
    const token = 's'.repeat(64);
    supervisor.workerToken = token;
    const { lock } = await makeSessionLock(dataDir, now, {
      ownerToken: 'maint_sidecar', epoch: 1, sessionId: 'ses_sidecar',
      workerTokenHash: sha256Hex(token),
    });
    const payload = {
      ownerToken: lock.ownerToken, epoch: lock.epoch,
      workerPid: lock.pid, workerStartTime: lock.processStartTime,
      workerSession: lock.sessionId, workerTokenHash: lock.workerTokenHash,
      fence: { ownerToken: lock.ownerToken, epoch: lock.epoch },
      timeoutMs: 100,
    };
    const stopped = await supervisor.handleRequest('sidecar.stop', payload, child, token);
    expect(stopped).toMatchObject({ stopped: true, wasRunning: true });
    expect(sidecar.stops).toBe(1);
    expect(supervisor.sidecarStoppedByWorker).toBe(true);
    const started = await supervisor.handleRequest('sidecar.start', payload, child, token);
    expect(started).toEqual({ started: true });
    expect(sidecar.starts).toBe(1);
    expect(supervisor.sidecarStoppedByWorker).toBe(false);
    // start 后再次 stop：wasRunning true；已停止后再次 stop：wasRunning false
    const stoppedAgain = await supervisor.handleRequest('sidecar.stop', payload, child, token);
    expect(stoppedAgain).toMatchObject({ stopped: true, wasRunning: true });
    const stoppedIdle = await supervisor.handleRequest('sidecar.stop', payload, child, token);
    expect(stoppedIdle).toMatchObject({ stopped: true, wasRunning: false, restorePending: true });
    expect(supervisor.sidecarStoppedByWorker).toBe(true);
    const startedAgain = await supervisor.handleRequest('sidecar.start', payload, child, token);
    expect(startedAgain).toEqual({ started: true });
    expect(sidecar.starts).toBe(2);
    expect(supervisor.sidecarStoppedByWorker).toBe(false);
  });
});
