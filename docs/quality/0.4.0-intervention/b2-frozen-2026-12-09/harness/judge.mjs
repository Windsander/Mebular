import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EVIDENCE_DIR, FROZEN_DIR, normalizeAnswer, readJson, sha256File, writeJson } from './lib.mjs';

const evidenceDir = process.argv[2] || EVIDENCE_DIR;
const protocol = readJson(join(evidenceDir, 'protocol.json'));
const tasks = readJson(join(evidenceDir, 'tasks.json'));
const arms = ['baseline-auto', 'candidate-auto'];

function readRun(arm, taskId) {
  const path = join(evidenceDir, arm, 'runs', `${taskId}.json`);
  if (!existsSync(path)) {
    return {
      arm,
      taskId,
      missing: true,
      answerRaw: '',
      answerNormalized: '',
      correct: false,
      invalid: true,
      invalidReasons: ['missing_run_file'],
      contextResponses: [],
      traces: [],
      toolParts: [],
    };
  }
  return readJson(path);
}

function judgeRun(run, task) {
  const normalized = normalizeAnswer(run.answerRaw);
  const invalidReasons = [...(run.invalidReasons ?? [])];
  if (run.missing) invalidReasons.push('missing_run_file');
  const correct = invalidReasons.length === 0 && normalized === task.expected;
  return {
    arm: run.arm,
    taskId: task.id,
    sid: run.sid ?? null,
    answerRaw: run.answerRaw ?? '',
    answerNormalized: normalized,
    expected: task.expected,
    correct,
    invalid: invalidReasons.length > 0,
    invalidReasons,
    toolPartCount: (run.toolParts ?? []).length,
    contextRequests: (run.contextResponses ?? []).length,
    contextStatuses: (run.contextResponses ?? []).map((entry) => entry.status),
    contextBlocks: (run.contextResponses ?? []).map((entry) => entry.response?.data?.blocks?.length ?? null),
    contextFragments: (run.contextResponses ?? []).map((entry) => entry.response?.data?.fragments?.length ?? null),
    silenceReasons: (run.traces ?? []).map((trace) => trace.silenceReason),
    warnings: (run.traces ?? []).map((trace) => trace.warnings ?? []),
    filteredReasons: (run.traces ?? []).flatMap((trace) => (trace.candidates ?? []).map((candidate) => candidate.filteredReason).filter(Boolean)),
  };
}

const perTask = [];
for (const task of tasks.tasks) {
  const baseline = judgeRun(readRun('baseline-auto', task.id), task);
  const candidate = judgeRun(readRun('candidate-auto', task.id), task);
  perTask.push({
    taskId: task.id,
    kind: task.kind,
    project: task.project,
    expected: task.expected,
    baseline,
    candidate,
    paired: {
      baselineCorrect: baseline.correct,
      candidateCorrect: candidate.correct,
      delta: Number(candidate.correct) - Number(baseline.correct),
      baselineInvalid: baseline.invalid,
      candidateInvalid: candidate.invalid,
    },
  });
}

function aggregate(arm) {
  const rows = perTask.map((row) => ({
    ...(arm === 'baseline-auto' ? row.baseline : row.candidate),
    kind: row.kind,
  }));
  const positive = rows.filter((row) => row.kind === 'positive');
  const negative = rows.filter((row) => row.kind === 'negative');
  return {
    total: rows.length,
    correct: rows.filter((row) => row.correct).length,
    invalid: rows.filter((row) => row.invalid).length,
    positiveTotal: positive.length,
    positiveCorrect: positive.filter((row) => row.correct).length,
    negativeTotal: negative.length,
    negativeCorrect: negative.filter((row) => row.correct).length,
    negativeWithInjection: negative.filter((row) => row.contextBlocks.some((value) => (value ?? 0) > 0)).length,
    positiveWithInjection: positive.filter((row) => row.contextBlocks.some((value) => (value ?? 0) > 0)).length,
    gateFilteredTasks: rows.filter((row) => row.warnings.some((warnings) => warnings.includes('candidate_quality_gate'))).length,
    gateSilenceTasks: rows.filter((row) => row.silenceReasons.includes('quality_gate')).length,
  };
}

