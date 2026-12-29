// U1 protected-files zero-diff, sidecar root zero-new-ts, K=13 module layout and frozen-doc proof.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT, BASE_COMMIT, AUTHORIZED_MIGRATED_STATIC_GATE_TEST_SHA256, canonical, sha256Text, sha256Buffer, sha256File, readJson, writeReport } from './u1-verify-lib.mjs';
import {
  PROTECTED_FILE_PINS, ROLE_POLICY_REL, ROLE_POLICY_N1_SHA256,
  INTEGRATION_TEST_REL, INTEGRATION_TEST_N1_SHA256, INTEGRATION_TEST_BEFORE_SHA256,
  ZERO_CHANGE_PROTECTED_LEDGER_SHA256, readAndValidateProtectedLedger, reverseN1IntegrationIdentifiers,
} from './n1-protected-manifest.mjs';

const checks = [];
const check = (id, pass, detail = null) => checks.push({ id, pass: Boolean(pass), detail });
const gitFile = (rel) => execFileSync('git', ['show', `${BASE_COMMIT}:${rel}`], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 });

const protectedLedgerValidation = readAndValidateProtectedLedger(ROOT);
const ROLE_POLICY_N1_SHA256_PIN = ROLE_POLICY_N1_SHA256;
const INTEGRATION_TEST_REL_PIN = INTEGRATION_TEST_REL;
const INTEGRATION_TEST_BASE_SHA256_PIN = INTEGRATION_TEST_BEFORE_SHA256;
const INTEGRATION_TEST_N1_SHA256_PIN = INTEGRATION_TEST_N1_SHA256;
for (const pin of PROTECTED_FILE_PINS) {
  const baseBuf = gitFile(pin.path);
  const baseSha = sha256Buffer(baseBuf);
  const nowBuf = fs.readFileSync(path.join(ROOT, pin.path));
  const nowSha = sha256Buffer(nowBuf);
  const ledgerOk = protectedLedgerValidation.ok;
  const ledgerDetail = {
    ok: protectedLedgerValidation.ok,
    sha256: protectedLedgerValidation.sha256,
    expectedSha256: ZERO_CHANGE_PROTECTED_LEDGER_SHA256,
    count: protectedLedgerValidation.shape?.count,
    errors: protectedLedgerValidation.errors,
  };
  if (pin.path === ROLE_POLICY_REL) {
    check(`n1-role-policy-identifier-codemod:${pin.path}`,
      ledgerOk
        && baseSha === pin.beforeSha256 && baseSha === '1b1e3007d30e18a0d29a4ff29f24e07a652e3219f2bccc7e005ed45f51b9cc63'
        && baseBuf.length === 20076
        && nowSha === ROLE_POLICY_N1_SHA256_PIN && nowSha === pin.afterSha256
        && nowSha !== pin.beforeSha256 && nowBuf.length === 20076,
      { before: pin.beforeSha256, base: baseSha, after: nowSha, expectedAfter: ROLE_POLICY_N1_SHA256_PIN, bytes: nowBuf.length, ledger: ledgerDetail });
  } else if (pin.path === INTEGRATION_TEST_REL_PIN) {
    const reverse = reverseN1IntegrationIdentifiers(nowBuf.toString('utf8'));
    const reverseSha = sha256Buffer(Buffer.from(reverse, 'utf8'));
    check(`n1-cd-n1-01-integration-test-identifier-codemod:${pin.path}`,
      ledgerOk
        && baseSha === INTEGRATION_TEST_BASE_SHA256_PIN && baseSha === pin.beforeSha256
        && baseBuf.length === 57369
        && nowSha === INTEGRATION_TEST_N1_SHA256_PIN && nowSha === pin.afterSha256
        && nowBuf.length === 57477
        && reverseSha === INTEGRATION_TEST_BASE_SHA256_PIN,
      { before: INTEGRATION_TEST_BASE_SHA256_PIN, base: baseSha, after: nowSha, expectedAfter: INTEGRATION_TEST_N1_SHA256_PIN, reverseProjectionSha256: reverseSha, reverseProjectionMatchesW1Patched: reverseSha === INTEGRATION_TEST_BASE_SHA256_PIN, bytes: nowBuf.length, decision: 'CD-N1-01', ledger: ledgerDetail });
  } else {
    check(`protected-zero-diff:${pin.path}`,
      ledgerOk
        && baseSha === pin.beforeSha256 && baseSha === pin.afterSha256
        && nowSha === pin.beforeSha256 && nowSha === pin.afterSha256
        && baseBuf.length === nowBuf.length,
      { expected: pin.beforeSha256, base: baseSha, now: nowSha, bytes: nowBuf.length, ledger: ledgerDetail });
  }
}

