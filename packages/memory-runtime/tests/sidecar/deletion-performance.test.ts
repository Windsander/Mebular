// deletion-origin-v1 performance contracts measured in a plain Node process
// (Jest's VM/ts-jest transform inflates hot loop timings; production runs JS).
// Thresholds are unconditional CPU budgets plus deterministic Proxy access
// bounds and a --expose-gc heap delta bound (never skipped under host load).

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from '@jest/globals';

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('deletion-origin-v1 performance', () => {
  it('mirror/ledger indexed hot paths use bounded incremental accesses, CPU and heap', () => {
    const dir = tempDir('deletion-perf-');
    const mirrorDir = join(dir, 'mirror-src');
    mkdirSync(mirrorDir, { recursive: true });
    for (const file of ['deletion-mirror.ts', 'hmac-canonical.ts']) {
      copyFileSync(join(process.cwd(), 'packages/memory-runtime/src/sidecar', file), join(mirrorDir, file));
    }
    const mirrorSource = readFileSync(join(mirrorDir, 'deletion-mirror.ts'), 'utf8')
      .replace("from './hmac-canonical.js'", "from './hmac-canonical.ts'");
    writeFileSync(join(mirrorDir, 'deletion-mirror.ts'), mirrorSource);
    const script = join(dir, 'bench.mjs');
    writeFileSync(script, `
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const mirrorModule = await import(pathToFileURL(${JSON.stringify(join(mirrorDir, 'deletion-mirror.ts'))}));
const canonicalModule = await import(pathToFileURL(${JSON.stringify(join(mirrorDir, 'hmac-canonical.ts'))}));
const ledgerModule = await import(pathToFileURL(${JSON.stringify(join(process.cwd(), 'packages/mcp/src/deletion-ledger.mjs'))}));
const receiptModule = await import(pathToFileURL(${JSON.stringify(join(process.cwd(), 'packages/mcp/src/capability-receipt-ledger.mjs'))}));
const jsonlModule = await import(pathToFileURL(${JSON.stringify(join(process.cwd(), 'packages/mcp/src/ledger-jsonl.mjs'))}));
const { LocalDeletionMirror, buildDeletionIndex, findDeletionMatchIndexed } = mirrorModule;
const { canonicalJsonV1 } = canonicalModule;
const { DeletionLedger } = ledgerModule;
const { CapabilityReceiptLedger } = receiptModule;
const { canonicalJsonStrict } = jsonlModule;
const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const cpuMs = () => { const usage = process.cpuUsage(); return (usage.user + usage.system) / 1000; };
function writeMirror(dir, count) {
  let previous = '0'.repeat(64);
  const lines = [];
  const meta = { recordType: 'meta', ledgerVersion: 1, schema: 1, createdAt: 100, seq: 0, prevHash: previous };
  const mc = sha(canonicalJsonV1(meta));
  lines.push(canonicalJsonV1({ ...meta, checksum: mc }));
  previous = mc;
  for (let i = 1; i <= count; i += 1) {
    const record = {
      recordType: 'deletion', ledgerVersion: 1, event: 'committed',
      tombstoneId: 'd' + i, operationId: 'o' + i, scope: 'record', targetType: 'record',
      recordId: 'r' + i, domain: 'agent:opencode',
      deletedAt: 1000, reason: 'record_deleted', seq: i, prevHash: previous,
    };
    const checksum = sha(canonicalJsonV1(record));
    previous = checksum;
    lines.push(canonicalJsonV1({ ...record, checksum }));
  }
  writeFileSync(join(dir, 'deletion-ledger.jsonl'), lines.join('\\n') + '\\n');
}
function writeDeletionLedger(dir, count) {
  let previous = '0'.repeat(64);
  const lines = [];
  const meta = { recordType: 'meta', ledgerVersion: 1, schema: 1, createdAt: 100, seq: 0, prevHash: previous };
  const mc = sha(canonicalJsonStrict(meta));
  lines.push(canonicalJsonStrict({ ...meta, checksum: mc }));
  previous = mc;
  for (let i = 1; i <= count; i += 1) {
    const record = {
      recordType: 'deletion', ledgerVersion: 1, event: 'committed',
      tombstoneId: 'del_' + i, operationId: 'op_' + i, scope: 'record', targetType: 'record',
      recordId: 'rec_' + i, domain: 'agent:opencode', clientItemId: 'ci_' + i,
      contentHash: 'sha256:' + String(i).padStart(64, '0'), hashKind: 'record_semantic',
      sourceChunkIds: ['c_' + i], requestIds: ['q_' + i], batchIds: ['b_' + i],
      deletedAt: 1000, reason: 'record_deleted', seq: i, prevHash: previous,
    };
    const checksum = sha(canonicalJsonStrict(record));
    previous = checksum;
    lines.push(canonicalJsonStrict({ ...record, checksum }));
  }
  writeFileSync(join(dir, 'deletion-ledger.jsonl'), lines.join('\\n') + '\\n');
}
function wrapIndex(index) {
  const counts = { mapGet: 0, bucketIter: 0 };
  const wrappedBuckets = new WeakMap();
  const wrapBucket = (bucket) => {
    if (!Array.isArray(bucket)) return bucket;
    if (!wrappedBuckets.has(bucket)) {
      const proxy = new Proxy(bucket, {
        get(target, prop, receiver) {
          if (prop === Symbol.iterator) {
            return function* iterate() {
              for (let i = 0; i < target.length; i += 1) {
                counts.bucketIter += 1;
                yield target[i];
              }
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      wrappedBuckets.set(bucket, proxy);
    }
    return wrappedBuckets.get(bucket);
  };
  for (const name of Object.keys(index)) {
    const map = index[name];
    if (!(map instanceof Map)) continue;
    index[name] = new Proxy(map, {
      get(target, prop, receiver) {
        if (prop === 'get') {
          return (key) => {
            counts.mapGet += 1;
            return wrapBucket(target.get(key));
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  }
  return counts;
}
const root = mkdtempSync(join(tmpdir(), 'deletion-perf-child-'));
try {
  const dir20k = join(root, 'm20k'); mkdirSync(dir20k);
  writeMirror(dir20k, 20000);
  const started = cpuMs();
  const loaded = new LocalDeletionMirror(dir20k).loadWithIndex();
  const mirrorLoadMs = cpuMs() - started;
  const chunks = Array.from({ length: 256 }, (_, index) => ({
    recordId: 'r' + (((index * 73) % 20000) + 1), domain: 'agent:opencode', createdAt: 2000,
  }));
  const lookupStarted = cpuMs();
  let hits = 0;
  for (const origin of chunks) if (findDeletionMatchIndexed(loaded.index, origin)) hits += 1;
  const chunkLookupMs = cpuMs() - lookupStarted;
  const dir5k = join(root, 'm5k'); mkdirSync(dir5k);
  writeMirror(dir5k, 5000);
  const index5k = new LocalDeletionMirror(dir5k).loadWithIndex().index;
  const outboxOrigins = Array.from({ length: 1000 }, (_, index) => ({
    recordId: 'r' + ((index % 5000) + 1), domain: 'agent:opencode', createdAt: 2000,
  }));
  const outboxStarted = cpuMs();
  let outboxHits = 0;
  for (const origin of outboxOrigins) if (findDeletionMatchIndexed(index5k, origin)) outboxHits += 1;
  const outboxLookupMs = cpuMs() - outboxStarted;

  // 2k vs 20k mirror query shape: indexed Map.get + bucket iteration counts
  // must be identical and bounded (never linear in ledger size).
  const dir2k = join(root, 'm2k'); mkdirSync(dir2k);
  writeMirror(dir2k, 2000);
  const index2k = buildDeletionIndex(new LocalDeletionMirror(dir2k).load().entries);
  const queryShape = Array.from({ length: 256 }, (_, index) => (
    index % 4 === 3
      ? { recordId: 'missing_' + index, domain: 'agent:opencode', createdAt: 2000 }
      : { recordId: 'r' + ((index % 200) + 1), domain: 'agent:opencode', createdAt: 2000 }
  ));
  const count2k = wrapIndex(index2k);
  let hits2k = 0;
  for (const origin of queryShape) if (findDeletionMatchIndexed(index2k, origin)) hits2k += 1;
  const count20k = wrapIndex(loaded.index);
  let hits20k = 0;
  for (const origin of queryShape) if (findDeletionMatchIndexed(loaded.index, origin)) hits20k += 1;
  const mirrorProxyEqual = count2k.mapGet === count20k.mapGet
    && count2k.bucketIter === count20k.bucketIter;
  const mirrorProxyBounded = count2k.mapGet <= 256 * 8 && count2k.bucketIter <= 256 * 8;

  // D: incremental index + matches + epoch must not rescan records on every op.
  const ledgerDir = join(root, 'l10k'); mkdirSync(ledgerDir);
  writeDeletionLedger(ledgerDir, 200);
  const ledger = new DeletionLedger({ dataDir: ledgerDir, now: () => 5000 });
  await ledger.init();
  let recordGets = 0;
  let returnedArrayGets = 0;
  const originalArray = ledger.ledger.records;
  ledger.ledger.records = new Proxy(originalArray, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\\d+$/.test(prop)) recordGets += 1;
      return Reflect.get(target, prop, receiver);
    },
  });
  const wrapReturned = (value) => {
    if (!Array.isArray(value)) return value;
    return new Proxy(value, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\\d+$/.test(prop)) returnedArrayGets += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
  };
  let dOk = true;
  const dCycles = 200;
  for (let i = 0; i < dCycles; i += 1) {
    const opId = 'perf_op_' + i;
    const recordId = 'perf_rec_' + i;
    await ledger.appendIntent({
      operationId: opId,
      scope: 'record',
      targets: [{ targetType: 'record', targetId: recordId, tombstoneId: 'perf_t_' + i }],
      domain: 'agent:opencode',
      requestedAt: 5000 + i,
    });
    await ledger.appendCommitted({
      operationId: opId,
      tombstones: [{
        targetType: 'record', targetId: recordId, tombstoneId: 'perf_t_' + i,
        scope: 'record', domain: 'agent:opencode', deletedAt: 5000 + i, reason: 'record_deleted',
      }],
    });
    const hit = ledger.matchesDeletion({ recordId, domain: 'agent:opencode', createdAt: 9000 });
    if (!hit.blocked || hit.state !== 'committed' || hit.tombstoneId !== 'perf_t_' + i) dOk = false;
    if (ledger.epochOf('agent:opencode') <= 0) dOk = false;
    const pending = wrapReturned(ledger.pendingIntents());
    if (!Array.isArray(pending) || pending.length !== 0) dOk = false;
  }
  const dProxyGets = recordGets + returnedArrayGets;
  const dProxyBounded = dProxyGets < 32768;
  // public contract behavior preserved
  const dGuardStarted = cpuMs();
  let blocked = 0;
  const guards = Array.from({ length: 100 }, (_, index) => ({
    recordId: 'perf_rec_' + ((index * 7) % dCycles),
    domain: 'agent:opencode',
    createdAt: 9000,
  }));
  for (const origin of guards) if (ledger.matchesDeletion(origin).blocked) blocked += 1;
  const guardMs = cpuMs() - dGuardStarted;

  // rewrite/rotate resets cache and preserves correct results
  await ledger.rotate();
  const afterRotate = ledger.matchesDeletion({ recordId: 'perf_rec_0', domain: 'agent:opencode', createdAt: 9000 });

  // L: incremental receipt cache + bodyHash-isolated O(1) requestCreatedAt.
  const receiptDir = join(root, 'r500'); mkdirSync(receiptDir);
  const receipts = new CapabilityReceiptLedger({ dataDir: receiptDir, now: () => 9000, retentionMs: 1000000 });
  await receipts.init();
  let receiptRecordGets = 0;
  let receiptReturnGets = 0;
  receipts.ledger.records = new Proxy(receipts.ledger.records, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\\d+$/.test(prop)) receiptRecordGets += 1;
      return Reflect.get(target, prop, receiver);
    },
  });
  let lOk = true;
  const lCycles = 150;
  for (let i = 0; i < lCycles; i += 1) {
    const requestId = 'perf_req_' + i;
    const bodyHash = 'hash_' + i;
    await receipts.recordSeen({
      requestId, bodyHash, route: '/write', capabilityMode: 'legacy',
      clientItemIds: ['ci_' + i], batchIds: ['b_' + i], now: 1000 + i,
    });
    await receipts.recordCommitted({
      requestId, bodyHash, route: '/write', capabilityMode: 'legacy', now: 1000 + i,
    });
    const at = wrapReturned(receipts.requestCreatedAt(requestId, bodyHash));
    if (at !== 1000 + i) lOk = false;
    if (receipts.requestCreatedAt(requestId, 'other_hash') !== null) lOk = false;
  }
  const lProxyGets = receiptRecordGets + receiptReturnGets;
  const lProxyBounded = lProxyGets < 32768;
  // bodyHash isolation: same requestId different bodyHash never borrows time
  const bodyIsolation = receipts.requestCreatedAt('perf_req_0', 'other_hash') === null
    && receipts.requestCreatedAt('perf_req_0', 'hash_0') === 1000;
  // rewrite invalidates cache and remains correct
  await receipts.ledger.rewrite({ records: receipts.ledger.records, meta: receipts._buildMeta() });
  const afterRewrite = receipts.requestCreatedAt('perf_req_0', 'hash_0');
  // compact old entries (far future) then new receipt still resolves correctly
  await receipts.compact({ now: 9_000_000 });
  const afterCompactOld = receipts.requestCreatedAt('perf_req_0', 'hash_0');
  await receipts.recordSeen({
    requestId: 'post_compact', bodyHash: 'post_hash', route: '/write', capabilityMode: 'legacy', now: 9_100_000,
  });
  const afterCompactNew = receipts.requestCreatedAt('post_compact', 'post_hash');

  // Heap delta after GC under --expose-gc: repeated indexed lookups stay bounded.
  if (typeof global.gc === 'function') global.gc();
  const heapBefore = process.memoryUsage().heapUsed;
  for (let round = 0; round < 20; round += 1) {
    for (const origin of queryShape) findDeletionMatchIndexed(loaded.index, origin);
    for (let i = 0; i < 200; i += 1) {
      ledger.matchesDeletion({ recordId: 'perf_rec_' + (i % dCycles), domain: 'agent:opencode', createdAt: 9000 });
      receipts.requestCreatedAt('perf_req_' + (i % lCycles), 'hash_' + (i % lCycles));
    }
  }
  if (typeof global.gc === 'function') global.gc();
  const heapDelta = process.memoryUsage().heapUsed - heapBefore;

  console.log(JSON.stringify({
    available: loaded.load.available, entries: loaded.load.entries.length,
    mirrorLoadMs, hits, chunkLookupMs, outboxHits, outboxLookupMs,
    blocked, guardMs,
    mirrorProxyBounded, mirrorProxyEqual, hits2k, hits20k,
    count2k, count20k,
    dOk, dProxyBounded, dProxyGets,
    afterRotateBlocked: afterRotate.blocked === true && afterRotate.tombstoneId === 'perf_t_0',
    lOk, lProxyBounded, lProxyGets, bodyIsolation,
    afterRewrite, afterCompactOld, afterCompactNew,
    heapDelta, heapMeasured: typeof global.gc === 'function',
  }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
`);
    const output = execFileSync(process.execPath, ['--expose-gc', '--experimental-strip-types', script], {
      encoding: 'utf8', cwd: process.cwd(), timeout: 120_000,
    });
    const line = output.trim().split('\n').pop() ?? '{}';
    const result = JSON.parse(line) as Record<string, unknown>;
    expect(result.available).toBe(true);
    expect(result.entries).toBe(20_000);
    expect(Number(result.hits)).toBe(256);
    expect(Number(result.outboxHits)).toBe(1000);
    expect(Number(result.blocked)).toBe(100);
    // Unconditional CPU bounds (never skipped based on host load).
    expect(Number(result.mirrorLoadMs)).toBeLessThan(500);
    expect(Number(result.chunkLookupMs)).toBeLessThan(200);
    expect(Number(result.outboxLookupMs)).toBeLessThan(200);
    expect(Number(result.guardMs)).toBeLessThan(150);
    // Deterministic proxy access bounds.
    expect(result.mirrorProxyBounded).toBe(true);
    expect(result.mirrorProxyEqual).toBe(true);
    expect(Number(result.hits2k)).toBe(Number(result.hits20k));
    expect(result.dOk).toBe(true);
    expect(result.dProxyBounded).toBe(true);
    expect(result.afterRotateBlocked).toBe(true);
    expect(result.lOk).toBe(true);
    expect(result.lProxyBounded).toBe(true);
    expect(result.bodyIsolation).toBe(true);
    expect(result.afterRewrite).toBe(1000);
    expect(result.afterCompactNew).toBe(9_100_000);
    expect(result.heapMeasured).toBe(true);
    expect(Number(result.heapDelta)).toBeLessThan(32 * 1024 * 1024);
  }, 120_000);
});
