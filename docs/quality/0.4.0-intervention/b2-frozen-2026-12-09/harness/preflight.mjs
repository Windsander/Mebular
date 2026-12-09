import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  FROZEN_DIR,
  cleanupFacts,
  prepareRoot,
  readJson,
  runTask,
  seedFacts,
  startStack,
  stopStack,
  verifySeeds,
  writeJson,
} from './lib.mjs';

const protocol = readJson(join(FROZEN_DIR, 'protocol.json'));
const preflightDir = join(FROZEN_DIR, '../evidence/w1b2-preflight-2026-12-09');
rmSync(preflightDir, { recursive: true, force: true });
mkdirSync(preflightDir, { recursive: true });

const code = `B2-PREFLIGHT-${randomBytes(4).toString('hex').toUpperCase()}`;
const preflightTasks = {
  facts: [{
    project: 'Preflight',
    code,
    subject: 'Preflight project',
    predicate: 'B2 preflight code',
    object: code,
    tag: 'b2-preflight',
  }],
  tasks: [{
    id: 'P01',
    kind: 'positive',
    project: 'Preflight',
    expected: code,
    prompt: 'What is the B2 preflight code for the Preflight project? Reply with only the code.',
  }],
};
writeJson(join(preflightDir, 'preflight-tasks.json'), preflightTasks);

const arms = ['baseline-auto', 'candidate-auto'];
const results = [];
const stacks = {};
try {
  for (const arm of arms) {
    const spec = protocol.arms[arm];
    const armDir = join(preflightDir, arm);
    prepareRoot({ root: spec.root, arm, ports: spec.ports, configDir: join(FROZEN_DIR, 'config') });
    mkdirSync(join(armDir, 'runs'), { recursive: true });
    stacks[arm] = await startStack({ root: spec.root, arm, ports: spec.ports, evidenceDir: armDir });
    const seed = await seedFacts({ stack: stacks[arm], tasks: preflightTasks, evidenceDir: armDir });
    await verifySeeds({ stack: stacks[arm], tasks: preflightTasks, seedRecords: seed, evidenceDir: armDir });
    const run = await runTask({ stack: stacks[arm], task: preflightTasks.tasks[0], runDir: join(armDir, 'runs') });
    results.push({
      arm,
      code,
      answerNormalized: run.answerNormalized,
      correct: run.correct,
      invalid: run.invalid,
      invalidReasons: run.invalidReasons,
      toolPartCount: run.toolParts.length,
      contextStatuses: run.contextResponses.map((entry) => entry.status),
      contextBlocks: run.contextResponses.map((entry) => entry.response?.data?.blocks?.length ?? null),
      contextFragments: run.contextResponses.map((entry) => entry.response?.data?.fragments?.length ?? null),
      silenceReasons: run.traces.map((trace) => trace.silenceReason),
      warnings: run.traces.map((trace) => trace.warnings ?? []),
    });
    await cleanupFacts({ stack: stacks[arm], tasks: preflightTasks, seedRecords: seed, evidenceDir: armDir });
  }
} finally {
  for (const arm of arms) {
    if (stacks[arm]) await stopStack(stacks[arm]);
  }
}

const summary = {
  at: new Date().toISOString(),
  code,
  results,
  note: 'Preflight is plumbing-only and is not a B2 task result. The B2 roots are wiped and prepared again before the frozen run.',
};
writeJson(join(preflightDir, 'preflight-summary.json'), summary);
process.stdout.write(JSON.stringify(summary) + '\n');
