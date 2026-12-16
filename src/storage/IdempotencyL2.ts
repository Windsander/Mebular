// L2 本机 SQLite 幂等元数据缓存（AB Phase 2 §2.5）
//
// 只保存 scope_hash/namespace_hash/request_hash/result_kind/result_ref/node_id/
// revision/warnings/timestamps；绝不存记忆正文/object/state/summary/detail/请求体。
// 可丢、非权威、不同步；丢失后由 graph marker / internal_object_op / event log 恢复。

import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { acquireSafeLock, getProcessStartTime, SafeLockError } from './safe-lock.js';
import { canonicalJson } from './canonical.js';
import { ErrorCodes, StorageError } from '../errors.js';

interface SqliteStatementLike {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}
interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}
type SqliteModuleLike = {
  DatabaseSync?: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabaseLike;
};

function defaultSqliteModule(): SqliteModuleLike | null {
  const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof getBuiltin !== 'function') return null;
  try {
    return (getBuiltin('node:sqlite') as SqliteModuleLike | undefined) ?? null;
  } catch {
    return null;
  }
}

export const L2_MAX_ROWS = 5000;
export const L2_MAX_BYTES = 32 * 1024 * 1024;
export const L2_MAX_FILE_BYTES = 32 * 1024 * 1024;
export const L2_TTL_MS = 24 * 60 * 60 * 1000;
export const L2_SCHEMA_VERSION = 1;

export interface L2Receipt {
  scope_hash: string;
  namespace_hash: string | null;
  request_hash: string;
  result_kind: string;
  result_ref: string | null;
  node_id: string | null;
  revision: number | null;
  warnings: string[];
  created_at: number;
  updated_at: number;
  expires_at: number;
  bytes: number;
  /** 最小可重放 metadata（archive/retire 等无 marker 响应快照）；只含 IDs/布尔/数字，绝不含正文。 */
  replay_meta: string | null;
}

export interface L2UpsertInput {
  scopeHash: string;
  namespaceHash?: string | null;
  requestHash: string;
  resultKind: string;
  resultRef?: string | null;
  nodeId?: string | null;
  revision?: number | null;
  warnings?: unknown[];
  createdAt?: number;
  updatedAt?: number;
  expiresAt?: number;
  replayMeta?: string | null;
}

export interface L2OpenOptions {
  home?: string;
  filePath?: string;
  now?: () => number;
  provider?: () => SqliteModuleLike | null;
  /** 关闭旧 JSON 迁移（默认开启）。 */
  migrateLegacyJson?: boolean;
  maxRows?: number;
  /** 行内容字节预算（receipt bytes 列总和）。 */
  maxBytes?: number;
  /** 逻辑文件页审计硬上限（page_count*page_size；默认 32MiB）。 */
  maxFileBytes?: number;
  /** 测试注入：隔离 rename（默认 node:fs/promises.rename）。 */
  renameFile?: typeof rename;
}

const SAFE_WARNING_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SAFE_RESULT_KIND = /^[A-Za-z0-9_.:-]{1,64}$/;
const SAFE_ID = /^[A-Za-z0-9_.:-]{1,256}$/;
const HEX64 = /^[0-9a-f]{64}$/;

function sanitizeWarnings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    const code = typeof entry === 'string'
      ? entry
      : (entry && typeof entry === 'object' && typeof (entry as { code?: unknown }).code === 'string'
        ? (entry as { code: string }).code
        : null);
    if (!code || !SAFE_WARNING_CODE.test(code)) continue;
    if (!out.includes(code)) out.push(code);
    if (out.length >= 16) break;
  }
  const json = JSON.stringify(out);
  if (Buffer.byteLength(json, 'utf8') > 1024) return [];
  return out;
}

function sanitizeId(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return null;
  return SAFE_ID.test(value) ? value : null;
}

function normalizeReceiptRow(row: Record<string, unknown>): L2Receipt {
  let warnings: string[] = [];
  try {
    warnings = sanitizeWarnings(JSON.parse(String(row.warnings ?? '[]')));
  } catch {
    warnings = [];
  }
  return {
    scope_hash: String(row.scope_hash ?? ''),
    namespace_hash: typeof row.namespace_hash === 'string' ? row.namespace_hash : null,
    request_hash: String(row.request_hash ?? ''),
    result_kind: String(row.result_kind ?? ''),
    result_ref: typeof row.result_ref === 'string' ? row.result_ref : null,
    node_id: typeof row.node_id === 'string' ? row.node_id : null,
    revision: typeof row.revision === 'number' ? row.revision : (row.revision === null ? null : null),
    warnings,
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0),
    expires_at: Number(row.expires_at ?? 0),
    bytes: Number(row.bytes ?? 0),
    replay_meta: typeof row.replay_meta === 'string' && row.replay_meta.length > 0
      ? row.replay_meta : null,
  };
}

