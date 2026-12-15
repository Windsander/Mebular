// 测试专用兼容层（仅为 AB 迁移前的白名单旧单测提供显式 opt-in 原型包装）。
//
// 导入本模块没有任何副作用；必须显式调用 installLegacyWriteCompat() 才会安装
// GraphStore/EventLog/Storage/SQLite.open 的缺省 permit 兼容包装。新测试、AB 负向
// 测试与 acceptance 不得调用 installer，仅从 side-effect-free legacy-permit 获取 helper。

import { GraphStore } from '../../src/core/GraphStore.js';
import { EventLog } from '../../src/eventlog/EventLog.js';
import { MemoryStorage } from '../../src/storage/MemoryStorage.js';
import { SqliteStorage } from '../../src/storage/SqliteStorage.js';
import { JsonFileStorage } from '../../src/storage/JsonFileStorage.js';
import { looksLikePermit } from './legacy-permit.js';

export { looksLikePermit, legacyApplyRemoteEvent, withLegacyPermit } from './legacy-permit.js';

type AnyFn = (...args: any[]) => any;

let installed = false;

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

/** 显式 opt-in：由旧白名单测试套件在文件顶层调用；重复调用幂等。 */
export function installLegacyWriteCompat(): void {
  if (installed) return;
  installed = true;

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
  // schema bootstrap 必须显式 withBootWriteLock + migrateSchema。测试兼容层在 installer 内补做。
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
}
