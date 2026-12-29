// U1 G0-H static-gate non-weakening A/B proof: real Jest clean + injected import/regex mutants on baseline and U1.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync, execFileSync } from 'node:child_process';
import { ROOT, BASE_COMMIT, sha256File, writeReport } from './u1-verify-lib.mjs';

const JEST_BIN = path.join(ROOT, 'node_modules/jest/bin/jest.js');
const STATIC_TEST_REL = 'packages/memory-runtime/tests/sidecar/evidence-static-gate.test.ts';
const FACADE_REL = 'packages/memory-runtime/src/sidecar/evidence.ts';
const TOKENIZER_REL = 'packages/memory-runtime/src/sidecar/evidence/tokenizer.ts';
const MUT_A = "\nimport * as __probeModelTuple from './model-tuple.js'; void __probeModelTuple;\n";
const MUT_B = "\nconst __probeWordAltRegex = /the|and/; void __probeWordAltRegex;\n";
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mebular-u1-static-gate-'));

function gitShow(rel) {
  return execFileSync('git', ['show', `${BASE_COMMIT}:${rel}`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}
function ensureDir(filePath) { fs.mkdirSync(path.dirname(filePath), { recursive: true }); }
function writeFile(dest, content) { ensureDir(dest); fs.writeFileSync(dest, content, 'utf8'); }

function makeSandbox(name, kind) {
  const dir = path.join(work, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const rel of ['package.json', 'tsconfig.json', 'tsconfig.test.json']) {
    writeFile(path.join(dir, rel), fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  }
  writeFile(path.join(dir, 'tests/jest.setup.mjs'), fs.readFileSync(path.join(ROOT, 'tests/jest.setup.mjs'), 'utf8'));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  const sidecarRel = 'packages/memory-runtime/src/sidecar';
  const files = kind === 'baseline'
    ? [
      `${sidecarRel}/normalization.ts`, `${sidecarRel}/evidence.ts`,
      `${sidecarRel}/evidence/types.ts`, `${sidecarRel}/evidence/grammar.ts`, `${sidecarRel}/evidence/tokenizer.ts`,
      `${sidecarRel}/evidence/structure.ts`, `${sidecarRel}/evidence/blockers.ts`, `${sidecarRel}/evidence/rules.ts`,
      `${sidecarRel}/evidence/decision.ts`, `${sidecarRel}/model-tuple.ts`, STATIC_TEST_REL,
    ]
    : [
      ...fs.readdirSync(path.join(ROOT, sidecarRel)).filter((f) => f.endsWith('.ts')).map((f) => `${sidecarRel}/${f}`),
      ...fs.readdirSync(path.join(ROOT, sidecarRel, 'evidence')).filter((f) => f.endsWith('.ts')).map((f) => `${sidecarRel}/evidence/${f}`),
      ...fs.readdirSync(path.join(ROOT, sidecarRel, 'evidence/lexicon')).filter((f) => f.endsWith('.ts')).map((f) => `${sidecarRel}/evidence/lexicon/${f}`),
      STATIC_TEST_REL,
    ];
  for (const rel of files) {
    const content = kind === 'baseline' ? gitShow(rel) : fs.readFileSync(path.join(ROOT, rel), 'utf8');
    writeFile(path.join(dir, rel), content);
  }
  return dir;
}

function runStaticGate(sandboxDir, label) {
  const outJson = path.join(work, `out-${label}.json`);
  const cacheDir = path.join(work, `cache-${label}`);
  const t0 = Date.now();
  const result = spawnSync(process.execPath, [
    '--experimental-vm-modules', JEST_BIN,
    STATIC_TEST_REL,
    '-t', 'keeps one-way module dependencies',
    '--runTestsByPath', '--maxWorkers=2', '--cacheDirectory', cacheDir,
    '--json', '--outputFile', outJson,
  ], { cwd: sandboxDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 600000 });
  const parsed = fs.existsSync(outJson) ? JSON.parse(fs.readFileSync(outJson, 'utf8')) : null;
  const failed = [];
  for (const tr of parsed?.testResults || []) {
    for (const a of tr.assertionResults || []) {
      if (a.status === 'failed') failed.push((a.failureMessages || []).join('\n').split('\n').filter((line) => !/^\s+at\s/.test(line)).join('\n').replaceAll(ROOT, '<repo>').replaceAll(work, '<tmp>').replaceAll(os.tmpdir(), '<tmp>').replace(/\/(?:Users|private)\/[^\s)]*/g, '<path>').slice(0, 500));
    }
  }
  return {
    label,
    jestExitCode: result.status,
    numTotalTests: parsed?.numTotalTests ?? null,
    numPassedTests: parsed?.numPassedTests ?? null,
    numFailedTests: parsed?.numFailedTests ?? null,
    durationMs: Date.now() - t0,
    failedMessageSample: failed.join('\n---\n').slice(0, 1000),
  };
}

const scenarios = {};
const baseClean = makeSandbox('baseline-clean', 'baseline');
const u1Clean = makeSandbox('u1-clean', 'u1');
const baseMutA = makeSandbox('baseline-mutA', 'baseline');
const u1MutA = makeSandbox('u1-mutA', 'u1');
const baseMutB = makeSandbox('baseline-mutB', 'baseline');
const u1MutB = makeSandbox('u1-mutB', 'u1');
for (const [dir, rel, suffix] of [[baseMutA, FACADE_REL, MUT_A], [u1MutA, FACADE_REL, MUT_A], [baseMutB, TOKENIZER_REL, MUT_B], [u1MutB, TOKENIZER_REL, MUT_B]]) {
  const file = path.join(dir, rel);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8') + suffix, 'utf8');
}

scenarios.cleanControlBaseline = runStaticGate(baseClean, 'clean-baseline');
scenarios.cleanControlU1 = runStaticGate(u1Clean, 'clean-u1');
scenarios.mutAOnBaseline = runStaticGate(baseMutA, 'mutA-baseline');
scenarios.mutAOnU1 = runStaticGate(u1MutA, 'mutA-u1');
scenarios.mutBOnBaseline = runStaticGate(baseMutB, 'mutB-baseline');
scenarios.mutBOnU1 = runStaticGate(u1MutB, 'mutB-u1');

const currentStaticGateSha = sha256File(path.join(ROOT, STATIC_TEST_REL));
let n1StaticGateSha = null;
try {
  const ledger = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/n1/naming-migration-ledger.json'), 'utf8'));
  const matches = (ledger.changedFiles || []).filter((entry) => entry && entry.relativePath === STATIC_TEST_REL);
  if (matches.length === 1 && typeof matches[0].sha256AfterN1 === 'string') n1StaticGateSha = matches[0].sha256AfterN1;
} catch { n1StaticGateSha = null; }
const staticGateTestFileSha256MatchesN1 = n1StaticGateSha !== null && currentStaticGateSha === n1StaticGateSha;
const expected = {
  cleanControlBaseline: scenarios.cleanControlBaseline.jestExitCode === 0 && scenarios.cleanControlBaseline.numPassedTests === 1,
  cleanControlU1: scenarios.cleanControlU1.jestExitCode === 0 && scenarios.cleanControlU1.numPassedTests === 1,
  mutAOnBaseline: scenarios.mutAOnBaseline.jestExitCode !== 0 && scenarios.mutAOnBaseline.numFailedTests === 1,
  mutAOnU1: scenarios.mutAOnU1.jestExitCode !== 0 && scenarios.mutAOnU1.numFailedTests === 1,
  mutBOnBaseline: scenarios.mutBOnBaseline.jestExitCode !== 0 && scenarios.mutBOnBaseline.numFailedTests === 1,
  mutBOnU1: scenarios.mutBOnU1.jestExitCode !== 0 && scenarios.mutBOnU1.numFailedTests === 1,
  staticGateTestFileSha256MatchesN1,
};
const report = {
  schemaVersion: 'u1-static-gate-nonweakening-report-v1',
  testFilePath: STATIC_TEST_REL,
  staticGateTestFileSha256: currentStaticGateSha,
  staticGateTestFileN1PinnedSha256: n1StaticGateSha,
  staticGateTestFileSha256MatchesN1,
  lintFixNote: 'N1 naming refresh updated identifiers/pins in the migrated static gate; A/B scenarios re-run against baseline and N1 test files.',
  scenarios,
  summary: expected,
  pass: Object.values(expected).every(Boolean),
};
const out = writeReport('docs/design/0.4.0-unified-lexicon/u1/static-gate-nonweakening-report.json', report);
console.log(JSON.stringify({ pass: report.pass, summary: expected, staticGateTestFileSha256MatchesN1: report.staticGateTestFileSha256MatchesN1, report: path.relative(ROOT, out) }, null, 2));
try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
process.exit(report.pass ? 0 : 1);
