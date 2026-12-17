import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  openCapabilityBarrier,
  barrierPaths,
  withBarrierFence,
} from '../../packages/mcp/src/reconcile-barrier.mjs';
import {
  scanAllProofNonceBindings,
  sealCleanupManifest,
  sealCleanupSnapshot,
} from '../../packages/mcp/src/reconcile-proof-protocol.mjs';
import { spawn } from 'node:child_process';
import { ReconcileSupervisor } from '../../packages/mcp/src/reconcile-supervisor.mjs';
import { ReconcileCoordinator } from '../../packages/mcp/src/reconcile-coordinator.mjs';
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
import { ReconcileJobStore } from '../../packages/mcp/src/reconcile-jobs.mjs';

const cleanups = [];
async function tempHome() {
  const home = await mkdtemp(join(tmpdir(), 'c21-round7-'));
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
function hex(label) { return sha256Hex(`round7-${label}`); }
const EVIDENCE = 'd'.repeat(64);
const PROOF_KEY = Buffer.alloc(32, 7);

function fakeLock(overrides = {}) {
  const now = Date.now();
  return {
    version: 1, ownerToken: 'maint_owner_7', epoch: 1, sessionId: 'ses_worker_7',
    pid: process.pid, processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
    workerTokenHash: sha256Hex('worker-token-7'), workerEntry: 'packages/mcp/src/reconcile-worker.mjs',
    commandHash: '1'.repeat(64), argsFingerprint: '2'.repeat(64), homeHash: '3'.repeat(64), dataDirHash: '4'.repeat(64),
    acquiredAt: now, heartbeatAt: now, leaseUntil: now + 600_000, fenced: false, ...overrides,
  };
}

async function makeWorkerHarness({ home, dataDir, barrier, storage = null, tokenId = null }) {
  const workerToken = 'w'.repeat(64);
  const appStorage = storage ?? {
    nodes: [], events: [],
    listNodes: async () => appStorage.nodes,
    listEvents: async () => appStorage.events,
    getCoordinator: () => ({ withWriteLock: async (fn) => fn() }),
  };
  const supervisor = new ReconcileSupervisor({
    home, dataDir, now: () => Date.now(), getApp: () => ({ storage: appStorage }),
    capability: { barrier: () => barrier, tokenId: () => tokenId },
    sidecarSupervisor: null, provider: { readProcess: () => null },
  });
  const child = { exitCode: null, connected: false, send() {}, kill() {} };
  supervisor.child = child;
  supervisor.childPid = process.pid;
  supervisor.workerToken = workerToken;
  supervisor.proofKey = PROOF_KEY;
  cleanups.push(async () => { supervisor.child = null; supervisor.workerToken = null; });
  const lock = fakeLock({
    ownerToken: 'maint_harness_7', epoch: 1, sessionId: 'ses_harness_7', pid: process.pid,
    workerTokenHash: sha256Hex(workerToken), leaseUntil: Date.now() + 600_000,
  });
  await writeJsonDurable(maintenancePaths(dataDir).lockPath, lock);
  const session = {
    ownerToken: lock.ownerToken, epoch: lock.epoch, sessionId: lock.sessionId, pid: lock.pid,
    processStartTime: lock.processStartTime, workerTokenHash: lock.workerTokenHash,
    fenced: false, lost: false, expired: false,
  };
  const coordinator = new ReconcileCoordinator({
    dataDir, home, now: () => Date.now(), proofKey: PROOF_KEY, repairPageSize: 100,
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
  return { supervisor, child, workerToken, lock, session, coordinator };
}

function proofRecord({ scopeHash, holdToken, attempt = 1, nonce, consumedAt, oldRequestId = 'req_r7' }) {
  const nonceDigest = sha256Hex(nonce);
  const location = { area: 'active', itemId: 'ob_r7_proof' };
  const base = {
    v: 1, kind: 'proof_consumption', scopeHash, oldScopeHash: scopeHash, oldRequestId,
    holdToken, attempt, nonce, nonceDigest, outcome: 'not_committed',
    evidenceHash: EVIDENCE, proofMac: 'c'.repeat(64), issuedAt: consumedAt - 1000, expiresAt: consumedAt,
    location, itemId: location.itemId, consumedAt,
  };
  const record = { ...base, auditDigest: sha256Hex(canonicalJson(base)) };
  const keyHash = sha256Hex(canonicalJson({ v: 1, scopeHash, holdToken, attempt, nonce }));
  return { record, fileName: `${keyHash}.json`, nonceDigest };
}

describe('C2.1 round7: strict open recoverable journal states, token rotation crash order, global job locks', () => {
  it('P1-1：strict open 对 fold-after-ledger-write 崩溃进入 recovery_pending（非 corrupt），worker fenced 恢复后 scan 通过', async () => {
    const { home, dataDir } = await tempHome();
    const now = Date.now();
    let injectCrash = true;
    const barrier = await openCapabilityBarrier({
      allowUnfenced: true, dataDir, now: () => now,
      fault: async (phase) => {
        if (phase === 'after-fold-ledger-write' && injectCrash) {
          throw Object.assign(new Error('injected_fold_crash'), { code: 'injected_fold_crash' });
        }
      },
    });
    const scopeHash = hex('r7_fold_scope');
    const holdToken = 'hold_r7_fold';
    const entries = Array.from({ length: 4 }, (_, i) => {
      const nonce = sha256Hex(`r7-fold-nonce-${i}`).slice(0, 32);
      return {
        nonceDigest: sha256Hex(nonce), attempt: 1, outcome: 'not_committed',
        evidenceHash: EVIDENCE, auditDigest: hex(`r7-fold-audit-${i}`),
        consumedAt: now + i, scopeHash, holdToken,
      };
    });
    await barrier.appendSpillEntries(entries, { now });
    await expect(barrier.foldProofSpill({ mode: 'fold', now })).rejects.toMatchObject({ code: 'injected_fold_crash' });
    injectCrash = false;
    // DB 中等价于 SIGKILL 窗口：fold_journal 仍 pending/prepared，ledger 已写、canonical buckets 未发布。
    const journalCount = Number(barrier.db.prepare('SELECT COUNT(*) AS n FROM fold_journal').get()?.n ?? 0);
    expect(journalCount).toBe(1);
    await barrier.close();

    const strict = await openCapabilityBarrier({ dataDir, now: () => now });
    cleanups.push(() => strict.close());
    expect(strict.isHealthy()).toBe(false);
    expect(strict.corruptReason).toBe('pending_fold_journal');
    expect(strict.warnings.has('barrier_recovery_pending')).toBe(true);
    expect(strict.warnings.has('proof_consumption_corrupt')).toBe(false);

    // 模拟 worker 修复路径：coordinator.repairBarrierOnce 先走 fenced recoverBarrier，不销毁 DB。
    const h = await makeWorkerHarness({ home, dataDir, barrier: strict });
    const repaired = await h.coordinator.repairBarrierOnce(h.session);
    expect(repaired).toMatchObject({ recovered: true, alreadyHealthy: true, rebuilt: false });
    expect(strict.isHealthy()).toBe(true);
    expect(strict.warnings.has('barrier_recovery_pending')).toBe(false);
    await expect(scanAllProofNonceBindings(dataDir)).resolves.toBeTruthy();
    expect(Number(strict.db.prepare('SELECT COUNT(*) AS n FROM fold_journal').get()?.n ?? 0)).toBe(0);
    await strict.close();

    // strict 重新打开健康且全层扫描通过
    const reopened = await openCapabilityBarrier({ dataDir, now: () => now });
    cleanups.push(() => reopened.close());
    expect(reopened.isHealthy()).toBe(true);
    await expect(scanAllProofNonceBindings(dataDir)).resolves.toBeTruthy();
  }, 30000);

  it('P1-1：strict open 对 active_migration_journal committed 崩溃窗口进入 recovery_pending；fenced 恢复清理源并删 journal', async () => {
    const { home, dataDir } = await tempHome();
    const now = Date.now();
    const scopeHash = hex('r7_mig_scope');
    const holdToken = 'hold_r7_mig';
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    const proof = proofRecord({
      scopeHash, holdToken, nonce: sha256Hex('r7-mig-nonce').slice(0, 32), consumedAt: now,
    });
    const activeDir = join(dataDir, 'reconcile', 'proof-consumption', 'active');
    const historyDir = join(dataDir, 'reconcile', 'proof-consumption', 'history');
    await mkdir(activeDir, { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(activeDir, proof.fileName), proof.record);
    barrier.fault = async (phase) => {
      if (phase === 'after-proof-db-commit') {
        throw Object.assign(new Error('injected_after_db_commit'), { code: 'injected_after_db_commit' });
      }
    };
    await expect(barrier.reconcileProofConsumption({ now })).rejects.toMatchObject({ code: 'injected_after_db_commit' });
    const rows = barrier.db.prepare('SELECT state FROM active_migration_journal').all();
    expect(rows).toHaveLength(1);
    expect(rows[0].state).toBe('committed');
    await barrier.close();

    const strict = await openCapabilityBarrier({ dataDir, now: () => now });
    cleanups.push(() => strict.close());
    expect(strict.isHealthy()).toBe(false);
    expect(strict.corruptReason).toBe('pending_active_migration_journal');
    // 直接 fenced recover（与 rebuildBarrier recovery_pending 分支共用路径）
    const result = await withBarrierFence(
      async () => {},
      () => strict.rebuildBarrier({ v: 1, scanId: 'scan_0000000000000000', pageIndex: 0, pageCount: 1, items: [], scanProof: { noDurableReferences: false } }),
    );
    expect(result.result).toMatchObject({ recovered: true, alreadyHealthy: true, rebuilt: false });
    expect(strict.isHealthy()).toBe(true);
    await expect(stat(join(activeDir, proof.fileName))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(join(historyDir, proof.fileName))).resolves.toBeTruthy();
    expect(Number(strict.db.prepare('SELECT COUNT(*) AS n FROM active_migration_journal').get()?.n ?? 0)).toBe(0);
    await expect(scanAllProofNonceBindings(dataDir)).resolves.toBeTruthy();
    void home;
  }, 30000);

  it('P1-1：strict open 只读发现 DB 行存在但 proof 文件缺失 -> 标记 proof_consumption_corrupt/barrier_corrupt', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    const scopeHash = hex('r7_missing_scope');
    const holdToken = 'hold_r7_missing';
    const proof = proofRecord({
      scopeHash, holdToken, nonce: sha256Hex('r7-missing-nonce').slice(0, 32), consumedAt: now,
    });
    const historyDir = join(dataDir, 'reconcile', 'proof-consumption', 'history');
    await mkdir(historyDir, { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(historyDir, proof.fileName), proof.record);
    await barrier.reconcileProofConsumption({ now });
    expect(Number(barrier.db.prepare('SELECT COUNT(*) AS n FROM proof_consumption_history').get()?.n ?? 0)).toBe(1);
    await barrier.close();
    await rm(join(historyDir, proof.fileName), { force: true });

    const strict = await openCapabilityBarrier({ dataDir, now: () => now });
    cleanups.push(() => strict.close());
    expect(strict.isHealthy()).toBe(false);
    expect(strict.warnings.has('proof_consumption_corrupt')).toBe(true);
    expect((await strict.status()).state).toBe('corrupt');
  });

  it('P1-2：token 轮换先持久化旧 tokenId 再 rename（history 写前/写后注入崩溃均不丢 T0）', async () => {
    const home = await mkdtemp(join(tmpdir(), 'c21-r7-token-'));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const now = Date.now();
    const oldToken = 'O'.repeat(48);
    const oldTokenId = tokenIdForToken(oldToken);
    await mkdir(join(home, 'memory-runtime'), { recursive: true, mode: 0o700 });
    await writeFile(capabilityTokenPath(home), JSON.stringify({
      version: 1, token: oldToken, issuedAt: now - 5000, expiresAt: now + 5000, mcpPid: process.pid,
    }), { mode: 0o600 });

    // 崩溃在写 history 之前：旧 token 文件保持不变、history 未创建
    await expect(ensureCapabilityToken({
      home, env: {}, now,
      fault: async (phase) => { if (phase === 'before-previous-history-write') throw Object.assign(new Error('crash_before_history'), { code: 'crash_before_history' }); },
    })).rejects.toMatchObject({ code: 'crash_before_history' });
    expect(JSON.parse(await readFile(capabilityTokenPath(home), 'utf8')).token).toBe(oldToken);
    await expect(stat(capabilityTokenHistoryPath(home))).rejects.toMatchObject({ code: 'ENOENT' });

    // 崩溃在旧 history 已持久化、rename 之前：旧 token 文件仍保持，history 已含 T0
    await expect(ensureCapabilityToken({
      home, env: {}, now: now + 1,
      fault: async (phase) => { if (phase === 'after-previous-history-write') throw Object.assign(new Error('crash_after_history'), { code: 'crash_after_history' }); },
    })).rejects.toMatchObject({ code: 'crash_after_history' });
    expect(JSON.parse(await readFile(capabilityTokenPath(home), 'utf8')).token).toBe(oldToken);
    let history = await readCapabilityTokenHistory({ home });
    expect(history.present).toBe(true);
    expect(history.entries.map((e) => e.tokenId)).toContain(oldTokenId);
    expect(history.bootstrapUnknown).toBe(false);

    // 正常轮换成功：T0 与 T1 均在 history
    const rotated = await ensureCapabilityToken({ home, env: {}, now: now + 2 });
    expect(rotated.token).not.toBe(oldToken);
    expect(JSON.parse(await readFile(capabilityTokenPath(home), 'utf8')).token).toBe(rotated.token);
    history = await readCapabilityTokenHistory({ home });
    expect(history.entries.map((e) => e.tokenId)).toEqual(expect.arrayContaining([oldTokenId, rotated.tokenId]));
  });

  it('P1-2：旧 token 文件存在但 JSON 损坏 -> 记录 bootstrapUnknown，无 durable evidence 的 legacy 解析 fail-closed', async () => {
    const { home, dataDir } = await tempHome();
    const now = Date.now();
    await mkdir(join(home, 'memory-runtime'), { recursive: true, mode: 0o700 });
    await writeFile(capabilityTokenPath(home), '{not-json-token-file', { mode: 0o600 });
    const rotated = await ensureCapabilityToken({ home, env: {}, now });
    const history = await readCapabilityTokenHistory({ home });
    expect(history.present).toBe(true);
    expect(history.bootstrapUnknown).toBe(true);
    expect(history.entries.map((e) => e.tokenId)).toContain(rotated.tokenId);
    expect(JSON.parse(await readFile(capabilityTokenPath(home), 'utf8')).token).toBe(rotated.token);

    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    cleanups.push(() => barrier.close());
    const storage = {
      nodes: [], events: [],
      listNodes: async () => storage.nodes,
      listEvents: async () => storage.events,
      getCoordinator: () => ({ withWriteLock: async (fn) => fn() }),
    };
    const h = await makeWorkerHarness({ home, dataDir, barrier, storage, tokenId: rotated.tokenId });
    const body = { actor: { agentId: 'opencode' }, items: [{ clientItemId: 'r7-b1', kind: 'fact' }] };
    const payload = {
      ownerToken: h.lock.ownerToken, epoch: h.lock.epoch, workerPid: h.lock.pid,
      workerStartTime: h.lock.processStartTime, workerSession: h.lock.sessionId,
      workerTokenHash: h.lock.workerTokenHash, fence: { ownerToken: h.lock.ownerToken, epoch: h.lock.epoch },
      v: 1, mode: 'legacy', route: 'write', requestId: 'r7_legacy_key',
      expectedRequestHash: sha256Hex(canonicalJson(body)),
    };
    await expect(h.supervisor.handleRequest('capability.resolveLegacyScope', payload, h.child, h.workerToken))
      .rejects.toMatchObject({ code: 'old_scope_unresolvable' });
  });

  it('P1-3：fresh strict barrier 忽略 sidecar start.lock（attached 外部 sidecar 先启动不误判 corrupt）；dispose 收口 pending sidecar restore', async () => {
    const { home, dataDir } = await tempHome();
    const now = Date.now();
    await writeFile(join(dataDir, 'start.lock'), JSON.stringify({
      pid: process.pid, port: 12345, startedAt: now,
    }), { mode: 0o600 });
    const barrier = await openCapabilityBarrier({ dataDir, now: () => now });
    cleanups.push(() => barrier.close());
    expect(barrier.isHealthy()).toBe(true);
    expect(barrier.warnings.has('barrier_corrupt')).toBe(false);

    const otherData = join(home, 'other-data');
    await mkdir(join(otherData, 'reconcile'), { recursive: true, mode: 0o700 });
    let running = true;
    let starts = 0;
    const sidecar = {
      isRunning() { return running; },
      isPendingStart() { return false; },
      snapshot() { return { state: 'ready', available: true }; },
      async stop() { running = false; return { state: 'stopped', available: true, error: null }; },
      async start() { starts += 1; running = true; return { state: 'ready', available: true }; },
    };
    const token = 'z'.repeat(64);
    const supervisor = new ReconcileSupervisor({
      home, dataDir: otherData, now: () => Date.now(), getApp: () => null,
      capability: null, sidecarSupervisor: sidecar, provider: { readProcess: () => null },
    });
    const child = { exitCode: null, connected: false, send() {}, kill() {} };
    supervisor.child = child;
    supervisor.childPid = process.pid;
    supervisor.workerToken = token;
    const lock = fakeLock({
      ownerToken: 'maint_dispose_7', epoch: 1, sessionId: 'ses_dispose_7', pid: process.pid,
      workerTokenHash: sha256Hex(token), leaseUntil: Date.now() + 600_000,
    });
    await writeJsonDurable(maintenancePaths(otherData).lockPath, lock);
    const payload = {
      ownerToken: lock.ownerToken, epoch: lock.epoch, workerPid: lock.pid,
      workerStartTime: lock.processStartTime, workerSession: lock.sessionId,
      workerTokenHash: lock.workerTokenHash, fence: { ownerToken: lock.ownerToken, epoch: lock.epoch },
    };
    await expect(supervisor.handleRequest('sidecar.stop', payload, child, token))
      .resolves.toMatchObject({ stopped: true, wasRunning: true, restorePending: true });
    expect(supervisor.sidecarStoppedByWorker).toBe(true);
    expect(running).toBe(false);
    supervisor.child = null;
    await supervisor.dispose();
    expect(starts).toBe(1);
    expect(running).toBe(true);
    expect(supervisor.sidecarStoppedByWorker).toBe(false);
  });

  it('P2：mirror rename 前 fence 失配不写/不留 tmp；正常 fence 可写', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    cleanups.push(() => barrier.close());
    const paths = barrierPaths(dataDir);
    await rm(paths.generationPath, { force: true });
    let fenceCalls = 0;
    await expect(withBarrierFence(
      async () => {
        fenceCalls += 1;
        if (fenceCalls >= 4) {
          throw Object.assign(new Error('maintenance_fence_failed'), { code: 'maintenance_fence_failed', retryable: true });
        }
      },
      () => barrier.writeGenerationMirror(),
    )).rejects.toMatchObject({ code: 'maintenance_fence_failed' });
    expect(fenceCalls).toBeGreaterThanOrEqual(4);
    await expect(stat(paths.generationPath)).rejects.toMatchObject({ code: 'ENOENT' });
    const leftovers = (await readdir(paths.reconcileDir)).filter((name) => name.includes('.generation.json.tmp-'));
    expect(leftovers).toHaveLength(0);
    await withBarrierFence(async () => {}, () => barrier.writeGenerationMirror());
    const mirror = await barrier.readGenerationMirror();
    expect(mirror.barrierGeneration).toBe(0);
  });

  it('P2：rebuildBarrier 在 64MiB 低堆子进程内完成分页扫描 + 重建（cleanup plans / release audits 元数据流式）', async () => {
    const { dataDir } = await tempHome();
    const paths = barrierPaths(dataDir);
    const dbId = `bdi_${'a'.repeat(64)}`;
    await mkdir(paths.cleanupPlansDir, { recursive: true, mode: 0o700 });
    await mkdir(paths.releasedActiveDir, { recursive: true, mode: 0o700 });
    const manifestCount = 80;
    for (let m = 0; m < manifestCount; m += 1) {
      const cleanupId = `cln_${String(m).padStart(16, '0')}`;
      const candidates = Array.from({ length: 64 }, (_, c) => ({
        fileName: `${sha256Hex(`r7fn-${m}-${c}`)}.json`,
        pathHash: sha256Hex(`proof-consumption/history/${c}`),
        originalPathHash: sha256Hex(`proof-consumption/history/${c}`),
        scopeHash: hex(`r7-scope-${m}-${c}`),
        holdToken: `hold_${m}_${c}`,
        attempt: 1,
        nonceDigest: hex(`r7-nonce-${m}-${c}`),
        fileHash: hex(`r7-file-${m}-${c}`),
        fileSize: 512,
        kind: 'proof_consumption_history',
        keyHash: hex(`r7-key-${m}-${c}`),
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
    for (let i = 0; i < 400; i += 1) {
      const releaseIdHash = sha256Hex(`r7-release-${i}`);
      const audit = {
        version: 1, kind: 'barrier_release', releaseIdHash, barrierDbId: dbId,
        scopeHash: hex(`r7-stream-scope-${i}`), oldRequestId: `req_r7_${i}`, holdToken: `hold_r7_${i}`,
        attempt: 1, outcome: 'not_committed', phase: 'reintent-prepare',
        evidenceHash: EVIDENCE, releaseReason: 'restore_active_retry',
        releaseEvidenceHash: hex(`r7-rel-ev-${i}`), releasedAt: 1000 + i, barrierGeneration: 1,
      };
      await writeFile(join(paths.releasedActiveDir, `${releaseIdHash}.json`), JSON.stringify(audit), { mode: 0o600 });
    }
    const barrierUrl = new URL('../../packages/mcp/src/reconcile-barrier.mjs', import.meta.url).href;
    const proofUrl = new URL('../../packages/mcp/src/reconcile-proof-protocol.mjs', import.meta.url).href;
    const script = `
      const { openCapabilityBarrier } = await import(${JSON.stringify(barrierUrl)});
      const { collectRepairScan } = await import(${JSON.stringify(proofUrl)});
      const dataDir = process.env.C21_R7_REBUILD_DIR;
      const now = Date.now();
      const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
      const scan = await collectRepairScan(dataDir, { now, pageSize: 100 });
      const rebuilt = await barrier.rebuildBarrier({
        v: 1, scanId: scan.scanId, pageIndex: scan.pages.length - 1, pageCount: scan.pages.length,
        prevPageDigest: scan.pages[scan.pages.length - 1].prevPageDigest,
        items: scan.items, scanProof: scan.scanProof, now,
      });
      if (!(rebuilt.result?.rebuilt ?? rebuilt.rebuilt)) throw new Error('rebuild false');
      if (!barrier.isHealthy()) throw new Error('barrier unhealthy after rebuild');
      await barrier.close();
      console.log(JSON.stringify({ items: scan.items.length, pages: scan.pages.length, maxRssKb: process.resourceUsage().maxRSS }));
    `;
    const childResult = await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, ['--max-old-space-size=64', '--input-type=module', '--eval', script], {
        env: { ...process.env, C21_R7_REBUILD_DIR: dataDir },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += String(chunk); });
      child.stderr.on('data', (chunk) => { stderr += String(chunk); });
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } rejectPromise(new Error('rebuild child timeout')); }, 45000);
      child.on('exit', (code) => {
        clearTimeout(timer);
        if (code !== 0) rejectPromise(new Error(`rebuild child failed code=${code} stderr=${stderr.slice(-1000)}`));
        else resolvePromise(JSON.parse(stdout.trim().split('\n').at(-1)));
      });
    });
    expect(childResult.items).toBeGreaterThanOrEqual(560);
    expect(childResult.pages).toBeGreaterThanOrEqual(3);
  }, 60000);

  it('P2：job store 校验 jobId 格式；conflict 写跨进程锁生效；runTick 暴露 terminal archive retry 错误', async () => {
    const { home, dataDir } = await tempHome();
    const now = Date.now();
    const store = new ReconcileJobStore({ dataDir, now: () => now });
    await store.init();
    await expect(store.leaseJob({
      jobId: '../evil', owner: 'c', ownerToken: 'o', pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000), now, leaseMs: 1000,
    })).rejects.toMatchObject({ code: 'validation_error' });

    const conflictId = 'cf_r7_lock';
    const lockPath = join(dataDir, 'reconcile', 'jobs', '.locks', `conflict-${sha256Hex(conflictId).slice(0, 32)}.lock`);
    const hold = await acquireSafeLock(lockPath, {
      ownerToken: 'external_conflict_holder', kind: 'reconcile-job', now, timeoutMs: 1000, pollMs: 10,
    });
    try {
      await expect(store.writeConflict({
        conflictId, keyHash: hex('r7_conflict_key'), sideIds: ['ob_a', 'ob_b'],
        state: 'reconcile_pending', reason: 'fact_conflict', jobId: null, now,
      })).rejects.toMatchObject({ code: 'reconcile_jobs_busy' });
    } finally {
      await hold.release().catch(() => false);
    }
    const written = await store.writeConflict({
      conflictId, keyHash: hex('r7_conflict_key'), sideIds: ['ob_a', 'ob_b'],
      state: 'reconcile_pending', reason: 'fact_conflict', jobId: null, now,
    });
    expect(written.conflictId).toBe(conflictId);

    const coordinator = new ReconcileCoordinator({
      dataDir, home, now: () => now,
      ipc: {
        request: async (method) => {
          if (method === 'proofConsumption.foldSpill') return { ok: true, result: { folded: 0, refresh: false, spilled: 0 } };
          if (method === 'proofConsumption.planCleanup' || method === 'proofConsumption.planCompaction') {
            return { ok: true, result: { ok: true, plan: null } };
          }
          return { ok: true, result: {} };
        },
      },
    });
    coordinator.retryTerminalArchives = async () => {
      throw Object.assign(new Error('marker_write_injected'), { code: 'marker_write_injected' });
    };
    const session = {
      ownerToken: 'maint_r7_tick', epoch: 1, sessionId: 'ses_r7_tick', pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
      workerTokenHash: sha256Hex('tick-token-7'), fenced: false, lost: false, expired: false,
    };
    const tick = await coordinator.runTick(session);
    expect(tick.terminalArchiveRetry).toMatchObject({ archived: 0, full: false, error: 'marker_write_injected' });
    expect(tick.tickErrors).toEqual([{ area: 'terminal_archive_retry', code: 'marker_write_injected' }]);
  }, 20000);
});
