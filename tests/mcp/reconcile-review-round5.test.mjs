import { describe, it, expect, afterEach } from '@jest/globals';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  openCapabilityBarrier,
  barrierPaths,
  withBarrierFence,
  listReleaseAudits,
} from '../../packages/mcp/src/reconcile-barrier.mjs';
import {
  collectRepairScan,
  streamRepairScan,
  scanAllProofNonceBindings,
  sealSpillRecord,
} from '../../packages/mcp/src/reconcile-proof-protocol.mjs';
import { ReconcileCoordinator, loadOutboxModules } from '../../packages/mcp/src/reconcile-coordinator.mjs';
import { ReconcileSupervisor } from '../../packages/mcp/src/reconcile-supervisor.mjs';
import {
  ensureCapabilityToken,
  readCapabilityTokenHistory,
  capabilityTokenHistoryPath,
} from '../../packages/mcp/src/memory-runtime-token.mjs';
import { canonicalJson, sha256Hex, writeJsonDurable } from '../../packages/mcp/src/reconcile-safe-lock.mjs';
import { maintenancePaths } from '../../packages/mcp/src/reconcile-maintenance.mjs';

const cleanups = [];
async function tempHome() {
  const home = await mkdtemp(join(tmpdir(), 'c21-round5-'));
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

function hex(label) { return sha256Hex(`round5-${label}`); }
const PROOF_KEY = Buffer.alloc(32, 7);
const EVIDENCE = 'd'.repeat(64);

function fakeLock(overrides = {}) {
  const now = Date.now();
  return {
    version: 1, ownerToken: 'maint_owner_5', epoch: 1, sessionId: 'ses_worker_5',
    pid: process.pid, processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
    workerTokenHash: sha256Hex('worker-token-5'), workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
    commandHash: '1'.repeat(64), argsFingerprint: '2'.repeat(64), homeHash: '3'.repeat(64), dataDirHash: '4'.repeat(64),
    acquiredAt: now, heartbeatAt: now, leaseUntil: now + 600_000, fenced: false, ...overrides,
  };
}

function holdAuth(lock) {
  return {
    ownerToken: lock.ownerToken, workerEpoch: lock.epoch, workerPid: lock.pid,
    workerStartTime: lock.processStartTime, workerTokenHash: lock.workerTokenHash,
    workerSession: lock.sessionId,
  };
}

async function installHold(barrier, lock, overrides = {}) {
  const now = overrides.now ?? Date.now();
  await barrier.installHold({
    scopeHash: overrides.scopeHash ?? hex('scope'),
    oldRequestId: overrides.oldRequestId ?? 'req_5',
    holdToken: overrides.holdToken ?? 'hold_5',
    state: 'active',
    outcome: overrides.outcome ?? 'not_committed',
    evidenceIds: ['node:n1'], evidenceHashes: ['b'.repeat(64)],
    evidenceHash: overrides.evidenceHash ?? EVIDENCE,
    phase: overrides.phase ?? 'reintent-prepare',
    reintentKey: overrides.reintentKey ?? null,
    oldLineageRootId: overrides.oldLineageRootId ?? null,
    ...holdAuth(lock),
    attempt: overrides.attempt ?? 1,
    now,
    expiresAt: now + 300_000,
  });
}

async function writeSettleAudit(dataDir, { scopeHash, oldRequestId, holdToken, attempt = 1, outcome, evidenceHash = EVIDENCE, auditDigest, at = Date.now() }) {
  const digest = auditDigest ?? hex(`audit-${scopeHash}-${holdToken}`);
  const itemId = `ob_${holdToken}`;
  const location = { area: 'active', itemId };
  const fileHash = sha256Hex(`active:${itemId}`);
  await mkdir(join(dataDir, 'reconcile', 'done'), { recursive: true, mode: 0o700 });
  await writeJsonDurable(join(dataDir, 'reconcile', 'done', `settled-${fileHash}.json`), {
    v: 1, kind: 'settle_audit', location, itemId,
    scopeHash, oldRequestId, holdToken, attempt, outcome, evidenceHash,
    proofNonce: 'nonce', proofAttempt: attempt, auditDigest: digest,
    outcomeKind: outcome === 'committed' ? 'committed' : 'restore_active', at,
  });
  return digest;
}

async function makeSessionLock(dataDir, token, overrides = {}) {
  const current = Date.now();
  const session = {
    ownerToken: 'maint_harness_5', epoch: 1, sessionId: 'ses_harness_5',
    pid: process.pid, processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
    workerTokenHash: sha256Hex(token), ...overrides,
  };
  const lock = {
    version: 1, ...session, workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
    commandHash: '1'.repeat(64), argsFingerprint: '2'.repeat(64), homeHash: '3'.repeat(64), dataDirHash: '4'.repeat(64),
    acquiredAt: current, heartbeatAt: current, leaseUntil: current + 600_000, fenced: false,
  };
  await writeJsonDurable(maintenancePaths(dataDir).lockPath, lock);
  return { session: { ...session, fenced: false, lost: false, expired: false }, lock };
}

function itemFor(id, requestId, body, meta) {
  const now = Date.now();
  return {
    version: 1, id, requestId, endpoint: '/write', method: 'POST', body,
    createdAt: now - 1000, expiresAt: now + 30 * 24 * 60 * 60 * 1000,
    attempts: 1, lastAttemptAt: now - 500, lastError: null, state: 'active',
    lineageRootId: id, generation: 0, splitDepth: 0, parentId: null,
    ...(meta ? { meta } : {}),
  };
}

describe('C2.1 round5: 256-entry spill paging/rebuild, release fence rollback, folded segments, legacy scope rotation, schema upgrade', () => {
  it('P1(A1/C7)：256-entry 合法 spill 拆 part 每页 <=64KiB，supervisor 分页流式 staging 重建成功', async () => {
    const { home, dataDir } = await tempHome();
    const paths = barrierPaths(dataDir);
    const dbId = `bdi_${'a'.repeat(64)}`;
    await mkdir(paths.reconcileDir, { recursive: true, mode: 0o700 });
    await writeJsonDurable(paths.markerPath, {
      version: 1, kind: 'barrier_initialized', barrierDbId: dbId, createdAt: 1,
    });
    await writeFile(paths.dbPath, 'corrupt-spill-rebuild-db');
    const spillDir = join(dataDir, 'reconcile', 'proof-compacted', 'spill');
    await mkdir(spillDir, { recursive: true, mode: 0o700 });
    const entries = Array.from({ length: 256 }, (_, i) => ({
      nonceDigest: hex(`sp-${i}`), attempt: 1, outcome: 'not_committed',
      evidenceHash: 'd'.repeat(64), auditDigest: hex(`sp-audit-${i}`),
      consumedAt: 1000 + i, scopeHash: hex(`sp-scope-${i % 2}`), holdToken: `hold_sp_${i % 2}`,
    }));
    const sealed = sealSpillRecord({
      version: 1, kind: 'proof_digest_spill', segmentSeq: 1, barrierDbId: dbId,
      entries, foldedWatermark: null,
    });
    expect(Buffer.byteLength(JSON.stringify(sealed), 'utf8')).toBeGreaterThan(64 * 1024);
    await writeJsonDurable(join(spillDir, '00000001.json'), sealed);

    const pages = [];
    let scanProof = null;
    for await (const page of streamRepairScan(dataDir, { now: Date.now(), pageSize: 200 })) {
      pages.push(page);
      if (page.scanProof) scanProof = page.scanProof;
    }
    expect(scanProof).toBeTruthy();
    expect(pages.some((p) => p.items.some((item) => item.kind === 'proof_digest_spill' && item.partCount > 1))).toBe(true);
    for (const page of pages) {
      expect(page.items.length).toBeLessThanOrEqual(100);
      expect(Buffer.byteLength(JSON.stringify(page.items), 'utf8')).toBeLessThanOrEqual(64 * 1024);
    }

    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
    cleanups.push(() => barrier.close());
    expect(barrier.isHealthy()).toBe(false);
    const token = 'p'.repeat(64);
    const lock = fakeLock({
      ownerToken: 'maint_page_5', epoch: 1, sessionId: 'ses_page_5', pid: process.pid,
      workerTokenHash: sha256Hex(token), leaseUntil: Date.now() + 600_000,
    });
    await writeJsonDurable(maintenancePaths(dataDir).lockPath, lock);
    const supervisor = new ReconcileSupervisor({
      home, dataDir, now: () => Date.now(), getApp: () => null,
      capability: { barrier: () => barrier }, sidecarSupervisor: null,
      provider: { readProcess: () => null },
    });
    cleanups.push(() => supervisor.dispose());
    const child = { exitCode: null, connected: false, send() {}, kill() {} };
    supervisor.child = child;
    supervisor.childPid = process.pid;
    supervisor.workerToken = token;
    const fencePayload = {
      ownerToken: lock.ownerToken, epoch: lock.epoch, workerPid: lock.pid,
      workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
      workerTokenHash: lock.workerTokenHash, fence: { ownerToken: lock.ownerToken, epoch: lock.epoch },
    };
    let lastResult = null;
    for (let i = 0; i < pages.length; i += 1) {
      const page = pages[i];
      lastResult = await supervisor.handleRequest('settlementHold.rebuildBarrier', {
        ...fencePayload,
        v: 1,
        scanId: page.scanId,
        pageIndex: page.pageIndex,
        pageCount: page.pageCount,
        prevPageDigest: page.prevPageDigest,
        pageDigest: page.pageDigest,
        items: page.items,
        isFinalPage: page.isFinalPage,
        ...(page.scanProof ? { scanProof: page.scanProof } : {}),
      }, child, token);
    }
    expect(lastResult?.rebuilt).toBe(true);
    expect(barrier.isHealthy()).toBe(true);
  }, 30000);

  it('P1(A2)：release proof migration prepared 后 fence 失效 -> 统一 strict rollback 清理 target/journal/audit，重试成功', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    cleanups.push(() => barrier.close());
    const lock = fakeLock();
    const scopeHash = hex('release_mig_scope');
    const oldRequestId = 'release_mig_req';
    const holdToken = 'hold_release_mig';
    await installHold(barrier, lock, { scopeHash, oldRequestId, holdToken, outcome: 'not_committed' });
    const confirm = await barrier.confirmRenew({
      scopeHash, holdToken, oldRequestId,
      ownerToken: lock.ownerToken, epoch: lock.epoch, workerPid: lock.pid,
      workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
      workerTokenHash: lock.workerTokenHash, currentWorkerTokenHash: sha256Hex('worker-token-5'),
      lockRecord: lock, proofKey: PROOF_KEY, now,
    });
    const proof = confirm.result.proof;
    const nonceDigest = sha256Hex(proof.nonce);
    const base = {
      v: 1, kind: 'proof_consumption', scopeHash, oldScopeHash: scopeHash, oldRequestId,
      holdToken, attempt: 1, nonce: proof.nonce, nonceDigest,
      outcome: 'not_committed', evidenceHash: EVIDENCE, proofMac: proof.proofMac,
      issuedAt: proof.issuedAt, expiresAt: proof.expiresAt,
      location: { area: 'active', itemId: 'ob_release_mig' }, itemId: 'ob_release_mig',
      consumedAt: now,
    };
    const record = { ...base, auditDigest: sha256Hex(canonicalJson(base)) };
    const keyHash = sha256Hex(canonicalJson({ v: 1, scopeHash, holdToken, attempt: 1, nonce: proof.nonce }));
    const fileName = `${keyHash}.json`;
    const activeDir = join(dataDir, 'reconcile', 'proof-consumption', 'active');
    const historyDir = join(dataDir, 'reconcile', 'proof-consumption', 'history');
    await mkdir(activeDir, { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(activeDir, fileName), record);
    const auditDigest = await writeSettleAudit(dataDir, {
      scopeHash, oldRequestId, holdToken, outcome: 'not_committed', auditDigest: hex('release_mig_audit'), at: now,
    });
    const releaseInput = {
      scopeHash, oldRequestId, holdToken, attempt: 1,
      ownerToken: lock.ownerToken, workerEpoch: lock.epoch, workerPid: lock.pid,
      workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
      workerTokenHash: lock.workerTokenHash, releaseReason: 'restore_active_retry',
      evidence: { auditDigest }, lockRecord: lock, now,
    };
    let tripped = false;
    const assertFence = async () => {
      if (!tripped && existsSync(join(historyDir, fileName))) {
        tripped = true;
        throw Object.assign(new Error('maintenance_fence_failed'), { code: 'maintenance_fence_failed', retryable: true });
      }
    };
    await expect(withBarrierFence(assertFence, () => barrier.release(releaseInput)))
      .rejects.toMatchObject({ code: 'maintenance_fence_failed' });
    expect(tripped).toBe(true);
    // strict rollback：history target 清理、prepared journal 删除、audit 删除、active 源保留
    await expect(stat(join(historyDir, fileName))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(join(activeDir, fileName))).resolves.toBeTruthy();
    expect(Number(barrier.db.prepare('SELECT COUNT(*) AS n FROM active_migration_journal').get()?.n ?? 0)).toBe(0);
    const releasedActive = await readdir(barrierPaths(dataDir).releasedActiveDir).catch(() => []);
    expect(releasedActive.filter((n) => n.endsWith('.json'))).toHaveLength(0);
    expect(barrier.isHealthy()).toBe(true);
    // 重试成功；同实例 reconcileProofConsumption 不再因 active/history 同 nonceDuplicate 永久 corrupt
    expect((await barrier.release(releaseInput)).released).toBe(true);
    await expect(stat(join(historyDir, fileName))).resolves.toBeTruthy();
    await expect(stat(join(activeDir, fileName))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(Number(barrier.db.prepare('SELECT COUNT(*) AS n FROM active_migration_journal').get()?.n ?? 0)).toBe(0);
    await expect(barrier.reconcileProofConsumption({ now })).resolves.toBeTruthy();
    expect((await listReleaseAudits(dataDir)).some((a) => a.scopeHash === scopeHash)).toBe(true);
  });

  it('P1(A3/C1)：release audit compaction/rollup 在每个 rm/rename/write 前 assert fence；fence 失配零破坏', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    cleanups.push(() => barrier.close());
    const lock = fakeLock();
    const scopeHash = hex('compact_fence_scope');
    const oldRequestId = 'compact_fence_req';
    const holdToken = 'hold_compact_fence';
    await installHold(barrier, lock, { scopeHash, oldRequestId, holdToken, outcome: 'not_committed' });
    const auditDigest = await writeSettleAudit(dataDir, {
      scopeHash, oldRequestId, holdToken, outcome: 'not_committed', auditDigest: hex('compact_fence_audit'), at: now,
    });
    const released = await barrier.release({
      scopeHash, oldRequestId, holdToken, attempt: 1,
      ownerToken: lock.ownerToken, workerEpoch: lock.epoch, workerPid: lock.pid,
      workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
      workerTokenHash: lock.workerTokenHash, releaseReason: 'restore_active_retry',
      evidence: { auditDigest }, lockRecord: lock, now,
    });
    expect(released.released).toBe(true);
    const historyDir = barrierPaths(dataDir).releasedHistoryDir;
    const historyFiles = (await readdir(historyDir)).filter((n) => n.endsWith('.json'));
    expect(historyFiles.length).toBe(1);
    const denyFence = async () => {
      throw Object.assign(new Error('maintenance_fence_failed'), { code: 'maintenance_fence_failed', retryable: true });
    };
    await expect(withBarrierFence(denyFence, () => barrier.compactReleasedAudits({ force: true, now })))
      .rejects.toMatchObject({ code: 'maintenance_fence_failed' });
    expect((await readdir(historyDir)).filter((n) => n.endsWith('.json'))).toEqual(historyFiles);
    const compactedDir = barrierPaths(dataDir).releasedCompactedDir;
    const compactedFiles = await readdir(compactedDir).catch(() => []);
    expect(compactedFiles.filter((n) => n.endsWith('.json'))).toHaveLength(0);
    // fence 正常时 compaction 成功
    expect(await barrier.compactReleasedAudits({ force: true, now })).toBe(true);
    expect((await readdir(compactedDir)).filter((n) => n.endsWith('.json')).length).toBeGreaterThanOrEqual(1);
  });

  it('P1(C4)：旧 rolled_back done（同 reintentKey）+ 新 prepared active intent -> rebuild 不丢新 barrier', async () => {
    const { dataDir } = await tempHome();
    const scopeHash = hex('c4_scope');
    const reintentKey = hex('c4_reintent_key');
    const holdToken = 'hold_c4_new';
    const oldLineageRootId = 'ob_c4_old';
    await mkdir(join(dataDir, 'outbox', 'reintent'), { recursive: true, mode: 0o700 });
    await mkdir(join(dataDir, 'outbox', 'reconcile', 'done'), { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(dataDir, 'outbox', 'reintent', `${sha256Hex(oldLineageRootId)}.json`), {
      version: 1, kind: 'reintent', oldLineageRootId, reintentKey,
      status: 'prepared', createdAt: 1, updatedAt: 2, attempts: 0, reason: 'generation_exhausted',
      old: {
        lineageRootId: oldLineageRootId, leafId: oldLineageRootId, requestId: 'req_c4',
        leafStateBefore: 'dead', memberIds: [oldLineageRootId],
        capabilityScope: {
          v: 1, scopeHash, route: 'write', requestId: 'req_c4', bodyHash: hex('c4_body'),
        },
        oldScopeHash: scopeHash, oldRequestId: 'req_c4', oldSnapshot: null,
      },
      new: {
        id: 'ob_c4_new', requestId: 'req_c4_new', endpoint: '/write', method: 'POST',
        body: {}, bodyHash: hex('c4_new_body'), createdAt: 1, expiresAt: 1000, meta: {},
      },
      supersedes: { oldLineageRootId, oldLeafId: oldLineageRootId, oldRequestId: 'req_c4' },
      settlementHold: {
        holdToken, scopeHash, oldRequestId: 'req_c4', evidenceHash: EVIDENCE,
        outcome: 'not_committed', phase: 'reintent-prepare', reintentKey,
        oldLineageRootId, oldRoot: oldLineageRootId, attempt: 1, updatedAt: 2,
        boundWorker: {
          ownerToken: 'owner_c4', epoch: 1, sessionId: 'ses_c4',
          pid: process.pid, startTime: 1, workerTokenHash: 'a'.repeat(64),
        },
      },
    });
    await writeJsonDurable(join(dataDir, 'outbox', 'reconcile', 'done', `reintent-${reintentKey}.json`), {
      version: 1, kind: 'reintent_done', reintentKey,
      outcome: 'rolled_back', status: 'rolled_back',
      oldLineageRootId, oldLeafId: oldLineageRootId, newId: 'ob_c4_old_r',
      createdAt: 1, updatedAt: 1,
    });
    const paths = barrierPaths(dataDir);
    await writeJsonDurable(paths.markerPath, {
      version: 1, kind: 'barrier_initialized', barrierDbId: `bdi_${'a'.repeat(64)}`, createdAt: 1,
    });
    await writeFile(paths.dbPath, 'corrupt-c4-db');
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
    cleanups.push(() => barrier.close());
    expect(barrier.isHealthy()).toBe(false);
    const scan = await collectRepairScan(dataDir, { now: Date.now(), pageSize: 100 });
    expect(scan.items.some((item) => item.kind === 'intent_bound' && item.holdToken === holdToken)).toBe(true);
    const rebuilt = await barrier.rebuildBarrier({
      v: 1, scanId: scan.scanId, pageIndex: scan.pages.length - 1, pageCount: scan.pages.length,
      prevPageDigest: scan.pages[scan.pages.length - 1].prevPageDigest,
      items: scan.items, scanProof: scan.scanProof, now: Date.now(),
    });
    expect(rebuilt.result?.rebuilt ?? rebuilt.rebuilt).toBe(true);
    expect(barrier.isHealthy()).toBe(true);
    const hold = await barrier.findActiveHold({ scopeHash, oldRequestId: 'req_c4' });
    expect(hold?.holdToken).toBe(holdToken);
  });

  it('P1(C5)：folded nonce 分段链超出旧 16KiB 单桶限制仍可 fold/scan；二次 fold 追加链；跨层重复拒绝', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    cleanups.push(() => barrier.close());
    const scopeHash = hex('fold_seg_scope');
    const holdToken = 'hold_fold_seg';
    const makeEntries = (start, count) => Array.from({ length: count }, (_, i) => {
      const idx = start + i;
      const nonce = sha256Hex(`fold-seg-nonce-${idx}`).slice(0, 32);
      return {
        nonceDigest: sha256Hex(nonce), attempt: 1, outcome: 'not_committed',
        evidenceHash: EVIDENCE, auditDigest: hex(`fold-seg-audit-${idx}`),
        consumedAt: now - 5000 + idx, scopeHash, holdToken,
      };
    });
    const entries = makeEntries(0, 320); // 320*67B ≈ 21KiB > 旧 16KiB bucket cap
    await barrier.appendSpillEntries(entries, { now });
    const folded = await barrier.foldProofSpill({ mode: 'fold', now });
    expect(folded.folded).toBe(320);
    const bucketsDir = join(dataDir, 'reconcile', 'proof-compacted', 'folded', 'buckets');
    const noncesDir = join(dataDir, 'reconcile', 'proof-compacted', 'folded', 'nonces');
    const bucketFiles = (await readdir(bucketsDir)).filter((f) => /^bucket-\d{3}\.json$/.test(f));
    expect(bucketFiles.length).toBeGreaterThanOrEqual(1);
    const bucket = JSON.parse(await readFile(join(bucketsDir, bucketFiles[0]), 'utf8'));
    expect(bucket.nonceDigests).toBeUndefined();
    expect(bucket.nonceSegmentCount).toBe(2);
    expect(bucket.byteLength).toBeLessThanOrEqual(16 * 1024);
    let segmentFiles = (await readdir(noncesDir)).filter((f) => /^bucket-\d{3}-\d{8}-\d{4}\.json$/.test(f));
    expect(segmentFiles.length).toBe(2);
    const allNonces = [];
    for (const file of segmentFiles) {
      const seg = JSON.parse(await readFile(join(noncesDir, file), 'utf8'));
      allNonces.push(...seg.nonces);
    }
    expect(allNonces).toHaveLength(320);
    await expect(scanAllProofNonceBindings(dataDir)).resolves.toBeTruthy();

    // 第二次 fold 追加 segment（链续接）
    const more = makeEntries(320, 10);
    await barrier.appendSpillEntries(more, { now: now + 1000 });
    const folded2 = await barrier.foldProofSpill({ mode: 'fold', now: now + 1000 });
    expect(folded2.folded).toBe(10);
    const bucket2 = JSON.parse(await readFile(join(bucketsDir, bucketFiles[0]), 'utf8'));
    expect(bucket2.nonceSegmentCount).toBe(3);
    segmentFiles = (await readdir(noncesDir)).filter((f) => /^bucket-\d{3}-\d{8}-\d{4}\.json$/.test(f));
    expect(segmentFiles.length).toBe(3);
    await expect(scanAllProofNonceBindings(dataDir)).resolves.toBeTruthy();

    // folded 旧 nonce 与 live hot 层冲突 -> fail-closed
    const nonce = sha256Hex('fold-seg-nonce-0').slice(0, 32);
    const conflictScope = hex('fold_seg_conflict_scope');
    const base = {
      v: 1, kind: 'proof_consumption', scopeHash: conflictScope, oldScopeHash: conflictScope,
      oldRequestId: 'req_fold_conflict', holdToken: 'hold_fold_conflict', attempt: 1,
      nonce, nonceDigest: sha256Hex(nonce), outcome: 'not_committed', evidenceHash: EVIDENCE,
      proofMac: 'c'.repeat(64), issuedAt: now, expiresAt: now + 1000,
      location: { area: 'active', itemId: 'ob_fold_conflict' }, itemId: 'ob_fold_conflict',
      consumedAt: now,
    };
    const conflictRecord = { ...base, auditDigest: sha256Hex(canonicalJson(base)) };
    const keyHash = sha256Hex(canonicalJson({ v: 1, scopeHash: conflictScope, holdToken: 'hold_fold_conflict', attempt: 1, nonce }));
    const historyDir = join(dataDir, 'reconcile', 'proof-consumption', 'history');
    await mkdir(historyDir, { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(historyDir, `${keyHash}.json`), conflictRecord);
    await expect(scanAllProofNonceBindings(dataDir)).rejects.toMatchObject({ code: 'proof_consumption_corrupt' });
  }, 20000);

  it('P1(C6)：runTick fold 优先于 cleanup/compaction；cleanup 因 spill 满失败仍已执行 fold', async () => {
    const { home, dataDir } = await tempHome();
    const { session } = await makeSessionLock(dataDir, 't'.repeat(64));
    const calls = [];
    const coordinator = new ReconcileCoordinator({
      dataDir, home, now: () => Date.now(),
      ipc: {
        request: async (method, payload) => {
          calls.push({ method, payload });
          if (method === 'proofConsumption.foldSpill') return { ok: true, result: { folded: 3, foldSeq: 1 } };
          if (method === 'proofConsumption.planCleanup') {
            return { ok: false, error: { code: 'proof_compaction_history_overflow', retryable: true } };
          }
          if (method === 'proofConsumption.planCompaction') return { ok: true, result: { plan: null } };
          return { ok: true, result: {} };
        },
      },
    });
    const tick = await coordinator.runTick(session);
    const foldIdx = calls.findIndex((c) => c.method === 'proofConsumption.foldSpill');
    const cleanupIdx = calls.findIndex((c) => c.method === 'proofConsumption.planCleanup');
    expect(foldIdx).toBeGreaterThanOrEqual(0);
    expect(cleanupIdx).toBeGreaterThan(foldIdx);
    expect(tick.proofMaintenance.fold).toMatchObject({ folded: 3 });
    expect(tick.proofMaintenance.cleanupError).toBe('proof_compaction_history_overflow');
  });

  it('P1(C8/C9)：migration journal 文件查找 readdir 非 ENOENT fail-closed 保留 row；旧 CHECK schema 自动升级可写 active', async () => {
    // C8
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    const spillDir = barrierPaths(dataDir).proofSpillDir;
    await mkdir(spillDir, { recursive: true, mode: 0o700 });
    await writeFile(join(spillDir, '.prepared'), 'not-a-directory');
    const entries = [{
      sourceActivePathHash: hex('missing-source'),
      sourceFileHash: hex('source-file-hash'),
      scopeHash: hex('c8-scope'), holdToken: 'h', attempt: 1,
      nonceDigest: hex('c8-nonce'), targetNamespace: 'history',
      targetPathHash: hex('missing-target'), targetFileHash: hex('source-file-hash'),
    }];
    barrier.db.prepare(
      `INSERT INTO active_migration_journal(
        hold_token, scope_hash, attempt, barrier_generation, target_namespace,
        prepared_files_json, state, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run('h', hex('c8-scope'), 1, 1, 'history', JSON.stringify(entries), 'prepared', now, now);
    await barrier.close();
    const reopened = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    cleanups.push(() => reopened.close());
    expect(reopened.isHealthy()).toBe(false);
    const rawDb = new DatabaseSync(barrierPaths(dataDir).dbPath, { readOnly: true });
    try {
      expect(Number(rawDb.prepare('SELECT COUNT(*) AS n FROM active_migration_journal').get()?.n ?? 0)).toBe(1);
    } finally {
      rawDb.close();
    }

    // C9 旧 schema CHECK('history','spill') 升级
    const { dataDir: dataDir2 } = await tempHome();
    const fresh = await openCapabilityBarrier({ allowUnfenced: true, dataDir: dataDir2, now: () => now });
    await fresh.close();
    const db = new DatabaseSync(barrierPaths(dataDir2).dbPath);
    try {
      db.exec('BEGIN IMMEDIATE');
      db.exec('ALTER TABLE active_migration_journal RENAME TO active_migration_journal_legacy_check');
      db.exec(`CREATE TABLE active_migration_journal (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        hold_token TEXT NOT NULL,
        scope_hash TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        barrier_generation INTEGER NOT NULL,
        target_namespace TEXT NOT NULL CHECK(target_namespace IN ('history','spill')),
        prepared_files_json TEXT NOT NULL DEFAULT '[]',
        state TEXT NOT NULL CHECK(state IN ('prepared','committed')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`);
      db.exec(`INSERT INTO active_migration_journal(
        id, hold_token, scope_hash, attempt, barrier_generation, target_namespace,
        prepared_files_json, state, created_at, updated_at
      ) SELECT id, hold_token, scope_hash, attempt, barrier_generation, target_namespace,
        prepared_files_json, state, created_at, updated_at FROM active_migration_journal_legacy_check`);
      db.exec('DROP TABLE active_migration_journal_legacy_check');
      db.exec('COMMIT');
    } finally {
      db.close();
    }
    const migrated = await openCapabilityBarrier({ allowUnfenced: true, dataDir: dataDir2, now: () => now });
    cleanups.push(() => migrated.close());
    expect(migrated.isHealthy()).toBe(true);
    // 旧 CHECK 不存在，新 target_namespace='active' 可写入
    const insert = migrated.db.prepare(
      `INSERT INTO active_migration_journal(
        hold_token, scope_hash, attempt, barrier_generation, target_namespace,
        prepared_files_json, state, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run('h', hex('c9-scope'), 1, 1, 'active', JSON.stringify(entries), 'prepared', now, now);
    expect(Number(insert.lastInsertRowid)).toBeGreaterThan(0);
    migrated.db.prepare('DELETE FROM active_migration_journal WHERE id = ?').run(Number(insert.lastInsertRowid));
  });

  it('P1(B2)：token 轮换后 legacy scope 用历史 tokenId 注册表/durable 证据精确解析；无 evidence 多候选 fail-closed', async () => {
    const { home, dataDir } = await tempHome();
    const now = Date.now();
    const tokenA = await ensureCapabilityToken({ home, env: {}, now: now - 2000 });
    const tokenB = await ensureCapabilityToken({ home, env: {}, now: now - 1000 });
    expect(tokenA.tokenId).not.toBe(tokenB.tokenId);
    const history = await readCapabilityTokenHistory({ home });
    expect(history.present).toBe(true);
    expect(history.entries.map((e) => e.tokenId)).toEqual(expect.arrayContaining([tokenA.tokenId, tokenB.tokenId]));
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    cleanups.push(() => barrier.close());
    const workerToken = 'r'.repeat(64);
    const lock = fakeLock({
      ownerToken: 'maint_rot', epoch: 1, sessionId: 'ses_rot', pid: process.pid,
      workerTokenHash: sha256Hex(workerToken), leaseUntil: Date.now() + 600_000,
    });
    await writeJsonDurable(maintenancePaths(dataDir).lockPath, lock);
    const storage = {
      nodes: [], events: [],
      listNodes: async () => storage.nodes,
      listEvents: async () => storage.events,
      getCoordinator: () => ({ withWriteLock: async (fn) => fn() }),
    };
    const supervisor = new ReconcileSupervisor({
      home, dataDir, now: () => Date.now(), getApp: () => ({ storage }),
      capability: { barrier: () => barrier, tokenId: () => tokenB.tokenId },
      sidecarSupervisor: null, provider: { readProcess: () => null },
    });
    cleanups.push(() => supervisor.dispose());
    const child = { exitCode: null, connected: false, send() {}, kill() {} };
    supervisor.child = child;
    supervisor.childPid = process.pid;
    supervisor.workerToken = workerToken;
    const fencePayload = {
      ownerToken: lock.ownerToken, epoch: lock.epoch, workerPid: lock.pid,
      workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
      workerTokenHash: lock.workerTokenHash, fence: { ownerToken: lock.ownerToken, epoch: lock.epoch },
    };
    const requestId = 'legacy_rot_key';
    const body = { actor: { agentId: 'opencode' }, items: [{ clientItemId: 'rot-c1', kind: 'fact' }] };
    const requestHash = sha256Hex(canonicalJson(body));
    const scopeA = sha256Hex(canonicalJson({
      v: 1, scope: 'capability-idempotency', tokenId: tokenA.tokenId, route: 'write', key: requestId,
    }));
    const scopeB = sha256Hex(canonicalJson({
      v: 1, scope: 'capability-idempotency', tokenId: tokenB.tokenId, route: 'write', key: requestId,
    }));
    expect(scopeA).not.toBe(scopeB);
    // 无 evidence：多 token 候选必须 fail-closed，不得落回当前 token
    await expect(supervisor.handleRequest('capability.resolveLegacyScope', {
      ...fencePayload, v: 1, mode: 'legacy', route: 'write', requestId, expectedRequestHash: requestHash,
    }, child, workerToken)).rejects.toMatchObject({ code: 'old_scope_unresolvable' });
    // 有 T0 durable marker evidence：解析为 T0 scope，而非当前 T1
    storage.nodes = [{
      id: 'node_rot_marker',
      metadata: { idempotency: { scopeHash: scopeA, requestHash } },
    }];
    const resolved = await supervisor.handleRequest('capability.resolveLegacyScope', {
      ...fencePayload, v: 1, mode: 'legacy', route: 'write', requestId, expectedRequestHash: requestHash,
    }, child, workerToken);
    expect(resolved.scopeHash).toBe(scopeA);
    expect(resolved.scopeHash).not.toBe(scopeB);
    expect(resolved.tokenId).toBe(tokenA.tokenId);
    // 当前模式（新 operation）仍可用当前 token
    const current = await supervisor.handleRequest('capability.resolveLegacyScope', {
      ...fencePayload, v: 1, route: 'write', requestId: 'new_op_key',
    }, child, workerToken);
    expect(current.scopeHash).toBe(sha256Hex(canonicalJson({
      v: 1, scope: 'capability-idempotency', tokenId: tokenB.tokenId, route: 'write', key: 'new_op_key',
    })));
    expect(await readFile(capabilityTokenHistoryPath(home), 'utf8')).not.toContain(tokenA.token);
  });

  it('P1(B1)：legacy dead/generation_exhausted direct reintent 路径创建 raw 前安全派生/持久迁移 capabilityScope', async () => {
    const { home, dataDir } = await tempHome();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
    cleanups.push(() => barrier.close());
    const storage = {
      nodes: [], events: [],
      listNodes: async () => storage.nodes,
      listEvents: async () => storage.events,
      getCoordinator: () => ({ withWriteLock: async (fn) => fn() }),
    };
    const tokenId = 'tok_0123456789abcdef';
    const workerToken = 'w'.repeat(64);
    const { session, lock } = await makeSessionLock(dataDir, workerToken);
    const supervisor = new ReconcileSupervisor({
      home, dataDir, now: () => Date.now(), getApp: () => ({ storage }),
      capability: { barrier: () => barrier, tokenId: () => tokenId },
      sidecarSupervisor: null,
    });
    const child = { exitCode: null, connected: false, send() {}, kill() {} };
    supervisor.child = child;
    supervisor.childPid = process.pid;
    supervisor.workerToken = workerToken;
    supervisor.proofKey = PROOF_KEY;
    const coordinator = new ReconcileCoordinator({
      dataDir, home, now: () => Date.now(), proofKey: PROOF_KEY,
      ipc: {
        request: async (method, payload) => {
          try {
            const result = await supervisor.handleRequest(method, payload, child, workerToken);
            return { ok: true, result };
          } catch (error) {
            return { ok: false, error: { code: error?.code ?? 'supervisor_error', retryable: error?.retryable === true } };
          }
        },
      },
    });
    cleanups.push(async () => { supervisor.child = null; supervisor.workerToken = null; });
    const id = 'ob_legacy_direct_5';
    const requestId = 'legacy_direct_key_5';
    const body = { actor: { agentId: 'opencode' }, items: [{ clientItemId: 'direct-c1', kind: 'fact' }] };
    const deadItem = {
      ...itemFor(id, requestId, body, { kind: 'record' }),
      state: 'dead', error: 'generation_exhausted', deadAt: Date.now() - 1000,
    };
    await writeJsonDurable(join(dataDir, 'outbox', 'dead', `${id}.json`), deadItem);
    const expectedScope = sha256Hex(canonicalJson({
      v: 1, scope: 'capability-idempotency', tokenId, route: 'write', key: requestId,
    }));
    const store = await coordinator.ensureJobStore();
    const { job } = await store.createOrGetJob({
      kind: 'generation_exhausted', scopeHash: null, lineageRootId: id, evidenceHash: hex('direct_ev'),
    });
    let error = null;
    try {
      await coordinator.runJobWithRetry(job, session);
    } catch (caught) {
      error = caught;
    }
    expect(error?.code).not.toBe('old_scope_unresolvable');
    const { workerHost, reintent } = await loadOutboxModules();
    const host = workerHost.createOutboxWorkerHost({ dataDir, now: () => Date.now() });
    const raw = await reintent.readReintentIntent(host.root, id);
    expect(raw).not.toBeNull();
    expect(raw.old.capabilityScope?.scopeHash).toBe(expectedScope);
    expect(raw.old.oldScopeHash).toBe(expectedScope);
    const deadAfter = JSON.parse(await readFile(join(dataDir, 'outbox', 'dead', `${id}.json`), 'utf8'));
    expect(deadAfter.meta?.capabilityScope?.scopeHash).toBe(expectedScope);
    void lock;
  });

  it('P1(CI/C3)：pending start（maintenance_active）被 stop 中断仍记录 restorePending；空 outbox 预检不触发 sidecar 停止', async () => {
    const { home, dataDir } = await tempHome();
    const coordinator = new ReconcileCoordinator({
      dataDir, home, now: () => Date.now(),
      ipc: { request: async () => ({ ok: true, result: {} }) },
    });
    expect(await coordinator.hasPendingReconcileWork()).toBe(false);
    await writeJsonDurable(join(dataDir, 'outbox', 'dead', 'ob_retry.json'), {
      version: 1, id: 'ob_retry', state: 'dead', error: 'generation_exhausted',
    });
    expect(await coordinator.hasPendingReconcileWork()).toBe(true);

    let running = false;
    let pendingStart = true;
    const sidecar = {
      isRunning() { return running; },
      isPendingStart() { return pendingStart; },
      snapshot() { return { state: 'degraded', available: false, error: { code: 'maintenance_active' } }; },
      async stop() { running = false; pendingStart = false; return { state: 'stopped', available: false, error: null }; },
      async start() { running = true; pendingStart = false; return { state: 'ready', available: true }; },
    };
    const token = 'q'.repeat(64);
    const supervisor = new ReconcileSupervisor({
      home, dataDir, now: () => Date.now(), getApp: () => null,
      capability: null, sidecarSupervisor: sidecar, provider: { readProcess: () => null },
    });
    cleanups.push(() => supervisor.dispose());
    const child = { exitCode: null, connected: false, send() {}, kill() {} };
    supervisor.child = child;
    supervisor.childPid = process.pid;
    supervisor.workerToken = token;
    const lock = fakeLock({
      ownerToken: 'maint_pending_5', epoch: 1, sessionId: 'ses_pending_5', pid: process.pid,
      workerTokenHash: sha256Hex(token), leaseUntil: Date.now() + 600_000,
    });
    await writeJsonDurable(maintenancePaths(dataDir).lockPath, lock);
    const payload = {
      ownerToken: lock.ownerToken, epoch: lock.epoch, workerPid: lock.pid,
      workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
      workerTokenHash: lock.workerTokenHash, fence: { ownerToken: lock.ownerToken, epoch: lock.epoch },
      timeoutMs: 100,
    };
    const stopped = await supervisor.handleRequest('sidecar.stop', payload, child, token);
    expect(stopped).toMatchObject({ stopped: true, wasRunning: false, restorePending: true });
    expect(supervisor.sidecarStoppedByWorker).toBe(true);
    // 模拟 worker 释放 LCK-3/gate 后恢复（fence start 允许无 live lock 的 pending restore）
    await expect(supervisor.handleRequest('sidecar.start', payload, child, token)).resolves.toEqual({ started: true });
    expect(running).toBe(true);
    expect(supervisor.sidecarStoppedByWorker).toBe(false);
  });

  it('P1(C3)：sidecar stop_incomplete（进程已退出但 cleanup 失败）先记录 pending restore 并可恢复', async () => {
    const { home, dataDir } = await tempHome();
    const sidecar = {
      running: true, stops: 0, starts: 0,
      isRunning() { return this.running; },
      async stop() {
        this.stops += 1;
        this.running = false; // 进程已退出，但 discovery/lock cleanup 失败
        return { state: 'degraded', available: false, error: { code: 'stop_incomplete' } };
      },
      async start() {
        this.starts += 1;
        this.running = true;
        return { state: 'ready', available: true };
      },
    };
    const token = 's'.repeat(64);
    const supervisor = new ReconcileSupervisor({
      home, dataDir, now: () => Date.now(), getApp: () => null,
      capability: null, sidecarSupervisor: sidecar, provider: { readProcess: () => null },
    });
    cleanups.push(() => supervisor.dispose());
    const child = { exitCode: null, connected: false, send() {}, kill() {} };
    supervisor.child = child;
    supervisor.childPid = process.pid;
    supervisor.workerToken = token;
    const lock = fakeLock({
      ownerToken: 'maint_side_5', epoch: 1, sessionId: 'ses_side_5', pid: process.pid,
      workerTokenHash: sha256Hex(token), leaseUntil: Date.now() + 600_000,
    });
    await writeJsonDurable(maintenancePaths(dataDir).lockPath, lock);
    const payload = {
      ownerToken: lock.ownerToken, epoch: lock.epoch, workerPid: lock.pid,
      workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
      workerTokenHash: lock.workerTokenHash, fence: { ownerToken: lock.ownerToken, epoch: lock.epoch },
      timeoutMs: 100,
    };
    await expect(supervisor.handleRequest('sidecar.stop', payload, child, token))
      .rejects.toMatchObject({ code: 'sidecar_stop_incomplete' });
    expect(sidecar.running).toBe(false);
    expect(supervisor.sidecarStoppedByWorker).toBe(true);
    // 即使下一轮 wasRunning=false（isRunning=false），pending restore 仍可恢复
    await expect(supervisor.handleRequest('sidecar.start', payload, child, token)).resolves.toEqual({ started: true });
    expect(sidecar.running).toBe(true);
    expect(supervisor.sidecarStoppedByWorker).toBe(false);
  });
});
