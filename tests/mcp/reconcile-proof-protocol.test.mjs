import { describe, it, expect, afterEach } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  openCapabilityBarrier,
  barrierPaths,
  barrierReleaseIdHash,
} from '../../packages/mcp/src/reconcile-barrier.mjs';
import {
  canonicalJson,
  sha256Hex,
  writeJsonDurable,
} from '../../packages/mcp/src/reconcile-safe-lock.mjs';
import {
  sealCompactedChunk,
  validateCompactedChunk,
  collectCanonicalRoots,
  collectRepairScan,
  validateCleanupSnapshot,
  validateCleanupManifest,
} from '../../packages/mcp/src/reconcile-proof-protocol.mjs';

const PROOF_KEY = Buffer.alloc(32, 11);
const cleanups = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'c21-proof-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
});

function fakeLock(overrides = {}) {
  const now = Date.now();
  return {
    version: 1,
    ownerToken: 'maint_owner_1',
    epoch: 2,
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
    leaseUntil: now + 600_000,
    fenced: false,
    ...overrides,
  };
}

async function installHold(barrier, lock, overrides = {}) {
  const now = overrides.now ?? Date.now();
  await barrier.installHold({
    scopeHash: overrides.scopeHash ?? 'a'.repeat(64),
    oldRequestId: overrides.oldRequestId ?? 'key-old-1',
    holdToken: overrides.holdToken ?? 'hold_1',
    state: 'active',
    outcome: overrides.outcome ?? 'not_committed',
    evidenceIds: ['node:n1'],
    evidenceHashes: ['b'.repeat(64)],
    evidenceHash: 'd'.repeat(64),
    phase: overrides.phase ?? 'reintent-prepare',
    reintentKey: overrides.reintentKey ?? null,
    oldLineageRootId: overrides.oldLineageRootId ?? null,
    ownerToken: lock.ownerToken,
    workerEpoch: lock.epoch,
    workerPid: lock.pid,
    workerStartTime: lock.processStartTime,
    workerTokenHash: lock.workerTokenHash,
    workerSession: lock.sessionId,
    attempt: overrides.attempt ?? 1,
    now,
    expiresAt: now + 300_000,
  });
}

async function writeProofFile(dataDir, input) {
  const nonce = input.nonce ?? randomBytes(16).toString('hex');
  const nonceDigest = sha256Hex(nonce);
  const location = input.location ?? { area: 'active', itemId: input.itemId ?? 'ob_1' };
  const base = {
    v: 1,
    kind: 'proof_consumption',
    scopeHash: input.scopeHash,
    oldScopeHash: input.scopeHash,
    oldRequestId: input.oldRequestId ?? input.holdToken,
    holdToken: input.holdToken,
    attempt: input.attempt ?? 1,
    nonce,
    nonceDigest,
    outcome: input.outcome ?? 'not_committed',
    evidenceHash: input.evidenceHash ?? 'd'.repeat(64),
    proofMac: input.proofMac ?? 'c'.repeat(64),
    issuedAt: input.issuedAt ?? 1000,
    expiresAt: input.expiresAt ?? 11000,
    location,
    itemId: input.itemId ?? 'ob_1',
    consumedAt: input.consumedAt ?? 2000,
  };
  const auditDigest = sha256Hex(canonicalJson(base));
  const record = { ...base, auditDigest };
  const keyHash = sha256Hex(canonicalJson({
    v: 1, scopeHash: record.scopeHash, holdToken: record.holdToken, attempt: record.attempt, nonce: record.nonce,
  }));
  const fileName = `${keyHash}.json`;
  const dir = join(dataDir, 'reconcile', 'proof-consumption', input.tier ?? 'active');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, fileName);
  const text = JSON.stringify(record);
  await writeJsonDurable(path, record);
  return { record, path, fileName, keyHash, fileHash: sha256Hex(Buffer.from(text, 'utf8')), fileSize: Buffer.byteLength(text, 'utf8') };
}

async function writeReleaseAudit(dataDir, barrier, input) {
  const idHash = barrierReleaseIdHash({
    barrierDbId: barrier.barrierDbId,
    scopeHash: input.scopeHash,
    oldRequestId: input.oldRequestId,
    holdToken: input.holdToken,
    attempt: input.attempt,
  });
  const audit = {
    version: 1,
    kind: 'barrier_release',
    releaseIdHash: idHash,
    barrierDbId: barrier.barrierDbId,
    scopeHash: input.scopeHash,
    oldRequestId: input.oldRequestId,
    holdToken: input.holdToken,
    attempt: input.attempt,
    outcome: 'not_committed',
    phase: 'reintent-prepare',
    evidenceHash: 'd'.repeat(64),
    releaseReason: input.releaseReason ?? 'restore_active_retry',
    releaseEvidenceHash: sha256Hex(canonicalJson({})),
    releasedAt: input.releasedAt,
    barrierGeneration: barrier.barrierGeneration,
  };
  const paths = barrierPaths(dataDir);
  await mkdir(paths.releasedHistoryDir, { recursive: true, mode: 0o700 });
  await writeJsonDurable(join(paths.releasedHistoryDir, `${idHash}.json`), audit);
  return audit;
}


