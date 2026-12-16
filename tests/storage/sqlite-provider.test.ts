// AB/D：统一原生 SQLite provider（better-sqlite3 优先，node:sqlite 回退）接口契约。

import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultSqliteModuleProvider,
  defaultSqliteProviderName,
  loadBetterSqlite3Module,
  loadBetterSqlite3ModuleFrom,
  loadNodeSqliteModule,
  providerModulePath,
  resolveSqliteModuleProvider,
  type SqliteDatabaseLike,
} from '../../src/storage/sqlite-provider.js';
import { IdempotencyL2Store, type L2OpenOptions } from '../../src/storage/IdempotencyL2.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

function exercise(providerName: string, db: SqliteDatabaseLike): void {
  db.exec('PRAGMA busy_timeout=5000;');
  db.exec('CREATE TABLE t(a TEXT PRIMARY KEY, b INTEGER)');
  db.prepare('INSERT INTO t(a, b) VALUES(?, ?)').run('x', 1);
  expect(db.prepare('SELECT b FROM t WHERE a = ?').get('x')).toMatchObject({ b: 1 });
  const integrity = db.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>;
  expect(integrity).toHaveLength(1);
  expect(Object.values(integrity[0]!)[0]).toBe('ok');
  const pageCount = db.prepare('PRAGMA page_count').get() as Record<string, unknown>;
  expect(Number(Object.values(pageCount)[0])).toBeGreaterThan(0);
  expect(providerName).toBeTruthy();
}

describe('sqlite-provider', () => {
  it('默认 provider 至少提供一种原生 SQLite（better-sqlite3 或 node:sqlite）且 API 契约一致', () => {
    const module = defaultSqliteModuleProvider();
    const DatabaseSync = module?.DatabaseSync;
    expect(DatabaseSync).toBeDefined();
    if (!DatabaseSync) return;
    const db = new DatabaseSync(':memory:');
    try {
      exercise('default', db);
    } finally {
      db.close();
    }
  });

  it('解析 provider 名称并暴露回退决策：better-sqlite3 失败→node:sqlite；都不可用→null', () => {
    const node = loadNodeSqliteModule();
    expect(node?.DatabaseSync).toBeDefined();
    const fallback = resolveSqliteModuleProvider({ loadBetter: () => null, loadNode: () => node });
    expect(fallback.provider).toBe('node:sqlite');
    expect(fallback.module).toBe(node);
    const none = resolveSqliteModuleProvider({ loadBetter: () => null, loadNode: () => null });
    expect(none).toMatchObject({ module: null, provider: null });
    const name = defaultSqliteProviderName();
    expect(['better-sqlite3', 'node:sqlite']).toContain(name);
    expect(providerModulePath()).toMatch(/sqlite-provider\.(?:ts|js|mjs)$/);
  });

  it('provider 路径解析支持含空格/括号目录（structured CallSite + createRequire）', async () => {
    const better = loadBetterSqlite3Module();
    if (!better?.DatabaseSync) {
      // 当前进程 ABI 与本地 better-sqlite3 不匹配（如 Electron RUN_AS_NODE 24 对应 Node 26 预编译包）。
      expect(loadNodeSqliteModule()?.DatabaseSync).toBeDefined();
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), 'mebular-sqlite-provider-'));
    dirs.push(dir);
    const weirdDir = join(dir, 'dir with space (paren)');
    await mkdir(join(weirdDir, 'node_modules'), { recursive: true });
    await symlink(join(process.cwd(), 'node_modules', 'better-sqlite3'), join(weirdDir, 'node_modules', 'better-sqlite3'), 'dir');
    const loaded = loadBetterSqlite3ModuleFrom(join(weirdDir, 'entry.js'));
    const DatabaseSync = loaded?.DatabaseSync;
    expect(DatabaseSync).toBeDefined();
    if (!DatabaseSync) return;
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('SELECT 1');
    } finally {
      db.close();
    }
  });

  it('L2 打开失败保留 native_module_unavailable 等具体 reason 码（不被泛化吞掉）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mebular-sqlite-provider-l2-'));
    dirs.push(dir);
    await expect(IdempotencyL2Store.open({
      home: dir,
      provider: () => null,
    })).rejects.toMatchObject({ code: 'native_module_unavailable' });
    const throwingProvider = (() => ({
      DatabaseSync: class {
        constructor() {
          throw Object.assign(new Error('lock unsupported'), { code: 'SAFE_LOCK_UNSUPPORTED' });
        }
      },
    })) as unknown as NonNullable<L2OpenOptions['provider']>;
    await expect(IdempotencyL2Store.open({
      home: dir,
      provider: throwingProvider,
    })).rejects.toMatchObject({ code: 'SAFE_LOCK_UNSUPPORTED' });
  });

  it('better-sqlite3 可用时兼容包装支持读写与只读文件连接', async () => {
    const better = loadBetterSqlite3Module();
    if (!better?.DatabaseSync) {
      // 平台/安装省略 optional 原生依赖时回退 node:sqlite；默认 provider 用例仍覆盖 SQLite。
      expect(loadNodeSqliteModule()?.DatabaseSync).toBeDefined();
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), 'mebular-sqlite-provider-'));
    dirs.push(dir);
    const file = join(dir, 'compat.sqlite');
    const writer = new better.DatabaseSync(file);
    try {
      writer.exec('PRAGMA journal_mode=WAL;');
      writer.exec('PRAGMA synchronous=NORMAL;');
      exercise('better-sqlite3', writer);
    } finally {
      writer.close();
    }
    const reader = new better.DatabaseSync(file, { readOnly: true });
    try {
      reader.exec('PRAGMA query_only=ON;');
      expect(reader.prepare('SELECT b FROM t WHERE a = ?').get('x')).toMatchObject({ b: 1 });
      reader.exec('BEGIN DEFERRED');
      reader.exec('ROLLBACK');
    } finally {
      reader.close();
    }
  });
});
