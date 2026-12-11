#!/usr/bin/env node
// W1-B4 frozen analysis: official MemoryArena result files only.
// No task reruns, no score edits, no post-hoc thresholds.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.argv[2] ?? join(
  new URL('.', import.meta.url).pathname,
  '../evidence/w1b4-memoryarena-2026-12-09',
);
const ARMS = ['baseline-auto', 'candidate-auto'];
const OUT = join(ROOT, 'analysis.json');
const MD = join(ROOT, 'analysis.md');

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}
function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}
function mean(values) {
  if (values.length === 0) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}
function round(value, digits = 6) {
  return value === null || value === undefined ? null : Number(value.toFixed(digits));
}
function logGamma(z) {
  const c = [
    76.18009172947146, -86.50532032941677, 24.01409824083091,
    -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5,
  ];
  let x = z;
  let y = z;
  let tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (let j = 0; j < 6; j += 1) {
    y += 1;
    ser += c[j] / y;
  }
  return -tmp + Math.log(2.5066282746310005 * ser / x);
}
function logChoose(n, k) {
  return logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1);
}
function mcnemarExactTwoSided(b, c) {
  const n = b + c;
  if (n === 0) return 1;
  const tail = Math.min(b, c);
  let logSum = -Infinity;
  for (let k = 0; k <= tail; k += 1) {
    const term = logChoose(n, k) - n * Math.log(2);
    logSum = logSum === -Infinity ? term : Math.log(Math.exp(logSum) + Math.exp(term));
    // The terms are monotonically decreasing for k <= n/2; keep the sum stable.
    if (logSum > 700) logSum -= 700;
  }
  const p = Math.min(1, 2 * Math.exp(logSum));
  return Number(p.toFixed(10));
}

function loadArm(arm) {
  const dir = join(ROOT, arm);
  const resultsDir = join(dir, 'results', 'mebular');
  const allResultsPath = join(resultsDir, 'all_results.json');
  if (!existsSync(allResultsPath)) {
    throw new Error(`${arm}: missing official all_results.json`);
  }
  const allResults = readJson(allResultsPath);
  const tasks = new Map();
  for (const paper of readdirSync(resultsDir, { withFileTypes: true })) {
    if (!paper.isDirectory()) continue;
    const path = join(resultsDir, paper.name, 'result.jsonl');
    if (!existsSync(path)) continue;
    const lines = readJsonl(path);
    lines.forEach((line, index) => {
      const queryId = line.query_id ?? line.queryId ?? line.subtask ?? index;
      const key = `${paper.name}/${queryId}`;
      if (tasks.has(key)) {
        tasks.set(`${key}/${index}`, { paper: paper.name, queryId, index, line });
      } else {
        tasks.set(key, { paper: paper.name, queryId, index, line });
      }
    });
  }
  const runManifestPath = join(dir, 'run-manifest.json');
  const runManifest = existsSync(runManifestPath) ? readJson(runManifestPath) : null;
  const requestsPath = join(dir, 'runtime-adapter-artifacts', 'requests.jsonl');
  const requests = readJsonl(requestsPath);
  const wraps = requests.filter((entry) => entry.path === '/memory/wrap_user_prompt');
  const gateWarnings = wraps.filter((entry) =>
    (entry.response?.body?.context?.warnings ?? []).includes('candidate_quality_gate'));
  const contextBlocks = wraps.map((entry) => entry.response?.body?.context?.blocks ?? 0);
  const contextFragments = wraps.map((entry) => entry.response?.body?.context?.fragments ?? 0);
  const gateBlockCounts = gateWarnings.map((entry) => entry.response?.body?.context?.blocks ?? 0);
  const gateFragmentCounts = gateWarnings.map((entry) => entry.response?.body?.context?.fragments ?? 0);
  const gateSilentWraps = gateWarnings.filter((entry, index) => {
    const context = entry.response?.body?.context ?? {};
    return context.silence_reason === 'quality_gate'
      && (gateBlockCounts[index] ?? 0) === 0
      && (gateFragmentCounts[index] ?? 0) === 0;
  }).length;
  const gateWithBlocksWraps = gateBlockCounts.filter((count) => count > 0).length;
  return {
    arm,
    dir,
    allResults,
    tasks,
    runManifest,
    wraps: wraps.length,
    gateWarningWraps: gateWarnings.length,
    gateSilentWraps,
    gateWithBlocksWraps,
    gateBlockCounts,
    gateFragmentCounts,
    contextBlocks,
    contextFragments,
  };
}

