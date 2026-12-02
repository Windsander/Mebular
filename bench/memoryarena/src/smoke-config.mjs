// Provider-neutral smoke configuration for the official Phys runner.
//
// The MemoryArena harness speaks the OpenAI chat-completions protocol, but the
// endpoint does not have to be OpenAI. Callers can point the task agent and the
// judge at separate OpenAI-compatible endpoints (for example a local UniGate
// gateway in front of MiMo).
//
// Scope is explicit:
//   - official (default): the official judge path. Only the legacy OpenAI env
//     chain is honored, and evidence is written under official-phys-smoke/.
//   - internal: an internal/unofficial judge such as MiMo. Evidence is written
//     under internal-mimo/ and is always labeled `official: false`.
//
// API keys are never copied into evidence. `describeModel` only exposes the
// model name, a coarse provider label, and a credential-free endpoint label.

import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, '..', '..', '..');

export const OFFICIAL_EVIDENCE_DIR = join(
  REPO_ROOT, 'docs', 'quality', '0.3.8-memoryarena', 'official-phys-smoke',
);
export const INTERNAL_EVIDENCE_DIR = join(
  REPO_ROOT, 'docs', 'quality', '0.3.8-memoryarena', 'internal-mimo',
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

/** True when `directory` is the official evidence directory or inside it. */
export function isOfficialEvidenceDir(directory) {
  const rel = relative(resolve(OFFICIAL_EVIDENCE_DIR), resolve(directory));
  if (rel === '') return true;
  return !rel.startsWith('..') && !rel.startsWith('/');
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
      + 'use docs/quality/0.3.8-memoryarena/internal-mimo/ or another directory',
    );
  }
  return resolve(evidenceDir);
}

/**
 * Resolve scope plus agent/judge model roles.
 *
 * Fallback chain (internal scope):
 *   agent base: MEMORYARENA_AGENT_BASE_URL -> OPENAI_BASE_URL -> MEMORYARENA_OFFICIAL_BASE_URL
 *   agent key:  MEMORYARENA_AGENT_API_KEY -> OPENAI_API_KEY -> MEMORYARENA_OFFICIAL_API_KEY
 *   agent model:MEMORYARENA_AGENT_MODEL -> gpt-5-mini
 *   judge base: MEMORYARENA_JUDGE_BASE_URL -> OPENAI_BASE_URL -> MEMORYARENA_OFFICIAL_BASE_URL
 *   judge key:  MEMORYARENA_JUDGE_API_KEY -> OPENAI_API_KEY -> MEMORYARENA_OFFICIAL_API_KEY
 *   judge model:MEMORYARENA_JUDGE_MODEL -> gpt-5-mini
 *
 * Official scope keeps the previous behavior and ignores the provider-neutral
 * variables. Setting one while scope is official is an error, not a silent
 * downgrade.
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
  }

  const sharedBaseUrl = normalizeBaseUrl(firstNonEmpty(
    env.OPENAI_BASE_URL,
    env.MEMORYARENA_OFFICIAL_BASE_URL,
    DEFAULT_BASE_URL,
  ));
  const sharedApiKey = firstNonEmpty(env.OPENAI_API_KEY, env.MEMORYARENA_OFFICIAL_API_KEY);

  const agentBaseUrl = official
    ? sharedBaseUrl
    : normalizeBaseUrl(firstNonEmpty(env.MEMORYARENA_AGENT_BASE_URL, sharedBaseUrl, DEFAULT_BASE_URL));
  const judgeBaseUrl = official
    ? sharedBaseUrl
    : normalizeBaseUrl(firstNonEmpty(env.MEMORYARENA_JUDGE_BASE_URL, sharedBaseUrl, DEFAULT_BASE_URL));

  const agentApiKey = official
    ? sharedApiKey
    : firstNonEmpty(env.MEMORYARENA_AGENT_API_KEY, sharedApiKey);
  const judgeApiKey = official
    ? sharedApiKey
    : firstNonEmpty(env.MEMORYARENA_JUDGE_API_KEY, sharedApiKey);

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
