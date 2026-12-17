import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  openCapabilityBarrier,
  barrierPaths,
  signBarrierProof,
  verifyBarrierProofMac,
  listReleaseAudits,
} from '../../packages/mcp/src/reconcile-barrier.mjs';
import { canonicalJson, sha256Hex, writeJsonDurable } from '../../packages/mcp/src/reconcile-safe-lock.mjs';
import { collectCanonicalRoots } from '../../packages/mcp/src/reconcile-proof-protocol.mjs';

const cleanups = [];
async function tempDir(prefix = 'c21-barrier-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function cleanupAll() {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
}

const PROOF_KEY = Buffer.alloc(32, 5);
const SCOPE = 'a'.repeat(64);

function fakeLock(overrides = {}) {
  const now = Date.now();
  return {
    version: 1,
    ownerToken: 'maint_owner_1',
    epoch: 3,
    sessionId: 'ses_worker_1',
    pid: process.pid,
    processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
    workerTokenHash: sha256Hex('worker-token'),
    workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
    commandHash: '1'.repeat(64),
    argsFingerprint: '2'.repeat(64),
    homeHash: '3'.repeat(64),
    dataDirHash: '4'.repeat(64),
    acquiredAt: now,
    heartbeatAt: now,
    leaseUntil: now + 60_000,
    fenced: false,
    ...overrides,
  };
}

function holdAuth(lock) {
  return {
    ownerToken: lock.ownerToken,
    workerEpoch: lock.epoch,
    workerPid: lock.pid,
    workerStartTime: lock.processStartTime,
    workerTokenHash: lock.workerTokenHash,
    workerSession: lock.sessionId,
  };
}

async function installSampleHold(barrier, overrides = {}) {
  const lock = overrides.lock ?? fakeLock();
  const now = overrides.now ?? Date.now();
  const row = {
    scopeHash: SCOPE,
    oldRequestId: 'key-old-1',
    holdToken: 'hold_1',
    state: 'active',
    outcome: overrides.outcome ?? 'not_committed',
    evidenceIds: ['node:n1'],
    evidenceHashes: ['b'.repeat(64)],
    evidenceHash: 'd'.repeat(64),
    phase: overrides.phase ?? 'reintent-prepare',
    reintentKey: overrides.reintentKey ?? null,
    oldLineageRootId: overrides.oldLineageRootId ?? null,
    ...holdAuth(lock),
    attempt: 1,
    now,
    expiresAt: now + 300_000,
    ...(overrides.row ?? {}),
  };
  await barrier.installHold(row);
  return { lock, row };
}


