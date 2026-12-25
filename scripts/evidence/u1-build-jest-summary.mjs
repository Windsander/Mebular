// Build sanitized Jest verification summary from raw --json outputs (raw files contain local absolute stack paths).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT, BASE_COMMIT, sha256Buffer, writeReport } from './u1-verify-lib.mjs';

const rawDir = process.argv[2] ? path.resolve(process.argv[2]) : path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/u1');
const groups = [
  { name: 'evidence-7-suites', files: ['jest-evidence-6suites.json', 'jest-evidence-perf.json'], expectedTotal: 175, expectedSuites: 7 },
  { name: 'verify-runner', files: ['jest-verify-runner.json'], expectedTotal: 5, expectedSuites: 1 },
  { name: 'integration-memory-extraction-b1', files: ['jest-integration.json'], expectedTotal: 27, expectedSuites: 2 },
];
const summaries = {};
let allPass = true;
const allTestNames = [];
for (const group of groups) {
  const suites = [];
  let total = 0; let passed = 0; let failed = 0; let pending = 0; let todo = 0;
  for (const file of group.files) {
    const raw = JSON.parse(fs.readFileSync(path.join(rawDir, file), 'utf8'));
    for (const tr of raw.testResults || []) {
      let rel = tr.name;
      if (rel.startsWith(ROOT)) rel = path.relative(ROOT, rel).split(path.sep).join('/');
      else rel = rel.replace(/^.*?(packages\/|tests\/)/, '$1');
      let sPassed = 0; let sFailed = 0; let sPending = 0; let sTodo = 0;
      for (const a of tr.assertionResults || []) {
        if (a.status === 'passed') { sPassed += 1; allTestNames.push(a.fullName); }
        else if (a.status === 'failed') sFailed += 1;
        else if (a.status === 'pending') sPending += 1;
        else if (a.status === 'todo') sTodo += 1;
      }
      suites.push({ file: rel, total: sPassed + sFailed + sPending + sTodo, passed: sPassed, failed: sFailed, pending: sPending, todo: sTodo });
      total += sPassed + sFailed + sPending + sTodo; passed += sPassed; failed += sFailed; pending += sPending; todo += sTodo;
    }
  }
  const groupPass = total === group.expectedTotal && suites.length === group.expectedSuites
    && passed === group.expectedTotal && failed === 0 && pending === 0 && todo === 0;
  allPass = allPass && groupPass;
  summaries[group.name] = {
    expectedTotal: group.expectedTotal, expectedSuites: group.expectedSuites,
    total, passed, failed, pending, todo, suites, pass: groupPass,
  };
}
const perfBaseSha = sha256Buffer(execFileSync('git', ['show', `${BASE_COMMIT}:packages/memory-runtime/tests/sidecar/evidence-perf.test.ts`], { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 }));
const perfNowSha = sha256Buffer(fs.readFileSync(path.join(ROOT, 'packages/memory-runtime/tests/sidecar/evidence-perf.test.ts')));
const perfLowHeapTestPresent = allTestNames.some((n) => /low-heap|64MB|heap plateau/iu.test(n));
const summary = {
  schemaVersion: 'u1-jest-verification-summary-v1',
  groups: summaries,
  totalTests: Object.values(summaries).reduce((a, g) => a + g.total, 0),
  totalPassed: Object.values(summaries).reduce((a, g) => a + g.passed, 0),
  totalFailed: Object.values(summaries).reduce((a, g) => a + g.failed, 0),
  totalSkippedOrPending: Object.values(summaries).reduce((a, g) => a + g.pending + g.todo, 0),
  perfThresholdsUnchanged: perfBaseSha === perfNowSha,
  perfTestFileSha256: perfNowSha,
  perfLowHeapTestPresent,
  pass: allPass && perfBaseSha === perfNowSha && perfLowHeapTestPresent,
};
const out = writeReport('docs/design/0.4.0-unified-lexicon/u1/jest-verification-summary.json', summary);
for (const file of groups.flatMap((g) => g.files)) {
  const p = path.join(rawDir, file);
  if (fs.existsSync(p)) fs.unlinkSync(p);
}
console.log(JSON.stringify({ pass: summary.pass, totalTests: summary.totalTests, totalPassed: summary.totalPassed, totalFailed: summary.totalFailed, totalSkippedOrPending: summary.totalSkippedOrPending, perfThresholdsUnchanged: summary.perfThresholdsUnchanged, perfLowHeapTestPresent: summary.perfLowHeapTestPresent, report: path.relative(ROOT, out) }, null, 2));
process.exit(summary.pass ? 0 : 1);