// N1 naming cleanup: b1-attestation / b1-recall-projection remain byte-identical; the five migrated suites are pinned to N1 hashes.
const unchangedTestFiles = [
  'packages/memory-runtime/tests/sidecar/b1-attestation.test.ts',
  'packages/memory-runtime/tests/sidecar/b1-recall-projection.test.ts',
];
for (const rel of unchangedTestFiles) {
  const baseSha = sha256Buffer(gitFile(rel));
  const nowSha = sha256File(path.join(ROOT, rel));
  check(`unmodified-test-byte-identical:${rel}`, baseSha === nowSha, { baseSha, nowSha });
}
const migratedTests = [
  ['packages/memory-runtime/tests/sidecar/evidence-static-gate.test.ts', AUTHORIZED_MIGRATED_STATIC_GATE_TEST_SHA256],
  ['packages/memory-runtime/tests/sidecar/b1-evidence-role.test.ts', 'b342cf6cffd0a10c25260e944119199e130c4995ae686f169c957fa442a2895a'],
  ['packages/memory-runtime/tests/sidecar/evidence-properties.test.ts', 'c0f1896e7ad5bd82fcb773b4aba8acace225370945c83d4dcfe41cac8b46a5d7'],
  ['packages/memory-runtime/tests/sidecar/evidence-perf.test.ts', '80e47d7152333eebbbd64f58c541fbe9f146721aadda14aaad7d7b36ec4c459d'],
  ['packages/memory-runtime/tests/sidecar/evidence-datasheet.test.ts', 'e9f309f29b3109f4a6e5d41acec7aa9e2cbb27e2bc34f04e1badcf5a8223095f'],
];
for (const [rel, expectedSha] of migratedTests) {
  const nowSha = sha256File(path.join(ROOT, rel));
  check(`n1-migrated-test-sha:${rel}`, nowSha === expectedSha, { expectedSha, nowSha });
}

// Sidecar root .ts count and no new root .ts vs base.
const sidecarRoot = path.join(ROOT, 'packages/memory-runtime/src/sidecar');
const rootTsNow = fs.readdirSync(sidecarRoot).filter((f) => f.endsWith('.ts')).sort();
const rootTsBase = execFileSync('git', ['ls-tree', '--name-only', `${BASE_COMMIT}:packages/memory-runtime/src/sidecar`], { cwd: ROOT, encoding: 'utf8' })
  .split('\n').filter((f) => f.endsWith('.ts')).sort();
const newRootTs = rootTsNow.filter((f) => !rootTsBase.includes(f));
check('sidecar-root-zero-new-ts', newRootTs.length === 0 && rootTsNow.length === 45, { rootTsCount: rootTsNow.length, newRootTs });

// FREEZE-LAYOUT formal frozen module manifest is the sole final layout authority
// (scripts/evidence/frozen-module-manifest.preview.json remains historical input only).
const frozenManifestRel = 'docs/design/0.4.0-unified-lexicon/freeze-layout/frozen-module-manifest.json';
const frozenManifestAbs = path.join(ROOT, frozenManifestRel);
const frozenManifestBytes = fs.readFileSync(frozenManifestAbs);
const frozenManifestFileSha256 = sha256Buffer(frozenManifestBytes);
const frozenManifest = JSON.parse(frozenManifestBytes.toString('utf8'));
const frozenManifestSelfCore = { ...frozenManifest };
delete frozenManifestSelfCore.manifestSha256;
delete frozenManifestSelfCore.w2Rev8ResignInputs;
const recomputedFrozenManifestSelfSha256 = sha256Text(canonical(frozenManifestSelfCore));
const lexiconDir = path.join(sidecarRoot, 'evidence/lexicon');
const lexiconTs = fs.readdirSync(lexiconDir).filter((f) => f.endsWith('.ts')).sort();
const frozenPaths = frozenManifest.frozenModulePathsSorted ?? [];
const expectedLexiconNames = frozenPaths.map((p) => p.split('/').pop()).sort();
const sidecarAllTs = [];
(function walk(dir, prefix = '') {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
    else if (entry.isFile() && entry.name.endsWith('.ts')) sidecarAllTs.push(rel);
  }
})(sidecarRoot);
const frozenModuleFileShasOk = (frozenManifest.frozenModuleFiles ?? []).length === 25
  && frozenManifest.frozenModuleFiles.every((f) => JSON.stringify(f.path) && sha256File(path.join(ROOT, f.path)) === f.sha256)
  && JSON.stringify((frozenManifest.frozenModuleFiles ?? []).map((f) => f.path)) === JSON.stringify(frozenPaths);
check('lexicon-K25-module-paths-exact',
  frozenManifest.status === 'final-frozen-layout-v1'
    && frozenManifest.manifestSha256 === recomputedFrozenManifestSelfSha256
    && lexiconTs.length === 25
    && JSON.stringify(lexiconTs) === JSON.stringify(expectedLexiconNames)
    && frozenModuleFileShasOk,
  { lexiconTs, expectedLexiconNames, status: frozenManifest.status, manifestSha256: frozenManifest.manifestSha256, recomputedManifestSha256: recomputedFrozenManifestSelfSha256, frozenModuleFileShasOk });
