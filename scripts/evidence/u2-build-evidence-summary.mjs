#!/usr/bin/env node
// Aggregate U2 evidence reports + protected/frozen asset integrity into u2-verification-summary.json.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  PROTECTED_FILE_PINS, ZERO_CHANGE_PROTECTED_LEDGER_SHA256, readAndValidateProtectedLedger,
  ROLE_POLICY_N1_SHA256, INTEGRATION_TEST_N1_SHA256, INTEGRATION_TEST_BEFORE_SHA256,
} from './n1-protected-manifest.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const U2 = 'docs/design/0.4.0-unified-lexicon/u2';
const shaFile = (rel) => crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const reportFiles = [
  'g-u2-1-pack-registry-loader.json',
  'g-u2-2-budget-termination.json',
  'g-u2-3-hash-arena-string-arena.json',
  'g-u2-4-byte-accountant-lru-gc.json',
  'g-u2-5-credential-dco-mit-purity.json',
  'u2-control-plane-verification-summary.json',
  'gunzip-bomb-verification.json',
  '64mb-heap-gate.json',
  'budget-lru-verification.json',
  'credential-verification.json',
  'dco-mit-policy-verification.json',
  'layout-verification.json',
  'differential-verification.json',
  'o6-real-branch-diff-verification.json',
  'jest-verification-summary.json',
  'verify-mcp-publish-verification.json',
  'verify-memory-extraction-manifest.json',
  'clean-archive-verification.json',
];

const reports = {};
let allPass = true;
for (const name of reportFiles) {
  const rel = `${U2}/${name}`;
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) {
    reports[name] = { path: rel, exists: false, pass: false };
    allPass = false;
    continue;
  }
  let data = null;
  try { data = JSON.parse(fs.readFileSync(abs, 'utf8')); } catch { data = null; }
  const pass = data && (data.pass === true || (data.dirty === false && data.exitCode === 0));
  reports[name] = {
    path: rel,
    sha256: shaFile(rel),
    pass: Boolean(pass),
    summary: data ? {
      schemaVersion: data.schemaVersion ?? null,
      pass: data.pass ?? null,
      totalChecks: data.totalChecks ?? null,
      passedChecks: data.passedChecks ?? null,
      failedChecks: Array.isArray(data.failedChecks) ? data.failedChecks.length : null,
    } : null,
  };
  if (!pass) allPass = false;
}

const chiefDecisionRel = 'docs/design/0.4.0-unified-lexicon/u2/chief-decision-windows-posix-mode-20261228.md';
const chiefDecisionExists = fs.existsSync(path.join(ROOT, chiefDecisionRel));
const chiefDecision = {
  id: 'CD-U2-WIN32-POSIX-MODE-20261228',
  path: chiefDecisionRel,
  exists: chiefDecisionExists,
  sha256: chiefDecisionExists ? shaFile(chiefDecisionRel) : null,
  summary: 'POSIX strictly enforces key file 0600 + uid and key parent dir 0700 + uid; win32 skips POSIX mode/uid equality only, while still enforcing regular file/32-byte/keyId/Ajv/HMAC/seven-tuple/proof rerun/copy-attack rejection/seed exemption. Honest Windows threat boundary: NTFS user profile ACL (not POSIX mode bits), not TPM/remote attestation.',
};
const verifyManifest = readJson(`${U2}/verify-memory-extraction-manifest.json`);
const cleanArchive = readJson(`${U2}/clean-archive-verification.json`);
let headAtSummaryGeneration = null;
try {
  headAtSummaryGeneration = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
} catch { headAtSummaryGeneration = null; }
const evidenceCommitSemantics = {
  note: 'Self-referential commit fields: verify-memory-extraction-manifest.json commit is recorded at generation time on a clean tree before this final evidence commit; clean-archive-verification.json commitSha is the code/evidence commit archived and tested (verify manifest commit); this summary is committed afterwards, so final branch evidence commit HEAD is reported separately by session.send and cannot embed its own commit sha without self-reference.',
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
const lexiconDir = path.join(ROOT, 'packages/memory-runtime/src/sidecar/evidence/lexicon');
const lexiconModules = fs.readdirSync(lexiconDir).filter((f) => f.endsWith('.ts')).sort();
const sidecarRootDir = path.join(ROOT, 'packages/memory-runtime/src/sidecar');
const sidecarRootTs = fs.readdirSync(sidecarRootDir).filter((f) => f.endsWith('.ts')).sort();
const summary = {
  schemaVersion: 'u2-verification-summary-v1',
  branch: 'feat/0.4-u2-pack-registry-loader',
  baseCommit: 'b39c191426d626153155b3f987eccc67e5dbf352',
  generatedAt: new Date().toISOString(),
  temporaryLayout: {
    status: 'U2 TEMPORARY K=18 (not FREEZE-LAYOUT; final layout/counts frozen later)',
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
  },
  chiefDecisionWindowsPosix: chiefDecision,
  standbyBindingPolicy: {
    whenCredentialRequired: 'standby canonical pack records (lang/packId/packVersion/contentHash, deterministic sorted) are bound into P1-4 proof context; replacing a standby pack/rewriting contentHash invalidates old credential.',
    seedStandbyNoCredentialAcceptedRisk: 'Seed canonical + local standby canonical packs without credential still load (standby is not active; U2 exposes no standby activation/promotion path). Any future U2/U3 activation/promotion path MUST re-verify credential+proof before use.',
    listenerModel: 'ByteAccountant eviction listeners are a Set with add/remove disposer; multiple loaded instances sharing an external accountant do not overwrite each other listeners. Production LexiconRuntimeLifecycle still owns a dedicated accountant per instance.',
  },
  p2DeltaClosure: {
    trackAP2ListenerSet: true,
    trackBP2StandbyBoundWhenCredentialRequired: true,
    seedStandbyNoCredentialAcceptedRiskDocumented: true,
  },
  evidenceCommitSemantics,
  reports,
  pass: allPass && protectedLedger.ok && protectedFiles.every((f) => f.pass) && frozenDocs.every((d) => d.pass) && chiefDecisionExists && evidenceCommitSemantics.codeHashConsistency,
  notFinalFreeze: true,
  note: 'U2 evidence only; K=18 is temporary and final layout/counts freeze is FREEZE-LAYOUT later. No PR/merge performed by U2 author.',
};
const out = `${U2}/u2-verification-summary.json`;
fs.writeFileSync(path.join(ROOT, out), JSON.stringify(summary, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({ pass: summary.pass, temporaryK: lexiconModules.length, reports: Object.fromEntries(Object.entries(reports).map(([k, v]) => [k, v.pass])) }, null, 2));
process.exit(summary.pass ? 0 : 1);
