#!/usr/bin/env node
// Build N1 naming migration ledger + N1 verification summary from the working tree and refreshed evidence reports.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  PROTECTED_FILE_PINS, ZERO_CHANGE_PROTECTED_LEDGER_REL, ZERO_CHANGE_PROTECTED_LEDGER_SHA256,
  ROLE_POLICY_REL, ROLE_POLICY_BEFORE_SHA256, ROLE_POLICY_N1_SHA256,
  INTEGRATION_TEST_REL, INTEGRATION_TEST_BEFORE_SHA256, INTEGRATION_TEST_N1_SHA256,
  readAndValidateProtectedLedger, reverseN1IntegrationIdentifiers,
} from './n1-protected-manifest.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const U1_BASE = '42e32824eb6d476cb510e02cbc1ac3dab1f45ecf';
const V35_BASE = '5f55d1d39636114cbca6a3cadbd0eb158008237b';
const shaBuf = (b) => crypto.createHash('sha256').update(b).digest('hex');
const shaFile = (rel) => shaBuf(fs.readFileSync(path.join(ROOT, rel)));
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const gitShow = (ref, rel) => {
  try { return execFileSync('git', ['show', `${ref}:${rel}`], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { return null; }
};
const writeJson = (rel, data) => {
  const out = path.join(ROOT, rel);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(data, null, 2) + '\n', 'utf8');
  return out;
};

// ---- Mapping table summary ----
const mappingRel = 'scripts/evidence/n1-naming-mapping-table.json';
const mapping = readJson(mappingRel);
const renames = mapping.symbolMappings.filter((r) => r.action === 'rename-in-N1');
const keeps = mapping.symbolMappings.filter((r) => r.action === 'keep-name');
const FIVE_OLD = ['B1_AUTH_CONTEXT_WINDOW_CHARS', 'B1_VALUE_BLOCKED_CATEGORIES', 'B1_VALUE_BLOCKED_PHRASE_CATEGORIES', 'B1_GLUED_BLOCKED_CATEGORIES', 'B1_CANONICAL_CUES'];
const byOld = new Map(mapping.symbolMappings.map((r) => [r.oldName, r]));
const fiveMappedOk = FIVE_OLD.every((o) => byOld.has(o) && byOld.get(o).action === 'rename-in-N1' && byOld.get(o).keepLegacyAlias === false && byOld.get(o).newName.startsWith('EVIDENCE_'));

// ---- Changed files relative to the U1 main commit ----
const generatedReports = new Set([
  'docs/design/0.4.0-unified-lexicon/n1/naming-migration-ledger.json',
  'docs/design/0.4.0-unified-lexicon/n1/n1-verification-summary.json',
]);
const diffFiles = execFileSync('git', ['diff', '--name-only', '--no-renames', U1_BASE], { cwd: ROOT, encoding: 'utf8' })
  .split('\n').filter(Boolean);
const untrackedFiles = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: ROOT, encoding: 'utf8' })
  .split('\0').filter(Boolean);
const changedPaths = [...new Set([...diffFiles, ...untrackedFiles])]
  .filter((p) => exists(p) && !generatedReports.has(p)).sort();
const changedFiles = changedPaths.map((rel) => {
  const before = gitShow(U1_BASE, rel);
  const afterBuf = fs.readFileSync(path.join(ROOT, rel));
  const scope = rel.startsWith('packages/') ? (rel.includes('/tests/') ? 'tests' : 'src')
    : rel.startsWith('tests/') ? 'tests' : rel.startsWith('scripts/') ? 'scripts' : 'docs-evidence';
  return {
    scope,
    relativePath: rel,
    sha256BeforeN1: before ? shaBuf(before) : null,
    sha256AfterN1: shaBuf(afterBuf),
    bytesAfterN1: afterBuf.length,
    kind: before ? 'modified' : 'added',
  };
});

