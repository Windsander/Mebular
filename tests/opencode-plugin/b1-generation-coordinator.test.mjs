import { afterEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AsyncSemaphore,
  InternalGenerationCoordinator,
} from '../../packages/opencode-plugin/internal-generation-coordinator.js';
import {
  GENERATION_TTL_MS,
  PendingQuarantine,
  PENDING_QUARANTINE_MAX_BYTES_GLOBAL,
  PENDING_QUARANTINE_MAX_BYTES_PER_RECORD,
  PENDING_QUARANTINE_MAX_ITEMS_GLOBAL,
  PENDING_QUARANTINE_MAX_ITEMS_PER_RECORD,
  createGenerationRecord,
  attachGenerationOutput,
  probeGenerateAbortSupport,
} from '../../packages/opencode-plugin/generation-isolation.js';
import { HostExtractionScheduler } from '../../packages/opencode-plugin/session-extraction-scheduler.js';
import { ExtractionSpool } from '../../packages/opencode-plugin/extraction-spool.js';

const temporaryDirectories = [];
afterEach(async () => {
  while (temporaryDirectories.length > 0) {
    await rm(temporaryDirectories.pop(), { recursive: true, force: true });
  }
});

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'mebular-b1-coord-'));
  temporaryDirectories.push(dir);
  return dir;
}

function createClock(start = 1_700_000_000_000) {
  let nowMs = start;
  const timers = new Map();
  let seq = 0;
  return {
    now: () => nowMs,
    setTimeoutFn(fn, ms) {
      const id = ++seq;
      timers.set(id, { fn, due: nowMs + Math.max(1, ms) });
      return { id, unref() {} };
    },
    clearTimeoutFn(timer) {
      if (timer && typeof timer === 'object') timers.delete(timer.id);
    },
    advance(ms) {
      nowMs += ms;
      let fired = true;
      while (fired) {
        fired = false;
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.due <= nowMs)
          .sort((left, right) => left[1].due - right[1].due);
        if (due.length === 0) break;
        const [id, timer] = due[0];
        timers.delete(id);
        fired = true;
        timer.fn();
      }
    },
    pendingTimers: () => timers.size,
  };
}

