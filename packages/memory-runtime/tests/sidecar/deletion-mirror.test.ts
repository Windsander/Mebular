// Sidecar local DeletionLedger mirror: canonical chain validation,
// commit/intent records, primary-origin matching, contentHash-only non-match
// and corrupt/tampered fail-closed semantics.

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from '@jest/globals';
import { LocalDeletionMirror, findDeletionMatch } from '../../src/sidecar/deletion-mirror.js';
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
    // contentHash alone is never a primary match; different contentHash exempts a primary match.
    expect(findDeletionMatch(loaded.entries, { contentHash: 'a'.repeat(64) })).toBeNull();
    expect(findDeletionMatch(loaded.entries, { clientItemId: 'ci_1', contentHash: 'b'.repeat(64) })).toBeNull();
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
});
