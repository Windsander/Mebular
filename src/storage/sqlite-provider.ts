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
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

export type SqliteProviderName = 'better-sqlite3' | 'node:sqlite';

export interface SqliteProviderResolution {
  module: SqliteModuleLike | null;
  provider: SqliteProviderName | null;
}

/**
 * 通过 V8 structured CallSite（而非 Error.stack 文本正则）获取本模块真实路径；
 * CallSite.getFileName 在 Windows 盘符、空格/括号路径下均返回原始路径。
 */
export function providerModulePath(): string | null {
  const original = Error.prepareStackTrace;
  try {
    const holder = new Error();
    Error.captureStackTrace(holder);
    Error.prepareStackTrace = (_error, frames) => frames;
    const frames = holder.stack as unknown;
    if (!Array.isArray(frames)) return null;
    for (const frame of frames as NodeJS.CallSite[]) {
      const raw = typeof frame.getFileName === 'function' ? frame.getFileName() : null;
      if (typeof raw !== 'string' || raw.length === 0) continue;
      const file = raw.startsWith('file://') ? fileURLToPath(raw) : raw;
      if (/sqlite-provider\.(?:ts|js|mjs)$/i.test(file)) return file;
    }
  } catch {
    // stack/callsite 不可用时走 argv/cwd 候选
  } finally {
    Error.prepareStackTrace = original;
  }
  return null;
}

function requireBaseCandidates(modulePath: string | null): string[] {
  const bases: string[] = [];
  if (typeof modulePath === 'string' && modulePath.length > 0) bases.push(modulePath);
  for (const arg of process.argv.slice(0, 2)) {
    if (typeof arg === 'string' && arg.length > 0) bases.push(resolve(arg));
  }
  bases.push(join(process.cwd(), 'package.json'));
  return [...new Set(bases)];
}

/** 从指定文件路径（模块文件或解析基准）加载并真实探测 better-sqlite3。 */
export function loadBetterSqlite3ModuleFrom(modulePath: string | null): SqliteModuleLike | null {
  for (const base of requireBaseCandidates(modulePath)) {
    try {
      const require = createRequire(resolve(base));
      const loaded = require('better-sqlite3') as
        | BetterDatabaseConstructor
        | { default?: BetterDatabaseConstructor; Database?: BetterDatabaseConstructor };
      const Database = typeof loaded === 'function'
        ? loaded
        : (typeof loaded?.default === 'function'
          ? loaded.default
          : (typeof loaded?.Database === 'function' ? loaded.Database : null));
      if (typeof Database !== 'function') continue;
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
      // 继续下一个解析基准（不同运行时布局/节点安装位置）
    }
  }
  return null;
}

/** 尝试加载可选的 better-sqlite3；缺失、ABI 不匹配或损坏时返回 null（不抛）。 */
export function loadBetterSqlite3Module(): SqliteModuleLike | null {
  return loadBetterSqlite3ModuleFrom(providerModulePath());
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

/**
 * 解析实际使用的 provider（可注入 loader 便于测试回退决策）：
 * better-sqlite3 优先；失败/ABI 不匹配时回退 node:sqlite（仍算 SQLite 模式，状态暴露 provider）；
 * 两者都不可用才返回 provider=null（调用方进入 L1-only 披露）。
 */
export function resolveSqliteModuleProvider(loaders: {
  loadBetter?: () => SqliteModuleLike | null;
  loadNode?: () => SqliteModuleLike | null;
} = {}): SqliteProviderResolution {
  const better = (loaders.loadBetter ?? loadBetterSqlite3Module)();
  if (better?.DatabaseSync) return { module: better, provider: 'better-sqlite3' };
  const node = (loaders.loadNode ?? loadNodeSqliteModule)();
  if (node?.DatabaseSync) return { module: node, provider: 'node:sqlite' };
  return { module: null, provider: null };
}

/** 默认 provider：better-sqlite3 优先，node:sqlite 回退。 */
export function defaultSqliteModuleProvider(): SqliteModuleLike | null {
  return resolveSqliteModuleProvider().module;
}

export function defaultSqliteProviderName(): SqliteProviderName | null {
  return resolveSqliteModuleProvider().provider;
}
