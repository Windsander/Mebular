#!/usr/bin/env node
// D/Electron packaged probe：实际打包产物 executable + resources 的 AB+D gate。
//
// 断言：
//   - resources/runtime-build-info.json 存在且 schema/version/electron 42.11.18/ABI 146 正确；
//   - packaged executable 以 ELECTRON_RUN_AS_NODE=1 运行实际 Electron 42.11.18 / ABI 146；
//   - 非 L1-only 构建：加载 resources/node_modules/better-sqlite3（build/Release/better_sqlite3.node）
//     并打开 :memory: 查询成功；L1-only 构建：跳过 native 模块并要求 capability 真实披露 L1-only；
//   - AB dist/storage/sqlite-boot-helper.mjs 在产物中可读（0644）且可用 packaged executable 作为
//     Node 子进程 fork IPC ping； 
//   - packaged capability HTTP 真实路径：normal → status.idempotency.store.mode=sqlite；
//     l1-only → header x-mebular-idempotency: unavailable + warning idempotency_l1_only +
//     status mode=l1-only / reason=native_module_unavailable / 不创建 L2 SQLite 文件。
//
// 用法：
//   node apps/desktop/scripts/probe-electron-package.mjs --dist apps/desktop/dist
//   node apps/desktop/scripts/probe-electron-package.mjs --resources <Resources> --executable <bin>
//   ... --report <path>
//
// 失败非 0 退出；报告写入 <dist>/ab-d-gate-<platform>.json（或 --report）。

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, fork } from 'node:child_process';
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
  runtimeDisclosureSummary,
} from '../src/main/runtime-disclosure.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');
const repoRoot = join(appDir, '..', '..');
const nativeProbeScript = join(here, 'lib', 'electron-native-probe.cjs');
const capabilityProbeScript = join(here, 'lib', 'electron-capability-probe.mjs');

