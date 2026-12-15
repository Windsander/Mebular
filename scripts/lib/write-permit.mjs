// 为脚本/夹具中的直接 graph 写入显式获取 LCK-4 permit（仅脚本/测试工具使用，不进入生产写路径）。
export async function withWritePermit(app, fn, { mode = 'default', inactivityMs = 30_000 } = {}) {
  const coordinator = app?.storage?.getCoordinator?.();
  if (!coordinator || typeof coordinator.withWriteLock !== 'function') {
    throw new Error('withWritePermit: app.storage.getCoordinator 不可用');
  }
  if (mode === 'progress') {
    return coordinator.withWriteLock((session) => fn(session.permit, session), { mode: 'progress', inactivityMs });
  }
  return coordinator.withWriteLock((session) => fn(session.permit, session));
}