async function writeSettleAuditEvidence(dataDir, { scopeHash, oldRequestId, holdToken, attempt = 1, outcome = 'not_committed', evidenceHash = 'd'.repeat(64), auditDigest, at = 2000 }) {
  const dir = join(dataDir, 'reconcile', 'done');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const digest = auditDigest ?? sha256Hex(canonicalJson({ scopeHash, holdToken, attempt, outcome }));
  await writeJsonDurable(join(dir, `settled-${sha256Hex(`active:${oldRequestId}:${holdToken}:${attempt}`)}.json`), {
    v: 1, kind: 'settle_audit', location: { area: 'active', itemId: `ob_${holdToken}` },
    itemId: `ob_${holdToken}`, scopeHash, oldRequestId, holdToken, attempt,
    outcome, evidenceHash, proofNonce: 'nonce', proofAttempt: attempt,
    auditDigest: digest, outcomeKind: outcome === 'committed' ? 'committed' : 'restore_active', at,
  });
  return digest;
}
describe('C2.1 §2.5 proof-consumption reconciliation / release migration', () => {
  it('confirmRenew 对账 proof-consumption 文件→active 表/nonce 索引/latest_consumed；损坏/重复 nonce fail-closed', async () => {
    const dataDir = await tempDir();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => 1000 });
    try {
      const lock = fakeLock();
      await installHold(barrier, lock);
      const first = await barrier.confirmRenew({
        scopeHash: 'a'.repeat(64), holdToken: 'hold_1', oldRequestId: 'key-old-1',
        ownerToken: lock.ownerToken, epoch: lock.epoch, workerPid: lock.pid,
        workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
        workerTokenHash: lock.workerTokenHash, currentWorkerTokenHash: sha256Hex('worker-token'),
        lockRecord: lock, proofKey: PROOF_KEY, now: 1000,
      });
      expect(first.result.valid).toBe(true);
      const proof = first.result.proof;
      const file = await writeProofFile(dataDir, {
        scopeHash: 'a'.repeat(64), holdToken: 'hold_1', attempt: 1, oldRequestId: 'key-old-1',
        nonce: proof.nonce, proofMac: proof.proofMac, issuedAt: proof.issuedAt, expiresAt: proof.expiresAt,
        consumedAt: 2000, outcome: 'not_committed',
      });
      // confirmRenew reconciles durable file into active table/nonce index/consumed pointer.
      const second = await barrier.confirmRenew({
        scopeHash: 'a'.repeat(64), holdToken: 'hold_1', oldRequestId: 'key-old-1',
        ownerToken: lock.ownerToken, epoch: lock.epoch, workerPid: lock.pid,
        workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
        workerTokenHash: lock.workerTokenHash, currentWorkerTokenHash: sha256Hex('worker-token'),
        lockRecord: lock, proofKey: PROOF_KEY, now: 2100,
      });
      expect(second.result.valid).toBe(true);
      const status = await barrier.status();
      expect(status.db.proofConsumption.activeCurrentRows).toBe(1);
      expect(status.db.proofNonceDigest.rows).toBe(1);
      expect(status.db.proofNonceDigest.activeRows).toBe(1);
      const hold = await barrier.getHoldByToken({ scopeHash: 'a'.repeat(64), holdToken: 'hold_1', attempt: 1 });
      expect(hold.latestConsumedAttempt).toBe(1);
      expect(hold.latestConsumedNonceDigest).toBe(file.record.nonceDigest);

      // Tampered auditDigest -> proof_consumption_corrupt fail-closed.
      const raw = JSON.parse(await readFile(file.path, 'utf8'));
      await writeJsonDurable(file.path, { ...raw, auditDigest: 'f'.repeat(64) });
      await expect(barrier.confirmRenew({
        scopeHash: 'a'.repeat(64), holdToken: 'hold_1', oldRequestId: 'key-old-1',
        ownerToken: lock.ownerToken, epoch: lock.epoch, workerPid: lock.pid,
        workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
        workerTokenHash: lock.workerTokenHash, currentWorkerTokenHash: sha256Hex('worker-token'),
        lockRecord: lock, proofKey: PROOF_KEY, now: 2200,
      })).rejects.toMatchObject({ code: 'proof_consumption_corrupt' });
      await writeJsonDurable(file.path, raw);

      // Duplicate nonceDigest in another file -> corrupt.
      const dupFile = await writeProofFile(dataDir, {
        tier: 'history', scopeHash: '9'.repeat(64), holdToken: 'hold_other', attempt: 1,
        nonce: raw.nonce, proofMac: proof.proofMac, consumedAt: 1900, itemId: 'ob_other',
      });
      await expect(barrier.confirmRenew({
        scopeHash: 'a'.repeat(64), holdToken: 'hold_1', oldRequestId: 'key-old-1',
        ownerToken: lock.ownerToken, epoch: lock.epoch, workerPid: lock.pid,
        workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
        workerTokenHash: lock.workerTokenHash, currentWorkerTokenHash: sha256Hex('worker-token'),
        lockRecord: lock, proofKey: PROOF_KEY, now: 2300,
      })).rejects.toMatchObject({ code: 'proof_consumption_corrupt' });
      await rm(dupFile.path, { force: true });

      // release migrates active proof files/rows -> history atomically with journal cleanup.
      const auditDigest = await writeSettleAuditEvidence(dataDir, {
        scopeHash: 'a'.repeat(64), oldRequestId: 'key-old-1', holdToken: 'hold_1', attempt: 1,
        outcome: 'not_committed', evidenceHash: 'd'.repeat(64), auditDigest: 'e'.repeat(64), at: 2300,
      });
      const released = await barrier.release({
        scopeHash: 'a'.repeat(64), oldRequestId: 'key-old-1', holdToken: 'hold_1', attempt: 1,
        ownerToken: lock.ownerToken, workerEpoch: lock.epoch, workerPid: lock.pid,
        workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
        workerTokenHash: lock.workerTokenHash, releaseReason: 'restore_active_retry',
        evidence: { auditDigest }, lockRecord: lock, now: 2400,
      });
      expect(released).toMatchObject({ released: true, state: 'released' });
      await expect(stat(join(dataDir, 'reconcile', 'proof-consumption', 'active', file.fileName))).rejects.toThrow();
      const histFile = JSON.parse(await readFile(join(dataDir, 'reconcile', 'proof-consumption', 'history', file.fileName), 'utf8'));
      expect(histFile.nonceDigest).toBe(raw.nonceDigest);
      const statusAfter = await barrier.status();
      expect(statusAfter.db.proofConsumption.activeCurrentRows).toBe(0);
      expect(statusAfter.db.proofConsumption.historyRows).toBe(1);
      expect(statusAfter.db.proofNonceDigest.historyRows).toBe(1);
      expect(statusAfter.activeMigrationJournal.rows).toBe(0);
      // reopen validates files/tables consistency (no corrupt).
      await barrier.close();
      const reopened = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => 2500 });
      expect(reopened.isHealthy()).toBe(true);
      expect((await reopened.status()).db.proofConsumption.historyRows).toBe(1);
      await reopened.close();
    } finally {
      await barrier.close().catch(() => undefined);
    }
  });

  it('文件缺失但表行存在 → barrierCorrupt proof_consumption_corrupt fail-closed；缺失表行可从有效文件幂等补写', async () => {
    const dataDir = await tempDir();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => 1000 });
    const lock = fakeLock();
    await installHold(barrier, lock, { scopeHash: 'a'.repeat(64), holdToken: 'hold_1' });
    const file = await writeProofFile(dataDir, {
      scopeHash: 'a'.repeat(64), holdToken: 'hold_1', attempt: 1, oldRequestId: 'key-old-1', consumedAt: 1500,
    });
    await barrier.reconcileProofConsumption({ now: 1500 });
    expect((await barrier.status()).db.proofConsumption.activeCurrentRows).toBe(1);
    await barrier.close();
    // remove file while row remains -> reopened barrier must enter corrupt fail-closed
    await rm(file.path, { force: true });
    const corrupt = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => 1600 });
    expect(corrupt.isHealthy()).toBe(false);
    expect((await corrupt.status()).state).toBe('corrupt');
    await corrupt.close();
  });
});

