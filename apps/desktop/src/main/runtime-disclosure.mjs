// D/Electron 运行时披露（不 import electron，可被 main / scripts / tests 复用）
//
// prepare-runtime 在 runtime/build-info.json 写入本次构建的 D gate 结果；electron-builder
// 通过 extraResources 复制为 <resources>/runtime-build-info.json。构建为 L1-only（native
// SQLite 探测失败且显式 --allow-l1-only，或构建信息损坏 fail-safe）时，App 必须在启动
// daemon 前把 MEBULAR_CAPABILITY_IDEMPOTENCY_INTERNAL=l1-only 传给运行时，使 capability
// 显式返回 header/warning/status 披露（§2.7/§7.2）。

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const RUNTIME_BUILD_INFO_FILE = 'runtime-build-info.json';
export const RUNTIME_BUILD_INFO_KIND = 'mebular-desktop-runtime-build-info';
export const RUNTIME_BUILD_INFO_VERSION = 1;
export const RUNTIME_L1_ONLY_ENV = 'MEBULAR_CAPABILITY_IDEMPOTENCY_INTERNAL';

export function readRuntimeBuildInfoFile(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0 || !existsSync(filePath)) {
    return { status: 'missing', info: null, path: filePath ?? null };
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch (error) {
    return { status: 'invalid', info: null, path: filePath, error: String(error?.message ?? error) };
  }
  const info = normalizeRuntimeBuildInfo(raw);
  if (!info) return { status: 'invalid', info: null, path: filePath, error: 'runtime build info schema invalid' };
  return { status: 'valid', info, path: filePath };
}

export function normalizeRuntimeBuildInfo(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.kind !== RUNTIME_BUILD_INFO_KIND) return null;
  if (raw.buildInfoVersion !== RUNTIME_BUILD_INFO_VERSION) return null;
  if (typeof raw.appVersion !== 'string' || !/^\d+\.\d+\.\d+/.test(raw.appVersion)) return null;
  if (typeof raw.electronVersion !== 'string' || typeof raw.electronAbi !== 'string') return null;
  if (typeof raw.targetPlatform !== 'string' || typeof raw.targetArch !== 'string') return null;
  if (typeof raw.l1Only !== 'boolean') return null;
  if (raw.l1OnlyReason !== null && typeof raw.l1OnlyReason !== 'string') return null;
  const native = raw.nativeSqlite;
  if (!native || typeof native !== 'object' || Array.isArray(native)) return null;
  if (typeof native.module !== 'string' || typeof native.version !== 'string') return null;
  if (typeof native.prepared !== 'boolean') return null;
  if (typeof native.method !== 'string') return null;
  if (!Array.isArray(native.archs) || native.archs.some((entry) => typeof entry !== 'string')) return null;
  if (native.binarySha256 !== null && native.binarySha256 !== undefined
    && (typeof native.binarySha256 !== 'string' || !/^[0-9a-f]{64}$/.test(native.binarySha256))) return null;
  return {
    buildInfoVersion: RUNTIME_BUILD_INFO_VERSION,
    kind: RUNTIME_BUILD_INFO_KIND,
    appVersion: raw.appVersion,
    electronVersion: raw.electronVersion,
    electronAbi: raw.electronAbi,
    targetPlatform: raw.targetPlatform,
    targetArch: raw.targetArch,
    l1Only: raw.l1Only,
    l1OnlyReason: raw.l1OnlyReason,
    nativeSqlite: {
      module: native.module,
      version: native.version,
      prepared: native.prepared,
      method: native.method,
      binarySha256: native.binarySha256 ?? null,
      archs: [...native.archs],
    },
    builtAt: typeof raw.builtAt === 'string' ? raw.builtAt : null,
  };
}

/** 读取打包 resources 或开发态 runtime 目录的 build info；缺失与损坏区分。 */
export function resolveRuntimeBuildInfo({
  resourcesPath = typeof process.resourcesPath === 'string' ? process.resourcesPath : '',
  repoRoot = '',
  devRuntimeDir = '',
} = {}) {
  const candidates = [];
  if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
    candidates.push(join(resourcesPath, RUNTIME_BUILD_INFO_FILE));
  }
  if (typeof repoRoot === 'string' && repoRoot.length > 0) {
    candidates.push(join(repoRoot, 'apps', 'desktop', 'runtime', 'build-info.json'));
  }
  if (typeof devRuntimeDir === 'string' && devRuntimeDir.length > 0) {
    candidates.push(join(devRuntimeDir, 'build-info.json'));
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    return readRuntimeBuildInfoFile(candidate);
  }
  return { status: 'missing', info: null, path: null };
}

/**
 * 计算传给 runtime 子进程/服务的环境。
 * - valid + l1Only=false：不改写；
 * - valid + l1Only=true：强制 l1-only（除非用户显式 graph-only，仍是披露降级）；
 * - invalid（打包信息存在但损坏）：fail-safe 降级 l1-only；
 * - missing（开发态未 prepare runtime）：保持原环境。
 */
export function runtimeBuildInfoEnv(baseEnv = process.env, resolution = { status: 'missing' }) {
  const shouldForce = resolution?.status === 'invalid'
    || (resolution?.status === 'valid' && resolution?.info?.l1Only === true);
  if (!shouldForce) return { ...baseEnv };
  if (baseEnv?.[RUNTIME_L1_ONLY_ENV] === 'graph-only') return { ...baseEnv };
  return { ...baseEnv, [RUNTIME_L1_ONLY_ENV]: 'l1-only' };
}

/** 供 desktop logs/diagnostics 披露的纯数据（无密钥/路径）。 */
export function runtimeDisclosureSummary(resolution) {
  if (!resolution || resolution.status === 'missing') {
    return { available: false, l1Only: false, reason: 'build_info_missing' };
  }
  if (resolution.status === 'invalid') {
    return { available: true, l1Only: true, reason: 'build_info_invalid' };
  }
  const info = resolution.info;
  return {
    available: true,
    l1Only: info.l1Only === true,
    reason: info.l1OnlyReason,
    appVersion: info.appVersion,
    electronVersion: info.electronVersion,
    electronAbi: info.electronAbi,
    nativeSqlite: info.nativeSqlite,
  };
}

/** service descriptor 需显式携带披露环境（不能只依赖 parent process.env 自动继承）。 */
export function pickRuntimeDisclosureEnv(env = process.env) {
  const value = env?.[RUNTIME_L1_ONLY_ENV];
  return typeof value === 'string' && value.length > 0 ? { [RUNTIME_L1_ONLY_ENV]: value } : {};
}
