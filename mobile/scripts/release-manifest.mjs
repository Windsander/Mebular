#!/usr/bin/env node
/**
 * Generate and validate mobile/release-manifest.json.
 *
 * Required by mobile/docs/COMPATIBILITY.md §4. The generator pins the manifest
 * to the exact core commit, derives the core version from that commit's root
 * package.json, and enforces the release version alignment rule:
 *
 *   mobileVersion = <core line>.0 when mobile is ready at that core release,
 *   otherwise the next effective major (for 0.4.x -> 0.5.0).
 *
 * The core ref must already be merged into the release commit. A manifest is
 * never written if validation fails.
 *
 * Usage:
 *   node scripts/release-manifest.mjs generate \
 *     --mobile-version 0.4.0 --core-ref v0.4.0 --build-number 42
 *   node scripts/release-manifest.mjs validate --file release-manifest.json
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_MOBILE_ROOT = resolve(SCRIPT_DIR, '..');
const DEFAULT_IOS_BUNDLE_ID = 'ai.mebular.app';
const DEFAULT_ANDROID_APPLICATION_ID = 'ai.mebular.app';
const MIN_CORE_VERSION = '0.4.0';

const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

export function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(SEMVER_PATTERN);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function compareSemver(left, right) {
  const a = typeof left === 'string' ? parseSemver(left) : left;
  const b = typeof right === 'string' ? parseSemver(right) : right;
  if (!a || !b) return null;
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return 0;
}

/**
 * 0.x releases use the minor number as the effective major, matching the
 * contract's "0.4.0 or otherwise the next major" language. 1.x+ uses major.
 */
export function effectiveCoreLine(coreVersion) {
  const core = typeof coreVersion === 'string' ? parseSemver(coreVersion) : coreVersion;
  if (!core) return null;
  return core.major === 0
    ? { major: 0, minor: core.minor }
    : { major: core.major, minor: 0 };
}

export function expectedMobileVersions(coreVersion) {
  const core = typeof coreVersion === 'string' ? parseSemver(coreVersion) : coreVersion;
  const line = effectiveCoreLine(core);
  if (!core || !line) return null;
  const current = `${line.major}.${line.minor}.0`;
  const next = core.major === 0
    ? `0.${line.minor + 1}.0`
    : `${line.major + 1}.0.0`;
  return { current, next };
}

export function coreCompatibilityRange(coreVersion) {
  const core = typeof coreVersion === 'string' ? parseSemver(coreVersion) : coreVersion;
  const line = effectiveCoreLine(core);
  if (!core || !line) return null;
  const upper = core.major === 0
    ? `0.${line.minor + 1}.0`
    : `${line.major + 1}.0.0`;
  return `>=${line.major}.${line.minor}.0 <${upper}`;
}