const arms = {};
for (const arm of ARMS) arms[arm] = loadArm(arm);

const baseline = arms['baseline-auto'];
const candidate = arms['candidate-auto'];
const baselineKeys = [...baseline.tasks.keys()].sort();
const candidateKeys = [...candidate.tasks.keys()].sort();
if (JSON.stringify(baselineKeys) !== JSON.stringify(candidateKeys)) {
  throw new Error(`task key mismatch: baseline=${baselineKeys.length} candidate=${candidateKeys.length}`);
}

/**
 * Official overall_average_passrate is the mean over papers of is_paper_correct,
 * where is_paper_correct is the correctness of that paper's last subtask.
 * It is not a mean of per-task pass rates. Compute it from the result files and
 * cross-check the official summary value.
 */
function paperCorrect(arm) {
  const byPaper = new Map();
  for (const entry of arm.tasks.values()) {
    const previous = byPaper.get(entry.paper);
    if (!previous || entry.index > previous.index) byPaper.set(entry.paper, entry);
  }
  const correct = [...byPaper.values()].filter((entry) => entry.line.is_correct === true).length;
  return { correct, papers: byPaper.size };
}
const baselinePapers = paperCorrect(baseline);
const candidatePapers = paperCorrect(candidate);
const baselinePaperPassrate = baselinePapers.correct / baselinePapers.papers;
const candidatePaperPassrate = candidatePapers.correct / candidatePapers.papers;

let bothPass = 0;
let bothFail = 0;
let candidateOnlyPass = 0;
let baselineOnlyPass = 0;
const perTask = [];
for (const key of baselineKeys) {
  const b = baseline.tasks.get(key).line;
  const c = candidate.tasks.get(key).line;
  const bp = b.is_correct === true;
  const cp = c.is_correct === true;
  if (bp && cp) bothPass += 1;
  else if (!bp && !cp) bothFail += 1;
  else if (!bp && cp) candidateOnlyPass += 1;
  else baselineOnlyPass += 1;
  perTask.push({
    key,
    paper: baseline.tasks.get(key).paper,
    queryId: baseline.tasks.get(key).queryId,
    baselineCorrect: bp,
    candidateCorrect: cp,
    baselineProgress: b.judge_result?.progress_score ?? null,
    candidateProgress: c.judge_result?.progress_score ?? null,
  });
}

const baselinePass = bothPass + baselineOnlyPass;
const candidatePass = bothPass + candidateOnlyPass;
const n = baselineKeys.length;
const baselinePassrate = baselinePass / n;
const candidatePassrate = candidatePass / n;
const delta = candidatePassrate - baselinePassrate;
const mcnemarP = mcnemarExactTwoSided(candidateOnlyPass, baselineOnlyPass);
const signal = mcnemarP < 0.05 && delta !== 0;
const direction = delta > 0 ? 'positive' : delta < 0 ? 'negative' : 'none';

