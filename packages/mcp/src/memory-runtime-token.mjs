// MCP Memory Capability token（0.3.0 contract v2 §2.1）
//
// 只服务于 MCP daemon 内部的 `/internal/memory/v1`：
// - 生成 ≥32 字节随机 base64url token；
// - 写入 `<home>/memory-runtime/capability-token`（目录 0700、文件 0600）；
// - `MEBULAR_CAPABILITY_TOKEN` 可覆盖（测试/调试/由 MCP 注入 sidecar 子进程）；
// - 进程内只保存 token 的 sha256（tokenHash）与过期时间；token 明文只在生成/读取时短暂存在。
//
// 本模块不在 import 时创建任何目录或文件；轻量模式（memoryRuntime.enabled=false）不会调用 ensure。

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fsyncDir } from './reconcile-safe-lock.mjs';

export const CAPABILITY_TOKEN_VERSION = 1;
export const CAPABILITY_TOKEN_DIR = 'memory-runtime';
export const CAPABILITY_TOKEN_FILE = 'capability-token';
export const CAPABILITY_TOKEN_HISTORY_FILE = 'capability-token-history.json';
export const CAPABILITY_TOKEN_HISTORY_VERSION = 1;
export const CAPABILITY_TOKEN_HISTORY_LIMIT = 2048;
export const DEFAULT_CAPABILITY_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** `<home>/memory-runtime`。 */
export function capabilityTokenDir(home) {
  return join(home, CAPABILITY_TOKEN_DIR);
}

/** `<home>/memory-runtime/capability-token`。 */
export function capabilityTokenPath(home) {
  return join(capabilityTokenDir(home), CAPABILITY_TOKEN_FILE);
}

/** `<home>/memory-runtime/capability-token-history.json`（仅 tokenId/时间戳/pid，无 token 明文）。 */
export function capabilityTokenHistoryPath(home) {
  return join(capabilityTokenDir(home), CAPABILITY_TOKEN_HISTORY_FILE);
}

function isValidTokenId(value) {
  return typeof value === 'string' && /^tok_[0-9a-f]{16,64}$/.test(value);
}

async function writeTokenFileDurable(path, text, mode) {
  const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    const handle = await open(tmp, 'w', mode);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tmp, mode).catch(() => undefined);
    await rename(tmp, path);
    await chmod(path, mode).catch(() => undefined);
    await fsyncDir(dirname(path));
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * 读取历史 tokenId 注册表（仅持久化 hash 前缀 tokenId，不含 token 明文）。
 * 返回 { present, entries }；文件损坏 fail-closed 抛错，调用方不得把当前 token 当作历史替代。
 */
export async function readCapabilityTokenHistory({ home } = {}) {
  if (typeof home !== 'string' || home.length === 0) {
    return { present: false, entries: [] };
  }
  const file = capabilityTokenHistoryPath(home);
  if (!existsSync(file)) return { present: false, entries: [] };
  let raw;
  try {
    raw = JSON.parse(await readFile(file, 'utf-8'));
  } catch {
    throw new Error('capability_token_history_corrupt');
  }
  if (!raw || raw.version !== CAPABILITY_TOKEN_HISTORY_VERSION || !Array.isArray(raw.tokenIds)
    || (raw.bootstrapUnknown !== undefined && typeof raw.bootstrapUnknown !== 'boolean')) {
    throw new Error('capability_token_history_corrupt');
  }
  const seen = new Set();
  const entries = [];
  for (const entry of raw.tokenIds) {
    if (!entry || typeof entry !== 'object' || !isValidTokenId(entry.tokenId)) {
      throw new Error('capability_token_history_corrupt');
    }
    if (seen.has(entry.tokenId)) continue;
    seen.add(entry.tokenId);
    entries.push({
      tokenId: entry.tokenId,
      issuedAt: typeof entry.issuedAt === 'number' ? entry.issuedAt : 0,
      expiresAt: typeof entry.expiresAt === 'number' ? entry.expiresAt : 0,
      ...(typeof entry.mcpPid === 'number' ? { mcpPid: entry.mcpPid } : {}),
    });
  }
  return { present: true, entries, bootstrapUnknown: raw.bootstrapUnknown === true };
}

/**
 * 严格持久化历史注册表：读取现有文件（损坏/写失败一律抛错，不吞错），
 * 原子追加 tokenId 并保留/写入 bootstrapUnknown 标记。
 */
