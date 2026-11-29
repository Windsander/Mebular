import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ALLOWLISTED_DIRS, audit } from '../no-mock-audit.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const MOBILE_ROOT = resolve(SCRIPT_DIR, '..', '..');

function write(root, path, content) {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

test('the current mobile production tree passes the no-mock audit', () => {
  const report = audit({ mobileRoot: MOBILE_ROOT });
  assert.equal(report.ok, true, JSON.stringify(report.violations, null, 2));
  assert.ok(report.scannedFiles > 0);
  assert.ok(ALLOWLISTED_DIRS.includes('test'));
});

test('production fake/canned/TODO/mock markers fail the audit', () => {
  const root = mkdtempSync(join(tmpdir(), 'mebular-no-mock-'));
  try {
    write(
      root,
      'packages/example/src/grant.ts',
      [
        'export const grant = fakeGrant;',
        'export const cert = cannedCertificate;',
        '// TODO: replace this gate path',
        '// FIXME: not implemented yet',
        'export const mockTransport = createMockTransport();',
        'export const docs = "Expo Go is required";',
      ].join('\n'),
    );

    const report = audit({ mobileRoot: root });
    assert.equal(report.ok, false);
    assert.equal(report.scannedFiles, 1);
    const rules = new Set(report.violations.map((violation) => violation.rule));
    for (const rule of ['fake', 'canned', 'todo', 'fixme', 'not-implemented', 'mock', 'expo-go']) {
      assert.ok(rules.has(rule), `missing rule ${rule}`);
    }
    assert.ok(report.violations.every((violation) => violation.file === 'packages/example/src/grant.ts'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('test, fixture, mock and generated directories are allowlisted or ignored', () => {
  const root = mkdtempSync(join(tmpdir(), 'mebular-no-mock-'));
  try {
    write(root, 'packages/example/src/clean.ts', 'export const clean = true;\n');
    write(root, 'packages/example/test/vector.test.ts', '// TODO fake mock canned\n');
    write(root, 'packages/example/tests/vector.ts', '// TODO fake mock canned\n');
    write(root, 'packages/example/__tests__/vector.ts', '// TODO fake mock canned\n');
    write(root, 'packages/example/fixtures/vector.ts', '// TODO fake mock canned\n');
    write(root, 'packages/example/__mocks__/transport.ts', '// TODO fake mock canned\n');
    write(root, 'packages/example/dist/generated.ts', '// TODO fake mock canned\n');
    write(root, 'packages/example/node_modules/pkg/index.js', '// TODO fake mock canned\n');
    write(root, 'packages/example/src/vector.spec.ts', '// TODO fake mock canned\n');
    write(root, 'packages/example/src/vector.d.ts', '// TODO fake mock canned\n');

    const report = audit({ mobileRoot: root });
    assert.equal(report.ok, true, JSON.stringify(report.violations, null, 2));
    assert.deepEqual(report.files, ['packages/example/src/clean.ts']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('violations are reported with file, line, rule and text', () => {
  const root = mkdtempSync(join(tmpdir(), 'mebular-no-mock-'));
  try {
    write(root, 'apps/app/App.tsx', 'const x = 1;\nconst y = "fake";\n');
    const report = audit({ mobileRoot: root });
    assert.equal(report.ok, false);
    assert.equal(report.violations.length, 1);
    assert.deepEqual(
      {
        file: report.violations[0].file,
        line: report.violations[0].line,
        rule: report.violations[0].rule,
      },
      { file: 'apps/app/App.tsx', line: 2, rule: 'fake' },
    );
    assert.match(report.violations[0].text, /fake/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
