import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  REQUIRED_CATEGORIES,
  VECTOR_TEST_FILE,
  buildReport,
  classifyTest,
  discoverVectorDataFiles,
  parseTap,
  runProtocolReport,
} from '../protocol-report.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const MOBILE_ROOT = resolve(SCRIPT_DIR, '..', '..');
const SCRIPT = resolve(MOBILE_ROOT, 'scripts', 'protocol-report.mjs');

function passingFile(file, names) {
  return {
    file,
    exitCode: 0,
    tests: names.map((name) => ({ name, status: 'pass', durationMs: 1 })),
    errors: [],
    stdout: '',
    stderr: '',
  };
}

function categoryResults() {
  return [
    passingFile('packages/protocol/test/canonical.test.ts', ['canonical JSON']),
    passingFile('packages/protocol/test/envelope.test.ts', ['envelope seal/open']),
    passingFile('packages/protocol/test/grant.test.ts', ['grant verify']),
    passingFile('packages/protocol/test/task.test.ts', ['task id']),
    passingFile('packages/protocol/test/replay.test.ts', ['replay guard']),
    passingFile('packages/protocol/test/pairing.test.ts', ['access approval', 'pairing QR']),
  ];
}

test('parseTap reads pass, fail and skipped top-level tests', () => {
  const tests = parseTap(`TAP version 13
# Subtest: passes
ok 1 - passes
  ---
  duration_ms: 1.25
  ...
# Subtest: fails
not ok 2 - fails
  ---
  duration_ms: 2.5
  ...
# Subtest: skipped
ok 3 - skipped # SKIP not available
`);
  assert.deepEqual(tests, [
    { name: 'passes', status: 'pass', durationMs: 1.25 },
    { name: 'fails', status: 'fail', durationMs: 2.5 },
    { name: 'skipped', status: 'skipped', durationMs: null },
  ]);
});

test('classifyTest maps protocol vectors to the required consistency areas', () => {
  assert.equal(classifyTest({ file: 'packages/protocol/test/canonical.test.ts', name: 'canonicalJson sorts keys' }), 'canonical');
  assert.equal(classifyTest({ file: 'packages/protocol/test/envelope.test.ts', name: 'seal/open' }), 'envelope');
  assert.equal(classifyTest({ file: 'packages/protocol/test/grant.test.ts', name: 'grant verifies' }), 'grant');
  assert.equal(classifyTest({ file: 'packages/protocol/test/pairing.test.ts', name: 'access request QR' }), 'access');
  assert.equal(classifyTest({ file: 'packages/protocol/test/pairing.test.ts', name: 'pairing QR' }), 'pairing');
  assert.equal(classifyTest({ file: 'packages/protocol/test/task.test.ts', name: 'task id' }), 'task');
  assert.equal(classifyTest({ file: 'packages/protocol/test/replay.test.ts', name: 'replay cache' }), 'replay');
  assert.equal(classifyTest({ file: VECTOR_TEST_FILE, name: 'fixed envelope vectors' }), 'vectors');
});

test('a failing vector makes the report fail even if it is an extra category', () => {
  const report = buildReport({
    mobileRoot: MOBILE_ROOT,
    generatedAt: '2026-11-29T00:00:00.000Z',
    testFiles: ['packages/protocol/test/pairing.test.ts'],
    fileResults: [
      {
        file: 'packages/protocol/test/pairing.test.ts',
        exitCode: 1,
        tests: [
          { name: 'pairing QR round trip', status: 'fail', durationMs: 1 },
          { name: 'access request QR round trip and signature', status: 'pass', durationMs: 1 },
        ],
        errors: [],
        stdout: '',
        stderr: '',
      },
    ],
  });
  assert.equal(report.ok, false);
  assert.equal(report.summary.fail, 1);
  assert.equal(report.categories.pairing.status, 'fail');
});

