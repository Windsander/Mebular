#!/usr/bin/env node
// AB+D 共享发布门禁（v7 §7/§8 + Phase 0.5 addendum §7.2）
//
// 读取打包阶段 probe-electron-package.mjs 产出的 ab-d-gate-<platform>.json：
//   - 默认要求所有报告 status=passed（better-sqlite3 ABI 146 探测 + boot helper fork ping +
//     packaged capability SQLite L2 真实写入/重放全部通过）；
//   - L1-only 披露构建（status=l1-only-disclosed）只有显式 --allow-l1-only 才被接受并输出
//     warning；发布流程不传该 flag，因此不会静默发布降级包；
//   - 报告的 appVersion/electron/ABI/better-sqlite3 版本必须与当前仓库锁定值一致；
//   - macOS 必须提供 x64 + arm64 双 slice 真实执行通过证据（同一 universal 报告或
//     --slice 独立报告合并）；只有宿主 slice 的 universal 报告 fail-closed 拒绝；
//   - 允许每个平台多份报告（按 slice 拆分），但证据必须覆盖期望 slice；
//   - 未传 --expect-platforms 时仍对目录中已存在报告的平台做同样 fail-closed slice 校验
//     （darwin 或 targetArch=universal 必须 x64+arm64，不能单 slice 冒充通过）。
//
// 用法：
//   node scripts/verify-ab-d-gate.mjs --dir release-assets --expect-platforms darwin,win32,linux
//   node scripts/verify-ab-d-gate.mjs --dir apps/desktop/dist --expect-platforms darwin

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const EXPECTED_ELECTRON_VERSION = '42.11.18';
const EXPECTED_ELECTRON_ABI = '146';
const EXPECTED_NATIVE_SQLITE_VERSION = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf-8'))
  .optionalDependencies?.['better-sqlite3'] ?? null;
const REQUIRED_SLICES_BY_PLATFORM = {
  darwin: ['x64', 'arm64'],
  win32: ['x64'],
  linux: ['x64'],
};

function fail(message) {
  console.error(`✗ [ab-d-gate] ${message}`);
  process.exit(1);
}

function usage() {
  console.log(`用法：node scripts/verify-ab-d-gate.mjs [--dir <dir>] [--reports <file1,file2>] [--expect-platforms <darwin,win32,linux>] [--allow-l1-only]

  --dir <dir>               含 ab-d-gate-*.json 报告目录（默认 release-assets）
  --reports <csv>           显式报告文件列表（优先于 --dir 扫描）
  --expect-platforms <csv>  要求各平台存在 gate 报告且覆盖所需 slice（macOS: x64+arm64）
  --allow-l1-only           显式允许 status=l1-only-disclosed 的报告（默认拒绝；发布不得静默降级）
`);
}

function parseArgs(argv) {
  const out = { dir: 'release-assets', reports: null, expectPlatforms: [], allowL1Only: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i]);
    if (token === '--help' || token === '-h') return { help: true };
    if (token === '--allow-l1-only') { out.allowL1Only = true; continue; }
    if (token === '--dir' || token === '--reports' || token === '--expect-platforms') {
      const value = argv[i + 1];
      if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) fail(`参数 ${token} 缺少值`);
      if (token === '--dir') out.dir = value;
      else if (token === '--reports') out.reports = value.split(',').map((item) => item.trim()).filter(Boolean);
      else out.expectPlatforms = value.split(',').map((item) => item.trim()).filter(Boolean);
      i += 1;
      continue;
    }
    if (token.startsWith('--dir=')) { out.dir = token.slice('--dir='.length); continue; }
    if (token.startsWith('--reports=')) {
      out.reports = token.slice('--reports='.length).split(',').map((item) => item.trim()).filter(Boolean);
      continue;
    }
    if (token.startsWith('--expect-platforms=')) {
      out.expectPlatforms = token.slice('--expect-platforms='.length).split(',').map((item) => item.trim()).filter(Boolean);
      continue;
    }
    fail(`未知参数：${token}`);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  usage();
  process.exit(0);
}

const version = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf-8')).version;
let reportFiles = [];
if (args.reports) {
  reportFiles = args.reports.map((file) => resolve(process.cwd(), file));
} else {
  const dir = resolve(process.cwd(), args.dir);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) fail(`报告目录不存在：${dir}`);
  reportFiles = readdirSync(dir)
    .filter((name) => /^ab-d-gate-[a-z0-9-]+\.json$/i.test(name))
    .sort()
    .map((name) => join(dir, name));
}