// ---- Protected files / fixtures / frozen docs ----
const protectedLedgerValidation = readAndValidateProtectedLedger(ROOT);
const protectedFiles = PROTECTED_FILE_PINS.map((pin) => {
  const baseBuf = gitShow(V35_BASE, pin.path);
  const nowBuf = fs.readFileSync(path.join(ROOT, pin.path));
  const baseSha = baseBuf ? shaBuf(baseBuf) : null;
  const nowSha = shaBuf(nowBuf);
  const isIntegration = pin.path === INTEGRATION_TEST_REL;
  let reverseProjectionSha256 = null;
  let reverseProjectionPass = null;
  if (isIntegration) {
    reverseProjectionSha256 = shaBuf(Buffer.from(reverseN1IntegrationIdentifiers(nowBuf.toString('utf8')), 'utf8'));
    reverseProjectionPass = reverseProjectionSha256 === INTEGRATION_TEST_BEFORE_SHA256;
  }
  const ledgerEntry = protectedLedgerValidation.ledger?.files?.find((f) => f && f.path === pin.path);
  const ledgerEntryOk = Boolean(ledgerEntry)
    && ledgerEntry.sha256At5f55d1d3 === pin.beforeSha256
    && (!Object.prototype.hasOwnProperty.call(ledgerEntry, 'sha256InN1') || ledgerEntry.sha256InN1 === pin.afterSha256);
  return {
    path: pin.path,
    policy: pin.policy,
    ...(isIntegration ? { decision: 'CD-N1-01', reverseProjectionSha256, reverseProjectionMatchesW1Patched: reverseProjectionPass } : {}),
    sha256At5f55d1d3: baseSha,
    expectedBeforeSha256: pin.beforeSha256,
    sha256Now: nowSha,
    expectedAfterSha256: pin.afterSha256,
    bytesAt5f55d1d3: baseBuf ? baseBuf.length : null,
    bytesNow: nowBuf.length,
    ledgerEntryPresent: Boolean(ledgerEntry),
    ledgerEntryOk,
    ledgerIntegrityOk: protectedLedgerValidation.ok,
    pass: protectedLedgerValidation.ok && ledgerEntryOk
      && baseSha === pin.beforeSha256 && nowSha === pin.afterSha256
      && (isIntegration ? reverseProjectionPass === true : true)
      && (pin.path === ROLE_POLICY_REL ? nowSha === ROLE_POLICY_N1_SHA256 && nowSha !== pin.beforeSha256 : true)
      && (isIntegration ? nowSha !== pin.beforeSha256 : true),
  };
});
const fixtures = [
  ['tests/fixtures/memory-extraction-b1/b1-r12-redaction-b1-rules-1.json', 'fa70430fe7b29293a89d7c04879dd38e50a367819e26970391ac03efb018208c'],
  ['tests/fixtures/memory-extraction-b1/b1-r10-tuple-allowlist-v1.json', '38805d3b2fde314208cc77b1dc6a14b5e6a05fa6c8dd64d66f5fd2a2b8ae944e'],
  ['tests/fixtures/memory-extraction-b1/b1-r10-normalization-vectors.json', 'dd3562e1b387750728a34f7980ce83e4657f2ea980e23477d6055b9b9f6429ae'],
  ['tests/fixtures/memory-extraction-b1/b1-r10-hmac-canonical-vectors.json', '0cc3db1a4788cb5dc31e59a47f4f46f3a849cae95c0dd888b72442f5277b2cd9'],
].map(([pathRel, expected]) => ({ path: pathRel, sha256: shaFile(pathRel), expected, pass: shaFile(pathRel) === expected }));
const frozenDocs = [
  ['docs/design/0.4.0-unified-lexicon/W1-evidence-unified-lexicon-contract-v4-final.md', '9878b3ad7df7aacab9129a0726dcf1c7967aa8a0bc06b01dfcfdb73790cb79e8'],
  ['docs/design/0.4.0-unified-lexicon/W1-evidence-unified-lexicon-contract-v4.manifest.json', '22da72a6123799dbbb41a1e7b78ce803aaf0365bc83042fee4958e2a7596bdc8'],
  ['docs/design/0.4.0-unified-lexicon/canonical-artifacts-ledger.json', '5e0a4dad589202937e779ff262f5f074223f3bd03ff3ae06f09b11f67713ecff'],
  ['docs/design/0.4.0-unified-lexicon/G0-FORMAL-FREEZE-RECORD-20261225.json', '2858ccfffd0f91a3d22014397f8567d5ee24261c1aae580c8e288e0356f38627'],
].map(([pathRel, expected]) => ({ path: pathRel, sha256: shaFile(pathRel), expected, pass: shaFile(pathRel) === expected }));