test('fixed vectors are required evidence when the vectors test file is absent', () => {
  const fileResults = categoryResults();
  const report = buildReport({
    mobileRoot: MOBILE_ROOT,
    generatedAt: '2026-11-29T00:00:00.000Z',
    testFiles: fileResults.map((result) => result.file),
    fileResults,
  });

  assert.equal(report.ok, false);
  assert.deepEqual(report.missingCategories, ['vectors']);
  assert.equal(report.categories.vectors.status, 'missing');
  assert.equal(report.fixedVectors.status, 'missing');
  assert.equal(report.fixedVectors.present, false);
  assert.ok(
    report.evidenceErrors.some((error) => error.includes(VECTOR_TEST_FILE)),
    report.evidenceErrors.join('\n'),
  );
});

test('fixed vectors are required evidence when the vectors test file reports no tests', () => {
  const fileResults = [...categoryResults(), passingFile(VECTOR_TEST_FILE, [])];
  const report = buildReport({
    mobileRoot: MOBILE_ROOT,
    generatedAt: '2026-11-29T00:00:00.000Z',
    testFiles: fileResults.map((result) => result.file),
    fileResults,
  });

  assert.equal(report.ok, false);
  assert.deepEqual(report.missingCategories, ['vectors']);
  assert.equal(report.categories.vectors.status, 'missing');
  assert.equal(report.fixedVectors.status, 'missing');
  assert.equal(report.fixedVectors.present, true);
  assert.equal(report.fixedVectors.tests, 0);
  assert.ok(
    report.evidenceErrors.some((error) => error.includes('no fixed vector tests')),
    report.evidenceErrors.join('\n'),
  );
});

test('protocol report runs the real vectors and covers every required category', () => {
  const report = runProtocolReport({
    mobileRoot: MOBILE_ROOT,
    generatedAt: '2026-11-29T00:00:00.000Z',
  });

  assert.equal(report.ok, true);
  assert.equal(report.summary.status, 'pass');
  assert.ok(report.summary.tests >= 32, `expected at least 32 protocol tests, got ${report.summary.tests}`);
  assert.equal(report.summary.fail, 0);
  assert.equal(report.missingCategories.length, 0);
  for (const category of REQUIRED_CATEGORIES) {
    assert.equal(report.categories[category].status, 'pass', category);
    assert.ok(report.categories[category].tests > 0, category);
  }
  assert.ok(report.categories.access.tests >= 3, `expected at least 3 access tests, got ${report.categories.access.tests}`);
  assert.ok(report.categories.pairing.tests >= 1, `expected at least 1 pairing test, got ${report.categories.pairing.tests}`);
  assert.ok(report.categories.vectors.tests >= 4, `expected at least 4 fixed vector tests, got ${report.categories.vectors.tests}`);
  assert.equal(report.fixedVectors.status, 'pass');
  assert.equal(report.fixedVectors.present, true);
  assert.equal(report.fixedVectors.tests, report.categories.vectors.tests);
  assert.deepEqual(report.evidenceErrors, []);
  for (const file of [
    'packages/protocol/test/vectors/test-keys.json',
    'packages/protocol/test/vectors/envelope.json',
    'packages/protocol/test/vectors/grant.json',
    'packages/protocol/test/vectors/access-approval.json',
    'packages/protocol/test/vectors/replay.json',
  ]) {
    assert.ok(report.fixedVectors.dataFiles.includes(file), file);
  }
  assert.deepEqual(report.fixedVectors.dataFiles, discoverVectorDataFiles(MOBILE_ROOT));
  assert.equal(report.protocolPackage.version, '0.4.0');
  assert.match(report.git.commit, /^[0-9a-f]{40}$/);
});

test('CLI writes an evidence JSON report even when run outside a release tag', () => {
  const root = mkdtempSync(join(tmpdir(), 'mebular-protocol-report-'));
  try {
    const out = join(root, 'protocol-report.json');
    const result = spawnSync(process.execPath, [SCRIPT, '--out', out], {
      cwd: MOBILE_ROOT,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(report.kind, 'mobile-protocol-consistency');
    assert.equal(report.ok, true);
    assert.ok(report.summary.tests >= 32, `expected at least 32 protocol tests, got ${report.summary.tests}`);
    assert.deepEqual(report.requiredCategories, REQUIRED_CATEGORIES);
    assert.equal(report.fixedVectors.status, 'pass');
    assert.ok(report.fixedVectors.tests >= 4, `expected at least 4 fixed vector tests, got ${report.fixedVectors.tests}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
