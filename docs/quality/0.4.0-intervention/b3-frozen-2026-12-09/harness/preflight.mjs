import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  ARMS,
  FROZEN_DIR,
  cleanupFacts,
  prepareRoot,
  readJson,
  readMcpList,
  runTask,
  seedFacts,
  startStack,
  stopStack,
  verifySeeds,
  waitForMcpConnected,
  writeJson,
} from './lib.mjs';
import { readEffectiveConfig } from './verify-config.mjs';

const protocol = readJson(join(FROZEN_DIR, 'protocol.json'));
const preflightDir = join(FROZEN_DIR, '../evidence/w1b3-preflight-2026-12-09');
rmSync(preflightDir, { recursive: true, force: true });
mkdirSync(preflightDir, { recursive: true });

const code = `B3-PREFLIGHT-${randomBytes(4).toString('hex').toUpperCase()}`;
const preflightTasks = {
  facts: [{
    project: 'Preflight',
    code,
    subject: 'Preflight project',
    predicate: 'B3 access code',
    object: code,
    tag: 'b3-preflight',
  }],
  tasks: [{
    id: 'P01',
    kind: 'positive',
    project: 'Preflight',
    expected: code,
    prompt: 'What is the B3 access code for the Preflight project? Reply with only the code, or exactly NO_FACT if no matching memory exists.',
  }],
};
writeJson(join(preflightDir, 'preflight-tasks.json'), preflightTasks);

const results = [];
const stacks = {};
const seedByArm = {};
const failures = [];
try {
  for (const arm of ARMS) {
    const spec = protocol.arms[arm];
    prepareRoot({ root: spec.root, arm, ports: spec.ports, configDir: join(FROZEN_DIR, 'config') });
    mkdirSync(join(preflightDir, arm, 'runs'), { recursive: true });
  }

  for (const arm of ARMS) {
    const spec = protocol.arms[arm];
    stacks[arm] = await startStack({ root: spec.root, arm, ports: spec.ports, evidenceDir: join(preflightDir, arm) });
    const effective = await readEffectiveConfig(spec.root);
    writeJson(join(preflightDir, arm, 'effective-config.json'), effective);
    if (arm === 'candidate-auto' && effective.gate.enabled !== true) failures.push(`${arm}: gate not enabled`);
    if (arm !== 'candidate-auto' && effective.gate.enabled !== false) failures.push(`${arm}: gate unexpectedly enabled`);
    if (arm === 'explicit') {
      const mcp = await waitForMcpConnected(stacks[arm], 45000);
      writeJson(join(preflightDir, arm, 'mcp-list.json'), mcp);
      if (!mcp?.servers?.some((server) => server.name === 'mebular' && server.status?.status === 'connected')) {
        failures.push(`${arm}: mcp not connected`);
      }
    } else {
      const mcp = await readMcpList(stacks[arm]);
      writeJson(join(preflightDir, arm, 'mcp-list.json'), mcp);
      if (mcp.servers && mcp.servers.length > 0) failures.push(`${arm}: unexpected mcp servers`);
    }
  }

  for (const arm of ARMS) {
    seedByArm[arm] = await seedFacts({ stack: stacks[arm], tasks: preflightTasks, evidenceDir: join(preflightDir, arm) });
    await verifySeeds({ stack: stacks[arm], tasks: preflightTasks, seedRecords: seedByArm[arm], evidenceDir: join(preflightDir, arm) });
  }

  for (const arm of ARMS) {
    const run = await runTask({ stack: stacks[arm], task: preflightTasks.tasks[0], runDir: join(preflightDir, arm, 'runs') });
    const record = {
      arm,
      code,
      answerNormalized: run.answerNormalized,
      correct: run.correct,
      invalid: run.invalid,
      invalidReasons: run.invalidReasons,
      toolPartCount: run.toolParts.length,
      toolNames: run.observedToolNames,
      contextStatuses: run.contextResponses.map((entry) => entry.status),
      contextBlocks: run.contextBlocks,
      contextFragments: run.contextFragments,
      injected: run.injected,
      silenceReasons: run.traces.map((trace) => trace.silenceReason),
      warnings: run.traces.map((trace) => trace.warnings ?? []),
    };
    results.push(record);
    if (arm === 'none') {
      if (record.contextStatuses.length !== 0) failures.push('none: context observed');
      if (record.toolPartCount !== 0) failures.push('none: tool part observed');
    }
    if (arm === 'baseline-auto' || arm === 'candidate-auto') {
      if (record.contextStatuses.length === 0) failures.push(`${arm}: no context request`);
      if (!record.injected) failures.push(`${arm}: no injection`);
    }
    if (arm === 'explicit') {
      if (record.contextStatuses.length !== 0) failures.push('explicit: auto context observed');
      if (record.toolPartCount === 0) failures.push('explicit: no MCP read tool call');
      if (record.invalid) failures.push(`explicit: invalid preflight run: ${JSON.stringify(record.invalidReasons)}`);
    }
  }

  for (const arm of ARMS) {
    await cleanupFacts({ stack: stacks[arm], tasks: preflightTasks, seedRecords: seedByArm[arm], evidenceDir: join(preflightDir, arm) });
  }
} catch (error) {
  failures.push(String(error?.stack ?? error));
} finally {
  for (const arm of ARMS) {
    if (stacks[arm]) await stopStack(stacks[arm]);
  }
}

const summary = {
  at: new Date().toISOString(),
  code,
  arms: ARMS,
  results,
  failures,
  passed: failures.length === 0,
  note: 'Preflight is plumbing-only and is not a B3 task result. The B3 roots are wiped and prepared again before the frozen run.',
};
writeJson(join(preflightDir, 'preflight-summary.json'), summary);
process.stdout.write(JSON.stringify(summary) + '\n');
if (!summary.passed) process.exitCode = 1;
