// Exact published-release runtime target.
//
// The benchmark never starts a Mebular source checkout. It installs the three
// published packages below into a temporary npm prefix (or an explicit external
// cache) and starts the installed CLI/sidecar from that prefix:
//
//   @mebular/core@<version>
//   @mebular/mcp@<version>
//   @mebular/memory-runtime@<version>
//
// Every step fails closed. There is no source fallback, no `latest`, no range
// and no implicit version. Release files are never written inside this repo.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { run } from './child-process.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const BENCH_REPO_ROOT = resolve(here, '..', '..', '..');

export const DEFAULT_RELEASE_VERSION = '0.3.8';
export const RELEASE_PACKAGES = [
  '@mebular/core',
  '@mebular/mcp',
  '@mebular/memory-runtime',
];

const MCP_BIN = join('node_modules', '@mebular', 'mcp', 'bin', 'mebular.mjs');
const SIDECAR_BIN = join(
  'node_modules',
  '@mebular',
  'memory-runtime',
  'bin',
  'mebular-memory-runtime.mjs',
);

// Semver release only: three numeric components plus optional prerelease/build.
// Deliberately rejects ranges (`^`, `~`, `*`, `x`), `latest`, dist-tags, `v`
// prefixes, git/file/url specs, four-part versions and empty values.
const EXACT_SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** True when `raw` is an exact published semver, never a range or tag. */
export function isExactReleaseVersion(raw) {
  return typeof raw === 'string' && raw.length > 0 && EXACT_SEMVER_RE.test(raw);
}

/** Validate and normalize a release version, throwing on anything inexact. */
export function validateReleaseVersion(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(
      'Release target requires an explicit exact version (for example 0.3.8); '
      + 'implicit versions, ranges, dist-tags and source paths are rejected',
    );
  }
  const value = raw.trim();
  if (!isExactReleaseVersion(value)) {
    throw new Error(
      `Invalid release version "${raw}": expected an exact semver such as ${DEFAULT_RELEASE_VERSION} `
      + '(ranges, latest, dist-tags, file/git/url specs and implicit versions are rejected)',
    );
  }
  return value;
}

async function canonical(path) {
  const absolute = resolve(path);
  try {
    return await realpath(absolute);
  } catch {
    // Resolve a missing leaf through its existing parent so `/var` and
    // `/private/var` spellings cannot defeat the containment check.
    const parent = dirname(absolute);
    if (parent === absolute) return absolute;
    return join(await canonical(parent), absolute.slice(parent.length).replace(/^[/\\]+/, ''));
  }
}

function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Refuse to place an install/cache directory inside the benchmark repository. */
export async function assertOutsideRepo(directory, { repoRoot = BENCH_REPO_ROOT } = {}) {
  const target = await canonical(directory);
  const root = await canonical(repoRoot);
  if (isInside(root, target)) {
    throw new Error(
      `Release files must not be written inside the benchmark repository: ${directory}`,
    );
  }
  return resolve(directory);
}

/**
 * Guard the runtime entry started by the bridge. The entry must be a real file
 * inside the verified release install directory; a source checkout entry, a
 * sibling, a traversal or a missing file is rejected.
 */
export async function assertRuntimeEntryWithinInstallDir(runtimeEntry, installDir) {
  if (typeof runtimeEntry !== 'string' || runtimeEntry.trim().length === 0) {
    throw new Error('Runtime entry is required (release install did not provide one)');
  }
  if (typeof installDir !== 'string' || installDir.trim().length === 0) {
    throw new Error('Runtime install directory is required');
  }
  const install = await canonical(installDir);
  const entry = await canonical(runtimeEntry);
  if (!isInside(install, entry)) {
    throw new Error(`Runtime entry is outside the release install directory: ${runtimeEntry}`);
  }
  const info = await stat(entry).catch(() => null);
  if (!info || !info.isFile()) {
    throw new Error(`Runtime entry is not an installed file: ${runtimeEntry}`);
  }
  return resolve(runtimeEntry);
}

