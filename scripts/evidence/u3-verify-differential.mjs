#!/usr/bin/env node
// U3 differential/regression evidence: fresh rerun of U2 13-spec formal differential on the U3 tree.
// Fail-closed: child must exit 0 (no timeout/signal/null), report must be freshly generated, and every
// embedded reportSha256 must match the current on-disk report bytes.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const OUT = path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/u3/differential-verification.json');
const U2_REL = 'docs/design/0.4.0-unified-lexicon/u2/differential-verification.json';
const U2_REPORT = path.join(ROOT, U2_REL);
const shaFile = (rel) => crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex');

const startedAtWallMs = Date.now();
const startedAt = new Date(startedAtWallMs).toISOString();
// Remove any stale report so a failed/timed-out child cannot inherit previous success.
try { fs.rmSync(U2_REPORT, { force: true }); } catch { /* ignore */ }

const run = spawnSync(process.execPath, [path.join('scripts', 'evidence', 'u2-verify-differential.mjs')], {
  cwd: ROOT, encoding: 'utf8', timeout: 1_800_000, maxBuffer: 128 * 1024 * 1024,
});
const elapsedMs = Date.now() - startedAtWallMs;
let u2Report = null;
let parseError = null;
try { u2Report = JSON.parse(fs.readFileSync(U2_REPORT, 'utf8')); } catch (e) { parseError = String(e?.message ?? e); }

const results = Array.isArray(u2Report?.results) ? u2Report.results : [];
const perScriptChecks = results.map((entry) => {
  const reportRel = typeof entry?.report === 'string' ? entry.report : null;
  const actualSha = reportRel && fs.existsSync(path.join(ROOT, reportRel)) ? shaFile(reportRel) : null;
  return {
    script: entry?.script ?? null,
    exitCode: entry?.exitCode ?? null,
    reportPass: entry?.reportPass === true,
    recordedSha256: entry?.reportSha256 ?? null,
    actualSha256: actualSha,
    shaMatches: Boolean(actualSha && entry?.reportSha256 === actualSha),
    pass: entry?.exitCode === 0 && entry?.reportPass === true && entry?.pass === true && Boolean(actualSha && entry?.reportSha256 === actualSha),
  };
});
const generatedAtMs = typeof u2Report?.generatedAt === 'string' ? Date.parse(u2Report.generatedAt) : NaN;
const fresh = Number.isFinite(generatedAtMs) && generatedAtMs >= startedAtWallMs - 1000;
const u2ResultsAllPass = results.length === 13 && perScriptChecks.length === 13 && perScriptChecks.every((c) => c.pass);
const u2Pass = Boolean(u2Report && u2Report.total === 13 && u2Report.passed === 13 && u2Report.pass === true && u2ResultsAllPass && fresh);
const childExitedZero = run.status === 0 && run.signal === null && run.error === undefined;
const pass = childExitedZero && u2Pass;

const report = {
  schemaVersion: 'u3-differential-verification-v1',
  generatedAt: new Date().toISOString(),
  startedAt,
  elapsedMs,
  u2DifferentialScript: 'scripts/evidence/u2-verify-differential.mjs',
  u2DifferentialExitCode: run.status,
  u2DifferentialSignal: run.signal ?? null,
  u2DifferentialError: run.error ? String(run.error) : null,
  u2DifferentialTimedOut: run.error?.code === 'ETIMEDOUT',
  u2DifferentialReportDeletedBeforeRun: true,
  u2DifferentialReportPath: U2_REL,
  u2DifferentialReportFresh: fresh,
  u2DifferentialReportGeneratedAt: u2Report?.generatedAt ?? null,
  u2DifferentialReportParseError: parseError,
  u2DifferentialPerScriptExitCodesAllZero: results.length === 13 && results.every((r) => r.exitCode === 0),
  u2DifferentialReportShaAllMatchCurrentFiles: perScriptChecks.length === 13 && perScriptChecks.every((c) => c.shaMatches),
  perScriptReportShaVerification: perScriptChecks,
  u2DifferentialReport: u2Report,
  total: 13,
  passed: results.filter((r) => r && r.exitCode === 0 && r.reportPass === true && r.pass === true).length,
  pass,
  stderrTail: childExitedZero ? null : String(run.stderr || '').slice(-2000),
  note: 'Fresh U1/N1/U2 differential 13/13 required on the U3 tree; child must exit 0, no timeout/null accepted, generatedAt >= run start, and all 13 reportSha256 values matched current report bytes.',
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({ pass: report.pass, total: report.total, passed: report.passed, exitCode: run.status, fresh, shaAllMatch: report.u2DifferentialReportShaAllMatchCurrentFiles, report: path.relative(ROOT, OUT) }));
process.exit(report.pass ? 0 : 1);
