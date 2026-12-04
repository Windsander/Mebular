// Strict CLI and explicit task-selection validation for subset-eval.mjs.
// Selection is still resolved against the official dataset by subset_eval.py.

const VALUE_FLAGS = new Set([
  '--scope',
  '--arm',
  '--memory-arm',
  '--baseline',
  '--memory-system',
  '--candidate-mode',
  '--release-version',
  '--release-cache',
  '--base-url',
  '--judge-base-url',
  '--model',
  '--judge-model',
  '--task-manifest',
  '--repo',
  '--evidence-dir',
  '--max-papers',
  '--max-subtasks',
  '--paper',
  '--task',
  '--subtasks',
  '--paper-timeout',
  '--timeout-ms',
  '--request-timeout',
  '--request-retries',
]);
const BOOLEAN_FLAGS = new Set(['--plan-only']);
const REPEATABLE_FLAGS = new Set(['--paper', '--task']);

/** Reject unknown flags, missing values and ambiguous duplicate singleton flags. */
export function validateSubsetEvalArgs(argv) {
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== 'string' || !token.startsWith('--') || token === '--') {
      throw new Error(`Unexpected positional argument: ${String(token)}`);
    }
    const equals = token.indexOf('=');
    const name = equals === -1 ? token : token.slice(0, equals);
    const inlineValue = equals === -1 ? undefined : token.slice(equals + 1);
    if (BOOLEAN_FLAGS.has(name)) {
      if (inlineValue !== undefined) throw new Error(`${name} does not take a value`);
      continue;
    }
    if (!VALUE_FLAGS.has(name)) throw new Error(`Unknown CLI flag: ${name}`);
    if (seen.has(name) && !REPEATABLE_FLAGS.has(name)) {
      throw new Error(`Duplicate CLI flag: ${name}`);
    }
    seen.add(name);
    let value = inlineValue;
    if (value === undefined) {
      value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`Missing value for ${name}`);
      }
      index += 1;
    }
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error(`Empty value for ${name}`);
    }
  }
  return true;
}

function validateSubtaskText(raw, label) {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${label} must be a non-negative integer, got "${raw}"`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new Error(`${label} is too large: ${raw}`);
  return value;
}

/** Validate repeatable/comma-separated paper:subtask selectors before startup. */
export function validateTaskSelectors(values) {
  for (const entry of values ?? []) {
    const pieces = String(entry).split(',');
    if (pieces.some((piece) => piece.trim().length === 0)) {
      throw new Error(`Invalid --task selector list: ${entry}`);
    }
    for (const piece of pieces) {
      const separator = piece.lastIndexOf(':');
      if (separator <= 0 || separator !== piece.indexOf(':')) {
        throw new Error(`Task selector must look like paper:subtask, got "${piece}"`);
      }
      const paper = piece.slice(0, separator).trim();
      const subtask = piece.slice(separator + 1).trim();
      if (!paper) throw new Error(`Task selector has an empty paper: "${piece}"`);
      validateSubtaskText(subtask, `Subtask in "${piece}"`);
    }
  }
  return [...(values ?? [])];
}

/** Parse the Node --subtasks form; Python remains the range authority. */
export function parseSubtaskIndices(raw) {
  if (raw === undefined) return null;
  const pieces = String(raw).split(',').map((piece) => piece.trim());
  if (pieces.length === 0 || pieces.some((piece) => piece.length === 0)) {
    throw new Error('--subtasks must contain at least one comma-separated index');
  }
  return pieces.map((piece) => validateSubtaskText(piece, '--subtasks index'));
}

/** Evidence gate used by Node before it may read or expose all_results.json. */
export function evaluateSubsetCompletion(driverCode, manifest) {
  const plannedPapers = manifest?.subset?.papers ?? [];
  const paperResults = manifest?.papers ?? [];
  const complete = driverCode === 0
    && manifest?.status === 'completed'
    && manifest?.resultSetComplete === true
    && plannedPapers.length > 0
    && paperResults.length === plannedPapers.length
    && paperResults.every((paper) => paper.status === 'completed'
      && paper.resultLines === paper.subtask_indices?.length);
  return {
    complete,
    planned: plannedPapers.length,
    completed: paperResults.filter((paper) => paper.status === 'completed').length,
    resultSetComplete: manifest?.resultSetComplete === true,
  };
}

/** Forward explicit selectors without dropping or silently reordering them. */
export function appendTaskSelectionArgs(driverArgs, {
  taskSelectors = [],
  subtaskIndices = null,
} = {}) {
  for (const selector of taskSelectors) driverArgs.push('--task', selector);
  if (subtaskIndices !== null) {
    driverArgs.push('--subtasks', subtaskIndices.join(','));
  }
  return driverArgs;
}