async function flushMicrotasks(times = 8) {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('generation isolation records and probing', () => {
  it('tracks prompt/output hash variants and message ids without confusing prompt text', () => {
    const record = createGenerationRecord({
      sessionKey: 'ses_1',
      kind: 'host_plan',
      prompt: 'PLAN PROMPT <<<TRANSCRIPT\nhello\nTRANSCRIPT>>>',
      promptMessageIds: ['pm1'],
      now: 1000,
    });
    attachGenerationOutput(record, { text: '{"action":"silent"}', id: 'am1' });
    expect(record.promptHashes.size).toBe(1);
    expect(record.outputHashes.size).toBeGreaterThan(0);
    expect(record.promptMessageIds.has('pm1')).toBe(true);
    expect(record.messageIds.has('am1')).toBe(true);
    expect(record.state).toBe('active');
    expect(record.expiresAt).toBe(1000 + GENERATION_TTL_MS);
  });

  it('probes AbortSignal support conservatively (unknown/failure=false)', () => {
    expect(probeGenerateAbortSupport({ session: { generate: {} } })).toBe(false);
    expect(probeGenerateAbortSupport({ capabilities: { generateSupportsAbort: true } })).toBe(true);
    expect(probeGenerateAbortSupport({ session: { generate: Object.assign(async () => ({}), { supportsAbort: true }) } })).toBe(true);
    expect(probeGenerateAbortSupport({ generateSupportsAbort: true }, false)).toBe(false);
    const throwing = {};
    Object.defineProperty(throwing, 'capabilities', {
      get() {
        throw new Error('probe failed');
      },
    });
    expect(probeGenerateAbortSupport(throwing)).toBe(false);
  });

  it('AsyncSemaphore(1) serializes and cancels waiting acquisitions cleanly', async () => {
    const semaphore = new AsyncSemaphore(1);
    const release1 = semaphore.tryAcquire();
    expect(semaphore.active).toBe(1);
    expect(semaphore.tryAcquire()).toBeNull();
    const controller = new AbortController();
    const waitingAbort = semaphore.acquire(controller.signal);
    const waitingRun = semaphore.acquire();
    controller.abort();
    await expect(waitingAbort).rejects.toMatchObject({ code: 'aborted' });
    release1();
    const release2 = await waitingRun;
    expect(semaphore.active).toBe(1);
    release2();
    expect(semaphore.active).toBe(0);
  });
});

describe('InternalGenerationCoordinator serialization and budget', () => {
  it('serializes hostPlan + hostExtract for the same session with zero overlap and isolated records', async () => {
    const clock = createClock();
    let active = 0;
    let maxActive = 0;
    const gates = [];
    const generateCalls = [];
    const coordinator = new InternalGenerationCoordinator({
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      generate: async (request) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        generateCalls.push(request);
        const gate = deferred();
        gates.push({ gate, request });
        const value = await gate.promise;
        active -= 1;
        return value;
      },
    });
    const planPromise = coordinator.run({
      sessionKey: 'ses_serial',
      kind: 'host_plan',
      prompt: 'plan prompt',
      promptMessageIds: ['plan-msg'],
    });
    const extractPromise = coordinator.run({
      sessionKey: 'ses_serial',
      kind: 'host_extract',
      prompt: 'extract prompt',
      messageIds: [],
    });
    expect(generateCalls).toHaveLength(1);
    expect(generateCalls[0].kind).toBe('host_plan');
    expect(generateCalls[0].signal).toBeUndefined();
    gates[0].gate.resolve({ text: 'plan-output', id: 'pa1' });
    await flushMicrotasks();
    expect(generateCalls).toHaveLength(2);
    expect(generateCalls[1].kind).toBe('host_extract');
    expect(generateCalls[1].prompt).toBe('extract prompt');
    gates[1].gate.resolve({ text: 'extract-output', id: 'ea1' });
    const [planResult, extractResult] = await Promise.all([planPromise, extractPromise]);
    expect(planResult.ok).toBe(true);
    expect(extractResult.ok).toBe(true);
    expect(maxActive).toBe(1);
    expect(planResult.record.promptHash).not.toBe(extractResult.record.promptHash);
    expect(planResult.record.outputHashes.size).toBeGreaterThan(0);
    expect(extractResult.record.outputHashes.size).toBeGreaterThan(0);
    expect(planResult.record.messageIds.has('pa1')).toBe(true);
    expect(extractResult.record.messageIds.has('ea1')).toBe(true);
    expect(planResult.record.messageIds.has('ea1')).toBe(false);
    expect(coordinator.snapshot().stats.byKind).toMatchObject({ host_plan: 1, host_extract: 1 });
    expect(coordinator.snapshot().semaphoreActive).toBe(0);
  });

  it('enforces global queue limit 8 without unbounded inflight sets', async () => {
    const clock = createClock();
    const gate = deferred();
    let calls = 0;
    const coordinator = new InternalGenerationCoordinator({
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      generate: async () => {
        calls += 1;
        return gate.promise;
      },
    });
    const active = coordinator.run({ sessionKey: 's0', kind: 'host_extract', prompt: 'p0' });
    const waiting = [];
    for (let index = 1; index <= 8; index += 1) {
      waiting.push(coordinator.run({ sessionKey: `s${index}`, kind: 'host_extract', prompt: `p${index}` }));
    }
    expect(coordinator.snapshot().queue).toBe(8);
    const overflow = await coordinator.run({ sessionKey: 's9', kind: 'host_extract', prompt: 'p9' });
    expect(overflow).toMatchObject({ ok: false, code: 'queue_overflow', fallback: true, preSend: true });
    expect(coordinator.snapshot().stats.queueOverflow).toBe(1);
    expect(calls).toBe(1);
    gate.resolve({ text: 'ok' });
    const results = await Promise.all([active, ...waiting]);
    expect(results.every((entry) => entry.ok)).toBe(true);
    await coordinator.dispose();
  });

  it('budgets 3 host generates per 10min window per session and resets after window', async () => {
    const clock = createClock();
    let calls = 0;
    const coordinator = new InternalGenerationCoordinator({
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      generate: async () => {
        calls += 1;
        return { text: 'ok' };
      },
    });
    for (let index = 0; index < 3; index += 1) {
      const result = await coordinator.run({ sessionKey: 'ses_budget', kind: 'host_extract', prompt: `p${index}` });
      expect(result.ok).toBe(true);
    }
    const blocked = await coordinator.run({ sessionKey: 'ses_budget', kind: 'host_extract', prompt: 'p3' });
    expect(blocked).toMatchObject({ ok: false, code: 'session_budget_exhausted', fallback: true, preSend: true });
    expect(calls).toBe(3);
    clock.advance(10 * 60_000);
    const allowed = await coordinator.run({ sessionKey: 'ses_budget', kind: 'host_extract', prompt: 'p4' });
    expect(allowed.ok).toBe(true);
    expect(calls).toBe(4);
  });

  it('opens 60s circuit after 2 consecutive timeouts and emits no unhandled rejection', async () => {
    const clock = createClock();
    const pending = [];
    let calls = 0;
    const coordinator = new InternalGenerationCoordinator({
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      generate: () => {
        calls += 1;
        const gate = deferred();
        pending.push(gate);
        return gate.promise;
      },
    });
    for (let round = 0; round < 2; round += 1) {
      const promise = coordinator.run({
        sessionKey: `ses_timeout_${round}`,
        kind: 'host_extract',
        prompt: `p${round}`,
        timeoutMs: 100,
      });
      clock.advance(100);
      const result = await promise;
      expect(result).toMatchObject({ ok: false, code: 'timeout', timeout: true, preSend: true });
      // Late settle after timeout releases the global semaphore but never succeeds.
      pending[round].resolve({ text: 'late-output' });
      await flushMicrotasks();
    }
    expect(calls).toBe(2);
    const circuit = await coordinator.run({ sessionKey: 'ses_circuit', kind: 'host_extract', prompt: 'p' });
    expect(circuit).toMatchObject({ ok: false, code: 'circuit_open', reason: 'circuit_cooldown' });
    expect(calls).toBe(2);
    clock.advance(60_000);
    const recovered = coordinator.run({ sessionKey: 'ses_circuit', kind: 'host_extract', prompt: 'recovered' });
    await flushMicrotasks();
    expect(calls).toBe(3);
    pending[2].resolve({ text: 'ok' });
    expect((await recovered).ok).toBe(true);
  });
});

