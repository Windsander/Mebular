import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCapabilityBarrier, listReleaseAudits } from '../../packages/mcp/src/reconcile-barrier.mjs';
import { ReconcileSupervisor } from '../../packages/mcp/src/reconcile-supervisor.mjs';
import { ReconcileCoordinator, loadOutboxModules } from '../../packages/mcp/src/reconcile-coordinator.mjs';
import { canonicalJson, sha256Hex, writeJsonDurable } from '../../packages/mcp/src/reconcile-safe-lock.mjs';
import { maintenancePaths } from '../../packages/mcp/src/reconcile-maintenance.mjs';

const cleanups = [];
async function tempHome() {
  const home = await mkdtemp(join(tmpdir(), 'c21-round3-'));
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

function hex(label) { return sha256Hex(`round3-${label}`); }

async function makeSessionLock(dataDir, token, overrides = {}) {
  const current = Date.now();
  const session = {
    ownerToken: 'maint_harness',
    epoch: 1,
    sessionId: 'ses_harness',
    pid: process.pid,
    processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
    workerTokenHash: sha256Hex(token),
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

async function setupHarness({ tokenId = 'tok_0123456789abcdef' } = {}) {
  const { home, dataDir } = await tempHome();
  const barrier = await openCapabilityBarrier({ allowUnfenced: true, dataDir, now: () => Date.now() });
  cleanups.push(() => barrier.close().catch(() => undefined));
  const storage = {
    nodes: [],
    events: [],
    listNodes: async () => storage.nodes,
    listEvents: async () => storage.events,
    getCoordinator: () => ({ withWriteLock: async (fn) => fn() }),
  };
  const token = 'w'.repeat(64);
  const { session, lock } = await makeSessionLock(dataDir, token);
  const supervisor = new ReconcileSupervisor({
    home, dataDir, now: () => Date.now(),
    getApp: () => ({ storage }),
    capability: { barrier: () => barrier, tokenId: () => tokenId },
    sidecarSupervisor: null,
  });
  const child = { exitCode: null, connected: false, send() {}, kill() {} };
  supervisor.child = child;
  supervisor.childPid = process.pid;
  supervisor.workerToken = token;
  const proofKey = Buffer.alloc(32, 7);
  supervisor.proofKey = proofKey;
  const coordinator = new ReconcileCoordinator({
    dataDir, home, now: () => Date.now(), proofKey,
    ipc: {
      request: async (method, payload) => {
        try {
          const result = await supervisor.handleRequest(method, payload, child, token);
          return { ok: true, result };
        } catch (error) {
          return { ok: false, error: { code: error?.code ?? 'supervisor_error', retryable: error?.retryable === true } };
        }
      },
    },
  });
  cleanups.push(async () => { supervisor.child = null; supervisor.workerToken = null; });
  return { home, dataDir, barrier, storage, supervisor, coordinator, session, lock, proofKey, token, tokenId };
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

describe('C2.1 round3: legacy scope migration, late authority commit intent rebind, audit-recovery raw intent cleanup', () => {
  it('P1-1：pre-upgrade legacy outbox item 无 capabilityScope -> supervisor tokenId 权威派生/持久迁移后正常 settle/release（非 old_scope_unresolvable）', async () => {
    const h = await setupHarness();
    const id = 'ob_legacy_r3';
    const requestId = 'legacy_key_r3';
    const body = { actor: { agentId: 'opencode' }, items: [{ clientItemId: 'c1', kind: 'fact' }] };
    const item = {
      ...itemFor(id, requestId, body, { kind: 'record' }),
      ambiguousUnresolved: { code: 'timeout', at: Date.now(), possibleCommit: true },
    };
    await writeJsonDurable(join(h.dataDir, 'outbox', `${id}.json`), item);
    const expectedScope = sha256Hex(canonicalJson({
      v: 1, scope: 'capability-idempotency', tokenId: h.tokenId, route: 'write', key: requestId,
    }));
    h.storage.nodes = [{
      id: 'node_legacy_r3',
      metadata: { idempotency: { scopeHash: expectedScope, requestHash: sha256Hex(canonicalJson(body)) } },
    }];
    const store = await h.coordinator.ensureJobStore();
    const { job } = await store.createOrGetJob({
      kind: 'ambiguous', scopeHash: null, lineageRootId: id, evidenceHash: hex('legacy_ev'),
    });
    const result = await h.coordinator.runJobWithRetry(job, h.session);
    expect(result.status).toBe('settled');
    const jobAfter = await store.readJob(job.jobId);
    expect(jobAfter.status).toBe('done');
    await expect(stat(join(h.dataDir, 'outbox', `${id}.json`))).rejects.toMatchObject({ code: 'ENOENT' });
    const audits = await listReleaseAudits(h.dataDir);
    expect(audits.some((audit) => audit.releaseReason === 'settled_committed'
      && audit.scopeHash === expectedScope && audit.oldRequestId === requestId)).toBe(true);
  });

  it('P1-F：late authority commit 后 adopt proof E1/committed 绑定写回 durable intent（definition unchanged），完成 authority_committed 不反复冲突', async () => {
    const h = await setupHarness();
    const { workerHost, reintent } = await loadOutboxModules();
    const host = workerHost.createOutboxWorkerHost({ dataDir: h.dataDir, now: () => Date.now() });
    await host.init();
    const scopeHash = hex('late_scope');
    const oldReq = 'late_req_r3';
    const body = { actor: { agentId: 'opencode' }, items: [{ clientItemId: 'late-c1', kind: 'fact' }] };
    const old = itemFor('ob_late_r3', oldReq, body, {
      capabilityScope: {
        v: 1, scopeHash, route: 'write', requestId: oldReq,
        bodyHash: sha256Hex(canonicalJson(body)), tokenId: h.tokenId,
      },
    });
    await writeJsonDurable(join(h.dataDir, 'outbox', `${old.id}.json`), old);
    const now = Date.now();
    const raw = await reintent.writePreparedReintentIntent(host, {
      oldItem: old, reason: 'state_unknown', now,
    }, { now });
    const E0 = 'd'.repeat(64);
    const holdToken = 'hold_late_r3';
    const intendedHold = {
      holdToken, scopeHash, oldRequestId: oldReq, evidenceHash: E0,
      outcome: 'not_committed', phase: 'reintent-prepare',
      reintentKey: raw.reintentKey, oldLineageRootId: old.id, oldRoot: old.id, attempt: 1,
      boundWorker: {
        ownerToken: h.session.ownerToken, epoch: h.session.epoch, sessionId: h.session.sessionId,
        pid: h.session.pid, startTime: h.session.processStartTime, workerTokenHash: h.session.workerTokenHash,
      },
      updatedAt: now,
    };
    await reintent.installReintentFinalHold(host, old.id, {
      settlementHold: intendedHold, oldScopeHash: scopeHash, oldRequestId: oldReq,
    }, { now, expectedReintentKey: raw.reintentKey });
    await reintent.runReintentS1(host, old.id, { now });
    const intentAfterS1 = await reintent.readReintentIntent(host.root, old.id);
    expect(intentAfterS1.status).toBe('old-retired');
    const expectedRequestHash = sha256Hex(canonicalJson(intentAfterS1.old.oldSnapshot.body));
    // late commit：旧请求在 S0/S1 之后才在权威存储提交
    h.storage.nodes = [{
      id: 'node_late_r3',
      metadata: { idempotency: { scopeHash, requestHash: expectedRequestHash } },
    }];
    await h.barrier.installHold({
      scopeHash, oldRequestId: oldReq, holdToken, state: 'active',
      outcome: 'not_committed', evidenceIds: [], evidenceHashes: [], evidenceHash: E0,
      phase: 'reintent-old-retired', reintentKey: raw.reintentKey, oldLineageRootId: old.id,
      ownerToken: h.session.ownerToken, workerEpoch: h.session.epoch, workerPid: h.session.pid,
      workerStartTime: h.session.processStartTime, workerTokenHash: h.session.workerTokenHash,
      workerSession: h.session.sessionId, attempt: 1, now, expiresAt: now + 300_000,
    });
    const store = await h.coordinator.ensureJobStore();
    const { job } = await store.createOrGetJob({
      kind: 'ambiguous', scopeHash, lineageRootId: old.id, evidenceHash: hex('late_ev'),
    });
    const result = await h.coordinator.runJobWithRetry(job, h.session);
    expect(result.status).toBe('settled');
    expect(result.authorityCommitted).toBe(true);
    const jobAfter = await store.readJob(job.jobId);
    expect(jobAfter.status).toBe('done');
    expect(await reintent.readReintentIntent(host.root, old.id)).toBeNull();
    const done = await reintent.readReintentDone({ reconcileRoot: host.reconcileRoot }, raw.reintentKey);
    expect(done).toMatchObject({ outcome: 'authority_committed', settledCommitted: true });
    expect(await h.barrier.findActiveHold({ scopeHash, oldRequestId: oldReq })).toBeNull();
    const audits = await listReleaseAudits(h.dataDir);
    expect(audits.some((a) => a.releaseReason === 'settled_committed' && a.scopeHash === scopeHash)).toBe(true);
  });

  it('P1-G：active leaf 已删但 settle_audit committed + raw intent 残留 -> audit recovery 完成 done/删除 raw intent 并释放 barrier', async () => {
    const h = await setupHarness();
    const { workerHost, reintent } = await loadOutboxModules();
    const host = workerHost.createOutboxWorkerHost({ dataDir: h.dataDir, now: () => Date.now() });
    await host.init();
    const scopeHash = hex('audit_rec_scope');
    const oldReq = 'audit_rec_req';
    const body = { actor: { agentId: 'opencode' }, items: [{ clientItemId: 'audit-c1', kind: 'fact' }] };
    const old = itemFor('ob_audit_rec', oldReq, body, {
      capabilityScope: {
        v: 1, scopeHash, route: 'write', requestId: oldReq,
        bodyHash: sha256Hex(canonicalJson(body)), tokenId: h.tokenId,
      },
    });
    await writeJsonDurable(join(h.dataDir, 'outbox', `${old.id}.json`), old);
    const now = Date.now();
    const raw = await reintent.writePreparedReintentIntent(host, {
      oldItem: old, reason: 'state_unknown', now,
    }, { now });
    const E = 'd'.repeat(64);
    const AD = hex('audit_rec_digest');
    const holdToken = 'hold_audit_rec';
    const intendedHold = {
      holdToken, scopeHash, oldRequestId: oldReq, evidenceHash: E,
      outcome: 'committed', phase: 'reintent-authority-committed',
      reintentKey: raw.reintentKey, oldLineageRootId: old.id, oldRoot: old.id, attempt: 1,
      boundWorker: {
        ownerToken: h.session.ownerToken, epoch: h.session.epoch, sessionId: h.session.sessionId,
        pid: h.session.pid, startTime: h.session.processStartTime, workerTokenHash: h.session.workerTokenHash,
      },
      updatedAt: now,
    };
    await reintent.installReintentFinalHold(host, old.id, {
      settlementHold: intendedHold, oldScopeHash: scopeHash, oldRequestId: oldReq,
    }, { now, expectedReintentKey: raw.reintentKey });
    // 模拟 crash：active pending leaf 已被 committed settle 删除，before done/raw 清理
    await rm(host.pathFor(old.id), { force: true });
    await mkdir(join(h.dataDir, 'reconcile', 'done'), { recursive: true, mode: 0o700 });
    await writeJsonDurable(join(h.dataDir, 'reconcile', 'done', `settled-${sha256Hex(`active:${old.id}`)}.json`), {
      v: 1, kind: 'settle_audit', location: { area: 'active', itemId: old.id }, itemId: old.id,
      scopeHash, oldRequestId: oldReq, holdToken, attempt: 1, outcome: 'committed',
      evidenceHash: E, proofNonce: 'nonce', proofAttempt: 1, auditDigest: AD,
      outcomeKind: 'authority_committed', at: now,
    });
    await h.barrier.installHold({
      scopeHash, oldRequestId: oldReq, holdToken, state: 'active',
      outcome: 'committed', evidenceIds: [], evidenceHashes: [], evidenceHash: E,
      phase: 'reintent-authority-committed', reintentKey: raw.reintentKey, oldLineageRootId: old.id,
      ownerToken: h.session.ownerToken, workerEpoch: h.session.epoch, workerPid: h.session.pid,
      workerStartTime: h.session.processStartTime, workerTokenHash: h.session.workerTokenHash,
      workerSession: h.session.sessionId, attempt: 1, now, expiresAt: now + 300_000,
    });
    const store = await h.coordinator.ensureJobStore();
    const { job } = await store.createOrGetJob({
      kind: 'ambiguous', scopeHash, lineageRootId: old.id, evidenceHash: hex('audit_rec_ev'),
    });
    const result = await h.coordinator.runJobWithRetry(job, h.session);
    expect(result).toMatchObject({ status: 'settled', recoveredFromAudit: true });
    const jobAfter = await store.readJob(job.jobId);
    expect(jobAfter.status).toBe('done');
    expect(await reintent.readReintentIntent(host.root, old.id)).toBeNull();
    const done = await reintent.readReintentDone({ reconcileRoot: host.reconcileRoot }, raw.reintentKey);
    expect(done).toMatchObject({ outcome: 'authority_committed', settledCommitted: true, auditDigest: AD });
    expect(await h.barrier.findActiveHold({ scopeHash, oldRequestId: oldReq })).toBeNull();
    const audits = await listReleaseAudits(h.dataDir);
    expect(audits.some((a) => a.releaseReason === 'settled_committed' && a.scopeHash === scopeHash)).toBe(true);
  });
  it('P1：terminal retry 校验 summary schema/key/root/hashes/digest；篡改摘要拒绝释放/删 raw；正确摘要幂等归档删 raw；recoverable raw 不删', async () => {
    const h = await setupHarness();
    const { workerHost, reintent } = await loadOutboxModules();
    const host = workerHost.createOutboxWorkerHost({ dataDir: h.dataDir, now: () => Date.now() });
    await host.init();
    const body = { actor: { agentId: 'opencode' }, items: [{ clientItemId: 'term-c1', kind: 'fact' }] };
    const old = itemFor('ob_term_auth', 'term_req', body, {});
    await writeJsonDurable(join(h.dataDir, 'outbox', `${old.id}.json`), old);
    const now = Date.now();
    const raw = await reintent.writePreparedReintentIntent(host, { oldItem: old, reason: 'state_unknown', now }, { now });
    const intent = await reintent.updateReintentIntent(host, raw.oldLineageRootId, (cur) => ({
      ...cur,
      status: 'conflict_terminal',
      lastError: { code: 'idempotency_conflict', at: now, retryable: false },
    }), { now });
    const summaryPath = reintent.reintentTerminalSummaryPath(host.root, intent.reintentKey);
    await mkdir(join(h.dataDir, 'outbox', 'reintent-terminal'), { recursive: true, mode: 0o700 });
    // tampered valid-schema summary: hashes/oldLeafId 与 intent 不一致
    const tampered = {
      version: 1, kind: 'reintent_terminal_summary', reintentKey: intent.reintentKey,
      oldLineageRootId: intent.oldLineageRootId, oldLeafId: 'ob_wrong_leaf', oldLeafStateBefore: 'active',
      newId: intent.new.id, status: 'conflict_terminal', reason: 'idempotency_conflict',
      terminalAt: now, protectionUntil: now + 30 * 24 * 60 * 60 * 1000,
      hashes: { oldSnapshotHash: hex('wrong-old'), newBodyHash: intent.new.bodyHash, definitionDigest: hex('wrong-def') },
    };
    await writeJsonDurable(summaryPath, tampered);
    const badRun = await h.coordinator.retryTerminalArchives(h.session);
    expect(badRun.archived).toBe(0);
    expect(badRun.full).toBe(false);
    expect(await reintent.readReintentIntent(host.root, old.id)).not.toBeNull();
    expect(JSON.parse(await readFile(summaryPath, 'utf8'))).toMatchObject({ oldLeafId: 'ob_wrong_leaf' });
    // tampered JSON shape（非 canonical 内容）同样拒绝
    await writeFile(summaryPath, ` ${JSON.stringify({ ...tampered })}`, { mode: 0o600 });
    expect((await h.coordinator.retryTerminalArchives(h.session)).archived).toBe(0);
    expect(await reintent.readReintentIntent(host.root, old.id)).not.toBeNull();
    // 正确 summary -> 归档/删 raw/清理 leaf
    const correct = {
      version: 1, kind: 'reintent_terminal_summary', reintentKey: intent.reintentKey,
      oldLineageRootId: intent.oldLineageRootId, oldLeafId: intent.old.leafId,
      oldLeafStateBefore: intent.old.leafStateBefore, newId: intent.new.id,
      status: 'conflict_terminal', reason: 'idempotency_conflict',
      terminalAt: intent.updatedAt, protectionUntil: now + 30 * 24 * 60 * 60 * 1000,
      hashes: {
        oldSnapshotHash: reintent.oldSnapshotHashOf(intent.old.oldSnapshot),
        newBodyHash: intent.new.bodyHash,
        definitionDigest: reintent.definitionDigestOf(intent.old.oldSnapshot),
      },
    };
    await writeJsonDurable(summaryPath, correct);
    const goodRun = await h.coordinator.retryTerminalArchives(h.session);
    expect(goodRun.archived).toBe(1);
    expect(await reintent.readReintentIntent(host.root, old.id)).toBeNull();
    expect(await readFile(summaryPath, 'utf8')).toBe(JSON.stringify(correct));
  });
});
