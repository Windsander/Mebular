// Sidecar local DeletionLedger mirror: canonical chain validation,
// commit/intent records, primary-origin matching, contentHash-only non-match
// and corrupt/tampered fail-closed semantics.

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from '@jest/globals';
import {
  LocalDeletionMirror,
  buildDeletionIndex,
  deletionEntryMatches,
  findDeletionMatch,
  findDeletionMatchIndexed,
  typedHashRelation,
} from '../../src/sidecar/deletion-mirror.js';
import { canonicalJsonV1 } from '../../src/sidecar/hmac-canonical.js';

const dirs: string[] = [];
const GENESIS = '0'.repeat(64);

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'deletion-mirror-'));
  dirs.push(dir);
  return dir;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function canonicalLines(records: Array<Record<string, unknown>>, includeMeta = true): string[] {
  const lines: string[] = [];
  let seq = 0;
  let prevHash = GENESIS;
  if (includeMeta) {
    const meta = { recordType: 'meta', ledgerVersion: 1, schema: 1, createdAt: 100, seq: 0, prevHash: GENESIS };
    const checksum = sha256(canonicalJsonV1(meta));
    lines.push(canonicalJsonV1({ ...meta, checksum }));
    prevHash = checksum;
  }
  for (const record of records) {
    seq += 1;
    const base = {
      recordType: 'deletion',
      ledgerVersion: 1,
      seq,
      prevHash,
      ...record,
    };
    base.seq = seq;
    base.prevHash = prevHash;
    const checksum = sha256(canonicalJsonV1(base));
    lines.push(canonicalJsonV1({ ...base, checksum }));
    prevHash = checksum;
  }
  return lines;
}

function writeLedger(dir: string, records: Array<Record<string, unknown>>): string {
  const path = join(dir, 'deletion-ledger.jsonl');
  writeFileSync(path, `${canonicalLines(records).join('\n')}\n`);
  return path;
}

