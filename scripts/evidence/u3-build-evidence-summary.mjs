#!/usr/bin/env node
// Aggregate U3 evidence reports + protected/frozen asset integrity into u3-verification-summary.json.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  PROTECTED_FILE_PINS, ZERO_CHANGE_PROTECTED_LEDGER_SHA256, readAndValidateProtectedLedger,
  ROLE_POLICY_N1_SHA256, INTEGRATION_TEST_N1_SHA256, INTEGRATION_TEST_BEFORE_SHA256,
} from './n1-protected-manifest.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const U3 = 'docs/design/0.4.0-unified-lexicon/u3';
const shaFile = (rel) => crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const reportFiles = [
  'g-u3-1-t2-gray-noninterference-o4.json',
  'g-u3-2-privacy-six-gates-impact-hint.json',
  'g-u3-3-t1-closed-transforms-22-counterexamples-protected-golden.json',
  'g-u3-4-rollout-state-machine-fault-injection-storage.json',
  'g-u3-5-p1-4-credential-0600-hmac-ajv-proof-rerun.json',
  'layout-verification.json',
  'jest-verification-summary.json',
  'differential-verification.json',
  'verify-memory-extraction-manifest.json',
  'clean-archive-verification.json',
];

const reports = {};
let allPass = true;
for (const name of reportFiles) {
  const rel = `${U3}/${name}`;
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) {
    reports[name] = { path: rel, exists: false, pass: false };
    allPass = false;
    continue;
  }
  let data = null;
  try { data = JSON.parse(fs.readFileSync(abs, 'utf8')); } catch { data = null; }
  const pass = Boolean(data && (data.pass === true || (data.dirty === false && data.exitCode === 0)));
  reports[name] = {
    path: rel,
    sha256: shaFile(rel),
    pass,
    summary: data ? {
      schemaVersion: data.schemaVersion ?? null,
      pass: data.pass ?? null,
      totalChecks: data.totalChecks ?? null,
      passedChecks: data.passedChecks ?? null,
      failedChecks: Array.isArray(data.failedChecks) ? data.failedChecks.length : null,
      totalTests: data.totalTests ?? null,
      totalPassed: data.totalPassed ?? null,
      totalFailed: data.totalFailed ?? null,
    } : null,
  };
  if (!pass) allPass = false;
}

const verifyManifest = fs.existsSync(path.join(ROOT, `${U3}/verify-memory-extraction-manifest.json`))
  ? readJson(`${U3}/verify-memory-extraction-manifest.json`) : null;
const cleanArchive = fs.existsSync(path.join(ROOT, `${U3}/clean-archive-verification.json`))
  ? readJson(`${U3}/clean-archive-verification.json`) : null;
const differential = fs.existsSync(path.join(ROOT, `${U3}/differential-verification.json`))
  ? readJson(`${U3}/differential-verification.json`) : null;
const jestSummary = fs.existsSync(path.join(ROOT, `${U3}/jest-verification-summary.json`))
  ? readJson(`${U3}/jest-verification-summary.json`) : null;
