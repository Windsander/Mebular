// S0 sidecar host tests for deletion-origin-v2 pure implementation in outbox/types.ts.
import { describe, it, expect } from '@jest/globals';
import { createHash } from 'node:crypto';
import * as host from '../../src/sidecar/outbox/types.js';
import * as mjsHost from '../../../../packages/mcp/src/deletion-origin-v2.mjs';

const ADDITIVE_BLOCK_TEXT = "{\n  \"schemaId\": \"deletion-additive-v1-canonical\", \"scopeKey\": \"deletionScopeV1\", \"originKey\": \"deletionOriginV1\",\n  \"budgetBytes\": { \"deletionScopeV1\": 1024, \"deletionOriginV1\": 2048, \"combinedMax\": 3072 },\n  \"scopeProps\": {\n    \"v\": {\"const\": 1, \"req\": true}, \"scope\": {\"enum\": [\"domain\", \"thread\"], \"req\": true},\n    \"scopeId\": {\"str\": [1, 160], \"req\": true}, \"domain\": {\"pattern\": \"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$\", \"req\": true},\n    \"threadId\": {\"str\": [1, 160], \"reqWhen\": \"scope=='thread'\", \"forbidWhen\": \"scope=='domain'\"},\n    \"deletedAt\": {\"safeIntGte0\": true, \"req\": false, \"eq\": \"event.data.deletionTime\"}\n  },\n  \"originProps\": {\n    \"v\": {\"const\": 1, \"req\": true}, \"targetType\": {\"enum\": [\"record\", \"detail\"], \"req\": true},\n    \"domain\": {\"pattern\": \"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$\", \"req\": true},\n    \"threadId\": {\"str\": [1, 160]}, \"clientItemId\": {\"str\": [1, 256]},\n    \"sourceChunkIds\": {\"arr\": [1, 256], \"max\": 64}, \"batchIds\": {\"arr\": [1, 256], \"max\": 32}, \"requestIds\": {\"arr\": [1, 256], \"max\": 16},\n    \"contentHash\": {\"typedWith\": \"hashKind\"}, \"hashKind\": {\"enum\": [\"chunk_text\", \"detail_text\", \"record_semantic\"]},\n    \"reason\": {\"enumRef\": \"REASONS\"}, \"deletionEpoch\": {\"safeIntGte0\": true},\n    \"operationId\": {\"str\": [1, 160]}, \"deleteRequestId\": {\"str\": [1, 256]},\n    \"actor\": {\"obj\": {\"type\": [\"user\", \"agent\", \"system\"], \"agentId\": [1, 160], \"userId\": [1, 160]}, \"noExtra\": true}\n  },\n  \"arrRule\": \"dedup+sort, elem len 1..256; count>max or non-string => malformed\",\n  \"additionalProperties\": false,\n  \"hashPair\": \"contentHash+hashKind both present and format-ok else drop both only\",\n  \"metadataMirror\": { \"extraKey\": \"evidenceEventIds\", \"rule\": \"non-empty string[] max 16 items (len 1..128) inside metadata mirror object\" }\n}\n";

function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function assertNoOwnUndefined(value, label = 'value') {
  if (Array.isArray(value)) {
    value.forEach((entry, i) => assertNoOwnUndefined(entry, `${label}[${i}]`));
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const key of Object.keys(value)) {
    expect(value[key]).not.toBeUndefined();
    assertNoOwnUndefined(value[key], `${label}.${key}`);
  }
}