// ---- Seed pack migration ----
function parseSeedPacks(text) {
  const mp = /export const SEED_PACKS(?:: LexiconPack\[\])? = JSON\.parse\(("(?:[^"\\]|\\.)*")\);/.exec(text);
  const mr = /export const SEED_REGISTRY(?:: LexiconRegistry)? = JSON\.parse\(("(?:[^"\\]|\\.)*")\);/.exec(text);
  return { packs: JSON.parse(JSON.parse(mp[1])), registry: JSON.parse(JSON.parse(mr[1])) };
}
const seedRel = 'packages/memory-runtime/src/sidecar/evidence/lexicon/seed-packs.ts';
const seedBefore = parseSeedPacks(gitShow(U1_BASE, seedRel).toString('utf8'));
const seedAfter = parseSeedPacks(fs.readFileSync(path.join(ROOT, seedRel), 'utf8'));
const seedPackMigration = seedAfter.packs.map((pk) => {
  const before = seedBefore.packs.find((x) => x.packId === pk.packId);
  return {
    packId: pk.packId,
    contentHashBefore: before.contentHash,
    contentHashAfter: pk.contentHash,
    grammarVersionBefore: before.compatibility.grammarVersion,
    grammarVersionAfter: pk.compatibility.grammarVersion,
    rulePrefixBefore: before.compatibility.rulePrefix,
    rulePrefixAfter: pk.compatibility.rulePrefix,
    grammarHash: pk.compatibility.grammarHash,
    trustPolicyVersion: pk.compatibility.trustPolicyVersion,
    parserSemanticsHash: pk.compatibility.parserSemanticsHash,
  };
});
const seedMigration = {
  packs: seedPackMigration,
  registryActiveCanonical: seedAfter.registry.activeCanonical,
  fallbackCanonicalCompositionHashBefore: seedBefore.registry.fallbackCanonicalCompositionHash,
  fallbackCanonicalCompositionHashAfter: seedAfter.registry.fallbackCanonicalCompositionHash,
  parserSemanticsHash: seedAfter.registry.parserSemanticsHash,
  budgetPolicyHash: seedAfter.registry.budgetPolicyHash,
  mergeSemanticsVersion: seedAfter.registry.mergeSemanticsVersion,
  n1SchemaConsts: { grammarVersion: 'evidence-grammar-v4', rulePrefix: 'evidence-auth-v1:' },
};

// ---- Evidence reports ----
const reportPaths = {
  gn1NamingGate: 'docs/design/0.4.0-unified-lexicon/n1/gn1-naming-gate-report.json',
  budgetBoundary: 'docs/design/0.4.0-unified-lexicon/u1/budget-boundary-verification.json',
  protectedGolden: 'docs/design/0.4.0-unified-lexicon/u1/protected-golden-verification.json',
  interfaces: 'docs/design/0.4.0-unified-lexicon/u1/interfaces-verification.json',
  protectedLayout: 'docs/design/0.4.0-unified-lexicon/u1/protected-layout-verification.json',
  staticGateNonWeakening: 'docs/design/0.4.0-unified-lexicon/u1/static-gate-nonweakening-report.json',
  mutations: 'docs/design/0.4.0-unified-lexicon/u1/mutation-kill-report.json',
  o2_90k: 'docs/design/0.4.0-unified-lexicon/u1/90k-o2-verification.json',
  fullDiff60k: 'docs/design/0.4.0-unified-lexicon/u1/full-diff-60k.json',
  tokenizerDiff300k: 'docs/design/0.4.0-unified-lexicon/u1/tokenizer-diff-300k.json',
  structureDiff200k: 'docs/design/0.4.0-unified-lexicon/u1/structure-diff-200k.json',
  fastDiff5m: 'docs/design/0.4.0-unified-lexicon/u1/fast-diff-5m.json',
  evaluate200k: 'docs/design/0.4.0-unified-lexicon/u1/evaluate-candidate-200k.json',
  jestSummary: 'docs/design/0.4.0-unified-lexicon/n1/jest-verification-summary.json',
  cleanArchive: 'docs/design/0.4.0-unified-lexicon/u1/clean-archive-verification.json',
  verifyManifest: 'docs/design/0.4.0-unified-lexicon/u1/verify-memory-extraction-manifest.json',
  trackBP1AttackReproduction: 'docs/design/0.4.0-unified-lexicon/n1/track-b-p1-1-attack-reproduction.json',
};
const reports = {};
for (const [k, rel] of Object.entries(reportPaths)) reports[k] = exists(rel) ? readJson(rel) : null;

