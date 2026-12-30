// W2 S2 deletion performance: stat cache/O(1) refresh, no full-file reload per evaluate,
// narrow/batch bucket invariants, incremental fold count and bounded 64MB-style workload.
import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as core from '../../src/sidecar/outbox/types.js';
import { createSidecarDeletionMirror } from '../../src/sidecar/ingest.js';

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function encodeRow(payload, seq, prevHash) {
  const body = { ...payload, seq, prevHash };
  for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
  const checksum = core.sha256Hex(core.canonicalJsonStrict(body));
  return { line: `${core.canonicalJsonStrict({ ...body, checksum })}\n`, row: { ...body, checksum } };
}

function buildLedger(events) {
  const meta = encodeRow({
    event: 'meta', recordType: 'deletion', ledgerVersion: 1, schema: 2, createdAt: 1,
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

function narrowCommitted({ operationId, clientItemId, batchIds, requestIds, deletedAt = 5000 }) {
  const targets = [{
    targetType: 'record',
    targetId: clientItemId,
    origin: {
      domain: 'user',
      clientItemId,
      ...(batchIds ? { batchIds } : {}),
      ...(requestIds ? { requestIds } : {}),
    },
  }];
  return {
    event: 'committed',
    operationId,
    tombstoneId: core.tombstoneIdForTarget(operationId, 'record', clientItemId),
    scope: 'record',
    domain: 'user',
    clientItemId,
    ...(batchIds ? { batchIds } : {}),
    ...(requestIds ? { requestIds } : {}),
    reason: 'user_requested',
    origin: { source: 'local' },
    targets,
    deletedAt,
  };
}

describe('S2 deletion performance invariants', () => {
  it('hot query batch bucket size 5, narrow batchIds never match batch bucket, 20k misses stay O(bucket)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'w2-deletion-perf-'));
    dirs.push(dir);
    mkdirSync(dir, { recursive: true });
    const events = [];
    for (let i = 0; i < 5; i += 1) {
      events.push(narrowCommitted({
        operationId: `op_hot_${i}`,
        clientItemId: `ci_hot_${i}`,
        batchIds: ['b_hot'],
        requestIds: [`r_hot_${i}`],
      }));
    }
    // 2,000 条独立窄行：miss 桶必须为空
    for (let i = 0; i < 2000; i += 1) {
      events.push(narrowCommitted({
        operationId: `op_bulk_${i}`,
        clientItemId: `ci_bulk_${i}`,
      }));
    }
    writeFileSync(join(dir, 'deletion-ledger.jsonl'), buildLedger(events), { mode: 0o600 });
    const mirror = createSidecarDeletionMirror({ dataDir: dir });
    expect(mirror.available).toBe(true);
    expect(mirror.index.byQueryBatchId.get('b_hot')).toHaveLength(5);
    // 窄行 batchIds 只进 query 桶，绝不进 evaluate batch 桶
    expect(mirror.index.byBatchId.has('b_hot')).toBe(false);

    // 给 byQueryBatchId 放 Proxy：evaluateDeletion 不得读取它
    let queryBatchReads = 0;
    const originalQueryBucket = mirror.index.byQueryBatchId;
    const originalGet = originalQueryBucket.get.bind(originalQueryBucket);
    const originalHas = originalQueryBucket.has.bind(originalQueryBucket);
    const proxyMap = new Proxy(originalQueryBucket, {
      get(target, prop, receiver) {
        if (prop === 'get' || prop === 'has') {
          queryBatchReads += 1;
          return prop === 'get' ? originalGet : originalHas;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    // 通过纯核心 index（与 mirror 相同 views）验证 evaluateDeletion 不碰 query 桶
    const views = mirror.views;
    const index = core.indexViews(views);
    index.byQueryBatchId = proxyMap;
    const batchEval = core.evaluateDeletion(index, {
      domain: 'user',
      batchIds: ['b_hot'],
      requestIds: ['r_other'],
      sourceChunkIds: ['s_other'],
      explicit: false,
      createdAt: 6000,
    }, { ledgerState: 'healthy', incompleteNs: {} });
    expect(batchEval.action).toBe('allow');
    expect(queryBatchReads).toBe(0);

    const refreshesBefore = mirror.stats().refreshCount;
    const heapBefore = process.memoryUsage().heapUsed;
    const started = performance.now();
    for (let i = 0; i < 20_000; i += 1) {
      const result = mirror.evaluateDeletion({
        domain: 'user',
        clientItemId: `miss_${i}`,
        requestIds: [`req_${i}`],
        sourceChunkIds: [`s_${i}`],
        explicit: false,
        createdAt: 6000,
      });
      expect(result.action).toBe('allow');
    }
    const elapsedMs = performance.now() - started;
    const heapDelta = process.memoryUsage().heapUsed - heapBefore;
    const stats = mirror.stats();
    // 稳定但非断言绝对性能的宽松上界
    expect(elapsedMs).toBeLessThan(4000);
    expect(heapDelta).toBeLessThan(48 * 1024 * 1024);
    expect(stats.refreshCount).toBe(refreshesBefore);

    // 增量 fold：20,000 次 fold 精确累计，不清空既有索引
    const foldIndex = core.createDeletionIndex();
    for (let i = 0; i < 20_000; i += 1) {
      core.foldViewIntoIndex(foldIndex, core.normalizeEntryView(narrowCommitted({
        operationId: `fold_${i}`, clientItemId: `fold_ci_${i}`,
      })));
    }
    expect(foldIndex.all).toHaveLength(20_000);
    expect(foldIndex.byClientItemId.get('fold_ci_19999')).toHaveLength(1);

    // 确定性整数/布尔摘要（不钉浮点堆峰/耗时原文 sha）
    const summary = {
      hotQueryBucketSize: mirror.index.byQueryBatchId.get('b_hot').length,
      batchProbeQueryReads: queryBatchReads,
      folds: foldIndex.all.length,
      refreshes: stats.refreshCount - refreshesBefore,
      missAllows: 20_000,
    };
    const summarySha1 = core.sha256Hex(core.canonicalJsonStrict(summary));
    const summarySha2 = core.sha256Hex(core.canonicalJsonStrict({ ...summary }));
    expect(summarySha1).toBe(summarySha2);
    expect(summary).toEqual({
      hotQueryBucketSize: 5,
      batchProbeQueryReads: 0,
      folds: 20_000,
      refreshes: 0,
      missAllows: 20_000,
    });
  });

  it('stat cache key changes only with ino/size/mtime/ctime and query list does not full-rebuild rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'w2-deletion-perf-stat-'));
    dirs.push(dir);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'deletion-ledger.jsonl');
    writeFileSync(file, buildLedger([narrowCommitted({ operationId: 'op_1', clientItemId: 'ci_1' })]), { mode: 0o600 });
    const mirror = createSidecarDeletionMirror({ dataDir: dir });
    const key1 = mirror.stats().statKey;
    expect(key1).toMatch(/^(\d+):\d+:\d+:\d+$/);
    const refreshes = mirror.stats().refreshCount;
    for (let i = 0; i < 100; i += 1) {
      mirror.query({ domain: 'user', limit: 10 });
      mirror.query({ items: [{ domain: 'user', clientItemId: 'ci_1' }] });
    }
    expect(mirror.stats().refreshCount).toBe(refreshes);
    writeFileSync(file, buildLedger([
      narrowCommitted({ operationId: 'op_1', clientItemId: 'ci_1' }),
      narrowCommitted({ operationId: 'op_2', clientItemId: 'ci_2' }),
    ]), { mode: 0o600 });
    expect(mirror.refreshIfFileChanged()).toBe(true);
    expect(mirror.stats().statKey).not.toBe(key1);
    expect(mirror.views).toHaveLength(2);
  });
});
