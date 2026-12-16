// 原生 SQLite provider（AB/D §2.5/§7.2）
//
// 统一 AB 存储适配器与 L2 的 SQLite 模块来源：
//   1. 优先加载可选的 better-sqlite3（Electron 打包 D gate 探测的 ABI 146 原生模块）；
//   2. 不可用时回退 Node 内置 node:sqlite；
//   3. 两者都不可用返回 null，调用方按 L2 不可用 / L1-only 披露降级。
//
// better-sqlite3 与 node:sqlite 的 DatabaseSync API 形状不同，这里做最小兼容包装：
// 只转换构造 options、prepare().run/get/all 参数与 close/exec，不改变 SQL 语义。

import { createRequire } from 'node:module';
import { join } from 'node:path';

export interface SqliteStatementLike {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

export type SqliteModuleLike = {
  DatabaseSync?: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabaseLike;
};

export type SqliteModuleProvider = () => SqliteModuleLike | null;

interface BetterStatementLike {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface BetterDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): BetterStatementLike;
  close(): void;
  pragma?(sql: string): unknown;
}

type BetterDatabaseConstructor = new (
  path: string,
  options?: { readonly?: boolean; fileMustExist?: boolean },
) => BetterDatabaseLike;

function normalizeBetterParams(params: unknown[]): unknown[] {
  return params.map((value) => {
    if (value === undefined) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    return value;
  });
}

function wrapBetterSqliteDatabase(Database: BetterDatabaseConstructor): NonNullable<SqliteModuleLike['DatabaseSync']> {
  return class BetterSqliteDatabaseCompat implements SqliteDatabaseLike {
    private readonly db: BetterDatabaseLike;

    constructor(filePath: string, options?: { readOnly?: boolean }) {
      this.db = options?.readOnly
        ? new Database(filePath, { readonly: true, fileMustExist: true })
        : new Database(filePath);
    }

    exec(sql: string): void {
      this.db.exec(sql);
    }

    prepare(sql: string): SqliteStatementLike {
      const statement = this.db.prepare(sql);
      return {
        run: (...params: unknown[]) => statement.run(...normalizeBetterParams(params)),
        get: (...params: unknown[]) => statement.get(...normalizeBetterParams(params)),
        all: (...params: unknown[]) => statement.all(...normalizeBetterParams(params)),
      };
    }

    close(): void {
      this.db.close();
    }
  };
}

function providerModulePath(): string | null {
  try {
    const stack = new Error().stack ?? '';
    for (const line of stack.split('\n')) {
      const match = /(?:file:\/\/)?(\/[^():\s]+\.(?:ts|js|mjs))(?::\d+:\d+)?/.exec(line);
      if (!match) continue;
      if (/sqlite-provider\.(?:ts|js|mjs)$/.test(match[1]!)) return match[1]!;
    }
  } catch {
    // ignore stack unavailable
  }
  return null;
}

/** 尝试加载可选的 better-sqlite3；缺失、ABI 不匹配或损坏时返回 null（不抛）。 */
export function loadBetterSqlite3Module(): SqliteModuleLike | null {
  try {
    const require = createRequire(providerModulePath() ?? join(process.cwd(), 'package.json'));
    const loaded = require('better-sqlite3') as
      | BetterDatabaseConstructor
      | { default?: BetterDatabaseConstructor; Database?: BetterDatabaseConstructor };
    const Database = typeof loaded === 'function'
      ? loaded
      : (typeof loaded?.default === 'function'
        ? loaded.default
        : (typeof loaded?.Database === 'function' ? loaded.Database : null));
    if (typeof Database !== 'function') return null;
    const DatabaseSync = wrapBetterSqliteDatabase(Database);
    // 仅 require JS 入口不能发现 ABI mismatch（.node 在 new Database 时才 dlopen）；
    // 这里真实打开 :memory: 探测，失败则回退 node:sqlite / 由上层进入 L1-only 披露。
    const probe = new DatabaseSync(':memory:');
    try {
      probe.prepare('SELECT 1').get();
    } finally {
      probe.close();
    }
    return { DatabaseSync };
  } catch {
    return null;
  }
}

/** Node 内置 node:sqlite（Node ≥ 22.5 / Electron 42 自带 Node 24）。 */
export function loadNodeSqliteModule(): SqliteModuleLike | null {
  const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof getBuiltin !== 'function') return null;
  try {
    return (getBuiltin('node:sqlite') as SqliteModuleLike | undefined) ?? null;
  } catch {
    return null;
  }
}

/** 默认 provider：better-sqlite3 优先，node:sqlite 回退。 */
export function defaultSqliteModuleProvider(): SqliteModuleLike | null {
  return loadBetterSqlite3Module() ?? loadNodeSqliteModule();
}
