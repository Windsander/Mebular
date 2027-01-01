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

  // ---- S0 P0 overlay ledger / clean-archive negative cases (N01..N20; total cases must stay 35) ----
  const newCaseBase = path.join(tempRoot, 'new-ledger-cases');
  fs.mkdirSync(newCaseBase, { recursive: true });
  let newCaseCloneSeq = 0;
  const LEDGER_REL = `${FREEZE_DIR}/post-freeze-content-resign-ledger.json`;
  const makeCaseClone = (label) => {
    newCaseCloneSeq += 1;
    const sub = path.join(newCaseBase, `${String(newCaseCloneSeq).padStart(2, '0')}-${label}`);
    fs.mkdirSync(sub, { recursive: true });
    return makeWorkingClone(sub);
  };
  const makeCleanArchiveIn = (label) => {
    newCaseCloneSeq += 1;
    const sub = path.join(newCaseBase, `${String(newCaseCloneSeq).padStart(2, '0')}-${label}`);
    fs.mkdirSync(sub, { recursive: true });
    return makeNoHistoryClone(sub);
  };
  const ledgerPathIn = (repoDir) => path.join(repoDir, LEDGER_REL);
  const readLedgerAt = (repoDir) => JSON.parse(fs.readFileSync(ledgerPathIn(repoDir), 'utf8'));
  const writeLedgerAt = (repoDir, ledger) => {
    const text = `${JSON.stringify(ledger, null, 2)}\n`;
    fs.writeFileSync(ledgerPathIn(repoDir), text, 'utf8');
    return sha256Text(text);
  };
  const sortLedgerEntries = (ledger) => {
    const cmp = (a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8'));
    ledger.modifiedFiles.sort(cmp);
    ledger.addedNonTsFiles.sort(cmp);
  };
  const setRunnerMatrixCount = (repoDir, count) => {
    const abs = path.join(repoDir, 'scripts/release/verify-memory-extraction-b1.mjs');
    const original = fs.readFileSync(abs, 'utf8');
    const patched = original.replace(/const W2_EXPECTED_MATRIX_COUNT = \d+;/, `const W2_EXPECTED_MATRIX_COUNT = ${count};`);
    if (patched === original) throw new Error('W2_EXPECTED_MATRIX_COUNT constant not found');
    fs.writeFileSync(abs, patched, 'utf8');
  };
  const setLedgerPinConstants = (repoDir, ledgerSha, opts = {}) => {
    const files = [];
    if (opts.runner !== false) files.push('scripts/release/verify-memory-extraction-b1.mjs');
    if (opts.verifier !== false) files.push('scripts/evidence/freeze-layout-verify.mjs');
    for (const rel of files) {
      const abs = path.join(repoDir, rel);
      const original = fs.readFileSync(abs, 'utf8');
      const expectedLine = `const POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256 = '${ledgerSha}';`;
      const patched = original.replace(
        /const POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256 = '[0-9a-f]{64}';/,
        expectedLine,
      );
      if (patched === original) {
        if (original.includes(expectedLine)) continue;
        throw new Error(`ledger pin constant not found in ${rel}`);
      }
      fs.writeFileSync(abs, patched, 'utf8');
    }
  };
  const runVerifierAt = (cwd, args = []) => spawnSync(process.execPath, ['scripts/evidence/freeze-layout-verify.mjs', ...args], {
    cwd, encoding: 'utf8', timeout: 120000, maxBuffer: 32 * 1024 * 1024,
  });
  const runRunnerAt = (cwd, manifestPath, extraArgs = []) => {
    try { fs.rmSync(manifestPath, { force: true }); } catch { /* ignore */ }
    const res = spawnSync(process.execPath, ['scripts/release/verify-memory-extraction-b1.mjs', '--manifest', manifestPath, ...extraArgs], {
      cwd, encoding: 'utf8', timeout: 240000, maxBuffer: 64 * 1024 * 1024,
    });
    return { ...res, manifestWritten: fs.existsSync(manifestPath) };
  };
  const sanitizeForCase = (text) => sanitizeEvidenceText(text, tempRoot).slice(0, 12000);
  const verifierResultAt = (cwd, args = []) => {
    const verAbs = path.join(cwd, VER_REL);
    const beforeSha = sha256File(verAbs);
    const res = runVerifierAt(cwd, args);
    const afterSha = sha256File(verAbs);
    return {
      exitCode: res.status,
      stderrHead: sanitizeForCase(res.stderr),
      stdoutHead: sanitizeForCase(res.stdout).slice(0, 2000),
      verificationFileUnchanged: beforeSha === afterSha,
      verificationFileShaBefore: beforeSha,
      verificationFileShaAfter: afterSha,
    };
  };
  const sanitizeCaseStderr = (text) => sanitizeEvidenceText(text, tempRoot).slice(0, 4000);
  const runnerResultAt = (cwd, extraArgs = []) => {
    const manifestOut = path.join(tempRoot, `runner-manifest-${Math.random().toString(16).slice(2)}.json`);
    const res = runRunnerAt(cwd, manifestOut, extraArgs);
    try { fs.rmSync(manifestOut, { force: true }); } catch { /* ignore */ }
    return {
      exitCode: res.status,
      manifestWritten: res.manifestWritten,
      stderrHead: sanitizeCaseStderr(res.stderr),
    };
  };
  const runBothAt = (cwd, opts = {}) => ({
    verifier: verifierResultAt(cwd, opts.verifierArgs ?? []),
    runner: runnerResultAt(cwd, opts.runnerArgs ?? []),
  });
  const gitCommitIn = (cwd, message) => {
    git(cwd, ['add', '-A']);
    git(cwd, ['-c', 'user.name=Freeze Negative', '-c', 'user.email=freeze-neg@example.invalid', 'commit', '-q', '-m', message]);
  };
  const assertProbeBothFail = (label, cwd, expectedCode, opts = {}) => {
    const run = runBothAt(cwd, opts);
    const ok = run.verifier.exitCode !== 0 && run.verifier.verificationFileUnchanged === true
      && run.verifier.stderrHead.includes(expectedCode)
      && run.runner.exitCode !== 0 && run.runner.manifestWritten === false
      && run.runner.stderrHead.includes(expectedCode);
    if (!ok) {
      throw new Error(`N14/N15 internal probe failed (${label}): expected ${expectedCode}; verifier=${run.verifier.exitCode}/${run.verifier.stderrHead.slice(0, 300)}; runner=${run.runner.exitCode}/${run.runner.stderrHead.slice(0, 300)}`);
    }
  };
  const ledgerCase = (id, label, mutate, expect) => {
    const clone = makeCaseClone(label);
    const ledger = readLedgerAt(clone);
    const outcome = mutate(ledger, clone);
    if (!outcome?.skipSort) sortLedgerEntries(ledger);
    const ledgerSha = writeLedgerAt(clone, ledger);
    if (outcome?.syncConstants !== false) {
      setLedgerPinConstants(clone, ledgerSha, outcome?.pinOpts ?? {});
    }
    if (typeof outcome?.afterWrite === 'function') outcome.afterWrite(clone, ledgerSha);
    const run = runBothAt(clone, outcome?.runOpts ?? {});
    recordTamperCase(id, 'ledger', `${id}: ${label}`, run, expect);
  };

  // N01 ledger-whitespace-byte-tamper-constants-unchanged
  {
    const clone = makeCaseClone('n01');
    const lp = ledgerPathIn(clone);
    const original = fs.readFileSync(lp, 'utf8');
    fs.writeFileSync(lp, original.replace(/\n$/, ' \n'), 'utf8');
    const run = runBothAt(clone);
    recordTamperCase(
      'ledger-whitespace-byte-tamper-constants-unchanged', 'ledger',
      'ledger-whitespace-byte-tamper-constants-unchanged: append trailing whitespace byte to ledger JSON; constants unchanged',
      run,
      {
        verifierStderrIncludes: 'POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256_MISMATCH',
        runnerStderrIncludes: 'POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256_MISMATCH',
      },
    );
  }

  // N02 ledger-approved-sha-tamper-and-write-attempt-constants-unchanged (--write must fail without writing)
  {
    const clone = makeCaseClone('n02');
    const ledger = readLedgerAt(clone);
    ledger.modifiedFiles[0].approvedSha256 = '0'.repeat(64);
    writeLedgerAt(clone, ledger);
    const run = runBothAt(clone, { verifierArgs: ['--write'] });
    recordTamperCase(
      'ledger-approved-sha-tamper-and-write-attempt-constants-unchanged', 'ledger',
      'ledger-approved-sha-tamper-and-write-attempt-constants-unchanged: tamper approvedSha256 + verifier --write attempt; constants untouched; verification must stay unchanged',
      run,
      {
        verifierStderrIncludes: 'POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256_MISMATCH',
        runnerStderrIncludes: 'POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256_MISMATCH',
      },
    );
  }

  // N03 ledger-protected10-path-entry
  ledgerCase(
    'ledger-protected10-path-entry', 'protected10',
    (ledger) => {
      ledger.modifiedFiles.push({
        path: 'tests/mcp/memory-capability-ab.test.mjs', baseSha256AtFrozenRuntime: '0'.repeat(64),
        approvedSha256: '1'.repeat(64), slice: 'S0', sliceOrder: 1, scopeKind: 'mcp-js',
      });
    },
    { verifierStderrIncludes: 'POST_FREEZE_LEDGER_FORBIDDEN_PATH', runnerStderrIncludes: 'POST_FREEZE_LEDGER_FORBIDDEN_PATH' },
  );

  // N04 ledger-k25-path-entry
  ledgerCase(
    'ledger-k25-path-entry', 'k25',
    (ledger) => {
      ledger.modifiedFiles.push({
        path: 'packages/memory-runtime/src/sidecar/evidence/lexicon/tokenizer-core.ts',
        baseSha256AtFrozenRuntime: '2'.repeat(64), approvedSha256: '3'.repeat(64),
        slice: 'S2', sliceOrder: 3, scopeKind: 'sidecar-ts',
      });
    },
    { verifierStderrIncludes: 'POST_FREEZE_LEDGER_FORBIDDEN_PATH', runnerStderrIncludes: 'POST_FREEZE_LEDGER_FORBIDDEN_PATH' },
  );

  // N05 ledger-unapproved-sidecar-ts-local-layer-entry
  ledgerCase(
    'ledger-unapproved-sidecar-ts-local-layer-entry', 'local-layer',
    (ledger) => {
      ledger.modifiedFiles.push({
        path: 'packages/memory-runtime/src/sidecar/local-layer.ts',
        baseSha256AtFrozenRuntime: '4'.repeat(64), approvedSha256: '5'.repeat(64),
        slice: 'S2', sliceOrder: 3, scopeKind: 'sidecar-ts',
      });
    },
    { verifierStderrIncludes: 'POST_FREEZE_LEDGER_SCOPE_KIND_MISMATCH', runnerStderrIncludes: 'POST_FREEZE_LEDGER_SCOPE_KIND_MISMATCH' },
  );

  // N06 ledger-sync-ts-third-or-wrong-path
  ledgerCase(
    'ledger-sync-ts-third-or-wrong-path', 'sync-third',
    (ledger) => {
      ledger.modifiedFiles.push({
        path: 'src/sync/namespacePolicy.ts', baseSha256AtFrozenRuntime: '6'.repeat(64),
        approvedSha256: '7'.repeat(64), slice: 'S1', sliceOrder: 2, scopeKind: 'sync-ts',
      });
    },
    { verifierStderrIncludes: 'POST_FREEZE_LEDGER_SCOPE_KIND_MISMATCH', runnerStderrIncludes: 'POST_FREEZE_LEDGER_SCOPE_KIND_MISMATCH' },
  );

  // N07 ledger-scopekind-mismatch-for-path
  ledgerCase(
    'ledger-scopekind-mismatch-for-path', 'scopekind-mismatch',
    (ledger) => {
      ledger.modifiedFiles[0].scopeKind = 'mcp-js';
    },
    { verifierStderrIncludes: 'POST_FREEZE_LEDGER_SCOPE_KIND_MISMATCH', runnerStderrIncludes: 'POST_FREEZE_LEDGER_SCOPE_KIND_MISMATCH' },
  );

  // N08 ledger-sliceorder-mismatch-or-out-of-range
  ledgerCase(
    'ledger-sliceorder-mismatch-or-out-of-range', 'sliceorder-mismatch',
    (ledger) => {
      ledger.modifiedFiles[0].sliceOrder = 2;
    },
    { verifierStderrIncludes: 'POST_FREEZE_LEDGER_SLICE_MISMATCH', runnerStderrIncludes: 'POST_FREEZE_LEDGER_SLICE_MISMATCH' },
  );

  // N09 ledger-duplicate-path-entry
  ledgerCase(
    'ledger-duplicate-path-entry', 'duplicate',
    (ledger) => {
      ledger.modifiedFiles.push({ ...ledger.modifiedFiles[0] });
    },
    { verifierStderrIncludes: 'POST_FREEZE_LEDGER_DUPLICATE_PATH', runnerStderrIncludes: 'POST_FREEZE_LEDGER_DUPLICATE_PATH' },
  );

  // N10 ledger-unsorted-array-order
  ledgerCase(
    'ledger-unsorted-array-order', 'unsorted',
    (ledger) => {
      ledger.addedNonTsFiles.reverse();
      return { skipSort: true };
    },
    { verifierStderrIncludes: 'POST_FREEZE_LEDGER_UNSORTED', runnerStderrIncludes: 'POST_FREEZE_LEDGER_UNSORTED' },
  );

  // N11 ledger-path-dotdot-traversal
  ledgerCase(
    'ledger-path-dotdot-traversal', 'dotdot',
    (ledger) => {
      ledger.addedNonTsFiles.push({
        path: 'packages/../evil.mjs', sha256: 'a'.repeat(64), slice: 'S0', sliceOrder: 1,
      });
    },
    { verifierStderrIncludes: 'POST_FREEZE_LEDGER_PATH_INVALID', runnerStderrIncludes: 'POST_FREEZE_LEDGER_PATH_INVALID' },
  );

  // N12 ledger-path-backslash-separator
  ledgerCase(
    'ledger-path-backslash-separator', 'backslash',
    (ledger) => {
      ledger.addedNonTsFiles.push({
        path: 'packages\\mcp\\src\\evil.mjs', sha256: 'a'.repeat(64), slice: 'S0', sliceOrder: 1,
      });
    },
    { verifierStderrIncludes: 'POST_FREEZE_LEDGER_PATH_INVALID', runnerStderrIncludes: 'POST_FREEZE_LEDGER_PATH_INVALID' },
  );

  // N13 ledger-added-entry-with-ts-or-uppercase-ts-suffix
  ledgerCase(
    'ledger-added-entry-with-ts-or-uppercase-ts-suffix', 'ts-suffix',
    (ledger) => {
      ledger.addedNonTsFiles.push({
        path: 'tests/mcp/evil.TS', sha256: 'a'.repeat(64), slice: 'S0', sliceOrder: 1,
      });
    },
    { verifierStderrIncludes: 'POST_FREEZE_LEDGER_ADDED_SUFFIX_INVALID', runnerStderrIncludes: 'POST_FREEZE_LEDGER_ADDED_SUFFIX_INVALID' },
  );

  // N14 ledger-added-entry-path-nonexistent-on-disk (+ v3 dueAdded three-way sub-probes a/b/c)
  {
    const s1Added = [
      'packages/mcp/src/capability-ledgers.mjs',
      'tests/mcp/b1-sync-deletion-guard.test.mjs',
      'tests/mcp/capability-deletion-reliability.test.mjs',
    ];
    // (a) highest=2, early S0 NEW file deleted from disk and ledger → dueAdded three-way identity fails
    {
      const clone = makeCaseClone('n14a');
      for (const rel of s1Added) {
        const abs = path.join(clone, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, `// n14a probe ${rel}\n`, 'utf8');
      }
      const ledger = readLedgerAt(clone);
      ledger.highestApprovedSliceOrder = 2;
      for (const rel of s1Added) {
        ledger.addedNonTsFiles.push({ path: rel, sha256: sha256File(path.join(clone, rel)), slice: 'S1', sliceOrder: 2 });
      }
      const removedS0 = 'tests/mcp/deletion-ledger-core.test.mjs';
      fs.rmSync(path.join(clone, removedS0), { force: true });
      ledger.addedNonTsFiles = ledger.addedNonTsFiles.filter((e) => e.path !== removedS0);
      sortLedgerEntries(ledger);
      const sha = writeLedgerAt(clone, ledger);
      setLedgerPinConstants(clone, sha);
      setRunnerMatrixCount(clone, 6);
      assertProbeBothFail('N14a-dueAdded-early-add-then-delete', clone, 'POST_FREEZE_LEDGER_ADDED_IDENTITY_MISMATCH');
    }
    // (b) highest=1, future sliceOrder=2 allowed path added to ledger (even if disk exists) → sliceOrder>highest / dueAdded
    {
      const clone = makeCaseClone('n14b');
      const rel = 'packages/mcp/src/capability-ledgers.mjs';
      const abs = path.join(clone, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, '// n14b future\n', 'utf8');
      const ledger = readLedgerAt(clone);
      ledger.addedNonTsFiles.push({ path: rel, sha256: sha256File(abs), slice: 'S1', sliceOrder: 2 });
      sortLedgerEntries(ledger);
      const sha = writeLedgerAt(clone, ledger);
      setLedgerPinConstants(clone, sha);
      assertProbeBothFail('N14b-future-slice-entry', clone, 'POST_FREEZE_LEDGER_SLICE_MISMATCH');
    }
    // (c) highest=1, future slice file only on disk (not in ledger) → disk exists set != dueAdded
    {
      const clone = makeCaseClone('n14c');
      const rel = 'packages/mcp/src/capability-ledgers.mjs';
      const abs = path.join(clone, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, '// n14c future disk only\n', 'utf8');
      assertProbeBothFail('N14c-future-file-disk-only', clone, 'POST_FREEZE_LEDGER_ADDED_IDENTITY_MISMATCH');
    }
    // Main record: future sliceOrder entry in ledger (representative, both ends fail)
    ledgerCase(
      'ledger-added-entry-path-nonexistent-on-disk', 'added-future',
      (ledger) => {
        ledger.addedNonTsFiles.push({
          path: 'packages/mcp/src/capability-ledgers.mjs', sha256: 'b'.repeat(64), slice: 'S1', sliceOrder: 2,
        });
      },
      { verifierStderrIncludes: 'POST_FREEZE_LEDGER_SLICE_MISMATCH', runnerStderrIncludes: 'POST_FREEZE_LEDGER_SLICE_MISMATCH' },
    );
  }

  // N15 ledger-stale-unmodified-modified-entry-preauth (+ v3 runner highest-order binding sub-probe)
  {
    // Runner-specific probe: highestApprovedSliceOrder=2 mismatches S0 W2_EXPECTED_MATRIX_COUNT=3 → expected=1
    {
      const clone = makeCaseClone('n15-highest');
      const ledger = readLedgerAt(clone);
      ledger.highestApprovedSliceOrder = 2;
      const sha = writeLedgerAt(clone, ledger);
      setLedgerPinConstants(clone, sha, { verifier: false });
      const manifestOut = path.join(tempRoot, 'n15-highest-runner-manifest.json');
      const runner = runRunnerAt(clone, manifestOut);
      try { fs.rmSync(manifestOut, { force: true }); } catch { /* ignore */ }
      const ok = runner.status !== 0 && runner.manifestWritten === false
        && String(runner.stderr || '').includes('POST_FREEZE_LEDGER_HIGHEST_ORDER_MISMATCH');
      if (!ok) throw new Error(`N15 highest-order subprobe failed: status=${runner.status} written=${runner.manifestWritten} stderr=${String(runner.stderr).slice(0, 400)}`);
    }
    // Pre-probe: stale unmodified modified entry pre-auth under highest=2 hits modified exact-set identity on both ends
    {
      const clone = makeCaseClone('n15-stale');
      const ledger = readLedgerAt(clone);
      ledger.highestApprovedSliceOrder = 2;
      ledger.modifiedFiles.push({
        path: 'src/mebular.ts',
        baseSha256AtFrozenRuntime: '0872a2efae844c743a712f9cc2595d5e340008c4c363de3bf3b29ca9f3708422',
        approvedSha256: 'f'.repeat(64), slice: 'S1', sliceOrder: 2, scopeKind: 'core-ts',
      });
      sortLedgerEntries(ledger);
      const sha = writeLedgerAt(clone, ledger);
      setLedgerPinConstants(clone, sha);
      setRunnerMatrixCount(clone, 6);
      assertProbeBothFail('N15-stale-unmodified-modified-entry', clone, 'POST_FREEZE_LEDGER_MOD_IDENTITY_MISMATCH');
    }
    // Main record: entry.sliceOrder>highest (representative, both ends fail)
    ledgerCase(
      'ledger-stale-unmodified-modified-entry-preauth', 'stale-modified',
      (ledger) => {
        ledger.modifiedFiles[0].sliceOrder = 2;
      },
      { verifierStderrIncludes: 'POST_FREEZE_LEDGER_SLICE_MISMATCH', runnerStderrIncludes: 'POST_FREEZE_LEDGER_SLICE_MISMATCH' },
    );
  }

  // N16 history-modification-of-ledger-pinned-mcp-file-no-ledger-update
  {
    const clone = makeCaseClone('n16');
    const targetRel = 'packages/mcp/src/config.mjs';
    const target = path.join(clone, targetRel);
    fs.writeFileSync(target, `${fs.readFileSync(target, 'utf8')}\n// n16 tamper\n`, 'utf8');
    const run = runBothAt(clone);
    recordTamperCase(
      'history-modification-of-ledger-pinned-mcp-file-no-ledger-update', 'history-pinned-file',
      'history-modification-of-ledger-pinned-mcp-file-no-ledger-update: modify ledger-pinned mcp file without updating ledger',
      run,
      {
        verifierStderrIncludes: 'POST_FREEZE_LEDGER_MOD_IDENTITY_MISMATCH',
        runnerStderrIncludes: 'POST_FREEZE_LEDGER_MOD_IDENTITY_MISMATCH',
      },
    );
  }

  // N17 clean-archive-committed-modification-of-sync-or-other-check11-file
  {
    const clean = makeCleanArchiveIn('n17-clean');
    const hist = makeCaseClone('n17-hist');
    for (const repoDir of [clean, hist]) {
      const target = path.join(repoDir, 'src/sync/apply.ts');
      fs.writeFileSync(target, `${fs.readFileSync(target, 'utf8')}\n// n17 clean archive tamper\n`, 'utf8');
    }
    gitCommitIn(clean, 'n17 tamper');
    gitCommitIn(hist, 'n17 tamper');
    const run = { verifier: verifierResultAt(hist), runner: runnerResultAt(clean) };
    recordTamperCase(
      'clean-archive-committed-modification-of-sync-or-other-check11-file', 'clean-archive-sync',
      'clean-archive-committed-modification-of-sync-or-other-check11-file: committed modification of sync file in clean archive (no ledger update)',
      run,
      {
        verifierStderrIncludes: 'POST_FREEZE_LEDGER_MOD_IDENTITY_MISMATCH',
        runnerStderrIncludes: 'POST_FREEZE_LEDGER_MOD_IDENTITY_MISMATCH',
      },
    );
  }

  // N18 clean-archive-committed-modification-of-new-mjs-or-vector-file
  {
    const clean = makeCleanArchiveIn('n18-clean');
    const hist = makeCaseClone('n18-hist');
    const targetRel = 'packages/mcp/src/deletion-origin-v2.mjs';
    for (const repoDir of [clean, hist]) {
      const target = path.join(repoDir, targetRel);
      fs.writeFileSync(target, `${fs.readFileSync(target, 'utf8')}\n// n18 clean archive tamper\n`, 'utf8');
    }
    gitCommitIn(clean, 'n18 tamper');
    gitCommitIn(hist, 'n18 tamper');
    const run = { verifier: verifierResultAt(hist), runner: runnerResultAt(clean) };
    recordTamperCase(
      'clean-archive-committed-modification-of-new-mjs-or-vector-file', 'clean-archive-new-mjs',
      'clean-archive-committed-modification-of-new-mjs-or-vector-file: committed modification of ledger-pinned new mjs file in clean archive',
      run,
      {
        verifierStderrIncludes: 'POST_FREEZE_LEDGER_ADDED_SHA_MISMATCH',
        runnerStderrIncludes: 'POST_FREEZE_LEDGER_ADDED_SHA_MISMATCH',
      },
    );
  }

  // N19 clean-archive-committed-unlisted-new-ts-file
  {
    const clean = makeCleanArchiveIn('n19-clean');
    const hist = makeCaseClone('n19-hist');
    const targetRel = 'packages/mcp/src/evil-new-unlisted.ts';
    for (const repoDir of [clean, hist]) {
      fs.writeFileSync(path.join(repoDir, targetRel), 'export const evil = 1;\n', 'utf8');
    }
    gitCommitIn(clean, 'n19 tamper');
    gitCommitIn(hist, 'n19 tamper');
    const run = { verifier: verifierResultAt(hist), runner: runnerResultAt(clean) };
    recordTamperCase(
      'clean-archive-committed-unlisted-new-ts-file', 'clean-archive-new-ts',
      'clean-archive-committed-unlisted-new-ts-file: committed unlisted new .ts file in clean archive',
      run,
      {
        verifierStderrIncludes: 'POST_FREEZE_UNLEDGERED_OR_DELETED_DIFF_PATH',
        runnerStderrIncludes: 'W2_BASE_NON_AUTHORIZED_TREE_SHA256_MISMATCH',
      },
    );
  }

  // N20 ledger-verifier-and-runner-hardpin-constants-independently-fail-closed (two-stage custom assertion)
  {
    const clone = makeCaseClone('n20');
    const verRel = 'scripts/evidence/freeze-layout-verify.mjs';
    const verAbs = path.join(clone, verRel);
    const verOrig = fs.readFileSync(verAbs, 'utf8');
    const verPatched = verOrig.replace(
      /const POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256 = '[0-9a-f]{64}';/,
      `const POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256 = '${'0'.repeat(64)}';`,
    );
    if (verPatched === verOrig) throw new Error('N20 verifier ledger sha constant not found');
    fs.writeFileSync(verAbs, verPatched, 'utf8');
    const before1 = sha256File(path.join(clone, VER_REL));
    const verifier1 = runVerifierAt(clone);
    const after1 = sha256File(path.join(clone, VER_REL));
    const stage1Ok = verifier1.status !== 0 && before1 === after1
      && String(verifier1.stderr || '').includes('POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256_MISMATCH');
    // Stage 2: ledger whitespace change (semantic JSON same, file sha changed); both hard pins independently fail closed
    const lp = ledgerPathIn(clone);
    const ledgerText = fs.readFileSync(lp, 'utf8');
    fs.writeFileSync(lp, ledgerText.replace(/\}\s*$/, ' }\n'), 'utf8');
    const before2 = sha256File(path.join(clone, VER_REL));
    const verifier2 = runVerifierAt(clone);
    const after2 = sha256File(path.join(clone, VER_REL));
    const manifestOut = path.join(tempRoot, 'n20-runner-manifest.json');
    const runner2 = runRunnerAt(clone, manifestOut);
    try { fs.rmSync(manifestOut, { force: true }); } catch { /* ignore */ }
    const stage2Ok = verifier2.status !== 0 && runner2.status !== 0 && runner2.manifestWritten === false
      && before2 === after2
      && String(verifier2.stderr || '').includes('POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256_MISMATCH')
      && String(runner2.stderr || '').includes('POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256_MISMATCH');
    cases.push({
      id: 'ledger-verifier-and-runner-hardpin-constants-independently-fail-closed',
      target: 'ledger-constants',
      mutation: 'N20: stage1 verifier constant changed to 0*64 with ledger unchanged; stage2 ledger whitespace byte tamper with verifier constant still 0*64',
      expected: {
        stage1VerifierNonZero: true, stage1VerificationUnchanged: true, stage1StderrIncludes: 'POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256_MISMATCH',
        stage2VerifierNonZero: true, stage2RunnerNonZero: true, stage2RunnerManifestWritten: false,
        stage2VerificationUnchanged: true, stage2StderrIncludes: 'POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256_MISMATCH',
      },
      verifier: {
        exitCode: verifier2.status,
        stderrHead: sanitizeForCase(verifier2.stderr),
        verificationFileUnchanged: before2 === after2,
        verificationFileShaBefore: before2,
        verificationFileShaAfter: after2,
      },
      runner: {
        exitCode: runner2.status,
        manifestWritten: runner2.manifestWritten,
        stderrHead: sanitizeForCase(runner2.stderr).slice(0, 4000),
      },
      stage1: {
        verifierExitCode: verifier1.status,
        verifierStderrHead: sanitizeForCase(verifier1.stderr),
        verificationFileUnchanged: before1 === after1,
      },
      pass: Boolean(stage1Ok && stage2Ok),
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
    note: 'Reproducible G1 negative-case evidence run in temporary shared clone; original tree is untouched except writing this evidence JSON. Covers P1-1 external w2 item2/3/5/6/8 + top-level tamper, P1-2 committed verification JSON pass/checks/K/manifest-sha/check-pass tamper (runner + default verifier fail-closed, no overwrite), P2-2 missing git history and sidecarRootTsFiles duplicate path with recomputed self hash; S0 adds 20 P0 overlay ledger and clean-archive negative cases (N01-N20).',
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
