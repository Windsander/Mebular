// SQLite 存储适配器（AB Phase 2）
//
// - 只读 open/inspect：不创建文件/不 DDL/不 PRAGMA WAL；返回 absent/empty/
//   needs_boot_recovery/needs_migration/ready 状态；
// - boot：withBootWriteLock（LCK-4）+ `<storagePath>.schema.guard` safe-lock，
//   已有 DB 必须由受监控 sqlite-boot-helper 子进程执行 WAL recovery/integrity_check；
// - 写连接唯一：PRAGMA busy_timeout=5000/journal_mode=WAL/synchronous=FULL 在
//   BEGIN 前设置；事务 BEGIN IMMEDIATE；失败 ROLLBACK；
// - 读一致性：独立只读连接池（query_only=ON）与 beginConsistentRead 专用只读
//   连接（BEGIN DEFERRED 冻结 snapshot；end() 用独立新连接读取 committed epoch）。

import { randomUUID, randomBytes } from 'node:crypto';
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, open, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import type { Node, Edge, Event, NodeFilter, EdgeFilter, EventFilter } from '../types/index.js';
import {
  MemoryStorage,
  cloneJsonValue,
  cloneMetaMap,
  metaToObject,
  applyFilterNodes,
  applyFilterEdges,
  applyFilterEvents,
  type DurableCommitPlan,
  type MemoryStorageOptions,
} from './MemoryStorage.js';
import {
  DurableBatchError,
  MAX_DURABLE_META_BYTES,
  MAX_PROGRESS_BYTES,
  MAX_PROGRESS_COUNT,
  type ConsistentReadView,
  type StorageMetaMap,
} from './StorageAdapter.js';
import { StorageCipher } from '../crypto/StorageCipher.js';
import { normalizeNamespace } from '../core/namespace.js';
import { ErrorCodes, StorageError } from '../errors.js';
import { StorageWriteCoordinator } from './WritePermit.js';
import type { WritePermit, WriteSession } from './WritePermit.js';
import { canonicalJson, sha256Hex } from './canonical.js';
import {
  acquireSafeLock,
  SafeLockError,
  safeLockIdentityLive,
  safeLockPidAlive,
  safeLockProcessStartTimeOf,
  type SafeLockHandle,
} from './safe-lock.js';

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
export type SqliteModuleProvider = () => SqliteModuleLike | null;

const defaultModuleProvider: SqliteModuleProvider = () => {
  const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof getBuiltin !== 'function') return null;
  try {
    return (getBuiltin('node:sqlite') as SqliteModuleLike | undefined) ?? null;
  } catch {
    return null;
  }
};

const SQLITE_UPSERT_NODE =
  'INSERT INTO nodes(id, payload, namespace) VALUES(?, ?, ?) ' +
  'ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, namespace=excluded.namespace';
const SQLITE_UPSERT_EDGE =
  'INSERT INTO edges(id, payload) VALUES(?, ?) ' +
  'ON CONFLICT(id) DO UPDATE SET payload=excluded.payload';
const SQLITE_UPSERT_EVENT =
  'INSERT INTO events(id, payload, timestamp, namespace) VALUES(?, ?, ?, ?) ' +
  'ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, timestamp=excluded.timestamp, namespace=excluded.namespace';

export type SqliteInspectionState =
  | 'absent'
  | 'empty'
  | 'needs_boot_recovery'
  | 'needs_migration'
  | 'ready';

export interface SqliteInspection {
  state: SqliteInspectionState;
  reason?: string;
  userVersion?: number;
  hasTables?: boolean;
  hasMeta?: boolean;
  hasNamespaceColumn?: boolean;
}

export interface SqliteStorageOptions {
  cipher?: StorageCipher | null;
  provider?: SqliteModuleProvider;
  coordinator?: StorageWriteCoordinator;
  author?: string;
  deviceId?: string;
  now?: () => number;
  materializer?: MemoryStorageOptions['materializer'];
  faultHook?: (phase: string, detail?: unknown) => void | Promise<void>;
  bootHelperTimeoutMs?: number;
}

function sqliteErrorInfo(error: unknown): { code: string; errcode?: number; message: string } {
  const raw = error as { code?: unknown; errcode?: unknown; message?: unknown; errstr?: unknown };
  return {
    code: typeof raw?.code === 'string' ? raw.code : 'ERR_SQLITE_ERROR',
    errcode: typeof raw?.errcode === 'number' ? raw.errcode : undefined,
    message: String(raw?.message ?? error),
  };
}

function isSqliteBusy(error: unknown): boolean {
  const info = sqliteErrorInfo(error);
  return info.errcode === 5 || info.errcode === 6 || /database is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(info.message);
}

function isNeedsRecoveryError(error: unknown): boolean {
  const info = sqliteErrorInfo(error);
  return info.errcode === 14 || info.errcode === 10 || info.errcode === 11
    || /readonly recovery|unable to open|disk I\/O|malformed|not a database|cannot open/i.test(info.message);
}

class ReadOnlyConnectionPool {
  private idle: Array<{ db: SqliteDatabaseLike; timer: NodeJS.Timeout | null }> = [];
  private active = new Set<SqliteDatabaseLike>();
  private created = 0;
  private closed = false;
  private waiters: Array<() => void> = [];
  private readonly max: number;
  private readonly idleMs: number;

  constructor(private readonly factory: () => SqliteDatabaseLike, options?: { max?: number; idleMs?: number }) {
    this.max = options?.max ?? 4;
    this.idleMs = options?.idleMs ?? 30_000;
  }

  async acquire(): Promise<SqliteDatabaseLike> {
    for (;;) {
      if (this.closed) throw new StorageError('SQLite 读连接池已关闭', ErrorCodes.STORAGE_CLOSED);
      const idleEntry = this.idle.pop();
      if (idleEntry) {
        if (idleEntry.timer) clearTimeout(idleEntry.timer);
        this.active.add(idleEntry.db);
        return idleEntry.db;
      }
      if (this.created < this.max) {
        this.created += 1;
        try {
          const db = this.factory();
          this.active.add(db);
          return db;
        } catch (error) {
          this.created -= 1;
          throw error;
        }
      }
      await new Promise<void>((resolvePromise) => this.waiters.push(resolvePromise));
    }
  }

  release(db: SqliteDatabaseLike, forceClose = false): void {
    if (!this.active.delete(db)) {
      try { db.close(); } catch { /* ignore */ }
      return;
    }
    if (this.closed || forceClose) {
      try { db.close(); } catch { /* ignore */ }
      this.created = Math.max(0, this.created - 1);
      this.wakeWaiters();
      return;
    }
    const entry: { db: SqliteDatabaseLike; timer: NodeJS.Timeout | null } = { db, timer: null };
    entry.timer = setTimeout(() => {
      const idx = this.idle.indexOf(entry);
      if (idx !== -1) this.idle.splice(idx, 1);
      try { db.close(); } catch { /* ignore */ }
      this.created = Math.max(0, this.created - 1);
      this.wakeWaiters();
    }, this.idleMs);
    entry.timer.unref?.();
    this.idle.push(entry);
    this.wakeWaiters();
  }

  private wakeWaiters(): void {
    const waiting = this.waiters.splice(0);
    for (const resolvePromise of waiting) resolvePromise();
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    for (const entry of this.idle.splice(0)) {
      if (entry.timer) clearTimeout(entry.timer);
      try { entry.db.close(); } catch { /* ignore */ }
      this.created = Math.max(0, this.created - 1);
    }
    for (const db of [...this.active]) {
      try { db.close(); } catch { /* ignore */ }
      this.active.delete(db);
      this.created = Math.max(0, this.created - 1);
    }
    this.wakeWaiters();
  }

  /** boot 后刷新：关闭空闲连接并允许继续使用（重置 closed 标志）。 */
  async resetIdle(): Promise<void> {
    for (const entry of this.idle.splice(0)) {
      if (entry.timer) clearTimeout(entry.timer);
      try { entry.db.close(); } catch { /* ignore */ }
      this.created = Math.max(0, this.created - 1);
    }
    for (const db of [...this.active]) {
      try { db.close(); } catch { /* ignore */ }
      this.active.delete(db);
      this.created = Math.max(0, this.created - 1);
    }
    this.closed = false;
    this.wakeWaiters();
  }
}

