// U1 clean-archive rebuild gate: git archive HEAD -> fresh git init -> tsc build -> verify runner -> static-gate Jest.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync, execFileSync } from 'node:child_process';
import { ROOT, writeReport } from './u1-verify-lib.mjs';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mebular-u1-clean-archive-'));
const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
let pass = false;
let report = null;
try {
  const archiveBuf = execFileSync('git', ['archive', '--format=tar', 'HEAD'], { cwd: ROOT, maxBuffer: 256 * 1024 * 1024 });
  const untar = spawnSync('tar', ['-x', '-C', work], { input: archiveBuf, maxBuffer: 64 * 1024 * 1024 });
  if (untar.status !== 0) throw new Error('tar extract failed: ' + String(untar.stderr));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(work, 'node_modules'), 'dir');
  const gitInit = spawnSync('git', ['init', '-q'], { cwd: work, encoding: 'utf8' });
  const gitAdd = spawnSync('git', ['add', '-A'], { cwd: work, encoding: 'utf8' });
  const gitCommit = spawnSync('git', ['-c', 'user.name=U1 Archive', '-c', 'user.email=u1@example.invalid', 'commit', '-q', '-m', 'clean archive'], { cwd: work, encoding: 'utf8' });
  if (gitInit.status !== 0 || gitAdd.status !== 0 || gitCommit.status !== 0) {
    throw new Error('archive git init/commit failed: ' + [gitInit.stderr, gitAdd.stderr, gitCommit.stderr].join('|'));
  }
  const trackedCount = Number(execFileSync('git', ['ls-files'], { cwd: work, encoding: 'utf8' }).split('\n').filter(Boolean).length);

  const build = spawnSync('npm', ['run', 'build'], {
    cwd: work, encoding: 'utf8', timeout: 600000, maxBuffer: 32 * 1024 * 1024,
  });

  const manifestPath = path.join(work, 'verify-manifest.json');
  const runner = spawnSync(process.execPath, [
    'scripts/release/verify-memory-extraction-b1.mjs', '--manifest', manifestPath,
  ], { cwd: work, encoding: 'utf8', timeout: 300000, maxBuffer: 64 * 1024 * 1024 });
  const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : null;

  const jestOut = path.join(work, 'jest-static-gate.json');
  const jest = spawnSync(process.execPath, [
    '--experimental-vm-modules', path.join(work, 'node_modules/jest/bin/jest.js'),
    'packages/memory-runtime/tests/sidecar/evidence-static-gate.test.ts',
    '--runInBand', '--cacheDirectory', path.join(work, '.jest-cache'),
    '--json', '--outputFile', jestOut,
  ], { cwd: work, encoding: 'utf8', timeout: 300000, maxBuffer: 32 * 1024 * 1024 });
  const jestParsed = fs.existsSync(jestOut) ? JSON.parse(fs.readFileSync(jestOut, 'utf8')) : null;

  const runnerSummary = manifest ? {
    exitCode: runner.status,
    dirty: manifest.dirty,
    buildHash: manifest.buildHash,
    sourceBuild: {
      consistent: manifest.sourceBuild?.consistent,
      filesetsEqual: manifest.sourceBuild?.filesetsEqual,
      expectedFiles: manifest.sourceBuild?.expectedFiles,
      expectedAllFiles: manifest.sourceBuild?.expectedAllFiles,
      comparedFiles: manifest.sourceBuild?.comparedFiles,
      comparedAllFiles: manifest.sourceBuild?.comparedAllFiles,
    },
    checkNames: (manifest.checks || []).map((c) => c.name),
  } : null;
  pass = build.status === 0 && runner.status === 0 && manifest !== null
    && manifest.dirty === false
    && manifest.sourceBuild?.consistent === true
    && manifest.sourceBuild?.filesetsEqual === true
    && manifest.sourceBuild?.expectedFiles === 111
    && manifest.sourceBuild?.expectedAllFiles === 444
    && jest.status === 0 && jestParsed?.numPassedTests === 4 && jestParsed?.numFailedTests === 0;
  report = {
    schemaVersion: 'u1-clean-archive-verification-v1',
    commitSha,
    trackedFileCount: trackedCount,
    archiveBaseCommitObjectPresent: false,
    buildExitCode: build.status,
    runnerExitCode: runner.status,
    runnerSummary,
    staticGateJestExitCode: jest.status,
    staticGateJestTotal: jestParsed?.numTotalTests ?? null,
    staticGateJestPassed: jestParsed?.numPassedTests ?? null,
    staticGateJestFailed: jestParsed?.numFailedTests ?? null,
    pass,
  };
} catch (error) {
  report = { schemaVersion: 'u1-clean-archive-verification-v1', commitSha, pass: false, error: String(error?.message ?? error) };
} finally {
  try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
}
const out = writeReport('docs/design/0.4.0-unified-lexicon/u1/clean-archive-verification.json', report);
const outU2 = writeReport('docs/design/0.4.0-unified-lexicon/u2/clean-archive-verification.json', { ...report, schemaVersion: 'u2-clean-archive-verification-v1', u1ReportMirror: 'docs/design/0.4.0-unified-lexicon/u1/clean-archive-verification.json' });
const outU3 = writeReport('docs/design/0.4.0-unified-lexicon/u3/clean-archive-verification.json', { ...report, schemaVersion: 'u3-clean-archive-verification-v1', u1ReportMirror: 'docs/design/0.4.0-unified-lexicon/u1/clean-archive-verification.json' });
console.log(JSON.stringify({ pass: report.pass, commitSha: report.commitSha, buildExit: report.buildExitCode, runnerExit: report.runnerExitCode, staticGatePassed: report.staticGateJestPassed, report: path.relative(ROOT, out), reportU2: path.relative(ROOT, outU2), reportU3: path.relative(ROOT, outU3) }, null, 2));
process.exit(report.pass ? 0 : 1);