async function persistCapabilityTokenHistory({ home, entry = null, bootstrapUnknown = false }) {
  const history = await readCapabilityTokenHistory({ home });
  const entries = [...history.entries];
  let changed = false;
  if (entry && isValidTokenId(entry.tokenId)
    && !entries.some((existing) => existing.tokenId === entry.tokenId)) {
    entries.push({
      tokenId: entry.tokenId,
      issuedAt: typeof entry.issuedAt === 'number' ? entry.issuedAt : 0,
      expiresAt: typeof entry.expiresAt === 'number' ? entry.expiresAt : 0,
      ...(typeof entry.mcpPid === 'number' ? { mcpPid: entry.mcpPid } : {}),
    });
    changed = true;
  }
  const nextBootstrapUnknown = history.bootstrapUnknown === true || bootstrapUnknown === true;
  if (!changed && nextBootstrapUnknown === (history.bootstrapUnknown === true)) return history;
  const sliced = entries.slice(-CAPABILITY_TOKEN_HISTORY_LIMIT);
  const body = {
    version: CAPABILITY_TOKEN_HISTORY_VERSION,
    tokenIds: sliced,
    ...(nextBootstrapUnknown ? { bootstrapUnknown: true } : {}),
  };
  const path = capabilityTokenHistoryPath(home);
  await writeTokenFileDurable(path, JSON.stringify(body), 0o600);
  return { present: true, entries: sliced, bootstrapUnknown: nextBootstrapUnknown };
}

/** 至少 32 字节随机 → base64url（约 43 字符）。 */
export function generateCapabilityToken({ bytes = 32 } = {}) {
  const size = Number.isInteger(bytes) && bytes >= 32 ? bytes : 32;
  return randomBytes(size).toString('base64url');
}

/** token 的 sha256 十六进制摘要（进程内只保存它）。 */
export function hashCapabilityToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

/** 稳定 tokenId（可安全放进日志/状态；不含 token 明文）。 */
export function tokenIdForToken(token) {
  return `tok_${hashCapabilityToken(token).slice(0, 16)}`;
}

/** 常量时间比较两个 token 字符串（内部按 sha256 比较，避免长度泄漏）。 */
export function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ah = Buffer.from(hashCapabilityToken(a), 'hex');
  const bh = Buffer.from(hashCapabilityToken(b), 'hex');
  return ah.length === bh.length && timingSafeEqual(ah, bh);
}

/**
 * 校验调用方 token 是否匹配进程内记录。
 * @param {unknown} token
 * @param {{tokenHash?: string, expiresAt?: number|null}|null|undefined} record
 * @param {{now?: number}} [options]
 */
