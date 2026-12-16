// D/Electron ABI 146 gate：build info / L1-only 披露传播 / 原生模块准备失败策略 /
// AB+D 发布门禁脚本 / 打包产物定位与 helper 解析。

import { describe, it, expect, afterEach } from '@jest/globals';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RUNTIME_BUILD_INFO_FILE,
  RUNTIME_BUILD_INFO_KIND,
  RUNTIME_BUILD_INFO_VERSION,
  RUNTIME_L1_ONLY_ENV,
  normalizeRuntimeBuildInfo,
  pickRuntimeDisclosureEnv,
  readRuntimeBuildInfoFile,
  resolveRuntimeBuildInfo,
  runtimeBuildInfoEnv,
} from '../../apps/desktop/src/main/runtime-disclosure.mjs';
import {
  EXPECTED_ELECTRON_ABI,
  EXPECTED_ELECTRON_VERSION,
  NATIVE_SQLITE_MODULE,
  NATIVE_SQLITE_VERSION,
  locateElectronRebuildCli,
  prepareNativeSqlite,
  targetArchList,
} from '../../apps/desktop/scripts/lib/native-sqlite.mjs';
import {
  locatePackagedArtifact,
  resolvePackagedBootHelper,
} from '../../apps/desktop/scripts/probe-electron-package.mjs';
import { serviceDescriptorFor } from '../../apps/desktop/src/main/daemon.mjs';
import { legacyServiceDescriptor } from '../../apps/desktop/src/main/clouds.mjs';
import { resolveElectronBinary } from '../../apps/desktop/scripts/electron-path.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const rootPackage = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf-8'));
const desktopPackage = JSON.parse(readFileSync(join(repoRoot, 'apps', 'desktop', 'package.json'), 'utf-8'));
const electronBuilderYaml = readFileSync(join(repoRoot, 'apps', 'desktop', 'electron-builder.yml'), 'utf-8');

const tempDirs = [];
function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function validBuildInfo(overrides = {}) {
  return {
    buildInfoVersion: RUNTIME_BUILD_INFO_VERSION,
    kind: RUNTIME_BUILD_INFO_KIND,
    appVersion: rootPackage.version,
    electronVersion: EXPECTED_ELECTRON_VERSION,
    electronAbi: EXPECTED_ELECTRON_ABI,
    targetPlatform: process.platform,
    targetArch: 'x64',
    l1Only: false,
    l1OnlyReason: null,
    nativeSqlite: {
      module: NATIVE_SQLITE_MODULE,
      version: NATIVE_SQLITE_VERSION,
      prepared: true,
      method: 'prebuilt',
      binarySha256: 'a'.repeat(64),
      archs: ['x64'],
    },
    builtAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  };
}

