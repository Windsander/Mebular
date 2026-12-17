import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  openCapabilityBarrier,
  barrierPaths,
  barrierReleaseIdHash,
  withBarrierFence,
} from '../../packages/mcp/src/reconcile-barrier.mjs';
import {
  collectRepairScan,
  scanAllProofNonceBindings,
  sha256Canonical,
  sealCleanupManifest,
  sealCleanupSnapshot,
  sealCompactedChunk,
  sealSpillRecord,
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

const DAY_MS = 24 * 60 * 60 * 1000;

async function setupCleanupableProof(dataDir, barrier, now, label) {
  const scopeHash = hex(`${label}_scope`);
  const holdToken = `hold_${label}`;
  const nonce = sha256Hex(`${label}-nonce`).slice(0, 32);
  const consumedAt = now - 40 * DAY_MS;
  const proof = proofRecord({ scopeHash, holdToken, nonce, consumedAt });
  const historyDir = join(dataDir, 'reconcile', 'proof-consumption', 'history');
  await mkdir(historyDir, { recursive: true, mode: 0o700 });
  const histPath = join(historyDir, proof.fileName);
  await writeJsonDurable(histPath, proof.record);
  const fileBytes = await readFile(histPath);
  const releaseIdHash = barrierReleaseIdHash({
    barrierDbId: barrier.barrierDbId, scopeHash, oldRequestId: proof.record.oldRequestId,
    holdToken, attempt: 1,
  });
  const releasedDir = barrierPaths(dataDir).releasedHistoryDir;
  await mkdir(releasedDir, { recursive: true, mode: 0o700 });
  await writeJsonDurable(join(releasedDir, `${releaseIdHash}.json`), {
    version: 1, kind: 'barrier_release', releaseIdHash, barrierDbId: barrier.barrierDbId,
    scopeHash, oldRequestId: proof.record.oldRequestId, holdToken, attempt: 1,
    outcome: 'not_committed', phase: 'reintent-prepare', evidenceHash: EVIDENCE,
    releaseReason: 'restore_active_retry', releaseEvidenceHash: hex(`${label}_rel_ev`),
    releasedAt: consumedAt, barrierGeneration: 1,
  });
  await barrier.reconcileProofConsumption({ now });
  const planned = await barrier.planProofCleanup({ proofKey: PROOF_KEY, now });
  expect(planned.plan).not.toBeNull();
  return { scopeHash, holdToken, nonce, proof, histPath, fileBytes, plan: planned.plan };
}

async function moveProofToQuarantine(dataDir, plan, fileName) {
  const qDir = join(dataDir, 'reconcile', 'proof-consumption', '.quarantine', plan.cleanupId);
  await mkdir(qDir, { recursive: true, mode: 0o700 });
  const histPath = join(dataDir, 'reconcile', 'proof-consumption', 'history', fileName);
  const bytes = await readFile(histPath);
  const qPath = join(qDir, fileName);
  await writeFile(qPath, bytes, { mode: 0o600 });
  await rm(histPath);
  return { qDir, qPath, histPath, bytes };
}

async function setupRefreshCrash(dataDir, now, label) {
  let armFault = false;
  const barrier = await openCapabilityBarrier({
    allowUnfenced: true, dataDir, now: () => now,
    fault: async (phase) => {
      if (armFault && phase === 'after-fold-ledger-write') {
        armFault = false;
        throw Object.assign(new Error('injected_refresh_crash'), { code: 'injected_refresh_crash' });
      }
    },
  });
  const first = Array.from({ length: 3 }, (_, i) => ({
    nonceDigest: sha256Hex(`${label}-fold-nonce-${i}`), attempt: 1, outcome: 'not_committed',
    evidenceHash: EVIDENCE, auditDigest: hex(`${label}_fold_audit_${i}`), consumedAt: now + i,
    scopeHash: hex(`${label}_fold_scope`), holdToken: `hold_${label}_fold`,
  }));
  await barrier.appendSpillEntries(first, { now });
  const folded = await barrier.foldProofSpill({ mode: 'fold', now });
  expect(folded.folded).toBe(3);
  const ledgerFound = await barrier.readFoldedLedger();
  const ringEntry = ledgerFound.ledger.foldCommitRing[ledgerFound.ledger.foldCommitRing.length - 1];
  const second = Array.from({ length: 2 }, (_, i) => ({
    nonceDigest: sha256Hex(`${label}-refresh-nonce-${i}`), attempt: 1, outcome: 'not_committed',
    evidenceHash: EVIDENCE, auditDigest: hex(`${label}_refresh_audit_${i}`), consumedAt: now + 10 + i,
    scopeHash: hex(`${label}_fold_scope`), holdToken: `hold_${label}_fold`,
  }));
  await barrier.appendSpillEntries(second, {
    now,
    foldedWatermark: {
      foldId: ringEntry.foldId, rootHash: ringEntry.rootHash, foldSeq: ringEntry.foldSeq,
      watermark: ringEntry.watermark, entryCount: ringEntry.entryCount,
    },
  });
  armFault = true;
  await expect(barrier.foldProofSpill({ mode: 'refresh', now }))
    .rejects.toMatchObject({ code: 'injected_refresh_crash' });
  armFault = false;
  const journal = barrier.db.prepare("SELECT * FROM fold_journal WHERE mode = 'refresh'").get();
  expect(journal?.state).toBe('prepared');
  expect(journal?.fold_id).toMatch(/^[0-9a-f]{64}$/);
  const spillDir = join(dataDir, 'reconcile', 'proof-compacted', 'spill');
  const preparedDir = join(spillDir, '.prepared', journal.fold_id);
  const ledgerPath = join(dataDir, 'reconcile', 'proof-compacted', 'folded', 'ledger.json');
  const snapshot = {
    journal,
    spillDir,
    preparedDir,
    ledgerPath,
    preparedFiles: await readdir(preparedDir),
    liveBefore: (await readdir(spillDir)).filter((name) => /^\d{8}\.json$/.test(name)).sort(),
    abortedBefore: (await readdir(join(spillDir, '.aborted')).catch(() => [])).sort(),
    ledgerRaw: await readFile(ledgerPath),
    liveBytes: new Map(),
  };
  for (const name of snapshot.liveBefore) {
    snapshot.liveBytes.set(name, await readFile(join(spillDir, name)));
  }
  await barrier.close();
  return snapshot;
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
    expect((await strict.status()).state).toBe('recovery_pending');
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

  it('P1：malformed fold_journal（路径穿越 fold_id / 坏 source refs / 坏 replacement JSON）strict open=corrupt 且不删除任何目录', async () => {
    const validRef = {
      segmentSeq: 1,
      segmentFileNameHash: 'a'.repeat(64),
      segmentFileHash: 'b'.repeat(64),
      byteLength: 100,
    };
    const cases = [
      {
        name: 'path traversal fold_id',
        overrides: { fold_id: '../../../../victim-dir', source_segments_json: '[{"bad":true}]' },
        victim: true,
      },
      {
        name: 'bad source refs element',
        overrides: { fold_id: 'e'.repeat(64), source_segments_json: '[123,{"segmentSeq":"x"}]' },
      },
      {
        name: 'bad replacement JSON',
        overrides: {
          mode: 'refresh', fold_id: 'e'.repeat(64), fold_seq: 0, refresh_seq: 1,
          source_segments_json: JSON.stringify([validRef]),
          source_set_digest: sha256Canonical([validRef]),
          replacement_segments_json: '{bad-json',
        },
      },
    ];
    for (const testCase of cases) {
      const { dataDir } = await tempHome();
      const now = Date.now();
      if (testCase.victim) {
        await mkdir(join(dataDir, 'victim-dir'), { recursive: true, mode: 0o700 });
        await writeFile(join(dataDir, 'victim-dir', 'keep.txt'), 'do-not-delete', { mode: 0o600 });
      }
      const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
      const row = {
        fold_id: 'e'.repeat(64), mode: 'fold', state: 'prepared',
        source_segments_json: '[]', replacement_segments_json: '[]',
        source_set_digest: 'a'.repeat(64), replacement_set_digest: 'b'.repeat(64),
        folded_checksum: 'c'.repeat(64), fold_seq: 1, refresh_seq: 0, barrier_generation: 1,
        root_hash: 'd'.repeat(64), created_at: now, updated_at: now,
        ...testCase.overrides,
      };
      barrier.db.prepare(
        `INSERT INTO fold_journal(
          fold_id, mode, state, source_segments_json, replacement_segments_json,
          source_set_digest, replacement_set_digest, folded_checksum, fold_seq, refresh_seq,
          barrier_generation, root_hash, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        row.fold_id, row.mode, row.state, row.source_segments_json, row.replacement_segments_json,
        row.source_set_digest, row.replacement_set_digest, row.folded_checksum, row.fold_seq, row.refresh_seq,
        row.barrier_generation, row.root_hash, row.created_at, row.updated_at,
      );
      await barrier.close();

      const strict = await openCapabilityBarrier({ dataDir, now: () => now });
      cleanups.push(() => strict.close());
      expect(strict.isHealthy()).toBe(false);
      expect(strict.warnings.has('proof_consumption_corrupt')).toBe(true);
      expect((await strict.status()).state).toBe('corrupt');
      await expect(withBarrierFence(
        async () => {},
        () => strict.recoverPendingState({ now }),
      )).rejects.toMatchObject({ code: 'barrier_corrupt' });
      if (testCase.victim) {
        await expect(readFile(join(dataDir, 'victim-dir', 'keep.txt'), 'utf8')).resolves.toBe('do-not-delete');
      }
      await strict.close();
    }
  }, 30000);

  it('P2/P1：fold_journal ledger 损坏 fail-closed 保留 journal/staging（不误删）；recovery_pending status 可区分', async () => {
    const { dataDir } = await tempHome();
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
    const scopeHash = hex('r7_corrupt_ledger_scope');
    const holdToken = 'hold_r7_corrupt_ledger';
    const entries = [{
      nonceDigest: sha256Hex('r7-corrupt-ledger-nonce'), attempt: 1, outcome: 'not_committed',
      evidenceHash: EVIDENCE, auditDigest: hex('r7-corrupt-ledger-audit'), consumedAt: now,
      scopeHash, holdToken,
    }];
    await barrier.appendSpillEntries(entries, { now });
    await expect(barrier.foldProofSpill({ mode: 'fold', now })).rejects.toMatchObject({ code: 'injected_fold_crash' });
    injectCrash = false;
    const journal = barrier.db.prepare('SELECT fold_id FROM fold_journal').get();
    expect(journal?.fold_id).toMatch(/^[0-9a-f]{64}$/);
    await barrier.close();
    const ledgerPath = join(dataDir, 'reconcile', 'proof-compacted', 'folded', 'ledger.json');
    await writeFile(ledgerPath, '{corrupt-ledger-json', { mode: 0o600 });
    const stagingDir = join(dataDir, 'reconcile', 'proof-compacted', 'folded', '.staging', journal.fold_id);

    const strict = await openCapabilityBarrier({ dataDir, now: () => now });
    cleanups.push(() => strict.close());
    expect((await strict.status()).state).toBe('recovery_pending');
    expect(strict.isHealthy()).toBe(false);
    await expect(withBarrierFence(
      async () => {},
      () => strict.recoverPendingState({ now }),
    )).rejects.toMatchObject({ code: 'barrier_corrupt' });
    expect(strict.isHealthy()).toBe(false);
    expect((await strict.status()).state).toBe('corrupt');
    // fail-closed：journal / staging / 损坏 ledger 均保持原样，未被当作未提交删除
    const dbCheck = await import('node:sqlite');
    const rawDb = new dbCheck.DatabaseSync(barrierPaths(dataDir).dbPath, { readOnly: true });
    try {
      expect(Number(rawDb.prepare('SELECT COUNT(*) AS n FROM fold_journal').get()?.n ?? 0)).toBe(1);
    } finally {
      rawDb.close();
    }
    await expect(stat(stagingDir)).resolves.toBeTruthy();
    expect(await readFile(ledgerPath, 'utf8')).toBe('{corrupt-ledger-json');
    expect(strict.warnings.has('proof_consumption_corrupt')).toBe(true);
  }, 30000);

  it('P2-5：strict open 文件在但缺表行/缺 nonce 行 -> recovery_pending，fenced recover 幂等补齐', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    const scopeHash = hex('r8_missing_row_scope');
    const holdToken = 'hold_r8_missing_row';
    const proof = proofRecord({
      scopeHash, holdToken, nonce: sha256Hex('r8-missing-row-nonce').slice(0, 32), consumedAt: now,
    });
    const historyDir = join(dataDir, 'reconcile', 'proof-consumption', 'history');
    await mkdir(historyDir, { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(historyDir, proof.fileName), proof.record);
    await barrier.reconcileProofConsumption({ now });
    await barrier.close();
    const dbCheck = await import('node:sqlite');
    {
      const rawDb = new dbCheck.DatabaseSync(barrierPaths(dataDir).dbPath);
      try {
        rawDb.prepare('DELETE FROM proof_consumption_history WHERE nonce_digest = ?').run(proof.nonceDigest);
      } finally { rawDb.close(); }
    }
    const strict1 = await openCapabilityBarrier({ dataDir, now: () => now });
    cleanups.push(() => strict1.close());
    expect(strict1.isHealthy()).toBe(false);
    expect(strict1.corruptReason).toBe('proof_consumption_db_file_mismatch');
    expect((await strict1.status()).state).toBe('recovery_pending');
    expect(strict1.warnings.has('proof_consumption_corrupt')).toBe(false);
    await expect(withBarrierFence(async () => {}, () => strict1.recoverPendingState({ now }))).resolves.toMatchObject({ healthy: true });
    expect(strict1.isHealthy()).toBe(true);
    expect(Number(strict1.db.prepare('SELECT COUNT(*) AS n FROM proof_consumption_history').get()?.n ?? 0)).toBe(1);
    await strict1.close();
    {
      const rawDb = new dbCheck.DatabaseSync(barrierPaths(dataDir).dbPath);
      try {
        rawDb.prepare('DELETE FROM proof_nonce_digest WHERE nonce_digest = ?').run(proof.nonceDigest);
      } finally { rawDb.close(); }
    }
    const strict2 = await openCapabilityBarrier({ dataDir, now: () => now });
    cleanups.push(() => strict2.close());
    expect(strict2.isHealthy()).toBe(false);
    expect(strict2.corruptReason).toBe('proof_consumption_db_file_mismatch');
    expect((await strict2.status()).state).toBe('recovery_pending');
    await expect(withBarrierFence(async () => {}, () => strict2.recoverPendingState({ now }))).resolves.toMatchObject({ healthy: true });
    expect(strict2.isHealthy()).toBe(true);
    expect(Number(strict2.db.prepare('SELECT COUNT(*) AS n FROM proof_nonce_digest').get()?.n ?? 0)).toBe(1);
  }, 30000);

  it('P2：abort cleanup 提交后 coordinator restore 前崩溃 -> strict open recovery_pending，fenced recover 还原 quarantine 源文件', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    const setup = await setupCleanupableProof(dataDir, barrier, now, 'r8_abort');
    const moved = await moveProofToQuarantine(dataDir, setup.plan, setup.proof.fileName);
    const aborted = await barrier.abortProofCleanup({
      cleanupId: setup.plan.cleanupId, proofKey: PROOF_KEY, reason: 'crash_before_restore', now: now + 1,
    });
    expect(aborted.state).toBe('aborted');
    expect(aborted.recoveryManifest?.files?.length).toBeGreaterThanOrEqual(1);
    const rowDuring = barrier.db.prepare(
      'SELECT cleanup_state, cleanup_id FROM proof_consumption_history WHERE nonce_digest = ?',
    ).get(setup.proof.nonceDigest);
    expect(rowDuring).toMatchObject({ cleanup_state: 'normal', cleanup_id: null });
    await barrier.close();

    const strict = await openCapabilityBarrier({ dataDir, now: () => now });
    cleanups.push(() => strict.close());
    expect(strict.isHealthy()).toBe(false);
    expect(strict.corruptReason).toBe('proof_consumption_db_file_mismatch');
    expect((await strict.status()).state).toBe('recovery_pending');
    expect(strict.warnings.has('barrier_recovery_pending')).toBe(true);
    expect(strict.warnings.has('proof_consumption_corrupt')).toBe(false);
    const recovered = await withBarrierFence(async () => {}, () => strict.recoverPendingState({ now: now + 2 }));
    expect(recovered).toMatchObject({ ok: true, healthy: true });
    expect(strict.isHealthy()).toBe(true);
    expect((await strict.status()).state).toBe('ok');
    await expect(readFile(setup.histPath)).resolves.toEqual(moved.bytes);
    await expect(stat(moved.qPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(moved.qDir)).rejects.toMatchObject({ code: 'ENOENT' });
    const rowAfter = strict.db.prepare(
      'SELECT cleanup_state, cleanup_id FROM proof_consumption_history WHERE nonce_digest = ?',
    ).get(setup.proof.nonceDigest);
    expect(rowAfter).toMatchObject({ cleanup_state: 'normal', cleanup_id: null });
    const planAfter = strict.db.prepare('SELECT state FROM cleanup_plans WHERE cleanup_id = ?').get(setup.plan.cleanupId);
    expect(planAfter?.state).toBe('aborted');
    await expect(scanAllProofNonceBindings(dataDir)).resolves.toBeTruthy();
  }, 30000);

  it('P2：rebuild 遇到 aborted cleanup quarantine 残留 -> 还原 history 文件并恢复行（不跳过丢行）', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    const setup = await setupCleanupableProof(dataDir, barrier, now, 'r8_rebuild_abort');
    const moved = await moveProofToQuarantine(dataDir, setup.plan, setup.proof.fileName);
    await barrier.abortProofCleanup({
      cleanupId: setup.plan.cleanupId, proofKey: PROOF_KEY, reason: 'crash_before_restore', now: now + 1,
    });
    await barrier.close();
    await writeFile(barrierPaths(dataDir).dbPath, 'corrupt-aborted-quarantine-db', { mode: 0o600 });
    const corrupt = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    cleanups.push(() => corrupt.close());
    expect(corrupt.isHealthy()).toBe(false);
    const scan = await collectRepairScan(dataDir, { now: now + 2, pageSize: 100 });
    const lastPage = scan.pages[scan.pages.length - 1];
    const rebuilt = await corrupt.rebuildBarrier({
      scanId: scan.scanId, pageIndex: scan.pages.length - 1, pageCount: scan.pages.length,
      prevPageDigest: lastPage.prevPageDigest, items: scan.items,
      scanProof: scan.scanProof, now: now + 2,
    });
    expect(rebuilt.result).toMatchObject({ rebuilt: true, restoredProofConsumption: 1, restoredCleanupPlans: 1 });
    expect(corrupt.isHealthy()).toBe(true);
    await expect(readFile(setup.histPath)).resolves.toEqual(moved.bytes);
    await expect(stat(moved.qPath)).rejects.toMatchObject({ code: 'ENOENT' });
    const restoredRow = corrupt.db.prepare(
      'SELECT cleanup_state, cleanup_id FROM proof_consumption_history WHERE nonce_digest = ?',
    ).get(setup.proof.nonceDigest);
    expect(restoredRow).toMatchObject({ cleanup_state: 'normal', cleanup_id: null });
    const restoredPlan = corrupt.db.prepare('SELECT state FROM cleanup_plans WHERE cleanup_id = ?').get(setup.plan.cleanupId);
    expect(restoredPlan?.state).toBe('aborted');
    await expect(corrupt.reconcileProofConsumption({ now: now + 3 })).resolves.toBeTruthy();
    await expect(scanAllProofNonceBindings(dataDir)).resolves.toBeTruthy();
  }, 30000);

  it('P2-5：cleanup planned 缺热文件必须绑定有效 quarantine/manifest（同时缺失或篡改 manifest = corrupt）', async () => {
    for (const mode of ['both-missing', 'tampered-manifest']) {
      const { dataDir } = await tempHome();
      const now = Date.now();
      const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
      const setup = await setupCleanupableProof(dataDir, barrier, now, `r8_q_${mode.replace('-', '_')}`);
      const moved = await moveProofToQuarantine(dataDir, setup.plan, setup.proof.fileName);
      if (mode === 'both-missing') {
        await rm(moved.qPath);
      } else {
        const manifestPath = join(dataDir, 'reconcile', 'cleanup-plans', `${setup.plan.cleanupId}.manifest.json`);
        const manifest = await readFile(manifestPath, 'utf8');
        await writeFile(manifestPath, manifest.replace('"candidate', '"tampered'), { mode: 0o600 });
      }
      await barrier.close();
      const strict = await openCapabilityBarrier({ dataDir, now: () => now });
      cleanups.push(() => strict.close());
      expect(strict.isHealthy()).toBe(false);
      expect(strict.warnings.has('proof_consumption_corrupt')).toBe(true);
      expect((await strict.status()).state).toBe('corrupt');
      await strict.close();
    }
  }, 30000);

  it('P1-B：recoverPendingState 非 retryable 失败归一 barrier_corrupt；coordinator.repairBarrierOnce 落入 scan+rebuild', async () => {
    const { home, dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({
      allowUnfenced: true, dataDir, now: () => now,
      fault: async (phase) => {
        if (phase === 'after-fold-journal-committed') {
          throw Object.assign(new Error('injected_after_committed'), { code: 'injected_after_committed' });
        }
      },
    });
    const scopeHash = hex('r8_commit_scope');
    const holdToken = 'hold_r8_commit';
    const entries = [{
      nonceDigest: sha256Hex('r8-commit-nonce'), attempt: 1, outcome: 'not_committed',
      evidenceHash: EVIDENCE, auditDigest: hex('r8-commit-audit'), consumedAt: now,
      scopeHash, holdToken,
    }];
    await barrier.appendSpillEntries(entries, { now });
    await expect(barrier.foldProofSpill({ mode: 'fold', now }))
      .rejects.toMatchObject({ code: 'injected_after_committed' });
    const journal = barrier.db.prepare('SELECT fold_id, state FROM fold_journal').get();
    expect(journal).toMatchObject({ state: 'committed' });
    await barrier.close();
    const ledgerPath = join(dataDir, 'reconcile', 'proof-compacted', 'folded', 'ledger.json');
    await rm(ledgerPath, { force: true });
    const strict = await openCapabilityBarrier({ dataDir, now: () => now });
    cleanups.push(() => strict.close());
    expect((await strict.status()).state).toBe('recovery_pending');
    await expect(withBarrierFence(
      async () => {},
      () => strict.recoverPendingState({ now }),
    )).rejects.toMatchObject({ code: 'barrier_corrupt' });
    expect(strict.isHealthy()).toBe(false);
    expect((await strict.status()).state).toBe('corrupt');
    expect(strict.warnings.has('proof_consumption_corrupt')).toBe(true);
    const h = await makeWorkerHarness({ home, dataDir, barrier: strict });
    const repaired = await h.coordinator.repairBarrierOnce(h.session);
    expect(repaired?.rebuilt === true || repaired?.alreadyHealthy === true).toBe(true);
  }, 30000);

  it('P1-A：malformed active_migration_journal legacy fromPath/toPath -> strict open=corrupt 且零删除/写入', async () => {
    for (const state of ['prepared', 'committed']) {
      const { dataDir } = await tempHome();
      const now = Date.now();
      const victimTarget = join(dataDir, 'victim-target.bin');
      const victimSource = join(dataDir, 'victim-source-created.bin');
      await writeFile(victimTarget, 'target-data', { mode: 0o600 });
      const targetHash = sha256Hex(Buffer.from('target-data'));
      const entries = [{
        sourceActivePathHash: hex(`r9_src_${state}`), sourceFileHash: targetHash,
        scopeHash: hex('r9_scope'), holdToken: 'hold_r9', attempt: 1,
        nonceDigest: hex('r9_nonce'), targetNamespace: 'history',
        targetPathHash: hex('r9_tgt_hash'), targetFileHash: targetHash,
        fromPath: victimSource, toPath: victimTarget,
      }];
      const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
      barrier.db.prepare(
        `INSERT INTO active_migration_journal(
          hold_token, scope_hash, attempt, barrier_generation, target_namespace,
          prepared_files_json, state, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?)`,
      ).run('hold_r9', hex('r9_scope'), 1, 1, 'history', JSON.stringify(entries), state, now, now);
      await barrier.close();
      const strict = await openCapabilityBarrier({ dataDir, now: () => now });
      cleanups.push(() => strict.close());
      expect(strict.isHealthy()).toBe(false);
      expect(strict.warnings.has('proof_consumption_corrupt')).toBe(true);
      expect((await strict.status()).state).toBe('corrupt');
      await expect(stat(victimSource)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(victimTarget, 'utf8')).resolves.toBe('target-data');
      await strict.close();
    }
  }, 30000);

  it('P1：committed refresh prepared missing/mismatched/extra/folded_checksum 篡改 fail-closed，源段与 live spill 原样', async () => {
    for (const mode of ['missing', 'mismatched', 'extra', 'folded_checksum']) {
      const { dataDir } = await tempHome();
      const now = Date.now();
      const setup = await setupRefreshCrash(dataDir, now, `r9_refresh_${mode}`);
      const targetFile = setup.preparedFiles.find((name) => name.endsWith('.json'));
      expect(targetFile).toBeTruthy();
      if (mode === 'missing') {
        await rm(join(setup.preparedDir, targetFile));
      } else if (mode === 'mismatched') {
        const original = JSON.parse(await readFile(join(setup.preparedDir, targetFile), 'utf8'));
        const alt = sealSpillRecord({
          version: 1, kind: 'proof_digest_spill', segmentSeq: original.segmentSeq,
          barrierDbId: original.barrierDbId,
          entries: [{
            ...original.entries[0],
            nonceDigest: sha256Hex('r9-alt-nonce'), auditDigest: hex('r9_alt_audit'),
          }],
          foldedWatermark: null,
        });
        await writeFile(join(setup.preparedDir, targetFile), JSON.stringify(alt), { mode: 0o600 });
      } else if (mode === 'extra') {
        const original = JSON.parse(await readFile(join(setup.preparedDir, targetFile), 'utf8'));
        const extra = sealSpillRecord({
          version: 1, kind: 'proof_digest_spill', segmentSeq: original.segmentSeq + 100,
          barrierDbId: original.barrierDbId,
          entries: [{
            ...original.entries[0],
            nonceDigest: sha256Hex('r9-extra-nonce'), auditDigest: hex('r9_extra_audit'),
          }],
          foldedWatermark: null,
        });
        await writeFile(
          join(setup.preparedDir, `${String(extra.segmentSeq).padStart(8, '0')}.json`),
          JSON.stringify(extra),
          { mode: 0o600 },
        );
      } else {
        const dbCheck = await import('node:sqlite');
        const rawDb = new dbCheck.DatabaseSync(barrierPaths(dataDir).dbPath);
        try {
          rawDb.prepare('UPDATE fold_journal SET folded_checksum = ? WHERE fold_id = ?')
            .run(hex('r9_bad_checksum'), setup.journal.fold_id);
        } finally { rawDb.close(); }
      }
      const strict = await openCapabilityBarrier({ dataDir, now: () => now });
      cleanups.push(() => strict.close());
      expect(strict.isHealthy()).toBe(false);
      expect((await strict.status()).state).toBe('recovery_pending');
      await expect(withBarrierFence(
        async () => {},
        () => strict.recoverPendingState({ now }),
      )).rejects.toMatchObject({ code: 'barrier_corrupt' });
      expect(strict.isHealthy()).toBe(false);
      expect(strict.warnings.has('proof_consumption_corrupt')).toBe(true);
      expect((await strict.status()).state).toBe('corrupt');
      const dbCheck = await import('node:sqlite');
      const rawDb = new dbCheck.DatabaseSync(barrierPaths(dataDir).dbPath, { readOnly: true });
      try {
        expect(Number(rawDb.prepare('SELECT COUNT(*) AS n FROM fold_journal').get()?.n ?? 0)).toBe(1);
      } finally { rawDb.close(); }
      const liveAfter = (await readdir(setup.spillDir)).filter((name) => /^\d{8}\.json$/.test(name)).sort();
      expect(liveAfter).toEqual(setup.liveBefore);
      for (const name of setup.liveBefore) {
        await expect(readFile(join(setup.spillDir, name))).resolves.toEqual(setup.liveBytes.get(name));
      }
      const abortedAfter = (await readdir(join(setup.spillDir, '.aborted')).catch(() => [])).sort();
      expect(abortedAfter).toEqual(setup.abortedBefore);
      await expect(readFile(setup.ledgerPath)).resolves.toEqual(setup.ledgerRaw);
      await strict.close();
    }
  }, 60000);

  it('P2-1：strict open 对随机 refresh fold_id 重算不一致直接 corrupt 且零文件改动', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const setup = await setupRefreshCrash(dataDir, now, 'r9_refresh_random_id');
    const dbCheck = await import('node:sqlite');
    const rawDb = new dbCheck.DatabaseSync(barrierPaths(dataDir).dbPath);
    try {
      rawDb.prepare('UPDATE fold_journal SET fold_id = ? WHERE fold_id = ?')
        .run(hex('r9_random_refresh_id'), setup.journal.fold_id);
    } finally { rawDb.close(); }
    const strict = await openCapabilityBarrier({ dataDir, now: () => now });
    cleanups.push(() => strict.close());
    expect(strict.isHealthy()).toBe(false);
    expect(strict.warnings.has('proof_consumption_corrupt')).toBe(true);
    expect((await strict.status()).state).toBe('corrupt');
    const liveAfter = (await readdir(setup.spillDir)).filter((name) => /^\d{8}\.json$/.test(name)).sort();
    expect(liveAfter).toEqual(setup.liveBefore);
    const abortedAfter = (await readdir(join(setup.spillDir, '.aborted')).catch(() => [])).sort();
    expect(abortedAfter).toEqual(setup.abortedBefore);
    await expect(readFile(setup.ledgerPath)).resolves.toEqual(setup.ledgerRaw);
    await expect(stat(join(setup.preparedDir, setup.preparedFiles[0]))).resolves.toBeTruthy();
  }, 30000);

  it('P2-4：aborted plan quarantine 文件存在但 proof row/nonce row 缺失 -> recovery_pending 并可恢复补行', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    const setup = await setupCleanupableProof(dataDir, barrier, now, 'r9_orphan_quarantine');
    const moved = await moveProofToQuarantine(dataDir, setup.plan, setup.proof.fileName);
    await barrier.abortProofCleanup({
      cleanupId: setup.plan.cleanupId, proofKey: PROOF_KEY, reason: 'crash_before_restore', now: now + 1,
    });
    await barrier.close();
    const dbCheck = await import('node:sqlite');
    const rawDb = new dbCheck.DatabaseSync(barrierPaths(dataDir).dbPath);
    try {
      rawDb.prepare('DELETE FROM proof_consumption_history WHERE nonce_digest = ?').run(setup.proof.nonceDigest);
      rawDb.prepare('DELETE FROM proof_nonce_digest WHERE nonce_digest = ?').run(setup.proof.nonceDigest);
    } finally { rawDb.close(); }
    const strict = await openCapabilityBarrier({ dataDir, now: () => now });
    cleanups.push(() => strict.close());
    expect(strict.isHealthy()).toBe(false);
    expect(strict.corruptReason).toBe('proof_consumption_db_file_mismatch');
    expect((await strict.status()).state).toBe('recovery_pending');
    await expect(withBarrierFence(async () => {}, () => strict.recoverPendingState({ now: now + 2 })))
      .resolves.toMatchObject({ healthy: true });
    expect(strict.isHealthy()).toBe(true);
    await expect(readFile(setup.histPath)).resolves.toEqual(moved.bytes);
    await expect(stat(moved.qPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(Number(strict.db.prepare('SELECT COUNT(*) AS n FROM proof_consumption_history').get()?.n ?? 0)).toBe(1);
    expect(Number(strict.db.prepare('SELECT COUNT(*) AS n FROM proof_nonce_digest').get()?.n ?? 0)).toBe(1);
    await expect(scanAllProofNonceBindings(dataDir)).resolves.toBeTruthy();
  }, 30000);

  it('P2：aborted plan 同目录仍有 qfile 但另一 manifest candidate 的 row/nonce/qfile 全缺失 -> strict open corrupt', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    const historyDir = join(dataDir, 'reconcile', 'proof-consumption', 'history');
    const releasedDir = barrierPaths(dataDir).releasedHistoryDir;
    await mkdir(historyDir, { recursive: true, mode: 0o700 });
    await mkdir(releasedDir, { recursive: true, mode: 0o700 });
    const proofs = [];
    for (const idx of [0, 1]) {
      const scopeHash = hex(`r10_two_scope_${idx}`);
      const holdToken = `hold_r10_${idx}`;
      const nonce = sha256Hex(`r10-nonce-${idx}`).slice(0, 32);
      const consumedAt = now - 40 * DAY_MS;
      const proof = proofRecord({ scopeHash, holdToken, nonce, consumedAt });
      await writeJsonDurable(join(historyDir, proof.fileName), proof.record);
      const releaseIdHash = barrierReleaseIdHash({
        barrierDbId: barrier.barrierDbId, scopeHash, oldRequestId: proof.record.oldRequestId,
        holdToken, attempt: 1,
      });
      await writeJsonDurable(join(releasedDir, `${releaseIdHash}.json`), {
        version: 1, kind: 'barrier_release', releaseIdHash, barrierDbId: barrier.barrierDbId,
        scopeHash, oldRequestId: proof.record.oldRequestId, holdToken, attempt: 1,
        outcome: 'not_committed', phase: 'reintent-prepare', evidenceHash: EVIDENCE,
        releaseReason: 'restore_active_retry', releaseEvidenceHash: hex(`r10_rel_${idx}`),
        releasedAt: consumedAt, barrierGeneration: 1,
      });
      proofs.push(proof);
    }
    await barrier.reconcileProofConsumption({ now });
    const planned = await barrier.planProofCleanup({ proofKey: PROOF_KEY, now });
    expect(planned.plan.manifest.candidates).toHaveLength(2);
    const plan = planned.plan;
    for (const proof of proofs) await moveProofToQuarantine(dataDir, plan, proof.fileName);
    await barrier.abortProofCleanup({
      cleanupId: plan.cleanupId, proofKey: PROOF_KEY, reason: 'crash_before_restore', now: now + 1,
    });
    await barrier.close();
    const missing = proofs[0];
    await rm(join(dataDir, 'reconcile', 'proof-consumption', '.quarantine', plan.cleanupId, missing.fileName));
    const dbCheck = await import('node:sqlite');
    const rawDb = new dbCheck.DatabaseSync(barrierPaths(dataDir).dbPath);
    try {
      rawDb.prepare('DELETE FROM proof_consumption_history WHERE nonce_digest = ?').run(missing.nonceDigest);
      rawDb.prepare('DELETE FROM proof_nonce_digest WHERE nonce_digest = ?').run(missing.nonceDigest);
    } finally { rawDb.close(); }
    const strict = await openCapabilityBarrier({ dataDir, now: () => now });
    cleanups.push(() => strict.close());
    expect(strict.isHealthy()).toBe(false);
    expect(strict.warnings.has('proof_consumption_corrupt')).toBe(true);
    expect((await strict.status()).state).toBe('corrupt');
  }, 30000);

  it('P2：aborted quarantine 仅含 .tmp/非 json 残片 -> 单次 fenced recover 清理目录后 strict reopen healthy', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    const setup = await setupCleanupableProof(dataDir, barrier, now, 'r10_temp_fragment');
    await barrier.abortProofCleanup({
      cleanupId: setup.plan.cleanupId, proofKey: PROOF_KEY, reason: 'abort_no_move', now: now + 1,
    });
    const qDir = join(dataDir, 'reconcile', 'proof-consumption', '.quarantine', setup.plan.cleanupId);
    await mkdir(qDir, { recursive: true, mode: 0o700 });
    await writeFile(join(qDir, '.tmp-fragment'), 'x', { mode: 0o600 });
    await writeFile(join(qDir, 'notes.txt'), 'x', { mode: 0o600 });
    await barrier.close();
    const strict = await openCapabilityBarrier({ dataDir, now: () => now });
    cleanups.push(() => strict.close());
    expect(strict.isHealthy()).toBe(false);
    expect(strict.corruptReason).toBe('proof_consumption_db_file_mismatch');
    expect((await strict.status()).state).toBe('recovery_pending');
    await expect(withBarrierFence(async () => {}, () => strict.recoverPendingState({ now: now + 2 })))
      .resolves.toMatchObject({ healthy: true });
    expect(strict.isHealthy()).toBe(true);
    await expect(stat(qDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await strict.close();
    const reopenedStrict = await openCapabilityBarrier({ dataDir, now: () => now });
    cleanups.push(() => reopenedStrict.close());
    expect(reopenedStrict.isHealthy()).toBe(true);
    expect((await reopenedStrict.status()).state).toBe('ok');
  }, 30000);

  it('P2：marker 有效但 cleanup manifest barrierDbId 不一致 -> rebuild fail-closed 且旧 DB 未 rename', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    const setup = await setupCleanupableProof(dataDir, barrier, now, 'r10_marker_mismatch');
    await moveProofToQuarantine(dataDir, setup.plan, setup.proof.fileName);
    await barrier.abortProofCleanup({
      cleanupId: setup.plan.cleanupId, proofKey: PROOF_KEY, reason: 'crash_before_restore', now: now + 1,
    });
    await barrier.close();
    const otherDbId = `bdi_${'b'.repeat(64)}`;
    await writeJsonDurable(barrierPaths(dataDir).markerPath, {
      version: 1, kind: 'barrier_initialized', barrierDbId: otherDbId, createdAt: now,
    });
    const corrupt = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    cleanups.push(() => corrupt.close());
    expect(corrupt.isHealthy()).toBe(false);
    const dbBefore = await readFile(barrierPaths(dataDir).dbPath);
    const scan = await collectRepairScan(dataDir, { now: now + 2, pageSize: 100 });
    const lastPage = scan.pages[scan.pages.length - 1];
    await expect(corrupt.rebuildBarrier({
      scanId: scan.scanId, pageIndex: scan.pages.length - 1, pageCount: scan.pages.length,
      prevPageDigest: lastPage.prevPageDigest, items: scan.items,
      scanProof: scan.scanProof, now: now + 2,
    })).rejects.toMatchObject({ code: 'barrier_repair_evidence_invalid' });
    await expect(readFile(barrierPaths(dataDir).dbPath)).resolves.toEqual(dbBefore);
    const reconcileEntries = await readdir(barrierPaths(dataDir).reconcileDir);
    expect(reconcileEntries.some((name) => name.includes('.corrupt-'))).toBe(false);
  }, 30000);

  it('P2-3：compaction abort 清理 chunk；残留 chunk 在 recover/rebuild/失败重试均清理并还原源文件', async () => {
    for (const mode of ['recover', 'rebuild', 'rebuild-retry']) {
      const { dataDir } = await tempHome();
      const now = Date.now();
      const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
      const scopeHash = hex('r9_compact_scope');
      const holdToken = 'hold_r9_compact';
      const proof = proofRecord({
        scopeHash, holdToken, nonce: sha256Hex('r9-compact-nonce').slice(0, 32), consumedAt: now - 40 * DAY_MS,
      });
      const historyDir = join(dataDir, 'reconcile', 'proof-consumption', 'history');
      await mkdir(historyDir, { recursive: true, mode: 0o700 });
      const histPath = join(historyDir, proof.fileName);
      await writeJsonDurable(histPath, proof.record);
      await barrier.reconcileProofConsumption({ now });
      const planned = await barrier.planProofCompaction({ proofKey: PROOF_KEY, now });
      expect(planned.plan).not.toBeNull();
      const plan = planned.plan;
      const qDir = join(dataDir, 'reconcile', 'proof-consumption', '.quarantine', plan.cleanupId);
      await mkdir(qDir, { recursive: true, mode: 0o700 });
      const movedBytes = await readFile(histPath);
      const qPath = join(qDir, proof.fileName);
      await writeFile(qPath, movedBytes, { mode: 0o600 });
      await rm(histPath);
      const target = plan.chunkTargets[0];
      const chunkRecord = sealCompactedChunk({
        version: 1, kind: 'proof_compacted', chunkSeq: target.chunkSeq, chunkCount: target.chunkSeq,
        hostHash: target.hostHash, scopeHash: target.scopeHash, holdToken: target.holdToken,
        cleanupId: plan.cleanupId, cleanupManifestHash: plan.manifest.manifestHash,
        tier: 'history',
        entries: [{
          nonceDigest: proof.record.nonceDigest, attempt: 1, outcome: proof.record.outcome,
          evidenceHash: proof.record.evidenceHash, auditDigest: proof.record.auditDigest,
          consumedAt: proof.record.consumedAt,
        }],
      });
      const chunkPath = join(
        dataDir, 'reconcile', 'proof-compacted',
        `${target.hostHash}-${String(target.chunkSeq).padStart(8, '0')}.json`,
      );
      await mkdir(join(dataDir, 'reconcile', 'proof-compacted'), { recursive: true, mode: 0o700 });
      await writeFile(chunkPath, JSON.stringify(chunkRecord), { mode: 0o600 });
      await barrier.abortProofCleanup({
        cleanupId: plan.cleanupId, proofKey: PROOF_KEY, reason: 'crash_before_restore', now: now + 1,
      });
      // abortProofCleanup 自身在提交前清理 manifest chunkTargets；此处再写回以模拟旧残留/崩溃窗口。
      await expect(stat(chunkPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await writeFile(chunkPath, JSON.stringify(chunkRecord), { mode: 0o600 });
      await barrier.close();
      if (mode === 'recover') {
        const strict = await openCapabilityBarrier({ dataDir, now: () => now });
        cleanups.push(() => strict.close());
        expect((await strict.status()).state).toBe('recovery_pending');
        await expect(withBarrierFence(async () => {}, () => strict.recoverPendingState({ now: now + 2 })))
          .resolves.toMatchObject({ healthy: true });
        await expect(readFile(histPath)).resolves.toEqual(movedBytes);
        await expect(stat(qPath)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(stat(chunkPath)).rejects.toMatchObject({ code: 'ENOENT' });
      } else {
        await writeFile(barrierPaths(dataDir).dbPath, 'corrupt-compaction-chunk-db', { mode: 0o600 });
        let failRebuildOnce = mode === 'rebuild-retry';
        const corrupt = await openCapabilityBarrier({
          allowUnfenced: true, dataDir, now: () => now,
          fault: async (phase) => {
            if (failRebuildOnce && phase === 'after-rebuild-chunks-cleaned') {
              failRebuildOnce = false;
              throw Object.assign(new Error('injected_rebuild_retry'), { code: 'injected_rebuild_retry' });
            }
          },
        });
        cleanups.push(() => corrupt.close());
        if (mode === 'rebuild-retry') {
          const scan1 = await collectRepairScan(dataDir, { now: now + 2, pageSize: 100 });
          const lastPage1 = scan1.pages[scan1.pages.length - 1];
          await expect(corrupt.rebuildBarrier({
            scanId: scan1.scanId, pageIndex: scan1.pages.length - 1, pageCount: scan1.pages.length,
            prevPageDigest: lastPage1.prevPageDigest, items: scan1.items,
            scanProof: scan1.scanProof, now: now + 2,
          })).rejects.toMatchObject({ code: 'injected_rebuild_retry' });
          // chunk 已在失败前删除；重试必须以新的 canonical roots 重新扫描并成功。
          await expect(stat(chunkPath)).rejects.toMatchObject({ code: 'ENOENT' });
        }
        const scan = await collectRepairScan(dataDir, { now: now + 2, pageSize: 100 });
        const lastPage = scan.pages[scan.pages.length - 1];
        const rebuilt = await corrupt.rebuildBarrier({
          scanId: scan.scanId, pageIndex: scan.pages.length - 1, pageCount: scan.pages.length,
          prevPageDigest: lastPage.prevPageDigest, items: scan.items,
          scanProof: scan.scanProof, now: now + 2,
        });
        expect(rebuilt.result).toMatchObject({ rebuilt: true });
        expect(corrupt.isHealthy()).toBe(true);
        await expect(readFile(histPath)).resolves.toEqual(movedBytes);
        await expect(stat(qPath)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(stat(chunkPath)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(scanAllProofNonceBindings(dataDir)).resolves.toBeTruthy();
      }
    }
  }, 60000);

  it('P2：marker 无效且 DB 损坏 rebuild 保留旧 barrierDbId，cleanup manifest 绑定可继续校验', async () => {
    const { dataDir } = await tempHome();
    const now = Date.now();
    const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    const oldDbId = barrier.barrierDbId;
    const setup = await setupCleanupableProof(dataDir, barrier, now, 'r9_rebuild_db_id');
    const moved = await moveProofToQuarantine(dataDir, setup.plan, setup.proof.fileName);
    await barrier.abortProofCleanup({
      cleanupId: setup.plan.cleanupId, proofKey: PROOF_KEY, reason: 'crash_before_restore', now: now + 1,
    });
    await barrier.close();
    await writeFile(barrierPaths(dataDir).markerPath, '{bad-marker', { mode: 0o600 });
    await writeFile(barrierPaths(dataDir).dbPath, 'corrupt-marker-db', { mode: 0o600 });
    const corrupt = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => now });
    cleanups.push(() => corrupt.close());
    expect(corrupt.isHealthy()).toBe(false);
    const scan = await collectRepairScan(dataDir, { now: now + 2, pageSize: 100 });
    const lastPage = scan.pages[scan.pages.length - 1];
    const rebuilt = await corrupt.rebuildBarrier({
      scanId: scan.scanId, pageIndex: scan.pages.length - 1, pageCount: scan.pages.length,
      prevPageDigest: lastPage.prevPageDigest, items: scan.items,
      scanProof: scan.scanProof, now: now + 2,
    });
    expect(rebuilt.result).toMatchObject({ rebuilt: true });
    expect(corrupt.isHealthy()).toBe(true);
    expect(corrupt.barrierDbId).toBe(oldDbId);
    await expect(corrupt.reconcileProofConsumption({ now: now + 3 })).resolves.toBeTruthy();
    await expect(readFile(setup.histPath)).resolves.toEqual(moved.bytes);
    const plan = corrupt.db.prepare('SELECT state FROM cleanup_plans WHERE cleanup_id = ?').get(setup.plan.cleanupId);
    expect(plan?.state).toBe('aborted');
  }, 30000);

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
    const invalidConflictPath = join(dataDir, 'reconcile', 'conflicts', 'bad-conflict.json');
    await writeFile(invalidConflictPath, JSON.stringify({
      version: 1, conflictId: '../evil', state: 'conflict_terminal', createdAt: 1, updatedAt: 1,
    }), { mode: 0o600 });
    const wrongDonePath = join(dataDir, 'reconcile', 'done', 'wrong-name.json');
    await writeFile(wrongDonePath, JSON.stringify({
      version: 1, kind: 'reconcile_job_done', jobId: `rj_${'a'.repeat(32)}`, status: 'done', expiresAt: 1,
    }), { mode: 0o600 });
    const cleanup = await store.cleanup(now + 60 * 24 * 60 * 60 * 1000);
    expect(cleanup.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'conflict_id_invalid', file: 'bad-conflict.json' }),
      expect.objectContaining({ code: 'done_filename_mismatch', file: 'wrong-name.json' }),
    ]));
    await expect(stat(invalidConflictPath)).resolves.toBeTruthy();
    await expect(stat(wrongDonePath)).resolves.toBeTruthy();
    const { job: rescheduleTarget } = await store.createOrGetJob({
      kind: 'ambiguous', scopeHash: hex('r10_job_scope'), evidenceHash: hex('r10_job_ev'),
    });
    const rescheduleLease = await store.leaseJob({
      jobId: rescheduleTarget.jobId, owner: 'coord-r10', ownerToken: 'owner_r10',
      pid: process.pid, processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
      now, leaseMs: 30_000,
    });
    await store.rescheduleJob({
      jobId: rescheduleTarget.jobId, ownerToken: 'owner_r10', fencingToken: rescheduleLease.fencingToken,
      code: 'proof_consumption_corrupt', retryable: true, notBefore: now + 1000,
      barrierRepairRequired: true, now,
    });
    const rescheduledJob = JSON.parse(
      await readFile(join(dataDir, 'reconcile', 'jobs', `${rescheduleTarget.jobId}.json`), 'utf8'),
    );
    expect(rescheduledJob.lastError).toMatchObject({
      code: 'proof_consumption_corrupt', retryable: true, barrierRepairRequired: true,
    });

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
