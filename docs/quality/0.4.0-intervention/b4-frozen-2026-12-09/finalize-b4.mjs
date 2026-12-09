#!/usr/bin/env node
// W1-B4 evidence packaging. Does not compute or modify official scores.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = process.argv[2] ?? join(
  new URL('.', import.meta.url).pathname,
  '../evidence/w1b4-memoryarena-2026-12-09',
);
const ARMS = ['baseline-auto', 'candidate-auto'];

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}
function walk(dir, files = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, files);
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

for (const arm of ARMS) {
  const dir = join(ROOT, arm);
  for (const required of ['all_results_path', 'run-manifest.json', 'subset-manifest.json', 'subset-eval.json']) {
    if (required === 'all_results_path') {
      if (!existsSync(join(dir, 'results/mebular/all_results.json'))) {
        throw new Error(`${arm}: missing results/mebular/all_results.json`);
      }
    } else if (!existsSync(join(dir, required))) {
      throw new Error(`${arm}: missing ${required}`);
    }
  }
  const run = readJson(join(dir, 'run-manifest.json'));
  if (run.completion?.resultSetComplete !== true) {
    throw new Error(`${arm}: resultSetComplete is not true`);
  }
}

execFileSync(process.execPath, [join(new URL('.', import.meta.url).pathname, 'analyze-b4.mjs'), ROOT], {
  stdio: 'inherit',
});
const analysis = readJson(join(ROOT, 'analysis.json'));

const freeze = readJson(join(ROOT, 'FREEZE-MANIFEST.json'));
const armProvenance = {};
for (const arm of ARMS) {
  const dir = join(ROOT, arm);
  const run = readJson(join(dir, 'run-manifest.json'));
  const subset = readJson(join(dir, 'subset-manifest.json'));
  armProvenance[arm] = {
    runId: run.runId ?? null,
    status: run.status ?? null,
    completion: run.completion ?? null,
    durationSeconds: run.timing?.durationSeconds ?? null,
    release: run.release ?? null,
    models: run.models ?? null,
    memoryFlow: run.memoryFlow ?? null,
    results: run.results ?? null,
    subset: {
      resultSetComplete: subset.resultSetComplete ?? null,
      completedPapers: subset.completedPapers ?? null,
      memorizedSubtasks: subset.memorizedSubtasks ?? null,
      durationSeconds: subset.durationSeconds ?? null,
    },
    allResultsSha256: sha256File(join(dir, 'results/mebular/all_results.json')),
    runManifestSha256: sha256File(join(dir, 'run-manifest.json')),
    subsetManifestSha256: sha256File(join(dir, 'subset-manifest.json')),
    evidenceHygiene: 'passed (harness)',
  };
}

const provenance = {
  schema: 1,
  at: new Date().toISOString(),
  scope: 'internal',
  official: false,
  frozenProtocolSha256: freeze.frozenFiles['protocol.json'],
  freezeManifestSha256: sha256File(join(ROOT, 'FREEZE-MANIFEST.json')),
  product: freeze.product,
  harness: freeze.harness,
  taskSet: freeze.taskSet,
  judge: freeze.judge,
  agent: freeze.agent,
  runtime: freeze.runtime,
  arms: armProvenance,
  analysis: {
    tasks: analysis.taskSet.tasks,
    papers: analysis.taskSet.papers,
    baselinePass: analysis.arms.baseline.pass,
    candidatePass: analysis.arms.candidate.pass,
    passrateDelta: analysis.paired.passrateDelta,
    mcnemarExactTwoSidedP: analysis.paired.mcnemarExactTwoSidedP,
    signal: analysis.paired.signal,
    direction: analysis.paired.direction,
    gateWarningWraps: {
      baseline: analysis.arms.baseline.gateWarningWraps,
      candidate: analysis.arms.candidate.gateWarningWraps,
    },
  },
  boundary: freeze.boundary,
};
writeFileSync(join(ROOT, 'provenance.json'), JSON.stringify(provenance, null, 2) + '\n');

const files = walk(ROOT).filter((path) => !path.endsWith('/SHA256SUMS')).sort();
const lines = files.map((path) => `${sha256File(path)}  ${relative(ROOT, path)}`);
writeFileSync(join(ROOT, 'SHA256SUMS'), lines.join('\n') + '\n');

console.log(JSON.stringify({
  result: analysis.paired.direction,
  baselinePass: analysis.arms.baseline.pass,
  candidatePass: analysis.arms.candidate.pass,
  delta: analysis.paired.passrateDelta,
  mcnemarP: analysis.paired.mcnemarExactTwoSidedP,
  signal: analysis.paired.signal,
  files: files.length,
}, null, 2));
