// S0 ledger core tests: ledger-jsonl, deletion-ledger (guard-state/rebuild/compact), capability-receipt-ledger.
import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  canonicalJsonStrict, encodeLedgerLine, parseLedgerLine, parseLedgerBytes, validateDeletionLedgerRows,
  readLedgerFile, MAX_LEDGER_LINE_BYTES,
} from '../../packages/mcp/src/ledger-jsonl.mjs';
import {
  createDeletionLedger, createEmptyGuardState, deriveGuardStateView, filterVerifiedGuardPool,
  recordSignedNodeDeletedToGuardState, markNamespaceIncomplete, applyGuardInputs, migrateV1LedgerRows,
  settleLegacyV1ScopeByGovernanceRedelete, rebuildFromGraphModel, safeRebuildFromGraphModel,
  ledgerStateFromGuardAndRows, completeScopeWatermarkAfterVerifiedGapClosure, listUncoveredScopeEvents,
  scopeWatermarkCoversEvent,
} from '../../packages/mcp/src/deletion-ledger.mjs';
import {
  parseV1ScopePlaceholder, parseMalScopeItem,
} from '../../packages/mcp/src/deletion-origin-v2.mjs';
import {
  createCapabilityReceiptLedger, validateReceiptRecord, createReceiptKey, summarizeReceiptRecords,
  RECEIPT_LEDGER_FILE,
} from '../../packages/mcp/src/capability-receipt-ledger.mjs';