function sanitizeUpsert(row: L2UpsertInput, now: number): L2Receipt | null {
  if (typeof row.scopeHash !== 'string' || !HEX64.test(row.scopeHash)) return null;
  if (typeof row.requestHash !== 'string' || row.requestHash.length === 0 || row.requestHash.length > 128) return null;
  if (typeof row.resultKind !== 'string' || !SAFE_RESULT_KIND.test(row.resultKind)) return null;
  const namespaceHash = typeof row.namespaceHash === 'string' && HEX64.test(row.namespaceHash)
    ? row.namespaceHash : null;
  const createdAt = typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? row.createdAt : now;
  const updatedAt = typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : now;
  const expiresAt = typeof row.expiresAt === 'number' && Number.isFinite(row.expiresAt)
    ? row.expiresAt : createdAt + L2_TTL_MS;
  let replayMeta: string | null = null;
  if (typeof row.replayMeta === 'string' && row.replayMeta.length > 0 && row.replayMeta.length <= 65536) {
    try {
      const parsed = JSON.parse(row.replayMeta);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        replayMeta = JSON.stringify(parsed);
      }
    } catch {
      replayMeta = null;
    }
  }
  const base: Omit<L2Receipt, 'bytes'> = {
    scope_hash: row.scopeHash,
    namespace_hash: namespaceHash,
    request_hash: row.requestHash,
    result_kind: row.resultKind,
    result_ref: sanitizeId(row.resultRef),
    node_id: sanitizeId(row.nodeId),
    revision: typeof row.revision === 'number' && Number.isFinite(row.revision) ? Math.floor(row.revision) : null,
    warnings: sanitizeWarnings(row.warnings),
    created_at: Math.floor(createdAt),
    updated_at: Math.floor(updatedAt),
    expires_at: Math.floor(expiresAt),
    replay_meta: replayMeta,
  };
  const bytes = Buffer.byteLength(canonicalJson(base), 'utf8');
  return { ...base, bytes };
}