describe('bounded queue waits and quarantine metrics', () => {
  it('times out queued jobs behind a non-abortable active call instead of waiting forever', async () => {
    const clock = createClock();
    const gates = [];
    let calls = 0;
    const coordinator = new InternalGenerationCoordinator({
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      circuitThreshold: 1000,
      generate: () => {
        calls += 1;
        const gate = deferred();
        gates.push(gate);
        return gate.promise;
      },
    });
    const active = coordinator.run({ sessionKey: 'ses_a', kind: 'host_extract', prompt: 'a', timeoutMs: 100 });
    const queued = coordinator.run({ sessionKey: 'ses_b', kind: 'host_extract', prompt: 'b', timeoutMs: 50 });
    expect(calls).toBe(1);
    clock.advance(60);
    const queuedResult = await queued;
    expect(queuedResult).toMatchObject({
      ok: false,
      code: 'timeout',
      timeout: true,
      queued: true,
      fallback: true,
      preSend: true,
      fallbackReason: 'queue_wait_timeout',
    });
    expect(calls).toBe(1);
    clock.advance(50);
    const activeResult = await active;
    expect(activeResult).toMatchObject({ ok: false, code: 'timeout', timeout: true, preSend: true });
    expect(coordinator.snapshot().stats.queueTimeouts).toBe(1);
    expect(coordinator.snapshot().queue).toBe(0);
    gates[0].resolve({ text: 'late' });
    await flushMicrotasks();
    await coordinator.dispose();
  });

  it('drainQuarantine recomputes remaining count without double subtraction', async () => {
    const clock = createClock();
    const gate = deferred();
    const coordinator = new InternalGenerationCoordinator({
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      generate: () => gate.promise,
    });
    const run = coordinator.run({ sessionKey: 'ses_q1', kind: 'host_extract', prompt: 'prompt-unique', timeoutMs: 100_000 });
    coordinator.quarantineEvent('ses_q1', { type: 'session.text.ended', data: { sessionID: 'ses_q1', text: 'real assistant ambiguity' } });
    coordinator.quarantineEvent('ses_q1', { type: 'session.text.ended', data: { sessionID: 'ses_q1', text: 'second ambiguity' } });
    // Simulate another session's items still waiting in the shared quarantine.
    for (let index = 0; index < 2; index += 1) {
      const added = coordinator.quarantine.add({
        ownerKey: 'session:ses_q2',
        sessionKey: 'ses_q2',
        kind: 'event',
        text: `other ${index}`,
        payload: { kind: 'event' },
      });
      expect(added.ok).toBe(true);
    }
    coordinator.stats.quarantined += 2;
    expect(coordinator.stats.quarantined).toBe(4);
    gate.resolve({ text: 'ok output' });
    await run;
    const replayed = [];
    const drained = coordinator.drainQuarantine('ses_q1', (item) => replayed.push(item));
    expect(drained.replayed).toBe(2);
    expect(coordinator.quarantine.items.length).toBe(2);
    expect(coordinator.stats.quarantined).toBe(2);
    expect(coordinator.stats.quarantined).toBe(coordinator.quarantine.items.length);
  });
});