const checks = {
  gn1NamingGate: reports.gn1NamingGate ? { pass: reports.gn1NamingGate.pass, totalChecks: reports.gn1NamingGate.totalChecks, passedChecks: reports.gn1NamingGate.passedChecks, failedChecks: reports.gn1NamingGate.failedChecks, scannedSourceFileCount: reports.gn1NamingGate.scannedSourceFileCount, scannedTestFileCount: reports.gn1NamingGate.scannedTestFileCount, scannedFilesManifestHash: reports.gn1NamingGate.scannedFilesManifestHash } : null,
  protectedGolden: reports.protectedGolden ? { pass: reports.protectedGolden.pass, checkedCount: reports.protectedGolden.checkedCount, failedCount: reports.protectedGolden.failedCount, vectorsHashMatches: reports.protectedGolden.vectorsHashMatches } : null,
  interfaces: reports.interfaces ? { pass: reports.interfaces.pass, facadePublicFunctionCount: reports.interfaces.facadePublicFunctionCount, decisionPublicFunctionCount: reports.interfaces.decisionPublicFunctionCount, shapePass: reports.interfaces.decisionShape?.shapePass, seedO1Values: reports.interfaces.seedO1Values } : null,
  protectedLayout: reports.protectedLayout ? { pass: reports.protectedLayout.pass, totalChecks: reports.protectedLayout.totalChecks, passedChecks: reports.protectedLayout.passedChecks, failedChecks: reports.protectedLayout.failedChecks } : null,
  staticGateNonWeakening: reports.staticGateNonWeakening ? { pass: reports.staticGateNonWeakening.pass, summary: reports.staticGateNonWeakening.summary, staticGateTestFileSha256: reports.staticGateNonWeakening.staticGateTestFileSha256 } : null,
  mutations: reports.mutations ? { pass: reports.mutations.pass, killedMutants: reports.mutations.killedMutants, totalMutants: reports.mutations.totalMutants, harnessErrorCount: reports.mutations.harnessErrorCount, cleanControlPass: reports.mutations.cleanControl?.pass } : null,
  budgetBoundary: reports.budgetBoundary ? { pass: reports.budgetBoundary.pass, boundaryN: reports.budgetBoundary.boundaryN, boundaryDiffCount: reports.budgetBoundary.boundaryDiffCount, checksPassed: reports.budgetBoundary.checks?.filter((c) => c.pass).length, checksTotal: reports.budgetBoundary.checks?.length } : null,
  o2_90k: reports.o2_90k ? { pass: reports.o2_90k.pass, corpusSize: reports.o2_90k.corpusSize, corpusSha256: reports.o2_90k.corpusSha256, vectorDiffCount: reports.o2_90k.isEvidenceP2DbOpaqueAtomV3VectorParity?.vectorDiffCount ?? reports.o2_90k.isB1P2DbOpaqueAtomV3VectorParity?.vectorDiffCount, criticalZeroPass: reports.o2_90k.criticalZeroPass, countersEqualBase: reports.o2_90k.countersEqualBase, frozenChecks: reports.o2_90k.frozenChecks, p3d: reports.o2_90k.p3d, nonSeedCompositionO1O2: reports.o2_90k.nonSeedCompositionO1O2 } : null,
  fullDiff60k: reports.fullDiff60k ? { pass: reports.fullDiff60k.pass, N: reports.fullDiff60k.N, totalMismatchCount: reports.fullDiff60k.totalMismatchCount, budgetSharing: reports.fullDiff60k.allBudgetSharingIdentityPass, budgetExhaustion: reports.fullDiff60k.budgetExhaustionFailClosed?.pass } : null,
  tokenizerDiff300k: reports.tokenizerDiff300k ? { pass: reports.tokenizerDiff300k.pass, N: reports.tokenizerDiff300k.N, totalDiffCount: reports.tokenizerDiff300k.totalDiffCount, rawGrammarListDiff: reports.tokenizerDiff300k.rawGrammarListDiff } : null,
  structureDiff200k: reports.structureDiff200k ? { pass: reports.structureDiff200k.pass, N: reports.structureDiff200k.N, totalDiffCount: reports.structureDiff200k.totalDiffCount } : null,
  fastDiff5m: reports.fastDiff5m ? { pass: reports.fastDiff5m.pass, N: reports.fastDiff5m.N, totalMismatchCount: reports.fastDiff5m.totalMismatchCount } : null,
  evaluate200k: reports.evaluate200k ? { pass: reports.evaluate200k.pass, N: reports.evaluate200k.N, mismatchCount: reports.evaluate200k.mismatchCount } : null,
  jestSummary: reports.jestSummary ? { pass: reports.jestSummary.pass, totalExpectedTests: reports.jestSummary.totalExpectedTests, totalTests: reports.jestSummary.totalTests, totalPassed: reports.jestSummary.totalPassed, totalFailed: reports.jestSummary.totalFailed, totalBlocked: reports.jestSummary.totalBlocked, groups: Object.fromEntries(Object.entries(reports.jestSummary.groups || {}).map(([k, g]) => [k, { expectedTotal: g.expectedTotal, total: g.total, passed: g.passed, failed: g.failed, blocked: g.blocked ?? 0, pass: g.pass }])), blockedSuites: reports.jestSummary.blockedSuites, contractConflict: reports.jestSummary.contractConflict, perfThresholdsUnchanged: reports.jestSummary.perfThresholdsUnchanged, perfLowHeapTestPresent: reports.jestSummary.perfLowHeapTestPresent } : null,
  cleanArchive: reports.cleanArchive ? { pass: reports.cleanArchive.pass, commitSha: reports.cleanArchive.commitSha, buildExitCode: reports.cleanArchive.buildExitCode, runnerExitCode: reports.cleanArchive.runnerExitCode, staticGateJestPassed: reports.cleanArchive.staticGateJestPassed, staticGateJestTotal: reports.cleanArchive.staticGateJestTotal } : null,
  trackBP1AttackReproduction: reports.trackBP1AttackReproduction ? { pass: reports.trackBP1AttackReproduction.pass, negativeCases: reports.trackBP1AttackReproduction.negativeCases?.map((c) => ({ id: c.id, runnerExitCode: c.runnerExitCode, manifestWritten: c.manifestWritten, expectedErrorPresent: c.expectedErrorPresent })) } : null,
  verifyManifest: reports.verifyManifest ? { dirty: reports.verifyManifest.dirty, exitCode: reports.verifyManifest.exitCode, buildHash: reports.verifyManifest.buildHash, expectedFiles: reports.verifyManifest.sourceBuild?.expectedFiles, expectedAllFiles: reports.verifyManifest.sourceBuild?.expectedAllFiles, fixtureCount: reports.verifyManifest.fixtures?.length, grammarVersion: reports.verifyManifest.checks?.find((c) => c.name === 'pr3-evidence-engine')?.grammarVersion, grammarHash: reports.verifyManifest.checks?.find((c) => c.name === 'pr3-evidence-engine')?.grammarHash, seedO1Anchor: reports.verifyManifest.checks?.find((c) => c.name === 'u1-unified-lexicon-v4')?.seedO1Anchor, nonSeedO1Composition: reports.verifyManifest.checks?.find((c) => c.name === 'u1-unified-lexicon-v4')?.nonSeedO1Composition, packTamperRejected: reports.verifyManifest.checks?.find((c) => c.name === 'u1-unified-lexicon-v4')?.packTamperRejected } : null,
};

