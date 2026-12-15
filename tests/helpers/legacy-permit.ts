// Side-effect-free 旧测试 permit 兼容助手（仅显式调用；不修改任何原型/全局状态）。
// 新测试/acceptance 可以 import 本模块获得单次 LCK-4 permit 包装，但绝不安装 legacy 原型 monkey-patch。

import { applyRemoteEvent as originalApplyRemoteEvent } from '../../src/sync/apply.js';

export function looksLikePermit(value: unknown): boolean {
  return Boolean(value && typeof value === 'object'
    && typeof (value as { token?: unknown }).token === 'string'
    && (value as { coordinator?: unknown }).coordinator
    && (value as { session?: unknown }).session);
}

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
    throw new Error('legacy-permit: StorageWriteCoordinator 不可用');
  }
  return coordinator.withWriteLock((session: any) => fn(session.permit));
}