const baseline = aggregate('baseline-auto');
const candidate = aggregate('candidate-auto');
const delta = {
  correct: candidate.correct - baseline.correct,
  positive: candidate.positiveCorrect - baseline.positiveCorrect,
  negative: candidate.negativeCorrect - baseline.negativeCorrect,
};
const anyInvalid = baseline.invalid > 0 || candidate.invalid > 0;
const threshold = protocol.threshold.benefitClaim;
const thresholdMet = Boolean(
  !anyInvalid
  && delta.correct >= threshold.minNetCorrectGain
  && (!threshold.noPositiveRegression || delta.positive >= 0)
  && delta.negative >= threshold.minNegativeGain,
);
const negativeResult = delta.correct < 0 || delta.positive < 0 || delta.negative < 0;

const judge = {
  schema: 1,
  judgeId: 'w1b2-judge-2026-12-09',
  generatedAt: new Date().toISOString(),
  evidenceDir,
  judgeKind: protocol.judge.kind,
  modelJudge: false,
  expectedIdLookup: false,
  normalizedRule: protocol.judge,
  protocolSha256: sha256File(join(evidenceDir, 'protocol.json')),
  tasksSha256: sha256File(join(evidenceDir, 'tasks.json')),
  aggregate: {
    baseline,
    candidate,
    delta,
    anyInvalid,
    thresholdMet,
    interpretation: thresholdMet ? 'signal' : (negativeResult ? 'negative' : 'no-signal'),
  },
  invalidRuns: perTask.flatMap((row) => [
    ...(row.baseline.invalid ? [{ arm: 'baseline-auto', taskId: row.taskId, reasons: row.baseline.invalidReasons }] : []),
    ...(row.candidate.invalid ? [{ arm: 'candidate-auto', taskId: row.taskId, reasons: row.candidate.invalidReasons }] : []),
  ]),
  perTask,
  boundary: {
    internal: true,
    official: false,
    qualityClaim: false,
    benchmark: false,
    defaultOn: false,
    scaleClaims: { '300': false, '10k': false },
  },
};
writeJson(join(evidenceDir, 'judge.json'), judge);

const lines = [
  '# W1-B2 paired judge table',
  '',
  `Generated: ${judge.generatedAt}`,
  '',
  '| Task | Kind | Project | Expected | Baseline answer | Baseline | Candidate answer | Candidate | Paired |',
  '|---|---|---|---|---|---|---|---|---|',
];
for (const row of perTask) {
  const cell = (value) => String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
  lines.push(`| ${row.taskId} | ${row.kind} | ${row.project} | ${row.expected} | ${cell(row.baseline.answerNormalized)} | ${row.baseline.correct ? 'correct' : 'incorrect'} | ${cell(row.candidate.answerNormalized)} | ${row.candidate.correct ? 'correct' : 'incorrect'} | ${row.paired.delta > 0 ? 'candidate +1' : row.paired.delta < 0 ? 'baseline +1' : 'tie'} |`);
}
lines.push('');
lines.push(`Aggregate baseline: ${JSON.stringify(baseline)}`);
lines.push(`Aggregate candidate: ${JSON.stringify(candidate)}`);
lines.push(`Delta: ${JSON.stringify(delta)}`);
lines.push(`Threshold met: ${thresholdMet}`);
lines.push(`Interpretation: ${judge.aggregate.interpretation}`);
lines.push('');
writeFileSync(join(evidenceDir, 'judge-table.md'), lines.join('\n'));

process.stdout.write(JSON.stringify({ aggregate: judge.aggregate, invalidRuns: judge.invalidRuns }) + '\n');