describe('D/Electron 锁定版本与打包配置', () => {
  it('Electron 42.11.18 / ABI 146；better-sqlite3 与 @electron/rebuild 固定版本', () => {
    expect(EXPECTED_ELECTRON_VERSION).toBe('42.11.18');
    expect(EXPECTED_ELECTRON_ABI).toBe('146');
    expect(desktopPackage.devDependencies.electron).toBe(EXPECTED_ELECTRON_VERSION);
    expect(desktopPackage.devDependencies['@electron/rebuild']).toMatch(/^\d+\.\d+\.\d+$/);
    expect(desktopPackage.devDependencies['@electron/rebuild']).toBe('4.2.1');
    expect(rootPackage.optionalDependencies[NATIVE_SQLITE_MODULE]).toBe(NATIVE_SQLITE_VERSION);
    expect(NATIVE_SQLITE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(targetArchList('x64')).toEqual(['x64']);
    expect(targetArchList('universal')).toEqual(['x64', 'arm64']);
  });

  it('electron-builder：build info extraResource + helper/better-sqlite3 asarUnpack + runtime/node_modules extraResources', () => {
    expect(electronBuilderYaml).toMatch(/from:\s*runtime\/build-info\.json\s*\n\s*to:\s*runtime-build-info\.json/);
    expect(electronBuilderYaml).toMatch(/from:\s*runtime\/node_modules\s*\n\s*to:\s*node_modules/);
    expect(electronBuilderYaml).toContain("'**/dist/storage/sqlite-boot-helper.mjs'");
    expect(electronBuilderYaml).toContain("'**/better-sqlite3/**'");
  });

  it('desktop dist:* 走统一 package.mjs 并透传 --allow-l1-only；probe:packaged 可独立运行', () => {
    for (const target of ['dir', 'mac', 'win', 'linux']) {
      expect(desktopPackage.scripts[`dist:${target}`]).toBe(`node scripts/package.mjs --target ${target}`);
    }
    expect(desktopPackage.scripts['probe:packaged']).toBe('node scripts/probe-electron-package.mjs');
    const packageScript = readFileSync(join(repoRoot, 'apps', 'desktop', 'scripts', 'package.mjs'), 'utf-8');
    expect(packageScript).toContain("'--allow-l1-only'");
    expect(packageScript).toContain('probe-electron-package.mjs');
  });

  it('本地已安装 @electron/rebuild 时 CLI 存在且版本 pinned', () => {
    const cli = locateElectronRebuildCli(join(repoRoot, 'apps', 'desktop'));
    if (cli) expect(existsSync(cli)).toBe(true);
  });
});

describe('D/Electron build info 与 L1-only 披露环境', () => {
  it('合法 build info 解析；缺失/损坏区分', () => {
    const dir = tempDir('d-build-info-');
    const file = join(dir, RUNTIME_BUILD_INFO_FILE);
    expect(readRuntimeBuildInfoFile(file).status).toBe('missing');
    writeFileSync(file, JSON.stringify(validBuildInfo()), 'utf-8');
    const valid = readRuntimeBuildInfoFile(file);
    expect(valid.status).toBe('valid');
    expect(valid.info.l1Only).toBe(false);
    writeFileSync(file, '{not-json', 'utf-8');
    expect(readRuntimeBuildInfoFile(file).status).toBe('invalid');
    writeFileSync(file, JSON.stringify({ kind: RUNTIME_BUILD_INFO_KIND }), 'utf-8');
    expect(readRuntimeBuildInfoFile(file).status).toBe('invalid');
    expect(normalizeRuntimeBuildInfo(validBuildInfo({ buildInfoVersion: 2 }))).toBeNull();
  });

  it('resolveRuntimeBuildInfo 优先 resources，其次开发态 runtime', () => {
    const resources = tempDir('d-resources-');
    const repo = tempDir('d-repo-');
    mkdirSync(join(repo, 'apps', 'desktop', 'runtime'), { recursive: true });
    writeFileSync(join(repo, 'apps', 'desktop', 'runtime', 'build-info.json'), JSON.stringify(validBuildInfo({ l1Only: true, l1OnlyReason: 'dev' })), 'utf-8');
    expect(resolveRuntimeBuildInfo({ resourcesPath: resources, repoRoot: repo }).info.l1Only).toBe(true);
    writeFileSync(join(resources, RUNTIME_BUILD_INFO_FILE), JSON.stringify(validBuildInfo()), 'utf-8');
    expect(resolveRuntimeBuildInfo({ resourcesPath: resources, repoRoot: repo }).info.l1Only).toBe(false);
  });

  it('runtimeBuildInfoEnv：正常不改写；l1Only/invalid 强制 l1-only；graph-only 保留；missing 不改写', () => {
    const base = { PATH: '/bin' };
    expect(runtimeBuildInfoEnv(base, { status: 'missing' })).toEqual(base);
    expect(runtimeBuildInfoEnv(base, { status: 'valid', info: { l1Only: false } })).toEqual(base);
    expect(runtimeBuildInfoEnv(base, { status: 'valid', info: { l1Only: true } })[RUNTIME_L1_ONLY_ENV]).toBe('l1-only');
    expect(runtimeBuildInfoEnv(base, { status: 'invalid' })[RUNTIME_L1_ONLY_ENV]).toBe('l1-only');
    expect(runtimeBuildInfoEnv({ ...base, [RUNTIME_L1_ONLY_ENV]: 'graph-only' }, { status: 'valid', info: { l1Only: true } })[RUNTIME_L1_ONLY_ENV]).toBe('graph-only');
    expect(pickRuntimeDisclosureEnv({ [RUNTIME_L1_ONLY_ENV]: 'l1-only' })).toEqual({ [RUNTIME_L1_ONLY_ENV]: 'l1-only' });
    expect(pickRuntimeDisclosureEnv({})).toEqual({});
  });

  it('service descriptor（daemon/clouds legacy）显式携带 L1-only 披露环境', () => {
    const env = { [RUNTIME_L1_ONLY_ENV]: 'l1-only' };
    const daemonDescriptor = serviceDescriptorFor({ home: '/h', cliBin: '/x/cli.mjs', cloudRoot: '/c', env });
    expect(daemonDescriptor.env[RUNTIME_L1_ONLY_ENV]).toBe('l1-only');
    const without = serviceDescriptorFor({ home: '/h', cliBin: '/x/cli.mjs', env: {} });
    expect(without.env[RUNTIME_L1_ONLY_ENV]).toBeUndefined();
    const legacy = legacyServiceDescriptor({ root: '/c', home: '/h', cliBin: '/x/cli.mjs', env });
    expect(legacy.env[RUNTIME_L1_ONLY_ENV]).toBe('l1-only');
  });
});

describe('D/Electron native SQLite 准备失败策略', () => {
  it('native 不可用默认失败；--allow-l1-only 产出可解析 L1-only build info；版本不一致始终阻断', () => {
    const runtime = tempDir('d-native-runtime-');
    const appDir = join(repoRoot, 'apps', 'desktop');
    const pkgDir = join(runtime, 'node_modules', NATIVE_SQLITE_MODULE);
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: NATIVE_SQLITE_MODULE, version: NATIVE_SQLITE_VERSION }), 'utf-8');
    const failingEnv = { ...process.env, MEBULAR_NATIVE_FORCE_FAIL: '1' };
    const failed = prepareNativeSqlite({
      runtimeDir: runtime, appDir, appVersion: rootPackage.version,
      targetPlatform: process.platform, targetArch: process.arch,
      env: failingEnv, log: () => {}, spawnSyncImpl: () => { throw new Error('must not spawn when forced fail'); },
    });
    expect(failed.ok).toBe(false);
    expect(failed.l1Only).toBe(true);
    expect(failed.l1OnlyReason).toBe('native_module_unavailable');
    const allowed = prepareNativeSqlite({
      runtimeDir: runtime, appDir, appVersion: rootPackage.version,
      targetPlatform: process.platform, targetArch: process.arch,
      allowL1Only: true, env: failingEnv, log: () => {},
      spawnSyncImpl: () => { throw new Error('must not spawn when forced fail'); },
    });
    expect(allowed.ok).toBe(true);
    expect(allowed.l1Only).toBe(true);
    expect(normalizeRuntimeBuildInfo(allowed.buildInfo)).toMatchObject({ l1Only: true, l1OnlyReason: 'native_module_unavailable' });

    const mismatchRuntime = tempDir('d-native-mismatch-');
    const mismatchPkg = join(mismatchRuntime, 'node_modules', NATIVE_SQLITE_MODULE);
    mkdirSync(mismatchPkg, { recursive: true });
    writeFileSync(join(mismatchPkg, 'package.json'), JSON.stringify({ name: NATIVE_SQLITE_MODULE, version: '0.0.0' }), 'utf-8');
    const mismatch = prepareNativeSqlite({
      runtimeDir: mismatchRuntime, appDir, appVersion: rootPackage.version,
      targetPlatform: process.platform, targetArch: process.arch,
      allowL1Only: true, env: { ...process.env }, log: () => {},
      spawnSyncImpl: () => { throw new Error('must not spawn on version mismatch'); },
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.error).toMatch(/不一致/);
  });

  it('runtime 缺少 better-sqlite3：默认阻断，--allow-l1-only 产出 l1Only build info', () => {
    const runtime = tempDir('d-native-missing-');
    const appDir = join(repoRoot, 'apps', 'desktop');
    const blocked = prepareNativeSqlite({
      runtimeDir: runtime, appDir, appVersion: rootPackage.version,
      targetPlatform: process.platform, targetArch: process.arch,
      env: { ...process.env }, log: () => {},
      spawnSyncImpl: () => { throw new Error('must not spawn'); },
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toMatch(/缺少 better-sqlite3/);
    const allowed = prepareNativeSqlite({
      runtimeDir: runtime, appDir, appVersion: rootPackage.version,
      targetPlatform: process.platform, targetArch: process.arch,
      allowL1Only: true, env: { ...process.env }, log: () => {},
      spawnSyncImpl: () => { throw new Error('must not spawn'); },
    });
    expect(allowed.ok).toBe(true);
    expect(allowed.l1OnlyReason).toBe('better_sqlite3_missing');
  });
});

describe('D/Electron 打包产物定位 / boot helper / AB+D gate 脚本', () => {
  it('locatePackagedArtifact 与 resolvePackagedBootHelper 识别产物布局', () => {
    const dist = tempDir('d-dist-');
    const res = join(dist, 'linux-unpacked', 'resources');
    mkdirSync(res, { recursive: true });
    const exe = join(dist, 'linux-unpacked', 'mebular');
    writeFileSync(exe, '#!/bin/sh\n', 'utf-8');
    chmodSync(exe, 0o755);
    const located = locatePackagedArtifact(dist, 'linux');
    expect(located?.executable).toBe(exe);
    expect(located?.resources).toBe(res);
    const helperDir = join(res, 'node_modules', '@mebular', 'core', 'dist', 'storage');
    mkdirSync(helperDir, { recursive: true });
    const helper = join(helperDir, 'sqlite-boot-helper.mjs');
    writeFileSync(helper, "import { DatabaseSync } from 'node:sqlite';\n", 'utf-8');
    expect(resolvePackagedBootHelper(res)).toBe(helper);
    expect(resolvePackagedBootHelper(tempDir('d-no-helper-'))).toBeNull();
  });

  it('verify-ab-d-gate：passed 通过；失败/缺平台/L1-only 未披露 flag 均拒绝', () => {
    const script = join(repoRoot, 'scripts', 'verify-ab-d-gate.mjs');
    const makeReport = (dir, platform, overrides = {}) => {
      const report = {
        reportVersion: 1,
        kind: 'mebular-ab-d-gate-report',
        appVersion: rootPackage.version,
        platform,
        hostArch: process.arch,
        targetArch: 'x64',
        electronVersion: EXPECTED_ELECTRON_VERSION,
        electronAbi: EXPECTED_ELECTRON_ABI,
        l1Only: false,
        l1OnlyReason: null,
        status: 'passed',
        generatedAt: '2026-12-16T00:00:00.000Z',
        checks: [{ name: 'probe', ok: true, detail: '' }],
        ...overrides,
      };
      writeFileSync(join(dir, `ab-d-gate-${platform}.json`), JSON.stringify(report), 'utf-8');
    };
    const run = (dir, extra = []) => spawnSync(process.execPath, [script, '--dir', dir, ...extra], { encoding: 'utf-8' });

    const okDir = tempDir('d-gate-ok-');
    makeReport(okDir, 'darwin');
    const ok = run(okDir, ['--expect-platforms', 'darwin']);
    expect(ok.status).toBe(0);

    const missing = run(okDir, ['--expect-platforms', 'darwin,linux']);
    expect(missing.status).toBe(1);

    const failedDir = tempDir('d-gate-failed-');
    makeReport(failedDir, 'darwin', { status: 'failed', checks: [{ name: 'native', ok: false, detail: 'boom' }] });
    expect(run(failedDir, ['--expect-platforms', 'darwin']).status).toBe(1);

    const l1Dir = tempDir('d-gate-l1-');
    makeReport(l1Dir, 'darwin', { l1Only: true, l1OnlyReason: 'native_module_unavailable', status: 'l1-only-disclosed' });
    expect(run(l1Dir, ['--expect-platforms', 'darwin']).status).toBe(1);
    const allowed = run(l1Dir, ['--expect-platforms', 'darwin', '--allow-l1-only']);
    expect(allowed.status).toBe(0);
    expect(allowed.stdout).toMatch(/allow-l1-only/);
  });

  it('真实 Electron 可执行（若已安装）：Electron 42.11.18 / ABI 146 探测', async () => {
    const binary = await resolveElectronBinary();
    if (!binary) {
      console.log('SKIP D/Electron ABI probe: apps/desktop 未安装/未下载 Electron 二进制（CI desktop job 会运行真实 packaged probe）');
      return;
    }
    const result = spawnSync(binary, ['-e', 'console.log(JSON.stringify({electron:process.versions.electron, abi:process.versions.modules}))'], {
      timeout: 30000,
      encoding: 'utf-8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    expect(result.status).toBe(0);
    const parsed = JSON.parse(String(result.stdout).trim().split('\n').pop());
    expect(parsed).toEqual({ electron: EXPECTED_ELECTRON_VERSION, abi: EXPECTED_ELECTRON_ABI });
  });
});
