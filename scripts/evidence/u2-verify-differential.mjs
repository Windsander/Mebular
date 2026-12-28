#!/usr/bin/env node
// U2 regression/differential evidence: rerun U1/N1 formal verifiers on the U2 tree and aggregate pass status.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const OUT = path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/u2/differential-verification.json');
const only = new Set(process.argv.slice(2));
const shaFile = (rel) => crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex');
const readPass = (rel) => {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    return data.pass === true;
  } catch { return false; }
};

const specs = [
  ['u1-verify-protected-and-layout.mjs', 'docs/design/0.4.0-unified-lexicon/u1/protected-layout-verification.json'],
  ['u1-verify-budget.mjs', 'docs/design/0.4.0-unified-lexicon/u1/budget-boundary-verification.json'],
  ['u1-verify-o2-90k.mjs', 'docs/design/0.4.0-unified-lexicon/u1/90k-o2-verification.json'],
  ['u1-verify-full-diff-60k.mjs', 'docs/design/0.4.0-unified-lexicon/u1/full-diff-60k.json'],
  ['u1-verify-tokenizer-300k.mjs', 'docs/design/0.4.0-unified-lexicon/u1/tokenizer-diff-300k.json'],
  ['u1-verify-structure-200k.mjs', 'docs/design/0.4.0-unified-lexicon/u1/structure-diff-200k.json'],
  ['u1-verify-fast-5m.mjs', 'docs/design/0.4.0-unified-lexicon/u1/fast-diff-5m.json'],
  ['u1-verify-evaluate-200k.mjs', 'docs/design/0.4.0-unified-lexicon/u1/evaluate-candidate-200k.json'],
  ['u1-verify-protected-golden.mjs', 'docs/design/0.4.0-unified-lexicon/u1/protected-golden-verification.json'],
  ['u1-verify-interfaces.mjs', 'docs/design/0.4.0-unified-lexicon/u1/interfaces-verification.json'],
  ['u1-verify-mutations.mjs', 'docs/design/0.4.0-unified-lexicon/u1/mutation-kill-report.json'],
  ['u1-verify-static-gate-nonweakening.mjs', 'docs/design/0.4.0-unified-lexicon/u1/static-gate-nonweakening-report.json'],
  ['n1-verify-gn1-naming.mjs', 'docs/design/0.4.0-unified-lexicon/n1/gn1-naming-gate-report.json'],
];

const results = [];
for (const [script, reportRel] of specs) {
  if (only.size > 0 && !only.has(script)) continue;
  const t0 = Date.now();
  const run = spawnSync(process.execPath, [path.join('scripts', 'evidence', script)], {
    cwd: ROOT, encoding: 'utf8', timeout: 600000, maxBuffer: 100 * 1024 * 1024,
  });
  const elapsedMs = Date.now() - t0;
  const reportPass = readPass(reportRel);
  const entry = {
    script,
    command: `node scripts/evidence/${script}`,
    exitCode: run.status,
    elapsedMs,
    report: reportRel,
    reportSha256: fs.existsSync(path.join(ROOT, reportRel)) ? shaFile(reportRel) : null,
    reportPass,
    pass: run.status === 0 && reportPass,
    stderrTail: run.status === 0 ? null : String(run.stderr || '').slice(-1200),
  };
  results.push(entry);
  console.log(JSON.stringify({ script, exitCode: run.status, pass: entry.pass, elapsedMs }));
}
const report = {
  schemaVersion: 'u2-differential-verification-v1',
  generatedAt: new Date().toISOString(),
  results,
  total: results.length,
  passed: results.filter((r) => r.pass).length,
  pass: results.length > 0 && results.every((r) => r.pass),
};
fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({ pass: report.pass, total: report.total, passed: report.passed, report: path.relative(ROOT, OUT) }));
process.exit(report.pass ? 0 : 1);
