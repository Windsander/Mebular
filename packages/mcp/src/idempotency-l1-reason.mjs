// L1-only store.sqlite.reason 契约（§2.7 + 扩展分支）。
// 独立模块以保持 memory-capability.mjs 薄路由行数预算。

/** 归一 L1-only reason 错误码：保留具体 L2 error.code，未知错误归为 l2_open_failed。 */
export function idempotencyL2ErrorCodeOf(error) {
  const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : null;
  if (code && /^[A-Za-z0-9_.:-]{1,64}$/.test(code)) return code;
  return 'l2_open_failed';
}

/**
 * §2.7 L1-only reason 契约（扩展枚举）：
 * - native_module_unavailable：显式内部 l1-only / D L1-only 披露构建（对外契约值），或原生 SQLite 完全不可用；
 * - 具体 L2 error.code（如 SAFE_LOCK_UNSUPPORTED / idempotency_l2_reset_failed）：L2 打开失败保留原始码；
 * - l1_only_no_home：缺少 home 无法定位 L2 文件；
 * - l1_only_configured：其它已配置为 l1-only 且无具体错误码的兜底。
 * sqlite 模式返回 null。
 */
export function resolveIdempotencyL1OnlyReason({
  l2ErrorCode = null,
  internalMode = 'ab-on',
  storeMode = 'l1-only',
} = {}) {
  if (typeof l2ErrorCode === 'string' && l2ErrorCode.length > 0) return l2ErrorCode;
  if (internalMode === 'l1-only') return 'native_module_unavailable';
  if (storeMode === 'l1-only') return 'l1_only_configured';
  return null;
}
