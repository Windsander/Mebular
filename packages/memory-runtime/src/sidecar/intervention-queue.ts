// 0.4.0 W5：介入 planner 的进程内独立队列（C2.3 起委托共享 BoundedPlannerQueue）。
//
// 契约保持：
// - concurrency=1、maxQueue=8、priority=high、drop-oldest；
// - 超时/溢出归一稳定状态；不取消已经开始的底层调用（队列 signal 仍可被任务监听）；
// - 旧 metrics 字段名/语义保持（completed 含晚到结算，兼容既有测试）；
// - 共享 metrics 追加 overflowPolicy/overflow/cancelled/lateIgnored 等新字段。

import {
  BoundedPlannerQueue,
  type PlannerQueueEvent,
  type PlannerQueueTaskContext,
} from '../planner/bounded-planner-queue.js';
import type { ModelCallAdmission } from '../planner/model-call-admission.js';

export const INTERVENTION_QUEUE_CONCURRENCY = 1;
export const INTERVENTION_QUEUE_MAX = 8;
export const INTERVENTION_QUEUE_PRIORITY = 'high' as const;

export interface InterventionPlannerQueueMetrics {
  concurrency: number;
  maxQueue: number;
  priority: typeof INTERVENTION_QUEUE_PRIORITY;
  queued: number;
  running: number;
  completed: number;
  timeout: number;
  overflow: number;
  failed: number;
  cancelled: number;
  lateIgnored: number;
  overflowPolicy: 'drop-oldest' | 'reject-new';
}

export type InterventionQueueResult<T> =
  | { status: 'completed'; value: T }
  | { status: 'timeout' }
  | { status: 'overflow' }
  | { status: 'failed'; error: unknown }
  | { status: 'cancelled' };

export interface InterventionQueueOptions {
  concurrency?: number;
  maxQueue?: number;
  now?: () => number;
  /** C2.3 explicit admission state transitions (queued/running). */
  admission?: ModelCallAdmission | null;
}

export class InterventionPlannerQueue {
  private readonly queue: BoundedPlannerQueue;
  private readonly concurrency: number;
  private readonly maxQueue: number;

  constructor(options: InterventionQueueOptions = {}) {
    this.concurrency = Math.max(1, Math.floor(options.concurrency ?? INTERVENTION_QUEUE_CONCURRENCY));
    this.maxQueue = Math.max(0, Math.floor(options.maxQueue ?? INTERVENTION_QUEUE_MAX));
    this.queue = new BoundedPlannerQueue({
      lane: 'intervention',
      concurrency: this.concurrency,
      maxQueue: this.maxQueue,
      priority: INTERVENTION_QUEUE_PRIORITY,
      overflow: 'drop-oldest',
      now: options.now,
      ...(options.admission
        ? {
          onEvent: (event: PlannerQueueEvent) => {
            const admission = options.admission;
            if (!admission) return;
            if (event === 'enqueued') admission.noteInterventionEnqueued();
            else if (event === 'started') admission.noteInterventionDequeuedStarted();
            else if (event === 'dropped' || event === 'cancelled-pending' || event === 'timeout-pending') {
              admission.noteInterventionDroppedOrCanceled();
            } else if (event === 'finished') admission.noteInterventionFinished();
          },
        }
        : {}),
    });
  }

  enqueue<T>(
    task: (ctx: PlannerQueueTaskContext) => Promise<T>,
    options: { deadlineAt?: number; reserveMs?: number; timeoutMs?: number; startBy?: number } = {},
  ): Promise<InterventionQueueResult<T>> {
    return this.queue.enqueue(task, options) as Promise<InterventionQueueResult<T>>;
  }

  metrics(): InterventionPlannerQueueMetrics {
    const m = this.queue.metrics();
    return {
      concurrency: m.concurrency,
      maxQueue: m.maxQueue,
      priority: INTERVENTION_QUEUE_PRIORITY,
      queued: m.queued,
      running: m.running,
      // Legacy semantics: late settle after timeout counted completed in adapter tests.
      completed: m.completed + m.lateIgnored,
      timeout: m.timeout,
      overflow: m.overflow,
      failed: m.failed,
      cancelled: m.cancelled,
      lateIgnored: m.lateIgnored,
      overflowPolicy: m.overflowPolicy,
    };
  }

  cancelPending(reason?: string): number {
    return this.queue.cancelPending(reason);
  }

  abortRunning(reason?: string): number {
    return this.queue.abortRunning(reason);
  }

  dispose(): void {
    this.queue.dispose();
  }
}