describe('C2.1 §2.5 proof spill / folded ledger+buckets / refresh', () => {
  it('appendSpillEntries → foldProofSpill 写 journal/staging/buckets/ledger/aborted；重复 fold + refresh 公式校验', async () => {
    const dataDir = await tempDir();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => 1_700_000_000_000 });
    try {
      const makeEntry = (i) => {
        const nonce = randomBytes(16).toString('hex');
        return {
          nonceDigest: sha256Hex(nonce),
          attempt: 1 + (i % 3),
          outcome: 'not_committed',
          evidenceHash: 'd'.repeat(64),
          auditDigest: sha256Hex(`audit-${i}`),
          consumedAt: 1_700_000_000_000 + i * 1000,
          scopeHash: sha256Hex(`scope-${i % 2}`),
          holdToken: `hold_${i % 2}`,
        };
      };
      const entries = [makeEntry(0), makeEntry(1), makeEntry(2)];
      const refs = await barrier.appendSpillEntries(entries, { now: 1_700_000_000_000 });
      expect(refs.length).toBe(1);
      expect(refs[0].segmentSeq).toBe(1);
      expect(refs[0].entryCount).toBe(3);
      expect(await barrier.listSpillSegments()).toHaveLength(1);
      const folded = await barrier.foldProofSpill({ mode: 'fold', now: 1_700_000_001_000 });
      expect(folded.folded).toBe(3);
      expect(folded.foldId).toMatch(/^[0-9a-f]{64}$/);
      const found = await barrier.readFoldedLedger();
      expect(found).not.toBeNull();
      expect(found.ledger.foldSeq).toBe(1);
      expect(found.ledger.entryCount).toBe(3);
      expect(found.ledger.foldCommitRing).toHaveLength(1);
      expect(found.ledger.lastFoldCommit.foldId).toBe(folded.foldId);
      expect((await barrier.listSpillSegments())).toHaveLength(0);
      const aborted = await readdir(join(dataDir, 'reconcile', 'proof-compacted', 'spill', '.aborted'));
      expect(aborted.some((n) => n.includes(folded.foldId))).toBe(true);
      const buckets = await readdir(join(dataDir, 'reconcile', 'proof-compacted', 'folded', 'buckets'));
      expect(buckets.length).toBeGreaterThanOrEqual(1);
      expect(await readdir(join(dataDir, 'reconcile', 'proof-compacted', 'folded', '.staging')).catch(() => [])).toEqual([]);
      // second fold increments foldSeq/ledgerSeq and validates formulas
      const refs2 = await barrier.appendSpillEntries([makeEntry(3), makeEntry(4)], { now: 1_700_000_002_000 });
      expect(refs2[0].segmentSeq).toBe(2);
      const folded2 = await barrier.foldProofSpill({ mode: 'fold', now: 1_700_000_003_000 });
      expect(folded2.foldSeq).toBe(2);
      const found2 = await barrier.readFoldedLedger();
      expect(found2.ledger.ledgerSeq).toBe(3);
      expect(found2.ledger.foldSeq).toBe(2);
      expect(found2.ledger.entryCount).toBe(5);
      expect(found2.ledger.previousRoot).toBe(found.ledger.rootHash);
      // refresh: live spill referencing last ring entry gets replaced, watermark null
      const ringEntry = found2.ledger.foldCommitRing[found2.ledger.foldCommitRing.length - 1];
      const refreshEntry = makeEntry(5);
      await barrier.appendSpillEntries([refreshEntry], {
        now: 1_700_000_004_000,
        foldedWatermark: {
          foldId: ringEntry.foldId,
          rootHash: ringEntry.rootHash,
          foldSeq: ringEntry.foldSeq,
          watermark: ringEntry.watermark,
          entryCount: ringEntry.entryCount,
        },
      });
      const refreshed = await barrier.foldProofSpill({ mode: 'refresh', now: 1_700_000_005_000 });
      expect(refreshed.refresh).toBe(true);
      expect(refreshed.refreshId).toMatch(/^[0-9a-f]{64}$/);
      const found3 = await barrier.readFoldedLedger();
      expect(found3.ledger.lastRefreshCommit.refreshId).toBe(refreshed.refreshId);
      const live = await barrier.listSpillSegments();
      expect(live.length).toBeGreaterThanOrEqual(1);
      expect(live.every((s) => s.foldedWatermark === null)).toBe(true);
      expect(live.some((s) => s.entries.some((e) => e.nonceDigest === refreshEntry.nonceDigest))).toBe(true);
    } finally {
      await barrier.close();
    }
  });

  it('spill 配额/单段上限：257 entries 拆分多段且每段≤256 entries/≤256KiB；checksum/byteLength 校验', async () => {
    const dataDir = await tempDir();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => 1_700_000_000_000 });
    try {
      const entries = Array.from({ length: 257 }, (_, i) => ({
        nonceDigest: sha256Hex(`nonce-${i}`),
        attempt: 1,
        outcome: 'committed',
        evidenceHash: 'd'.repeat(64),
        auditDigest: sha256Hex(`audit-${i}`),
        consumedAt: 1000 + i,
        scopeHash: 'a'.repeat(64),
        holdToken: 'hold_1',
      }));
      const refs = await barrier.appendSpillEntries(entries, { now: 2000 });
      expect(refs.length).toBeGreaterThanOrEqual(2);
      for (const ref of refs) {
        expect(ref.entryCount).toBeLessThanOrEqual(256);
        expect(ref.byteLength).toBeLessThanOrEqual(256 * 1024);
      }
      const segments = await barrier.listSpillSegments();
      expect(segments.reduce((s, seg) => s + seg.entries.length, 0)).toBe(257);
    } finally {
      await barrier.close();
    }
  });
});

