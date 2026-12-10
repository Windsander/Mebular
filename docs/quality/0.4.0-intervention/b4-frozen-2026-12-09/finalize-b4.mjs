#!/usr/bin/env node
// W1-B4 evidence packaging. Does not compute or modify official scores.
// The current MemoryArena subset harness writes subset-eval.json and
// subset-manifest.json (not run-manifest.json); this packager reads those.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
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
  for (const required of ['results/mebular/all_results.json', 'subset-manifest.json', 'subset-eval.json']) {
    if (!existsSync(join(dir, required))) {
      throw new Error(`${arm}: missing ${required}`);
    }
  }
  const run = readJson(join(dir, 'subset-eval.json'));
  const subset = readJson(join(dir, 'subset-manifest.json'));
  if (run.status !== 'completed') throw new Error(`${arm}: subset-eval status is ${run.status}`);
  if (subset.resultSetComplete !== true) throw new Error(`${arm}: resultSetComplete is not true`);
  if (run.checks?.some((check) => check.ok !== true)) {
    throw new Error(`${arm}: a harness check failed`);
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
  const run = readJson(join(dir, 'subset-eval.json'));
  const subset = readJson(join(dir, 'subset-manifest.json'));
  const official = readJson(join(dir, 'results/mebular/all_results.json'));
  armProvenance[arm] = {
    status: run.status,
    driverStatus: run.driver?.status ?? null,
    runId: run.runtimeBridge?.runId ?? null,
    release: run.runtimeBridge?.release ?? null,
    candidateMode: run.runtimeBridge?.candidateMode ?? null,
    officialPassrate: official.overall_average_passrate ?? null,
    perTaskPassrate: analysis.arms[arm === 'baseline-auto' ? 'baseline' : 'candidate'].perTaskPassrate,
    avgProgressScore: official.avg_progress_score ?? null,
    averageMemoryLength: official.average_memory_length ?? null,
    memoryLength: official.memory_length ?? null,
    memoryFlow: run.memoryFlow ?? null,
    gateWarningWraps: analysis.arms[arm === 'baseline-auto' ? 'baseline' : 'candidate'].gateWarningWraps,
    isolation: run.isolation ?? null,
    checksOk: run.checks?.every((check) => check.ok === true) ?? false,
    completion: {
      resultSetComplete: subset.resultSetComplete ?? null,
      completedPapers: subset.completedPapers ?? null,
      memorizedSubtasks: subset.memorizedSubtasks ?? null,
      durationSeconds: subset.durationSeconds ?? null,
    },
    allResultsSha256: sha256File(join(dir, 'results/mebular/all_results.json')),
    subsetManifestSha256: sha256File(join(dir, 'subset-manifest.json')),
    subsetEvalSha256: sha256File(join(dir, 'subset-eval.json')),
    evidenceHygiene: 'passed (harness)',
  };
}

const officialBaseline = armProvenance['baseline-auto'].officialPassrate;
const officialCandidate = armProvenance['candidate-auto'].officialPassrate;
const officialDelta = officialBaseline !== null && officialCandidate !== null
  ? Number((officialCandidate - officialBaseline).toFixed(6))
  : null;

const provenance = {
  schema: 1,
  at: new Date().toISOString(),
  scope: 'internal',
  official: false,
  frozenProtocolSha256: freeze.frozenFiles['protocol.json'],
  attempt2AddendumSha256: freeze.frozenFiles['ATTEMPT-2-ADDENDUM.md'],
  freezeManifestSha256: sha256File(join(ROOT, 'FREEZE-MANIFEST.json')),
  product: freeze.product,
  harness: freeze.harness,
  taskSet: freeze.taskSet,
  review: freeze.review ?? null,
  archiveNote: freeze.archiveNote ?? null,
  underpowered: freeze.underpowered ?? null,
  judge: freeze.judge,
  agent: freeze.agent,
  runtime: freeze.runtime,
  arms: armProvenance,
  analysis: {
    tasks: analysis.taskSet.tasks,
    papers: analysis.taskSet.papers,
    officialPassrateDefinition: analysis.officialPassrateDefinition ?? null,
    officialPaperCorrect: analysis.officialPaperCorrect ?? null,
    officialPassrate: { baseline: officialBaseline, candidate: officialCandidate, delta: officialDelta },
    perTaskPassrate: {
      baseline: analysis.arms.baseline.perTaskPassrate,
      candidate: analysis.arms.candidate.perTaskPassrate,
      delta: analysis.paired.passrateDelta,
    },
    pass: { baseline: analysis.arms.baseline.pass, candidate: analysis.arms.candidate.pass },
    discordant: {
      candidateOnlyPass: analysis.paired.candidateOnlyPass,
      baselineOnlyPass: analysis.paired.baselineOnlyPass,
      bothPass: analysis.paired.bothPass,
      bothFail: analysis.paired.bothFail,
    },
    mcnemarExactTwoSidedP: analysis.paired.mcnemarExactTwoSidedP,
    signal: analysis.paired.signal,
    direction: analysis.paired.direction,
    gateWarningWraps: {
      baseline: analysis.arms.baseline.gateWarningWraps,
      candidate: analysis.arms.candidate.gateWarningWraps,
    },
    gateActivity: analysis.gateActivity ?? null,
    rule: analysis.paired.rule,
  },
  historicalAttempt1: {
    path: 'attempt-1/',
    candidateStatus: 'failed / infrastructure abort',
    candidatePartialUsedForScore: false,
    productionStoreAttribution: 'live OpenChamber plugin checkpoint in task:ses_def6755c2ffePLCmuZKJ9660RV, writerId opencode; not a candidate-runtime write',
  },
  boundary: freeze.boundary,
};
writeFileSync(join(ROOT, 'provenance.json'), JSON.stringify(provenance, null, 2) + '\n');

// P1: the manifest must match a clean git archive. Hash tracked files only;
// ignored local logs are intentionally excluded (see ARCHIVE-NOTE.md).
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
  .split('\0')
  .filter(Boolean)
  .filter((path) => path !== 'SHA256SUMS')
  .sort();
const files = tracked.map((path) => join(ROOT, path));
const lines = files.map((path) => `${sha256File(path)}  ${relative(ROOT, path)}`);
writeFileSync(join(ROOT, 'SHA256SUMS'), lines.join('\n') + '\n');

console.log(JSON.stringify({
  officialPassrate: provenance.analysis.officialPassrate,
  perTaskPassrate: provenance.analysis.perTaskPassrate,
  pass: provenance.analysis.pass,
  mcnemarP: provenance.analysis.mcnemarExactTwoSidedP,
  signal: provenance.analysis.signal,
  direction: provenance.analysis.direction,
  gateWarningWraps: provenance.analysis.gateWarningWraps,
  files: files.length,
}, null, 2));
