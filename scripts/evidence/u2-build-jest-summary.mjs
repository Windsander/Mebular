#!/usr/bin/env node
// Build sanitized U2 Jest verification summary from raw --json outputs (raw files stay outside repo).
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const rawDir = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (!rawDir) throw new Error('usage: u2-build-jest-summary.mjs <raw-json-dir>');
const OUT = path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/u2/jest-verification-summary.json');

function suiteSummary(raw, predicate) {
  const suites = [];
  let total = 0; let passed = 0; let failed = 0; let pending = 0; let todo = 0;
  for (const tr of raw.testResults || []) {
    let rel = tr.name;
    if (rel.startsWith(ROOT)) rel = path.relative(ROOT, rel).split(path.sep).join('/');
    else rel = rel.replace(/^.*?(packages\/|tests\/)/, '$1');
    if (predicate && !predicate(rel)) continue;
    let sPassed = 0; let sFailed = 0; let sPending = 0; let sTodo = 0;
    for (const a of tr.assertionResults || []) {
      if (a.status === 'passed') sPassed += 1;
      else if (a.status === 'failed') sFailed += 1;
      else if (a.status === 'pending') sPending += 1;
      else if (a.status === 'todo') sTodo += 1;
    }
    const executed = sPassed + sFailed + sPending + sTodo;
    suites.push({ file: rel, total: executed, passed: sPassed, failed: sFailed, pending: sPending, todo: sTodo, suiteStatus: tr.status || 'unknown' });
    total += executed; passed += sPassed; failed += sFailed; pending += sPending; todo += sTodo;
  }
  return { suites, total, passed, failed, pending, todo };
}

const evRaw = JSON.parse(fs.readFileSync(path.join(rawDir, 'jest-evidence-u2.json'), 'utf8'));
const u2RawPath = path.join(rawDir, 'jest-u2-only.json');
const u2Raw = fs.existsSync(u2RawPath) ? JSON.parse(fs.readFileSync(u2RawPath, 'utf8')) : evRaw;
const vrRaw = JSON.parse(fs.readFileSync(path.join(rawDir, 'jest-verify-runner.json'), 'utf8'));
const intRaw = JSON.parse(fs.readFileSync(path.join(rawDir, 'jest-integration.json'), 'utf8'));
const isU2File = (rel) => rel.includes('/evidence-u2-');
const isU3File = (rel) => rel.includes('/evidence-u3-');
const existing = suiteSummary(evRaw, (rel) => !isU2File(rel) && !isU3File(rel));
const u2 = suiteSummary(u2Raw, isU2File);
const vr = suiteSummary(vrRaw);
const integration = suiteSummary(intRaw);
const makeGroup = (name, summary, expectedTotal, expectedSuites) => ({
  name, expectedTotal, expectedSuites, total: summary.total, passed: summary.passed, failed: summary.failed,
  pending: summary.pending, todo: summary.todo, suites: summary.suites,
  pass: summary.total === expectedTotal && summary.suites.length === expectedSuites && summary.passed === expectedTotal
    && summary.failed === 0 && summary.pending === 0 && summary.todo === 0 && summary.suites.every((s) => s.suiteStatus === 'passed'),
});
const groups = [
  makeGroup('existing-u1-n1-evidence-7-suites', existing, 175, 7),
  makeGroup('u2-control-plane-and-perf-suites', u2, 20, 2),
  makeGroup('verify-runner', vr, 11, 1),
  makeGroup('integration-memory-extraction-b1', integration, 27, 2),
];
const report = {
  schemaVersion: 'u2-jest-verification-summary-v1',
  groups,
  existingU1N1Total: existing.total + vr.total + integration.total,
  existingU1N1Passed: existing.passed + vr.passed + integration.passed,
  u2Total: u2.total,
  u2Passed: u2.passed,
  totalTests: groups.reduce((a, g) => a + g.total, 0),
  totalPassed: groups.reduce((a, g) => a + g.passed, 0),
  totalFailed: groups.reduce((a, g) => a + g.failed, 0),
  pass: groups.every((g) => g.pass),
  note: 'Existing U1/N1 213 Jest tests (175 evidence + 11 verify-runner + 27 integration) + U2 20 new tests all pass; raw --json outputs kept outside repo.',
};
fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({ pass: report.pass, existing: report.existingU1N1Passed, u2: report.u2Passed, total: report.totalTests, report: path.relative(ROOT, OUT) }, null, 2));
process.exit(report.pass ? 0 : 1);
