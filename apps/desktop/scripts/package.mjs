#!/usr/bin/env node
// Mebular 桌面 App · 安装包/目录包统一构建入口（D/Electron gate）
//
// 顺序：prepare-runtime（含 better-sqlite3 ABI 146 准备 + build info）→ prepare-build
//       → electron-builder → packaged Electron probe（实际打包 executable + AB+D 披露）。
// --allow-l1-only 会透传到 prepare-runtime（native 不可用时允许 L1-only 披露构建）；
// 默认任何 native 准备/probe 失败都使构建失败。

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');

function fail(message) {
  console.error(`✗ [desktop:package] ${message}`);
  process.exit(1);
}

function usage() {
  console.log(`用法：node apps/desktop/scripts/package.mjs --target <dir|mac|win|linux> [--allow-l1-only] [--arch <arch>] [--slice <x64|arm64>]

  --target <t>      dir（本机目录包）| mac（universal DMG）| win（NSIS x64）| linux（AppImage+deb x64）
  --allow-l1-only   native SQLite 准备失败时允许产出 L1-only 披露构建（默认失败）
  --arch <arch>     覆盖原生模块目标架构（mac 默认 universal；win/linux 默认 x64；dir 默认本机）
  --slice <arch>    可选：只探测指定 slice 并生成独立 gate 报告（CI 分 arch 产出后由 verify-ab-d-gate 合并）
`);
}

function parseArgs(argv) {
  const out = { target: null, allowL1Only: false, arch: null, slice: null };
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i]);
    if (token === '--help' || token === '-h') return { help: true };
    if (token === '--allow-l1-only') { out.allowL1Only = true; continue; }
    if (token === '--target' || token === '--arch' || token === '--slice') {
      const value = argv[i + 1];
      if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) fail(`参数 ${token} 缺少值`);
      out[token.slice(2)] = value;
      i += 1;
      continue;
    }
    if (token.startsWith('--target=')) { out.target = token.slice('--target='.length); continue; }
    if (token.startsWith('--arch=')) { out.arch = token.slice('--arch='.length); continue; }
    if (token.startsWith('--slice=')) { out.slice = token.slice('--slice='.length); continue; }
    fail(`未知参数：${token}`);
  }
  return out;
}

const parsed = parseArgs(process.argv.slice(2));
if (parsed.help) {
  usage();
  process.exit(0);
}
if (!parsed.target) {
  usage();
  fail('缺少 --target');
}

const TARGETS = {
  dir: {
    builderArgs: ['--dir'],
    defaultArch: process.arch,
  },
  mac: {
    builderArgs: ['--mac', '--universal'],
    defaultArch: 'universal',
  },
  win: {
    builderArgs: ['--win', '--x64'],
    defaultArch: 'x64',
  },
  linux: {
    builderArgs: ['--linux', '--x64'],
    defaultArch: 'x64',
  },
};
const target = TARGETS[parsed.target];
if (!target) fail(`未知 --target：${parsed.target}`);

const targetArch = parsed.arch ?? target.defaultArch;

function childEnv() {
  const env = { ...process.env };
  // 若构建脚本本身由 Electron 作为 Node 运行（ELECTRON_RUN_AS_NODE），显式把标志
  // 传给子进程，避免 Electron 以主进程模式解析 CLI 参数。
  if (typeof process.versions?.electron === 'string' && process.versions.electron.length > 0) {
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  return env;
}

function run(label, command, args, options = {}) {
  console.log(`[desktop:package] ${label}`);
  const result = spawnSync(command, args, {
    cwd: appDir,
    stdio: 'inherit',
    env: childEnv(),
    ...options,
  });
  if (result.error) fail(`${label} 无法启动：${String(result.error.message ?? result.error)}`);
  if (result.status !== 0) {
    fail(`${label} 失败（退出码 ${String(result.status ?? result.signal ?? 'unknown')}）`);
  }
}

const prepareRuntimeScript = join(here, 'prepare-runtime.mjs');
const prepareBuildScript = join(here, 'prepare-build.mjs');
const builderCli = join(appDir, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js');
const probeScript = join(here, 'probe-electron-package.mjs');
if (!existsSync(builderCli)) {
  fail('未找到 apps/desktop/node_modules/electron-builder；请先 npm ci --prefix apps/desktop');
}

const runtimeArgs = [
  prepareRuntimeScript,
  ...(parsed.allowL1Only ? ['--allow-l1-only'] : []),
  ...(targetArch ? ['--arch', targetArch] : []),
];
function cleanupOldGateReports() {
  const distDir = join(appDir, 'dist');
  if (!existsSync(distDir)) return;
  for (const name of readdirSync(distDir)) {
    if (/^ab-d-gate-.*\.json$/i.test(name)) rmSync(join(distDir, name), { force: true });
  }
}

run('prepare-runtime（发布 tarball + D native SQLite 准备）', process.execPath, runtimeArgs);
run('prepare-build（adapters/mobile/locales 检查）', process.execPath, [prepareBuildScript]);
cleanupOldGateReports();
run('electron-builder', process.execPath, [
  builderCli,
  '--config', 'electron-builder.yml',
  ...target.builderArgs,
  '--publish', 'never',
]);
if (parsed.slice && parsed.slice !== 'x64' && parsed.slice !== 'arm64') {
  fail(`非法 --slice：${parsed.slice}（可选：x64, arm64）`);
}
run('packaged Electron probe（AB+D gate）', process.execPath, [
  probeScript,
  '--dist', join(appDir, 'dist'),
  '--platform', process.platform,
  '--target-arch', targetArch,
  ...(parsed.slice ? ['--slice', parsed.slice] : []),
]);
if (parsed.target === 'mac' && process.platform === 'darwin') {
  const dmgVerifyScript = join(here, 'verify-macos-dmg.mjs');
  run('macOS DMG 验证（SHA256 / hdiutil / 架构 / ABI / build info）', process.execPath, [
    dmgVerifyScript,
    '--dist', join(appDir, 'dist'),
    ...(parsed.allowL1Only ? ['--allow-l1-only'] : []),
  ]);
}

const buildInfoPath = join(appDir, 'runtime', 'build-info.json');
if (!existsSync(buildInfoPath)) fail('prepare-runtime 未生成 runtime/build-info.json');
const buildInfo = JSON.parse(readFileSync(buildInfoPath, 'utf-8'));
console.log(`[desktop:package] ✓ D gate 产物完成（target=${parsed.target} arch=${targetArch} l1Only=${buildInfo.l1Only === true}）`);
if (buildInfo.l1Only === true) {
  console.log(`[desktop:package] ⚠ L1-only 披露构建（reason=${String(buildInfo.l1OnlyReason)}）`);
}
