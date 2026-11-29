#!/usr/bin/env node
/**
 * Acceptance matrix reader/validator.
 *
 * Source of truth for the 18 gate scenarios is mobile/docs/QUALITY.md.
 * The per-version matrix lives at mobile/docs/quality/<version>/matrix.md.
 *
 * A `pass` row is only accepted when its Evidence cell contains at least one
 * Markdown link. Relative links must point at a non-empty file inside the
 * version evidence directory; external links must be specific https URLs.
 * A `pass` backed by a directory, a README, the matrix itself, a placeholder
 * host, or an insecure URL is rejected.
 *
 * Usage:
 *   node scripts/acceptance-matrix.mjs [--version 0.4.0] [--strict] [--json]
 *   node scripts/acceptance-matrix.mjs --version 0.5.0 --init
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const STATUSES = ['pass', 'fail', 'pending'];
export const MATRIX_ROW_COUNT = 18;

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_MOBILE_ROOT = resolve(SCRIPT_DIR, '..');
const PLACEHOLDER_HOSTS = new Set([
  'example.com',
  'example.net',
  'example.org',
  'localhost',
  '127.0.0.1',
  '::1',
]);

function plain(value) {
  return String(value ?? '')
    .replace(/[*`]/g, '')
    .trim();
}

function normalizedHeader(value) {
  return plain(value).replace(/\s+/g, ' ').toLowerCase();
}

function normalizedScenario(value) {
  return plain(value).replace(/\s+/g, ' ').toLowerCase();
}

function escapeCell(value) {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

export function splitTableRow(line) {
  const trimmed = String(line).trim();
  if (!trimmed.startsWith('|')) return null;

  const inner = trimmed.endsWith('|')
    ? trimmed.slice(1, -1)
    : trimmed.slice(1);
  const cells = [];
  let current = '';
  let escaped = false;

  for (const character of inner) {
    if (escaped) {
      current += character;
      escaped = false;
      continue;
    }
    if (character === '\\') {
      current += character;
      escaped = true;
      continue;
    }
    if (character === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += character;
  }
  cells.push(current.trim());
  return cells.map((cell) => cell.replace(/\\\|/g, '|'));
}

function isSeparator(cells) {
  return Boolean(cells) && cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

export function extractTable(markdown, requiredHeaders) {
  const lines = String(markdown).split(/\r?\n/);

  for (let index = 0; index < lines.length - 1; index += 1) {
    if (!lines[index].trim().startsWith('|')) continue;
    const header = splitTableRow(lines[index]);
    if (!header) continue;

    const headers = header.map(normalizedHeader);
    if (!requiredHeaders.every((required) => headers.includes(required))) continue;

    const separator = splitTableRow(lines[index + 1]);
    if (!isSeparator(separator)) continue;

    const rows = [];
    let cursor = index + 2;
    for (; cursor < lines.length && lines[cursor].trim().startsWith('|'); cursor += 1) {
      const cells = splitTableRow(lines[cursor]);
      if (!cells || isSeparator(cells)) continue;
      rows.push(cells);
    }

    return { headers, rows, line: index + 1 };
  }

  return null;
}

export function parseQualityRows(markdown) {
  const table = extractTable(markdown, ['#', 'scenario', 'pass criteria', 'evidence']);
  if (!table) {
    throw new Error('QUALITY.md does not contain the acceptance matrix table');
  }

  const index = Object.fromEntries(table.headers.map((header, position) => [header, position]));
  return table.rows.map((cells) => ({
    number: Number(plain(cells[index['#']])),
    scenario: plain(cells[index.scenario]),
    criteria: plain(cells[index['pass criteria']]),
    evidence: plain(cells[index.evidence]),
  }));
}

export function parseMatrixRows(markdown) {
  const table = extractTable(markdown, ['#', 'scenario', 'status', 'evidence']);
  if (!table) {
    throw new Error('matrix.md does not contain a table with #, Scenario, Status and Evidence columns');
  }

  const index = Object.fromEntries(table.headers.map((header, position) => [header, position]));
  const hasNotes = table.headers.includes('notes');

  return table.rows.map((cells) => ({
    number: Number(plain(cells[index['#']])),
    scenario: plain(cells[index.scenario]),
    status: plain(cells[index.status]).toLowerCase(),
    evidence: plain(cells[index.evidence]),
    notes: hasNotes ? plain(cells[index.notes]) : '',
  }));
}

export function parseEvidenceLinks(cell) {
  const links = [];
  const pattern = /\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/g;
  let match;
  while ((match = pattern.exec(String(cell ?? ''))) !== null) {
    links.push({ text: match[1].trim(), target: match[2].trim() });
  }
  return links;
}

function validateEvidenceLink({ link, rowNumber, matrixDir }) {
  const errors = [];
  const target = link.target;

  if (!link.text) {
    errors.push({
      code: 'empty_evidence_link_text',
      row: rowNumber,
      message: `row ${rowNumber}: evidence link ${target} has no label`,
    });
  }

  if (/^https?:\/\//i.test(target)) {
    let url;
    try {
      url = new URL(target);
    } catch {
      errors.push({
        code: 'invalid_evidence_url',
        row: rowNumber,
        message: `row ${rowNumber}: evidence URL is invalid: ${target}`,
      });
      return errors;
    }

    if (url.protocol !== 'https:') {
      errors.push({
        code: 'insecure_evidence_url',
        row: rowNumber,
        message: `row ${rowNumber}: evidence URL must use https: ${target}`,
      });
    }
    if (PLACEHOLDER_HOSTS.has(url.hostname.toLowerCase()) || url.hostname.endsWith('.example')) {
      errors.push({
        code: 'placeholder_evidence_url',
        row: rowNumber,
        message: `row ${rowNumber}: evidence URL uses a placeholder host: ${target}`,
      });
    }
    if (url.pathname === '/' || url.pathname === '') {
      errors.push({
        code: 'unspecific_evidence_url',
        row: rowNumber,
        message: `row ${rowNumber}: evidence URL must point at a specific artifact, not a site root: ${target}`,
      });
    }
    return errors;
  }

  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
    errors.push({
      code: 'unsupported_evidence_scheme',
      row: rowNumber,
      message: `row ${rowNumber}: unsupported evidence link scheme: ${target}`,
    });
    return errors;
  }

  let decoded;
  try {
    decoded = decodeURIComponent(target.split('#')[0].split('?')[0]);
  } catch {
    errors.push({
      code: 'invalid_evidence_path',
      row: rowNumber,
      message: `row ${rowNumber}: evidence path is not valid URI encoding: ${target}`,
    });
    return errors;
  }

  if (!decoded) {
    errors.push({
      code: 'empty_evidence_path',
      row: rowNumber,
      message: `row ${rowNumber}: evidence path is empty`,
    });
    return errors;
  }

  if (isAbsolute(decoded) || /^[a-z]:[\\/]/i.test(decoded)) {
    errors.push({
      code: 'absolute_evidence_path',
      row: rowNumber,
      message: `row ${rowNumber}: evidence path must be relative to matrix.md: ${target}`,
    });
    return errors;
  }

  const resolved = resolve(matrixDir, decoded);
  const relativeToVersion = relative(matrixDir, resolved);
  if (
    relativeToVersion === '' ||
    relativeToVersion === '..' ||
    relativeToVersion.startsWith(`..${sep}`) ||
    isAbsolute(relativeToVersion)
  ) {
    errors.push({
      code: 'evidence_outside_version_dir',
      row: rowNumber,
      message: `row ${rowNumber}: evidence file must live inside ${matrixDir}: ${target}`,
    });
    return errors;
  }

  const lowerBase = basename(resolved).toLowerCase();
  if (lowerBase === 'readme.md' || lowerBase === 'matrix.md') {
    errors.push({
      code: 'placeholder_evidence_file',
      row: rowNumber,
      message: `row ${rowNumber}: ${basename(resolved)} is documentation, not gate evidence: ${target}`,
    });
    return errors;
  }

  let stat;
  try {
    stat = statSync(resolved);
  } catch {
    errors.push({
      code: 'missing_evidence_file',
      row: rowNumber,
      message: `row ${rowNumber}: evidence file does not exist: ${target}`,
    });
    return errors;
  }

  if (!stat.isFile()) {
    errors.push({
      code: 'evidence_not_file',
      row: rowNumber,
      message: `row ${rowNumber}: evidence link points at a directory: ${target}`,
    });
    return errors;
  }
  if (stat.size === 0) {
    errors.push({
      code: 'empty_evidence_file',
      row: rowNumber,
      message: `row ${rowNumber}: evidence file is empty: ${target}`,
    });
  }

  return errors;
}

export function renderMatrix({ version, rows }) {
  const lines = [
    `# Acceptance Matrix — ${version}`,
    '',
    'Status: see the table below. Every row starts pending until real evidence is linked.',
    'Source of truth: `../../QUALITY.md`.',
    '',
    '| # | Scenario | Status | Evidence | Notes |',
    '|---:|---|---|---|---|',
  ];

  for (const row of rows) {
    lines.push(
      `| ${row.number} | ${escapeCell(row.scenario)} | pending | ${escapeCell(row.evidence)} | |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

export function validateMatrixContent({
  qualityMarkdown,
  matrixMarkdown,
  matrixPath,
  strict = false,
}) {
  const errors = [];
  let qualityRows;
  let matrixRows;

  try {
    qualityRows = parseQualityRows(qualityMarkdown);
  } catch (error) {
    return {
      ok: false,
      strict,
      strictOk: false,
      overallStatus: 'invalid',
      matrixPath,
      rows: [],
      summary: { total: 0, pass: 0, fail: 0, pending: 0, passWithoutEvidence: 0 },
      errors: [{ code: 'quality_table_missing', message: error.message }],
    };
  }

  try {
    matrixRows = parseMatrixRows(matrixMarkdown);
  } catch (error) {
    return {
      ok: false,
      strict,
      strictOk: false,
      overallStatus: 'invalid',
      matrixPath,
      rows: [],
      summary: { total: 0, pass: 0, fail: 0, pending: 0, passWithoutEvidence: 0 },
      errors: [{ code: 'matrix_table_missing', message: error.message }],
    };
  }

  if (qualityRows.length !== MATRIX_ROW_COUNT) {
    errors.push({
      code: 'quality_row_count',
      message: `QUALITY.md must define ${MATRIX_ROW_COUNT} scenarios; found ${qualityRows.length}`,
    });
  }
  if (matrixRows.length !== MATRIX_ROW_COUNT) {
    errors.push({
      code: 'matrix_row_count',
      message: `matrix.md must contain ${MATRIX_ROW_COUNT} rows; found ${matrixRows.length}`,
    });
  }

  const qualityByNumber = new Map(qualityRows.map((row) => [row.number, row]));
  const seenNumbers = new Set();
  const matrixDir = dirname(resolve(matrixPath));
  const validatedRows = [];
  let passWithoutEvidence = 0;

  for (const row of matrixRows) {
    const rowErrors = [];

    if (!Number.isInteger(row.number) || row.number < 1 || row.number > MATRIX_ROW_COUNT) {
      rowErrors.push({
        code: 'invalid_row_number',
        message: `matrix row has invalid number: ${row.number}`,
      });
    } else if (seenNumbers.has(row.number)) {
      rowErrors.push({
        code: 'duplicate_row_number',
        row: row.number,
        message: `row ${row.number} is duplicated`,
      });
    } else {
      seenNumbers.add(row.number);
    }

    const expected = qualityByNumber.get(row.number);
    if (!expected) {
      rowErrors.push({
        code: 'unknown_row_number',
        row: row.number,
        message: `row ${row.number} does not exist in QUALITY.md`,
      });
    } else if (normalizedScenario(row.scenario) !== normalizedScenario(expected.scenario)) {
      rowErrors.push({
        code: 'scenario_mismatch',
        row: row.number,
        message: `row ${row.number} scenario "${row.scenario}" does not match QUALITY.md "${expected.scenario}"`,
      });
    }

    if (!STATUSES.includes(row.status)) {
      rowErrors.push({
        code: 'invalid_status',
        row: row.number,
        message: `row ${row.number} status must be pass, fail or pending; found "${row.status}"`,
      });
    }

    const links = parseEvidenceLinks(row.evidence);
    if (row.status === 'pass') {
      if (links.length === 0) {
        passWithoutEvidence += 1;
        rowErrors.push({
          code: 'pass_without_evidence',
          row: row.number,
          message: `row ${row.number} is pass but has no Markdown evidence link; use pending until real evidence exists`,
        });
      }
      for (const link of links) {
        rowErrors.push(...validateEvidenceLink({ link, rowNumber: row.number, matrixDir }));
      }
    }

    for (const error of rowErrors) errors.push(error);
    validatedRows.push({
      number: row.number,
      scenario: row.scenario,
      status: row.status,
      evidence: row.evidence,
      notes: row.notes,
      evidenceLinks: links.map((link) => link.target),
      errors: rowErrors,
    });
  }

  for (const row of qualityRows) {
    if (!seenNumbers.has(row.number)) {
      errors.push({
        code: 'missing_matrix_row',
        row: row.number,
        message: `QUALITY.md row ${row.number} (${row.scenario}) is missing from matrix.md`,
      });
    }
  }

  const summary = {
    total: validatedRows.length,
    pass: validatedRows.filter((row) => row.status === 'pass').length,
    fail: validatedRows.filter((row) => row.status === 'fail').length,
    pending: validatedRows.filter((row) => row.status === 'pending').length,
    passWithoutEvidence,
  };

  const ok = errors.length === 0;
  const strictOk = ok && summary.pending === 0 && summary.fail === 0;

  return {
    ok,
    strict,
    strictOk,
    overallStatus: !ok ? 'invalid' : summary.fail > 0 ? 'fail' : summary.pending > 0 ? 'pending' : 'pass',
    matrixPath,
    rows: validatedRows,
    summary,
    errors,
  };
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function defaultVersion({ mobileRoot = DEFAULT_MOBILE_ROOT } = {}) {
  const manifest = readJson(resolve(mobileRoot, 'package.json'));
  if (!manifest.version) throw new Error('mobile/package.json has no version');
  return manifest.version;
}

export function resolvePaths({ version, matrix, quality, mobileRoot = DEFAULT_MOBILE_ROOT }) {
  const resolvedVersion = version || defaultVersion({ mobileRoot });
  return {
    version: resolvedVersion,
    matrixPath: matrix
      ? resolve(process.cwd(), matrix)
      : resolve(mobileRoot, 'docs', 'quality', resolvedVersion, 'matrix.md'),
    qualityPath: quality
      ? resolve(process.cwd(), quality)
      : resolve(mobileRoot, 'docs', 'QUALITY.md'),
  };
}

export function parseArgs(argv) {
  const options = {
    version: undefined,
    matrix: undefined,
    quality: undefined,
    out: undefined,
    strict: false,
    json: false,
    init: false,
    help: false,
  };

  const takeValue = (index, flag) => {
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) {
      throw new Error(`${flag} requires a value`);
    }
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    switch (argument) {
      case '--version':
        options.version = takeValue(index, argument);
        index += 1;
        break;
      case '--matrix':
        options.matrix = takeValue(index, argument);
        index += 1;
        break;
      case '--quality':
        options.quality = takeValue(index, argument);
        index += 1;
        break;
      case '--out':
        options.out = takeValue(index, argument);
        index += 1;
        break;
      case '--strict':
        options.strict = true;
        break;
      case '--json':
        options.json = true;
        break;
      case '--init':
        options.init = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`unknown option: ${argument}`);
    }
  }

  return options;
}

function printHelp() {
  console.log(`Acceptance matrix

Usage:
  node scripts/acceptance-matrix.mjs [options]

Options:
  --version <v>   Version directory under docs/quality (default: mobile/package.json)
  --matrix <p>    Override matrix.md path
  --quality <p>   Override QUALITY.md path
  --init          Create matrix.md with all 18 rows pending; refuses to overwrite
  --strict        Exit non-zero when any row is pending or fail
  --json          Print the validation result as JSON
  --out <p>       Write the validation result JSON to a file
  -h, --help      Show this help

Pass rows require a Markdown link to a non-empty evidence file inside the
version directory, or a specific https URL. Placeholder links are rejected.
`);
}

function writeJson(path, value) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(resolve(path), `${JSON.stringify(value, null, 2)}\n`);
}

function relativeToCwd(path) {
  const value = relative(process.cwd(), path);
  return value && !value.startsWith('..') ? value : path;
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`acceptance-matrix: ${error.message}`);
    return 2;
  }

  if (options.help) {
    printHelp();
    return 0;
  }

  const paths = resolvePaths(options);

  if (options.init) {
    if (existsSync(paths.matrixPath)) {
      console.error(`acceptance-matrix: refusing to overwrite ${paths.matrixPath}`);
      return 1;
    }
    if (!existsSync(paths.qualityPath)) {
      console.error(`acceptance-matrix: QUALITY.md not found at ${paths.qualityPath}`);
      return 1;
    }

    let qualityRows;
    try {
      qualityRows = parseQualityRows(readFileSync(paths.qualityPath, 'utf8'));
    } catch (error) {
      console.error(`acceptance-matrix: ${error.message}`);
      return 1;
    }
    if (qualityRows.length !== MATRIX_ROW_COUNT) {
      console.error(
        `acceptance-matrix: QUALITY.md must define ${MATRIX_ROW_COUNT} scenarios; found ${qualityRows.length}`,
      );
      return 1;
    }

    mkdirSync(dirname(paths.matrixPath), { recursive: true });
    writeFileSync(paths.matrixPath, renderMatrix({ version: paths.version, rows: qualityRows }));
    console.log(`created ${relativeToCwd(paths.matrixPath)} with ${qualityRows.length} pending rows`);
    return 0;
  }

  if (!existsSync(paths.matrixPath)) {
    console.error(
      `acceptance-matrix: missing ${paths.matrixPath}; run with --version ${paths.version} --init first`,
    );
    return 1;
  }
  if (!existsSync(paths.qualityPath)) {
    console.error(`acceptance-matrix: QUALITY.md not found at ${paths.qualityPath}`);
    return 1;
  }

  const result = validateMatrixContent({
    qualityMarkdown: readFileSync(paths.qualityPath, 'utf8'),
    matrixMarkdown: readFileSync(paths.matrixPath, 'utf8'),
    matrixPath: paths.matrixPath,
    strict: options.strict,
  });
  result.version = paths.version;
  result.qualityPath = relativeToCwd(paths.qualityPath);
  result.matrixPath = relativeToCwd(paths.matrixPath);

  if (options.out) writeJson(options.out, result);

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const { summary } = result;
    console.log(
      `Acceptance matrix ${paths.version}: ${summary.total} rows — pass ${summary.pass}, fail ${summary.fail}, pending ${summary.pending}`,
    );
    for (const row of result.rows) {
      console.log(`  ${String(row.number).padStart(2)}. ${row.scenario}: ${row.status}`);
    }
    if (result.errors.length > 0) {
      console.error('');
      for (const error of result.errors) {
        console.error(`  [${error.code}] ${error.message}`);
      }
    }
    if (options.strict && result.strictOk) {
      console.log('strict: all 18 rows have real evidence');
    } else if (options.strict) {
      console.error(
        `strict: blocked by ${summary.pending} pending and ${summary.fail} fail row(s); no release pass`,
      );
    }
    if (options.out) console.log(`report: ${relativeToCwd(resolve(options.out))}`);
  }

  if (!result.ok) return 1;
  if (options.strict && !result.strictOk) return 1;
  return 0;
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  process.exitCode = main();
}
