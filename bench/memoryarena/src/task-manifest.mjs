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
export const FULL_VALID_CONTEXT_POLICY_VERSION = '0.3.9-paper-context-v1';
export const FULL_VALID_RELEASE_VERSION = '0.3.9';
export const FULL_VALID_MANIFEST_PATH = 'docs/quality/0.3.9-memoryarena/full-valid-manifest.json';
export const FROZEN_FULL_VALID_COUNTS = Object.freeze({
  papers: 20,
  tasks: 86,
  primary_valid: 71,
  valid_shared_context: 9,
  invalid_or_excluded: 6,
});
export const FROZEN_FULL_VALID_CONTEXT_COUNTS = Object.freeze({
  task_local: 18,
  paper_shared: 53,
});
export const FROZEN_FULL_VALID_PLANNED_PAPERS = 19;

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
      if (task.classification !== classification) continue;
      if (classification !== 'valid') {
        rows.push(task);
        continue;
      }
      const shared = (paper.shared_background_subtasks ?? []).map(Number);
      if (task.background_empty === true && shared.length === 0) {
        throw new TaskManifestError(
          `primary task ${task.paper_name}:${task.subtask} has no official non-empty shared background`,
        );
      }
      rows.push({
        ...task,
        contextSource: task.background_empty === true ? 'paper-shared' : 'task-local',
        backgroundIndex: task.background_empty === true ? shared[0] : Number(task.subtask),
      });
    }
  }
  return rows;
}

