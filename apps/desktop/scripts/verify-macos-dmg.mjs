#!/usr/bin/env node
// D/Electron macOS DMG 验证（本地 dist:mac 与 CI desktop-macos 共用）
//
// 断言：
//   - 找到唯一/最新的 .dmg，非空，输出 SHA256 与大小；
//   - hdiutil verify 校验 DMG 校验和/结构；
//   - hdiutil attach -readonly 挂载后校验 Mebular.app：
//     runtime-build-info.json 合法且与仓库版本/Electron 42.11.18/ABI 146/better-sqlite3 版本一致；
//     executable 与 better_sqlite3.node（如需 native）包含目标架构（universal=x86_64+arm64）；
//     better_sqlite3.node SHA256 与 build-info 记录一致；sqlite boot helper 0644 可读；
//     L1-only 披露构建默认拒绝验证，仅显式 --allow-l1-only 接受（并校验 native 二进制已移除）。
//
// 用法：
//   node apps/desktop/scripts/verify-macos-dmg.mjs [--dist apps/desktop/dist] [--dmg <file>] [--allow-l1-only]

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXPECTED_ELECTRON_ABI,
  EXPECTED_ELECTRON_VERSION,
  NATIVE_BINARY_RELATIVE,
  NATIVE_SQLITE_MODULE,
  NATIVE_SQLITE_VERSION,
} from './lib/native-sqlite.mjs';
import {
  RUNTIME_BUILD_INFO_FILE,
  readRuntimeBuildInfoFile,
} from '../src/main/runtime-disclosure.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');
const repoRoot = join(appDir, '..', '..');

function fail(message) {
  console.error(`✗ [desktop:dmg] ${message}`);
  process.exit(1);
}

function usage() {
  console.log(`用法：node apps/desktop/scripts/verify-macos-dmg.mjs [--dist <dir>] [--dmg <file>] [--allow-l1-only]

  --dist <dir>       electron-builder 输出目录（默认 apps/desktop/dist）
  --dmg <file>       直接指定 DMG 文件（优先于 --dist 扫描）
  --allow-l1-only    显式允许验证 L1-only 披露构建的 DMG（默认拒绝）
`);
}

function parseArgs(argv) {
  const out = { dist: null, dmg: null, allowL1Only: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i]);
    if (token === '--help' || token === '-h') { out.help = true; continue; }
    if (token === '--allow-l1-only') { out.allowL1Only = true; continue; }
    if (token === '--dist' || token === '--dmg') {
      const value = argv[i + 1];
      if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) fail(`参数 ${token} 缺少值`);
      out[token.slice(2)] = value;
      i += 1;
      continue;
    }
    if (token.startsWith('--dist=')) { out.dist = token.slice('--dist='.length); continue; }
    if (token.startsWith('--dmg=')) { out.dmg = token.slice('--dmg='.length); continue; }
    fail(`未知参数：${token}`);
  }
  return out;
}

function sha256File(file) {
  const hash = createHash('sha256');
  hash.update(readFileSync(file));
  return hash.digest('hex');
}

function lipoArchs(file) {
  const result = spawnSync('lipo', ['-archs', file], { encoding: 'utf-8' });
  if (result.error || result.status !== 0) return null;
  return String(result.stdout ?? '').trim().split(/\s+/).filter(Boolean).sort();
}

function requiredExecutableArchs(targetArch) {
  if (targetArch === 'universal') return ['arm64', 'x86_64'];
  if (targetArch === 'x64') return ['x86_64'];
  if (targetArch === 'arm64') return ['arm64'];
  return null;
}

