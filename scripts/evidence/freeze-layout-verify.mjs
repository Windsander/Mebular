#!/usr/bin/env node
// FREEZE-LAYOUT independent verifier for the formal frozen module manifest.
// Recomputes hashes/counts/paths/protected boundary/N1 honest history from git
// objects and the real tree; writes docs/design/0.4.0-unified-lexicon/freeze-layout/freeze-layout-verification.json.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FREEZE_DIR = 'docs/design/0.4.0-unified-lexicon/freeze-layout';
const MANIFEST_REL = `${FREEZE_DIR}/frozen-module-manifest.json`;
const W2_REL = `${FREEZE_DIR}/w2-rev8-resign-inputs.json`;
const VERIFICATION_REL = `${FREEZE_DIR}/freeze-layout-verification.json`;
const BASELINE_COMMIT = '5f55d1d39636114cbca6a3cadbd0eb158008237b';
const N1_TIP_COMMIT = 'ca48adbe4a2a6682ba98ed07ca053c680389cdb7';
const RUNTIME_COMMIT_PIN = '74d09bc7917e5aa86a1c01aae56782c8f65e1791';
const RUNTIME_TREE_PIN = '16406bed283286c311e04d8c60c6ba330c39af3a';
const CONTRACT_SHA = '9878b3ad7df7aacab9129a0726dcf1c7967aa8a0bc06b01dfcfdb73790cb79e8';
const CONTRACT_BYTES = 188621;
const FROZEN_DOC_PINS = Object.freeze([
  ['docs/design/0.4.0-unified-lexicon/W1-evidence-unified-lexicon-contract-v4-final.md', CONTRACT_SHA],
  ['docs/design/0.4.0-unified-lexicon/W1-evidence-unified-lexicon-contract-v4.manifest.json', '22da72a6123799dbbb41a1e7b78ce803aaf0365bc83042fee4958e2a7596bdc8'],
  ['docs/design/0.4.0-unified-lexicon/canonical-artifacts-ledger.json', '5e0a4dad589202937e779ff262f5f074223f3bd03ff3ae06f09b11f67713ecff'],
  ['docs/design/0.4.0-unified-lexicon/G0-FORMAL-FREEZE-RECORD-20261225.json', '2858ccfffd0f91a3d22014397f8567d5ee24261c1aae580c8e288e0356f38627'],
]);
const FIXTURE_PINS = Object.freeze([
  ['tests/fixtures/memory-extraction-b1/b1-r12-redaction-b1-rules-1.json', 'fa70430fe7b29293a89d7c04879dd38e50a367819e26970391ac03efb018208c'],
  ['tests/fixtures/memory-extraction-b1/b1-r10-tuple-allowlist-v1.json', '38805d3b2fde314208cc77b1dc6a14b5e6a05fa6c8dd64d66f5fd2a2b8ae944e'],
  ['tests/fixtures/memory-extraction-b1/b1-r10-normalization-vectors.json', 'dd3562e1b387750728a34f7980ce83e4657f2ea980e23477d6055b9b9f6429ae'],
  ['tests/fixtures/memory-extraction-b1/b1-r10-hmac-canonical-vectors.json', '0cc3db1a4788cb5dc31e59a47f4f46f3a849cae95c0dd888b72442f5277b2cd9'],
]);
const PACKAGE_PINS = Object.freeze([
  ['packages/memory-runtime/package.json', '2c59aba5c3b4acca989658569c2e07ea7d329c04c514239d4f40ce88e55ad699'],
  ['package-lock.json', '3d92ee42fa7594f2d0773cf45bd8f3cf523cd6548ea10840b64425c7a5b5de4c'],
  ['.github/workflows/ci.yml', '16ad03052945a8d19fe91db3c67c26680fa8922f7aae4d584af77a112c4c9bc7'],
]);
const PROTECTED_PINS_SORTED_BY_PATH = Object.freeze([
  ['packages/memory-runtime/src/sidecar/atomic-json.ts', '087ba0b8c76332eb236a9bffa473a7187574e2c721950a8a3ed5bd4a75658764'],
  ['packages/memory-runtime/src/sidecar/b1-release-gate.ts', '1210a241b8a05f771f63eaebe23ba53e4368fa185f1dfb86c6f01e79bc4e26ba'],
  ['packages/memory-runtime/src/sidecar/model-tuple.ts', '1fea0a3c899e4dc78181336c5f42c0700c4e01ea17d01d242f1d100619b3f767'],
  ['packages/memory-runtime/src/sidecar/normalization.ts', '301d2beaf52aa498f6e476ec691190d4db492b49ba068ae92d62300dbbd3c3d0'],
  ['packages/memory-runtime/src/sidecar/provenance-attestation.ts', '3c6310eb456484e4ff481d21ca25bf5fffea59e14ed9a2cba0ca28679296a025'],
  ['packages/memory-runtime/src/sidecar/role-policy.ts', '29cf26ad45c99774b5b49e0925a58e1331012b4846e02ed4be6829d2247b5b34'],
  ['packages/memory-runtime/src/sidecar/supersede-policy.ts', 'ec324fab93bd5882d23dbc4f7d2b9bb5ecd5dea51324a5238da54a73cf0e11e6'],
  ['packages/memory-runtime/src/sidecar/trust-score.ts', 'c6ba06afefff5e4f3c9dfda2d6c7b91051525de1552756637c4143e143e1bb22'],
  ['tests/integration/memory-extraction-b1/b1-pr2-integration.test.mjs', '3fa9bf2b626c6044fac1f0a845a147ebdf622a6daeb92393dc1e29be276b85b2'],
  ['tests/mcp/memory-capability-ab.test.mjs', '44d9e9c0a6e06b9a86f6cdb1100a1c4dc1dad653c5c9e2bd5ab284ec7edeb18a'],
]);
const PROTECTED_LEDGER_SHA = '82e6c0479b715028f803f43328377e33d992257dee17797cc762c8bd310c41ea';
const N1_LEDGER_SHA = 'e29d9642a6aefdec50d9cbb3daacde3d4134b14dbe79874ec81fff9d2008e39b';
const N1_SUMMARY_SHA = '7f0bf6f0f42adf282fa0c608bebb6861620f3379321802317564ae0c573c95e9';
const N1_MAPPING_SHA = '32d95a704a1aa5ed6da6c72db54c6f2c344d0d03e58146ebbadc6ac654ec38c6';
const N1_MAPPING_PATH = 'scripts/evidence/n1-naming-mapping-table.json';
const N1_LEDGER_PATH = 'docs/design/0.4.0-unified-lexicon/n1/naming-migration-ledger.json';
const N1_SUMMARY_PATH = 'docs/design/0.4.0-unified-lexicon/n1/n1-verification-summary.json';
const N1_PROTECTED_MANIFEST_PATH = 'scripts/evidence/n1-protected-manifest.mjs';
const N1_PROTECTED_MANIFEST_SHA = 'f4cbdd5760ac23fbcf9a064cc00d0bd3ec1a6fbf928fcccd8f50042d1ca52e5f';
const G0H_PIN_LEDGER_SHA = '7ca04a9801b56a130cd9602f2bde180a3c46d1f3f3a806916f079143140a1421';
const EXPECTED_GROUP_TOTALS = Object.freeze({
  'existing-u1-n1-evidence-7-suites': 175,
  'u2-control-plane-and-perf-suites': 20,
  'u3-self-learning-suites': 39,
  'verify-runner': 11,
  'integration-memory-extraction-b1': 27,
});

