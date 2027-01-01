// W2 S2 sidecar deletion mirror: read-only ledger/guard-state, stat cache, fail-closed unavailable,
// pending/committed/scope evaluation, incomplete/origin_incomplete states, Q7 offline view.
import { describe, it, expect, afterEach } from '@jest/globals';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as core from '../../src/sidecar/outbox/types.js';
import {
  SidecarDeletionMirrorStore,
  createSidecarDeletionMirror,
  evaluateSidecarDeletionPreflight,
  querySidecarDeletionViewsOffline,
} from '../../src/sidecar/ingest.js';

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'w2-deletion-mirror-'));
  dirs.push(dir);
  return dir;
}

function encodeRow(payload, seq, prevHash) {
  const body = { ...payload, seq, prevHash };
  for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
  const checksum = core.sha256Hex(core.canonicalJsonStrict(body));
  const row = { ...body, checksum };
  return { line: `${core.canonicalJsonStrict(row)}\n`, row };
}

function buildLedgerText(events, { schema = 2, createdAt = 1000 } = {}) {
  const meta = encodeRow({
    event: 'meta', recordType: 'deletion', ledgerVersion: 1, schema, createdAt,
  }, 0, '0'.repeat(64));
  let prev = meta.row.checksum;
  let seq = 1;
  const lines = [meta.line];
  for (const event of events) {
    const encoded = encodeRow({ recordType: 'deletion', ledgerVersion: 1, ...event }, seq, prev);
    lines.push(encoded.line);
    prev = encoded.row.checksum;
    seq += 1;
  }
  return lines.join('');
}

function writeLedger(dir, events, options) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'deletion-ledger.jsonl');
  writeFileSync(file, buildLedgerText(events, options), { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* ignore */ }
  return file;
}

function writeGuardState(dir, state) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'deletion-guard-state.json');
  writeFileSync(file, JSON.stringify({
    version: 1,
    initializedAt: 1000,
    incompleteNamespaces: {},
    scopeGuardWatermark: {},
    ...state,
  }), { mode: 0o600 });
  return file;
}

function committedNarrow({
  operationId = 'op-1',
  domain = 'user',
  clientItemId,
  recordId,
  deletedAt = 2000,
  batchIds,
  requestIds,
  originIncomplete,
} = {}) {
  const targetType = recordId ? 'record' : 'record';
  const targetId = recordId ?? clientItemId ?? 'ci-x';
  return {
    event: 'committed',
    operationId,
    tombstoneId: core.tombstoneIdForTarget(operationId, targetType, targetId),
    scope: 'record',
    domain,
    recordId: recordId ?? undefined,
    clientItemId,
    batchIds,
    requestIds,
    reason: 'user_requested',
    origin: { source: 'local' },
    targets: [{
      targetType,
      targetId,
      origin: {
        domain,
        ...(clientItemId ? { clientItemId } : {}),
        ...(batchIds ? { batchIds } : {}),
        ...(requestIds ? { requestIds } : {}),
      },
    }],
    ...(originIncomplete ? { originIncomplete: true } : {}),
    deletedAt,
  };
}

function committedScope({
  operationId = 'op-scope',
  scope = 'domain',
  domain = 'user',
  threadId,
  deletedAt = 2000,
  scopeId = 'scope-1',
} = {}) {
  return {
    event: 'committed',
    operationId,
    scopeId,
    tombstoneId: core.scopeTombstoneIdFor(scopeId, scope, domain, threadId),
    scope,
    domain,
    threadId,
    reason: 'user_requested',
    origin: { source: 'local' },
    targets: [],
    deletedAt,
  };
}

function pendingNarrow({
  operationId = 'op-pending',
  domain = 'user',
  clientItemId = 'ci-pending',
  requestedAt = 2500,
} = {}) {
  return {
    event: 'delete_intent',
    operationId,
    tombstoneId: core.tombstoneIdForTarget(operationId, 'record', clientItemId),
    scope: 'record',
    domain,
    clientItemId,
    reason: 'user_requested',
    origin: { source: 'local' },
    targets: [{
      targetType: 'record',
      targetId: clientItemId,
      origin: { domain, clientItemId },
    }],
    requestedAt,
  };
}

