// U1 protected-files zero-diff, sidecar root zero-new-ts, K=13 module layout and frozen-doc proof.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT, BASE_COMMIT, readJson, sha256Buffer, sha256File, writeReport } from './u1-verify-lib.mjs';

const checks = [];
const check = (id, pass, detail = null) => checks.push({ id, pass: Boolean(pass), detail });
const gitFile = (rel) => execFileSync('git', ['show', `${BASE_COMMIT}:${rel}`], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 });

const protectedLedger = readJson(path.join(ROOT, 'scripts/evidence/zero-change-protected-files.json'));
for (const item of protectedLedger.files) {
  const baseBuf = gitFile(item.path);
  const baseSha = sha256Buffer(baseBuf);
  const nowBuf = fs.readFileSync(path.join(ROOT, item.path));
  const nowSha = sha256Buffer(nowBuf);
  check(`protected-zero-diff:${item.path}`,
    baseSha === item.sha256At5f55d1d3 && baseBuf.length === item.bytesAt5f55d1d3
      && nowSha === item.sha256At5f55d1d3 && nowBuf.length === item.bytesAt5f55d1d3,
    { expected: item.sha256At5f55d1d3, base: baseSha, now: nowSha, bytes: nowBuf.length });
}

// G0-H pin migration scope: only the three ledger-migrated tests changed; perf/datasheet/attestation/recall tests byte-identical.
const unchangedTestFiles = [
  'packages/memory-runtime/tests/sidecar/evidence-perf.test.ts',
  'packages/memory-runtime/tests/sidecar/evidence-datasheet.test.ts',
  'packages/memory-runtime/tests/sidecar/b1-attestation.test.ts',
  'packages/memory-runtime/tests/sidecar/b1-recall-projection.test.ts',
];
for (const rel of unchangedTestFiles) {
  const baseSha = sha256Buffer(gitFile(rel));
  const nowSha = sha256File(path.join(ROOT, rel));
  check(`unmodified-test-byte-identical:${rel}`, baseSha === nowSha, { baseSha, nowSha });
}
const migratedTests = [
  ['packages/memory-runtime/tests/sidecar/evidence-static-gate.test.ts', '79b02f477941c6e3851599a20bed2ca076e33b192d6e9ed59497c226ccb6f3ef'],
  ['packages/memory-runtime/tests/sidecar/b1-evidence-role.test.ts', 'e8828e8c60f679f483d9a386cbe06405fb2ee025beaded9caa4b4f493299cee3'],
  ['packages/memory-runtime/tests/sidecar/evidence-properties.test.ts', '710e30171b13711510fe306a9621f1af0a4e6452f4247afc6fc85e80c930d772'],
];
for (const [rel, expectedSha] of migratedTests) {
  const nowSha = sha256File(path.join(ROOT, rel));
  check(`g0h-migrated-test-sha:${rel}`, nowSha === expectedSha, { expectedSha, nowSha });
}

// Sidecar root .ts count and no new root .ts vs base.
const sidecarRoot = path.join(ROOT, 'packages/memory-runtime/src/sidecar');
const rootTsNow = fs.readdirSync(sidecarRoot).filter((f) => f.endsWith('.ts')).sort();
const rootTsBase = execFileSync('git', ['ls-tree', '--name-only', `${BASE_COMMIT}:packages/memory-runtime/src/sidecar`], { cwd: ROOT, encoding: 'utf8' })
  .split('\n').filter((f) => f.endsWith('.ts')).sort();
const newRootTs = rootTsNow.filter((f) => !rootTsBase.includes(f));
check('sidecar-root-zero-new-ts', newRootTs.length === 0 && rootTsNow.length === 45, { rootTsCount: rootTsNow.length, newRootTs });

// K=13 preview manifest and formula.
const preview = readJson(path.join(ROOT, 'scripts/evidence/frozen-module-manifest.preview.json'));
const lexiconDir = path.join(sidecarRoot, 'evidence/lexicon');
const lexiconTs = fs.readdirSync(lexiconDir).filter((f) => f.endsWith('.ts')).sort();
const expectedLexiconNames = preview.previewModulePaths.map((p) => p.split('/').pop()).sort();
const sidecarAllTs = [];
(function walk(dir, prefix = '') {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
    else if (entry.isFile() && entry.name.endsWith('.ts')) sidecarAllTs.push(rel);
  }
})(sidecarRoot);
check('lexicon-K13-module-paths-exact', lexiconTs.length === 13 && JSON.stringify(lexiconTs) === JSON.stringify(expectedLexiconNames), { lexiconTs, expectedLexiconNames });
check('preview-manifest-86-plus-K-formula', preview.previewK === 13 && sidecarAllTs.length === 86 + 13 && preview.formula.derivedCountFormulaEval === 4 * (86 + 13), { sidecarTsCount: sidecarAllTs.length, expected: 99, derived: 396 });
check('preview-module-paths-under-lexicon-dir', preview.previewModulePaths.every((p) => p.startsWith('packages/memory-runtime/src/sidecar/evidence/lexicon/') && p.endsWith('.ts')), preview.previewModulePaths.length);

