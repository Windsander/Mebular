// 0.3 详情保留维护：MCP daemon 启动后扫描过期 DetailRecord。
//
// - 启动即跑一次，此后每 24h 一次；timer.unref，不拖住宿主退出。
// - 只调用 MemoryService.pruneExpiredDetails()：复用图 + 事件日志，不做第二套存储/同步。
// - 失败只记录到 status 并打一行日志；绝不阻断 MCP READY 或后续定时任务。
// - 同一进程内热切换 service 时复用同一个 timer/状态；当天已成功跑过则跳过重复扫描。

const DAY_MS = 24 * 60 * 60 * 1000;

function dayKey(at) {
  const date = new Date(at);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function errorCode(error) {
  return typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'ERROR';
}

function safeErrorMessage(error) {
  return String(error?.message ?? error ?? 'detail maintenance failed')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, '[redacted]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[redacted]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[redacted]')
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization)\b(\s*[:=]\s*)(["']?)[^\s"',;]{4,}\3/gi, '$1$2$3[redacted]$3')
    .slice(0, 512);
}

/**
 * @param {{
 *   getService: () => ({
 *     pruneExpiredDetails?: (options?: { now?: number; onBatchCommitted?: () => void }) => Promise<string[]>,
 *     detailRetentionBacklog?: (options?: { now?: number }) => Promise<{ remaining: number; oldestExpiredAt: number | null }>,
 *   } | null),
 *   intervalMs?: number,
 *   maxSlicesPerRun?: number,
 *   now?: () => number,
 *   setIntervalFn?: typeof setInterval,
 *   clearIntervalFn?: typeof clearInterval,
 *   logger?: Pick<Console, 'error'>,
 * }} options
 */
export function createDetailMaintenance({
  getService,
  intervalMs = DAY_MS,
  maxSlicesPerRun = 16,
  now = Date.now,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  logger = console,
} = {}) {
  let timer = null;
  let stopped = false;
  let activeRun = null;
  let lastAttemptAt = null;
  let lastSuccessAt = null;
  let lastSuccessDay = null;
  let lastResult = null;
  let lastError = null;

  const status = () => ({
    running: timer !== null,
    intervalMs,
    lastAttemptAt,
    lastSuccessAt,
    lastSuccessDay,
    lastResult,
    lastError,
  });

  const serviceReady = () => {
    const service = typeof getService === 'function' ? getService() : null;
    return Boolean(service) && typeof service.pruneExpiredDetails === 'function';
  };

  const runOnce = ({ reason = 'startup', force = false } = {}) => {
    if (stopped) return Promise.resolve(null);
    if (activeRun) return activeRun;
    if (!serviceReady()) return Promise.resolve(null);
    const service = getService();
    const at = now();
    const day = dayKey(at);
    if (!force && lastSuccessDay === day) {
      return Promise.resolve({ skipped: true, reason: 'already_ran_today', day });
    }
    lastAttemptAt = at;
    activeRun = (async () => {
      try {
        const coordinator = typeof service?.getStorageCoordinator === 'function'
          ? service.getStorageCoordinator()
          : service?.mebular?.storage?.getCoordinator?.();
        if (!coordinator || typeof coordinator.withWriteLock !== 'function') {
          const error = new Error('存储写协调器不可用');
          error.code = 'capability_unavailable';
          error.status = 503;
          throw error;
        }
        const outcome = await coordinator.withWriteLock(async (session) => {
          let totalPruned = 0;
          let backlog = null;
          const sliceLimit = Number.isInteger(maxSlicesPerRun) && maxSlicesPerRun > 0 ? maxSlicesPerRun : 16;
          for (let slice = 0; slice < sliceLimit; slice += 1) {
            const pruned = await service.pruneExpiredDetails({
              now: at,
              permit: session.permit,
              onBatchCommitted: () => session.renewProgress?.(),
            });
            const count = Array.isArray(pruned) ? pruned.length : 0;
            totalPruned += count;
            if (typeof service.detailRetentionBacklog === 'function') {
              try {
                backlog = await service.detailRetentionBacklog({ now: at });
              } catch {
                backlog = null;
              }
            }
            if (!Array.isArray(pruned) || count === 0) break;
            // 无 backlog API 的旧/测试 service 保持单 slice 语义，避免无限循环。
            if (typeof service.detailRetentionBacklog !== 'function') break;
            if (backlog && typeof backlog.remaining === 'number' && backlog.remaining === 0) break;
          }
          return { totalPruned, backlog };
        }, { mode: 'progress', inactivityMs: 30_000 });
        lastSuccessAt = at;
        const remainingExpired = outcome.backlog && typeof outcome.backlog.remaining === 'number'
          ? outcome.backlog.remaining : null;
        lastSuccessDay = remainingExpired !== null && remainingExpired > 0 ? null : day;
        lastResult = {
          reason,
          pruned: outcome.totalPruned,
          remainingExpired,
          oldestExpiredAt: outcome.backlog && typeof outcome.backlog.oldestExpiredAt === 'number'
            ? outcome.backlog.oldestExpiredAt : null,
          // 现有 MemoryService 维护结果不含正文统计；明确未知，不伪造零值。
          bytes: null,
          oldestAgeMs: null,
          at,
        };
        lastError = null;
        return lastResult;
      } catch (error) {
        lastError = {
          reason,
          code: errorCode(error),
          message: safeErrorMessage(error),
          at,
        };
        logger?.error?.(`DETAIL_MAINTENANCE_FAILED ${lastError.code} ${lastError.message}`);
        return lastError;
      } finally {
        activeRun = null;
      }
    })();
    return activeRun;
  };

  const start = () => {
    if (stopped) return status();
    if (timer === null && serviceReady()) {
      timer = setIntervalFn(() => {
        void runOnce({ reason: 'interval' });
      }, intervalMs);
      timer?.unref?.();
    }
    // 启动/热切换都尝试一次；当天已成功跑过时会直接跳过。
    void runOnce({ reason: timer === null ? 'service_pending' : 'startup' });
    return status();
  };

  const stop = () => {
    stopped = true;
    if (timer !== null) {
      clearIntervalFn(timer);
      timer = null;
    }
    return status();
  };

  const idle = () => activeRun ?? Promise.resolve(null);

  return {
    start,
    stop,
    runOnce,
    idle,
    status,
    serviceReady,
  };
}

export const DETAIL_MAINTENANCE_INTERVAL_MS = DAY_MS;