check('frozen-manifest-86-plus-K-formula',
  frozenManifest.status === 'final-frozen-layout-v1'
    && frozenManifest.computedCounts?.K === 25
    && frozenManifest.computedCounts?.sourceCount86PlusK === 111
    && frozenManifest.computedCounts?.derivedCount4Times86PlusK === 444
    && frozenManifest.computedCounts?.actualSidecarTsCount === 111
    && frozenManifest.computedCounts?.distSidecarJsCount === 111
    && frozenManifest.computedCounts?.distAllFiles === 444
    && frozenManifest.sidecarRootNewTsFilesCount === 0
    && sidecarAllTs.length === 111
    && frozenManifest.computedCounts?.derivedCount4Times86PlusK === 4 * (86 + 25),
  {
    sidecarTsCount: sidecarAllTs.length,
    computedCounts: frozenManifest.computedCounts,
    status: frozenManifest.status,
    manifestSha256: frozenManifest.manifestSha256,
    manifestFileSha256: frozenManifestFileSha256,
  });
check('frozen-module-paths-under-lexicon-dir', frozenPaths.every((p) => p.startsWith('packages/memory-runtime/src/sidecar/evidence/lexicon/') && p.endsWith('.ts')), frozenPaths.length);

// No @ts-nocheck in evidence domain sources.
const evidenceFiles = [
  'packages/memory-runtime/src/sidecar/evidence.ts',
  ...fs.readdirSync(path.join(sidecarRoot, 'evidence')).filter((f) => f.endsWith('.ts')).map((f) => `packages/memory-runtime/src/sidecar/evidence/${f}`),
  ...frozenPaths,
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
const CONTROL_PLANE_MODULES = new Set(['hash-arena.ts','integrity-credential.ts','lru-and-budget.ts','pack-registry-loader.ts','pack-validator.ts','direction-classifier.ts','proposal-gate.ts','proposal-store.ts','rollout-state-machine.ts','gray-governance.ts','self-learning-proposer.ts','self-learning-daemon.ts']);
const purityViolations = [];
for (const rel of evidenceFiles) {
  if (CONTROL_PLANE_MODULES.has(rel.split('/').pop())) continue;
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

// U2 hot-path import closure must exclude all control-plane modules and fs/zlib/http/process.env loader/gray.
const tsMod = await import('typescript');
const tsDefault = tsMod.default ?? tsMod;
const sidecarRootAbs = path.join(ROOT, 'packages/memory-runtime/src/sidecar');
const hotSeeds = ['evidence.ts','evidence/types.ts','evidence/grammar.ts','evidence/tokenizer.ts','evidence/structure.ts','evidence/blockers.ts','evidence/rules.ts','evidence/decision.ts'];
const closureVisited = new Set();
const closureStack = hotSeeds.slice();
while (closureStack.length > 0) {
  const rel = closureStack.pop();
  if (closureVisited.has(rel)) continue;
  closureVisited.add(rel);
  const abs = path.join(sidecarRootAbs, rel);
  if (!fs.existsSync(abs)) continue;
  const src = fs.readFileSync(abs, 'utf8');
  const sf = tsDefault.createSourceFile(rel, src, tsDefault.ScriptTarget.Latest, true, tsDefault.ScriptKind.TS);
  for (const st of sf.statements) {
    if (tsDefault.isImportDeclaration(st) && tsDefault.isStringLiteral(st.moduleSpecifier)) {
      const spec = st.moduleSpecifier.text;
      if (spec.startsWith('.')) closureStack.push(path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec)).replace(/\.js$/, '.ts'));
    }
  }
}
const closureViolations = [];
for (const rel of closureVisited) {
  const base = rel.split('/').pop();
  if (CONTROL_PLANE_MODULES.has(base)) closureViolations.push({ rel, label: 'control-plane-in-hot-closure' });
  const abs = path.join(sidecarRootAbs, rel);
  if (!fs.existsSync(abs)) continue;
  const src = fs.readFileSync(abs, 'utf8');
  for (const [label, re] of forbiddenPatterns) if (re.test(src)) closureViolations.push({ rel, label });
}
check('hot-path-import-closure-excludes-control-plane-and-io', closureViolations.length === 0, { visited: [...closureVisited].sort(), violations: closureViolations });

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
  finalFrozenLayout: {
    path: frozenManifestRel,
    manifestFileSha256: frozenManifestFileSha256,
    manifestSha256: frozenManifest.manifestSha256,
    status: frozenManifest.status,
    computedCounts: frozenManifest.computedCounts,
    note: 'Formal FREEZE-LAYOUT manifest is the sole final layout authority; preview manifest remains historical input.',
  },
};
const out = writeReport('docs/design/0.4.0-unified-lexicon/u1/protected-layout-verification.json', report);
console.log(JSON.stringify({ pass: report.pass, totalChecks: report.totalChecks, failedChecks: report.failedChecks, report: path.relative(ROOT, out) }, null, 2));
process.exit(report.pass ? 0 : 1);
