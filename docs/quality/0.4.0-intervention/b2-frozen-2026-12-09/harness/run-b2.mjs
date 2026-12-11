import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  EVIDENCE_DIR,
  FROZEN_DIR,
  buildSummary,
  cleanupFacts,
  copyEvidenceFile,
  prepareRoot,
  readJson,
  runTask,
  seedFacts,
  sha256File,
  startStack,
  stopStack,
  verifySeeds,
  writeJson,
} from './lib.mjs';
import { readEffectiveGate } from './verify-config.mjs';

const protocol = readJson(join(FROZEN_DIR, 'protocol.json'));
const tasks = readJson(join(FROZEN_DIR, 'tasks.json'));
const arms = ['baseline-auto', 'candidate-auto'];
const configDir = join(FROZEN_DIR, 'config');

rmSync(EVIDENCE_DIR, { recursive: true, force: true });
mkdirSync(EVIDENCE_DIR, { recursive: true });
copyFileSync(join(FROZEN_DIR, 'protocol.json'), join(EVIDENCE_DIR, 'protocol.json'));
copyFileSync(join(FROZEN_DIR, 'tasks.json'), join(EVIDENCE_DIR, 'tasks.json'));
copyFileSync(join(FROZEN_DIR, 'README.md'), join(EVIDENCE_DIR, 'README.md'));

const frozen = {
  frozenAt: new Date().toISOString(),
  gitHead: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: FROZEN_DIR, encoding: 'utf8' }).trim(),
  gitStatusShort: execFileSync('git', ['status', '--short'], { cwd: FROZEN_DIR, encoding: 'utf8' }).trim(),
  protocolSha256: sha256File(join(FROZEN_DIR, 'protocol.json')),
  tasksSha256: sha256File(join(FROZEN_DIR, 'tasks.json')),
  harnessHashes: Object.fromEntries([
    'harness/lib.mjs',
    'harness/run-b2.mjs',
    'harness/judge.mjs',
    'harness/verify-config.mjs',
    'harness/proxy.mjs',
    'harness/w1-core-loader.mjs',
    'config/opencode-baseline.json',
    'config/opencode-candidate.json',
    'config/mebular-baseline.json',
    'config/mebular-candidate.json',
    'config/sidecar-baseline.json',
    'config/sidecar-candidate.json',
    'launch/launch-mebular.sh',
    'launch/launch-opencode.sh',
  ].map((relative) => [relative, sha256File(join(FROZEN_DIR, relative))])),
};
writeJson(join(EVIDENCE_DIR, 'frozen-manifest.json'), frozen);

const stacks = {};
const seedByArm = {};
const cleanupByArm = {};
const runs = [];
let failure = null;

try {
  for (const arm of arms) {
    const armSpec = protocol.arms[arm];
    prepareRoot({ root: armSpec.root, arm, ports: armSpec.ports, configDir });
    mkdirSync(join(EVIDENCE_DIR, arm, 'runs'), { recursive: true });
  }

  for (const arm of arms) {
    const armSpec = protocol.arms[arm];
    process.stdout.write(`[b2] starting ${arm}\n`);
    stacks[arm] = await startStack({
      root: armSpec.root,
      arm,
      ports: armSpec.ports,
      evidenceDir: join(EVIDENCE_DIR, arm),
    });
    const effective = await readEffectiveGate(armSpec.root);
    writeJson(join(EVIDENCE_DIR, arm, 'effective-gate.json'), effective);
    const expectedGate = armSpec.candidateQualityGate;
    if (JSON.stringify(effective.gate) !== JSON.stringify(expectedGate)) {
      throw new Error(`${arm} effective gate mismatch: ${JSON.stringify(effective.gate)} != ${JSON.stringify(expectedGate)}`);
    }
  }

  for (const arm of arms) {
    process.stdout.write(`[b2] seeding ${arm}\n`);
    seedByArm[arm] = await seedFacts({ stack: stacks[arm], tasks, evidenceDir: join(EVIDENCE_DIR, arm) });
    await verifySeeds({ stack: stacks[arm], tasks, seedRecords: seedByArm[arm], evidenceDir: join(EVIDENCE_DIR, arm) });
  }

  for (const task of tasks.tasks) {
    for (const arm of arms) {
      process.stdout.write(`[b2] ${task.id} ${task.kind} ${task.project} -> ${arm}\n`);
      const run = await runTask({
        stack: stacks[arm],
        task,
        runDir: join(EVIDENCE_DIR, arm, 'runs'),
      });
      runs.push(run);
      writeJson(join(EVIDENCE_DIR, 'runs-so-far.json'), runs.map((entry) => ({
        arm: entry.arm,
        taskId: entry.taskId,
        kind: entry.kind,
        expected: entry.expected,
        answerNormalized: entry.answerNormalized,
        correct: entry.correct,
        invalid: entry.invalid,
        invalidReasons: entry.invalidReasons,
      })));
      process.stdout.write(`[b2]   answer=${JSON.stringify(run.answerNormalized)} correct=${run.correct} invalid=${run.invalid}\n`);
    }
  }

  for (const arm of arms) {
    process.stdout.write(`[b2] cleanup ${arm}\n`);
    cleanupByArm[arm] = await cleanupFacts({
      stack: stacks[arm],
      tasks,
      seedRecords: seedByArm[arm],
      evidenceDir: join(EVIDENCE_DIR, arm),
    });
  }
} catch (error) {
  failure = { at: new Date().toISOString(), error: String(error), stack: error?.stack ?? null };
  writeJson(join(EVIDENCE_DIR, 'failure.json'), failure);
  process.stderr.write(`[b2] FAILED: ${error?.stack ?? error}\n`);
} finally {
  for (const arm of arms) {
    if (stacks[arm]) {
      try {
        await stopStack(stacks[arm]);
      } catch (error) {
        writeJson(join(EVIDENCE_DIR, arm, 'stop-error.json'), { error: String(error) });
      }
    }
  }
}

