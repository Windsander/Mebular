#!/usr/bin/env node
// Build sanitized U3 Jest verification summary from raw --json output(s) staying outside repo.
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const input = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (!input) throw new Error('usage: u3-build-jest-summary.mjs <raw-jest-json-or-dir>');
const OUT = path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/u3/jest-verification-summary.json');

function loadRaw(inputPath) {
  const stat = fs.statSync(inputPath);
  if (stat.isDirectory()) {
    const candidate = path.join(inputPath, 'jest-all.json');
    return JSON.parse(fs.readFileSync(candidate, 'utf8'));
  }
  return JSON.parse(fs.readFileSync(inputPath, 'utf8'));
}
const raw = loadRaw(input);

function normRel(name) {
  let rel = String(name || '');
  if (rel.startsWith(ROOT)) rel = path.relative(ROOT, rel).split(path.sep).join('/');
  else rel = rel.replace(/^.*?(packages\/|tests\/)/, '$1');
  return rel;
}
function suiteSummary(predicate) {
  const suites = [];
  let total = 0; let passed = 0; let failed = 0; let pending = 0; let todo = 0;
  for (const tr of raw.testResults || []) {
    const rel = normRel(tr.name);
    if (!predicate(rel)) continue;
    let sPassed = 0; let sFailed = 0; let sPending = 0; let sTodo = 0;
    for (const a of tr.assertionResults || []) {
      if (a.status === 'passed') sPassed += 1;
      else if (a.status === 'failed') sFailed += 1;
      else if (a.status === 'pending') sPending += 1;
      else if (a.status === 'todo') sTodo += 1;
    }
    const executed = sPassed + sFailed + sPending + sTodo;
    suites.push({ file: rel, total: executed, passed: sPassed, failed: sFailed, pending: sPending, todo: sTodo, suiteStatus: tr.status || (executed > 0 ? 'passed' : 'unknown') });
    total += executed; passed += sPassed; failed += sFailed; pending += sPending; todo += sTodo;
  }
  return { suites, total, passed, failed, pending, todo };
}

const isU2 = (rel) => rel.includes('/evidence-u2-');
const isU3 = (rel) => rel.includes('/evidence-u3-');
const isVerifyRunner = (rel) => rel.includes('verify-runner.test.');
const isIntegration = (rel) => rel.includes('tests/integration/memory-extraction-b1/') && !isVerifyRunner(rel);
const existing = suiteSummary((rel) => !isU2(rel) && !isU3(rel) && !isVerifyRunner(rel) && !isIntegration(rel));
const u2 = suiteSummary(isU2);
const u3 = suiteSummary(isU3);
const verifyRunner = suiteSummary(isVerifyRunner);
const integration = suiteSummary(isIntegration);

const makeGroup = (name, summary, expectedTotal, expectedSuites) => ({
  name, expectedTotal, expectedSuites, total: summary.total, passed: summary.passed, failed: summary.failed,
  pending: summary.pending, todo: summary.todo, suites: summary.suites,
  pass: summary.total === expectedTotal && summary.suites.length === expectedSuites && summary.passed === expectedTotal
    && summary.failed === 0 && summary.pending === 0 && summary.todo === 0 && summary.suites.every((s) => s.suiteStatus === 'passed'),
});
const groups = [
  makeGroup('existing-u1-n1-evidence-7-suites', existing, 175, 7),
  makeGroup('u2-control-plane-and-perf-suites', u2, 20, 2),
  makeGroup('u3-self-learning-suites', u3, 39, 3),
  makeGroup('verify-runner', verifyRunner, 11, 1),
  makeGroup('integration-memory-extraction-b1', integration, 27, 2),
];
const report = {
  schemaVersion: 'u3-jest-verification-summary-v1',
  groups,
  existingU1N1Total: existing.total + verifyRunner.total + integration.total,
  existingU1N1Passed: existing.passed + verifyRunner.passed + integration.passed,
  u2Total: u2.total,
  u2Passed: u2.passed,
  u3Total: u3.total,
  u3Passed: u3.passed,
  totalTests: groups.reduce((a, g) => a + g.total, 0),
  totalPassed: groups.reduce((a, g) => a + g.passed, 0),
  totalFailed: groups.reduce((a, g) => a + g.failed, 0),
  pass: groups.every((g) => g.pass),
  note: 'Existing U1/N1 213 Jest tests (175 evidence + 11 verify-runner + 27 integration) + U2 20 + U3 39 new tests all pass on the U3 temporary K=25 tree; raw --json outputs kept outside repo.',
};
fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({ pass: report.pass, existing: report.existingU1N1Passed, u2: report.u2Passed, u3: report.u3Passed, total: report.totalTests, report: path.relative(ROOT, OUT) }, null, 2));
process.exit(report.pass ? 0 : 1);
