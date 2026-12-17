import { describe, it, expect } from '@jest/globals';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { BoundedOutbox, SidecarLocalLayer } from '../../src/sidecar/local-layer.js';
import { readJsonFile, writeJsonAtomic } from '../../src/sidecar/atomic-json.js';
import { cleanupDependencies } from '../../src/sidecar/outbox/replay.js';
import {
  archiveReintentTerminalSummary,
  cleanupTerminalArchive,
  deadCleanupProtection,
  definitionDigestOf,
  expectedReintentIntent,
  installReintentFinalHold,
  isTerminalArchiveFull,
  itemMatchesIntendedNew,
  itemMatchesOldSnapshot,
  listReintentIntents,
  markReintentAbCommitted,
  oldSnapshotHashOf,
  planReintentIntent,
  readReintentDone,
  readReintentIntent,
  recoverReintentsUnderMutationLock,
  reintentOpDataForIntent,
  reintentTerminalSummaryPath,
  runReintentS1,
  runReintentS3,
  runReintentS4,
  setReintentInstallingHold,
  terminalArchiveFullMarkerPath,
  updateReintentIntent,
  writePreparedReintentIntent,
  writeProtectedRecord,
  type ReintentSettlementHoldFinal,
} from '../../src/sidecar/outbox/reintent.js';
import {
  applyReconcileHold,
  buildReconcileHold,
  proofConsumptionFilePath,
  settleAuditPath,
  settleReconcileHold,
  signReconcileProof,
  verifyReconcileProofMac,
  type ReconcileProof,
  type SettleReconcileHoldInput,
} from '../../src/sidecar/outbox/reconcile-hold.js';
import type { OutboxItem } from '../../src/sidecar/outbox/types.js';

const NOW = 1_700_000_000_000;
const SCOPE = 'a'.repeat(64);
const EVIDENCE = 'd'.repeat(64);
const WORKER_TOKEN_HASH = 'c'.repeat(64);
const SESSION = 'ses_worker_1';
const PROOF_KEY = Buffer.alloc(32, 7);

