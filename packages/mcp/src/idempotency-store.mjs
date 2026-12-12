// Capability 幂等存储（0.4）：L1 LRU + L2 SQLite 元数据。
//
// 边界：
// - 只保存幂等元数据与结果引用（id/status/计数/nodeId+revision），不保存
//   请求体、正文、summary、state 或任何 memory content。
// - L2 是本地加速层，不是权威；丢库/损坏只影响重放，不影响图/事件/同步。
// - L1 永远可用；L2 原生模块缺失/ABI/权限/损坏时软降级为 L1-only。
// - 轻量模式（capability 未启用）不会打开/创建任何幂等文件，也不启动维护定时器。

import { chmod, mkdir, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { LRUCache } from 'lru-cache';

export const IDEMPOTENCY_STORE_SCHEMA_VERSION = 1;
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const IDEMPOTENCY_L1_MAX_BYTES = 8 * 1024 * 1024;
export const IDEMPOTENCY_L1_MAX_ENTRY_BYTES = 512 * 1024;
export const IDEMPOTENCY_L2_MAX_BYTES = 32 * 1024 * 1024;
export const IDEMPOTENCY_L2_MAX_ROWS = 5000;
export const IDEMPOTENCY_L2_MAX_ENTRY_BYTES = 512 * 1024;
export const IDEMPOTENCY_DB_FILE = 'capability-idempotency.sqlite';
export const IDEMPOTENCY_LEGACY_FILE = 'capability-idempotency.json';
export const IDEMPOTENCY_FULL_BACKOFF_MS = 5 * 60 * 1000;
export const IDEMPOTENCY_LEGACY_RETENTION_MS = 24 * 60 * 60 * 1000;
export const IDEMPOTENCY_SQLITE_BUSY_TIMEOUT_MS = 2000;
export const IDEMPOTENCY_SQLITE_CACHE_SIZE_KIB = 8192;
export const IDEMPOTENCY_SQLITE_JOURNAL_SIZE_LIMIT_BYTES = 16 * 1024 * 1024;
export const IDEMPOTENCY_MAINTENANCE_BATCH = 200;
export const IDEMPOTENCY_VACUUM_FREE_RATIO = 0.25;
export const IDEMPOTENCY_VACUUM_IDLE_MS = 5000;

const REQUESTED_MODES = new Set(['auto', 'sqlite', 'lru']);
const SECRET_KEY_RE = /^(?:authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|credential|private[-_]?key)$/i;
const SECRET_VALUE_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
];
const SECRET_PAIR_RE = /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization)\b(\s*[:=]\s*)(["']?)[^\s"',;]{4,}\3/gi;
const REFERENCE_FORBIDDEN_KEYS = new Set([
  'content', 'text', 'state', 'summary', 'request', 'requestbody', 'body',
  'memory', 'memorycontent', 'rawtext', 'payload', 'blob', 'raw',
  'chunk', 'chunks',
]);
const SAFE_WARNING_CODES = new Set([
  'checkpoint_legacy',
  'checkpoint_summary_only',
  'detail_quota_evicted',
  'related_to_skipped',
  'summary_unavailable',
  'supersedes_skipped',
  'supersedes_skipped_deleted',
  'vector_index_unavailable',
]);

const SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS capability_idempotency (
  scope_hash TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  route TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  result_kind TEXT NOT NULL,
  result_ref TEXT NOT NULL,
  warnings TEXT NOT NULL,
  degraded INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  schema_version INTEGER NOT NULL,
  UNIQUE(device_id, agent_id, route, idem_key)
);
CREATE INDEX IF NOT EXISTS idx_capability_idempotency_created
  ON capability_idempotency(created_at);
CREATE INDEX IF NOT EXISTS idx_capability_idempotency_expires
  ON capability_idempotency(expires_at);
`;

/** 与 capability ledger 相同的脱敏规则；幂等结果引用/warnings 落库前再兜底一次。 */
export function sanitizeIdempotencyValue(value, key = '') {
  if (typeof value === 'string') {
    if (SECRET_KEY_RE.test(key)) return '[redacted]';
    let out = value;
    for (const pattern of SECRET_VALUE_PATTERNS) out = out.replace(pattern, '[redacted]');
    return out.replace(SECRET_PAIR_RE, '$1$2$3[redacted]$3');
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry) => sanitizeIdempotencyValue(entry));
  const out = {};
  for (const [entryKey, entryValue] of Object.entries(value)) {
    if (entryValue !== undefined) out[entryKey] = sanitizeIdempotencyValue(entryValue, entryKey);
  }
  return out;
}

function requestedModeFromEnv(env) {
  const raw = String(env?.MEBULAR_CAPABILITY_IDEMPOTENCY_STORE ?? '').trim().toLowerCase();
  return REQUESTED_MODES.has(raw) ? raw : 'auto';
}

function errorCode(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  return /^[A-Za-z0-9._:-]{1,80}$/.test(code) ? code : 'IDEMPOTENCY_STORE_ERROR';
}

function isCorruptionError(error) {
  const code = errorCode(error);
  return code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB';
}

function isFullError(error) {
  return errorCode(error) === 'SQLITE_FULL' || errorCode(error) === 'ENOSPC';
}

function isNativeUnavailableError(error) {
  const code = errorCode(error);
  const message = typeof error?.message === 'string' ? error.message : '';
  return code === 'ERR_DLOPEN_FAILED'
    || code === 'ERR_MODULE_NOT_FOUND'
    || code === 'MODULE_NOT_FOUND'
    || /NODE_MODULE_VERSION|not a valid Win32 application|cannot open shared object/i.test(message);
}

function safeInteger(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function fileSize(path) {
  if (!path) return 0;
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function recordBytes(record) {
  return Buffer.byteLength(JSON.stringify(record), 'utf-8');
}

/** 仅允许引用/元数据：拒收常见 content/text/state/summary 字段（大小写不敏感）。 */
function isReferenceOnly(value, depth = 0) {
  if (depth > 8) return false;
  if (value === null || typeof value !== 'object') return true;
  if (Array.isArray(value)) return value.every((entry) => isReferenceOnly(entry, depth + 1));
  for (const [key, entry] of Object.entries(value)) {
    if (REFERENCE_FORBIDDEN_KEYS.has(key.toLowerCase())) return false;
    if (!isReferenceOnly(entry, depth + 1)) return false;
  }
  return true;
}

function sanitizeWarningValue(warning) {
  if (typeof warning === 'string') {
    return SAFE_WARNING_CODES.has(warning) ? warning : null;
  }
  if (!warning || typeof warning !== 'object' || Array.isArray(warning)) return null;
  if (typeof warning.code !== 'string' || !SAFE_WARNING_CODES.has(warning.code)) return null;
  const out = { code: warning.code };
  if (typeof warning.id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(warning.id)) {
    out.id = sanitizeIdempotencyValue(warning.id);
  }
  if (Array.isArray(warning.ids)) {
    const ids = warning.ids
      .filter((id) => typeof id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(id))
      .map((id) => sanitizeIdempotencyValue(id));
    if (ids.length > 0) out.ids = ids.slice(0, 128);
  }
  if (typeof warning.message === 'string') {
    const message = sanitizeIdempotencyValue(warning.message);
    if (message.length <= 512) out.message = message;
  }
  return out;
}

function normalizeRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const scopeHash = typeof record.scopeHash === 'string' ? record.scopeHash : '';
  if (!/^[0-9a-f]{64}$/.test(scopeHash)) return null;
  const resultKind = typeof record.resultKind === 'string' ? record.resultKind : '';
  if (!resultKind) return null;
  if (!record.resultRef || typeof record.resultRef !== 'object') return null;
  if (!isReferenceOnly(record.resultRef)) return null;
  const createdAt = safeInteger(record.createdAt, 0);
  const expiresAt = safeInteger(record.expiresAt, 0);
  if (createdAt <= 0 || expiresAt <= createdAt) return null;
  return {
    scopeHash,
    deviceId: typeof record.deviceId === 'string' ? record.deviceId : '',
    agentId: typeof record.agentId === 'string' ? record.agentId : '',
    route: typeof record.route === 'string' ? record.route : '',
    idemKey: typeof record.idemKey === 'string' ? record.idemKey : '',
    requestHash: typeof record.requestHash === 'string' ? record.requestHash : '',
    resultKind,
    resultRef: sanitizeIdempotencyValue(record.resultRef),
    warnings: Array.isArray(record.warnings)
      ? record.warnings.map(sanitizeWarningValue).filter((warning) => warning !== null)
      : [],
    degraded: record.degraded === true,
    createdAt,
    expiresAt,
    bytes: 0,
    schemaVersion: IDEMPOTENCY_STORE_SCHEMA_VERSION,
  };
}

function recordToRow(record) {
  return {
    scopeHash: record.scopeHash,
    deviceId: record.deviceId,
    agentId: record.agentId,
    route: record.route,
    idemKey: record.idemKey,
    requestHash: record.requestHash,
    resultKind: record.resultKind,
    resultRef: JSON.stringify(record.resultRef),
    warnings: JSON.stringify(record.warnings),
    degraded: record.degraded ? 1 : 0,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    bytes: record.bytes,
    schemaVersion: record.schemaVersion,
  };
}

function rowToRecord(row) {
  let resultRef;
  let warnings;
  try {
    resultRef = JSON.parse(row.result_ref);
    warnings = JSON.parse(row.warnings);
  } catch {
    return null;
  }
  if (!resultRef || typeof resultRef !== 'object' || !Array.isArray(warnings)) return null;
  resultRef = sanitizeIdempotencyValue(resultRef);
  if (!isReferenceOnly(resultRef)) return null;
  const sanitizedWarnings = warnings
    .map(sanitizeWarningValue)
    .filter((warning) => warning !== null);
  return {
    scopeHash: row.scope_hash,
    deviceId: row.device_id,
    agentId: row.agent_id,
    route: row.route,
    idemKey: row.idem_key,
    requestHash: row.request_hash,
    resultKind: row.result_kind,
    resultRef,
    warnings: sanitizedWarnings,
    degraded: row.degraded === 1,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    bytes: row.bytes,
    schemaVersion: row.schema_version,
  };
}

async function defaultLoadDatabase() {
  const module = await import('better-sqlite3');
  return module.default ?? module;
}

/**
 * @param {{
 *   home?: string,
 *   env?: NodeJS.ProcessEnv,
 *   now?: () => number,
 *   ttlMs?: number,
 *   l1MaxBytes?: number,
 *   l1MaxEntryBytes?: number,
 *   l2MaxBytes?: number,
 *   l2MaxRows?: number,
 *   l2MaxEntryBytes?: number,
 *   l2PageLimit?: number,
 *   loadDatabase?: () => Promise<any>,
 * }} options
 */
export function createIdempotencyStore({
  home,
  env = process.env,
  now = () => Date.now(),
  ttlMs = IDEMPOTENCY_TTL_MS,
  l1MaxBytes = IDEMPOTENCY_L1_MAX_BYTES,
  l1MaxEntryBytes = IDEMPOTENCY_L1_MAX_ENTRY_BYTES,
  l2MaxBytes = IDEMPOTENCY_L2_MAX_BYTES,
  l2MaxRows = IDEMPOTENCY_L2_MAX_ROWS,
  l2MaxEntryBytes = IDEMPOTENCY_L2_MAX_ENTRY_BYTES,
  l2PageLimit,
  loadDatabase = defaultLoadDatabase,
} = {}) {
  const requestedMode = requestedModeFromEnv(env);
  const runtimeDir = typeof home === 'string' && home.length > 0 ? join(home, 'memory-runtime') : null;
  const databasePath = runtimeDir ? join(runtimeDir, IDEMPOTENCY_DB_FILE) : null;
  const lru = new LRUCache({
    maxSize: Math.max(1, safeInteger(l1MaxBytes, IDEMPOTENCY_L1_MAX_BYTES)),
    maxEntrySize: Math.max(1, safeInteger(l1MaxEntryBytes, IDEMPOTENCY_L1_MAX_ENTRY_BYTES)),
    ttl: Math.max(1, safeInteger(ttlMs, IDEMPOTENCY_TTL_MS)),
    updateAgeOnGet: false,
    updateAgeOnHas: false,
    sizeCalculation: (record) => Buffer.byteLength(record.scopeHash, 'utf-8') + recordBytes(record),
  });

  let database = null;
  let statements = null;
  let openPromise = null;
  let closed = false;
  let degradedReason = requestedMode === 'lru' ? 'disabled_by_env' : null;
  let backoffUntil = 0;
  let lastAccessAt = now();
  let lastMaintenanceAt = null;
  let lastVacuumAt = null;
  let legacyMigration = null;
  let legacyAbsent = false;
  let databaseAbsent = false;
  let databaseExists = false;
  let lookupUnavailableReason = null;
  const stats = {
    l1Hits: 0,
    l1Writes: 0,
    l2Hits: 0,
    l2Misses: 0,
    misses: 0,
    lookupUnavailable: 0,
    expired: 0,
    writes: 0,
    writeErrors: 0,
    evicted: 0,
    conflicts: 0,
    lastError: null,
  };

  function markDbFailure(error) {
    const code = errorCode(error);
    stats.lastError = code;
    if (isCorruptionError(error)) {
      degradedReason = 'corrupt_runtime';
      databaseExists = true;
      databaseAbsent = false;
      lookupUnavailableReason = null;
      try { database?.close(); } catch { /* ignore */ }
      database = null;
      statements = null;
      openPromise = null;
      databaseAbsent = false;
    }
  }

  async function chmodStoreFiles() {
    if (!databasePath || process.platform === 'win32') return;
    if (runtimeDir) await chmod(runtimeDir, 0o700).catch(() => undefined);
    await chmod(databasePath, 0o600).catch(() => undefined);
    await chmod(`${databasePath}-wal`, 0o600).catch(() => undefined);
    await chmod(`${databasePath}-shm`, 0o600).catch(() => undefined);
  }

  function configureMaxPages() {
    const pageSize = Math.max(512, safeInteger(database.pragma('page_size', { simple: true }), 4096));
    const pageCount = Math.max(1, safeInteger(database.pragma('page_count', { simple: true }), 1));
    const target = l2PageLimit !== undefined
      ? Math.max(pageCount, safeInteger(l2PageLimit, pageCount))
      : Math.max(pageCount + 64, Math.floor(l2MaxBytes / pageSize));
    database.pragma(`max_page_count = ${target}`);
  }

  function prepareStatements() {
    return {
      get: database.prepare('SELECT * FROM capability_idempotency WHERE scope_hash = ?'),
      insert: database.prepare(`
        INSERT OR IGNORE INTO capability_idempotency (
          scope_hash, device_id, agent_id, route, idem_key, request_hash,
          result_kind, result_ref, warnings, degraded, created_at, expires_at,
          bytes, schema_version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      delete: database.prepare('DELETE FROM capability_idempotency WHERE scope_hash = ?'),
      deleteExpired: database.prepare(`
        DELETE FROM capability_idempotency
        WHERE scope_hash IN (
          SELECT scope_hash FROM capability_idempotency
          WHERE expires_at <= ?
          ORDER BY created_at ASC
          LIMIT ?
        )
      `),
      deleteOldest: database.prepare(`
        DELETE FROM capability_idempotency
        WHERE scope_hash IN (
          SELECT scope_hash FROM capability_idempotency
          ORDER BY created_at ASC
          LIMIT ?
        )
      `),
      stats: database.prepare(`
        SELECT COUNT(*) AS rows, COALESCE(SUM(bytes), 0) AS bytes, MIN(created_at) AS oldest
        FROM capability_idempotency
      `),
    };
  }

  async function openDatabase(Database) {
    const instance = new Database(databasePath);
    try {
      instance.pragma(`busy_timeout = ${IDEMPOTENCY_SQLITE_BUSY_TIMEOUT_MS}`);
      instance.pragma('journal_mode = WAL');
      instance.pragma(`cache_size = -${IDEMPOTENCY_SQLITE_CACHE_SIZE_KIB}`);
      instance.pragma(`journal_size_limit = ${IDEMPOTENCY_SQLITE_JOURNAL_SIZE_LIMIT_BYTES}`);
      instance.pragma('synchronous = NORMAL');
      const check = instance.pragma('quick_check', { simple: true });
      if (String(check).toLowerCase() !== 'ok') {
        const error = new Error('idempotency database quick_check failed');
        error.code = 'SQLITE_CORRUPT';
        throw error;
      }
      instance.exec(SCHEMA_SQL);
      database = instance;
      configureMaxPages();
      statements = prepareStatements();
      // 只读 DB 可能被 SQLite 以 read-only 打开；用可回滚的探针写入确认写权限。
      let probeTransaction = false;
      let rollbackFailure = null;
      try {
        instance.exec('BEGIN IMMEDIATE');
        probeTransaction = true;
        instance.prepare(`
          INSERT OR REPLACE INTO capability_idempotency (
            scope_hash, device_id, agent_id, route, idem_key, request_hash,
            result_kind, result_ref, warnings, degraded, created_at, expires_at,
            bytes, schema_version
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          '0'.repeat(64), '__idempotency_probe__', '', '__idempotency_probe__',
          '__idempotency_probe__', '0', 'receipt', '{}', '[]', 0,
          0, 1, 1, IDEMPOTENCY_STORE_SCHEMA_VERSION,
        );
      } catch (error) {
        // DB 已满时仍保留连接，交给 set 的淘汰/退避处理。
        if (errorCode(error) !== 'SQLITE_FULL') throw error;
      } finally {
        if (probeTransaction) {
          try {
            instance.exec('ROLLBACK');
          } catch (error) {
            rollbackFailure = error;
          }
        }
      }
      // 回滚失败说明连接不可继续安全复用；让外层关闭并按 open_failed 降级。
      if (rollbackFailure) throw rollbackFailure;
      await chmodStoreFiles();
    } catch (error) {
      try { instance.close(); } catch { /* ignore */ }
      database = null;
      statements = null;
      throw error;
    }
  }

  async function isolateCorruptFiles(at) {
    if (!databasePath) return;
    const suffix = `.corrupt-${at}`;
    for (const path of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
      const target = `${path}${suffix}`;
      try {
        await rename(path, target);
        await utimes(target, new Date(), new Date()).catch(() => undefined);
      } catch {
        // 不存在/权限不足：隔离失败不阻断 capability。
      }
    }
  }

  async function migrateLegacyOnce() {
    if (!runtimeDir || legacyMigration || legacyAbsent) return legacyMigration;
    const legacy = join(runtimeDir, IDEMPOTENCY_LEGACY_FILE);
    try {
      await stat(legacy);
    } catch {
      // 不存在时下次不再 stat；不因准备阶段在全新 home 创建目录。
      legacyAbsent = true;
      return undefined;
    }
    legacyMigration = (async () => {
      // 旧 tokenId 作用域不可迁移：改名丢弃，24h 后由维护删除。
      const legacyTarget = `${legacy}.legacy-${now()}`;
      try {
        await rename(legacy, legacyTarget);
      } catch {
        // 瞬时 rename 失败：下个 open 重试，不能永久遗留旧 JSON。
        legacyMigration = null;
        return;
      }
      // rename 保留旧 mtime；显式刷新，保证从改名时刻起保留 24h。
      await utimes(legacyTarget, new Date(), new Date()).catch(() => undefined);
    })();
    return legacyMigration;
  }

  async function detectDatabasePresence() {
    if (!databasePath) {
      databaseExists = false;
      databaseAbsent = true;
      lookupUnavailableReason = null;
      return false;
    }
    try {
      await stat(databasePath);
      databaseExists = true;
      databaseAbsent = false;
      lookupUnavailableReason = null;
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') {
        databaseExists = false;
        databaseAbsent = true;
        lookupUnavailableReason = null;
        return false;
      }
      // 无法判断/无权限：按“可能已有 DB”处理，lookup 必须 fail-closed。
      databaseExists = true;
      databaseAbsent = false;
      lookupUnavailableReason = 'stat_failed';
      degradedReason = 'open_failed';
      stats.lastError = errorCode(error);
      return true;
    }
  }

  async function open() {
    if (closed) return status();
    if (openPromise) return openPromise;
    openPromise = (async () => {
      await migrateLegacyOnce();
      if (requestedMode === 'lru') {
        degradedReason = 'disabled_by_env';
        return;
      }
      if (!runtimeDir || !databasePath) {
        degradedReason = 'no_home';
        return;
      }
      await detectDatabasePresence();
      if (lookupUnavailableReason) return;
      let Database;
      try {
        Database = await loadDatabase();
        // 先做纯内存探针：ABI 不匹配时不创建目录/DB。
        const probe = new Database(':memory:');
        probe.close();
      } catch (error) {
        degradedReason = 'native_module_unavailable';
        stats.lastError = errorCode(error);
        return;
      }
      if (closed) return;
      try {
        await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
        await chmod(runtimeDir, 0o700).catch(() => undefined);
      } catch {
        degradedReason = 'open_failed';
        return;
      }
      if (closed) return;
      try {
        await openDatabase(Database);
        if (closed) {
          await close();
          return;
        }
      } catch (error) {
        if (isNativeUnavailableError(error)) {
          degradedReason = 'native_module_unavailable';
          stats.lastError = errorCode(error);
          return;
        }
        if (isCorruptionError(error)) {
          await isolateCorruptFiles(now());
          try {
            await openDatabase(Database);
            databaseExists = true;
            databaseAbsent = false;
            lookupUnavailableReason = null;
            degradedReason = null;
            return;
          } catch (retryError) {
            degradedReason = 'corrupt';
            stats.lastError = errorCode(retryError);
            return;
          }
        }
        degradedReason = 'open_failed';
        stats.lastError = errorCode(error);
        return;
      }
      databaseExists = true;
      databaseAbsent = false;
      lookupUnavailableReason = null;
      degradedReason = null;
    })();
    return openPromise;
  }

  /** 只打开已存在的库；不因读/维护在全新 home 创建 DB（env-token 轻量路径零副作用）。 */
  async function openExisting() {
    if (closed) return status();
    await migrateLegacyOnce();
    if (database) return status();
    if (databaseAbsent) return status();
    if (requestedMode === 'lru') {
      degradedReason = 'disabled_by_env';
      return status();
    }
    if (!databasePath) {
      degradedReason = 'no_home';
      return status();
    }
    const present = await detectDatabasePresence();
    if (!present) {
      if (!degradedReason) degradedReason = 'not_initialized';
      return status();
    }
    if (lookupUnavailableReason) return status();
    return open();
  }

  function l1Set(record) {
    const remaining = record.expiresAt - now();
    if (remaining <= 0) return false;
    lru.set(record.scopeHash, record, { ttl: remaining });
    stats.l1Writes += 1;
    return lru.has(record.scopeHash);
  }

  function l1Bytes() {
    let total = 0;
    for (const [key, record] of lru.entries()) {
      total += Buffer.byteLength(key, 'utf-8') + recordBytes(record);
    }
    return total;
  }

  function purgeExpiredL1(at) {
    let removed = 0;
    for (const [key, record] of lru.entries()) {
      if (!record || record.expiresAt <= at || record.schemaVersion !== IDEMPOTENCY_STORE_SCHEMA_VERSION) {
        lru.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  async function lookup(scopeHash) {
    if (closed) return { state: 'unavailable_unknown', reason: 'closed', retryable: true };
    if (typeof scopeHash !== 'string') {
      return { state: 'unavailable_unknown', reason: 'invalid_key', retryable: true };
    }
    const at = now();
    lastAccessAt = at;
    const cached = lru.get(scopeHash);
    if (cached) {
      if (cached.expiresAt > at && cached.schemaVersion === IDEMPOTENCY_STORE_SCHEMA_VERSION) {
        stats.l1Hits += 1;
        return { state: 'hit', record: cached };
      }
      lru.delete(scopeHash);
      stats.expired += 1;
    }
    await openExisting();
    if (!database || !statements) {
      if (databaseExists) {
        // 已有 DB 但 native/open/read 不可用：不能当作 miss，否则会绕过 409 重新执行。
        stats.lookupUnavailable += 1;
        return {
          state: 'unavailable_unknown',
          reason: lookupUnavailableReason ?? degradedReason ?? 'store_unavailable',
          retryable: true,
        };
      }
      // 全新 home/无 DB 的 ENOENT 或显式 L1-only：确定 miss，可执行。
      stats.misses += 1;
      return { state: 'definite_miss' };
    }
    try {
      const row = statements.get.get(scopeHash);
      if (!row) {
        stats.l2Misses += 1;
        stats.misses += 1;
        return { state: 'definite_miss' };
      }
      if (row.expires_at <= at || row.schema_version !== IDEMPOTENCY_STORE_SCHEMA_VERSION) {
        statements.delete.run(scopeHash);
        stats.expired += 1;
        stats.l2Misses += 1;
        stats.misses += 1;
        return { state: 'definite_miss' };
      }
      const record = rowToRecord(row);
      if (!record) {
        // 行存在但引用不可读：fail-closed，不删除、不 execute，等 TTL/维护处理。
        stats.lookupUnavailable += 1;
        return { state: 'unavailable_unknown', reason: 'row_unreadable', retryable: true };
      }
      stats.l2Hits += 1;
      l1Set(record);
      return { state: 'hit', record };
    } catch (error) {
      markDbFailure(error);
      stats.lookupUnavailable += 1;
      return { state: 'unavailable_unknown', reason: errorCode(error), retryable: true };
    }
  }

  async function get(scopeHash) {
    const result = await lookup(scopeHash);
    return result.state === 'hit' ? result.record : null;
  }

  function enforceBudget(reserveBytes, reserveRows = 1) {
    let evicted = 0;
    for (let guard = 0; guard < 256; guard += 1) {
      const snapshot = statements.stats.get();
      const rows = safeInteger(snapshot?.rows, 0);
      const bytes = safeInteger(snapshot?.bytes, 0);
      const rowOverflow = Math.max(0, rows + reserveRows - l2MaxRows);
      const byteOverflow = bytes + reserveBytes - l2MaxBytes;
      if (rowOverflow === 0 && byteOverflow <= 0) return evicted;
      if (rows === 0) return evicted;
      // 行数溢出按精确差额淘汰；仅字节溢出时按 128 行批删，避免逐行查询。
      const limit = rowOverflow > 0
        ? Math.min(rows, Math.max(rowOverflow, byteOverflow > 0 ? 1 : 0))
        : Math.min(rows, 128);
      const result = statements.deleteOldest.run(limit);
      const changes = safeInteger(result?.changes, 0);
      evicted += changes;
      stats.evicted += changes;
      if (changes === 0) return evicted;
    }
    return evicted;
  }

  async function set(record) {
    if (closed) return { stored: false, reason: 'closed' };
    const normalized = normalizeRecord(record);
    if (!normalized) return { stored: false, reason: 'invalid' };
    const at = now();
    if (normalized.expiresAt <= at) return { stored: false, reason: 'expired' };
    normalized.bytes = recordBytes(normalized);
    if (normalized.bytes > l2MaxEntryBytes) return { stored: false, reason: 'entry_too_large' };
    const l1Stored = l1Set(normalized);
    await open();
    if (!database || !statements) {
      return { stored: false, l1: l1Stored, reason: degradedReason ?? 'unavailable' };
    }
    if (at < backoffUntil) {
      return { stored: false, l1: l1Stored, reason: 'backoff', backoffUntil };
    }
    const runInsert = () => {
      const row = recordToRow(normalized);
      return statements.insert.run(
        row.scopeHash,
        row.deviceId,
        row.agentId,
        row.route,
        row.idemKey,
        row.requestHash,
        row.resultKind,
        row.resultRef,
        row.warnings,
        row.degraded,
        row.createdAt,
        row.expiresAt,
        row.bytes,
        row.schemaVersion,
      );
    };
    try {
      enforceBudget(normalized.bytes);
      const result = runInsert();
      if (safeInteger(result?.changes, 0) === 0) {
        stats.conflicts += 1;
        // 同一 scope_hash 的并发/跨进程写入：L1 必须回读 DB 真相，不能保留本次 shadow。
        lru.delete(normalized.scopeHash);
        const existingRow = statements.get.get(normalized.scopeHash);
        const existing = existingRow ? rowToRecord(existingRow) : null;
        if (existing && existing.expiresAt > at) l1Set(existing);
        else lru.delete(normalized.scopeHash);
        return { stored: false, l1: l1Stored, reason: 'conflict' };
      }
      stats.writes += 1;
      lastAccessAt = at;
      await chmodStoreFiles();
      return { stored: true, l1: l1Stored, bytes: normalized.bytes };
    } catch (error) {
      stats.writeErrors += 1;
      if (isFullError(error)) {
        // 先按 created_at 淘汰最旧记录再重试一次；真实磁盘满才进入 5min 退避。
        try {
          let evicted = enforceBudget(normalized.bytes);
          if (evicted === 0) {
            const snapshot = statements.stats.get();
            const rows = safeInteger(snapshot?.rows, 0);
            if (rows > 0) {
              const removed = statements.deleteOldest.run(Math.min(rows, 128));
              evicted = safeInteger(removed?.changes, 0);
              stats.evicted += evicted;
            }
          }
          if (evicted > 0) {
            const retry = runInsert();
            if (safeInteger(retry?.changes, 0) > 0) {
              stats.writes += 1;
              lastAccessAt = at;
              await chmodStoreFiles();
              return { stored: true, l1: l1Stored, bytes: normalized.bytes };
            }
          }
        } catch {
          // fall through to backoff
        }
        backoffUntil = at + IDEMPOTENCY_FULL_BACKOFF_MS;
        stats.lastError = errorCode(error);
        return { stored: false, l1: l1Stored, reason: 'full', backoffUntil };
      }
      markDbFailure(error);
      return { stored: false, l1: l1Stored, reason: 'write_failed' };
    }
  }

  async function remove(scopeHash) {
    if (typeof scopeHash !== 'string') return false;
    lru.delete(scopeHash);
    await openExisting();
    if (!database || !statements) return false;
    try {
      const result = statements.delete.run(scopeHash);
      return safeInteger(result?.changes, 0) > 0;
    } catch (error) {
      markDbFailure(error);
      return false;
    }
  }

  async function cleanupAuxiliaryFiles(at) {
    if (!runtimeDir) return;
    let names;
    try {
      names = await readdir(runtimeDir);
    } catch {
      return;
    }
    const legacyPrefix = `${IDEMPOTENCY_LEGACY_FILE}.legacy-`;
    const corruptPrefix = `${IDEMPOTENCY_DB_FILE}.corrupt-`;
    for (const name of names) {
      if (!name.startsWith(legacyPrefix) && !name.startsWith(corruptPrefix)) continue;
      const path = join(runtimeDir, name);
      try {
        const info = await stat(path);
        if (at - info.mtimeMs >= IDEMPOTENCY_LEGACY_RETENTION_MS) await rm(path, { force: true });
      } catch {
        // 维护失败不阻断 capability。
      }
    }
  }

  function dbSnapshot() {
    if (!database || !statements) return { rows: 0, bytes: 0, oldest: null, freePagesRatio: 0 };
    try {
      const snapshot = statements.stats.get();
      const pageCount = safeInteger(database.pragma('page_count', { simple: true }), 0);
      const freePages = safeInteger(database.pragma('freelist_count', { simple: true }), 0);
      return {
        rows: safeInteger(snapshot?.rows, 0),
        bytes: safeInteger(snapshot?.bytes, 0),
        oldest: typeof snapshot?.oldest === 'number' ? snapshot.oldest : null,
        freePagesRatio: pageCount > 0 ? freePages / pageCount : 0,
      };
    } catch (error) {
      markDbFailure(error);
      return { rows: 0, bytes: 0, oldest: null, freePagesRatio: 0 };
    }
  }

  async function maintenance() {
    const at = now();
    await openExisting();
    const l1Removed = purgeExpiredL1(at);
    let removed = 0;
    let evicted = 0;
    let vacuumed = false;
    if (database && statements && at >= backoffUntil) {
      try {
        for (let guard = 0; guard < 256; guard += 1) {
          const result = statements.deleteExpired.run(at, IDEMPOTENCY_MAINTENANCE_BATCH);
          const changes = safeInteger(result?.changes, 0);
          removed += changes;
          if (changes < IDEMPOTENCY_MAINTENANCE_BATCH) break;
        }
        evicted = enforceBudget(0, 0);
        const snapshot = dbSnapshot();
        if (snapshot.freePagesRatio > IDEMPOTENCY_VACUUM_FREE_RATIO
          && at - lastAccessAt >= IDEMPOTENCY_VACUUM_IDLE_MS) {
          database.exec('VACUUM');
          database.pragma('wal_checkpoint(TRUNCATE)');
          statements = prepareStatements();
          lastVacuumAt = at;
          vacuumed = true;
        }
      } catch (error) {
        if (isFullError(error)) {
          backoffUntil = at + IDEMPOTENCY_FULL_BACKOFF_MS;
          stats.lastError = errorCode(error);
        } else {
          markDbFailure(error);
        }
      }
    } else if (!database) {
      removed = l1Removed;
    }
    await cleanupAuxiliaryFiles(at);
    lastMaintenanceAt = at;
    const snapshot = dbSnapshot();
    const count = database ? snapshot.rows : lru.size;
    const bytes = database ? snapshot.bytes : l1Bytes();
    return {
      removed,
      evicted,
      count,
      bytes,
      oldestAgeMs: snapshot.oldest === null ? null : Math.max(0, at - snapshot.oldest),
      at,
      vacuumed,
    };
  }

  function status() {
    const snapshot = dbSnapshot();
    const activeBackoff = backoffUntil > now() ? backoffUntil : null;
    return {
      mode: database ? 'sqlite' : 'lru',
      requestedMode,
      ttlMs,
      lru: {
        entries: lru.size,
        sizeBytes: lru.calculatedSize,
        maxSizeBytes: l1MaxBytes,
        maxEntryBytes: l1MaxEntryBytes,
        ttlMs,
        hits: stats.l1Hits,
        writes: stats.l1Writes,
      },
      sqlite: {
        enabled: Boolean(database),
        ready: Boolean(database),
        reason: database ? null : degradedReason,
        rows: snapshot.rows,
        bytes: snapshot.bytes,
        maxBytes: l2MaxBytes,
        maxRows: l2MaxRows,
        maxEntryBytes: l2MaxEntryBytes,
        hits: stats.l2Hits,
        misses: stats.l2Misses,
        unavailable: stats.lookupUnavailable,
        writes: stats.writes,
        writeErrors: stats.writeErrors,
        expiredRemoved: stats.expired,
        evicted: stats.evicted,
        conflicts: stats.conflicts,
        lastError: stats.lastError,
        lastMaintenanceAt,
        lastVacuumAt,
        freePagesRatio: Number(snapshot.freePagesRatio.toFixed(4)),
        dbBytes: databasePath ? fileSize(databasePath) : 0,
        walBytes: databasePath ? fileSize(`${databasePath}-wal`) : 0,
        shmBytes: databasePath ? fileSize(`${databasePath}-shm`) : 0,
        backoffUntil: activeBackoff,
        journalMode: database ? safeStringPragma(database, 'journal_mode') : null,
        busyTimeoutMs: IDEMPOTENCY_SQLITE_BUSY_TIMEOUT_MS,
        cacheSizeKib: IDEMPOTENCY_SQLITE_CACHE_SIZE_KIB,
        journalSizeLimitBytes: IDEMPOTENCY_SQLITE_JOURNAL_SIZE_LIMIT_BYTES,
      },
    };
  }

  function safeStringPragma(instance, name) {
    try {
      return String(instance.pragma(name, { simple: true }));
    } catch {
      return null;
    }
  }

  async function close() {
    closed = true;
    lru.clear();
    if (database) {
      try { database.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ }
      try { database.close(); } catch { /* ignore */ }
    }
    database = null;
    statements = null;
  }

  /** 热禁用后重新启用：重置 close 门闩并打开已存在的库（不会新建空 DB）。 */
  async function reopen() {
    if (!closed) return openExisting();
    closed = false;
    openPromise = null;
    databaseAbsent = false;
    backoffUntil = 0;
    degradedReason = requestedMode === 'lru' ? 'disabled_by_env' : null;
    return openExisting();
  }

  return {
    open,
    openExisting,
    reopen,
    lookup,
    get,
    set,
    delete: remove,
    maintenance,
    status,
    close,
    mode: () => (database ? 'sqlite' : 'lru'),
  };
}