describe('C2.1 §5.6 cleanup/compaction 两阶段协议 + 审计/恢复 manifest', () => {
  it('planCleanup → quarantine → finalizeCleanup 幂等；abortCleanup 返回签名 recovery manifest；容量/generation 检查', async () => {
    const dataDir = await tempDir();
    const t0 = 1_700_000_000_000;
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => t0 });
    try {
      const scopeHash = 'a'.repeat(64);
      const lock = fakeLock();
      await installHold(barrier, lock, { scopeHash, holdToken: 'hold_1', now: t0 });
      const proof = await writeProofFile(dataDir, {
        scopeHash, holdToken: 'hold_1', attempt: 1, oldRequestId: 'key-old-1', consumedAt: t0,
      });
      await barrier.reconcileProofConsumption({ now: t0 });
      const auditDigest2 = await writeSettleAuditEvidence(dataDir, {
        scopeHash, oldRequestId: 'key-old-1', holdToken: 'hold_1', attempt: 1,
        outcome: 'not_committed', evidenceHash: 'd'.repeat(64), auditDigest: 'e'.repeat(64), at: t0,
      });
      const released = await barrier.release({
        scopeHash, oldRequestId: 'key-old-1', holdToken: 'hold_1', attempt: 1,
        ownerToken: lock.ownerToken, workerEpoch: lock.epoch, workerPid: lock.pid,
        workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
        workerTokenHash: lock.workerTokenHash, releaseReason: 'restore_active_retry',
        evidence: { auditDigest: auditDigest2 }, lockRecord: lock, now: t0,
      });
      expect(released.released).toBe(true);
      const histFileName = proof.fileName;
      const later = t0 + 38 * 24 * 60 * 60 * 1000;
      const planned = await barrier.planProofCleanup({ proofKey: PROOF_KEY, now: later });
      expect(planned.plan).not.toBeNull();
      const plan = planned.plan;
      expect(plan.planKind).toBe('cleanup');
      expect(plan.manifest.candidates).toHaveLength(1);
      expect(plan.manifest.candidates[0]).toMatchObject({
        fileName: histFileName, scopeHash, holdToken: 'hold_1', attempt: 1,
        nonceDigest: proof.record.nonceDigest, fileHash: proof.fileHash, fileSize: proof.fileSize,
      });
      expect(plan.manifestMac).toMatch(/^[0-9a-f]{64}$/);
      // files/snapshots/manifest on disk validate
      const manifestRaw = JSON.parse(await readFile(join(dataDir, 'reconcile', 'cleanup-plans', `${plan.cleanupId}.manifest.json`), 'utf8'));
      validateCleanupManifest(manifestRaw);
      const snapRaw = JSON.parse(await readFile(join(dataDir, 'reconcile', 'cleanup-plans', `${plan.cleanupId}.1.planned.json`), 'utf8'));
      expect(validateCleanupSnapshot(snapRaw).state).toBe('planned');
      // wrong manifestMac rejected
      await expect(barrier.finalizeProofCleanup({
        cleanupId: plan.cleanupId, manifestMac: '0'.repeat(64), proofKey: PROOF_KEY, now: later,
      })).rejects.toMatchObject({ code: 'proof_cleanup_manifest_invalid' });
      // worker moves history file to quarantine
      const qDir = join(dataDir, 'reconcile', 'proof-consumption', '.quarantine', plan.cleanupId);
      await mkdir(qDir, { recursive: true, mode: 0o700 });
      const histPath = join(dataDir, 'reconcile', 'proof-consumption', 'history', histFileName);
      const bytes = await readFile(histPath);
      await writeFile(join(qDir, histFileName), bytes);
      await rm(histPath);
      const finalized = await barrier.finalizeProofCleanup({
        cleanupId: plan.cleanupId, manifestMac: plan.manifestMac, proofKey: PROOF_KEY, now: later + 100,
      });
      expect(finalized).toMatchObject({ finalized: true, alreadyFinalized: false });
      const snap2 = JSON.parse(await readFile(join(dataDir, 'reconcile', 'cleanup-plans', `${plan.cleanupId}.2.finalized.json`), 'utf8'));
      expect(validateCleanupSnapshot(snap2)).toMatchObject({ state: 'finalized', finalizedGeneration: plan.barrierGeneration + 1 });
      const again = await barrier.finalizeProofCleanup({
        cleanupId: plan.cleanupId, manifestMac: plan.manifestMac, proofKey: PROOF_KEY, now: later + 200,
      });
      expect(again.alreadyFinalized).toBe(true);
      const status = await barrier.status();
      expect(status.db.proofConsumption.historyRows).toBe(0);
      expect(status.db.proofNonceDigest.rows).toBe(0);
      expect(status.db.cleanupPlans.rows).toBe(1);

      // second eligible file -> abortCleanup before moving returns signed recovery manifest
      const file2 = await writeProofFile(dataDir, {
        tier: 'history', scopeHash: 'b'.repeat(64), holdToken: 'hold_2', attempt: 1,
        oldRequestId: 'key-old-2', consumedAt: t0 - 1000, nonce: randomBytes(16).toString('hex'),
      });
      await writeReleaseAudit(dataDir, barrier, {
        scopeHash: 'b'.repeat(64), oldRequestId: 'key-old-2', holdToken: 'hold_2', attempt: 1, releasedAt: t0,
      });
      const planned2 = await barrier.planProofCleanup({ proofKey: PROOF_KEY, now: later + 300 });
      expect(planned2.plan.manifest.candidates).toHaveLength(1);
      const aborted = await barrier.abortProofCleanup({
        cleanupId: planned2.plan.cleanupId, proofKey: PROOF_KEY, reason: 'worker_abort', now: later + 400,
      });
      expect(aborted.state).toBe('aborted');
      expect(aborted.recoveryManifest).toMatchObject({
        v: 1, cleanupId: planned2.plan.cleanupId, kind: 'cleanup',
        barrierDbId: barrier.barrierDbId, files: [expect.objectContaining({ fileName: file2.fileName, fileHash: file2.fileHash })],
      });
      expect(aborted.recoveryManifest.manifestMac).toMatch(/^[0-9a-f]{64}$/);
      expect(aborted.recoveryManifest.expiresAt).toBeLessThanOrEqual(aborted.recoveryManifest.issuedAt + 60_000);
    } finally {
      await barrier.close();
    }
  });

  it('planCompaction → chunk 生成/quarantine → finalizeCompaction 删源行保留 chunk；chunk 篡改拒绝', async () => {
    const dataDir = await tempDir();
    const t0 = 1_700_000_000_000;
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => t0 });
    try {
      const scopeHash = 'c'.repeat(64);
      const file = await writeProofFile(dataDir, {
        tier: 'history', scopeHash, holdToken: 'hold_c', attempt: 1, oldRequestId: 'key-old-c',
        consumedAt: t0 - 20_000, nonce: randomBytes(16).toString('hex'),
      });
      await barrier.reconcileProofConsumption({ now: t0 });
      const planned = await barrier.planProofCompaction({ proofKey: PROOF_KEY, now: t0 });
      expect(planned.plan).not.toBeNull();
      const plan = planned.plan;
      expect(plan.planKind).toBe('compaction');
      expect(plan.manifest.candidates).toHaveLength(1);
      expect(plan.chunkTargets).toHaveLength(1);
      const target = plan.chunkTargets[0];
      const entries = [{
        nonceDigest: file.record.nonceDigest,
        attempt: file.record.attempt,
        outcome: file.record.outcome,
        evidenceHash: file.record.evidenceHash,
        auditDigest: file.record.auditDigest,
        consumedAt: file.record.consumedAt,
      }];
      const chunkRecord = sealCompactedChunk({
        version: 1,
        kind: 'proof_compacted',
        chunkSeq: target.chunkSeq,
        chunkCount: 1,
        hostHash: target.hostHash,
        scopeHash: target.scopeHash,
        holdToken: target.holdToken,
        cleanupId: plan.cleanupId,
        cleanupManifestHash: plan.manifest.manifestHash,
        tier: 'history',
        entries,
      });
      const chunkPath = join(dataDir, 'reconcile', 'proof-compacted', `${target.hostHash}-${String(target.chunkSeq).padStart(8, '0')}.json`);
      await writeJsonDurable(chunkPath, chunkRecord);
      const qDir = join(dataDir, 'reconcile', 'proof-consumption', '.quarantine', plan.cleanupId);
      await mkdir(qDir, { recursive: true, mode: 0o700 });
      const histPath = join(dataDir, 'reconcile', 'proof-consumption', 'history', file.fileName);
      const bytes = await readFile(histPath);
      await writeFile(join(qDir, file.fileName), bytes);
      await rm(histPath);
      // tamper chunk -> finalize rejects proof_compaction_invalid
      const tampered = { ...chunkRecord, byteLength: chunkRecord.byteLength + 1 };
      await writeJsonDurable(chunkPath, tampered);
      await expect(barrier.finalizeProofCompaction({
        cleanupId: plan.cleanupId, manifestMac: plan.manifestMac, proofKey: PROOF_KEY, now: t0 + 100,
      })).rejects.toMatchObject({ code: 'proof_compaction_invalid' });
      await writeJsonDurable(chunkPath, chunkRecord);
      const finalized = await barrier.finalizeProofCompaction({
        cleanupId: plan.cleanupId, manifestMac: plan.manifestMac, proofKey: PROOF_KEY, now: t0 + 200,
      });
      expect(finalized).toMatchObject({ finalized: true, alreadyFinalized: false });
      const kept = JSON.parse(await readFile(chunkPath, 'utf8'));
      expect(validateCompactedChunk(kept)).toMatchObject({ kind: 'proof_compacted', tier: 'history' });
      const status = await barrier.status();
      expect(status.db.proofConsumption.historyRows).toBe(0);
      expect(status.db.proofNonceDigest.rows).toBe(0);
      expect(status.compacted.files).toBeGreaterThanOrEqual(0);
    } finally {
      await barrier.close();
    }
  });
});

