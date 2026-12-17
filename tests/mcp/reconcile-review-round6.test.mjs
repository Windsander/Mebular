import { describe, it, expect, afterEach } from '@jest/globals';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  sealFoldedBucket,
  sealFoldedLedger,
  foldBucketRootHash,
  foldBucketId,
  foldLedgerRootHash,
  foldLedgerBucketMerkleRoot,
  sealReleasedCompactedChunk,
  releasedAuditEntryOf,
  sealCleanupManifest,
  sealCleanupSnapshot,
} from '../../packages/mcp/src/reconcile-proof-protocol.mjs';
import { ReconcileSupervisor } from '../../packages/mcp/src/reconcile-supervisor.mjs';
import { ReconcileCoordinator, loadOutboxModules } from '../../packages/mcp/src/reconcile-coordinator.mjs';
import { ReconcileJobStore, jobPath } from '../../packages/mcp/src/reconcile-jobs.mjs';
import {
  ensureCapabilityToken,
  tokenIdForToken,
  capabilityTokenPath,
  readCapabilityTokenHistory,
  capabilityTokenHistoryPath,
} from '../../packages/mcp/src/memory-runtime-token.mjs';
import {
  acquireSafeLock,
  canonicalJson,
  sha256Hex,
  writeJsonDurable,
} from '../../packages/mcp/src/reconcile-safe-lock.mjs';
import { maintenancePaths } from '../../packages/mcp/src/reconcile-maintenance.mjs';

