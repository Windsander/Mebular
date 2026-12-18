// L1-only store.sqlite.reason 扩展枚举契约（§2.7 + 扩展分支）测试。

import { describe, it, expect } from '@jest/globals';
import {
  idempotencyL2ErrorCodeOf,
  resolveIdempotencyL1OnlyReason,
} from '../../packages/mcp/src/memory-capability.mjs';

describe('L1-only store.sqlite.reason 契约', () => {
  it('显式 l1-only / D 披露保持 native_module_unavailable；无错误码的 l1-only 兜底为 l1_only_configured', () => {
    expect(resolveIdempotencyL1OnlyReason({ internalMode: 'l1-only', storeMode: 'l1-only' }))
      .toBe('native_module_unavailable');
    expect(resolveIdempotencyL1OnlyReason({
      l2ErrorCode: 'native_module_unavailable', internalMode: 'l1-only', storeMode: 'l1-only',
    })).toBe('native_module_unavailable');
    expect(resolveIdempotencyL1OnlyReason({ internalMode: 'ab-on', storeMode: 'l1-only' }))
      .toBe('l1_only_configured');
    expect(resolveIdempotencyL1OnlyReason({ internalMode: 'ab-on', storeMode: 'sqlite' })).toBeNull();
    expect(resolveIdempotencyL1OnlyReason({ internalMode: 'graph-only', storeMode: 'graph-only' })).toBeNull();
  });

  it('L2 打开失败保留具体 error.code；无 home / 无 code 错误有独立扩展 reason', () => {
    expect(resolveIdempotencyL1OnlyReason({
      l2ErrorCode: 'l1_only_no_home', internalMode: 'ab-on', storeMode: 'l1-only',
    })).toBe('l1_only_no_home');
    expect(resolveIdempotencyL1OnlyReason({
      l2ErrorCode: 'SAFE_LOCK_UNSUPPORTED', internalMode: 'ab-on', storeMode: 'l1-only',
    })).toBe('SAFE_LOCK_UNSUPPORTED');
    expect(resolveIdempotencyL1OnlyReason({
      l2ErrorCode: 'idempotency_l2_reset_failed', internalMode: 'ab-on', storeMode: 'l1-only',
    })).toBe('idempotency_l2_reset_failed');
    expect(resolveIdempotencyL1OnlyReason({
      l2ErrorCode: 'l2_open_failed', internalMode: 'ab-on', storeMode: 'l1-only',
    })).toBe('l2_open_failed');

    expect(idempotencyL2ErrorCodeOf(Object.assign(new Error('lock unsupported'), { code: 'SAFE_LOCK_UNSUPPORTED' })))
      .toBe('SAFE_LOCK_UNSUPPORTED');
    expect(idempotencyL2ErrorCodeOf(Object.assign(new Error('reset failed'), { code: 'idempotency_l2_reset_failed' })))
      .toBe('idempotency_l2_reset_failed');
    expect(idempotencyL2ErrorCodeOf(new Error('generic open error'))).toBe('l2_open_failed');
    expect(idempotencyL2ErrorCodeOf(Object.assign(new Error('bad code'), { code: 'bad code/' }))).toBe('l2_open_failed');
  });
});
