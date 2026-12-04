// Full-valid task manifest for MemoryArena Phys.
//
// The manifest is a pure projection of the read-only validity audit. It lists
// the primary `valid` set, keeps `valid_shared_context` in a separate bucket,
// and records the invalid tasks as exclusions. This module validates the
// committed artifact and turns it into an explicit subtask plan; it never reads
// the dataset, answers, model output or scores.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const FULL_VALID_MANIFEST_SCHEMA = 'mebular.memoryarena.full_valid_manifest.v1';
export const FULL_VALID_RULE_VERSION = '0.3.9-full-valid-v1';
export const FULL_VALID_MANIFEST_PATH = 'docs/quality/0.3.9-memoryarena/full-valid-manifest.json';

const FORBIDDEN_KEYS = new Set([
  'answer',
  'answers',
  'expectedscore',
  'expectedscores',
  'score',
  'scores',
  'gold',
  'referenceanswer',
  'referencesolution',
  'solution',
]);

function normalizeKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function findForbiddenKeys(value, path = '$', found = []) {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => findForbiddenKeys(entry, `${path}[${index}]`, found));
    return found;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      const child = `${path}.${key}`;
      if (FORBIDDEN_KEYS.has(normalizeKey(key))) found.push(child);
      findForbiddenKeys(entry, child, found);
    }
  }
  return found;
}

function taskKey(entry) {
  return `${Number(entry.paper_index)}:${Number(entry.subtask)}`;
}

function auditTaskRows(audit, classification) {
  const rows = [];
  for (const paper of audit?.papers ?? []) {
    for (const task of paper.tasks ?? []) {
      if (task.classification === classification) rows.push(task);
    }
  }
  return rows;
}

function auditPaperSummaries(audit) {
  return (audit?.papers ?? []).map((paper) => ({
    paper_index: Number(paper.paper_index),
    paper_name: String(paper.paper_name),
    subtask_count: Number(paper.subtask_count ?? (paper.tasks ?? []).length),
    primary_valid_count: (paper.tasks ?? []).filter((task) => task.classification === 'valid').length,
    valid_shared_context_count: (paper.tasks ?? []).filter((task) => task.classification === 'valid_shared_context').length,
    invalid_or_excluded_count: (paper.tasks ?? []).filter((task) => task.classification === 'invalid').length,
  })).sort((left, right) => left.paper_index - right.paper_index);
}

function assertRows(name, rows, expected, errors) {
  if (!Array.isArray(rows)) {
    errors.push(`${name} must be a list`);
    return;
  }
  const actualKeys = [];
  for (const entry of rows) {
    if (entry === null || typeof entry !== 'object') {
      errors.push(`${name} entries must be objects`);
      return;
    }
    if (entry.paper_index === undefined || entry.paper_name === undefined || entry.subtask === undefined) {
      errors.push(`${name} entries need paper_index, paper_name and subtask`);
      return;
    }
    actualKeys.push(taskKey(entry));
  }
  const expectedKeys = expected.map(taskKey);
  if (actualKeys.length !== expectedKeys.length
    || actualKeys.some((key, index) => key !== expectedKeys[index])) {
    errors.push(`${name} does not match the audit projection (got ${actualKeys.length}, expected ${expectedKeys.length})`);
  }
}

export class TaskManifestError extends Error {
  constructor(message, code = 'invalid_task_manifest') {
    super(message);
    this.name = 'TaskManifestError';
    this.code = code;
  }
}

/**
 * Validate a manifest against the committed audit.
 *
 * @param {object} manifest parsed full-valid manifest
 * @param {object} audit parsed validity audit
 * @param {{auditSha256?: string}} [options] optional sha256 of the audit file
 * @returns {{counts: object, primaryKeys: Set<string>, sharedKeys: Set<string>, excludedKeys: Set<string>, plan: Array}}
 */