let headAtSummaryGeneration = null;
try { headAtSummaryGeneration = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { headAtSummaryGeneration = null; }

const evidenceCommitSemantics = {
  note: 'Self-referential commit fields: verify-memory-extraction-manifest.json commit is recorded at generation time on a clean tree before the final evidence commit; clean-archive-verification.json commitSha is the code/evidence commit archived and tested; this summary is committed afterwards, so final branch evidence commit HEAD is reported separately by session.send and cannot embed its own commit sha without self-reference.',
  codeCommitTestedByCleanArchive: cleanArchive?.commitSha ?? null,
  verifyManifestCommit: verifyManifest?.commit ?? null,
  headAtSummaryGeneration,
  finalEvidenceCommit: 'reported separately in Chief session.send (cannot embed own commit sha without self-reference)',
  codeHashConsistency: verifyManifest?.dirty === false
    && cleanArchive?.pass === true
    && verifyManifest?.sourceBuild?.expectedFiles === 111
    && verifyManifest?.sourceBuild?.expectedAllFiles === 444
    && verifyManifest?.checks?.some((c) => c.name === 'u1-unified-lexicon-v4' && c.lexiconModuleCountK === 25 && c.sidecarRootNewTsCount === 0),
};

const protectedLedger = readAndValidateProtectedLedger(ROOT);
const protectedFiles = PROTECTED_FILE_PINS.map((pin) => ({
  path: pin.path,
  expectedAfterSha256: pin.afterSha256,
  actualSha256: shaFile(pin.path),
  pass: shaFile(pin.path) === pin.afterSha256,
}));
const frozenDocs = [
  ['docs/design/0.4.0-unified-lexicon/W1-evidence-unified-lexicon-contract-v4-final.md', '9878b3ad7df7aacab9129a0726dcf1c7967aa8a0bc06b01dfcfdb73790cb79e8'],
  ['docs/design/0.4.0-unified-lexicon/W1-evidence-unified-lexicon-contract-v4.manifest.json', '22da72a6123799dbbb41a1e7b78ce803aaf0365bc83042fee4958e2a7596bdc8'],
  ['docs/design/0.4.0-unified-lexicon/canonical-artifacts-ledger.json', '5e0a4dad589202937e779ff262f5f074223f3bd03ff3ae06f09b11f67713ecff'],
  ['docs/design/0.4.0-unified-lexicon/G0-FORMAL-FREEZE-RECORD-20261225.json', '2858ccfffd0f91a3d22014397f8567d5ee24261c1aae580c8e288e0356f38627'],
].map(([rel, expected]) => ({ path: rel, expected, actual: shaFile(rel), pass: shaFile(rel) === expected }));
const fixtures = [
  ['tests/fixtures/memory-extraction-b1/b1-r12-redaction-b1-rules-1.json', 'fa70430fe7b29293a89d7c04879dd38e50a367819e26970391ac03efb018208c'],
  ['tests/fixtures/memory-extraction-b1/b1-r10-tuple-allowlist-v1.json', '38805d3b2fde314208cc77b1dc6a14b5e6a05fa6c8dd64d66f5fd2a2b8ae944e'],
  ['tests/fixtures/memory-extraction-b1/b1-r10-normalization-vectors.json', 'dd3562e1b387750728a34f7980ce83e4657f2ea980e23477d6055b9b9f6429ae'],
  ['tests/fixtures/memory-extraction-b1/b1-r10-hmac-canonical-vectors.json', '0cc3db1a4788cb5dc31e59a47f4f46f3a849cae95c0dd888b72442f5277b2cd9'],
].map(([rel, expected]) => ({ path: rel, expected, actual: shaFile(rel), pass: shaFile(rel) === expected }));
const pins = [
  ['packages/memory-runtime/package.json', '2c59aba5c3b4acca989658569c2e07ea7d329c04c514239d4f40ce88e55ad699'],
  ['package-lock.json', '3d92ee42fa7594f2d0773cf45bd8f3cf523cd6548ea10840b64425c7a5b5de4c'],
  ['.github/workflows/ci.yml', '16ad03052945a8d19fe91db3c67c26680fa8922f7aae4d584af77a112c4c9bc7'],
].map(([rel, expected]) => ({ path: rel, expected, actual: shaFile(rel), pass: shaFile(rel) === expected }));
const lexiconDir = path.join(ROOT, 'packages/memory-runtime/src/sidecar/evidence/lexicon');
const lexiconModules = fs.readdirSync(lexiconDir).filter((f) => f.endsWith('.ts')).sort();
const sidecarRootDir = path.join(ROOT, 'packages/memory-runtime/src/sidecar');
const sidecarRootTs = fs.readdirSync(sidecarRootDir).filter((f) => f.endsWith('.ts')).sort();
const diffResultsForSummary = Array.isArray(differential?.u2DifferentialReport?.results) ? differential.u2DifferentialReport.results : [];
const summaryDifferentialShaAllMatch = diffResultsForSummary.length === 13 && diffResultsForSummary.every((r) => {
  if (!r || typeof r.report !== 'string' || typeof r.reportSha256 !== 'string') return false;
  const abs = path.join(ROOT, r.report);
  return fs.existsSync(abs) && shaFile(r.report) === r.reportSha256;
});
const summaryDifferentialFreshValid = Boolean(differential && differential.pass === true
  && differential.u2DifferentialExitCode === 0
  && differential.u2DifferentialTimedOut !== true
  && differential.u2DifferentialReportFresh === true
  && differential.u2DifferentialReportShaAllMatchCurrentFiles === true
  && diffResultsForSummary.length === 13
  && diffResultsForSummary.every((r) => r && r.exitCode === 0 && r.reportPass === true && r.pass === true)
  && summaryDifferentialShaAllMatch);
const summary = {
  schemaVersion: 'u3-verification-summary-v1',
  branch: 'feat/0.4-u3-self-learning-loop',
  baseCommit: 'a6db6bc3171b376a6bdf84ea7b5d7877aa17809d',
  generatedAt: new Date().toISOString(),
  temporaryLayout: {
    status: 'U3 TEMPORARY K=25 (not FREEZE-LAYOUT; final layout/counts frozen later)',
    lexiconModuleCountK: lexiconModules.length,
    lexiconModules,
    sidecarRootNewTsCount: 0,
    sidecarRootTsCount: sidecarRootTs.length,
    sidecarAllTsCount: 86 + lexiconModules.length,
    distEmittedFormula: `4 * (86 + ${lexiconModules.length}) = ${4 * (86 + lexiconModules.length)}`,
  },
  protectedBoundary: {
    ledgerPath: 'scripts/evidence/zero-change-protected-files.json',
    ledgerSha256: protectedLedger.sha256,
    ledgerExpectedSha256: ZERO_CHANGE_PROTECTED_LEDGER_SHA256,
    ledgerOk: protectedLedger.ok,
    rolePolicyAfterSha256: ROLE_POLICY_N1_SHA256,
    integrationTestAfterSha256: INTEGRATION_TEST_N1_SHA256,
    integrationTestReverseProjectionSha256: INTEGRATION_TEST_BEFORE_SHA256,
    hardcodedProtectedFileCount: PROTECTED_FILE_PINS.length,
    protectedFiles,
    allProtectedFilesPass: protectedFiles.every((f) => f.pass),
    frozenDocs,
    allFrozenDocsPass: frozenDocs.every((d) => d.pass),
    fixtures,
    allFixturesPass: fixtures.every((f) => f.pass),
    pins,
    allPinsPass: pins.every((p) => p.pass),
  },
  productionDefaults: {
    canonicalTighteningAutoPromote: false,
    canonicalEquivalentAutoPromote: true,
    canonicalRelaxationAutoPromote: false,
    grayObservationAutoPromote: true,
    humanApprovalRequired: false,
    externalSigningServiceRequired: false,
    machineIntegrityCredentialRequired: true,
    grayWritesMemoryEntities: false,
    stage2ExplicitGateOpen: false,
  },
  differential: differential ? (() => {
    const diffResults = Array.isArray(differential.u2DifferentialReport?.results) ? differential.u2DifferentialReport.results : [];
    const shaAllMatch = diffResults.length === 13 && diffResults.every((r) => {
      if (!r || typeof r.report !== 'string' || typeof r.reportSha256 !== 'string') return false;
      const abs = path.join(ROOT, r.report);
      return fs.existsSync(abs) && shaFile(r.report) === r.reportSha256;
    });
    const freshValid = differential.pass === true
      && differential.u2DifferentialExitCode === 0
      && differential.u2DifferentialTimedOut !== true
      && differential.u2DifferentialReportFresh === true
      && differential.u2DifferentialReportShaAllMatchCurrentFiles === true
      && diffResults.length === 13
      && diffResults.every((r) => r && r.exitCode === 0 && r.reportPass === true && r.pass === true)
      && shaAllMatch;
    return {
      total: differential.total ?? null, passed: differential.passed ?? null, pass: differential.pass ?? null,
      u2DifferentialTotal: differential.u2DifferentialReport?.total ?? null,
      u2DifferentialPassed: differential.u2DifferentialReport?.passed ?? null,
      u2DifferentialExitCode: differential.u2DifferentialExitCode ?? null,
      u2DifferentialTimedOut: differential.u2DifferentialTimedOut ?? null,
      fresh: differential.u2DifferentialReportFresh === true,
      reportShaAllMatchCurrentFiles: shaAllMatch,
      freshDifferentialValid: freshValid,
    };
  })() : null,
  jest: jestSummary ? {
    totalTests: jestSummary.totalTests ?? null,
    totalPassed: jestSummary.totalPassed ?? null,
    totalFailed: jestSummary.totalFailed ?? null,
    pass: jestSummary.pass ?? null,
    groups: Array.isArray(jestSummary.groups) ? jestSummary.groups.map((g) => ({ name: g.name, total: g.total, passed: g.passed, expectedTotal: g.expectedTotal, pass: g.pass })) : [],
  } : null,
  evidenceCommitSemantics,
  reports,
  notFinalFreeze: true,
  pass: allPass && protectedLedger.ok && protectedFiles.every((f) => f.pass) && frozenDocs.every((d) => d.pass)
    && fixtures.every((f) => f.pass) && pins.every((p) => p.pass) && evidenceCommitSemantics.codeHashConsistency
    && summaryDifferentialFreshValid,
  note: 'U3 evidence only; K=25 is temporary and final layout/counts freeze is FREEZE-LAYOUT later. No PR/merge performed by U3 author.',
};
const out = `${U3}/u3-verification-summary.json`;
fs.writeFileSync(path.join(ROOT, out), JSON.stringify(summary, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({ pass: summary.pass, temporaryK: lexiconModules.length, reports: Object.fromEntries(Object.entries(reports).map(([k, v]) => [k, v.pass])) }, null, 2));
process.exit(summary.pass ? 0 : 1);
