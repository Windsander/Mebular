// D/Electron ABI 146 gate：build info / L1-only 披露传播 / 原生模块准备失败策略 /
// AB+D 发布门禁脚本 / 打包产物定位与 helper 解析。

import { describe, it, expect, afterEach } from '@jest/globals';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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
  cleanupGateReports,
  finalizeGateReport,
  locatePackagedArtifact,
  pingBootHelper,
  resolvePackagedBootHelper,
  writeGateReport,
} from '../../apps/desktop/scripts/probe-electron-package.mjs';
import { ensureDaemon, serviceDescriptorFor } from '../../apps/desktop/src/main/daemon.mjs';
import { createCloudServiceOps, legacyServiceDescriptor } from '../../apps/desktop/src/main/clouds.mjs';
import * as runtimeServiceModule from '../../packages/mcp/src/runtime-service.mjs';
import { runtimeServiceDescriptor } from '../../packages/mcp/src/runtime-service.mjs';
import { createRuntimeServiceAdapter } from '../../packages/mcp/src/runtime-supervisor.mjs';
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

  it('依赖政策：THIRD-PARTY 登记 better-sqlite3 精确 pin 且 check-deps 通过', () => {
    const thirdParty = readFileSync(join(repoRoot, 'THIRD-PARTY.md'), 'utf-8');
    const row = thirdParty.split('\n').find((line) => line.startsWith('| `better-sqlite3`'));
    expect(row).toBeDefined();
    expect(row).toContain('`12.11.1`');
    expect(row).toContain('MIT');
    expect(row).toContain('idempotency_l1_only');
    const result = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'check-deps.mjs')], {
      cwd: repoRoot, encoding: 'utf-8',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/所有运行时依赖已在 THIRD-PARTY\.md 登记/);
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
    expect(desktopPackage.scripts['verify:dmg']).toBe('node scripts/verify-macos-dmg.mjs');
    expect(desktopPackage.scripts['probe:packaged']).toBe('node scripts/probe-electron-package.mjs');
    const packageScript = readFileSync(join(repoRoot, 'apps', 'desktop', 'scripts', 'package.mjs'), 'utf-8');
    expect(packageScript).toContain("'--allow-l1-only'");
    expect(packageScript).toContain('probe-electron-package.mjs');
    expect(packageScript).toContain('verify-macos-dmg.mjs');
  });

  it('三平台 AB+D CI / publish：darwin 双 slice + Rosetta、win/linux probe、默认拒绝 L1-only', () => {
    const ci = readFileSync(join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf-8');
    const publish = readFileSync(join(repoRoot, '.github', 'workflows', 'publish.yml'), 'utf-8');
    expect(ci).toContain('desktop-ab-d-darwin:');
    expect(ci).toContain('desktop-ab-d-win32:');
    expect(ci).toContain('desktop-ab-d-summary:');
    expect(ci).toContain('desktop-ab-d-linux-report');
    expect(ci).toContain('desktop-ab-d-darwin-report');
    expect(ci).toContain('desktop-ab-d-win32-report');
    expect(ci).toContain('--expect-platforms darwin,win32,linux');
    expect(ci).toContain('softwareupdate --install-rosetta');
    expect(ci).toMatch(/desktop-ab-d-darwin:[\s\S]{0,300}runs-on:\s*macos-15/);
    expect(ci).toMatch(/desktop-ab-d-win32:[\s\S]{0,300}runs-on:\s*windows-latest/);
    expect(publish).toMatch(/desktop-macos:[\s\S]{0,500}runs-on:\s*macos-15/);
    expect(publish).toContain('softwareupdate --install-rosetta');
    // 发布/CI 组合门禁不得静默传 --allow-l1-only（仅显式诊断/披露验证可单独传）。
    expect(ci).not.toContain('--allow-l1-only');
    expect(publish).not.toContain('--allow-l1-only');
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

  it('build info → env → daemon/cloud/runtime-service descriptor 链路（不改写 process.env）', () => {
    const info = normalizeRuntimeBuildInfo(validBuildInfo({ l1Only: true, l1OnlyReason: 'native_module_unavailable' }));
    expect(info).not.toBeNull();
    const chainEnv = runtimeBuildInfoEnv({ PATH: '/bin' }, { status: 'valid', info });
    expect(chainEnv[RUNTIME_L1_ONLY_ENV]).toBe('l1-only');
    expect(process.env[RUNTIME_L1_ONLY_ENV]).not.toBe('l1-only');
    const daemon = serviceDescriptorFor({ home: '/h', cliBin: '/x/cli.mjs', env: chainEnv });
    expect(daemon.env[RUNTIME_L1_ONLY_ENV]).toBe('l1-only');
    const legacy = legacyServiceDescriptor({ root: '/c', home: '/h', cliBin: '/x/cli.mjs', env: chainEnv });
    expect(legacy.env[RUNTIME_L1_ONLY_ENV]).toBe('l1-only');
    const source = {
      ok: true, cliPath: '/x/cli.mjs', version: '0.3.9', provider: 'shared', owner: 'shared', warnings: [],
    };
    const descriptor = runtimeServiceDescriptor({ root: '/c', home: '/h', source, env: chainEnv });
    expect(descriptor.env[RUNTIME_L1_ONLY_ENV]).toBe('l1-only');
    const adapter = createRuntimeServiceAdapter({
      root: '/c',
      home: '/h',
      cliBin: join(repoRoot, 'packages', 'mcp', 'bin', 'mebular.mjs'),
      serviceHome: '/s',
      env: chainEnv,
    });
    expect(adapter.descriptor?.env?.[RUNTIME_L1_ONLY_ENV]).toBe('l1-only');
  });

  it('createCloudServiceOps shared status/install/planRestart 闭包显式传播 env L1-only', async () => {
    const dir = tempDir('d-cloud-ops-');
    const root = join(dir, 'cloud');
    const serviceHome = join(dir, 'service-home');
    mkdirSync(root, { recursive: true });
    mkdirSync(serviceHome, { recursive: true });
    const cliBin = join(repoRoot, 'packages', 'mcp', 'bin', 'mebular.mjs');
    const env = { MEBULAR_CAPABILITY_IDEMPOTENCY_INTERNAL: 'l1-only' };
    const captured = { status: [], install: [], plan: [] };
    let installed = false;
    const serviceLib = {
      manifestPath: (kind, home) => join(home, '.mebular', 'services', `${kind}.json`),
      serviceStatus: (descriptor) => {
        captured.status.push(descriptor.env);
        return {
          registered: installed,
          running: installed,
          autostart: null,
          unitPath: null,
        };
      },
      installService: (descriptor) => {
        captured.install.push(descriptor.env);
        installed = true;
        return { ok: true, started: true, label: 'mebular', unitPath: null, autostart: true };
      },
      restartPlanFor: (descriptor) => {
        captured.plan.push(descriptor.env);
        return { registered: true, commands: [['true']], manual: null };
      },
    };
    const ops = await createCloudServiceOps({
      root,
      cliBin,
      service: serviceLib,
      runtimeService: runtimeServiceModule,
      fallbackProvider: {
        path: cliBin,
        kind: 'cli',
        owner: 'cli',
        version: '0.3.9',
        execPath: process.execPath,
      },
      env,
    });
    expect(ops.mode).toBe('shared');
    await ops.status({ home: root, serviceHome });
    await ops.install({ home: root, serviceHome });
    const plan = await ops.planRestart({ home: root, serviceHome });
    expect(plan.registered).toBe(true);
    expect(captured.status.length).toBeGreaterThan(0);
    expect(captured.install.length).toBeGreaterThan(0);
    expect(captured.plan.length).toBeGreaterThan(0);
    for (const descriptorEnv of [...captured.status, ...captured.install, ...captured.plan]) {
      expect(descriptorEnv?.[RUNTIME_L1_ONLY_ENV]).toBe('l1-only');
    }
  });

  it('build info → env → ensureDaemon 子进程 spawn env 携带 L1-only', async () => {
    const info = normalizeRuntimeBuildInfo(validBuildInfo({ l1Only: true, l1OnlyReason: 'native_module_unavailable' }));
    const chainEnv = runtimeBuildInfoEnv({ PATH: '/bin' }, { status: 'valid', info });
    let spawned = null;
    const result = await ensureDaemon({
      home: '/h',
      http: { host: '127.0.0.1', port: 7331 },
      cliBin: '/x/cli.mjs',
      service: {},
      env: chainEnv,
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
      spawnFn: (exec, args, opts) => { spawned = { exec, args, opts }; return { kill: () => true }; },
    });
    expect(result.mode).toBe('child');
    expect(spawned.opts.env[RUNTIME_L1_ONLY_ENV]).toBe('l1-only');
    expect(process.env[RUNTIME_L1_ONLY_ENV]).not.toBe('l1-only');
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

function createMacApp(dist, folder, targetArch, mtime) {
  const appPath = join(dist, folder, 'Mebular.app');
  const macos = join(appPath, 'Contents', 'MacOS');
  const resources = join(appPath, 'Contents', 'Resources');
  mkdirSync(macos, { recursive: true });
  mkdirSync(resources, { recursive: true });
  const executable = join(macos, 'Mebular');
  writeFileSync(executable, '#!/bin/sh\n', 'utf-8');
  chmodSync(executable, 0o755);
  const archs = targetArch === 'universal' ? ['x64', 'arm64'] : [targetArch];
  writeFileSync(
    join(resources, RUNTIME_BUILD_INFO_FILE),
    JSON.stringify(validBuildInfo({
      targetArch,
      nativeSqlite: { ...validBuildInfo().nativeSqlite, archs },
    })),
    'utf-8',
  );
  if (mtime) utimesSync(appPath, mtime, mtime);
  return { appPath, executable, resources };
}

function makeGateReport(dir, platform, overrides = {}, filename = `ab-d-gate-${platform}.json`) {
  const l1Only = overrides.l1Only === true;
  const targetArch = overrides.targetArch ?? (platform === 'darwin' ? 'universal' : 'x64');
  const defaultSlices = platform === 'darwin' ? ['x64', 'arm64'] : ['x64'];
  const report = {
    reportVersion: 1,
    kind: 'mebular-ab-d-gate-report',
    appVersion: rootPackage.version,
    platform,
    hostArch: process.arch,
    executedArch: process.arch,
    targetArch,
    sliceMode: 'all',
    requiredSliceArchs: defaultSlices,
    verifiedSliceArchs: defaultSlices,
    electronVersion: EXPECTED_ELECTRON_VERSION,
    electronAbi: EXPECTED_ELECTRON_ABI,
    l1Only,
    l1OnlyReason: l1Only ? 'native_module_unavailable' : null,
    status: l1Only ? 'l1-only-disclosed' : 'passed',
    generatedAt: '2026-12-16T00:00:00.000Z',
    buildInfo: {
      available: true,
      l1Only,
      reason: l1Only ? 'native_module_unavailable' : null,
      appVersion: rootPackage.version,
      electronVersion: EXPECTED_ELECTRON_VERSION,
      electronAbi: EXPECTED_ELECTRON_ABI,
      nativeSqlite: {
        module: NATIVE_SQLITE_MODULE,
        version: NATIVE_SQLITE_VERSION,
        prepared: !l1Only,
        method: l1Only ? 'failed' : 'prebuilt',
        binarySha256: null,
        archs: l1Only ? [] : defaultSlices,
      },
    },
    checks: [{ name: 'probe', ok: true, detail: '' }],
    ...overrides,
  };
  writeFileSync(join(dir, filename), JSON.stringify(report), 'utf-8');
  return report;
}

describe('D/Electron 打包产物定位 / boot helper ping fail-closed / 报告清理', () => {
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

  it('locatePackagedArtifact 优先新产物/匹配 targetArch，不选旧 mac 目录', () => {
    const dist = tempDir('d-dist-mac-');
    const old = new Date('2026-12-15T00:00:00.000Z');
    const fresh = new Date('2026-12-16T00:00:00.000Z');
    const x64 = createMacApp(dist, 'mac', 'x64', old);
    const universal = createMacApp(dist, 'mac-universal', 'universal', fresh);
    expect(locatePackagedArtifact(dist, 'darwin')?.appPath).toBe(universal.appPath);
    expect(locatePackagedArtifact(dist, 'darwin', { preferredArch: 'universal' })?.appPath).toBe(universal.appPath);
    expect(locatePackagedArtifact(dist, 'darwin', { preferredArch: 'x64' })?.appPath).toBe(x64.appPath);
    // 即使旧 mac 更新，显式 preferredArch=x64 仍选匹配产物；无 preferred 则选最新。
    utimesSync(x64.appPath, fresh, fresh);
    utimesSync(universal.appPath, old, old);
    expect(locatePackagedArtifact(dist, 'darwin')?.appPath).toBe(x64.appPath);
  });

  it('cleanupGateReports 支持全部/按平台/按 slice 精确清理；写报告失败返回非零', () => {
    const dist = tempDir('d-clean-');
    writeFileSync(join(dist, 'ab-d-gate-darwin.json'), '{}', 'utf-8');
    writeFileSync(join(dist, 'ab-d-gate-darwin-x64.json'), '{}', 'utf-8');
    writeFileSync(join(dist, 'ab-d-gate-darwin-arm64.json'), '{}', 'utf-8');
    writeFileSync(join(dist, 'ab-d-gate-linux.json'), '{}', 'utf-8');
    writeFileSync(join(dist, 'keep.txt'), 'keep', 'utf-8');
    // slice 清理：只删当前 slice 与旧 combined，保留另一 slice 与其它平台
    expect(cleanupGateReports(dist, { platform: 'darwin', slice: 'x64' }).sort())
      .toEqual(['ab-d-gate-darwin-x64.json', 'ab-d-gate-darwin.json']);
    expect(existsSync(join(dist, 'ab-d-gate-darwin-arm64.json'))).toBe(true);
    expect(existsSync(join(dist, 'ab-d-gate-linux.json'))).toBe(true);
    // 平台清理：清该平台全部报告，保留其它平台
    cleanupGateReports(dist, { platform: 'darwin' });
    expect(existsSync(join(dist, 'ab-d-gate-darwin-arm64.json'))).toBe(false);
    expect(existsSync(join(dist, 'ab-d-gate-linux.json'))).toBe(true);
    // 全量清理
    cleanupGateReports(dist);
    expect(existsSync(join(dist, 'ab-d-gate-linux.json'))).toBe(false);
    expect(existsSync(join(dist, 'keep.txt'))).toBe(true);

    const blocker = join(dist, 'not-a-dir');
    writeFileSync(blocker, 'x', 'utf-8');
    expect(writeGateReport(join(blocker, 'report.json'), { status: 'passed' }).ok).toBe(false);
    const checks = [{ name: 'all-ok', ok: true, detail: '' }];
    const final = finalizeGateReport({
      reportPath: join(blocker, 'report.json'),
      report: { status: 'passed' },
      checks,
    });
    expect(final.exitCode).toBe(1);
    expect(checks.some((entry) => entry.name === '写入 gate 报告' && entry.ok === false)).toBe(true);
  });

  it('probe CLI 启动先清理旧 gate 报告（找不到产物失败时不留下旧 passed 报告）', () => {
    const dist = tempDir('d-stale-dist-');
    writeFileSync(join(dist, 'ab-d-gate-linux-old.json'), '{"status":"passed"}', 'utf-8');
    const script = join(repoRoot, 'apps', 'desktop', 'scripts', 'probe-electron-package.mjs');
    const result = spawnSync(process.execPath, [script, '--dist', dist, '--platform', 'linux'], {
      encoding: 'utf-8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    expect(result.status).toBe(1);
    expect(existsSync(join(dist, 'ab-d-gate-linux-old.json'))).toBe(false);
  });

  it('真实 CLI 顺序 --slice 调用：后一次 slice 清理不删除另一 slice 报告', () => {
    const dist = tempDir('d-slice-seq-');
    const x64Report = join(dist, 'ab-d-gate-darwin-x64.json');
    const arm64Report = join(dist, 'ab-d-gate-darwin-arm64.json');
    const combined = join(dist, 'ab-d-gate-darwin.json');
    writeFileSync(x64Report, '{"status":"passed"}', 'utf-8');
    writeFileSync(combined, '{"status":"passed"}', 'utf-8');
    const script = join(repoRoot, 'apps', 'desktop', 'scripts', 'probe-electron-package.mjs');
    const runSlice = (slice) => spawnSync(process.execPath, [
      script, '--dist', dist, '--platform', 'darwin', '--slice', slice,
    ], { encoding: 'utf-8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    // arm64 slice 在无产物目录失败，但清理只能删除 arm64/旧 combined，保留 x64 报告
    expect(runSlice('arm64').status).toBe(1);
    expect(existsSync(x64Report)).toBe(true);
    expect(existsSync(combined)).toBe(false);
    expect(existsSync(arm64Report)).toBe(false);
    writeFileSync(arm64Report, '{"status":"passed"}', 'utf-8');
    // 反向顺序：x64 slice 调用保留 arm64 报告
    expect(runSlice('x64').status).toBe(1);
    expect(existsSync(arm64Report)).toBe(true);
    expect(existsSync(x64Report)).toBe(false);
  });

  it('pingBootHelper：严格要求 ready → ping {ok:true,protocol:1} → shutdown exitCode 0', async () => {
    const dir = tempDir('d-helper-fakes-');
    const script = (name, body) => {
      const file = join(dir, name);
      writeFileSync(file, body, 'utf-8');
      return file;
    };
    const ready = "process.send({ok:true,protocol:1,ready:true});\n";
    const valid = script('valid.cjs', `
const crypto = require('node:crypto');
${ready}
process.on('message', (m) => {
  if (m.type === 'ping') {
    const digest = crypto.createHash('sha256').update(String(m.token), 'utf8').digest('hex');
    if (digest !== process.env.MEBULAR_BOOT_TOKEN_HASH) { process.send({ok:false,error:{code:'helper_unauthorized'}}); return; }
    process.send({ok:true,protocol:1});
  } else if (m.type === 'shutdown') {
    process.send({ok:true});
    process.exit(0);
  }
});
`);
    const ok = await pingBootHelper({ executable: process.execPath, helperPath: valid, timeoutMs: 3000 });
    expect(ok).toMatchObject({ ok: true, protocol: 1, exitCode: 0 });

    const crashBeforeReady = script('crash.cjs', 'process.exit(0);\n');
    await expect(pingBootHelper({ executable: process.execPath, helperPath: crashBeforeReady, timeoutMs: 2000 }))
      .rejects.toThrow(/有效 ping 响应前退出/);

    const exitOnPing = script('exit-on-ping.cjs', `${ready}process.on('message', () => process.exit(0));\n`);
    await expect(pingBootHelper({ executable: process.execPath, helperPath: exitOnPing, timeoutMs: 2000 }))
      .rejects.toThrow(/有效 ping 响应前退出/);

    const rejectPing = script('reject-ping.cjs', `${ready}process.on('message', () => process.send({ok:false,error:{code:'helper_unauthorized'}}));\n`);
    await expect(pingBootHelper({ executable: process.execPath, helperPath: rejectPing, timeoutMs: 2000 }))
      .rejects.toThrow(/ping 拒绝/);

    const nonzeroAfterPing = script('nonzero.cjs', `
${ready}
process.on('message', (m) => {
  if (m.type === 'ping') process.send({ok:true,protocol:1});
  else if (m.type === 'shutdown') process.exit(1);
});
`);
    await expect(pingBootHelper({ executable: process.execPath, helperPath: nonzeroAfterPing, timeoutMs: 2000 }))
      .rejects.toThrow(/非正常退出/);

    const silent = script('silent.cjs', `
${ready}
process.on('message', () => {});
`);
    await expect(pingBootHelper({ executable: process.execPath, helperPath: silent, timeoutMs: 200 }))
      .rejects.toThrow(/超时/);

    // 真实 AB helper 正向 ping（host Node 即可）
    const real = await pingBootHelper({
      executable: process.execPath,
      helperPath: join(repoRoot, 'src', 'storage', 'sqlite-boot-helper.mjs'),
      timeoutMs: 3000,
    });
    expect(real).toMatchObject({ ok: true, protocol: 1, exitCode: 0 });
  });
});

describe('AB+D gate 脚本（双 slice fail-closed / L1-only / 版本一致）', () => {
  const runGate = (dir, extra = []) => spawnSync(
    process.execPath,
    [join(repoRoot, 'scripts', 'verify-ab-d-gate.mjs'), '--dir', dir, ...extra],
    { encoding: 'utf-8' },
  );

  it('darwin 要求 x64+arm64 双 slice：单 slice 拒绝，独立双 slice 报告合并通过', () => {
    const single = tempDir('d-gate-single-');
    makeGateReport(single, 'darwin', { verifiedSliceArchs: ['x64'] });
    const rejected = runGate(single, ['--expect-platforms', 'darwin']);
    expect(rejected.status).toBe(1);
    expect(rejected.stdout).toMatch(/双 slice/);

    makeGateReport(single, 'darwin', { verifiedSliceArchs: ['arm64'] }, 'ab-d-gate-darwin-arm64.json');
    const merged = runGate(single, ['--expect-platforms', 'darwin']);
    expect(merged.status).toBe(0);
    expect(merged.stdout).toMatch(/verified=(?:x64\+arm64|arm64\+x64)/);
  });

  it('不传 --expect-platforms 默认调用也强制 darwin/universal 双 slice（fail-closed）', () => {
    const dir = tempDir('d-gate-default-');
    makeGateReport(dir, 'darwin', {
      targetArch: 'universal',
      verifiedSliceArchs: ['x64'],
    });
    const singleDefault = runGate(dir);
    expect(singleDefault.status).toBe(1);
    expect(singleDefault.stdout).toMatch(/双 slice/);
    makeGateReport(dir, 'darwin', {
      targetArch: 'universal',
      verifiedSliceArchs: ['arm64'],
    }, 'ab-d-gate-darwin-arm64.json');
    const mergedDefault = runGate(dir);
    expect(mergedDefault.status).toBe(0);

    const linuxUniversal = tempDir('d-gate-linux-univ-');
    makeGateReport(linuxUniversal, 'linux', {
      targetArch: 'universal',
      verifiedSliceArchs: ['x64'],
    });
    expect(runGate(linuxUniversal).status).toBe(1);

    const winSingle = tempDir('d-gate-win-single-');
    makeGateReport(winSingle, 'win32');
    expect(runGate(winSingle).status).toBe(0);
  });

  it('combined universal 报告双 slice 通过；缺少平台/失败/schema/版本不符均拒绝', () => {
    const okDir = tempDir('d-gate-ok-');
    makeGateReport(okDir, 'darwin', { targetArch: 'universal', verifiedSliceArchs: ['x64', 'arm64'] });
    expect(runGate(okDir, ['--expect-platforms', 'darwin']).status).toBe(0);

    const missing = runGate(okDir, ['--expect-platforms', 'darwin,linux']);
    expect(missing.status).toBe(1);

    const failedDir = tempDir('d-gate-failed-');
    makeGateReport(failedDir, 'darwin', {
      status: 'failed',
      checks: [{ name: 'native', ok: false, detail: 'boom' }],
    });
    expect(runGate(failedDir, ['--expect-platforms', 'darwin']).status).toBe(1);

    const wrongVersion = tempDir('d-gate-version-');
    const base = makeGateReport(wrongVersion, 'darwin');
    makeGateReport(wrongVersion, 'darwin', {
      buildInfo: {
        ...base.buildInfo,
        nativeSqlite: { ...base.buildInfo.nativeSqlite, version: '0.0.0' },
      },
    });
    expect(runGate(wrongVersion, ['--expect-platforms', 'darwin']).status).toBe(1);
  });

  it('L1-only 披露报告默认拒绝，仅显式 --allow-l1-only 接受（仍需双 slice）', () => {
    const l1Dir = tempDir('d-gate-l1-');
    makeGateReport(l1Dir, 'darwin', {
      l1Only: true,
      l1OnlyReason: 'native_module_unavailable',
      status: 'l1-only-disclosed',
      verifiedSliceArchs: ['x64', 'arm64'],
    });
    expect(runGate(l1Dir, ['--expect-platforms', 'darwin']).status).toBe(1);
    const allowed = runGate(l1Dir, ['--expect-platforms', 'darwin', '--allow-l1-only']);
    expect(allowed.status).toBe(0);
    expect(allowed.stdout).toMatch(/allow-l1-only/);

    const l1Single = tempDir('d-gate-l1-single-');
    makeGateReport(l1Single, 'darwin', {
      l1Only: true,
      status: 'l1-only-disclosed',
      verifiedSliceArchs: ['x64'],
    });
    expect(runGate(l1Single, ['--expect-platforms', 'darwin', '--allow-l1-only']).status).toBe(1);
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
