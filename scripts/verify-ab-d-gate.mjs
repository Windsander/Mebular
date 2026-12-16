#!/usr/bin/env node
// AB+D 共享发布门禁（v7 §7/§8 + Phase 0.5 addendum §7.2）
//
// 读取打包阶段 probe-electron-package.mjs 产出的 ab-d-gate-<platform>.json：
//   - 默认要求所有报告 status=passed（better-sqlite3 ABI 146 探测 + boot helper fork ping +
//     packaged capability SQLite L2 真实写入/重放全部通过）；
//   - L1-only 披露构建（status=l1-only-disclosed）只有显式 --allow-l1-only 才被接受并输出
//     warning；发布流程不传该 flag，因此不会静默发布降级包；
//   - 报告的 appVersion/electron/ABI 必须与当前仓库锁定值一致。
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

function fail(message) {
  console.error(`✗ [ab-d-gate] ${message}`);
  process.exit(1);
}

function usage() {
  console.log(`用法：node scripts/verify-ab-d-gate.mjs [--dir <dir>] [--reports <file1,file2>] [--expect-platforms <darwin,win32,linux>] [--allow-l1-only]

  --dir <dir>               含 ab-d-gate-*.json 报告目录（默认 release-assets）
  --reports <csv>           显式报告文件列表（优先于 --dir 扫描）
  --expect-platforms <csv>  要求各平台恰好存在一份 gate 报告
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
    .filter((name) => /^ab-d-gate-[a-z0-9]+\.json$/i.test(name))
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
  reports.push({ file, report });
  const label = `${report.platform} gate (${report.targetArch ?? 'unknown'})`;
  check(`${label}: appVersion=当前仓库版本`, report.appVersion === version, String(report.appVersion));
  check(`${label}: Electron/ABI 锁定值`, report.electronVersion === EXPECTED_ELECTRON_VERSION && report.electronAbi === EXPECTED_ELECTRON_ABI,
    `${String(report.electronVersion)}/${String(report.electronAbi)}`);
  const checks = Array.isArray(report.checks) ? report.checks : [];
  const failedChecks = checks.filter((entry) => entry?.ok !== true);
  check(`${label}: 所有 probe 断言通过`, checks.length > 0 && failedChecks.length === 0,
    checks.length === 0 ? '没有 checks' : failedChecks.map((entry) => entry.name).join('; '));
  if (report.l1Only === true) {
    check(`${label}: L1-only 状态为披露状态`, report.status === 'l1-only-disclosed', String(report.status));
    if (args.allowL1Only) {
      console.log(`  ⚠ [allow-l1-only] 接受 L1-only 披露报告：${report.platform}（reason=${String(report.l1OnlyReason)}）`);
    } else {
      check(`${label}: 发布门禁拒绝 L1-only 披露报告（需显式 --allow-l1-only）`, false, 'l1Only=true');
    }
  } else {
    check(`${label}: status=passed`, report.status === 'passed' && report.l1Only === false, String(report.status));
  }
}

for (const platform of args.expectPlatforms) {
  const matched = reports.filter(({ report }) => report.platform === platform);
  check(`平台 ${platform} 恰好 1 份 gate 报告`, matched.length === 1, matched.length === 0 ? '缺失' : `${matched.length} 份`);
}

console.log('===============================');
if (failed === 0) {
  console.log(`✓ AB+D gate 通过（${reports.length} 份报告，${passed} 项断言）`);
  process.exit(0);
}
console.log(`✗ AB+D gate 失败（${failed} 项）`);
process.exit(1);
