// 测试专用兼容层（仅为 AB 迁移前的既有单测提供隐式单步授权包装）。
//
// 生产代码仍严格要求显式 WritePermit：本模块只由旧测试文件显式 import，
// 通过包装原型方法在缺省 permit 时用同一 coordinator.withWriteLock 单步执行，
// 以便旧用例继续验证既有读写语义；AB 契约/负向测试不导入本模块。

import { GraphStore } from '../../src/core/GraphStore.js';
import { EventLog } from '../../src/eventlog/EventLog.js';
import { MemoryStorage } from '../../src/storage/MemoryStorage.js';
import { SqliteStorage } from '../../src/storage/SqliteStorage.js';
import { JsonFileStorage } from '../../src/storage/JsonFileStorage.js';
import { applyRemoteEvent as originalApplyRemoteEvent } from '../../src/sync/apply.js';

type AnyFn = (...args: any[]) => any;

function looksLikePermit(value: unknown): boolean {
  return Boolean(value && typeof value === 'object'
    && typeof (value as { token?: unknown }).token === 'string'
    && (value as { coordinator?: unknown }).coordinator
    && (value as { session?: unknown }).session);
}

function wrapMethod(proto: any, name: string, permitIndex: number): void {
  const original = proto[name] as AnyFn | undefined;
  if (typeof original !== 'function' || (original as { __legacyWriteWrapped?: boolean }).__legacyWriteWrapped) return;
  const wrapped = function wrappedLegacyWrite(this: any, ...args: any[]): any {
    const permit = args.length > permitIndex ? args[permitIndex] : undefined;
    if (looksLikePermit(permit)) return original.apply(this, args);
    const coordinator = typeof this?.getCoordinator === 'function'
      ? this.getCoordinator()
      : (this?.coordinator ?? this?.mebular?.storage?.getCoordinator?.());
    if (!coordinator || typeof coordinator.withWriteLock !== 'function') {
      return original.apply(this, args);
    }
    return coordinator.withWriteLock(async (session: any) => {
      const next = args.slice();
      while (next.length < permitIndex) next.push(undefined);
      next[permitIndex] = session.permit;
      return original.apply(this, next);
    });
  };
  (wrapped as { __legacyWriteWrapped?: boolean }).__legacyWriteWrapped = true;
  proto[name] = wrapped;
}

// GraphStore 写面
wrapMethod(GraphStore.prototype, 'createNode', 4);
wrapMethod(GraphStore.prototype, 'updateNode', 2);
wrapMethod(GraphStore.prototype, 'updateNodeValidity', 4);
wrapMethod(GraphStore.prototype, 'deleteNode', 1);
wrapMethod(GraphStore.prototype, 'createEdge', 5);
wrapMethod(GraphStore.prototype, 'updateEdge', 2);
wrapMethod(GraphStore.prototype, 'deleteEdge', 1);
wrapMethod(GraphStore.prototype, 'addTag', 2);
wrapMethod(GraphStore.prototype, 'removeTag', 2);
wrapMethod(GraphStore.prototype, 'batchAddNodes', 1);
wrapMethod(GraphStore.prototype, 'batchAddEdges', 1);

// EventLog 写面
wrapMethod(EventLog.prototype, 'append', 1);
wrapMethod(EventLog.prototype, 'appendRemote', 1);

// StorageAdapter 写原语（MemoryStorage 方法被子类继承）
wrapMethod(MemoryStorage.prototype, 'putNode', 1);
wrapMethod(MemoryStorage.prototype, 'deleteNode', 1);
wrapMethod(MemoryStorage.prototype, 'putEdge', 1);
wrapMethod(MemoryStorage.prototype, 'deleteEdge', 1);
wrapMethod(MemoryStorage.prototype, 'putEvent', 1);
wrapMethod(MemoryStorage.prototype, 'deleteEvent', 1);
wrapMethod(MemoryStorage.prototype, 'commitDurableBatch', 1);
wrapMethod(MemoryStorage.prototype, 'commitInternalObject', 1);
wrapMethod(MemoryStorage.prototype, 'compact', 0);
wrapMethod(JsonFileStorage.prototype, 'compact', 0);
wrapMethod(SqliteStorage.prototype, 'compact', 0);

// 旧 SQLite 单测把 open() 当作自动建表；AB 后普通 open 只读 inspect，
// schema bootstrap 必须显式 withBootWriteLock + migrateSchema。测试兼容层在 importer 内补做。
const originalSqliteOpen: (...args: any[]) => Promise<any> = (SqliteStorage.open as any).bind(SqliteStorage);
(SqliteStorage as any).open = async function legacySqliteOpen(...args: any[]): Promise<any> {
  const storage = await originalSqliteOpen(...args);
  const state = (storage as any).schemaState;
  if (state === 'needs_migration' || state === 'empty' || state === 'absent' || state === 'needs_boot_recovery') {
    try {
      await storage.getCoordinator().withBootWriteLock(async (session: any) => {
        await storage.migrateSchema(session.permit);
      }, { mode: 'progress' });
    } catch (error) {
      await storage.close().catch(() => undefined);
      throw error;
    }
  }
  return storage;
};

export async function legacyApplyRemoteEvent(storage: any, event: any, permit?: any): Promise<any> {
  if (looksLikePermit(permit)) return originalApplyRemoteEvent(storage, event, permit);
  const coordinator = typeof storage?.getCoordinator === 'function' ? storage.getCoordinator() : storage?.coordinator;
  if (!coordinator || typeof coordinator.withWriteLock !== 'function') return originalApplyRemoteEvent(storage, event, permit);
  return coordinator.withWriteLock((session: any) => originalApplyRemoteEvent(storage, event, session.permit));
}

/** 旧测试显式包装：在测试进程中为单次 MemoryService/MemoryStore 写调用获取 LCK-4 permit（不在生产路径/负向 AB 测试使用）。 */
export async function withLegacyPermit<T>(
  target: any,
  fn: (permit: any) => Promise<T>,
): Promise<T> {
  const coordinator = typeof target?.getCoordinator === 'function'
    ? target.getCoordinator()
    : (target?.coordinator
      ?? target?.mebular?.storage?.getCoordinator?.()
      ?? target?.getGraph?.().getCoordinator?.());
  if (!coordinator || typeof coordinator.withWriteLock !== 'function') {
    throw new Error('legacy-write-compat: StorageWriteCoordinator 不可用');
  }
  return coordinator.withWriteLock((session: any) => fn(session.permit));
}