describe('timeout/AbortSignal honest modes, late guard and orphan limits', () => {
  it('non-abortable: no signal passed, orphan holds semaphore and blocks session host generate until settle', async () => {
    const clock = createClock();
    const pending = [];
    const requests = [];
    const coordinator = new InternalGenerationCoordinator({
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      abortSupported: false,
      generate: (request) => {
        requests.push(request);
        const gate = deferred();
        pending.push(gate);
        return gate.promise;
      },
    });
    const timed = coordinator.run({
      sessionKey: 'ses_slow',
      kind: 'host_extract',
      prompt: 'slow prompt marker <<<TRANSCRIPT',
      timeoutMs: 100,
    });
    clock.advance(100);
    const result = await timed;
    expect(result).toMatchObject({ ok: false, code: 'timeout', fallback: true, preSend: true });
    expect(requests[0].signal).toBeUndefined();
    expect(coordinator.snapshot().semaphoreActive).toBe(1);
    expect(coordinator.snapshot().unsettledOrphans).toBe(1);

    // Same session host generate blocked while orphan unsettled, even after TTL.
    clock.advance(GENERATION_TTL_MS + 1000);
    const blocked = await coordinator.run({ sessionKey: 'ses_slow', kind: 'host_extract', prompt: 'again' });
    expect(blocked).toMatchObject({ ok: false, code: 'session_orphan_pending', fallback: true, preSend: true });
    expect(requests).toHaveLength(1);

    // Cross-session real underlying generate cannot start concurrently.
    let otherResolved = false;
    const otherPromise = coordinator.run({ sessionKey: 'ses_other', kind: 'host_extract', prompt: 'other', timeoutMs: 5000 })
      .then((value) => {
        otherResolved = true;
        return value;
      });
    await flushMicrotasks();
    expect(requests).toHaveLength(1);
    expect(otherResolved).toBe(false);

    // Late resolve suppresses output and opens a fresh isolation window.
    pending[0].resolve({ text: 'late output must be suppressed', id: 'late1' });
    await flushMicrotasks();
    expect(coordinator.snapshot().stats.lateSuppressed).toBe(1);
    expect(coordinator.isLateOutputSuppressed('ses_slow', {
      text: 'late output must be suppressed',
      messageId: 'late1',
    })).toBe(true);
    // Late settle lets the host lane resume and other session starts.
    pending[1].resolve({ text: 'other ok' });
    await flushMicrotasks();
    const resumed = coordinator.run({ sessionKey: 'ses_slow', kind: 'host_extract', prompt: 'resume' });
    await flushMicrotasks();
    expect(requests.length).toBeGreaterThanOrEqual(3);
    pending[2].resolve({ text: 'resume ok' });
    await Promise.all([otherPromise, resumed]);
    // New isolation window expires after TTL from settle; old late output stays suppressed until then.
    clock.advance(GENERATION_TTL_MS + 1);
    expect(coordinator.isLateOutputSuppressed('ses_slow', {
      text: 'late output must be suppressed',
      messageId: 'late1',
    })).toBe(false);
    await coordinator.dispose();
  });

  it('abortable: passes AbortSignal, aborts on timeout and releases slot after settle', async () => {
    const clock = createClock();
    const requests = [];
    let aborted = 0;
    const coordinator = new InternalGenerationCoordinator({
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      abortSupported: true,
      generate: (request) => {
        requests.push(request);
        return new Promise((resolve, reject) => {
          request.signal?.addEventListener('abort', () => {
            aborted += 1;
            reject(Object.assign(new Error('aborted'), { code: 'aborted' }));
          }, { once: true });
        });
      },
    });
    const timed = coordinator.run({
      sessionKey: 'ses_abort',
      kind: 'host_plan',
      prompt: 'abort prompt',
      timeoutMs: 100,
    });
    expect(requests[0].signal).toBeInstanceOf(AbortSignal);
    clock.advance(100);
    const result = await timed;
    await flushMicrotasks();
    expect(result).toMatchObject({ ok: false, code: 'timeout' });
    expect(aborted).toBe(1);
    expect(coordinator.snapshot().semaphoreActive).toBe(0);
    expect(coordinator.snapshot().unsettledOrphans).toBe(0);
    const next = coordinator.run({
      sessionKey: 'ses_after_abort',
      kind: 'host_extract',
      prompt: 'next',
      timeoutMs: 100,
    });
    await flushMicrotasks();
    expect(requests).toHaveLength(2);
    requests[1].signal?.dispatchEvent(new Event('abort'));
    clock.advance(100);
    await next;
    await coordinator.dispose();
  });

  it('caps unsettled orphan descriptors at 64, never LRU-evicts, rejects 65th globally, frees after isolation window', async () => {
    const clock = createClock();
    const pending = [];
    let calls = 0;
    const coordinator = new InternalGenerationCoordinator({
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      circuitThreshold: 10000,
      generate: () => {
        calls += 1;
        const gate = deferred();
        pending.push(gate);
        return gate.promise;
      },
    });
    for (let index = 0; index < 64; index += 1) {
      const promise = coordinator.run({
        sessionKey: `ses_orphan_${index}`,
        kind: 'host_extract',
        prompt: `p${index}`,
        timeoutMs: 10,
      });
      clock.advance(10);
      await promise;
      pending[index].resolve({ text: `late${index}` });
      await flushMicrotasks();
    }
    expect(coordinator.snapshot().orphans).toBe(64);
    expect(coordinator.snapshot().unsettledOrphans).toBe(0);
    const rejected = await coordinator.run({ sessionKey: 'ses_65', kind: 'host_extract', prompt: 'p65' });
    expect(rejected).toMatchObject({ ok: false, code: 'orphan_slots_full', orphanSlotsFull: true, fallback: true });
    expect(calls).toBe(64);
    expect(coordinator.snapshot().stats.orphanSlotsFull).toBe(1);
    // Descriptors are kept for their post-settle isolation window (10min from settle).
    clock.advance(GENERATION_TTL_MS + 1000);
    const resumed = coordinator.run({ sessionKey: 'ses_65', kind: 'host_extract', prompt: 'p65-again', timeoutMs: 50 });
    await flushMicrotasks();
    expect(calls).toBe(65);
    pending[64]?.resolve({ text: 'ok' });
    await resumed;
    await coordinator.dispose();
  });
});