function defaultSqliteMeta(): Map<string, unknown> {
  return new Map<string, unknown>([
    ['authorCounter', 0],
    ['vectorClock', {}],
    ['storageWriteEpoch', 0],
    ['schema', { formatVersion: 2, engine: 'sqlite', logicalVersion: 1 }],
    ['opPurgeFilters', {}],
  ]);
}

function parseMetaValue(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch (error) {
    throw new StorageError('SQLite meta value 损坏', ErrorCodes.STORAGE_READ_FAILED, error as Error);
  }
}

interface RawSnapshotRows {
  meta: Map<string, unknown>;
  nodes: Array<{ payload: string }>;
  edges: Array<{ payload: string }>;
  events: Array<{ payload: string }>;
  epoch: number;
}

export class SqliteStorage extends MemoryStorage {
  private readonly filePath: string;
  private readonly cipher: StorageCipher | null;
  private readonly moduleProvider: SqliteModuleProvider;
  private readonly dbModule: SqliteModuleLike | null;
  private readonly bootHelperTimeoutMs: number;
  private writeDb: SqliteDatabaseLike | null = null;
  private readPool: ReadOnlyConnectionPool;
  private schemaState: SqliteInspectionState = 'absent';
  private lastInspection: SqliteInspection = { state: 'absent' };
  private viewInitialized = false;
  private readonly processInfoCache = new Map<number, { commandLine: string | null; startTime: number | null; sampledAt: number }>();

  private constructor(
    filePath: string,
    options: SqliteStorageOptions,
    coordinator: StorageWriteCoordinator,
    module: SqliteModuleLike | null,
  ) {
    super({
      coordinator,
      author: options.author ?? options.deviceId,
      deviceId: options.deviceId,
      materializer: options.materializer,
      now: options.now,
      engine: 'sqlite',
      faultHook: options.faultHook as MemoryStorageOptions['faultHook'],
    });
    this.filePath = filePath;
    this.cipher = options.cipher ?? null;
    this.moduleProvider = options.provider ?? defaultModuleProvider;
    this.dbModule = module;
    this.bootHelperTimeoutMs = options.bootHelperTimeoutMs ?? Number(process.env.MEBULAR_SQLITE_BOOT_HELPER_TIMEOUT_MS ?? '120000');
    this.readPool = new ReadOnlyConnectionPool(() => this.openReadOnlyConnection());
  }

