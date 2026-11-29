import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MATRIX_ROW_COUNT,
  parseQualityRows,
  renderMatrix,
  validateMatrixContent,
} from '../acceptance-matrix.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const MOBILE_ROOT = resolve(SCRIPT_DIR, '..', '..');
const SCRIPT = resolve(MOBILE_ROOT, 'scripts', 'acceptance-matrix.mjs');
const QUALITY_PATH = resolve(MOBILE_ROOT, 'docs', 'QUALITY.md');
const QUALITY = readFileSync(QUALITY_PATH, 'utf8');

function tempMatrix() {
  const root = mkdtempSync(join(tmpdir(), 'mebular-matrix-'));
  const matrixPath = join(root, 'docs', 'quality', '0.4.0', 'matrix.md');
  mkdirSync(dirname(matrixPath), { recursive: true });
  return { root, matrixPath };
}

function writeAllPass(matrixPath, rows) {
  const lines = [
    '# Acceptance Matrix — 0.4.0',
    '',
    '| # | Scenario | Status | Evidence | Notes |',
    '|---:|---|---|---|---|',
  ];
  for (const row of rows) {
    const directory = row.evidence.replace(/\/+$/, '') || 'evidence';
    const evidencePath = join(dirname(matrixPath), directory, `row-${row.number}.txt`);
    mkdirSync(dirname(evidencePath), { recursive: true });
    writeFileSync(evidencePath, `evidence for row ${row.number}\n`);
    lines.push(
      `| ${row.number} | ${row.scenario} | pass | [evidence](./${directory}/row-${row.number}.txt) | |`,
    );
  }
  lines.push('');
  writeFileSync(matrixPath, lines.join('\n'));
}

function validate(matrixPath, options = {}) {
  return validateMatrixContent({
    qualityMarkdown: QUALITY,
    matrixMarkdown: readFileSync(matrixPath, 'utf8'),
    matrixPath,
    strict: options.strict ?? false,
  });
}

test('QUALITY.md defines exactly the 18 canonical scenarios', () => {
  const rows = parseQualityRows(QUALITY);
  assert.equal(rows.length, MATRIX_ROW_COUNT);
  assert.deepEqual(
    rows.map((row) => row.number),
    Array.from({ length: MATRIX_ROW_COUNT }, (_, index) => index + 1),
  );
  assert.equal(rows[0].scenario, 'Phone pairing');
  assert.equal(rows[17].scenario, 'Compatibility');
});

