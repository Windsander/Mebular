// AB/D：统一原生 SQLite provider（better-sqlite3 优先，node:sqlite 回退）接口契约。

import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultSqliteModuleProvider,
  loadBetterSqlite3Module,
  loadNodeSqliteModule,
  type SqliteDatabaseLike,
} from '../../src/storage/sqlite-provider.js';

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