describe('deletion-origin-v2 sidecar host (outbox/types.ts) — D1/D2/D3/D4', () => {
  it('D1 additive schema bridge: fenced block sha ed972601 == canonical fac21dda on both hosts', () => {
    const blockBytes = Buffer.from(ADDITIVE_BLOCK_TEXT, 'utf8');
    expect(blockBytes.length).toBe(1765);
    expect(sha256Text(ADDITIVE_BLOCK_TEXT)).toBe('ed972601971d2f01e4039decd98915b16df9ae0612c379ec21e521107cc261f4');
    const parsed = JSON.parse(ADDITIVE_BLOCK_TEXT);
    const canonical = host.canonicalJsonStrict(parsed);
    expect(Buffer.byteLength(canonical, 'utf8')).toBe(1546);
    expect(sha256Text(canonical)).toBe('fac21dda95e712fb147b47b598bc96a0e756cb531979729d3d0f3703a71d5eb5');
    expect(sha256Text(host.canonicalJsonStrict(host.ADDITIVE_SCHEMA_V1))).toBe('fac21dda95e712fb147b47b598bc96a0e756cb531979729d3d0f3703a71d5eb5');
    expect(sha256Text(mjsHost.canonicalJsonStrict(mjsHost.ADDITIVE_SCHEMA_V1))).toBe('fac21dda95e712fb147b47b598bc96a0e756cb531979729d3d0f3703a71d5eb5');
    expect(host.ADDITIVE_SCHEMA_V1).toStrictEqual(parsed);
    expect(mjsHost.ADDITIVE_SCHEMA_V1).toStrictEqual(parsed);
  });

  it('exports the canonical dual-host API surface with identical names', () => {
    const required = [
      'ADDITIVE_SCHEMA_V1', 'REASONS', 'SCOPES', 'RETENTION_MS', 'omitUndefinedKeys', 'buildDeletionScopeV1',
      'buildDeletionOriginV1', 'parseAdditiveDeletion', 'collectNodeOrigin', 'entryClassOf', 'matchEntryView',
      'evaluateDeletion', 'trustedFreshInIncomplete', 'routeDecision', 'queryDeletionService',
      'validateWindowObservation', 'classifyBatchMatch', 'pendingViewsForIntent', 'filterViewsByQuery',
      'isB1AttestationPayload', 'normalizeOrigin', 'normalizeEntryView', 'tombstoneIdForTarget',
      'scopeTombstoneIdFor', 'foldViewIntoIndex', 'createDeletionIndex', 'computeTypedHash',
      'isTypedHashFormat', 'extractClientItemIdFromMetadata', 'maxClock', 'deriveRealClockForDomain',
      'encodeMalScopeItem', 'parseMalScopeItem', 'encodeV1ScopePlaceholder', 'parseV1ScopePlaceholder',
      'scopeEvidenceCoversV1Placeholder', 'encodeScopeLossItem', 'parseScopeLossItem',
      'scopeWatermarkCoversEvent', 'traceMetadataAdditiveMirror',
    ];
    for (const name of required) {
      expect(typeof host[name]).not.toBe('undefined');
      expect(typeof mjsHost[name]).not.toBe('undefined');
    }
    expect(host.REASONS).toHaveLength(13);
    expect(host.REASONS).toContain('internal_object_deleted');
    expect([...host.SCOPES]).toEqual(['record', 'detail', 'domain', 'thread', 'batch', 'request']);
    expect(host.RETENTION_MS).toBe(30 * 24 * 3600 * 1000);
    expect(Object.isFrozen(host.REASONS)).toBe(true);
    expect(Object.isFrozen(host.SCOPES)).toBe(true);
  });

  it('omitUndefinedKeys handles plain, nested, arrays and null-prototype objects', () => {
    const nullProto = Object.create(null);
    nullProto.a = 1;
    nullProto.b = undefined;
    nullProto.nested = Object.assign(Object.create(null), { x: undefined, y: [1, undefined, { z: undefined, keep: 2 }] });
    const cleaned = host.omitUndefinedKeys(nullProto);
    expect(cleaned).toStrictEqual({ a: 1, nested: { y: [1, undefined, { keep: 2 }] } });
    expect(Object.keys(cleaned).includes('b')).toBe(false);
    expect(Object.keys(cleaned.nested).includes('x')).toBe(false);
    expect(host.omitUndefinedKeys(undefined)).toBeUndefined();
    expect(host.omitUndefinedKeys(null)).toBeNull();
    assertNoOwnUndefined(host.omitUndefinedKeys({ a: undefined, b: { c: undefined, d: 1 } }));
  });

  it('parseAdditiveDeletion enforces version gate, closed shape, field isolation and fixed 6 base keys', () => {
    const scope = host.buildDeletionScopeV1({ scope: 'domain', scopeId: 'op1', domain: 'user', deletedAt: 1000 });
    const origin = host.buildDeletionOriginV1({
      targetType: 'record', domain: 'user', clientItemId: 'ci1', sourceChunkIds: ['c2', 'c1'], batchIds: ['b1'],
      requestIds: ['r1'], reason: 'user_requested', operationId: 'op1', deletionEpoch: 3,
    });
    const parsed = host.parseAdditiveDeletion({ deletionScopeV1: scope, deletionOriginV1: origin }, 'user', 1000);
    expect(parsed).toStrictEqual({
      state: 'ok', malformedScope: false, malformedOrigin: false, originDroppedFields: [],
      hashPairStripped: false, ignoredVersionKeys: [], deletionScopeV1: scope, deletionOriginV1: origin,
    });
    for (const input of [{}, { deletionScopeV1: { scope: 'domain' } }, { deletionScopeV1: { v: 2 }, deletionOriginV1: { v: '1' } }]) {
      const out = host.parseAdditiveDeletion(input, 'user', 1000);
      expect(Object.keys(out).sort()).toEqual([
        'hashPairStripped', 'ignoredVersionKeys', 'malformedOrigin', 'malformedScope', 'originDroppedFields', 'state',
      ]);
      assertNoOwnUndefined(out);
    }
    expect(host.parseAdditiveDeletion({}, 'user', 1000).state).toBe('absent');
    const ignored = host.parseAdditiveDeletion({ deletionScopeV1: { v: 2 }, deletionOriginV1: null }, 'user', 1000);
    expect(ignored.state).toBe('ignored_version');
    expect(ignored.ignoredVersionKeys).toEqual(['deletionOriginV1', 'deletionScopeV1']);
    expect(ignored.malformedScope).toBe(false);
    expect(ignored.malformedOrigin).toBe(false);
    const malScope = host.parseAdditiveDeletion({ deletionScopeV1: { v: 1, scope: 'domain', scopeId: 's1', domain: 'other' } }, 'user', 1000);
    expect(malScope.state).toBe('malformed_ignored');
    expect(malScope.malformedScope).toBe(true);
    const malOrigin = host.parseAdditiveDeletion({ deletionOriginV1: { v: 1, targetType: 'record', domain: 'user', recordIds: ['x'] } }, 'user', 1000);
    expect(malOrigin.malformedOrigin).toBe(true);
    expect(malOrigin.state).toBe('malformed_ignored');
    const mixed = host.parseAdditiveDeletion({
      deletionScopeV1: { v: 2 },
      deletionOriginV1: { v: 1, targetType: 'detail', domain: 'user', threadId: '', sourceChunkIds: ['okS', 123], batchIds: [123, 'b'], requestIds: 'nope', contentHash: 'bad', hashKind: 'detail_text', reason: 'bogus', deletionEpoch: -1, actor: { type: 'user', extra: 1 } },
    }, 'user', 1000);
    expect(mixed.state).toBe('ok');
    expect(mixed.ignoredVersionKeys).toEqual(['deletionScopeV1']);
    expect(mixed.originDroppedFields).toEqual(['actor', 'batchIds', 'deletionEpoch', 'reason', 'requestIds', 'sourceChunkIds', 'threadId']);
    expect(mixed.hashPairStripped).toBe(true);
    expect(mixed.deletionOriginV1).toStrictEqual({
      v: 1, targetType: 'detail', domain: 'user', sourceChunkIds: ['okS'], batchIds: ['b'],
    });
    const hashPair = host.parseAdditiveDeletion({
      deletionOriginV1: { v: 1, targetType: 'record', domain: 'user', contentHash: 'sha256:' + 'a'.repeat(64), hashKind: 'detail_text' },
    }, 'user', 1000);
    expect(hashPair.hashPairStripped).toBe(false);
    expect(hashPair.deletionOriginV1.contentHash).toBe('sha256:' + 'a'.repeat(64));
    const threadMissing = host.parseAdditiveDeletion({ deletionScopeV1: { v: 1, scope: 'thread', scopeId: 's1', domain: 'user' } }, 'user', 1000);
    expect(threadMissing.malformedScope).toBe(true);
    const domainWithThread = host.parseAdditiveDeletion({ deletionScopeV1: { v: 1, scope: 'domain', scopeId: 's1', domain: 'user', threadId: 't' } }, 'user', 1000);
    expect(domainWithThread.malformedScope).toBe(true);
    const badTime = host.parseAdditiveDeletion({ deletionScopeV1: { v: 1, scope: 'domain', scopeId: 's1', domain: 'user', deletedAt: 5 } }, 'user', 1000);
    expect(badTime.malformedScope).toBe(true);
  });

  it('builders trim deterministically to budget and reject invalid required fields', () => {
    expect(host.buildDeletionScopeV1({ scope: 'domain', scopeId: 's', domain: 'user' })).toStrictEqual({ v: 1, scope: 'domain', scopeId: 's', domain: 'user' });
    expect(host.buildDeletionScopeV1({ scope: 'thread', scopeId: 's', domain: 'user', threadId: 't', deletedAt: 5 })).toStrictEqual({ v: 1, scope: 'thread', scopeId: 's', domain: 'user', threadId: 't', deletedAt: 5 });
    expect(host.buildDeletionScopeV1({ scope: 'thread', scopeId: 's', domain: 'user' })).toBeUndefined();
    expect(host.buildDeletionScopeV1({ scope: 'domain', scopeId: 's', domain: 'bad domain' })).toBeUndefined();
    expect(host.buildDeletionScopeV1({ scope: 'domain', scopeId: 's', domain: 'user', threadId: 't' })).toBeUndefined();
    const huge = host.buildDeletionOriginV1({
      targetType: 'record', domain: 'user', requestIds: Array.from({ length: 16 }, (_, i) => `req-${'x'.repeat(200)}-${i}`),
      batchIds: Array.from({ length: 32 }, (_, i) => `batch-${'y'.repeat(200)}-${i}`),
      sourceChunkIds: Array.from({ length: 64 }, (_, i) => `chunk-${'z'.repeat(200)}-${i}`),
      deleteRequestId: 'd'.repeat(200), actor: { type: 'user', userId: 'u' }, threadId: 'thread',
    });
    expect(huge).toBeDefined();
    expect(Buffer.byteLength(JSON.stringify(huge), 'utf8')).toBeLessThanOrEqual(2048);
    expect(host.isTypedHashFormat('chunk_text', 'a'.repeat(64))).toBe(true);
    expect(host.isTypedHashFormat('detail_text', 'a'.repeat(64))).toBe(false);
    expect(host.isTypedHashFormat('detail_text', 'sha256:' + 'a'.repeat(64))).toBe(true);
    expect(host.computeTypedHash('detail_text', 'hello')).toBe('sha256:' + sha256Text('hello'));
    expect(host.computeTypedHash('chunk_text', 'hello')).toBe(sha256Text('hello'));
    expect(host.computeTypedHash('record_semantic', { kind: 'fact', content: { a: 1 } })).toBe(`sha256:${sha256Text(host.canonicalJsonStrict({ kind: 'fact', content: { a: 1 } }))}`);
  });

  it('entryClassOf frozen classification rules', () => {
    expect(host.entryClassOf(null)).toBe('invalid');
    expect(host.entryClassOf([])).toBe('invalid');
    expect(host.entryClassOf({ scope: 'domain' })).toBe('scope');
    expect(host.entryClassOf({ scope: 'thread' })).toBe('scope');
    expect(host.entryClassOf({ scope: 'record', batchIds: ['b'] })).toBe('narrow');
    expect(host.entryClassOf({ scope: 'detail' })).toBe('narrow');
    expect(host.entryClassOf({ scope: 'batch' })).toBe('batch');
    expect(host.entryClassOf({ scope: 'request' })).toBe('batch');
    expect(host.entryClassOf({ targetRecordIds: ['r1'], batchIds: ['b'] })).toBe('narrow');
    expect(host.entryClassOf({ recordId: 'r1' })).toBe('narrow');
    expect(host.entryClassOf({ clientItemId: 'c1' })).toBe('narrow');
    expect(host.entryClassOf({ sourceChunkIds: ['s1'] })).toBe('narrow');
    expect(host.entryClassOf({ targets: [{ targetType: 'record', targetId: 'r1' }] })).toBe('narrow');
    expect(host.entryClassOf({ batchIds: ['b1'] })).toBe('batch');
    expect(host.entryClassOf({ requestId: 'q1' })).toBe('batch');
    expect(host.entryClassOf({})).toBe('narrow');
  });

  it('matchEntryView scope timestamp/fresh rules and narrow/batch matching', () => {
    const domainScope = { cls: 'scope', scope: 'domain', domain: 'user', deletedAt: 1000, targetRecordIds: [], targetDetailIds: [] };
    const oAt = (createdAt, extra = {}) => host.normalizeOrigin({ domain: 'user', createdAt, ...extra });
    expect(host.matchEntryView(domainScope, oAt(999))).toBe(true);
    expect(host.matchEntryView(domainScope, oAt(1000))).toBe(true);
    expect(host.matchEntryView(domainScope, oAt(1000, { explicit: true, clientItemId: 'ci', requestIds: ['r'], sourceChunkIds: ['s'] }))).toBe(false);
    expect(host.matchEntryView(domainScope, oAt(1001))).toBe(true);
    expect(host.matchEntryView(domainScope, host.normalizeOrigin({ domain: 'user' }))).toBe(true);
    expect(host.matchEntryView(domainScope, oAt(1001, { explicit: true, clientItemId: 'ci', requestIds: ['r'], sourceChunkIds: ['s'] }))).toBe(false);
    expect(host.matchEntryView(domainScope, oAt(1001, { b1: true, batchIds: ['b'], requestIds: ['r'], sourceChunkIds: ['s'] }))).toBe(false);
    expect(host.matchEntryView(domainScope, oAt(1001, { b1: true, batchIds: ['b'], requestIds: ['r'] }))).toBe(true);
    expect(host.matchEntryView(domainScope, oAt(1001, { requestIds: ['r'], sourceChunkIds: ['s'] }))).toBe(false);
    expect(host.matchEntryView(domainScope, oAt(1001, { requestIds: ['r'] }))).toBe(true);
    expect(host.matchEntryView(domainScope, oAt(1001, { domain: 'other' }))).toBe(false);
    const threadScope = { cls: 'scope', scope: 'thread', domain: 'user', threadId: 'th1', deletedAt: 1000, targetRecordIds: [], targetDetailIds: [] };
    expect(host.matchEntryView(threadScope, oAt(1, { threadId: 'th1' }))).toBe(true);
    expect(host.matchEntryView(threadScope, oAt(1, { threadId: 'th2' }))).toBe(false);
    expect(host.matchEntryView(threadScope, oAt(1))).toBe(false);
    const batchView = { cls: 'batch', batchIds: ['b1'], requestIds: ['q1'], targetRecordIds: [], targetDetailIds: [] };
    expect(host.matchEntryView(batchView, host.normalizeOrigin({ batchIds: ['b1'] }))).toBe(true);
    expect(host.matchEntryView(batchView, host.normalizeOrigin({ requestIds: ['q1'] }))).toBe(true);
    expect(host.matchEntryView(batchView, host.normalizeOrigin({ batchIds: ['b2'] }))).toBe(false);
    const narrow = { cls: 'narrow', scope: 'record', domain: 'user', targetRecordIds: ['r1'], targetDetailIds: ['d1'], clientItemId: 'ci1', sourceChunkIds: ['s1', 's2'], batchIds: [], requestIds: [] };
    expect(host.matchEntryView(narrow, host.normalizeOrigin({ recordId: 'r1' }))).toBe(true);
    expect(host.matchEntryView(narrow, host.normalizeOrigin({ detailId: 'd1' }))).toBe(true);
    expect(host.matchEntryView(narrow, host.normalizeOrigin({ clientItemId: 'ci1', domain: 'user' }))).toBe(true);
    expect(host.matchEntryView(narrow, host.normalizeOrigin({ clientItemId: 'ci1', domain: 'other' }))).toBe(false);
    expect(host.matchEntryView(narrow, host.normalizeOrigin({ sourceChunkIds: ['s2'] }))).toBe(true);
    expect(host.matchEntryView(narrow, host.normalizeOrigin({ clientItemId: 'ci2', sourceChunkIds: ['s2'] }))).toBe(false);
    expect(host.matchEntryView(narrow, host.normalizeOrigin({ clientItemId: 'ci1', sourceChunkIds: ['s2'] }))).toBe(true);
    expect(host.freshExplicit(host.normalizeOrigin({ explicit: true, clientItemId: 'ci', requestIds: ['r'] }))).toBe(true);
    expect(host.freshExplicit(host.normalizeOrigin({ explicit: 'true', clientItemId: 'ci', requestIds: ['r'] }))).toBe(false);
    expect(host.provenNewB1(host.normalizeOrigin({ batchIds: ['b'], requestIds: ['r'], sourceChunkIds: ['s'] }))).toBe(true);
    expect(host.provenNewNonB1(host.normalizeOrigin({ batchIds: ['b'], requestIds: ['r'] }))).toBe(true);
  });

  it('evaluateDeletion and routeDecision follow the §6.4 truth table', () => {
    const index = host.createDeletionIndex();
    host.foldViewIntoIndex(index, {
      cls: 'narrow', scope: 'record', domain: 'user', targetRecordIds: ['r1'], targetDetailIds: [],
      clientItemId: 'ci1', sourceChunkIds: [], batchIds: [], requestIds: [], tombstoneId: 't1',
      operationId: 'op1', state: 'committed', event: 'committed', deletedAt: 1000, seq: 1,
    });
    host.foldViewIntoIndex(index, {
      cls: 'narrow', scope: 'detail', domain: 'user', targetRecordIds: [], targetDetailIds: ['d1'],
      clientItemId: 'ci2', sourceChunkIds: [], batchIds: [], requestIds: [], tombstoneId: 't2',
      operationId: 'op2', state: 'pending_intent', event: 'delete_intent', deletedAt: 1000, requestedAt: 1000,
    });
    host.foldViewIntoIndex(index, {
      cls: 'scope', scope: 'domain', domain: 'user', targetRecordIds: [], targetDetailIds: [], tombstoneId: 'ts1',
      operationId: 'ops1', state: 'committed', event: 'committed', deletedAt: 1000, seq: 2,
    });
    const unavailable = host.evaluateDeletion(index, { recordId: 'r1' }, { ledgerState: 'unavailable' });
    expect(unavailable).toMatchObject({ action: 'unavailable', code: 'deletion_ledger_unavailable', httpStatus: 503 });
    expect(host.routeDecision(unavailable, 'http_write')).toMatchObject({ httpStatus: 503, writesGraph: false, recordsReceipt: false });
    expect(host.routeDecision(unavailable, 'sync_event')).toMatchObject({ outcome: 'sync_throw_retryable', acksEvent: false });
    expect(host.routeDecision(unavailable, 'sync_snapshot_live')).toMatchObject({ outcome: 'snapshot_abort_throw', sendsSnapshotAppliedTrue: false });
    const parent = host.evaluateDeletion(index, { recordId: 'rnew' }, { parentRecordDeleted: true });
    expect(parent).toMatchObject({ action: 'block', code: 'deleted_tombstone_prevents_resurrection', httpStatus: 409, state: 'committed', matchedClass: 'parent' });
    const committed = host.evaluateDeletion(index, { recordId: 'r1', domain: 'user' });
    expect(committed).toMatchObject({ action: 'block', code: 'deleted_tombstone_prevents_resurrection', httpStatus: 409, state: 'committed', matchedClass: 'narrow' });
    expect(host.routeDecision(committed, 'http_write')).toMatchObject({ httpStatus: 409, writesGraph: false, recordsReceipt: false });
    expect(host.routeDecision(committed, 'http_checkpoint')).toMatchObject({ outcome: 'http_checkpoint_skip_id_guard', nativeCasOr404: true });
    expect(host.routeDecision(committed, 'sync_event')).toMatchObject({ outcome: 'sync_stale_exactEvents_conflict', acksEvent: true, writesGraph: false, commitsExactEventsOnly: true });
    expect(host.routeDecision(committed, 'sync_snapshot_live')).toMatchObject({ outcome: 'snapshot_skip_conflict', writesProjectedPut: false, emitsConflict: true });
    const pendingHit = host.evaluateDeletion(index, { detailId: 'd1', domain: 'user' });
    expect(pendingHit).toMatchObject({ action: 'block', httpStatus: 409, state: 'pending_intent' });
    expect(host.routeDecision(pendingHit, 'sync_event')).toMatchObject({ outcome: 'sync_throw_retryable', reason: 'deletion_intent_pending', acksEvent: false });
    expect(host.routeDecision(pendingHit, 'sync_snapshot_live')).toMatchObject({ outcome: 'snapshot_abort_throw', reason: 'deletion_intent_pending' });
    const scopeHit = host.evaluateDeletion(index, { domain: 'user', createdAt: 1 });
    expect(scopeHit).toMatchObject({ action: 'block', matchedClass: 'scope', state: 'committed' });
    expect(host.routeDecision(scopeHit, 'http_checkpoint')).toMatchObject({ httpStatus: 409 });
    const miss = host.evaluateDeletion(index, { recordId: 'other', domain: 'user', createdAt: 1001, requestIds: ['req1'], batchIds: ['b1'] });
    expect(miss).toMatchObject({ action: 'allow', code: 'allow' });
    expect(host.routeDecision(miss, 'http_write')).toMatchObject({ httpStatus: 200, writesGraph: true, recordsReceipt: true });
    expect(host.routeDecision(miss, 'sync_event')).toMatchObject({ outcome: 'sync_apply', acksEvent: true, writesGraph: true });
    expect(host.routeDecision(miss, 'sync_snapshot_live')).toMatchObject({ outcome: 'snapshot_put', writesProjectedPut: true });
    const incompleteNs = { user: { domain: 'user', since: 100, markedClock: { A: 2 }, unresolvedScopeIds: ['malscope:x'], unresolvedTombstoneIds: [], reasonCodes: ['malformed_scope_additive'] } };
    const unproven = host.evaluateDeletion(index, { recordId: 'other', domain: 'user', clientItemId: 'ciN', requestIds: ['reqN'] }, { incompleteNs, proof: { mode: 'http', isReplay: false, serverFirstSeenAt: 50 } });
    expect(unproven).toMatchObject({ action: 'block', code: 'scope_guard_incomplete', httpStatus: 409, state: 'incomplete_unproven' });
    expect(host.routeDecision(unproven, 'sync_event')).toMatchObject({ outcome: 'sync_stale_exactEvents_conflict', acksEvent: true, writesGraph: false });
    expect(host.routeDecision(unproven, 'sync_snapshot_live')).toMatchObject({ outcome: 'snapshot_skip_conflict' });
    const provenHttp = host.evaluateDeletion(index, { recordId: 'other', domain: 'user', clientItemId: 'ciN', requestIds: ['reqN'] }, { incompleteNs, proof: { mode: 'http', isReplay: false, serverFirstSeenAt: 100 } });
    expect(provenHttp).toMatchObject({ action: 'allow', code: 'proven_fresh_in_incomplete', ledgerState: 'incomplete_scope_guard' });
    const missingDomain = host.evaluateDeletion(index, { recordId: 'other' }, { incompleteNs });
    expect(missingDomain).toMatchObject({ action: 'block', code: 'scope_guard_incomplete', httpStatus: 409 });
    const externalHit = host.evaluateDeletion(null, { recordId: 'rx', domain: 'user' }, { externalTombstoneViews: [{ cls: 'narrow', scope: 'record', domain: 'user', targetRecordIds: ['rx'], targetDetailIds: [], clientItemId: null, sourceChunkIds: [], batchIds: [], requestIds: [], tombstoneId: 'tx', operationId: 'opx', state: 'committed', event: 'committed', deletedAt: 10 }] });
    expect(externalHit).toMatchObject({ action: 'block', state: 'committed' });
  });

  it('trustedFreshInIncomplete http and sync_event modes', () => {
    const ns = { domain: 'user', since: 100, markedClock: { A: 2, B: 1 } };
    const base = host.normalizeOrigin({ clientItemId: 'ci1', requestIds: ['r1'], sourceChunkIds: ['s1'] });
    expect(host.trustedFreshInIncomplete(base, ns, { proof: { mode: 'http', isReplay: false, serverFirstSeenAt: 100 } })).toBe(true);
    expect(host.trustedFreshInIncomplete(base, ns, { proof: { mode: 'http', isReplay: true, serverFirstSeenAt: 100 } })).toBe(false);
    expect(host.trustedFreshInIncomplete(base, ns, { proof: { mode: 'http', serverFirstSeenAt: 100 } })).toBe(false);
    expect(host.trustedFreshInIncomplete(base, ns, { proof: { mode: 'http', isReplay: false, serverFirstSeenAt: 99 } })).toBe(false);
    expect(host.trustedFreshInIncomplete(host.normalizeOrigin({ clientItemId: 'ci1', requestIds: ['r1'], b1: true, batchIds: ['b'] }), ns, { proof: { mode: 'http', isReplay: false, serverFirstSeenAt: 100, stagingReceivedAt: 100 } })).toBe(true);
    expect(host.trustedFreshInIncomplete(host.normalizeOrigin({ clientItemId: 'ci1', requestIds: ['r1'], b1: true, batchIds: ['b'] }), ns, { proof: { mode: 'http', isReplay: false, serverFirstSeenAt: 100, stagingReceivedAt: 99 } })).toBe(false);
    const proof = {
      mode: 'sync_event', signatureVerified: true, eventAlreadyHeld: false, eventAuthor: 'B',
      eventVectorClock: { A: 2, B: 2 }, eventKind: 'node_created', targetExistedLocally: false,
      clientItemSeenBefore: false, targetLocalDeleted: false, causalNewerThanLocal: false,
      clientItemMatchesLocalLive: false, isDetail: false, allParentsLive: true,
    };
    expect(host.trustedFreshInIncomplete(host.normalizeOrigin({ clientItemId: 'ci1', requestIds: ['r1'] }), ns, { proof })).toBe(true);
    expect(host.trustedFreshInIncomplete(host.normalizeOrigin({ clientItemId: 'ci1', requestIds: ['r1'] }), ns, { proof: { ...proof, eventVectorClock: { A: 1, B: 2 } } })).toBe(false);
    expect(host.trustedFreshInIncomplete(host.normalizeOrigin({ clientItemId: 'ci1', requestIds: ['r1'] }), ns, { proof: { ...proof, eventAuthor: 'C', eventVectorClock: { A: 2, B: 1, C: 1 } } })).toBe(true);
    expect(host.trustedFreshInIncomplete(host.normalizeOrigin({ clientItemId: 'ci1', requestIds: ['r1'] }), { domain: 'user', since: 100, markedClock: {} }, { proof })).toBe(false);
    expect(host.trustedFreshInIncomplete(host.normalizeOrigin({ clientItemId: 'ci1', requestIds: ['r1'] }), { domain: 'user', since: 100, markedClock: { legacy: 0 } }, { proof })).toBe(false);
    expect(host.trustedFreshInIncomplete(host.normalizeOrigin({ clientItemId: 'ci1', requestIds: ['r1'] }), { domain: 'user', since: 100, markedClock: { A: 2, legacy: 0 } }, { proof })).toBe(false);
    expect(host.trustedFreshInIncomplete(host.normalizeOrigin({ clientItemId: 'ci1', requestIds: ['r1'] }), ns, { proof: { ...proof, eventAuthor: 'legacy', eventVectorClock: { A: 2, legacy: 2 } } })).toBe(false);
    expect(host.trustedFreshInIncomplete(host.normalizeOrigin({ clientItemId: 'ci1', requestIds: ['r1'] }), ns, { proof: { ...proof, signatureVerified: false } })).toBe(false);
    expect(host.trustedFreshInIncomplete(host.normalizeOrigin({ clientItemId: 'ci1', requestIds: ['r1'] }), ns, { proof: { ...proof, eventAlreadyHeld: true } })).toBe(false);
    expect(host.trustedFreshInIncomplete(host.normalizeOrigin({ clientItemId: 'ci1', requestIds: ['r1'] }), ns, { proof: { ...proof, eventVectorClock: { A: 2, B: 0 } } })).toBe(false);
    expect(host.trustedFreshInIncomplete(host.normalizeOrigin({ clientItemId: 'ci1', requestIds: ['r1'] }), ns, { proof: { ...proof, eventVectorClock: { A: 2, B: 1 } } })).toBe(false);
    expect(host.trustedFreshInIncomplete(host.normalizeOrigin({ clientItemId: 'ci1', requestIds: ['r1'] }), ns, { proof: { ...proof, eventKind: 'node_updated', targetExistedLocally: true, targetLocalDeleted: false, causalNewerThanLocal: true, clientItemMatchesLocalLive: true } })).toBe(true);
    expect(host.trustedFreshInIncomplete(host.normalizeOrigin({ clientItemId: 'ci1', requestIds: ['r1'] }), ns, { proof: { ...proof, eventKind: 'node_updated', targetExistedLocally: true, targetLocalDeleted: false, causalNewerThanLocal: true, clientItemMatchesLocalLive: false } })).toBe(false);
    expect(host.trustedFreshInIncomplete(host.normalizeOrigin({ clientItemId: 'ci1', requestIds: ['r1'] }), ns, { proof: { ...proof, isDetail: true, allParentsLive: false } })).toBe(false);
  });

  it('pendingViewsForIntent emits scope/narrow pending views and never merges baseView', () => {
    expect(host.pendingViewsForIntent({ event: 'aborted', operationId: 'op' })).toEqual([]);
    expect(host.pendingViewsForIntent({ event: 'committed', operationId: 'op' })).toEqual([]);
    expect(host.pendingViewsForIntent({ event: 'delete_intent' })).toEqual([]);
    const intent = {
      event: 'delete_intent', operationId: 'op1', scope: 'domain', scopeId: 'op1', domain: 'user', threadId: 'th1',
      requestedAt: 500, targets: [
        { targetType: 'record', targetId: 'r1', origin: { domain: 'user', clientItemId: 'ci1', requestIds: ['req1'], sourceChunkIds: ['c1'] } },
        { targetType: 'detail', targetId: 'd1', origin: { domain: 'user', sourceChunkIds: ['c2'] } },
      ],
    };
    const views = host.pendingViewsForIntent(intent);
    expect(views).toHaveLength(3);
    expect(views[0]).toMatchObject({ cls: 'scope', scope: 'domain', state: 'pending_intent', deletedAt: 500, requestedAt: 500 });
    expect(views[1]).toMatchObject({ cls: 'narrow', scope: 'record', targetRecordIds: ['r1'], state: 'pending_intent', deletedAt: 500 });
    expect(views[2]).toMatchObject({ cls: 'narrow', scope: 'detail', targetDetailIds: ['d1'], state: 'pending_intent', deletedAt: 500 });
    for (const view of views) assertNoOwnUndefined(view);
    const resolved = host.pendingViewsForIntent(intent, {
      tombstoneIds: [views[0].tombstoneId], targetKeys: ['record:r1'],
    });
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ cls: 'narrow', scope: 'detail' });
  });

  it('classifyBatchMatch handles whole batch, rebatch, allow and detail parent pruning', () => {
    const index = host.createDeletionIndex();
    host.foldViewIntoIndex(index, { cls: 'narrow', scope: 'record', targetRecordIds: ['r1'], targetDetailIds: [], domain: 'user', batchIds: [], requestIds: [], sourceChunkIds: [], clientItemId: 'ci1', tombstoneId: 't1', operationId: 'o1', state: 'committed', event: 'committed', deletedAt: 10 });
    host.foldViewIntoIndex(index, { cls: 'narrow', scope: 'record', targetRecordIds: ['r2'], targetDetailIds: [], domain: 'user', batchIds: [], requestIds: [], sourceChunkIds: [], clientItemId: 'ci2', tombstoneId: 't2', operationId: 'o2', state: 'committed', event: 'committed', deletedAt: 10 });
    const items = [{ targetType: 'record', recordId: 'r1', origin: { recordId: 'r1', domain: 'user' } }, { targetType: 'record', recordId: 'r3', origin: { recordId: 'r3', domain: 'user' } }];
    const partial = host.classifyBatchMatch(index, { targetType: 'record', domain: 'user' }, items);
    expect(partial.action).toBe('rebatch');
    expect(partial.removed).toHaveLength(1);
    expect(partial.kept).toHaveLength(1);
    const none = host.classifyBatchMatch(index, { targetType: 'record', domain: 'user' }, [{ origin: { recordId: 'r9', domain: 'user' } }]);
    expect(none.action).toBe('allow');
    const whole = host.classifyBatchMatch(index, { targetType: 'record', domain: 'user' }, [{ origin: { recordId: 'r1', domain: 'user' } }]);
    expect(whole.action).toBe('settled');
    expect(whole.wholeBatch).toBe(true);
    const detailItem = { targetType: 'detail', detailId: 'dX', parentRecordIds: ['r1', 'r3'], origin: { detailId: 'dX', domain: 'user' } };
    const detailKept = host.classifyBatchMatch(index, { targetType: 'record', domain: 'user' }, [detailItem]);
    expect(detailKept.kept).toHaveLength(1);
    const detailBothDead = { targetType: 'detail', detailId: 'd1', parentRecordIds: ['r1', 'r2'], origin: { detailId: 'd1', domain: 'user' } };
    host.foldViewIntoIndex(index, { cls: 'narrow', scope: 'detail', targetRecordIds: [], targetDetailIds: ['d1'], domain: 'user', batchIds: [], requestIds: [], sourceChunkIds: [], tombstoneId: 't3', operationId: 'o3', state: 'committed', event: 'committed', deletedAt: 10 });
    const detailRemoved = host.classifyBatchMatch(index, { targetType: 'record', domain: 'user' }, [detailBothDead]);
    expect(detailRemoved.removed).toHaveLength(1);
    const batchIdx = host.createDeletionIndex();
    host.foldViewIntoIndex(batchIdx, { cls: 'batch', scope: 'batch', batchIds: ['b1'], requestIds: [], targetRecordIds: [], targetDetailIds: [], tombstoneId: 'tb1', operationId: 'ob1', state: 'committed', event: 'committed', deletedAt: 1 });
    const batchHit = host.classifyBatchMatch(batchIdx, { domain: 'user', batchIds: ['b1'] }, [{ origin: { recordId: 'r1', domain: 'user' } }]);
    expect(batchHit.batchPrimaryHit).toBe(true);
    expect(batchHit.action).toBe('settled');
  });

  it('validateWindowObservation checks 9 fields, epoch, 7 blockers and ignores knownPeerCount/daemonEpoch as blockers', () => {
    const base = {
      nonTerminalBatch: 0, activeOutbox: 0, activeStagingRefs: 0, inFlightWrites: 0, reconcileQueue: 0,
      activeOrUnreclaimedPins: 0, knownPeerCount: 7, unclosedPeerCount: 0, daemonEpoch: 3,
    };
    expect(host.validateWindowObservation(base, 3)).toStrictEqual({ ok: true, blockedReason: null, blockingFields: [] });
    expect(host.validateWindowObservation({ ...base, knownPeerCount: 0 }, 3).ok).toBe(true);
    expect(host.validateWindowObservation({ ...base, knownPeerCount: -1 }, 3)).toMatchObject({ ok: false, blockedReason: 'observation_invalid' });
    expect(host.validateWindowObservation({ ...base, unclosedPeerCount: '0' }, 3)).toMatchObject({ ok: false, blockedReason: 'observation_invalid' });
    expect(host.validateWindowObservation({ ...base, daemonEpoch: 4 }, 3)).toMatchObject({ ok: false, blockedReason: 'epoch_mismatch' });
    for (const field of ['nonTerminalBatch', 'activeOutbox', 'activeStagingRefs', 'inFlightWrites', 'reconcileQueue', 'activeOrUnreclaimedPins', 'unclosedPeerCount']) {
      expect(host.validateWindowObservation({ ...base, [field]: 1 }, 3)).toMatchObject({ ok: false, blockedReason: 'window_open', blockingFields: [field] });
    }
    const missing = { ...base };
    delete missing.reconcileQueue;
    expect(host.validateWindowObservation(missing, 3).ok).toBe(false);
    expect(host.validateWindowObservation(null, 3).ok).toBe(false);
  });

  it('queryDeletionService guard_check and list modes incl. 422/503 and filtering', () => {
    const views = [
      { cls: 'narrow', scope: 'record', domain: 'user', targetRecordIds: ['r1'], targetDetailIds: [], clientItemId: 'ci1', sourceChunkIds: ['c1'], batchIds: ['b1'], requestIds: ['q1'], tombstoneId: 't1', operationId: 'op1', state: 'committed', event: 'committed', deletedAt: 300, seq: 3, contentHash: 'sha256:' + 'a'.repeat(64), hashKind: 'record_semantic' },
      { cls: 'narrow', scope: 'record', domain: 'work', targetRecordIds: ['r2'], targetDetailIds: [], clientItemId: 'ci2', sourceChunkIds: [], batchIds: [], requestIds: [], tombstoneId: 't2', operationId: 'op2', state: 'committed', event: 'committed', deletedAt: 200, seq: 2 },
      { cls: 'narrow', scope: 'detail', domain: 'user', targetRecordIds: [], targetDetailIds: ['d1'], clientItemId: 'ci3', sourceChunkIds: [], batchIds: [], requestIds: [], tombstoneId: 't3', operationId: 'op3', state: 'pending_intent', event: 'delete_intent', deletedAt: 250, requestedAt: 250 },
    ];
    expect(() => host.queryDeletionService({ items: 'no' }, { views })).toThrow();
    for (const bad of [{ items: null }, { items: {} }, { items: Array.from({ length: 101 }, () => ({ recordId: 'r' })) }, { items: [null] }, { items: [[]] }]) {
      let caught = null;
      try { host.queryDeletionService(bad, { views }); } catch (error) { caught = error; }
      expect(caught).not.toBeNull();
      expect(caught.status).toBe(422);
      expect(caught.httpStatus).toBe(422);
      expect(caught.code).toBe('validation_failed');
    }
    const unavailable = host.queryDeletionService({ items: [{ recordId: 'r1', domain: 'user' }] }, { views, ledgerState: 'unavailable' });
    expect(unavailable).toMatchObject({ httpStatus: 503, status: 'unavailable', code: 'deletion_ledger_unavailable', blocked: true, retryable: true, decisions: [] });
    const guardOk = host.queryDeletionService({ items: [{ recordId: 'r1', domain: 'user' }, { recordId: 'none', domain: 'user' }] }, { views });
    expect(guardOk).toMatchObject({ httpStatus: 200, status: 'ok', mode: 'guard_check', ledgerState: 'healthy' });
    expect(guardOk.decisions[0]).toMatchObject({ allow: false, code: 'deleted_tombstone_prevents_resurrection', state: 'committed' });
    expect(guardOk.decisions[1].allow).toBe(true);
    const listUnavailable = host.queryDeletionService({ domain: 'user' }, { views, ledgerState: 'unavailable' });
    expect(listUnavailable).toMatchObject({ httpStatus: 200, status: 'unavailable', ledgerState: 'unavailable', blocked: true, matches: [] });
    const listIncomplete = host.queryDeletionService({ domain: 'user' }, { views, ledgerState: 'incomplete' });
    expect(listIncomplete).toMatchObject({ httpStatus: 200, status: 'unavailable', ledgerState: 'incomplete_scope_guard', blocked: true });
    const listOrigin = host.queryDeletionService({ domain: 'user' }, { views, ledgerState: 'origin_incomplete' });
    expect(listOrigin).toMatchObject({ httpStatus: 200, status: 'unavailable', ledgerState: 'origin_incomplete', blocked: true });
    const list = host.queryDeletionService({}, { views });
    expect(list).toMatchObject({ httpStatus: 200, status: 'ok', ledgerState: 'healthy', hasMore: false, nextOffset: null, nextCursor: null });
    expect(list.matches.map((v) => v.tombstoneId)).toEqual(['t1', 't2']);
    expect(list.pendingIntents.map((v) => v.tombstoneId)).toEqual(['t3']);
    const page1 = host.queryDeletionService({ limit: 1 }, { views });
    expect(page1.matches).toHaveLength(1);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toEqual(expect.any(String));
    const page2 = host.queryDeletionService({ limit: 1, cursor: page1.nextCursor }, { views });
    expect(page2.matches[0].tombstoneId).toBe('t2');
    expect(host.queryDeletionService({ limit: 999 }, { views }).matches).toHaveLength(2);
    for (const badQuery of [{ scope: 'bogus' }, { limit: 0 }, { limit: 'x' }, { offset: -1 }, { since: -1 }, { cursor: '!!!' }, { recordIds: 'x' }, { recordIds: Array.from({ length: 101 }, () => 'r') }]) {
      expect(() => host.queryDeletionService(badQuery, { views })).toThrow();
    }
    expect(host.queryDeletionService({ domain: 'user', recordId: 'r1' }, { views }).matches).toHaveLength(1);
    expect(host.queryDeletionService({ clientItemIds: ['ci2'] }, { views }).matches[0].tombstoneId).toBe('t2');
    expect(host.queryDeletionService({ batchId: 'b1' }, { views }).matches[0].tombstoneId).toBe('t1');
    expect(host.queryDeletionService({ sourceChunkIds: ['c1', 'c9'] }, { views }).matches[0].tombstoneId).toBe('t1');
    expect(host.queryDeletionService({ since: 250 }, { views }).matches.map((v) => v.tombstoneId)).toEqual(['t1']);
    const hashOnly = host.queryDeletionService({ onlyContentHash: true }, { views });
    expect(hashOnly.matches).toEqual([]);
    expect(hashOnly.contentHashCandidates.map((v) => v.tombstoneId)).toEqual(['t1']);
    expect(host.filterViewsByQuery(views, { detailIds: ['d1'] })).toHaveLength(1);
    expect(() => host.filterViewsByQuery(views, { batchIds: [123] })).toThrow();
  });

  it('collectNodeOrigin collects domain/thread/CI/batch/request/chunks/hash and detail refs', () => {
    const node = {
      id: 'rec1', type: 'fact', namespace: 'user', createdAt: 100, validFrom: 50,
      content: { subject: 's', threadId: 'thContent' },
      metadata: {
        clientItemId: '', idempotency: { clientItemId: 'ciFromIdem', requestId: 'req1', batchId: 'bIdem' },
        provenance: {
          threadId: 'thProv', batchId: 'bProv', requestId: 'rqProv', sourceChunkIds: ['c3', 'c1'],
          extraction: { batchId: 'bExt' }, evidence: [{ sourceChunkId: 'c2' }], spans: [{ sourceChunkId: 'c1' }],
          evidenceRefs: [{ sourceChunkId: 'c4' }], detailRef: { sourceChunkId: 'c5' }, ledgerBatchId: 'ledger-only',
        },
        internalObject: { kind: 'fact', threadId: 'thInternal' },
        batchId: 'bMeta', requestId: 'rqMeta', sourceChunkId: 'c0',
      },
    };
    const collected = host.collectNodeOrigin(node);
    expect(collected).toMatchObject({
      domain: 'user', threadId: 'thContent', clientItemId: 'ciFromIdem', recordId: 'rec1',
      batchIds: ['bExt', 'bIdem', 'bMeta', 'bProv'], requestIds: ['req1', 'rqMeta', 'rqProv'],
      sourceChunkIds: ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'], createdAt: 100, explicit: false, b1: false,
    });
    expect(collected.batchIds).not.toContain('ledger-only');
    expect(collected.contentHash).toBe(`sha256:${sha256Text(host.canonicalJsonStrict({ kind: 'fact', content: node.content, validFrom: 50 }))}`);
    expect(collected.hashKind).toBe('record_semantic');
    const detail = host.collectNodeOrigin({
      id: 'det1', type: 'detail_record', namespace: 'user', content: { text: 'hello', recordIds: ['r2', 'r1'] },
      metadata: { internalObject: { kind: 'detail_record', recordIds: ['r3'] } },
    });
    expect(detail.detailId).toBe('det1');
    expect(detail.recordId).toBeUndefined();
    expect(detail.relatedRecordIds).toEqual(['r1', 'r2', 'r3']);
    expect(detail.hashKind).toBe('detail_text');
    expect(detail.contentHash).toBe('sha256:' + sha256Text('hello'));
    expect(host.extractClientItemIdFromMetadata({ clientItemId: '', idempotency: { clientItemId: 'x' } })).toBe('x');
    expect(host.extractClientItemIdFromMetadata({ clientItemId: 123, idempotency: { clientItemId: 4 } })).toBeUndefined();
  });

  it('IDs, malformed-scope markers, legacy placeholders, clock helpers and abstention helpers', () => {
    const id1 = host.tombstoneIdForTarget('op1', 'record', 'r1');
    const id2 = host.tombstoneIdForTarget('op1', 'record', 'r2');
    expect(id1).toMatch(/^tmb_n_[0-9a-f]{40}$/);
    expect(id1).not.toBe(id2);
    expect(host.tombstoneIdForTarget('op1', 'other', 'r1')).toBeUndefined();
    expect(host.scopeTombstoneIdFor('s1', 'domain', 'user')).toMatch(/^tmb_s_[0-9a-f]{40}$/);
    expect(host.scopeTombstoneIdFor('s1', 'thread', 'user', 'th1')).not.toBe(host.scopeTombstoneIdFor('s1', 'thread', 'user', 'th2'));
    const mal = host.encodeMalScopeItem('user', { deletionTime: 1000, deletionScopeV1: { scope: 'evil', threadId: '' }, nodeId: 'n1' }, { id: 'ev1' });
    expect(mal).toBe('malscope:{"deletedAt":1000,"domain":"user","ev":"ev1","scope":"domain"}');
    expect(host.parseMalScopeItem(mal)).toEqual({ domain: 'user', scope: 'domain', deletedAt: 1000, ev: 'ev1' });
    expect(host.parseMalScopeItem(mal + 'x')).toBeNull();
    expect(host.parseMalScopeItem('malscope:{"deletedAt":1000,"domain":"user","ev":"e","scope":"thread"}')).toBeNull();
    const threadMal = host.encodeMalScopeItem('user', { deletionTime: 2, deletionScopeV1: { scope: 'thread', threadId: 'th1' } }, { id: 'ev2' });
    expect(host.parseMalScopeItem(threadMal)).toEqual({ domain: 'user', scope: 'thread', threadId: 'th1', deletedAt: 2, ev: 'ev2' });
    const placeholder = host.encodeV1ScopePlaceholder('thread', 'user', 'th1', 500);
    expect(host.parseV1ScopePlaceholder(placeholder)).toEqual({ scope: 'thread', domain: 'user', threadId: 'th1', deletedAt: 500 });
    expect(host.encodeV1ScopePlaceholder('thread', 'user', undefined, 500)).toBeNull();
    expect(host.parseV1ScopePlaceholder('v1scope:{"deletedAt":1,"domain":"user","scope":"domain","threadId":"t"}')).toBeNull();
    expect(host.scopeEvidenceCoversV1Placeholder(placeholder, { v: 1, scope: 'thread', scopeId: 's1', domain: 'user', threadId: 'th1' }, 500)).toBe(true);
    expect(host.scopeEvidenceCoversV1Placeholder(placeholder, { v: 1, scope: 'thread', scopeId: 's1', domain: 'user', threadId: 'th1' }, 499)).toBe(false);
    expect(host.scopeEvidenceCoversV1Placeholder(placeholder, { v: 1, scope: 'domain', scopeId: 's1', domain: 'user' }, 500)).toBe(false);
    const loss = host.encodeScopeLossItem('user', 'domain', undefined, 's1', 10);
    expect(host.parseScopeLossItem(loss)).toEqual({ domain: 'user', scope: 'domain', scopeId: 's1', deletedAt: 10 });
    expect(host.parseScopeLossItem('sclost:bad')).toBeNull();
    expect(host.maxClock({ A: 1 }, { A: 2, B: 1 })).toEqual({ A: 2, B: 1 });
    expect(() => host.maxClock({ A: -1 }, null)).toThrow();
    expect(() => host.maxClock({ '': 1 }, null)).toThrow();
    expect(() => host.maxClock([], null)).toThrow();
    const events = [
      { id: 'e1', type: 'node_deleted', namespace: 'user', vectorClock: { A: 5 } },
      { id: 'e2', type: 'node_deleted', namespace: 'user', vectorClock: { evil: 1 } },
      { id: 'e3', type: 'node_created', namespace: 'user', vectorClock: { C: 9 } },
    ];
    const clock = host.deriveRealClockForDomain('user', { user: { legacy: 0, A: 2 } }, {}, events, (e) => e.id !== 'e2');
    expect(clock).toEqual({ A: 5 });
    expect(() => host.deriveRealClockForDomain('user', {}, {}, events, () => 'yes')).toThrow();
    expect(host.deriveRealClockForDomain('user', { user: { legacy: 0, A: 2 } }, { user: { A: 4 } }, [], () => true)).toEqual({ A: 4 });
    expect(host.computeDeletionRequireClock({ A: 1 }, { A: 3 }, { B: 1 })).toEqual({ A: 3 });
    expect(host.computeDeletionRequireClock({}, {}, { legacy: 0, B: 2 })).toEqual({});
    expect(host.scopeWatermarkCoversEvent({ scopeGuardWatermark: { user: { A: 2 } } }, { namespace: 'user', vectorClock: { A: 1 } })).toBe(true);
    expect(host.scopeWatermarkCoversEvent({ scopeGuardWatermark: { user: { A: 2 } } }, { namespace: 'user', vectorClock: {} })).toBe(false);
    expect(host.scopeWatermarkCoversEvent({ scopeGuardWatermark: { user: { A: 2 } } }, { namespace: 'user', vectorClock: { A: 3 } })).toBe(false);
    expect(host.isB1AttestationPayload({ evidenceVersion: 1 })).toBe(true);
    expect(host.isB1AttestationPayload({ provenance: { evidenceVersion: 1 } })).toBe(true);
    expect(host.isB1AttestationPayload({})).toBe(false);
    const mirror = { v: 1, scope: 'domain', scopeId: 's1', domain: 'user', evidenceEventIds: ['ev1'] };
    const event = { id: 'ev1', type: 'node_deleted', namespace: 'user', data: { nodeId: 'n1', deletionScopeV1: { v: 1, scope: 'domain', scopeId: 's1', domain: 'user' } } };
    const trace = host.traceMetadataAdditiveMirror(mirror, 'n1', () => true, { ev1: event });
    expect(trace).toMatchObject({ present: true, traceable: true });
    expect(host.traceMetadataAdditiveMirror(mirror, 'n2', () => true, { ev1: event }).traceable).toBe(false);
    expect(host.traceMetadataAdditiveMirror({ evidenceEventIds: [] }, 'n1', () => true, {}).traceable).toBe(false);
    expect(host.traceMetadataAdditiveMirror({ v: 1, evidenceEventIds: ['ev1'] }, 'n1', () => false, { ev1: event }).traceable).toBe(false);
  });

  it('normalizeOrigin returns fixed-shape origin with fail-closed explicit and sorted arrays', () => {
    const raw = {
      recordId: 'r1', recordIds: ['ignoredParent'], detailId: 'd1', clientItemId: 'ci1',
      batchIds: ['b2', 'b1', 'b1'], batchId: 'b3', requestIds: ['q2'], requestId: 'q1', sourceChunkIds: ['s2', 's1'],
      domain: 'user', threadId: 'th', createdAt: 5, explicit: true, b1: false,
    };
    const normalized = host.normalizeOrigin(raw);
    expect(normalized).toStrictEqual({
      recordId: 'r1', detailId: 'd1', clientItemId: 'ci1', domain: 'user', threadId: 'th', createdAt: 5,
      batchIds: ['b1', 'b2', 'b3'], requestIds: ['q1', 'q2'], sourceChunkIds: ['s1', 's2'], b1: false, explicit: true,
    });
    expect(host.normalizeOrigin({}).explicit).toBe(false);
    expect(host.normalizeOrigin({ explicit: 1 }).explicit).toBe(false);
    expect(host.normalizeOrigin({ recordId: 'r', createdAt: -1 }).createdAt).toBeUndefined();
    assertNoOwnUndefined(host.normalizeOrigin({ explicit: 'true', domain: 'bad domain' }));
    expect(host.normalizeEntryView({ scope: 'record', recordId: 'r1', domain: 'user', event: 'committed' }).cls).toBe('narrow');
    expect(host.normalizeEntryView({ scope: 'domain', operationId: 'op', domain: 'user', event: 'delete_intent', requestedAt: 7 }).state).toBe('pending_intent');
  });

  it('prototype injection and custom prototypes are rejected (P1-1 regression)', () => {
    expect(host.isPlainObject(Object.create({ v: 1 }))).toBe(false);
    expect(host.isPlainObject(Promise.resolve({}))).toBe(false);
    expect(host.isPlainObject(new Date())).toBe(false);
    expect(host.isPlainObject(Object.create(null))).toBe(true);
    const malicious = JSON.parse('{"__proto__":{"v":1,"targetType":"record","domain":"user","operationId":"evil_proto_op"}}');
    expect(Object.keys(malicious)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(malicious)).toBe(Object.prototype);
    const cleaned = host.omitUndefinedKeys(malicious);
    expect(Object.prototype.hasOwnProperty.call(cleaned, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(cleaned)).toBe(Object.prototype);
    expect(host.buildDeletionOriginV1(malicious)).toBeUndefined();
    expect(host.buildDeletionScopeV1(malicious)).toBeUndefined();
    const inheritedOrigin = Object.create({ v: 1, targetType: 'record', domain: 'user' });
    const parsed = host.parseAdditiveDeletion({ deletionOriginV1: inheritedOrigin }, 'user', 1000);
    expect(parsed.state).toBe('ignored_version');
    expect(parsed.malformedOrigin).toBe(false);
    expect(parsed.deletionOriginV1).toBeUndefined();
    expect(host.normalizeOrigin(Object.create({ domain: 'user', operationId: 'inherited' })).domain).toBeUndefined();
    expect(mjsHost.isPlainObject(Object.create({ v: 1 }))).toBe(false);
    expect(mjsHost.buildDeletionOriginV1(malicious)).toBeUndefined();
  });

  it('queryDeletionService stays within the <=80-line contract bound in both hosts (P2-1)', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync('packages/mcp/src/deletion-origin-v2.mjs', 'utf8');
    const tsSrc = fs.readFileSync('packages/memory-runtime/src/sidecar/outbox/types.ts', 'utf8');
    const span = (text, marker) => {
      const lines = text.split('\n');
      const start = lines.findIndex((line) => line.includes(marker));
      expect(start).toBeGreaterThanOrEqual(0);
      let depth = 0;
      let seen = false;
      for (let i = start; i < lines.length; i += 1) {
        for (const ch of lines[i]) {
          if (ch === '{') { depth += 1; seen = true; }
          else if (ch === '}') depth -= 1;
        }
        if (seen && depth === 0) return i - start + 1;
      }
      return -1;
    };
    expect(span(src, 'export function queryDeletionService(')).toBeLessThanOrEqual(80);
    expect(span(tsSrc, 'export function queryDeletionService(')).toBeLessThanOrEqual(80);
    expect(span(src, 'function _localQueryGuardCheck(')).toBeLessThanOrEqual(80);
    expect(span(src, 'function _localQueryList(')).toBeLessThanOrEqual(80);
    expect(span(tsSrc, 'function _localQueryGuardCheck(')).toBeLessThanOrEqual(80);
    expect(span(tsSrc, 'function _localQueryList(')).toBeLessThanOrEqual(80);
  });
});