export function versionAlignment(coreVersion, mobileVersion) {
  const core = parseSemver(coreVersion);
  const mobile = parseSemver(mobileVersion);
  if (!core) return { ok: false, errors: [`coreVersion is not a stable semver: ${coreVersion}`] };
  if (!mobile) return { ok: false, errors: [`mobileVersion is not a stable semver: ${mobileVersion}`] };

  const expected = expectedMobileVersions(core);
  const errors = [];
  if (mobile.patch !== 0) {
    errors.push(`mobileVersion must end in .0 (got ${mobileVersion})`);
  }
  if (mobileVersion !== expected.current && mobileVersion !== expected.next) {
    errors.push(
      `mobileVersion ${mobileVersion} must be ${expected.current} (ready at core ${coreVersion}) or ${expected.next} (not ready; next major)`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    current: expected.current,
    next: expected.next,
    readyAtCore: mobileVersion === expected.current,
  };
}

export function masVersionAligned(coreVersion, masVersion) {
  const core = parseSemver(coreVersion);
  const mas = parseSemver(masVersion);
  const line = effectiveCoreLine(core);
  if (!core || !mas || !line) return false;
  return mas.major === line.major && mas.minor === line.minor;
}

function runGit(repoRoot, args) {
  const result = spawnSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) {
    throw new Error(`failed to run git: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(`git ${args.join(' ')} failed in ${repoRoot}${detail ? `: ${detail}` : ''}`);
  }
  return result.stdout.trim();
}

function ensureGitRepo(repoRoot) {
  try {
    runGit(repoRoot, ['rev-parse', '--git-dir']);
  } catch {
    throw new Error(`${repoRoot} is not a git repository`);
  }
}

function assertGitRef(ref) {
  if (typeof ref !== 'string' || ref.length === 0) {
    throw new Error('git ref is required');
  }
  if (ref.startsWith('-') || /[\s\x00-\x1f]/.test(ref)) {
    throw new Error(`invalid git ref: ${ref}`);
  }
}

export function resolveCommit(repoRoot, ref) {
  ensureGitRepo(repoRoot);
  assertGitRef(ref);
  return runGit(repoRoot, ['rev-parse', '--verify', `${ref}^{commit}`]);
}

export function readCoreVersionFromCommit(repoRoot, commit) {
  const content = runGit(repoRoot, ['show', `${commit}:package.json`]);
  let packageJson;
  try {
    packageJson = JSON.parse(content);
  } catch {
    throw new Error(`core commit ${commit} has an invalid root package.json`);
  }
  if (!parseSemver(packageJson.version)) {
    throw new Error(`core commit ${commit} root package.json version is not stable semver: ${packageJson.version}`);
  }
  return packageJson.version;
}

export function readMobileVersion(repoRoot) {
  const path = resolve(repoRoot, 'mobile', 'package.json');
  let packageJson;
  try {
    packageJson = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`mobile package.json is missing or invalid at ${path}`);
  }
  if (!parseSemver(packageJson.version)) {
    throw new Error(`mobile package.json version is not stable semver: ${packageJson.version}`);
  }
  return packageJson.version;
}

export function isAncestor(repoRoot, ancestor, descendant) {
  ensureGitRepo(repoRoot);
  assertGitRef(ancestor);
  assertGitRef(descendant);
  const result = spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw new Error(`failed to run git: ${result.error.message}`);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`git merge-base failed: ${(result.stderr || '').trim()}`);
}

export function tagsPointingAt(repoRoot, commit) {
  const output = runGit(repoRoot, ['tag', '--points-at', commit]);
  const tags = new Set(output ? output.split(/\r?\n/).filter(Boolean) : []);
  // `git tag --points-at` does not list annotated tags (they point at a tag
  // object), so ask describe for the exact tag as well.
  try {
    const described = runGit(repoRoot, ['describe', '--tags', '--exact-match', commit]);
    if (described) tags.add(described);
  } catch {
    // No exact tag; absence is valid and simply omits the tag field.
  }
  return [...tags];
}

export function detectCoreTag(repoRoot, coreCommit) {
  const tags = tagsPointingAt(repoRoot, coreCommit);
  return tags.find((tag) => /^v?\d+\.\d+\.\d+$/.test(tag)) ?? null;
}

export function detectMobileTag(repoRoot, mobileCommit) {
  const tags = tagsPointingAt(repoRoot, mobileCommit);
  return tags.find((tag) => /^mobile-v/.test(tag)) ?? null;
}

function tagCommit(repoRoot, tag) {
  assertGitRef(tag);
  return runGit(repoRoot, ['rev-parse', '--verify', `${tag}^{commit}`]);
}

function asPositiveInteger(value) {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function asPositiveIntegerString(value) {
  if (typeof value === 'number') {
    return asPositiveInteger(value) === null ? null : String(value);
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    return asPositiveInteger(value) === null ? null : value;
  }
  return null;
}

export function generateManifest({
  repoRoot = resolve(DEFAULT_MOBILE_ROOT, '..'),
  coreRef,
  coreVersion: declaredCoreVersion,
  mobileVersion,
  buildNumber,
  protocolVersion = 1,
  masVersion,
  iosBuild,
  androidVersionCode,
  iosBundleId = DEFAULT_IOS_BUNDLE_ID,
  androidApplicationId = DEFAULT_ANDROID_APPLICATION_ID,
  compatibilityCore,
  compatibilityProtocol,
  coreTag,
  mobileTag,
  mobileCommit,
} = {}) {
  ensureGitRepo(repoRoot);
  if (!coreRef) throw new Error('--core-ref is required');

  const resolvedCoreCommit = resolveCommit(repoRoot, coreRef);
  const coreVersion = readCoreVersionFromCommit(repoRoot, resolvedCoreCommit);
  if (declaredCoreVersion !== undefined && declaredCoreVersion !== coreVersion) {
    throw new Error(
      `--core-version ${declaredCoreVersion} does not match root package.json ${coreVersion} at coreCommit ${resolvedCoreCommit}`,
    );
  }
  const resolvedMobileVersion = mobileVersion ?? readMobileVersion(repoRoot);
  const resolvedBuildNumber = asPositiveInteger(buildNumber);
  if (resolvedBuildNumber === null) {
    throw new Error('--build-number must be a positive integer (CI-owned build number)');
  }

  const resolvedProtocolVersion = asPositiveInteger(protocolVersion);
  if (resolvedProtocolVersion === null) {
    throw new Error('--protocol-version must be a positive integer');
  }

  const resolvedIosBuild = asPositiveIntegerString(iosBuild ?? resolvedBuildNumber);
  if (resolvedIosBuild === null) {
    throw new Error('--ios-build must be a positive integer string');
  }
  const resolvedAndroidVersionCode = asPositiveInteger(androidVersionCode ?? resolvedBuildNumber);
  if (resolvedAndroidVersionCode === null) {
    throw new Error('--android-version-code must be a positive integer');
  }

  const alignment = versionAlignment(coreVersion, resolvedMobileVersion);
  if (!alignment.ok) {
    throw new Error(`version alignment failed: ${alignment.errors.join('; ')}`);
  }

  const resolvedMasVersion = masVersion ?? coreVersion;
  if (!parseSemver(resolvedMasVersion)) {
    throw new Error(`--mas-version is not a stable semver: ${resolvedMasVersion}`);
  }

  const head = runGit(repoRoot, ['rev-parse', 'HEAD']);
  const resolvedMobileCommit = mobileCommit ?? head;
  if (!COMMIT_PATTERN.test(resolvedMobileCommit)) {
    throw new Error(`mobile commit must be a full 40-character sha: ${resolvedMobileCommit}`);
  }

  const resolvedCoreTag = coreTag === undefined ? detectCoreTag(repoRoot, resolvedCoreCommit) : coreTag;
  const resolvedMobileTag = mobileTag === undefined ? detectMobileTag(repoRoot, resolvedMobileCommit) : mobileTag;

  const manifest = {
    mobileVersion: resolvedMobileVersion,
    buildNumber: resolvedBuildNumber,
    masVersion: resolvedMasVersion,
    protocolVersion: resolvedProtocolVersion,
    coreVersion,
    coreCommit: resolvedCoreCommit,
    ios: {
      bundleId: iosBundleId,
      build: resolvedIosBuild,
    },
    android: {
      applicationId: androidApplicationId,
      versionCode: resolvedAndroidVersionCode,
    },
    compatibility: {
      core: compatibilityCore ?? coreCompatibilityRange(coreVersion),
      protocol: compatibilityProtocol ?? `${resolvedProtocolVersion}.x`,
    },
    readyAtCore: alignment.readyAtCore,
    mobileCommit: resolvedMobileCommit,
  };
  if (resolvedCoreTag) manifest.coreTag = resolvedCoreTag;
  if (resolvedMobileTag) manifest.mobileTag = resolvedMobileTag;

  const validation = validateManifest(manifest, { repoRoot, checkAncestor: true });
  if (!validation.ok) {
    throw new Error(`generated manifest is invalid:\n${validation.errors.map((error) => `- ${error.message}`).join('\n')}`);
  }

  return { manifest, validation, alignment };
}

export function validateManifest(manifest, { repoRoot = resolve(DEFAULT_MOBILE_ROOT, '..'), checkAncestor = true } = {}) {
  const errors = [];
  const warnings = [];
  const error = (code, message) => errors.push({ code, message });

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, errors: [{ code: 'invalid_manifest', message: 'manifest must be a JSON object' }], warnings };
  }

  for (const field of ['mobileVersion', 'masVersion', 'coreVersion', 'coreCommit']) {
    if (typeof manifest[field] !== 'string' || manifest[field].trim() === '') {
      error('missing_field', `required field ${field} must be a non-empty string`);
    }
  }
  for (const field of ['buildNumber', 'protocolVersion']) {
    if (asPositiveInteger(manifest[field]) === null) {
      error('invalid_field', `required field ${field} must be a positive integer`);
    }
  }

  if (!manifest.ios || typeof manifest.ios !== 'object') {
    error('missing_field', 'required object ios is missing');
  } else {
    if (typeof manifest.ios.bundleId !== 'string' || manifest.ios.bundleId.trim() === '') {
      error('invalid_field', 'ios.bundleId must be a non-empty string');
    }
    if (asPositiveIntegerString(manifest.ios.build) === null) {
      error('invalid_field', 'ios.build must be a positive integer string');
    }
  }

  if (!manifest.android || typeof manifest.android !== 'object') {
    error('missing_field', 'required object android is missing');
  } else {
    if (typeof manifest.android.applicationId !== 'string' || manifest.android.applicationId.trim() === '') {
      error('invalid_field', 'android.applicationId must be a non-empty string');
    }
    if (asPositiveInteger(manifest.android.versionCode) === null) {
      error('invalid_field', 'android.versionCode must be a positive integer');
    }
  }

  if (!manifest.compatibility || typeof manifest.compatibility !== 'object') {
    error('missing_field', 'required object compatibility is missing');
  } else {
    if (typeof manifest.compatibility.core !== 'string') {
      error('invalid_field', 'compatibility.core must be a string');
    }
    if (typeof manifest.compatibility.protocol !== 'string') {
      error('invalid_field', 'compatibility.protocol must be a string');
    }
  }

  const core = parseSemver(manifest.coreVersion);
  const mobile = parseSemver(manifest.mobileVersion);
  const mas = parseSemver(manifest.masVersion);
  const protocolVersion = asPositiveInteger(manifest.protocolVersion);

  if (typeof manifest.coreVersion === 'string' && !core) {
    error('invalid_field', `coreVersion is not a stable semver: ${manifest.coreVersion}`);
  }
  if (typeof manifest.mobileVersion === 'string' && !mobile) {
    error('invalid_field', `mobileVersion is not a stable semver: ${manifest.mobileVersion}`);
  }
  if (typeof manifest.masVersion === 'string' && !mas) {
    error('invalid_field', `masVersion is not a stable semver: ${manifest.masVersion}`);
  }

  if (core && compareSemver(core, MIN_CORE_VERSION) === -1) {
    error('core_too_old', `coreVersion ${manifest.coreVersion} is below the mobile v1 minimum ${MIN_CORE_VERSION}`);
  }

  if (core && mobile) {
    const alignment = versionAlignment(manifest.coreVersion, manifest.mobileVersion);
    for (const message of alignment.errors) error('version_alignment', message);
    if (manifest.readyAtCore !== undefined) {
      if (typeof manifest.readyAtCore !== 'boolean') {
        error('invalid_field', 'readyAtCore must be a boolean when present');
      } else if (manifest.readyAtCore !== alignment.readyAtCore) {
        error(
          'ready_at_core_mismatch',
          `readyAtCore=${manifest.readyAtCore} does not match version alignment (${alignment.readyAtCore})`,
        );
      }
    }
  }

  if (core && mas && !masVersionAligned(manifest.coreVersion, manifest.masVersion)) {
    const line = effectiveCoreLine(core);
    error(
      'mas_version_alignment',
      `masVersion ${manifest.masVersion} must be in core line ${line.major}.${line.minor}.x`,
    );
  }

  if (core && typeof manifest.compatibility?.core === 'string') {
    const expectedRange = coreCompatibilityRange(manifest.coreVersion);
    const normalized = manifest.compatibility.core.replace(/\s+/g, ' ').trim();
    if (normalized !== expectedRange) {
      error(
        'core_compatibility_range',
        `compatibility.core must be ${expectedRange} for core ${manifest.coreVersion}; got ${manifest.compatibility.core}`,
      );
    }
  }

  if (protocolVersion !== null && typeof manifest.compatibility?.protocol === 'string') {
    const expectedProtocol = `${protocolVersion}.x`;
    if (manifest.compatibility.protocol !== expectedProtocol) {
      error(
        'protocol_compatibility_range',
        `compatibility.protocol must be ${expectedProtocol}; got ${manifest.compatibility.protocol}`,
      );
    }
  }

  if (typeof manifest.coreCommit === 'string' && manifest.coreCommit.trim() !== '') {
    if (!COMMIT_PATTERN.test(manifest.coreCommit)) {
      error('invalid_core_commit', 'coreCommit must be a full 40-character lowercase hex sha');
    } else {
      let resolvedCore = null;
      try {
        resolvedCore = resolveCommit(repoRoot, manifest.coreCommit);
      } catch (resolveError) {
        error('unknown_core_commit', `coreCommit cannot be resolved in this repository: ${resolveError.message}`);
      }
      if (resolvedCore && resolvedCore !== manifest.coreCommit) {
        error('invalid_core_commit', `coreCommit did not resolve to itself: ${manifest.coreCommit} -> ${resolvedCore}`);
      }
      if (resolvedCore) {
        try {
          const committedVersion = readCoreVersionFromCommit(repoRoot, resolvedCore);
          if (manifest.coreVersion !== committedVersion) {
            error(
              'core_version_mismatch',
              `coreVersion ${manifest.coreVersion} does not match root package.json ${committedVersion} at coreCommit ${manifest.coreCommit}`,
            );
          }
        } catch (versionError) {
          error('core_version_unreadable', versionError.message);
        }

        if (checkAncestor) {
          let head = null;
          try {
            head = resolveCommit(repoRoot, 'HEAD');
          } catch (headError) {
            error('missing_head', `cannot resolve HEAD for core commit ancestry: ${headError.message}`);
          }
          if (head && !isAncestor(repoRoot, resolvedCore, head)) {
            error(
              'core_commit_not_merged',
              `coreCommit ${manifest.coreCommit} is not an ancestor of HEAD; merge the exact core release commit first`,
            );
          }
        }
      }
    }
  }

  let resolvedMobileCommit = null;
  if (manifest.mobileCommit !== undefined) {
    if (typeof manifest.mobileCommit !== 'string' || !COMMIT_PATTERN.test(manifest.mobileCommit)) {
      error('invalid_mobile_commit', 'mobileCommit must be a full 40-character lowercase hex sha');
    } else {
      try {
        resolvedMobileCommit = resolveCommit(repoRoot, manifest.mobileCommit);
      } catch (resolveError) {
        error('unknown_mobile_commit', `mobileCommit cannot be resolved: ${resolveError.message}`);
      }
      if (resolvedMobileCommit && checkAncestor) {
        const head = resolveCommit(repoRoot, 'HEAD');
        if (!isAncestor(repoRoot, resolvedMobileCommit, head)) {
          error('mobile_commit_not_merged', `mobileCommit ${manifest.mobileCommit} is not an ancestor of HEAD`);
        }
      }
    }
  }

  if (manifest.coreTag !== undefined) {
    if (typeof manifest.coreTag !== 'string' || manifest.coreTag.trim() === '') {
      error('invalid_field', 'coreTag must be a non-empty string when present');
    } else if (typeof manifest.coreCommit === 'string') {
      try {
        const resolvedTag = tagCommit(repoRoot, manifest.coreTag);
        if (resolvedTag !== manifest.coreCommit) {
          error('core_tag_mismatch', `coreTag ${manifest.coreTag} points at ${resolvedTag}, not coreCommit ${manifest.coreCommit}`);
        }
      } catch (tagError) {
        error('unknown_core_tag', tagError.message);
      }
    }
  }

  if (manifest.mobileTag !== undefined) {
    if (typeof manifest.mobileTag !== 'string' || manifest.mobileTag.trim() === '') {
      error('invalid_field', 'mobileTag must be a non-empty string when present');
    } else {
      try {
        const resolvedTag = tagCommit(repoRoot, manifest.mobileTag);
        if (resolvedMobileCommit && resolvedTag !== resolvedMobileCommit) {
          error('mobile_tag_mismatch', `mobileTag ${manifest.mobileTag} points at ${resolvedTag}, not mobileCommit ${manifest.mobileCommit}`);
        } else if (!resolvedMobileCommit && checkAncestor) {
          const head = resolveCommit(repoRoot, 'HEAD');
          if (!isAncestor(repoRoot, resolvedTag, head)) {
            error('mobile_tag_not_merged', `mobileTag ${manifest.mobileTag} is not reachable from HEAD`);
          }
        }
      } catch (tagError) {
        error('unknown_mobile_tag', tagError.message);
      }
    }
  }

  if (manifest.coreTag === undefined) warnings.push('coreTag is absent; tag the core release for traceability');
  if (manifest.mobileTag === undefined) warnings.push('mobileTag is absent; tag the mobile release for traceability');

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    inferred: core && mobile
      ? {
          currentMobileVersion: expectedMobileVersions(core)?.current,
          nextMobileVersion: expectedMobileVersions(core)?.next,
          readyAtCore: manifest.mobileVersion === expectedMobileVersions(core)?.current,
        }
      : null,
  };
}

export function validateManifestFile({ file, repoRoot, checkAncestor = true }) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    return {
      ok: false,
      file,
      errors: [{ code: 'manifest_unreadable', message: `cannot read ${file}: ${error.message}` }],
      warnings: [],
      inferred: null,
      manifest: null,
    };
  }
  return { ...validateManifest(manifest, { repoRoot, checkAncestor }), file, manifest };
}

export function parseArgs(argv) {
  const options = {
    command: undefined,
    repoRoot: resolve(DEFAULT_MOBILE_ROOT, '..'),
    out: resolve(DEFAULT_MOBILE_ROOT, 'release-manifest.json'),
    stdout: false,
    json: false,
    help: false,
    checkAncestor: true,
  };

  const takeValue = (index, flag) => {
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    switch (argument) {
      case 'generate':
      case 'validate':
        if (options.command) throw new Error('only one command may be specified');
        options.command = argument;
        break;
      case '--mobile-version':
        options.mobileVersion = takeValue(index, argument);
        index += 1;
        break;
      case '--core-ref':
        options.coreRef = takeValue(index, argument);
        index += 1;
        break;
      case '--core-version':
        options.coreVersion = takeValue(index, argument);
        index += 1;
        break;
      case '--build-number':
        options.buildNumber = takeValue(index, argument);
        index += 1;
        break;
      case '--protocol-version':
        options.protocolVersion = takeValue(index, argument);
        index += 1;
        break;
      case '--mas-version':
        options.masVersion = takeValue(index, argument);
        index += 1;
        break;
      case '--ios-build':
        options.iosBuild = takeValue(index, argument);
        index += 1;
        break;
      case '--android-version-code':
        options.androidVersionCode = takeValue(index, argument);
        index += 1;
        break;
      case '--ios-bundle-id':
        options.iosBundleId = takeValue(index, argument);
        index += 1;
        break;
      case '--android-application-id':
        options.androidApplicationId = takeValue(index, argument);
        index += 1;
        break;
      case '--core-tag':
        options.coreTag = takeValue(index, argument);
        index += 1;
        break;
      case '--mobile-tag':
        options.mobileTag = takeValue(index, argument);
        index += 1;
        break;
      case '--out':
        options.out = resolve(process.cwd(), takeValue(index, argument));
        index += 1;
        break;
      case '--repo-root':
        options.repoRoot = resolve(process.cwd(), takeValue(index, argument));
        index += 1;
        break;
      case '--file':
        options.file = resolve(process.cwd(), takeValue(index, argument));
        index += 1;
        break;
      case '--stdout':
        options.stdout = true;
        break;
      case '--json':
        options.json = true;
        break;
      case '--no-ancestor-check':
        options.checkAncestor = false;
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
  console.log(`Release manifest

Usage:
  node scripts/release-manifest.mjs generate --core-ref <tag|sha> --build-number <n> [options]
  node scripts/release-manifest.mjs validate --file <release-manifest.json> [options]

Generate options:
  --mobile-version <v>       Defaults to mobile/package.json version
  --core-ref <tag|sha>       Required; must be merged into HEAD
  --core-version <v>         Optional; must equal root package.json at coreCommit
  --build-number <n>         Required positive integer (CI-owned)
  --protocol-version <n>     Default 1
  --mas-version <v>          Defaults to the core version
  --ios-build <n>            Defaults to build number
  --android-version-code <n> Defaults to build number
  --ios-bundle-id <id>       Default ai.mebular.app
  --android-application-id   Default ai.mebular.app
  --core-tag <tag>           Defaults to an exact semver tag at coreCommit
  --mobile-tag <tag>         Defaults to an exact mobile-v* tag at mobileCommit
  --out <p>                  Default mobile/release-manifest.json
  --stdout                   Print manifest JSON instead of writing a file
  --repo-root <p>            Repository root (default parent of mobile/)

Validate options:
  --file <p>                 Default mobile/release-manifest.json
  --no-ancestor-check        Skip core/mobile commit ancestry checks
  --json                     Print the validation result JSON

  -h, --help                 Show this help
`);
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function printValidation(result) {
  if (result.ok) {
    console.log('Release manifest valid.');
  } else {
    console.error('Release manifest invalid:');
    for (const item of result.errors) console.error(`  [${item.code}] ${item.message}`);
  }
  for (const warning of result.warnings ?? []) console.log(`  warning: ${warning}`);
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`release-manifest: ${error.message}`);
    return 2;
  }

  if (options.help) {
    printHelp();
    return 0;
  }
  if (!options.command) {
    console.error('release-manifest: expected generate or validate (use --help)');
    return 2;
  }

  if (options.command === 'generate') {
    if (!options.coreRef) {
      console.error('release-manifest: --core-ref is required');
      return 2;
    }
    const buildNumber = options.buildNumber ?? process.env.GITHUB_RUN_NUMBER;
    if (!buildNumber) {
      console.error('release-manifest: --build-number is required');
      return 2;
    }

    let generated;
    try {
      generated = generateManifest({
        repoRoot: options.repoRoot,
        coreRef: options.coreRef,
        coreVersion: options.coreVersion,
        mobileVersion: options.mobileVersion,
        buildNumber,
        protocolVersion: options.protocolVersion ?? 1,
        masVersion: options.masVersion,
        iosBuild: options.iosBuild,
        androidVersionCode: options.androidVersionCode,
        iosBundleId: options.iosBundleId,
        androidApplicationId: options.androidApplicationId,
        coreTag: options.coreTag,
        mobileTag: options.mobileTag,
      });
    } catch (error) {
      console.error(`release-manifest: ${error.message}`);
      return 1;
    }

    const json = `${JSON.stringify(generated.manifest, null, 2)}\n`;
    if (options.stdout) {
      process.stdout.write(json);
    } else {
      writeJson(options.out, generated.manifest);
      console.log(
        `release manifest written: ${options.out} (${generated.manifest.mobileVersion}, build ${generated.manifest.buildNumber}, core ${generated.manifest.coreVersion}@${generated.manifest.coreCommit.slice(0, 12)})`,
      );
    }
    if (options.json && !options.stdout) {
      console.log(JSON.stringify(generated.validation, null, 2));
    }
    return 0;
  }

  const file = options.file ?? resolve(DEFAULT_MOBILE_ROOT, 'release-manifest.json');
  if (!existsSync(file)) {
    console.error(`release-manifest: file not found: ${file}`);
    return 1;
  }

  const result = validateManifestFile({
    file,
    repoRoot: options.repoRoot,
    checkAncestor: options.checkAncestor,
  });
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printValidation(result);
  }
  return result.ok ? 0 : 1;
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  process.exitCode = main();
}