function tempDir(prefix = 'w2-ledger-core-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('ledger-jsonl canonical line / chain primitives', () => {
  it('canonicalJsonStrict enforces safe ints, sorted keys, no undefined/float/lone surrogate', () => {
    expect(canonicalJsonStrict({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(canonicalJsonStrict([3, 1, 2])).toBe('[3,1,2]');
    expect(canonicalJsonStrict({ a: null, b: true, c: 'x' })).toBe('{"a":null,"b":true,"c":"x"}');
    expect(() => canonicalJsonStrict({ a: 1.5 })).toThrow();
    expect(() => canonicalJsonStrict({ a: -0 })).toThrow();
    expect(() => canonicalJsonStrict({ a: 1, b: undefined })).toThrow();
    expect(() => canonicalJsonStrict([undefined])).toThrow();
    expect(() => canonicalJsonStrict('\ud800')).toThrow();
    expect(() => canonicalJsonStrict({ a: Number.MAX_SAFE_INTEGER + 1 })).toThrow();
  });

  it('encodeLedgerLine / parseLedgerLine build canonical seq/prevHash/checksum chain', () => {
    const meta = encodeLedgerLine({ event: 'meta', recordType: 'deletion', ledgerVersion: 1, schema: 2, createdAt: 1 }, 0, '0'.repeat(64));
    expect(meta.row.seq).toBe(0);
    expect(meta.row.prevHash).toBe('0'.repeat(64));
    const parsedMeta = parseLedgerLine(meta.line.slice(0, -1));
    expect(parsedMeta.ok).toBe(true);
    const row = encodeLedgerLine({ event: 'delete_intent', recordType: 'deletion', ledgerVersion: 1, operationId: 'op1', tombstoneId: 't1', scope: 'record', domain: 'user', requestedAt: 1 }, 1, meta.checksum);
    const parsed = parseLedgerLine(row.line.slice(0, -1));
    expect(parsed.ok).toBe(true);
    expect(parsed.row.prevHash).toBe(meta.checksum);
    expect(parseLedgerLine(row.line.slice(0, -1).replace('"op1"', '"op2"')).ok).toBe(false);
    expect(parseLedgerLine(JSON.stringify({ ...JSON.parse(row.line), checksum: '0'.repeat(64) })).reason).toBe('checksum_mismatch');
    expect(parseLedgerLine('{}').ok).toBe(false);
    expect(parseLedgerLine('not json').ok).toBe(false);
    expect(parseLedgerLine(`${'x'.repeat(MAX_LEDGER_LINE_BYTES + 1)}`).reason).toBe('line_too_long');
    expect(() => encodeLedgerLine({ big: 'x'.repeat(MAX_LEDGER_LINE_BYTES) }, 1, meta.checksum)).toThrow();
    expect(() => encodeLedgerLine({ a: 1 }, -1, meta.checksum)).toThrow();
    expect(() => encodeLedgerLine({ a: 1 }, 1, 'bad')).toThrow();
  });

  it('validateDeletionLedgerRows closes events, enums, forbidden content keys and dual terminal states', () => {
    const meta = encodeLedgerLine({ event: 'meta', recordType: 'deletion', ledgerVersion: 1, schema: 2 }, 0, '0'.repeat(64)).row;
    const base = { recordType: 'deletion', ledgerVersion: 1, operationId: 'op1', tombstoneId: 't1', scope: 'record', domain: 'user' };
    const intent = encodeLedgerLine({ ...base, event: 'delete_intent', requestedAt: 10 }, 1, meta.checksum).row;
    const committed = encodeLedgerLine({ ...base, event: 'committed', deletedAt: 20 }, 2, intent.checksum).row;
    const ok = validateDeletionLedgerRows([meta, intent, committed]);
    expect(ok).toMatchObject({ ok: true, metaSchema: 2, events: 2, committed: 1, pending: 1 });
    expect(validateDeletionLedgerRows([meta, { ...intent, operationId: '' }]).ok).toBe(false);
    expect(validateDeletionLedgerRows([meta, { ...intent, scope: 'bogus' }]).ok).toBe(false);
    expect(validateDeletionLedgerRows([meta, { ...intent, reason: 'bogus' }]).ok).toBe(false);
    expect(validateDeletionLedgerRows([meta, { ...intent, content: 'leak' }]).ok).toBe(false);
    expect(validateDeletionLedgerRows([meta, { ...intent, text: 'leak' }]).ok).toBe(false);
    expect(validateDeletionLedgerRows([meta, { ...committed, requestedAt: 10 }]).ok).toBe(false);
    const badChain = [meta, { ...intent, seq: 9 }];
    expect(validateDeletionLedgerRows(badChain).ok).toBe(false);
    const aborted = encodeLedgerLine({ ...base, event: 'aborted' }, 2, intent.checksum).row;
    expect(validateDeletionLedgerRows([meta, intent, committed, { ...aborted, seq: 3, prevHash: committed.checksum }]).ok).toBe(false);
    expect(validateDeletionLedgerRows([]).ok).toBe(false);
    expect(validateDeletionLedgerRows([{ ...meta, schema: 3 }]).ok).toBe(false);
  });

  it('parseLedgerBytes torn tail vs strict mirror tail and readLedgerFile availability', () => {
    const meta = encodeLedgerLine({ event: 'meta', recordType: 'deletion', ledgerVersion: 1, schema: 2 }, 0, '0'.repeat(64));
    const buf = Buffer.from(meta.line + '{"partial":', 'utf8');
    const real = parseLedgerBytes(buf, { strictTail: false });
    expect(real.ok).toBe(true);
    expect(real.tornTail).toBe(true);
    expect(real.rows).toHaveLength(1);
    expect(real.validBytes).toBe(Buffer.byteLength(meta.line));
    const strict = parseLedgerBytes(buf, { strictTail: true });
    expect(strict).toMatchObject({ ok: false, reason: 'non_newline_tail' });
    expect(parseLedgerBytes(Buffer.from('', 'utf8')).reason).toBe('empty');
    const dir = tempDir();
    try {
      const file = path.join(dir, 'ledger.jsonl');
      expect(readLedgerFile(file)).toMatchObject({ available: false, missing: true, reason: 'missing' });
      fs.writeFileSync(file, buf);
      const read = readLedgerFile(file, { strictTail: false });
      expect(read.available).toBe(true);
      expect(read.tornTail).toBe(true);
      expect(readLedgerFile(file, { strictTail: true }).available).toBe(false);
      fs.writeFileSync(file, `${meta.line}${canonicalJsonStrict({ ...meta.row, seq: 1, prevHash: meta.checksum, bad: true })}\n`);
      const corrupt = readLedgerFile(file, { strictTail: false });
      expect(corrupt.available).toBe(false);
      expect(corrupt.reason).toMatch(/checksum_mismatch|validation_failed/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('deletion ledger store (write-ahead chain, torn tail, migration, query/evaluate)', () => {
  it('initializes 0600/0700, enforces intent→commit/abort rules and canonical chain', () => {
    const dir = tempDir();
    try {
      const ledger = createDeletionLedger({ dataDir: dir, now: () => 1000 });
      ledger.initialize(2);
      expect(ledger.ledgerPath).toBe(path.join(dir, 'deletion-ledger.jsonl'));
      expect((fs.statSync(dir).mode & 0o777)).toBe(0o700);
      expect((fs.statSync(ledger.ledgerPath).mode & 0o777)).toBe(0o600);
      const intent = {
        operationId: 'op1', tombstoneId: 't1', scope: 'record', domain: 'user', reason: 'user_requested', requestedAt: 100,
        origin: { source: 'local' }, targets: [{ targetType: 'record', targetId: 'r1', origin: { domain: 'user', clientItemId: 'ci1', requestIds: ['q1'] } }],
      };
      expect(() => ledger.appendCommitted({ ...intent, deletedAt: 200 })).toThrow(/write-ahead intent required/);
      ledger.appendIntent(intent);
      expect(() => ledger.appendIntent(intent)).not.toThrow();
      const { requestedAt: _requestedAt, ...committedBase } = intent;
      ledger.appendCommitted({ ...committedBase, targetType: 'record', recordId: 'r1', deletedAt: 200 });
      expect(() => ledger.appendCommitted({ ...committedBase, deletedAt: 201 })).toThrow(/already committed/);
      expect(() => ledger.appendAborted({ operationId: 'op1' })).toThrow(/committed; cannot abort/);
      const intent2 = { ...intent, operationId: 'op2', tombstoneId: 't2' };
      ledger.appendIntent(intent2);
      ledger.appendAborted({ operationId: 'op2', tombstoneId: 't2', scope: 'record', domain: 'user' });
      expect(() => ledger.appendCommitted({ ...intent2, requestedAt: undefined, deletedAt: 200 })).toThrow(/aborted; cannot commit/);
      const state = readLedgerFile(ledger.ledgerPath);
      expect(state.available).toBe(true);
      expect(state.rows).toHaveLength(6);
      expect(state.rows[0].schema).toBe(2);
      const pendingEv = ledger.evaluate({ recordId: 'rNew', domain: 'user' }, {});
      expect(pendingEv.action).toBe('allow');
      ledger.appendIntent({ ...intent, operationId: 'op3', tombstoneId: 't3', targets: [{ targetType: 'record', targetId: 'rPending', origin: { domain: 'user' } }] });
      const hit = ledger.evaluate({ recordId: 'rPending', domain: 'user' }, {});
      expect(hit).toMatchObject({ action: 'block', code: 'deleted_tombstone_prevents_resurrection', httpStatus: 409, state: 'pending_intent' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('repairs torn tail on next write and supports schema 1 → 2 atomic migration', () => {
    const dir = tempDir();
    try {
      const file = path.join(dir, 'deletion-ledger.jsonl');
      const meta1 = encodeLedgerLine({ event: 'meta', recordType: 'deletion', ledgerVersion: 1, schema: 1, createdAt: 5 }, 0, '0'.repeat(64));
      const intent = encodeLedgerLine({ event: 'delete_intent', recordType: 'deletion', ledgerVersion: 1, operationId: 'op1', tombstoneId: 't1', scope: 'record', domain: 'user', requestedAt: 10 }, 1, meta1.checksum);
      fs.writeFileSync(file, meta1.line + intent.line + '{"torn":', 'utf8');
      const ledger = createDeletionLedger({ dataDir: dir });
      ledger.refreshIfFileChanged();
      expect(ledger.available).toBe(true);
      expect(ledger.tornTail).toBe(true);
      expect(ledger.metaSchema).toBe(1);
      const repaired = ledger.repairTornTail();
      expect(repaired.repaired).toBe(true);
      expect(ledger.tornTail).toBe(false);
      const migrated = ledger.migrateV1();
      expect(migrated).toEqual({ migrated: true, schema: 2 });
      const after = readLedgerFile(file);
      expect(after.available).toBe(true);
      expect(after.metaSchema).toBe(2);
      expect(after.rows[1].operationId).toBe('op1');
      expect(fs.existsSync(`${file}.bak`)).toBe(false);
      ledger.appendCommitted({ operationId: 'op1', tombstoneId: 't1', scope: 'record', targetType: 'record', recordId: 'r1', domain: 'user', reason: 'user_requested', deletedAt: 20, origin: { source: 'local' } });
      expect(readLedgerFile(file).rows).toHaveLength(3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('query list/guard modes reflect ledger state, pending intents and origins', () => {
    const dir = tempDir();
    try {
      const ledger = createDeletionLedger({ dataDir: dir });
      ledger.initialize(2);
      const targets = [{ targetType: 'record', targetId: 'r1', origin: { domain: 'user', clientItemId: 'ci1', requestIds: ['q1'] } }];
      ledger.appendIntent({ operationId: 'op1', tombstoneId: 't1', scope: 'record', domain: 'user', reason: 'user_requested', requestedAt: 10, targets });
      const pendingList = ledger.query({ domain: 'user' });
      expect(pendingList).toMatchObject({ httpStatus: 200, status: 'ok', ledgerState: 'healthy' });
      expect(pendingList.pendingIntents).toHaveLength(1);
      expect(pendingList.committed).toHaveLength(0);
      ledger.appendCommitted({ operationId: 'op1', tombstoneId: 't1', scope: 'record', targetType: 'record', recordId: 'r1', domain: 'user', reason: 'user_requested', deletedAt: 20, origin: { source: 'local' }, targets });
      const list = ledger.query({ domain: 'user' });
      expect(list).toMatchObject({ status: 'ok', ledgerState: 'healthy' });
      expect(list.committed).toHaveLength(1);
      expect(list.pendingIntents).toHaveLength(0);
      const guard = ledger.query({ items: [{ recordId: 'r1', domain: 'user' }, { recordId: 'free', domain: 'user' }] });
      expect(guard.httpStatus).toBe(200);
      expect(guard.decisions[0]).toMatchObject({ allow: false, state: 'committed' });
      expect(guard.decisions[1].allow).toBe(true);
      expect(ledger.currentLedgerState()).toBe('healthy');
      expect(ledgerStateFromGuardAndRows({ incompleteNamespaces: {} }, [{ originIncomplete: true }], true)).toBe('origin_incomplete');
      expect(ledgerStateFromGuardAndRows({ incompleteNamespaces: {} }, [], true)).toBe('healthy');
      expect(ledgerStateFromGuardAndRows({ incompleteNamespaces: {} }, [], false)).toBe('unavailable');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('guard-state CRDT accumulator, incomplete rules, migration, rebuild, compact', () => {
  it('malformed scope creates malscope IN; narrow/ignored events never settle it; valid scope covers by range', () => {
    const bad = { id: 'e1', type: 'node_deleted', namespace: 'user', author: 'A', vectorClock: { A: 1 }, data: { nodeId: 'n1', deletionTime: 1000, deletionScopeV1: { v: 1, scope: 'domain', scopeId: '', domain: 'user' } } };
    const narrow = { id: 'e2', type: 'node_deleted', namespace: 'user', author: 'A', vectorClock: { A: 2 }, data: { nodeId: 'n1', deletionTime: 1001, deletionOriginV1: { v: 1, targetType: 'record', domain: 'user' } } };
    const ignored = { id: 'e3', type: 'node_deleted', namespace: 'user', author: 'A', vectorClock: { A: 3 }, data: { nodeId: 'n2', deletionTime: 1002, deletionScopeV1: { v: 2, scope: 'domain', scopeId: 's', domain: 'user' } } };
    let gs = applyGuardInputs(createEmptyGuardState(0), [bad], [], { verifyEventFn: () => true });
    expect(Object.keys(gs.incompleteNamespaces)).toEqual(['user']);
    expect(gs.incompleteNamespaces.user.reasonCodes).toEqual(['malformed_scope_additive']);
    expect(gs.incompleteNamespaces.user.markedClock).toEqual({ A: 1 });
    expect(gs.incompleteNamespaces.user.unresolvedTombstoneIds).toEqual([]);
    expect(gs.incompleteNamespaces.user.unresolvedScopeIds).toHaveLength(1);
    expect(parseMalScopeItem(gs.incompleteNamespaces.user.unresolvedScopeIds[0])).toMatchObject({ domain: 'user', scope: 'domain', deletedAt: 1000, ev: 'e1' });
    expect(gs.deferredScopeClocks).toBeUndefined();
    gs = applyGuardInputs(gs, [narrow, ignored], [], { verifyEventFn: () => true });
    expect(Object.keys(gs.incompleteNamespaces)).toEqual(['user']);
    expect(gs.incompleteNamespaces.user.unresolvedScopeIds).toHaveLength(1);
    expect(gs.incompleteNamespaces.user.markedClock).toEqual({ A: 1 });
    const earlier = { id: 'e4', type: 'node_deleted', namespace: 'user', author: 'A', vectorClock: { A: 4 }, data: { nodeId: 'n3', deletionTime: 999, deletionOriginV1: { v: 1, targetType: 'record', domain: 'user' }, deletionScopeV1: { v: 1, scope: 'domain', scopeId: 's1', domain: 'user', deletedAt: 999 } } };
    const still = applyGuardInputs(gs, [earlier], [], { verifyEventFn: () => true });
    expect(Object.keys(still.incompleteNamespaces)).toEqual(['user']);
    const covering = { id: 'e5', type: 'node_deleted', namespace: 'user', author: 'A', vectorClock: { A: 5 }, data: { nodeId: 'n4', deletionTime: 1000, deletionOriginV1: { v: 1, targetType: 'record', domain: 'user' }, deletionScopeV1: { v: 1, scope: 'domain', scopeId: 's2', domain: 'user', deletedAt: 1000 } } };
    const cleared = applyGuardInputs(gs, [covering], [], { verifyEventFn: () => true });
    expect(Object.keys(cleared.incompleteNamespaces)).toEqual([]);
    expect(cleared.scopeGuardWatermark.user).toEqual({ A: 5 });
    expect(cleared.deferredScopeClocks).toBeUndefined();
  });

  it('scopeId deletionTime conflict becomes active unresolved sid with merged clock/since and is covered only by strictly later scope', () => {
    const mk = (id, t, vc) => ({ id, type: 'node_deleted', namespace: 'user', author: 'A', vectorClock: vc, data: { nodeId: id, deletionTime: t, deletionScopeV1: { v: 1, scope: 'domain', scopeId: 'sConflict', domain: 'user' }, deletionOriginV1: { v: 1, targetType: 'record', domain: 'user' } } });
    const a = mk('e1', 1000, { A: 5 });
    const b = mk('e2', 1001, { B: 7 });
    let gs = applyGuardInputs(createEmptyGuardState(0), [a, b], [], { verifyEventFn: () => true });
    expect(gs.incompleteNamespaces.user.unresolvedScopeIds).toEqual(['sConflict']);
    expect(gs.incompleteNamespaces.user.markedClock).toEqual({ A: 5, B: 7 });
    expect(gs.incompleteNamespaces.user.since).toBe(1001);
    expect(gs.incompleteNamespaces.user.reasonCodes).toEqual(['malformed_scope_additive']);
    const same = mk('e3', 1001, { C: 1 });
    const sameCovered = applyGuardInputs(gs, [same], [], { verifyEventFn: () => true });
    expect(sameCovered.incompleteNamespaces.user.unresolvedScopeIds).toEqual(['sConflict']);
    const later = { ...mk('e4', 1002, { C: 2 }), data: { nodeId: 'e4', deletionTime: 1002, deletionScopeV1: { v: 1, scope: 'domain', scopeId: 'sConflict', domain: 'user' }, deletionOriginV1: { v: 1, targetType: 'record', domain: 'user' } } };
    const later2 = mk('e5', 1002, { C: 2 });
    // A distinct scopeId over the same cover range with later deletionTime covers the conflict.
    const cover = { id: 'e6', type: 'node_deleted', namespace: 'user', author: 'A', vectorClock: { C: 3 }, data: { nodeId: 'e6', deletionTime: 1002, deletionScopeV1: { v: 1, scope: 'domain', scopeId: 'sGovNew', domain: 'user' }, deletionOriginV1: { v: 1, targetType: 'record', domain: 'user' } } };
    const cleared = applyGuardInputs(gs, [cover], [], { verifyEventFn: () => true });
    expect(Object.keys(cleared.incompleteNamespaces)).toEqual([]);
    expect(cleared.scopeGuardWatermark.user).toEqual({ A: 5, B: 7, C: 3 });
    void later; void later2;
  });

  it('migrates v1 scope rows to placeholders (never v2 scope rows) and requires strict bool verifyEventFn', () => {
    const rows = [
      { event: 'committed', scope: 'domain', domain: 'user', deletedAt: 500, operationId: 'old1' },
      { event: 'committed', scope: 'thread', domain: 'user', threadId: 'th1', deletedAt: 600 },
      { event: 'committed', scope: 'record', domain: 'user', deletedAt: 700 },
    ];
    const events = [{ id: 'ev1', type: 'node_deleted', namespace: 'user', vectorClock: { A: 3 } }];
    const { migratedRows, guardState } = migrateV1LedgerRows(rows, createEmptyGuardState(0), {
      verifyEventFn: (e) => e.id === 'ev1',
      namespaceClocksByDomain: { user: { legacy: 0, A: 1 } },
      markedClockByDomain: {},
      signedNodeDeletedEvents: events,
    });
    expect(migratedRows).toHaveLength(1);
    expect(migratedRows[0].scope).toBe('record');
    const ns = guardState.incompleteNamespaces.user;
    expect(ns.unresolvedScopeIds).toHaveLength(2);
    expect(ns.reasonCodes).toEqual(['legacy_v1_scope_without_signed_evidence']);
    expect(parseV1ScopePlaceholder(ns.unresolvedScopeIds[0])).toMatchObject({ scope: 'domain', deletedAt: 500 });
    expect(ns.markedClock).toEqual({ A: 3 });
    expect(() => migrateV1LedgerRows(rows, createEmptyGuardState(0), { verifyEventFn: async () => true, signedNodeDeletedEvents: [{ id: 'evA', type: 'node_deleted', namespace: 'user', vectorClock: { A: 1 } }] })).toThrow();
    expect(() => migrateV1LedgerRows([{ event: 'committed', scope: 'thread', domain: 'user', deletedAt: 1 }], createEmptyGuardState(0), { verifyEventFn: () => true })).toThrow(/threadId/);
    const gov = { id: 'g1', type: 'node_deleted', namespace: 'user', author: 'A', vectorClock: { A: 2 }, data: { nodeId: 'n1', deletionTime: 700, deletionScopeV1: { v: 1, scope: 'domain', scopeId: 'sGov', domain: 'user' } } };
    const settled = settleLegacyV1ScopeByGovernanceRedelete(guardState, [gov], { verifyEventFn: () => true });
    expect(settled.incompleteNamespaces.user.unresolvedScopeIds).toHaveLength(1);
    expect(parseV1ScopePlaceholder(settled.incompleteNamespaces.user.unresolvedScopeIds[0])).toMatchObject({ scope: 'thread', threadId: 'th1' });
    expect(() => settleLegacyV1ScopeByGovernanceRedelete(guardState, [{ id: 'bad', type: 'node_created', namespace: 'user', data: {} }], { verifyEventFn: () => true })).toThrow(/valid signed ScopeV1/);
  });

  it('verify pool strictness, divergent duplicate id, watermark completion persistence and uncovered events', () => {
    const base = { type: 'node_deleted', namespace: 'user', data: { nodeId: 'n1', deletionTime: 1 } };
    const e1 = { ...base, id: 'e1', vectorClock: { A: 1 } };
    const e2 = { ...base, id: 'e2', vectorClock: { A: 2 } };
    expect(filterVerifiedGuardPool([e2, e1, e1], () => true).map((e) => e.id)).toEqual(['e1', 'e2']);
    expect(() => filterVerifiedGuardPool([e1, { ...e1, vectorClock: { A: 9 } }], () => true)).toThrow(/divergent/);
    expect(() => filterVerifiedGuardPool([e1], () => 'yes')).toThrow();
    expect(() => filterVerifiedGuardPool([e1], null)).toThrow();
    expect(filterVerifiedGuardPool([e1, { ...base, id: 'x', type: 'node_created' }, { ...e1, id: 'bad', namespace: '' }], () => true).map((e) => e.id)).toEqual(['e1']);
    let gs = markNamespaceIncomplete(createEmptyGuardState(0), { domain: 'work', reasonCode: 'scope_evidence_lost', now: 10, markedClock: { A: 1 }, unresolvedTombstoneIds: [], unresolvedScopeIds: ['sclost:x'] });
    expect(Object.keys(gs.incompleteNamespaces)).toEqual(['work']);
    expect(() => markNamespaceIncomplete(gs, { domain: 'work', reasonCode: 'bogus', now: 1, markedClock: {} })).toThrow();
    expect(() => markNamespaceIncomplete(gs, { domain: '', reasonCode: 'scope_evidence_lost', now: 1, markedClock: {} })).toThrow();
    expect(() => completeScopeWatermarkAfterVerifiedGapClosure(gs, 'work', { A: 2 })).toThrow();
    let clear = createEmptyGuardState(0);
    clear = recordSignedNodeDeletedToGuardState(clear, { id: 'n1', type: 'node_deleted', namespace: 'user', vectorClock: { A: 2 }, data: { nodeId: 'n1', deletionTime: 1, deletionScopeV1: { v: 1, scope: 'domain', scopeId: 's1', domain: 'user' } } }, null, null);
    expect(clear.scopeGuardWatermark.user).toEqual({ A: 2 });
    const completed = completeScopeWatermarkAfterVerifiedGapClosure(clear, 'user', { B: 9 });
    expect(completed.scopeGuardWatermark.user).toEqual({ A: 2, B: 9 });
    const rederived = deriveGuardStateView(completed);
    expect(rederived.scopeGuardWatermark.user).toEqual({ A: 2, B: 9 });
    expect(scopeWatermarkCoversEvent(completed, { namespace: 'user', vectorClock: { A: 1 } })).toBe(true);
    expect(scopeWatermarkCoversEvent(completed, { namespace: 'user', vectorClock: {} })).toBe(false);
    const scopeEvents = [
      { id: 'ok', type: 'node_deleted', namespace: 'user', vectorClock: { A: 1 }, data: { nodeId: 'n', deletionTime: 10, deletionScopeV1: { v: 1, scope: 'domain', scopeId: 's1', domain: 'user' } } },
      { id: 'covered', type: 'node_deleted', namespace: 'user', vectorClock: { A: 2 }, data: { nodeId: 'n2', deletionTime: 11, deletionScopeV1: { v: 1, scope: 'domain', scopeId: 's2', domain: 'user' } } },
      { id: 'mal', type: 'node_deleted', namespace: 'user', vectorClock: { A: 3 }, data: { nodeId: 'n3', deletionTime: 12, deletionScopeV1: { v: 1, scope: 'thread', scopeId: 's3', domain: 'user', threadId: 'evil' } } },
    ];
    expect(listUncoveredScopeEvents(completed, scopeEvents).map((e) => e.id)).toEqual(['mal']);
  });

  it('rebuildFromGraphModel covers graph/event/scopes, originIncomplete, sclost IN, conflicts, safe failure and permutation equivalence', () => {
    const evScope = { id: 'evS', type: 'node_deleted', namespace: 'user', author: 'devA', vectorClock: { A: 1 }, data: { nodeId: 'nScope', deletionTime: 100, deletionScopeV1: { v: 1, scope: 'domain', scopeId: 's1', domain: 'user' }, deletionOriginV1: { v: 1, targetType: 'record', domain: 'user', reason: 'user_requested' } } };
    const evOrigin = { id: 'evO', type: 'node_deleted', namespace: 'user', author: 'devA', vectorClock: { A: 2 }, data: { nodeId: 'r1', deletionTime: 300, deletionOriginV1: { v: 1, targetType: 'record', domain: 'user', operationId: 'opR1', clientItemId: 'ci1', reason: 'user_requested', sourceChunkIds: ['c1'], batchIds: ['b1'], requestIds: ['q1'] } } };
    const graph = [
      { id: 'r1', type: 'fact', namespace: 'user', deletedAt: 300, deletedBy: 'user', content: { subject: 's' }, metadata: { clientItemId: 'ci1', provenance: { batchId: 'bProv' } } },
      { id: 'd1', type: 'detail_record', namespace: 'user', deletedAt: 400, content: { text: 'x', recordIds: ['r1'] }, metadata: { internalObject: { kind: 'detail_record', recordIds: ['r1'] }, clientItemId: 'ciD' } },
      { id: 'r2', type: 'fact', namespace: 'work', deletedAt: 500, content: { a: 1 }, metadata: { deletionOriginV1: { v: 1, targetType: 'record', domain: 'work' }, deletionScopeV1: { v: 1, scope: 'domain', scopeId: 'sLost', domain: 'work', evidenceEventIds: ['missing'] } } },
      { id: 'rBadOrigin', type: 'fact', namespace: 'user', deletedAt: 600, content: {}, metadata: { deletedReason: 'user_requested' } },
      { id: 'ckpt', type: 'internal', namespace: 'user', deletedAt: 700, metadata: { internal: true, internalObject: { kind: 'context_checkpoint' } } },
    ];
    const events = [
      evScope, evOrigin,
      { id: 'evBadOrigin', type: 'node_deleted', namespace: 'user', author: 'devA', vectorClock: { A: 3 }, data: { nodeId: 'rBadOrigin', deletionTime: 600, deletionOriginV1: { v: 1, targetType: 'record', domain: 'user', extraKey: 1 }, deletionScopeV1: { v: 2 } } },
    ];
    const result = rebuildFromGraphModel(graph, events, { verifyEventFn: () => true, localEpochByDomain: { user: 4 } });
    expect(result.available).toBe(true);
    const byId = new Map(result.rows.map((r) => [r.tombstoneId, r]));
    expect(result.rows.find((r) => r.scope === 'domain' && r.scopeId === 's1')).toMatchObject({ reason: 'user_requested', deletedAt: 100 });
    expect(result.rows.find((r) => r.detailId === 'd1')).toMatchObject({ scope: 'detail', recordIds: ['r1'], targetType: 'detail', deletionEpoch: 4 });
    expect(result.rows.find((r) => r.recordId === 'r1')).toMatchObject({ operationId: 'opR1', reason: 'user_requested', clientItemId: 'ci1', batchIds: ['b1'], requestIds: ['q1'], sourceChunkIds: ['c1'], deletedAt: 300 });
    const r2Row = result.rows.find((r) => r.recordId === 'r2');
    expect(r2Row.originIncomplete).toBe(true);
    expect(r2Row.deletedBy).toBeUndefined();
    expect(result.rows.find((r) => r.recordId === 'rBadOrigin')).toMatchObject({ originIncomplete: true, reason: 'user_requested' });
    expect(result.rows.some((r) => r.recordId === 'ckpt')).toBe(false);
    expect(result.marks.length).toBe(1);
    expect(Object.keys(result.guardState.incompleteNamespaces)).toEqual(['work']);
    expect(result.guardState.incompleteNamespaces.work.reasonCodes).toEqual(['scope_evidence_lost']);
    expect(byId.size).toBe(result.rows.length);
    // permutation/duplicate equivalence under shared applyGuardInputs input domain
    const pool = [evScope, evOrigin];
    const prior = createEmptyGuardState(0);
    const forward = applyGuardInputs(prior, pool, result.marks, { verifyEventFn: () => true });
    const reverse = applyGuardInputs(prior, [...pool].reverse(), [...result.marks].reverse(), { verifyEventFn: () => true });
    const dup = applyGuardInputs(prior, [pool[1], pool[0], pool[1]], result.marks, { verifyEventFn: () => true });
    expect(reverse).toStrictEqual(forward);
    expect(dup).toStrictEqual(forward);
    expect(applyGuardInputs(prior, [evScope, evOrigin], [], { verifyEventFn: () => true })).not.toStrictEqual(forward);
    expect(() => rebuildFromGraphModel([{ id: 'conf', type: 'fact', namespace: 'user', deletedAt: 1 }], [{ id: 'e', type: 'node_deleted', namespace: 'work', data: { nodeId: 'conf', deletionTime: 1 } }], { verifyEventFn: () => true })).toThrow(/namespace conflict/);
    const badEv = { id: 'eBad', type: 'node_deleted', namespace: 'user', data: { nodeId: 'nBad', deletionTime: 1 } };
    const safe = safeRebuildFromGraphModel([], [badEv], { verifyEventFn: () => 'bad' });
    expect(safe).toMatchObject({ available: false, code: 'deletion_ledger_unavailable', httpStatus: 503 });
    expect(rebuildFromGraphModel([], [], { verifyEventFn: () => true })).toMatchObject({ available: true, rows: [] });
    expect(() => recordSignedNodeDeletedToGuardState(createEmptyGuardState(0), { id: 'e', type: 'node_deleted', namespace: 'user', vectorClock: { A: -1 }, data: { nodeId: 'n', deletionTime: 1 } }, { bogus: true }, () => 123)).toThrow();
  });

  it('compact() is zero-arg and enforces collector/observation/epoch/window/pending/retention gates', () => {
    const dir = tempDir();
    try {
      let observation = null;
      let collectorCalls = 0;
      const ledger = createDeletionLedger({
        dataDir: dir, now: () => 1000,
        externalWindowCollector: () => { collectorCalls += 1; return observation; },
      });
      expect(ledger.compact.length).toBe(0);
      ledger.initialize(2);
      ledger.appendIntent({ operationId: 'opOld', tombstoneId: 'tOld', scope: 'record', domain: 'user', reason: 'user_requested', requestedAt: 1 });
      ledger.appendCommitted({ operationId: 'opOld', tombstoneId: 'tOld', scope: 'record', targetType: 'record', recordId: 'rOld', domain: 'user', reason: 'user_requested', deletedAt: 10, origin: { source: 'local' } });
      const collectorMissing = createDeletionLedger({ dataDir: tempDir(), now: () => 1000 });
      expect(collectorMissing.compact()).toEqual({ purged: 0, blockedReason: 'collector_missing' });
      const baseObs = { nonTerminalBatch: 0, activeOutbox: 0, activeStagingRefs: 0, inFlightWrites: 0, reconcileQueue: 0, activeOrUnreclaimedPins: 0, knownPeerCount: 3, unclosedPeerCount: 0, daemonEpoch: ledger.daemonEpoch };
      observation = null;
      expect(ledger.compact({ forged: true })).toEqual({ purged: 0, blockedReason: 'observation_invalid' });
      observation = { ...baseObs, unclosedPeerCount: -1 };
      expect(ledger.compact()).toMatchObject({ purged: 0, blockedReason: 'observation_invalid' });
      observation = { ...baseObs, daemonEpoch: 99 };
      expect(ledger.compact()).toMatchObject({ purged: 0, blockedReason: 'epoch_mismatch' });
      observation = { ...baseObs, activeOutbox: 1, knownPeerCount: 0 };
      expect(ledger.compact()).toMatchObject({ purged: 0, blockedReason: 'window_open' });
      observation = { ...baseObs, knownPeerCount: 99 };
      const early = ledger.compact();
      expect(early).toEqual({ purged: 0, blockedReason: 'none_expired' });
      ledger.appendIntent({ operationId: 'opPend', tombstoneId: 'tPend', scope: 'record', domain: 'user', reason: 'user_requested', requestedAt: 2 });
      observation = { ...baseObs };
      expect(ledger.compact()).toMatchObject({ purged: 0, blockedReason: 'pending_intent' });
      // fresh ledger with expired row and closed window purges
      const dir2 = tempDir();
      const nowMs = 1000 + 31 * 24 * 3600 * 1000;
      const l2 = createDeletionLedger({ dataDir: dir2, now: () => nowMs, externalWindowCollector: () => ({ ...baseObs, knownPeerCount: 5, daemonEpoch: 0 }) });
      l2.initialize(2);
      l2.appendIntent({ operationId: 'opOld2', tombstoneId: 'tOld2', scope: 'record', domain: 'user', reason: 'user_requested', requestedAt: 1 });
      l2.appendCommitted({ operationId: 'opOld2', tombstoneId: 'tOld2', scope: 'record', targetType: 'record', recordId: 'rOld2', domain: 'user', reason: 'user_requested', deletedAt: 10, origin: { source: 'local' } });
      const purged = l2.compact();
      expect(purged.purged).toBe(1);
      const after = readLedgerFile(l2.ledgerPath);
      expect(after.available).toBe(true);
      expect(after.rows).toHaveLength(1);
      fs.rmSync(dir2, { recursive: true, force: true });
      expect(collectorCalls).toBeGreaterThan(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('capability receipt ledger', () => {
  it('records receipts, matching queries, pins lifecycle and summaries on 0600 canonical file', () => {
    const dir = tempDir();
    try {
      const clock = { now: 100 };
      const ledger = createCapabilityReceiptLedger({ dataDir: dir, now: () => clock.now });
      ledger.refreshIfFileChanged();
      expect(ledger.available).toBe(false);
      expect(ledger.reason).toBe('missing');
      expect(() => ledger.requireAvailable()).toThrow(/unavailable/);
      ledger.recordReceipt({ receiptKind: 'write', targetKey: 'record:r1', clientItemId: 'ci1', requestId: 'q1', operationId: 'op1', domain: 'user', serverFirstSeenAt: 120, requestHash: 'rh1' });
      ledger.recordReceipt({ receiptKind: 'detail', targetKey: 'record:r1', serverFirstSeenAt: 150, stagingReceivedAt: 110 });
      ledger.recordReceipt({ receiptKind: 'internal_object', clientItemId: 'ci2', serverFirstSeenAt: 180 });
      expect(ledger.summary()).toMatchObject({ available: true, receiptCount: 3, pinCount: 0 });
      expect(ledger.earliestServerFirstSeen({ targetKey: 'record:r1' })).toBe(120);
      expect(ledger.latestServerFirstSeen({ targetKey: 'record:r1' })).toBe(150);
      expect(ledger.hasReceipt({ clientItemId: 'ci2' })).toBe(true);
      expect(ledger.hasReceipt({ clientItemId: 'nope' })).toBe(false);
      expect(ledger.receiptsFor({ clientItemId: 'ci2' })[0]).toMatchObject({ receiptKind: 'internal_object', serverFirstSeenAt: 180 });
      expect(createReceiptKey({ targetKey: 'record:r1', requestId: 'q1' })).toMatch(/^[0-9a-f]{64}$/);
      expect(createReceiptKey({})).toBeUndefined();
      ledger.addPin({ pinId: 'pin1', targetKey: 'record:r1', owner: 'cap', createdAt: 100, until: 200 });
      ledger.addPin({ pinId: 'pin2', targetKey: 'record:r2', createdAt: 100, until: 150 });
      expect(ledger.activePins(120).map((p) => p.pinId)).toEqual(['pin1', 'pin2']);
      expect(ledger.expiredUnreclaimedPins(180).map((p) => p.pinId)).toEqual(['pin2']);
      ledger.releasePin('pin1', 160);
      expect(ledger.activePins(120).map((p) => p.pinId)).toEqual(['pin2']);
      expect(ledger.unreleasedPins().map((p) => p.pinId)).toEqual(['pin2']);
      expect(ledger.summary()).toMatchObject({ receiptCount: 3, pinCount: 2, releasedPinCount: 1, unreclaimedPinCount: 1 });
      expect((fs.statSync(path.join(dir, RECEIPT_LEDGER_FILE)).mode & 0o777)).toBe(0o600);
      const reread = createCapabilityReceiptLedger({ dataDir: dir });
      reread.refreshIfFileChanged();
      expect(reread.summary()).toMatchObject({ available: true, receiptCount: 3, pinCount: 2 });
      expect(validateReceiptRecord({ event: 'receipt', receiptKind: 'write', recordType: 'capability-receipt', ledgerVersion: 1 }, 1, { seq: 0, checksum: '0'.repeat(64) }).ok).toBe(false);
      expect(validateReceiptRecord({ event: 'pin', recordType: 'capability-receipt', ledgerVersion: 1, pinId: 'p', createdAt: 1, until: 2 }, 1, { seq: 0, checksum: '0'.repeat(64) }).ok).toBe(false);
      expect(summarizeReceiptRecords([])).toMatchObject({ receiptCount: 0, pinCount: 0 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed on corrupt receipt file and non-newline tail', () => {
    const dir = tempDir();
    try {
      const file = path.join(dir, RECEIPT_LEDGER_FILE);
      const ledger = createCapabilityReceiptLedger({ dataDir: dir });
      ledger.ensureInitialized(1);
      expect(ledger.available).toBe(true);
      fs.appendFileSync(file, '{"partial":', 'utf8');
      const tail = createCapabilityReceiptLedger({ dataDir: dir });
      tail.refreshIfFileChanged();
      expect(tail.available).toBe(false);
      expect(tail.reason).toBe('non_newline_tail');
      fs.writeFileSync(file, '{"event":"meta"}\n');
      const corrupt = createCapabilityReceiptLedger({ dataDir: dir });
      corrupt.refreshIfFileChanged();
      expect(corrupt.available).toBe(false);
      expect(() => corrupt.appendRecord({ event: 'receipt' })).toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