export function validateFullValidManifest(manifest, audit, { auditSha256 } = {}) {
  const errors = [];
  if (manifest?.schema !== FULL_VALID_MANIFEST_SCHEMA) {
    errors.push(`schema must be ${FULL_VALID_MANIFEST_SCHEMA}`);
  }
  if (manifest?.rule_version !== FULL_VALID_RULE_VERSION) {
    errors.push(`rule_version must be ${FULL_VALID_RULE_VERSION}`);
  }

  const dataset = audit?.dataset ?? {};
  for (const field of ['name', 'config', 'split', 'revision', 'sha256']) {
    if (manifest?.dataset?.[field] !== dataset[field]) {
      errors.push(`dataset.${field} must match the audit`);
    }
  }
  if (!manifest?.dataset?.sha256) errors.push('dataset.sha256 must be pinned');
  if (!manifest?.audit?.sha256) errors.push('audit.sha256 must be pinned');
  if (auditSha256 !== undefined && manifest?.audit?.sha256 !== auditSha256) {
    errors.push('audit.sha256 does not match the supplied audit file');
  }

  const forbidden = findForbiddenKeys(manifest);
  if (forbidden.length > 0) {
    errors.push(`forbidden answer/score keys present: ${forbidden.join(', ')}`);
  }

  const expectedPrimary = auditTaskRows(audit, 'valid');
  const expectedShared = auditTaskRows(audit, 'valid_shared_context');
  const expectedExcluded = auditTaskRows(audit, 'invalid');

  assertRows('primary_valid', manifest?.primary_valid, expectedPrimary, errors);
  assertRows('valid_shared_context', manifest?.valid_shared_context, expectedShared, errors);
  assertRows('invalid_or_excluded', manifest?.invalid_or_excluded, expectedExcluded, errors);

  const primaryKeys = new Set(expectedPrimary.map(taskKey));
  const sharedKeys = new Set(expectedShared.map(taskKey));
  const excludedKeys = new Set(expectedExcluded.map(taskKey));
  for (const key of primaryKeys) {
    if (sharedKeys.has(key)) errors.push(`shared task ${key} leaked into primary_valid`);
    if (excludedKeys.has(key)) errors.push(`invalid task ${key} leaked into primary_valid`);
  }
  for (const key of sharedKeys) {
    if (excludedKeys.has(key)) errors.push(`task ${key} is both shared-context and invalid`);
  }

  const allAuditKeys = new Set(
    (audit?.papers ?? []).flatMap((paper) => (paper.tasks ?? []).map(taskKey)),
  );
  const union = new Set([...primaryKeys, ...sharedKeys, ...excludedKeys]);
  if (union.size !== allAuditKeys.size || [...allAuditKeys].some((key) => !union.has(key))) {
    errors.push('manifest tasks do not cover the audit exactly once');
  }

  const expectedCounts = {
    papers: Number(dataset.paper_count ?? 0),
    tasks: Number(dataset.task_count ?? 0),
    primary_valid: expectedPrimary.length,
    valid_shared_context: expectedShared.length,
    invalid_or_excluded: expectedExcluded.length,
  };
  for (const [field, expected] of Object.entries(expectedCounts)) {
    if (Number(manifest?.counts?.[field]) !== expected) {
      errors.push(`counts.${field} must be ${expected}`);
    }
  }

  const expectedPapers = auditPaperSummaries(audit);
  const actualPapers = Array.isArray(manifest?.papers) ? manifest.papers : [];
  if (JSON.stringify(actualPapers) !== JSON.stringify(expectedPapers)) {
    errors.push('papers summary must match the audit per-paper counts');
  }

  if (errors.length > 0) {
    throw new TaskManifestError(errors.join('; '));
  }
  return {
    counts: expectedCounts,
    primaryKeys,
    sharedKeys,
    excludedKeys,
    forbiddenKeys: forbidden,
    plan: manifestToPlan(manifest),
  };
}

/**
 * Group the primary set into planner entries, preserving manifest order.
 */
export function manifestToPlan(manifest) {
  const totals = new Map(
    (manifest?.papers ?? []).map((paper) => [String(paper.paper_index), Number(paper.subtask_count)]),
  );
  const byPaper = new Map();
  for (const entry of manifest?.primary_valid ?? []) {
    const index = Number(entry.paper_index);
    const key = String(index);
    if (!byPaper.has(key)) {
      byPaper.set(key, {
        index,
        paper_name: String(entry.paper_name),
        subtask_indices: [],
        subtask_count: totals.get(key) ?? 0,
      });
    }
    byPaper.get(key).subtask_indices.push(Number(entry.subtask));
  }
  return [...byPaper.values()]
    .sort((left, right) => left.index - right.index)
    .map((entry) => ({
      ...entry,
      subtask_indices: [...entry.subtask_indices].sort((left, right) => left - right),
    }));
}

export function taskSelectorsFromManifest(manifest) {
  return (manifest?.primary_valid ?? []).map(
    (entry) => `${entry.paper_name}:${Number(entry.subtask)}`,
  );
}

export async function loadFullValidManifest(path) {
  const bytes = await readFile(path);
  return JSON.parse(bytes.toString('utf8'));
}

export async function loadAndValidateFullValidManifest(manifestPath, auditPath) {
  const manifest = await loadFullValidManifest(manifestPath);
  const auditBytes = await readFile(auditPath);
  const audit = JSON.parse(auditBytes.toString('utf8'));
  const auditSha256 = createHash('sha256').update(auditBytes).digest('hex');
  const validated = validateFullValidManifest(manifest, audit, { auditSha256 });
  return { manifest, audit, auditSha256, ...validated };
}
