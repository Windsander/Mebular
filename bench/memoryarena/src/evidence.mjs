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
  return output;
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
      output[key] = sanitizeEvidenceValue(entry, { repoRoot });
    }
    return output;
  }
  return value;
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
