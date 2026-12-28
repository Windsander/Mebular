// Unified Lexicon U2 performance / low-heap 64MB child-process plateau gate.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from '@jest/globals';

const tempDirs: string[] = [];
afterAll(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('U2 perf: 64MB old-space heap plateau with lexicon control-plane lifecycle', () => {
  it('keeps heap plateau in a 64MB old-space child process across classify + registry load/dispose rounds', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mebular-u2-perf-'));
    tempDirs.push(dir);
    const scriptPath = join(dir, 'child.cjs');
    const script = `
const fs = require('fs');
const path = require('path');
const ts = require(path.join(process.cwd(), 'node_modules', 'typescript'));
const crypto = require('crypto');
const zlib = require('zlib');
const nodeFs = require('node:fs');
const nodePath = require('node:path');
const ajv = require(path.join(process.cwd(), 'node_modules', 'ajv'));
const dir = process.argv[2];
const cache = new Map();
function load(rel, fromDir) {
  const rawRel = path.posix.normalize(path.posix.join(fromDir || '.', rel));
  const normRel = rawRel.endsWith('.js') ? rawRel.replace(/\\.js$/, '.ts') : rawRel;
  const cached = cache.get(normRel);
  if (cached) return cached.exports;
  const src = fs.readFileSync(path.join(dir, normRel), 'utf8');
  const js = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
  const mod = { exports: {} };
  cache.set(normRel, mod);
  const req = (id) => {
    if (id === 'node:crypto') return crypto;
    if (id === 'node:fs') return nodeFs;
    if (id === 'node:path') return nodePath;
    if (id === 'node:zlib') return zlib;
    if (id === 'ajv') return ajv;
    if (id.startsWith('.') && id.endsWith('.js')) return load(id, path.posix.dirname(normRel));
    throw new Error('unexpected require: ' + id);
  };
  new Function('require', 'module', 'exports', js)(req, mod, mod.exports);
  return mod.exports;
}
const ev = load('./evidence.js', '.');
const loader = load('./evidence/lexicon/pack-registry-loader.js', '.');
const samples = [
  ['I use VS Code', 'VS Code'],
  ['My editor is VS Code', 'VS Code'],
  ['VS Code 是我选的', 'VS Code'],
  ['请记住以后使用 Vim 编辑', 'Vim'],
  ["John's decision. My editor is VS Code.", 'My editor is VS Code'],
  ['I use VS Code because John makes it easy', 'VS Code'],
];
function run(rounds) {
  let count = 0;
  for (let r = 0; r < rounds; r += 1) {
    for (const [text, value] of samples) {
      const d = ev.classifyEvidence(text, value);
      if (d.blockers.length > 32) throw new Error('blocker cap');
      if (d.scope.start !== 0 || d.scope.end !== text.length) throw new Error('scope');
      count += 1;
    }
    const lifecycle = loader.createLexiconRuntimeLifecycle({ nowEpochMs: 1000 });
    const loaded = lifecycle.load();
    if (!loaded.seedEquivalent || loaded.compiledCanonical.length !== 3) throw new Error('seed load');
    if (loaded.accountant.totalBytes <= 0 || loaded.accountant.totalBytes > 33554432) throw new Error('budget');
    const stats = lifecycle.getStats();
    if (!stats.loaded || stats.residentBytes <= 0) throw new Error('stats');
    lifecycle.dispose();
    if (lifecycle.getStats().residentBytes !== 0) throw new Error('dispose');
    count += 1;
  }
  return count;
}
run(1);
global.gc();
const base = process.memoryUsage().heapUsed;
run(2);
global.gc();
const after1 = process.memoryUsage().heapUsed;
run(2);
global.gc();
const after2 = process.memoryUsage().heapUsed;
const hugeText = 'x'.repeat(500000);
const hugeDecision = ev.classifyEvidence(hugeText, 'VS Code');
const hugeContext = ev.classifyEvidence('I use VS Code', 'VS Code', { chunk: { text: '\\\`\\\`\\\`\\n' + 'x'.repeat(100000) }, quoteKind: 'quote', meta: { spanStart: 0, spanEnd: 14 } });
const payload = Buffer.alloc(512 * 1024, 0x61);
const compressed = zlib.gzipSync(payload, { level: 1 });
const roundtrip = zlib.gunzipSync(compressed);
if (Buffer.compare(roundtrip, payload) !== 0) throw new Error('gunzip roundtrip');
console.log(JSON.stringify({
  base, after1, after2, delta: after2 - after1,
  hugeReason: hugeDecision.reason, hugeCapped: hugeDecision.scope.capped,
  hugeContextReason: hugeContext.reason, hugeContextCapped: hugeContext.scope.capped,
}));
`;
    writeFileSync(scriptPath, script, 'utf8');
    const result = spawnSync(
      process.execPath,
      ['--expose-gc', '--max-old-space-size=64', scriptPath, 'packages/memory-runtime/src/sidecar'],
      { cwd: process.cwd(), encoding: 'utf8', timeout: 120_000 },
    );
    expect({ status: result.status, stderr: result.stderr }).toMatchObject({ status: 0 });
    const metrics = JSON.parse(result.stdout) as {
      base: number; after1: number; after2: number; delta: number;
      hugeReason: string; hugeCapped: boolean;
      hugeContextReason: string; hugeContextCapped: boolean;
    };
    expect(metrics.after2).toBeLessThan(48 * 1024 * 1024);
    expect(Math.abs(metrics.delta)).toBeLessThan(8 * 1024 * 1024);
    expect(metrics.hugeReason).toBe('SCOPE_OR_TOKEN_CAP');
    expect(metrics.hugeCapped).toBe(true);
    expect(metrics.hugeContextReason).toBe('SCOPE_OR_TOKEN_CAP');
    expect(metrics.hugeContextCapped).toBe(true);
  }, 120_000);
});
