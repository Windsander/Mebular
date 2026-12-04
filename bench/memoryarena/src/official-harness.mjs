// Shared helpers for driving the official MemoryArena harness.
//
// Both the full Phys smoke and the bounded subset driver need the same
// repository probe, adapter lifecycle, readiness probing, and (for a internal model
// endpoint) the same explicitly-recorded transport compatibility patch.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { adapterEnv } from './smoke-config.mjs';
import { run } from './child-process.mjs';
import {
  BASELINE_SERVER_ENTRY,
  MEMORY_ARM_SPECS,
  memoryArmSpec,
} from './baseline-arms.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const ADAPTER_ROOT = resolve(here, '..');
export const REPO_ROOT = resolve(ADAPTER_ROOT, '..', '..');
export const ADAPTER_ENTRY = join(ADAPTER_ROOT, 'bin', 'mebular-memoryarena-adapter.mjs');
export const RUNTIME_ADAPTER_ENTRY = join(ADAPTER_ROOT, 'bin', 'mebular-memoryarena-runtime-adapter.mjs');
export const INTERNAL_COMPAT_PATCH = join(ADAPTER_ROOT, 'official', 'internal_compat.patch');

/** Benchmark-only memory arms. The default keeps the MCP episode baseline. */
export const MEMORY_ARMS = Object.freeze(Object.keys(MEMORY_ARM_SPECS));
export const DEFAULT_MEMORY_ARM = 'mcp';
export { memoryArmSpec };

export function resolveMemoryArm(raw, fallback = DEFAULT_MEMORY_ARM) {
  const value = String(raw ?? '').trim().toLowerCase();
  const arm = value.length > 0 ? value : fallback;
  if (!MEMORY_ARMS.includes(arm)) {
    throw new Error(`Unknown MemoryArena memory arm "${arm}": expected one of ${MEMORY_ARMS.join(', ')}`);
  }
  return arm;
}

export async function ensureOfficialRepo(explicit, { cloneInto } = {}) {
  const requested = explicit ?? process.env.MEMORYARENA_REPO;
  if (requested) {
    const path = resolve(requested);
    if (!existsSync(join(path, 'memory', 'client.py'))) {
      throw new Error(`MEMORYARENA_REPO does not contain memory/client.py: ${path}`);
    }
    return path;
  }
  const path = cloneInto ?? join(tmpdir(), 'mebular-memoryarena-official');
  if (existsSync(join(path, 'memory', 'client.py'))) return path;
  const clone = await run('git', ['clone', '--depth', '1', 'https://github.com/ZexueHe/MemoryArena.git', path], {
    cwd: tmpdir(),
    timeoutMs: 180_000,
  });
  if (clone.code !== 0) {
    throw new Error(`failed to clone official MemoryArena: ${clone.stderr.trim().slice(-800)}`);
  }
  return path;
}

export async function repoCommit(repo) {
  const result = await run('git', ['-C', repo, 'rev-parse', 'HEAD'], { timeoutMs: 15_000 });
  return result.code === 0 ? result.stdout.trim() : null;
}

/**
 * Apply the internal model transport patch to the official checkout.
 *
 * The patch only touches the agent's OpenAI client (reasoning_effort,
 * content=None, malformed tool_call, timeout/retry) and the LLM backend's
 * content handling. It does not touch `eval.py`, the environment judge, or any
 * scoring code. Returns the state so evidence can record exactly what ran.
 */
export async function ensureCompatPatch({ repo, patchPath = INTERNAL_COMPAT_PATCH }) {
  const bytes = await readFile(patchPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const check = await run('git', ['-C', repo, 'apply', '--check', patchPath], { timeoutMs: 30_000 });
  if (check.code === 0) {
    const apply = await run('git', ['-C', repo, 'apply', patchPath], { timeoutMs: 30_000 });
    if (apply.code !== 0) {
      throw new Error(`failed to apply internal model compatibility patch: ${apply.stderr.trim().slice(-800)}`);
    }
    return { path: patchPath, sha256, state: 'applied' };
  }
  const reverse = await run('git', ['-C', repo, 'apply', '--reverse', '--check', patchPath], { timeoutMs: 30_000 });
  if (reverse.code === 0) return { path: patchPath, sha256, state: 'already-applied' };
  throw new Error(
    'internal model compatibility patch does not apply cleanly (official checkout changed?); '
    + `git apply said: ${check.stderr.trim().slice(-800)}`,
  );
}

export async function waitForReady(child, timeoutMs = 30_000) {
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

export async function waitForHttp(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetch(url);
      if (response.ok) return true;
    } catch {
      // retry
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
}

export async function startAdapter({
  evidenceDir,
  runRoot,
  artifactSubdir = 'adapter-artifacts',
  releaseVersion,
  releaseCache,
}) {
  const artifactDir = join(evidenceDir, artifactSubdir);
  const args = [
    ADAPTER_ENTRY,
    '--port', '0',
    '--run-id', `subset-${Date.now().toString(36)}`,
    '--run-root', runRoot,
    '--artifact-dir', artifactDir,
  ];
  if (releaseVersion) args.push('--release-version', releaseVersion);
  if (releaseCache) args.push('--release-cache', releaseCache);
  const child = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    env: adapterEnv(process.env, { MEMORYARENA_PORT: '0' }),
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

export async function waitForRuntimeReady(child, timeoutMs = 60_000) {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(
      () => reject(new Error('runtime adapter readiness timeout (real serve + sidecar)')),
      timeoutMs,
    );
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      const marker = 'MEMORYARENA_RUNTIME_ADAPTER_READY ';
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
      reject(new Error(`runtime adapter exited before ready (code=${code})`));
    });
  });
}