function sha(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function makeItem(overrides: Partial<OutboxItem> = {}): OutboxItem {
  const id = overrides.id ?? 'ob_old';
  return {
    version: 1,
    id,
    requestId: overrides.requestId ?? 'req_old',
    endpoint: '/write',
    method: 'POST',
    body: { item: 'sentinel-SECRET-BODY-xyz' },
    createdAt: NOW - 50_000,
    expiresAt: NOW + 30 * 24 * 60 * 60 * 1000,
    attempts: 1,
    lastAttemptAt: NOW - 10_000,
    lastError: null,
    lineageRootId: id,
    generation: 0,
    splitDepth: 0,
    parentId: null,
    state: 'active',
    meta: {
      capabilityScope: { v: 1, scopeHash: SCOPE, route: 'write', requestId: 'req_old', bodyHash: 'b'.repeat(64), tokenId: 'tok_0123456789abcdef' },
    },
    ...overrides,
  };
}

async function makeHost() {
  const home = await mkdtemp(join(tmpdir(), 'mebular-c21-reintent-'));
  const root = join(home, 'outbox');
  const deadRoot = join(root, 'dead');
  const outbox = new BoundedOutbox({ root, deadRoot, now: () => NOW });
  await outbox.init();
  const host = outbox as unknown as import('../../src/sidecar/outbox/host.js').OutboxHost;
  return { home, root, deadRoot, outbox, host, cleanup: () => rm(home, { recursive: true, force: true }) };
}

async function writeActive(root: string, item: OutboxItem) {
  await writeJsonAtomic(join(root, `${item.id}.json`), item);
}

async function writeDead(deadRoot: string, item: OutboxItem) {
  await writeJsonAtomic(join(deadRoot, `${item.id}.json`), item);
}

function makeProof(overrides: Partial<ReconcileProof> & { now?: number } = {}): ReconcileProof {
  const now = overrides.now ?? NOW;
  const body = {
    v: 1 as const,
    holdToken: overrides.holdToken ?? 'hold_1',
    scopeHash: overrides.scopeHash ?? SCOPE,
    oldRequestId: overrides.oldRequestId ?? 'req_old',
    ...(overrides.oldLineageRootId ? { oldLineageRootId: overrides.oldLineageRootId } : {}),
    ...(overrides.reintentKey ? { reintentKey: overrides.reintentKey } : {}),
    workerEpoch: overrides.workerEpoch ?? 1,
    workerPid: overrides.workerPid ?? process.pid,
    workerStartTime: overrides.workerStartTime ?? 1,
    workerSession: overrides.workerSession ?? SESSION,
    workerTokenHash: overrides.workerTokenHash ?? WORKER_TOKEN_HASH,
    attempt: overrides.attempt ?? 1,
    outcome: overrides.outcome ?? 'committed',
    evidenceHash: overrides.evidenceHash ?? EVIDENCE,
    leaseUntil: overrides.leaseUntil ?? now + 60_000,
    expiresAt: overrides.expiresAt ?? now + 9_000,
    nonce: overrides.nonce ?? '1'.repeat(32),
    issuedAt: overrides.issuedAt ?? now,
  };
  return signReconcileProof(body, PROOF_KEY);
}

const fence = (ownerToken = 'owner_1', epoch = 1) => ({ ownerToken, epoch, assert: async () => undefined });

describe('C2.1 re-intent canonical + 状态机 S0-S4（真实 FS）', () => {
  it('reintentKey/newId 确定性；oldSnapshotHash/definitionDigest 覆盖 body/definition/meta', () => {
    const old = makeItem();
    const p1 = planReintentIntent({ oldItem: old, reason: 'state_unknown', now: NOW });
    const p2 = planReintentIntent({ oldItem: old, reason: 'state_unknown', now: NOW + 50 });
    expect(p1.reintentKey).toBe(p2.reintentKey);
    expect(p1.new.id).toBe(p2.new.id);
    expect(p1.new.requestId).toBe(p2.new.requestId);
    expect(p1.reintentKey).toMatch(/^[0-9a-f]{64}$/);
    expect(definitionDigestOf(old)).toMatch(/^[0-9a-f]{64}$/);
    expect(p1.reason).toBe('state_unknown');
    expect(p1.new.id).toBe(`ob_r_${p1.reintentKey.slice(0, 24)}`);
    expect(p1.new.requestId).toBe(`req_${p1.reintentKey.slice(0, 24)}`);
    const changed = makeItem({ body: { item: 'changed' } });
    expect(definitionDigestOf(changed)).not.toBe(definitionDigestOf(old));
    expect(oldSnapshotHashOf(changed)).not.toBe(oldSnapshotHashOf(old));
    const metaChanged = makeItem({ meta: { ...old.meta, kind: 'detail' } });
    expect(oldSnapshotHashOf(metaChanged)).not.toBe(oldSnapshotHashOf(old));
    const expected = expectedReintentIntent(p1);
    expect(expected).toMatchObject({
      version: 1,
      reintentKey: p1.reintentKey,
      accepted: true,
      parentId: 'ob_old',
      lineageRootId: 'ob_old',
      generation: 0,
      newId: p1.new.id,
      newRequestId: p1.new.requestId,
      newBodyHash: p1.new.bodyHash,
    });
    expect(expected.reintentKey).toHaveLength(64);
  });

  it('S0→S1→S2→S3→S4 全流程：旧 active 退休 replaced，新 root gen0 active，done/protected 顺序与幂等', async () => {
    const ctx = await makeHost();
    try {
      const old = makeItem();
      await writeActive(ctx.root, old);
      const options = { now: NOW };
      const intent = await writePreparedReintentIntent(ctx.host, { oldItem: old, reason: 'state_unknown', now: NOW }, options);
      expect(intent.status).toBe('prepared');
      expect(intent.s0Stage).toBe('initial');
      expect(await readReintentIntent(ctx.root, old.id)).toMatchObject({ reintentKey: intent.reintentKey });
      const pending = await readJsonFile<OutboxItem>(join(ctx.root, `${old.id}.json`));
      expect(pending?.state).toBe('pending');
      expect(pending?.reintentIntent).toEqual(expectedReintentIntent(intent));
      // C1.1 API 拒绝 pending+reintentIntent。
      expect(await ctx.outbox.acquireReplayLease(old.id, { now: NOW })).toEqual({ state: 'blocked' });
      expect(await ctx.outbox.completeReplay(old.id, { outcome: 'retry', now: NOW })).toBe('skipped');
      expect(await ctx.outbox.markCommitted(old.id, { records: [{ id: 'x' }] })).toBe(false);
      expect(await ctx.outbox.recordAttempt(old.id, { error: 'x' })).toBeNull();

      await setReintentInstallingHold(ctx.host, old.id, { installNonce: 'nonce-1', attempt: 1, now: NOW });
      const installing = await readReintentIntent(ctx.root, old.id);
      expect(installing?.settlementHold?.phase).toBe('installing');
      const finalHold: ReintentSettlementHoldFinal = {
        holdToken: 'hold_1',
        scopeHash: SCOPE,
        oldRequestId: old.requestId,
        evidenceHash: EVIDENCE,
        outcome: 'not_committed',
        phase: 'reintent-prepare',
        reintentKey: intent.reintentKey,
        oldLineageRootId: old.id,
        oldRoot: old.id,
        attempt: 1,
        boundWorker: {
          ownerToken: 'owner_1',
          epoch: 1,
          sessionId: SESSION,
          pid: process.pid,
          startTime: 1,
          workerTokenHash: WORKER_TOKEN_HASH,
        },
        updatedAt: NOW,
      };
      const installed = await installReintentFinalHold(ctx.host, old.id, {
        settlementHold: finalHold,
        oldScopeHash: SCOPE,
      }, { now: NOW, expectedInstallNonce: 'nonce-1' });
      expect(installed.s0Stage).toBe('installed');

      const s1 = await runReintentS1(ctx.host, old.id, { now: NOW });
      expect(s1.status).toBe('old-retired');
      await expect(stat(join(ctx.root, `${old.id}.json`))).rejects.toThrow();
      const replaced = await readJsonFile<OutboxItem>(join(ctx.root, 'replaced', `${old.id}.json`));
      expect(replaced?.state).toBe('replaced');
      expect(replaced?.meta?.reintentRetired).toMatchObject({ byLineageRootId: intent.new.id, reason: 'state_unknown' });
      expect(replaced?.replacedBy).toBeUndefined();
      expect(replaced?.reconcileHold).toBeUndefined();
      expect(itemMatchesOldSnapshot(replaced!, old)).toBe(true);

      const opData = reintentOpDataForIntent(installed, NOW);
      expect(opData.op).toBe('reintent');
      expect(opData.oldScopeHash).toBe(SCOPE);
      expect(opData.oldRequestId).toBe(old.requestId);
      expect(opData.from).toMatchObject({ lineageRootId: old.id, leafId: old.id, requestId: old.requestId });
      expect(opData.to).toMatchObject({ id: intent.new.id, requestId: intent.new.requestId });
      await markReintentAbCommitted(ctx.host, old.id, {
        opId: opData.opId,
        scopeHash: opData.scopeHash,
        requestHash: opData.requestHash,
      }, { now: NOW });
      const s3 = await runReintentS3(ctx.host, old.id, { now: NOW });
      expect(s3.intent.status).toBe('new-active');
      expect(itemMatchesIntendedNew(s3.item, s3.intent)).toBe(true);
      expect(s3.item.lineageRootId).toBe(s3.item.id);
      expect(s3.item.generation).toBe(0);
      expect(s3.item.meta?.reintentOf).toBe(old.id);
      expect(s3.item.meta?.capabilityScope).toMatchObject({
        v: 1, route: 'write', requestId: intent.new.requestId,
        bodyHash: s3.intent.new.bodyHash, tokenId: 'tok_0123456789abcdef',
      });
      expect(s3.item.meta?.capabilityScope?.scopeHash).not.toBe(old.meta?.capabilityScope?.scopeHash);
      expect(s3.item.meta?.capabilityScope?.requestId).not.toBe(old.meta?.capabilityScope?.requestId);
      const done = await runReintentS4(ctx.host, old.id, { now: NOW + 100 });
      expect(done.outcome).toBe('completed');
      expect(done.newId).toBe(intent.new.id);
      expect(await readReintentIntent(ctx.root, old.id)).toBeNull();
      const doneOnDisk = await readJsonFile(join(ctx.root, 'reconcile', 'done', `reintent-${intent.reintentKey}.json`));
      expect(doneOnDisk).toMatchObject({ outcome: 'completed', newId: intent.new.id });
      // 同 reintentKey 重入 S4 幂等（intent 已删会 outbox_not_found，但 done 保留）。
      expect(await readReintentDone({ reconcileRoot: ctx.host.reconcileRoot }, intent.reintentKey)).toMatchObject({ outcome: 'completed' });
    } finally {
      await ctx.cleanup();
    }
  });

  it('old dead S0：保持 dead 位置 + reintentPrepared + protected；S1 只更新 intent；S4 更新 protectionUntil', async () => {
    const ctx = await makeHost();
    try {
      const old = makeItem({ id: 'ob_dead', requestId: 'req_dead', state: 'dead', deadAt: NOW - 1000, error: 'generation_exhausted' });
      await writeDead(ctx.deadRoot, old);
      const intent = await writePreparedReintentIntent(ctx.host, {
        oldItem: old,
        reason: 'generation_exhausted',
        leafStateBefore: 'dead',
        now: NOW,
      }, { now: NOW });
      const dead = await readJsonFile<OutboxItem>(join(ctx.deadRoot, `${old.id}.json`));
      expect(dead?.state).toBe('dead');
      expect(dead?.reintentIntent).toEqual(expectedReintentIntent(intent));
      expect(dead?.reintentPrepared).toMatchObject({ reintentKey: intent.reintentKey });
      const prot = await readJsonFile<Record<string, unknown>>(join(ctx.root, 'reconcile', 'protected', `${old.id}.json`));
      expect(prot).toMatchObject({ oldId: old.id, reintentKey: intent.reintentKey });
      expect((prot?.protectionUntil as number) >= NOW + 29 * 24 * 60 * 60 * 1000).toBe(true);
      // 30d 未到 cleanupDead 不得删 dead。
      expect(await ctx.outbox.cleanupDead(NOW + 1000, 30)).toBe(0);
      const hold: ReintentSettlementHoldFinal = {
        holdToken: 'hold_1', scopeHash: SCOPE, oldRequestId: old.requestId, evidenceHash: EVIDENCE,
        outcome: 'not_committed', phase: 'reintent-prepare', reintentKey: intent.reintentKey,
        oldLineageRootId: old.id, oldRoot: old.id, attempt: 1,
        boundWorker: { ownerToken: 'owner_1', epoch: 1, sessionId: SESSION, pid: process.pid, startTime: 1, workerTokenHash: WORKER_TOKEN_HASH },
        updatedAt: NOW,
      };
      await installReintentFinalHold(ctx.host, old.id, { settlementHold: hold, oldScopeHash: SCOPE }, { now: NOW });
      await runReintentS1(ctx.host, old.id, { now: NOW });
      expect((await readJsonFile<OutboxItem>(join(ctx.deadRoot, `${old.id}.json`)))?.state).toBe('dead');
      const retired = await readReintentIntent(ctx.root, old.id);
      const opData = reintentOpDataForIntent(retired!, NOW);
      await markReintentAbCommitted(ctx.host, old.id, {
        opId: opData.opId,
        scopeHash: opData.scopeHash,
        requestHash: opData.requestHash,
      }, { now: NOW });
      const s3 = await runReintentS3(ctx.host, old.id, { now: NOW });
      expect(s3.item.state).toBe('active');
      const done = await runReintentS4(ctx.host, old.id, { now: NOW + 100 });
      expect(done.outcome).toBe('completed');
      const protAfter = await readJsonFile<Record<string, unknown>>(join(ctx.root, 'reconcile', 'protected', `${old.id}.json`));
      expect(protAfter?.terminalAt).toBe(NOW + 100);
      expect((protAfter?.protectionUntil as number) >= NOW + 100 + 30 * 24 * 60 * 60 * 1000 - 1).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  });

  it('sidecar local recovery 仅回滚普通 S0 S0-initial（active C1/C2 与 dead C1d）；step3/settlementHold/live LCK-3 blocked；终态摘要解除残留', async () => {
    const ctx = await makeHost();
    try {
      // active C1/C2 回滚
      const oldActive = makeItem({ id: 'ob_a', requestId: 'req_a' });
      await writeActive(ctx.root, oldActive);
      const intentA = await writePreparedReintentIntent(ctx.host, { oldItem: oldActive, reason: 'state_unknown', now: NOW }, { now: NOW });
      const reportA = await recoverReintentsUnderMutationLock(ctx.host, NOW + 10);
      expect(reportA.recovered).toBe(1);
      expect(reportA.blocked).toBe(0);
      const restored = await readJsonFile<OutboxItem>(join(ctx.root, 'ob_a.json'));
      expect(restored?.state).toBe('active');
      expect(restored?.reintentIntent).toBeUndefined();
      expect(itemMatchesOldSnapshot(restored!, oldActive)).toBe(true);
      expect(await readReintentIntent(ctx.root, oldActive.id)).toBeNull();
      const doneA = await readJsonFile<Record<string, unknown>>(join(ctx.root, 'reconcile', 'done', `reintent-${intentA.reintentKey}.json`));
      expect(doneA).toMatchObject({ outcome: 'rolled_back' });

      // dead C1d 回滚
      const oldDead = makeItem({ id: 'ob_d', requestId: 'req_d', state: 'dead', deadAt: NOW - 1000 });
      await writeDead(ctx.deadRoot, oldDead);
      await writePreparedReintentIntent(ctx.host, {
        oldItem: oldDead, reason: 'generation_exhausted', leafStateBefore: 'dead', now: NOW,
      }, { now: NOW });
      const reportD = await recoverReintentsUnderMutationLock(ctx.host, NOW + 20);
      expect(reportD.recovered).toBe(1);
      const deadRestored = await readJsonFile<OutboxItem>(join(ctx.deadRoot, 'ob_d.json'));
      expect(deadRestored?.state).toBe('dead');
      expect(deadRestored?.reintentIntent).toBeUndefined();
      expect(deadRestored?.reintentPrepared).toBeUndefined();
      expect(itemMatchesOldSnapshot(deadRestored!, oldDead)).toBe(true);

      // step3 prepared / settlementHold：绝不本地回滚。
      const oldStep3 = makeItem({ id: 'ob_s', requestId: 'req_s' });
      await writeActive(ctx.root, oldStep3);
      const intentS = await writePreparedReintentIntent(ctx.host, { oldItem: oldStep3, reason: 'state_unknown', now: NOW }, { now: NOW });
      const hold: ReintentSettlementHoldFinal = {
        holdToken: 'hold_1', scopeHash: SCOPE, oldRequestId: oldStep3.requestId, evidenceHash: EVIDENCE,
        outcome: 'not_committed', phase: 'reintent-prepare', reintentKey: intentS.reintentKey,
        oldLineageRootId: oldStep3.id, oldRoot: oldStep3.id, attempt: 1,
        boundWorker: { ownerToken: 'owner_1', epoch: 1, sessionId: SESSION, pid: process.pid, startTime: 1, workerTokenHash: WORKER_TOKEN_HASH },
        updatedAt: NOW,
      };
      await installReintentFinalHold(ctx.host, oldStep3.id, { settlementHold: hold, oldScopeHash: SCOPE }, { now: NOW });
      const reportS = await recoverReintentsUnderMutationLock(ctx.host, NOW + 30);
      expect(reportS.blocked).toBeGreaterThanOrEqual(1);
      expect(await readReintentIntent(ctx.root, oldStep3.id)).not.toBeNull();
      expect((await readJsonFile<OutboxItem>(join(ctx.root, 'ob_s.json')))?.state).toBe('pending');

      // live LCK-3 maintenance lease：sidecar 跳过恢复（不碰 intent/leaf）。
      await mkdir(join(ctx.home, 'reconcile'), { recursive: true });
      await writeFile(join(ctx.home, 'reconcile', 'maintenance.lock'), JSON.stringify({
        version: 1, ownerToken: 'maint_1', epoch: 1, sessionId: 's1', pid: process.pid,
        processStartTime: 1, workerTokenHash: WORKER_TOKEN_HASH, workerEntry: 'x',
        commandHash: 'a'.repeat(64), argsFingerprint: 'b'.repeat(64), homeHash: 'c'.repeat(64),
        dataDirHash: 'd'.repeat(64), acquiredAt: NOW, heartbeatAt: NOW, leaseUntil: NOW + 90_000,
        fenced: false,
      }));
      const reportLive = await recoverReintentsUnderMutationLock(ctx.host, NOW + 40);
      expect(reportLive.blocked).toBeGreaterThanOrEqual(1);
      expect(await readReintentIntent(ctx.root, oldStep3.id)).not.toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });

  it('reconcileHold 阻止 C1.1 replay/complete/mark/record；dead cleanup 跳过 hold/protected/active intent', async () => {
    const ctx = await makeHost();
    try {
      const item = makeItem({ id: 'ob_h', requestId: 'req_h', ambiguousUnresolved: { code: 'timeout', at: NOW, possibleCommit: true } });
      await writeActive(ctx.root, item);
      const hold = buildReconcileHold({
        scopeHash: SCOPE,
        oldRequestId: item.requestId,
        oldState: 'active',
        definitionDigest: definitionDigestOf(item),
        latchSnapshot: sha('latch'),
        attempt: 1,
        boundWorker: { ownerToken: 'owner_1', epoch: 1, sessionId: SESSION, pid: process.pid, startTime: 1, workerTokenHash: WORKER_TOKEN_HASH },
        now: NOW,
      });
      await applyReconcileHold(ctx.host, item, 'active', hold, { fence: fence(), now: NOW });
      expect((await readJsonFile<OutboxItem>(join(ctx.root, 'ob_h.json')))?.state).toBe('pending');
      expect(await ctx.outbox.acquireReplayLease('ob_h', { now: NOW })).toEqual({ state: 'blocked' });
      expect(await ctx.outbox.completeReplay('ob_h', { outcome: 'retry', now: NOW })).toBe('skipped');
      expect(await ctx.outbox.markCommitted('ob_h', { records: [{ id: 'x' }] })).toBe(false);
      expect(await ctx.outbox.recordAttempt('ob_h', { error: 'x' })).toBeNull();

      const dead = makeItem({ id: 'ob_dh', requestId: 'req_dh', state: 'dead', deadAt: NOW - 31 * 24 * 60 * 60 * 1000 });
      await writeDead(ctx.deadRoot, dead);
      const deadHold = buildReconcileHold({
        scopeHash: SCOPE,
        oldRequestId: dead.requestId,
        oldState: 'dead',
        definitionDigest: definitionDigestOf(dead),
        latchSnapshot: sha('latch'),
        attempt: 1,
        boundWorker: { ownerToken: 'owner_1', epoch: 1, sessionId: SESSION, pid: process.pid, startTime: 1, workerTokenHash: WORKER_TOKEN_HASH },
        now: NOW,
      });
      await applyReconcileHold(ctx.host, dead, 'dead', deadHold, { fence: fence(), now: NOW });
      expect(await ctx.outbox.cleanupDead(NOW, 30)).toBe(0);
      expect((await readJsonFile<OutboxItem>(join(ctx.deadRoot, 'ob_dh.json')))?.state).toBe('dead');

      const protectedDead = makeItem({ id: 'ob_dp', requestId: 'req_dp', state: 'dead', deadAt: NOW - 31 * 24 * 60 * 60 * 1000 });
      await writeDead(ctx.deadRoot, protectedDead);
      await writeProtectedRecord(ctx.host, {
        version: 1, oldId: protectedDead.id, lineageRootId: protectedDead.id, reintentKey: 'f'.repeat(64),
        deadAt: NOW - 1000, terminalAt: NOW - 500, protectionUntil: NOW + 10_000,
      }, { now: NOW });
      expect(await ctx.outbox.cleanupDead(NOW, 30)).toBe(0);
      expect((await deadCleanupProtection(ctx.host, protectedDead, NOW))).toMatchObject({ protected: true });
      expect(await ctx.outbox.cleanupDead(NOW + 20_000, 30)).toBe(1);
    } finally {
      await ctx.cleanup();
    }
  });

  it('terminal sanitized 摘要无正文/无 oldSnapshot/请求体，保留 hashes/IDs；raw 删除后仅剩摘要', async () => {
    const ctx = await makeHost();
    try {
      const old = makeItem({ id: 'ob_t', requestId: 'req_t' });
      await writeActive(ctx.root, old);
      const intent = await writePreparedReintentIntent(ctx.host, { oldItem: old, reason: 'reconcile_conflict', now: NOW }, { now: NOW });
      const archived = await archiveReintentTerminalSummary(ctx.host, intent, {
        reason: 'idempotency_conflict', opId: 'op_t', terminalAt: NOW,
      }, { now: NOW });
      expect(archived.ok).toBe(true);
      if (!archived.ok) return;
      const text = await readFile(archived.path, 'utf8');
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(4096);
      const parsed = JSON.parse(text) as Record<string, unknown>;
      expect(parsed.kind).toBe('reintent_terminal_summary');
      expect(parsed.status).toBe('conflict_terminal');
      expect(parsed.hashes).toMatchObject({
        oldSnapshotHash: oldSnapshotHashOf(old),
        newBodyHash: intent.new.bodyHash,
        definitionDigest: definitionDigestOf(old),
      });
      expect(text).not.toContain('SECRET-BODY');
      expect(text).not.toContain('"oldSnapshot":');
      expect(text).not.toContain('"body"');
      expect(archived.path).toBe(reintentTerminalSummaryPath(ctx.root, intent.reintentKey));
    } finally {
      await ctx.cleanup();
    }
  });
  it('terminal archive 满：返回 terminal_archive_full 写 marker 不写摘要/不删 raw；TTL 清理释放后归档成功并清 marker', async () => {
    const ctx = await makeHost();
    try {
      const old = makeItem({ id: 'ob_term_full', requestId: 'req_term_full' });
      await writeActive(ctx.root, old);
      const intent = await writePreparedReintentIntent(ctx.host, { oldItem: old, reason: 'state_unknown', now: NOW }, { now: NOW });
      const terminalIntent = await updateReintentIntent(ctx.host, intent.oldLineageRootId, (current) => ({
        ...current,
        status: 'conflict_terminal',
        lastError: { code: 'idempotency_conflict', at: NOW, retryable: false },
      }), { now: NOW });
      const terminalDir = join(ctx.root, 'reintent-terminal');
      await mkdir(terminalDir, { recursive: true, mode: 0o700 });
      const filler = {
        version: 1,
        kind: 'reintent_terminal_summary',
        reintentKey: 'f'.repeat(64),
        oldLineageRootId: 'ob_filler',
        oldLeafId: 'ob_filler',
        oldLeafStateBefore: 'active',
        newId: 'ob_filler_new',
        status: 'conflict_terminal',
        reason: 'x'.repeat(4 * 1024 * 1024 - 100),
        terminalAt: NOW,
        protectionUntil: NOW + 1000,
        hashes: { oldSnapshotHash: 'a'.repeat(64), newBodyHash: 'b'.repeat(64), definitionDigest: 'd'.repeat(64) },
      };
      const fillerPath = join(terminalDir, `${filler.reintentKey}.json`);
      const fillerText = JSON.stringify(filler);
      expect(Buffer.byteLength(fillerText, 'utf8')).toBeGreaterThan(4 * 1024 * 1024 - 4096);
      await writeFile(fillerPath, fillerText, { mode: 0o600 });
      const archived = await archiveReintentTerminalSummary(ctx.host, terminalIntent, {
        reason: 'idempotency_conflict', terminalAt: NOW,
      }, { now: NOW });
      expect(archived).toMatchObject({ ok: false, code: 'terminal_archive_full' });
      const targetSummary = reintentTerminalSummaryPath(ctx.root, terminalIntent.reintentKey);
      await expect(stat(targetSummary)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stat(terminalArchiveFullMarkerPath(ctx.host))).resolves.toBeTruthy();
      expect(await isTerminalArchiveFull(ctx.host)).toBe(true);
      expect(await readReintentIntent(ctx.root, terminalIntent.oldLineageRootId)).not.toBeNull();
      // TTL 释放：把 filler 改为 31d 前，cleanupTerminalArchive 删除并清 marker；再次归档成功
      const agedText = JSON.stringify({ ...filler, terminalAt: NOW - 31 * 24 * 60 * 60 * 1000 });
      await writeFile(fillerPath, agedText, { mode: 0o600 });
      await cleanupTerminalArchive(ctx.host, NOW);
      expect(await isTerminalArchiveFull(ctx.host)).toBe(false);
      await expect(stat(terminalArchiveFullMarkerPath(ctx.host))).rejects.toMatchObject({ code: 'ENOENT' });
      const archived2 = await archiveReintentTerminalSummary(ctx.host, terminalIntent, {
        reason: 'idempotency_conflict', terminalAt: NOW,
      }, { now: NOW });
      expect(archived2.ok).toBe(true);
      if (archived2.ok) expect(archived2.summary.reintentKey).toBe(terminalIntent.reintentKey);
      await expect(stat(targetSummary)).resolves.toBeTruthy();
    } finally {
      await ctx.cleanup();
    }
  });

  it('recoverReintentsUnderMutationLock 恢复阻断原因优先级：maintenance_active > reconcile_hold > terminal_archive_full > reintent_pending，解除后清空', async () => {
    const ctx = await makeHost();
    try {
      const reason = () => (ctx.host as unknown as { recoveryBlockedReason?: string }).recoveryBlockedReason;
      // maintenance_active
      const lockPath = join(ctx.home, 'reconcile', 'maintenance.lock');
      await mkdir(join(ctx.home, 'reconcile'), { recursive: true, mode: 0o700 });
      await writeFile(lockPath, JSON.stringify({
        version: 1, ownerToken: 'maint_x', epoch: 1, leaseUntil: NOW + 60_000, heartbeatAt: NOW, fenced: false,
      }), { mode: 0o600 });
      let report = await recoverReintentsUnderMutationLock(ctx.host, NOW);
      expect(report.blocked).toBeGreaterThan(0);
      expect(reason()).toBe('maintenance_active');
      await rm(lockPath, { force: true });

      // reconcile_hold 优先于 terminal_archive_full
      const holdItem = makeItem({ id: 'ob_hold', requestId: 'req_hold', state: 'pending' as any });
      (holdItem as any).reconcileHold = { version: 1 };
      await writeActive(ctx.root, holdItem);
      const old = makeItem({ id: 'ob_term_reason', requestId: 'req_term_reason' });
      await writeActive(ctx.root, old);
      const intent = await writePreparedReintentIntent(ctx.host, { oldItem: old, reason: 'state_unknown', now: NOW }, { now: NOW });
      const terminalIntent = await updateReintentIntent(ctx.host, intent.oldLineageRootId, (current) => ({
        ...current,
        status: 'conflict_terminal',
        lastError: { code: 'idempotency_conflict', at: NOW, retryable: false },
      }), { now: NOW });
      await mkdir(dirname(terminalArchiveFullMarkerPath(ctx.host)), { recursive: true, mode: 0o700 });
      await writeFile(terminalArchiveFullMarkerPath(ctx.host), JSON.stringify({ version: 1, kind: 'terminal_archive_full', at: NOW }), { mode: 0o600 });
      report = await recoverReintentsUnderMutationLock(ctx.host, NOW);
      expect(report.blocked).toBeGreaterThan(0);
      expect(reason()).toBe('reconcile_hold');
      await rm(join(ctx.root, 'ob_hold.json'), { force: true });

      // terminal_archive_full
      report = await recoverReintentsUnderMutationLock(ctx.host, NOW);
      expect(report.blocked).toBeGreaterThan(0);
      expect(reason()).toBe('terminal_archive_full');
      await rm(terminalArchiveFullMarkerPath(ctx.host), { force: true });
      // restore raw intent back to old-retired to test reintent_pending without terminal branch
      await updateReintentIntent(ctx.host, terminalIntent.oldLineageRootId, (current) => ({ ...current, status: 'old-retired' }), { now: NOW });

      // reintent_pending
      report = await recoverReintentsUnderMutationLock(ctx.host, NOW);
      expect(report.blocked).toBeGreaterThan(0);
      expect(reason()).toBe('reintent_pending');
      await rm(join(ctx.root, 'reintent'), { recursive: true, force: true });
      await rm(join(ctx.root, 'ob_term_reason.json'), { force: true });
      await rm(join(ctx.root, 'pending'), { recursive: true, force: true }).catch(() => undefined);

      report = await recoverReintentsUnderMutationLock(ctx.host, NOW);
      expect(report.blocked).toBe(0);
      expect(reason()).toBeUndefined();
    } finally {
      await ctx.cleanup();
    }
  });

  it('SidecarLocalLayer.init/retryBlockedRecovery：live LCK-3 maintenance lease 置 recoveryBlocked，释放后 heartbeat 重试自动恢复本地回滚并解除 blocked', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mebular-c21-sidecar-recovery-'));
    try {
      const root = join(home, 'memory-runtime');
      const layer1 = new SidecarLocalLayer({ root, now: () => NOW });
      await layer1.init();
      const host = layer1.outbox as unknown as import('../../src/sidecar/outbox/host.js').OutboxHost;
      const old = makeItem({ id: 'ob_layer', requestId: 'req_layer' });
      await writeActive(join(root, 'outbox'), old);
      await writePreparedReintentIntent(host, { oldItem: old, reason: 'state_unknown', now: NOW }, { now: NOW });
      // 模拟 live LCK-3 maintenance lease（lease 新鲜且未 fenced）
      await mkdir(join(root, 'reconcile'), { recursive: true, mode: 0o700 });
      await writeFile(join(root, 'reconcile', 'maintenance.lock'), JSON.stringify({
        version: 1, ownerToken: 'maint_live', epoch: 1, sessionId: 'ses', pid: process.pid,
        processStartTime: 1, workerTokenHash: WORKER_TOKEN_HASH, workerEntry: 'x',
        commandHash: 'a'.repeat(64), argsFingerprint: 'b'.repeat(64), homeHash: 'c'.repeat(64),
        dataDirHash: 'd'.repeat(64), acquiredAt: NOW, heartbeatAt: NOW, leaseUntil: NOW + 90_000,
        fenced: false,
      }));
      const layer2 = new SidecarLocalLayer({ root, now: () => NOW });
      await layer2.init();
      expect(layer2.recoveryBlocked).toBe(true);
      expect(layer2.outbox.recoveryBlocked).toBe(true);
      // blocked 期间 outbox 写入/重放被拒绝，intent/leaf 保持原样
      expect((await readJsonFile<OutboxItem>(join(root, 'outbox', 'ob_layer.json')))?.state).toBe('pending');
      await expect(layer2.outbox.enqueue({ endpoint: '/write', body: {} })).rejects.toMatchObject({ code: 'recovery_blocked' });
      // lease 释放（删除 live lock）后 heartbeat retry 自动恢复本地回滚并解除 blocked
      await rm(join(root, 'reconcile', 'maintenance.lock'), { force: true });
      expect(await layer2.retryBlockedRecovery()).toBe(true);
      expect(layer2.recoveryBlocked).toBe(false);
      expect(layer2.outbox.recoveryBlocked).toBe(false);
      const restored = await readJsonFile<OutboxItem>(join(root, 'outbox', 'ob_layer.json'));
      expect(restored?.state).toBe('active');
      expect(restored?.reintentIntent).toBeUndefined();
      expect(await readReintentIntent(join(root, 'outbox'), 'ob_layer')).toBeNull();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('C2.1 reconcileHold settle 维护原语（真实 FS + HMAC proof + proof-consumption）', () => {
  async function setupHold() {
    const ctx = await makeHost();
    const item = makeItem({ id: 'ob_live', requestId: 'req_live', ambiguousUnresolved: { code: 'timeout', at: NOW, possibleCommit: true } });
    await writeActive(ctx.root, item);
    const hold = buildReconcileHold({
      scopeHash: SCOPE,
      oldRequestId: item.requestId,
      oldState: 'active',
      definitionDigest: definitionDigestOf(item),
      latchSnapshot: sha('latch-live'),
      attempt: 1,
      boundWorker: { ownerToken: 'owner_1', epoch: 1, sessionId: SESSION, pid: process.pid, startTime: 1, workerTokenHash: WORKER_TOKEN_HASH },
      now: NOW,
    });
    await applyReconcileHold(ctx.host, item, 'active', hold, { fence: fence(), now: NOW });
    return { ctx, item, hold };
  }

  function inputFor(item: OutboxItem, hold: ReturnType<typeof buildReconcileHold>, proof: ReconcileProof, overrides: Partial<SettleReconcileHoldInput> = {}): SettleReconcileHoldInput {
    return {
      scopeHash: SCOPE,
      holdToken: hold.holdToken,
      ...(hold.baseRevision !== undefined ? { baseRevision: hold.baseRevision } : {}),
      attempt: hold.attempt,
      definitionDigest: hold.definitionDigest,
      latchSnapshot: hold.latchSnapshot,
      oldState: hold.oldState,
      location: { area: 'active', itemId: item.id },
      outcome: 'committed',
      evidenceIds: ['node:n1'],
      evidenceHashes: [EVIDENCE],
      evidenceHash: EVIDENCE,
      proof,
      ...overrides,
    };
  }

  it('proof HMAC 本地校验；伪造/过期/TTL 越界/绑定不符 conflict 零写保持 reconcileHold', async () => {
    const { ctx, item, hold } = await setupHold();
    try {
      const good = makeProof({ holdToken: hold.holdToken });
      expect(verifyReconcileProofMac(good, PROOF_KEY)).toBe(true);
      expect(verifyReconcileProofMac(good, Buffer.alloc(32, 9))).toBe(false);
      const forged = { ...good, proofMac: '0'.repeat(64) };
      const forgedResult = await settleReconcileHold(ctx.host, fence(), inputFor(item, hold, forged), { proofKey: PROOF_KEY, now: NOW });
      expect(forgedResult.status).toBe('conflict');
      const expired = makeProof({ holdToken: hold.holdToken, issuedAt: NOW - 20_000, expiresAt: NOW - 10_000, now: NOW - 20_000 });
      expect((await settleReconcileHold(ctx.host, fence(), inputFor(item, hold, expired), { proofKey: PROOF_KEY, now: NOW })).status).toBe('conflict');
      const tooLong = makeProof({ holdToken: hold.holdToken, expiresAt: NOW + 11_000 });
      expect((await settleReconcileHold(ctx.host, fence(), inputFor(item, hold, tooLong), { proofKey: PROOF_KEY, now: NOW })).status).toBe('conflict');
      const wrongOutcome = makeProof({ holdToken: hold.holdToken, outcome: 'not_committed' });
      expect((await settleReconcileHold(ctx.host, fence(), inputFor(item, hold, wrongOutcome), { proofKey: PROOF_KEY, now: NOW })).status).toBe('conflict');
      const leaf = await readJsonFile<OutboxItem>(join(ctx.root, 'ob_live.json'));
      expect(leaf?.reconcileHold?.holdToken).toBe(hold.holdToken);
      expect(leaf?.state).toBe('pending');
      expect((await readdir(join(ctx.home, 'reconcile', 'proof-consumption', 'active')).catch(() => []))).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  it('committed：先 proof-consumption 审计再 settle_audit 再删 active；fault 后重试幂等/重复返回 duplicate', async () => {
    const { ctx, item, hold } = await setupHold();
    try {
      const proof = makeProof({ holdToken: hold.holdToken, outcome: 'committed' });
      const input = inputFor(item, hold, proof, { outcome: 'committed' });
      let failed = false;
      try {
        await settleReconcileHold(ctx.host, fence(), input, {
          proofKey: PROOF_KEY,
          now: NOW,
          fault: (phase) => { if (phase === 'after-proof-consumption') throw new Error('crash after consumption'); },
        });
      } catch {
        failed = true;
      }
      expect(failed).toBe(true);
      const consumptionPath = proofConsumptionFilePath(ctx.host, { scopeHash: SCOPE, holdToken: hold.holdToken, attempt: hold.attempt, nonce: proof.nonce });
      const consumption = await readJsonFile<Record<string, unknown>>(consumptionPath);
      expect(consumption).toMatchObject({ kind: 'proof_consumption', scopeHash: SCOPE, holdToken: hold.holdToken, outcome: 'committed', nonceDigest: sha(proof.nonce) });
      expect(consumption).not.toHaveProperty('nonce', undefined);
      expect((await readJsonFile<OutboxItem>(join(ctx.root, 'ob_live.json')))?.reconcileHold?.holdToken).toBe(hold.holdToken);
      expect(await readJsonFile(settleAuditPath(ctx.host, input.location))).toBeNull();

      const retried = await settleReconcileHold(ctx.host, fence(), input, { proofKey: PROOF_KEY, now: NOW + 1000 });
      expect(retried.status).toBe('settled');
      if (retried.status === 'settled') {
        expect(retried.outcome).toBe('committed');
        expect(retried.auditDigest).toBe(consumption?.auditDigest);
      }
      await expect(stat(join(ctx.root, 'ob_live.json'))).rejects.toThrow();
      const audit = await readJsonFile<Record<string, unknown>>(settleAuditPath(ctx.host, input.location));
      expect(audit).toMatchObject({ kind: 'settle_audit', outcome: 'committed', proofNonce: proof.nonce });
      const dup = await settleReconcileHold(ctx.host, fence(), input, { proofKey: PROOF_KEY, now: NOW + 2000 });
      expect(dup.status).toBe('duplicate');
      expect((await readJsonFile<Record<string, unknown>>(consumptionPath))?.consumedAt).toBe(consumption?.consumedAt);
    } finally {
      await ctx.cleanup();
    }
  });

  it('first-review P1-4：crash 后重试持新 nonce proof（confirmRenew 重签）仍按 durable settle_audit + 旧 proof-consumption 返回 duplicate', async () => {
    const { ctx, item, hold } = await setupHold();
    try {
      const proof = makeProof({ holdToken: hold.holdToken, outcome: 'committed' });
      const first = await settleReconcileHold(ctx.host, fence(), inputFor(item, hold, proof, { outcome: 'committed' }), {
        proofKey: PROOF_KEY, now: NOW,
      });
      expect(first.status).toBe('settled');
      if (first.status !== 'settled') return;
      const audit = await readJsonFile<Record<string, unknown>>(settleAuditPath(ctx.host, { area: 'active', itemId: item.id }));
      expect(audit).toMatchObject({ kind: 'settle_audit', oldRequestId: 'req_old', proofNonce: proof.nonce });
      // 新 nonce 的 proof（模拟 confirmRenew 在重试前签发新 proof；旧 nonce 不重用）
      const proof2 = makeProof({
        holdToken: hold.holdToken, outcome: 'committed', nonce: '9'.repeat(32), now: NOW + 1000,
      });
      const retried = await settleReconcileHold(
        ctx.host, fence(), inputFor(item, hold, proof2, { outcome: 'committed' }), { proofKey: PROOF_KEY, now: NOW + 1000 },
      );
      expect(retried.status).toBe('duplicate');
      if (retried.status === 'duplicate') {
        expect(retried.outcome).toBe('committed');
        expect(retried.auditDigest).toBe(first.auditDigest);
      }
      // 新 nonce 不得覆盖/重写旧 settle_audit 或旧 consumption
      const auditAfter = await readJsonFile<Record<string, unknown>>(settleAuditPath(ctx.host, { area: 'active', itemId: item.id }));
      expect(auditAfter).toMatchObject({ proofNonce: proof.nonce });
      expect(await readJsonFile(settleAuditPath(ctx.host, { area: 'active', itemId: item.id }))).toEqual(audit);
    } finally {
      await ctx.cleanup();
    }
  });

  it('not_committed restore_active / restore_dead；to_reintent_prepare 先写 intent 再清 hold+转换 leaf', async () => {
    const { ctx, item, hold } = await setupHold();
    try {
      const proof = makeProof({ holdToken: hold.holdToken, outcome: 'not_committed' });
      const restored = await settleReconcileHold(ctx.host, fence(), inputFor(item, hold, proof, {
        outcome: 'not_committed',
        decision: 'restore_active',
      }), { proofKey: PROOF_KEY, now: NOW });
      expect(restored.status).toBe('settled');
      if (restored.status === 'settled') expect(restored.decision).toBe('restore_active');
      const leaf = await readJsonFile<OutboxItem>(join(ctx.root, 'ob_live.json'));
      expect(leaf?.state).toBe('active');
      expect(leaf?.reconcileHold).toBeUndefined();
      expect(leaf?.ambiguousUnresolved).toBeUndefined();
      expect(leaf?.meta?.ambiguousResolution).toBe('c2_not_committed');

      // 第二个 active item：to_reintent_prepare
      // 旧版本已入队 outbox item 无 meta.capabilityScope：由 hold/proof scopeHash 派生补齐 intent/leaf。
      const item2 = makeItem({ id: 'ob_prep', requestId: 'req_prep', meta: {}, ambiguousUnresolved: { code: 'timeout', at: NOW, possibleCommit: true } });
      await writeActive(ctx.root, item2);
      const hold2 = buildReconcileHold({
        scopeHash: SCOPE,
        oldRequestId: item2.requestId,
        oldState: 'active',
        definitionDigest: definitionDigestOf(item2),
        latchSnapshot: sha('latch-prep'),
        attempt: 1,
        boundWorker: { ownerToken: 'owner_1', epoch: 1, sessionId: SESSION, pid: process.pid, startTime: 1, workerTokenHash: WORKER_TOKEN_HASH },
        now: NOW,
      });
      await applyReconcileHold(ctx.host, item2, 'active', hold2, { fence: fence(), now: NOW });
      const proof2 = makeProof({ holdToken: hold2.holdToken, oldRequestId: 'req_prep', outcome: 'not_committed', nonce: '2'.repeat(32) });
      const prep = await settleReconcileHold(ctx.host, fence(), inputFor(item2, hold2, proof2, {
        outcome: 'not_committed',
        decision: 'to_reintent_prepare',
        location: { area: 'active', itemId: item2.id },
      }), { proofKey: PROOF_KEY, now: NOW });
      expect(prep.status).toBe('settled');
      if (prep.status === 'settled') expect(prep.decision).toBe('to_reintent_prepare');
      const intent = await readReintentIntent(ctx.root, item2.id);
      expect(intent?.status).toBe('prepared');
      expect(intent?.s0Stage).toBe('installed');
      expect(intent?.old?.capabilityScope).toMatchObject({ v: 1, scopeHash: SCOPE, requestId: 'req_prep' });
      expect(intent?.old?.oldScopeHash).toBe(SCOPE);
      expect(intent?.settlementHold).toMatchObject({
        phase: 'reintent-prepare',
        outcome: 'not_committed',
        holdToken: hold2.holdToken,
        scopeHash: SCOPE,
      });
      const converted = await readJsonFile<OutboxItem>(join(ctx.root, 'ob_prep.json'));
      expect(converted?.state).toBe('pending');
      expect(converted?.reconcileHold).toBeUndefined();
      expect(converted?.reintentIntent).toEqual(expectedReintentIntent(intent!));
      expect(converted?.meta?.capabilityScope).toMatchObject({ v: 1, scopeHash: SCOPE, requestId: 'req_prep' });

      // dead restore_dead
      const dead = makeItem({ id: 'ob_dead2', requestId: 'req_dead2', state: 'dead', deadAt: NOW - 5000, ambiguousUnresolved: { code: 'timeout', at: NOW, possibleCommit: true } });
      await writeDead(ctx.deadRoot, dead);
      const deadHold = buildReconcileHold({
        scopeHash: SCOPE,
        oldRequestId: dead.requestId,
        oldState: 'dead',
        definitionDigest: definitionDigestOf(dead),
        latchSnapshot: sha('latch-dead'),
        attempt: 1,
        boundWorker: { ownerToken: 'owner_1', epoch: 1, sessionId: SESSION, pid: process.pid, startTime: 1, workerTokenHash: WORKER_TOKEN_HASH },
        now: NOW,
      });
      await applyReconcileHold(ctx.host, dead, 'dead', deadHold, { fence: fence(), now: NOW });
      const deadProof = makeProof({ holdToken: deadHold.holdToken, outcome: 'not_committed', nonce: '3'.repeat(32) });
      const deadRestore = await settleReconcileHold(ctx.host, fence(), inputFor(dead, deadHold, deadProof, {
        outcome: 'not_committed',
        decision: 'restore_dead',
        oldState: 'dead',
        location: { area: 'dead', itemId: dead.id },
      }), { proofKey: PROOF_KEY, now: NOW });
      expect(deadRestore.status).toBe('settled');
      const deadAfter = await readJsonFile<OutboxItem>(join(ctx.deadRoot, `${dead.id}.json`));
      expect(deadAfter?.state).toBe('dead');
      expect(deadAfter?.reconcileHold).toBeUndefined();
    } finally {
      await ctx.cleanup();
    }
  });

  it('普通 dead committed：保持 dead 原位 + meta.deadSettlement + 通用 done/dead-<hash>.json；不写 reintent 目录', async () => {
    const ctx = await makeHost();
    try {
      const dead = makeItem({ id: 'ob_amb_dead', requestId: 'req_amb_dead', state: 'dead', deadAt: NOW - 1000, ambiguousUnresolved: { code: 'timeout', at: NOW, possibleCommit: true } });
      await writeDead(ctx.deadRoot, dead);
      const hold = buildReconcileHold({
        scopeHash: SCOPE,
        oldRequestId: dead.requestId,
        oldState: 'dead',
        definitionDigest: definitionDigestOf(dead),
        latchSnapshot: sha('latch-amb-dead'),
        attempt: 2,
        boundWorker: { ownerToken: 'owner_1', epoch: 1, sessionId: SESSION, pid: process.pid, startTime: 1, workerTokenHash: WORKER_TOKEN_HASH },
        now: NOW,
      });
      await applyReconcileHold(ctx.host, dead, 'dead', hold, { fence: fence(), now: NOW });
      const proof = makeProof({ holdToken: hold.holdToken, attempt: 2, outcome: 'committed', nonce: '4'.repeat(32) });
      const result = await settleReconcileHold(ctx.host, fence(), {
        scopeHash: SCOPE,
        holdToken: hold.holdToken,
        attempt: 2,
        definitionDigest: hold.definitionDigest,
        latchSnapshot: hold.latchSnapshot,
        oldState: 'dead',
        location: { area: 'dead', itemId: dead.id },
        outcome: 'committed',
        evidenceIds: ['node:d1'],
        evidenceHashes: [EVIDENCE],
        evidenceHash: EVIDENCE,
        proof,
      }, { proofKey: PROOF_KEY, now: NOW });
      expect(result.status).toBe('settled');
      const deadAfter = await readJsonFile<OutboxItem>(join(ctx.deadRoot, `${dead.id}.json`));
      expect(deadAfter?.state).toBe('dead');
      expect(deadAfter?.reconcileHold).toBeUndefined();
      expect(deadAfter?.meta?.deadSettlement).toMatchObject({ kind: 'ambiguous_committed', holdToken: hold.holdToken, attempt: 2 });
      expect(deadAfter?.meta?.reintentCommittedSettled).toBeUndefined();
      expect(deadAfter?.meta?.ambiguousResolution).toBeUndefined();
      const donePath = join(ctx.home, 'reconcile', 'done', `dead-${sha(dead.id)}.json`);
      const done = await readJsonFile<Record<string, unknown>>(donePath);
      expect(done).toMatchObject({ kind: 'dead_settlement_done', itemId: dead.id, outcome: 'committed', holdToken: hold.holdToken });
      const reintentDoneDir = await readdir(join(ctx.root, 'reconcile', 'done')).catch(() => []);
      expect(reintentDoneDir.some((name) => name.startsWith('reintent-'))).toBe(false);
      // dead 文件保留（不立即物理删）
      expect((await deadCleanupProtection(ctx.host, deadAfter!, NOW + 1))).toMatchObject({ protected: false });
    } finally {
      await ctx.cleanup();
    }
  });

  it('reintent intent-bound replaced committed（S2 late committed）：写 meta.reintentCommittedSettled + done authority_committed，不发布新 active', async () => {
    const ctx = await makeHost();
    try {
      const old = makeItem({ id: 'ob_rep', requestId: 'req_rep' });
      await writeActive(ctx.root, old);
      const planned = planReintentIntent({ oldItem: old, reason: 'state_unknown', now: NOW });
      const intent0 = await writePreparedReintentIntent(ctx.host, { oldItem: old, reason: 'state_unknown', now: NOW }, { now: NOW });
      const hold: ReintentSettlementHoldFinal = {
        holdToken: 'hold_rep', scopeHash: SCOPE, oldRequestId: old.requestId, evidenceHash: EVIDENCE,
        outcome: 'not_committed', phase: 'reintent-prepare', reintentKey: intent0.reintentKey,
        oldLineageRootId: old.id, oldRoot: old.id, attempt: 1,
        boundWorker: { ownerToken: 'owner_1', epoch: 1, sessionId: SESSION, pid: process.pid, startTime: 1, workerTokenHash: WORKER_TOKEN_HASH },
        updatedAt: NOW,
      };
      await installReintentFinalHold(ctx.host, old.id, { settlementHold: hold, oldScopeHash: SCOPE }, { now: NOW });
      await runReintentS1(ctx.host, old.id, { now: NOW });
      const proof = makeProof({
        holdToken: 'hold_rep',
        outcome: 'committed',
        reintentKey: planned.reintentKey,
        oldLineageRootId: old.id,
        nonce: '5'.repeat(32),
      });
      const result = await settleReconcileHold(ctx.host, fence(), {
        scopeHash: SCOPE,
        holdToken: 'hold_rep',
        attempt: 1,
        definitionDigest: definitionDigestOf(old),
        latchSnapshot: sha('latch-rep'),
        oldState: 'active',
        location: { area: 'replaced', itemId: old.id },
        outcome: 'committed',
        evidenceIds: ['node:r1'],
        evidenceHashes: [EVIDENCE],
        evidenceHash: EVIDENCE,
        proof,
      }, { proofKey: PROOF_KEY, now: NOW });
      expect(result.status).toBe('settled');
      const replaced = await readJsonFile<OutboxItem>(join(ctx.root, 'replaced', `${old.id}.json`));
      expect(replaced?.state).toBe('replaced');
      expect(replaced?.meta?.reintentCommittedSettled).toMatchObject({
        kind: 'reintent', holdToken: 'hold_rep', reintentKey: planned.reintentKey, oldLineageRootId: old.id,
      });
      const done = await readJsonFile<Record<string, unknown>>(join(ctx.root, 'reconcile', 'done', `reintent-${planned.reintentKey}.json`));
      expect(done).toMatchObject({ outcome: 'authority_committed', settledCommitted: true, newId: planned.new.id });
      expect(await readJsonFile<OutboxItem>(join(ctx.root, `${planned.new.id}.json`))).toBeNull();
      expect(await readReintentIntent(ctx.root, old.id)).toBeNull();
      // 不写 reintent 目录残留（intent 已删）
      expect(await listReintentIntents(ctx.root)).toHaveLength(0);
      expect(intent0.reintentKey).toBe(planned.reintentKey);
    } finally {
      await ctx.cleanup();
    }
  });
  it('first-review P1-8：cleanupDead 在 lineage lock 被占用时跳过（不删除），锁释放后按保留期删除', async () => {
    const ctx = await makeHost();
    try {
      const dead = makeItem({
        id: 'ob_cleanup_locked', requestId: 'req_cl', state: 'dead',
        deadAt: NOW - 31 * 24 * 60 * 60 * 1000,
      });
      await writeDead(ctx.deadRoot, dead);
      let inside = -1;
      await ctx.host.withLineageLock(dead.lineageRootId ?? dead.id, 'other_owner_hold', NOW, async () => {
        inside = await ctx.outbox.cleanupDead(NOW, 30);
      });
      expect(inside).toBe(0);
      expect(await readJsonFile<OutboxItem>(join(ctx.deadRoot, 'ob_cleanup_locked.json'))).not.toBeNull();
      expect(await ctx.outbox.cleanupDead(NOW, 30)).toBe(1);
      expect(await readJsonFile<OutboxItem>(join(ctx.deadRoot, 'ob_cleanup_locked.json'))).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });
  it('rebase P1：cleanupDead/cleanup 对 corrupt dead JSON、非 OutboxItem dead 文件按文件名 fallback 加锁清理', async () => {
    for (const op of ['cleanupDead', 'cleanup']) {
      const ctx = await makeHost();
      try {
        await writeFile(join(ctx.deadRoot, 'corrupt-dead.json'), '{bad-json', { mode: 0o600 });
        await writeFile(join(ctx.deadRoot, 'odd-dead.json'), JSON.stringify({ foo: 1 }), { mode: 0o600 });
        if (op === 'cleanupDead') {
          expect(await ctx.outbox.cleanupDead(NOW, 0)).toBe(2);
        } else {
          expect(await ctx.outbox.cleanup(NOW, 0)).toMatchObject({ expired: 0, deadRemoved: 2 });
        }
        await expect(stat(join(ctx.deadRoot, 'corrupt-dead.json'))).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(stat(join(ctx.deadRoot, 'odd-dead.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await ctx.cleanup();
      }
    }
  });

  const posixIt = process.platform === 'win32' ? it.skip : it;
  posixIt('rebase P1：cleanupDead/cleanup 对 dead 初始读取 I/O 错误（EACCES）透传不吞错', async () => {
    for (const op of ['cleanupDead', 'cleanup']) {
      const ctx = await makeHost();
      try {
        const dead = makeItem({
          id: 'ob_blocked_read', requestId: 'req_blocked', state: 'dead',
          deadAt: NOW - 31 * 24 * 60 * 60 * 1000,
        });
        const blockedPath = join(ctx.deadRoot, `${dead.id}.json`);
        await writeDead(ctx.deadRoot, dead);
        await chmod(blockedPath, 0o000);
        const run = op === 'cleanupDead'
          ? ctx.outbox.cleanupDead(NOW, 30)
          : ctx.outbox.cleanup(NOW, 30);
        await expect(run).rejects.toMatchObject({ code: 'EACCES' });
        await chmod(blockedPath, 0o600);
        await expect(stat(blockedPath)).resolves.toBeTruthy();
      } finally {
        await chmod(join(ctx.deadRoot, 'ob_blocked_read.json'), 0o600).catch(() => undefined);
        await ctx.cleanup();
      }
    }
  });

  it('P1-2：prepared raw intent + authority_committed done 审计允许 committed settle 删除 raw，不抛 outbox_conflict', async () => {
    const ctx = await makeHost();
    try {
      const old = makeItem({ id: 'ob_prep_c', requestId: 'req_prep_c' });
      await writeActive(ctx.root, old);
      const planned = planReintentIntent({ oldItem: old, reason: 'state_unknown', now: NOW });
      const raw = await writePreparedReintentIntent(ctx.host, { oldItem: old, reason: 'state_unknown', now: NOW }, { now: NOW });
      expect(raw.status).toBe('prepared');
      const finalHold: ReintentSettlementHoldFinal = {
        holdToken: 'hold_prep_c', scopeHash: SCOPE, oldRequestId: old.requestId,
        evidenceHash: EVIDENCE, outcome: 'committed', phase: 'reintent-authority-committed',
        reintentKey: raw.reintentKey, oldLineageRootId: old.id, oldRoot: old.id, attempt: 1,
        boundWorker: { ownerToken: 'owner_1', epoch: 1, sessionId: SESSION, pid: process.pid, startTime: 1, workerTokenHash: WORKER_TOKEN_HASH },
        updatedAt: NOW,
      };
      await installReintentFinalHold(ctx.host, old.id, {
        settlementHold: finalHold, oldScopeHash: SCOPE, oldRequestId: old.requestId,
      }, { now: NOW, expectedReintentKey: raw.reintentKey });
      const proof = makeProof({
        holdToken: 'hold_prep_c', oldRequestId: old.requestId, outcome: 'committed',
        reintentKey: planned.reintentKey, oldLineageRootId: old.id, nonce: '6'.repeat(32),
      });
      const result = await settleReconcileHold(ctx.host, fence(), {
        scopeHash: SCOPE, holdToken: 'hold_prep_c', attempt: 1,
        definitionDigest: definitionDigestOf(old), latchSnapshot: sha('latch-prep-c'),
        oldState: 'active', location: { area: 'active', itemId: old.id }, outcome: 'committed',
        evidenceIds: ['node:p1'], evidenceHashes: [EVIDENCE], evidenceHash: EVIDENCE, proof,
      }, { proofKey: PROOF_KEY, now: NOW });
      expect(result.status).toBe('settled');
      expect(await readReintentIntent(ctx.root, old.id)).toBeNull();
      expect(await readJsonFile(join(ctx.root, `${old.id}.json`))).toBeNull();
      expect(await readReintentDone({ reconcileRoot: ctx.host.reconcileRoot }, raw.reintentKey)).toMatchObject({
        outcome: 'authority_committed', settledCommitted: true,
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it('P1-3：crash after intent committed leaf before done，重试 duplicate 完成 done/raw 清理（不遗留 recoveryBlocked）', async () => {
    const ctx = await makeHost();
    try {
      const old = makeItem({ id: 'ob_dup_c', requestId: 'req_dup_c' });
      await writeActive(ctx.root, old);
      const planned = planReintentIntent({ oldItem: old, reason: 'state_unknown', now: NOW });
      const raw = await writePreparedReintentIntent(ctx.host, { oldItem: old, reason: 'state_unknown', now: NOW }, { now: NOW });
      const initialHold: ReintentSettlementHoldFinal = {
        holdToken: 'hold_dup_c', scopeHash: SCOPE, oldRequestId: old.requestId,
        evidenceHash: EVIDENCE, outcome: 'not_committed', phase: 'reintent-prepare',
        reintentKey: raw.reintentKey, oldLineageRootId: old.id, oldRoot: old.id, attempt: 1,
        boundWorker: { ownerToken: 'owner_1', epoch: 1, sessionId: SESSION, pid: process.pid, startTime: 1, workerTokenHash: WORKER_TOKEN_HASH },
        updatedAt: NOW,
      };
      await installReintentFinalHold(ctx.host, old.id, {
        settlementHold: initialHold, oldScopeHash: SCOPE, oldRequestId: old.requestId,
      }, { now: NOW, expectedReintentKey: raw.reintentKey });
      await runReintentS1(ctx.host, old.id, { now: NOW });
      const proof = makeProof({
        holdToken: 'hold_dup_c', oldRequestId: old.requestId, outcome: 'committed',
        reintentKey: planned.reintentKey, oldLineageRootId: old.id, nonce: '8'.repeat(32),
      });
      const input: SettleReconcileHoldInput = {
        scopeHash: SCOPE, holdToken: 'hold_dup_c', attempt: 1,
        definitionDigest: definitionDigestOf(old), latchSnapshot: sha('latch-dup'),
        oldState: 'active', location: { area: 'replaced', itemId: old.id }, outcome: 'committed',
        evidenceIds: ['node:d1'], evidenceHashes: [EVIDENCE], evidenceHash: EVIDENCE, proof,
      };
      let crashed = false;
      try {
        await settleReconcileHold(ctx.host, fence(), input, {
          proofKey: PROOF_KEY, now: NOW,
          fault: (phase) => { if (phase === 'after-intent-committed-leaf') throw new Error('crash after intent leaf'); },
        });
      } catch { crashed = true; }
      expect(crashed).toBe(true);
      const leafAfterCrash = await readJsonFile<OutboxItem>(join(ctx.root, 'replaced', `${old.id}.json`));
      expect(leafAfterCrash?.meta?.reintentCommittedSettled).toMatchObject({ kind: 'reintent', oldLineageRootId: old.id });
      expect(await readReintentDone({ reconcileRoot: ctx.host.reconcileRoot }, raw.reintentKey)).toBeNull();
      expect(await readReintentIntent(ctx.root, old.id)).not.toBeNull();
      const proof2 = makeProof({
        holdToken: 'hold_dup_c', oldRequestId: old.requestId, outcome: 'committed',
        reintentKey: planned.reintentKey, oldLineageRootId: old.id, nonce: '9'.repeat(32), now: NOW + 1000,
      });
      const retried = await settleReconcileHold(ctx.host, fence(), { ...input, proof: proof2 }, {
        proofKey: PROOF_KEY, now: NOW + 1000,
      });
      expect(retried.status).toBe('duplicate');
      expect(await readReintentDone({ reconcileRoot: ctx.host.reconcileRoot }, raw.reintentKey)).toMatchObject({
        outcome: 'authority_committed', settledCommitted: true,
      });
      expect(await readReintentIntent(ctx.root, old.id)).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });

  it('P1-W：recoveryBlocked staging cleanup 从持久 live replay lease 构造保护集（不物理删 leased staging）', async () => {
    const ctx = await makeHost();
    try {
      ctx.host.recoveryBlockedFlag = true;
      const item = makeItem({ id: 'ob_stage_lease', requestId: 'req_stage_lease', state: 'active' });
      await writeActive(ctx.root, {
        ...item,
        meta: { ...item.meta, stagingChunkIds: ['stg_live'] },
        replayLeaseUntil: NOW + 60_000,
      } as OutboxItem);
      let protectedIds = new Set<string>();
      const { result } = await cleanupDependencies(
        ctx.host, NOW, ['stg_live', 'stg_expired'],
        (protectedStagingIds) => { protectedIds = new Set(protectedStagingIds); return 0; },
      );
      expect(result).toBe(0);
      expect(protectedIds.has('stg_live')).toBe(true);
      expect(protectedIds.has('stg_expired')).toBe(false);
    } finally {
      await ctx.cleanup();
    }
  });
});