const ledger = {
  schemaVersion: 'unified-lexicon-n1-naming-migration-ledger-v1',
  branch: 'feat/0.4-n1-naming-cleanup',
  baseMainCommit: U1_BASE,
  baselineV35Commit: V35_BASE,
  mappingTable: {
    path: mappingRel,
    sha256: shaFile(mappingRel),
    summary: {
      totalDistinctSymbolsInventoried: mapping.summary.totalDistinctSymbolsInventoried,
      symbolsToRenameInN1: renames.length,
      symbolsAlreadyGenericKeepName: keeps.length,
      collisionsAmongNewNames: mapping.summary.collisionsAmongNewNames,
      keepLegacyAliasForAllRenames: renames.every((r) => r.keepLegacyAlias === false),
      fiveFlaggedConstsMapped: fiveMappedOk,
    },
  },
  changedFiles,
  protectedFiles,
  protectedLedger: {
    path: ZERO_CHANGE_PROTECTED_LEDGER_REL,
    sha256: protectedLedgerValidation.sha256,
    expectedSha256: ZERO_CHANGE_PROTECTED_LEDGER_SHA256,
    ok: protectedLedgerValidation.ok,
    errors: protectedLedgerValidation.errors,
    count: protectedLedgerValidation.shape?.count ?? 0,
    paths: protectedLedgerValidation.shape?.paths ?? [],
    hardcodedProtectedFileCount: PROTECTED_FILE_PINS.length,
  },
  fixtures,
  frozenDocs,
  seedPackMigration: seedMigration,
  nonGoalBoundaries: {
    activeCanonicalCompositionHashPolicy: 'seed packs/registry content hashes rebuilt; grammarHash stays 0f56f03b4661931616b4c41d6e01e1d8e8aba54569057c79eb3a98581d591bd5 via frozen preimage domain',
    nonSeedGrammarVersion: 'evidence-lexicon-v4 (unchanged)',
    sidecarRootNewTsCount: 0,
    lexiconModuleCountK: 25,
    sidecarAllTsCount: 111,
    sidecarDistAllFileCount: 444,
    trustPolicyVersionKeep: 'b1-trust-v1',
    normalizationKeep: 'nfkc-utf16-v1 / 15.1.0',
  },
};
const ledgerOut = writeJson('docs/design/0.4.0-unified-lexicon/n1/naming-migration-ledger.json', ledger);