describe('C2.1 §2.5 cleanup planned/quarantine 混合 rebuild 与表行差异授权', () => {
  it('planned 状态文件移 quarantine 后 reconcile 不误报 corrupt（授权差异）；rebuild 从 quarantine+cleanup_plan 恢复 planned 行/状态', async () => {
    const dataDir = await tempDir();
    const t0 = 1_700_000_000_000;
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => t0 });
    const scopeHash = 'e'.repeat(64);
    const lock = fakeLock({});
    await installHold(barrier, lock, { scopeHash, holdToken: 'hold_q', oldRequestId: 'key-old-q', now: t0 });
    const file = await writeProofFile(dataDir, {
      tier: 'history', scopeHash, holdToken: 'hold_q', attempt: 1,
      oldRequestId: 'key-old-q', consumedAt: t0 - 20_000, nonce: randomBytes(16).toString('hex'),
    });
    const auditDigest3 = await writeSettleAuditEvidence(dataDir, {
      scopeHash, oldRequestId: 'key-old-q', holdToken: 'hold_q', attempt: 1,
      outcome: 'not_committed', evidenceHash: 'd'.repeat(64), auditDigest: 'e'.repeat(64), at: t0,
    });
    const released = await barrier.release({
      scopeHash, oldRequestId: 'key-old-q', holdToken: 'hold_q', attempt: 1,
      ownerToken: lock.ownerToken, workerEpoch: lock.epoch, workerPid: lock.pid,
      workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
      workerTokenHash: lock.workerTokenHash, releaseReason: 'restore_active_retry',
      evidence: { auditDigest: auditDigest3 }, lockRecord: lock, now: t0,
    });
    expect(released.released).toBe(true);
    await writeReleaseAudit(dataDir, barrier, {
      scopeHash, oldRequestId: 'key-old-q', holdToken: 'hold_q', attempt: 1,
      releasedAt: t0 - 38 * 24 * 60 * 60 * 1000,
    });
    await barrier.reconcileProofConsumption({ now: t0 });
    const planned = await barrier.planProofCleanup({ proofKey: PROOF_KEY, now: t0 });
    expect(planned.plan).not.toBeNull();
    const plan = planned.plan;
    // worker 在 LCK-5/6 内把文件 move 到 quarantine，表行仍未删（cleanup_state planned）
    const qDir = join(dataDir, 'reconcile', 'proof-consumption', '.quarantine', plan.cleanupId);
    await mkdir(qDir, { recursive: true, mode: 0o700 });
    const histPath = join(dataDir, 'reconcile', 'proof-consumption', 'history', file.fileName);
    const bytes = await readFile(histPath);
    await writeFile(join(qDir, file.fileName), bytes);
    await rm(histPath);
    await expect(barrier.reconcileProofConsumption({ now: t0 })).resolves.toBeDefined();
    const row = barrier.db.prepare('SELECT cleanup_state, cleanup_id FROM proof_consumption_history WHERE nonce_digest = ?').get(file.record.nonceDigest);
    expect(row).toMatchObject({ cleanup_state: 'planned', cleanup_id: plan.cleanupId });
    expect((await barrier.status()).db.proofConsumption.historyRows).toBe(1);
    await barrier.close();
    // corrupt DB → rebuild 应合并 canonical cleanup-plans 与 aux quarantine 证据恢复
    await writeFile(barrierPaths(dataDir).dbPath, 'corrupt-planned-db');
    const corrupt = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => t0 });
    expect(corrupt.isHealthy()).toBe(false);
    const scan = await collectRepairScan(dataDir, { now: t0, pageSize: 100 });
    expect(scan.scanProof.auxRoots['proof-consumption:quarantine'].count).toBe(1);
    const rebuilt = await corrupt.rebuildBarrier({
      scanId: scan.scanId, pageIndex: 0, pageCount: 1, isFinalPage: true,
      prevPageDigest: '0'.repeat(64), pageDigest: scan.pages[0].pageDigest,
      items: scan.items, scanProof: scan.scanProof, now: t0,
    });
    expect(rebuilt.result).toMatchObject({
      rebuilt: true, restoredProofConsumption: 1, restoredCleanupPlans: 1,
    });
    expect(corrupt.isHealthy()).toBe(true);
    const status = await corrupt.status();
    expect(status.db.proofConsumption.historyRows).toBe(1);
    expect(status.db.cleanupPlans.rows).toBe(1);
    const restoredRow = corrupt.db.prepare('SELECT cleanup_state, cleanup_id, cleanup_manifest_hash FROM proof_consumption_history WHERE nonce_digest = ?').get(file.record.nonceDigest);
    expect(restoredRow).toMatchObject({
      cleanup_state: 'planned', cleanup_id: plan.cleanupId,
      cleanup_manifest_hash: plan.manifest.manifestHash,
    });
    const restoredPlan = corrupt.db.prepare('SELECT cleanup_id, state, kind, audit_seq, audit_hash FROM cleanup_plans WHERE cleanup_id = ?').get(plan.cleanupId);
    expect(restoredPlan).toMatchObject({ cleanup_id: plan.cleanupId, state: 'planned', kind: 'cleanup', audit_seq: 1 });
    expect(restoredPlan.audit_hash).toBe(JSON.parse(await readFile(join(dataDir, 'reconcile', 'cleanup-plans', `${plan.cleanupId}.1.planned.json`), 'utf8')).auditHash);
    // lease 过期自动 abort/expired：恢复 quarantine 源文件、重置行 cleanup 状态、写 .2.expired 快照并计数。
    await corrupt.reconcileProofConsumption({ now: t0 + 120_000 });
    const expiredPlan = corrupt.db.prepare('SELECT cleanup_id, state, abort_reason, audit_seq FROM cleanup_plans WHERE cleanup_id = ?').get(plan.cleanupId);
    expect(expiredPlan).toMatchObject({ cleanup_id: plan.cleanupId, state: 'expired', abort_reason: 'lease_expired', audit_seq: 2 });
    const expiredSnap = JSON.parse(await readFile(join(dataDir, 'reconcile', 'cleanup-plans', `${plan.cleanupId}.2.expired.json`), 'utf8'));
    expect(expiredSnap).toMatchObject({ state: 'expired', seq: 2, abortReason: 'lease_expired' });
    expect(validateCleanupSnapshot(expiredSnap).state).toBe('expired');
    const normalized = corrupt.db.prepare('SELECT cleanup_state, cleanup_id FROM proof_consumption_history WHERE nonce_digest = ?').get(file.record.nonceDigest);
    expect(normalized).toMatchObject({ cleanup_state: 'normal', cleanup_id: null });
    await expect(stat(histPath)).resolves.toBeTruthy();
    await expect(stat(join(qDir, file.fileName))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await corrupt.status()).db.cleanupPlans.expired).toBe(1);
    await corrupt.close();
  });
});