const result = {
  schema: 1,
  scope: 'internal',
  official: false,
  generatedAt: new Date().toISOString(),
  taskSet: {
    source: 'docs/quality/0.3.9-memoryarena/full-valid-manifest.json',
    tasks: n,
    papers: new Set(perTask.map((entry) => entry.paper)).size,
  },
  officialPassrateDefinition: 'mean over papers of is_paper_correct, where is_paper_correct is the correctness of that paper last subtask; not a mean of per-task pass rates',
  officialPaperCorrect: {
    baseline: { correct: baselinePapers.correct, papers: baselinePapers.papers, passrate: round(baselinePaperPassrate) },
    candidate: { correct: candidatePapers.correct, papers: candidatePapers.papers, passrate: round(candidatePaperPassrate) },
  },
  gateActivity: {
    baselineWarningWraps: baseline.gateWarningWraps,
    candidateWarningWraps: candidate.gateWarningWraps,
    candidateFullySilentWraps: candidate.gateSilentWraps,
    candidateWarningWithBlocks: candidate.gateWithBlocksWraps,
    candidateWarningBlockCounts: candidate.gateBlockCounts,
    candidateWarningFragmentCounts: candidate.gateFragmentCounts,
    note: 'candidate_quality_gate warning wraps are gate-active; only a wrap with 0 blocks/0 fragments and silence_reason=quality_gate is fully silent',
  },
  arms: {
    baseline: {
      arm: baseline.arm,
      officialSummary: baseline.allResults,
      officialPassrate: baseline.allResults.overall_average_passrate ?? null,
      perTaskPassrate: round(baselinePassrate),
      pass: baselinePass,
      fail: n - baselinePass,
      gateWarningWraps: baseline.gateWarningWraps,
      wraps: baseline.wraps,
      blocksTotal: baseline.contextBlocks.reduce((a, b) => a + b, 0),
      fragmentsTotal: baseline.contextFragments.reduce((a, b) => a + b, 0),
      runManifest: baseline.runManifest,
    },
    candidate: {
      arm: candidate.arm,
      officialSummary: candidate.allResults,
      officialPassrate: candidate.allResults.overall_average_passrate ?? null,
      perTaskPassrate: round(candidatePassrate),
      pass: candidatePass,
      fail: n - candidatePass,
      gateWarningWraps: candidate.gateWarningWraps,
      wraps: candidate.wraps,
      blocksTotal: candidate.contextBlocks.reduce((a, b) => a + b, 0),
      fragmentsTotal: candidate.contextFragments.reduce((a, b) => a + b, 0),
      runManifest: candidate.runManifest,
    },
  },
  paired: {
    bothPass,
    bothFail,
    candidateOnlyPass,
    baselineOnlyPass,
    officialPassrateDelta: round((candidate.allResults.overall_average_passrate ?? 0) - (baseline.allResults.overall_average_passrate ?? 0)),
    officialPassrateNote: 'official overall_average_passrate (is_paper_correct mean); descriptive only; the pre-registered paired statistic is the per-task delta',
    passrateDelta: round(delta),
    mcnemarExactTwoSidedP: mcnemarP,
    signal,
    direction: signal ? direction : 'no-signal',
    rule: 'signal iff exact McNemar two-sided p < 0.05 and passrate delta != 0',
  },
  secondary: {
    baselineAvgProgress: baseline.allResults.avg_progress_score ?? null,
    candidateAvgProgress: candidate.allResults.avg_progress_score ?? null,
    progressDelta: round((candidate.allResults.avg_progress_score ?? 0) - (baseline.allResults.avg_progress_score ?? 0)),
    baselineMemoryLength: baseline.allResults.memory_length ?? null,
    candidateMemoryLength: candidate.allResults.memory_length ?? null,
  },
  perTask,
  evidence: {
    baselineAllResults: 'baseline-auto/results/mebular/all_results.json',
    candidateAllResults: 'candidate-auto/results/mebular/all_results.json',
    baselineRunManifest: 'baseline-auto/run-manifest.json',
    candidateRunManifest: 'candidate-auto/run-manifest.json',
  },
};

writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n');

