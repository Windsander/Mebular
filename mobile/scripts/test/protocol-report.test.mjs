import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  REQUIRED_CATEGORIES,
  buildReport,
  classifyTest,
  parseTap,
  runProtocolReport,
} from '../protocol-report.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const MOBILE_ROOT = resolve(SCRIPT_DIR, '..', '..');
const SCRIPT = resolve(MOBILE_ROOT, 'scripts', 'protocol-report.mjs');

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

test('protocol report runs the real vectors and covers every required category', () => {
  const report = runProtocolReport({
    mobileRoot: MOBILE_ROOT,
    generatedAt: '2026-11-29T00:00:00.000Z',
  });

  assert.equal(report.ok, true);
  assert.equal(report.summary.status, 'pass');
  assert.ok(report.summary.tests >= 28, `expected at least 28 protocol tests, got ${report.summary.tests}`);
  assert.equal(report.summary.fail, 0);
  assert.equal(report.missingCategories.length, 0);
  for (const category of REQUIRED_CATEGORIES) {
    assert.equal(report.categories[category].status, 'pass', category);
    assert.ok(report.categories[category].tests > 0, category);
  }
  assert.ok(report.categories.access.tests >= 3, `expected at least 3 access tests, got ${report.categories.access.tests}`);
  assert.ok(report.categories.pairing.tests >= 1, `expected at least 1 pairing test, got ${report.categories.pairing.tests}`);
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
    assert.ok(report.summary.tests >= 28, `expected at least 28 protocol tests, got ${report.summary.tests}`);
    assert.deepEqual(report.requiredCategories, REQUIRED_CATEGORIES);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
