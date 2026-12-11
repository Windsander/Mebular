import { existsSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ARMS, EVIDENCE_DIR, FROZEN_DIR, normalizeAnswer, readJson, sha256File, writeJson } from './lib.mjs';

const evidenceDir = process.argv[2] || EVIDENCE_DIR;
const protocol = readJson(join(evidenceDir, 'protocol.json'));
const tasks = readJson(join(evidenceDir, 'tasks.json'));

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
      contextBlocks: [],
      contextFragments: [],
      traces: [],
      toolParts: [],
      observedToolNames: [],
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
    toolNames: run.observedToolNames ?? (run.toolParts ?? []).map((part) => part.name),
    contextRequests: (run.contextResponses ?? []).length,
    contextStatuses: (run.contextResponses ?? []).map((entry) => entry.status),
    contextBlocks: run.contextBlocks ?? (run.contextResponses ?? []).map((entry) => entry.response?.data?.blocks?.length ?? null),
    contextFragments: run.contextFragments ?? (run.contextResponses ?? []).map((entry) => entry.response?.data?.fragments?.length ?? null),
    injected: run.injected ?? false,
    silenceReasons: (run.traces ?? []).map((trace) => trace.silenceReason),
    warnings: (run.traces ?? []).map((trace) => trace.warnings ?? []),
    filteredReasons: (run.traces ?? []).flatMap((trace) => (trace.candidates ?? []).map((candidate) => candidate.filteredReason).filter(Boolean)),
  };
}

const perTask = [];
for (const task of tasks.tasks) {
  const row = {
    taskId: task.id,
    kind: task.kind,
    project: task.project,
    expected: task.expected,
    arms: {},
  };
  for (const arm of ARMS) row.arms[arm] = judgeRun(readRun(arm, task.id), task);
  perTask.push(row);
}

function aggregate(arm) {
  const rows = perTask.map((row) => ({ ...row.arms[arm], kind: row.kind }));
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
    injectionTasks: rows.filter((row) => row.injected).length,
    contextRequestCount: rows.reduce((sum, row) => sum + row.contextRequests, 0),
    toolPartCount: rows.reduce((sum, row) => sum + row.toolPartCount, 0),
    observedToolNames: [...new Set(rows.flatMap((row) => row.toolNames ?? []))].sort(),
    gateFilteredTasks: rows.filter((row) => row.warnings.some((warnings) => warnings.includes('candidate_quality_gate'))).length,
    gateSilenceTasks: rows.filter((row) => row.silenceReasons.includes('quality_gate')).length,
  };
}

const aggregateByArm = Object.fromEntries(ARMS.map((arm) => [arm, aggregate(arm)]));
const invalidRuns = perTask.flatMap((row) => ARMS
  .filter((arm) => row.arms[arm].invalid)
  .map((arm) => ({ arm, taskId: row.taskId, reasons: row.arms[arm].invalidReasons })));

const judge = {
  schema: 1,
  judgeId: 'w1b3-judge-2026-12-09',
  generatedAt: new Date().toISOString(),
  evidenceDir,
  judgeKind: protocol.judge.kind,
  modelJudge: false,
  expectedIdLookup: false,
  normalizedRule: protocol.judge,
  protocolSha256: sha256File(join(evidenceDir, 'protocol.json')),
  tasksSha256: sha256File(join(evidenceDir, 'tasks.json')),
  aggregate: aggregateByArm,
  qualityThreshold: null,
  qualityClaim: false,
  interpretation: 'structural-four-arm-validation',
  anyInvalid: invalidRuns.length > 0,
  invalidRuns,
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
  '# W1-B3 four-arm judge table',
  '',
  `Generated: ${judge.generatedAt}`,
  '',
  '| Task | Kind | Project | Expected | none | baseline-auto | candidate-auto | explicit |',
  '|---|---|---|---|---|---|---|---|',
];
for (const row of perTask) {
  const cell = (value) => String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
  lines.push(`| ${row.taskId} | ${row.kind} | ${row.project} | ${row.expected} | ${cell(row.arms.none.answerNormalized)} (${row.arms.none.correct ? 'correct' : 'incorrect'}) | ${cell(row.arms['baseline-auto'].answerNormalized)} (${row.arms['baseline-auto'].correct ? 'correct' : 'incorrect'}) | ${cell(row.arms['candidate-auto'].answerNormalized)} (${row.arms['candidate-auto'].correct ? 'correct' : 'incorrect'}) | ${cell(row.arms.explicit.answerNormalized)} (${row.arms.explicit.correct ? 'correct' : 'incorrect'}) |`);
}
lines.push('');
for (const arm of ARMS) lines.push(`Aggregate ${arm}: ${JSON.stringify(aggregateByArm[arm])}`);
lines.push('');
lines.push('Quality threshold: none (structural validation only).');
lines.push('');
writeFileSync(join(evidenceDir, 'judge-table.md'), lines.join('\n'));

process.stdout.write(JSON.stringify({ aggregate: aggregateByArm, invalidRuns }) + '\n');
