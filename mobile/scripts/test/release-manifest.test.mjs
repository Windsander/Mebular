import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  coreCompatibilityRange,
  expectedMobileVersions,
  generateManifest,
  validateManifest,
} from '../release-manifest.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(SCRIPT_DIR, '..', 'release-manifest.mjs');

function git(repoRoot, args) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initRepo({ coreVersion = '0.4.0', mobileVersion = '0.4.0', tagMobile = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mebular-manifest-'));
  writeFileSync(
    join(root, 'package.json'),
    `${JSON.stringify({ name: '@mebular/core', version: coreVersion }, null, 2)}\n`,
  );
  mkdirSync(join(root, 'mobile'), { recursive: true });
  writeFileSync(
    join(root, 'mobile', 'package.json'),
    `${JSON.stringify({ name: '@mebular/mobile', version: mobileVersion }, null, 2)}\n`,
  );

  git(root, ['init', '-q']);
  git(root, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(root, ['add', '.']);
  git(root, ['-c', 'user.email=qa@example.com', '-c', 'user.name=Mobile QA', 'commit', '-qm', 'core release']);
  const coreCommit = git(root, ['rev-parse', 'HEAD']);
  git(root, [
    '-c',
    'user.email=qa@example.com',
    '-c',
    'user.name=Mobile QA',
    'tag',
    '-a',
    `v${coreVersion}`,
    '-m',
    `core ${coreVersion}`,
    coreCommit,
  ]);

  writeFileSync(join(root, 'mobile', 'RELEASE.md'), 'mobile release build\n');
  git(root, ['add', '.']);
  git(root, ['-c', 'user.email=qa@example.com', '-c', 'user.name=Mobile QA', 'commit', '-qm', 'mobile release']);
  const mobileCommit = git(root, ['rev-parse', 'HEAD']);
  if (tagMobile) git(root, ['tag', `mobile-v${mobileVersion}`, mobileCommit]);

  return { root, coreCommit, mobileCommit };
}

function generate(fixture, options = {}) {
  return generateManifest({
    repoRoot: fixture.root,
    coreRef: `v${options.coreVersion ?? '0.4.0'}`,
    mobileVersion: options.mobileVersion ?? '0.4.0',
    buildNumber: options.buildNumber ?? 7,
    protocolVersion: options.protocolVersion ?? 1,
    ...options.extra,
  });
}

test('expected versions follow the 0.4.0-if-ready else next-major rule', () => {
  assert.deepEqual(expectedMobileVersions('0.4.0'), { current: '0.4.0', next: '0.5.0' });
  assert.deepEqual(expectedMobileVersions('0.4.1'), { current: '0.4.0', next: '0.5.0' });
  assert.deepEqual(expectedMobileVersions('0.5.0'), { current: '0.5.0', next: '0.6.0' });
  assert.deepEqual(expectedMobileVersions('1.2.3'), { current: '1.0.0', next: '2.0.0' });
  assert.equal(coreCompatibilityRange('0.4.0'), '>=0.4.0 <0.5.0');
  assert.equal(coreCompatibilityRange('0.4.1'), '>=0.4.0 <0.5.0');
  assert.equal(coreCompatibilityRange('0.5.0'), '>=0.5.0 <0.6.0');
  assert.equal(coreCompatibilityRange('1.2.3'), '>=1.0.0 <2.0.0');
});

test('generates and validates a ready-at-core manifest', () => {
  const fixture = initRepo();
  try {
    const { manifest, validation } = generate(fixture);
    assert.equal(validation.ok, true);
    assert.equal(manifest.mobileVersion, '0.4.0');
    assert.equal(manifest.buildNumber, 7);
    assert.equal(manifest.masVersion, '0.4.0');
    assert.equal(manifest.protocolVersion, 1);
    assert.equal(manifest.coreVersion, '0.4.0');
    assert.equal(manifest.coreCommit, fixture.coreCommit);
    assert.deepEqual(manifest.ios, { bundleId: 'ai.mebular.app', build: '7' });
    assert.deepEqual(manifest.android, { applicationId: 'ai.mebular.app', versionCode: 7 });
    assert.deepEqual(manifest.compatibility, { core: '>=0.4.0 <0.5.0', protocol: '1.x' });
    assert.equal(manifest.readyAtCore, true);
    assert.equal(manifest.coreTag, 'v0.4.0');
    assert.equal(manifest.mobileCommit, fixture.mobileCommit);

    const validated = validateManifest(manifest, { repoRoot: fixture.root });
    assert.equal(validated.ok, true);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('a mobile release that missed 0.4.0 is 0.5.0 and not ready-at-core', () => {
  const fixture = initRepo({ mobileVersion: '0.5.0' });
  try {
    const { manifest } = generate(fixture, { mobileVersion: '0.5.0' });
    assert.equal(manifest.mobileVersion, '0.5.0');
    assert.equal(manifest.readyAtCore, false);
    assert.equal(manifest.masVersion, '0.4.0');
    assert.equal(validateManifest(manifest, { repoRoot: fixture.root }).ok, true);

    assert.throws(() => generate(fixture, { mobileVersion: '0.6.0' }), /version alignment failed/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('core 0.5.0 requires mobile 0.5.0 or 0.6.0, not 0.4.0', () => {
  const fixture = initRepo({ coreVersion: '0.5.0', mobileVersion: '0.5.0' });
  try {
    const { manifest } = generate(fixture, { coreVersion: '0.5.0', mobileVersion: '0.5.0' });
    assert.equal(manifest.mobileVersion, '0.5.0');
    assert.equal(manifest.masVersion, '0.5.0');
    assert.equal(manifest.compatibility.core, '>=0.5.0 <0.6.0');
    assert.equal(validateManifest(manifest, { repoRoot: fixture.root }).ok, true);

    assert.throws(
      () => generate(fixture, { coreVersion: '0.5.0', mobileVersion: '0.4.0' }),
      /version alignment failed/,
    );
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('core patch releases keep the 0.4.x line compatibility range', () => {
  const fixture = initRepo({ coreVersion: '0.4.1', mobileVersion: '0.4.0' });
  try {
    const { manifest } = generate(fixture, { coreVersion: '0.4.1', mobileVersion: '0.4.0' });
    assert.equal(manifest.coreVersion, '0.4.1');
    assert.equal(manifest.mobileVersion, '0.4.0');
    assert.equal(manifest.readyAtCore, true);
    assert.equal(manifest.compatibility.core, '>=0.4.0 <0.5.0');
    assert.equal(validateManifest(manifest, { repoRoot: fixture.root }).ok, true);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('rejects a declared core version that disagrees with the core commit', () => {
  const fixture = initRepo();
  try {
    assert.throws(
      () => generate(fixture, { extra: { coreVersion: '0.5.0' } }),
      /does not match root package\.json 0\.4\.0/,
    );
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('rejects wrong MAS line and invalid build numbers', () => {
  const fixture = initRepo();
  try {
    assert.throws(
      () => generate(fixture, { extra: { masVersion: '0.3.0' } }),
      /generated manifest is invalid|masVersion/,
    );
    assert.throws(() => generate(fixture, { buildNumber: 0 }), /build-number/);
    assert.throws(() => generate(fixture, { buildNumber: 1.5 }), /build-number/);
    assert.throws(() => generate(fixture, { extra: { iosBuild: '0' } }), /ios-build/);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('required fields are enforced', () => {
  const fixture = initRepo();
  try {
    const { manifest } = generate(fixture);
    const missing = { ...manifest };
    delete missing.coreCommit;
    const result = validateManifest(missing, { repoRoot: fixture.root });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.code === 'missing_field'));

    const badBuild = { ...manifest, buildNumber: 0 };
    assert.equal(validateManifest(badBuild, { repoRoot: fixture.root }).ok, false);

    const badRange = {
      ...manifest,
      compatibility: { ...manifest.compatibility, core: '>=0.3.0 <0.4.0' },
    };
    const rangeResult = validateManifest(badRange, { repoRoot: fixture.root });
    assert.equal(rangeResult.ok, false);
    assert.ok(rangeResult.errors.some((error) => error.code === 'core_compatibility_range'));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('core commit must exist, match root package version, and be merged', () => {
  const fixture = initRepo();
  try {
    const { manifest } = generate(fixture);

    const unknown = { ...manifest, coreCommit: 'f'.repeat(40) };
    const unknownResult = validateManifest(unknown, { repoRoot: fixture.root });
    assert.equal(unknownResult.ok, false);
    assert.ok(unknownResult.errors.some((error) => error.code === 'unknown_core_commit'));

    const wrongVersion = { ...manifest, coreVersion: '0.4.1' };
    const versionResult = validateManifest(wrongVersion, { repoRoot: fixture.root });
    assert.equal(versionResult.ok, false);
    assert.ok(versionResult.errors.some((error) => error.code === 'core_version_mismatch'));

    git(fixture.root, ['checkout', '-q', '-b', 'side', fixture.coreCommit]);
    writeFileSync(join(fixture.root, 'side.txt'), 'unmerged\n');
    git(fixture.root, ['add', '.']);
    git(fixture.root, [
      '-c',
      'user.email=qa@example.com',
      '-c',
      'user.name=Mobile QA',
      'commit',
      '-qm',
      'unmerged side commit',
    ]);
    const sideCommit = git(fixture.root, ['rev-parse', 'HEAD']);
    git(fixture.root, ['checkout', '-q', 'main']);

    const unmerged = { ...manifest, coreCommit: sideCommit };
    const unmergedResult = validateManifest(unmerged, { repoRoot: fixture.root });
    assert.equal(unmergedResult.ok, false);
    assert.ok(unmergedResult.errors.some((error) => error.code === 'core_commit_not_merged'));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('tags must point at the committed release objects', () => {
  const fixture = initRepo({ tagMobile: true });
  try {
    const { manifest } = generate(fixture);
    assert.equal(manifest.mobileTag, 'mobile-v0.4.0');
    assert.equal(validateManifest(manifest, { repoRoot: fixture.root }).ok, true);

    const badCoreTag = { ...manifest, coreTag: 'v9.9.9' };
    assert.equal(validateManifest(badCoreTag, { repoRoot: fixture.root }).ok, false);

    const badMobileTag = { ...manifest, mobileTag: 'mobile-v9.9.9' };
    assert.equal(validateManifest(badMobileTag, { repoRoot: fixture.root }).ok, false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('CLI generates and validates the manifest from a tag and from a commit', () => {
  const fixture = initRepo();
  try {
    const out = join(fixture.root, 'mobile', 'release-manifest.json');
    const generateResult = spawnSync(
      process.execPath,
      [
        SCRIPT,
        'generate',
        '--repo-root',
        fixture.root,
        '--core-ref',
        'v0.4.0',
        '--mobile-version',
        '0.4.0',
        '--build-number',
        '11',
        '--out',
        out,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(generateResult.status, 0, generateResult.stderr);
    const manifest = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(manifest.buildNumber, 11);
    assert.equal(manifest.coreCommit, fixture.coreCommit);

    const validateResult = spawnSync(
      process.execPath,
      [SCRIPT, 'validate', '--repo-root', fixture.root, '--file', out],
      { encoding: 'utf8' },
    );
    assert.equal(validateResult.status, 0, validateResult.stderr);

    const failingCore = spawnSync(
      process.execPath,
      [
        SCRIPT,
        'generate',
        '--repo-root',
        fixture.root,
        '--core-ref',
        'HEAD',
        '--mobile-version',
        '0.4.0',
        '--build-number',
        '12',
        '--stdout',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(failingCore.status, 0, failingCore.stderr);

    unlinkSync(out);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