async function writeSettleAuditEvidence(dataDir, { scopeHash, oldRequestId, holdToken, attempt = 1, outcome = 'not_committed', evidenceHash = 'd'.repeat(64), auditDigest, at = Date.now() }) {
  const dir = join(dataDir, 'reconcile', 'done');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const digest = auditDigest ?? sha256Hex(canonicalJson({ scopeHash, holdToken, attempt, outcome }));
  await writeJsonDurable(join(dir, `settled-${sha256Hex(`active:ob_${holdToken}`)}.json`), {
    v: 1, kind: 'settle_audit', location: { area: 'active', itemId: `ob_${holdToken}` },
    itemId: `ob_${holdToken}`, scopeHash, oldRequestId, holdToken, attempt,
    outcome, evidenceHash, proofNonce: 'nonce', proofAttempt: attempt,
    auditDigest: digest, outcomeKind: outcome === 'committed' ? 'committed' : 'restore_active', at,
  });
  return digest;
}
describe('C2.1 durable capability barrier（独立 SQLite）', () => {
  afterEach(async () => { await cleanupAll(); });

  it('fresh bootstrap：DB/marker/generation 镜像；0600/0700；status schema 完整；无内容 sentinel', async () => {
    const dataDir = await tempDir();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => 1_700_000_000_000 });
    try {
      expect(barrier.isHealthy()).toBe(true);
      const paths = barrierPaths(dataDir);
      if (process.platform !== 'win32') {
        expect((await stat(paths.dbPath)).mode & 0o777).toBe(0o600);
        expect((await stat(paths.markerPath)).mode & 0o777).toBe(0o600);
        expect((await stat(paths.generationPath)).mode & 0o777).toBe(0o600);
        expect((await stat(paths.reconcileDir)).mode & 0o777).toBe(0o700);
      }
      const marker = JSON.parse(await readFile(paths.markerPath, 'utf8'));
      expect(marker).toMatchObject({ version: 1, kind: 'barrier_initialized' });
      expect(marker.barrierDbId).toMatch(/^bdi_[0-9a-f]{64}$/);
      const mirror = JSON.parse(await readFile(paths.generationPath, 'utf8'));
      expect(mirror).toMatchObject({ barrierDbId: marker.barrierDbId, barrierGeneration: 0, repairGeneration: 0 });
      const status = await barrier.status();
      expect(status.state).toBe('ok');
      expect(status.repairPending).toBe(false);
      expect(status.schemaVersion).toBe(1);
      expect(status.barrierDbId).toBe(marker.barrierDbId);
      expect(status.db).toMatchObject({
        limitLogicalBytes: 25165824,
        walCheckpointThresholdBytes: 4194304,
        walHardBytes: 8388608,
      });
      expect(status.db.settlementHolds).toMatchObject({ limitActive: 2000, active: 0 });
      expect(status.db.proofConsumption).toMatchObject({
        activeTableLimit: 4000, historyLimit: 2000, totalTableLimit: 6000,
        activeCurrentReserve: 2000, activeInflightReserve: 2000,
      });
      expect(status.db.proofNonceDigest).toMatchObject({ limit: 6000, rows: 0 });
      expect(status.db.cleanupPlans).toMatchObject({ limitRows: 4000, rowBytesLimit: 768 });
      expect(status.hotFiles).toMatchObject({ activeLimitFiles: 4000, historyLimitFiles: 2000 });
      expect(status.releasedAudit).toMatchObject({ totalLimitFiles: 10000, totalLimitBytes: 20971520 });
      expect(status.budgetAllocation.total).toBe(25165824);
      const sentinel = 'SECRET_MEMORY_CONTENT_SENTINEL_XYZ';
      const raw = Buffer.concat([
        await readFile(paths.dbPath).catch(() => Buffer.alloc(0)),
        await readFile(paths.walPath).catch(() => Buffer.alloc(0)),
        await readFile(paths.shmPath).catch(() => Buffer.alloc(0)),
      ]).toString('utf8');
      expect(raw).not.toContain(sentinel);
    } finally {
      await barrier.close();
    }
  });

  it('gen fail-closed：DB 损坏/缺失/缺 marker 有 durable 引用/ID 不一致 → corrupt，写拒绝', async () => {
    // 1) DB 文件损坏但 marker 存在
    const home1 = await tempDir();
    const dataDir1 = join(home1, 'memory-runtime');
    await mkdir(join(dataDir1, 'reconcile'), { recursive: true, mode: 0o700 });
    const p1 = barrierPaths(dataDir1);
    await writeFile(p1.markerPath, JSON.stringify({ version: 1, kind: 'barrier_initialized', barrierDbId: `bdi_${'a'.repeat(64)}`, createdAt: 1 }));
    await writeFile(p1.dbPath, 'not-a-sqlite-db');
    const b1 = await openCapabilityBarrier({ allowUnfenced: true, dataDir: dataDir1, now: () => 1000 });
    expect(b1.isHealthy()).toBe(false);
    const s1 = await b1.status();
    expect(s1.state).toBe('corrupt');
    expect(s1.repairPending).toBe(true);
    expect(s1.warnings).toContain('barrier_corrupt');
    await expect(b1.findActiveHold({ scopeHash: SCOPE })).rejects.toMatchObject({ code: 'barrier_corrupt' });
    await expect(b1.installHold({ scopeHash: SCOPE, oldRequestId: 'k', holdToken: 'h', attempt: 1 })).rejects.toMatchObject({ code: 'barrier_corrupt' });
    await b1.close();

    // 2) marker 缺失但已有 durable outbox 引用 → 不自动空建
    const home2 = await tempDir();
    const dataDir2 = join(home2, 'memory-runtime');
    await mkdir(join(dataDir2, 'outbox'), { recursive: true, mode: 0o700 });
    await writeFile(join(dataDir2, 'outbox', 'ob_x.json'), '{"version":1}');
    const b2 = await openCapabilityBarrier({ allowUnfenced: true, dataDir: dataDir2, now: () => 1000 });
    expect(b2.isHealthy()).toBe(false);
    expect((await b2.status()).state).toBe('corrupt');
    await b2.close();

    // 3) marker 存在但 DB 缺失
    const home3 = await tempDir();
    const dataDir3 = join(home3, 'memory-runtime');
    await mkdir(join(dataDir3, 'reconcile'), { recursive: true, mode: 0o700 });
    await writeFile(barrierPaths(dataDir3).markerPath, JSON.stringify({ version: 1, kind: 'barrier_initialized', barrierDbId: `bdi_${'b'.repeat(64)}`, createdAt: 1 }));
    const b3 = await openCapabilityBarrier({ allowUnfenced: true, dataDir: dataDir3, now: () => 1000 });
    expect(b3.isHealthy()).toBe(false);
    await b3.close();

    // 4) marker 与 DB barrier_db_id 不一致
    const home4 = await tempDir();
    const dataDir4 = join(home4, 'memory-runtime');
    const b4a = await openCapabilityBarrier({ allowUnfenced: true, dataDir: dataDir4, now: () => 1000 });
    const marker4 = JSON.parse(await readFile(barrierPaths(dataDir4).markerPath, 'utf8'));
    await b4a.close();
    await writeFile(barrierPaths(dataDir4).markerPath, JSON.stringify({ ...marker4, barrierDbId: `bdi_${'c'.repeat(64)}` }));
    const b4 = await openCapabilityBarrier({ allowUnfenced: true, dataDir: dataDir4, now: () => 1000 });
    expect(b4.isHealthy()).toBe(false);
    await b4.close();
  });

  it('L2 cache 损坏/删除不影响独立 barrier；generation 镜像缺失从 DB 重建', async () => {
    const home = await tempDir();
    const dataDir = join(home, 'memory-runtime');
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => 1000 });
    const { lock } = await installSampleHold(barrier);
    expect(barrier.barrierGeneration).toBe(1);
    // 损坏 L2 cache 文件（不同文件）
    await writeFile(join(dataDir, 'capability-idempotency.sqlite'), 'corrupt-l2-bytes');
    await barrier.close();
    // 删除 generation 镜像
    await rm(barrierPaths(dataDir).generationPath, { force: true });
    const reopened = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => 1000 });
    expect(reopened.isHealthy()).toBe(true);
    const status = await reopened.status();
    expect(status.state).toBe('ok');
    expect((await reopened.findActiveHold({ scopeHash: SCOPE, oldRequestId: 'key-old-1' })).holdToken).toBe('hold_1');
    const mirror = JSON.parse(await readFile(barrierPaths(dataDir).generationPath, 'utf8'));
    expect(mirror.barrierGeneration).toBe(status.barrierGeneration);
    // 镜像落后于 DB：以 DB 权威收敛
    await reopened.updateHoldPhase({
      scopeHash: SCOPE, holdToken: 'hold_1', attempt: 1, phase: 'reintent-old-retired', now: 2000,
    });
    const afterGen = reopened.barrierGeneration;
    expect(afterGen).toBeGreaterThan(status.barrierGeneration);
    await writeFile(barrierPaths(dataDir).generationPath, JSON.stringify({
      version: 1, barrierDbId: reopened.barrierDbId, barrierGeneration: 0, repairGeneration: 0, updatedAt: 1,
    }));
    await reopened.syncGenerationMirror();
    const mirror2 = JSON.parse(await readFile(barrierPaths(dataDir).generationPath, 'utf8'));
    expect(mirror2.barrierGeneration).toBe(afterGen);
    expect(lock.epoch).toBe(3);
    await reopened.close();
  });

  it('install/confirmRenew proof HMAC/短 TTL/完整鉴权；adopt 重绑 authorization；release 授权理由与持久审计', async () => {
    const dataDir = await tempDir();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => 1000 });
    try {
      const lock = fakeLock();
      await installSampleHold(barrier, { lock });
      const hold = await barrier.findActiveHold({ scopeHash: SCOPE, oldRequestId: 'key-old-1' });
      expect(hold).toMatchObject({ holdToken: 'hold_1', state: 'active', outcome: 'not_committed' });
      const confirm = await barrier.confirmRenew({
        scopeHash: SCOPE,
        holdToken: 'hold_1',
        oldRequestId: 'key-old-1',
        ownerToken: lock.ownerToken,
        epoch: lock.epoch,
        workerPid: lock.pid,
        workerStartTime: lock.processStartTime,
        workerSession: lock.sessionId,
        workerTokenHash: lock.workerTokenHash,
        currentWorkerTokenHash: linkHash('worker-token'),
        lockRecord: { ...lock, leaseUntil: 1000 + 60_000 },
        proofKey: PROOF_KEY,
        now: 1000,
      });
      expect(confirm.ok).toBe(true);
      expect(confirm.result.valid).toBe(true);
      const proof = confirm.result.proof;
      expect(proof).toMatchObject({
        v: 1, holdToken: 'hold_1', scopeHash: SCOPE, oldRequestId: 'key-old-1',
        workerEpoch: 3, workerPid: lock.pid, workerSession: lock.sessionId,
        workerTokenHash: lock.workerTokenHash, attempt: 1, outcome: 'not_committed',
        evidenceHash: 'd'.repeat(64), issuedAt: 1000, expiresAt: 11_000,
      });
      expect(proof.expiresAt).toBe(11_000);
      expect(proof.expiresAt).toBeLessThanOrEqual(lock.leaseUntil);
      expect(verifyBarrierProofMac(proof, PROOF_KEY)).toBe(true);
      expect(verifyBarrierProofMac(proof, Buffer.alloc(32, 9))).toBe(false);
      expect(proof.proofMac).toBe(signBarrierProof(proof, PROOF_KEY));
      const rowAfterConfirm = await barrier.getHoldByToken({ scopeHash: SCOPE, holdToken: 'hold_1', attempt: 1 });
      expect(rowAfterConfirm.lastProofNonceDigest).toBe(sha256Hex(proof.nonce));
      expect(rowAfterConfirm.lastProofAt).toBe(1000);

      // 错误 tokenHash/错误 lock owner 拒绝
      const badAuth = await barrier.confirmRenew({
        scopeHash: SCOPE, holdToken: 'hold_1', oldRequestId: 'key-old-1',
        ownerToken: 'other', epoch: 3, workerPid: lock.pid,
        workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
        workerTokenHash: lock.workerTokenHash, currentWorkerTokenHash: linkHash('worker-token'),
        lockRecord: lock, proofKey: PROOF_KEY, now: 1000,
      });
      expect(badAuth.result).toMatchObject({ valid: false });
      const badFence = await barrier.confirmRenew({
        scopeHash: SCOPE, holdToken: 'hold_1', oldRequestId: 'key-old-1',
        ownerToken: lock.ownerToken, epoch: 3, workerPid: lock.pid,
        workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
        workerTokenHash: lock.workerTokenHash, currentWorkerTokenHash: linkHash('worker-token'),
        lockRecord: { ...lock, fenced: true }, proofKey: PROOF_KEY, now: 1000,
      });
      expect(badFence.result).toMatchObject({ valid: false, reason: 'maintenance_fence_failed' });

      // pending outcome -> evidence_pending 零写
      await barrier.installHold({
        scopeHash: 'e'.repeat(64), oldRequestId: 'key-pending', holdToken: 'hold_p',
        state: 'active', outcome: 'pending', phase: 'reconciling',
        ...holdAuth(lock), attempt: 1, now: 1000, expiresAt: 400_000,
      });
      const pendingResp = await barrier.confirmRenew({
        scopeHash: 'e'.repeat(64), holdToken: 'hold_p', oldRequestId: 'key-pending',
        ownerToken: lock.ownerToken, epoch: 3, workerPid: lock.pid,
        workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
        workerTokenHash: lock.workerTokenHash, currentWorkerTokenHash: linkHash('worker-token'),
        lockRecord: lock, proofKey: PROOF_KEY, now: 1000,
      });
      expect(pendingResp.result).toMatchObject({ valid: false, reason: 'evidence_pending' });

      // release: 未授权理由零释放
      await expect(barrier.release({
        scopeHash: SCOPE, oldRequestId: 'key-old-1', holdToken: 'hold_1', attempt: 1,
        ownerToken: lock.ownerToken, workerEpoch: 3, workerPid: lock.pid,
        workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
        workerTokenHash: lock.workerTokenHash, releaseReason: 'settled_committed',
        evidence: {}, lockRecord: lock, now: 1000,
      })).rejects.toMatchObject({ code: 'hold_release_not_authorized' });
      // restore_active_retry 合法：写 active audit -> 删 row -> generation++ / audit 迁移
      const auditDigest = await writeSettleAuditEvidence(dataDir, {
        scopeHash: SCOPE, oldRequestId: 'key-old-1', holdToken: 'hold_1', attempt: 1,
        outcome: 'not_committed', evidenceHash: 'd'.repeat(64), auditDigest: 'f'.repeat(64), at: 1000,
      });
      const released = await barrier.release({
        scopeHash: SCOPE, oldRequestId: 'key-old-1', holdToken: 'hold_1', attempt: 1,
        ownerToken: lock.ownerToken, workerEpoch: 3, workerPid: lock.pid,
        workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
        workerTokenHash: lock.workerTokenHash, releaseReason: 'restore_active_retry',
        evidence: { auditDigest }, lockRecord: lock, now: 1000,
      });
      expect(released).toMatchObject({ released: true, state: 'released', releaseReason: 'restore_active_retry' });
      expect(await barrier.findActiveHold({ scopeHash: SCOPE, oldRequestId: 'key-old-1' })).toBeNull();
      const audits = await listReleaseAudits(dataDir);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        scopeHash: SCOPE, oldRequestId: 'key-old-1', holdToken: 'hold_1', attempt: 1,
        releaseReason: 'restore_active_retry', barrierDbId: barrier.barrierDbId,
      });
      expect((await stat(join(barrierPaths(dataDir).releasedHistoryDir, `${audits[0].releaseIdHash}.json`))).isFile()).toBe(true);
      // 同 token 再 release 幂等
      const again = await barrier.release({
        scopeHash: SCOPE, oldRequestId: 'key-old-1', holdToken: 'hold_1', attempt: 1,
        ownerToken: lock.ownerToken, workerEpoch: 3, workerPid: lock.pid,
        workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
        workerTokenHash: lock.workerTokenHash, releaseReason: 'restore_active_retry',
        evidence: { auditDigest }, lockRecord: lock, now: 1001,
      });
      expect(again.released).toBe(true);
    } finally {
      await barrier.close();
    }
  });

  it('adopt：旧 authorization 存活拒绝 stale_generation；旧 pid dead/新 epoch 可重绑并签发新 proof', async () => {
    const dataDir = await tempDir();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => 1000 });
    try {
      const lock = fakeLock();
      await installSampleHold(barrier, { lock });
      // 旧 pid 存活且旧 epoch 仍与当前相同 → 拒绝并发 adopt
      await expect(barrier.adopt({
        scopeHash: SCOPE, oldRequestId: 'key-old-1', holdToken: 'hold_1', attempt: 1,
        ownerToken: 'maint_owner_2', epoch: 3, workerPid: process.pid,
        workerStartTime: lock.processStartTime, workerSession: 'ses_worker_2',
        workerTokenHash: sha256Hex('worker-token-2'), currentWorkerTokenHash: sha256Hex('worker-token-2'),
        lockRecord: { ...lock, ownerToken: 'maint_owner_2', sessionId: 'ses_worker_2', workerTokenHash: sha256Hex('worker-token-2') },
        proofKey: PROOF_KEY, now: 1000,
      })).rejects.toMatchObject({ code: 'stale_generation' });
      // 新 epoch（旧 session 已失效）可接管
      const newLock = fakeLock({ ownerToken: 'maint_owner_2', epoch: 4, sessionId: 'ses_worker_2', workerTokenHash: sha256Hex('worker-token-2') });
      const adopted = await barrier.adopt({
        scopeHash: SCOPE, oldRequestId: 'key-old-1', holdToken: 'hold_1', attempt: 1,
        ownerToken: newLock.ownerToken, epoch: newLock.epoch, workerPid: newLock.pid,
        workerStartTime: newLock.processStartTime, workerSession: newLock.sessionId,
        workerTokenHash: newLock.workerTokenHash, currentWorkerTokenHash: newLock.workerTokenHash,
        lockRecord: newLock, proofKey: PROOF_KEY, now: 1000,
      });
      expect(adopted.ok).toBe(true);
      expect(adopted.result.valid).toBe(true);
      expect(adopted.result.attempt).toBe(2);
      expect(adopted.result.proof).toMatchObject({ workerEpoch: 4, workerSession: 'ses_worker_2', attempt: 2 });
      expect(verifyBarrierProofMac(adopted.result.proof, PROOF_KEY)).toBe(true);
    } finally {
      await barrier.close();
    }
  });

  it('barrierCorrupt 修复：rebuildBarrier 隔离旧 DB/新 DB/marker 保持/epoch 递增；invalid 证据拒绝且保持 corrupt', async () => {
    const dataDir = await tempDir();
    const first = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => 2000 });
    const markerOld = JSON.parse(await readFile(barrierPaths(dataDir).markerPath, 'utf8'));
    await first.close();
    await writeFile(barrierPaths(dataDir).dbPath, 'corrupt-db-bytes');
    const corrupt = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => 3000 });
    expect(corrupt.isHealthy()).toBe(false);
    await expect(corrupt.rebuildBarrier({
      scanId: 'scan_1', pageIndex: 0, pageCount: 1, isFinalPage: true,
      items: [{ kind: 'reconcile_hold', scopeHash: SCOPE, content: 'forbidden-content' }],
      scanProof: { noDurableReferences: true, counts: {}, roots: {}, scannedAt: 3000 },
    })).rejects.toMatchObject({ code: 'barrier_repair_evidence_invalid' });
    expect(corrupt.isHealthy()).toBe(false);
    const rootsEmpty = await collectCanonicalRoots(dataDir, { startedAt: 3000, endedAt: 3000 });
    const rebuilt = await corrupt.rebuildBarrier({
      scanId: 'scan_1', pageIndex: 0, pageCount: 1, isFinalPage: true,
      items: [],
      scanProof: {
        noDurableReferences: true,
        counts: rootsEmpty.counts,
        roots: rootsEmpty.rootDigests,
        rootDigests: rootsEmpty.rootDigests,
        auxRoots: rootsEmpty.auxRoots,
        stableSnapshot: rootsEmpty.stableSnapshot,
        scannedAt: 3000,
      },
      now: 3000,
    });
    expect(rebuilt.ok).toBe(true);
    expect(rebuilt.result).toMatchObject({
      rebuilt: true, restoredHolds: 0, barrierDbId: markerOld.barrierDbId,
      barrierGeneration: 1, repairGeneration: 1,
    });
    expect(corrupt.isHealthy()).toBe(true);
    expect((await corrupt.status()).state).toBe('ok');
    const files = await readdir(barrierPaths(dataDir).reconcileDir);
    expect(files.some((name) => name.startsWith('capability-barriers.sqlite.corrupt-'))).toBe(true);
    const markerNew = JSON.parse(await readFile(barrierPaths(dataDir).markerPath, 'utf8'));
    expect(markerNew.barrierDbId).toBe(markerOld.barrierDbId);
    await corrupt.close();
  });

  it('proof consumption 热表/全局 nonceDigest/唯一约束/容量计数', async () => {
    const dataDir = await tempDir();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => 1000 });
    try {
      const lock = fakeLock();
      await installSampleHold(barrier, { lock });
      const confirm = await barrier.confirmRenew({
        scopeHash: SCOPE, holdToken: 'hold_1', oldRequestId: 'key-old-1',
        ownerToken: lock.ownerToken, epoch: lock.epoch, workerPid: lock.pid,
        workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
        workerTokenHash: lock.workerTokenHash, currentWorkerTokenHash: sha256Hex('worker-token'),
        lockRecord: lock, proofKey: PROOF_KEY, now: 1000,
      });
      const proof = confirm.result.proof;
      const nonce = proof.nonce;
      const audit = {
        scopeHash: SCOPE, holdToken: 'hold_1', attempt: 1, nonce,
        nonceDigest: sha256Hex(nonce), outcome: 'not_committed', evidenceHash: 'd'.repeat(64),
        proofMac: proof.proofMac, issuedAt: proof.issuedAt, expiresAt: proof.expiresAt,
        consumedAt: 1100, auditDigest: 'b'.repeat(64), location: { area: 'active', itemId: 'ob_1' },
      };
      const first = await barrier.recordProofConsumption(audit, 1100);
      expect(first).toEqual({ duplicate: false });
      const dup = await barrier.recordProofConsumption({ ...audit, consumedAt: 1200 }, 1200);
      expect(dup).toEqual({ duplicate: true });
      await expect(barrier.recordProofConsumption({ ...audit, scopeHash: 'f'.repeat(64) }, 1300))
        .rejects.toMatchObject({ code: 'proof_consumption_corrupt' });
      const status = await barrier.status();
      expect(status.db.proofConsumption.activeCurrentRows).toBe(1);
      expect(status.db.proofNonceDigest.rows).toBe(1);
    } finally {
      await barrier.close();
    }
  });
});

function linkHash(text) {
  return sha256Hex(text);
}