function auditPaperSummaries(audit) {
  return (audit?.papers ?? []).map((paper) => ({
    paper_index: Number(paper.paper_index),
    paper_name: String(paper.paper_name),
    subtask_count: Number(paper.subtask_count ?? (paper.tasks ?? []).length),
    shared_background_subtasks: (paper.shared_background_subtasks ?? []).map(Number),
    primary_valid_count: (paper.tasks ?? []).filter((task) => task.classification === 'valid').length,
    primary_task_local_count: (paper.tasks ?? []).filter(
      (task) => task.classification === 'valid' && task.background_empty !== true,
    ).length,
    primary_paper_shared_count: (paper.tasks ?? []).filter(
      (task) => task.classification === 'valid' && task.background_empty === true,
    ).length,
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
  const actualNames = [];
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
    actualNames.push(entry.paper_name);
  }
  const expectedNames = expected.map((entry) => entry.paper_name);
  if (JSON.stringify(actualNames) !== JSON.stringify(expectedNames)) {
    errors.push(`${name} paper_name values do not match the audit projection`);
  }
  if (new Set(actualKeys).size !== actualKeys.length) {
    errors.push(`${name} contains duplicate paper_index:subtask rows`);
  }
  if (name === 'primary_valid' && rows.length === expected.length) {
    rows.forEach((entry, index) => {
      for (const field of ['contextSource', 'backgroundIndex']) {
        if (entry[field] !== expected[index][field]) {
          errors.push(
            `primary_valid[${index}].${field} does not match the pre-registered audit context policy`,
          );
        }
      }
    });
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
  if (manifest?.context_policy?.version !== FULL_VALID_CONTEXT_POLICY_VERSION) {
    errors.push(`context_policy.version must be ${FULL_VALID_CONTEXT_POLICY_VERSION}`);
  }
  if (manifest?.context_policy?.missing_shared_background !== 'fail-closed') {
    errors.push('context_policy.missing_shared_background must be fail-closed');
  }
  const expectedArms = ['mcp', 'immersive-runtime', 'none-control', 'bm25-official-rag'];
  if (JSON.stringify(manifest?.context_policy?.applies_to) !== JSON.stringify(expectedArms)) {
    errors.push('context_policy must apply equally to every memory arm');
  }
  if (manifest?.release_target?.version !== FULL_VALID_RELEASE_VERSION) {
    errors.push(`release_target.version must be ${FULL_VALID_RELEASE_VERSION}`);
  }
  if (manifest?.release_target?.required_for_real_run !== true) {
    errors.push('release_target.required_for_real_run must be true');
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
  if (JSON.stringify(expectedCounts) !== JSON.stringify(FROZEN_FULL_VALID_COUNTS)) {
    errors.push(
      `committed audit counts must remain ${JSON.stringify(FROZEN_FULL_VALID_COUNTS)}; `
      + 'a new benchmark version and explicit review are required for drift',
    );
  }
  for (const [field, expected] of Object.entries(expectedCounts)) {
    if (Number(manifest?.counts?.[field]) !== expected) {
      errors.push(`counts.${field} must be ${expected}`);
    }
  }
  const expectedContextCounts = {
    task_local: expectedPrimary.filter((entry) => entry.contextSource === 'task-local').length,
    paper_shared: expectedPrimary.filter((entry) => entry.contextSource === 'paper-shared').length,
  };
  if (JSON.stringify(expectedContextCounts) !== JSON.stringify(FROZEN_FULL_VALID_CONTEXT_COUNTS)) {
    errors.push(
      `committed audit context counts must remain ${JSON.stringify(FROZEN_FULL_VALID_CONTEXT_COUNTS)}`,
    );
  }
  if (JSON.stringify(manifest?.context_counts) !== JSON.stringify(expectedContextCounts)) {
    errors.push(`context_counts must be ${JSON.stringify(expectedContextCounts)}`);
  }

  const expectedPapers = auditPaperSummaries(audit);
  const plannedPapers = expectedPapers.filter((paper) => paper.primary_valid_count > 0).length;
  if (plannedPapers !== FROZEN_FULL_VALID_PLANNED_PAPERS) {
    errors.push(`committed audit must retain ${FROZEN_FULL_VALID_PLANNED_PAPERS} planned papers`);
  }
  const actualPapers = Array.isArray(manifest?.papers) ? manifest.papers : [];
  if (JSON.stringify(actualPapers) !== JSON.stringify(expectedPapers)) {
    errors.push('papers summary must match the audit per-paper counts');
  }

  if (errors.length > 0) {
    throw new TaskManifestError(errors.join('; '));
  }
  return {
    counts: expectedCounts,
    contextCounts: expectedContextCounts,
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
  const summaries = new Map(
    (manifest?.papers ?? []).map((paper) => [String(paper.paper_index), paper]),
  );
  const byPaper = new Map();
  for (const entry of manifest?.primary_valid ?? []) {
    const index = Number(entry.paper_index);
    const key = String(index);
    if (!byPaper.has(key)) {
      const summary = summaries.get(key) ?? {};
      byPaper.set(key, {
        index,
        paper_name: String(entry.paper_name),
        subtask_indices: [],
        subtask_count: Number(summary.subtask_count ?? 0),
        contextPolicy: manifest?.context_policy?.version ?? null,
        sharedBackgroundIndex: summary.shared_background_subtasks?.length
          ? Number(summary.shared_background_subtasks[0])
          : null,
        contextSources: [],
      });
    }
    byPaper.get(key).subtask_indices.push(Number(entry.subtask));
    byPaper.get(key).contextSources.push({
      subtask: Number(entry.subtask),
      contextSource: String(entry.contextSource),
      backgroundIndex: Number(entry.backgroundIndex),
    });
  }
  return [...byPaper.values()]
    .sort((left, right) => left.index - right.index)
    .map((entry) => ({
      ...entry,
      subtask_indices: [...entry.subtask_indices].sort((left, right) => left - right),
      contextSources: [...entry.contextSources].sort((left, right) => left.subtask - right.subtask),
    }));
}

export function taskSelectorsFromManifest(manifest) {
  return (manifest?.primary_valid ?? []).map(
    (entry) => `${entry.paper_name}:${Number(entry.subtask)}`,
  );
}

export async function loadFullValidManifest(path) {
  const bytes = await readFile(path);
  return {
    manifest: JSON.parse(bytes.toString('utf8')),
    manifestSha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

export async function loadAndValidateFullValidManifest(manifestPath, auditPath) {
  const loaded = await loadFullValidManifest(manifestPath);
  const { manifest, manifestSha256 } = loaded;
  const auditBytes = await readFile(auditPath);
  const audit = JSON.parse(auditBytes.toString('utf8'));
  const auditSha256 = createHash('sha256').update(auditBytes).digest('hex');
  const validated = validateFullValidManifest(manifest, audit, { auditSha256 });
  return { manifest, manifestSha256, audit, auditSha256, ...validated };
}
