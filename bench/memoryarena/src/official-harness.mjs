// Shared helpers for driving the official MemoryArena harness.
//
// Both the full Phys smoke and the bounded subset driver need the same
// repository probe, adapter lifecycle, readiness probing, and (for an internal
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

const here = dirname(fileURLToPath(import.meta.url));
export const ADAPTER_ROOT = resolve(here, '..');
export const REPO_ROOT = resolve(ADAPTER_ROOT, '..', '..');
export const ADAPTER_ENTRY = join(ADAPTER_ROOT, 'bin', 'mebular-memoryarena-adapter.mjs');
export const TRANSPORT_COMPAT_PATCH = join(ADAPTER_ROOT, 'official', 'transport_compat.patch');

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
 * Apply the internal-endpoint transport patch to the official checkout.
 *
 * The patch only touches the agent's OpenAI client (reasoning_effort,
 * content=None, malformed tool_call, timeout/retry) and the LLM backend's
 * content handling. It does not touch `eval.py`, the environment judge, or any
 * scoring code. Returns the state so evidence can record exactly what ran.
 */
export async function ensureCompatPatch({ repo, patchPath = TRANSPORT_COMPAT_PATCH }) {
  const bytes = await readFile(patchPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const check = await run('git', ['-C', repo, 'apply', '--check', patchPath], { timeoutMs: 30_000 });
  if (check.code === 0) {
    const apply = await run('git', ['-C', repo, 'apply', patchPath], { timeoutMs: 30_000 });
    if (apply.code !== 0) {
      throw new Error(`failed to apply transport compatibility patch: ${apply.stderr.trim().slice(-800)}`);
    }
    return { path: patchPath, sha256, state: 'applied' };
  }
  const reverse = await run('git', ['-C', repo, 'apply', '--reverse', '--check', patchPath], { timeoutMs: 30_000 });
  if (reverse.code === 0) return { path: patchPath, sha256, state: 'already-applied' };
  throw new Error(
    'Transport compatibility patch does not apply cleanly (official checkout changed?); '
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

export async function startAdapter({ evidenceDir, runRoot, artifactSubdir = 'adapter-artifacts' }) {
  const artifactDir = join(evidenceDir, artifactSubdir);
  const child = spawn(process.execPath, [
    ADAPTER_ENTRY,
    '--port', '0',
    '--run-id', `subset-${Date.now().toString(36)}`,
    '--run-root', runRoot,
    '--artifact-dir', artifactDir,
  ], {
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

export async function readAllResults(resultsDir) {
  const path = join(resultsDir, 'all_results.json');
  if (!existsSync(path)) return null;
  return { path, data: JSON.parse(await readFile(path, 'utf8')) };
}