/** npm arguments for an exact, lockfile-producing install into `installDir`. */
export function buildReleaseInstallArgs(version, installDir) {
  return [
    'install',
    '--prefix', installDir,
    '--save-exact',
    '--package-lock=true',
    '--no-audit',
    '--no-fund',
    ...RELEASE_PACKAGES.map((name) => `${name}@${version}`),
  ];
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function readPackageVersion(installDir, name) {
  const path = join(installDir, 'node_modules', ...name.split('/'), 'package.json');
  let parsed;
  try {
    parsed = await readJson(path);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(`Release install is missing ${name} at ${path}`);
    }
    throw error;
  }
  if (typeof parsed.version !== 'string') {
    throw new Error(`Release install returned no version for ${name}`);
  }
  return parsed.version;
}

/**
 * Every installed `@mebular/*` package at any depth of the npm tree. The
 * bundled `node_modules/@mebular/core/packages/*` workspace manifests are not
 * installs, so only direct children of an `@mebular` scope directory count.
 */
async function listInstalledMebularPackages(installDir) {
  const packages = [];
  const seen = new Set();

  async function walk(directory) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === '.bin') continue;
      const path = join(directory, entry.name);
      if (entry.name === '@mebular') {
        const scoped = await readdir(path, { withFileTypes: true }).catch(() => []);
        for (const child of scoped) {
          if (!child.isDirectory()) continue;
          const name = `@mebular/${child.name}`;
          const packagePath = join(path, child.name, 'package.json');
          if (seen.has(packagePath)) continue;
          try {
            const parsed = await readJson(packagePath);
            if (typeof parsed.version === 'string') {
              seen.add(packagePath);
              packages.push({ name, version: parsed.version, path: packagePath });
            }
          } catch {
            // A scoped directory without package.json is not an installed package.
          }
        }
        // Continue into the packages to find nested node_modules.
        for (const child of scoped) {
          if (child.isDirectory()) await walk(join(path, child.name));
        }
      } else {
        await walk(path);
      }
    }
  }

  await walk(join(installDir, 'node_modules'));
  return packages.sort((left, right) => left.path.localeCompare(right.path));
}