const L2_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS idempotency_receipts (
  scope_hash     TEXT PRIMARY KEY,
  namespace_hash TEXT,
  request_hash   TEXT NOT NULL,
  result_kind    TEXT NOT NULL,
  result_ref     TEXT,
  node_id        TEXT,
  revision       INTEGER,
  warnings       TEXT NOT NULL DEFAULT '[]',
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,
  bytes          INTEGER NOT NULL,
  replay_meta    TEXT
);
CREATE INDEX IF NOT EXISTS idx_receipts_expires ON idempotency_receipts(expires_at);
CREATE INDEX IF NOT EXISTS idx_receipts_updated ON idempotency_receipts(updated_at);
CREATE INDEX IF NOT EXISTS idx_receipts_namespace ON idempotency_receipts(namespace_hash);
`;

export interface LegacyLedgerMigrationEntry {
  scopeHash: string;
  entry: Record<string, unknown>;
}

export class IdempotencyL2Store {
  readonly filePath: string;
  readonly home: string;
  private readonly nowFn: () => number;
  private readonly provider: () => SqliteModuleLike | null;
  private readonly maxRows: number;
  private readonly maxBytes: number;
  private readonly maxFileBytes: number;
  private readonly renameFile: typeof rename;
  private db: SqliteDatabaseLike | null = null;
  private readDb: SqliteDatabaseLike | null = null;
  private closed = false;
  private warnings = new Set<string>();
  private legacyMigrated: LegacyLedgerMigrationEntry[] = [];

  private constructor(filePath: string, home: string, options: L2OpenOptions) {
    this.filePath = filePath;
    this.home = home;
    this.nowFn = options.now ?? Date.now;
    this.provider = options.provider ?? defaultSqliteModule;
    this.maxRows = options.maxRows ?? L2_MAX_ROWS;
    this.maxBytes = options.maxBytes ?? L2_MAX_BYTES;
    this.maxFileBytes = Math.max(1, Math.floor(options.maxFileBytes ?? L2_MAX_FILE_BYTES));
    this.renameFile = options.renameFile ?? rename;
  }

  static async open(options: L2OpenOptions = {}): Promise<IdempotencyL2Store> {
    const home = options.home ?? '';
    const filePath = options.filePath ?? join(home, 'memory-runtime', 'capability-idempotency.sqlite');
    const store = new IdempotencyL2Store(filePath, home, options);
    await store.openInternal(options);
    return store;
  }

  private guardPath(): string {
    return join(dirname(this.filePath), 'reconcile', 'l2-migrate.guard');
  }

  private async openInternal(options: L2OpenOptions): Promise<void> {
    const module = this.provider();
    const DatabaseSync = module?.DatabaseSync;
    if (typeof DatabaseSync !== 'function') {
      throw new StorageError(
        'SQLite L2 不可用：当前运行时缺少 node:sqlite',
        'native_module_unavailable',
      );
    }
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700).catch(() => undefined);
    const guard = await acquireSafeLock(this.guardPath(), {
      ownerToken: `l2_guard_${randomUUID()}`,
      kind: 'l2-migrate-guard',
      now: this.nowFn(),
      pid: process.pid,
      processStartTime: getProcessStartTime(),
    }, { timeoutMs: 5_000, pollMs: 10 });
    try {
      await guard.assertHeld();
      // 损坏检测/隔离（同一 guard 下；不误隔离 live writer）
      let existingStat = await stat(this.filePath).catch(() => null);
      if (existingStat && existingStat.size > 0) {
        let healthy = false;
        let db: SqliteDatabaseLike | null = null;
        try {
          db = new DatabaseSync(this.filePath);
          db.exec('PRAGMA busy_timeout=5000;');
          db.exec('PRAGMA journal_mode=WAL;');
          db.exec('PRAGMA synchronous=NORMAL;');
          const check = db.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>;
          const values = check.map((row) => Object.values(row)[0]);
          healthy = values.length === 1 && String(values[0]) === 'ok';
          if (healthy) {
            // schema 存在性校验：user_version + 表
            const tables = new Set(
              (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name?: unknown }>)
                .map((row) => String(row.name ?? '')),
            );
            if (!tables.has('idempotency_receipts') || !tables.has('schema_meta')) {
              healthy = false;
            }
          }
          if (db) {
            try { db.close(); } catch { /* ignore */ }
            db = null;
          }
        } catch {
          healthy = false;
          if (db) {
            try { db.close(); } catch { /* ignore */ }
          }
        }
        if (!healthy) {
          const ts = this.nowFn();
          const quarantine = `${this.filePath}.corrupt-${ts}`;
          try {
            await this.renameFile(this.filePath, quarantine);
            await this.renameFile(`${this.filePath}-wal`, `${quarantine}-wal`).catch(() => undefined);
            await this.renameFile(`${this.filePath}-shm`, `${quarantine}-shm`).catch(() => undefined);
            this.warnings.add('idempotency_l2_reset');
          } catch (renameError) {
            // P2：corrupt 隔离失败不得删除 live WAL/SHM 后 reopen 原 corrupt 文件；
            // fail-closed 抛错，ensureIdempotencyStore 捕获后降级 L1-only。
            throw new StorageError(
              `L2 损坏隔离失败，保留原库并 fail-closed：${String((renameError as Error)?.message ?? renameError)}`,
              'idempotency_l2_reset_failed',
              renameError as Error,
            );
          }
          existingStat = null;
        }
      }
      let db = new DatabaseSync(this.filePath);
      this.db = db;
      const configurePragmas = (conn: SqliteDatabaseLike): void => {
        conn.exec('PRAGMA busy_timeout=5000;');
        conn.exec('PRAGMA journal_mode=WAL;');
        conn.exec('PRAGMA synchronous=NORMAL;');
      };
      const readPageCount = (conn: SqliteDatabaseLike): number => {
        const row = conn.prepare('PRAGMA page_count').get() as Record<string, unknown> | undefined;
        return Math.max(0, Number(row ? Object.values(row)[0] ?? 0 : 0) || 0);
      };
      try {
        configurePragmas(db);
        const pageSizeRow = db.prepare('PRAGMA page_size').get() as Record<string, unknown> | undefined;
        const pageSize = Math.max(1, Number(pageSizeRow ? Object.values(pageSizeRow)[0] ?? 4096 : 4096) || 4096);
        const maxPages = Math.max(1, Math.floor(this.maxFileBytes / pageSize));
        const currentPages = readPageCount(db);
        if (currentPages > maxPages) {
          // 既有库超硬上限：清空缓存行并收缩（L2 是缓存）；VACUUM 失败/实测仍超限则
          // 隔离重建空 L2，避免 max_page_count 被夹在超限 page_count 永久拒绝写入。
          try {
            db.exec('BEGIN IMMEDIATE');
            db.prepare('DELETE FROM idempotency_receipts').run();
            db.exec('COMMIT');
            db.exec('VACUUM');
          } catch {
            try { db.exec('ROLLBACK'); } catch { /* ignore */ }
          }
          if (readPageCount(db) > maxPages) {
            try { db.close(); } catch { /* ignore */ }
            this.db = null;
            const quarantine = `${this.filePath}.overlimit-${this.nowFn()}`;
            let quarantined = false;
            try {
              await this.renameFile(this.filePath, quarantine);
              await this.renameFile(`${this.filePath}-wal`, `${quarantine}-wal`).catch(() => undefined);
              await this.renameFile(`${this.filePath}-shm`, `${quarantine}-shm`).catch(() => undefined);
              quarantined = true;
            } catch (renameError) {
              // P2：隔离失败不得删除 live WAL/SHM 后继续 reopen 超限文件；保持 fail-closed
              // （调用方 ensureIdempotencyStore 捕获后降级 L1-only），原文件/WAL 完整保留。
              throw new StorageError(
                `L2 超限隔离失败，保留原库并 fail-closed：${String((renameError as Error)?.message ?? renameError)}`,
                'idempotency_l2_reset_failed',
                renameError as Error,
              );
            }
            void quarantined;
            this.warnings.add('idempotency_l2_reset');
            db = new DatabaseSync(this.filePath);
            this.db = db;
            configurePragmas(db);
          } else {
            this.warnings.add('idempotency_l2_reset');
          }
        }
        const capped = db.prepare(`PRAGMA max_page_count = ${maxPages}`).get() as Record<string, unknown> | undefined;
        const effectiveMaxPages = capped ? Math.max(1, Math.floor(Number(Object.values(capped)[0] ?? maxPages) || maxPages)) : maxPages;
        if (effectiveMaxPages > maxPages || this.currentLogicalBytes(db) > this.maxFileBytes) {
          this.warnings.add('idempotency_l2_full');
        }
        db.exec('BEGIN IMMEDIATE');
        try {
          // 事务内重读 user_version 双检（防止两进程并发迁移）
          const versionRow = db.prepare('PRAGMA user_version').get() as Record<string, unknown> | undefined;
          const version = versionRow ? Number(Object.values(versionRow)[0] ?? 0) : 0;
          if (version > L2_SCHEMA_VERSION) {
            throw new StorageError('L2 schema 版本过新', ErrorCodes.STORAGE_READ_FAILED);
          }
          if (version < L2_SCHEMA_VERSION) {
            db.exec(L2_SCHEMA_SQL);
            db.prepare('INSERT OR IGNORE INTO schema_meta(key, value) VALUES(?, ?)').run('schema_version', String(L2_SCHEMA_VERSION));
            db.exec(`PRAGMA user_version = ${L2_SCHEMA_VERSION};`);
          } else {
            db.exec(L2_SCHEMA_SQL);
          }
          // 旧库 schema 版本相同但缺 replay_meta 列：迁移与 schema/version 同一事务原子完成。
          const columns = new Set(
            (db.prepare('PRAGMA table_info(idempotency_receipts)').all() as Array<{ name?: unknown }>)
              .map((entry) => String(entry.name ?? '')),
          );
          if (!columns.has('replay_meta')) {
            db.exec('ALTER TABLE idempotency_receipts ADD COLUMN replay_meta TEXT');
          }
          db.exec('COMMIT');
        } catch (error) {
          try { db.exec('ROLLBACK'); } catch { /* ignore */ }
          throw error;
        }
      } catch (error) {
        try { db.close(); } catch { /* ignore */ }
        this.db = null;
        throw error;
      }
      await chmod(this.filePath, 0o600).catch(() => undefined);
      // 旧 JSON 账本一次性迁移（仅 AB-on 且 L2 成功打开时）
      if (options.migrateLegacyJson !== false) {
        await this.migrateLegacyJsonLedger().catch(() => {
          this.warnings.add('idempotency_legacy_unreadable');
        });
      }
    } catch (error) {
      if (error instanceof SafeLockError && error.code === 'SAFE_LOCK_UNSUPPORTED') {
        throw new StorageError('L2 migration guard 不可用（SAFE_LOCK_UNSUPPORTED）', 'SAFE_LOCK_UNSUPPORTED');
      }
      throw error;
    } finally {
      await guard.release().catch(() => false);
    }
  }

  private async migrateLegacyJsonLedger(): Promise<void> {
    if (!this.home) return;
    const ledgerPath = join(this.home, 'memory-runtime', 'capability-idempotency.json');
    let raw: string;
    try {
      raw = await readFile(ledgerPath, 'utf-8');
    } catch {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.warnings.add('idempotency_legacy_unreadable');
      return;
    }
    const ledger = parsed as { version?: unknown; entries?: unknown };
    if (ledger?.version !== 1 || !Array.isArray(ledger.entries)) {
      this.warnings.add('idempotency_legacy_unreadable');
      return;
    }
    const now = this.nowFn();
    const imported: LegacyLedgerMigrationEntry[] = [];
    for (const entry of ledger.entries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rawEntry = entry as Record<string, unknown>;
      if (typeof rawEntry.key !== 'string' || typeof rawEntry.requestHash !== 'string') continue;
      const at = typeof rawEntry.at === 'number' && Number.isFinite(rawEntry.at) ? rawEntry.at : 0;
      if (at <= now - L2_TTL_MS) continue;
      const parts = rawEntry.key.split('\u0000');
      if (parts.length !== 3) continue;
      const [tokenId, route, key] = parts;
      const scopeHash = createHash('sha256')
        .update(canonicalJson({ v: 1, scope: 'capability-idempotency', tokenId, route, key }), 'utf8')
        .digest('hex');
      const data = rawEntry.data && typeof rawEntry.data === 'object' && !Array.isArray(rawEntry.data)
        ? rawEntry.data as Record<string, unknown>
        : {};
      const results = Array.isArray(data.results) ? data.results as Array<Record<string, unknown>> : [];
      const firstId = results.find((r) => typeof r?.id === 'string')?.id
        ?? (typeof data.id === 'string' ? data.id : null);
      const resultKind = typeof data.resultKind === 'string' ? data.resultKind
        : results[0]?.status === 'duplicate' ? 'duplicate'
          : route === 'write' ? 'created'
            : route === 'delete' ? 'deleted'
              : route === 'retire' ? 'retired'
                : route === 'archive' ? 'archived'
                  : route === 'internal-object' ? 'internal_object'
                    : route === 'detail:write' ? 'detail'
                      : route === 'sync' ? 'sync' : 'op_record';
      const warnings = sanitizeWarnings(rawEntry.warnings);
      const receipt: L2UpsertInput = {
        scopeHash,
        namespaceHash: null,
        requestHash: rawEntry.requestHash,
        resultKind,
        resultRef: typeof firstId === 'string' ? firstId : null,
        nodeId: typeof firstId === 'string' ? firstId : null,
        revision: null,
        warnings,
        createdAt: at,
        updatedAt: at,
        expiresAt: at + L2_TTL_MS,
      };
      if (await this.upsert(receipt)) {
        imported.push({ scopeHash, entry: rawEntry });
      }
    }
    try {
      await rename(ledgerPath, `${ledgerPath}.migrated-v1`);
      await chmod(`${ledgerPath}.migrated-v1`, 0o600).catch(() => undefined);
    } catch {
      // 保留原文件并 warning（不阻塞）
      this.warnings.add('idempotency_legacy_unreadable');
    }
    this.legacyMigrated = imported;
  }

  getMigratedLegacyEntries(): LegacyLedgerMigrationEntry[] {
    return this.legacyMigrated;
  }

  getWarnings(): string[] {
    return [...this.warnings];
  }

  clearWarning(code: string): void {
    this.warnings.delete(code);
  }

  private assertOpen(): SqliteDatabaseLike {
    if (this.closed) throw new StorageError('L2 closed', ErrorCodes.STORAGE_CLOSED);
    if (!this.db) throw new StorageError('L2 not open', ErrorCodes.STORAGE_INIT_FAILED);
    return this.db;
  }

  private now(): number {
    return this.nowFn();
  }

  private cleanupExpired(db: SqliteDatabaseLike, now: number): void {
    db.prepare('DELETE FROM idempotency_receipts WHERE expires_at<=?').run(now);
  }

  private currentRowCount(db: SqliteDatabaseLike): number {
    const row = db.prepare('SELECT COUNT(*) AS c FROM idempotency_receipts').get() as { c?: number } | undefined;
    return Number(row?.c ?? 0);
  }

  private currentLogicalBytes(db: SqliteDatabaseLike): number {
    try {
      const pageCount = db.prepare('PRAGMA page_count').get() as Record<string, unknown> | undefined;
      const pageSize = db.prepare('PRAGMA page_size').get() as Record<string, unknown> | undefined;
      const pc = pageCount ? Number(Object.values(pageCount)[0] ?? 0) : 0;
      const ps = pageSize ? Number(Object.values(pageSize)[0] ?? 0) : 0;
      return pc * ps;
    } catch {
      return 0;
    }
  }

  private currentRowBytes(db: SqliteDatabaseLike): number {
    try {
      const row = db.prepare('SELECT COALESCE(SUM(bytes), 0) AS total FROM idempotency_receipts').get() as { total?: unknown } | undefined;
      return Math.max(0, Math.floor(Number(row?.total ?? 0)));
    } catch {
      return 0;
    }
  }

  private tryVacuum(db: SqliteDatabaseLike): boolean {
    try {
      db.exec('VACUUM');
      return this.currentLogicalBytes(db) <= this.maxFileBytes;
    } catch {
      return false;
    }
  }

  /** 逻辑文件页超限时回收：L2 是缓存，可清空行后 VACUUM（失败仅 warning，不永久拒绝）。 */
  private reclaimOverLimitFile(db: SqliteDatabaseLike, now: number): void {
    if (this.currentLogicalBytes(db) <= this.maxFileBytes) return;
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        this.cleanupExpired(db, now);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw error;
      }
    } catch {
      // ignore
    }
    if (this.currentLogicalBytes(db) > this.maxFileBytes) {
      try {
        db.exec('BEGIN IMMEDIATE');
        db.prepare('DELETE FROM idempotency_receipts').run();
        db.exec('COMMIT');
        this.warnings.add('idempotency_l2_reset');
      } catch {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      }
    }
    if (!this.tryVacuum(db)) {
      this.warnings.add('idempotency_l2_full');
    }
  }

  private evictLruToFit(db: SqliteDatabaseLike, neededBytes: number, now: number): boolean {
    this.cleanupExpired(db, now);
    let rows = this.currentRowCount(db);
    let bytes = this.currentRowBytes(db);
    if (rows < this.maxRows && bytes + neededBytes <= this.maxBytes) return true;
    // 普通 receipt 可按最旧 updated_at/created_at LRU 淘汰；容量按行字节计（删除后 SQLite 页可复用）。
    const candidates = db.prepare(
      'SELECT scope_hash, bytes FROM idempotency_receipts ORDER BY updated_at ASC, created_at ASC',
    ).all() as Array<{ scope_hash?: string; bytes?: number }>;
    for (const row of candidates) {
      if (rows < this.maxRows && bytes + neededBytes <= this.maxBytes) break;
      if (!row.scope_hash) continue;
      db.prepare('DELETE FROM idempotency_receipts WHERE scope_hash=?').run(row.scope_hash);
      rows -= 1;
      bytes = Math.max(0, bytes - Number(row.bytes ?? 0));
    }
    return rows < this.maxRows && bytes + neededBytes <= this.maxBytes;
  }

  private evictOldestRow(db: SqliteDatabaseLike): boolean {
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = db.prepare(
          'SELECT scope_hash FROM idempotency_receipts ORDER BY updated_at ASC, created_at ASC LIMIT 1',
        ).get() as { scope_hash?: string } | undefined;
        if (!row?.scope_hash) {
          db.exec('COMMIT');
          return false;
        }
        db.prepare('DELETE FROM idempotency_receipts WHERE scope_hash=?').run(row.scope_hash);
        db.exec('COMMIT');
        return true;
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw error;
      }
    } catch {
      return false;
    }
  }

  private ensureReadDb(): SqliteDatabaseLike | null {
    if (this.readDb) return this.readDb;
    const DatabaseSync = this.provider()?.DatabaseSync;
    if (typeof DatabaseSync !== 'function') return null;
    try {
      const db = new DatabaseSync(this.filePath, { readOnly: true });
      db.exec('PRAGMA query_only=ON;');
      db.exec('PRAGMA busy_timeout=5000;');
      this.readDb = db;
      return db;
    } catch {
      return null;
    }
  }

  async lookup(scopeHash: string): Promise<L2Receipt | null> {
    this.assertOpen();
    const now = this.now();
    try {
      // P2：独立只读连接（query_only=ON）短查询；无读连接时回退写连接。
      const readDb = this.ensureReadDb();
      const db = readDb ?? this.db!;
      const row = db.prepare('SELECT * FROM idempotency_receipts WHERE scope_hash=?').get(scopeHash) as Record<string, unknown> | undefined;
      if (!row) return null;
      const receipt = normalizeReceiptRow(row);
      if (receipt.expires_at <= now) {
        // 只读连接不能写；过期行用写连接 best-effort 清理，避免只返回 null 却长期占用容量。
        try {
          this.db?.prepare('DELETE FROM idempotency_receipts WHERE scope_hash=?').run(scopeHash);
        } catch { /* ignore */ }
        return null;
      }
      return receipt;
    } catch (error) {
      throw new StorageError(`L2 lookup 失败：${String((error as Error)?.message ?? error)}`, ErrorCodes.STORAGE_READ_FAILED, error as Error);
    }
  }

  async upsert(input: L2UpsertInput): Promise<boolean> {
    const db = this.assertOpen();
    const now = this.now();
    const receipt = sanitizeUpsert(input, now);
    if (!receipt) return false;
    // 预置/历史超限库：先尝试回收逻辑页，避免 upsert 永久 SQLITE_FULL。
    if (this.currentLogicalBytes(db) > this.maxFileBytes) {
      this.reclaimOverLimitFile(db, now);
    }
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        db.exec('BEGIN IMMEDIATE');
        try {
          const fits = this.evictLruToFit(db, receipt.bytes, now);
          if (!fits) {
            // 仍超限：跳过普通 receipt（graph marker 仍在），由调用方 warning
            this.warnings.add('idempotency_l2_full');
            db.exec('COMMIT');
            return false;
          }
          db.prepare(
            'INSERT INTO idempotency_receipts(scope_hash, namespace_hash, request_hash, result_kind, result_ref, node_id, revision, warnings, created_at, updated_at, expires_at, bytes, replay_meta) ' +
            'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ' +
            'ON CONFLICT(scope_hash) DO UPDATE SET namespace_hash=excluded.namespace_hash, request_hash=excluded.request_hash, result_kind=excluded.result_kind, result_ref=excluded.result_ref, node_id=excluded.node_id, revision=excluded.revision, warnings=excluded.warnings, updated_at=excluded.updated_at, expires_at=excluded.expires_at, bytes=excluded.bytes, replay_meta=excluded.replay_meta',
          ).run(
            receipt.scope_hash,
            receipt.namespace_hash,
            receipt.request_hash,
            receipt.result_kind,
            receipt.result_ref,
            receipt.node_id,
            receipt.revision,
            JSON.stringify(receipt.warnings),
            receipt.created_at,
            receipt.updated_at,
            receipt.expires_at,
            receipt.bytes,
            receipt.replay_meta,
          );
          if (this.currentLogicalBytes(db) > this.maxFileBytes) {
            throw new StorageError('SQLITE_FULL: L2 逻辑文件页超过硬上限', ErrorCodes.STORAGE_WRITE_FAILED);
          }
          db.exec('COMMIT');
          // 写入成功清理 full warning（若容量回落）
          if (this.currentRowCount(db) < this.maxRows
            && this.currentRowBytes(db) <= this.maxBytes
            && this.currentLogicalBytes(db) < this.maxFileBytes) {
            this.warnings.delete('idempotency_l2_full');
          }
          return true;
        } catch (error) {
          try { db.exec('ROLLBACK'); } catch { /* ignore */ }
          const message = String((error as Error)?.message ?? error);
          if (/FULL|full|too big|exceeds/i.test(message) && attempt < 3) {
            // 页上限触发：淘汰一行释放页内空间后重试（不增长 page_count）。
            this.evictOldestRow(db);
            this.warnings.add('idempotency_l2_full');
            continue;
          }
          throw error;
        }
      } catch (error) {
        // L2 是 cache：写失败不阻塞图提交，返回 false 由调用方 L1+warning
        this.warnings.add('idempotency_l2_full');
        void error;
        return false;
      }
    }
    this.warnings.add('idempotency_l2_full');
    return false;
  }

  async maintenance(): Promise<{ removed: number; count: number; bytes: number }> {
    const db = this.assertOpen();
    const now = this.now();
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        const before = this.currentRowCount(db);
        this.cleanupExpired(db, now);
        this.evictLruToFit(db, 0, now);
        const after = this.currentRowCount(db);
        db.exec('COMMIT');
        if (this.currentLogicalBytes(db) > this.maxFileBytes) {
          if (this.tryVacuum(db)) {
            this.warnings.add('idempotency_l2_reset');
          } else {
            this.reclaimOverLimitFile(db, now);
          }
        }
        return { removed: Math.max(0, before - after), count: this.currentRowCount(db), bytes: this.currentLogicalBytes(db) };
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw error;
      }
    } catch {
      return { removed: 0, count: 0, bytes: 0 };
    }
  }

  /** namespace purge 清理：按 namespace_hash 删除；存在 NULL 旧行则清空全表并 warning。 */
  async deleteByNamespaceHash(namespaceHash: string | null): Promise<{ deleted: number; clearedAll: boolean; warning?: string }> {
    const db = this.assertOpen();
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        let clearedAll = false;
        let deleted = 0;
        if (namespaceHash) {
          const nullRow = db.prepare('SELECT 1 AS x FROM idempotency_receipts WHERE namespace_hash IS NULL LIMIT 1').get();
          if (nullRow) {
            const before = this.currentRowCount(db);
            db.prepare('DELETE FROM idempotency_receipts').run();
            clearedAll = true;
            deleted = before;
          } else {
            const before = this.currentRowCount(db);
            db.prepare('DELETE FROM idempotency_receipts WHERE namespace_hash=?').run(namespaceHash);
            deleted = Math.max(0, before - this.currentRowCount(db));
          }
        } else {
          const before = this.currentRowCount(db);
          db.prepare('DELETE FROM idempotency_receipts').run();
          clearedAll = true;
          deleted = before;
        }
        db.exec('COMMIT');
        return { deleted, clearedAll, warning: 'namespace_purge_idempotency_lost' };
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw error;
      }
    } catch {
      return { deleted: 0, clearedAll: false, warning: 'namespace_purge_idempotency_lost' };
    }
  }

  /** C2.1 settle 清理：按精确 scopeHash 删除 receipt（L2 仅本地 cache，可丢）。 */
  async deleteByScopeHash(scopeHash: string): Promise<{ deleted: number }> {
    const db = this.assertOpen();
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        const before = this.currentRowCount(db);
        db.prepare('DELETE FROM idempotency_receipts WHERE scope_hash=?').run(scopeHash);
        const deleted = Math.max(0, before - this.currentRowCount(db));
        db.exec('COMMIT');
        return { deleted };
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw error;
      }
    } catch {
      return { deleted: 0 };
    }
  }

  async stats(): Promise<{ count: number; logicalBytes: number; walBytes: number; warnings: string[] }> {
    const db = this.assertOpen();
    let walBytes = 0;
    try {
      const s = await stat(`${this.filePath}-wal`);
      walBytes = s.size;
    } catch {
      walBytes = 0;
    }
    return {
      count: this.currentRowCount(db),
      logicalBytes: this.currentLogicalBytes(db),
      walBytes,
      warnings: this.getWarnings(),
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.readDb) {
      try { this.readDb.close(); } catch { /* ignore */ }
      this.readDb = null;
    }
    if (this.db) {
      try {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // ignore
      }
      try { this.db.close(); } catch { /* ignore */ }
      this.db = null;
    }
  }
}

export function l2ScopeHash(tokenId: string, route: string, key: string): string {
  return createHash('sha256')
    .update(canonicalJson({ v: 1, scope: 'capability-idempotency', tokenId, route, key }), 'utf8')
    .digest('hex');
}

export function namespaceHashOf(namespace: string): string {
  return createHash('sha256').update(namespace, 'utf8').digest('hex');
}
