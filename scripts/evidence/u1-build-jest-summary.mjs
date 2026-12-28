// Build sanitized Jest verification summary from raw --json outputs (raw files contain local absolute stack paths).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT, BASE_COMMIT, readJson, sha256Buffer, writeReport } from './u1-verify-lib.mjs';

const rawDir = process.argv[2] ? path.resolve(process.argv[2]) : path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/u1');
const BLOCKED_PROTECTED_SUITE_TESTS = Object.freeze({
  'tests/integration/memory-extraction-b1/b1-pr2-integration.test.mjs': 12,
});
const groups = [
  { name: 'evidence-7-suites', files: ['jest-evidence-6suites.json', 'jest-evidence-perf.json'], expectedTotal: 175, expectedSuites: 7 },
  { name: 'verify-runner', files: ['jest-verify-runner.json'], expectedTotal: 6, expectedSuites: 1 },
  { name: 'integration-memory-extraction-b1', files: ['jest-integration.json'], expectedTotal: 27, expectedSuites: 2 },
];
const summaries = {};
let allPass = true;
const allTestNames = [];
const blockedSuites = [];
for (const group of groups) {
  const suites = [];
  let total = 0; let passed = 0; let failed = 0; let pending = 0; let todo = 0; let blocked = 0;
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
      const executed = sPassed + sFailed + sPending + sTodo;
      const isBlockedLoad = tr.status === 'failed' && executed === 0;
      const sBlocked = isBlockedLoad ? (BLOCKED_PROTECTED_SUITE_TESTS[rel] ?? 0) : 0;
      if (isBlockedLoad) {
        const sanitized = String(tr.message || '')
          .replaceAll(ROOT, '<repo>')
          .replace(/(?:\/Users|\/private|\/var|\/tmp)[^\s)'"]*/gu, '<path>')
          .split('\n').filter((line) => line.trim() && !/^\s+at\s/u.test(line)).slice(0, 3).join(' | ').slice(0, 400);
        blockedSuites.push({ file: rel, expectedTests: sBlocked, message: sanitized });
      }
      suites.push({ file: rel, total: executed, passed: sPassed, failed: sFailed, pending: sPending, todo: sTodo, blocked: sBlocked, suiteStatus: tr.status || 'unknown' });
      total += executed; passed += sPassed; failed += sFailed; pending += sPending; todo += sTodo; blocked += sBlocked;
    }
  }
  const groupPass = total === group.expectedTotal && suites.length === group.expectedSuites
    && passed === group.expectedTotal && failed === 0 && pending === 0 && todo === 0 && blocked === 0;
  allPass = allPass && groupPass;
  summaries[group.name] = {
    expectedTotal: group.expectedTotal, expectedSuites: group.expectedSuites,
    total, passed, failed, pending, todo, blocked, suites, pass: groupPass,
  };
}
const perfBaseBuf = execFileSync('git', ['show', `${BASE_COMMIT}:packages/memory-runtime/tests/sidecar/evidence-perf.test.ts`], { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 });
const perfNowBuf = fs.readFileSync(path.join(ROOT, 'packages/memory-runtime/tests/sidecar/evidence-perf.test.ts'));
const perfBaseSha = sha256Buffer(perfBaseBuf);
const perfNowSha = sha256Buffer(perfNowBuf);
const perfMapping = readJson(path.join(ROOT, 'scripts/evidence/n1-naming-mapping-table.json'));
const perfMap = new Map(perfMapping.symbolMappings.filter((r) => r.action === 'rename-in-N1').map((r) => [r.oldName, r.newName]));
const perfWordRe = new RegExp('\\b(?:' + [...perfMap.keys()].map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')\\b', 'g');
const perfBaseN1Projection = perfBaseBuf.toString('utf8').replace(perfWordRe, (m) => perfMap.get(m));
const perfOnlyIdentifierRename = perfBaseN1Projection === perfNowBuf.toString('utf8');
const perfLowHeapTestPresent = allTestNames.some((n) => /low-heap|64MB|heap plateau/iu.test(n));
const summary = {
  schemaVersion: 'n1-jest-verification-summary-v1',
  groups: summaries,
  totalExpectedTests: Object.values(summaries).reduce((a, g) => a + g.expectedTotal, 0),
  totalTests: Object.values(summaries).reduce((a, g) => a + g.total, 0),
  totalPassed: Object.values(summaries).reduce((a, g) => a + g.passed, 0),
  totalFailed: Object.values(summaries).reduce((a, g) => a + g.failed, 0),
  totalBlocked: Object.values(summaries).reduce((a, g) => a + g.blocked, 0),
  totalSkippedOrPending: Object.values(summaries).reduce((a, g) => a + g.pending + g.todo, 0),
  blockedSuites,
  perfThresholdsUnchanged: perfOnlyIdentifierRename,
  perfOnlyIdentifierRename,
  perfTestFileSha256: perfNowSha,
  perfBaseTestFileSha256: perfBaseSha,
  perfLowHeapTestPresent,
  contractConflict: blockedSuites.length > 0
    ? 'Protected tests/integration/memory-extraction-b1/b1-pr2-integration.test.mjs (sha256 4545141217799aad441e8a8f6db8420b155206f786f8e6f386b720f9dd48a6e9, zero-change KEEP) imports legacy computeB1SourceChunkId/evaluateB1Candidate exports removed by N1; cannot both keep 0-diff and pass without a legacy alias (forbidden). Open item for Chief.'
    : null,
  pass: allPass && perfOnlyIdentifierRename && perfLowHeapTestPresent,
};
const out = writeReport('docs/design/0.4.0-unified-lexicon/u1/jest-verification-summary.json', summary);
writeReport('docs/design/0.4.0-unified-lexicon/n1/jest-verification-summary.json', summary);
for (const file of groups.flatMap((g) => g.files)) {
  const p = path.join(rawDir, file);
  if (fs.existsSync(p)) fs.unlinkSync(p);
}
console.log(JSON.stringify({ pass: summary.pass, totalTests: summary.totalTests, totalPassed: summary.totalPassed, totalFailed: summary.totalFailed, totalSkippedOrPending: summary.totalSkippedOrPending, perfThresholdsUnchanged: summary.perfThresholdsUnchanged, perfLowHeapTestPresent: summary.perfLowHeapTestPresent, report: path.relative(ROOT, out) }, null, 2));
process.exit(summary.pass ? 0 : 1);