async function sha256File(path) {
  const bytes = await readFile(path);
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Verify a completed install: every installed @mebular package is exactly the
 * target version, the lockfile exists, and both installed bins are real files.
 */
export async function verifyReleaseInstall({ installDir, version }) {
  const expected = validateReleaseVersion(version);
  const packages = {};
  for (const name of RELEASE_PACKAGES) {
    const actual = await readPackageVersion(installDir, name);
    if (actual !== expected) {
      throw new Error(
        `Release install mismatch for ${name}: expected ${expected}, found ${actual}`,
      );
    }
    packages[name] = actual;
  }

  for (const { name, version: actual } of await listInstalledMebularPackages(installDir)) {
    if (actual !== expected) {
      throw new Error(
        `Release install mismatch for ${name}: expected ${expected}, found ${actual} `
        + '(refusing a mixed-version runtime)',
      );
    }
    packages[name] = actual;
  }

  const runtimeEntry = join(installDir, MCP_BIN);
  const sidecarBin = join(installDir, SIDECAR_BIN);
  for (const [label, path] of [['mebular CLI', runtimeEntry], ['memory-runtime sidecar', sidecarBin]]) {
    const info = await stat(path).catch(() => null);
    if (!info || !info.isFile()) {
      throw new Error(`Release install is missing the installed ${label}: ${path}`);
    }
  }

  const lockfilePath = join(installDir, 'package-lock.json');
  if (!existsSync(lockfilePath)) {
    throw new Error(`Release install did not produce a lockfile: ${lockfilePath}`);
  }

  return {
    packages,
    runtimeEntry,
    sidecarBin,
    lockfilePath,
    lockfileHash: await sha256File(lockfilePath),
  };
}

async function runNpmInstall({ installDir, version, npmCommand, timeoutMs }) {
  const result = await run(npmCommand, buildReleaseInstallArgs(version, installDir), {
    cwd: installDir,
    timeoutMs,
  });
  if (result.code !== 0) {
    const tail = String(result.stderr ?? '').trim().split('\n').slice(-3).join(' | ');
    throw new Error(
      `npm install for @mebular/*@${version} failed (exit ${result.code ?? result.signal ?? 'unknown'})`
      + `${tail ? `: ${tail}` : ''}`,
    );
  }
}

async function installFresh({ targetDir, version, npmCommand, timeoutMs }) {
  await mkdir(targetDir, { recursive: true });
  await runNpmInstall({ installDir: targetDir, version, npmCommand, timeoutMs });
  return verifyReleaseInstall({ installDir: targetDir, version });
}

async function installIntoCache({ cacheRoot, version, npmCommand, timeoutMs }) {
  const targetDir = join(cacheRoot, version);
  if (existsSync(targetDir)) {
    try {
      const verified = await verifyReleaseInstall({ installDir: targetDir, version });
      return { installDir: targetDir, verified, reused: true };
    } catch {
      // A partial or mixed-version cache entry is discarded, never trusted.
      await rm(targetDir, { recursive: true, force: true });
    }
  }

  await mkdir(cacheRoot, { recursive: true });
  const staging = await mkdtemp(join(cacheRoot, `.staging-${version}-`));
  try {
    await installFresh({
      targetDir: staging,
      version,
      npmCommand,
      timeoutMs,
    });
    await rm(targetDir, { recursive: true, force: true });
    await rename(staging, targetDir);
    // Re-verify at the final path so no returned bin points at the removed
    // staging directory.
    const verified = await verifyReleaseInstall({ installDir: targetDir, version });
    return { installDir: targetDir, verified, reused: false };
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Resolve an exact published release into a temporary or cached install.
 *
 * @param {{
 *   version: string,
 *   cacheRoot?: string|null,
 *   repoRoot?: string,
 *   npmCommand?: string,
 *   timeoutMs?: number,
 * }} options
 * @returns {Promise<{
 *   version: string,
 *   installDir: string,
 *   runtimeEntry: string,
 *   sidecarBin: string,
 *   packages: Record<string, string>,
 *   lockfilePath: string,
 *   lockfileHash: string,
 *   cached: boolean,
 * }>}
 */
export async function resolveReleaseTarget({
  version,
  cacheRoot = null,
  repoRoot = BENCH_REPO_ROOT,
  npmCommand = 'npm',
  timeoutMs = 300_000,
} = {}) {
  const exact = validateReleaseVersion(version);

  let installDir;
  let verified;
  let cached = false;
  if (cacheRoot !== null && cacheRoot !== undefined && String(cacheRoot).trim().length > 0) {
    const cache = resolve(String(cacheRoot));
    await assertOutsideRepo(cache, { repoRoot });
    const installed = await installIntoCache({
      cacheRoot: cache,
      version: exact,
      npmCommand,
      timeoutMs,
    });
    installDir = installed.installDir;
    verified = installed.verified;
    cached = installed.reused;
  } else {
    installDir = await mkdtemp(join(tmpdir(), `mebular-release-${exact}-`));
    await assertOutsideRepo(installDir, { repoRoot });
    verified = await installFresh({
      targetDir: installDir,
      version: exact,
      npmCommand,
      timeoutMs,
    });
  }

  return {
    version: exact,
    installDir,
    runtimeEntry: verified.runtimeEntry,
    sidecarBin: verified.sidecarBin,
    packages: verified.packages,
    lockfilePath: verified.lockfilePath,
    lockfileHash: verified.lockfileHash,
    cached,
  };
}

/** Evidence-safe release summary: no local paths or tokens. */
export function releaseEvidence(target) {
  return {
    version: target.version,
    packages: target.packages,
    lockfileHash: target.lockfileHash,
    installDir: '<release-install>',
    cached: target.cached === true,
  };
}
