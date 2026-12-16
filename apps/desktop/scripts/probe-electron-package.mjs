#!/usr/bin/env node
// D/Electron packaged probe：实际打包产物 executable + resources 的 AB+D gate。
//
// 断言：
//   - resources/runtime-build-info.json 存在且 schema/version/electron 42.11.18/ABI 146 正确；
//   - packaged executable 以 ELECTRON_RUN_AS_NODE=1 运行实际 Electron 42.11.18 / ABI 146；
//   - 非 L1-only 构建：加载 resources/node_modules/better-sqlite3（build/Release/better_sqlite3.node）
//     并打开 :memory: 查询成功；L1-only 构建：按 build info 派生披露 env，要求 capability 真实披露；
//   - AB dist/storage/sqlite-boot-helper.mjs 在产物中可读（0644）且可用 packaged executable 作为
//     Node 子进程 fork IPC ping（必须收到 {ok:true,protocol:1} 且 shutdown exitCode=0）；
//   - packaged capability HTTP 真实路径：normal → status.idempotency.store.mode=sqlite 且
//     provider=better-sqlite3；l1-only → header x-mebular-idempotency: unavailable + warning +
//     status mode=l1-only / reason=native_module_unavailable / 不创建 L2 SQLite 文件；
//   - macOS universal 必须双 slice（x64 + arm64）都真实执行通过；仅探测宿主 slice 视为失败
//     （fail-closed；可由 --slice x64/arm64 生成按 slice 报告，由 verify-ab-d-gate 合并）。
//
// 用法：
//   node apps/desktop/scripts/probe-electron-package.mjs --dist apps/desktop/dist
//   node apps/desktop/scripts/probe-electron-package.mjs --resources <Resources> --executable <bin>
//   ... --report <path> [--slice x64|arm64] [--target-arch universal|x64|arm64]
//
// 失败非 0 退出；报告写入 <dist>/ab-d-gate-<platform>.json（或 --report；slice 模式默认带 -<slice>）。

import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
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
  runtimeBuildInfoEnv,
  runtimeDisclosureSummary,
} from '../src/main/runtime-disclosure.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');
const repoRoot = join(appDir, '..', '..');
const nativeProbeScript = join(here, 'lib', 'electron-native-probe.cjs');
const capabilityProbeScript = join(here, 'lib', 'electron-capability-probe.mjs');
const VALID_SLICE_ARCHS = ['x64', 'arm64'];

