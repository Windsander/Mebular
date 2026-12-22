// B1 PR-3b DeletionLedger direct contract: write-ahead intent/committed
// ordering, pending intent blocking vs committed query, contentHash secondary
// matching, new-source exemptions, torn/corrupt/unreadable fail-closed,
// 30d retention floor + replay-window-closed purge proof and graph rebuild.

import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from '@jest/globals';
import {
  DELETION_LEDGER_FILE,
  DELETION_LEDGER_RETENTION_MS,
  DeletionLedger,
  DeletionLedgerError,
} from '../../packages/mcp/src/deletion-ledger.mjs';
import {
  LocalDeletionMirror,
  deletionEntryMatches,
  typedHashRelation,
} from '../../packages/memory-runtime/src/sidecar/deletion-mirror.ts';

const T0 = 1_700_000_000_000;
const dirs = [];

function tempDir(prefix = 'b1-deletion-ledger-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function newLedger(dir, { now = () => T0 } = {}) {
  return new DeletionLedger({ dataDir: dir, now });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try { chmodSync(dir, 0o700); } catch { /* ignore */ }
    try { chmodSync(join(dir, DELETION_LEDGER_FILE), 0o600); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('DeletionLedger direct contract', () => {
  it('writes durable intent/committed with 0700/0600 and never exposes intent as completed tombstone', async () => {
    const dir = tempDir();
    const ledger = newLedger(dir);
    expect((await ledger.init()).ok).toBe(true);
    const file = join(dir, DELETION_LEDGER_FILE);
    if (process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    const intent = await ledger.appendIntent({
      scope: 'record',
      domain: 'user',
      targets: [{ targetType: 'record', targetId: 'rec_1' }],
      clientItemId: 'ci_old',
      batchIds: ['b_old'],
      sourceChunkIds: ['c_old'],
      contentHash: 'a'.repeat(64),
      origin: { source: 'local', actorId: 'user', idempotencyKey: 'idem_del_1' },
      deletedBy: 'user',
      reason: 'record_deleted',
      requestedAt: T0,
    });
    expect(intent.operationId).toMatch(/^delop_/);
    const pendingQuery = await ledger.query({ recordId: 'rec_1' });
    expect(pendingQuery.status).toBe('ok');
    expect(pendingQuery.committed).toHaveLength(0);
    expect(pendingQuery.pendingIntents).toHaveLength(1);
    expect(pendingQuery.pendingIntents[0]).toMatchObject({
      operationId: intent.operationId,
      state: 'pending_intent',
      blocked: true,
      recordId: 'rec_1',
    });
    expect(pendingQuery.blocked).toBe(true);
    expect(pendingQuery.matches[0].state).toBe('pending_intent');
    const pendingBlock = ledger.matchesDeletion({ recordId: 'rec_1' });
    expect(pendingBlock).toMatchObject({ blocked: true, state: 'pending_intent' });

    const committed = await ledger.appendCommitted({
      operationId: intent.operationId,
      tombstones: [{
        targetType: 'record', targetId: 'rec_1', recordId: 'rec_1', scope: 'record', domain: 'user',
        clientItemId: 'ci_old', batchIds: ['b_old'], sourceChunkIds: ['c_old'], contentHash: 'a'.repeat(64),
        origin: { source: 'local', actorId: 'user' }, deletedAt: T0, deletedBy: 'user', reason: 'record_deleted',
      }],
    });
    expect(committed).toHaveLength(1);
    const committedQuery = await ledger.query({ recordId: 'rec_1' });
    expect(committedQuery.status).toBe('ok');
    expect(committedQuery.committed).toHaveLength(1);
    expect(committedQuery.pendingIntents).toHaveLength(0);
    expect(committedQuery.blocked).toBe(false);
    expect(committedQuery.matches[0]).toMatchObject({
      state: 'committed',
      recordId: 'rec_1',
      clientItemId: 'ci_old',
      batchIds: ['b_old'],
      deletionEpoch: 1,
    });
    expect(JSON.stringify(committedQuery)).not.toContain('body text');
    expect(ledger.epochOf('user')).toBe(1);
    // Duplicate committed tombstone is idempotent.
    const duplicate = await ledger.appendCommitted({
      operationId: intent.operationId,
      tombstones: [{ targetType: 'record', targetId: 'rec_1', recordId: 'rec_1', scope: 'record', domain: 'user', origin: { source: 'local' }, deletedAt: T0 }],
    });
    expect(duplicate).toHaveLength(0);
    const fileLines = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(fileLines[0].recordType).toBe('meta');
    expect(fileLines[0].createdAt).toBe(T0);
    expect(fileLines.every((line, index) => index === 0 || line.prevHash === fileLines[index - 1].checksum)).toBe(true);
  });

  it('aborted intent releases blocking without phantom committed tombstone', async () => {
    const dir = tempDir();
    const ledger = newLedger(dir);
    await ledger.init();
    const intent = await ledger.appendIntent({
      scope: 'record', domain: 'user', targets: [{ targetType: 'record', targetId: 'rec_abort' }],
      origin: { source: 'local' }, requestedAt: T0,
    });
    expect(ledger.pendingIntents()).toHaveLength(1);
    await ledger.appendAborted({ operationId: intent.operationId, abortedAt: T0 + 1, reason: 'zero_changes' });
    expect(ledger.pendingIntents()).toHaveLength(0);
    expect(ledger.matchesDeletion({ recordId: 'rec_abort' }).blocked).toBe(false);
    const query = await ledger.query({ recordId: 'rec_abort' });
    expect(query.committed).toHaveLength(0);
    expect(query.pendingIntents).toHaveLength(0);
  });

  it('matches origins/contentHash secondary and exempts new request/source and domain/thread after deletion', async () => {
    const dir = tempDir();
    const ledger = newLedger(dir);
    await ledger.init();
    const tombstones = [
      {
        targetType: 'record', targetId: 'rec_old', recordId: 'rec_old', scope: 'record', domain: 'user',
        clientItemId: 'ci_old', batchIds: ['b_old'], requestIds: ['req_old'], sourceChunkIds: ['c_old'],
        contentHash: 'a'.repeat(64), origin: { source: 'local' }, deletedAt: T0, deletedBy: 'user', reason: 'delete',
      },
      {
        targetType: 'record', targetId: 'rec_thread', recordId: 'rec_thread', scope: 'thread', domain: 'task:th_1',
        threadId: 'th_1', batchIds: ['b_thread_listed'], origin: { source: 'local' }, deletedAt: T0 + 100, deletedBy: 'user', reason: 'thread_delete',
      },
    ];
    await ledger.appendCommitted({ operationId: 'delop_seed', tombstones });
    // Explicit primary origins match; typed hash never vetoes a primary match
    // (same-kind mismatch is audit-only per deletion-origin-v1).
    expect(ledger.matchesDeletion({ recordId: 'rec_old' }).blocked).toBe(true);
    expect(ledger.matchesDeletion({ clientItemId: 'ci_old', contentHash: 'a'.repeat(64), hashKind: 'record_semantic' }).blocked).toBe(true);
    expect(ledger.matchesDeletion({ clientItemId: 'ci_old', contentHash: 'b'.repeat(64), hashKind: 'record_semantic' }).blocked).toBe(true);
    expect(ledger.matchesDeletion({ requestIds: ['req_old'] }).blocked).toBe(true);
    expect(ledger.matchesDeletion({ batchId: 'b_old' }).blocked).toBe(true);
    expect(ledger.matchesDeletion({ sourceChunkIds: ['c_old'] }).blocked).toBe(true);
    // contentHash alone is NEVER a standalone resurrection proof.
    expect(ledger.matchesDeletion({ contentHash: 'a'.repeat(64) }).blocked).toBe(false);
    // New explicit rewrite with new clientItemId + new requestId + same content is allowed.
    expect(ledger.matchesDeletion({
      clientItemId: 'ci_new', requestId: 'req_new', contentHash: 'a'.repeat(64), createdAt: T0 + 500,
    }).blocked).toBe(false);
    // Same text but new sourceChunkId/request/batch (new source) is allowed.
    expect(ledger.matchesDeletion({
      requestId: 'req_b1_new', batchId: 'b_new', sourceChunkIds: ['c_new'], contentHash: 'a'.repeat(64), createdAt: T0 + 500,
    }).blocked).toBe(false);
    // domain/thread scope: listed old batch matches; new request/source created after deletedAt does not.
    expect(ledger.matchesDeletion({ batchId: 'b_thread_listed', domain: 'task:th_1', threadId: 'th_1' }).blocked).toBe(true);
    expect(ledger.matchesDeletion({
      domain: 'task:th_1', threadId: 'th_1', requestId: 'req_new_after', sourceChunkIds: ['c_new_after'], createdAt: T0 + 500,
    }).blocked).toBe(false);
    expect(ledger.matchesDeletion({ domain: 'task:th_1', threadId: 'th_1', createdAt: T0 + 50 }).blocked).toBe(true);
    // contentHash-only query returns candidates in a separate field (never committed/matches proof).
    const byHash = await ledger.query({ contentHash: 'a'.repeat(64) });
    expect(byHash.committed).toHaveLength(0);
    expect(byHash.matches).toHaveLength(0);
    expect(byHash.contentHashCandidates).toHaveLength(1);
    expect(byHash.contentHashOnly).toBe(true);
    expect(byHash.contentHashCandidates[0].contentHashOnly).toBe(true);
    const byThread = await ledger.query({ threadId: 'th_1', domain: 'task:th_1' });
    expect(byThread.committed.some((entry) => entry.recordId === 'rec_thread')).toBe(true);
  });

  it('quarantines torn tail and fails closed on corrupt/unreadable ledger', async () => {
    const dir = tempDir();
    const ledger = newLedger(dir);
    await ledger.init();
    await ledger.appendCommitted({
      operationId: 'delop_torn',
      tombstones: [{ targetType: 'record', targetId: 'rec_torn', recordId: 'rec_torn', scope: 'record', domain: 'user', origin: { source: 'local' }, deletedAt: T0 }],
    });
    const file = join(dir, DELETION_LEDGER_FILE);
    writeFileSync(file, '{"recordType":"deletion","ledgerVersion":1,"event":"committed"', { flag: 'a' });
    const reopened = newLedger(dir);
    const init = await reopened.init();
    expect(init.ok).toBe(true);
    expect(init.quarantinedTorn).not.toBeNull();
    expect((await reopened.query({ recordId: 'rec_torn' })).committed).toHaveLength(1);
    expect(readdirSync(dir).some((name) => name.includes('.torn-'))).toBe(true);

    const corruptDir = tempDir();
    const good = newLedger(corruptDir);
    await good.init();
    await good.appendCommitted({
      operationId: 'delop_corrupt',
      tombstones: [{ targetType: 'record', targetId: 'rec_c', recordId: 'rec_c', scope: 'record', domain: 'user', origin: { source: 'local' }, deletedAt: T0 }],
    });
    const corruptFile = join(corruptDir, DELETION_LEDGER_FILE);
    const lines = readFileSync(corruptFile, 'utf8').trim().split('\n');
    lines[0] = lines[0].replace('"createdAt":1700000000000', '"createdAt":1');
    writeFileSync(corruptFile, `${lines.join('\n')}\n`);
    const broken = newLedger(corruptDir);
    expect((await broken.init()).ok).toBe(false);
    const brokenQuery = await broken.query({ recordId: 'rec_c' });
    expect(brokenQuery.status).toBe('unavailable');
    expect(brokenQuery.blocked).toBe(true);
    expect(brokenQuery.committed).toHaveLength(0);
    expect(broken.matchesDeletion({ recordId: 'rec_c' })).toMatchObject({ blocked: true, unavailable: true });
    await expect(broken.appendIntent({ scope: 'record', domain: 'user', targets: [{ targetType: 'record', targetId: 'rec_x' }] }))
      .rejects.toBeInstanceOf(DeletionLedgerError);

    if (process.platform !== 'win32') {
      const unreadableDir = tempDir();
      const seeded = newLedger(unreadableDir);
      await seeded.init();
      await seeded.appendCommitted({
        operationId: 'delop_u',
        tombstones: [{ targetType: 'record', targetId: 'rec_u', recordId: 'rec_u', scope: 'record', domain: 'user', origin: { source: 'local' }, deletedAt: T0 }],
      });
      chmodSync(join(unreadableDir, DELETION_LEDGER_FILE), 0o000);
      const unreadable = newLedger(unreadableDir);
      expect((await unreadable.init()).ok).toBe(false);
      expect((await unreadable.query({ recordId: 'rec_u' })).status).toBe('unavailable');
      chmodSync(join(unreadableDir, DELETION_LEDGER_FILE), 0o600);
    }
  });

  it('rotates and purges only after 30d floor + closed replay windows + no pending/active refs', async () => {
    const dir = tempDir();
    let clock = T0;
    const ledger = newLedger(dir, { now: () => clock });
    await ledger.init();
    const intent = await ledger.appendIntent({
      scope: 'record', domain: 'user', targets: [{ targetType: 'record', targetId: 'rec_purge' }],
      origin: { source: 'local' }, requestedAt: T0,
    });
    await ledger.appendCommitted({
      operationId: intent.operationId,
      tombstones: [{ targetType: 'record', targetId: 'rec_purge', recordId: 'rec_purge', scope: 'record', domain: 'user', origin: { source: 'local' }, deletedAt: T0 }],
    });
    const rotated = await ledger.rotate();
    expect(rotated.rotated).toBe(true);
    expect((await ledger.query({ recordId: 'rec_purge' })).committed).toHaveLength(1);

    const beforeFloor = await ledger.compact({ now: T0 + DELETION_LEDGER_RETENTION_MS - 1, windowsClosed: true });
    expect(beforeFloor).toMatchObject({ purged: 0, blockedReason: 'retention_floor' });
    const afterFloorOpenWindows = await ledger.compact({ now: T0 + DELETION_LEDGER_RETENTION_MS + 1, windowsClosed: false });
    expect(afterFloorOpenWindows).toMatchObject({ purged: 0, blockedReason: 'replay_windows_open' });
    const activeRefs = await ledger.compact({ now: T0 + DELETION_LEDGER_RETENTION_MS + 1, windowsClosed: true, activeRefs: [{ recordId: 'rec_purge' }] });
    expect(activeRefs).toMatchObject({ purged: 0, blockedReason: 'active_refs' });
    // Pending intent blocks purge even when old.
    const pendingIntent = await ledger.appendIntent({
      scope: 'record', domain: 'user', targets: [{ targetType: 'record', targetId: 'rec_pending' }],
      origin: { source: 'local' }, requestedAt: T0 + 10,
    });
    const pendingBlocked = await ledger.compact({ now: T0 + DELETION_LEDGER_RETENTION_MS + 1, windowsClosed: true });
    expect(pendingBlocked).toMatchObject({ purged: 0, blockedReason: 'pending_intents' });
    await ledger.appendCommitted({
      operationId: pendingIntent.operationId,
      tombstones: [{ targetType: 'record', targetId: 'rec_pending', recordId: 'rec_pending', scope: 'record', domain: 'user', origin: { source: 'local' }, deletedAt: T0 + 10 }],
    });
    clock = T0 + DELETION_LEDGER_RETENTION_MS + 100;
    const purged = await ledger.compact({ now: clock, windowsClosed: true });
    expect(purged.purged).toBeGreaterThan(0);
    expect(purged.blockedReason).toBeNull();
    expect((await ledger.query({ recordId: 'rec_purge' })).committed).toHaveLength(0);
    expect(ledger.status().lastPurgeAt).toBe(clock);
  });

  it('rebuilds missing committed entries from graph tombstones without duplicating pending intents', async () => {
    const dir = tempDir();
    const ledger = newLedger(dir);
    await ledger.init();
    const pending = await ledger.appendIntent({
      scope: 'record', domain: 'user', targets: [{ targetType: 'record', targetId: 'rec_pending_graph' }],
      origin: { source: 'local' }, requestedAt: T0,
    });
    const result = await ledger.rebuildFromGraph([
      { id: 'rec_graph_1', type: 'fact', namespace: 'user', deletedAt: T0 + 10, deletedBy: 'user', content: {}, metadata: { contentHash: 'c'.repeat(64) } },
      { id: 'rec_pending_graph', type: 'fact', namespace: 'user', deletedAt: T0 + 20, content: {}, metadata: {} },
      { id: 'det_graph_1', type: 'detail_record', namespace: 'user', deletedAt: T0 + 30, content: { threadId: 'th_1' }, metadata: {} },
    ]);
    expect(result.appended).toBe(2);
    const query = await ledger.query({ recordId: 'rec_graph_1' });
    expect(query.committed).toHaveLength(1);
    expect((await ledger.query({ detailId: 'det_graph_1' })).committed).toHaveLength(1);
    const stillPending = ledger.pendingIntents();
    expect(stillPending).toHaveLength(1);
    expect(stillPending[0].operationId).toBe(pending.operationId);
    const again = await ledger.rebuildFromGraph([
      { id: 'rec_graph_1', type: 'fact', namespace: 'user', deletedAt: T0 + 10, content: {}, metadata: {} },
    ]);
    expect(again.appended).toBe(0);
  });


  it('MJS ledger and sidecar TS mirror parity matrix over deletion-origin-v1 origins x tombstones', async () => {
    const dir = tempDir();
    const ledger = newLedger(dir);
    await ledger.init();
    const hash = 'c'.repeat(64);
    await ledger.appendCommitted({
      operationId: 'delop_parity',
      tombstones: [
        {
          targetType: 'record', targetId: 'rec_p', recordId: 'rec_p', scope: 'record', domain: 'agent:opencode',
          recordIds: ['rec_p_alias'], clientItemId: 'ci_rec_p', requestIds: ['req_rec_p', 'req_rec_p_2'],
          batchIds: ['b_rec_p'], sourceChunkIds: ['c_rec_p'], contentHash: `sha256:${hash}`, hashKind: 'record_semantic',
          threadId: 'th_rec', origin: { source: 'local' }, deletedAt: 100, reason: 'record_deleted',
        },
        {
          targetType: 'detail', targetId: 'det_p', detailId: 'det_p', scope: 'detail', domain: 'agent:opencode',
          recordIds: ['rec_parent_p'], clientItemId: 'ci_det_p', clientItemId2: undefined,
          requestIds: ['req_det_p'], batchIds: ['b_det_p'], sourceChunkIds: ['c_det_p'],
          contentHash: `sha256:${'d'.repeat(64)}`, hashKind: 'detail_text', threadId: 'th_rec',
          origin: { source: 'local' }, deletedAt: 100, reason: 'detail_deleted',
        },
        {
          targetType: 'record', targetId: 'rec_domain', recordId: 'rec_domain', scope: 'domain', domain: 'agent:scoped',
          requestIds: ['req_domain_old'], batchIds: ['b_domain_old'], sourceChunkIds: ['c_domain_old'],
          origin: { source: 'local' }, deletedAt: 1_000, reason: 'domain_delete',
        },
        {
          targetType: 'record', targetId: 'rec_thread', recordId: 'rec_thread', scope: 'thread', domain: 'agent:scoped',
          threadId: 'th_scoped', requestIds: ['req_thread_old'], batchIds: ['b_thread_old'], sourceChunkIds: ['c_thread_old'],
          origin: { source: 'local' }, deletedAt: 2_000, reason: 'thread_delete',
        },
        {
          targetType: 'record', targetId: 'rec_thread_other', recordId: 'rec_thread_other', scope: 'thread', domain: 'agent:other',
          threadId: 'th_scoped', origin: { source: 'local' }, deletedAt: 2_000, reason: 'thread_delete',
        },
        {
          targetType: 'record', targetId: 'rec_legacy', recordId: 'rec_legacy', scope: 'record', domain: 'agent:opencode',
          clientItemId: 'ci_legacy', contentHash: 'e'.repeat(64), origin: { source: 'local' }, deletedAt: 50, reason: 'record_deleted',
        },
      ],
    });
    const mirror = new LocalDeletionMirror(dir);
    const loaded = mirror.load();
    expect(loaded.available).toBe(true);
    expect(loaded.entries).toHaveLength(6);
    expect(loaded.entries.some((entry) => entry.hashKind === 'record_semantic')).toBe(true);
    expect(loaded.entries.some((entry) => entry.hashKind === 'detail_text')).toBe(true);
    const origins = [
      { recordId: 'rec_p' }, { recordId: 'rec_p_alias' }, { recordId: 'rec_parent_p' },
      { detailId: 'det_p' }, { detailId: 'ci_det_p' }, { detailId: 'rec_parent_p' },
      { clientItemId: 'ci_rec_p' }, { clientItemId: 'ci_det_p' }, { clientItemId: 'ci_legacy' },
      { clientItemId: 'ci_rec_p', contentHash: `sha256:${'f'.repeat(64)}`, hashKind: 'record_semantic' },
      { clientItemId: 'ci_new_hash_only', contentHash: `sha256:${hash}`, hashKind: 'record_semantic' },
      { contentHash: `sha256:${hash}`, hashKind: 'record_semantic' },
      { contentHash: 'e'.repeat(64), hashKind: 'chunk_text' },
      { requestIds: ['req_rec_p'] }, { requestId: 'req_rec_p_2' },
      { batchId: 'b_rec_p' }, { batchIds: ['b_det_p'] }, { sourceChunkId: 'c_rec_p' }, { sourceChunkIds: ['c_det_p'] },
      { domain: 'agent:scoped', createdAt: 999 }, { domain: 'agent:scoped', createdAt: 1_000 },
      { domain: 'agent:scoped', createdAt: 1_000, clientItemId: 'ci_new', requestIds: ['req_new'] },
      { domain: 'agent:scoped', createdAt: 1_001 },
      { domain: 'agent:scoped', createdAt: 1_001, clientItemId: 'ci_new', requestIds: ['req_new'] },
      { domain: 'agent:scoped', createdAt: 1_001, clientItemId: 'ci_new', requestIds: ['req_domain_old'] },
      { domain: 'agent:scoped', createdAt: 1_001, batchId: 'b_domain_old', clientItemId: 'ci_new', requestIds: ['req_new'] },
      { domain: 'agent:scoped', createdAt: 1_001, batchId: 'b_new', requestIds: ['req_new'], sourceChunkIds: ['c_new'], b1: true, explicit: false },
      { domain: 'agent:scoped', createdAt: 1_001, batchId: 'b_new', requestIds: ['req_new'], b1: true, explicit: false },
      { domain: 'agent:scoped', createdAt: 1_001, batchId: 'b_new', requestIds: ['req_new'], sourceChunkIds: ['c_domain_old'], b1: true, explicit: false },
      { domain: 'agent:scoped' },
      { domain: 'agent:scoped', threadId: 'th_scoped', createdAt: 1_999 },
      { domain: 'agent:scoped', threadId: 'th_scoped', createdAt: 2_000 },
      { domain: 'agent:scoped', threadId: 'th_scoped', createdAt: 2_000, clientItemId: 'ci_new2', requestIds: ['req_new2'] },
      { domain: 'agent:scoped', threadId: 'th_scoped', createdAt: 2_001, batchId: 'b_new2', requestIds: ['req_new2'], sourceChunkIds: ['c_new2'], b1: true, explicit: false },
      { domain: 'agent:scoped', threadId: 'th_other', createdAt: 2_001, batchId: 'b_new3', requestIds: ['req_new3'], sourceChunkIds: ['c_new3'], b1: true, explicit: false },
      { domain: 'agent:other', threadId: 'th_scoped', createdAt: 1, batchId: 'b_old_other' },
      { domain: 'agent:opencode', threadId: 'th_scoped', createdAt: 1 },
    ];
    for (const origin of origins) {
      const ledgerBlocked = ledger.matchesDeletion(origin).blocked;
      const mirrorBlocked = loaded.entries.some((entry) => deletionEntryMatches(entry, origin));
      expect({ origin, blocked: mirrorBlocked }).toEqual({ origin, blocked: ledgerBlocked });
    }
    // Typed hash relation parity for legacy (no hashKind) inference.
    const legacyEntry = loaded.entries.find((entry) => entry.recordId === 'rec_legacy');
    expect(typedHashRelation(legacyEntry, { contentHash: 'e'.repeat(64), hashKind: 'record_semantic' })).toBe('equal');
    expect(typedHashRelation(legacyEntry, { contentHash: 'f'.repeat(64), hashKind: 'record_semantic' })).toBe('mismatch');
    expect(typedHashRelation(legacyEntry, { contentHash: 'e'.repeat(64), hashKind: 'chunk_text' })).toBe('incomparable');
  });


  it('query scope filter validates enum and filters tombstones/intents before total/pagination', async () => {
    const dir = tempDir();
    const ledger = newLedger(dir);
    await ledger.init();
    await ledger.appendCommitted({
      operationId: 'scope_ops',
      tombstones: [
        { targetType: 'record', targetId: 'rec_s', tombstoneId: 'del_rec_s', scope: 'record', domain: 'agent:scope', deletedAt: 100, reason: 'record_deleted' },
        { targetType: 'detail', targetId: 'det_s', tombstoneId: 'del_det_s', scope: 'detail', domain: 'agent:scope', deletedAt: 100, reason: 'detail_deleted' },
        { targetType: 'record', targetId: 'rec_dom_s', tombstoneId: 'del_dom_s', scope: 'domain', domain: 'agent:scope', deletedAt: 100, reason: 'domain_delete' },
        { targetType: 'record', targetId: 'rec_th_s', tombstoneId: 'del_th_s', scope: 'thread', domain: 'agent:scope', threadId: 'th_s', deletedAt: 100, reason: 'thread_delete' },
      ],
    });
    await ledger.appendIntent({
      operationId: 'scope_intent_detail',
      scope: 'detail',
      domain: 'agent:scope',
      targets: [{ targetType: 'detail', targetId: 'det_pending_s', tombstoneId: 'del_det_pending_s' }],
      requestedAt: 200,
    });
    const recordQ = await ledger.query({ scope: 'record' });
    expect(recordQ.total).toBe(1);
    expect(recordQ.committed.map((entry) => entry.tombstoneId)).toEqual(['del_rec_s']);
    const detailQ = await ledger.query({ scope: 'detail' });
    expect(detailQ.committed.map((entry) => entry.tombstoneId)).toEqual(['del_det_s']);
    expect(detailQ.pendingIntents.map((entry) => entry.operationId)).toEqual(['scope_intent_detail']);
    expect(detailQ.total).toBe(2);
    const domainQ = await ledger.query({ scope: 'domain', domain: 'agent:scope' });
    expect(domainQ.committed.map((entry) => entry.tombstoneId)).toEqual(['del_dom_s']);
    expect(domainQ.total).toBe(1);
    const threadQ = await ledger.query({ scope: 'thread', threadId: 'th_s' });
    expect(threadQ.committed.map((entry) => entry.tombstoneId)).toEqual(['del_th_s']);
    expect(threadQ.total).toBe(1);
    const paged = await ledger.query({ scope: 'detail', limit: 1, offset: 0 });
    expect(paged.total).toBe(2);
    expect(paged.pendingIntents).toHaveLength(1);
    expect(paged.committed).toHaveLength(0);
    expect(paged.hasMore).toBe(true);
    await expect(ledger.query({ scope: 'bogus' })).rejects.toMatchObject({ status: 422 });
  });

  it('incremental index matches a fresh full-build instance after random mixed intent/committed/aborted sequence', async () => {
    const dirA = tempDir();
    const ledgerA = newLedger(dirA);
    await ledgerA.init();
    let seed = 0x12345678;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const domains = ['agent:opencode', 'agent:other'];
    const scopes = ['record', 'detail', 'domain', 'thread'];
    const pendingOps = [];
    const origins = [];
    for (let i = 0; i < 36; i += 1) {
      const operationId = `mix_op_${i}`;
      const domain = domains[Math.floor(rand() * domains.length)];
      const scope = scopes[Math.floor(rand() * scopes.length)];
      const recordId = `mix_rec_${i}`;
      const detailId = `mix_det_${i}`;
      const useMixed = rand() < 0.35;
      const targets = useMixed
        ? [
          { targetType: 'record', targetId: recordId, tombstoneId: `mix_t_rec_${i}` },
          { targetType: 'detail', targetId: detailId, tombstoneId: `mix_t_det_${i}` },
        ]
        : [{ targetType: scope === 'detail' ? 'detail' : 'record', targetId: scope === 'detail' ? detailId : recordId, tombstoneId: `mix_t_${i}` }];
      await ledgerA.appendIntent({
        operationId,
        scope,
        domain,
        ...(scope === 'thread' ? { threadId: `th_mix_${i % 3}` } : {}),
        targets,
        batchIds: [`b_mix_${i % 5}`],
        requestIds: [`req_mix_${i % 7}`],
        sourceChunkIds: [`c_mix_${i % 6}`],
        requestedAt: T0 + i,
      });
      pendingOps.push({ operationId, i, targets, domain, scope });
      origins.push(
        { recordId },
        { detailId },
        { recordId: `mix_rec_missing_${i}` },
        { clientItemId: `ci_mix_${i % 7}` },
        { batchIds: [`b_mix_${i % 5}`] },
        { sourceChunkIds: [`c_mix_${i % 6}`] },
        { domain, createdAt: T0 + i + 1, batchId: 'b_new', requestIds: ['req_new'], sourceChunkIds: ['c_new'], b1: true, explicit: false },
        { domain, threadId: 'th_mix_0', createdAt: T0 + i + 1, batchId: 'b_new', requestIds: ['req_new'], sourceChunkIds: ['c_new'], b1: true, explicit: false },
      );
      // Interleave reads so the incremental cache is exercised between appends.
      if (i % 2 === 0) {
        ledgerA.matchesDeletion(origins[origins.length - 1]);
        ledgerA.epochOf(domain);
        ledgerA.pendingIntents();
      }
      const action = rand();
      if (action < 0.55) {
        await ledgerA.appendCommitted({
          operationId,
          tombstones: targets.map((target, index) => ({
            targetType: target.targetType,
            targetId: target.targetId,
            tombstoneId: target.tombstoneId,
            scope,
            domain,
            ...(scope === 'thread' ? { threadId: `th_mix_${i % 3}` } : {}),
            ...(useMixed && index === 0 ? { recordIds: [recordId] } : {}),
            deletedAt: T0 + 100 + i,
            reason: target.targetType === 'detail' ? 'detail_deleted' : (scope === 'domain' ? 'domain_delete' : scope === 'thread' ? 'thread_delete' : 'record_deleted'),
          })),
        });
      } else if (action < 0.75) {
        await ledgerA.appendAborted({ operationId, abortedAt: T0 + 200 + i, reason: 'aborted' });
      }
      if (i % 3 === 0) {
        ledgerA.matchesDeletion(origins[origins.length - 1]);
        ledgerA.epochOf(domain);
      }
    }
    const dirB = tempDir();
    copyFileSync(join(dirA, DELETION_LEDGER_FILE), join(dirB, DELETION_LEDGER_FILE));
    const ledgerB = newLedger(dirB);
    await ledgerB.init();
    expect(ledgerA._deletions()).toEqual(ledgerB._deletions());
    expect(ledgerA._committed()).toEqual(ledgerB._committed());
    expect(ledgerA.pendingIntents()).toEqual(ledgerB.pendingIntents());
    expect(ledgerA.epochs()).toEqual(ledgerB.epochs());
    const queryA = await ledgerA.query({ limit: 200 }, { now: T0 });
    const queryB = await ledgerB.query({ limit: 200 }, { now: T0 });
    expect(queryA).toEqual(queryB);
    for (const origin of origins) {
      const a = ledgerA.matchesDeletion(origin);
      const b = ledgerB.matchesDeletion(origin);
      expect({ origin, blocked: a.blocked, state: a.state, tombstoneId: a.tombstoneId ?? null, operationId: a.operationId ?? null })
        .toEqual({ origin, blocked: b.blocked, state: b.state, tombstoneId: b.tombstoneId ?? null, operationId: b.operationId ?? null });
    }
  });

});