function fail(message) {
  console.error(`✗ [desktop:d-probe] ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const out = { dist: null, resources: null, executable: null, platform: null, report: null, help: false };
  const nextValue = (token, i) => {
    const value = argv[i + 1];
    if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) fail(`参数 ${token} 缺少值`);
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i]);
    if (token === '--help' || token === '-h') { out.help = true; continue; }
    if (token === '--dist') { out.dist = nextValue(token, i); i += 1; continue; }
    if (token === '--resources') { out.resources = nextValue(token, i); i += 1; continue; }
    if (token === '--executable') { out.executable = nextValue(token, i); i += 1; continue; }
    if (token === '--platform') { out.platform = nextValue(token, i); i += 1; continue; }
    if (token === '--report') { out.report = nextValue(token, i); i += 1; continue; }
    if (token.startsWith('--dist=')) { out.dist = token.slice('--dist='.length); continue; }
    if (token.startsWith('--resources=')) { out.resources = token.slice('--resources='.length); continue; }
    if (token.startsWith('--executable=')) { out.executable = token.slice('--executable='.length); continue; }
    if (token.startsWith('--platform=')) { out.platform = token.slice('--platform='.length); continue; }
    if (token.startsWith('--report=')) { out.report = token.slice('--report='.length); continue; }
    fail(`未知参数：${token}`);
  }
  return out;
}

function walk(dir, depth = 0, found = []) {
  if (depth > 5) return found;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.endsWith('.app')) {
        found.push(full);
        continue;
      }
      walk(full, depth + 1, found);
    }
  }
  return found;
}

export function locatePackagedArtifact(distDir, platform = process.platform) {
  const root = resolve(distDir);
  if (!existsSync(root)) return null;
  if (platform === 'darwin') {
    const direct = [
      join(root, 'mac', 'Mebular.app'),
      join(root, 'mac-x64', 'Mebular.app'),
      join(root, 'mac-arm64', 'Mebular.app'),
      join(root, 'mac-universal', 'Mebular.app'),
    ];
    const appPath = direct.find((candidate) => existsSync(candidate)) ?? walk(root).sort()[0];
    if (!appPath) return null;
    const macosDir = join(appPath, 'Contents', 'MacOS');
    let executable = join(macosDir, 'Mebular');
    if (!existsSync(executable)) {
      try {
        const entries = readdirSync(macosDir).filter((name) => !name.startsWith('.'));
        if (entries.length === 1) executable = join(macosDir, entries[0]);
      } catch {
        return null;
      }
    }
    const resources = join(appPath, 'Contents', 'Resources');
    if (!existsSync(executable) || !existsSync(resources)) return null;
    return { platform, appPath, executable, resources };
  }
  if (platform === 'win32') {
    const direct = [
      join(root, 'win-unpacked', 'Mebular.exe'),
      join(root, 'win-x64-unpacked', 'Mebular.exe'),
    ];
    let executable = direct.find((candidate) => existsSync(candidate)) ?? null;
    if (!executable) {
      const candidates = [];
      const scan = (dir, depth = 0) => {
        if (depth > 3) return;
        let entries;
        try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
          if (entry.name === 'node_modules') continue;
          const full = join(dir, entry.name);
          if (entry.isFile() && entry.name === 'Mebular.exe') candidates.push(full);
          else if (entry.isDirectory() && !entry.name.endsWith('.app')) scan(full, depth + 1);
        }
      };
      scan(root);
      executable = candidates.sort()[0] ?? null;
    }
    if (!executable) return null;
    const resources = join(dirname(executable), 'resources');
    if (!existsSync(resources)) return null;
    return { platform, appPath: dirname(executable), executable, resources };
  }
  const direct = [
    join(root, 'linux-unpacked', 'mebular'),
    join(root, 'linux-x64-unpacked', 'mebular'),
  ];
  let executable = direct.find((candidate) => existsSync(candidate)) ?? null;
  if (!executable) {
    const candidates = [];
    const scan = (dir, depth = 0) => {
      if (depth > 3) return;
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (entry.name === 'node_modules') continue;
        const full = join(dir, entry.name);
        if (entry.isFile() && entry.name === 'mebular') candidates.push(full);
        else if (entry.isDirectory() && !entry.name.endsWith('.app')) scan(full, depth + 1);
      }
    };
    scan(root);
    executable = candidates.sort()[0] ?? null;
  }
  if (!executable) return null;
  const resources = join(dirname(executable), 'resources');
  if (!existsSync(resources)) return null;
  return { platform, appPath: dirname(executable), executable, resources };
}

export function resolvePackagedBootHelper(resources) {
  const candidates = [
    join(resources, 'node_modules', '@mebular', 'core', 'dist', 'storage', 'sqlite-boot-helper.mjs'),
    join(resources, 'app.asar.unpacked', 'node_modules', '@mebular', 'core', 'dist', 'storage', 'sqlite-boot-helper.mjs'),
    join(resources, 'app.asar.unpacked', 'dist', 'storage', 'sqlite-boot-helper.mjs'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function runPackagedJson({ executable, scriptPath, args, env, marker, timeoutMs = 120_000 }) {
  const cleanEnv = { ...env, ELECTRON_RUN_AS_NODE: '1' };
  const result = spawnSync(executable, [scriptPath, ...args], {
    encoding: 'utf-8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: timeoutMs,
    env: cleanEnv,
  });
  const stdout = String(result.stdout ?? '');
  const line = stdout.split('\n').map((entry) => entry.trim()).filter((entry) => entry.startsWith(marker)).pop();
  if (result.error || result.status !== 0 || !line) {
    const detail = [
      `status=${String(result.status)}`,
      result.signal ? `signal=${result.signal}` : '',
      result.error ? `error=${String(result.error.message ?? result.error)}` : '',
      String(result.stderr ?? '').slice(-1500),
      stdout.slice(-1000),
    ].filter(Boolean).join('\n');
    throw new Error(`packaged probe 失败（${scriptPath}）\n${detail}`);
  }
  return JSON.parse(line.slice(marker.length));
}

export function pingBootHelper({ executable, helperPath, env = process.env, timeoutMs = 15_000 }) {
  return new Promise((resolvePromise, reject) => {
    const token = randomBytes(16).toString('hex');
    const tokenHash = createHash('sha256').update(token, 'utf8').digest('hex');
    let child;
    try {
      child = fork(helperPath, [], {
        execPath: executable,
        execArgv: [],
        env: {
          ...env,
          ELECTRON_RUN_AS_NODE: '1',
          MEBULAR_BOOT_TOKEN_HASH: tokenHash,
        },
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
    } catch (error) {
      reject(error);
      return;
    }
    let stderr = '';
    let settled = false;
    let pinged = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        reject(error);
      } else {
        resolvePromise(value);
      }
    };
    const timer = setTimeout(() => {
      finish(new Error(`boot helper fork ping 超时（${timeoutMs}ms）\n${stderr.slice(-1000)}`));
    }, timeoutMs);
    timer.unref?.();
    child.stderr?.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-4000); });
    child.on('error', (error) => finish(error));
    child.on('message', (message) => {
      if (!message || typeof message !== 'object') return;
      if (!pinged && message.ready === true) {
        pinged = true;
        try { child.send({ type: 'ping', token }); } catch (error) { finish(error); return; }
        return;
      }
      if (pinged && message.ok === true && message.protocol === 1) {
        try { child.send({ type: 'shutdown' }); } catch { /* child may exit */ }
        finish(null, { ok: true, protocol: message.protocol });
        return;
      }
      if (pinged && message.ok === false) {
        finish(new Error(`boot helper ping 拒绝：${JSON.stringify(message.error ?? null)}`));
      }
    });
    child.on('exit', (code, signal) => {
      if (settled) return;
      if (pinged) {
        finish(null, { ok: true, protocol: 1, exitCode: code, signal: signal ?? null });
      } else {
        finish(new Error(`boot helper 提前退出（code=${String(code)}, signal=${String(signal)}）\n${stderr.slice(-1000)}`));
      }
    });
  });
}

function lipoArchs(file) {
  const result = spawnSync('lipo', ['-archs', file], { encoding: 'utf-8' });
  if (result.status !== 0) return null;
  return String(result.stdout ?? '').trim().split(/\s+/).filter(Boolean);
}

function tail(text, max = 1200) {
  const value = String(text ?? '');
  return value.length > max ? value.slice(-max) : value;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`用法：node apps/desktop/scripts/probe-electron-package.mjs [--dist <dir>] [--resources <dir> --executable <path>] [--platform <platform>] [--report <path>]

  --dist <dir>        electron-builder 输出目录（默认 apps/desktop/dist）
  --resources <dir>   直接指定 packaged resources
  --executable <path> 直接指定 packaged 可执行文件
  --report <path>     AB+D gate 报告输出路径（默认 <dist>/ab-d-gate-<platform>.json）
`);
    return;
  }
  const targetPlatform = args.platform ?? process.platform;
  const rootVersion = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf-8')).version;
  const checks = [];
  const addCheck = (name, ok, detail = '') => {
    checks.push({ name, ok: Boolean(ok), detail: ok ? '' : String(detail ?? '') });
    if (ok) console.log(`  ✓ ${name}${detail ? `（${detail}）` : ''}`);
    else console.log(`  ✗ ${name}${detail ? `（${detail}）` : ''}`);
  };

  console.log('Mebular D/Electron ABI 146 打包探测');
  console.log('===============================');

  let distDir = args.dist ? resolve(process.cwd(), args.dist) : null;
  let artifact = null;
  if (args.resources && args.executable) {
    artifact = {
      platform: targetPlatform,
      appPath: dirname(resolve(process.cwd(), args.executable)),
      executable: resolve(process.cwd(), args.executable),
      resources: resolve(process.cwd(), args.resources),
    };
    distDir = distDir ?? dirname(artifact.resources);
  } else {
    if (!distDir) distDir = join(appDir, 'dist');
    artifact = locatePackagedArtifact(distDir, targetPlatform);
  }
  if (!artifact) fail(`未在 ${distDir ?? '(unknown)'} 找到 ${targetPlatform} 打包产物（需先完成 electron-builder 构建）`);
  if (artifact.platform !== process.platform) {
    fail(`打包产物平台 ${artifact.platform} 与当前主机 ${process.platform} 不一致，无法真实执行 probe（请在该平台运行，或记录 blocked）`);
  }
  const reportPath = args.report
    ? resolve(process.cwd(), args.report)
    : (distDir ? join(distDir, `ab-d-gate-${targetPlatform}.json`) : null);

  console.log(`artifact: ${artifact.appPath}`);
  console.log(`platform: ${artifact.platform}/${process.arch}`);
  console.log(`report:   ${reportPath ?? '(not written)'}`);

  const buildInfoFile = join(artifact.resources, RUNTIME_BUILD_INFO_FILE);
  const buildInfoResolution = readRuntimeBuildInfoFile(buildInfoFile);
  const buildInfo = buildInfoResolution.status === 'valid' ? buildInfoResolution.info : null;
  const addBuildChecks = () => {
    addCheck('runtime-build-info.json 存在且合法', buildInfoResolution.status === 'valid', buildInfoResolution.error ?? '');
    if (!buildInfo) return;
    addCheck('build info appVersion 与仓库版本一致', buildInfo.appVersion === rootVersion, buildInfo.appVersion);
    addCheck(`build info electron/ABI = ${EXPECTED_ELECTRON_VERSION}/${EXPECTED_ELECTRON_ABI}`,
      buildInfo.electronVersion === EXPECTED_ELECTRON_VERSION && buildInfo.electronAbi === EXPECTED_ELECTRON_ABI,
      `${buildInfo.electronVersion}/${buildInfo.electronAbi}`);
    addCheck('build info better-sqlite3 版本 lockstep',
      buildInfo.nativeSqlite.module === NATIVE_SQLITE_MODULE && buildInfo.nativeSqlite.version === NATIVE_SQLITE_VERSION,
      `${buildInfo.nativeSqlite.module}@${buildInfo.nativeSqlite.version}`);
  };

  const buildInfoL1Only = buildInfo?.l1Only === true;
  let nativeResult = null;
  let bootHelperResult = null;
  let capabilityResult = null;
  try {
    addBuildChecks();
    if (!buildInfo) throw new Error('缺少合法 runtime-build-info.json，无法判定 D gate');

    const baseEnv = { ...process.env };
    delete baseEnv.ELECTRON_RUN_AS_NODE;
    delete baseEnv.MEBULAR_CAPABILITY_TOKEN;
    delete baseEnv.MEBULAR_CAPABILITY_IDEMPOTENCY_INTERNAL;
    delete baseEnv.MEBULAR_CAPABILITY_IDEMPOTENCY_FORCE_L1;

    // 1) packaged executable 版本/ABI + native SQLite 加载
    nativeResult = runPackagedJson({
      executable: artifact.executable,
      scriptPath: nativeProbeScript,
      args: [artifact.resources, EXPECTED_ELECTRON_VERSION, EXPECTED_ELECTRON_ABI, buildInfoL1Only ? '1' : '0'],
      env: baseEnv,
      marker: 'MEBULAR_D_NATIVE_PROBE:',
    });
    addCheck('packaged executable 为 Electron 42.11.18 / ABI 146',
      nativeResult.electron === EXPECTED_ELECTRON_VERSION && nativeResult.abi === EXPECTED_ELECTRON_ABI,
      `electron=${String(nativeResult.electron)} abi=${String(nativeResult.abi)}`);
    if (buildInfoL1Only) {
      addCheck('L1-only 构建跳过 native 加载（披露路径）', nativeResult.l1Only === true,
        `l1Only=${String(nativeResult.l1Only)}`);
    } else {
      addCheck('packaged resources 含 better-sqlite3 build/Release/better_sqlite3.node',
        nativeResult.nativeBinaryPresent === true,
        nativeResult.nativeBinaryPresent === true ? '' : '缺少 build/Release/better_sqlite3.node');
      addCheck('packaged Electron 加载 better-sqlite3 并打开 :memory: 成功',
        nativeResult.sqlite?.ok === 1 && typeof nativeResult.sqlite?.version === 'string',
        JSON.stringify(nativeResult.sqlite));
    }
    if (buildInfo.nativeSqlite.archs.length > 0 && artifact.platform === 'darwin') {
      const binaryPath = join(artifact.resources, 'node_modules', NATIVE_SQLITE_MODULE, NATIVE_BINARY_RELATIVE);
      if (existsSync(binaryPath) && buildInfo.targetArch === 'universal') {
        const archs = lipoArchs(binaryPath);
        addCheck('macOS universal better_sqlite3.node 含 x86_64 + arm64 双切片',
          Array.isArray(archs) && archs.includes('x86_64') && archs.includes('arm64'),
          JSON.stringify(archs));
      }
    }

    // 2) AB SQLite boot helper 可读 + packaged executable fork IPC ping
    const helperPath = resolvePackagedBootHelper(artifact.resources);
    addCheck('AB sqlite-boot-helper.mjs 在产物中可读', Boolean(helperPath), helperPath ? '' : '缺少 dist/storage/sqlite-boot-helper.mjs');
    if (helperPath) {
      const mode = statSync(helperPath).mode & 0o777;
      if (process.platform !== 'win32') {
        addCheck('sqlite-boot-helper.mjs 权限 0644', mode === 0o644, `0${mode.toString(8)}`);
      }
      const content = readFileSync(helperPath, 'utf-8');
      addCheck('sqlite-boot-helper.mjs 使用 node:sqlite 且可读', content.includes("from 'node:sqlite'"));
      bootHelperResult = await pingBootHelper({
        executable: artifact.executable,
        helperPath,
        env: baseEnv,
      });
      addCheck('packaged executable 作为 Node fork ping boot helper 成功',
        bootHelperResult.ok === true && bootHelperResult.protocol === 1,
        JSON.stringify(bootHelperResult));
    }

    // 3) packaged capability 真实 HTTP：AB+D 共享门禁 / L1-only 披露
    const capEnv = buildInfoL1Only
      ? { ...baseEnv, MEBULAR_CAPABILITY_IDEMPOTENCY_INTERNAL: 'l1-only' }
      : baseEnv;
    capabilityResult = runPackagedJson({
      executable: artifact.executable,
      scriptPath: capabilityProbeScript,
      args: [artifact.resources, buildInfoL1Only ? 'l1-only' : 'sqlite'],
      env: capEnv,
      marker: 'MEBULAR_D_CAPABILITY_PROBE:',
      timeoutMs: 120_000,
    });
    if (buildInfoL1Only) {
      addCheck('L1-only 披露：header=x-mebular-idempotency: unavailable + warning idempotency_l1_only',
        capabilityResult.firstHeader === 'unavailable'
          && capabilityResult.replayHeader === 'unavailable'
          && capabilityResult.firstWarnings?.includes('idempotency_l1_only')
          && capabilityResult.replayWarnings?.includes('idempotency_l1_only'),
        JSON.stringify(capabilityResult));
      addCheck('L1-only 披露：/status mode=l1-only reason=native_module_unavailable 且不创建 L2',
        capabilityResult.actualMode === 'l1-only'
          && capabilityResult.sqliteAvailable === false
          && capabilityResult.sqliteReason === 'native_module_unavailable'
          && capabilityResult.statusWarnings?.includes('idempotency_l1_only')
          && capabilityResult.sqliteFileExists === false,
        JSON.stringify(capabilityResult));
    } else {
      addCheck('AB+D gate：packaged capability SQLite L2 真实写入/重放成功',
        capabilityResult.actualMode === 'sqlite'
          && capabilityResult.replayed === true
          && capabilityResult.sqliteAvailable === true
          && capabilityResult.sqliteFileExists === true
          && !capabilityResult.firstWarnings?.includes('idempotency_l1_only'),
        JSON.stringify(capabilityResult));
    }
  } catch (error) {
    addCheck('probe 执行', false, tail(error?.message ?? error, 2500));
  }

  const failed = checks.filter((entry) => !entry.ok).length;
  const status = failed > 0 ? 'failed' : (buildInfoL1Only ? 'l1-only-disclosed' : 'passed');
  const notes = [];
  if (buildInfo?.targetArch === 'universal') {
    notes.push(`universal app executed on host ${process.arch} slice; cross-arch execution requires that host architecture`);
  }
  const report = {
    reportVersion: 1,
    kind: 'mebular-ab-d-gate-report',
    appVersion: rootVersion,
    platform: artifact.platform,
    hostArch: process.arch,
    executedArch: process.arch,
    targetArch: buildInfo?.targetArch ?? null,
    ...(notes.length > 0 ? { notes } : {}),
    electronVersion: EXPECTED_ELECTRON_VERSION,
    electronAbi: EXPECTED_ELECTRON_ABI,
    l1Only: buildInfoL1Only,
    l1OnlyReason: buildInfo?.l1OnlyReason ?? null,
    status,
    generatedAt: new Date().toISOString(),
    buildInfo: buildInfo ? runtimeDisclosureSummary(buildInfoResolution) : runtimeDisclosureSummary(buildInfoResolution),
    checks,
    probes: {
      native: nativeResult,
      bootHelper: bootHelperResult,
      capability: capabilityResult,
    },
  };
  if (reportPath) {
    try {
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf-8');
      console.log(`report written: ${reportPath}`);
    } catch (error) {
      addCheck('写入 gate 报告', false, String(error?.message ?? error));
    }
  }
  console.log('===============================');
  if (failed === 0) {
    console.log(`✓ D/Electron packaged probe 通过（status=${status}, checks=${checks.length}）`);
    process.exit(0);
  }
  console.log(`✗ D/Electron packaged probe 失败（${failed}/${checks.length}）`);
  process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