// No @ts-nocheck in evidence domain sources.
const evidenceFiles = [
  'packages/memory-runtime/src/sidecar/evidence.ts',
  ...fs.readdirSync(path.join(sidecarRoot, 'evidence')).filter((f) => f.endsWith('.ts')).map((f) => `packages/memory-runtime/src/sidecar/evidence/${f}`),
  ...preview.previewModulePaths,
];
const nocheckFiles = evidenceFiles.filter((rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').includes('@ts-nocheck'));
check('no-ts-nocheck-in-evidence-sources', nocheckFiles.length === 0, nocheckFiles);

// Hot path purity: no fs/http/net/child_process/zlib/env/time/random/dynamic regex/eval in evidence domain;
// node:crypto allowed only in lexicon-view.ts and grammar-view-helpers.ts (hash helpers).
const forbiddenPatterns = [
  ['node:fs', /from ['"]node:fs/], ['node:http', /from ['"]node:http/], ['node:https', /from ['"]node:https/],
  ['node:net', /from ['"]node:net/], ['node:child_process', /from ['"]node:child_process/], ['node:zlib', /from ['"]node:zlib/],
  ['process.env', /\bprocess\.env\b/], ['Date.now', /\bDate\.now\b/], ['Math.random', /\bMath\.random\b/],
  ['new RegExp(', /\bnew RegExp\(/], ['fetch(', /\bfetch\(/], ['readFileSync', /\breadFileSync\b/],
  ['writeFileSync', /\bwriteFileSync\b/], ['eval(', /\beval\(/], ['new Function(', /\bnew Function\(/],
];
const purityViolations = [];
for (const rel of evidenceFiles) {
  const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  for (const [label, re] of forbiddenPatterns) if (re.test(src)) purityViolations.push({ rel, label });
  if (src.includes('node:crypto') && !rel.endsWith('/sidecar/evidence.ts') && !rel.endsWith('/lexicon/lexicon-view.ts') && !rel.endsWith('/lexicon/grammar-view-helpers.ts')) {
    purityViolations.push({ rel, label: 'node:crypto-outside-hash-modules' });
  }
  if (rel.includes('/lexicon/') && !rel.endsWith('/seed-packs.ts')) {
    if (/[\u3400-\u9fff]/u.test(src.replace(/\/\/.*$/gmu, '').replace(/\/\*[\s\S]*?\*\//gu, ''))) {
      // Only string literals matter; static gate test performs AST literal scan; this coarse check is informational only.
    }
  }
}
check('hot-path-purity-no-io-env-random-dynamic-regex', purityViolations.length === 0, purityViolations);

// Frozen v4 docs byte hashes.
const frozenDocs = [
  ['docs/design/0.4.0-unified-lexicon/W1-evidence-unified-lexicon-contract-v4-final.md', '9878b3ad7df7aacab9129a0726dcf1c7967aa8a0bc06b01dfcfdb73790cb79e8'],
  ['docs/design/0.4.0-unified-lexicon/W1-evidence-unified-lexicon-contract-v4.manifest.json', '22da72a6123799dbbb41a1e7b78ce803aaf0365bc83042fee4958e2a7596bdc8'],
  ['docs/design/0.4.0-unified-lexicon/canonical-artifacts-ledger.json', '5e0a4dad589202937e779ff262f5f074223f3bd03ff3ae06f09b11f67713ecff'],
  ['docs/design/0.4.0-unified-lexicon/G0-FORMAL-FREEZE-RECORD-20261225.json', '2858ccfffd0f91a3d22014397f8567d5ee24261c1aae580c8e288e0356f38627'],
];
const docHashes = {};
for (const [rel, expected] of frozenDocs) {
  const actual = sha256File(path.join(ROOT, rel));
  docHashes[rel] = { expected, actual, pass: actual === expected };
  check(`frozen-doc-sha:${path.basename(rel)}`, actual === expected, actual);
}
const manifest = readJson(path.join(ROOT, frozenDocs[1][0]));
check('v4-manifest-supersedes-v3.5-reference-preserved',
  manifest.contractSha256 === frozenDocs[0][1]
    && manifest.supersedes?.predecessorContractSha256 === '2256bd729123fa8f3ee0463c597d12d2fb8ac4b8ee618cf31585820977f49450'
    && manifest.supersedes?.predecessorManifestSha256 === 'ec348bb75cfb94431481563d071fdc12a30aef0c1525b443d7626e16c632724b',
  manifest.supersedes);

// Release gate remains false in plugin and sidecar.
const pluginModeSrc = fs.readFileSync(path.join(ROOT, 'packages/opencode-plugin/extraction-mode.js'), 'utf8');
const sidecarGateSrc = fs.readFileSync(path.join(ROOT, 'packages/memory-runtime/src/sidecar/b1-release-gate.ts'), 'utf8');
check('b1-capability-release-gate-remains-false',
  /B1_CAPABILITY_RELEASE_GATE\s*=\s*false/.test(pluginModeSrc) && /B1_CAPABILITY_RELEASE_GATE\s*=\s*false/.test(sidecarGateSrc),
  { pluginMatch: /B1_CAPABILITY_RELEASE_GATE\s*=\s*false/.test(pluginModeSrc), sidecarMatch: /B1_CAPABILITY_RELEASE_GATE\s*=\s*false/.test(sidecarGateSrc) });

const report = {
  schemaVersion: 'u1-protected-layout-verification-v1',
  pass: checks.every((c) => c.pass),
  totalChecks: checks.length,
  passedChecks: checks.filter((c) => c.pass).length,
  failedChecks: checks.filter((c) => !c.pass),
  checks,
  frozenDocHashes: docHashes,
  lexiconModules: lexiconTs,
};
const out = writeReport('docs/design/0.4.0-unified-lexicon/u1/protected-layout-verification.json', report);
console.log(JSON.stringify({ pass: report.pass, totalChecks: report.totalChecks, failedChecks: report.failedChecks, report: path.relative(ROOT, out) }, null, 2));
process.exit(report.pass ? 0 : 1);
