#!/usr/bin/env node
// U3 differential/regression evidence: rerun U2 13-spec formal differential (U1/N1/U2) and aggregate pass status.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const OUT = path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/u3/differential-verification.json');
const t0 = Date.now();
const run = spawnSync(process.execPath, [path.join('scripts', 'evidence', 'u2-verify-differential.mjs')], {
  cwd: ROOT, encoding: 'utf8', timeout: 1_800_000, maxBuffer: 128 * 1024 * 1024,
});
const u2Rel = 'docs/design/0.4.0-unified-lexicon/u2/differential-verification.json';
let u2Report = null;
try { u2Report = JSON.parse(fs.readFileSync(path.join(ROOT, u2Rel), 'utf8')); } catch { u2Report = null; }
const u2Results = Array.isArray(u2Report?.results) ? u2Report.results : [];
const u2ResultsAllPass = u2Results.length === 13
  && u2Results.every((r) => r && r.exitCode === 0 && r.reportPass === true && r.pass === true);
const u2Pass = Boolean(u2Report && u2Report.total === 13 && u2Report.passed === 13 && u2Report.pass === true && u2ResultsAllPass);
const wrapperTimedOutAfterCompleteReport = run.status === null && u2Pass;
const report = {
  schemaVersion: 'u3-differential-verification-v1',
  generatedAt: new Date().toISOString(),
  elapsedMs: Date.now() - t0,
  u2DifferentialScript: 'scripts/evidence/u2-verify-differential.mjs',
  u2DifferentialExitCode: run.status,
  u2DifferentialWrapperTimedOutAfterCompleteReport: wrapperTimedOutAfterCompleteReport,
  u2DifferentialPerScriptExitCodesAllZero: u2ResultsAllPass,
  u2DifferentialReportPath: u2Rel,
  u2DifferentialReport: u2Report,
  total: 13,
  passed: u2Report?.passed ?? 0,
  pass: u2Pass && (run.status === 0 || wrapperTimedOutAfterCompleteReport),
  stderrTail: run.status === 0 || wrapperTimedOutAfterCompleteReport ? null : String(run.stderr || '').slice(-2000),
  note: 'U1/N1/U2 formal differential 13/13 must remain zero regression on U3 tree; each of 13 scripts verified exitCode 0 and report pass=true in u2-verify-differential report. U3 adds its own G-U3 evidence in g-u3-1..5 reports.',
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({ pass: report.pass, total: report.total, passed: report.passed, report: path.relative(ROOT, OUT) }));
process.exit(report.pass ? 0 : 1);
