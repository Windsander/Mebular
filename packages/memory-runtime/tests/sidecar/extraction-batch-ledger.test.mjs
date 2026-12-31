// W2 S2 extraction deletion batch ledger: 0600 JSONL checksum chain, terminal transitions,
// migrateV1, pending views, stat refresh and corruption fail-closed.
import { describe, it, expect, afterEach } from '@jest/globals';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as core from '../../src/sidecar/outbox/types.js';
import {
  ExtractionDeletionBatchLedger,
  openExtractionDeletionBatchLedger,
} from '../../src/sidecar/ingest.js';

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'w2-extraction-batch-ledger-'));
  dirs.push(dir);
  return dir;
}

describe('ExtractionDeletionBatchLedger', () => {
  it('persists chained 0600 JSONL, tracks pending views and terminal batches', () => {
    const dir = tempDir();
    const file = join(dir, 'extraction-batch-ledger.jsonl');
    const ledger = openExtractionDeletionBatchLedger({ dataDir: dir, now: () => 5000 });
    expect(ledger).toBeInstanceOf(ExtractionDeletionBatchLedger);
    expect(ledger.available).toBe(true);
    expect(ledger.missing).toBe(true);
    expect(ledger.pendingViews()).toEqual([]);

    const first = ledger.upsertBatch({
      batchId: 'ext_1',
      extractionId: 'ext_1',
      status: 'pending',
      createdAt: 1000,
      updatedAt: 1000,
      requestIds: ['req_b', 'req_a', 'req_a'],
      stagingChunkIds: ['rc_2', 'rc_1'],
    });
    expect(first).toMatchObject({ batchId: 'ext_1', status: 'pending', requestIds: ['req_a', 'req_b'] });
    expect(existsSync(file)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    const text = readFileSync(file, 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    const lines = text.trimEnd().split('\n').map((line) => JSON.parse(line));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      event: 'meta', recordType: 'extraction_batch', ledgerVersion: 1, schema: 2, seq: 0,
      prevHash: '0'.repeat(64),
    });
    expect(lines[1]).toMatchObject({
      event: 'batch_upsert', recordType: 'extraction_batch', ledgerVersion: 1, batchId: 'ext_1',
      status: 'pending', seq: 1, prevHash: lines[0].checksum,
    });
    for (const row of lines) {
      const withoutChecksum = { ...row };
      delete withoutChecksum.checksum;
      expect(row.checksum).toBe(core.sha256Hex(core.canonicalJsonStrict(withoutChecksum)));
    }
    expect(ledger.pendingViews()).toEqual([{
      batchId: 'ext_1',
      extractionId: 'ext_1',
      status: 'pending',
      createdAt: 1000,
      updatedAt: 1000,
      requestIds: ['req_a', 'req_b'],
      stagingChunkIds: ['rc_1', 'rc_2'],
    }]);
    expect(ledger.nonTerminalCount()).toBe(1);

    // 第二次 upsert 保持链式 seq/prevHash
    ledger.upsertBatch({
      batchId: 'ext_2',
      status: 'pending',
      createdAt: 1200,
      updatedAt: 1200,
    });
    const settled = ledger.settleBatch('ext_1', 'completed', 'settled', {
      extractionId: 'ext_1',
      stagingChunkIds: ['rc_1'],
      createdAt: 1000,
    });
    expect(settled).toMatchObject({ status: 'completed', reason: 'settled' });
    expect(ledger.pendingViews().map((entry) => entry.batchId)).toEqual(['ext_2']);
    expect(ledger.latest('ext_1')).toMatchObject({ status: 'completed', reason: 'settled' });

    // 终态不得回退 pending / 改其它终态
    expect(() => ledger.upsertBatch({
      batchId: 'ext_1', status: 'pending', createdAt: 1000, updatedAt: 1300,
    })).toThrow(/terminal extraction batch cannot regress/);
    expect(() => ledger.upsertBatch({
      batchId: 'ext_1', status: 'failed', createdAt: 1000, updatedAt: 1300,
    })).toThrow(/terminal extraction batch status conflict/);
    expect(() => ledger.upsertBatch({
      batchId: '', status: 'pending', createdAt: 1, updatedAt: 1,
    })).toThrow(/batchId invalid/);

    // 新实例从磁盘重载一致
    const reopened = openExtractionDeletionBatchLedger({ dataDir: dir });
    expect(reopened.stats()).toMatchObject({
      available: true, missing: false, batches: 2, pending: 1, rows: 4,
    });
    expect(reopened.pendingViews().map((entry) => entry.batchId)).toEqual(['ext_2']);
    expect(reopened.latest('ext_1')).toMatchObject({ status: 'completed', reason: 'settled' });
  });

  it('migrates legacy v1 rows / schema 1 chain to schema 2 atomically and idempotently', () => {
    const dir = tempDir();
    const file = join(dir, 'extraction-batch-ledger.jsonl');
    const legacyRows = [
      { recordType: 'extraction_batch', ledgerVersion: 1, batchId: 'ext_a', status: 'pending', createdAt: 100, updatedAt: 100 },
      { recordType: 'extraction_batch', ledgerVersion: 1, batchId: 'ext_b', status: 'completed', createdAt: 110, updatedAt: 120, reason: 'ok' },
      { recordType: 'extraction_batch', ledgerVersion: 1, batchId: 'ext_a', status: 'pending', createdAt: 100, updatedAt: 130 },
    ];
    writeFileSync(file, `${legacyRows.map((row) => JSON.stringify(row)).join('\n')}\n`, { mode: 0o600 });
    const ledger = openExtractionDeletionBatchLedger({ dataDir: dir, now: () => 900 });
    expect(ledger.available).toBe(true);
    expect(ledger.legacyV1).toBe(true);
    expect(ledger.schema).toBe(1);
    expect(ledger.pendingViews().map((entry) => entry.batchId)).toEqual(['ext_a']);
    expect(ledger.latest('ext_b')).toMatchObject({ status: 'completed', reason: 'ok' });

    const migrated = ledger.migrateV1();
    expect(migrated).toEqual({ migrated: true, schema: 2, batches: 2 });
    expect(ledger.legacyV1).toBe(false);
    expect(ledger.schema).toBe(2);
    expect(ledger.pendingViews().map((entry) => entry.batchId)).toEqual(['ext_a']);
    expect(ledger.migrateV1()).toEqual({ migrated: false, schema: 2, batches: 2 });
    const migratedText = readFileSync(file, 'utf8');
    expect(migratedText.endsWith('\n')).toBe(true);
    const parsed = migratedText.trimEnd().split('\n').map((line) => JSON.parse(line));
    expect(parsed[0]).toMatchObject({ event: 'meta', schema: 2 });
    expect(parsed.slice(1).every((row) => typeof row.checksum === 'string' && row.checksum.length === 64)).toBe(true);

    // schema:1 链式账本也升级到 2
    const dir2 = tempDir();
    const file2 = join(dir2, 'extraction-batch-ledger.jsonl');
    const meta = { event: 'meta', recordType: 'extraction_batch', ledgerVersion: 1, schema: 1, seq: 0, prevHash: '0'.repeat(64) };
    const metaChecksum = core.sha256Hex(core.canonicalJsonStrict(meta));
    const metaRow = { ...meta, checksum: metaChecksum };
    const data = {
      recordType: 'extraction_batch', ledgerVersion: 1, event: 'batch_upsert', batchId: 'ext_c',
      status: 'pending', createdAt: 50, updatedAt: 50, seq: 1, prevHash: metaChecksum,
    };
    const dataChecksum = core.sha256Hex(core.canonicalJsonStrict(data));
    const dataRow = { ...data, checksum: dataChecksum };
    writeFileSync(file2, `${core.canonicalJsonStrict(metaRow)}\n${core.canonicalJsonStrict(dataRow)}\n`, { mode: 0o600 });
    const ledger2 = openExtractionDeletionBatchLedger({ dataDir: dir2, now: () => 1000 });
    expect(ledger2.available).toBe(true);
    expect(ledger2.schema).toBe(1);
    expect(ledger2.migrateV1()).toMatchObject({ migrated: true, schema: 2 });
    expect(ledger2.pendingViews().map((entry) => entry.batchId)).toEqual(['ext_c']);
  });

  it('fails closed on checksum/chain/non-newline corruption; stat refresh recovers', () => {
    const dir = tempDir();
    const file = join(dir, 'extraction-batch-ledger.jsonl');
    const ledger = openExtractionDeletionBatchLedger({ dataDir: dir });
    ledger.upsertBatch({ batchId: 'ext_1', status: 'pending', createdAt: 100, updatedAt: 100 });
    const valid = readFileSync(file, 'utf8');

    // 非 \n 尾 unavailable
    writeFileSync(file, `${valid}{"partial":`);
    expect(ledger.available).toBe(false);
    expect(ledger.reason).toBe('non_newline_tail');
    expect(() => ledger.pendingViews()).toThrow(/unavailable/);
    expect(() => ledger.upsertBatch({ batchId: 'ext_x', status: 'pending', createdAt: 1, updatedAt: 1 }))
      .toThrow(/unavailable/);

    // checksum 篡改 unavailable（同 size 写入需保证 stat 变化：先切除后写不同内容/稍后改 mtime）
    const tampered = valid.replace('"ext_1"', '"ext_2"');
    writeFileSync(file, tampered);
    const future = new Date(Date.now() + 5000);
    utimesSync(file, future, future);
    expect(ledger.available).toBe(false);
    expect(ledger.reason).toMatch(/checksum|canonical|validation/);

    // 恢复原文件（stat 变化）后自动恢复
    writeFileSync(file, valid);
    expect(ledger.available).toBe(true);
    expect(ledger.pendingViews().map((entry) => entry.batchId)).toEqual(['ext_1']);

    // 非法 legacy 行也不可静默修复
    const dir2 = tempDir();
    const file2 = join(dir2, 'extraction-batch-ledger.jsonl');
    writeFileSync(file2, `${JSON.stringify({ recordType: 'extraction_batch', ledgerVersion: 1, batchId: 'x', status: 'weird', createdAt: 1, updatedAt: 1 })}\n`);
    const bad = openExtractionDeletionBatchLedger({ dataDir: dir2 });
    expect(bad.available).toBe(false);
    expect(bad.missing).toBe(false);
  });

  it('rejects content/credential keys and tracks file mode across appends', () => {
    const dir = tempDir();
    const file = join(dir, 'extraction-batch-ledger.jsonl');
    const ledger = openExtractionDeletionBatchLedger({ dataDir: dir });
    expect(() => ledger.upsertBatch({
      batchId: 'ext_bad',
      status: 'pending',
      createdAt: 10,
      updatedAt: 10,
      content: 'secret text',
    })).toThrow(/invalid batch ledger entry/);
    expect(existsSync(file)).toBe(false);
    ledger.upsertBatch({ batchId: 'ext_ok', status: 'pending', createdAt: 10, updatedAt: 10 });
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      chmodSync(file, 0o644);
    }
    ledger.settleBatch('ext_ok', 'failed', 'deleted_target_skipped');
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    expect(ledger.latest('ext_ok')).toMatchObject({ status: 'failed', reason: 'deleted_target_skipped' });
  });
});
