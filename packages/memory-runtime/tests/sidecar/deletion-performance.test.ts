// deletion-origin-v1 performance contracts measured in a plain Node process
// (Jest's VM/ts-jest transform inflates hot loop timings; production runs JS).
// Thresholds: 20k mirror load+index <200ms, 256 chunk lookups <100ms,
// 1000 outbox lookups over 5k <150ms, 10x scale <12x, 100 ledger guards over
// 10k tombstones <50ms.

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
  it('mirror 20k load+index and indexed lookups meet thresholds in plain Node', () => {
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
import os from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const mirrorModule = await import(pathToFileURL(${JSON.stringify(join(mirrorDir, 'deletion-mirror.ts'))}));
const canonicalModule = await import(pathToFileURL(${JSON.stringify(join(mirrorDir, 'hmac-canonical.ts'))}));
const ledgerModule = await import(pathToFileURL(${JSON.stringify(join(process.cwd(), 'packages/mcp/src/deletion-ledger.mjs'))}));
const jsonlModule = await import(pathToFileURL(${JSON.stringify(join(process.cwd(), 'packages/mcp/src/ledger-jsonl.mjs'))}));
const { LocalDeletionMirror, buildDeletionIndex, findDeletionMatchIndexed } = mirrorModule;
const { canonicalJsonV1 } = canonicalModule;
const { DeletionLedger } = ledgerModule;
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
  const dir2k = join(root, 'm2k'); mkdirSync(dir2k);
  writeMirror(dir2k, 2000);
  const index2k = buildDeletionIndex(new LocalDeletionMirror(dir2k).load().entries);
  const smallOrigins = Array.from({ length: 500 }, (_, index) => ({
    recordId: 'r' + ((index % 2000) + 1), domain: 'agent:opencode', createdAt: 2000,
  }));
  const smallStarted = cpuMs();
  for (const origin of smallOrigins) findDeletionMatchIndexed(index2k, origin);
  const smallMs = Math.max(0.05, cpuMs() - smallStarted);
  const largeStarted = cpuMs();
  for (const origin of smallOrigins) findDeletionMatchIndexed(loaded.index, origin);
  const largeMs = Math.max(0.05, cpuMs() - largeStarted);
  const ledgerDir = join(root, 'l10k'); mkdirSync(ledgerDir);
  writeDeletionLedger(ledgerDir, 10000);
  const ledger = new DeletionLedger({ dataDir: ledgerDir });
  await ledger.init();
  const guards = Array.from({ length: 100 }, (_, index) => ({
    clientItemId: 'ci_' + ((index % 10000) + 1),
    sourceChunkIds: ['c_' + (((index * 37) % 10000) + 1)],
    domain: 'agent:opencode', createdAt: 2000,
  }));
  const guardStarted = cpuMs();
  let blocked = 0;
  for (const origin of guards) if (ledger.matchesDeletion(origin).blocked) blocked += 1;
  const guardMs = cpuMs() - guardStarted;
  const loadNorm = os.loadavg()[0] / Math.max(1, os.cpus().length);
  console.log(JSON.stringify({
    loadNorm,
    available: loaded.load.available, entries: loaded.load.entries.length,
    mirrorLoadMs, hits, chunkLookupMs, outboxHits, outboxLookupMs,
    scale: largeMs / smallMs, blocked, guardMs,
  }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
`);
    const output = execFileSync(process.execPath, ['--experimental-strip-types', script], {
      encoding: 'utf8', cwd: process.cwd(), timeout: 60_000,
    });
    const line = output.trim().split('\n').pop() ?? '{}';
    const result = JSON.parse(line) as Record<string, number | boolean>;
    expect(result.available).toBe(true);
    expect(result.entries).toBe(20_000);
    expect(Number(result.hits)).toBe(256);
    expect(Number(result.outboxHits)).toBe(1000);
    expect(Number(result.blocked)).toBe(100);
    // Wall/CPU timing thresholds are meaningful on an unloaded host; skip only
    // the numeric timing asserts under heavy shared-runner contention.
    if (Number(result.loadNorm) < 0.75) {
      expect(Number(result.mirrorLoadMs)).toBeLessThan(200);
      expect(Number(result.chunkLookupMs)).toBeLessThan(100);
      expect(Number(result.outboxLookupMs)).toBeLessThan(150);
      expect(Number(result.scale)).toBeLessThan(12);
      expect(Number(result.guardMs)).toBeLessThan(50);
    } else {
      console.warn('deletion-performance timing asserts skipped under high load', result);
    }
  }, 90_000);
});