/**
 * Start the benchmark-only immersive runtime adapter.
 *
 * The adapter starts the real `mebular serve` daemon on a temporary
 * `MEBULAR_HOME`; the real supervisor starts `mebular-memory-runtime`. The
 * readiness line carries the adapter URL plus the discovery metadata for the
 * serve daemon and sidecar, so the official subset driver can point its memory
 * base at a runtime that actually came up (never a synthesized endpoint).
 */
export async function startRuntimeAdapter({
  evidenceDir,
  runRoot,
  runId = `immersive-${Date.now().toString(36)}`,
  candidateMode = 'none',
  artifactSubdir = 'runtime-adapter-artifacts',
  startupTimeoutMs = 60_000,
  releaseVersion,
  releaseCache,
}) {
  const artifactDir = join(evidenceDir, artifactSubdir);
  const args = [
    RUNTIME_ADAPTER_ENTRY,
    '--port', '0',
    '--run-id', runId,
    '--run-root', runRoot,
    '--artifact-dir', artifactDir,
    '--candidate-mode', candidateMode,
  ];
  if (releaseVersion) args.push('--release-version', releaseVersion);
  if (releaseCache) args.push('--release-cache', releaseCache);
  const child = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    env: adapterEnv(process.env, { MEMORYARENA_PORT: '0' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
    process.stderr.write(chunk);
  });
  const ready = await waitForRuntimeReady(child, startupTimeoutMs);
  return { child, ready, artifactDir, stderr: () => stderr, memoryArm: 'immersive-runtime', candidateMode };
}

export async function waitForBaselineReady(child, timeoutMs = 60_000) {
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    let timer = null;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      lines.removeAllListeners();
      lines.close();
      child.off('exit', onExit);
      child.off('error', onError);
    };
    const succeed = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(value);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onExit = (code, signal) => {
      fail(new Error(`baseline adapter exited before ready (code=${code}, signal=${signal})`));
    };
    const onError = (error) => fail(error);
    timer = setTimeout(() => fail(new Error('baseline adapter readiness timeout')), timeoutMs);
    lines.on('line', (line) => {
      const marker = 'MEMORYARENA_BASELINE_READY ';
      if (!line.startsWith(marker)) return;
      try {
        succeed(JSON.parse(line.slice(marker.length)));
      } catch (error) {
        fail(error);
      }
    });
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

/** Start the minimal no-op/official-RAG lifecycle wrapper without model credentials. */
export async function startBaselineAdapter({
  memoryArm,
  officialRepo,
  python = process.env.MEMORYARENA_PYTHON || 'python3',
}) {
  const spec = memoryArmSpec(memoryArm);
  if (!spec.baseline) throw new Error(`${memoryArm} is not a baseline lifecycle arm`);
  const args = [
    BASELINE_SERVER_ENTRY,
    '--baseline', spec.baselineName,
    '--host', '127.0.0.1',
    '--port', '0',
  ];
  if (officialRepo) args.push('--repo', officialRepo);
  const child = spawn(python, args, {
    cwd: REPO_ROOT,
    env: adapterEnv(process.env, { PYTHONDONTWRITEBYTECODE: '1' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
    process.stderr.write(chunk);
  });
  try {
    const ready = await waitForBaselineReady(child);
    return { child, ready, memoryArm, stderr: () => stderr };
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolvePromise) => {
        const timer = setTimeout(resolvePromise, 2_000);
        child.once('close', () => {
          clearTimeout(timer);
          resolvePromise();
        });
        child.kill('SIGTERM');
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }, 250).unref();
      });
    }
    throw error;
  }
}

export async function readAllResults(resultsDir) {
  const path = join(resultsDir, 'all_results.json');
  if (!existsSync(path)) return null;
  return { path, data: JSON.parse(await readFile(path, 'utf8')) };
}
