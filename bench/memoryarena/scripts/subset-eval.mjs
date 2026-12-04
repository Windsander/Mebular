#!/usr/bin/env node
// Bounded, internal-only MemoryArena Phys evaluation.
//
// One real adapter/runtime, one official env server (the internal judge),
// and the official `run_math` task loop + `eval.py` scoring code. The driver
// slices the official dataset to a small paper/subtask subset so a scoring path
// can be validated in minutes instead of a full multi-hour Phys run.
//
// Nothing here computes a score. The only score written to evidence is the
// verbatim `all_results.json` produced by the official `eval_and_print_result`.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertEvidenceHygiene,
  evidencePathLabel,
  redactSecrets,
  sanitizeEvidenceText,
  sanitizeEvidenceValue,
} from '../src/evidence.mjs';
import {
  INTERNAL_EVIDENCE_DIR,
  roleEnv,
  safeEndpointLabel,
  scopeEvidence,
  resolveSmokeConfig,
} from '../src/smoke-config.mjs';
import { run } from '../src/child-process.mjs';
import {
  ensureCompatPatch,
  ensureOfficialRepo,
  readAllResults,
  repoCommit,
  startAdapter,
  waitForHttp,
} from '../src/official-harness.mjs';
import { readUnigateKey } from '../src/unigate-key.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const adapterRoot = resolve(here, '..');
const repoRoot = resolve(adapterRoot, '..', '..');
const subsetDriver = join(adapterRoot, 'official', 'subset_eval.py');
const compatPatch = join(adapterRoot, 'official', 'transport_compat.patch');
const exampleConfig = join(adapterRoot, 'official', 'phys_mebular.example.json');

function argValue(argv, name) {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === name) return argv[index + 1];
    if (token.startsWith(`${name}=`)) return token.slice(name.length + 1);
  }
  return undefined;
}

function argValues(argv, name) {
  const values = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === name && argv[index + 1] !== undefined) values.push(argv[index + 1]);
    else if (token.startsWith(`${name}=`)) values.push(token.slice(name.length + 1));
  }
  return values;
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return '';
}