  static async inspect(
    filePath: string,
    options: { provider?: SqliteModuleProvider } = {},
  ): Promise<SqliteInspection> {
    const provider = options.provider ?? defaultModuleProvider;
    const module = provider();
    const DatabaseSync = module?.DatabaseSync;
    if (typeof DatabaseSync !== 'function') {
      return { state: 'needs_boot_recovery', reason: 'storage_boot_helper_unavailable' };
    }
    let st;
    try {
      st = await stat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { state: 'absent' };
      return { state: 'needs_boot_recovery', reason: sqliteErrorInfo(error).message };
    }
    if (!st.isFile()) return { state: 'needs_boot_recovery', reason: 'not_a_file' };
    if (st.size === 0) return { state: 'empty' };
    // 热 WAL 且 -shm 缺失：只读连接无法回放，转 boot helper RW recovery。
    try {
      const walStat = await stat(`${filePath}-wal`);
      if (walStat.size > 0) {
        try {
          await stat(`${filePath}-shm`);
        } catch {
          return { state: 'needs_boot_recovery', reason: 'hot_wal_missing_shm' };
        }
      }
    } catch {
      // wal 不存在正常
    }
    let db: SqliteDatabaseLike | null = null;
    try {
      db = new DatabaseSync(filePath, { readOnly: true });
      db.exec('PRAGMA query_only=ON;');
      db.exec('PRAGMA busy_timeout=5000;');
      const versionRow = db.prepare('PRAGMA user_version').get() as Record<string, unknown> | undefined;
      const userVersionRaw = versionRow ? Object.values(versionRow)[0] : 0;
      const userVersion = typeof userVersionRaw === 'number' ? userVersionRaw : 0;
      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name?: unknown }>)
          .map((row) => String(row.name ?? '')),
      );
      const hasTables = tables.has('nodes') && tables.has('edges') && tables.has('events');
      const hasMeta = tables.has('meta');
      let hasNamespaceColumn = true;
      if (tables.has('nodes')) {
        const cols = new Set(
          (db.prepare('PRAGMA table_info(nodes)').all() as Array<{ name?: unknown }>).map((row) => String(row.name ?? '')),
        );
        if (!cols.has('namespace')) hasNamespaceColumn = false;
      } else {
        hasNamespaceColumn = false;
      }
      if (!hasTables || !hasMeta || !hasNamespaceColumn || userVersion < 1) {
        return { state: 'needs_migration', userVersion, hasTables, hasMeta, hasNamespaceColumn };
      }
      if (userVersion > 1) {
        return { state: 'needs_boot_recovery', reason: `unsupported_schema_version_${userVersion}`, userVersion };
      }
      // 校验 meta 基础键存在
      const metaRows = db.prepare('SELECT key FROM meta').all() as Array<{ key?: unknown }>;
      const keys = new Set(metaRows.map((row) => String(row.key ?? '')));
      for (const required of ['authorCounter', 'vectorClock', 'storageWriteEpoch', 'schema', 'opPurgeFilters']) {
        if (!keys.has(required)) {
          return { state: 'needs_migration', userVersion, hasTables, hasMeta, hasNamespaceColumn };
        }
      }
      return { state: 'ready', userVersion, hasTables, hasMeta, hasNamespaceColumn };
    } catch (error) {
      const info = sqliteErrorInfo(error);
      return {
        state: 'needs_boot_recovery',
        reason: info.errcode !== undefined ? `${info.code}:${info.errcode}:${info.message}` : info.message,
      };
    } finally {
      if (db) {
        try { db.close(); } catch { /* ignore */ }
      }
    }
  }

  static async open(
    filePath: string,
    options: SqliteStorageOptions = {},
  ): Promise<SqliteStorage> {
    const module = (options.provider ?? defaultModuleProvider)();
    const DatabaseSync = module?.DatabaseSync;
    if (typeof DatabaseSync !== 'function') {
      throw new StorageError(
        'SQLite 适配器不可用：当前 Node 运行时缺少 node:sqlite（需 Node ≥ 22.5，' +
          '建议 Node 24+）。可改用 storageAdapter:\'json\' 或升级 Node。',
        ErrorCodes.STORAGE_SQLITE_NOT_AVAILABLE,
      );
    }
    const absolute = resolve(filePath);
    let canonicalDir: string;
    try {
      canonicalDir = await realpath(dirname(absolute));
    } catch {
      canonicalDir = dirname(absolute);
    }
    const canonical = resolve(canonicalDir, basename(absolute));
    const coordinator = options.coordinator ?? StorageWriteCoordinator.forStoragePath(canonical, {
      ...(options.now ? { now: options.now } : {}),
    });
    const storage = new SqliteStorage(absolute, options, coordinator, module);
    const inspection = await SqliteStorage.inspect(absolute, { provider: options.provider });
    storage.lastInspection = inspection;
    storage.schemaState = inspection.state;
    // 只读加载初始视图（legacy/ready 即使尚未 migration 也能只读看到旧数据；不创建/不写盘）
    let viewLoaded = false;
    if (inspection.state === 'ready' || inspection.state === 'needs_migration') {
      try {
        await storage.loadViewInitialReadOnly();
        viewLoaded = true;
      } catch (error) {
        if (inspection.state === 'ready') throw error;
        storage.state = {
          nodes: new Map(),
          edges: new Map(),
          events: [],
          meta: defaultSqliteMeta(),
        };
        viewLoaded = false;
      }
    } else {
      storage.state = {
        nodes: new Map(),
        edges: new Map(),
        events: [],
        meta: defaultSqliteMeta(),
      };
    }
    // needs_boot_recovery/加载失败不得标 viewInitialized=true；普通读必须抛错直到 boot 恢复。
    storage.viewInitialized = viewLoaded;
    return storage;
  }

  private openReadOnlyConnection(): SqliteDatabaseLike {
    const DatabaseSync = this.dbModule?.DatabaseSync;
    if (typeof DatabaseSync !== 'function') {
      throw new StorageError('SQLite 不可用', ErrorCodes.STORAGE_SQLITE_NOT_AVAILABLE);
    }
    const db = new DatabaseSync(this.filePath, { readOnly: true });
    try {
      db.exec('PRAGMA query_only=ON;');
      db.exec('PRAGMA busy_timeout=5000;');
    } catch (error) {
      try { db.close(); } catch { /* ignore */ }
      throw error;
    }
    return db;
  }

  private tableColumns(db: SqliteDatabaseLike, table: string): Set<string> {
    try {
      return new Set(
        (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>)
          .map((row) => String(row.name ?? '')),
      );
    } catch {
      return new Set();
    }
  }

  private readSnapshotRowsFromOpenDb(db: SqliteDatabaseLike, inTransaction: boolean): RawSnapshotRows {
    if (inTransaction) db.exec('BEGIN DEFERRED');
    try {
      const meta = defaultSqliteMeta();
      let epoch = 0;
      const hasMeta = this.tableColumns(db, 'meta').has('key');
      if (hasMeta) {
        for (const row of db.prepare('SELECT key, value FROM meta').all() as Array<{ key?: unknown; value?: unknown }>) {
          const key = String(row.key ?? '');
          const value = parseMetaValue(String(row.value ?? ''));
          meta.set(key, value);
          if (key === 'storageWriteEpoch' && typeof value === 'number' && Number.isFinite(value) && value >= 0) {
            epoch = Math.floor(value);
          }
        }
      }
      const nodeRows: Array<{ payload: string }> = [];
      const nodeCols = this.tableColumns(db, 'nodes');
      if (nodeCols.has('payload')) {
        for (const row of db.prepare('SELECT payload FROM nodes ORDER BY rowid').all() as Array<{ payload?: unknown }>) {
          if (typeof row.payload === 'string') nodeRows.push({ payload: row.payload });
        }
      }
      const edgeRows: Array<{ payload: string }> = [];
      const edgeCols = this.tableColumns(db, 'edges');
      if (edgeCols.has('payload')) {
        for (const row of db.prepare('SELECT payload FROM edges ORDER BY rowid').all() as Array<{ payload?: unknown }>) {
          if (typeof row.payload === 'string') edgeRows.push({ payload: row.payload });
        }
      }
      const eventRows: Array<{ payload: string }> = [];
      const eventCols = this.tableColumns(db, 'events');
      if (eventCols.has('payload')) {
        for (const row of db.prepare('SELECT payload FROM events ORDER BY rowid').all() as Array<{ payload?: unknown }>) {
          if (typeof row.payload === 'string') eventRows.push({ payload: row.payload });
        }
      }
      if (inTransaction) db.exec('ROLLBACK');
      return { meta, nodes: nodeRows, edges: edgeRows, events: eventRows, epoch };
    } catch (error) {
      if (inTransaction) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      }
      throw error;
    }
  }

  private async deserializePayload(payload: string): Promise<unknown> {
    let text = payload;
    if (StorageCipher.isEnvelope(payload)) {
      if (!this.cipher) {
        throw new StorageError('SQLite 存储已加密，但未提供静态加密密钥', ErrorCodes.STORAGE_KEY_MISSING);
      }
      text = await this.cipher.decrypt(payload);
    } else if (this.cipher) {
      throw new StorageError('SQLite 存储为明文，但已启用静态加密（混合模式不允许）', ErrorCodes.STORAGE_READ_FAILED);
    }
    return JSON.parse(text) as unknown;
  }

  private async serializePayload(value: unknown): Promise<string> {
    const text = JSON.stringify(value);
    return this.cipher ? this.cipher.encrypt(text) : text;
  }

  private async applySnapshotRows(rows: RawSnapshotRows): Promise<void> {
    const nodes = new Map<string, Node>();
    const edges = new Map<string, Edge>();
    const events: Event[] = [];
    for (const row of rows.nodes) {
      const node = await this.deserializePayload(row.payload) as Node;
      nodes.set(node.id, node);
    }
    for (const row of rows.edges) {
      const edge = await this.deserializePayload(row.payload) as Edge;
      edges.set(edge.id, edge);
    }
    for (const row of rows.events) {
      const event = await this.deserializePayload(row.payload) as Event;
      events.push(event);
    }
    const meta = defaultSqliteMeta();
    for (const [key, value] of rows.meta) meta.set(key, value);
    this.state = { nodes, edges, events, meta };
    this.loadedEpoch = rows.epoch;
  }

  private async loadViewInitialReadOnly(): Promise<void> {
    const db = this.openReadOnlyConnection();
    try {
      const rows = this.readSnapshotRowsFromOpenDb(db, true);
      await this.applySnapshotRows(rows);
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
  }

  protected override async ensureFreshViewInternal(_options?: { mode?: 'exclusive' | 'read' }): Promise<void> {
    this.assertOpenForView();
    if (this.schemaState === 'needs_boot_recovery') {
      // 普通读不代为写恢复，也不得静默返回空/旧视图。
      throw new StorageError('SQLite 需要 boot recovery', ErrorCodes.STORAGE_SQLITE_FAILED);
    }
    if (this.schemaState === 'absent' || this.schemaState === 'empty') {
      return;
    }
    let db: SqliteDatabaseLike | null = null;
    let forceClose = false;
    try {
      db = await this.readPool.acquire();
      const rows = this.readSnapshotRowsFromOpenDb(db, true);
      if (rows.epoch === this.loadedEpoch && this.viewInitialized) return;
      await this.applySnapshotRows(rows);
      this.viewInitialized = true;
    } catch (error) {
      forceClose = true;
      if (isNeedsRecoveryError(error) || isSqliteBusy(error)) {
        if (isSqliteBusy(error)) {
          throw new DurableBatchError('STORAGE_BUSY', 'SQLite 忙，读视图刷新失败', undefined, true);
        }
        throw new StorageError(
          `SQLite 读视图刷新失败：${sqliteErrorInfo(error).message}`,
          ErrorCodes.STORAGE_READ_FAILED,
          error as Error,
        );
      }
      throw error;
    } finally {
      if (db) {
        this.readPool.release(db, forceClose);
      }
    }
  }

  private assertOpenForView(): void {
    if (this.closed) throw new StorageError('Storage closed', ErrorCodes.STORAGE_CLOSED);
  }

  protected override async durableCommittedEpoch(): Promise<number> {
    const st = await stat(this.filePath).catch(() => null);
    if (!st || st.size === 0) return 0;
    let db: SqliteDatabaseLike | null = null;
    try {
      db = await this.readPool.acquire();
      const epochRow = db.prepare("SELECT value FROM meta WHERE key='storageWriteEpoch'").get() as { value?: unknown } | undefined;
      if (!epochRow || epochRow.value === undefined) return 0;
      const parsed = parseMetaValue(String(epochRow.value));
      return typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
    } catch {
      return this.loadedEpoch;
    } finally {
      if (db) this.readPool.release(db);
    }
  }

  override async beginConsistentRead(): Promise<ConsistentReadView> {
    this.assertOpenForView();
    if (this.schemaState === 'needs_boot_recovery') {
      throw new StorageError('SQLite 需要 boot recovery', ErrorCodes.STORAGE_SQLITE_FAILED);
    }
    const st = await stat(this.filePath).catch(() => null);
    if (!st || st.size === 0 || this.schemaState === 'absent' || this.schemaState === 'empty') {
      const frozenEpoch = 0;
      return {
        frozenEpoch,
        async getNode() { return null; },
        async listNodes() { return []; },
        async getEdge() { return null; },
        async listEdges() { return []; },
        async getEvent() { return null; },
        async listEvents() { return []; },
        async getStorageMeta() { return {}; },
        end: async () => {
          const current = await this.durableCommittedEpoch();
          return { epoch: current, consistent: frozenEpoch === current };
        },
      };
    }
    const DatabaseSync = this.dbModule?.DatabaseSync;
    if (typeof DatabaseSync !== 'function') throw new StorageError('SQLite 不可用', ErrorCodes.STORAGE_SQLITE_NOT_AVAILABLE);
    const frozenDb = new DatabaseSync(this.filePath, { readOnly: true });
    let rows: RawSnapshotRows;
    try {
      frozenDb.exec('PRAGMA query_only=ON;');
      frozenDb.exec('PRAGMA busy_timeout=5000;');
      frozenDb.exec('BEGIN DEFERRED');
      rows = this.readSnapshotRowsFromOpenDbNoTxn(frozenDb);
      // 冻结连接保持 BEGIN DEFERRED open 直到 end()
    } catch (error) {
      try { frozenDb.close(); } catch { /* ignore */ }
      throw new StorageError(
        `SQLite 只读快照失败：${sqliteErrorInfo(error).message}`,
        ErrorCodes.STORAGE_READ_FAILED,
        error as Error,
      );
    }
    const frozenEpoch = rows.epoch;
    const frozenMeta = cloneJsonValue(metaToObject(rows.meta)) as StorageMetaMap;
    const nodes = new Map<string, Node>();
    const edges = new Map<string, Edge>();
    const events: Event[] = [];
    for (const row of rows.nodes) {
      const node = await this.deserializePayload(row.payload) as Node;
      nodes.set(node.id, node);
    }
    for (const row of rows.edges) {
      const edge = await this.deserializePayload(row.payload) as Edge;
      edges.set(edge.id, edge);
    }
    for (const row of rows.events) events.push(await this.deserializePayload(row.payload) as Event);
    let ended = false;
    return {
      frozenEpoch,
      async getNode(id: string) {
        return nodes.get(id) ?? null;
      },
      async listNodes(filter?: NodeFilter) {
        return applyFilterNodes([...nodes.values()], filter);
      },
      async getEdge(id: string) {
        return edges.get(id) ?? null;
      },
      async listEdges(filter?: EdgeFilter) {
        return applyFilterEdges([...edges.values()], filter);
      },
      async getEvent(id: string) {
        return events.find((e) => e.id === id) ?? null;
      },
      async listEvents(filter?: EventFilter) {
        return applyFilterEvents(events, filter);
      },
      async getStorageMeta() {
        return cloneJsonValue(frozenMeta) as StorageMetaMap;
      },
      end: async () => {
        if (ended) {
          return { epoch: frozenEpoch, consistent: true };
        }
        ended = true;
        // end() 必须用独立新只读连接/新快照读取 committed epoch，绝不在冻结 snapshot 自证。
        let currentEpoch = frozenEpoch;
        let newDb: SqliteDatabaseLike | null = null;
        try {
          newDb = new DatabaseSync(this.filePath, { readOnly: true });
          newDb.exec('PRAGMA query_only=ON;');
          newDb.exec('PRAGMA busy_timeout=5000;');
          newDb.exec('BEGIN DEFERRED');
          const row = newDb.prepare("SELECT value FROM meta WHERE key='storageWriteEpoch'").get() as { value?: unknown } | undefined;
          if (row && row.value !== undefined) {
            const parsed = parseMetaValue(String(row.value));
            if (typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 0) currentEpoch = Math.floor(parsed);
          }
          newDb.exec('ROLLBACK');
        } catch {
          // ignore: use frozenEpoch; consistency false? 无法确认则保守视为不一致
          currentEpoch = -1;
        } finally {
          if (newDb) { try { newDb.close(); } catch { /* ignore */ } }
        }
        try {
          frozenDb.exec('ROLLBACK');
        } catch { /* ignore */ }
        try { frozenDb.close(); } catch { /* ignore */ }
        return { epoch: currentEpoch, consistent: frozenEpoch === currentEpoch };
      },
    };
  }

  private readSnapshotRowsFromOpenDbNoTxn(db: SqliteDatabaseLike): RawSnapshotRows {
    // 与 readSnapshotRowsFromOpenDb 相同但不 BEGIN/ROLLBACK（调用方维护快照事务）
    const meta = defaultSqliteMeta();
    let epoch = 0;
    const hasMeta = this.tableColumns(db, 'meta').has('key');
    if (hasMeta) {
      for (const row of db.prepare('SELECT key, value FROM meta').all() as Array<{ key?: unknown; value?: unknown }>) {
        const key = String(row.key ?? '');
        const value = parseMetaValue(String(row.value ?? ''));
        meta.set(key, value);
        if (key === 'storageWriteEpoch' && typeof value === 'number' && Number.isFinite(value) && value >= 0) {
          epoch = Math.floor(value);
        }
      }
    }
    const nodeRows: Array<{ payload: string }> = [];
    if (this.tableColumns(db, 'nodes').has('payload')) {
      for (const row of db.prepare('SELECT payload FROM nodes ORDER BY rowid').all() as Array<{ payload?: unknown }>) {
        if (typeof row.payload === 'string') nodeRows.push({ payload: row.payload });
      }
    }
    const edgeRows: Array<{ payload: string }> = [];
    if (this.tableColumns(db, 'edges').has('payload')) {
      for (const row of db.prepare('SELECT payload FROM edges ORDER BY rowid').all() as Array<{ payload?: unknown }>) {
        if (typeof row.payload === 'string') edgeRows.push({ payload: row.payload });
      }
    }
    const eventRows: Array<{ payload: string }> = [];
    if (this.tableColumns(db, 'events').has('payload')) {
      for (const row of db.prepare('SELECT payload FROM events ORDER BY rowid').all() as Array<{ payload?: unknown }>) {
        if (typeof row.payload === 'string') eventRows.push({ payload: row.payload });
      }
    }
    return { meta, nodes: nodeRows, edges: edgeRows, events: eventRows, epoch };
  }

  // ---------- 写连接 / durable commit ----------

  private openWriteDb(): SqliteDatabaseLike {
    if (this.writeDb) return this.writeDb;
    const DatabaseSync = this.dbModule?.DatabaseSync;
    if (typeof DatabaseSync !== 'function') {
      throw new StorageError('SQLite 不可用', ErrorCodes.STORAGE_SQLITE_NOT_AVAILABLE);
    }
    const db = new DatabaseSync(this.filePath);
    // PRAGMA 必须在任何 BEGIN 之前（busy_timeout / WAL / synchronous=FULL）
    db.exec('PRAGMA busy_timeout=5000;');
    db.exec('PRAGMA journal_mode=WAL;');
    db.exec('PRAGMA synchronous=FULL;');
    this.writeDb = db;
    return db;
  }

  private closeWriteDb(): void {
    if (this.writeDb) {
      try { this.writeDb.close(); } catch { /* ignore */ }
      this.writeDb = null;
    }
  }

  protected override async persistDurableCommit(plan: DurableCommitPlan): Promise<void> {
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => undefined);
    // 先把 payload 序列化（cipher 异步）放在事务外
    type SqlStep = { sql: string; params: unknown[] };
    const steps: SqlStep[] = [];
    for (const op of plan.ops) {
      switch (op.op) {
        case 'putNode':
        case 'tombstone': {
          const payload = await this.serializePayload(op.value);
          steps.push({ sql: SQLITE_UPSERT_NODE, params: [op.value.id, payload, normalizeNamespace(op.value.namespace)] });
          break;
        }
        case 'deleteNode':
          steps.push({ sql: 'DELETE FROM nodes WHERE id=?', params: [op.id] });
          break;
        case 'putEdge': {
          const payload = await this.serializePayload(op.value);
          steps.push({ sql: SQLITE_UPSERT_EDGE, params: [op.value.id, payload] });
          break;
        }
        case 'deleteEdge':
          steps.push({ sql: 'DELETE FROM edges WHERE id=?', params: [op.id] });
          break;
        case 'putEvent': {
          const payload = await this.serializePayload(op.value);
          steps.push({
            sql: SQLITE_UPSERT_EVENT,
            params: [op.value.id, payload, op.value.timestamp ?? null, normalizeNamespace(op.value.namespace)],
          });
          break;
        }
        case 'deleteEvent':
          steps.push({ sql: 'DELETE FROM events WHERE id=?', params: [op.id] });
          break;
        case 'meta': {
          if (op.remove) {
            for (const key of op.remove) {
              steps.push({ sql: 'DELETE FROM meta WHERE key=?', params: [key] });
            }
          }
          for (const [key, value] of Object.entries(op.entries ?? {})) {
            if (value === undefined) continue;
            steps.push({
              sql: 'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
              params: [key, canonicalJson(value)],
            });
          }
          break;
        }
      }
    }
    const db = this.openWriteDb();
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const step of steps) {
          db.prepare(step.sql).run(...step.params);
        }
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw error;
      }
    } catch (error) {
      if (isSqliteBusy(error)) {
        throw new DurableBatchError('STORAGE_BUSY', 'SQLite 写事务忙', undefined, true);
      }
      if (error instanceof DurableBatchError) throw error;
      const info = sqliteErrorInfo(error);
      throw new StorageError(`SQLite 写入失败：${info.message}`, ErrorCodes.STORAGE_SQLITE_FAILED, error as Error);
    }
    await chmod(this.filePath, 0o600).catch(() => undefined);
    this.loadedEpoch = plan.epoch;
    this.viewInitialized = true;
  }

  // ---------- boot / migrateSchema ----------

  private resolveBootHelperPath(): string {
    if (process.env.MEBULAR_SQLITE_BOOT_HELPER_PATH) return process.env.MEBULAR_SQLITE_BOOT_HELPER_PATH;
    const candidates: string[] = [];
    try {
      const stack = new Error().stack ?? '';
      for (const line of stack.split('\n')) {
        const match = /(?:file:\/\/)?(\/[^():\s]+\.(?:ts|js|mjs))(?::\d+:\d+)?/.exec(line);
        if (!match) continue;
        const modulePath = match[1]!;
        if (!/SqliteStorage\.(?:ts|js)$/.test(modulePath)) continue;
        candidates.push(resolve(dirname(modulePath), 'sqlite-boot-helper.mjs'));
      }
    } catch {
      // ignore stack unavailable
    }
    candidates.push(resolve(process.cwd(), 'src/storage/sqlite-boot-helper.mjs'));
    candidates.push(resolve(process.cwd(), 'dist/storage/sqlite-boot-helper.mjs'));
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
    return candidates[candidates.length - 1]!;
  }

  private bootStatePath(): string {
    return `${this.filePath}.schema.boot-helper.json`;
  }

  private bootExecArgv(): string[] {
    return process.execArgv.filter((arg) => !arg.startsWith('--input-type')
      && arg !== '--experimental-vm-modules'
      && !arg.startsWith('--inspect'));
  }

  private bootIdentityHashes(helperPath: string): {
    commandHash: string;
    argsFingerprint: string;
    homeHash: string;
    dataDirHash: string;
  } {
    const resolvedHelper = resolve(helperPath);
    const resolvedExec = resolve(process.execPath);
    const execArgv = this.bootExecArgv();
    return {
      commandHash: sha256Hex(canonicalJson({
        execPath: resolvedExec,
        execArgv,
        helperPath: resolvedHelper,
      })),
      argsFingerprint: sha256Hex(canonicalJson([...execArgv, resolvedHelper])),
      homeHash: sha256Hex(canonicalJson(resolve(dirname(this.filePath)))),
      dataDirHash: sha256Hex(canonicalJson(resolve(dirname(resolvedHelper)))),
    };
  }

  private async writeBootState(helperPid: number, bootTokenHash: string, helperPath: string): Promise<void> {
    // force 新鲜采样：避免新 helper 复用 PID 时写入 500ms 缓存里的旧进程 StartTime。
    const startTime = this.processStartTimeOf(helperPid, true);
    if (typeof startTime !== 'number' || !Number.isFinite(startTime)) {
      throw new StorageError('无法读取 boot helper processStartTime', ErrorCodes.STORAGE_INIT_FAILED);
    }
    const hashes = this.bootIdentityHashes(helperPath);
    const payload = {
      version: 1,
      pid: helperPid,
      processStartTime: startTime,
      commandHash: hashes.commandHash,
      argsFingerprint: hashes.argsFingerprint,
      homeHash: hashes.homeHash,
      dataDirHash: hashes.dataDirHash,
      bootTokenHash,
      startedAt: Date.now(),
    };
    const path = this.bootStatePath();
    const dir = dirname(path);
    await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => undefined);
    const tmp = `${path}.tmp-${randomUUID()}`;
    const handle = await open(tmp, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(payload), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tmp, 0o600).catch(() => undefined);
    await rename(tmp, path);
    await chmod(path, 0o600).catch(() => undefined);
    try {
      const dirHandle = await open(dir, 'r');
      try { await dirHandle.sync(); } finally { await dirHandle.close(); }
    } catch { /* ignore dir fsync unsupported */ }
  }

  private async clearBootState(): Promise<void> {
    const path = this.bootStatePath();
    await rm(path, { force: true }).catch(() => undefined);
    try {
      const dirHandle = await open(dirname(path), 'r');
      try { await dirHandle.sync(); } finally { await dirHandle.close(); }
    } catch { /* ignore */ }
  }

  private processTableProviderName(): string {
    return process.platform === 'win32' ? 'win32-powershell-cim' : 'posix-ps';
  }

  private sampleWindowsProcessInfo(pid: number, force = false): { commandLine: string | null; startTime: number | null } | null {
    const cached = this.processInfoCache.get(pid);
    if (!force && cached && Date.now() - cached.sampledAt <= 500) {
      return { commandLine: cached.commandLine, startTime: cached.startTime };
    }
    try {
      // 一次 PowerShell 采样同时取 CommandLine + StartTime，避免 kill 轮询反复 spawn 4s 超时进程。
      const script = [
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}";`,
        'if ($null -eq $p) { exit 0 }',
        "$st = '';",
        `try { $st = (Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o') } catch { }`,
        '[pscustomobject]@{ commandLine = [string]$p.CommandLine; startTime = $st } | ConvertTo-Json -Compress',
      ].join(' ');
      const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        timeout: 4000,
        env: { ...process.env, LC_ALL: 'C' },
      }).trim();
      let commandLine: string | null = null;
      let startTime: number | null = null;
      if (output.length > 0) {
        const parsed = JSON.parse(output) as { commandLine?: unknown; startTime?: unknown };
        commandLine = typeof parsed.commandLine === 'string' && parsed.commandLine.length > 0
          ? parsed.commandLine : null;
        if (typeof parsed.startTime === 'string' && parsed.startTime.length > 0) {
          const ts = Date.parse(parsed.startTime);
          startTime = Number.isFinite(ts) ? ts : null;
        }
      }
      if (this.processInfoCache.size > 32) this.processInfoCache.clear();
      this.processInfoCache.set(pid, { commandLine, startTime, sampledAt: Date.now() });
      return { commandLine, startTime };
    } catch {
      return null;
    }
  }

  private processCommandLine(pid: number, _withEnv: boolean, force = false): string | null {
    if (process.platform === 'win32') {
      // Windows 无 POSIX ps/env 视图：身份校验走 Win32_Process CommandLine，token hash 通过助手 argv 传递。
      return this.sampleWindowsProcessInfo(pid, force)?.commandLine ?? null;
    }
    try {
      // -ww 关闭 ps 列宽截断：长 helper 路径/长 env 不被截断导致身份校验误判。
      const args = _withEnv
        ? ['eww', '-ww', '-p', String(pid), '-o', 'command=']
        : ['-ww', '-p', String(pid), '-o', 'command='];
      return execFileSync('ps', args, {
        encoding: 'utf8',
        timeout: 2000,
        env: { ...process.env, LC_ALL: 'C' },
      }).trim();
    } catch {
      return null;
    }
  }

  private processStartTimeOf(pid: number, force = false): number | null {
    if (process.platform !== 'win32') return safeLockProcessStartTimeOf(pid);
    return this.sampleWindowsProcessInfo(pid, force)?.startTime ?? null;
  }

  private bootIdentityLive(pid: number, startTime: number, force = false): boolean {
    return safeLockIdentityLive(pid, startTime, {
      startTimeOf: (candidate) => this.processStartTimeOf(candidate, force),
    });
  }

  private extractBootTokenHash(text: string): string | null {
    const tokenMatch = /(?:^|\s)(?:MEBULAR_BOOT_TOKEN_HASH=|--boot-token-hash=)([0-9a-f]{64})(?=\s|$)/.exec(text);
    return tokenMatch ? tokenMatch[1]! : null;
  }

  private assertProcessTableProvider(): void {
    const provider = this.processTableProviderName();
    if (process.platform === 'win32') {
      // Windows preflight 自读 CommandLine + StartTime，并验证两种 token 匹配格式可用；失败显式 fail-closed。
      const self = this.sampleWindowsProcessInfo(process.pid, true);
      const probeA = this.extractBootTokenHash(`--boot-token-hash=${'0'.repeat(64)}`);
      const probeB = this.extractBootTokenHash(`MEBULAR_BOOT_TOKEN_HASH=${'1'.repeat(64)}`);
      if (!self?.commandLine || typeof self.startTime !== 'number' || !Number.isFinite(self.startTime)
        || probeA !== '0'.repeat(64) || probeB !== '1'.repeat(64)) {
        throw new StorageError(
          `OS 进程表 provider（${provider}）不可用：无法读取当前进程 CommandLine/StartTime 或 token 能力自检失败，请检查 PowerShell/CIM 权限配置`,
          'worker_identity_provider_unavailable',
        );
      }
      return;
    }
    const cmd = this.processCommandLine(process.pid, false);
    const env = this.processCommandLine(process.pid, true);
    if (!cmd || !env) {
      throw new StorageError(
        `OS 进程表 provider（${provider}）不可用：无法读取当前进程命令行/环境，请检查平台 provider 配置（POSIX ps / Windows PowerShell CIM）`,
        'worker_identity_provider_unavailable',
      );
    }
  }

  private normalizeCommandLine(value: string): string {
    return value.replace(/\s+/g, ' ').trim();
  }

  private bootStateShapeValid(raw: Record<string, unknown>): boolean {
    return typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0
      && typeof raw.processStartTime === 'number' && Number.isFinite(raw.processStartTime)
      && raw.version === 1
      && typeof raw.bootTokenHash === 'string' && /^[0-9a-f]{64}$/.test(raw.bootTokenHash)
      && typeof raw.commandHash === 'string' && typeof raw.argsFingerprint === 'string'
      && typeof raw.homeHash === 'string' && typeof raw.dataDirHash === 'string';
  }

  private async validateBootHelperState(
    raw: Record<string, unknown>,
    force = false,
  ): Promise<{ kind: 'valid'; pid: number; startTime: number } | { kind: 'mismatch' } | { kind: 'corrupt' }> {
    if (!this.bootStateShapeValid(raw)) return { kind: 'corrupt' };
    const pid = raw.pid as number;
    const startTime = raw.processStartTime as number;
    const helperPath = resolve(this.resolveBootHelperPath());
    const hashes = this.bootIdentityHashes(helperPath);
    if (raw.commandHash !== hashes.commandHash
      || raw.argsFingerprint !== hashes.argsFingerprint
      || raw.homeHash !== hashes.homeHash
      || raw.dataDirHash !== hashes.dataDirHash) return { kind: 'mismatch' };
    // OS 进程表身份：pid+startTime 必须活着一致，命令行必须包含 helper/exec/args，env token hash 一致。
    if (!this.bootIdentityLive(pid, startTime, force)) return { kind: 'mismatch' };
    const cmd = this.processCommandLine(pid, false, force);
    if (!cmd) {
      if (!this.bootIdentityLive(pid, startTime, force)) return { kind: 'mismatch' };
      throw new StorageError(
        'OS 进程表 provider 不可用：无法读取旧 boot helper 命令行，保留 boot state 并 fail-closed',
        'worker_identity_provider_unavailable',
      );
    }
    const normalizedCmd = this.normalizeCommandLine(cmd);
    const expectedArgs = [...this.bootExecArgv(), helperPath];
    if (!normalizedCmd.includes(helperPath)) return { kind: 'mismatch' };
    for (const arg of this.bootExecArgv()) {
      if (!normalizedCmd.includes(arg)) return { kind: 'mismatch' };
    }
    if (!normalizedCmd.includes(this.normalizeCommandLine(process.execPath))
      && !normalizedCmd.split(' ')[0]?.endsWith('/node')
      && normalizedCmd.split(' ')[0] !== 'node') return { kind: 'mismatch' };
    if (expectedArgs.length === 0) return { kind: 'mismatch' };
    const envText = process.platform === 'win32'
      ? cmd
      : this.processCommandLine(pid, true, force);
    if (!envText) {
      if (!this.bootIdentityLive(pid, startTime, force)) return { kind: 'mismatch' };
      throw new StorageError(
        'OS 进程表 provider 不可用：无法读取旧 boot helper 环境，保留 boot state 并 fail-closed',
        'worker_identity_provider_unavailable',
      );
    }
    if (this.extractBootTokenHash(envText) !== raw.bootTokenHash) return { kind: 'mismatch' };
    return { kind: 'valid', pid, startTime };
  }

  private async killStaleBootHelper(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.bootStatePath(), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw new StorageError(
        `boot helper state 读取失败，保留并 fail-closed：${String((error as Error)?.message ?? error)}`,
        'storage_boot_helper_unavailable',
        error as Error,
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(text) as unknown;
    } catch {
      // P2：state 文件存在但内容损坏/不可解析 -> 保留现场并 fail-closed（不得当 absent 清掉后双 spawn）。
      throw new StorageError(
        'boot helper state 损坏（JSON 不可解析），保留 state 并 fail-closed',
        'storage_boot_helper_unavailable',
      );
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new StorageError(
        'boot helper state 损坏（非 JSON 对象），保留 state 并 fail-closed',
        'storage_boot_helper_unavailable',
      );
    }
    const parsed = value as Record<string, unknown>;
    if (!this.bootStateShapeValid(parsed)) {
      throw new StorageError(
        'boot helper state 字段损坏，保留 state 并 fail-closed',
        'storage_boot_helper_unavailable',
      );
    }
    // force=true：发 SIGTERM 前必须绕过 500ms Windows 采样缓存重新读取 PID StartTime/CommandLine，
    // 防止缓存中旧 helper 的身份掩盖 PID 复用或对复用后的新进程发信号。
    const validated = await this.validateBootHelperState(parsed, true);
    if (validated.kind === 'corrupt') {
      throw new StorageError(
        'boot helper state 校验失败（字段损坏），保留 state 并 fail-closed',
        'storage_boot_helper_unavailable',
      );
    }
    if (validated.kind === 'valid') {
      try { process.kill(validated.pid, 'SIGTERM'); } catch { /* ignore */ }
      // 轮询用 OS pid 存活探测（无 PowerShell spawn）；决策点强制新鲜 StartTime 采样，
      // 避免 500ms 缓存掩盖 PID 复用或把 SIGKILL 发给复用后的新进程。
      const waitPidGone = async (attempts: number): Promise<boolean> => {
        for (let i = 0; i < attempts; i += 1) {
          await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
          if (!safeLockPidAlive(validated.pid)) return true;
        }
        return false;
      };
      let gone = await waitPidGone(20);
      if (!gone && !this.bootIdentityLive(validated.pid, validated.startTime, true)) gone = true;
      if (!gone) {
        try { process.kill(validated.pid, 'SIGKILL'); } catch { /* ignore */ }
        gone = await waitPidGone(40);
        if (!gone && !this.bootIdentityLive(validated.pid, validated.startTime, true)) gone = true;
      }
      if (!gone) {
        throw new DurableBatchError(
          'idempotency_authority_unavailable',
          '旧 boot helper 未能确认退出，保留 boot state 并 fail-closed',
          { pid: validated.pid },
          true,
        );
      }
    }
    // 明确身份不匹配：绝不杀未知/不匹配进程，仅清理旧 state；provider 不可用已由 validate 抛错保留 state。
    await this.clearBootState();
  }

  private waitChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
    return new Promise((resolvePromise) => {
      let done = false;
      const finish = (exited: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.off('exit', onExit);
        resolvePromise(exited);
      };
      const onExit = () => finish(true);
      child.once('exit', onExit);
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
    });
  }

  /** 终止 helper 并等待真实退出；返回 false 表示无法确认退出（调用方必须 fail-closed）。 */
  private async terminateChild(child: ChildProcess): Promise<boolean> {
    let exited = child.exitCode !== null || child.signalCode !== null;
    if (!exited) {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      exited = await this.waitChildExit(child, 500);
    }
    if (!exited) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      exited = await this.waitChildExit(child, 2000);
    }
    return exited;
  }

  private helperEnv(bootTokenHash: string): NodeJS.ProcessEnv {
    return {
      ...process.env,
      MEBULAR_BOOT_TOKEN_HASH: bootTokenHash,
    };
  }

  private async spawnBootHelper(
    bootToken: string,
    bootTokenHash: string,
    dbPath: string | null,
    session: WriteSession,
    timeoutMs: number,
  ): Promise<{ ok: true } | { ok: false; error: { code?: string; message: string } }> {
    // OS 进程表 provider 为 boot helper 身份校验/状态写入的启动 preflight 必需项。
    this.assertProcessTableProvider();
    const helperPath = this.resolveBootHelperPath();
    try {
      await stat(helperPath);
    } catch {
      return { ok: false, error: { code: 'storage_boot_helper_unavailable', message: `boot helper 不可读：${helperPath}` } };
    }
    let child: ChildProcess;
    try {
      const helperArgs = process.platform === 'win32' ? [`--boot-token-hash=${bootTokenHash}`] : [];
      child = fork(helperPath, helperArgs, {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: this.helperEnv(bootTokenHash),
        execArgv: process.execArgv.filter((arg) => !arg.startsWith('--input-type')
          && arg !== '--experimental-vm-modules'
          && !arg.startsWith('--inspect')),
      });
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'storage_boot_helper_unavailable',
          message: `无法启动 boot helper：${String((error as Error)?.message ?? error)}`,
        },
      };
    }
    try {
      if (typeof child.pid !== 'number') {
        throw new StorageError('boot helper fork 未返回 pid', 'storage_boot_helper_unavailable');
      }
      await this.writeBootState(child.pid, bootTokenHash, helperPath);
    } catch (error) {
      const exited = await this.terminateChild(child);
      if (exited) await this.clearBootState().catch(() => undefined);
      if (!exited) {
        throw new DurableBatchError(
          'storage_boot_helper_unavailable',
          'boot state 写入失败且 helper 未确认退出，保留 state 并 fail-closed',
          { pid: typeof child.pid === 'number' ? child.pid : null },
          false,
        );
      }
      const code = error instanceof StorageError && error.code === 'worker_identity_provider_unavailable'
        ? 'worker_identity_provider_unavailable'
        : 'storage_boot_helper_unavailable';
      throw new StorageError(
        `SQLite boot helper 状态写入失败：${String((error as Error)?.message ?? error)}`,
        code,
        error as Error,
      );
    }
    const renewTimer = setInterval(() => {
      try { session.renewProgress(); } catch { /* ignore */ }
    }, 2_000);
    renewTimer.unref?.();
    let result: { ok: true } | { ok: false; error: { code?: string; message: string } } | null = null;
    let spawnError: unknown = null;
    try {
      result = await new Promise<{ ok: true } | { ok: false; error: { code?: string; message: string } }>((resolvePromise) => {
        let settled = false;
        let timedOut = false;
        const finish = (value: { ok: true } | { ok: false; error: { code?: string; message: string } }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          child.removeAllListeners();
          resolvePromise(value);
        };
        const timeout = setTimeout(() => {
          timedOut = true;
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
          setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
            finish({ ok: false, error: { code: 'boot_helper_timeout', message: 'boot helper 超时' } });
          }, 300).unref?.();
        }, timeoutMs);
        timeout.unref?.();
        child.once('error', (error) => {
          finish({
            ok: false,
            error: {
              code: 'storage_boot_helper_unavailable',
              message: `boot helper 启动失败：${String((error as Error)?.message ?? error)}`,
            },
          });
        });
        child.once('exit', (code, signal) => {
          if (!settled) {
            finish({
              ok: false,
              error: {
                code: timedOut ? 'boot_helper_timeout' : 'storage_boot_helper_unavailable',
                message: timedOut
                  ? 'boot helper 超时'
                  : `boot helper 提前退出 code=${code} signal=${signal}`,
              },
            });
          }
        });
        child.on('message', (message: unknown) => {
          if (!message || typeof message !== 'object') return;
          const msg = message as Record<string, unknown>;
          if (msg.ready === true && typeof msg.protocol === 'number') {
            try { child.send({ type: 'ping', token: bootToken }); } catch { /* exit handler settles */ }
            return;
          }
          if (msg.ok === true && msg.protocol === 1) {
            if (!dbPath) {
              finish({ ok: true });
              return;
            }
            try { child.send({ type: 'run', token: bootToken, dbPath }); } catch { /* exit handler settles */ }
            return;
          }
          if (msg.ok === true && msg.integrity !== undefined) {
            if (msg.integrity === 'ok') finish({ ok: true });
            else {
              finish({
                ok: false,
                error: { code: 'sqlite_corrupt', message: `integrity_check: ${String(msg.integrity)}` },
              });
            }
            return;
          }
          if (msg.ok === false) {
            const err = (msg.error ?? {}) as { code?: string; message?: string };
            finish({
              ok: false,
              error: {
                ...(err.code ? { code: err.code } : {}),
                message: String(err.message ?? 'boot helper failed'),
              },
            });
          }
        });
      });
      if (result.ok) {
        try { child.send({ type: 'shutdown' }); } catch { /* ignore */ }
      }
    } catch (error) {
      spawnError = error;
    }
    clearInterval(renewTimer);
    const exited = await this.terminateChild(child);
    // 只有确认 helper 进程已退出后才清理 boot state；否则保留 state 且必须抛错 fail-closed。
    if (exited) {
      await this.clearBootState().catch(() => undefined);
    }
    if (!exited) {
      throw new DurableBatchError(
        'storage_boot_helper_unavailable',
        'boot helper 未能确认退出，保留 boot state 并 fail-closed',
        { pid: typeof child.pid === 'number' ? child.pid : null },
        false,
      );
    }
    if (spawnError) throw spawnError;
    return result!;
  }

  private async runBootHelper(dbPath: string, session: WriteSession): Promise<void> {
    // 先做 preflight（路径/协议 ping），缺文件明确 storage_boot_helper_unavailable
    const preflightToken = randomBytes(16).toString('hex');
    const preflightHash = sha256Hex(preflightToken);
    const pingResult = await this.spawnBootHelper(preflightToken, preflightHash, null, session, 10_000);
    if (!pingResult.ok) {
      const code = pingResult.error.code === 'worker_identity_provider_unavailable'
        ? 'worker_identity_provider_unavailable'
        : 'storage_boot_helper_unavailable';
      throw new StorageError(
        `SQLite boot helper 预检失败：${pingResult.error.message}`,
        code,
      );
    }
    const attempts = 2;
    let lastError: { code?: string; message: string } | null = null;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const token = randomBytes(16).toString('hex');
      const tokenHash = sha256Hex(token);
      const result = await this.spawnBootHelper(token, tokenHash, dbPath, session, this.bootHelperTimeoutMs);
      if (result.ok) return;
      lastError = result.error;
      if (result.error.code === 'storage_boot_helper_unavailable') {
        throw new StorageError(
          `SQLite boot helper 不可用：${result.error.message}`,
          'storage_boot_helper_unavailable',
        );
      }
      if (result.error.code === 'sqlite_corrupt'
        || result.error.code === 'injected corrupt'
        || /not a database|malformed|integrity_check|corrupt/i.test(result.error.message)) {
        throw new StorageError(
          `SQLite 损坏：${result.error.message}`,
          'STORAGE_SQLITE_CORRUPT',
        );
      }
      if (result.error.code !== 'boot_helper_timeout') {
        throw new StorageError(
          `SQLite boot helper 失败：${result.error.message}`,
          'idempotency_authority_unavailable',
        );
      }
    }
    throw new DurableBatchError(
      'idempotency_authority_unavailable',
      `SQLite boot helper 超时：${lastError?.message ?? 'unknown'}`,
      undefined,
      true,
    );
  }

  override async migrateSchema(permit: WritePermit): Promise<void> {
    this.assertOpenForView();
    this.coordinator.assertWriteLocked(permit);
    const schemaGuardPath = `${this.filePath}.schema.guard`;
    let guard: SafeLockHandle;
    try {
      guard = await acquireSafeLock(schemaGuardPath, {
        ownerToken: `schema_guard_${randomUUID()}`,
        kind: 'schema-guard',
        now: this.nowFn(),
        pid: process.pid,
      }, { timeoutMs: 5_000, pollMs: 10 });
    } catch (error) {
      if (error instanceof SafeLockError) {
        if (error.code === 'SAFE_LOCK_UNSUPPORTED') {
          throw new StorageError(error.message, 'SAFE_LOCK_UNSUPPORTED');
        }
        throw new DurableBatchError('STORAGE_BUSY', '获取 schema.guard 超时', undefined, true);
      }
      throw error;
    }
    try {
      await guard.assertHeld();
      // 并发首开：重新检查/注销旧 helper
      const existingStat = await stat(this.filePath).catch(() => null);
      await this.killStaleBootHelper();
      if (existingStat && existingStat.size > 0) {
        await this.runBootHelper(this.filePath, permit.session);
      }
      // 关闭旧写连接与只读池连接（WAL recovery/migration 后不复用旧 fd/snapshot）
      this.closeWriteDb();
      await this.readPool.resetIdle();
      const DatabaseSync = this.dbModule?.DatabaseSync;
      if (typeof DatabaseSync !== 'function') {
        throw new StorageError('SQLite 不可用', ErrorCodes.STORAGE_SQLITE_NOT_AVAILABLE);
      }
      await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 }).catch(() => undefined);
      const db = new DatabaseSync(this.filePath);
      this.writeDb = db;
      try {
        // PRAGMA 必须在事务外/BEGIN 前
        db.exec('PRAGMA busy_timeout=5000;');
        db.exec('PRAGMA journal_mode=WAL;');
        db.exec('PRAGMA synchronous=FULL;');
        db.exec('BEGIN IMMEDIATE');
        try {
          db.exec(
            'CREATE TABLE IF NOT EXISTS nodes (id TEXT PRIMARY KEY, payload TEXT NOT NULL, namespace TEXT);' +
            'CREATE TABLE IF NOT EXISTS edges (id TEXT PRIMARY KEY, payload TEXT NOT NULL);' +
            'CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, payload TEXT NOT NULL, timestamp INTEGER, namespace TEXT);' +
            'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
          );
          const nodeCols = this.tableColumns(db, 'nodes');
          if (!nodeCols.has('namespace')) db.exec('ALTER TABLE nodes ADD COLUMN namespace TEXT;');
          const eventCols = this.tableColumns(db, 'events');
          if (!eventCols.has('namespace')) db.exec('ALTER TABLE events ADD COLUMN namespace TEXT;');
          db.exec(
            'CREATE INDEX IF NOT EXISTS idx_nodes_namespace ON nodes(namespace);' +
            'CREATE INDEX IF NOT EXISTS idx_events_namespace ON events(namespace);',
          );
          // 初始化 meta KV（仅缺失键补默认，保留既有值）
          const defaults = defaultSqliteMeta();
          for (const [key, value] of defaults) {
            db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)').run(key, canonicalJson(value));
          }
          // 确保 schema engine 对齐（旧 schema 值保留 formatVersion/logicalVersion，engine 标 sqlite）
          const schemaRow = db.prepare("SELECT value FROM meta WHERE key='schema'").get() as { value?: string } | undefined;
          if (schemaRow?.value) {
            try {
              const parsed = JSON.parse(schemaRow.value) as Record<string, unknown>;
              if (parsed.formatVersion !== 2 || parsed.logicalVersion !== 1 || parsed.engine !== 'sqlite') {
                db.prepare("UPDATE meta SET value=? WHERE key='schema'").run(canonicalJson({
                  ...parsed,
                  formatVersion: 2,
                  engine: 'sqlite',
                  logicalVersion: 1,
                }));
              }
            } catch {
              db.prepare("UPDATE meta SET value=? WHERE key='schema'").run(canonicalJson({
                formatVersion: 2,
                engine: 'sqlite',
                logicalVersion: 1,
              }));
            }
          }
          db.exec('PRAGMA user_version = 1;');
          db.exec('COMMIT');
        } catch (error) {
          try { db.exec('ROLLBACK'); } catch { /* ignore */ }
          throw error;
        }
      } catch (error) {
        this.closeWriteDb();
        if (error instanceof StorageError || error instanceof DurableBatchError) throw error;
        if (isSqliteBusy(error)) {
          throw new DurableBatchError('STORAGE_BUSY', 'SQLite migrateSchema 忙', undefined, true);
        }
        throw new StorageError(
          `SQLite migrateSchema 失败：${sqliteErrorInfo(error).message}`,
          ErrorCodes.STORAGE_SQLITE_FAILED,
          error as Error,
        );
      }
      await chmod(this.filePath, 0o600).catch(() => undefined);
      // 重新只读 inspect / 加载视图 / 刷新只读池
      const inspection = await SqliteStorage.inspect(this.filePath, { provider: this.moduleProvider });
      this.lastInspection = inspection;
      if (inspection.state !== 'ready') {
        throw new StorageError(
          `SQLite schema 迁移后校验未通过：${inspection.state}${inspection.reason ? ` (${inspection.reason})` : ''}`,
          ErrorCodes.STORAGE_INIT_FAILED,
        );
      }
      this.schemaState = 'ready';
      await this.readPool.resetIdle();
      await this.loadViewInitialReadOnly();
      this.viewInitialized = true;
      await guard.assertHeld();
    } finally {
      await guard.release().catch(() => false);
    }
  }

  override async compact(permit: WritePermit): Promise<void> {
    this.assertOpenForView();
    await this.coordinator.runAuthorizedTransaction(permit, async (txn) => {
      await this.ensureFreshViewInternal({ mode: 'read' });
      const now = this.nowFn();
      const workingMeta = cloneMetaMap(this.state.meta);
      const removed = this.cleanupExpiredMeta(workingMeta, now);
      const newEpoch = this.metaNumber(workingMeta, 'storageWriteEpoch', 0) + 1;
      workingMeta.set('storageWriteEpoch', newEpoch);
      const measured = this.measureMeta(workingMeta);
      if (measured.totalBytes > MAX_DURABLE_META_BYTES
        || measured.progressCount > MAX_PROGRESS_COUNT
        || measured.progressBytes > MAX_PROGRESS_BYTES) {
        throw new DurableBatchError('COMPACT_META_TOO_LARGE', 'SQLite compact meta 超限', {
          bytes: measured.totalBytes,
          limit: MAX_DURABLE_META_BYTES,
        });
      }
      const metaEntries = metaToObject(workingMeta);
      const plan: DurableCommitPlan = {
        ops: [{ op: 'meta', entries: metaEntries, ...(removed.length > 0 ? { remove: removed } : {}) }],
        metaEntries,
        metaRemoved: removed,
        epoch: newEpoch,
        operations: 0,
        result: { status: 'committed', storageWriteEpoch: newEpoch },
        newClock: {},
        localEvents: [],
        exactEvents: [],
        changed: true,
      };
      await txn.commit(async () => {
        this.coordinator.markCommitPhase(permit.session, 'committing');
        await this.persistDurableCommit(plan);
        this.applyOpsToState(plan.ops);
        this.afterDurableCommit(plan);
      });
    });
  }

  async getInspection(): Promise<SqliteInspection> {
    return this.lastInspection;
  }

  override async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closeWriteDb();
    await this.readPool.closeAll().catch(() => undefined);
    this.coordinator.unbindAdapter(this);
  }
}

/** 独立只读 inspect（不创建文件/不 DDL/不 PRAGMA WAL）。 */
export async function inspectSqliteStorage(
  filePath: string,
  options: { provider?: SqliteModuleProvider } = {},
): Promise<SqliteInspection> {
  return SqliteStorage.inspect(resolve(filePath), options);
}