describe('C2.1 §1.3/§2.5 rebuild 分页证据 canonical rootDigests/scanProof + 恢复', () => {
  it('collectRepairScan 生成 paged 证据/rootDigests/counts/auxRoots/stableSnapshot；页面链与 digest 校验；rebuild 恢复 hold/proof/cleanup 并拒绝篡改 root', async () => {
    const dataDir = await tempDir();
    const t0 = 1_700_000_000_000;
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => t0 });
    const scopeHash = 'd'.repeat(64);
    const lock = fakeLock();
    await installHold(barrier, lock, { scopeHash, holdToken: 'hold_d', now: t0 });
    await writeProofFile(dataDir, {
      scopeHash, holdToken: 'hold_d', attempt: 1, oldRequestId: 'key-old-d', consumedAt: t0,
    });
    await barrier.reconcileProofConsumption({ now: t0 });
    // outbox active file carries reconcileHold evidence
    const outboxDir = join(dataDir, 'outbox');
    await mkdir(outboxDir, { recursive: true, mode: 0o700 });
    const now = Date.now();
    const outboxItem = {
      version: 1, id: 'ob_rebuild', requestId: 'key-old-d', endpoint: '/write', method: 'POST', body: {},
      createdAt: now, expiresAt: now + 60_000, attempts: 1, lastAttemptAt: now, lastError: 'timeout',
      lineageRootId: 'ob_rebuild', generation: 0, splitDepth: 0, parentId: null, state: 'pending',
      ambiguousUnresolved: { code: 'timeout', at: now, possibleCommit: true },
      reconcileHold: {
        version: 1, holdToken: 'hold_d', scopeHash, oldRequestId: 'key-old-d', requestId: 'key-old-d',
        oldState: 'active', definitionDigest: 'e'.repeat(64), latchSnapshot: 'f'.repeat(64),
        attempt: 1, boundWorker: {
          ownerToken: lock.ownerToken, epoch: lock.epoch, sessionId: lock.sessionId,
          pid: lock.pid, startTime: lock.processStartTime, workerTokenHash: lock.workerTokenHash,
        },
        holdExpiresAt: now + 300_000, heartbeatAt: now, createdAt: now, updatedAt: now,
      },
    };
    await writeJsonDurable(join(outboxDir, 'ob_rebuild.json'), outboxItem);
    const scan = await collectRepairScan(dataDir, { now: t0, pageSize: 1 });
    expect(scan.pages.length).toBeGreaterThanOrEqual(2);
    expect(scan.scanProof.rootDigests['proof-consumption:active']).toMatch(/^[0-9a-f]{64}$/);
    expect(scan.scanProof.counts['outbox:active'].files).toBe(1);
    expect(scan.scanProof.noDurableReferences).toBe(false);
    expect(scan.scanProof.auxRoots).toBeDefined();
    expect(scan.scanProof.stableSnapshot.rootMerkeDigest).toBe((await collectCanonicalRoots(dataDir)).stableSnapshot.rootMerkeDigest);
    // page chain / digests
    expect(scan.pages[0].prevPageDigest).toBe('0'.repeat(64));
    for (let i = 1; i < scan.pages.length; i += 1) {
      expect(scan.pages[i].prevPageDigest).toBe(scan.pages[i - 1].pageDigest);
    }
    // corrupt barrier DB then rebuild from canonical evidence
    await barrier.close();
    await writeFile(barrierPaths(dataDir).dbPath, 'corrupt-rebuild-db');
    const corrupt = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => t0 });
    expect(corrupt.isHealthy()).toBe(false);
    // tampered rootDigests -> invalid zero write
    const tamperedProof = {
      ...scan.scanProof,
      rootDigests: { ...scan.scanProof.rootDigests, 'outbox:active': '0'.repeat(64) },
    };
    await expect(corrupt.rebuildBarrier({
      scanId: scan.scanId, pageIndex: scan.pages.length - 1, pageCount: scan.pages.length,
      prevPageDigest: scan.pages[scan.pages.length - 1].prevPageDigest,
      items: scan.items,
      scanProof: tamperedProof,
      now: t0,
    })).rejects.toMatchObject({ code: 'barrier_repair_evidence_invalid' });
    expect(corrupt.isHealthy()).toBe(false);
    const rebuilt = await corrupt.rebuildBarrier({
      scanId: scan.scanId, pageIndex: scan.pages.length - 1, pageCount: scan.pages.length,
      prevPageDigest: scan.pages[scan.pages.length - 1].prevPageDigest,
      items: scan.items,
      scanProof: scan.scanProof,
      now: t0,
    });
    expect(rebuilt.result).toMatchObject({
      rebuilt: true, restoredHolds: 1, restoredProofConsumption: 1,
      barrierGeneration: 1, repairGeneration: 1,
    });
    expect(corrupt.isHealthy()).toBe(true);
    const hold = await corrupt.findActiveHold({ scopeHash, oldRequestId: 'key-old-d' });
    expect(hold).not.toBeNull();
    expect(hold.holdToken).toBe('hold_d');
    const status = await corrupt.status();
    expect(status.db.proofConsumption.activeCurrentRows).toBe(1);
    expect(status.db.proofNonceDigest.rows).toBe(1);
    await corrupt.close();
  });
});