test('renderMatrix creates 18 pending rows and strict mode rejects pending', () => {
  const { root, matrixPath } = tempMatrix();
  try {
    const rows = parseQualityRows(QUALITY);
    writeFileSync(matrixPath, renderMatrix({ version: '0.4.0', rows }));

    const result = validate(matrixPath, { strict: true });
    assert.equal(result.ok, true);
    assert.equal(result.strictOk, false);
    assert.equal(result.overallStatus, 'pending');
    assert.equal(result.summary.total, 18);
    assert.equal(result.summary.pending, 18);
    assert.equal(result.summary.pass, 0);
    assert.equal(result.errors.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('all 18 rows pass with real linked files strict mode succeeds', () => {
  const { root, matrixPath } = tempMatrix();
  try {
    writeAllPass(matrixPath, parseQualityRows(QUALITY));
    const result = validate(matrixPath, { strict: true });
    assert.equal(result.ok, true);
    assert.equal(result.strictOk, true);
    assert.equal(result.summary.pass, 18);
    assert.equal(result.summary.pending, 0);
    assert.equal(result.overallStatus, 'pass');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a pass without an evidence link is rejected', () => {
  const { root, matrixPath } = tempMatrix();
  try {
    writeFileSync(matrixPath, renderMatrix({ version: '0.4.0', rows: parseQualityRows(QUALITY) }));
    const matrix = readFileSync(matrixPath, 'utf8').replace(
      '| 1 | Phone pairing | pending | pairing/ | |',
      '| 1 | Phone pairing | pass | pairing/ | |',
    );
    writeFileSync(matrixPath, matrix);

    const result = validate(matrixPath);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.code === 'pass_without_evidence'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a pass linked to a missing file is rejected', () => {
  const { root, matrixPath } = tempMatrix();
  try {
    writeFileSync(matrixPath, renderMatrix({ version: '0.4.0', rows: parseQualityRows(QUALITY) }));
    writeFileSync(
      matrixPath,
      readFileSync(matrixPath, 'utf8').replace(
        '| 1 | Phone pairing | pending | pairing/ | |',
        '| 1 | Phone pairing | pass | [log](./pairing/missing.txt) | |',
      ),
    );

    const result = validate(matrixPath);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.code === 'missing_evidence_file'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a pass cannot link outside the version evidence directory', () => {
  const { root, matrixPath } = tempMatrix();
  try {
    const outside = join(root, 'outside.txt');
    writeFileSync(outside, 'not evidence\n');
    writeFileSync(matrixPath, renderMatrix({ version: '0.4.0', rows: parseQualityRows(QUALITY) }));
    writeFileSync(
      matrixPath,
      readFileSync(matrixPath, 'utf8').replace(
        '| 1 | Phone pairing | pending | pairing/ | |',
        '| 1 | Phone pairing | pass | [log](../../../outside.txt) | |',
      ),
    );

    const result = validate(matrixPath);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.code === 'evidence_outside_version_dir'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('README and matrix.md cannot be used as gate evidence', () => {
  const { root, matrixPath } = tempMatrix();
  try {
    writeFileSync(join(dirname(matrixPath), 'README.md'), 'evidence pack readme\n');
    writeFileSync(matrixPath, renderMatrix({ version: '0.4.0', rows: parseQualityRows(QUALITY) }));
    writeFileSync(
      matrixPath,
      readFileSync(matrixPath, 'utf8').replace(
        '| 1 | Phone pairing | pending | pairing/ | |',
        '| 1 | Phone pairing | pass | [readme](./README.md) | |',
      ),
    );

    const result = validate(matrixPath);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.code === 'placeholder_evidence_file'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('scenario mismatch and invalid status are rejected', () => {
  const { root, matrixPath } = tempMatrix();
  try {
    writeFileSync(matrixPath, renderMatrix({ version: '0.4.0', rows: parseQualityRows(QUALITY) }));
    writeFileSync(
      matrixPath,
      readFileSync(matrixPath, 'utf8')
        .replace('| 1 | Phone pairing | pending |', '| 1 | Phone magic | pending |')
        .replace('| 2 | Access low | pending |', '| 2 | Access low | done |'),
    );

    const result = validate(matrixPath);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.code === 'scenario_mismatch'));
    assert.ok(result.errors.some((error) => error.code === 'invalid_status'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('missing rows and duplicate rows are rejected', () => {
  const { root, matrixPath } = tempMatrix();
  try {
    const rows = parseQualityRows(QUALITY);
    writeFileSync(matrixPath, renderMatrix({ version: '0.4.0', rows: rows.slice(0, 17) }));
    const missing = validate(matrixPath);
    assert.equal(missing.ok, false);
    assert.ok(missing.errors.some((error) => error.code === 'missing_matrix_row'));

    const duplicate = renderMatrix({ version: '0.4.0', rows }).replace(
      '| 18 | Compatibility | pending |',
      '| 17 | Compatibility | pending |',
    );
    writeFileSync(matrixPath, duplicate);
    const result = validate(matrixPath);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.code === 'duplicate_row_number'));
    assert.ok(result.errors.some((error) => error.code === 'missing_matrix_row'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI --init creates pending matrix and CLI --strict exits non-zero', () => {
  const { root, matrixPath } = tempMatrix();
  try {
    const init = spawnSync(
      process.execPath,
      [
        SCRIPT,
        '--version',
        '0.4.0',
        '--quality',
        QUALITY_PATH,
        '--matrix',
        matrixPath,
        '--init',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(init.status, 0, init.stderr);
    assert.match(readFileSync(matrixPath, 'utf8'), /Acceptance Matrix — 0\.4\.0/);

    const strict = spawnSync(
      process.execPath,
      [SCRIPT, '--version', '0.4.0', '--quality', QUALITY_PATH, '--matrix', matrixPath, '--strict'],
      { encoding: 'utf8' },
    );
    assert.equal(strict.status, 1);
    assert.match(strict.stderr, /strict: blocked by 18 pending/);

    const replay = spawnSync(
      process.execPath,
      [
        SCRIPT,
        '--version',
        '0.4.0',
        '--quality',
        QUALITY_PATH,
        '--matrix',
        matrixPath,
        '--init',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(replay.status, 1);
    assert.match(replay.stderr, /refusing to overwrite/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
