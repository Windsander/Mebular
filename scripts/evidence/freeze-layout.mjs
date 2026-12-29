#!/usr/bin/env node
// FREEZE-LAYOUT formal frozen module manifest generator (0.4.0 Unified Lexicon).
// Reads the real frozen runtime tree from git objects (default base commit
// 74d09bc7917e5aa86a1c01aae56782c8f65e1791 = U3 PR #430 merge main) and writes:
//   docs/design/0.4.0-unified-lexicon/freeze-layout/frozen-module-manifest.json
//   docs/design/0.4.0-unified-lexicon/freeze-layout/w2-rev8-resign-inputs.json
// Jest expected counts must come from a real clean run (--jest-json <raw.json>
// or --run-jest); they are never guessed. See README.md in the evidence dir.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  PROTECTED_FILE_PINS, ZERO_CHANGE_PROTECTED_LEDGER_REL, ZERO_CHANGE_PROTECTED_LEDGER_SHA256,
  ROLE_POLICY_REL, ROLE_POLICY_N1_SHA256, INTEGRATION_TEST_REL, INTEGRATION_TEST_N1_SHA256,
  INTEGRATION_TEST_BEFORE_SHA256, reverseN1IntegrationIdentifiers,
} from './n1-protected-manifest.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_DIR_REL = 'docs/design/0.4.0-unified-lexicon/freeze-layout';
const MANIFEST_REL = `${OUT_DIR_REL}/frozen-module-manifest.json`;
const W2_INPUTS_REL = `${OUT_DIR_REL}/w2-rev8-resign-inputs.json`;
const BASELINE_COMMIT = '5f55d1d39636114cbca6a3cadbd0eb158008237b';
const DEFAULT_RUNTIME_COMMIT = '74d09bc7917e5aa86a1c01aae56782c8f65e1791';
const EXPECTED_RUNTIME_TREE = '16406bed283286c311e04d8c60c6ba330c39af3a';
const N1_TIP_COMMIT = 'ca48adbe4a2a6682ba98ed07ca053c680389cdb7';
const CONTRACT_REL = 'docs/design/0.4.0-unified-lexicon/W1-evidence-unified-lexicon-contract-v4-final.md';
const CONTRACT_SHA256 = '9878b3ad7df7aacab9129a0726dcf1c7967aa8a0bc06b01dfcfdb73790cb79e8';
const CONTRACT_BYTES = 188621;
const FROZEN_DOCS = Object.freeze([
  [CONTRACT_REL, CONTRACT_SHA256],
  ['docs/design/0.4.0-unified-lexicon/W1-evidence-unified-lexicon-contract-v4.manifest.json', '22da72a6123799dbbb41a1e7b78ce803aaf0365bc83042fee4958e2a7596bdc8'],
  ['docs/design/0.4.0-unified-lexicon/canonical-artifacts-ledger.json', '5e0a4dad589202937e779ff262f5f074223f3bd03ff3ae06f09b11f67713ecff'],
  ['docs/design/0.4.0-unified-lexicon/G0-FORMAL-FREEZE-RECORD-20261225.json', '2858ccfffd0f91a3d22014397f8567d5ee24261c1aae580c8e288e0356f38627'],
]);
const N1_LEDGER_REL = 'docs/design/0.4.0-unified-lexicon/n1/naming-migration-ledger.json';
const N1_SUMMARY_REL = 'docs/design/0.4.0-unified-lexicon/n1/n1-verification-summary.json';
const N1_LEDGER_SHA256 = 'e29d9642a6aefdec50d9cbb3daacde3d4134b14dbe79874ec81fff9d2008e39b';
const N1_SUMMARY_SHA256 = '7f0bf6f0f42adf282fa0c608bebb6861620f3379321802317564ae0c573c95e9';
const N1_MAPPING_TABLE_REL = 'scripts/evidence/n1-naming-mapping-table.json';
const N1_MAPPING_TABLE_SHA256 = '32d95a704a1aa5ed6da6c72db54c6f2c344d0d03e58146ebbadc6ac654ec38c6';
const N1_PROTECTED_MANIFEST_REL = 'scripts/evidence/n1-protected-manifest.mjs';
const N1_PROTECTED_MANIFEST_SHA256 = 'f4cbdd5760ac23fbcf9a064cc00d0bd3ec1a6fbf928fcccd8f50042d1ca52e5f';
const G0H_PIN_MIGRATION_LEDGER_SHA256 = '7ca04a9801b56a130cd9602f2bde180a3c46d1f3f3a806916f079143140a1421';
const FIXTURES = Object.freeze([
  ['tests/fixtures/memory-extraction-b1/b1-r12-redaction-b1-rules-1.json', 'fa70430fe7b29293a89d7c04879dd38e50a367819e26970391ac03efb018208c'],
  ['tests/fixtures/memory-extraction-b1/b1-r10-tuple-allowlist-v1.json', '38805d3b2fde314208cc77b1dc6a14b5e6a05fa6c8dd64d66f5fd2a2b8ae944e'],
  ['tests/fixtures/memory-extraction-b1/b1-r10-normalization-vectors.json', 'dd3562e1b387750728a34f7980ce83e4657f2ea980e23477d6055b9b9f6429ae'],
  ['tests/fixtures/memory-extraction-b1/b1-r10-hmac-canonical-vectors.json', '0cc3db1a4788cb5dc31e59a47f4f46f3a849cae95c0dd888b72442f5277b2cd9'],
]);
const PINS = Object.freeze([
  ['packages/memory-runtime/package.json', '2c59aba5c3b4acca989658569c2e07ea7d329c04c514239d4f40ce88e55ad699'],
  ['package-lock.json', '3d92ee42fa7594f2d0773cf45bd8f3cf523cd6548ea10840b64425c7a5b5de4c'],
  ['.github/workflows/ci.yml', '16ad03052945a8d19fe91db3c67c26680fa8922f7aae4d584af77a112c4c9bc7'],
]);
const FORMULA_FAMILY_EVOLUTION = Object.freeze([
  { stage: 'G0-H preview K=17 historical formula point', K: 17, sourceCount86PlusK: 103, derivedCount4Times86PlusK: 412 },
  { stage: 'U1 preview K=13 historical formula point', K: 13, sourceCount86PlusK: 99, derivedCount4Times86PlusK: 396 },
  { stage: 'U2 temporary K=18', K: 18, sourceCount86PlusK: 104, derivedCount4Times86PlusK: 416 },
  { stage: 'U3 temporary K=25', K: 25, sourceCount86PlusK: 111, derivedCount4Times86PlusK: 444 },
  { stage: 'FREEZE-LAYOUT final K=25', K: 25, sourceCount86PlusK: 111, derivedCount4Times86PlusK: 444 },
]);
const EXPECTED_SUITES = Object.freeze([
  { group: 'existing-u1-n1-evidence-7-suites', file: 'packages/memory-runtime/tests/sidecar/b1-attestation.test.ts' },
  { group: 'existing-u1-n1-evidence-7-suites', file: 'packages/memory-runtime/tests/sidecar/b1-evidence-role.test.ts' },
  { group: 'existing-u1-n1-evidence-7-suites', file: 'packages/memory-runtime/tests/sidecar/b1-recall-projection.test.ts' },
  { group: 'existing-u1-n1-evidence-7-suites', file: 'packages/memory-runtime/tests/sidecar/evidence-datasheet.test.ts' },
  { group: 'existing-u1-n1-evidence-7-suites', file: 'packages/memory-runtime/tests/sidecar/evidence-perf.test.ts' },
  { group: 'existing-u1-n1-evidence-7-suites', file: 'packages/memory-runtime/tests/sidecar/evidence-properties.test.ts' },
  { group: 'existing-u1-n1-evidence-7-suites', file: 'packages/memory-runtime/tests/sidecar/evidence-static-gate.test.ts' },
  { group: 'u2-control-plane-and-perf-suites', file: 'packages/memory-runtime/tests/sidecar/evidence-u2-pack-registry-loader.test.ts' },
  { group: 'u2-control-plane-and-perf-suites', file: 'packages/memory-runtime/tests/sidecar/evidence-u2-perf.test.ts' },
  { group: 'u3-self-learning-suites', file: 'packages/memory-runtime/tests/sidecar/evidence-u3-perf.test.ts' },
  { group: 'u3-self-learning-suites', file: 'packages/memory-runtime/tests/sidecar/evidence-u3-self-learning.test.ts' },
  { group: 'u3-self-learning-suites', file: 'packages/memory-runtime/tests/sidecar/evidence-u3-store-rollout-daemon.test.ts' },
  { group: 'verify-runner', file: 'tests/integration/memory-extraction-b1/verify-runner.test.mjs' },
  { group: 'integration-memory-extraction-b1', file: 'tests/integration/memory-extraction-b1/b1-pr2-integration.test.mjs' },
  { group: 'integration-memory-extraction-b1', file: 'tests/integration/memory-extraction-b1/sidecar-b1-contract.test.mjs' },
]);
const EXPECTED_GROUPS = Object.freeze([
  { name: 'existing-u1-n1-evidence-7-suites', expectedTotal: 175, expectedSuites: 7 },
  { name: 'u2-control-plane-and-perf-suites', expectedTotal: 20, expectedSuites: 2 },
  { name: 'u3-self-learning-suites', expectedTotal: 39, expectedSuites: 3 },
  { name: 'verify-runner', expectedTotal: 11, expectedSuites: 1 },
  { name: 'integration-memory-extraction-b1', expectedTotal: 27, expectedSuites: 2 },
]);