function fail(msg) { throw new Error(`freeze-layout-verify: ${msg}`); }
function sha256Buf(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function sha256File(relOrAbs) {
  const abs = path.isAbsolute(relOrAbs) ? relOrAbs : path.join(ROOT, relOrAbs);
  return sha256Buf(fs.readFileSync(abs));
}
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
function git(args, opts = {}) {
  return execFileSync('git', args, { cwd: ROOT, encoding: opts.encoding ?? 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: opts.stdio ?? ['ignore', 'pipe', 'pipe'] });
}
function gitRefExists(ref) {
  try { git(['cat-file', '-e', ref]); return true; } catch { return false; }
}
function gitShow(commit, rel) {
  return git(['show', `${commit}:${rel}`], { encoding: 'buffer' });
}
function gitLsTreeFiles(commit) {
  return git(['ls-tree', '-r', '-z', '--name-only', commit]).split('\0').filter(Boolean);
}
function walkFiles(dir, prefix = '') {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return sortUtf8(out);
}
function selfSha(manifest) {
  const copy = { ...manifest };
  delete copy.manifestSha256;
  delete copy.w2Rev8ResignInputs;
  return sha256Text(canonicalJsonStrict(copy));
}

const checks = [];
const check = (id, pass, detail = null) => checks.push({ id, pass: Boolean(pass), detail });
const errors = [];

const CLI_ARGS = process.argv.slice(2);
let WRITE_MODE = false;
for (const arg of CLI_ARGS) {
  if (arg === '--write') WRITE_MODE = true;
  else fail(`unknown argument: ${arg} (supported: --write)`);
}

const manifestAbs = path.join(ROOT, MANIFEST_REL);
if (!fs.existsSync(manifestAbs)) fail(`formal frozen manifest missing: ${MANIFEST_REL}`);
const manifestBytes = fs.readFileSync(manifestAbs);
const manifestFileSha = sha256Buf(manifestBytes);
let manifest;
try { manifest = JSON.parse(manifestBytes.toString('utf8')); } catch (e) { fail(`manifest invalid JSON: ${String(e?.message ?? e)}`); }
const computedSelfSha = selfSha(manifest);
const gitHistoryAvailable = gitRefExists(`${RUNTIME_COMMIT_PIN}^{commit}`);
const baselineAvailable = gitRefExists(`${BASELINE_COMMIT}^{commit}`);
const n1TipAvailable = gitRefExists(`${N1_TIP_COMMIT}^{commit}`);
// P2-2: full git history is mandatory; never silently degrade to structural-only checks.
if (!gitHistoryAvailable || !baselineAvailable || !n1TipAvailable) {
  fail(`REQUIRED_GIT_HISTORY_OBJECTS_MISSING: frozenRuntimeCommit=${gitHistoryAvailable} baseline5f55d1d3=${baselineAvailable} n1TipCa48adbe=${n1TipAvailable} (run freeze-layout-verify with full git history; fail-closed)`);
}
if (manifest.frozenRuntimeCommitSha !== RUNTIME_COMMIT_PIN || manifest.gitTreeSha !== RUNTIME_TREE_PIN) {
  // Check 2 reports the detailed failure; this also keeps git object lookup pinned.
  errors.push('manifest runtime commit/tree pin mismatch');
}

// ---- Check 1: schema/stage/date/self hash ----
{
  const ok = manifest.schemaVersion === 'unified-lexicon-frozen-module-manifest-v1'
    && manifest.status === 'final-frozen-layout-v1'
    && manifest.freezeDate === '2026-12-29'
    && manifest.contractV4Sha256 === CONTRACT_SHA
    && manifest.contract?.sha256 === CONTRACT_SHA
    && manifest.contract?.bytes === CONTRACT_BYTES
    && manifest.manifestSha256 === computedSelfSha
    && typeof manifest.manifestSha256Semantics === 'string'
    && manifest.evidenceCommitSemantics?.status === 'runtime-tree-frozen-evidence-commit-reported-separately'
    && manifest.w2Rev8ResignInputs?.manifestSha256 === computedSelfSha;
  check('manifest-status-final-self-hash-and-contract-sha', ok, {
    status: manifest.status,
    freezeDate: manifest.freezeDate,
    manifestSha256: manifest.manifestSha256,
    recomputedManifestSha256: computedSelfSha,
    manifestFileSha256: manifestFileSha,
    contractV4Sha256: manifest.contractV4Sha256,
  });
  if (!ok) errors.push('manifest self-hash/status/contract check failed');
}

// ---- Check 2: frozen runtime commit/tree semantics ----
{
  const commitOk = manifest.finalFrozenBaseCommitSha === RUNTIME_COMMIT_PIN
    && manifest.frozenRuntimeCommitSha === RUNTIME_COMMIT_PIN
    && manifest.gitTreeSha === RUNTIME_TREE_PIN
    && manifest.frozenRuntimeTreeSha === RUNTIME_TREE_PIN
    && manifest.evidenceCommitSemantics?.runtimeSliceRule?.includes('packages/memory-runtime/src/**')
    && typeof manifest.evidenceCommitSemantics?.summary === 'string'
    && typeof manifest.evidenceCommitSemantics?.finalEvidenceCommitSha === 'string';
  let gitTreeMatches = null;
  if (gitHistoryAvailable) {
    gitTreeMatches = git(['rev-parse', `${manifest.frozenRuntimeCommitSha}^{tree}`]).trim() === manifest.frozenRuntimeTreeSha;
    if (!gitTreeMatches) errors.push('frozen runtime tree sha mismatch vs git');
  }
  check('frozen-runtime-commit-tree-and-evidence-semantics', commitOk && (gitTreeMatches === null || gitTreeMatches === true), {
    finalFrozenBaseCommitSha: manifest.finalFrozenBaseCommitSha,
    gitTreeSha: manifest.gitTreeSha,
    frozenRuntimeCommitSha: manifest.frozenRuntimeCommitSha,
    frozenRuntimeTreeSha: manifest.frozenRuntimeTreeSha,
    gitHistoryAvailable,
    gitTreeMatches,
    evidenceCommitSemantics: manifest.evidenceCommitSemantics,
  });
}

// ---- Check 3/4/5: modules, UTF-8 sort, K=25, hashes, sidecar root 45 & zero new .ts ----
const lexiconDir = path.join(ROOT, 'packages/memory-runtime/src/sidecar/evidence/lexicon');
const fsLexiconNames = sortUtf8(fs.readdirSync(lexiconDir).filter((f) => f.endsWith('.ts')));
const manifestPaths = manifest.frozenModulePathsSorted ?? [];
const manifestNames = manifestPaths.map((p) => p.split('/').pop());
{
  const strictSortedPaths = JSON.stringify(manifestPaths) === JSON.stringify(sortUtf8(manifestPaths));
  const strictSortedNames = JSON.stringify(fsLexiconNames) === JSON.stringify(sortUtf8(fsLexiconNames));
  const allUnderLexicon = manifestPaths.every((p) => p.startsWith('packages/memory-runtime/src/sidecar/evidence/lexicon/') && p.endsWith('.ts'));
  const exactSet = manifestPaths.length === 25
    && JSON.stringify(manifestNames) === JSON.stringify(fsLexiconNames)
    && fsLexiconNames.length === 25;
  const moduleFiles = manifest.frozenModuleFiles ?? [];
  const filesShaOk = moduleFiles.length === 25
    && moduleFiles.every((f) => fs.existsSync(path.join(ROOT, f.path)) && sha256File(f.path) === f.sha256)
    && JSON.stringify(moduleFiles.map((f) => f.path)) === JSON.stringify(manifestPaths);
  let gitShaOk = null;
  if (gitHistoryAvailable) {
    gitShaOk = moduleFiles.every((f) => sha256Buf(gitShow(manifest.frozenRuntimeCommitSha, f.path)) === f.sha256);
    if (!gitShaOk) errors.push('frozen module git blob sha mismatch');
  }
  const pathsSha = sha256Text(canonicalJsonStrict(manifestPaths));
  const filesSha = sha256Text(canonicalJsonStrict(moduleFiles.map((f) => ({ path: f.path, sha256: f.sha256 }))));
  const ok = strictSortedPaths && strictSortedNames && allUnderLexicon && exactSet && filesShaOk
    && (gitShaOk === null || gitShaOk === true)
    && manifest.frozenModulePathsSha256 === pathsSha
    && manifest.frozenModuleFilesSha256 === filesSha
    && JSON.stringify(manifest.frozenModuleFileSha256Array) === JSON.stringify(moduleFiles.map((f) => f.sha256));
  check('frozen-lexicon-k25-paths-strict-utf8-sort-and-sha256', ok, {
    K: manifestPaths.length,
    strictSortedPaths,
    allUnderLexicon,
    exactSetMatchesFilesystem: exactSet,
    filesShaOk,
    gitShaOk,
    frozenModulePathsSha256: manifest.frozenModulePathsSha256,
    recomputedPathsSha256: pathsSha,
    frozenModuleFilesSha256: manifest.frozenModuleFilesSha256,
    recomputedFilesSha256: filesSha,
    manifestFileSha256: manifestFileSha,
  });
  if (!ok) errors.push('lexicon K=25 layout/hash check failed');
}
{
  const sidecarRoot = path.join(ROOT, 'packages/memory-runtime/src/sidecar');
  const fsRootTsNames = sortUtf8(fs.readdirSync(sidecarRoot).filter((f) => f.endsWith('.ts')));
  const namesSha = sha256Text(canonicalJsonStrict(fsRootTsNames));
  const rootEntries = manifest.sidecarRootTsFiles ?? [];
  const expectedRootPaths = fsRootTsNames.map((n) => `packages/memory-runtime/src/sidecar/${n}`);
  const rootEntryPaths = rootEntries.map((e) => e.path);
  const rootEntrySetOk = rootEntries.length === 45
    && new Set(rootEntryPaths).size === 45
    && JSON.stringify([...rootEntryPaths].sort(utf8Compare)) === JSON.stringify([...expectedRootPaths].sort(utf8Compare))
    && rootEntries.every((e) => /^packages\/memory-runtime\/src\/sidecar\/[^/]+\.ts$/u.test(e.path));
  const rootEntryShaOk = rootEntrySetOk
    && rootEntries.every((e) => sha256File(e.path) === e.sha256);
  const fsSidecarAllTs = walkFiles(sidecarRoot).filter((f) => f.endsWith('.ts')).map((f) => `packages/memory-runtime/src/sidecar/${f}`);
  const manifestSidecarAll = manifest.postFreezeRuntimeGuard?.frozenSidecarAllTsFiles ?? [];
  const allTsMatch = fsSidecarAllTs.length === 111
    && manifestSidecarAll.length === 111
    && JSON.stringify(sortUtf8(fsSidecarAllTs)) === JSON.stringify(sortUtf8(manifestSidecarAll.map((f) => f.path)))
    && manifestSidecarAll.every((e) => sha256File(e.path) === e.sha256);
  const allPathsSha = sha256Text(canonicalJsonStrict(sortUtf8(fsSidecarAllTs)));
  let baselineNoNew = null;
  if (baselineAvailable) {
    const baselineRoot = sortUtf8(gitLsTreeFiles(BASELINE_COMMIT)
      .filter((f) => /^packages\/memory-runtime\/src\/sidecar\/[^/]+\.ts$/u.test(f))
      .map((f) => f.split('/').pop()));
    baselineNoNew = JSON.stringify(baselineRoot) === JSON.stringify(fsRootTsNames)
      && fsRootTsNames.filter((n) => !baselineRoot.includes(n)).length === 0;
    if (!baselineNoNew) errors.push('sidecar root .ts set differs from baseline');
  }
  let sidecarAllTsSetMatchesRuntimeCommit = null;
  if (gitHistoryAvailable) {
    const runtimeSidecarTs = sortUtf8(gitLsTreeFiles(manifest.frozenRuntimeCommitSha)
      .filter((f) => f.startsWith('packages/memory-runtime/src/sidecar/') && f.endsWith('.ts')));
    sidecarAllTsSetMatchesRuntimeCommit = JSON.stringify(runtimeSidecarTs) === JSON.stringify(sortUtf8(fsSidecarAllTs));
    if (!sidecarAllTsSetMatchesRuntimeCommit) errors.push('sidecar .ts set differs from frozen runtime commit');
  }
  const ok = fsRootTsNames.length === 45
    && manifest.sidecarRootTsCount === 45
    && manifest.sidecarRootNewTsFilesCount === 0
    && JSON.stringify(manifest.sidecarRootTsNamesSorted) === JSON.stringify(fsRootTsNames)
    && manifest.sidecarRootTsNamesSha256 === namesSha
    && rootEntryShaOk
    && (baselineNoNew === null || baselineNoNew === true)
    && allTsMatch
    && manifest.sidecarAllTsCount === 111
    && manifest.sidecarAllTsPathsSha256 === allPathsSha
    && (sidecarAllTsSetMatchesRuntimeCommit === null || sidecarAllTsSetMatchesRuntimeCommit === true)
    && manifest.computedCounts?.sidecarRootNewTsFilesCount === 0;
  check('sidecar-root-45-zero-new-ts-and-all-111-sidecar-ts-unchanged', ok, {
    sidecarRootTsCount: fsRootTsNames.length,
    sidecarRootNewTsFilesCount: manifest.sidecarRootNewTsFilesCount,
    sidecarRootTsNamesSha256: namesSha,
    rootEntrySetOk,
    rootEntryShaOk,
    rootEntryPathsUniqueCount: new Set(rootEntryPaths).size,
    baselineNoNew,
    sidecarAllTsCount: fsSidecarAllTs.length,
    sidecarAllTsPathsSha256: allPathsSha,
    sidecarAllTsSetMatchesRuntimeCommit,
    gitHistoryAvailable,
  });
  if (!ok) errors.push('sidecar root 45 / 111 sidecar ts check failed');
}

// ---- Check 6/7: counts, formula family, dist inventory ----
{
  const cc = manifest.computedCounts ?? {};
  const distDir = path.join(ROOT, 'packages/memory-runtime/dist/sidecar');
  const distAll = walkFiles(distDir);
  const distJs = distAll.filter((f) => f.endsWith('.js'));
  const expectedDist = [];
  const sidecarRoot = path.join(ROOT, 'packages/memory-runtime/src/sidecar');
  const sidecarAllTsRel = walkFiles(sidecarRoot).filter((f) => f.endsWith('.ts'));
  for (const rel of sidecarAllTsRel) {
    const base = rel.replace(/\.ts$/u, '');
    expectedDist.push(`${base}.js`, `${base}.d.ts`, `${base}.d.ts.map`, `${base}.js.map`);
  }
  const distSetOk = JSON.stringify(distAll) === JSON.stringify(sortUtf8(expectedDist));
  const countsOk = cc.K === 25
    && cc.sourceCount86PlusK === 111
    && cc.derivedCount4Times86PlusK === 444
    && cc.actualSidecarTsCount === 111
    && cc.distSidecarJsCount === 111
    && cc.distAllFiles === 444
    && cc.baseSidecarTsCountWithoutLexicon === 86
    && cc.sidecarRootTsCount === 45
    && cc.sidecarRootNewTsFilesCount === 0
    && cc.sourceFormulaMatchesActual === true
    && cc.derivedFormulaMatchesActual === true
    && 86 + 25 === 111
    && 4 * (86 + 25) === 444
    && distAll.length === 444
    && distJs.length === 111
    && distSetOk
    && Array.isArray(cc.formulaFamilyEvolution)
    && cc.formulaFamilyEvolution.length >= 5;
  const familyOk = countsOk && cc.formulaFamilyEvolution.every((p) => p.sourceCount86PlusK === 86 + p.K && p.derivedCount4Times86PlusK === 4 * (86 + p.K) && p.sourceMatches === true && p.derivedMatches === true)
    && cc.formulaFamilyEvolution.some((p) => p.K === 13 && p.sourceCount86PlusK === 99 && p.derivedCount4Times86PlusK === 396)
    && cc.formulaFamilyEvolution.some((p) => p.K === 17 && p.sourceCount86PlusK === 103 && p.derivedCount4Times86PlusK === 412)
    && cc.formulaFamilyEvolution.some((p) => p.K === 18 && p.sourceCount86PlusK === 104 && p.derivedCount4Times86PlusK === 416)
    && cc.formulaFamilyEvolution.some((p) => p.K === 25 && p.sourceCount86PlusK === 111 && p.derivedCount4Times86PlusK === 444);
  check('computed-counts-k25-111-444-dist-444-root45-and-formula-family', familyOk && distSetOk, {
    computedCounts: {
      K: cc.K,
      sourceCount86PlusK: cc.sourceCount86PlusK,
      derivedCount4Times86PlusK: cc.derivedCount4Times86PlusK,
      actualSidecarTsCount: cc.actualSidecarTsCount,
      distSidecarJsCount: cc.distSidecarJsCount,
      distAllFiles: cc.distAllFiles,
      sidecarRootTsCount: cc.sidecarRootTsCount,
      sidecarRootNewTsFilesCount: cc.sidecarRootNewTsFilesCount,
    },
    actualDistJsCount: distJs.length,
    actualDistAllCount: distAll.length,
    distSetOk,
    formulaFamilyOk: familyOk,
  });
  if (!(familyOk && distSetOk)) errors.push('computed counts / dist inventory check failed');
}

// ---- Check 8: Jest suite shas and exact counts 272 / 15 ----
{
  const suiteMap = manifest.perJestSuiteFileSha256AtFrozenTree ?? {};
  const expected = manifest.expectedJestCounts ?? {};
  const jestCounts = manifest.jestCounts ?? {};
  const suites = expected.suites ?? [];
  const files = Object.keys(suiteMap).sort(utf8Compare);
  const total = suites.reduce((a, s) => a + s.expectedTests, 0);
  const byGroup = {};
  for (const s of suites) byGroup[s.group] = (byGroup[s.group] ?? 0) + s.expectedTests;
  const groupsOk = Object.entries(EXPECTED_GROUP_TOTALS).every(([k, v]) => byGroup[k] === v);
  const suitesOk = suites.length === 15 && files.length === 15
    && JSON.stringify(files) === JSON.stringify(suites.map((s) => s.file).sort(utf8Compare))
    && groupsOk && total === 272
    && expected.totalExpectedTests === 272 && expected.totalExpectedSuites === 15
    && jestCounts.totalExpectedTests === 272 && jestCounts.totalExpectedSuites === 15
    && typeof expected.countSemantics === 'string' && expected.countSemantics.length > 40;
  const fileShasOk = files.every((f) => {
    const actual = sha256File(f);
    const gitOk = gitHistoryAvailable ? sha256Buf(gitShow(manifest.frozenRuntimeCommitSha, f)) === suiteMap[f] : true;
    return actual === suiteMap[f] && gitOk;
  });
  const allJest = manifest.allJestTestFilesAtFrozenTree ?? {};
  const allJestOk = allJest.count === allJest.files?.length
    && allJest.sha256 === sha256Text(canonicalJsonStrict(allJest.files))
    && allJest.files.every((f) => sha256File(f.path) === f.sha256)
    && allJest.count >= 15;
  let allJestGitCount = null;
  if (gitHistoryAvailable) {
    const runtimeJest = sortUtf8(gitLsTreeFiles(manifest.frozenRuntimeCommitSha).filter((f) => /(^|\/)tests\/.*\.test\.(ts|mjs)$/u.test(f)));
    allJestGitCount = runtimeJest.length === allJest.count
      && JSON.stringify(runtimeJest) === JSON.stringify(allJest.files.map((f) => f.path));
    if (!allJestGitCount) errors.push('all Jest test file inventory mismatch vs frozen tree');
  }
  const ok = suitesOk && fileShasOk && allJestOk && (allJestGitCount === null || allJestGitCount === true);
  check('jest-15-evidence-suites-272-tests-sha-and-cross-platform-counts', ok, {
    totalExpectedTests: total,
    totalExpectedSuites: suites.length,
    groupTotals: byGroup,
    fileShasOk,
    allJestTestFilesCount: allJest.count,
    allJestTestFilesSha256: allJest.sha256,
    allJestGitCount,
    countSemantics: expected.countSemantics,
  });
  if (!ok) errors.push('Jest suite sha/count check failed');
}

// ---- Check 9: protected files, frozen docs, fixtures, pins, contract ----
{
  const protFiles = manifest.zeroChangeProtectedFiles ?? [];
  const protOk = protFiles.length === 10
    && JSON.stringify(protFiles.map((p) => [p.path, p.sha256])) === JSON.stringify(PROTECTED_PINS_SORTED_BY_PATH)
    && protFiles.every((p) => sha256File(p.path) === p.sha256);
  const root = sha256Text(canonicalJsonStrict(protFiles.map((p) => ({ path: p.path, sha256: p.sha256 }))));
  const ledgerSha = sha256File('scripts/evidence/zero-change-protected-files.json');
  const ledgerJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/evidence/zero-change-protected-files.json'), 'utf8'));
  const ledgerOk = ledgerSha === PROTECTED_LEDGER_SHA
    && Array.isArray(ledgerJson.files) && ledgerJson.files.length === 10
    && manifest.zeroChangeProtectedLedger?.sha256 === PROTECTED_LEDGER_SHA
    && manifest.zeroChangeProtectedLedger?.count === 10;
  const shasArrayOk = JSON.stringify(manifest.zeroChangeProtectedFilesSha256Array) === JSON.stringify(protFiles.map((p) => p.sha256));
  const rootOk = manifest.zeroChangeProtectedFilesCombinedRootSha256 === root
    && typeof manifest.zeroChangeProtectedFilesCombinedRootSha256Semantics === 'string';
  const docsOk = FROZEN_DOC_PINS.every(([rel, sha]) => sha256File(rel) === sha)
    && manifest.frozenDocs?.length === 4
    && manifest.frozenDocs.every((d) => sha256File(d.path) === d.sha256)
    && manifest.contractV4Sha256 === CONTRACT_SHA
    && fs.readFileSync(path.join(ROOT, FROZEN_DOC_PINS[0][0])).length === CONTRACT_BYTES;
  const fixturesOk = FIXTURE_PINS.every(([rel, sha]) => sha256File(rel) === sha);
  const pinsOk = PACKAGE_PINS.every(([rel, sha]) => sha256File(rel) === sha);
  const releaseGateOk = /B1_CAPABILITY_RELEASE_GATE\s*=\s*false/.test(fs.readFileSync(path.join(ROOT, 'packages/opencode-plugin/extraction-mode.js'), 'utf8'))
    && /B1_CAPABILITY_RELEASE_GATE\s*=\s*false/.test(fs.readFileSync(path.join(ROOT, 'packages/memory-runtime/src/sidecar/b1-release-gate.ts'), 'utf8'));
  const ok = protOk && ledgerOk && shasArrayOk && rootOk && docsOk && fixturesOk && pinsOk && releaseGateOk;
  check('protected-10-files-sha-root-contract-docs-fixtures-pins-unchanged', ok, {
    protectedCount: protFiles.length,
    protectedFilesShaOk: protOk,
    protectedLedgerSha256: ledgerSha,
    protectedLedgerOk: ledgerOk,
    protectedCombinedRootSha256: root,
    protectedCombinedRootMatchesManifest: rootOk,
    frozenDocsOk: docsOk,
    fixturesOk,
    packageAndCiPinsOk: pinsOk,
    releaseGateStillFalse: releaseGateOk,
  });
  if (!ok) errors.push('protected/frozen/pins check failed');
}

// ---- Check 10: N1 honest history 71/71 + mapping table + historical summary preserved ----
{
  const ledgerRel = N1_LEDGER_PATH;
  const summaryRel = N1_SUMMARY_PATH;
  const ledgerSha = sha256File(ledgerRel);
  const summarySha = sha256File(summaryRel);
  const mappingSha = sha256File(N1_MAPPING_PATH);
  const protectedManifestSha = sha256File(N1_PROTECTED_MANIFEST_PATH);
  const ledger = JSON.parse(fs.readFileSync(path.join(ROOT, ledgerRel), 'utf8'));
  const summary = JSON.parse(fs.readFileSync(path.join(ROOT, summaryRel), 'utf8'));
  const mapping = JSON.parse(fs.readFileSync(path.join(ROOT, N1_MAPPING_PATH), 'utf8'));
  const changed = ledger.changedFiles ?? [];
  let blobMatches = 0;
  const missing = [];
  if (n1TipAvailable) {
    for (const entry of changed) {
      try {
        const buf = gitShow(N1_TIP_COMMIT, entry.relativePath);
        if (sha256Buf(buf) === entry.sha256AfterN1) blobMatches += 1;
        else missing.push(entry.relativePath);
      } catch { missing.push(entry.relativePath); }
    }
  }
  const n1OracleOk = changed.length === 71 && blobMatches === 71 && missing.length === 0;
  const historicalOk = ledger.u2Refresh !== undefined && ledger.u3Refresh !== undefined
    && summary.u2Refresh !== undefined && summary.u3Refresh !== undefined
    && summary.nonGoalBoundaries !== undefined
    && summary.evidenceCommitSemantics?.codeCommitTestedByCleanArchive === 'f5ef8af6e6c00016d8758fb6391feecbd040c1ee'
    && summary.evidenceCommitSemantics?.verifyManifestCommit === '24d1f12e9696276070af88ed668aa9cbbcd3ce52'
    && summary.evidence?.cleanArchive?.commitSha === 'f5ef8af6e6c00016d8758fb6391feecbd040c1ee';
  const shasOk = ledgerSha === N1_LEDGER_SHA && summarySha === N1_SUMMARY_SHA && mappingSha === N1_MAPPING_SHA
    && protectedManifestSha === N1_PROTECTED_MANIFEST_SHA
    && manifest.pinMigrationLedgerSha256 === N1_LEDGER_SHA
    && manifest.pinMigrationLedgerPath === N1_LEDGER_PATH
    && manifest.namingMappingTableSha256 === N1_MAPPING_SHA
    && manifest.namingMappingTablePath === N1_MAPPING_PATH
    && manifest.pinMigrationLedger?.n1Completed === true
    && manifest.pinMigrationLedger?.changedFilesCount === 71
    && manifest.pinMigrationLedger?.honestN1BlobMatches === 71
    && manifest.n1HonestHistory?.changedFilesCount === 71
    && manifest.n1HonestHistory?.honestN1BlobMatches === 71;
  const mappingOk = mapping.summary?.totalDistinctSymbolsInventoried === 215
    && mapping.summary?.symbolsToRenameInN1 === 189
    && mapping.summary?.symbolsAlreadyGenericKeepName === 26
    && mapping.summary?.collisionsAmongNewNames === 0;
  const contractManifest = JSON.parse(fs.readFileSync(path.join(ROOT, FROZEN_DOC_PINS[1][0]), 'utf8'));
  const g0hPinOk = contractManifest.artifactDigests?.['G0-H/pin-migration-ledger.json']?.sha256 === G0H_PIN_LEDGER_SHA
    && manifest.pinMigrationLedger?.g0hExternalPinMigrationLedgerSha256FromContractManifest === G0H_PIN_LEDGER_SHA;
  const ok = n1OracleOk && historicalOk && shasOk && mappingOk && g0hPinOk;
  check('n1-honest-history-71-of-71-mapping-table-historical-semantics-preserved', ok, {
    n1TipCommit: N1_TIP_COMMIT,
    n1TipObjectAvailable: true,
    changedFiles: changed.length,
    n1BlobMatches: blobMatches,
    n1MissingPaths: missing.slice(0, 5),
    n1OracleOk,
    ledgerSha256: ledgerSha,
    summarySha256: summarySha,
    mappingTableSha256: mappingSha,
    n1ProtectedManifestSha256: protectedManifestSha,
    historicalOk,
    shasOk,
    mappingOk,
    g0hPinLedgerDigestOk: g0hPinOk,
  });
  if (!ok) errors.push('N1 honest history check failed');
}

// ---- Check 11: post-freeze runtime guard (no runtime/test content drift, 0 new runtime .ts) ----
{
  const runtimePaths = [
    'packages/memory-runtime/src',
    'packages/memory-runtime/tests',
    'tests/integration/memory-extraction-b1',
    'packages/opencode-plugin',
  ];
  let gitDiffEmpty = null;
  let runtimeTsCountMatches = null;
  if (gitHistoryAvailable) {
    const diffOut = git(['diff', '--name-only', manifest.frozenRuntimeCommitSha, '--', ...runtimePaths]);
    gitDiffEmpty = diffOut.trim() === '';
    if (!gitDiffEmpty) errors.push(`runtime/test slice drift vs frozen runtime commit: ${diffOut.trim().split('\n').slice(0, 5).join(',')}`);
    const runtimeTsNow = sortUtf8([
      ...walkFiles(path.join(ROOT, 'packages/memory-runtime/src')).filter((f) => f.endsWith('.ts')).map((f) => `packages/memory-runtime/src/${f}`),
      ...walkFiles(path.join(ROOT, 'packages/memory-runtime/tests')).filter((f) => f.endsWith('.ts')).map((f) => `packages/memory-runtime/tests/${f}`),
    ]);
    const runtimeTsAtCommit = sortUtf8(gitLsTreeFiles(manifest.frozenRuntimeCommitSha)
      .filter((f) => (f.startsWith('packages/memory-runtime/src/') || f.startsWith('packages/memory-runtime/tests/')) && f.endsWith('.ts')));
    runtimeTsCountMatches = runtimeTsNow.length === runtimeTsAtCommit.length
      && JSON.stringify(runtimeTsNow) === JSON.stringify(runtimeTsAtCommit);
    if (!runtimeTsCountMatches) errors.push('runtime/test .ts file set changed vs frozen runtime commit');
  }
  const guard = manifest.postFreezeRuntimeGuard ?? {};
  const guardFieldsOk = typeof guard.rule === 'string' && guard.rule.includes('in-place')
    && guard.frozenSidecarTsCount === 111
    && guard.frozenModuleManifestPath === MANIFEST_REL
    && typeof guard.frozenSidecarAllTsPathsSha256 === 'string';
  const ok = guardFieldsOk && (gitDiffEmpty === null || gitDiffEmpty === true) && (runtimeTsCountMatches === null || runtimeTsCountMatches === true);
  check('post-freeze-new-runtime-ts-modules-zero-and-runtime-slice-unchanged', ok, {
    gitHistoryAvailable,
    runtimeSliceDiffEmpty: gitDiffEmpty,
    runtimeTsSetUnchanged: runtimeTsCountMatches,
    frozenSidecarTsCount: guard.frozenSidecarTsCount,
    frozenModuleManifestPath: guard.frozenModuleManifestPath,
    frozenModuleManifestFileSha256: manifestFileSha,
    frozenManifestSha256: manifest.manifestSha256,
    pr4InPlaceRule: guard.rule,
  });
  if (!ok) errors.push('post-freeze runtime guard failed');
}

// ---- Check 10: w2Rev8ResignInputs actual value pack completeness/consistency (all 8 items + external full deep compare) ----
{
  const w2 = manifest.w2Rev8ResignInputs ?? {};
  const cc = manifest.computedCounts ?? {};
  const W2_ITEM_KEYS = Object.freeze([
    'item1_finalFrozenCommitAndTree',
    'item2_frozenModulePathsAndHashes',
    'item3_sidecarRootProof',
    'item4_computedCounts',
    'item5_jestSuiteHashesAndExpectedCounts',
    'item6_zeroChangeProtectedFiles',
    'item7_contractV4',
    'item8_n1PinMigrationLedgerAndMappingTable',
  ]);
  const itemChecks = {
    item1: w2.item1_finalFrozenCommitAndTree?.finalFrozenBaseCommitSha === manifest.finalFrozenBaseCommitSha
      && w2.item1_finalFrozenCommitAndTree?.gitTreeSha === manifest.gitTreeSha
      && w2.item1_finalFrozenCommitAndTree?.frozenRuntimeCommitSha === manifest.frozenRuntimeCommitSha
      && w2.item1_finalFrozenCommitAndTree?.frozenRuntimeTreeSha === manifest.frozenRuntimeTreeSha,
    item2: JSON.stringify(w2.item2_frozenModulePathsAndHashes?.frozenModulePathsSorted) === JSON.stringify(manifest.frozenModulePathsSorted)
      && JSON.stringify(w2.item2_frozenModulePathsAndHashes?.frozenModuleFileSha256Array) === JSON.stringify(manifest.frozenModuleFileSha256Array)
      && w2.item2_frozenModulePathsAndHashes?.manifestSha256 === manifest.manifestSha256
      && w2.item2_frozenModulePathsAndHashes?.frozenModulePathsSha256 === manifest.frozenModulePathsSha256
      && w2.item2_frozenModulePathsAndHashes?.frozenModuleFilesSha256 === manifest.frozenModuleFilesSha256,
    item3: w2.item3_sidecarRootProof?.sidecarRootNewTsFilesCount === 0
      && w2.item3_sidecarRootProof?.sidecarRootTsCount === 45
      && w2.item3_sidecarRootProof?.sidecarRootTsNamesSha256 === manifest.sidecarRootTsNamesSha256
      && JSON.stringify(w2.item3_sidecarRootProof?.sidecarRootTsNamesSorted) === JSON.stringify(manifest.sidecarRootTsNamesSorted),
    item4: canonicalJsonStrict(w2.item4_computedCounts) === canonicalJsonStrict(cc),
    item5: canonicalJsonStrict(w2.item5_jestSuiteHashesAndExpectedCounts?.perJestSuiteFileSha256AtFrozenTree) === canonicalJsonStrict(manifest.perJestSuiteFileSha256AtFrozenTree)
      && w2.item5_jestSuiteHashesAndExpectedCounts?.expectedJestCounts?.totalExpectedTests === 272
      && w2.item5_jestSuiteHashesAndExpectedCounts?.expectedJestCounts?.totalExpectedSuites === 15
      && w2.item5_jestSuiteHashesAndExpectedCounts?.allJestTestFilesAtFrozenTreeSha256 === manifest.allJestTestFilesAtFrozenTree?.sha256,
    item6: JSON.stringify(w2.item6_zeroChangeProtectedFiles?.zeroChangeProtectedFilesSha256Array) === JSON.stringify(manifest.zeroChangeProtectedFilesSha256Array)
      && w2.item6_zeroChangeProtectedFiles?.zeroChangeProtectedFilesCombinedRootSha256 === manifest.zeroChangeProtectedFilesCombinedRootSha256,
    item7: w2.item7_contractV4?.contractV4Sha256 === manifest.contractV4Sha256
      && w2.item7_contractV4?.contractV4Bytes === CONTRACT_BYTES,
    item8: w2.item8_n1PinMigrationLedgerAndMappingTable?.pinMigrationLedgerSha256 === manifest.pinMigrationLedgerSha256
      && w2.item8_n1PinMigrationLedgerAndMappingTable?.namingMappingTableSha256 === manifest.namingMappingTableSha256,
  };
  const allItemsPresent = W2_ITEM_KEYS.every((k) => w2[k] !== undefined && w2[k] !== null && typeof w2[k] === 'object');
  const manifestItemsOk = allItemsPresent && Object.values(itemChecks).every(Boolean) && w2.manifestSha256 === manifest.manifestSha256;
  // External w2 convenience file must canonical-deep-equal the deterministic
  // derivation from the manifest (all 8 item* + every top-level field; no
  // headCommitAtGeneration and no extra fields allowed).
  const expectedExternal = {
    schemaVersion: 'w2-rev8-resign-inputs-v1',
    status: 'final-frozen-layout-v1',
    freezeDate: '2026-12-29',
    frozenModuleManifestPath: MANIFEST_REL,
    frozenModuleManifestFileSha256: manifestFileSha,
    manifestSha256: manifest.manifestSha256,
    manifestSha256Semantics: manifest.manifestSha256Semantics,
    generatedFromRuntimeCommitSha: manifest.frozenRuntimeCommitSha,
    generatedFromRuntimeTreeSha: manifest.frozenRuntimeTreeSha,
    ...w2,
  };
  const externalAbs = path.join(ROOT, W2_REL);
  let externalOk = false;
  let externalDetail = null;
  if (fs.existsSync(externalAbs)) {
    const extBytes = fs.readFileSync(externalAbs);
    let ext = null;
    try { ext = JSON.parse(extBytes.toString('utf8')); } catch { ext = null; }
    const actualCanonical = ext ? canonicalJsonStrict(ext) : null;
    const expectedCanonical = canonicalJsonStrict(expectedExternal);
    const canonicalEqual = actualCanonical !== null && actualCanonical === expectedCanonical;
    const itemDeepEqual = ext
      ? W2_ITEM_KEYS.every((k) => ext[k] !== undefined && canonicalJsonStrict(ext[k]) === canonicalJsonStrict(w2[k]))
      : false;
    const topLevelKeys = ext ? Object.keys(ext).sort(utf8Compare) : [];
    const expectedKeys = Object.keys(expectedExternal).sort(utf8Compare);
    const extraKeys = ext ? topLevelKeys.filter((k) => !expectedKeys.includes(k)) : [];
    const missingKeys = expectedKeys.filter((k) => !ext || !Object.prototype.hasOwnProperty.call(ext, k));
    externalOk = canonicalEqual && itemDeepEqual && extraKeys.length === 0 && missingKeys.length === 0 && extBytes.length > 0;
    externalDetail = {
      path: W2_REL,
      fileSha256: sha256Buf(extBytes),
      manifestFileSha256: ext?.frozenModuleManifestFileSha256 ?? null,
      manifestSha256: ext?.manifestSha256 ?? null,
      canonicalDeepEqual: canonicalEqual,
      itemDeepEqual,
      extraKeys,
      missingKeys,
      externalOk,
    };
  } else {
    externalDetail = { path: W2_REL, exists: false, externalOk: false };
  }
  const ok = manifestItemsOk && externalOk;
  check('w2-rev8-resign-inputs-complete-actual-value-pack-and-external-file', ok, {
    itemChecks,
    allItemsPresent,
    manifestItemsOk,
    externalDetail,
    frozenModuleManifestPath: MANIFEST_REL,
    frozenModuleManifestFileSha256: manifestFileSha,
    frozenModuleManifestSelfSha256: manifest.manifestSha256,
  });
  if (!ok) errors.push('w2Rev8ResignInputs completeness check failed');
}

// ---- Check 13: consistency with U3 historical layout/counts + historical temporary descriptions preserved ----
{
  const u3Layout = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/u3/layout-verification.json'), 'utf8'));
  const u3Summary = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/u3/u3-verification-summary.json'), 'utf8'));
  const u3Jest = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/u3/jest-verification-summary.json'), 'utf8'));
  const u2Layout = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/u2/layout-verification.json'), 'utf8'));
  const u3LayoutCountsOk = u3Layout.pass === true
    && u3Layout.temporaryK === 25
    && u3Layout.lexiconModules?.length === 25
    && u3Layout.sidecarRootTsCount === 45
    && u3Layout.sidecarRootNewTsCount === 0
    && u3Layout.sidecarAllTsCount === 111
    && u3Layout.distJsCount === 111
    && u3Layout.distAllCount === 444
    && JSON.stringify(sortUtf8(u3Layout.lexiconModules ?? [])) === JSON.stringify(manifest.frozenModulePathsSorted.map((p) => p.split('/').pop()).sort(utf8Compare));
  const u2LayoutHistoricalOk = u2Layout.temporaryK === 25
    && u2Layout.sidecarRootTsCount === 45 && u2Layout.sidecarRootNewTsCount === 0
    && u2Layout.sidecarAllTsCount === 111 && typeof u2Layout.note === 'string' && /TEMPORARY K=25/u.test(u2Layout.note);
  const u3SummaryCountsOk = u3Summary.temporaryLayout?.lexiconModuleCountK === 25
    && u3Summary.temporaryLayout?.sidecarAllTsCount === 111
    && u3Summary.temporaryLayout?.sidecarRootNewTsCount === 0
    && u3Summary.temporaryLayout?.sidecarRootTsCount === 45
    && u3Summary.temporaryLayout?.status?.includes('TEMPORARY K=25')
    && u3Summary.jest?.totalTests === 272 && u3Summary.jest?.totalPassed === 272
    && u3Summary.notFinalFreeze === true;
  const u3JestSuites = [];
  for (const g of u3Jest.groups ?? []) for (const s of g.suites ?? []) u3JestSuites.push([s.file, s.total, s.passed]);
  const manifestSuites = manifest.expectedJestCounts.suites.map((s) => [s.file, s.expectedTests, s.expectedTests]);
  const u3JestOk = u3Jest.pass === true && u3Jest.totalTests === 272 && u3Jest.totalPassed === 272
    && u3JestSuites.length === 15
    && JSON.stringify(u3JestSuites.sort((a, b) => utf8Compare(a[0], b[0])))
      === JSON.stringify(manifestSuites.sort((a, b) => utf8Compare(a[0], b[0])));
  const u3LayoutHasFormalRef = (u3Layout.finalFrozenLayout?.path ?? u3Layout.finalFrozenLayout?.manifestPath) === MANIFEST_REL
    && u3Layout.finalFrozenLayout?.manifestFileSha256 === manifestFileSha
    && u3Layout.finalFrozenLayout?.manifestSha256 === manifest.manifestSha256
    && u3Layout.note?.includes('FREEZE-LAYOUT');
  const ok = u3LayoutCountsOk && u2LayoutHistoricalOk && u3SummaryCountsOk && u3JestOk && u3LayoutHasFormalRef;
  check('u3-layout-counts-consistent-with-final-manifest-historical-temporary-descriptions-preserved', ok, {
    u3LayoutCountsOk,
    u2LayoutHistoricalOk,
    u3SummaryCountsOk,
    u3JestOk,
    u3LayoutHasFormalRef,
    formalK: manifest.computedCounts?.K,
    formalSidecarAllTsCount: manifest.computedCounts?.actualSidecarTsCount,
    formalDistAllFiles: manifest.computedCounts?.distAllFiles,
    u3JestTotal: u3Jest.totalTests,
    u3SummaryNotFinalFreezeHistorical: u3Summary.notFinalFreeze,
  });
  if (!ok) errors.push('U3 consistency / historical temporary preservation check failed');
}

const report = {
  schemaVersion: 'freeze-layout-verification-v1',
  generatedAt: new Date().toISOString(),
  status: 'final-frozen-layout-v1',
  pass: checks.length > 0 && checks.every((c) => c.pass) && errors.length === 0,
  totalChecks: checks.length,
  passedChecks: checks.filter((c) => c.pass).length,
  failedChecks: checks.filter((c) => !c.pass),
  errors,
  frozenModuleManifestPath: MANIFEST_REL,
  frozenModuleManifestFileSha256: manifestFileSha,
  manifestSha256: manifest.manifestSha256,
  w2Rev8ResignInputsPath: W2_REL,
  w2Rev8ResignInputsFileSha256: fs.existsSync(path.join(ROOT, W2_REL)) ? sha256File(W2_REL) : null,
  frozenRuntimeCommitSha: manifest.frozenRuntimeCommitSha,
  frozenRuntimeTreeSha: manifest.frozenRuntimeTreeSha,
  finalFrozenBaseCommitSha: manifest.finalFrozenBaseCommitSha,
  gitTreeSha: manifest.gitTreeSha,
  computedCounts: manifest.computedCounts,
  frozenModulePathsSorted: manifest.frozenModulePathsSorted,
  sidecarRootTsNamesSha256: manifest.sidecarRootTsNamesSha256,
  contractV4Sha256: manifest.contractV4Sha256,
  pinMigrationLedgerSha256: manifest.pinMigrationLedgerSha256,
  namingMappingTableSha256: manifest.namingMappingTableSha256,
  zeroChangeProtectedFilesCombinedRootSha256: manifest.zeroChangeProtectedFilesCombinedRootSha256,
  expectedJestCounts: {
    totalExpectedTests: manifest.expectedJestCounts.totalExpectedTests,
    totalExpectedSuites: manifest.expectedJestCounts.totalExpectedSuites,
    groups: manifest.expectedJestCounts.groups,
  },
  u3LayoutCountsConsistency: checks.find((c) => String(c.id).startsWith('u3-layout-counts-consistent'))?.detail ?? null,
  previewManifestHistoricalOnly: true,
  previewManifestPath: 'scripts/evidence/frozen-module-manifest.preview.json',
  gitHistoryAvailable: true,
  n1HonestHistoryOracle: 'verified-71-of-71-vs-git-blobs-ca48adbe',
  evidenceCommitSemantics: manifest.evidenceCommitSemantics,
  checks,
  note: 'Independent FREEZE-LAYOUT verification from git objects/real tree; requires full git history (74d09bc7/5f55d1d3/ca48adbe) and fails closed when objects are missing. Formal manifest is the sole final layout authority (preview manifest remains historical input). Evidence commit SHA is reported separately because a commit cannot embed its own SHA. Default verify mode is read-only and fails closed on any mismatch with the committed verification JSON (except generatedAt); --write is the explicit author refresh mode.',
};

const stripVolatile = (obj) => {
  const copy = { ...obj };
  delete copy.generatedAt;
  return copy;
};
const reportContentSha256 = sha256Text(canonicalJsonStrict(stripVolatile(report)));
const committedAbs = path.join(ROOT, VERIFICATION_REL);
const isValidIsoTimestamp = (v) => typeof v === 'string' && v.length > 0 && Number.isFinite(Date.parse(v));

if (WRITE_MODE) {
  fs.mkdirSync(path.join(ROOT, FREEZE_DIR), { recursive: true });
  fs.writeFileSync(committedAbs, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    pass: report.pass,
    mode: 'write',
    totalChecks: report.totalChecks,
    passedChecks: report.passedChecks,
    failedChecks: report.failedChecks.map((c) => c.id),
    frozenModuleManifestPath: report.frozenModuleManifestPath,
    frozenModuleManifestFileSha256: report.frozenModuleManifestFileSha256,
    manifestSha256: report.manifestSha256,
    w2Rev8ResignInputsFileSha256: report.w2Rev8ResignInputsFileSha256,
    verificationContentSha256: reportContentSha256,
    report: VERIFICATION_REL,
  }, null, 2));
  process.exit(report.pass ? 0 : 1);
}