const summary = {
  schemaVersion: 'unified-lexicon-n1-verification-summary-v1',
  branch: 'feat/0.4-n1-naming-cleanup',
  baseMainCommit: U1_BASE,
  baselineV35Commit: V35_BASE,
  mappingTable: ledger.mappingTable,
  protectedLedger: ledger.protectedLedger,
  protectedFilesAllPass: protectedLedgerValidation.ok && protectedFiles.every((p) => p.pass),
  fixturesAllPass: fixtures.every((f) => f.pass),
  frozenDocsAllPass: frozenDocs.every((d) => d.pass),
  seedPackMigration: seedMigration,
  evidence: checks,
  evidenceReports: reportPaths,
  decisionRecord: {
    id: 'CD-N1-01',
    path: 'docs/design/0.4.0-unified-lexicon/n1/CD-N1-01-chief-decision-20261228.md',
    sha256: shaFile('docs/design/0.4.0-unified-lexicon/n1/CD-N1-01-chief-decision-20261228.md'),
    summary: 'Protected integration test authorized for one-time identifier-only AST codemod of computeB1SourceChunkId→computeEvidenceSourceChunkId and evaluateB1Candidate→evaluateEvidenceCandidate; reverse projection must equal W1 patched sha256 45451412…; no legacy aliases; frozen G0 docs unchanged.',
  },
  integrationTestCodemodProof: {
    path: INTEGRATION_TEST_REL,
    baseBeforeSha256: INTEGRATION_TEST_BEFORE_SHA256,
    n1AfterSha256: INTEGRATION_TEST_N1_SHA256,
    reverseProjectionSha256: protectedFiles.find((f) => f.path === INTEGRATION_TEST_REL)?.reverseProjectionSha256 ?? null,
    reverseProjectionMatchesW1Patched: protectedFiles.find((f) => f.path === INTEGRATION_TEST_REL)?.reverseProjectionMatchesW1Patched ?? false,
    reverseRule: 'replaceAll computeEvidenceSourceChunkId→computeB1SourceChunkId; evaluateEvidenceCandidate→evaluateB1Candidate',
  },
  protectedBoundaryPins: {
    ledgerSha256: protectedLedgerValidation.sha256,
    ledgerExpectedSha256: ZERO_CHANGE_PROTECTED_LEDGER_SHA256,
    rolePolicyBeforeSha256: ROLE_POLICY_BEFORE_SHA256,
    rolePolicyAfterSha256: ROLE_POLICY_N1_SHA256,
    integrationTestBeforeSha256: INTEGRATION_TEST_BEFORE_SHA256,
    integrationTestAfterSha256: INTEGRATION_TEST_N1_SHA256,
    hardcodedManifestPath: 'scripts/evidence/n1-protected-manifest.mjs',
    ledgerIntegrityOk: protectedLedgerValidation.ok,
  },
  evidenceCommitSemantics: {
    note: 'Self-referential commit fields: verify-memory-extraction-manifest.json commit is recorded at generation time on a clean tree before the final evidence commit; clean-archive-verification.json commitSha is the code/test commit archived and tested (parent of the evidence refresh commit). Final branch evidence commit is reported separately by Chief session.send.',
    codeCommitTestedByCleanArchive: reports.cleanArchive?.commitSha ?? null,
    verifyManifestCommit: reports.verifyManifest?.commit ?? null,
    finalEvidenceCommit: 'reported separately (cannot embed own commit sha without self-reference)',
  },
  openItems: [],
  acceptedNonBlocking: [
    {
      id: 'P2-4',
      status: 'accepted-non-blocking',
      detail: 'Private/legacy B1/b1 identifiers and comments outside the 215-symbol mapping (e.g., computeB1Scope, isB1ClosedWord, b1-ingest/candidates exports, protected normalization/trust-score exports) are not old export aliases and do not affect NC-2/G-N1; no behavior change in this slice.',
    },
  ],
  p2Closure: {
    'P2-1': 'gn1 check 5 now pins role-policy exact after-sha 29cf26ad… and full hardcoded 10-file manifest + ledger integrity.',
    'P2-2': 'commit semantics documented in evidenceCommitSemantics (code commit vs evidence commit / self-referential fields).',
    'P2-3': 'gn1 check 9 directly validates formal docs/design/0.4.0-unified-lexicon/n1/unified-lexicon-v4.schema.json enum/const zero b1 and const values, in addition to baseline simulation.',
    'P2-4': 'recorded as accepted/non-blocking above.',
  },
  resolvedItems: [
    {
      id: 'PROTECTED_INTEGRATION_TEST_LEGACY_IMPORTS_CONFLICT',
      resolution: 'CD-N1-01',
      detail: 'Resolved by pinned reversible two-identifier AST codemod in protected integration test; 12 integration tests pass (208/208 Jest).',
    },
    {
      id: 'MAPPING_NEW_NAME_COLLISION_WITH_CANDIDATES_TS',
      severity: 'resolved-minimal',
      detail: 'Mapping B1CandidateKind→CandidateKind and B1Confirmation→Confirmation collided in sidecar barrel index.ts with pre-existing identical types in candidates.ts; resolved by explicit role-policy re-export list omitting duplicate type names (no aliases, no API semantic change).',
    },
  ],
};
const summaryOut = writeJson('docs/design/0.4.0-unified-lexicon/n1/n1-verification-summary.json', summary);
console.log(JSON.stringify({ ledger: path.relative(ROOT, ledgerOut), summary: path.relative(ROOT, summaryOut), changedFiles: changedFiles.length, protectedPass: ledger.protectedFiles.every((p) => p.pass), fixturesPass: ledger.fixtures.every((f) => f.pass), frozenDocsPass: ledger.frozenDocs.every((d) => d.pass), openItems: summary.openItems.map((o) => o.id) }, null, 2));
