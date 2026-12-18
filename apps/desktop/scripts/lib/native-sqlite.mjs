// D/Electron 原生 SQLite（better-sqlite3）构建准备
//
// 顺序（v7 §8 + Phase 0.5 addendum §7.2）：
//   1) better-sqlite3 public prebuild（Electron 42.11.18 / ABI 146；可能失败）；
//   2) 回退固定版本 @electron/rebuild --build-from-source（target 42.11.18/arch）；
//   3) 产物由 packaged Electron probe 实际验证（probe-electron-package.mjs）。
// 任一步失败默认抛错阻断构建；显式 --allow-l1-only 时返回 l1Only build info 供披露。
//
// 说明：设计稿记录 better-sqlite3 12.4.1 的 Electron prebuild 只到 ABI 139，但 12.4.1
// 源码在 Electron 42（Node 24.19 / V8 14.8）头文件下因 V8 API 变化无法编译；本仓库固定
// 12.11.1（同一 12.x 系列，提供 electron-v146 prebuild，且 --build-from-source 也通过）。

import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  RUNTIME_BUILD_INFO_KIND,
  RUNTIME_BUILD_INFO_VERSION,
} from '../../src/main/runtime-disclosure.mjs';

export const EXPECTED_ELECTRON_VERSION = '42.11.18';
export const EXPECTED_ELECTRON_ABI = '146';
export const NATIVE_SQLITE_MODULE = 'better-sqlite3';
export const NATIVE_SQLITE_VERSION = '12.11.1';
export const NATIVE_BINARY_RELATIVE = join('build', 'Release', 'better_sqlite3.node');

function tail(text, max = 4000) {
  const value = String(text ?? '');
  return value.length > max ? value.slice(-max) : value;
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf-8'));
}

export function sha256File(file) {
  const hash = createHash('sha256');
  hash.update(readFileSync(file));
  return hash.digest('hex');
}

export function targetArchList(arch) {
  if (arch === 'universal') return ['x64', 'arm64'];
  return [arch];
}

export function locateNativePackage(runtimeDir) {
  return join(runtimeDir, 'node_modules', NATIVE_SQLITE_MODULE);
}

export function locateNativeBinary(packageDir) {
  return join(packageDir, NATIVE_BINARY_RELATIVE);
}

