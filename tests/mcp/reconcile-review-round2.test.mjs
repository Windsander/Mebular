import { describe, it, expect, afterEach } from '@jest/globals';
import { createHmac } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  openCapabilityBarrier,
  barrierPaths,
  barrierReleaseIdHash,
  withBarrierFence,
  listReleaseAudits,
} from '../../packages/mcp/src/reconcile-barrier.mjs';
import { collectRepairScan, sealSpillRecord, streamRepairScan } from '../../packages/mcp/src/reconcile-proof-protocol.mjs';
import { ReconcileCoordinator } from '../../packages/mcp/src/reconcile-coordinator.mjs';
import { canonicalJson, sha256Hex, writeJsonDurable } from '../../packages/mcp/src/reconcile-safe-lock.mjs';
import { maintenancePaths } from '../../packages/mcp/src/reconcile-maintenance.mjs';

const cleanups = [];
async function tempHome() {
  const home = await mkdtemp(join(tmpdir(), 'c21-round2-'));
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

const SCOPE = 'a'.repeat(64);
const EVIDENCE = 'd'.repeat(64);

function hex(label) { return sha256Hex(`round2-${label}`); }

function fakeLock(overrides = {}) {
  const now = Date.now();
  return {
    version: 1, ownerToken: 'maint_owner_1', epoch: 1, sessionId: 'ses_worker_1',
    pid: process.pid, processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
    workerTokenHash: sha256Hex('worker-token'), workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
    commandHash: '1'.repeat(64), argsFingerprint: '2'.repeat(64), homeHash: '3'.repeat(64), dataDirHash: '4'.repeat(64),
    acquiredAt: now, heartbeatAt: now, leaseUntil: now + 600_000, fenced: false,
    ...overrides,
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
    scopeHash: overrides.scopeHash ?? SCOPE,
    oldRequestId: overrides.oldRequestId ?? 'req_1',
    holdToken: overrides.holdToken ?? 'hold_1',
    state: 'active',
    outcome: overrides.outcome ?? 'not_committed',
    evidenceIds: ['node:n1'],
    evidenceHashes: ['b'.repeat(64)],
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

function releaseInput(lock, overrides = {}) {
  return {
    scopeHash: overrides.scopeHash ?? SCOPE,
    oldRequestId: overrides.oldRequestId ?? 'req_1',
    holdToken: overrides.holdToken ?? 'hold_1',
    attempt: overrides.attempt ?? 1,
    ownerToken: lock.ownerToken,
    workerEpoch: lock.epoch,
    workerPid: lock.pid,
    workerStartTime: lock.processStartTime,
    workerSession: lock.sessionId,
    workerTokenHash: lock.workerTokenHash,
    releaseReason: overrides.releaseReason ?? 'restore_active_retry',
    evidence: overrides.evidence ?? {},
    lockRecord: lock,
    now: overrides.now ?? Date.now(),
  };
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

describe('C2.1 re-review round2: release auth/compaction/rollup, rebuild released, streaming pages, fence, abort/finalize', () => {
  it('P1：每种 releaseReason 需 durable authoritative evidence；restore/settled/terminal/s2/pending 缺证据拒绝；compacted/rollup 幂等重试与 corrupt rollup fail-closed', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    cleanups.push(() => barrier.close());
    const lock = fakeLock();
    const s1 = hex('s1'); const s2 = hex('s2'); const s3 = hex('s3'); const s4 = hex('s4'); const s5 = hex('s5');

    // restore not_committed：无 settle audit 拒绝；有匹配 settle audit 成功
    await installHold(barrier, lock, { scopeHash: s1, holdToken: 'hold_1', oldRequestId: 'req_1', outcome: 'not_committed' });
    await expect(barrier.release(releaseInput(lock, { scopeHash: s1, holdToken: 'hold_1', oldRequestId: 'req_1', evidence: {} })))
      .rejects.toMatchObject({ code: 'hold_release_not_authorized' });
    const audit1 = await writeSettleAudit(dataDir, {
      scopeHash: s1, oldRequestId: 'req_1', holdToken: 'hold_1', outcome: 'not_committed', auditDigest: hex('a1'), at: now,
    });
    const released1 = await barrier.release(releaseInput(lock, {
      scopeHash: s1, holdToken: 'hold_1', oldRequestId: 'req_1', evidence: { auditDigest: audit1 },
    }));
    expect(released1.released).toBe(true);

    // 压缩/rollup 后同 token release 幂等
    expect(await barrier.compactReleasedAudits({ force: true, now })).toBe(true);
    expect((await listReleaseAudits(dataDir)).some((audit) => audit.releaseIdHash && audit.scopeHash === s1)).toBe(true);
    const compactedRetry = await barrier.release(releaseInput(lock, {
      scopeHash: s1, holdToken: 'hold_1', oldRequestId: 'req_1', evidence: { auditDigest: audit1 },
    }));
    expect(compactedRetry.released).toBe(true);
    expect(await barrier.compactReleasedAudits({ rollup: true, now: now + 1000 })).toBe(true);
    expect((await readFile(barrierPaths(dataDir).releasedRollupPath, 'utf8')).length).toBeGreaterThan(10);
    const rollupRetry = await barrier.release(releaseInput(lock, {
      scopeHash: s1, holdToken: 'hold_1', oldRequestId: 'req_1', evidence: { auditDigest: audit1 },
    }));
    expect(rollupRetry.released).toBe(true);
    // corrupt rollup 不再当作 absent（不重置链）
    const validRollupText = await readFile(barrierPaths(dataDir).releasedRollupPath, 'utf8');
    await writeFile(barrierPaths(dataDir).releasedRollupPath, '{corrupt-rollup');
    await expect(barrier.release(releaseInput(lock, {
      scopeHash: s1, holdToken: 'hold_1', oldRequestId: 'req_1', evidence: { auditDigest: audit1 },
    }))).rejects.toMatchObject({ code: 'barrier_corrupt' });
    await writeFile(barrierPaths(dataDir).releasedRollupPath, validRollupText, { mode: 0o600 });

    // pending restore：需 outbox 当前状态证据
    await installHold(barrier, lock, { scopeHash: s2, holdToken: 'hold_2', oldRequestId: 'req_2', outcome: 'pending' });
    await expect(barrier.release(releaseInput(lock, {
      scopeHash: s2, holdToken: 'hold_2', oldRequestId: 'req_2', evidence: {},
    }))).rejects.toMatchObject({ code: 'hold_release_not_authorized' });
    await writeJsonDurable(join(dataDir, 'outbox', 'ob_req_2.json'), {
      version: 1, id: 'ob_req_2', requestId: 'req_2', state: 'active',
      meta: { capabilityScope: { v: 1, scopeHash: s2, route: 'write', requestId: 'req_2', bodyHash: 'b'.repeat(64) } },
    });
    expect((await barrier.release(releaseInput(lock, {
      scopeHash: s2, holdToken: 'hold_2', oldRequestId: 'req_2', evidence: {},
    }))).released).toBe(true);

    // settled_committed：必须匹配 committed settle audit
    await installHold(barrier, lock, {
      scopeHash: s3, holdToken: 'hold_3', oldRequestId: 'req_3', outcome: 'committed', phase: 'reintent-authority-committed',
    });
    const audit3 = await writeSettleAudit(dataDir, {
      scopeHash: s3, oldRequestId: 'req_3', holdToken: 'hold_3', outcome: 'committed', auditDigest: hex('a3'), at: now,
    });
    await expect(barrier.release(releaseInput(lock, {
      scopeHash: s3, holdToken: 'hold_3', oldRequestId: 'req_3', releaseReason: 'settled_committed',
      evidence: { auditDigest: hex('wrong') },
    }))).rejects.toMatchObject({ code: 'hold_release_not_authorized' });
    expect((await barrier.release(releaseInput(lock, {
      scopeHash: s3, holdToken: 'hold_3', oldRequestId: 'req_3', releaseReason: 'settled_committed',
      evidence: { auditDigest: audit3 },
    }))).released).toBe(true);

    // terminal：需要 durable summary digest + conflict marker
    const reintentKey4 = hex('reintent4');
    await installHold(barrier, lock, {
      scopeHash: s4, holdToken: 'hold_4', oldRequestId: 'req_4', outcome: 'not_committed',
      phase: 'reconciling', reintentKey: reintentKey4, oldLineageRootId: 'ob_term4',
    });
    const summary4 = {
      version: 1, kind: 'reintent_terminal_summary', reintentKey: reintentKey4,
      oldLineageRootId: 'ob_term4', oldLeafId: 'ob_term4', oldLeafStateBefore: 'active',
      newId: 'ob_r_term4', status: 'conflict_terminal', reason: 'reconcile_conflict',
      terminalAt: now, protectionUntil: now + 30 * 24 * 60 * 60 * 1000,
      hashes: { oldSnapshotHash: hex('old4'), newBodyHash: hex('body4'), definitionDigest: hex('def4') },
    };
    await mkdir(join(dataDir, 'outbox', 'reintent-terminal'), { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(dataDir, 'outbox', 'reintent-terminal', `${reintentKey4}.json`), summary4);
    const terminalDigest4 = sha256Hex(canonicalJson(summary4));
    await expect(barrier.release(releaseInput(lock, {
      scopeHash: s4, holdToken: 'hold_4', oldRequestId: 'req_4', releaseReason: 'terminal',
      evidence: { terminalDigest: terminalDigest4 },
    }))).rejects.toMatchObject({ code: 'hold_release_not_authorized' });
    await mkdir(join(dataDir, 'reconcile', 'conflicts'), { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(dataDir, 'reconcile', 'conflicts', 'cf_term4.json'), {
      version: 1, conflictId: 'cf_term4', keyHash: s4, sideIds: ['ob_term4'],
      state: 'conflict_terminal', reason: 'reconcile_conflict', jobId: null, createdAt: now, updatedAt: now,
    });
    expect((await barrier.release(releaseInput(lock, {
      scopeHash: s4, holdToken: 'hold_4', oldRequestId: 'req_4', releaseReason: 'terminal',
      evidence: { terminalDigest: terminalDigest4 },
    }))).released).toBe(true);

    // s2_supersedes：需要 durable raw intent/op record 或 done 证据
    const reintentKey5 = hex('reintent5');
    await installHold(barrier, lock, {
      scopeHash: s5, holdToken: 'hold_5', oldRequestId: 'req_5', outcome: 'not_committed',
      phase: 'reintent-ab-committed', reintentKey: reintentKey5, oldLineageRootId: 'ob5',
    });
    await barrier.updateHoldPhase({
      scopeHash: s5, holdToken: 'hold_5', attempt: 1, reintentOpId: 'op5', now,
    });
    await expect(barrier.release(releaseInput(lock, {
      scopeHash: s5, holdToken: 'hold_5', oldRequestId: 'req_5', releaseReason: 's2_supersedes',
      evidence: { reintentOpId: 'op5' },
    }))).rejects.toMatchObject({ code: 'hold_release_not_authorized' });
    await mkdir(join(dataDir, 'outbox', 'reintent'), { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(dataDir, 'outbox', 'reintent', `${sha256Hex('ob5')}.json`), {
      version: 1, kind: 'reintent', oldLineageRootId: 'ob5', reintentKey: reintentKey5,
      status: 'ab-committed', createdAt: now, updatedAt: now, attempts: 0, reason: 'state_unknown',
      old: { lineageRootId: 'ob5', leafId: 'ob5', requestId: 'req_5', leafStateBefore: 'active', memberIds: ['ob5'] },
      new: { id: 'ob_r_5', requestId: 'req_r5', endpoint: '/write', method: 'POST', body: {}, bodyHash: hex('b5'), createdAt: now, expiresAt: now + 1000, meta: {} },
      supersedes: { oldLineageRootId: 'ob5', oldLeafId: 'ob5', oldRequestId: 'req_5' },
      ab: { opId: 'op5', scopeHash: s5, requestHash: hex('r5') },
      settlementHold: {
        holdToken: 'hold_5', scopeHash: s5, oldRequestId: 'req_5', evidenceHash: EVIDENCE,
        outcome: 'not_committed', phase: 'reintent-ab-committed', reintentKey: reintentKey5,
        oldLineageRootId: 'ob5', oldRoot: 'ob5', attempt: 1, updatedAt: now,
        boundWorker: { ownerToken: lock.ownerToken, epoch: lock.epoch, sessionId: lock.sessionId, pid: lock.pid, startTime: lock.processStartTime, workerTokenHash: lock.workerTokenHash },
      },
    });
    await expect(barrier.release(releaseInput(lock, {
      scopeHash: s5, holdToken: 'hold_5', oldRequestId: 'req_5', releaseReason: 's2_supersedes',
      evidence: { reintentOpId: 'op-other' },
    }))).rejects.toMatchObject({ code: 'hold_release_not_authorized' });
    expect((await barrier.release(releaseInput(lock, {
      scopeHash: s5, holdToken: 'hold_5', oldRequestId: 'req_5', releaseReason: 's2_supersedes',
      evidence: { reintentOpId: 'op5' },
    }))).released).toBe(true);
    // P1-1：terminal/s2 release audit 具备独立 durable evidence 后可继续 compact + rollup（不再永久 false）
    expect(await barrier.compactReleasedAudits({ force: true, now })).toBe(true);
    expect(await barrier.compactReleasedAudits({ rollup: true, now: now + 2000 })).toBe(true);
  });

  it('P1：rebuild 不复活已 release intent barrier；streamRepairScan 分页 <=100 items/<=64KiB 且末页带 scanProof', async () => {
    const { dataDir } = await tempHome();
    const scopeHash = hex('released_scope');
    const reintentKey = hex('released_key');
    const holdToken = 'hold_released';
    await mkdir(join(dataDir, 'outbox', 'reintent'), { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(dataDir, 'outbox', 'reintent', `${sha256Hex('ob_released')}.json`), {
      version: 1, kind: 'reintent', oldLineageRootId: 'ob_released', reintentKey,
      status: 'ab-committed', createdAt: 1, updatedAt: 1, attempts: 0, reason: 'state_unknown',
      old: { lineageRootId: 'ob_released', leafId: 'ob_released', requestId: 'req_rel', leafStateBefore: 'active', memberIds: ['ob_released'] },
      new: { id: 'ob_r_rel', requestId: 'req_r_rel', endpoint: '/write', method: 'POST', body: {}, bodyHash: hex('b_rel'), createdAt: 1, expiresAt: 1000, meta: {} },
      supersedes: { oldLineageRootId: 'ob_released', oldLeafId: 'ob_released', oldRequestId: 'req_rel' },
      settlementHold: {
        holdToken, scopeHash, oldRequestId: 'req_rel', evidenceHash: EVIDENCE,
        outcome: 'not_committed', phase: 'reintent-ab-committed', reintentKey,
        oldLineageRootId: 'ob_released', oldRoot: 'ob_released', attempt: 1, updatedAt: 1,
        boundWorker: { ownerToken: 'owner_1', epoch: 1, sessionId: 'ses_1', pid: process.pid, startTime: 1, workerTokenHash: 'a'.repeat(64) },
      },
    });
    const paths = barrierPaths(dataDir);
    await mkdir(paths.releasedActiveDir, { recursive: true, mode: 0o700 });
    const releaseIdHash = barrierReleaseIdHash({
      barrierDbId: `bdi_${'a'.repeat(64)}`, scopeHash, oldRequestId: 'req_rel', holdToken, attempt: 1,
    });
    await writeJsonDurable(join(paths.releasedActiveDir, `${releaseIdHash}.json`), {
      version: 1, kind: 'barrier_release', releaseIdHash, barrierDbId: `bdi_${'a'.repeat(64)}`,
      scopeHash, oldRequestId: 'req_rel', holdToken, attempt: 1, outcome: 'not_committed',
      phase: 'reintent-ab-committed', evidenceHash: EVIDENCE, releaseReason: 's2_supersedes',
      releaseEvidenceHash: hex('re'), releasedAt: Date.now(), barrierGeneration: 1,
    });
    // 130 个小 dead outbox 文件 + 3 个近 64KiB spill 文件，验证分页上限。
    for (let i = 0; i < 130; i += 1) {
      await writeJsonDurable(join(dataDir, 'outbox', 'dead', `ob_dead_${i}.json`), {
        version: 1, id: `ob_dead_${i}`, state: 'dead',
      });
    }
    const spillDir = join(dataDir, 'reconcile', 'proof-compacted', 'spill');
    await mkdir(spillDir, { recursive: true, mode: 0o700 });
    for (let seg = 1; seg <= 3; seg += 1) {
      const entries = Array.from({ length: 120 }, (_, i) => ({
        nonceDigest: hex(`sp-${seg}-${i}`), attempt: 1, outcome: 'not_committed',
        evidenceHash: 'd'.repeat(64), auditDigest: hex(`sp-audit-${seg}-${i}`),
        consumedAt: 1000 + i, scopeHash: hex(`sp-scope-${i % 2}`), holdToken: `hold_sp_${i % 2}`,
      }));
      const sealed = sealSpillRecord({
        version: 1, kind: 'proof_digest_spill', segmentSeq: seg,
        barrierDbId: `bdi_${'a'.repeat(64)}`, entries, foldedWatermark: null,
      });
      await writeJsonDurable(join(spillDir, `${String(seg).padStart(8, '0')}.json`), sealed);
    }
    const pages = [];
    let scanProofSeen = null;
    for await (const page of streamRepairScan(dataDir, { now: Date.now(), pageSize: 200 })) {
      pages.push(page);
      if (page.scanProof) scanProofSeen = page.scanProof;
    }
    expect(pages.length).toBeGreaterThanOrEqual(4);
    for (const page of pages) {
      expect(page.items.length).toBeLessThanOrEqual(100);
      expect(Buffer.byteLength(JSON.stringify(page.items), 'utf8')).toBeLessThanOrEqual(64 * 1024);
    }
    expect(scanProofSeen).toBeTruthy();
    expect(pages.some((p) => p.items.some((item) => item.kind === 'intent_bound'))).toBe(false);

    // corrupt DB + marker → rebuild 不复活 released barrier
    await writeJsonDurable(paths.markerPath, {
      version: 1, kind: 'barrier_initialized', barrierDbId: `bdi_${'a'.repeat(64)}`, createdAt: 1,
    });
    await writeFile(paths.dbPath, 'corrupt-released-rebuild');
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
    cleanups.push(() => barrier.close());
    expect(barrier.isHealthy()).toBe(false);
    const scan = await collectRepairScan(dataDir, { now: Date.now(), pageSize: 100 });
    const rebuilt = await barrier.rebuildBarrier({
      v: 1, scanId: scan.scanId, pageIndex: scan.pages.length - 1, pageCount: scan.pages.length,
      prevPageDigest: scan.pages[scan.pages.length - 1].prevPageDigest,
      items: scan.items, scanProof: scan.scanProof, now: Date.now(),
    });
    expect(rebuilt.result?.rebuilt ?? rebuilt.rebuilt).toBe(true);
    expect(barrier.isHealthy()).toBe(true);
    expect(await barrier.findActiveHold({ scopeHash, oldRequestId: 'req_rel' })).toBeNull();
  });

  it('P0-2：barrier commitMutation 在 COMMIT 前执行 fence verifier；失败回滚且不泄漏 generation/内存状态', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    cleanups.push(() => barrier.close());
    const lock = fakeLock();
    await installHold(barrier, lock, { scopeHash: SCOPE, holdToken: 'hold_f', outcome: 'not_committed' });
    const beforeGen = barrier.barrierGeneration;
    let entered = false;
    let openGate;
    const gate = new Promise((resolvePromise) => { openGate = resolvePromise; });
    const pending = withBarrierFence(async () => {
      entered = true;
      await gate;
      throw Object.assign(new Error('maintenance_fence_failed'), { code: 'maintenance_fence_failed' });
    }, () => barrier.updateHoldPhase({
      scopeHash: SCOPE, holdToken: 'hold_f', attempt: 1, phase: 'changed-by-stale-worker', now,
    }));
    while (!entered) await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
    openGate();
    await expect(pending).rejects.toMatchObject({ code: 'maintenance_fence_failed' });
    const row = await barrier.getHoldByToken({ scopeHash: SCOPE, holdToken: 'hold_f', attempt: 1 });
    expect(row.phase).toBe('reintent-prepare');
    expect(barrier.barrierGeneration).toBe(beforeGen);
  });

  it('P1：abortCleanup 重复调用返回 recoveryManifest（响应丢失可恢复）；finalize 响应/abort 均不可用保留 canonical chunk', async () => {
    const { home, dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    cleanups.push(() => barrier.close());
    // 构造可 cleanup 的旧 history proof 文件 + release audit
    const proofKey = Buffer.alloc(32, 9);
    const scopeHash = hex('cleanup_scope');
    const holdToken = 'hold_cleanup_r2';
    const nonce = 'a'.repeat(32);
    const base = {
      v: 1, kind: 'proof_consumption', scopeHash, oldScopeHash: scopeHash, oldRequestId: 'req_cleanup_r2',
      holdToken, attempt: 1, nonce, nonceDigest: sha256Hex(nonce), outcome: 'not_committed',
      evidenceHash: EVIDENCE, proofMac: 'c'.repeat(64), issuedAt: now - 40 * 24 * 60 * 60 * 1000,
      expiresAt: now - 40 * 24 * 60 * 60 * 1000 + 1000,
      location: { area: 'active', itemId: 'ob_cleanup_r2' }, itemId: 'ob_cleanup_r2',
      consumedAt: now - 40 * 24 * 60 * 60 * 1000,
    };
    const record = { ...base, auditDigest: sha256Hex(canonicalJson(base)) };
    const fileName = `${sha256Hex(canonicalJson({ v: 1, scopeHash, holdToken, attempt: 1, nonce }))}.json`;
    const historyDir = join(dataDir, 'reconcile', 'proof-consumption', 'history');
    await mkdir(historyDir, { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(historyDir, fileName), record);
    const releasedAt = now - 40 * 24 * 60 * 60 * 1000;
    const releaseIdHash = barrierReleaseIdHash({
      barrierDbId: barrier.barrierDbId, scopeHash, oldRequestId: 'req_cleanup_r2', holdToken, attempt: 1,
    });
    const auditPath = join(barrierPaths(dataDir).releasedHistoryDir, `${releaseIdHash}.json`);
    await mkdir(barrierPaths(dataDir).releasedHistoryDir, { recursive: true, mode: 0o700 });
    await writeJsonDurable(auditPath, {
      version: 1, kind: 'barrier_release', releaseIdHash, barrierDbId: barrier.barrierDbId,
      scopeHash, oldRequestId: 'req_cleanup_r2', holdToken, attempt: 1, outcome: 'not_committed',
      phase: 'reintent-prepare', evidenceHash: EVIDENCE, releaseReason: 'restore_active_retry',
      releaseEvidenceHash: sha256Hex(canonicalJson({})), releasedAt, barrierGeneration: 1,
    });
    const planned = await barrier.planProofCleanup({ proofKey, now });
    expect(planned.plan).not.toBeNull();
    const plan = planned.plan;
    const firstAbort = await barrier.abortProofCleanup({ cleanupId: plan.cleanupId, reason: 'test_abort', proofKey, now });
    expect(firstAbort.state).toBe('aborted');
    expect(firstAbort.recoveryManifest?.files?.length).toBe(1);
    const secondAbort = await barrier.abortProofCleanup({ cleanupId: plan.cleanupId, reason: 'test_abort', proofKey, now: now + 1000 });
    expect(secondAbort).toMatchObject({ ok: true, state: 'aborted', alreadyAborted: true });
    expect(secondAbort.recoveryManifest?.files?.[0]).toMatchObject({ fileName, fileHash: sha256Hex(JSON.stringify(record)) });
    const { manifestMac: mac, ...body } = secondAbort.recoveryManifest;
    expect(createHmac('sha256', proofKey).update(canonicalJson(body), 'utf8').digest('hex')).toBe(mac);

    // finalize response loss：abort IPC 也不可用 -> 保留 createdChunks（不得删除可能已 COMMIT 的 canonical chunk）
    const coordinator = new ReconcileCoordinator({
      dataDir, home, now: () => now,
      proofKey,
      ipc: {
        request: async (method) => {
          if (method === 'proofConsumption.planCompaction') {
            return { ok: true, result: { plan: null } };
          }
          return { ok: true, result: {} };
        },
      },
    });
    // 用 review-fixes 同款 synthetic compaction 验证 abort 不可用时保留 chunk
    const compactScope = hex('compact_scope'); const compactHold = 'hold_compact_r2';
    const hostHash = sha256Hex(canonicalJson({ v: 1, scopeHash: compactScope, holdToken: compactHold }));
    const proofFileName = `${hex('proof_file_r2')}.json`;
    const proofRecord = {
      v: 1, kind: 'proof_consumption', scopeHash: compactScope, oldScopeHash: compactScope, oldRequestId: 'req_compact_r2',
      holdToken: compactHold, attempt: 1, nonce: 'b'.repeat(32), nonceDigest: sha256Hex('b'.repeat(32)),
      outcome: 'not_committed', evidenceHash: EVIDENCE, proofMac: 'e'.repeat(64), issuedAt: now - 1000,
      expiresAt: now, location: { area: 'active', itemId: 'ob_compact_r2' }, itemId: 'ob_compact_r2', consumedAt: now - 100,
    };
    proofRecord.auditDigest = sha256Hex(canonicalJson(proofRecord));
    const rawProof = JSON.stringify(proofRecord);
    await writeFile(join(historyDir, proofFileName), rawProof);
    const candidate = {
      keyHash: hex('cand_r2'), fileName: proofFileName,
      pathHash: sha256Hex(`proof-consumption/history/${proofFileName}`),
      fileHash: sha256Hex(rawProof), fileSize: Buffer.byteLength(rawProof), kind: 'proof_consumption',
    };
    const manifestHash = hex('manifest_r2');
    const leaseUntil = now + 60_000;
    const fields = {
      v: 1, cleanupId: 'cln_compact_r2', planKind: 'compaction', barrierDbId: barrier.barrierDbId,
      barrierGeneration: barrier.barrierGeneration, repairGeneration: barrier.repairGeneration, manifestHash, leaseUntil,
    };
    const manifestMac = createHmac('sha256', proofKey).update(canonicalJson(fields), 'utf8').digest('hex');
    const plan2 = {
      ...fields, manifest: { manifestHash, candidates: [candidate] },
      chunkTargets: [{ hostHash, chunkSeq: 1, scopeHash: compactScope, holdToken: compactHold, sourceKeyHashes: [candidate.keyHash] }],
      manifestMac,
    };
    await writeJsonDurable(join(dataDir, 'reconcile', 'capability-barriers.generation.json'), {
      version: 1, barrierDbId: barrier.barrierDbId, barrierGeneration: barrier.barrierGeneration,
      repairGeneration: barrier.repairGeneration, updatedAt: now,
    });
    // 使用独立 coordinator 配置（planCompaction 返回 plan2；finalize/abort 均失败）
    const coordinator2 = new ReconcileCoordinator({
      dataDir, home, now: () => now, proofKey,
      ipc: {
        request: async (method) => {
          if (method === 'proofConsumption.planCompaction') return { ok: true, result: { plan: plan2 } };
          if (method === 'proofConsumption.finalizeCompaction') return { ok: false, error: { code: 'ipc_timeout', retryable: true } };
          if (method === 'proofConsumption.abortCleanup') return { ok: false, error: { code: 'ipc_unavailable', retryable: true } };
          return { ok: true, result: {} };
        },
      },
    });
    const { session: runSession } = await (async () => {
      const s = {
        ownerToken: 'maint_comp_r2', epoch: 1, sessionId: 'ses_comp_r2', pid: process.pid,
        processStartTime: Math.floor(Date.now() - process.uptime() * 1000), workerTokenHash: sha256Hex('worker-token'),
      };
      await writeJsonDurable(maintenancePaths(dataDir).lockPath, {
        version: 1, ...s, workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
        commandHash: '1'.repeat(64), argsFingerprint: '2'.repeat(64), homeHash: '3'.repeat(64), dataDirHash: '4'.repeat(64),
        acquiredAt: now, heartbeatAt: now, leaseUntil: now + 600_000, fenced: false,
      });
      return { session: { ...s, fenced: false, lost: false, expired: false } };
    })();
    await expect(coordinator2.runProofCompaction(runSession)).rejects.toMatchObject({ code: 'ipc_timeout' });
    const chunkPath = join(dataDir, 'reconcile', 'proof-compacted', `${hostHash}-00000001.json`);
    expect(JSON.parse(await readFile(chunkPath, 'utf8'))).toMatchObject({ kind: 'proof_compacted', tier: 'history' });
    void coordinator;
  });
});
