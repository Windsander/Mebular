// Provider-neutral smoke configuration for the official Phys runner.
//
// The MemoryArena harness speaks the OpenAI chat-completions protocol, but the
// endpoint does not have to be OpenAI. Callers can point the task agent and the
// judge at separate OpenAI-compatible endpoints (for example a local UniGate
// gateway in front of an internal model).
//
// Scope is explicit:
//   - official (default): the official judge path. Only the explicit
//     MEMORYARENA_OFFICIAL_* endpoint variables are honored; OPENAI_BASE_URL is
//     rejected so a gateway cannot be stamped as official by accident.
//     Evidence is written under official-phys-smoke/.
//   - internal: an internal/unofficial judge such as an internal model. It may
//     fall back to OPENAI_* for an OpenAI-compatible gateway. Evidence is
//     written under internal-run/ and is always labeled `official: false`.
//
// API keys are never copied into evidence, and every child process receives a
// credential-scrubbed environment before exactly one role key is injected.

import { realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, '..', '..', '..');

export const OFFICIAL_EVIDENCE_DIR = join(
  REPO_ROOT, 'docs', 'quality', '0.3.8-memoryarena', 'official-phys-smoke',
);
export const INTERNAL_EVIDENCE_DIR = join(
  REPO_ROOT, 'docs', 'quality', '0.3.8-memoryarena', 'internal-run',
);

export const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_AGENT_MODEL = 'gpt-5-mini';
export const DEFAULT_JUDGE_MODEL = 'gpt-5-mini';

export const SCOPES = ['official', 'internal'];

// Provider-neutral overrides. These are internal-scope only: allowing them in
// official scope would let an internal endpoint be stamped as an official run.
const INTERNAL_ONLY_VARS = [
  'MEMORYARENA_AGENT_BASE_URL',
  'MEMORYARENA_AGENT_API_KEY',
  'MEMORYARENA_JUDGE_BASE_URL',
  'MEMORYARENA_JUDGE_API_KEY',
];

function argValue(argv, name) {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === name) return argv[index + 1];
    if (token.startsWith(`${name}=`)) return token.slice(name.length + 1);
  }
  return undefined;
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return '';
}

function normalizeBaseUrl(value) {
  return String(value).trim().replace(/\/+$/, '');
}

/** Coarse provider label; never includes credentials. */
export function providerLabel(baseUrl) {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === 'api.openai.com') return 'openai';
    return 'openai-compatible';
  } catch {
    return 'openai-compatible';
  }
}

/**
 * Credential-free endpoint label (origin + path, no userinfo/query/hash).
 * Used for evidence so a run is reproducible without leaking a key.
 */
export function safeEndpointLabel(baseUrl) {
  try {
    const url = new URL(baseUrl);
    const path = url.pathname.replace(/\/+$/, '');
    return `${url.origin}${path}`;
  } catch {
    return '<invalid-base-url>';
  }
}

/**
 * Evidence-safe description of one model role. Deliberately drops apiKey.
 */
export function describeModel(role) {
  return {
    model: role.model,
    provider: providerLabel(role.baseUrl),
    endpoint: safeEndpointLabel(role.baseUrl),
  };
}

function canonicalPath(path) {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    if (parent === absolute) return absolute;
    return join(canonicalPath(parent), basename(absolute));
  }
}

/** True when `directory` (or a symlink target) is inside the official evidence dir. */
export function isOfficialEvidenceDir(directory) {
  const official = canonicalPath(OFFICIAL_EVIDENCE_DIR);
  for (const candidate of new Set([resolve(directory), canonicalPath(directory)])) {
    const rel = relative(official, candidate);
    if (rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'))) return true;
  }
  return false;
}

/** Remove every model credential before handing the env to a child. */
export function sanitizedBaseEnv(env = process.env) {
  const output = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.endsWith('_API_KEY') || key === 'OPENAI_API_KEY' || key === 'UNIGATE_CLIENT_KEY') continue;
    output[key] = value;
  }
  return output;
}

/** Adapter (and therefore the real Mebular runtime child) gets no model keys. */
export function adapterEnv(env = process.env, overrides = {}) {
  return { ...sanitizedBaseEnv(env), ...overrides };
}

/**
 * Environment for one harness role: scrubbed base plus only that role's
 * key/base. The other role's key is never present.
 */
export function roleEnv(config, role, env = process.env) {
  if (role !== 'agent' && role !== 'judge') {
    throw new Error(`Unknown model role "${role}"`);
  }
  const model = config[role];
  return {
    ...sanitizedBaseEnv(env),
    OPENAI_API_KEY: model.apiKey,
    OPENAI_BASE_URL: model.baseUrl,
  };
}

export function resolveScope({ argv = [], env = process.env } = {}) {
  const raw = firstNonEmpty(argValue(argv, '--scope'), env.MEMORYARENA_SCOPE, 'official').toLowerCase();
  if (!SCOPES.includes(raw)) {
    throw new Error(`Invalid MemoryArena scope "${raw}": expected one of ${SCOPES.join(', ')}`);
  }
  return raw;
}

export function defaultEvidenceDir(scope) {
  return scope === 'internal' ? INTERNAL_EVIDENCE_DIR : OFFICIAL_EVIDENCE_DIR;
}

export function evidenceFileName(scope) {
  return scope === 'internal' ? 'internal-phys-smoke.json' : 'official-phys-smoke.json';
}

/**
 * Fail closed instead of writing internal evidence under the official path.
 */