export function locatePrebuildInstall(runtimeDir, packageDir) {
  const candidates = [
    join(packageDir, 'node_modules', 'prebuild-install', 'bin.js'),
    join(runtimeDir, 'node_modules', 'prebuild-install', 'bin.js'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

export function locateElectronRebuildCli(appDir) {
  const packageDir = join(appDir, 'node_modules', '@electron', 'rebuild');
  const manifestPath = join(packageDir, 'package.json');
  if (!existsSync(manifestPath)) return null;
  try {
    const manifest = readJson(manifestPath);
    const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.['electron-rebuild'];
    if (typeof bin === 'string' && bin.length > 0) {
      const candidate = join(packageDir, bin);
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // fallthrough to conventional path
  }
  const fallback = join(packageDir, 'lib', 'cli.js');
  return existsSync(fallback) ? fallback : null;
}

export function locateElectronModuleDir(appDir) {
  const dir = join(appDir, 'node_modules', 'electron');
  return existsSync(join(dir, 'package.json')) ? dir : null;
}

function runStamp(cmd, args, options, spawnSyncImpl) {
  const result = spawnSyncImpl(cmd, args, {
    encoding: 'utf-8',
    maxBuffer: 32 * 1024 * 1024,
    ...options,
  });
  return {
    ok: result.status === 0 && !result.error,
    status: result.status ?? null,
    signal: result.signal ?? null,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
    error: result.error ? String(result.error.message ?? result.error) : null,
  };
}

function tryPrebuild({ arch, platform, electronVersion, runtimeDir, packageDir, binaryPath, env, spawnSyncImpl, log }) {
  const prebuildInstall = locatePrebuildInstall(runtimeDir, packageDir);
  if (!prebuildInstall) return { ok: false, reason: 'prebuild-install 不可用' };
  rmSync(binaryPath, { force: true });
  const args = [
    prebuildInstall,
    '--runtime=electron',
    `--target=${electronVersion}`,
    `--arch=${arch}`,
    `--platform=${platform}`,
  ];
  log(`[desktop:native] prebuild 尝试：better-sqlite3@${NATIVE_SQLITE_VERSION} electron v${electronVersion} ${platform}/${arch}`);
  const result = runStamp(process.execPath, args, {
    cwd: packageDir,
    env,
    timeout: 120_000,
  }, spawnSyncImpl);
  if (result.ok && existsSync(binaryPath) && statSync(binaryPath).size > 0) {
    return { ok: true, method: 'prebuilt' };
  }
  return {
    ok: false,
    reason: result.ok ? 'prebuild 未生成 better_sqlite3.node' : `prebuild-install 失败（status=${String(result.status)}${result.error ? `, ${result.error}` : ''}）`,
    detail: tail(`${result.stdout}\n${result.stderr}`),
  };
}

function trySourceRebuild({ arch, platform, electronVersion, appDir, packageDir, binaryPath, env, spawnSyncImpl, log }) {
  const cli = locateElectronRebuildCli(appDir);
  if (!cli) return { ok: false, reason: '@electron/rebuild 未安装（需固定版本于 apps/desktop devDependencies）' };
  const electronDir = locateElectronModuleDir(appDir);
  if (!electronDir) return { ok: false, reason: 'apps/desktop 缺少 electron 包（需先 npm ci --prefix apps/desktop）' };
  rmSync(binaryPath, { force: true });
  const args = [
    cli,
    '--version', electronVersion,
    '--arch', arch,
    '--platform', platform,
    '--module-dir', packageDir,
    '--force',
    '--build-from-source',
    '--electron-prebuilt-dir', electronDir,
  ];
  log(`[desktop:native] 源码重建：@electron/rebuild --build-from-source target=${electronVersion} ${platform}/${arch}`);
  const result = runStamp(process.execPath, args, {
    cwd: appDir,
    env,
    timeout: 15 * 60_000,
  }, spawnSyncImpl);
  if (result.ok && existsSync(binaryPath) && statSync(binaryPath).size > 0) {
    return { ok: true, method: 'source-rebuild' };
  }
  return {
    ok: false,
    reason: result.ok ? '源码重建未生成 better_sqlite3.node' : `@electron/rebuild 失败（status=${String(result.status)}${result.error ? `, ${result.error}` : ''}）`,
    detail: tail(`${result.stdout}\n${result.stderr}`),
  };
}

function lipoUniversal({ inputs, output, env, spawnSyncImpl }) {
  rmSync(output, { force: true });
  const result = runStamp('lipo', ['-create', ...inputs, '-output', output], {
    env,
    timeout: 60_000,
  }, spawnSyncImpl);
  if (!result.ok) throw new Error(`lipo 合并 universal 原生模块失败：${tail(`${result.stdout}\n${result.stderr}`)}`);
}

/**
 * 准备 runtime 内的 better-sqlite3 原生二进制并生成 build info 内容。
 * 返回 { ok, l1Only, l1OnlyReason, nativeSqlite, buildInfo, error? }。
 */
export function prepareNativeSqlite({
  runtimeDir,
  appDir,
  appVersion,
  targetPlatform = process.platform,
  targetArch = process.arch,
  allowL1Only = false,
  electronVersion = EXPECTED_ELECTRON_VERSION,
  electronAbi = EXPECTED_ELECTRON_ABI,
  nativeVersion = NATIVE_SQLITE_VERSION,
  env = process.env,
  log = (line) => console.log(line),
  spawnSyncImpl = spawnSync,
} = {}) {
  if (!runtimeDir || !appDir || !appVersion) throw new Error('prepareNativeSqlite 需要 runtimeDir/appDir/appVersion');
  const packageDir = locateNativePackage(runtimeDir);
  const binaryPath = locateNativeBinary(packageDir);
  const archs = targetArchList(targetArch);
  const baseNative = {
    module: NATIVE_SQLITE_MODULE,
    version: nativeVersion,
    prepared: false,
    method: 'missing',
    binarySha256: null,
    archs: [],
  };
  const finishL1Only = (reason, detail = '') => {
    rmSync(binaryPath, { force: true });
    const nativeSqlite = { ...baseNative, prepared: false, method: 'failed', binarySha256: null, archs: [] };
    const buildInfo = {
      buildInfoVersion: RUNTIME_BUILD_INFO_VERSION,
      kind: RUNTIME_BUILD_INFO_KIND,
      appVersion,
      electronVersion,
      electronAbi,
      targetPlatform,
      targetArch,
      l1Only: true,
      l1OnlyReason: reason,
      nativeSqlite,
      builtAt: new Date().toISOString(),
    };
    return {
      ok: allowL1Only,
      l1Only: true,
      l1OnlyReason: reason,
      nativeSqlite,
      buildInfo,
      ...(detail ? { detail } : {}),
    };
  };

  // 测试/阻塞环境故障注入：模拟 native SQLite 不可用（真实失败路径仍走同一 finishL1Only）。
  if (env?.MEBULAR_NATIVE_FORCE_FAIL === '1' || env?.MEBULAR_DESKTOP_FORCE_L1_ONLY === '1') {
    const result = finishL1Only('native_module_unavailable');
    if (!allowL1Only) {
      return { ...result, ok: false, error: 'native SQLite 被注入为不可用；默认构建失败（显式 --allow-l1-only 可产出披露的 L1-only 构建）' };
    }
    log('[desktop:native] ⚠ 注入 native SQLite 不可用 → --allow-l1-only：写入 L1-only build info');
    return result;
  }

  const manifestPath = join(packageDir, 'package.json');
  if (!existsSync(manifestPath)) {
    const result = finishL1Only('better_sqlite3_missing');
    if (!allowL1Only) {
      return { ...result, ok: false, error: `runtime 缺少 ${NATIVE_SQLITE_MODULE}（准备 D gate 需要该可选原生依赖；可显式 --allow-l1-only 以降级构建）` };
    }
    log('[desktop:native] ⚠ runtime 缺少 better-sqlite3 → --allow-l1-only：写入 L1-only build info');
    return result;
  }
  let installedVersion = null;
  try {
    installedVersion = readJson(manifestPath).version;
  } catch (error) {
    return {
      ...finishL1Only('better_sqlite3_invalid_manifest', String(error?.message ?? error)),
      ok: false,
      error: `better-sqlite3/package.json 无法解析：${String(error?.message ?? error)}`,
    };
  }
  if (installedVersion !== nativeVersion) {
    const result = finishL1Only('better_sqlite3_version_mismatch');
    return {
      ...result,
      ok: false,
      error: `runtime better-sqlite3 版本 ${String(installedVersion)} 与固定版本 ${nativeVersion} 不一致（AB+D 同版本 lockstep）`,
    };
  }

  const forceSource = env?.MEBULAR_NATIVE_SKIP_PREBUILD === '1';
  const methods = [];
  const tempDir = join(runtimeDir, '.native-sqlite-tmp');
  try {
    rmSync(tempDir, { recursive: true, force: true });
    mkdirSync(tempDir, { recursive: true, mode: 0o700 });
    const tempOutputs = [];
    for (const arch of archs) {
      let built = { ok: false, reason: 'prebuild skipped' };
      if (!forceSource) {
        built = tryPrebuild({
          arch, platform: targetPlatform, electronVersion, runtimeDir, packageDir, binaryPath, env, spawnSyncImpl, log,
        });
        if (!built.ok) {
          log(`[desktop:native] prebuild 不可用（${built.reason}）→ 回退源码重建`);
        }
      }
      if (!built.ok) {
        built = trySourceRebuild({
          arch, platform: targetPlatform, electronVersion, appDir, packageDir, binaryPath, env, spawnSyncImpl, log,
        });
      }
      if (!built.ok) {
        return finishL1Only('native_prepare_failed', `${arch}: ${built.reason}\n${built.detail ?? ''}`);
      }
      methods.push(built.method);
      if (targetArch === 'universal') {
        const copy = join(tempDir, `better_sqlite3-${arch}.node`);
        cpSync(binaryPath, copy);
        tempOutputs.push(copy);
      }
    }
    if (targetArch === 'universal') {
      if (targetPlatform !== 'darwin') {
        return { ...finishL1Only('universal_native_requires_darwin'), ok: false, error: 'universal 原生模块仅支持 macOS (darwin)' };
      }
      lipoUniversal({ inputs: tempOutputs, output: binaryPath, env, spawnSyncImpl });
    }
    if (!existsSync(binaryPath) || statSync(binaryPath).size === 0) {
      return finishL1Only('native_binary_missing', '构建完成后未找到 better_sqlite3.node');
    }
    const method = methods.every((entry) => entry === methods[0]) ? methods[0] : 'mixed';
    const nativeSqlite = {
      module: NATIVE_SQLITE_MODULE,
      version: nativeVersion,
      prepared: true,
      method,
      binarySha256: sha256File(binaryPath),
      archs,
    };
    const buildInfo = {
      buildInfoVersion: RUNTIME_BUILD_INFO_VERSION,
      kind: RUNTIME_BUILD_INFO_KIND,
      appVersion,
      electronVersion,
      electronAbi,
      targetPlatform,
      targetArch,
      l1Only: false,
      l1OnlyReason: null,
      nativeSqlite,
      builtAt: new Date().toISOString(),
    };
    log(`[desktop:native] ✓ better-sqlite3@${nativeVersion} 已就绪（${method}，${targetPlatform}/${archs.join('+')}）`);
    return { ok: true, l1Only: false, l1OnlyReason: null, nativeSqlite, buildInfo };
  } catch (error) {
    const detail = String(error?.message ?? error);
    const result = finishL1Only('native_prepare_failed', detail);
    if (!allowL1Only) return { ...result, ok: false, error: detail };
    log(`[desktop:native] ⚠ 原生模块准备失败（${detail}）→ --allow-l1-only：写入 L1-only build info`);
    return result;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function writeRuntimeBuildInfo(runtimeDir, buildInfo) {
  const file = join(runtimeDir, 'build-info.json');
  mkdirSync(dirname(file), { recursive: true });
  const body = `${JSON.stringify(buildInfo, null, 2)}\n`;
  writeFileSync(file, body, { encoding: 'utf-8', mode: 0o644 });
  try { chmodSync(file, 0o644); } catch { /* Windows */ }
  return file;
}