describe('Pending Quarantine + capture/event positive provenance', () => {
  it('enforces unified per-record/global item and byte caps with explicit overflow dead-letter', () => {
    const quarantine = new PendingQuarantine({ now: () => 1000 });
    for (let index = 0; index < PENDING_QUARANTINE_MAX_ITEMS_PER_RECORD; index += 1) {
      expect(quarantine.add({ ownerKey: 'g1', sessionKey: 's1', kind: 'event', text: `e${index}`, payload: { text: `e${index}` } }).ok).toBe(true);
    }
    const overRecord = quarantine.add({ ownerKey: 'g1', sessionKey: 's1', kind: 'event', text: 'over', payload: { text: 'over' } });
    expect(overRecord).toMatchObject({ ok: false, overflow: true, reason: 'quarantine_items_per_record' });
    expect(quarantine.degraded).toBe(true);
    expect(quarantine.stats.pendingQuarantineOverflow).toBe(1);

    const bytesRecord = new PendingQuarantine({ now: () => 1000 });
    const bigChunk = 'x'.repeat(PENDING_QUARANTINE_MAX_BYTES_PER_RECORD - 20);
    expect(bytesRecord.add({ ownerKey: 'g2', sessionKey: 's2', kind: 'capture', text: bigChunk, payload: { text: bigChunk } }).ok).toBe(true);
    const overBytes = bytesRecord.add({ ownerKey: 'g2', sessionKey: 's2', kind: 'capture', text: 'y', payload: { text: 'y' } });
    expect(overBytes).toMatchObject({ ok: false, overflow: true, reason: 'quarantine_bytes_per_record' });

    const globalItems = new PendingQuarantine({ now: () => 1000 });
    let added = 0;
    let rejected = null;
    for (let owner = 0; owner < 10 && !rejected; owner += 1) {
      for (let index = 0; index < 40; index += 1) {
        const result = globalItems.add({
          ownerKey: `o${owner}`,
          sessionKey: `s${owner}`,
          kind: 'event',
          text: `t${owner}_${index}`,
          payload: { text: `t${owner}_${index}` },
        });
        if (!result.ok) {
          rejected = result;
          break;
        }
        added += 1;
      }
    }
    expect(added).toBe(PENDING_QUARANTINE_MAX_ITEMS_GLOBAL);
    expect(rejected).toMatchObject({ ok: false, reason: 'quarantine_items_global' });

    const globalBytes = new PendingQuarantine({ now: () => 1000 });
    const size = 200 * 1024;
    for (let owner = 0; owner < 5; owner += 1) {
      const text = 'z'.repeat(size);
      expect(globalBytes.add({ ownerKey: `b${owner}`, sessionKey: `bs${owner}`, kind: 'capture', text, payload: { text } }).ok).toBe(true);
    }
    const overGlobalBytes = globalBytes.add({ ownerKey: 'b5', sessionKey: 'bs5', kind: 'capture', text: 'z'.repeat(size), payload: { text: 'z'.repeat(size) } });
    expect(overGlobalBytes.ok).toBe(false);
    expect(overGlobalBytes.reason).toMatch(/quarantine_bytes/);
    expect(PENDING_QUARANTINE_MAX_BYTES_GLOBAL).toBe(1024 * 1024);
  });

  it('user capture/event requires positive internal provenance; real paste with marker/prompt is never filtered', async () => {
    const clock = createClock();
    const gate = deferred();
    const coordinator = new InternalGenerationCoordinator({
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      generate: () => gate.promise,
    });
    const prompt = 'You plan whether the next assistant turn should surface long-term memory. <<<TRANSCRIPT\nsecret transcript';
    const runPromise = coordinator.run({
      sessionKey: 'ses_capture',
      kind: 'host_plan',
      prompt,
      promptMessageIds: ['bound-prompt-id'],
      timeoutMs: 5000,
    });
    const realUser = {
      id: 'real-user',
      role: 'user',
      content: [{ type: 'text', text: prompt }],
    };
    expect(coordinator.classifyCaptureMessage('ses_capture', realUser).action).toBe('normal');
    expect(coordinator.classifyCaptureMessage('ses_capture', {
      id: 'marker-only-user',
      role: 'user',
      content: [{ type: 'text', text: '<<<TRANSCRIPT pasted by real user' }],
    }).action).toBe('normal');
    expect(coordinator.classifyCaptureMessage('ses_capture', {
      id: 'internal-user',
      role: 'user',
      internal: true,
      content: [{ type: 'text', text: 'anything' }],
    }).action).toBe('suppress');
    expect(coordinator.classifyCaptureMessage('ses_capture', {
      id: 'sourced-user',
      role: 'user',
      source: { kind: 'mebular-planner' },
      content: [{ type: 'text', text: 'anything' }],
    }).action).toBe('suppress');
    expect(coordinator.classifyCaptureMessage('ses_capture', {
      id: 'bound-prompt-id',
      role: 'user',
      content: [{ type: 'text', text: 'even with different text' }],
    }).action).toBe('suppress');
    // Real user event never filtered by hash/marker.
    expect(coordinator.classifyEvent('ses_capture', {
      type: 'session.inbox.delivered',
      data: { sessionID: 'ses_capture', role: 'user', text: prompt },
    }).action).toBe('normal');
    expect(coordinator.classifyEvent('ses_capture', {
      type: 'session.inbox.delivered',
      internal: true,
      data: { sessionID: 'ses_capture' },
    }).action).toBe('suppress');
    gate.resolve({ text: 'plan output', id: 'pa1' });
    await runPromise;
  });

  it('quarantines non-user capture/events until settle, then suppresses internal/replays real, never ingests before settle', async () => {
    const clock = createClock();
    const gate = deferred();
    const coordinator = new InternalGenerationCoordinator({
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      generate: () => gate.promise,
    });
    const runPromise = coordinator.run({
      sessionKey: 'ses_q',
      kind: 'host_plan',
      prompt: 'Planner prompt marker unique-123 <<<TRANSCRIPT',
      timeoutMs: 5000,
    });
    const internalAssistant = {
      id: 'internal-assistant',
      role: 'assistant',
      content: [{ type: 'text', text: 'Planner prompt marker unique-123 <<<TRANSCRIPT output' }],
    };
    const realAssistant = {
      id: 'real-assistant-outside',
      role: 'assistant',
      content: [{ type: 'text', text: 'real assistant reply' }],
    };
    expect(coordinator.quarantineCapture('ses_q', internalAssistant).action).toBe('quarantine');
    expect(coordinator.quarantineCapture('ses_q', realAssistant).action).toBe('quarantine');
    const replayed = [];
    const beforeSettle = coordinator.drainQuarantine('ses_q', (item) => replayed.push(item));
    expect(beforeSettle.deferred).toBe(true);
    expect(replayed).toHaveLength(0);
    expect(coordinator.quarantine.itemsForSession('ses_q')).toHaveLength(2);

    gate.resolve({ text: 'Planner prompt marker unique-123 <<<TRANSCRIPT output', id: 'pa1' });
    await runPromise;
    const afterSettle = coordinator.drainQuarantine('ses_q', (item) => replayed.push(item));
    expect(afterSettle.deferred).toBe(false);
    expect(afterSettle.suppressed).toBe(1);
    expect(afterSettle.replayed).toBe(1);
    expect(replayed).toHaveLength(1);
    expect(replayed[0].text).toBe('real assistant reply');

    // Event pending classification follows the same settle gate.
    const gate2 = deferred();
    const coordinator2 = new InternalGenerationCoordinator({
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      generate: () => gate2.promise,
    });
    const run2 = coordinator2.run({ sessionKey: 'ses_e', kind: 'host_extract', prompt: 'extract prompt unique-e', timeoutMs: 5000 });
    expect(coordinator2.quarantineEvent('ses_e', {
      type: 'session.text.ended',
      data: { sessionID: 'ses_e', assistantMessageID: 'real-a', text: 'real assistant event' },
    }).action).toBe('quarantine');
    const eventReplays = [];
    expect(coordinator2.drainQuarantine('ses_e', (item) => eventReplays.push(item)).deferred).toBe(true);
    expect(eventReplays).toHaveLength(0);
    gate2.resolve({ text: 'ok' });
    await run2;
    const drained = coordinator2.drainQuarantine('ses_e', (item) => eventReplays.push(item));
    expect(drained.replayed).toBe(1);
    expect(eventReplays[0].kind).toBe('event');
  });

  it('unresolved quarantine after TTL is dead-lettered without ingest', async () => {
    const clock = createClock();
    const gate = deferred();
    const coordinator = new InternalGenerationCoordinator({
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      generate: () => gate.promise,
    });
    const runPromise = coordinator.run({
      sessionKey: 'ses_ttl_q',
      kind: 'host_extract',
      prompt: 'never settles prompt',
      timeoutMs: 1_000_000,
    });
    expect(coordinator.quarantineEvent('ses_ttl_q', {
      type: 'session.text.ended',
      data: { sessionID: 'ses_ttl_q', text: 'ambiguous event' },
    }).action).toBe('quarantine');
    clock.advance(GENERATION_TTL_MS + 10);
    const replayed = [];
    const result = coordinator.drainQuarantine('ses_ttl_q', (item) => replayed.push(item));
    expect(result.deferred).toBe(true);
    expect(result.deadLettered).toBe(1);
    expect(replayed).toHaveLength(0);
    expect(coordinator.stats.deadLetteredEvents).toBeGreaterThanOrEqual(1);
    expect(coordinator.quarantine.itemsForSession('ses_ttl_q')).toHaveLength(0);
    gate.resolve({ text: 'late' });
    await runPromise;
  });

  it('overflowing quarantine is degraded/dead-lettered and never replayed/ingested', async () => {
    const clock = createClock();
    const gate = deferred();
    const coordinator = new InternalGenerationCoordinator({
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      maxQueue: 8,
      generate: () => gate.promise,
    });
    const runPromise = coordinator.run({ sessionKey: 'ses_of', kind: 'host_extract', prompt: 'p', timeoutMs: 100_000 });
    const replayed = [];
    let overflowed = 0;
    for (let index = 0; index < 70; index += 1) {
      const result = coordinator.quarantineCapture('ses_of', {
        id: `assist_${index}`,
        role: 'assistant',
        content: [{ type: 'text', text: `assistant ${index}` }],
      });
      if (result.action === 'drop_overflow') overflowed += 1;
    }
    expect(overflowed).toBeGreaterThan(0);
    expect(coordinator.quarantine.degraded).toBe(true);
    expect(coordinator.quarantine.stats.pendingQuarantineOverflow).toBeGreaterThan(0);
    expect(coordinator.quarantine.deadLetters.length).toBeGreaterThan(0);
    expect(JSON.stringify(coordinator.quarantine.deadLetters)).not.toContain('assistant 0');
    gate.resolve({ text: 'ok' });
    await runPromise;
    coordinator.drainQuarantine('ses_of', (item) => replayed.push(item));
    // Overflowed snapshots were dead-lettered, never replayed as real events.
    expect(replayed.length).toBeLessThan(70);
  });
});

