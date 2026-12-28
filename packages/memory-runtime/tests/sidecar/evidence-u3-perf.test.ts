// Unified Lexicon U3 low-heap (64MB old-space) child-process plateau gate for producer/gate/gray/store/state machine.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from '@jest/globals';

const tempDirs: string[] = [];
afterAll(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('U3 perf: 64MB old-space heap plateau for U3 control-plane modules', () => {
  it('keeps heap plateau in a 64MB old-space child process across gate, gray, store and rollout loops', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mebular-u3-perf-'));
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
const scratch = process.argv[3];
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
const gateMod = load('./evidence/lexicon/proposal-gate.js', '.');
const grayMod = load('./evidence/lexicon/gray-governance.js', '.');
const machineMod = load('./evidence/lexicon/rollout-state-machine.js', '.');
const storeMod = load('./evidence/lexicon/proposal-store.js', '.');
const proposerMod = load('./evidence/lexicon/self-learning-proposer.js', '.');
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
function proposal(surface, i) {
  const pid = hash('p-' + i);
  return {
    schemaVersion: 'unified-lexicon-proposal-v1', proposalId: pid, targetTier: 'gray', op: 'add-entry',
    target: { lang: 'fr', packId: 'fr.auto', category: 'fr-gray-cue', entryId: 'entry.auto.' + pid.slice(0, 16) },
    rationaleCode: 'noise-cue-observed', confidenceMilli: 500, impactHint: { directionClaim: 'unknown' },
    evidence: { sampleCount: 1, positiveCount: 1, negativeCount: 0, counterexampleCount: 0,
      sourceChunkRefs: [{ sourceChunkId: 'c_' + 'a'.repeat(40), contentHash: hash('x'), spanStart: 0, spanEnd: 2, quoteHash: hash('x') }],
      featureHashes: [hash('f')] },
    ttl: { createdAtEpochMs: 1000, expiresAtEpochMs: 1000 + 1209600000 },
    provenance: { producer: 'offline-import-script', modelDigest: 'local-sandbox-v1', promptTemplateHash: hash('p') },
    delta: { surfaces: [surface] },
  };
}
function run(rounds) {
  let count = 0;
  for (let r = 0; r < rounds; r += 1) {
    for (let i = 0; i < 10; i += 1) {
      const p = proposal('bonjour', r * 10 + i);
      const g = gateMod.validateProposalGate(p, { nowEpochMs: 2000, grayObservationLanguages: ['fr'] });
      if (!g.ok) throw new Error('gate failed');
      const built = proposerMod.buildProposalFromSandbox({
        sourceText: 'bonjour le monde', surface: 'salut', targetTier: 'gray', op: 'add-surfaces',
        target: { lang: 'fr', packId: 'fr.auto', category: 'fr-gray-cue', entryId: 'entry.auto.aaaaaaaaaaaaaaaa' },
        createdAtEpochMs: 2000,
      }, { nowEpochMs: 2000 });
      if (built.error !== null) throw new Error('proposer failed');
      const h = grayMod.computeGrayObservationHints('bonjour', { grayPacks: [], grayObservationLanguages: ['fr'] });
      if (h.hintVersion !== 'gray-observation-hints-v1') throw new Error('hints failed');
      count += 1;
    }
    const seed = { compositionHash: 'seed-h', packRecords: [] };
    const cand = { compositionHash: 'cand-h', packRecords: [] };
    let now = 1000;
    const m = new machineMod.RolloutStateMachine({
      seedComposition: seed, now: () => now,
      verifyActivationCredential: () => ({ valid: true }),
      verifyRollbackTargetIntegrity: () => ({ valid: true }),
    });
    const started = m.startRollout({ composition: cand, fingerprint: 'fp-' + r }, now);
    if (!started.accepted) throw new Error('start failed');
    for (let i = 0; i < 20; i += 1) {
      const res = m.recordPairedObservation({ inputHash: 'i' + i, baselineOutcome: 'undecided', candidateOutcome: 'undecided', cohort: 'c' }, now);
      if (!res.accepted) throw new Error('observation failed');
    }
    m.rollback('PERF', { nowEpochMs: now });
    const storeDir = path.join(scratch, 'store-' + r);
    const store = new storeMod.ProposalStore({ dir: storeDir, now: () => 2000, limits: { maxPerDedupKeyItems: 50, maxAdmissionsPerDay: 50 } });
    for (let i = 0; i < 3; i += 1) {
      const p = proposal('bonjour', 1000 + r * 3 + i);
      const res = store.admitProposal(p, { nowEpochMs: 2000, gateOptions: { grayObservationLanguages: ['fr'] } });
      if (!res.stored) throw new Error('store failed: ' + res.reason);
    }
    store.gc(1000 + 1209600000);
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
console.log(JSON.stringify({ base, after1, after2, delta: after2 - after1 }));
`;
    writeFileSync(scriptPath, script, 'utf8');
    const scratch = mkdtempSync(join(tempDirs[0]!, 'scratch-'));
    const result = spawnSync(
      process.execPath,
      ['--expose-gc', '--max-old-space-size=64', scriptPath, 'packages/memory-runtime/src/sidecar', scratch],
      { cwd: process.cwd(), encoding: 'utf8', timeout: 120_000 },
    );
    expect({ status: result.status, stderr: result.stderr }).toMatchObject({ status: 0 });
    const metrics = JSON.parse(result.stdout) as { base: number; after1: number; after2: number; delta: number };
    expect(metrics.after2).toBeLessThan(48 * 1024 * 1024);
    expect(Math.abs(metrics.delta)).toBeLessThan(8 * 1024 * 1024);
  }, 120_000);
});