if (!failure) {
  for (const arm of arms) {
    const spec = protocol.arms[arm];
    const armDir = join(EVIDENCE_DIR, arm);
    copyEvidenceFile(join(spec.root, 'mebular/memory-runtime/traces.jsonl'), join(armDir, 'traces.jsonl'));
    copyEvidenceFile(join(spec.root, 'root-manifest.json'), join(armDir, 'root-manifest.json'));
    copyEvidenceFile(join(spec.root, 'config/opencode.json'), join(armDir, 'opencode.json'));
    copyEvidenceFile(join(spec.root, 'mebular/config.json'), join(armDir, 'mebular-config.json'));
    copyEvidenceFile(join(spec.root, 'mebular/memory-runtime/config.json'), join(armDir, 'sidecar-config.json'));
  }

  const summary = buildSummary({ protocol, tasks, runs, seedByArm, cleanupByArm, stacks });
  writeJson(join(EVIDENCE_DIR, 'summary.json'), summary);
  process.stdout.write(`[b2] summary: ${JSON.stringify({ arms: summary.arms, delta: summary.pairedDelta, thresholdMet: summary.thresholdMet, interpretation: summary.interpretation })})\n`);
}

const hashLines = [];
function walk(relative) {
  const full = join(EVIDENCE_DIR, relative);
  if (!existsSync(full)) return;
  if (full.endsWith('/')) return;
  try {
    hashLines.push(`${sha256File(full)}  ${relative}`);
  } catch {}
}
for (const relative of [
  'README.md',
  'protocol.json',
  'tasks.json',
  'frozen-manifest.json',
  'summary.json',
  'failure.json',
  'runs-so-far.json',
]) walk(relative);
for (const arm of arms) {
  for (const relative of [
    `${arm}/opencode.log`,
    `${arm}/mcp.log`,
    `${arm}/proxy.log`,
    `${arm}/context-proxy.jsonl`,
    `${arm}/traces.jsonl`,
    `${arm}/runtime-discovery.json`,
    `${arm}/root-manifest.json`,
    `${arm}/opencode.json`,
    `${arm}/mebular-config.json`,
    `${arm}/sidecar-config.json`,
    `${arm}/effective-gate.json`,
    `${arm}/seed.json`,
    `${arm}/seed-verification.json`,
    `${arm}/cleanup.json`,
    `${arm}/stop.json`,
  ]) walk(relative);
  for (let index = 1; index <= 12; index += 1) {
    walk(`${arm}/runs/T${String(index).padStart(2, '0')}.json`);
  }
}
writeFileSync(join(EVIDENCE_DIR, 'SHA256SUMS'), hashLines.sort().join('\n') + '\n');

if (failure) process.exitCode = 1;