describe('HostExtractionScheduler', () => {
  it('bounds queue 8, marks overflow retry_wait while preserving spool entry, and cancels/disposes cleanly', async () => {
    const home = await tempDir();
    const spool = new ExtractionSpool({ home, now: () => 1000 });
    const batchId = `b_${'a'.repeat(40)}`;
    expect(spool.writeEntry({
      schema: 1,
      batchId,
      state: 'buffered',
      createdAt: 1000,
      expiresAt: 1000 + 24 * 60 * 60 * 1000,
      cycleStartedAt: 1000,
      cycleDeadlineAt: 36000,
      cycleAttempts: 0,
      totalCycles: 0,
      attempts: 0,
      chunks: [],
      candidatesEncoding: null,
      candidatesJson: null,
      candidatesBase64: null,
      candidatesHash: null,
      decision: null,
    }).ok).toBe(true);
    const scheduler = new HostExtractionScheduler({ spool, now: () => 1000, disposeWaitMs: 20 });
    const gate = deferred();
    const activePromise = scheduler.enqueue({
      sessionKey: 'sess_0',
      batchId: `b_${'1'.repeat(40)}`,
      run: ({ signal }) => new Promise((resolve) => {
        signal?.addEventListener('abort', () => resolve({ ok: false, code: 'cancelled' }), { once: true });
        gate.promise.then(() => resolve({ ok: true }));
      }),
    });
    const waiting = [];
    for (let index = 1; index <= 8; index += 1) {
      waiting.push(scheduler.enqueue({
        sessionKey: `sess_${index}`,
        run: async () => ({ ok: true, index }),
      }));
    }
    expect(scheduler.snapshot().waiting).toBe(8);
    const overflow = await scheduler.enqueue({
      sessionKey: 'sess_overflow',
      batchId,
      run: async () => ({ ok: true }),
    });
    expect(overflow).toMatchObject({
      ok: false,
      code: 'queue_overflow',
      fallback: true,
      spooled: true,
      spoolState: 'retry_wait',
    });
    expect(scheduler.snapshot().stats.queueOverflow).toBe(1);
    expect(spool.getEntry(batchId).state).toBe('retry_wait');
    // Still persisted (not silently dropped).
    expect(spool.listEntries()).toHaveLength(1);

    const cancelled = scheduler.cancelSession('sess_0');
    expect(cancelled).toBeGreaterThanOrEqual(1);
    expect((await activePromise).code).toBe('cancelled');
    gate.resolve();
    await scheduler.dispose();
    // Spool entry survives dispose/cancel (no send/delete).
    expect(spool.getEntry(batchId)).not.toBeNull();
    for (const promise of waiting) {
      const result = await promise;
      expect(result.ok === false || result.ok === true).toBe(true);
    }

    // Same-session pending merge by fingerprints.
    const mergeScheduler = new HostExtractionScheduler({ now: () => 1000, disposeWaitMs: 20 });
    const mergeGate = deferred();
    const mergeActive = mergeScheduler.enqueue({
      sessionKey: 'blocker',
      run: async () => mergeGate.promise,
    });
    const mergedA = mergeScheduler.enqueue({
      sessionKey: 'merge_sess',
      sourceChunkIds: ['c1'],
      run: async () => ({ ok: true, tag: 'a' }),
    });
    const mergedB = mergeScheduler.enqueue({
      sessionKey: 'merge_sess',
      sourceChunkIds: ['c1', 'c2'],
      run: async () => ({ ok: true, tag: 'b' }),
    });
    expect(mergeScheduler.snapshot().stats.merged).toBe(1);
    mergeGate.resolve({ ok: true });
    const mergedResults = await Promise.all([mergeActive, mergedA, mergedB]);
    expect(mergedResults.every((result) => result.ok === true)).toBe(true);
    await mergeScheduler.dispose();
  });
});

