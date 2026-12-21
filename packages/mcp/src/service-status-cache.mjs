// 只读服务状态探测的有界 TTL 缓存（#417）。
//
// 背景：Windows 上每个 /admin/api/service 请求会触发 schtasks /Query；Console 3s 轮询
// 与 SSE status（~2.5s）会重复触发。探测本身已走 windowsHide，这里再通过短 TTL + 单飞
// 降低子进程频率，并用显式失效保证安装/卸载/重启后的状态新鲜度。
//
// 约束：
//  - 纯内存、有界（maxEntries），不缓存写入/动作结果，不落盘，不新增敏感字段；
//  - 仅缓存 loader 成功返回的值；失败由调用方处理（不进入缓存）；
//  - invalidate() 递增 epoch 并清空在途表：失效前已启动的探测完成时不会回填旧状态。

export const SERVICE_STATUS_CACHE_TTL_MS = 2000;
export const SERVICE_STATUS_CACHE_MAX_ENTRIES = 8;

export function createServiceStatusCache({
  ttlMs = SERVICE_STATUS_CACHE_TTL_MS,
  maxEntries = SERVICE_STATUS_CACHE_MAX_ENTRIES,
  now = Date.now,
} = {}) {
  const ttl = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : SERVICE_STATUS_CACHE_TTL_MS;
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : SERVICE_STATUS_CACHE_MAX_ENTRIES;
  const entries = new Map();
  const inflight = new Map();
  let epoch = 0;
  let nextId = 0;

  const prune = () => {
    const current = now();
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= current) entries.delete(key);
    }
    while (entries.size > limit) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  };

  const get = (key) => {
    if (ttl <= 0) return undefined;
    const entry = entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= now()) {
      entries.delete(key);
      return undefined;
    }
    return entry.value;
  };

  const set = (key, value, startedEpoch) => {
    if (ttl <= 0 || startedEpoch !== epoch) return;
    entries.delete(key);
    entries.set(key, { expiresAt: now() + ttl, value });
    prune();
  };

  const load = (key, loader, { refresh = false } = {}) => {
    if (typeof loader !== 'function') {
      return Promise.reject(new TypeError('service status cache loader must be a function'));
    }
    if (!refresh) {
      const hit = get(key);
      if (hit !== undefined) return Promise.resolve(hit);
      const pending = inflight.get(key);
      if (pending !== undefined) return pending.promise;
    } else {
      // 显式刷新：丢弃旧缓存，避免刷新在途时其它请求继续读旧值。
      entries.delete(key);
    }
    const id = ++nextId;
    const startedEpoch = epoch;
    const promise = Promise.resolve()
      .then(loader)
      .then((value) => {
        if (inflight.get(key)?.id === id) {
          set(key, value, startedEpoch);
        }
        return value;
      })
      .finally(() => {
        if (inflight.get(key)?.id === id) inflight.delete(key);
      });
    inflight.set(key, { id, promise });
    return promise;
  };

  const invalidate = () => {
    epoch += 1;
    entries.clear();
    inflight.clear();
  };

  return {
    load,
    invalidate,
    clear: invalidate,
    get size() {
      prune();
      return entries.size;
    },
    ttlMs: ttl,
    maxEntries: limit,
  };
}

export const serviceStatusCache = createServiceStatusCache();

/** 服务安装/卸载/重启动作后调用，确保后续读取不复用动作前状态。 */
export function invalidateServiceStatusCache() {
  serviceStatusCache.invalidate();
}