function fail(message) {
  console.error(`✗ [desktop:d-probe] ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const out = {
    dist: null,
    resources: null,
    executable: null,
    platform: null,
    report: null,
    slice: null,
    targetArch: null,
    help: false,
  };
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
    if (token === '--slice') { out.slice = nextValue(token, i); i += 1; continue; }
    if (token === '--target-arch') { out.targetArch = nextValue(token, i); i += 1; continue; }
    if (token.startsWith('--dist=')) { out.dist = token.slice('--dist='.length); continue; }
    if (token.startsWith('--resources=')) { out.resources = token.slice('--resources='.length); continue; }
    if (token.startsWith('--executable=')) { out.executable = token.slice('--executable='.length); continue; }
    if (token.startsWith('--platform=')) { out.platform = token.slice('--platform='.length); continue; }
    if (token.startsWith('--report=')) { out.report = token.slice('--report='.length); continue; }
    if (token.startsWith('--slice=')) { out.slice = token.slice('--slice='.length); continue; }
    if (token.startsWith('--target-arch=')) { out.targetArch = token.slice('--target-arch='.length); continue; }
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

function packagedMacApp(appPath, platform) {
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

function inferArchFromPath(appPath) {
  const base = basename(appPath).toLowerCase();
  if (base === 'mac-universal' || base.includes('universal')) return 'universal';
  if (base.includes('arm64')) return 'arm64';
  if (base.includes('x64')) return 'x64';
  return null;
}

function appTargetArch(appPath) {
  const resolution = readRuntimeBuildInfoFile(join(appPath, 'Contents', 'Resources', RUNTIME_BUILD_INFO_FILE));
  if (resolution.status === 'valid') return resolution.info.targetArch;
  return inferArchFromPath(dirname(appPath));
}

export function locatePackagedArtifact(distDir, platform = process.platform, options = {}) {
  const root = resolve(distDir);
  if (!existsSync(root)) return null;
  const preferredArch = options.preferredArch ?? null;
  if (platform === 'darwin') {
    const direct = [
      join(root, 'mac-universal', 'Mebular.app'),
      join(root, 'mac-x64', 'Mebular.app'),
      join(root, 'mac-arm64', 'Mebular.app'),
      join(root, 'mac', 'Mebular.app'),
    ];
    const candidates = [...new Set([
      ...direct.filter((candidate) => existsSync(candidate)),
      ...walk(root).sort(),
    ])];
    const ranked = candidates
      .map((appPath) => {
        const targetArch = appTargetArch(appPath);
        let mtimeMs = 0;
        try { mtimeMs = statSync(appPath).mtimeMs; } catch { /* ignore */ }
        return { appPath, targetArch, mtimeMs };
      })
      .filter((entry) => (preferredArch ? entry.targetArch === preferredArch : true))
      .sort((a, b) => {
        if (preferredArch && a.targetArch === preferredArch && b.targetArch !== preferredArch) return -1;
        if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
        if (a.targetArch === 'universal' && b.targetArch !== 'universal') return -1;
        return a.appPath.localeCompare(b.appPath);
      });
    for (const entry of ranked) {
      const artifact = packagedMacApp(entry.appPath, platform);
      if (artifact) return artifact;
    }
    return null;
  }
  if (platform === 'win32') {
    const candidates = [];
    for (const name of ['win-unpacked', 'win-x64-unpacked', 'win-arm64-unpacked']) {
      const candidate = join(root, name, 'Mebular.exe');
      if (existsSync(candidate)) candidates.push(candidate);
    }
    if (candidates.length === 0) {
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
    }
    const executable = candidates.sort((a, b) => statMtime(b) - statMtime(a))[0] ?? null;
    if (!executable) return null;
    const resources = join(dirname(executable), 'resources');
    if (!existsSync(resources)) return null;
    return { platform, appPath: dirname(executable), executable, resources };
  }
  const candidates = [];
  for (const name of ['linux-unpacked', 'linux-x64-unpacked', 'linux-arm64-unpacked']) {
    const candidate = join(root, name, 'mebular');
    if (existsSync(candidate)) candidates.push(candidate);
  }
  if (candidates.length === 0) {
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
  }
  const executable = candidates.sort((a, b) => statMtime(b) - statMtime(a))[0] ?? null;
  if (!executable) return null;
  const resources = join(dirname(executable), 'resources');
  if (!existsSync(resources)) return null;
  return { platform, appPath: dirname(executable), executable, resources };
}

function statMtime(file) {
  try { return statSync(file).mtimeMs; } catch { return 0; }
}

export function resolvePackagedBootHelper(resources) {
  const candidates = [
    join(resources, 'node_modules', '@mebular', 'core', 'dist', 'storage', 'sqlite-boot-helper.mjs'),
    join(resources, 'app.asar.unpacked', 'node_modules', '@mebular', 'core', 'dist', 'storage', 'sqlite-boot-helper.mjs'),
    join(resources, 'app.asar.unpacked', 'dist', 'storage', 'sqlite-boot-helper.mjs'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/**
 * 清理旧 gate 报告。
 * - 无 options：清理全部 ab-d-gate-*.json（package 构建开始前用）；
 * - { platform }：只清该平台全部报告（combined probe 防旧 slice 残留）；
 * - { platform, slice }：只清当前 slice 报告与该平台 combined 旧报告，保留另一 slice 报告，
 *   支持按顺序执行 --slice x64 / --slice arm64 并合并。
 */
export function cleanupGateReports(distDir, options = {}) {
  if (typeof distDir !== 'string' || distDir.length === 0) return [];
  if (!existsSync(distDir)) return [];
  const platform = typeof options.platform === 'string' && options.platform.length > 0 ? options.platform : null;
  const slice = typeof options.slice === 'string' && options.slice.length > 0 ? options.slice : null;
  const targets = new Set();
  if (platform && slice) {
    targets.add(`ab-d-gate-${platform}-${slice}.json`);
    targets.add(`ab-d-gate-${platform}.json`);
  }
  const removed = [];
  for (const name of readdirSync(distDir)) {
    const matches = platform && slice
      ? targets.has(name)
      : (platform
        ? name.toLowerCase().startsWith(`ab-d-gate-${platform}`.toLowerCase()) && name.toLowerCase().endsWith('.json')
        : /^ab-d-gate-.*\.json$/i.test(name));
    if (!matches) continue;
    rmSync(join(distDir, name), { force: true });
    removed.push(name);
  }
  return removed;
}

export function writeGateReport(reportPath, report) {
  try {
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf-8');
    return { ok: true, error: null };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/** 写报告并把写失败计入退出码（报告写失败绝不 exit 0）。 */
export function finalizeGateReport({ reportPath, report, checks }) {
  const writeResult = writeGateReport(reportPath, report);
  if (!writeResult.ok) {
    checks.push({ name: '写入 gate 报告', ok: false, detail: writeResult.error ?? 'unknown' });
    report.status = 'failed';
  }
  const failed = checks.filter((entry) => !entry.ok).length;
  return { exitCode: failed === 0 ? 0 : 1, failed, checks, writeResult };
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

/**
 * fork AB sqlite-boot-helper 并严格校验：
 *   - 必须收到初始 ready -> 发送带 token 的 ping；
 *   - 必须收到 {ok:true, protocol:1} 响应 -> 发送 shutdown；
 *   - 必须正常退出 exitCode=0（非零/信号/提前退出/无响应/超时均失败）。
 */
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
    let ready = false;
    let pingVerified = false;
    let protocol = null;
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
      if (!message || typeof message !== 'object' || settled) return;
      if (!ready && message.ready === true) {
        ready = true;
        try {
          child.send({ type: 'ping', token });
        } catch (error) {
          finish(error);
        }
        return;
      }
      if (ready && !pingVerified && message.ok === true && message.protocol === 1) {
        pingVerified = true;
        protocol = message.protocol;
        try {
          child.send({ type: 'shutdown' });
        } catch (error) {
          finish(error);
        }
        return;
      }
      if (ready && !pingVerified && message.ok === false) {
        finish(new Error(`boot helper ping 拒绝：${JSON.stringify(message.error ?? null)}`));
      }
    });
    child.on('exit', (code, signal) => {
      if (settled) return;
      if (!pingVerified) {
        finish(new Error(`boot helper 在收到有效 ping 响应前退出（code=${String(code)}, signal=${String(signal)}）\n${stderr.slice(-1000)}`));
        return;
      }
      if (code !== 0 || signal) {
        finish(new Error(`boot helper 非正常退出（code=${String(code)}, signal=${String(signal)}）\n${stderr.slice(-1000)}`));
        return;
      }
      finish(null, { ok: true, protocol, exitCode: code, signal: null });
    });
  });
}

function macArchFlag(arch) {
  return arch === 'x64' ? 'x86_64' : arch;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function createSliceExecutable(executable, sliceArch, platform) {
  if (!sliceArch || platform !== 'darwin' || sliceArch === process.arch) {
    return { path: executable, cleanup: () => undefined, crossArch: false };
  }
  const dir = mkdtempSync(join(tmpdir(), 'mebular-d-slice-'));
  const wrapper = join(dir, 'slice-exec');
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexec /usr/bin/arch -${macArchFlag(sliceArch)} ${shellQuote(executable)} "$@"\n`,
    { encoding: 'utf-8', mode: 0o755 },
  );
  chmodSync(wrapper, 0o755);
  return {
    path: wrapper,
    crossArch: true,
    cleanup: () => {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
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

function warningCodes(list) {
  return (Array.isArray(list) ? list : [])
    .map((entry) => (typeof entry === 'string' ? entry : entry?.code))
    .filter((entry) => typeof entry === 'string');
}

async function probeSlice({
  executable,
  sliceArch,
  platform,
  buildInfo,
  buildInfoL1Only,
  buildInfoResolution,
  baseEnv,
  helperPath,
}) {
  const checks = [];
  const add = (name, ok, detail = '') => {
    checks.push({ name: `[${sliceArch}] ${name}`, ok: Boolean(ok), detail: ok ? '' : String(detail ?? '') });
  };
  const probes = { native: null, bootHelper: null, capability: null };
  const sliceExec = createSliceExecutable(executable, sliceArch, platform);
  try {
    const nativeResult = runPackagedJson({
      executable: sliceExec.path,
      scriptPath: nativeProbeScript,
      args: [buildInfo.resourcesDir, EXPECTED_ELECTRON_VERSION, EXPECTED_ELECTRON_ABI, buildInfoL1Only ? '1' : '0'],
      env: baseEnv,
      marker: 'MEBULAR_D_NATIVE_PROBE:',
    });
    probes.native = nativeResult;
    add('packaged executable 为 Electron 42.11.18 / ABI 146',
      nativeResult.electron === EXPECTED_ELECTRON_VERSION && nativeResult.abi === EXPECTED_ELECTRON_ABI,
      `electron=${String(nativeResult.electron)} abi=${String(nativeResult.abi)}`);
    add(`实际执行 slice=${sliceArch}`, nativeResult.arch === sliceArch,
      `arch=${String(nativeResult.arch)} requested=${sliceArch}`);
    if (buildInfoL1Only) {
      add('L1-only 构建跳过 native 加载（披露路径）', nativeResult.l1Only === true,
        `l1Only=${String(nativeResult.l1Only)}`);
    } else {
      add('packaged resources 含 better-sqlite3 build/Release/better_sqlite3.node',
        nativeResult.nativeBinaryPresent === true,
        nativeResult.nativeBinaryPresent === true ? '' : '缺少 build/Release/better_sqlite3.node');
      add('packaged Electron 加载 better-sqlite3 并打开 :memory: 成功',
        nativeResult.sqlite?.ok === 1 && typeof nativeResult.sqlite?.version === 'string',
        JSON.stringify(nativeResult.sqlite));
    }

    if (helperPath) {
      probes.bootHelper = await pingBootHelper({
        executable: sliceExec.path,
        helperPath,
        env: baseEnv,
      });
      add('packaged executable 作为 Node fork ping boot helper 成功（ping 响应 + exitCode 0）',
        probes.bootHelper.ok === true
          && probes.bootHelper.protocol === 1
          && probes.bootHelper.exitCode === 0,
        JSON.stringify(probes.bootHelper));
    } else {
      add('AB sqlite-boot-helper.mjs 可 fork ping', false, 'helper 缺失');
    }

    const capEnv = runtimeBuildInfoEnv(baseEnv, buildInfoResolution);
    const capabilityResult = runPackagedJson({
      executable: sliceExec.path,
      scriptPath: capabilityProbeScript,
      args: [buildInfo.resourcesDir, buildInfoL1Only ? 'l1-only' : 'sqlite'],
      env: capEnv,
      marker: 'MEBULAR_D_CAPABILITY_PROBE:',
      timeoutMs: 120_000,
    });
    probes.capability = capabilityResult;
    if (buildInfoL1Only) {
      add('L1-only 披露：header=x-mebular-idempotency: unavailable + warning idempotency_l1_only',
        capabilityResult.firstHeader === 'unavailable'
          && capabilityResult.replayHeader === 'unavailable'
          && capabilityResult.firstWarnings?.includes('idempotency_l1_only')
          && capabilityResult.replayWarnings?.includes('idempotency_l1_only'),
        JSON.stringify(capabilityResult));
      add('L1-only 披露：/status mode=l1-only reason=native_module_unavailable 且不创建 L2',
        capabilityResult.actualMode === 'l1-only'
          && capabilityResult.sqliteAvailable === false
          && capabilityResult.sqliteReason === 'native_module_unavailable'
          && capabilityResult.statusHeader === 'unavailable'
          && capabilityResult.statusWarnings?.includes('idempotency_l1_only')
          && capabilityResult.sqliteFileExists === false,
        JSON.stringify(capabilityResult));
    } else {
      const normalWarnings = [
        ...warningCodes(capabilityResult.firstWarnings),
        ...warningCodes(capabilityResult.replayWarnings),
        ...warningCodes(capabilityResult.statusWarnings),
      ];
      add('AB+D gate：packaged capability SQLite L2 真实写入/重放成功（provider=better-sqlite3）',
        capabilityResult.actualMode === 'sqlite'
          && capabilityResult.replayed === true
          && capabilityResult.sqliteAvailable === true
          && capabilityResult.sqliteProvider === 'better-sqlite3'
          && capabilityResult.sqliteReason === null
          && capabilityResult.sqliteFileExists === true
          && !normalWarnings.includes('idempotency_l1_only')
          && capabilityResult.firstHeader === null
          && capabilityResult.replayHeader === null,
        JSON.stringify(capabilityResult));
    }
  } catch (error) {
    add('probe 执行', false, tail(error?.message ?? error, 2500));
  } finally {
    sliceExec.cleanup();
  }
  const passed = checks.length > 0 && checks.every((entry) => entry.ok);
  return {
    arch: sliceArch,
    status: passed ? 'passed' : 'failed',
    checks,
    probes,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`用法：node apps/desktop/scripts/probe-electron-package.mjs [--dist <dir>] [--resources <dir> --executable <path>] [--platform <platform>] [--report <path>] [--slice <x64|arm64>] [--target-arch <arch>]

  --dist <dir>         electron-builder 输出目录（默认 apps/desktop/dist）
  --resources <dir>    直接指定 packaged resources
  --executable <path>  直接指定 packaged 可执行文件
  --report <path>      AB+D gate 报告输出路径（默认 <dist>/ab-d-gate-<platform>.json；--slice 时带 -<slice>）
  --slice <arch>       只探测指定 slice（生成独立报告；verify-ab-d-gate 合并双 slice 证据）
  --target-arch <arch> 多产物目录中选择 build info targetArch 匹配的产物（如 universal）
`);
    return;
  }
  if (args.slice && !VALID_SLICE_ARCHS.includes(args.slice)) {
    fail(`非法 --slice：${args.slice}（可选：${VALID_SLICE_ARCHS.join(', ')}）`);
  }
  const targetPlatform = args.platform ?? process.platform;
  const rootVersion = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf-8')).version;

  let distDir = args.dist ? resolve(process.cwd(), args.dist) : join(appDir, 'dist');
  const earlyPlatform = args.platform ?? process.platform;
  if (args.report) rmSync(resolve(process.cwd(), args.report), { force: true });
  if (args.dist || !args.resources) {
    if (args.slice) cleanupGateReports(distDir, { platform: earlyPlatform, slice: args.slice });
    else cleanupGateReports(distDir, { platform: earlyPlatform });
  }

  let artifact = null;
  if (args.resources && args.executable) {
    artifact = {
      platform: targetPlatform,
      appPath: dirname(resolve(process.cwd(), args.executable)),
      executable: resolve(process.cwd(), args.executable),
      resources: resolve(process.cwd(), args.resources),
    };
    distDir = args.dist ? distDir : dirname(artifact.resources);
  } else {
    artifact = locatePackagedArtifact(distDir, targetPlatform, { preferredArch: args.targetArch });
  }
  if (!artifact) fail(`未在 ${distDir} 找到 ${targetPlatform} 打包产物（需先完成 electron-builder 构建）`);
  if (artifact.platform !== process.platform) {
    fail(`打包产物平台 ${artifact.platform} 与当前主机 ${process.platform} 不一致，无法真实执行 probe（请在该平台运行，或记录 blocked）`);
  }

  const reportPath = args.report
    ? resolve(process.cwd(), args.report)
    : join(distDir, `ab-d-gate-${targetPlatform}${args.slice ? `-${args.slice}` : ''}.json`);

  console.log('Mebular D/Electron ABI 146 打包探测');
  console.log('===============================');
  console.log(`artifact: ${artifact.appPath}`);
  console.log(`platform: ${artifact.platform}/${process.arch}`);
  console.log(`report:   ${reportPath}`);

  const checks = [];
  const addCheck = (name, ok, detail = '') => {
    checks.push({ name, ok: Boolean(ok), detail: ok ? '' : String(detail ?? '') });
    if (ok) console.log(`  ✓ ${name}${detail ? `（${detail}）` : ''}`);
    else console.log(`  ✗ ${name}${detail ? `（${detail}）` : ''}`);
  };

  const buildInfoFile = join(artifact.resources, RUNTIME_BUILD_INFO_FILE);
  const buildInfoResolution = readRuntimeBuildInfoFile(buildInfoFile);
  const buildInfo = buildInfoResolution.status === 'valid' ? buildInfoResolution.info : null;
  const buildInfoL1Only = buildInfo?.l1Only === true;
  let helperPath = null;
  let slices = [];

  try {
    addCheck('runtime-build-info.json 存在且合法', buildInfoResolution.status === 'valid', buildInfoResolution.error ?? '');
    if (!buildInfo) throw new Error('缺少合法 runtime-build-info.json，无法判定 D gate');
    addCheck('build info appVersion 与仓库版本一致', buildInfo.appVersion === rootVersion, buildInfo.appVersion);
    addCheck(`build info electron/ABI = ${EXPECTED_ELECTRON_VERSION}/${EXPECTED_ELECTRON_ABI}`,
      buildInfo.electronVersion === EXPECTED_ELECTRON_VERSION && buildInfo.electronAbi === EXPECTED_ELECTRON_ABI,
      `${buildInfo.electronVersion}/${buildInfo.electronAbi}`);
    addCheck('build info better-sqlite3 版本 lockstep',
      buildInfo.nativeSqlite.module === NATIVE_SQLITE_MODULE && buildInfo.nativeSqlite.version === NATIVE_SQLITE_VERSION,
      `${buildInfo.nativeSqlite.module}@${buildInfo.nativeSqlite.version}`);

    const universal = buildInfo.targetArch === 'universal';
    if (universal) {
      if (artifact.platform !== 'darwin') throw new Error('universal 构建仅支持 macOS 双 slice 探测');
      if (!args.slice) {
        addCheck('macOS universal 当前调用要求 x64+arm64 双 slice 真实执行（不允许仅宿主 slice 放行）', true);
      }
    }
    if (artifact.platform === 'darwin') {
      const exeArchs = lipoArchs(artifact.executable);
      if (universal) {
        addCheck('universal executable 含 x86_64 + arm64 双切片',
          Array.isArray(exeArchs) && exeArchs.includes('x86_64') && exeArchs.includes('arm64'),
          JSON.stringify(exeArchs));
      }
      if (universal && !buildInfoL1Only) {
        const binaryPath = join(artifact.resources, 'node_modules', NATIVE_SQLITE_MODULE, NATIVE_BINARY_RELATIVE);
        const archs = existsSync(binaryPath) ? lipoArchs(binaryPath) : null;
        addCheck('macOS universal better_sqlite3.node 含 x86_64 + arm64 双切片',
          Array.isArray(archs) && archs.includes('x86_64') && archs.includes('arm64'),
          JSON.stringify(archs));
      }
    }

    helperPath = resolvePackagedBootHelper(artifact.resources);
    addCheck('AB sqlite-boot-helper.mjs 在产物中可读', Boolean(helperPath), helperPath ? '' : '缺少 dist/storage/sqlite-boot-helper.mjs');
    if (helperPath) {
      const mode = statSync(helperPath).mode & 0o777;
      if (process.platform !== 'win32') {
        addCheck('sqlite-boot-helper.mjs 权限 0644', mode === 0o644, `0${mode.toString(8)}`);
      }
      const content = readFileSync(helperPath, 'utf-8');
      addCheck('sqlite-boot-helper.mjs 使用 node:sqlite 且可读', content.includes("from 'node:sqlite'"));
    }

    const requestedSlices = args.slice
      ? [args.slice]
      : (universal ? ['x64', 'arm64'] : [buildInfo.targetArch]);
    const baseEnv = { ...process.env };
    delete baseEnv.ELECTRON_RUN_AS_NODE;
    delete baseEnv.MEBULAR_CAPABILITY_TOKEN;
    delete baseEnv.MEBULAR_CAPABILITY_IDEMPOTENCY_INTERNAL;
    delete baseEnv.MEBULAR_CAPABILITY_IDEMPOTENCY_FORCE_L1;
    for (const sliceArch of requestedSlices) {
      const result = await probeSlice({
        executable: artifact.executable,
        sliceArch,
        platform: artifact.platform,
        buildInfo: { ...buildInfo, resourcesDir: artifact.resources },
        buildInfoL1Only,
        buildInfoResolution,
        baseEnv,
        helperPath,
      });
      slices.push(result);
      for (const entry of result.checks) {
        checks.push(entry);
        if (entry.ok) console.log(`  ✓ ${entry.name}${entry.detail ? `（${entry.detail}）` : ''}`);
        else console.log(`  ✗ ${entry.name}${entry.detail ? `（${entry.detail}）` : ''}`);
      }
    }
  } catch (error) {
    addCheck('probe 执行', false, tail(error?.message ?? error, 2500));
  }

  if (slices.length === 0) {
    const fallbackSlices = args.slice
      ? [args.slice]
      : (buildInfo?.targetArch === 'universal' ? ['x64', 'arm64'] : (buildInfo?.targetArch ? [buildInfo.targetArch] : []));
    slices = fallbackSlices.map((arch) => ({ arch, status: 'failed', checks: [], probes: {} }));
    if (fallbackSlices.length > 0) {
      addCheck(`必需 slice 探测真实执行（${fallbackSlices.join(', ')}）`, false, 'slice probe 未完成');
    }
  }

  const verifiedSliceArchs = slices.filter((entry) => entry.status === 'passed').map((entry) => entry.arch);
  const requiredSliceArchs = args.slice
    ? [args.slice]
    : (buildInfo?.targetArch === 'universal' ? ['x64', 'arm64'] : (buildInfo?.targetArch ? [buildInfo.targetArch] : []));
  if (buildInfo?.targetArch === 'universal' && !args.slice) {
    for (const arch of requiredSliceArchs) {
      addCheck(`universal slice ${arch} 真实执行通过`, verifiedSliceArchs.includes(arch),
        `verified=${JSON.stringify(verifiedSliceArchs)}`);
    }
  }

  const failedBeforeReport = checks.filter((entry) => !entry.ok).length;
  const statusBeforeReport = failedBeforeReport > 0
    ? 'failed'
    : (buildInfoL1Only ? 'l1-only-disclosed' : 'passed');
  const report = {
    reportVersion: 1,
    kind: 'mebular-ab-d-gate-report',
    appVersion: rootVersion,
    platform: artifact.platform,
    hostArch: process.arch,
    executedArch: process.arch,
    targetArch: buildInfo?.targetArch ?? null,
    sliceMode: args.slice ?? 'all',
    requiredSliceArchs,
    verifiedSliceArchs,
    slices: slices.map((entry) => ({
      arch: entry.arch,
      status: entry.status,
      checks: entry.checks,
      probes: entry.probes,
    })),
    electronVersion: EXPECTED_ELECTRON_VERSION,
    electronAbi: EXPECTED_ELECTRON_ABI,
    l1Only: buildInfoL1Only,
    l1OnlyReason: buildInfo?.l1OnlyReason ?? null,
    status: statusBeforeReport,
    generatedAt: new Date().toISOString(),
    buildInfo: runtimeDisclosureSummary(buildInfoResolution),
    checks,
    ...(slices.length === 1 ? { probes: slices[0].probes } : {}),
  };
  const finalized = finalizeGateReport({ reportPath, report, checks });
  if (finalized.writeResult.ok) console.log(`report written: ${reportPath}`);
  const status = finalized.exitCode === 0 ? statusBeforeReport : 'failed';
  console.log('===============================');
  if (finalized.exitCode === 0) {
    console.log(`✓ D/Electron packaged probe 通过（status=${status}, checks=${finalized.checks.length}）`);
    process.exit(0);
  }
  console.log(`✗ D/Electron packaged probe 失败（${finalized.failed}/${finalized.checks.length}）`);
  process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
