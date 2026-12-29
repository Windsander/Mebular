#!/usr/bin/env node
// Reproducible fail-closed negative cases for FREEZE-LAYOUT (G1 repair coverage):
// - P1-1: external w2 item2/3/5/6/8 + top-level tampering caught by BOTH
//   default freeze-layout-verify and the clean verify runner;
// - P1-2: committed freeze-layout-verification.json tampering (pass/checks/K/
//   manifest sha/check pass) caught by runner AND default verifier without
//   overwriting the tampered file;
// - P2-2: verifier fails closed without required git history objects and catches
//   duplicate sidecarRootTsFiles path sets even with recomputed manifest self hash.
// Runs in a temporary shared clone only; writes freeze-layout-negative-cases.json.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FREEZE_DIR = 'docs/design/0.4.0-unified-lexicon/freeze-layout';
const OUT_REL = `${FREEZE_DIR}/freeze-layout-negative-cases.json`;
const W2_REL = `${FREEZE_DIR}/w2-rev8-resign-inputs.json`;
const VER_REL = `${FREEZE_DIR}/freeze-layout-verification.json`;
const MANIFEST_REL = `${FREEZE_DIR}/frozen-module-manifest.json`;

function sha256Buf(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function sha256Text(text) { return sha256Buf(Buffer.from(text, 'utf8')); }
function sha256File(abs) { return sha256Buf(fs.readFileSync(abs)); }
function utf8Compare(a, b) { return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')); }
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
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}
function makeWorkingClone(tempRoot) {
  const repo = path.join(tempRoot, 'repo');
  const clone = spawnSync('git', ['clone', '-q', '--shared', ROOT, repo], { encoding: 'utf8' });
  if (clone.status !== 0) throw new Error(`git clone failed: ${clone.stderr}`);
  // Clone HEAD; overlay uncommitted modified/untracked working-tree files (dev-safe; no-op on clean commit).
  const changed = git(ROOT, ['ls-files', '-m', '-o', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  for (const rel of changed) {
    const src = path.join(ROOT, rel);
    const dst = path.join(repo, rel);
    if (!fs.existsSync(src)) continue;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  const nmLink = path.join(repo, 'node_modules');
  if (!fs.existsSync(nmLink)) fs.symlinkSync(path.join(ROOT, 'node_modules'), nmLink, 'dir');
  const distLink = path.join(repo, 'packages', 'memory-runtime', 'dist');
  if (!fs.existsSync(distLink) && fs.existsSync(path.join(ROOT, 'packages', 'memory-runtime', 'dist'))) {
    fs.mkdirSync(path.dirname(distLink), { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'packages', 'memory-runtime', 'dist'), distLink, 'dir');
  }
  return repo;
}
function makeNoHistoryClone(tempRoot) {
  const repo = path.join(tempRoot, 'no-history');
  fs.mkdirSync(repo, { recursive: true });
  const archive = spawnSync('git', ['archive', '--format=tar', 'HEAD'], { cwd: ROOT, maxBuffer: 256 * 1024 * 1024 });
  if (archive.status !== 0) throw new Error('git archive failed');
  const untar = spawnSync('tar', ['-x', '-C', repo], { input: archive.stdout, maxBuffer: 64 * 1024 * 1024 });
  if (untar.status !== 0) throw new Error('tar extract failed');
  const changed = git(ROOT, ['ls-files', '-m', '-o', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  for (const rel of changed) {
    const src = path.join(ROOT, rel);
    const dst = path.join(repo, rel);
    if (!fs.existsSync(src)) continue;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  git(repo, ['init', '-q']);
  git(repo, ['add', '-A']);
  git(repo, ['-c', 'user.name=Freeze Negative', '-c', 'user.email=freeze-neg@example.invalid', 'commit', '-q', '-m', 'no history fixture']);
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(repo, 'node_modules'), 'dir');
  const distLink = path.join(repo, 'packages', 'memory-runtime', 'dist');
  if (!fs.existsSync(distLink) && fs.existsSync(path.join(ROOT, 'packages', 'memory-runtime', 'dist'))) {
    fs.mkdirSync(path.dirname(distLink), { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'packages', 'memory-runtime', 'dist'), distLink, 'dir');
  }
  return repo;
}
function runVerifier(cwd) {
  return spawnSync(process.execPath, ['scripts/evidence/freeze-layout-verify.mjs'], {
    cwd, encoding: 'utf8', timeout: 120000, maxBuffer: 32 * 1024 * 1024,
  });
}
function runRunner(cwd, manifestPath) {
  try { fs.rmSync(manifestPath, { force: true }); } catch { /* ignore */ }
  const res = spawnSync(process.execPath, ['scripts/release/verify-memory-extraction-b1.mjs', '--manifest', manifestPath], {
    cwd, encoding: 'utf8', timeout: 240000, maxBuffer: 64 * 1024 * 1024,
  });
  return { ...res, manifestWritten: fs.existsSync(manifestPath) };
}
function withFileMutation(repo, rel, mutate) {
  const abs = path.join(repo, rel);
  const original = fs.readFileSync(abs);
  try {
    const text = original.toString('utf8');
    const mutated = mutate(text);
    fs.writeFileSync(abs, mutated, 'utf8');
    return runBoth(repo, tempRoot);
  } finally {
    fs.writeFileSync(abs, original);
  }
}
function sanitizeEvidenceText(value, tempRoot) {
  return String(value ?? '').split(tempRoot).join('<temp>').split(ROOT).join('<repo>');
}
function runBoth(repo, tempRoot) {
  const beforeVerSha = sha256File(path.join(repo, VER_REL));
  const verifier = runVerifier(repo);
  const afterVerSha = sha256File(path.join(repo, VER_REL));
  const manifestOut = path.join(tempRoot, `runner-manifest-${Math.random().toString(16).slice(2)}.json`);
  const runner = runRunner(repo, manifestOut);
  try { fs.rmSync(manifestOut, { force: true }); } catch { /* ignore */ }
  return {
    verifier: {
      exitCode: verifier.status,
      stderrHead: sanitizeEvidenceText(verifier.stderr, tempRoot).slice(0, 12000),
      verificationFileUnchanged: beforeVerSha === afterVerSha,
      verificationFileShaBefore: beforeVerSha,
      verificationFileShaAfter: afterVerSha,
    },
    runner: {
      exitCode: runner.status,
      manifestWritten: runner.manifestWritten,
      stderrHead: sanitizeEvidenceText(runner.stderr, tempRoot).slice(0, 3000),
    },
  };
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'freeze-layout-negative-cases-'));
const cases = [];
try {
  const repo = makeWorkingClone(tempRoot);
  const origW2 = fs.readFileSync(path.join(repo, W2_REL));
  const origVer = fs.readFileSync(path.join(repo, VER_REL));
  const origManifest = fs.readFileSync(path.join(repo, MANIFEST_REL));

  const recordTamperCase = (id, target, mutation, run, expect = {}) => {
    const verifierOk = run.verifier.exitCode !== 0
      && run.verifier.verificationFileUnchanged === true
      && (expect.verifierStderrIncludes ? run.verifier.stderrHead.includes(expect.verifierStderrIncludes) : true);
    const runnerOk = expect.runner === false
      ? true
      : (run.runner.exitCode !== 0 && run.runner.manifestWritten === false
        && (expect.runnerStderrIncludes ? run.runner.stderrHead.includes(expect.runnerStderrIncludes) : true));
    cases.push({
      id,
      target,
      mutation,
      expected: { verifierNonZero: true, verifierFileUnchanged: true, runnerNonZero: expect.runner !== false, runnerManifestWritten: false, ...expect },
      verifier: run.verifier,
      runner: run.runner,
      pass: Boolean(verifierOk && runnerOk),
    });
  };

  // Positive control: no mutation, verifier default matches committed, runner writes manifest.
  {
    const beforeSha = sha256File(path.join(repo, VER_REL));
    const verifier = runVerifier(repo);
    const afterSha = sha256File(path.join(repo, VER_REL));
    const manifestOut = path.join(tempRoot, 'positive-runner-manifest.json');
    const runner = runRunner(repo, manifestOut);
    cases.push({
      id: 'positive-control-clean-tree',
      target: 'control',
      mutation: 'none',
      expected: { verifierZero: true, verifierFileUnchanged: true, runnerZero: true, runnerManifestWritten: true },
      verifier: {
        exitCode: verifier.status,
        verificationFileUnchanged: beforeSha === afterSha,
      },
      runner: {
        exitCode: runner.status,
        manifestWritten: runner.manifestWritten,
        pinManifestPathPresent: String(runner.stdout || '').includes('verified: manifest='),
      },
      pass: verifier.status === 0 && beforeSha === afterSha && runner.status === 0 && runner.manifestWritten === true,
    });
    try { fs.rmSync(manifestOut, { force: true }); } catch { /* ignore */ }
  }

  // P1-1 external w2 tamper cases.
  const w2Mutations = [
    ['w2-external-item2-tamper', (o) => { o.item2_frozenModulePathsAndHashes.frozenModulePathsSha256 = '0'.repeat(64); }],
    ['w2-external-item3-tamper', (o) => { o.item3_sidecarRootProof.sidecarRootTsCount = 44; }],
    ['w2-external-item5-tamper', (o) => { o.item5_jestSuiteHashesAndExpectedCounts.expectedJestCounts.totalExpectedTests = 999; }],
    ['w2-external-item6-tamper', (o) => { o.item6_zeroChangeProtectedFiles.zeroChangeProtectedFilesCombinedRootSha256 = '0'.repeat(64); }],
    ['w2-external-item8-tamper', (o) => { o.item8_n1PinMigrationLedgerAndMappingTable.pinMigrationLedgerSha256 = '0'.repeat(64); }],
    ['w2-external-top-level-freeze-date-tamper', (o) => { o.freezeDate = '1999-01-01'; }],
    ['w2-external-top-level-manifest-file-sha-tamper', (o) => { o.frozenModuleManifestFileSha256 = '0'.repeat(64); }],
  ];
  for (const [id, mutate] of w2Mutations) {
    const run = withFileMutation(repo, W2_REL, (text) => {
      const o = JSON.parse(text);
      mutate(o);
      return `${JSON.stringify(o, null, 2)}\n`;
    });
    recordTamperCase(id, 'w2-external', `${id}: external w2 item/top-level field tampered`, run, {
      verifierStderrIncludes: 'FREEZE_LAYOUT_VERIFICATION_FRESH_CHECK_FAILED',
      runnerStderrIncludes: 'FREEZE_LAYOUT_W2_FILE_SHA256_MISMATCH',
    });
    if (!fs.readFileSync(path.join(repo, W2_REL)).equals(origW2)) throw new Error('w2 restore failed');
  }

  // P1-2 committed verification JSON tamper cases.
  const verMutations = [
    ['verification-tamper-pass-false-and-truncated', (o) => {
      o.pass = false; o.totalChecks = 1; o.passedChecks = 0; o.failedChecks = [{ id: 'tampered' }];
    }, { verifierStderrIncludes: 'FREEZE_LAYOUT_VERIFICATION_TAMPERED_OR_STALE', runnerStderrIncludes: 'FREEZE_LAYOUT_VERIFICATION_NOT_PASS' }],
    ['verification-tamper-total-checks-and-passed-checks', (o) => {
      o.totalChecks = 1; o.passedChecks = 0;
    }, { verifierStderrIncludes: 'FREEZE_LAYOUT_VERIFICATION_TAMPERED_OR_STALE', runnerStderrIncludes: 'FREEZE_LAYOUT_VERIFICATION_COUNTS_MISMATCH' }],
    ['verification-tamper-computed-counts-k99', (o) => {
      o.computedCounts.K = 99;
    }, { verifierStderrIncludes: 'FREEZE_LAYOUT_VERIFICATION_TAMPERED_OR_STALE', runnerStderrIncludes: 'FREEZE_LAYOUT_VERIFICATION_COMPUTED_COUNTS_MISMATCH' }],
    ['verification-tamper-manifest-sha', (o) => {
      o.frozenModuleManifestFileSha256 = '0'.repeat(64);
      o.manifestSha256 = '0'.repeat(64);
    }, { verifierStderrIncludes: 'FREEZE_LAYOUT_VERIFICATION_TAMPERED_OR_STALE', runnerStderrIncludes: 'FREEZE_LAYOUT_VERIFICATION_MANIFEST_SHA_MISMATCH' }],
    ['verification-tamper-check-failed', (o) => {
      o.checks[3].pass = false;
    }, { verifierStderrIncludes: 'FREEZE_LAYOUT_VERIFICATION_TAMPERED_OR_STALE', runnerStderrIncludes: 'FREEZE_LAYOUT_VERIFICATION_CHECK_IDS_OR_PASS_MISMATCH' }],
  ];
  for (const [id, mutate, expect] of verMutations) {
    const run = withFileMutation(repo, VER_REL, (text) => {
      const o = JSON.parse(text);
      mutate(o);
      return `${JSON.stringify(o, null, 2)}\n`;
    });
    recordTamperCase(id, 'verification', `${id}: committed verification JSON field tampered`, run, expect);
    if (!fs.readFileSync(path.join(repo, VER_REL)).equals(origVer)) throw new Error('verification restore failed');
  }

  // P2-2 sidecarRootTsFiles duplicate path with recomputed manifest self hash (verifier fails root set check).
  {
    const run = withFileMutation(repo, MANIFEST_REL, (text) => {
      const o = JSON.parse(text);
      const dup = o.sidecarRootTsFiles[1].path;
      const victim = o.sidecarRootTsFiles.find((e) => e.path !== dup);
      victim.path = dup;
      const copy = { ...o };
      delete copy.manifestSha256;
      delete copy.w2Rev8ResignInputs;
      o.manifestSha256 = sha256Text(canonicalJsonStrict(copy));
      return `${JSON.stringify(o, null, 2)}\n`;
    });
    recordTamperCase(
      'manifest-sidecar-root-ts-files-duplicate-with-recomputed-self-hash',
      'manifest',
      'sidecarRootTsFiles duplicate path + recomputed manifest self hash (P2-2 root set check)',
      run,
      {
        verifierStderrIncludes: 'sidecar-root-45-zero-new-ts-and-all-111-sidecar-ts-unchanged',
        runnerStderrIncludes: 'FREEZE_LAYOUT_MANIFEST_SHA256_MISMATCH',
      },
    );
    if (!fs.readFileSync(path.join(repo, MANIFEST_REL)).equals(origManifest)) throw new Error('manifest restore failed');
  }

  // P2-2 missing git history fail-closed (no 74d09bc7/5f55d1d3/ca48adbe objects).
  {
    const noHist = makeNoHistoryClone(tempRoot);
    const beforeSha = sha256File(path.join(noHist, VER_REL));
    const verifier = runVerifier(noHist);
    const afterSha = sha256File(path.join(noHist, VER_REL));
    const ok = verifier.status !== 0
      && String(verifier.stderr || '').includes('REQUIRED_GIT_HISTORY_OBJECTS_MISSING')
      && beforeSha === afterSha;
    cases.push({
      id: 'missing-git-history-fail-closed',
      target: 'git-history',
      mutation: 'fresh git init repo without 74d09bc7/5f55d1d3/ca48adbe objects',
      expected: { verifierNonZero: true, verifierStderrIncludes: 'REQUIRED_GIT_HISTORY_OBJECTS_MISSING', verificationFileUnchanged: true },
      verifier: {
        exitCode: verifier.status,
        stderrHead: sanitizeEvidenceText(verifier.stderr, tempRoot).slice(0, 12000),
        verificationFileUnchanged: beforeSha === afterSha,
      },
      pass: ok,
    });
  }

  const passedCases = cases.filter((c) => c.pass).length;
  const report = {
    schemaVersion: 'freeze-layout-negative-cases-v1',
    status: 'final-frozen-layout-v1',
    pass: cases.length > 0 && passedCases === cases.length,
    totalCases: cases.length,
    passedCases,
    failedCases: cases.filter((c) => !c.pass).map((c) => c.id),
    runnerScript: 'scripts/release/verify-memory-extraction-b1.mjs',
    verifierScript: 'scripts/evidence/freeze-layout-verify.mjs',
    verifierMode: 'default-read-only-fail-closed (no --write; committed verification file must stay byte-unchanged under tamper)',
    note: 'Reproducible G1 negative-case evidence run in temporary shared clone; original tree is untouched except writing this evidence JSON. Covers P1-1 external w2 item2/3/5/6/8 + top-level tamper, P1-2 committed verification JSON pass/checks/K/manifest-sha/check-pass tamper (runner + default verifier fail-closed, no overwrite), P2-2 missing git history and sidecarRootTsFiles duplicate path with recomputed self hash.',
    cases,
  };
  fs.mkdirSync(path.join(ROOT, FREEZE_DIR), { recursive: true });
  fs.writeFileSync(path.join(ROOT, OUT_REL), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    pass: report.pass,
    totalCases: report.totalCases,
    passedCases: report.passedCases,
    failedCases: report.failedCases,
    report: OUT_REL,
  }, null, 2));
  process.exitCode = report.pass ? 0 : 1;
} finally {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
}