const cleanups = [];
async function tempHome() {
  const home = await mkdtemp(join(tmpdir(), 'c21-round6-'));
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
function hex(label) { return sha256Hex(`round6-${label}`); }
const EVIDENCE = 'd'.repeat(64);

function fakeLock(overrides = {}) {
  const now = Date.now();
  return {
    version: 1, ownerToken: 'maint_owner_6', epoch: 1, sessionId: 'ses_worker_6',
    pid: process.pid, processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
    workerTokenHash: sha256Hex('worker-token-6'), workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
    commandHash: '1'.repeat(64), argsFingerprint: '2'.repeat(64), homeHash: '3'.repeat(64), dataDirHash: '4'.repeat(64),
    acquiredAt: now, heartbeatAt: now, leaseUntil: now + 600_000, fenced: false, ...overrides,
  };
}

async function writeSettleAudit(dataDir, { scopeHash, oldRequestId, holdToken, attempt = 1, outcome, auditDigest, at = Date.now() }) {
  const digest = auditDigest ?? hex(`audit-${scopeHash}-${holdToken}`);
  const itemId = `ob_${holdToken}`;
  const location = { area: 'active', itemId };
  const fileHash = sha256Hex(`active:${itemId}`);
  await mkdir(join(dataDir, 'reconcile', 'done'), { recursive: true, mode: 0o700 });
  await writeJsonDurable(join(dataDir, 'reconcile', 'done', `settled-${fileHash}.json`), {
    v: 1, kind: 'settle_audit', location, itemId,
    scopeHash, oldRequestId, holdToken, attempt, outcome, evidenceHash: EVIDENCE,
    proofNonce: 'nonce', proofAttempt: attempt, auditDigest: digest,
    outcomeKind: outcome === 'committed' ? 'committed' : 'restore_active', at,
  });
  return digest;
}

describe('C2.1 round6: legacy folded bucket, terminal status rebuild, token upgrade, durable scope binding, no-context fence, streaming memory, job cross-process lock', () => {
  it('P1(C5)：66339a6f legacy folded bucket（旧 root 公式 + nonceDigests）open/scan 不 corrupt，fold 迁移 segment/新 root', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const boot = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    const barrierDbId = boot.barrierDbId;
    await boot.close();
    const day = Math.floor(now / 86400000);
    const scopeHash = hex('legacy_fold_scope');
    const holdToken = 'hold_legacy_fold';
    const bucketId = foldBucketId(scopeHash, holdToken);
    const oldNonce = 'legacy-nonce-0001';
    const oldDigest = sha256Hex(oldNonce);
    const legacyBucket = {
      version: 1, kind: 'proof_folded_bucket', bucketId, epochSeq: day, foldSeq: 1,
      lastFoldId: hex('legacy_fold_id'), rootHash: '',
      previousBucketDigest: '0'.repeat(64), previousRoot: '0'.repeat(64),
      watermark: 1000, entryCount: 1, foldedNonceCount: 1, oldestAttempt: 1, newestAttempt: 1,
      prunedThroughEpochSeq: 0, prunedThroughEpochDigest: '0'.repeat(64),
      epochs: [{ epochSeq: day, epochRoot: hex('legacy_epoch_root'), eventCount: 1 }],
      frontier: [hex('legacy_frontier')],
      nonceDigests: [oldDigest],
      updatedAt: now,
    };
    legacyBucket.rootHash = foldBucketRootHash(legacyBucket);
    const sealedBucket = sealFoldedBucket(legacyBucket);
    const ledger = {
      version: 1, kind: 'proof_folded_ledger', barrierDbId,
      ledgerSeq: 2, foldSeq: 1, refreshSeq: 0, epochSeq: day,
      previousLedgerDigest: '0'.repeat(64), previousRoot: '0'.repeat(64),
      bucketRootsMerkleRoot: foldLedgerBucketMerkleRoot([sealedBucket]),
      prunedThroughFoldSeq: 0, prunedFoldChainDigest: '0'.repeat(64),
      watermark: 1000, entryCount: 1, foldedNonceCount: 1,
      foldCommitRing: [], lastFoldCommit: null, lastRefreshCommit: null, updatedAt: now,
    };
    ledger.rootHash = foldLedgerRootHash(ledger);
    const sealedLedger = sealFoldedLedger(ledger);
    const foldedDir = join(dataDir, 'reconcile', 'proof-compacted', 'folded');
    await mkdir(join(foldedDir, 'buckets'), { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(foldedDir, 'buckets', `bucket-${String(bucketId).padStart(3, '0')}.json`), sealedBucket);
    await writeJsonDurable(join(foldedDir, 'ledger.json'), sealedLedger);

    // 默认 strict barrier 只读 open/scan 必须接受合法 legacy root，不判 corrupt
    const strict = await openCapabilityBarrier({ dataDir, now: () => now });
    try {
      expect(strict.isHealthy()).toBe(true);
      await expect(scanAllProofNonceBindings(dataDir)).resolves.toBeTruthy();
      const newNonce = 'new-nonce-0002';
      const newEntry = {
        nonceDigest: sha256Hex(newNonce), attempt: 1, outcome: 'not_committed',
        evidenceHash: EVIDENCE, auditDigest: hex('legacy_new_audit'),
        consumedAt: now, scopeHash, holdToken,
      };
      await withBarrierFence(async () => {}, () => strict.appendSpillEntries([newEntry], { now }));
      const folded = await withBarrierFence(async () => {}, () => strict.foldProofSpill({ mode: 'fold', now }));
      expect(folded.folded).toBe(1);
      const migrated = JSON.parse(await readFile(join(foldedDir, 'buckets', `bucket-${String(bucketId).padStart(3, '0')}.json`), 'utf8'));
      expect(migrated.nonceDigests).toBeUndefined();
      expect(migrated.nonceSegmentCount).toBe(1);
      expect(migrated.nonceDigestsDigest).toMatch(/^[0-9a-f]{64}$/);
      const segments = (await readdir(join(foldedDir, 'nonces'))).filter((n) => /^bucket-\d{3}-\d{8}-\d{4}\.json$/.test(n));
      expect(segments).toHaveLength(1);
      const seg = JSON.parse(await readFile(join(foldedDir, 'nonces', segments[0]), 'utf8'));
      expect(seg.nonces).toEqual(expect.arrayContaining([oldDigest, sha256Hex(newNonce)]));
      await expect(scanAllProofNonceBindings(dataDir)).resolves.toBeTruthy();
    } finally {
      await strict.close();
    }
  });

  it('P1(C4)：intent status=conflict_terminal/rolled_back 且无 release audit/summary/marker -> rebuild 保留 active barrier', async () => {
    const { dataDir } = await tempHome();
    const paths = barrierPaths(dataDir);
    await writeJsonDurable(paths.markerPath, {
      version: 1, kind: 'barrier_initialized', barrierDbId: `bdi_${'a'.repeat(64)}`, createdAt: 1,
    });
    await writeFile(paths.dbPath, 'corrupt-terminal-status-db');
    await mkdir(join(dataDir, 'outbox', 'reintent'), { recursive: true, mode: 0o700 });
    const variants = [
      { status: 'conflict_terminal', scopeHash: hex('ct_scope'), holdToken: 'hold_ct_6', req: 'req_ct_6' },
      { status: 'rolled_back', scopeHash: hex('rb_scope'), holdToken: 'hold_rb_6', req: 'req_rb_6' },
    ];
    for (const v of variants) {
      const oldLineageRootId = `ob_${v.holdToken}`;
      const reintentKey = hex(v.status);
      await writeJsonDurable(join(dataDir, 'outbox', 'reintent', `${sha256Hex(oldLineageRootId)}.json`), {
        version: 1, kind: 'reintent', oldLineageRootId, reintentKey, status: v.status,
        createdAt: 1, updatedAt: 2, attempts: 0, reason: 'state_unknown',
        old: {
          lineageRootId: oldLineageRootId, leafId: oldLineageRootId, requestId: v.req,
          leafStateBefore: 'active', memberIds: [oldLineageRootId],
          capabilityScope: { v: 1, scopeHash: v.scopeHash, route: 'write', requestId: v.req, bodyHash: hex('ct_body') },
          oldScopeHash: v.scopeHash, oldRequestId: v.req, oldSnapshot: null,
        },
        new: { id: `ob_${v.holdToken}_new`, requestId: `req_${v.holdToken}_new`, endpoint: '/write', method: 'POST', body: {}, bodyHash: hex('ct_new_body'), createdAt: 1, expiresAt: 1000, meta: {} },
        supersedes: { oldLineageRootId, oldLeafId: oldLineageRootId, oldRequestId: v.req },
        settlementHold: {
          holdToken: v.holdToken, scopeHash: v.scopeHash, oldRequestId: v.req, evidenceHash: EVIDENCE,
          outcome: 'not_committed', phase: 'reintent-prepare', reintentKey,
          oldLineageRootId, oldRoot: oldLineageRootId, attempt: 1, updatedAt: 2,
          boundWorker: { ownerToken: 'owner_ct', epoch: 1, sessionId: 'ses_ct', pid: process.pid, startTime: 1, workerTokenHash: 'a'.repeat(64) },
        },
      });
    }
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
    cleanups.push(() => barrier.close());
    expect(barrier.isHealthy()).toBe(false);
    const scan = await collectRepairScan(dataDir, { now: Date.now(), pageSize: 100 });
    expect(scan.items.filter((it) => it.kind === 'intent_bound').map((it) => it.holdToken).sort())
      .toEqual(['hold_ct_6', 'hold_rb_6']);
    const rebuilt = await barrier.rebuildBarrier({
      v: 1, scanId: scan.scanId, pageIndex: scan.pages.length - 1, pageCount: scan.pages.length,
      prevPageDigest: scan.pages[scan.pages.length - 1].prevPageDigest,
      items: scan.items, scanProof: scan.scanProof, now: Date.now(),
    });
    expect(rebuilt.result?.rebuilt ?? rebuilt.rebuilt).toBe(true);
    expect(barrier.isHealthy()).toBe(true);
    for (const v of variants) {
      const hold = await barrier.findActiveHold({ scopeHash: v.scopeHash, oldRequestId: v.req });
      expect(hold?.holdToken).toBe(v.holdToken);
    }
  });

  function makeSupervisorHarness({ home, dataDir, tokenId, storage }) {
    const barrier = { current: null };
    return (async () => {
      barrier.current = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
      cleanups.push(() => barrier.current.close());
      const workerToken = 'k'.repeat(64);
      const lock = fakeLock({
        ownerToken: 'maint_legacy_6', epoch: 1, sessionId: 'ses_legacy_6', pid: process.pid,
        workerTokenHash: sha256Hex(workerToken), leaseUntil: Date.now() + 600_000,
      });
      await writeJsonDurable(maintenancePaths(dataDir).lockPath, lock);
      const supervisor = new ReconcileSupervisor({
        home, dataDir, now: () => Date.now(), getApp: () => ({ storage }),
        capability: { barrier: () => barrier.current, tokenId: () => tokenId },
        sidecarSupervisor: null, provider: { readProcess: () => null },
      });
      const child = { exitCode: null, connected: false, send() {}, kill() {} };
      supervisor.child = child;
      supervisor.childPid = process.pid;
      supervisor.workerToken = workerToken;
      cleanups.push(async () => { supervisor.child = null; supervisor.workerToken = null; });
      const fencePayload = {
        ownerToken: lock.ownerToken, epoch: lock.epoch, workerPid: lock.pid,
        workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
        workerTokenHash: lock.workerTokenHash, fence: { ownerToken: lock.ownerToken, epoch: lock.epoch },
      };
      return { barrier: barrier.current, supervisor, child, workerToken, fencePayload };
    })();
  }

  it('P1(B2)：首次升级 pre-existing token file 无 history -> 轮换前记录旧 tokenId；旧 committed 请求命中旧 scope，无 evidence 多候选 fail-closed', async () => {
    const { home, dataDir } = await tempHome();
    const now = Date.now();
    const oldToken = 'L'.repeat(48);
    const oldTokenId = tokenIdForToken(oldToken);
    await mkdir(join(home, 'memory-runtime'), { recursive: true, mode: 0o700 });
    await writeFile(capabilityTokenPath(home), JSON.stringify({
      version: 1, token: oldToken, issuedAt: now - 10_000, expiresAt: now + 10_000, mcpPid: process.pid,
    }), { mode: 0o600 });
    await expect(stat(capabilityTokenHistoryPath(home))).rejects.toMatchObject({ code: 'ENOENT' });
    const rotated = await ensureCapabilityToken({ home, env: {}, now });
    expect(rotated.token).not.toBe(oldToken);
    const history = await readCapabilityTokenHistory({ home });
    expect(history.present).toBe(true);
    expect(history.entries.map((e) => e.tokenId)).toEqual(expect.arrayContaining([oldTokenId, rotated.tokenId]));

    const requestId = 'legacy_upgrade_key';
    const body = { actor: { agentId: 'opencode' }, items: [{ clientItemId: 'up-c1', kind: 'fact' }] };
    const bodyHash = sha256Hex(canonicalJson(body));
    const oldScope = sha256Hex(canonicalJson({
      v: 1, scope: 'capability-idempotency', tokenId: oldTokenId, route: 'write', key: requestId,
    }));
    const storage = {
      nodes: [{ id: 'node_upgrade_marker', metadata: { idempotency: { scopeHash: oldScope, requestHash: bodyHash } } }],
      events: [], listNodes: async () => storage.nodes, listEvents: async () => storage.events,
      getCoordinator: () => ({ withWriteLock: async (fn) => fn() }),
    };
    const h = await makeSupervisorHarness({ home, dataDir, tokenId: rotated.tokenId, storage });
    const resolved = await h.supervisor.handleRequest('capability.resolveLegacyScope', {
      ...h.fencePayload, v: 1, mode: 'legacy', route: 'write', requestId, expectedRequestHash: bodyHash,
    }, h.child, h.workerToken);
    expect(resolved.scopeHash).toBe(oldScope);
    expect(resolved.tokenId).toBe(oldTokenId);

    // 无 durable evidence：history 已含两个 tokenId，不得回退当前 token
    await expect(h.supervisor.handleRequest('capability.resolveLegacyScope', {
      ...h.fencePayload, v: 1, mode: 'legacy', route: 'write', requestId: 'legacy_uncommitted_key',
      expectedRequestHash: bodyHash,
    }, h.child, h.workerToken)).rejects.toMatchObject({ code: 'old_scope_unresolvable' });
  });

  it('P1(B2)：durable evidence 必须匹配 route/key 历史 token 候选；同 body 不同 key/route 负例 + 正例', async () => {
    const { home, dataDir } = await tempHome();
    const now = Date.now();
    const token0 = await ensureCapabilityToken({ home, env: {}, now: now - 2000 });
    const token1 = await ensureCapabilityToken({ home, env: {}, now: now - 1000 });
    const requestId = 'scope_bind_key';
    const body = { actor: { agentId: 'opencode' }, items: [{ clientItemId: 'sb-c1', kind: 'fact' }] };
    const bodyHash = sha256Hex(canonicalJson(body));
    const scopeFor = (tokenId, route, key) => sha256Hex(canonicalJson({
      v: 1, scope: 'capability-idempotency', tokenId, route, key,
    }));
    const scopeOtherKey = scopeFor(token0.tokenId, 'write', 'other_key');
    const scopeOtherRoute = scopeFor(token0.tokenId, 'update', requestId);
    const scopeValid = scopeFor(token0.tokenId, 'write', requestId);
    const storage = {
      nodes: [{ id: 'node_other_key', metadata: { idempotency: { scopeHash: scopeOtherKey, requestHash: bodyHash } } }],
      events: [], listNodes: async () => storage.nodes, listEvents: async () => storage.events,
      getCoordinator: () => ({ withWriteLock: async (fn) => fn() }),
    };
    const h = await makeSupervisorHarness({ home, dataDir, tokenId: token1.tokenId, storage });
    const payload = {
      ...h.fencePayload, v: 1, mode: 'legacy', route: 'write', requestId, expectedRequestHash: bodyHash,
    };
    // 同 canonical body 不同 idempotency key 的已提交 operation 不得误命中
    await expect(h.supervisor.handleRequest('capability.resolveLegacyScope', payload, h.child, h.workerToken))
      .rejects.toMatchObject({ code: 'old_scope_unresolvable' });
    // 同 canonical body 不同 route 的已提交 operation 不得误命中
    storage.nodes = [{ id: 'node_other_route', metadata: { idempotency: { scopeHash: scopeOtherRoute, requestHash: bodyHash } } }];
    await expect(h.supervisor.handleRequest('capability.resolveLegacyScope', payload, h.child, h.workerToken))
      .rejects.toMatchObject({ code: 'old_scope_unresolvable' });
    // 合法 route/key 历史 token 候选正例
    storage.nodes = [{ id: 'node_valid', metadata: { idempotency: { scopeHash: scopeValid, requestHash: bodyHash } } }];
    const resolved = await h.supervisor.handleRequest('capability.resolveLegacyScope', payload, h.child, h.workerToken);
    expect(resolved.scopeHash).toBe(scopeValid);
    expect(resolved.tokenId).toBe(token0.tokenId);
  });

  it('P1(A3/C1)：默认 barrier 拒绝缺失 context 破坏性调用；withBarrierFence 可用；旧 runtime 不回退 mirror/DB generation；mutation 与 migration guard 共享串行域', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const strict = await openCapabilityBarrier({ dataDir, now: () => now });
    cleanups.push(() => strict.close());
    await expect(strict.compactReleasedAudits({ force: true, now }))
      .rejects.toMatchObject({ code: 'maintenance_fence_failed' });
    await expect(strict.foldProofSpill({ now }))
      .rejects.toMatchObject({ code: 'maintenance_fence_failed' });
    await expect(withBarrierFence(async () => {}, () => strict.compactReleasedAudits({ force: true, now })))
      .resolves.toBe(false);

    const lock = fakeLock();
    await withBarrierFence(async () => {}, () => strict.installHold({
      scopeHash: hex('gen_scope'), oldRequestId: 'gen_req', holdToken: 'hold_gen', state: 'active',
      outcome: 'not_committed', evidenceIds: [], evidenceHashes: [], evidenceHash: EVIDENCE,
      phase: 'reintent-prepare', reintentKey: null, oldLineageRootId: null,
      ownerToken: lock.ownerToken, workerEpoch: lock.epoch, workerPid: lock.pid,
      workerStartTime: lock.processStartTime, workerTokenHash: lock.workerTokenHash,
      workerSession: lock.sessionId, attempt: 1, now, expiresAt: now + 300_000,
    }));
    // 旧 runtime：先打开看到 generation 1，随后新 worker 提交到 generation 2
    const stale = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    cleanups.push(() => stale.close());
    expect(stale.barrierGeneration).toBe(1);
    await withBarrierFence(async () => {}, () => strict.updateHoldPhase({
      scopeHash: hex('gen_scope'), holdToken: 'hold_gen', attempt: 1, phase: 'reintent-old-retired', now: now + 1,
    }));
    const genNew = strict.barrierGeneration;
    expect(genNew).toBe(2);
    // 旧 runtime 的 syncGenerationMirror/writeGenerationMirror 不得覆盖新 mirror
    await stale.syncGenerationMirror();
    let mirror = JSON.parse(await readFile(barrierPaths(dataDir).generationPath, 'utf8'));
    expect(mirror.barrierGeneration).toBe(genNew);
    await stale.writeGenerationMirror(1, 0);
    mirror = JSON.parse(await readFile(barrierPaths(dataDir).generationPath, 'utf8'));
    expect(mirror.barrierGeneration).toBe(genNew);
    // 旧 runtime commit 基于 DB 当前 generation 递增，不回退
    await stale.updateHoldPhase({
      scopeHash: hex('gen_scope'), holdToken: 'hold_gen', attempt: 1, phase: 'reintent-ab-committed', now: now + 2,
    });
    expect(stale.barrierGeneration).toBe(genNew + 1);
    mirror = JSON.parse(await readFile(barrierPaths(dataDir).generationPath, 'utf8'));
    expect(mirror.barrierGeneration).toBe(genNew + 1);

    // migration guard 与 commitMutation 共享串行域：外部持有 guard 时 mutation 失败 closed
    const externalGuard = await acquireSafeLock(barrierPaths(dataDir).migrateGuardPath, {
      ownerToken: 'external_migration_guard', kind: 'barrier-migrate-guard', now: Date.now(),
      timeoutMs: 1000, pollMs: 10,
    });
    try {
      await expect(stale.updateHoldPhase({
        scopeHash: hex('gen_scope'), holdToken: 'hold_gen', attempt: 1, phase: 'should-not-commit', now: now + 3,
      })).rejects.toMatchObject({ code: 'maintenance_guard_busy' });
      const row = await stale.getHoldByToken({ scopeHash: hex('gen_scope'), holdToken: 'hold_gen', attempt: 1 });
      expect(row.phase).toBe('reintent-ab-committed');
    } finally {
      await externalGuard.release().catch(() => false);
    }
  });

  it('P2：job store 写操作共享跨进程 job lock 并保留 revision/fencingToken CAS（外部持锁拒绝 stale 覆盖）', async () => {
    const { dataDir } = await tempHome();
    let clock = 1000;
    const store = new ReconcileJobStore({ dataDir, now: () => clock });
    await store.init();
    const procStart = Math.floor(Date.now() - process.uptime() * 1000);
    const created = await store.createOrGetJob({ kind: 'ambiguous', scopeHash: hex('cp_job_scope'), lineageRootId: 'ob_cp', evidenceHash: hex('cp_ev') });
    const jobId = created.job.jobId;
    const lease = await store.leaseJob({
      jobId, owner: 'c1', ownerToken: 'owner_cp_1', pid: process.pid, processStartTime: procStart, now: clock, leaseMs: 1000,
    });
    expect(lease.ok).toBe(true);
    const lockPath = join(dataDir, 'reconcile', 'jobs', '.locks', `${jobId}.lock`);
    const hold = await acquireSafeLock(lockPath, {
      ownerToken: 'external_job_holder', kind: 'reconcile-job', now: Date.now(), timeoutMs: 1000, pollMs: 10,
    });
    try {
      const t0 = Date.now();
      await expect(store.renewJobLease({
        jobId, ownerToken: 'owner_cp_1', fencingToken: lease.fencingToken, now: clock + 1, leaseMs: 1000,
      })).rejects.toMatchObject({ code: 'reconcile_jobs_busy' });
      expect(Date.now() - t0).toBeGreaterThanOrEqual(1800);
      const raw = JSON.parse(await readFile(jobPath(dataDir, jobId), 'utf8'));
      expect(raw.revision).toBe((await store.readJob(jobId)).revision);
    } finally {
      await hold.release().catch(() => false);
    }
    const renewed = await store.renewJobLease({
      jobId, ownerToken: 'owner_cp_1', fencingToken: lease.fencingToken, now: clock + 2, leaseMs: 1000,
    });
    expect(renewed.ok).toBe(true);
  }, 20000);

  it('P2/A3：barrier_released_compacted split part 页预算 + 合法 64KiB chunk 重建；compact 写 chunk 后 fence 失配不删源可恢复', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const paths = barrierPaths(dataDir);
    const dbId = `bdi_${'a'.repeat(64)}`;
    await writeJsonDurable(paths.markerPath, { version: 1, kind: 'barrier_initialized', barrierDbId: dbId, createdAt: 1 });
    await writeFile(paths.dbPath, 'corrupt-released-split-db');
    await mkdir(join(paths.releasedCompactedDir), { recursive: true, mode: 0o700 });
    const entries = Array.from({ length: 64 }, (_, i) => releasedAuditEntryOf({
      releaseIdHash: sha256Hex(`release-split-${i}`),
      barrierDbId: dbId,
      scopeHash: sha256Hex(`split-scope-${i}`),
      oldRequestId: `req_${i}_${'x'.repeat(180)}`,
      holdToken: `hold_split_${i}`,
      attempt: 1,
      outcome: 'not_committed',
      phase: 'reintent-prepare',
      evidenceHash: EVIDENCE,
      releaseReason: 'restore_active_retry',
      releaseEvidenceHash: hex(`rel_ev_${i}`),
      releasedAt: now - 1000 + i,
      barrierGeneration: 1,
    }));
    const sealedChunk = sealReleasedCompactedChunk({
      version: 1, kind: 'barrier_released_compacted', chunkSeq: 1, chunkCount: entries.length, entries,
    });
    expect(sealedChunk.byteLength).toBeLessThanOrEqual(64 * 1024);
    expect(Buffer.byteLength(JSON.stringify(sealedChunk), 'utf8')).toBeGreaterThan(40 * 1024);
    await writeJsonDurable(join(paths.releasedCompactedDir, '00000001.json'), sealedChunk);
    const pages = [];
    let scanProof = null;
    for await (const page of streamRepairScan(dataDir, { now, pageSize: 100 })) {
      pages.push(page);
      if (page.scanProof) scanProof = page.scanProof;
    }
    expect(scanProof).toBeTruthy();
    expect(pages.some((p) => p.items.some((it) => it.kind === 'barrier_released_compacted' && it.partCount > 1))).toBe(true);
    for (const page of pages) {
      expect(page.items.length).toBeLessThanOrEqual(100);
      expect(Buffer.byteLength(JSON.stringify(page.items), 'utf8')).toBeLessThanOrEqual(64 * 1024);
    }
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    cleanups.push(() => barrier.close());
    const scan = await collectRepairScan(dataDir, { now, pageSize: 100 });
    const rebuilt = await barrier.rebuildBarrier({
      v: 1, scanId: scan.scanId, pageIndex: scan.pages.length - 1, pageCount: scan.pages.length,
      prevPageDigest: scan.pages[scan.pages.length - 1].prevPageDigest,
      items: scan.items, scanProof: scan.scanProof, now,
    });
    expect(rebuilt.result?.rebuilt ?? rebuilt.rebuilt).toBe(true);
    expect(barrier.isHealthy()).toBe(true);

    // 写 chunk 后 fence 失配：不删 history 源；正常重试清理重复并保留 chunk
    const { dataDir: dataDir2 } = await tempHome();
    const now2 = Date.now();
    const compBarrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir: dataDir2, now: () => now2 });
    cleanups.push(() => compBarrier.close());
    const scope2 = hex('compact_mid_scope');
    const holdToken2 = 'hold_compact_mid';
    const lock = fakeLock();
    await compBarrier.installHold({
      scopeHash: scope2, oldRequestId: 'compact_mid_req', holdToken: holdToken2, state: 'active',
      outcome: 'not_committed', evidenceIds: [], evidenceHashes: [], evidenceHash: EVIDENCE,
      phase: 'reintent-prepare', reintentKey: null, oldLineageRootId: null,
      ownerToken: lock.ownerToken, workerEpoch: lock.epoch, workerPid: lock.pid,
      workerStartTime: lock.processStartTime, workerTokenHash: lock.workerTokenHash,
      workerSession: lock.sessionId, attempt: 1, now: now2, expiresAt: now2 + 300_000,
    });
    const auditDigest = await writeSettleAudit(dataDir2, {
      scopeHash: scope2, oldRequestId: 'compact_mid_req', holdToken: holdToken2,
      outcome: 'not_committed', auditDigest: hex('compact_mid_audit'), at: now2,
    });
    expect((await compBarrier.release({
      scopeHash: scope2, oldRequestId: 'compact_mid_req', holdToken: holdToken2, attempt: 1,
      ownerToken: lock.ownerToken, workerEpoch: lock.epoch, workerPid: lock.pid,
      workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
      workerTokenHash: lock.workerTokenHash, releaseReason: 'restore_active_retry',
      evidence: { auditDigest }, lockRecord: lock, now: now2,
    })).released).toBe(true);
    const histDir = barrierPaths(dataDir2).releasedHistoryDir;
    const compDir = barrierPaths(dataDir2).releasedCompactedDir;
    const histBefore = (await readdir(histDir)).filter((n) => n.endsWith('.json'));
    expect(histBefore.length).toBe(1);
    let tripped = false;
    const midAssert = async () => {
      if (!tripped) {
        const chunks = await readdir(compDir).catch(() => []);
        if (chunks.some((n) => n.endsWith('.json'))) {
          tripped = true;
          throw Object.assign(new Error('maintenance_fence_failed'), { code: 'maintenance_fence_failed', retryable: true });
        }
      }
    };
    await expect(withBarrierFence(midAssert, () => compBarrier.compactReleasedAudits({ force: true, now: now2 })))
      .rejects.toMatchObject({ code: 'maintenance_fence_failed' });
    expect(tripped).toBe(true);
    expect((await readdir(histDir)).filter((n) => n.endsWith('.json'))).toEqual(histBefore);
    expect((await readdir(compDir)).filter((n) => n.endsWith('.json')).length).toBe(1);
    // 重试：清理重复 history，保留 canonical chunk
    expect(await compBarrier.compactReleasedAudits({ force: true, now: now2 + 1 })).toBe(false);
    expect((await readdir(histDir)).filter((n) => n.endsWith('.json'))).toHaveLength(0);
    expect((await readdir(compDir)).filter((n) => n.endsWith('.json')).length).toBe(1);
  }, 30000);

  it('P2/A2：release spill 迁移写 target 后失败 -> 统一 rollback 清理 spill target/journal/audit；重试成功', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    let failPrepare = true;
    const barrier = await openCapabilityBarrier({
      allowUnfenced: true, dataDir, now: () => now,
      fault: async (phase) => {
        if (phase === 'after-release-targets-written' && failPrepare) {
          throw Object.assign(new Error('injected_prepare_failure'), { code: 'injected_prepare_failure' });
        }
      },
    });
    cleanups.push(() => barrier.close());
    const lock = fakeLock();
    const scopeHash = hex('spill_rel_scope');
    const oldRequestId = 'spill_rel_req';
    const holdToken = 'hold_spill_rel';
    await barrier.installHold({
      scopeHash, oldRequestId, holdToken, state: 'active', outcome: 'not_committed',
      evidenceIds: [], evidenceHashes: [], evidenceHash: EVIDENCE, phase: 'reintent-prepare',
      reintentKey: null, oldLineageRootId: null,
      ownerToken: lock.ownerToken, workerEpoch: lock.epoch, workerPid: lock.pid,
      workerStartTime: lock.processStartTime, workerTokenHash: lock.workerTokenHash,
      workerSession: lock.sessionId, attempt: 1, now, expiresAt: now + 300_000,
    });
    // 填满 history 配额（>4MiB）迫使 release proof migration 走 spill target
    const historyDir = join(dataDir, 'reconcile', 'proof-consumption', 'history');
    await mkdir(historyDir, { recursive: true, mode: 0o700 });
    const longId = 'h'.repeat(32000);
    for (let i = 0; i < 70; i += 1) {
      const hScope = sha256Hex(`spill-hist-scope-${i}`);
      const hToken = `hold_hist_${i}`;
      const nonce = sha256Hex(`spill-hist-nonce-${i}`).slice(0, 32);
      const location = { area: 'active', itemId: `${longId}_${i}` };
      const base = {
        v: 1, kind: 'proof_consumption', scopeHash: hScope, oldScopeHash: hScope,
        oldRequestId: `req_hist_${i}`, holdToken: hToken, attempt: 1,
        nonce, nonceDigest: sha256Hex(nonce), outcome: 'not_committed',
        evidenceHash: EVIDENCE, proofMac: 'c'.repeat(64), issuedAt: now - 5000,
        expiresAt: now - 4000, location, itemId: location.itemId, consumedAt: now - 4500,
      };
      const record = { ...base, auditDigest: sha256Hex(canonicalJson(base)) };
      const keyHash = sha256Hex(canonicalJson({ v: 1, scopeHash: hScope, holdToken: hToken, attempt: 1, nonce }));
      await writeJsonDurable(join(historyDir, `${keyHash}.json`), record);
    }
    // active proof file 属于当前 hold
    const activeNonce = sha256Hex('spill-active-nonce').slice(0, 32);
    const activeLocation = { area: 'active', itemId: 'ob_spill_active' };
    const activeBase = {
      v: 1, kind: 'proof_consumption', scopeHash, oldScopeHash: scopeHash,
      oldRequestId, holdToken, attempt: 1, nonce: activeNonce, nonceDigest: sha256Hex(activeNonce),
      outcome: 'not_committed', evidenceHash: EVIDENCE, proofMac: 'd'.repeat(64),
      issuedAt: now - 1000, expiresAt: now + 1000, location: activeLocation,
      itemId: activeLocation.itemId, consumedAt: now,
    };
    const activeRecord = { ...activeBase, auditDigest: sha256Hex(canonicalJson(activeBase)) };
    const activeKey = sha256Hex(canonicalJson({ v: 1, scopeHash, holdToken, attempt: 1, nonce: activeNonce }));
    const activeDir = join(dataDir, 'reconcile', 'proof-consumption', 'active');
    await mkdir(activeDir, { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(activeDir, `${activeKey}.json`), activeRecord);
    // 让 hold 的 last_proof_nonce_digest 匹配 active proof（保持 active tier）
    barrier.db.prepare('UPDATE settlement_holds SET last_proof_nonce_digest = ? WHERE scope_hash = ? AND hold_token = ? AND attempt = ?')
      .run(sha256Hex(activeNonce), scopeHash, holdToken, 1);
    const auditDigest = await writeSettleAudit(dataDir, {
      scopeHash, oldRequestId, holdToken, outcome: 'not_committed', auditDigest: hex('spill_rel_audit'), at: now,
    });
    const payload = {
      scopeHash, oldRequestId, holdToken, attempt: 1,
      ownerToken: lock.ownerToken, workerEpoch: lock.epoch, workerPid: lock.pid,
      workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
      workerTokenHash: lock.workerTokenHash, releaseReason: 'restore_active_retry',
      evidence: { auditDigest }, lockRecord: lock, now,
    };
    await expect(barrier.release(payload)).rejects.toMatchObject({ code: 'injected_prepare_failure' });
    // rollback：active 源保留、无 spill target、journal 0、audit 清空
    await expect(stat(join(activeDir, `${activeKey}.json`))).resolves.toBeTruthy();
    const spillDir = barrierPaths(dataDir).proofSpillDir;
    expect((await readdir(spillDir).catch(() => [])).filter((n) => /^\d{8}\.json$/.test(n))).toHaveLength(0);
    expect(Number(barrier.db.prepare('SELECT COUNT(*) AS n FROM active_migration_journal').get()?.n ?? 0)).toBe(0);
    expect((await readdir(barrierPaths(dataDir).releasedActiveDir).catch(() => [])).filter((n) => n.endsWith('.json'))).toHaveLength(0);
    expect(barrier.isHealthy()).toBe(true);
    // 重试成功走 spill：active 源清理，spill target 落盘，journal 清零
    failPrepare = false;
    expect((await barrier.release({ ...payload, now: now + 10 })).released).toBe(true);
    await expect(stat(join(activeDir, `${activeKey}.json`))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await readdir(spillDir)).filter((n) => /^\d{8}\.json$/.test(n)).length).toBeGreaterThanOrEqual(1);
    expect(Number(barrier.db.prepare('SELECT COUNT(*) AS n FROM active_migration_journal').get()?.n ?? 0)).toBe(0);
    await expect(scanAllProofNonceBindings(dataDir)).resolves.toBeTruthy();
  }, 30000);

  it('P2/A2：release spill DB COMMIT 后 mirror 写失败走 committed 收口（保留 spill target、删源、清 journal、移 audit），不误 rollback', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    let sabotageArmed = true;
    const barrier = await openCapabilityBarrier({
      allowUnfenced: true, dataDir, now: () => now,
      fault: async (phase) => {
        if (phase !== 'after-release-targets-written' || !sabotageArmed) return;
        sabotageArmed = false;
        const gen = barrierPaths(dataDir).generationPath;
        await rm(gen, { force: true });
        await mkdir(gen, { recursive: true, mode: 0o700 });
        await writeFile(join(gen, 'blocker'), 'x');
      },
    });
    cleanups.push(() => barrier.close());
    const lock = fakeLock();
    const scopeHash = hex('committed_rel_scope');
    const oldRequestId = 'committed_rel_req';
    const holdToken = 'hold_committed_rel';
    await barrier.installHold({
      scopeHash, oldRequestId, holdToken, state: 'active', outcome: 'not_committed',
      evidenceIds: [], evidenceHashes: [], evidenceHash: EVIDENCE, phase: 'reintent-prepare',
      reintentKey: null, oldLineageRootId: null,
      ownerToken: lock.ownerToken, workerEpoch: lock.epoch, workerPid: lock.pid,
      workerStartTime: lock.processStartTime, workerTokenHash: lock.workerTokenHash,
      workerSession: lock.sessionId, attempt: 1, now, expiresAt: now + 300_000,
    });
    // 填满 history 配额（>4MiB）迫使 release proof migration 走 spill target
    const historyDir = join(dataDir, 'reconcile', 'proof-consumption', 'history');
    await mkdir(historyDir, { recursive: true, mode: 0o700 });
    const longId = 'h'.repeat(32000);
    for (let i = 0; i < 70; i += 1) {
      const hScope = sha256Hex(`committed-hist-scope-${i}`);
      const hToken = `hold_committed_hist_${i}`;
      const nonce = sha256Hex(`committed-hist-nonce-${i}`).slice(0, 32);
      const location = { area: 'active', itemId: `${longId}_${i}` };
      const base = {
        v: 1, kind: 'proof_consumption', scopeHash: hScope, oldScopeHash: hScope,
        oldRequestId: `req_committed_hist_${i}`, holdToken: hToken, attempt: 1,
        nonce, nonceDigest: sha256Hex(nonce), outcome: 'not_committed',
        evidenceHash: EVIDENCE, proofMac: 'c'.repeat(64), issuedAt: now - 5000,
        expiresAt: now - 4000, location, itemId: location.itemId, consumedAt: now - 4500,
      };
      const record = { ...base, auditDigest: sha256Hex(canonicalJson(base)) };
      const keyHash = sha256Hex(canonicalJson({ v: 1, scopeHash: hScope, holdToken: hToken, attempt: 1, nonce }));
      await writeJsonDurable(join(historyDir, `${keyHash}.json`), record);
    }
    const activeNonce = sha256Hex('committed-active-nonce').slice(0, 32);
    const activeLocation = { area: 'active', itemId: 'ob_committed_active' };
    const activeBase = {
      v: 1, kind: 'proof_consumption', scopeHash, oldScopeHash: scopeHash,
      oldRequestId, holdToken, attempt: 1, nonce: activeNonce, nonceDigest: sha256Hex(activeNonce),
      outcome: 'not_committed', evidenceHash: EVIDENCE, proofMac: 'e'.repeat(64),
      issuedAt: now - 1000, expiresAt: now + 1000, location: activeLocation,
      itemId: activeLocation.itemId, consumedAt: now,
    };
    const activeRecord = { ...activeBase, auditDigest: sha256Hex(canonicalJson(activeBase)) };
    const activeKey = sha256Hex(canonicalJson({ v: 1, scopeHash, holdToken, attempt: 1, nonce: activeNonce }));
    const activeDir = join(dataDir, 'reconcile', 'proof-consumption', 'active');
    await mkdir(activeDir, { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(activeDir, `${activeKey}.json`), activeRecord);
    barrier.db.prepare('UPDATE settlement_holds SET last_proof_nonce_digest = ? WHERE scope_hash = ? AND hold_token = ? AND attempt = ?')
      .run(sha256Hex(activeNonce), scopeHash, holdToken, 1);
    const auditDigest = await writeSettleAudit(dataDir, {
      scopeHash, oldRequestId, holdToken, outcome: 'not_committed', auditDigest: hex('committed_rel_audit'), at: now,
    });
    const result = await barrier.release({
      scopeHash, oldRequestId, holdToken, attempt: 1,
      ownerToken: lock.ownerToken, workerEpoch: lock.epoch, workerPid: lock.pid,
      workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
      workerTokenHash: lock.workerTokenHash, releaseReason: 'restore_active_retry',
      evidence: { auditDigest }, lockRecord: lock, now,
    });
    expect(sabotageArmed).toBe(false);
    expect(result).toMatchObject({ released: true, state: 'released', releaseReason: 'restore_active_retry' });
    expect(barrier.warnings.has('released_audit_mirror_pending')).toBe(true);
    expect(await barrier.getHoldByToken({ scopeHash, holdToken, attempt: 1 })).toBeNull();
    await expect(stat(join(activeDir, `${activeKey}.json`))).rejects.toMatchObject({ code: 'ENOENT' });
    const spillFiles = (await readdir(barrierPaths(dataDir).proofSpillDir).catch(() => []))
      .filter((n) => /^\d{8}\.json$/.test(n));
    expect(spillFiles.length).toBeGreaterThanOrEqual(1);
    expect(Number(barrier.db.prepare('SELECT COUNT(*) AS n FROM active_migration_journal').get()?.n ?? 0)).toBe(0);
    expect((await readdir(barrierPaths(dataDir).releasedActiveDir).catch(() => [])).filter((n) => n.endsWith('.json'))).toHaveLength(0);
    expect((await readdir(barrierPaths(dataDir).releasedHistoryDir).catch(() => [])).filter((n) => n.endsWith('.json')).length).toBeGreaterThanOrEqual(1);
    const audits = await listReleaseAudits(dataDir);
    expect(audits.some((a) => a.scopeHash === scopeHash && a.releaseReason === 'restore_active_retry')).toBe(true);
    // 恢复 mirror 路径后 barrier 仍健康
    await rm(barrierPaths(dataDir).generationPath, { recursive: true, force: true });
    await barrier.writeGenerationMirror();
    expect(barrier.isHealthy()).toBe(true);
  }, 30000);

  it('P1(A3)：missing-item 与 terminal retry 的 conflict marker 写失败向外传播；不提前 release/删 raw', async () => {
    const { home, dataDir } = await tempHome();
    const { workerHost, reintent } = await loadOutboxModules();
    const host = workerHost.createOutboxWorkerHost({ dataDir, now: () => Date.now() });
    await host.init();
    const now = Date.now();
    const old = {
      version: 1, id: 'ob_marker_missing_6', requestId: 'marker_missing_req_6', endpoint: '/write', method: 'POST',
      body: { actor: { agentId: 'opencode' }, items: [{ clientItemId: 'mk-c1', kind: 'fact' }] },
      createdAt: now - 1000, expiresAt: now + 30 * 24 * 60 * 60 * 1000,
      attempts: 1, lastAttemptAt: now - 500, lastError: null, state: 'active',
      lineageRootId: 'ob_marker_missing_6', generation: 0, splitDepth: 0, parentId: null, meta: {},
    };
    await writeJsonDurable(join(dataDir, 'outbox', `${old.id}.json`), old);
    const raw = await reintent.writePreparedReintentIntent(host, { oldItem: old, reason: 'state_unknown', now }, { now });
    const intent = await reintent.updateReintentIntent(host, raw.oldLineageRootId, (cur) => ({
      ...cur,
      status: 'conflict_terminal',
      lastError: { code: 'idempotency_conflict', at: now, retryable: false },
    }), { now });
    const archived = await reintent.archiveReintentTerminalSummary(host, intent, { reason: 'idempotency_conflict' }, { now });
    expect(archived.ok).toBe(true);
    // item 消失（missing-item 恢复路径）
    await rm(join(dataDir, 'outbox', `${old.id}.json`), { force: true });
    const coordinator = new ReconcileCoordinator({
      dataDir, home, now: () => Date.now(), ipc: { request: async () => ({ ok: true, result: {} }) },
    });
    const store = await coordinator.ensureJobStore();
    const session = {
      ownerToken: 'maint_marker_6', epoch: 1, sessionId: 'ses_marker_6', pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
      workerTokenHash: sha256Hex('marker-token-6'), fenced: false, lost: false, expired: false,
    };
    const lock = fakeLock({
      ownerToken: session.ownerToken, epoch: 1, sessionId: session.sessionId, pid: session.pid,
      processStartTime: session.processStartTime, workerTokenHash: session.workerTokenHash,
      leaseUntil: Date.now() + 600_000,
    });
    await writeJsonDurable(maintenancePaths(dataDir).lockPath, lock);
    const originalWriteConflict = store.writeConflict.bind(store);
    store.writeConflict = async () => {
      throw Object.assign(new Error('marker_write_injected'), { code: 'marker_write_injected' });
    };
    const job = { jobId: 'rj_marker_missing_6', lineageRootId: old.id, scopeHash: null };
    await expect(coordinator.processJob(job, session, { fencingToken: 1 }))
      .rejects.toMatchObject({ code: 'marker_write_injected' });
    expect(await reintent.readReintentIntent(host.root, old.id)).not.toBeNull();
    await expect(coordinator.retryTerminalArchives(session))
      .rejects.toMatchObject({ code: 'marker_write_injected' });
    expect(await reintent.readReintentIntent(host.root, old.id)).not.toBeNull();
    expect((await readdir(barrierPaths(dataDir).releasedActiveDir).catch(() => [])).filter((n) => n.endsWith('.json'))).toHaveLength(0);
    store.writeConflict = originalWriteConflict;
  }, 30000);

  it('P1(streaming)：近容量 cleanup plans + release audits 多轮扫描页有界；低堆子进程扫描通过（峰值内存有界证据）', async () => {
    const { dataDir } = await tempHome();
    const paths = barrierPaths(dataDir);
    const dbId = `bdi_${'a'.repeat(64)}`;
    await mkdir(paths.cleanupPlansDir, { recursive: true, mode: 0o700 });
    await mkdir(paths.releasedActiveDir, { recursive: true, mode: 0o700 });
    await mkdir(paths.releasedHistoryDir, { recursive: true, mode: 0o700 });
    const manifestCount = 200;
    for (let m = 0; m < manifestCount; m += 1) {
      const cleanupId = `cln_${String(m).padStart(16, '0')}`;
      const candidates = Array.from({ length: 64 }, (_, c) => ({
        fileName: `${sha256Hex(`fn-${m}-${c}`)}.json`,
        pathHash: sha256Hex(`proof-consumption/history/${c}`),
        originalPathHash: sha256Hex(`proof-consumption/history/${c}`),
        scopeHash: hex(`scope-${m}-${c}`),
        holdToken: `hold_${m}_${c}`,
        attempt: 1,
        nonceDigest: hex(`nonce-${m}-${c}`),
        fileHash: hex(`file-${m}-${c}`),
        fileSize: 512,
        kind: 'proof_consumption_history',
        keyHash: hex(`key-${m}-${c}`),
      }));
      const manifest = sealCleanupManifest({
        version: 1, kind: 'cleanup_plan_manifest', cleanupId, planKind: 'cleanup',
        barrierDbId: dbId, barrierGeneration: 1, repairGeneration: 0, candidates,
      });
      await writeFile(join(paths.cleanupPlansDir, `${cleanupId}.manifest.json`), JSON.stringify(manifest), { mode: 0o600 });
      const snapshot = sealCleanupSnapshot({
        version: 1, kind: 'cleanup_plan_snapshot', cleanupId, seq: 1, planKind: 'cleanup',
        barrierDbId: dbId, manifestHash: manifest.manifestHash, state: 'planned',
        barrierGeneration: 1, repairGeneration: 0, plannedAt: 1, leaseUntil: 2,
        candidatesHash: sha256Hex(canonicalJson(candidates)), fileCount: candidates.length,
      });
      await writeFile(join(paths.cleanupPlansDir, `${cleanupId}.1.planned.json`), JSON.stringify(snapshot), { mode: 0o600 });
    }
    for (let i = 0; i < 600; i += 1) {
      const releaseIdHash = sha256Hex(`stream-release-${i}`);
      const audit = {
        version: 1, kind: 'barrier_release', releaseIdHash, barrierDbId: dbId,
        scopeHash: hex(`stream-scope-${i}`), oldRequestId: `req_${i}`, holdToken: `hold_${i}`,
        attempt: 1, outcome: 'not_committed', phase: 'reintent-prepare',
        evidenceHash: EVIDENCE, releaseReason: 'restore_active_retry',
        releaseEvidenceHash: hex(`stream-rel-ev-${i}`), releasedAt: 1000 + i, barrierGeneration: 1,
      };
      await writeFile(join(paths.releasedActiveDir, `${releaseIdHash}.json`), JSON.stringify(audit), { mode: 0o600 });
    }
    const pages1 = [];
    let items1 = 0;
    for await (const page of streamRepairScan(dataDir, { now: Date.now(), pageSize: 100 })) {
      pages1.push(page);
      items1 += page.items.length;
      expect(page.items.length).toBeLessThanOrEqual(100);
      expect(Buffer.byteLength(JSON.stringify(page.items), 'utf8')).toBeLessThanOrEqual(64 * 1024);
    }
    // 第二次完整迭代结果稳定（iterator 跑两次仍流式、页计数一致）
    const pages2 = [];
    let items2 = 0;
    for await (const page of streamRepairScan(dataDir, { now: Date.now(), pageSize: 100 })) {
      pages2.push(page);
      items2 += page.items.length;
    }
    expect(pages2.length).toBe(pages1.length);
    expect(items2).toBe(items1);
    expect(items1).toBeGreaterThanOrEqual(1000);
    expect(pages1.some((p) => p.items.some((it) => it.kind === 'cleanup_plan'))).toBe(true);
    expect(pages1.some((p) => p.items.some((it) => it.kind === 'terminal_evidence' && it.source === 'barrier-released:active'))).toBe(true);

    // 子进程 64MiB old-space 扫描通过（流式不常驻 400*64 manifest + release bytes）
    const proofUrl = new URL('../../packages/mcp/src/reconcile-proof-protocol.mjs', import.meta.url).href;
    const script = `
      const { streamRepairScan } = await import(${JSON.stringify(proofUrl)});
      let pages = 0, items = 0;
      for await (const page of streamRepairScan(process.env.R6_DATA_DIR, { now: Date.now(), pageSize: 100 })) {
        pages += 1; items += page.items.length;
        if (page.items.length > 100) throw new Error('page items over limit');
      }
      console.log(JSON.stringify({ pages, items, maxRssKb: process.resourceUsage().maxRSS }));
    `;
    const childResult = await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, ['--max-old-space-size=64', '--input-type=module', '--eval', script], {
        env: { ...process.env, R6_DATA_DIR: dataDir },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += String(chunk); });
      child.stderr.on('data', (chunk) => { stderr += String(chunk); });
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } rejectPromise(new Error('stream child timeout')); }, 30000);
      child.on('exit', (code) => {
        clearTimeout(timer);
        if (code !== 0) rejectPromise(new Error(`stream child failed code=${code} stderr=${stderr.slice(-1000)}`));
        else resolvePromise(JSON.parse(stdout.trim().split('\n').at(-1)));
      });
    });
    expect(childResult.pages).toBe(pages1.length);
    expect(childResult.items).toBe(items1);
  }, 60000);
});