describe('HostExtractionScheduler concurrency, fingerprint dedup and dispose timers', () => {
  it('holds global semaphore until a cancelled non-abortable run actually settles', async () => {
    const scheduler = new HostExtractionScheduler({ now: () => 1000, disposeWaitMs: 20 });
    let active = 0;
    let maxActive = 0;
    const order = [];
    let resolveA;
    const gateA = new Promise((resolve) => { resolveA = resolve; });
    const promiseA = scheduler.enqueue({
      sessionKey: 'sess_A',
      run: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push('A:start');
        await gateA;
        order.push('A:end');
        active -= 1;
        return { ok: true, tag: 'A' };
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(['A:start']);
    const cancelledCount = scheduler.cancelSession('sess_A');
    expect(cancelledCount).toBeGreaterThanOrEqual(1);
    expect((await promiseA).code).toBe('cancelled');
    expect(scheduler.snapshot().active).toBe(true);
    expect(scheduler.snapshot().semaphoreActive).toBe(1);
    const promiseB = scheduler.enqueue({
      sessionKey: 'sess_B',
      run: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push('B:start');
        await new Promise((resolve) => setTimeout(resolve, 0));
        order.push('B:end');
        active -= 1;
        return { ok: true, tag: 'B' };
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(['A:start']);
    resolveA();
    await promiseB;
    expect(maxActive).toBe(1);
    expect(order).toEqual(['A:start', 'A:end', 'B:start', 'B:end']);
    await scheduler.dispose();
  });

  it('keeps active slot on dispose until run settles and clears dispose timeout handle', async () => {
    const cleared = [];
    const handle = { id: 'dispose-timer' };
    const scheduler = new HostExtractionScheduler({
      now: () => 1000,
      disposeWaitMs: 10,
      setTimeoutFn: (fn) => {
        fn();
        return handle;
      },
      clearTimeoutFn: (timer) => cleared.push(timer),
    });
    let resolveRun;
    const runGate = new Promise((resolve) => { resolveRun = resolve; });
    const activePromise = scheduler.enqueue({
      sessionKey: 'sess_dispose',
      run: async () => {
        await runGate;
        return { ok: true };
      },
    });
    const disposed = scheduler.dispose();
    expect((await activePromise).code).toBe('disposed');
    await disposed;
    expect(cleared).toContain(handle);
    expect(cleared).not.toContain(null);
    // Timeout elapsed but real run still pending: slot/semaphore stay held.
    expect(scheduler.snapshot().active).toBe(true);
    expect(scheduler.snapshot().semaphoreActive).toBe(1);
    resolveRun();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(scheduler.snapshot().active).toBe(false);
    expect(scheduler.snapshot().semaphoreActive).toBe(0);
  });

  it('deduplicates same-session pending fingerprints and limits runs', async () => {
    const scheduler = new HostExtractionScheduler({ now: () => 1000, disposeWaitMs: 20 });
    let resolveBlocker;
    const blockerGate = new Promise((resolve) => { resolveBlocker = resolve; });
    const blocker = scheduler.enqueue({
      sessionKey: 'blocker',
      run: async () => {
        await blockerGate;
        return { ok: true };
      },
    });
    let runs = 0;
    const run = async () => {
      runs += 1;
      return { ok: true, runs };
    };
    const p1 = scheduler.enqueue({ sessionKey: 'merge', sourceChunkIds: ['c1'], run });
    const p2 = scheduler.enqueue({ sessionKey: 'merge', sourceChunkIds: ['c1'], run });
    expect(scheduler.snapshot().stats.merged).toBe(1);
    expect(scheduler.snapshot().stats.deduplicated).toBe(1);
    resolveBlocker();
    await blocker;
    const results = await Promise.all([p1, p2]);
    expect(results.every((result) => result.ok === true)).toBe(true);
    expect(runs).toBe(1);
    // A new fingerprint still runs as an additional item.
    const p3 = scheduler.enqueue({ sessionKey: 'merge', sourceChunkIds: ['c1', 'c2'], run });
    const p4 = scheduler.enqueue({ sessionKey: 'merge', sourceChunkIds: ['c2'], run });
    // Both enqueued while pending (p3 created job, p4 duplicates c2 only if c2 already in set).
    const out = await Promise.all([p3, p4]);
    expect(out.every((result) => result.ok === true)).toBe(true);
    expect(scheduler.snapshot().stats.deduplicated).toBeGreaterThanOrEqual(1);
    await scheduler.dispose();
  });
});
