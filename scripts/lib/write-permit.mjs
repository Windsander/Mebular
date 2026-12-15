// 为脚本/夹具中的直接 graph 写入显式获取 LCK-4 permit（仅脚本/测试工具使用，不进入生产写路径）。
export async function withWritePermit(app, fn) {
  const coordinator = app?.storage?.getCoordinator?.();
  if (!coordinator || typeof coordinator.withWriteLock !== 'function') {
    throw new Error('withWritePermit: app.storage.getCoordinator 不可用');
  }
  return coordinator.withWriteLock((session) => fn(session.permit));
}
