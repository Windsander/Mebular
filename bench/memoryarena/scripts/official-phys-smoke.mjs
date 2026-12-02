#!/usr/bin/env node
// Official MemoryArena Phys smoke.
//
// Two layers, clearly separated:
//   1. official-client contract: start the adapter, then drive it through the
//      unmodified official `memory/client.py` (initialize/add/wrap).
//   2. full Phys: only if the official repo, Python deps, and model credentials
//      are present. Otherwise write a precise `blocked` artifact. No score is
//      ever synthesized or replaced with an internal judge.

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertEvidenceHygiene,
  evidencePathLabel,
  sanitizeEvidenceText,
  sanitizeEvidenceValue,
} from '../src/evidence.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const adapterRoot = resolve(here, '..');
const repoRoot = resolve(adapterRoot, '..', '..');
const adapterEntry = join(adapterRoot, 'bin', 'mebular-memoryarena-adapter.mjs');
const probeScript = join(adapterRoot, 'official', 'probe.py');
const clientContractScript = join(adapterRoot, 'official', 'client_contract.py');

function argValue(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

const argv = process.argv.slice(2);
const evidenceDir = resolve(
  process.cwd(),
  argValue(argv, '--evidence-dir')
    ?? process.env.MEMORYARENA_EVIDENCE_DIR
    ?? join(repoRoot, 'docs', 'quality', '0.3.8-memoryarena', 'official-phys-smoke'),
);
const python = process.env.MEMORYARENA_PYTHON ?? 'python3';
const apiKey = process.env.OPENAI_API_KEY ?? process.env.MEMORYARENA_OFFICIAL_API_KEY ?? '';
const apiBase = process.env.OPENAI_BASE_URL ?? process.env.MEMORYARENA_OFFICIAL_BASE_URL ?? 'https://api.openai.com/v1';

const checks = [];
function check(name, ok, detail = undefined) {
  checks.push({ name, ok: ok === true, ...(detail === undefined ? {} : { detail }) });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail === undefined ? '' : `（${typeof detail === 'string' ? detail : JSON.stringify(detail)}）`}`);
  return ok;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function run(command, args, { cwd = repoRoot, env = process.env, timeoutMs = 60_000 } = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal, stdout, stderr, timedOut: false });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolvePromise({ code: null, signal: null, stdout, stderr: `${stderr}${String(error?.message ?? error)}`, error: String(error?.message ?? error) });
    });
  });
}

async function ensureOfficialRepo(explicit) {
  const requested = explicit ?? process.env.MEMORYARENA_REPO;
  if (requested) {
    const path = resolve(requested);
    if (!existsSync(join(path, 'memory', 'client.py'))) {
      throw new Error(`MEMORYARENA_REPO does not contain memory/client.py: ${path}`);
    }
    return path;
  }
  const path = join(tmpdir(), 'mebular-memoryarena-official');
  if (existsSync(join(path, 'memory', 'client.py'))) return path;
  await rm(path, { recursive: true, force: true }).catch(() => undefined);
  const clone = await run('git', ['clone', '--depth', '1', 'https://github.com/ZexueHe/MemoryArena.git', path], {
    cwd: tmpdir(),
    timeoutMs: 180_000,
  });
  if (clone.code !== 0) {
    throw new Error(`failed to clone official MemoryArena: ${clone.stderr.trim().slice(-800)}`);
  }
  return path;
}

async function repoCommit(repo) {
  const result = await run('git', ['-C', repo, 'rev-parse', 'HEAD'], { timeoutMs: 15_000 });
  return result.code === 0 ? result.stdout.trim() : null;
}

async function waitForReady(child, timeoutMs = 30_000) {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error('adapter readiness timeout')), timeoutMs);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      const marker = 'MEMORYARENA_ADAPTER_READY ';
      if (!line.startsWith(marker)) return;
      clearTimeout(timer);
      try {
        resolvePromise(JSON.parse(line.slice(marker.length)));
      } catch (error) {
        reject(error);
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`adapter exited before ready (code=${code})`));
    });
  });
}

async function waitForHttp(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetch(url);
      if (response.ok) return true;
    } catch {
      // retry
    }
    if (Date.now() >= deadline) return false;
    await sleep(250);
  }
}

export async function startAdapter({ evidenceDir: outputDir, runRoot }) {
  const artifactDir = join(outputDir, 'adapter-artifacts');
  await rm(artifactDir, { recursive: true, force: true }).catch(() => undefined);
  const child = spawn(process.execPath, [
    adapterEntry,
    '--port', '0',
    '--run-id', `official-${Date.now().toString(36)}`,
    '--run-root', runRoot,
    '--artifact-dir', artifactDir,
  ], {
    cwd: repoRoot,
    env: { ...process.env, MEMORYARENA_PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
    process.stderr.write(chunk);
  });
  const ready = await waitForReady(child);
  return { child, ready, artifactDir, stderr: () => stderr };
}

function maybeBlockers(probe) {
  const blockers = [];
  if (!probe || typeof probe !== 'object') {
    blockers.push({ code: 'python_probe_failed', message: 'Could not inspect the Python environment' });
    return blockers;
  }
  const [major, minor] = String(probe.python ?? '0.0').split('.').map(Number);
  if (!(major > 3 || (major === 3 && minor >= 10))) {
    blockers.push({ code: 'python_too_old', message: `Official formal-reasoning env targets Python 3.10; found ${probe.python}` });
  }
  const missing = Object.entries(probe.modules ?? {}).filter(([, present]) => present !== true).map(([name]) => name);
  if (missing.length > 0) {
    blockers.push({ code: 'python_modules_missing', message: `Missing Python modules: ${missing.join(', ')}` });
  }
  if (!apiKey) {
    blockers.push({ code: 'model_credentials_missing', message: 'OPENAI_API_KEY (agent + official judge) is not set' });
  }
  return blockers;
}

async function fullPhysRun({ officialRepo, adapterUrl, outputDir }) {
  const config = JSON.parse(await readFile(join(adapterRoot, 'official', 'phys_mebular.example.json'), 'utf8'));
  config.memory.base_url = adapterUrl;
  config.agent.base_url = apiBase;
  config.env.base_url = 'http://127.0.0.1:8001';
  config.env.env_config.base_url = apiBase;
  config.agent.model_name = process.env.MEMORYARENA_AGENT_MODEL ?? config.agent.model_name;
  config.env.env_config.model_name = process.env.MEMORYARENA_JUDGE_MODEL ?? config.env.env_config.model_name;
  const outputJsonDir = join(outputDir, 'results', 'json', 'phys');
  config.output.json_output_dir = outputJsonDir;
  const configPath = join(outputDir, 'phys_mebular.json');
  await mkdir(outputDir, { recursive: true });
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');

  const envLog = join(outputDir, 'env-server.log');
  const runLog = join(outputDir, 'run-math.log');
  // The official environment server and run_math both read OPENAI_API_KEY.
  // MEMORYARENA_OFFICIAL_API_KEY is only an input alias; map it explicitly so
  // the full run does not silently fall back to a missing credential.
  const officialEnv = {
    ...process.env,
    PYTHONPATH: officialRepo,
    OPENAI_API_KEY: apiKey,
  };
  const envChild = spawn(python, ['env/env_server.py'], {
    cwd: officialRepo,
    env: officialEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let envStdout = '';
  let envStderr = '';
  envChild.stdout.on('data', (chunk) => { envStdout += chunk.toString(); });
  envChild.stderr.on('data', (chunk) => { envStderr += chunk.toString(); });
  try {
    const up = await waitForHttp('http://127.0.0.1:8001/env/available', 30_000);
    if (!up) {
      const log = sanitizeEvidenceText(`${envStdout}\n${envStderr}`, { repoRoot });
      await writeFile(envLog, log, 'utf8');
      return { status: 'failed', reason: 'environment_server_not_ready', configPath, envLog };
    }
    const timeoutMs = Number(process.env.MEMORYARENA_OFFICIAL_TIMEOUT_MS ?? 30 * 60_000);
    const result = await run(python, ['run_math.py', '-c', configPath], {
      cwd: officialRepo,
      env: officialEnv,
      timeoutMs,
    });
    await writeFile(
      runLog,
      sanitizeEvidenceText(`# stdout\n${result.stdout}\n# stderr\n${result.stderr}\n`, { repoRoot }),
      'utf8',
    );
    await writeFile(envLog, sanitizeEvidenceText(`${envStdout}\n${envStderr}`, { repoRoot }), 'utf8');
    const summaryPath = join(outputJsonDir, 'mebular', 'all_results.json');
    const summary = existsSync(summaryPath) ? JSON.parse(await readFile(summaryPath, 'utf8')) : null;
    return {
      status: result.code === 0 && summary ? 'completed' : 'failed',
      exitCode: result.code,
      timedOut: result.timedOut,
      configPath,
      runLog,
      envLog,
      summaryPath: summary ? summaryPath : null,
      summary,
    };
  } finally {
    envChild.kill('SIGTERM');
  }
}

