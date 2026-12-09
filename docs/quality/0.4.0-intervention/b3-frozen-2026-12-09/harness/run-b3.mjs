import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ARMS,
  EVIDENCE_DIR,
  FROZEN_DIR,
  buildSummary,
  cleanupFacts,
  copyEvidenceFile,
  prepareRoot,
  readJson,
  readMcpList,
  runTask,
  seedFacts,
  sha256File,
  startStack,
  stopStack,
  storeInventory,
  verifySeeds,
  waitForMcpConnected,
  writeJson,
} from './lib.mjs';
import { readEffectiveConfig } from './verify-config.mjs';

const protocol = readJson(join(FROZEN_DIR, 'protocol.json'));
const tasks = readJson(join(FROZEN_DIR, 'tasks.json'));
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
    'harness/run-b3.mjs',
    'harness/judge.mjs',
    'harness/preflight.mjs',
    'harness/verify-config.mjs',
    'harness/proxy.mjs',
    'harness/w1-core-loader.mjs',
    'config/opencode-none.json',
    'config/opencode-baseline.json',
    'config/opencode-candidate.json',
    'config/opencode-explicit.json',
    'config/mebular-none.json',
    'config/mebular-baseline.json',
    'config/mebular-candidate.json',
    'config/mebular-explicit.json',
    'config/sidecar-none.json',
    'config/sidecar-baseline.json',
    'config/sidecar-candidate.json',
    'config/sidecar-explicit.json',
    'launch/launch-mebular.sh',
    'launch/launch-opencode.sh',
  ].map((relative) => [relative, sha256File(join(FROZEN_DIR, relative))])),
};
writeJson(join(EVIDENCE_DIR, 'frozen-manifest.json'), frozen);

function expectedPlugin(armSpec) {
  return armSpec.plugin ?? null;
}

function assertEffective({ arm, effective }) {
  const spec = protocol.arms[arm];
  if (JSON.stringify(effective.gate) !== JSON.stringify(spec.candidateQualityGate)) {
    throw new Error(`${arm} effective gate mismatch: ${JSON.stringify(effective.gate)} != ${JSON.stringify(spec.candidateQualityGate)}`);
  }
  const expected = expectedPlugin(spec);
  const actualPlugin = effective.opencode.plugin;
  if (expected === null) {
    if (actualPlugin !== null) throw new Error(`${arm} unexpected plugin: ${JSON.stringify(actualPlugin)}`);
  } else {
    if (!actualPlugin) throw new Error(`${arm} expected plugin missing`);
    for (const [key, value] of Object.entries(expected)) {
      if (actualPlugin.options?.[key] !== value) {
        throw new Error(`${arm} plugin option ${key} mismatch: ${JSON.stringify(actualPlugin.options?.[key])} != ${JSON.stringify(value)}`);
      }
    }
    if (spec.pluginRuntimeUrl && actualPlugin.options?.runtimeUrl !== spec.pluginRuntimeUrl) {
      throw new Error(`${arm} plugin runtimeUrl mismatch: ${JSON.stringify(actualPlugin.options?.runtimeUrl)} != ${JSON.stringify(spec.pluginRuntimeUrl)}`);
    }
  }
  const enabledTools = Object.entries(effective.opencode.buildTools ?? {}).filter(([, value]) => value === true).map(([name]) => name).sort();
  if (arm === 'explicit') {
    const server = effective.opencode.mcpServers?.mebular;
    if (!server || server.type !== 'remote' || server.url !== spec.mcpUrl || server.oauth !== false || server.codemode !== false) {
      throw new Error(`${arm} unexpected mcp server config: ${JSON.stringify(effective.opencode.mcpServers)}`);
    }
    const expectedTools = [...spec.readToolAllowlist].sort();
    if (JSON.stringify(enabledTools) !== JSON.stringify(expectedTools)) {
      throw new Error(`${arm} enabled host tools mismatch: ${JSON.stringify(enabledTools)} != ${JSON.stringify(expectedTools)}`);
    }
    for (const tool of expectedTools) {
      if (effective.opencode.buildPermission?.[tool] !== 'allow') throw new Error(`${arm} permission not allowed for ${tool}`);
    }
  } else {
    if (effective.opencode.mcpServers !== null) {
      throw new Error(`${arm} unexpected mcp servers: ${JSON.stringify(effective.opencode.mcpServers)}`);
    }
    if (enabledTools.length !== 0) throw new Error(`${arm} unexpectedly enabled host tools: ${JSON.stringify(enabledTools)}`);
  }
}

const stacks = {};
const seedByArm = {};
const cleanupByArm = {};
const effectiveByArm = {};
const mcpLists = {};
const storeBefore = {};
const storeAfter = {};
const runs = [];
let failure = null;