function findDmg({ dist, dmg }) {
  if (dmg) return resolve(process.cwd(), dmg);
  const dir = resolve(process.cwd(), dist ?? join(appDir, 'dist'));
  if (!existsSync(dir) || !statSync(dir).isDirectory()) fail(`DMG 输出目录不存在：${dir}`);
  const candidates = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.dmg'))
    .map((entry) => join(dir, entry.name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (candidates.length === 0) fail(`未在 ${dir} 找到 .dmg（需先完成 dist:mac）`);
  return candidates[0];
}

function mountDmg(dmgPath) {
  const mountRoot = mkdtempSync(join(tmpdir(), 'mebular-dmg-'));
  const mountPoint = join(mountRoot, 'mnt');
  try { mkdirSync(mountPoint, { recursive: true, mode: 0o700 }); } catch { /* ignore */ }
  const attach = spawnSync('hdiutil', [
    'attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mountPoint, dmgPath,
  ], { encoding: 'utf-8', timeout: 120_000 });
  if (attach.error || attach.status !== 0) {
    try { rmSync(mountRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    throw new Error(`hdiutil attach 失败（status=${String(attach.status)}）：${String(attach.stderr ?? attach.error ?? '').slice(-1200)}`);
  }
  return {
    mountPoint,
    cleanup: () => {
      spawnSync('hdiutil', ['detach', mountPoint, '-force', '-quiet'], {
        encoding: 'utf-8',
        timeout: 60_000,
      });
      try { rmSync(mountRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }
  if (process.platform !== 'darwin') fail('macOS DMG 验证仅能在 macOS 主机运行');

  const dmgPath = findDmg({ dist: args.dist, dmg: args.dmg });
  if (!existsSync(dmgPath)) fail(`DMG 不存在：${dmgPath}`);
  const size = statSync(dmgPath).size;
  if (size <= 0) fail(`DMG 为空文件：${dmgPath}`);

  let failed = 0;
  let passed = 0;
  const check = (label, ok, detail = '') => {
    if (ok) {
      passed += 1;
      console.log(`  ✓ ${label}${detail ? `（${detail}）` : ''}`);
    } else {
      failed += 1;
      console.log(`  ✗ ${label}${detail ? `（${detail}）` : ''}`);
    }
  };

  const version = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf-8')).version;
  console.log('Mebular macOS DMG 验证');
  console.log('===============================');
  console.log(`dmg: ${dmgPath}`);
  console.log(`size: ${size} bytes`);
  const digest = sha256File(dmgPath);
  console.log(`sha256: ${digest}`);
  check('DMG 非空', size > 0, `${size} bytes`);
  check('DMG SHA256 已计算', /^[0-9a-f]{64}$/.test(digest), digest);

  const verify = spawnSync('hdiutil', ['verify', dmgPath], { encoding: 'utf-8', timeout: 180_000 });
  check('hdiutil verify 通过', !verify.error && verify.status === 0,
    verify.error ? String(verify.error.message ?? verify.error) : `status=${String(verify.status)}`);
  if (verify.status !== 0) {
    console.log('===============================');
    console.log(`✗ macOS DMG 验证失败（${failed}/${passed + failed}）`);
    process.exit(1);
  }

  let mounted = null;
  try {
    mounted = mountDmg(dmgPath);
    check('DMG 只读挂载成功', existsSync(mounted.mountPoint), '');
    const appPath = join(mounted.mountPoint, 'Mebular.app');
    const resources = join(appPath, 'Contents', 'Resources');
    const executable = join(appPath, 'Contents', 'MacOS', 'Mebular');
    check('DMG 内 Mebular.app 存在', existsSync(appPath) && existsSync(resources) && existsSync(executable), '');
    if (!existsSync(appPath) || !existsSync(resources) || !existsSync(executable)) {
      throw new Error('DMG 内缺少 Mebular.app/Contents/{MacOS/Mebular,Resources}');
    }

    const buildInfoResolution = readRuntimeBuildInfoFile(join(resources, RUNTIME_BUILD_INFO_FILE));
    check('runtime-build-info.json 存在且合法', buildInfoResolution.status === 'valid',
      buildInfoResolution.error ?? '');
    if (buildInfoResolution.status !== 'valid') throw new Error('runtime-build-info.json 无效');
    const info = buildInfoResolution.info;
    check('build info appVersion 与仓库版本一致', info.appVersion === version, String(info.appVersion));
    check('build info targetPlatform=darwin', info.targetPlatform === 'darwin', String(info.targetPlatform));
    check(`build info Electron/ABI = ${EXPECTED_ELECTRON_VERSION}/${EXPECTED_ELECTRON_ABI}`,
      info.electronVersion === EXPECTED_ELECTRON_VERSION && info.electronAbi === EXPECTED_ELECTRON_ABI,
      `${info.electronVersion}/${info.electronAbi}`);
    check('build info better-sqlite3 lockstep',
      info.nativeSqlite.module === NATIVE_SQLITE_MODULE && info.nativeSqlite.version === NATIVE_SQLITE_VERSION,
      `${info.nativeSqlite.module}@${info.nativeSqlite.version}`);

    const expectedArchs = requiredExecutableArchs(info.targetArch);
    check('build info targetArch 合法（universal/x64/arm64）', Boolean(expectedArchs), String(info.targetArch));
    if (!expectedArchs) throw new Error(`未知 targetArch=${String(info.targetArch)}`);

    const executableArchs = lipoArchs(executable);
    check(`executable 架构包含 ${expectedArchs.join('+')}`,
      Array.isArray(executableArchs)
        && expectedArchs.every((arch) => executableArchs.includes(arch)),
      JSON.stringify(executableArchs));

    const helper = join(resources, 'node_modules', '@mebular', 'core', 'dist', 'storage', 'sqlite-boot-helper.mjs');
    check('AB sqlite-boot-helper.mjs 在 DMG 内可读且 0644',
      existsSync(helper) && (statSync(helper).mode & 0o777) === 0o644,
      existsSync(helper) ? `0${(statSync(helper).mode & 0o777).toString(8)}` : '缺失');
    if (existsSync(helper)) {
      const helperText = readFileSync(helper, 'utf-8');
      check('sqlite-boot-helper.mjs 使用 node:sqlite', helperText.includes("from 'node:sqlite'"));
    }

    if (info.l1Only === true) {
      check('L1-only 构建记录 reason', typeof info.l1OnlyReason === 'string' && info.l1OnlyReason.length > 0,
        String(info.l1OnlyReason));
      const nativePath = join(resources, 'node_modules', NATIVE_SQLITE_MODULE, NATIVE_BINARY_RELATIVE);
      check('L1-only 构建不携带 better_sqlite3.node', !existsSync(nativePath),
        existsSync(nativePath) ? '仍存在 native 二进制' : 'absent');
      if (args.allowL1Only) {
        console.log(`  ⚠ [allow-l1-only] 接受 L1-only 披露 DMG（reason=${String(info.l1OnlyReason)}）`);
      } else {
        check('DMG 门禁拒绝 L1-only 披露构建（需显式 --allow-l1-only）', false, 'l1Only=true');
      }
    } else {
      check('非 L1-only 构建 nativeSqlite.prepared=true',
        info.nativeSqlite.prepared === true, String(info.nativeSqlite.prepared));
      const nativePath = join(resources, 'node_modules', NATIVE_SQLITE_MODULE, NATIVE_BINARY_RELATIVE);
      check('DMG 内包含 better_sqlite3.node', existsSync(nativePath), existsSync(nativePath) ? '' : '缺失');
      if (existsSync(nativePath)) {
        const nativeArchs = lipoArchs(nativePath);
        check(`better_sqlite3.node 架构包含 ${expectedArchs.join('+')}`,
          Array.isArray(nativeArchs)
            && expectedArchs.every((arch) => nativeArchs.includes(arch)),
          JSON.stringify(nativeArchs));
        const actualSha = sha256File(nativePath);
        check('better_sqlite3.node SHA256 与 build info 一致',
          typeof info.nativeSqlite.binarySha256 === 'string'
            && info.nativeSqlite.binarySha256 === actualSha,
          actualSha);
      }
    }
  } catch (error) {
    check('DMG 内容检查', false, String(error?.message ?? error));
  } finally {
    mounted?.cleanup();
  }

  console.log('===============================');
  if (failed === 0) {
    console.log(`✓ macOS DMG 验证通过（${passed} 项；sha256=${digest}）`);
    process.exit(0);
  }
  console.log(`✗ macOS DMG 验证失败（${failed}/${passed + failed}）`);
  process.exit(1);
}

await main();