async function main() {
  await mkdir(evidenceDir, { recursive: true });
  const runRoot = await mkdtemp(join(tmpdir(), 'mebular-memoryarena-official-'));
  const startedAt = new Date().toISOString();
  const result = {
    status: 'failed',
    kind: 'official-phys',
    startedAt,
    finishedAt: null,
    officialRepo: null,
    python: null,
    contract: null,
    blockers: [],
    fullPhys: null,
    evidenceDir,
    checks,
  };

  let adapter = null;
  let officialRepo = null;
  try {
    console.log('MemoryArena official Phys smoke');
    console.log('===============================');
    console.log(`evidence: ${evidenceDir}`);

    officialRepo = await ensureOfficialRepo(argValue(argv, '--repo'));
    const commit = await repoCommit(officialRepo);
    result.officialRepo = { path: '<external-repo>', commit };
    check('official MemoryArena repo available', true, commit ?? '<external-repo>');

    adapter = await startAdapter({ evidenceDir, runRoot });
    check('adapter ready', true, adapter.ready.url);

    const openapi = await fetch(`${adapter.ready.url}/openapi.json`).then((response) => response.json());
    check('official server-availability probe (/openapi.json)', openapi?.openapi === '3.1.0', openapi?.openapi);

    const userId = `official-contract-${Date.now().toString(36)}`;
    const contractRun = await run(python, [
      clientContractScript,
      '--repo', officialRepo,
      '--base-url', adapter.ready.url,
      '--user-id', userId,
    ], { cwd: repoRoot, timeoutMs: 120_000 });
    let contract = null;
    try {
      contract = JSON.parse(contractRun.stdout.trim().split('\n').at(-1));
    } catch {
      contract = null;
    }
    result.contract = {
      exitCode: contractRun.code,
      stderr: contractRun.stderr,
      result: contract,
    };
    check('official MemoryClient contract exits 0', contractRun.code === 0, contractRun.code);
    check('official MemoryClient initialize/add/wrap passed',
      contract?.status === 'ok' && Object.values(contract?.assertions ?? {}).every(Boolean),
      contract?.assertions);

    const probeRun = await run(python, [probeScript], { cwd: repoRoot, timeoutMs: 60_000 });
    try {
      result.python = JSON.parse(probeRun.stdout.trim().split('\n').at(-1));
    } catch {
      result.python = { error: probeRun.stderr.trim(), stdout: probeRun.stdout.trim() };
    }
    if (result.python?.python_executable) result.python.python_executable = '<python>';
    result.blockers = maybeBlockers(result.python);

    if (result.blockers.length === 0) {
      console.log('Full Phys prerequisites present; invoking the official harness...');
      result.fullPhys = await fullPhysRun({
        officialRepo,
        adapterUrl: adapter.ready.url,
        outputDir: evidenceDir,
      });
      result.status = result.fullPhys.status === 'completed' ? 'completed' : 'failed';
    } else {
      result.status = contractRun.code === 0 ? 'blocked' : 'failed';
      console.log('\nFull Phys smoke is BLOCKED (no scores produced):');
      for (const blocker of result.blockers) console.log(`  - ${blocker.code}: ${blocker.message}`);
    }

    result.finishedAt = new Date().toISOString();
    result.evidenceDir = evidencePathLabel(evidenceDir, repoRoot);
    const hydrated = sanitizeEvidenceValue(result, { repoRoot });
    await writeFile(join(evidenceDir, 'official-phys-smoke.json'), `${JSON.stringify(hydrated, null, 2)}\n`, 'utf8');
    await writeFile(join(evidenceDir, 'adapter-stderr.log'), sanitizeEvidenceText(adapter.stderr(), { repoRoot }), 'utf8');
    const hygiene = await assertEvidenceHygiene(evidenceDir);
    console.log(`  ✓ evidence hygiene（${hygiene.files} files, no absolute local paths）`);

    const passed = checks.every((entry) => entry.ok);
    console.log(`\n${result.status.toUpperCase()}: contract ${passed ? 'passed' : 'failed'}, full Phys ${result.status}`);
    return passed && result.status !== 'failed' ? 0 : 1;
  } catch (error) {
    result.status = 'failed';
    result.error = String(error?.message ?? error);
    result.finishedAt = new Date().toISOString();
    const failed = sanitizeEvidenceValue(result, { repoRoot });
    await writeFile(join(evidenceDir, 'official-phys-smoke.json'), `${JSON.stringify(failed, null, 2)}\n`, 'utf8').catch(() => undefined);
    console.error(`\nFAIL: ${result.error}`);
    return 1;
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
    await rm(runRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

const code = await main();
process.exit(code);