try {
  for (const arm of ARMS) {
    const armSpec = protocol.arms[arm];
    prepareRoot({ root: armSpec.root, arm, ports: armSpec.ports, configDir });
    mkdirSync(join(EVIDENCE_DIR, arm, 'runs'), { recursive: true });
  }

  for (const arm of ARMS) {
    const armSpec = protocol.arms[arm];
    process.stdout.write(`[b3] starting ${arm}\n`);
    stacks[arm] = await startStack({
      root: armSpec.root,
      arm,
      ports: armSpec.ports,
      evidenceDir: join(EVIDENCE_DIR, arm),
    });
    const effective = await readEffectiveConfig(armSpec.root);
    assertEffective({ arm, effective });
    effectiveByArm[arm] = effective;
    writeJson(join(EVIDENCE_DIR, arm, 'effective-config.json'), effective);
  }

  for (const arm of ARMS) {
    if (arm === 'explicit') {
      mcpLists[arm] = await waitForMcpConnected(stacks[arm], 45000);
      if (!mcpLists[arm]?.servers?.some((server) => server.name === 'mebular' && server.status?.status === 'connected')) {
        throw new Error(`explicit mcp server did not connect: ${JSON.stringify(mcpLists[arm])}`);
      }
    } else {
      mcpLists[arm] = await readMcpList(stacks[arm]);
      if (mcpLists[arm].servers && mcpLists[arm].servers.length > 0) {
        throw new Error(`${arm} has mcp servers: ${JSON.stringify(mcpLists[arm].servers)}`);
      }
    }
    writeJson(join(EVIDENCE_DIR, arm, 'mcp-list.json'), mcpLists[arm]);
  }

  for (const arm of ARMS) {
    process.stdout.write(`[b3] seeding ${arm}\n`);
    seedByArm[arm] = await seedFacts({ stack: stacks[arm], tasks, evidenceDir: join(EVIDENCE_DIR, arm) });
    await verifySeeds({ stack: stacks[arm], tasks, seedRecords: seedByArm[arm], evidenceDir: join(EVIDENCE_DIR, arm) });
    storeBefore[arm] = storeInventory(stacks[arm].root);
    writeJson(join(EVIDENCE_DIR, arm, 'store-after-seed.json'), storeBefore[arm]);
  }

  for (const task of tasks.tasks) {
    for (const arm of ARMS) {
      process.stdout.write(`[b3] ${task.id} ${task.kind} ${task.project} -> ${arm}\n`);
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
        toolNames: entry.observedToolNames,
        injected: entry.injected,
        contextRequests: entry.contextResponses.length,
      })));
      process.stdout.write(`[b3]   answer=${JSON.stringify(run.answerNormalized)} correct=${run.correct} invalid=${run.invalid} tools=${JSON.stringify(run.observedToolNames)} injected=${run.injected}\n`);
    }
  }

  for (const arm of ARMS) {
    storeAfter[arm] = storeInventory(stacks[arm].root);
    writeJson(join(EVIDENCE_DIR, arm, 'store-after-runs.json'), storeAfter[arm]);
  }

  for (const arm of ARMS) {
    process.stdout.write(`[b3] cleanup ${arm}\n`);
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
  process.stderr.write(`[b3] FAILED: ${error?.stack ?? error}\n`);
} finally {
  for (const arm of ARMS) {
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
  for (const arm of ARMS) {
    const spec = protocol.arms[arm];
    const armDir = join(EVIDENCE_DIR, arm);
    copyEvidenceFile(join(spec.root, 'mebular/memory-runtime/traces.jsonl'), join(armDir, 'traces.jsonl'));
    copyEvidenceFile(join(spec.root, 'root-manifest.json'), join(armDir, 'root-manifest.json'));
    copyEvidenceFile(join(spec.root, 'config/opencode.json'), join(armDir, 'opencode.json'));
    copyEvidenceFile(join(spec.root, 'mebular/config.json'), join(armDir, 'mebular-config.json'));
    copyEvidenceFile(join(spec.root, 'mebular/memory-runtime/config.json'), join(armDir, 'sidecar-config.json'));
  }

  const summary = buildSummary({ protocol, tasks, runs, seedByArm, cleanupByArm, stacks, storeBefore, storeAfter, mcpLists });
  writeJson(join(EVIDENCE_DIR, 'summary.json'), summary);
  process.stdout.write(`[b3] summary: ${JSON.stringify({ arms: summary.arms, anyInvalid: summary.anyInvalid, anyPollution: summary.anyPollution })}\n`);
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
for (const arm of ARMS) {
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
    `${arm}/effective-config.json`,
    `${arm}/mcp-list.json`,
    `${arm}/seed.json`,
    `${arm}/seed-verification.json`,
    `${arm}/store-after-seed.json`,
    `${arm}/store-after-runs.json`,
    `${arm}/cleanup.json`,
    `${arm}/stop.json`,
  ]) walk(relative);
  for (let index = 1; index <= 12; index += 1) {
    walk(`${arm}/runs/T${String(index).padStart(2, '0')}.json`);
  }
}
writeFileSync(join(EVIDENCE_DIR, 'SHA256SUMS'), hashLines.sort().join('\n') + '\n');

if (failure) process.exitCode = 1;
