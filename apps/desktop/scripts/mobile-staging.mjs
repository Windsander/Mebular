// Desktop packaging · Mobile v1 bundle staging
//
// electron-builder 不能对缺失目录做条件 extraResources；因此 prepare-build 总是生成
// `apps/desktop/build/mobile/`（至少含 manifest.json + README.md），再由 electron-builder
// 原样装进 `<resources>/mobile/`。存在移动端构建产物时只复制构建产物，不复制源码/node_modules，
// 也不伪造 access-client / MAS 文件。

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const MOBILE_BUNDLE_SPECS = Object.freeze([
  {
    id: 'access-client',
    label: 'Mebular access-client',
    source: join('mobile', 'apps', 'access-client'),
    dirs: ['dist', 'bin'],
    entries: [
      join('dist', 'access-client.mjs'),
      join('dist', 'cli.mjs'),
      join('dist', 'index.mjs'),
      join('bin', 'access-client.mjs'),
    ],
    binaries: ['access-client', 'access-client.exe'],
  },
  {
    id: 'mas',
    label: 'Mebular Mobile Access Service (MAS)',
    source: join('mobile', 'services', 'mas'),
    dirs: ['dist', 'bin'],
    entries: [
      join('dist', 'mas.mjs'),
      join('dist', 'index.mjs'),
      join('dist', 'cli.mjs'),
      join('bin', 'mas.mjs'),
    ],
    binaries: ['mas', 'mas.exe'],
  },
]);

const SKIP_NAMES = new Set(['node_modules', '.git', '__pycache__', '.DS_Store']);

function shouldCopy(source) {
  const name = source.split(/[\\/]/).pop() ?? '';
  return !SKIP_NAMES.has(name) && !name.endsWith('.pyc') && !name.endsWith('.pyo');
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function copyIfExists(source, target) {
  if (!existsSync(source)) return false;
  mkdirSync(dirname(target), { recursive: true });
  cpSync(source, target, { recursive: true, filter: shouldCopy });
  return true;
}

function findEntry(sourceDir, spec) {
  for (const relativePath of spec.entries) {
    if (isFile(join(sourceDir, relativePath))) {
      return { entry: relativePath.replaceAll('\\', '/'), kind: 'node' };
    }
  }
  for (const name of spec.binaries) {
    if (isFile(join(sourceDir, name))) return { entry: name, kind: 'binary' };
  }
  return null;
}

function stageBundle({ repoRoot, targetRoot, spec }) {
  const sourceDir = join(repoRoot, spec.source);
  if (!existsSync(sourceDir)) {
    return { id: spec.id, label: spec.label, present: false, reason: 'source_missing', source: spec.source };
  }
  const found = findEntry(sourceDir, spec);
  if (!found) {
    return { id: spec.id, label: spec.label, present: false, reason: 'build_missing', source: spec.source };
  }
  const targetDir = join(targetRoot, spec.id);
  mkdirSync(targetDir, { recursive: true });
  for (const dir of spec.dirs) copyIfExists(join(sourceDir, dir), join(targetDir, dir));
  copyIfExists(join(sourceDir, 'package.json'), join(targetDir, 'package.json'));
  copyIfExists(join(sourceDir, 'README.md'), join(targetDir, 'README.md'));
  copyIfExists(join(sourceDir, 'LICENSE'), join(targetDir, 'LICENSE'));
  for (const name of spec.binaries) {
    if (isFile(join(sourceDir, name))) copyIfExists(join(sourceDir, name), join(targetDir, name));
  }
  return {
    id: spec.id,
    label: spec.label,
    present: true,
    source: spec.source,
    entry: join(spec.id, found.entry).replaceAll('\\', '/'),
    kind: found.kind,
  };
}

function readVersion(repoRoot) {
  try {
    const parsed = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf-8'));
    return typeof parsed?.version === 'string' ? parsed.version : null;
  } catch {
    return null;
  }
}

/**
 * 生成 <buildDir>/mobile：manifest + README + 可用的移动端构建产物（若存在）。
 * @returns {{ schemaVersion: number, version: string|null, generatedAt: string, bundles: object[] }}
 */
export function stageMobileBundles({
  repoRoot,
  buildDir,
  version = readVersion(repoRoot),
  now = new Date(),
} = {}) {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) throw new Error('repoRoot 必填');
  if (typeof buildDir !== 'string' || buildDir.length === 0) throw new Error('buildDir 必填');
  const targetRoot = join(buildDir, 'mobile');
  rmSync(targetRoot, { recursive: true, force: true });
  mkdirSync(targetRoot, { recursive: true });
  const bundles = MOBILE_BUNDLE_SPECS.map((spec) => stageBundle({ repoRoot, targetRoot, spec }));
  const manifest = {
    schemaVersion: 1,
    version,
    generatedAt: now.toISOString(),
    distribution: 'bundled-with-desktop-major-release',
    bundles,
  };
  writeFileSync(join(targetRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');
  writeFileSync(join(targetRoot, 'README.md'), buildReadme(manifest), 'utf-8');
  return manifest;
}

function buildReadme(manifest) {
  const rows = manifest.bundles.map((bundle) => (
    `- ${bundle.label}: ${bundle.present ? `present (${bundle.entry})` : `not bundled (${bundle.reason})`}`
  ));
  return [
    '# Mobile bundles (desktop resources)',
    '',
    'This directory is staged by apps/desktop/scripts/prepare-build.mjs and shipped as',
    '`<resources>/mobile` by electron-builder. Only build artifacts are copied; source,',
    'tests and node_modules are excluded. Missing entries are not fabricated.',
    '',
    ...rows,
    '',
    'Desktop reads the access-client from the manifest layout; the MAS is a separate',
    'managed service and its transport/admin credentials never enter the renderer.',
    'See apps/desktop/MOBILE.md for the integration contract and security boundary.',
    '',
  ].join('\n');
}

/** 诊断字符串（不含绝对 home / token）。 */
export function mobileBundleSummary(manifest) {
  return manifest.bundles
    .map((bundle) => `${bundle.id}=${bundle.present ? 'present' : 'absent'}`)
    .join(' ');
}