export function verifyCapabilityToken(token, record, { now = Date.now() } = {}) {
  if (!record || typeof record.tokenHash !== 'string' || typeof token !== 'string' || token.length === 0) {
    return false;
  }
  const expiresAt = typeof record.expiresAt === 'number' ? record.expiresAt : 0;
  if (expiresAt > 0 && now >= expiresAt) return false;
  let expected;
  try {
    expected = Buffer.from(record.tokenHash, 'hex');
  } catch {
    return false;
  }
  if (expected.length !== 32) return false;
  const actual = Buffer.from(hashCapabilityToken(token), 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * 读取 sidecar 可用的 token 记录。
 *
 * 顺序：`MEBULAR_CAPABILITY_TOKEN` → `<home>/memory-runtime/capability-token`。
 * 文件损坏/过期仍返回记录（带 `expired`），由调用方决定是否拒绝；不存在返回 null。
 * 返回对象包含 token 明文——只允许交给本机 sidecar / 测试，不得写入日志或 status。
 */
export async function readCapabilityToken({ home, env = process.env, now = Date.now() } = {}) {
  const override = env?.MEBULAR_CAPABILITY_TOKEN;
  if (typeof override === 'string' && override.length > 0) {
    return {
      version: CAPABILITY_TOKEN_VERSION,
      token: override,
      tokenId: tokenIdForToken(override),
      tokenHash: hashCapabilityToken(override),
      issuedAt: 0,
      expiresAt: 0,
      mcpPid: null,
      source: 'env',
      expired: false,
    };
  }
  if (typeof home !== 'string' || home.length === 0) return null;
  const file = capabilityTokenPath(home);
  if (!existsSync(file)) return null;
  let data;
  try {
    data = JSON.parse(await readFile(file, 'utf-8'));
  } catch {
    return null;
  }
  if (!data || data.version !== CAPABILITY_TOKEN_VERSION || typeof data.token !== 'string' || data.token.length === 0) {
    return null;
  }
  const expiresAt = typeof data.expiresAt === 'number' ? data.expiresAt : 0;
  return {
    ...data,
    tokenId: tokenIdForToken(data.token),
    tokenHash: hashCapabilityToken(data.token),
    source: 'file',
    expired: expiresAt > 0 && now >= expiresAt,
  };
}

/**
 * 生成并持久化 token；已存在也**重新生成**（MCP 每次启动轮换，旧 token 立即失效）。
 * 设置 `MEBULAR_CAPABILITY_TOKEN` 时不创建目录/文件，直接返回覆盖值。
 *
 * @returns {Promise<{version:number, token:string, tokenId:string, tokenHash:string,
 *   issuedAt:number, expiresAt:number, mcpPid:number|null, source:'env'|'file', file:string|null}>}
 */
export async function ensureCapabilityToken({
  home,
  env = process.env,
  now = Date.now(),
  ttlMs = DEFAULT_CAPABILITY_TOKEN_TTL_MS,
  mcpPid = process.pid,
  dirMode = 0o700,
  fileMode = 0o600,
  fault = null,
} = {}) {
  const runFault = async (phase) => {
    if (typeof fault === 'function') await fault(phase);
  };
  const override = env?.MEBULAR_CAPABILITY_TOKEN;
  if (typeof override === 'string' && override.length > 0) {
    return {
      version: CAPABILITY_TOKEN_VERSION,
      token: override,
      tokenId: tokenIdForToken(override),
      tokenHash: hashCapabilityToken(override),
      issuedAt: now,
      expiresAt: 0,
      mcpPid,
      source: 'env',
      file: null,
    };
  }
  if (typeof home !== 'string' || home.length === 0) {
    throw new Error('capability token 需要 home 目录');
  }

  const dir = capabilityTokenDir(home);
  const file = capabilityTokenPath(home);
  // P1-2：覆盖旧 token 文件前读取旧 tokenId；旧文件存在但不可解析时记录 bootstrapUnknown
  // 标记，禁止 supervisor 把当前新 token 当作唯一历史证明（legacy 解析 fail-closed）。
  let previousEntry = null;
  let previousUnparseable = false;
  if (existsSync(file)) {
    try {
      const previousRaw = JSON.parse(await readFile(file, 'utf-8'));
      if (previousRaw && previousRaw.version === CAPABILITY_TOKEN_VERSION
        && typeof previousRaw.token === 'string' && previousRaw.token.length > 0) {
        previousEntry = {
          tokenId: tokenIdForToken(previousRaw.token),
          issuedAt: typeof previousRaw.issuedAt === 'number' ? previousRaw.issuedAt : 0,
          expiresAt: typeof previousRaw.expiresAt === 'number' ? previousRaw.expiresAt : 0,
          ...(typeof previousRaw.mcpPid === 'number' ? { mcpPid: previousRaw.mcpPid } : {}),
        };
      } else {
        previousUnparseable = true;
      }
    } catch {
      previousUnparseable = true;
    }
  }
  const token = generateCapabilityToken();
  const record = {
    version: CAPABILITY_TOKEN_VERSION,
    token,
    issuedAt: now,
    expiresAt: now + (Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_CAPABILITY_TOKEN_TTL_MS),
    mcpPid,
  };
  const tokenId = tokenIdForToken(token);

  await mkdir(dir, { recursive: true, mode: dirMode });
  await chmod(dir, dirMode);
  // P1-2 崩溃一致性：先把 previousEntry 持久写入 history 成功，再 rename 覆盖 token 文件；
  // 若此处失败（history 损坏/写失败/注入崩溃），旧 token 文件保持不变，T0 不会丢失。
  await runFault('before-previous-history-write');
  if (previousEntry && previousEntry.tokenId !== tokenId) {
    await persistCapabilityTokenHistory({ home, entry: previousEntry });
  } else if (previousUnparseable) {
    await persistCapabilityTokenHistory({ home, bootstrapUnknown: true });
  }
  await runFault('after-previous-history-write');
  await writeTokenFileDurable(file, JSON.stringify(record), fileMode);
  await persistCapabilityTokenHistory({
    home,
    entry: { tokenId, issuedAt: record.issuedAt, expiresAt: record.expiresAt, mcpPid },
  });

  return {
    ...record,
    tokenId,
    tokenHash: hashCapabilityToken(token),
    source: 'file',
    file,
  };
}

/** 删除 token 文件（撤销/停用）；目录保留。 */
export async function removeCapabilityToken({ home } = {}) {
  if (typeof home !== 'string' || home.length === 0) return;
  await rm(capabilityTokenPath(home), { force: true }).catch(() => undefined);
}