export function assertEvidenceDirAllowed({ scope, evidenceDir, repoRoot = REPO_ROOT }) {
  if (scope === 'internal' && isOfficialEvidenceDir(evidenceDir)) {
    throw new Error(
      `Internal scope must not write into official evidence ${relative(repoRoot, OFFICIAL_EVIDENCE_DIR)}; `
      + 'use docs/quality/0.3.8-memoryarena/internal-run/ or another directory',
    );
  }
  return resolve(evidenceDir);
}

/**
 * Resolve scope plus agent/judge model roles.
 *
 * Official scope:
 *   base: MEMORYARENA_OFFICIAL_BASE_URL -> official OpenAI default
 *   key:  MEMORYARENA_OFFICIAL_API_KEY -> OPENAI_API_KEY
 *   OPENAI_BASE_URL is rejected: a generic SDK endpoint override must not turn
 *   an internal gateway into an official run.
 *
 * Internal scope:
 *   agent base: MEMORYARENA_AGENT_BASE_URL -> OPENAI_BASE_URL -> MEMORYARENA_OFFICIAL_BASE_URL
 *   agent key:  MEMORYARENA_AGENT_API_KEY -> OPENAI_API_KEY -> MEMORYARENA_OFFICIAL_API_KEY
 *   agent model:MEMORYARENA_AGENT_MODEL -> gpt-5-mini
 *   judge base: MEMORYARENA_JUDGE_BASE_URL -> OPENAI_BASE_URL -> MEMORYARENA_OFFICIAL_BASE_URL
 *   judge key:  MEMORYARENA_JUDGE_API_KEY -> OPENAI_API_KEY -> MEMORYARENA_OFFICIAL_API_KEY
 *   judge model:MEMORYARENA_JUDGE_MODEL -> gpt-5-mini
 */
export function resolveSmokeConfig({ argv = [], env = process.env, repoRoot = REPO_ROOT, cwd = process.cwd() } = {}) {
  const scope = resolveScope({ argv, env });
  const official = scope === 'official';

  if (official) {
    const present = INTERNAL_ONLY_VARS.filter((name) => firstNonEmpty(env[name]).length > 0);
    if (present.length > 0) {
      throw new Error(
        `Official scope cannot use provider-neutral overrides (${present.join(', ')}); `
        + 'set MEMORYARENA_SCOPE=internal (or pass --scope internal) for an internal judge',
      );
    }
    if (firstNonEmpty(env.OPENAI_BASE_URL).length > 0) {
      throw new Error(
        'Official scope does not read OPENAI_BASE_URL; set MEMORYARENA_OFFICIAL_BASE_URL for an '
        + 'explicit official endpoint, or use MEMORYARENA_SCOPE=internal for a gateway/internal model',
      );
    }
  }

  const officialBaseUrl = normalizeBaseUrl(firstNonEmpty(
    env.MEMORYARENA_OFFICIAL_BASE_URL,
    DEFAULT_BASE_URL,
  ));
  const officialApiKey = firstNonEmpty(env.MEMORYARENA_OFFICIAL_API_KEY, env.OPENAI_API_KEY);
  const internalBaseUrl = normalizeBaseUrl(firstNonEmpty(
    env.OPENAI_BASE_URL,
    env.MEMORYARENA_OFFICIAL_BASE_URL,
    DEFAULT_BASE_URL,
  ));
  const internalApiKey = firstNonEmpty(env.OPENAI_API_KEY, env.MEMORYARENA_OFFICIAL_API_KEY);

  const agentBaseUrl = official
    ? officialBaseUrl
    : normalizeBaseUrl(firstNonEmpty(env.MEMORYARENA_AGENT_BASE_URL, internalBaseUrl, DEFAULT_BASE_URL));
  const judgeBaseUrl = official
    ? officialBaseUrl
    : normalizeBaseUrl(firstNonEmpty(env.MEMORYARENA_JUDGE_BASE_URL, internalBaseUrl, DEFAULT_BASE_URL));

  const agentApiKey = official
    ? officialApiKey
    : firstNonEmpty(env.MEMORYARENA_AGENT_API_KEY, internalApiKey);
  const judgeApiKey = official
    ? officialApiKey
    : firstNonEmpty(env.MEMORYARENA_JUDGE_API_KEY, internalApiKey);

  const agent = {
    role: 'agent',
    baseUrl: agentBaseUrl,
    apiKey: agentApiKey,
    model: firstNonEmpty(env.MEMORYARENA_AGENT_MODEL, DEFAULT_AGENT_MODEL),
  };
  const judge = {
    role: 'judge',
    baseUrl: judgeBaseUrl,
    apiKey: judgeApiKey,
    model: firstNonEmpty(env.MEMORYARENA_JUDGE_MODEL, DEFAULT_JUDGE_MODEL),
  };

  const resolvedEvidenceDir = resolve(
    cwd,
    firstNonEmpty(argValue(argv, '--evidence-dir'), env.MEMORYARENA_EVIDENCE_DIR, defaultEvidenceDir(scope)),
  );
  assertEvidenceDirAllowed({ scope, evidenceDir: resolvedEvidenceDir, repoRoot });

  return {
    scope,
    official,
    agent,
    judge,
    evidenceDir: resolvedEvidenceDir,
    evidenceFileName: evidenceFileName(scope),
    defaultEvidenceDir: defaultEvidenceDir(scope),
  };
}

/** Evidence header: scope labels plus key-free model descriptions. */
export function scopeEvidence(config) {
  return {
    scope: config.scope,
    official: config.official,
    agent: describeModel(config.agent),
    judge: describeModel(config.judge),
  };
}
