// 类型面守卫：BoundedOutbox 内部锁/内部原语不得成为 public .d.ts API，
// base 公共方法签名保持可用。@ts-expect-error 若访问成功会因未使用而编译失败。
import { describe, it, expect } from '@jest/globals';
import type { BoundedOutbox } from '../../src/sidecar/local-layer.js';

function assertBoundedOutboxTypeSurface(outbox: BoundedOutbox): void {
  // @ts-expect-error 内部 replay 原语必须保持 private
  void outbox.completeReplayUnlocked;
  // @ts-expect-error 内部 lineage 锁必须保持 private
  void outbox.withLineageLock;
  // @ts-expect-error 内部 lineage 多锁必须保持 private
  void outbox.withLineageLocks;
  // @ts-expect-error 内部 mutation lock 必须保持 private
  void outbox.acquireRotationLock;
  // @ts-expect-error 内部 rotation lock 释放必须保持 private
  void outbox.releaseRotationLock;
  // @ts-expect-error 内部 recovery 原语必须保持 private
  void outbox.recoverRotationsUnderMutationLock;
  // @ts-expect-error 内部 recoveryBlocked 标志必须保持 private
  void outbox.recoveryBlockedFlag;

  const init: () => Promise<void> = outbox.init.bind(outbox);
  const enqueue = outbox.enqueue.bind(outbox);
  const completeReplay = outbox.completeReplay.bind(outbox);
  void [init, enqueue, completeReplay];
}

describe('BoundedOutbox public type surface', () => {
  it('base 公共方法类型可用且内部原语在类型层不可见', () => {
    expect(typeof assertBoundedOutboxTypeSurface).toBe('function');
  });
});