let failed = 0;
let passed = 0;
function check(label, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${label}${detail ? `（${detail}）` : ''}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${label}${detail ? `（${detail}）` : ''}`);
  }
}

console.log('Mebular AB+D 共享发布门禁');
console.log('===============================');
console.log(`报告: ${reportFiles.length} 份${args.expectPlatforms.length > 0 ? `；期望平台: ${args.expectPlatforms.join(', ')}` : ''}`);

if (reportFiles.length === 0) fail('未找到 ab-d-gate-*.json 报告（打包阶段未运行 D probe？）');

const reports = [];
for (const file of reportFiles) {
  if (!existsSync(file)) {
    check(`${file} 存在`, false, '缺失');
    continue;
  }
  let report;
  try {
    report = JSON.parse(readFileSync(file, 'utf-8'));
  } catch (error) {
    check(`${file} JSON 可解析`, false, String(error?.message ?? error));
    continue;
  }
  if (report?.kind !== 'mebular-ab-d-gate-report' || report?.reportVersion !== 1) {
    check(`${file} 报告 schema`, false, `kind=${String(report?.kind)} version=${String(report?.reportVersion)}`);
    continue;
  }
  const entry = { file, report, accepted: false };
  reports.push(entry);
  const verified = Array.isArray(report.verifiedSliceArchs)
    ? report.verifiedSliceArchs.filter((arch) => typeof arch === 'string' && arch.length > 0)
    : [];
  const label = `${report.platform} gate (${report.targetArch ?? 'unknown'}; slices=${verified.join('+') || 'none'})`;
  let reportOk = true;
  const reportCheck = (name, ok, detail = '') => {
    check(name, ok, detail);
    if (!ok) reportOk = false;
  };
  reportCheck(`${label}: appVersion=当前仓库版本`, report.appVersion === version, String(report.appVersion));
  reportCheck(`${label}: Electron/ABI 锁定值`,
    report.electronVersion === EXPECTED_ELECTRON_VERSION && report.electronAbi === EXPECTED_ELECTRON_ABI,
    `${String(report.electronVersion)}/${String(report.electronAbi)}`);
  reportCheck(`${label}: better-sqlite3 版本与 package.json 锁定值一致`,
    typeof EXPECTED_NATIVE_SQLITE_VERSION === 'string'
      && report.buildInfo?.nativeSqlite?.module === 'better-sqlite3'
      && report.buildInfo?.nativeSqlite?.version === EXPECTED_NATIVE_SQLITE_VERSION,
    `${String(report.buildInfo?.nativeSqlite?.module)}@${String(report.buildInfo?.nativeSqlite?.version)} vs ${String(EXPECTED_NATIVE_SQLITE_VERSION)}`);
  const checks = Array.isArray(report.checks) ? report.checks : [];
  const failedChecks = checks.filter((entry) => entry?.ok !== true);
  reportCheck(`${label}: 所有 probe 断言通过`, checks.length > 0 && failedChecks.length === 0,
    checks.length === 0 ? '没有 checks' : failedChecks.map((entry) => entry.name).join('; '));
  if (verified.length === 0) {
    reportCheck(`${label}: 提供真实执行的 slice 证据`, false, 'verifiedSliceArchs 为空/缺失');
  }
  if (report.l1Only === true) {
    reportCheck(`${label}: L1-only 状态为披露状态`, report.status === 'l1-only-disclosed', String(report.status));
    if (args.allowL1Only) {
      console.log(`  ⚠ [allow-l1-only] 接受 L1-only 披露报告：${report.platform}（reason=${String(report.l1OnlyReason)}）`);
    } else {
      reportCheck(`${label}: 发布门禁拒绝 L1-only 披露报告（需显式 --allow-l1-only）`, false, 'l1Only=true');
    }
  } else {
    reportCheck(`${label}: status=passed`, report.status === 'passed' && report.l1Only === false, String(report.status));
  }
  entry.accepted = reportOk && (report.status === 'passed' || (report.status === 'l1-only-disclosed' && args.allowL1Only));
}

for (const platform of args.expectPlatforms) {
  const matched = reports.filter(({ report }) => report.platform === platform);
  check(`平台 ${platform} 至少 1 份 gate 报告`, matched.length >= 1, matched.length === 0 ? '缺失' : `${matched.length} 份`);
}

// 无论是否显式传 --expect-platforms：对目录内实际出现的所有平台 + 期望平台都做 slice 覆盖校验。
const platformsToValidate = new Set([
  ...args.expectPlatforms,
  ...reports.map(({ report }) => report.platform).filter((platform) => typeof platform === 'string' && platform.length > 0),
]);
for (const platform of platformsToValidate) {
  const matched = reports.filter(({ report }) => report.platform === platform);
  const verified = new Set();
  for (const { report, accepted } of matched) {
    if (!accepted) continue;
    for (const arch of Array.isArray(report.verifiedSliceArchs) ? report.verifiedSliceArchs : []) {
      if (typeof arch === 'string' && arch.length > 0) verified.add(arch);
    }
  }
  const requiresUniversalDualSlice = platform === 'darwin'
    || matched.some(({ report }) => report.targetArch === 'universal');
  const required = requiresUniversalDualSlice
    ? ['x64', 'arm64']
    : (REQUIRED_SLICES_BY_PLATFORM[platform] ?? []);
  if (required.length > 0) {
    const missing = required.filter((arch) => !verified.has(arch));
    const label = required.length > 1
      ? `平台 ${platform} 双 slice 真实执行证据（${required.join('+')}）`
      : `平台 ${platform} slice 证据（${required.join('+')}）`;
    check(label, missing.length === 0,
      missing.length === 0 ? `verified=${[...verified].join('+')}` : `缺少 ${missing.join('+')}（verified=${[...verified].join('+') || 'none'}）`);
  }
}

console.log('===============================');
if (failed === 0) {
  console.log(`✓ AB+D gate 通过（${reports.length} 份报告，${passed} 项断言）`);
  process.exit(0);
}
console.log(`✗ AB+D gate 失败（${failed} 项）`);
process.exit(1);