function numberArg(raw, fallback) {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

const argv = process.argv.slice(2);
const requestedScope = firstNonEmpty(argValue(argv, '--scope'), process.env.MEMORYARENA_SCOPE, 'internal').toLowerCase();
if (requestedScope !== 'internal') {
  console.error('subset-eval is internal-only: the official judge is unavailable, so it refuses to label a run official.');
  process.exit(2);
}

const baseUrl = firstNonEmpty(
  argValue(argv, '--base-url'),
  process.env.MEMORYARENA_AGENT_BASE_URL,
  process.env.UNIGATE_BASE_URL,
);
const judgeBaseUrl = firstNonEmpty(
  argValue(argv, '--judge-base-url'),
  process.env.MEMORYARENA_JUDGE_BASE_URL,
  baseUrl,
);
const agentModel = firstNonEmpty(
  argValue(argv, '--model'),
  process.env.MEMORYARENA_AGENT_MODEL,
);
const judgeModel = firstNonEmpty(
  argValue(argv, '--judge-model'),
  process.env.MEMORYARENA_JUDGE_MODEL,
  agentModel,
);

// Fail closed: never silently fall back to a private endpoint or model.
if (!baseUrl) {
  console.error('subset-eval requires an explicit agent endpoint: pass --base-url or set MEMORYARENA_AGENT_BASE_URL (or UNIGATE_BASE_URL).');
  process.exit(2);
}
if (!agentModel) {
  console.error('subset-eval requires an explicit agent model: pass --model or set MEMORYARENA_AGENT_MODEL.');
  process.exit(2);
}
const memorySystem = firstNonEmpty(argValue(argv, '--memory-system'), 'mebular');
const maxPapers = Math.trunc(numberArg(argValue(argv, '--max-papers'), 1));
const maxSubtasks = Math.trunc(numberArg(argValue(argv, '--max-subtasks'), 0));
const paperSelectors = argValues(argv, '--paper');
const paperTimeoutSeconds = numberArg(argValue(argv, '--paper-timeout'), 900);
const overallTimeoutMs = numberArg(argValue(argv, '--timeout-ms'), 45 * 60_000);
const requestTimeoutSeconds = numberArg(argValue(argv, '--request-timeout'), 180);
const requestRetries = Math.trunc(numberArg(argValue(argv, '--request-retries'), 2));
const python = firstNonEmpty(process.env.MEMORYARENA_PYTHON, 'python3');
const evidenceDir = resolve(
  process.cwd(),
  firstNonEmpty(argValue(argv, '--evidence-dir'), join(INTERNAL_EVIDENCE_DIR, 'subset-eval')),
);

const unigate = readUnigateKey({ env: process.env });
const agentKey = firstNonEmpty(
  process.env.MEMORYARENA_AGENT_API_KEY,
  process.env.OPENAI_API_KEY,
  unigate.key,
);
const judgeKey = firstNonEmpty(
  process.env.MEMORYARENA_JUDGE_API_KEY,
  process.env.OPENAI_API_KEY,
  unigate.key,
);
const secretValues = [agentKey, judgeKey].filter(Boolean);

const env = {
  ...process.env,
  MEMORYARENA_SCOPE: 'internal',
  MEMORYARENA_AGENT_BASE_URL: baseUrl,
  MEMORYARENA_AGENT_MODEL: agentModel,
  MEMORYARENA_JUDGE_BASE_URL: judgeBaseUrl,
  MEMORYARENA_JUDGE_MODEL: judgeModel,
  MEMORYARENA_AGENT_API_KEY: agentKey,
  MEMORYARENA_JUDGE_API_KEY: judgeKey,
};
const smoke = resolveSmokeConfig({
  argv: ['--scope', 'internal', '--evidence-dir', evidenceDir],
  env,
  repoRoot,
  cwd: process.cwd(),
});

const checks = [];
function check(name, ok, detail = undefined) {
  checks.push({ name, ok: ok === true, ...(detail === undefined ? {} : { detail }) });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail === undefined ? '' : `（${typeof detail === 'string' ? detail : JSON.stringify(detail)}）`}`);
  return ok;
}

async function main() {
  await mkdir(evidenceDir, { recursive: true });
  const runRoot = await mkdtemp(join(tmpdir(), 'mebular-memoryarena-subset-'));
  const startedAt = new Date().toISOString();
  const result = {
    status: 'failed',
    kind: 'internal-phys-subset',
    ...scopeEvidence(smoke),
    startedAt,
    finishedAt: null,
    officialRepo: null,
    memorySystem,
    subset: {
      maxPapers,
      maxSubtasks,
      paperSelectors,
      paperTimeoutSeconds,
    },
    compatPatch: null,
    manifestPath: null,
    evalSummaryPath: null,
    evalSummary: null,
    scoreSource: 'official env_systems/formal_reasoning_env/eval.py -> all_results.json',
    blockers: [],
    checks,
    evidenceDir,
  };

  let adapter = null;
  let envChild = null;
  try {
    console.log('MemoryArena internal subset evaluation');
    console.log('=====================================');
    console.log(`scope: internal (unofficial, not an official score)`);
    console.log(`agent: ${smoke.agent.model} @ ${safeEndpointLabel(smoke.agent.baseUrl)}`);
    console.log(`judge: ${smoke.judge.model} @ ${safeEndpointLabel(smoke.judge.baseUrl)}`);
    console.log(`subset: max_papers=${maxPapers} max_subtasks=${maxSubtasks} paper=${paperSelectors.join(',') || '<first>'}`);
    console.log(`evidence: ${evidenceDir}`);

    if (memorySystem !== 'mebular') {
      result.status = 'blocked';
      result.blockers.push({
        code: 'baseline_not_implemented',
        message: `memory system "${memorySystem}" is not wired in this pass; only the Mebular arm is evaluated`,
      });
      check('Mebular memory arm selected', false, memorySystem);
      return await finish(result, evidenceDir, secretValues, checks, repoRoot);
    }

    if (!agentKey || !judgeKey) {
      result.status = 'blocked';
      result.blockers.push({
        code: 'model_credentials_missing',
        message: 'No internal model key: set UNIGATE_CLIENT_KEY, MEMORYARENA_*_API_KEY, or ~/.config/unigate/client-key.txt',
      });
      check('model credentials present', false);
      return await finish(result, evidenceDir, secretValues, checks, repoRoot);
    }
    check('model credentials present', true, `${unigate.source ?? 'environment'}, never written to evidence`);

    const officialRepo = await ensureOfficialRepo(argValue(argv, '--repo'));
    const commit = await repoCommit(officialRepo);
    result.officialRepo = { path: '<external-repo>', commit };
    check('official MemoryArena repo available', true, commit ?? '<external-repo>');

    const patch = await ensureCompatPatch({ repo: officialRepo, patchPath: compatPatch });
    result.compatPatch = {
      path: 'bench/memoryarena/official/transport_compat.patch',
      sha256: patch.sha256,
      state: patch.state,
      scope: 'transport only: reasoning_effort=none, content=None, malformed tool_call, timeout/retry; no scoring code',
    };
    check('Transport compatibility patch applied', true, `${patch.state} ${patch.sha256.slice(0, 12)}`);

    adapter = await startAdapter({ evidenceDir, runRoot });
    check('Mebular adapter ready', true, safeEndpointLabel(adapter.ready.url));

    const config = JSON.parse(await readFile(exampleConfig, 'utf8'));
    const resultsDir = join(evidenceDir, 'results');
    await rm(resultsDir, { recursive: true, force: true });
    config.memory.base_url = adapter.ready.url;
    config.memory.memory_system_name = memorySystem;
    config.agent.base_url = smoke.agent.baseUrl;
    config.agent.model_name = smoke.agent.model;
    config.env.base_url = 'http://127.0.0.1:8001';
    config.env.env_config.base_url = smoke.judge.baseUrl;
    config.env.env_config.model_name = smoke.judge.model;
    config.task_specific.auto_eval_after_run = false;
    config.output.json_output_dir = resultsDir;
    // Keep the runnable config with absolute paths in the temporary work tree;
    // the committed copy is evidence-sanitized.
    const configPath = join(runRoot, 'phys_subset.json');
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    await writeFile(
      join(evidenceDir, 'phys_subset.json'),
      `${JSON.stringify(sanitizeEvidenceValue(config, { repoRoot }), null, 2)}\n`,
      'utf8',
    );

    // The judge gets only the judge key; the task loop gets only the agent key.
    const judgeEnv = {
      ...roleEnv(smoke, 'judge', process.env),
      PYTHONPATH: officialRepo,
      MEMORYARENA_REQUEST_TIMEOUT_S: String(requestTimeoutSeconds),
      MEMORYARENA_REQUEST_RETRIES: String(requestRetries),
    };
    const envLog = join(evidenceDir, 'env-server.log');
    envChild = spawn(python, ['env/env_server.py'], {
      cwd: officialRepo,
      env: judgeEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let envStdout = '';
    let envStderr = '';
    envChild.stdout.on('data', (chunk) => { envStdout += chunk.toString(); });
    envChild.stderr.on('data', (chunk) => { envStderr += chunk.toString(); });
    const up = await waitForHttp('http://127.0.0.1:8001/env/available', 60_000);
    if (!up) {
      await writeFile(
        envLog,
        redactSecrets(sanitizeEvidenceText(`${envStdout}\n${envStderr}`, { repoRoot }), secretValues),
        'utf8',
      );
      result.status = 'blocked';
      result.blockers.push({ code: 'environment_server_not_ready', message: 'official env_server.py did not become ready on 8001' });
      check('official env server ready', false);
      return await finish(result, evidenceDir, secretValues, checks, repoRoot);
    }
    check('official env server ready (internal judge)', true, safeEndpointLabel(smoke.judge.baseUrl));

    const agentEnv = {
      ...roleEnv(smoke, 'agent', process.env),
      PYTHONPATH: officialRepo,
      MEMORYARENA_REASONING_EFFORT: 'none',
      MEMORYARENA_REQUEST_TIMEOUT_S: String(requestTimeoutSeconds),
      MEMORYARENA_REQUEST_RETRIES: String(requestRetries),
    };
    const manifestPath = join(runRoot, 'subset-manifest.raw.json');
    const driverArgs = [
      subsetDriver,
      '--repo', officialRepo,
      '--config', configPath,
      '--max-papers', String(maxPapers),
      '--max-subtasks', String(maxSubtasks),
      '--timeout-seconds', String(paperTimeoutSeconds),
      '--manifest', manifestPath,
    ];
    for (const selector of paperSelectors) driverArgs.push('--paper', selector);

    const runLog = join(evidenceDir, 'subset-eval.log');
    const driver = await run(python, driverArgs, {
      cwd: officialRepo,
      env: agentEnv,
      timeoutMs: overallTimeoutMs,
    });
    const driverTimedOut = driver.code === null && driver.signal === 'SIGKILL';
    await writeFile(
      runLog,
      redactSecrets(
        sanitizeEvidenceText(
          `# command\n${python} ${driverArgs.join(' ')}\n# exit ${driver.code} signal ${driver.signal}\n`
          + `# timedOut ${driverTimedOut}\n# stdout\n${driver.stdout}\n# stderr\n${driver.stderr}\n`,
          { repoRoot },
        ),
        secretValues,
      ),
      'utf8',
    );
    await writeFile(
      envLog,
      redactSecrets(sanitizeEvidenceText(`${envStdout}\n${envStderr}`, { repoRoot }), secretValues),
      'utf8',
    );
    check('subset driver exited 0', driver.code === 0, `exit=${driver.code}`);

    let manifest = null;
    if (existsSync(manifestPath)) {
      manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      result.manifestPath = join(evidenceDir, 'subset-manifest.json');
      result.subset.papers = manifest.subset?.papers ?? [];
      result.subset.completedPapers = manifest.completedPapers;
      result.subset.memorizedSubtasks = manifest.memorizedSubtasks;
      result.subset.durationSeconds = manifest.durationSeconds;
      result.driver = {
        status: manifest.status,
        evalDurationSeconds: manifest.evalDurationSeconds,
        failure: manifest.failure ?? null,
        papers: manifest.papers,
      };
      const safeManifest = sanitizeEvidenceValue(manifest, { repoRoot });
      await writeFile(
        join(evidenceDir, 'subset-manifest.json'),
        redactSecrets(`${JSON.stringify(safeManifest, null, 2)}\n`, secretValues),
        'utf8',
      );
      check('subset manifest recorded (paper/subtask ids)', true, `${manifest.subset?.papers?.length ?? 0} paper(s)`);
    } else {
      check('subset manifest recorded (paper/subtask ids)', false, 'missing');
    }

    const evalResult = await readAllResults(join(resultsDir, memorySystem));
    if (evalResult) {
      result.evalSummary = evalResult.data;
      result.evalSummaryPath = evalResult.path;
      check('official eval produced all_results.json', true, `${Object.keys(evalResult.data).length} keys`);
    } else {
      check('official eval produced all_results.json', false, 'missing');
    }

    if (manifest?.status === 'completed' && evalResult) {
      result.status = 'completed';
    } else {
      result.status = 'failed';
      result.failure = manifest?.failure
        ?? (driverTimedOut ? `subset driver exceeded ${overallTimeoutMs} ms` : 'subset driver did not complete official eval');
      if (driverTimedOut) {
        result.blockers.push({ code: 'subset_timeout', message: `subset driver exceeded ${overallTimeoutMs} ms` });
      }
    }

    result.finishedAt = new Date().toISOString();
    return await finish(result, evidenceDir, secretValues, checks, repoRoot);
  } catch (error) {
    result.status = 'failed';
    result.failure = String(error?.message ?? error);
    result.finishedAt = new Date().toISOString();
    console.error(`\nFAIL: ${result.failure}`);
    return await finish(result, evidenceDir, secretValues, checks, repoRoot);
  } finally {
    if (adapter) {
      adapter.child.kill('SIGTERM');
      await new Promise((resolvePromise) => {
        const timer = setTimeout(() => {
          adapter.child.kill('SIGKILL');
          resolvePromise();
        }, 10_000);
        adapter.child.once('exit', () => {
          clearTimeout(timer);
          resolvePromise();
        });
      });
    }
    if (envChild) envChild.kill('SIGTERM');
    await rm(runRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function writeEvidence(result, evidenceDir, secretValues, repoRoot) {
  result.finishedAt ??= new Date().toISOString();
  result.evidenceDir = evidencePathLabel(evidenceDir, repoRoot);
  const hydrated = sanitizeEvidenceValue(result, { repoRoot });
  await writeFile(
    join(evidenceDir, 'subset-eval.json'),
    redactSecrets(`${JSON.stringify(hydrated, null, 2)}\n`, secretValues),
    'utf8',
  );
}

async function finish(result, evidenceDir, secretValues, checks, repoRoot) {
  result.checks = checks;
  await writeEvidence(result, evidenceDir, secretValues, repoRoot);
  try {
    const hygiene = await assertEvidenceHygiene(evidenceDir);
    console.log(`  ✓ evidence hygiene（${hygiene.files} files, no absolute local paths）`);
  } catch (error) {
    console.error(`\n✗ ${String(error?.message ?? error)}`);
    result.status = 'failed';
    result.failure = 'evidence_hygiene_failed';
    await writeEvidence(result, evidenceDir, secretValues, repoRoot);
    return 1;
  }
  const passed = checks.every((entry) => entry.ok) && result.status === 'completed';
  console.log(`\n${result.status.toUpperCase()}: ${result.failure ?? 'official eval written'}`);
  return passed ? 0 : 1;
}

const code = await main();
process.exit(code);
