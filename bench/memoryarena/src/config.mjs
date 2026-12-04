// MemoryArena adapter configuration.
//
// The adapter is an independent Node process. It never imports @mebular/core
// into the HTTP process: every memory operation is delegated to a real
// `mebular mcp` child process over stdio.

import { randomBytes } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

import {
  BENCH_REPO_ROOT,
  DEFAULT_RELEASE_VERSION,
  validateReleaseVersion,
} from './release-target.mjs';

export const REPO_ROOT = BENCH_REPO_ROOT;

export const ADAPTER_VERSION = '0.1.0';
export const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

/**
 * Benchmark-only candidate transport. `none` preserves the MCP-era behavior
 * (chunks only, heuristic extraction). `episode`/`host` sends each official
 * `/memory/add` chunk unchanged as a host episode candidate, so the sidecar
 * stores the official memory entry instead of trying to fact-extract math text.
 */
export const CANDIDATE_MODES = ['none', 'episode', 'host'];
export const DEFAULT_CANDIDATE_MODE = 'none';

export function resolveCandidateMode(raw, fallback = DEFAULT_CANDIDATE_MODE) {
  const value = String(raw ?? '').trim().toLowerCase();
  const mode = value.length > 0 ? value : fallback;
  if (!CANDIDATE_MODES.includes(mode)) {
    throw new Error(`Unknown candidate mode "${mode}": expected one of ${CANDIDATE_MODES.join(', ')}`);
  }
  return mode;
}

function valueOf(argv, name) {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === name) return argv[index + 1];
    if (token.startsWith(`${name}=`)) return token.slice(name.length + 1);
  }
  return undefined;
}

function hasFlag(argv, name) {
  return argv.includes(name);
}

function boolValue(raw, fallback) {
  if (raw === undefined) return fallback;
  return raw === true || raw === 'true' || raw === '1' || raw === 'yes';
}

function intValue(raw, fallback) {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && Number.isInteger(value) ? value : fallback;
}

function absolutePath(value, base) {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  return isAbsolute(value) ? value : resolve(base, value);
}

function splitSystemNames(raw) {
  return String(raw ?? 'mebular')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function resolveConfig({ argv = [], env = process.env, cwd = process.cwd() } = {}) {
  const runId = String(
    valueOf(argv, '--run-id')
      ?? env.MEMORYARENA_RUN_ID
      ?? `run-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`,
  ).trim();
  if (runId.length === 0 || !/^[A-Za-z0-9._:-]{1,160}$/.test(runId)) {
    throw new Error('Invalid run id: use 1-160 characters from [A-Za-z0-9._:-]');
  }

  const runRoot = absolutePath(
    valueOf(argv, '--run-root') ?? env.MEMORYARENA_RUN_ROOT,
    cwd,
  ) ?? join(tmpdir(), 'mebular-memoryarena');
  const runDir = join(runRoot, runId);
  const artifactDir = absolutePath(
    valueOf(argv, '--artifact-dir') ?? env.MEMORYARENA_ARTIFACT_DIR,
    cwd,
  ) ?? join(REPO_ROOT, '.memoryarena', 'artifacts', runId);

  const host = String(
    valueOf(argv, '--host') ?? env.MEMORYARENA_HOST ?? '127.0.0.1',
  ).trim();
  const defaultPort = intValue(env.MEMORYARENA_PORT, 8000);
  const port = intValue(valueOf(argv, '--port'), defaultPort);

  // Formal runtime selection is always an exact published release. The
  // explicit runtime entry is test-only and still has to live inside the
  // verified release install directory (see release-target.mjs).
  const releaseVersion = validateReleaseVersion(
    valueOf(argv, '--release-version')
      ?? env.MEMORYARENA_RELEASE_VERSION
      ?? DEFAULT_RELEASE_VERSION,
  );
  const releaseCache = absolutePath(
    valueOf(argv, '--release-cache') ?? env.MEMORYARENA_RELEASE_CACHE,
    cwd,
  );
  const runtimeEntry = absolutePath(
    valueOf(argv, '--runtime-entry') ?? env.MEMORYARENA_RUNTIME_ENTRY,
    cwd,
  );

  const candidateMode = resolveCandidateMode(
    valueOf(argv, '--candidate-mode') ?? env.MEMORYARENA_CANDIDATE_MODE,
  );

  return {
    runId,
    runRoot,
    runDir,
    artifactDir,
    host,
    port,
    candidateMode,
    keepData: hasFlag(argv, '--keep-data') || boolValue(env.MEMORYARENA_KEEP_DATA, false),
    releaseVersion,
    releaseCache,
    runtimeEntry,
    runtimeTimeoutMs: intValue(env.MEMORYARENA_RUNTIME_TIMEOUT_MS, 30_000),
    shutdownTimeoutMs: intValue(env.MEMORYARENA_SHUTDOWN_TIMEOUT_MS, 5_000),
    maxBodyBytes: intValue(env.MEMORYARENA_MAX_BODY_BYTES, 8 * 1024 * 1024),
    maxMemories: Math.max(1, Math.min(50, intValue(env.MEMORYARENA_MAX_MEMORIES, 8))),
    maxPromptChars: Math.max(1_000, intValue(env.MEMORYARENA_MAX_PROMPT_CHARS, 16_000)),
    maxSearchTerms: Math.max(1, Math.min(24, intValue(env.MEMORYARENA_MAX_SEARCH_TERMS, 8))),
    supportedSystems: new Set(splitSystemNames(env.MEMORYARENA_SYSTEM_NAMES)),
    protocolVersion: env.MEMORYARENA_MCP_PROTOCOL_VERSION ?? DEFAULT_PROTOCOL_VERSION,
    logRequests: boolValue(env.MEMORYARENA_LOG_REQUESTS, true),
  };
}

export function runtimePaths(runDir) {
  const runtimeHome = join(runDir, 'runtime-home');
  return {
    runtimeHome,
    storagePath: join(runtimeHome, 'store.jsonl'),
    configPath: join(runtimeHome, 'config.json'),
  };
}