function parseArgs(argv) {
  const args = {
    runtimeCommit: DEFAULT_RUNTIME_COMMIT,
    jestJson: null,
    runJest: false,
    out: path.join(ROOT, MANIFEST_REL),
    w2Out: path.join(ROOT, W2_INPUTS_REL),
    distDir: path.join(ROOT, 'packages', 'memory-runtime', 'dist', 'sidecar'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--runtime-commit') args.runtimeCommit = argv[++i] ?? '';
    else if (a === '--jest-json') args.jestJson = resolveInputPath(argv[++i] ?? '');
    else if (a === '--run-jest') args.runJest = true;
    else if (a === '--out') args.out = resolveInputPath(argv[++i] ?? '');
    else if (a === '--w2-out') args.w2Out = resolveInputPath(argv[++i] ?? '');
    else if (a === '--dist-dir') args.distDir = resolveInputPath(argv[++i] ?? '');
    else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}
function resolveInputPath(p) {
  return path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
}
function fail(msg) { throw new Error(`freeze-layout: ${msg}`); }
function sha256Buf(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function sha256File(abs) { return sha256Buf(fs.readFileSync(abs)); }
function sha256Text(text) { return sha256Buf(Buffer.from(text, 'utf8')); }
function utf8Compare(a, b) { return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')); }
function sortUtf8(arr) { return [...arr].sort(utf8Compare); }
function canonicalJsonStrict(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) throw new Error('canonicalJsonStrict number must be safe integer');
    return String(value);
  }
  if (t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJsonStrict).join(',')}]`;
  if (t === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort(utf8Compare);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStrict(value[k])}`).join(',')}}`;
  }
  throw new Error(`canonicalJsonStrict unsupported type: ${t}`);
}
function gitBuffer(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
}
function gitText(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}
function gitShow(commit, rel) {
  return gitBuffer(['show', `${commit}:${rel}`]);
}
function gitLsTreeFiles(commit) {
  const raw = gitText(['ls-tree', '-r', '-z', '--name-only', commit]);
  return raw.split('\0').filter(Boolean);
}
function walkFiles(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return sortUtf8(out);
}
function canonicalManifestSelfSha(manifest) {
  const copy = { ...manifest };
  delete copy.manifestSha256;
  delete copy.w2Rev8ResignInputs;
  return sha256Text(canonicalJsonStrict(copy));
}

function loadJestJson(args) {
  if (args.jestJson) {
    if (!fs.existsSync(args.jestJson)) fail(`--jest-json file missing: ${args.jestJson}`);
    return JSON.parse(fs.readFileSync(args.jestJson, 'utf8'));
  }
  if (args.runJest) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'freeze-layout-jest-'));
    const out = path.join(tmp, 'jest-15.json');
    try {
      const run = spawnSync(process.execPath, [
        '--experimental-vm-modules', path.join(ROOT, 'node_modules/jest/bin/jest.js'),
        ...EXPECTED_SUITES.map((s) => s.file),
        '--runInBand', '--cacheDirectory', path.join(tmp, 'cache'),
        '--json', '--outputFile', out,
      ], { cwd: ROOT, encoding: 'utf8', timeout: 2_400_000, maxBuffer: 64 * 1024 * 1024 });
      if (run.status !== 0) fail(`clean Jest run failed with exit ${String(run.status)}: ${String(run.stderr || '').slice(-1500)}`);
      return JSON.parse(fs.readFileSync(out, 'utf8'));
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  fail('Jest expected counts must come from a clean run: pass --jest-json <raw.json> or --run-jest (never guessed)');
}
function normJestRel(name) {
  let rel = String(name || '');
  const absRoot = ROOT.split(path.sep).join('/');
  if (rel.startsWith(absRoot + '/')) rel = rel.slice(absRoot.length + 1);
  else rel = rel.replace(/^.*?(packages\/|tests\/)/, '$1');
  return rel.split(path.sep).join('/');
}

const args = parseArgs(process.argv.slice(2));
const runtimeCommit = args.runtimeCommit;
const runtimeTree = gitText(['rev-parse', `${runtimeCommit}^{tree}`]).trim();
if (runtimeCommit === DEFAULT_RUNTIME_COMMIT && runtimeTree !== EXPECTED_RUNTIME_TREE) {
  fail(`frozen runtime tree mismatch: ${runtimeTree} !== ${EXPECTED_RUNTIME_TREE}`);
}
// 1) Runtime tree inventory from git objects.
const runtimeFiles = gitLsTreeFiles(runtimeCommit);
const sidecarPrefix = 'packages/memory-runtime/src/sidecar/';
const lexiconPrefix = `${sidecarPrefix}evidence/lexicon/`;
const sidecarAllTsPaths = sortUtf8(runtimeFiles.filter((f) => f.startsWith(sidecarPrefix) && f.endsWith('.ts')));
const lexiconPaths = sortUtf8(runtimeFiles.filter((f) => f.startsWith(lexiconPrefix) && f.endsWith('.ts')));
const sidecarRootTsNames = sortUtf8(sidecarAllTsPaths
  .filter((f) => /^packages\/memory-runtime\/src\/sidecar\/[^/]+\.ts$/u.test(f))
  .map((f) => f.slice(sidecarPrefix.length)));
const baselineRuntimeFiles = gitLsTreeFiles(BASELINE_COMMIT);
const baselineSidecarRootTsNames = sortUtf8(baselineRuntimeFiles
  .filter((f) => /^packages\/memory-runtime\/src\/sidecar\/[^/]+\.ts$/u.test(f))
  .map((f) => f.slice(sidecarPrefix.length)));
const newRootTs = sidecarRootTsNames.filter((n) => !baselineSidecarRootTsNames.includes(n));
if (lexiconPaths.length !== 25) fail(`expected K=25 lexicon modules, got ${lexiconPaths.length}`);
if (sidecarAllTsPaths.length !== 111) fail(`expected 111 sidecar .ts modules (86+K), got ${sidecarAllTsPaths.length}`);
if (sidecarRootTsNames.length !== 45) fail(`expected 45 sidecar root .ts files, got ${sidecarRootTsNames.length}`);
if (baselineSidecarRootTsNames.length !== 45) fail(`expected 45 baseline sidecar root .ts files, got ${baselineSidecarRootTsNames.length}`);
if (newRootTs.length !== 0) fail(`sidecar root added .ts files: ${newRootTs.join(',')}`);

const lexiconFileEntries = lexiconPaths.map((rel) => {
  const buf = gitShow(runtimeCommit, rel);
  return { path: rel, sha256: sha256Buf(buf), bytes: buf.length };
});
const sidecarAllTsEntries = sidecarAllTsPaths.map((rel) => {
  const buf = gitShow(runtimeCommit, rel);
  return { path: rel, sha256: sha256Buf(buf), bytes: buf.length };
});
const sidecarRootTsEntries = sidecarAllTsEntries.filter((e) => /^packages\/memory-runtime\/src\/sidecar\/[^/]+\.ts$/u.test(e.path));
const sidecarAllTsPathsSha256 = sha256Text(canonicalJsonStrict(sidecarAllTsPaths));
const sidecarRootTsNamesSha256 = sha256Text(canonicalJsonStrict(sidecarRootTsNames));
const frozenModulePathsSha256 = sha256Text(canonicalJsonStrict(lexiconPaths));
const frozenModuleFilesSha256 = sha256Text(canonicalJsonStrict(lexiconFileEntries.map((e) => ({ path: e.path, sha256: e.sha256 }))));

// Working tree must be identical to the frozen runtime tree for every runtime .ts
// (FREEZE-LAYOUT must not introduce runtime drift or new modules).
const wtSidecarRoot = path.join(ROOT, 'packages', 'memory-runtime', 'src', 'sidecar');
const wtSidecarAllTs = walkFiles(wtSidecarRoot).filter((f) => f.endsWith('.ts')).map((f) => `${sidecarPrefix}${f}`);
if (JSON.stringify(sortUtf8(wtSidecarAllTs)) !== JSON.stringify(sidecarAllTsPaths)) {
  fail('working tree sidecar .ts set differs from frozen runtime commit (FREEZE-LAYOUT must not add/remove runtime .ts)');
}
for (const e of sidecarAllTsEntries) {
  const actual = sha256File(path.join(ROOT, e.path));
  if (actual !== e.sha256) fail(`working tree runtime drift: ${e.path} ${actual} !== ${e.sha256}`);
}

// 2) Dist emitted inventory (built from the frozen runtime tree).
if (!fs.existsSync(args.distDir)) fail(`dist dir missing (run npm run build): ${args.distDir}`);
const distAll = walkFiles(args.distDir);
const distJs = distAll.filter((f) => f.endsWith('.js'));
const expectedDist = [];
for (const rel of sidecarAllTsPaths) {
  const base = rel.slice(sidecarPrefix.length).replace(/\.ts$/u, '');
  expectedDist.push(`${base}.js`, `${base}.d.ts`, `${base}.d.ts.map`, `${base}.js.map`);
}
if (distAll.length !== 4 * (86 + lexiconPaths.length)) {
  fail(`dist all-file count ${distAll.length} !== 4*(86+K)=${4 * (86 + lexiconPaths.length)}`);
}
if (JSON.stringify(distAll) !== JSON.stringify(sortUtf8(expectedDist))) {
  fail('dist sidecar file set does not match 4 emitted files per frozen sidecar source module');
}
if (distJs.length !== 86 + lexiconPaths.length) fail(`dist js count ${distJs.length} !== 86+K`);

const K = lexiconPaths.length;
const sourceCount = 86 + K;
const derivedCount = 4 * sourceCount;

// 3) Frozen docs / fixtures / pins / protected boundary / N1 honest history.
function verifyGitPin(commit, rel, expectedSha) {
  const actual = sha256Buf(gitShow(commit, rel));
  if (actual !== expectedSha) fail(`frozen pin mismatch: ${rel} at ${commit}: ${actual} !== ${expectedSha}`);
  return actual;
}
for (const [rel, sha] of FROZEN_DOCS) verifyGitPin(runtimeCommit, rel, sha);
for (const [rel, sha] of FIXTURES) verifyGitPin(runtimeCommit, rel, sha);
for (const [rel, sha] of PINS) verifyGitPin(runtimeCommit, rel, sha);
const contractBytes = gitShow(runtimeCommit, CONTRACT_REL);
if (contractBytes.length !== CONTRACT_BYTES) fail(`contract bytes ${contractBytes.length} !== ${CONTRACT_BYTES}`);

const protectedLedgerBuf = gitShow(runtimeCommit, ZERO_CHANGE_PROTECTED_LEDGER_REL);
if (sha256Buf(protectedLedgerBuf) !== ZERO_CHANGE_PROTECTED_LEDGER_SHA256) fail('protected ledger sha mismatch');
for (const pin of PROTECTED_FILE_PINS) verifyGitPin(runtimeCommit, pin.path, pin.afterSha256);
const rolePolicySha = verifyGitPin(runtimeCommit, ROLE_POLICY_REL, ROLE_POLICY_N1_SHA256);
const integrationSha = verifyGitPin(runtimeCommit, INTEGRATION_TEST_REL, INTEGRATION_TEST_N1_SHA256);
const integrationReverse = sha256Buf(Buffer.from(reverseN1IntegrationIdentifiers(gitShow(runtimeCommit, INTEGRATION_TEST_REL).toString('utf8')), 'utf8'));
if (integrationReverse !== INTEGRATION_TEST_BEFORE_SHA256) fail('integration test reverse projection sha mismatch');
const protectedFilesSorted = PROTECTED_FILE_PINS.map((pin) => ({
  path: pin.path,
  sha256: pin.afterSha256,
  expectedSha256: pin.afterSha256,
})).sort((a, b) => utf8Compare(a.path, b.path));
const protectedShaArray = protectedFilesSorted.map((p) => p.sha256);
const protectedRoot = sha256Text(canonicalJsonStrict(protectedFilesSorted.map((p) => ({ path: p.path, sha256: p.sha256 }))));

const n1LedgerBuf = gitShow(runtimeCommit, N1_LEDGER_REL);
if (sha256Buf(n1LedgerBuf) !== N1_LEDGER_SHA256) fail('N1 naming migration ledger sha mismatch');
const n1Ledger = JSON.parse(n1LedgerBuf.toString('utf8'));
if ((n1Ledger.changedFiles ?? []).length !== 71) fail(`N1 ledger changedFiles ${(n1Ledger.changedFiles ?? []).length} !== 71`);
let n1BlobMatches = 0;
const n1BlobMismatches = [];
for (const entry of n1Ledger.changedFiles) {
  try {
    const blob = gitShow(N1_TIP_COMMIT, entry.relativePath);
    if (sha256Buf(blob) === entry.sha256AfterN1) n1BlobMatches += 1;
    else n1BlobMismatches.push(entry.relativePath);
  } catch { n1BlobMismatches.push(entry.relativePath); }
}
if (n1BlobMatches !== 71 || n1BlobMismatches.length !== 0) fail(`N1 honest 71/71 blob check failed: ${n1BlobMatches}/71 mismatches=${n1BlobMismatches.slice(0, 5).join(',')}`);
verifyGitPin(runtimeCommit, N1_SUMMARY_REL, N1_SUMMARY_SHA256);
verifyGitPin(runtimeCommit, N1_MAPPING_TABLE_REL, N1_MAPPING_TABLE_SHA256);
verifyGitPin(runtimeCommit, N1_PROTECTED_MANIFEST_REL, N1_PROTECTED_MANIFEST_SHA256);
const n1Summary = JSON.parse(gitShow(runtimeCommit, N1_SUMMARY_REL).toString('utf8'));
const n1MappingTable = JSON.parse(gitShow(runtimeCommit, N1_MAPPING_TABLE_REL).toString('utf8'));
if (n1Summary.evidenceCommitSemantics?.codeCommitTestedByCleanArchive !== 'f5ef8af6e6c00016d8758fb6391feecbd040c1ee') {
  fail('N1 historical evidenceCommitSemantics.codeCommitTestedByCleanArchive was not preserved');
}
if (n1Summary.evidenceCommitSemantics?.verifyManifestCommit !== '24d1f12e9696276070af88ed668aa9cbbcd3ce52') {
  fail('N1 historical evidenceCommitSemantics.verifyManifestCommit was not preserved');
}
if (n1Ledger.u2Refresh === undefined || n1Ledger.u3Refresh === undefined
  || n1Summary.u2Refresh === undefined || n1Summary.u3Refresh === undefined) {
  fail('N1 historical u2Refresh/u3Refresh provenance missing');
}
if (n1MappingTable.summary?.totalDistinctSymbolsInventoried !== 215
  || n1MappingTable.summary?.symbolsToRenameInN1 !== 189
  || n1MappingTable.summary?.symbolsAlreadyGenericKeepName !== 26
  || n1MappingTable.summary?.collisionsAmongNewNames !== 0) {
  fail('N1 naming mapping table summary mismatch');
}

// 4) Jest expected counts from the real clean run + suite file hashes at frozen tree.
const jestRaw = loadJestJson(args);
if (jestRaw.numTotalTests !== 272 || jestRaw.numPassedTests !== 272 || jestRaw.numFailedTests !== 0) {
  fail(`Jest raw totals mismatch: total=${jestRaw.numTotalTests} passed=${jestRaw.numPassedTests} failed=${jestRaw.numFailedTests}`);
}
const rawResultByFile = new Map();
for (const tr of jestRaw.testResults || []) {
  const rel = normJestRel(tr.name);
  let passed = 0; let failed = 0; let pending = 0; let todo = 0;
  for (const a of tr.assertionResults || []) {
    if (a.status === 'passed') passed += 1;
    else if (a.status === 'failed') failed += 1;
    else if (a.status === 'pending') pending += 1;
    else if (a.status === 'todo') todo += 1;
  }
  rawResultByFile.set(rel, { total: passed + failed + pending + todo, passed, failed, pending, todo, suiteStatus: tr.status || 'unknown' });
}
const expectedSuiteFiles = EXPECTED_SUITES.map((s) => s.file).sort(utf8Compare);
const actualSuiteFiles = [...rawResultByFile.keys()].sort(utf8Compare);
if (JSON.stringify(actualSuiteFiles) !== JSON.stringify(expectedSuiteFiles)) {
  fail(`Jest raw suite set mismatch: got ${actualSuiteFiles.length} suites`);
}
const suitesWithCounts = [];
const groups = [];
let totalExpectedTests = 0; let totalExpectedSuites = 0;
for (const g of EXPECTED_GROUPS) {
  const members = EXPECTED_SUITES.filter((s) => s.group === g.name);
  const suites = [];
  let gTotal = 0; let gPassed = 0;
  for (const m of members) {
    const r = rawResultByFile.get(m.file);
    if (!r) fail(`Jest raw missing suite: ${m.file}`);
    if (r.suiteStatus !== 'passed' || r.total !== r.passed || r.failed !== 0 || r.pending !== 0 || r.todo !== 0) {
      fail(`Jest suite not clean: ${m.file} total=${r.total} passed=${r.passed} failed=${r.failed}`);
    }
    const buf = gitShow(runtimeCommit, m.file);
    const sha256 = sha256Buf(buf);
    const entry = { file: m.file, sha256, expectedTests: r.total, passed: r.passed, group: g.name };
    suites.push(r.total);
    suitesWithCounts.push(entry);
    gTotal += r.total; gPassed += r.passed;
  }
  if (gTotal !== g.expectedTotal || members.length !== g.expectedSuites) {
    fail(`Jest group ${g.name} mismatch: total=${gTotal} expected=${g.expectedTotal} suites=${members.length}/${g.expectedSuites}`);
  }
  groups.push({ name: g.name, expectedTotal: g.expectedTotal, expectedSuites: g.expectedSuites, total: gTotal, passed: gPassed, suites });
  totalExpectedTests += gTotal; totalExpectedSuites += members.length;
}
if (totalExpectedTests !== 272 || totalExpectedSuites !== 15) fail('Jest total/15-suite invariant failed');
const suitesWithCountsSorted = suitesWithCounts.slice().sort((a, b) => utf8Compare(a.file, b.file));

// All Jest test files at frozen tree (sha256 coverage beyond the 15 evidence-counted suites).
const allJestTestFiles = sortUtf8(runtimeFiles.filter((f) => /(^|\/)tests\/.*\.test\.(ts|mjs)$/u.test(f)));
const allJestTestFileEntries = allJestTestFiles.map((rel) => ({ path: rel, sha256: sha256Buf(gitShow(runtimeCommit, rel)) }));
const allJestTestFilesSha256 = sha256Text(canonicalJsonStrict(allJestTestFileEntries));
const countSemantics = 'Expected test counts are the exact executed Jest assertionResults (passed+failed+pending+todo) from a clean --runInBand --json run of the 15 evidence-counted suites; all 15 suites passed with 0 failed/pending/todo. Counts are platform-independent (Linux/macOS/Windows use the same testMatch and source; POSIX mode assertions are platformized per CD-U2-WIN32-POSIX-MODE-20261228 without changing test counts). Raw Jest JSON stays outside the repo. All other repo Jest test files are sha-pinned at the frozen tree but are outside the evidence-counted 272-test universe.';

// 5) Manifest assembly (self-excluding checksum; w2Rev8ResignInputs is a derived projection).
const computedCounts = {
  K,
  sourceCount86PlusK: sourceCount,
  derivedCount4Times86PlusK: derivedCount,
  actualSidecarTsCount: sidecarAllTsPaths.length,
  distSidecarJsCount: distJs.length,
  distAllFiles: distAll.length,
  baseSidecarTsCountWithoutLexicon: 86,
  sidecarRootTsCount: sidecarRootTsNames.length,
  sidecarRootNewTsFilesCount: newRootTs.length,
  sourceFormulaMatchesActual: sourceCount === sidecarAllTsPaths.length,
  derivedFormulaMatchesActual: derivedCount === distAll.length && distJs.length === sourceCount,
  formulaFamilyEvolution: FORMULA_FAMILY_EVOLUTION.map((p) => ({
    ...p,
    sourceMatches: p.sourceCount86PlusK === 86 + p.K,
    derivedMatches: p.derivedCount4Times86PlusK === 4 * (86 + p.K),
  })),
  formulaFamilyEvolutionNote: 'Formula family: source = 86 + K; derived = 4 * (86 + K) emitted dist files (js + d.ts + d.ts.map + js.map). Historical checkpoints 99/396 (K=13), 103/412 (K=17), 104/416 (K=18) are preserved; final freeze is K=25 => 111/444.',
};
const manifestCore = {
  schemaVersion: 'unified-lexicon-frozen-module-manifest-v1',
  status: 'final-frozen-layout-v1',
  freezeDate: '2026-12-29',
  contract: { path: CONTRACT_REL, sha256: CONTRACT_SHA256, bytes: contractBytes.length },
  contractV4Sha256: CONTRACT_SHA256,
  finalFrozenBaseCommitSha: runtimeCommit,
  gitTreeSha: runtimeTree,
  frozenRuntimeCommitSha: runtimeCommit,
  frozenRuntimeTreeSha: runtimeTree,
  baselineCommit: BASELINE_COMMIT,
  evidenceCommitSemantics: {
    status: 'runtime-tree-frozen-evidence-commit-reported-separately',
    summary: 'FREEZE-LAYOUT freezes the runtime code tree at frozenRuntimeCommitSha/frozenRuntimeTreeSha (74d09bc7/16406bed = U3 PR #430 merge main). This manifest and its verification evidence are committed in a later non-runtime evidence commit that adds only manifest/scripts/docs/whitelist/evidence; a commit can never embed its own SHA, so the final evidence commit/tree SHA is reported separately by the FREEZE-LAYOUT author in the Chief session.send report. W2 rev8 must re-sign against that reported final freeze commit/tree while verifying that the runtime/test slice remains byte-identical to frozenRuntimeTreeSha and that sidecar .ts module count stays frozen (K=25, 86+K=111, 4*(86+K)=444, root new .ts=0). PR-4/B1b MUST modify existing frozen .ts modules in-place; adding any new runtime .ts module invalidates this freeze.',
    runtimeSliceRule: 'packages/memory-runtime/src/**, packages/memory-runtime/tests/**, tests/integration/memory-extraction-b1/**, packages/opencode-plugin/** are unchanged relative to frozenRuntimeCommitSha; FREEZE-LAYOUT changes are limited to manifest/scripts/docs/whitelist/evidence.',
    finalEvidenceCommitSha: 'reported separately in Chief session.send (cannot self-embed)',
    finalEvidenceCommitTreeSha: 'reported separately in Chief session.send (cannot self-embed)',
  },
  moduleRootRule: 'All 25 new runtime .ts modules live in packages/memory-runtime/src/sidecar/evidence/lexicon/; packages/memory-runtime/src/sidecar/ root adds 0 new .ts files (45 root .ts names unchanged from baseline 5f55d1d3).',
  frozenModulePathsSorted: lexiconPaths,
  frozenModulePathsSha256,
  frozenModuleFiles: lexiconFileEntries.map((e) => ({ path: e.path, sha256: e.sha256, bytes: e.bytes })),
  frozenModuleFileSha256Array: lexiconFileEntries.map((e) => e.sha256),
  frozenModuleFilesSha256,
  manifestSha256Semantics: 'sha256(canonicalJsonStrict(manifest object with manifestSha256 and w2Rev8ResignInputs omitted)); deterministic and non-self-referential. The manifest file byte sha256 is recorded by peer evidence (w2-rev8-resign-inputs.json, freeze-layout-verification.json) and the verify runner pin.',
  sidecarRootNewTsFilesCount: newRootTs.length,
  sidecarRootTsCount: sidecarRootTsNames.length,
  sidecarRootTsNamesSorted: sidecarRootTsNames,
  sidecarRootTsNamesSha256,
  sidecarRootTsFiles: sidecarRootTsEntries.map((e) => ({ path: e.path, sha256: e.sha256 })),
  baselineSidecarRootTsCount: baselineSidecarRootTsNames.length,
  baselineSidecarRootTsNamesSha256: sha256Text(canonicalJsonStrict(baselineSidecarRootTsNames)),
  sidecarAllTsCount: sidecarAllTsPaths.length,
  sidecarAllTsPathsSha256,
  sidecarAllTsFiles: sidecarAllTsEntries.map((e) => ({ path: e.path, sha256: e.sha256 })),
  computedCounts,
  jestCounts: {
    countSemantics,
    totalExpectedTests,
    totalExpectedSuites,
    groups,
    suites: suitesWithCountsSorted,
  },
  perJestSuiteFileSha256AtFrozenTree: Object.fromEntries(suitesWithCountsSorted.map((s) => [s.file, s.sha256])),
  expectedJestCounts: {
    countSemantics,
    totalExpectedTests,
    totalExpectedSuites,
    groups,
    suites: suitesWithCountsSorted.map((s) => ({ file: s.file, expectedTests: s.expectedTests, passed: s.passed, group: s.group })),
  },
  allJestTestFilesAtFrozenTree: {
    pattern: '**/tests/**/*.test.ts and **/tests/**/*.test.mjs (repo Jest testMatch)',
    count: allJestTestFileEntries.length,
    sha256: allJestTestFilesSha256,
    files: allJestTestFileEntries,
    note: 'All repo Jest test files are sha-pinned at the frozen tree; expected test counts are signed only for the 15 evidence-counted suites (272 tests) from the real clean run. Other suites are outside this evidence slice.',
  },
  zeroChangeProtectedFiles: protectedFilesSorted,
  zeroChangeProtectedFilesSha256Array: protectedShaArray,
  zeroChangeProtectedFilesCombinedRootSha256: protectedRoot,
  zeroChangeProtectedFilesCombinedRootSha256Semantics: 'sha256(canonicalJsonStrict(zeroChangeProtectedFiles sorted by path mapped to {path, sha256}))',
  zeroChangeProtectedLedger: {
    path: ZERO_CHANGE_PROTECTED_LEDGER_REL,
    sha256: ZERO_CHANGE_PROTECTED_LEDGER_SHA256,
    count: PROTECTED_FILE_PINS.length,
    rolePolicySha256: rolePolicySha,
    integrationTestSha256: integrationSha,
    integrationTestReverseProjectionSha256: integrationReverse,
  },
  frozenDocs: FROZEN_DOCS.map(([rel, sha]) => ({ path: rel, sha256: sha })),
  fixtures: FIXTURES.map(([rel, sha]) => ({ path: rel, sha256: sha })),
  pins: PINS.map(([rel, sha]) => ({ path: rel, sha256: sha })),
  pinMigrationLedger: {
    path: N1_LEDGER_REL,
    sha256: N1_LEDGER_SHA256,
    n1Completed: true,
    changedFilesCount: (n1Ledger.changedFiles ?? []).length,
    honestN1BlobMatches: n1BlobMatches,
    honestN1BlobTotal: 71,
    n1TipCommit: N1_TIP_COMMIT,
    n1SummaryPath: N1_SUMMARY_REL,
    n1SummarySha256: N1_SUMMARY_SHA256,
    g0hExternalPinMigrationLedgerSha256FromContractManifest: G0H_PIN_MIGRATION_LEDGER_SHA256,
    n1ProtectedManifestPath: N1_PROTECTED_MANIFEST_REL,
    n1ProtectedManifestSha256: N1_PROTECTED_MANIFEST_SHA256,
    note: 'In-repo N1-completed pin/naming migration ledger (71 changedFiles, sha256AfterN1 71/71 match N1 tip ca48adbe git blobs, u2Refresh/u3Refresh and historical evidenceCommitSemantics preserved). The external G0-H/pin-migration-ledger.json is recorded by the frozen contract manifest digest 7ca04a98…; it is not a repo file.',
  },
  pinMigrationLedgerSha256: N1_LEDGER_SHA256,
  pinMigrationLedgerPath: N1_LEDGER_REL,
  namingMappingTableSha256: N1_MAPPING_TABLE_SHA256,
  namingMappingTablePath: N1_MAPPING_TABLE_REL,
  namingMappingTableSummary: {
    totalDistinctSymbolsInventoried: n1MappingTable.summary.totalDistinctSymbolsInventoried,
    symbolsToRenameInN1: n1MappingTable.summary.symbolsToRenameInN1,
    symbolsAlreadyGenericKeepName: n1MappingTable.summary.symbolsAlreadyGenericKeepName,
    collisionsAmongNewNames: n1MappingTable.summary.collisionsAmongNewNames,
  },
  n1HonestHistory: {
    ledgerPath: N1_LEDGER_REL,
    ledgerSha256: N1_LEDGER_SHA256,
    summaryPath: N1_SUMMARY_REL,
    summarySha256: N1_SUMMARY_SHA256,
    changedFilesCount: 71,
    honestN1BlobMatches: n1BlobMatches,
    n1TipCommit: N1_TIP_COMMIT,
    historicalEvidenceCommitSemanticsPreserved: true,
    u2RefreshPreserved: true,
    u3RefreshPreserved: true,
  },
  postFreezeRuntimeGuard: {
    rule: 'After FREEZE-LAYOUT: new runtime .ts modules = 0. PR-4/B1b EvidenceSegmenterPort and default adapter MUST be placed in-place inside already-frozen existing .ts modules. K=25, 86+K=111, 4*(86+K)=444, sidecar root .ts=45 and sidecarRootNewTsFilesCount=0 are frozen for W2 rev8.',
    frozenSidecarTsCount: sidecarAllTsPaths.length,
    frozenSidecarAllTsPathsSha256: sidecarAllTsPathsSha256,
    frozenSidecarAllTsFiles: sidecarAllTsEntries.map((e) => ({ path: e.path, sha256: e.sha256 })),
    frozenModuleManifestPath: MANIFEST_REL,
  },
  historicalNote: 'scripts/evidence/frozen-module-manifest.preview.json remains a historical U3/pre-freeze input (temporary K=25 recorded before FREEZE-LAYOUT); it is NOT the final layout authority. This formal manifest supersedes it for layout/counts freeze; historical U1/U2/U3 reports keep their temporary-phase descriptions and are reconciled in freeze-layout-verification.json.',
};
const manifestSelfSha = canonicalManifestSelfSha(manifestCore);

const w2Item1 = {
  finalFrozenBaseCommitSha: runtimeCommit,
  gitTreeSha: runtimeTree,
  frozenRuntimeCommitSha: runtimeCommit,
  frozenRuntimeTreeSha: runtimeTree,
  evidenceCommitSemantics: {
    runtimeTreeFrozenAtCommit: runtimeCommit,
    runtimeTreeFrozenAtTree: runtimeTree,
    finalEvidenceCommit: 'reported separately by Chief session.send; cannot self-embed; W2 rev8 must verify runtime slice unchanged vs frozenRuntimeTreeSha',
  },
};
const w2Item2 = {
  frozenModulePathsSorted: lexiconPaths,
  frozenModuleFileSha256Array: lexiconFileEntries.map((e) => e.sha256),
  frozenModulePathsSha256,
  frozenModuleFilesSha256,
  manifestSha256: manifestSelfSha,
};
const w2Item3 = {
  sidecarRootNewTsFilesCount: newRootTs.length,
  sidecarRootTsCount: sidecarRootTsNames.length,
  sidecarRootTsNamesSorted: sidecarRootTsNames,
  sidecarRootTsNamesSha256,
  baselineSidecarRootTsCount: baselineSidecarRootTsNames.length,
};
const w2Item4 = { ...computedCounts };
const w2Item5 = {
  perJestSuiteFileSha256AtFrozenTree: Object.fromEntries(suitesWithCountsSorted.map((s) => [s.file, s.sha256])),
  expectedJestCounts: {
    totalExpectedTests,
    totalExpectedSuites,
    countSemantics,
    groups,
    suites: suitesWithCountsSorted.map((s) => ({ file: s.file, expectedTests: s.expectedTests, group: s.group })),
  },
  allJestTestFilesAtFrozenTreeCount: allJestTestFileEntries.length,
  allJestTestFilesAtFrozenTreeSha256: allJestTestFilesSha256,
};
const w2Item6 = {
  zeroChangeProtectedFilesSha256Array: protectedShaArray,
  zeroChangeProtectedFilesCombinedRootSha256: protectedRoot,
  zeroChangeProtectedFiles: protectedFilesSorted.map((p) => ({ path: p.path, sha256: p.sha256 })),
};
const w2Item7 = {
  contractV4Sha256: CONTRACT_SHA256,
  contractV4Path: CONTRACT_REL,
  contractV4Bytes: contractBytes.length,
};
const w2Item8 = {
  pinMigrationLedgerSha256: N1_LEDGER_SHA256,
  pinMigrationLedgerPath: N1_LEDGER_REL,
  namingMappingTableSha256: N1_MAPPING_TABLE_SHA256,
  namingMappingTablePath: N1_MAPPING_TABLE_REL,
};
const w2Rev8ResignInputs = {
  schemaVersion: 'w2-rev8-resign-inputs-v1',
  manifestSha256: manifestSelfSha,
  item1_finalFrozenCommitAndTree: w2Item1,
  item2_frozenModulePathsAndHashes: w2Item2,
  item3_sidecarRootProof: w2Item3,
  item4_computedCounts: w2Item4,
  item5_jestSuiteHashesAndExpectedCounts: w2Item5,
  item6_zeroChangeProtectedFiles: w2Item6,
  item7_contractV4: w2Item7,
  item8_n1PinMigrationLedgerAndMappingTable: w2Item8,
};

manifestCore.manifestSha256 = manifestSelfSha;
manifestCore.w2Rev8ResignInputs = w2Rev8ResignInputs;

fs.mkdirSync(path.dirname(args.out), { recursive: true });
fs.writeFileSync(args.out, `${JSON.stringify(manifestCore, null, 2)}\n`, 'utf8');
const manifestFileSha = sha256File(args.out);

// Deterministic external convenience copy: all top-level fields derive from the
// frozen manifest. There is deliberately NO generation-time HEAD field
// (headCommitAtGeneration was removed per G1 P2-1) so regenerating from any
// commit yields byte-identical manifest + w2 files (same frozen runtime tree).
const w2External = {
  schemaVersion: 'w2-rev8-resign-inputs-v1',
  status: 'final-frozen-layout-v1',
  freezeDate: '2026-12-29',
  frozenModuleManifestPath: MANIFEST_REL,
  frozenModuleManifestFileSha256: manifestFileSha,
  manifestSha256: manifestSelfSha,
  manifestSha256Semantics: manifestCore.manifestSha256Semantics,
  generatedFromRuntimeCommitSha: runtimeCommit,
  generatedFromRuntimeTreeSha: runtimeTree,
  ...w2Rev8ResignInputs,
};
w2External.manifestSha256 = manifestSelfSha;
fs.mkdirSync(path.dirname(args.w2Out), { recursive: true });
fs.writeFileSync(args.w2Out, `${JSON.stringify(w2External, null, 2)}\n`, 'utf8');
const w2FileSha = sha256File(args.w2Out);

console.log(JSON.stringify({
  pass: true,
  manifestPath: path.relative(ROOT, args.out),
  manifestFileSha256: manifestFileSha,
  manifestSha256: manifestSelfSha,
  w2InputsPath: path.relative(ROOT, args.w2Out),
  w2InputsFileSha256: w2FileSha,
  frozenRuntimeCommitSha: runtimeCommit,
  frozenRuntimeTreeSha: runtimeTree,
  K,
  sourceCount86PlusK: sourceCount,
  derivedCount4Times86PlusK: derivedCount,
  sidecarRootTsCount: sidecarRootTsNames.length,
  sidecarRootNewTsFilesCount: newRootTs.length,
  allJestTestFilesCount: allJestTestFileEntries.length,
  expectedJestTests: totalExpectedTests,
  expectedJestSuites: totalExpectedSuites,
  n1HonestBlobMatches: n1BlobMatches,
}, null, 2));