function tamper(path: string, mutate: (records: Array<Record<string, unknown>>) => void): void {
  const lines = readFileSync(path, 'utf8').trimEnd().split('\n') as string[];
  const records = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  mutate(records);
  let prevHash = GENESIS;
  const out = records.map((record) => {
    if (record.seq === 0) {
      const { checksum: _c, ...rest } = record;
      const checksum = sha256(canonicalJsonV1(rest));
      prevHash = checksum;
      return canonicalJsonV1({ ...rest, checksum });
    }
    const { checksum: _c, ...rest } = record;
    const next = { ...rest, prevHash: typeof rest.prevHash === 'string' ? rest.prevHash : prevHash };
    const checksum = sha256(canonicalJsonV1(next));
    prevHash = checksum;
    return canonicalJsonV1({ ...next, checksum });
  });
  writeFileSync(path, `${out.join('\n')}\n`);
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('LocalDeletionMirror', () => {
  it('loads committed and pending intent origins and requires a primary key match', () => {
    const dir = tempDir();
    writeLedger(dir, [
      {
        event: 'committed', operationId: 'op_1', tombstoneId: 'del_1',
        targetType: 'record', recordId: 'rec_1', scope: 'record', domain: 'agent:opencode',
        clientItemId: 'ci_1', contentHash: 'a'.repeat(64), batchIds: ['b_1'],
        requestIds: ['req_1'], sourceChunkIds: ['c_1'], deletedAt: 100,
      },
      {
        event: 'delete_intent', operationId: 'op_1', scope: 'detail', domain: 'agent:opencode',
        targets: [{ targetType: 'detail', targetId: 'det_1' }], detailId: 'det_1',
        clientItemId: 'ci_pending', requestedAt: 200,
      },
    ]);
    const loaded = new LocalDeletionMirror(dir).load();
    expect(loaded.available).toBe(true);
    expect(loaded.entries).toHaveLength(2);
    expect(findDeletionMatch(loaded.entries, { recordId: 'rec_1' })?.state).toBe('committed');
    expect(findDeletionMatch(loaded.entries, { clientItemId: 'ci_1' })?.state).toBe('committed');
    expect(findDeletionMatch(loaded.entries, { requestIds: ['req_1'] })).toBeTruthy();
    expect(findDeletionMatch(loaded.entries, { batchIds: ['b_1'] })).toBeTruthy();
    expect(findDeletionMatch(loaded.entries, { sourceChunkIds: ['c_1'] })).toBeTruthy();
    expect(findDeletionMatch(loaded.entries, { detailId: 'det_1' })?.state).toBe('pending_intent');
    expect(findDeletionMatch(loaded.entries, { clientItemId: 'ci_pending' })?.state).toBe('pending_intent');
    // contentHash alone is never a primary match; typed hash never vetoes a primary match.
    expect(findDeletionMatch(loaded.entries, { contentHash: 'a'.repeat(64) })).toBeNull();
    expect(findDeletionMatch(loaded.entries, { clientItemId: 'ci_1', contentHash: 'b'.repeat(64) })).toBeTruthy();
  });

  it('fails closed for missing/corrupt/tampered canonical chains', () => {
    const dir = tempDir();
    const missing = new LocalDeletionMirror(dir).load();
    expect(missing).toEqual({ available: true, reason: null, entries: [] });
    const path = join(dir, 'deletion-ledger.jsonl');
    writeFileSync(path, '{"recordType":"deletion"}\nnot-json\n');
    const corrupt = new LocalDeletionMirror(dir).load();
    expect(corrupt.available).toBe(false);
    expect(corrupt.entries).toEqual([]);

    const record = {
      event: 'committed', operationId: 'op_t', tombstoneId: 'del_t',
      targetType: 'record', recordId: 'rec_t', scope: 'record', domain: 'agent:opencode',
      deletedAt: 100, reason: 'record_deleted',
    };
    const baseRecords = () => [record, {
      event: 'delete_intent', operationId: 'op_t2', scope: 'detail', domain: 'agent:opencode',
      targets: [{ targetType: 'detail', targetId: 'det_t2' }], requestedAt: 200,
    }];
    // Sanity: valid chain loads.
    writeLedger(dir, baseRecords());
    expect(new LocalDeletionMirror(dir).load().available).toBe(true);

    const expectUnavailable = (reasonPart: string) => {
      const loaded = new LocalDeletionMirror(dir).load();
      expect(loaded.available).toBe(false);
      expect(loaded.entries).toEqual([]);
      expect(loaded.reason).toContain(reasonPart);
    };

    // Invalid JSON (middle line).
    const lines = canonicalLines(baseRecords());
    lines[1] = '{"broken":';
    writeFileSync(path, `${lines.join('\n')}\n`);
    expectUnavailable('invalid_json');

    // Torn last line (no trailing newline).
    writeFileSync(path, canonicalLines(baseRecords()).join('\n'));
    expectUnavailable('torn');

    // Checksum mismatch.
    writeLedger(dir, baseRecords());
    const raw = readFileSync(path, 'utf8').trimEnd().split('\n') as string[];
    const first = JSON.parse(raw[1]!) as Record<string, unknown>;
    first.checksum = 'f'.repeat(64);
    raw[1] = JSON.stringify(first);
    writeFileSync(path, `${raw.join('\n')}\n`);
    expectUnavailable('checksum_mismatch');

    // Chain prevHash mismatch (valid checksum recomputed).
    writeLedger(dir, baseRecords());
    tamper(path, (records) => { records[2]!.prevHash = 'f'.repeat(64); });
    expectUnavailable('chain_mismatch');

    // Strict seq +1 mismatch (valid checksum recomputed).
    writeLedger(dir, baseRecords());
    tamper(path, (records) => { records[2]!.seq = 9; });
    expectUnavailable('chain_mismatch');

    // Unknown ledgerVersion (valid checksum recomputed).
    writeLedger(dir, baseRecords());
    tamper(path, (records) => { records[1]!.ledgerVersion = 2; });
    expectUnavailable('invalid_version');

    // State consistency: delete_intent without targets.
    writeLedger(dir, [{
      event: 'delete_intent', operationId: 'op_bad', scope: 'detail', domain: 'agent:opencode', requestedAt: 200,
    }]);
    expectUnavailable('invalid_intent');
  });

  it('deletion-origin-v1 matching: targetType/recordIds isolation, alias, scope createdAt fail-closed, same-ms fresh explicit, B1 proof, typed hash', () => {
    const dir = tempDir();
    const hashCode = 'a'.repeat(64);
    writeLedger(dir, [
      {
        event: 'committed', operationId: 'op_detail', tombstoneId: 'del_detail',
        targetType: 'detail', detailId: 'det_1', scope: 'detail', domain: 'agent:opencode',
        recordIds: ['rec_1'], clientItemId: 'ci_detail_1', contentHash: `sha256:${hashCode}`,
        hashKind: 'detail_text', sourceChunkIds: ['c_detail_1'], requestIds: ['req_detail_1'],
        batchIds: ['b_detail_1'], deletedAt: 100, reason: 'detail_deleted',
      },
      {
        event: 'committed', operationId: 'op_record', tombstoneId: 'del_record',
        targetType: 'record', recordId: 'rec_1', recordIds: ['rec_2'], scope: 'record', domain: 'agent:opencode',
        clientItemId: 'ci_record_1', contentHash: `sha256:${hashCode}`,
        hashKind: 'record_semantic', sourceChunkIds: ['c_record_1'], requestIds: ['req_record_1'],
        batchIds: ['b_record_1'], deletedAt: 100, reason: 'record_deleted',
      },
      {
        event: 'committed', operationId: 'op_thread', tombstoneId: 'del_thread', targetType: 'record',
        recordId: 'rec_thread', scope: 'thread', domain: 'agent:opencode', threadId: 'th_1',
        batchIds: ['b_thread_old'], deletedAt: 1_000, reason: 'thread_delete',
      },
      {
        event: 'committed', operationId: 'op_domain', tombstoneId: 'del_domain', targetType: 'record',
        recordId: 'rec_domain', scope: 'domain', domain: 'agent:opencode',
        deletedAt: 1_000, reason: 'domain_delete',
      },
      {
        event: 'delete_intent', operationId: 'op_pending', tombstoneId: 'del_pending',
        scope: 'record', targetType: 'record', recordId: 'rec_pending', domain: 'agent:opencode',
        targets: [{ targetType: 'record', targetId: 'rec_pending', tombstoneId: 'del_pending' }],
        requestedAt: 2_000, reason: 'record_deleted',
      },
    ], );
    const loaded = new LocalDeletionMirror(dir).load();
    expect(loaded.available).toBe(true);
    expect(loaded.entries.find((entry) => entry.detailId === 'det_1')).toMatchObject({
      targetType: 'detail', detailId: 'det_1', recordId: null, recordIds: ['rec_1'],
      clientItemId: 'ci_detail_1', hashKind: 'detail_text',
    });
    expect(loaded.entries.find((entry) => entry.recordId === 'rec_pending')).toMatchObject({
      state: 'pending_intent', deletedAt: 2_000, scope: 'record', recordId: 'rec_pending',
    });
    // Detail/record isolation: detail tombstone recordIds never match record origins,
    // and legacy detailId-as-clientItemId never matches the graph detailId.
    expect(deletionEntryMatches(loaded.entries[0]!, { recordId: 'rec_1' })).toBe(false);
    expect(deletionEntryMatches(loaded.entries[0]!, { detailId: 'ci_detail_1' })).toBe(false);
    expect(deletionEntryMatches(loaded.entries[0]!, { detailId: 'det_1' })).toBe(true);
    expect(deletionEntryMatches(loaded.entries[0]!, { clientItemId: 'ci_detail_1' })).toBe(true);
    // Record tombstone recordIds alias matches.
    expect(deletionEntryMatches(loaded.entries[1]!, { recordId: 'rec_2' })).toBe(true);
    // Single/plural aliases.
    expect(deletionEntryMatches(loaded.entries[0]!, { sourceChunkId: 'c_detail_1' })).toBe(true);
    expect(deletionEntryMatches(loaded.entries[0]!, { batchId: 'b_detail_1' })).toBe(true);
    expect(deletionEntryMatches(loaded.entries[0]!, { requestId: 'req_detail_1' })).toBe(true);
    // Typed hash never independently matches and never vetoes primary.
    expect(deletionEntryMatches(loaded.entries[1]!, { contentHash: `sha256:${hashCode}`, hashKind: 'record_semantic' })).toBe(false);
    expect(deletionEntryMatches(loaded.entries[1]!, { clientItemId: 'ci_record_1', contentHash: `sha256:${'b'.repeat(64)}`, hashKind: 'record_semantic' })).toBe(true);
    expect(typedHashRelation(loaded.entries[1]!, { contentHash: 'sha256:' + hashCode, hashKind: 'record_semantic' })).toBe('equal');
    expect(typedHashRelation(loaded.entries[1]!, { contentHash: 'sha256:' + 'b'.repeat(64), hashKind: 'record_semantic' })).toBe('mismatch');
    expect(typedHashRelation(loaded.entries[1]!, { contentHash: hashCode, hashKind: 'chunk_text' })).toBe('incomparable');
    // Domain strict equality (other domain not matched) and missing createdAt fail-closed.
    expect(deletionEntryMatches(loaded.entries[3]!, { domain: 'agent:other', createdAt: 5_000 })).toBe(false);
    expect(deletionEntryMatches(loaded.entries[3]!, { domain: 'agent:opencode' })).toBe(true);
    expect(deletionEntryMatches(loaded.entries[3]!, { domain: 'agent:opencode', createdAt: 999 })).toBe(true);
    expect(deletionEntryMatches(loaded.entries[3]!, { domain: 'agent:opencode', createdAt: 1_000 })).toBe(true);
    // Fresh explicit same-ms passes when new client+request and no old origin overlap.
    expect(deletionEntryMatches(loaded.entries[3]!, {
      domain: 'agent:opencode', createdAt: 1_000, clientItemId: 'ci_new', requestIds: ['req_new'],
    })).toBe(false);
    // Thread requires exact threadId equality; other thread is unrelated.
    expect(deletionEntryMatches(loaded.entries[2]!, { domain: 'agent:opencode', threadId: 'th_other', createdAt: 1 })).toBe(false);
    expect(deletionEntryMatches(loaded.entries[2]!, { domain: 'agent:opencode', threadId: 'th_1' })).toBe(true);
    expect(deletionEntryMatches(loaded.entries[2]!, { domain: 'agent:opencode', threadId: 'th_1', createdAt: 1_001, batchId: 'b_thread_old' })).toBe(true);
    expect(deletionEntryMatches(loaded.entries[2]!, {
      domain: 'agent:opencode', threadId: 'th_1', createdAt: 1_001, batchId: 'b_thread_new', requestIds: ['req_new'], sourceChunkIds: ['c_new'],
      b1: true, explicit: false,
    })).toBe(false);
    expect(deletionEntryMatches(loaded.entries[2]!, {
      domain: 'agent:opencode', threadId: 'th_1', createdAt: 1_000, batchId: 'b_thread_new', requestIds: ['req_new'], sourceChunkIds: ['c_new'],
      b1: true, explicit: false,
    })).toBe(true);
    expect(deletionEntryMatches(loaded.entries[2]!, {
      domain: 'agent:opencode', threadId: 'th_1', createdAt: 1_001, batchId: 'b_thread_new', requestIds: ['req_new'],
      b1: true, explicit: false,
    })).toBe(true);
    // Indexed lookup equals linear lookup across origins.
    const index = buildDeletionIndex(loaded.entries);
    const origins = [
      { recordId: 'rec_1' }, { recordId: 'rec_2' }, { detailId: 'det_1' },
      { clientItemId: 'ci_detail_1' }, { sourceChunkId: 'c_detail_1' },
      { domain: 'agent:opencode', threadId: 'th_1', createdAt: 1_001, batchId: 'b_new', requestIds: ['q_new'], sourceChunkIds: ['c_new'], b1: true },
      { domain: 'agent:opencode', threadId: 'th_other', createdAt: 1_001 },
      { recordId: 'rec_pending' },
    ];
    for (const origin of origins) {
      const linear = findDeletionMatch(loaded.entries, origin);
      const indexed = findDeletionMatchIndexed(index, origin);
      expect(indexed).toBe(linear);
    }
  });

  it('caches by stat snapshot and invalidates when the ledger changes', () => {
    const dir = tempDir();
    writeLedger(dir, [{
      event: 'committed', operationId: 'op_cache_1', tombstoneId: 'del_cache_1',
      targetType: 'record', recordId: 'rec_cache_1', scope: 'record', domain: 'agent:opencode',
      deletedAt: 100, reason: 'record_deleted',
    }]);
    const mirror = new LocalDeletionMirror(dir);
    const first = mirror.load();
    expect(first.entries).toHaveLength(1);
    expect(mirror.load()).toBe(first);
    writeLedger(dir, [
      {
        event: 'committed', operationId: 'op_cache_1', tombstoneId: 'del_cache_1',
        targetType: 'record', recordId: 'rec_cache_1', scope: 'record', domain: 'agent:opencode',
        deletedAt: 100, reason: 'record_deleted',
      },
      {
        event: 'committed', operationId: 'op_cache_2', tombstoneId: 'del_cache_2',
        targetType: 'record', recordId: 'rec_cache_2', scope: 'record', domain: 'agent:opencode',
        deletedAt: 200, reason: 'record_deleted',
      },
    ]);
    const second = mirror.load();
    expect(second.entries).toHaveLength(2);
    expect(second).not.toBe(first);
  });


  it('P2-A rejects non-canonical lines (key order/checksum move/space/escape/duplicate/float) and accepts real DeletionLedger output', async () => {
    const dir = tempDir();
    const path = join(dir, 'deletion-ledger.jsonl');
    const meta = { recordType: 'meta', ledgerVersion: 1, schema: 1, createdAt: 100, seq: 0, prevHash: GENESIS };
    const metaChecksum = sha256(canonicalJsonV1(meta));
    const metaLine = canonicalJsonV1({ ...meta, checksum: metaChecksum });
    const baseRecord = {
      recordType: 'deletion', ledgerVersion: 1, event: 'committed', operationId: 'op_p2a',
      tombstoneId: 'del_p2a', targetType: 'record', recordId: 'rec_p2a', scope: 'record',
      domain: 'agent:opencode', deletedAt: 100, reason: 'record_deleted', seq: 1, prevHash: metaChecksum,
    };
    const canonicalRecord = canonicalJsonV1(baseRecord);
    const checksum = sha256(canonicalRecord);
    const validRecordLine = canonicalJsonV1({ ...baseRecord, checksum });
    const writeRaw = (recordLine: string) => writeFileSync(path, `${metaLine}\n${recordLine}\n`);
    const expectReason = (reason: string) => {
      const loaded = new LocalDeletionMirror(dir).load();
      expect(loaded.available).toBe(false);
      expect(loaded.entries).toEqual([]);
      expect(loaded.reason).toBe(reason);
    };
    writeRaw(validRecordLine);
    expect(new LocalDeletionMirror(dir).load().available).toBe(true);

    // Reordered keys, checksum recomputed over raw non-canonical rest (old simpleRaw bypass).
    const reorderedRest = `{"ledgerVersion":1,"recordType":"deletion","event":"committed","operationId":"op_p2a","tombstoneId":"del_p2a","targetType":"record","recordId":"rec_p2a","scope":"record","domain":"agent:opencode","deletedAt":100,"reason":"record_deleted","seq":1,"prevHash":"${metaChecksum}"}`;
    const rawChecksum = sha256(reorderedRest);
    writeRaw(`{${reorderedRest.slice(1, -1)},"checksum":"${rawChecksum}"}`);
    expectReason('deletion_ledger_non_canonical');

    // checksum moved into the middle.
    const parsed = JSON.parse(validRecordLine) as Record<string, unknown>;
    const { checksum: c, ...without } = parsed;
    const moved = JSON.stringify({ recordType: without.recordType, checksum: c, ...without });
    writeRaw(moved);
    expectReason('deletion_ledger_non_canonical');

    // Whitespace around separators.
    writeRaw(validRecordLine.replace('"seq":1', '"seq": 1'));
    expectReason('deletion_ledger_non_canonical');

    // Non-canonical unicode escape preserving the decoded value.
    writeRaw(validRecordLine.replace('"agent:opencode"', '"agent:\\u006fpencode"'));
    expectReason('deletion_ledger_non_canonical');

    // Duplicate key.
    writeRaw(validRecordLine.replace('"event":"committed"', '"event":"committed","event":"committed"'));
    expectReason('deletion_ledger_non_canonical');

    // Float literal preserving decoded integer value.
    writeRaw(validRecordLine.replace('"deletedAt":100', '"deletedAt":100.0'));
    expectReason('deletion_ledger_non_canonical');

    // Canonical line with wrong checksum still reports checksum_mismatch.
    writeRaw(validRecordLine.replace(checksum, 'f'.repeat(64)));
    expectReason('deletion_ledger_checksum_mismatch');

    // Real DeletionLedger positive fixture.
    const liveDir = tempDir();
    const ledgerModulePath = '../../../mcp/src/deletion-ledger.mjs';
    const { DeletionLedger } = await import(ledgerModulePath);
    const ledger = new DeletionLedger({ dataDir: liveDir, now: () => 1_000 });
    await ledger.init();
    await ledger.appendCommitted({
      operationId: 'op_live_mirror',
      tombstones: [{
        targetType: 'record', recordId: 'rec_live', tombstoneId: 'del_live', scope: 'record',
        domain: 'agent:opencode', deletedAt: 900, reason: 'record_deleted',
      }],
    });
    const liveMirror = new LocalDeletionMirror(liveDir).load();
    expect(liveMirror.available).toBe(true);
    expect(liveMirror.entries.some((entry) => entry.recordId === 'rec_live')).toBe(true);
  });

  it('pending mixed record+detail targets have MJS matchesDeletion vs mirror indexed parity', async () => {
    const dir = tempDir();
    const ledgerModulePath = '../../../mcp/src/deletion-ledger.mjs';
    const { DeletionLedger } = await import(ledgerModulePath);
    const ledger = new DeletionLedger({ dataDir: dir, now: () => 2_000 });
    await ledger.init();
    await ledger.appendIntent({
      operationId: 'op_mixed_pending',
      scope: 'record',
      domain: 'agent:opencode',
      requestedAt: 1_500,
      recordIds: ['rec_mix'],
      detailIds: ['det_mix'],
      targets: [
        { targetType: 'record', targetId: 'rec_mix', tombstoneId: 'del_rec_mix' },
        { targetType: 'detail', targetId: 'det_mix', tombstoneId: 'del_det_mix' },
      ],
    });
    await ledger.appendCommitted({
      operationId: 'op_mixed_pending',
      tombstones: [{
        targetType: 'record', targetId: 'rec_mix', tombstoneId: 'del_rec_mix', scope: 'record',
        domain: 'agent:opencode', deletedAt: 1_500, reason: 'record_deleted',
      }],
    });
    const mirror = new LocalDeletionMirror(dir);
    const loaded = mirror.load();
    expect(loaded.available).toBe(true);
    const index = buildDeletionIndex(loaded.entries);
    const origins = [
      { recordId: 'rec_mix' },
      { detailId: 'det_mix' },
      { recordId: 'rec_other' },
      { detailId: 'det_other' },
      { clientItemId: 'ci_missing' },
      { domain: 'agent:opencode', threadId: 'th_mix', createdAt: 9_000 },
    ];
    for (const origin of origins) {
      const mjs = ledger.matchesDeletion(origin);
      const indexed = findDeletionMatchIndexed(index, origin);
      const linear = findDeletionMatch(loaded.entries, origin);
      expect(Boolean(indexed)).toBe(mjs.blocked);
      expect(indexed).toBe(linear);
    }
    const pending = loaded.entries.filter((entry) => entry.state === 'pending_intent');
    expect(pending.some((entry) => entry.targetType === 'detail' && entry.detailId === 'det_mix' && entry.recordId === null)).toBe(true);
  });

});
