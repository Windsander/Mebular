// Evidence path hygiene.
//
// Committed benchmark evidence must not contain the maintainer's home
// directory or temporary absolute paths. This module centralizes the
// redaction used by both smoke scripts and the repository check.

import { readdir, readFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

export const FORBIDDEN_EVIDENCE_FRAGMENTS = [
  '/Users/',
  '/private/var/',
  '/var/folders/',
  '/tmp/',
];

const PATH_PATTERNS = [
  [/\/Users\/[^\s"'`<>]+/g, '<user-path>'],
  [/\/private\/var\/[^\s"'`<>]+/g, '<temp-path>'],
  [/\/var\/folders\/[^\s"'`<>]+/g, '<temp-path>'],
  [/\/tmp\/[^\s"'`<>]+/g, '<temp-path>'],
];

/**
 * Keys whose values are credentials or credential locations. Match complete
 * key names so legitimate metrics such as `tokens` / `tokenBudget` /
 * `estimatedTokens` are not redacted.
 */
const TOKEN_KEY_RE = /^(?:authorization|proxy-authorization|bindingToken|binding_token|token|accessToken|access_token|refreshToken|refresh_token|idToken|id_token|capabilityToken|capability_token|hostToken|host_token|tokenFile|token_file|apiKey|api_key|secret|password)$/i;

/** Token-like values embedded in free-form strings (logs, JSONL lines). */
const TOKEN_VALUE_PATTERNS = [
  [/\bobt_[A-Za-z0-9._~+/=-]{8,}/g, '<redacted-token>'],
  [/\btok_[A-Za-z0-9._~+/=-]{8,}/g, '<redacted-token>'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, '<redacted-token>'],
  [/\bbindingToken\b/gi, 'binding token field'],
  [/\bauthorization\b/gi, 'credential header'],
  [/\b(?:host|capability)-token\b/gi, '<redacted-token-file>'],
  [/\b(?:access_token|refresh_token|capability_token|host_token|binding_token)\s*=\s*[^\s&"'`<>]+/gi, '<redacted-token>'],
  [/"(?:authorization|bindingToken|binding_token|token|accessToken|access_token|refreshToken|refresh_token|capabilityToken|capability_token|hostToken|host_token|tokenFile|token_file|apiKey|api_key|secret|password)"\s*:/gi, '"redactedCredential":'],
];

/** Patterns that must never appear in committed evidence after sanitizing. */
const FORBIDDEN_TOKEN_PATTERNS = [
  [/\bbindingToken\b/i, 'bindingToken'],
  [/\bobt_[A-Za-z0-9._~+/=-]{8,}/, 'obt_ token'],
  [/\bhost-token\b/i, 'host-token'],
  [/\bcapability-token\b/i, 'capability-token'],
  [/\bauthorization\b/i, 'authorization'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i, 'Bearer token'],
  [/\btok_[A-Za-z0-9._~+/=-]{8,}/, 'tok_ token'],
  [/"(?:authorization|bindingToken|binding_token|token|accessToken|access_token|refreshToken|refresh_token|capabilityToken|capability_token|hostToken|host_token|tokenFile|token_file|apiKey|api_key|secret|password)"\s*:/i, 'credential key'],
];

function redactTokenText(text) {
  let output = text;
  for (const [pattern, replacement] of TOKEN_VALUE_PATTERNS) {
    output = output.replace(pattern, replacement);
  }
  return output;
}

/** Repo-relative label for a path, or a fixed placeholder when external. */
export function evidencePathLabel(path, repoRoot) {
  const rel = relative(repoRoot, path);
  if (rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)) return rel;
  return '<external-path>';
}

/** Redact absolute path fragments from free-form text (logs, stderr). */
export function sanitizeEvidenceText(text, { repoRoot } = {}) {
  let output = String(text ?? '');
  if (repoRoot) output = output.split(repoRoot).join('<repo>');
  for (const [pattern, replacement] of PATH_PATTERNS) {
    output = output.replace(pattern, replacement);
  }
  // A diagnostic may mention the forbidden fragment itself ("contains /Users/")
  // without a path suffix; scrub the bare marker too.
  for (const fragment of FORBIDDEN_EVIDENCE_FRAGMENTS) {
    output = output.split(fragment).join('<local-path>');
  }
  return redactTokenText(output);
}

/** Replace known secret values (API keys) anywhere in free-form text. */
export function redactSecrets(text, secrets = []) {
  let output = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 4) continue;
    output = output.split(secret).join('<redacted>');
  }
  return output;
}

/** Recursively redact absolute path fragments from JSON-like evidence. */
export function sanitizeEvidenceValue(value, { repoRoot } = {}) {
  if (typeof value === 'string') return sanitizeEvidenceText(value, { repoRoot });
  if (Array.isArray(value)) return value.map((entry) => sanitizeEvidenceValue(entry, { repoRoot }));
  if (value !== null && typeof value === 'object') {
    const output = {};
    for (const [key, entry] of Object.entries(value)) {
      // Credential keys are omitted entirely: keeping even a redacted
      // `bindingToken` key would still put a token field name into evidence.
      if (TOKEN_KEY_RE.test(key)) continue;
      output[key] = sanitizeEvidenceValue(entry, { repoRoot });
    }
    return output;
  }
  return value;
}

/**
 * Fail when committed evidence contains credentials or credential-like values.
 * This is deliberately broader than the path hygiene check: TTL-scoped tokens
 * (for example sidecar `bindingToken` values) are still credentials.
 */
export async function assertNoTokenEvidence(directory) {
  const files = await walk(directory);
  const hits = [];
  for (const path of files) {
    const text = await readFile(path, 'utf8');
    for (const [pattern, label] of FORBIDDEN_TOKEN_PATTERNS) {
      const match = pattern.exec(text);
      if (!match) continue;
      const line = text.slice(0, match.index).split('\n').length;
      hits.push(`${relative(directory, path)}:${line} contains ${label}`);
    }
  }
  if (hits.length > 0) {
    throw new Error(`evidence token hygiene failed:\n${hits.join('\n')}`);
  }
  return { files: files.length };
}

async function walk(directory, files = []) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await walk(path, files);
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

/**
 * Fail when committed evidence contains an absolute local path.
 * Returns the scanned file count so callers can log it.
 */
export async function assertEvidenceHygiene(directory) {
  const files = await walk(directory);
  const hits = [];
  for (const path of files) {
    const text = await readFile(path, 'utf8');
    for (const fragment of FORBIDDEN_EVIDENCE_FRAGMENTS) {
      const index = text.indexOf(fragment);
      if (index < 0) continue;
      const line = text.slice(0, index).split('\n').length;
      hits.push(`${relative(directory, path)}:${line} contains ${fragment}`);
    }
  }
  if (hits.length > 0) {
    throw new Error(`evidence hygiene failed:\n${hits.join('\n')}`);
  }
  return { files: files.length };
}
