// Release target validation and runtime path guards (no network).

import { describe, expect, it } from '@jest/globals';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RELEASE_PACKAGES,
  assertOutsideRepo,
  assertRuntimeEntryWithinInstallDir,
  buildReleaseInstallArgs,
  isExactReleaseVersion,
  resolveReleaseTarget,
  validateReleaseVersion,
  verifyReleaseInstall,
} from '../../bench/memoryarena/src/release-target.mjs';

function tempDir(prefix = 'memoryarena-release-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeFakeInstall(root, { version = '0.3.8', mcpVersion = version } = {}) {
  const packages = {
    '@mebular/core': version,
    '@mebular/mcp': mcpVersion,
    '@mebular/memory-runtime': version,
    '@mebular/fleet': version,
  };
  for (const [name, packageVersion] of Object.entries(packages)) {
    const dir = join(root, 'node_modules', ...name.split('/'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: packageVersion }));
  }
  const runtimeEntry = join(root, 'node_modules', '@mebular', 'mcp', 'bin', 'mebular.mjs');
  mkdirSync(join(root, 'node_modules', '@mebular', 'mcp', 'bin'), { recursive: true });
  writeFileSync(runtimeEntry, '// fake installed CLI\n');
  const sidecarBin = join(
    root, 'node_modules', '@mebular', 'memory-runtime', 'bin', 'mebular-memory-runtime.mjs',
  );
  mkdirSync(join(root, 'node_modules', '@mebular', 'memory-runtime', 'bin'), { recursive: true });
  writeFileSync(sidecarBin, '// fake installed sidecar\n');
  writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion": 3}\n');
  return { runtimeEntry, sidecarBin };
}

describe('release version validation', () => {
  it('accepts exact semver release versions', () => {
    expect(validateReleaseVersion('0.3.8')).toBe('0.3.8');
    expect(validateReleaseVersion('1.0.0')).toBe('1.0.0');
    expect(validateReleaseVersion('0.3.8-rc.1')).toBe('0.3.8-rc.1');
    expect(isExactReleaseVersion('0.3.8')).toBe(true);
  });

  it('rejects ranges, tags, implicit versions and source-like specs', () => {
    for (const value of [
      undefined,
      null,
      '',
      '   ',
      'latest',
      'next',
      '^0.3.8',
      '~0.3.8',
      '>=0.3.8',
      '*',
      '0.3.x',
      '0.3',
      '0.3.8.1',
      'v0.3.8',
      'file:../mebular',
      'workspace:*',
      'https://example.test/mebular.tgz',
    ]) {
      expect(() => validateReleaseVersion(value)).toThrow(/release/i);
    }
  });
});

describe('release install arguments', () => {
  it('pins all three packages exactly and produces a lockfile', () => {
    const args = buildReleaseInstallArgs('0.3.8', '/tmp/prefix');
    for (const name of RELEASE_PACKAGES) {
      expect(args).toContain(`${name}@0.3.8`);
    }
    expect(args).toEqual(expect.arrayContaining([
      '--save-exact',
      '--package-lock=true',
      '--no-audit',
      '--no-fund',
    ]));
    expect(args.join(' ')).not.toMatch(/(?:\^|~|latest|workspace:|file:)/);
  });
});

describe('release install verification', () => {
  it('returns the installed bins, package map, lockfile path and hash', async () => {
    const root = tempDir();
    try {
      const expected = writeFakeInstall(root);
      const verified = await verifyReleaseInstall({ installDir: root, version: '0.3.8' });
      expect(verified.runtimeEntry).toBe(expected.runtimeEntry);
      expect(verified.sidecarBin).toBe(expected.sidecarBin);
      expect(verified.lockfilePath).toBe(join(root, 'package-lock.json'));
      expect(verified.lockfileHash).toMatch(/^[a-f0-9]{64}$/);
      expect(verified.packages['@mebular/core']).toBe('0.3.8');
      expect(verified.packages['@mebular/mcp']).toBe('0.3.8');
      expect(verified.packages['@mebular/memory-runtime']).toBe('0.3.8');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed on a mixed-version install', async () => {
    const root = tempDir();
    try {
      writeFakeInstall(root, { mcpVersion: '0.3.7' });
      await expect(verifyReleaseInstall({ installDir: root, version: '0.3.8' }))
        .rejects.toThrow(/mismatch for @mebular\/mcp/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed on a mixed-version nested install', async () => {
    const root = tempDir();
    try {
      writeFakeInstall(root);
      const nested = join(
        root, 'node_modules', '@mebular', 'mcp', 'node_modules', '@mebular', 'core',
      );
      mkdirSync(nested, { recursive: true });
      writeFileSync(join(nested, 'package.json'), JSON.stringify({
        name: '@mebular/core',
        version: '0.3.7',
      }));
      await expect(verifyReleaseInstall({ installDir: root, version: '0.3.8' }))
        .rejects.toThrow(/mismatch for @mebular\/core/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed when an installed bin is missing', async () => {
    const root = tempDir();
    try {
      writeFakeInstall(root);
      rmSync(join(root, 'node_modules', '@mebular', 'memory-runtime', 'bin'), {
        recursive: true,
        force: true,
      });
      await expect(verifyReleaseInstall({ installDir: root, version: '0.3.8' }))
        .rejects.toThrow(/memory-runtime sidecar/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('release path guards', () => {
  it('accepts a runtime entry inside the install directory', async () => {
    const root = tempDir();
    try {
      const { runtimeEntry } = writeFakeInstall(root);
      await expect(assertRuntimeEntryWithinInstallDir(runtimeEntry, root))
        .resolves.toBe(runtimeEntry);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a source-like runtime entry outside the install directory', async () => {
    const install = tempDir();
    const outside = tempDir();
    try {
      writeFakeInstall(install);
      const sourceEntry = join(outside, 'packages', 'mcp', 'bin', 'mebular.mjs');
      mkdirSync(join(outside, 'packages', 'mcp', 'bin'), { recursive: true });
      writeFileSync(sourceEntry, '// source checkout\n');
      await expect(assertRuntimeEntryWithinInstallDir(sourceEntry, install))
        .rejects.toThrow(/outside the release install directory/);
    } finally {
      rmSync(install, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('rejects traversal and missing runtime entries', async () => {
    const install = tempDir();
    const outside = tempDir();
    try {
      writeFakeInstall(install);
      const sibling = join(outside, 'mebular.mjs');
      writeFileSync(sibling, '// escaped\n');
      await expect(assertRuntimeEntryWithinInstallDir(sibling, install))
        .rejects.toThrow(/outside the release install directory/);
      await expect(assertRuntimeEntryWithinInstallDir(join(install, 'missing.mjs'), install))
        .rejects.toThrow(/not an installed file/);
    } finally {
      rmSync(install, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses a release cache inside the benchmark repository', async () => {
    const repoRoot = tempDir();
    try {
      const cacheRoot = join(repoRoot, '.release-cache');
      await expect(assertOutsideRepo(cacheRoot, { repoRoot }))
        .rejects.toThrow(/must not be written inside the benchmark repository/);
      await expect(resolveReleaseTarget({
        version: '0.3.8',
        cacheRoot,
        repoRoot,
        npmCommand: 'definitely-not-npm',
      })).rejects.toThrow(/must not be written inside the benchmark repository/);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('allows an external cache outside the repository', async () => {
    const repoRoot = tempDir();
    const cache = tempDir();
    try {
      await expect(assertOutsideRepo(cache, { repoRoot })).resolves.toBe(cache);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(cache, { recursive: true, force: true });
    }
  });
});
