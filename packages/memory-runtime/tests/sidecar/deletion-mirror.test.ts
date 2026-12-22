// Sidecar local DeletionLedger mirror: commit/intent records, primary-origin
// matching, contentHash-only non-match and corrupt fail-closed semantics.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from '@jest/globals';
import { LocalDeletionMirror, findDeletionMatch } from '../../src/sidecar/deletion-mirror.js';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'deletion-mirror-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('LocalDeletionMirror', () => {
  it('loads committed and pending intent origins and requires a primary key match', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'deletion-ledger.jsonl'), [
      JSON.stringify({ recordType: 'deletion', ledgerVersion: 1, event: 'committed', recordId: 'rec_1', scope: 'record', domain: 'agent:opencode', clientItemId: 'ci_1', contentHash: 'a'.repeat(64), batchIds: ['b_1'], requestIds: ['req_1'], sourceChunkIds: ['c_1'], deletedAt: 100 }),
      JSON.stringify({ recordType: 'deletion', ledgerVersion: 1, event: 'delete_intent', operationId: 'op_1', scope: 'detail', domain: 'agent:opencode', targets: [{ targetType: 'detail', targetId: 'det_1' }], detailId: 'det_1', clientItemId: 'ci_pending', requestedAt: 200 }),
    ].join('\n') + '\n');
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

  it('fails closed for corrupt/unreadable files and treats missing files as empty', () => {
    const dir = tempDir();
    const missing = new LocalDeletionMirror(dir).load();
    expect(missing).toEqual({ available: true, reason: null, entries: [] });
    writeFileSync(join(dir, 'deletion-ledger.jsonl'), '{"recordType":"deletion"}\nnot-json\n');
    const corrupt = new LocalDeletionMirror(dir).load();
    expect(corrupt.available).toBe(false);
    expect(corrupt.entries).toEqual([]);
  });
});