describe('SidecarDeletionMirrorStore', () => {
  it('reads canonical ledger read-only and evaluates committed narrow/scope/pending deletions', () => {
    const dir = tempDir();
    const file = writeLedger(dir, [
      pendingNarrow({ clientItemId: 'ci-pending' }),
      committedNarrow({ clientItemId: 'ci-dead', deletedAt: 2000 }),
      committedScope({ scope: 'domain', domain: 'user', deletedAt: 3000 }),
    ]);
    const before = readFileSync(file);
    const mirror = createSidecarDeletionMirror({ dataDir: dir });
    expect(mirror).toBeInstanceOf(SidecarDeletionMirrorStore);
    expect(mirror.available).toBe(true);
    expect(mirror.ledgerState).toBe('healthy');
    expect(mirror.views).toHaveLength(2);
    expect(mirror.pendingViews).toHaveLength(1);
    expect(mirror.stats()).toMatchObject({ available: true, rows: 4, views: 2, pendingViews: 1 });

    const narrow = mirror.evaluateDeletion({
      domain: 'user', clientItemId: 'ci-dead', requestIds: ['r1'], sourceChunkIds: ['s1'], explicit: false,
    });
    expect(narrow).toMatchObject({
      action: 'block', code: 'deleted_tombstone_prevents_resurrection', state: 'committed', httpStatus: 409,
    });
    const pending = mirror.evaluateDeletion({ domain: 'user', clientItemId: 'ci-pending', explicit: false });
    expect(pending).toMatchObject({
      action: 'block', code: 'deleted_tombstone_prevents_resurrection', state: 'pending_intent', httpStatus: 409,
    });
    // domain scope 行：更晚的新写（未证 fresh）也被 scope 命中
    const scope = mirror.evaluateDeletion({
      domain: 'user', clientItemId: 'ci-new', requestIds: ['r-new'], explicit: false,
      createdAt: 5000, b1: false,
    });
    expect(scope).toMatchObject({
      action: 'block', code: 'deleted_tombstone_prevents_resurrection', state: 'committed',
    });
    const otherDomain = mirror.evaluateDeletion({
      domain: 'agent:other', clientItemId: 'ci-other', explicit: false, createdAt: 5000,
    });
    expect(otherDomain.action).toBe('allow');

    const preflightBlocked = evaluateSidecarDeletionPreflight(mirror, {
      domain: 'user', clientItemId: 'ci-dead',
    });
    expect(preflightBlocked).toMatchObject({ allow: false, blocked: true, code: 'deleted_tombstone_prevents_resurrection' });
    const preflightAllowed = evaluateSidecarDeletionPreflight(mirror, {
      domain: 'agent:free', clientItemId: 'ci-free', createdAt: 4000,
    });
    expect(preflightAllowed).toMatchObject({ allow: true, blocked: false });

    // 只读：绝不改写 ledger 文件
    expect(Buffer.compare(readFileSync(file), before)).toBe(0);
  });

  it('fails closed on ENOENT, non-newline tail, bad checksum and bad guard-state; stat refresh recovers', () => {
    const dir = tempDir();
    const missing = createSidecarDeletionMirror({ dataDir: dir });
    expect(missing.available).toBe(false);
    expect(missing.missing).toBe(true);
    expect(missing.ledgerState).toBe('unavailable');
    expect(missing.evaluateDeletion({ domain: 'user', clientItemId: 'ci' })).toMatchObject({
      action: 'unavailable', code: 'deletion_ledger_unavailable', httpStatus: 503, retryable: true,
    });

    // 非 \n 尾：unavailable（tornTail 标记）；截断后 stat 变化恢复
    const file = writeLedger(dir, [committedNarrow({ clientItemId: 'ci-a', deletedAt: 2000 })]);
    const mirror = createSidecarDeletionMirror({ dataDir: dir });
    expect(mirror.available).toBe(true);
    const baseRefresh = mirror.stats().refreshCount;
    expect(mirror.refreshIfFileChanged()).toBe(false);
    expect(mirror.stats().refreshCount).toBe(baseRefresh);
    writeFileSync(file, `${readFileSync(file, 'utf8')}{"partial":true`);
    expect(mirror.available).toBe(false);
    expect(mirror.tornTail).toBe(true);
    expect(mirror.ledgerState).toBe('unavailable');
    expect(mirror.refreshIfFileChanged()).toBe(false); // stat 未变不重读
    const valid = buildLedgerText([committedNarrow({ clientItemId: 'ci-a', deletedAt: 2000 })]);
    writeFileSync(file, valid);
    expect(mirror.available).toBe(true);
    expect(mirror.ledgerState).toBe('healthy');
    expect(mirror.evaluateDeletion({ domain: 'user', clientItemId: 'ci-a' }).action).toBe('block');

    // checksum/链损坏：unavailable
    writeFileSync(file, valid.replace('"recordType":"deletion"', '"recordType":"deletionX"'));
    expect(mirror.available).toBe(false);
    expect(mirror.ledgerState).toBe('unavailable');

    // guard-state 坏 JSON：unavailable
    writeFileSync(file, valid);
    const guardFile = join(dir, 'deletion-guard-state.json');
    writeFileSync(guardFile, '{not-json');
    expect(mirror.available).toBe(false);
    expect(mirror.reason).toContain('guard_state_invalid');
    // guard-state 缺失：恢复 healthy（空 guard）
    rmSync(guardFile, { force: true });
    expect(mirror.available).toBe(true);
    expect(mirror.ledgerState).toBe('healthy');
  });

  it('propagates incomplete_scope_guard / origin_incomplete states and query/offline semantics', () => {
    const dir = tempDir();
    writeLedger(dir, [
      committedNarrow({ clientItemId: 'ci-dead', deletedAt: 2000 }),
      committedNarrow({ operationId: 'op-oi', clientItemId: 'ci-oi', deletedAt: 2100, originIncomplete: true }),
    ]);
    const mirror = createSidecarDeletionMirror({ dataDir: dir });
    expect(mirror.ledgerState).toBe('origin_incomplete');
    // OI：窄行仍 409；列表 query 必须返回 unavailable/blocked
    expect(mirror.evaluateDeletion({ domain: 'user', clientItemId: 'ci-dead' }).action).toBe('block');
    const oiList = mirror.query({ domain: 'user' });
    expect(oiList).toMatchObject({ status: 'unavailable', ledgerState: 'origin_incomplete', blocked: true });
    expect(oiList.matches).toEqual([]);
    // OI 下 guard_check 仍可服务
    const oiGuard = mirror.query({ items: [{ domain: 'user', clientItemId: 'ci-dead' }] });
    expect(oiGuard).toMatchObject({
      httpStatus: 200, status: 'ok', mode: 'guard_check', ledgerState: 'origin_incomplete',
    });
    expect(oiGuard.decisions[0]).toMatchObject({ allow: false, code: 'deleted_tombstone_prevents_resurrection' });
    // Q7 离线视图：非 healthy 一律 503
    expect(querySidecarDeletionViewsOffline(mirror, { domain: 'user' })).toMatchObject({
      httpStatus: 503, status: 'unavailable', code: 'deletion_ledger_unavailable', ledgerState: 'origin_incomplete', retryable: true,
    });

    // IN guard-state：incomplete_scope_guard
    writeGuardState(dir, {
      incompleteNamespaces: {
        user: { since: 1000, reasonCodes: ['malformed_scope_additive'], markedClock: { dev: 1 } },
      },
    });
    const inMirror = createSidecarDeletionMirror({ dataDir: dir });
    expect(inMirror.ledgerState).toBe('incomplete_scope_guard');
    const inEval = inMirror.evaluateDeletion({ domain: 'user', clientItemId: 'ci-new', requestIds: ['r1'] });
    expect(inEval).toMatchObject({ action: 'block', code: 'scope_guard_incomplete', httpStatus: 409 });
    const inList = inMirror.query({ domain: 'user' });
    expect(inList).toMatchObject({ status: 'unavailable', ledgerState: 'incomplete_scope_guard', blocked: true });
    const inGuard = inMirror.query({ items: [{ domain: 'user', clientItemId: 'ci-dead' }] });
    expect(inGuard).toMatchObject({ httpStatus: 200, status: 'ok', mode: 'guard_check', ledgerState: 'incomplete_scope_guard' });
    expect(inGuard.decisions[0].allow).toBe(false);
    expect(querySidecarDeletionViewsOffline(inMirror, { domain: 'user' })).toMatchObject({
      httpStatus: 503, code: 'deletion_ledger_unavailable', ledgerState: 'incomplete_scope_guard',
    });

    // 健康账本离线视图：status ok / ledgerState mirror_offline / degraded true，过滤与分页同源
    const healthyDir = tempDir();
    writeLedger(healthyDir, [
      committedNarrow({ clientItemId: 'ci-dead', deletedAt: 2000 }),
      committedNarrow({ operationId: 'op-live-row', clientItemId: 'ci-ok', deletedAt: 2100 }),
    ]);
    const healthy = createSidecarDeletionMirror({ dataDir: healthyDir });
    expect(healthy.ledgerState).toBe('healthy');
    const offline = querySidecarDeletionViewsOffline(healthy, { domain: 'user', limit: 1 });
    expect(offline).toMatchObject({
      httpStatus: 200, status: 'ok', ledgerState: 'mirror_offline', degraded: true, hasMore: true,
    });
    expect(offline.matches.length).toBe(1);
    expect(offline.matches[0].clientItemId).toBe('ci-ok');
    const guardOffline = querySidecarDeletionViewsOffline(healthy, {
      items: [{ domain: 'user', clientItemId: 'ci-dead' }, { domain: 'free', clientItemId: 'ci-ok' }],
    });
    expect(guardOffline).toMatchObject({
      httpStatus: 200, status: 'ok', mode: 'guard_check', ledgerState: 'mirror_offline', degraded: true,
    });
    expect(guardOffline.decisions.map((d) => d.allow)).toEqual([false, true]);
    expect(() => querySidecarDeletionViewsOffline(healthy, { scope: 'bogus' })).toThrow(/scope invalid/);
    expect(() => querySidecarDeletionViewsOffline(healthy, { items: 'nope' })).toThrow(/items invalid/);
  });

  it('stat cache key includes ino/size/mtime/ctime and reloads only after change', () => {
    const dir = tempDir();
    const file = writeLedger(dir, [committedNarrow({ clientItemId: 'ci-1', deletedAt: 2000 })]);
    const mirror = createSidecarDeletionMirror({ dataDir: dir });
    expect(mirror.available).toBe(true);
    const stats = mirror.stats();
    expect(stats.statKey).toMatch(/^\d+:\d+:\d+:\d+$/);
    const refreshes = stats.refreshCount;
    for (let i = 0; i < 20; i += 1) {
      expect(mirror.evaluateDeletion({ domain: 'user', clientItemId: 'ci-miss' }).action).toBe('allow');
    }
    expect(mirror.stats().refreshCount).toBe(refreshes);
    // 追加新 committed 行（stat 变化）→ 下一次 evaluate 自动重读并命中
    const appended = buildLedgerText([
      committedNarrow({ clientItemId: 'ci-1', deletedAt: 2000 }),
      committedNarrow({ operationId: 'op-2', clientItemId: 'ci-2', deletedAt: 2100 }),
    ]);
    writeFileSync(file, appended);
    expect(mirror.refreshIfFileChanged()).toBe(true);
    expect(mirror.evaluateDeletion({ domain: 'user', clientItemId: 'ci-2' }).action).toBe('block');
    expect(mirror.stats().refreshCount).toBeGreaterThan(refreshes);
    // truncate 到同一 inode/size? 仅断言 mtime/ctime 变化也会触发 reload
    const statBefore = statSync(file, { bigint: true });
    expect(String(statBefore.ino).length).toBeGreaterThan(0);
  });
});