const md = [
  '# W1-B4 internal MemoryArena quality result',
  '',
  '**Scope:** internal, non-official. No official MemoryArena, leaderboard, 300/10k or default-on claim.',
  '',
  `**Task set:** existing pre-registered MemoryArena formal_reasoning_phys 71-task full-valid set (${n} tasks, ${result.taskSet.papers} papers).`,
  '',
  `**Official overall_average_passrate definition:** mean over ${baselinePapers.papers} papers of \`is_paper_correct\`, where \`is_paper_correct\` is that paper's last-subtask correctness (baseline ${baselinePapers.correct}/${baselinePapers.papers}; candidate ${candidatePapers.correct}/${candidatePapers.papers}). It is not a mean of per-task pass rates. The per-task pass counts (44/71 vs 42/71) are the paired statistic used by McNemar.`,
  '',
  '| Arm | Official overall_average_passrate | Per-task pass | Pass | Fail | Gate-warning wraps | Blocks | Fragments |',
  '|---|---:|---:|---:|---:|---:|---:|---:|',
  `| baseline-auto | ${baseline.allResults.overall_average_passrate ?? 'n/a'} | ${result.arms.baseline.perTaskPassrate} | ${baselinePass}/${n} | ${n - baselinePass}/${n} | ${baseline.gateWarningWraps}/${baseline.wraps} | ${result.arms.baseline.blocksTotal} | ${result.arms.baseline.fragmentsTotal} |`,
  `| candidate-auto | ${candidate.allResults.overall_average_passrate ?? 'n/a'} | ${result.arms.candidate.perTaskPassrate} | ${candidatePass}/${n} | ${n - candidatePass}/${n} | ${candidate.gateWarningWraps}/${candidate.wraps} | ${result.arms.candidate.blocksTotal} | ${result.arms.candidate.fragmentsTotal} |`,
  '',
  `**Gate activity:** ${candidate.gateWarningWraps}/71 candidate wraps carried the \`candidate_quality_gate\` warning; only ${candidate.gateSilentWraps} was fully \`quality_gate\`-silent (0 blocks / 0 fragments); the other ${candidate.gateWithBlocksWraps} still produced ${Math.min(...candidate.gateBlockCounts.filter((count) => count > 0))}–${Math.max(...candidate.gateBlockCounts)} blocks. Baseline 0/71. This is gate-active, not seven fully filtered wraps.`,
  '',
  `**Paired task-level delta (candidate − baseline):** ${result.paired.passrateDelta}`,
  '',
  `**Official overall_average_passrate delta (is_paper_correct means, descriptive):** ${result.paired.officialPassrateDelta}`,
  '',
  `**Discordant tasks:** candidate-only pass ${candidateOnlyPass}; baseline-only pass ${baselineOnlyPass}; both pass ${bothPass}; both fail ${bothFail}.`,
  '',
  `**Exact McNemar two-sided p:** ${mcnemarP}`,
  '',
  `**Signal:** ${result.paired.direction} (rule: p < 0.05 and delta != 0).`,
  '',
  '## Secondary (descriptive)',
  '',
  `- avg_progress_score (paper-macro task-pass: mean over papers of each paper's correct tasks / tasks in that paper): baseline ${result.secondary.baselineAvgProgress}; candidate ${result.secondary.candidateAvgProgress}; delta ${result.secondary.progressDelta}`,
  `- memory_length: baseline ${result.secondary.baselineMemoryLength}; candidate ${result.secondary.candidateMemoryLength}`,
  '',
  '## Limits',
  '',
  '- The 71-task set is the existing internal full-valid set; it was used for the 0.3.9 none/host/bm25 runs and is not a fresh unseen holdout.',
  '- Judge is deepseek-flash at temperature 1 via the official eval.py; the official leaderboard judge/credentials are unavailable. This is an internal judge, not an official score.',
  '- Agent and judge are the same model family. One run per arm; no repeats.',
  '- The local W1 0.3.9 build is used because the published 0.3.9 packages lack the candidate gate. No official/default-on claim.',
  '',
  '## Evidence',
  '',
  '- `baseline-auto/results/mebular/all_results.json`',
  '- `candidate-auto/results/mebular/all_results.json`',
  '- `baseline-auto/subset-eval.json`, `candidate-auto/subset-eval.json`',
  '- `baseline-auto/subset-manifest.json`, `candidate-auto/subset-manifest.json`',
  '- `FREEZE-MANIFEST.json`, `SHA256SUMS`',
  '',
];
writeFileSync(MD, md.join('\n'));
console.log(JSON.stringify({
  tasks: n,
  baselinePass,
  candidatePass,
  delta: result.paired.passrateDelta,
  mcnemarP,
  signal,
  direction: result.paired.direction,
}, null, 2));