// Default verify mode: never overwrite the committed verification JSON. It
// must already exist and canonical-match the fresh recomputation excluding
// the volatile generatedAt timestamp. Any tamper/drift is fail-closed.
if (!fs.existsSync(committedAbs)) {
  process.stderr.write('freeze-layout-verify: committed verification file missing; run with --write to generate it (fail-closed)\n');
  process.exit(1);
}
let committed = null;
try { committed = JSON.parse(fs.readFileSync(committedAbs, 'utf8')); } catch (e) {
  process.stderr.write(`freeze-layout-verify: committed verification JSON invalid: ${String(e?.message ?? e)} (fail-closed)\n`);
  process.exit(1);
}
if (!isValidIsoTimestamp(committed.generatedAt)) {
  process.stderr.write('freeze-layout-verify: committed verification generatedAt is not a valid ISO timestamp (fail-closed)\n');
  process.exit(1);
}
if (!report.pass) {
  process.stderr.write(`${JSON.stringify({
    error: 'FREEZE_LAYOUT_VERIFICATION_FRESH_CHECK_FAILED',
    pass: report.pass,
    failedChecks: report.failedChecks,
    errors,
    committedVerificationFileUnchanged: true,
  }, null, 2)}\n`);
  process.exit(1);
}
const freshCanonical = canonicalJsonStrict(stripVolatile(report));
const committedCanonical = canonicalJsonStrict(stripVolatile(committed));
const committedContentSha256 = sha256Text(committedCanonical);
if (freshCanonical !== committedCanonical) {
  const committedObj = stripVolatile(committed);
  const freshObj = stripVolatile(report);
  const keys = [...new Set([...Object.keys(committedObj), ...Object.keys(freshObj)])].sort(utf8Compare);
  const differingTopLevelKeys = keys.filter((k) => canonicalJsonStrict(committedObj[k]) !== canonicalJsonStrict(freshObj[k]));
  process.stderr.write(`${JSON.stringify({
    error: 'FREEZE_LAYOUT_VERIFICATION_TAMPERED_OR_STALE',
    committedVerificationFileUnchanged: true,
    committedVerificationContentSha256: committedContentSha256,
    recomputedVerificationContentSha256: reportContentSha256,
    differingTopLevelKeys,
    detail: 'Default verify mode is read-only and fail-closed: committed verification JSON differs from fresh recomputation (excluding generatedAt). Use --write only for an explicit author refresh.',
  }, null, 2)}\n`);
  process.exit(1);
}
console.log(JSON.stringify({
  pass: true,
  mode: 'verify-existing',
  matchesCommittedVerification: true,
  totalChecks: report.totalChecks,
  passedChecks: report.passedChecks,
  failedChecks: [],
  frozenModuleManifestPath: report.frozenModuleManifestPath,
  frozenModuleManifestFileSha256: report.frozenModuleManifestFileSha256,
  manifestSha256: report.manifestSha256,
  w2Rev8ResignInputsFileSha256: report.w2Rev8ResignInputsFileSha256,
  verificationContentSha256: reportContentSha256,
  committedVerificationFileSha256: sha256Buf(fs.readFileSync(committedAbs)),
  committedVerificationFileUnchanged: true,
  report: VERIFICATION_REL,
}, null, 2));
process.exit(0);
