// C2.3 supervisor contracts: managed instance predicate, bounded engine stop helper,
// read-only stuck watcher + managed single-flight restart ordering, non-managed guard.

import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryRuntimeSupervisor } from '../../packages/mcp/src/memory-runtime-supervisor.mjs';
import { ReconcileSupervisor } from '../../packages/mcp/src/reconcile-supervisor.mjs';

const cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
});

async function tempDirs() {
  const home = await mkdtemp(join(tmpdir(), 'c23-supervisor-'));
  const dataDir = join(home, 'memory-runtime');
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  return { home, dataDir };
}

async function waitFor(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
  }
}

describe('C2.3 supervisor managed predicate + helpers', () => {
  it('isManagedInstance exact predicate managed===true && attached===false && manualStart!==true && detached!==true', async () => {
    const { home } = await tempDirs();
    const supervisor = new MemoryRuntimeSupervisor({
      home,
      config: () => ({ memoryRuntime: { enabled: false } }),
      env: {},
    });
    expect(supervisor.isManagedInstance({
      managed: true, attached: false, manualStart: false, detached: false,
    })).toBe(true);
    for (const status of [
      { managed: false, attached: false },
      { managed: true, attached: true },
      { managed: true, attached: false, manualStart: true },
      { managed: true, attached: false, detached: true },
      {},
    ]) {
      expect(supervisor.isManagedInstance(status)).toBe(false);
    }
    const snap = supervisor.snapshot();
    expect(snap).toMatchObject({ manualStart: false, detached: false });
  });

  it('stopEngineWithTimeout caps timeout to <=1500ms and forwards AbortSignal to models/:packId/stop', async () => {
    const { home } = await tempDirs();
    const supervisor = new MemoryRuntimeSupervisor({
      home,
      config: () => ({ memoryRuntime: { enabled: true } }),
      env: {},
    });
    const calls = [];
    supervisor.request = async (path, options) => {
      calls.push({ path, options });
      return { ok: true };
    };
    const controller = new AbortController();
    await supervisor.stopEngineWithTimeout('pack/with space', { timeoutMs: 99999, signal: controller.signal });
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe('models/pack%2Fwith%20space/stop');
    expect(calls[0].options).toMatchObject({ method: 'POST', timeoutMs: 1500 });
    expect(calls[0].options.signal).toBe(controller.signal);
    await supervisor.stopEngineWithTimeout('p', { timeoutMs: 10 });
    expect(calls[1].options.timeoutMs).toBe(10);
  });
});

function makeFakeSidecar({ managed = true, onStart = null, onStopEngine = null, stopResult = { state: 'stopped' }, startResult = { running: true }, initialConfirmed = true } = {}) {
  const calls = [];
  let confirmed = initialConfirmed;
  return {
    calls,
    setConfirmed(value) { confirmed = value; },
    isManagedInstance: () => managed,
    snapshot: () => ({
      managed, attached: false, manualStart: false, detached: false,
      managedInstance: { pid: 999999 },
    }),
    inferenceStatus: async () => ({
      data: { active: { packId: 'pack_1', engine: { pid: 999999, startedAt: 12345, processStartTime: 12345 } } },
    }),
    readReconcilePlannerStuck: async ({ timeoutMs, signal } = {}) => {
      calls.push({ type: 'read', timeoutMs, signal: Boolean(signal) });
      return { available: true, confirmed };
    },
    setAutoRestartSuspended: (suspended) => {
      calls.push({ type: 'suspend', suspended });
    },
    stopEngineWithTimeout: async (packId, options) => {
      calls.push({ type: 'stopEngine', packId, timeoutMs: options?.timeoutMs, signal: Boolean(options?.signal) });
      if (onStopEngine) onStopEngine({ setConfirmed(v) { confirmed = v; } });
    },
    stopManagedSidecarWithEngineCleanup: async ({ stopTimeoutMs, enginePid, engineStartedAt }) => {
      calls.push({ type: 'stopSidecar', stopTimeoutMs, enginePid, engineStartedAt });
      return stopResult;
    },
    canAutoStartSidecar: async () => true,
    start: async () => {
      calls.push({ type: 'start' });
      confirmed = false;
      if (onStart) onStart();
      return startResult;
    },
    stop: async () => ({ state: 'stopped' }),
    isRunning: () => false,
    isPendingStart: () => false,
    captureCapabilityTokenForRestore: async () => true,
  };
}

describe('C2.3 reconcile supervisor stuck watcher', () => {
  it('managed stuck confirmed -> stopEngine<=1500 -> stopSidecar cleanup -> start after gate; single-flight', async () => {
    const { home, dataDir } = await tempDirs();
    const sidecar = makeFakeSidecar({ managed: true });
    const supervisor = new ReconcileSupervisor({
      home,
      dataDir,
      getApp: () => null,
      capability: null,
      sidecarSupervisor: sidecar,
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      tickIntervalMs: 60_000,
      heartbeatTimeoutMs: 5000,
      stuckPollMs: 100,
      stuckGateWaitMs: 3000,
      env: { ...process.env, MEBULAR_RECONCILE_TICK_MS: '60000', MEBULAR_RECONCILE_HEARTBEAT_MS: '120' },
    });
    cleanups.push(() => supervisor.dispose());
    await supervisor.start();
    const restart = await waitFor(() => (
      sidecar.calls.some((c) => c.type === 'start')
        && supervisor.snapshot().stuckRestart.lastResult?.status === 'restarted'
        ? supervisor.snapshot().stuckRestart : null
    ), 12000);
    expect(restart).toMatchObject({ inProgress: false, attempts: 0, lastWarning: null, lastResult: { status: 'restarted' } });
    const sequence = sidecar.calls.filter((c) => ['read', 'suspend', 'stopEngine', 'stopSidecar', 'start'].includes(c.type));
    const stopEngine = sequence.find((c) => c.type === 'stopEngine');
    const stopSidecar = sequence.find((c) => c.type === 'stopSidecar');
    const startCall = sequence.find((c) => c.type === 'start');
    expect(stopEngine).toMatchObject({ packId: 'pack_1', timeoutMs: 1500, signal: true });
    expect(stopSidecar).toMatchObject({ stopTimeoutMs: 5000, enginePid: 999999, engineStartedAt: 12345 });
    expect(sequence.indexOf(stopEngine)).toBeLessThan(sequence.indexOf(stopSidecar));
    expect(sequence.indexOf(stopSidecar)).toBeLessThan(sequence.indexOf(startCall));
    expect(sequence.filter((c) => c.type === 'start')).toHaveLength(1);
    // suspended true before stop and false after restart completes
    expect(sequence.find((c) => c.type === 'suspend')).toMatchObject({ suspended: true });
    expect(sequence.filter((c) => c.type === 'suspend').at(-1)).toMatchObject({ suspended: false });
  }, 25000);

  it('provider settles during stopEngine -> cancels stopSidecar/start (stuck_cleared)', async () => {
    const { home, dataDir } = await tempDirs();
    const sidecar = makeFakeSidecar({ managed: true, onStopEngine: (ctrl) => ctrl.setConfirmed(false) });
    const supervisor = new ReconcileSupervisor({
      home, dataDir, getApp: () => null, capability: null, sidecarSupervisor: sidecar,
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      tickIntervalMs: 60_000, heartbeatTimeoutMs: 5000, stuckPollMs: 100, stuckGateWaitMs: 1000,
      env: { ...process.env, MEBULAR_RECONCILE_TICK_MS: '60000', MEBULAR_RECONCILE_HEARTBEAT_MS: '120' },
    });
    cleanups.push(() => supervisor.dispose());
    await supervisor.start();
    await waitFor(() => supervisor.snapshot().stuckRestart.lastResult?.status === 'stuck_cleared', 8000);
    expect(sidecar.calls.some((c) => c.type === 'stopEngine')).toBe(true);
    expect(sidecar.calls.some((c) => c.type === 'stopSidecar')).toBe(false);
    expect(sidecar.calls.some((c) => c.type === 'start')).toBe(false);
    expect(supervisor.snapshot().stuckRestart).toMatchObject({ inProgress: false, attempts: 1, lastWarning: null, lastResult: { status: 'stuck_cleared' } });
    expect(sidecar.calls.filter((c) => c.type === 'suspend').at(-1)).toMatchObject({ suspended: false });
  }, 20000);

  it('stop_incomplete and start failed never report restarted; warning/attempts/cooldown recorded', async () => {
    for (const mode of ['stop_failed', 'start_failed']) {
      const { home, dataDir } = await tempDirs();
      const sidecar = makeFakeSidecar({
        managed: true,
        stopResult: mode === 'stop_failed' ? { state: 'degraded', error: { code: 'stop_incomplete' } } : { state: 'stopped' },
        startResult: mode === 'start_failed' ? { state: 'failed', error: { code: 'sidecar_start_failed' } } : { running: true },
        initialConfirmed: mode !== 'start_failed',
      });
      const supervisor = new ReconcileSupervisor({
        home, dataDir, getApp: () => null, capability: null, sidecarSupervisor: sidecar,
        getConfig: () => ({ memoryRuntime: { enabled: true } }),
        tickIntervalMs: 60_000, heartbeatTimeoutMs: 5000, stuckPollMs: 100, stuckGateWaitMs: 3000,
        env: { ...process.env, MEBULAR_RECONCILE_TICK_MS: '60000', MEBULAR_RECONCILE_HEARTBEAT_MS: '120' },
      });
      cleanups.push(() => supervisor.dispose());
      await supervisor.start();
      if (mode === 'start_failed') {
        await waitFor(async () => await supervisor.canAutoStartSidecar(), 5000);
        sidecar.setConfirmed(true);
      }
      await waitFor(() => {
        const r = supervisor.snapshot().stuckRestart;
        return r.lastWarning === 'reconcile_stuck_restart_failed' && r.lastResult?.status !== 'restarted';
      }, 10000);
      const snap = supervisor.snapshot().stuckRestart;
      expect(snap.lastWarning).toBe('reconcile_stuck_restart_failed');
      expect(snap.attempts).toBeGreaterThanOrEqual(1);
      expect(snap.cooldownUntil).toBeGreaterThan(Date.now());
      if (mode === 'stop_failed') {
        expect(snap.lastResult).toMatchObject({ status: 'stop_failed', code: 'stop_incomplete' });
        expect(sidecar.calls.some((c) => c.type === 'start')).toBe(false);
      } else {
        expect(snap.lastResult).toMatchObject({ status: 'start_failed', code: 'sidecar_start_failed' });
        expect(sidecar.calls.filter((c) => c.type === 'start').length).toBeGreaterThanOrEqual(1);
        expect(sidecar.calls.filter((c) => c.type === 'start').length).toBeLessThanOrEqual(4);
      }
    }
  }, 30000);

  it('non-managed (attached/manual/detached) never stops/restarts sidecar on stuck status', async () => {
    const { home, dataDir } = await tempDirs();
    const sidecar = makeFakeSidecar({ managed: false });
    const supervisor = new ReconcileSupervisor({
      home,
      dataDir,
      getApp: () => null,
      capability: null,
      sidecarSupervisor: sidecar,
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      tickIntervalMs: 60_000,
      heartbeatTimeoutMs: 5000,
      stuckPollMs: 100,
      stuckGateWaitMs: 1000,
      env: { ...process.env, MEBULAR_RECONCILE_TICK_MS: '60000', MEBULAR_RECONCILE_HEARTBEAT_MS: '120' },
    });
    cleanups.push(() => supervisor.dispose());
    await supervisor.start();
    await waitFor(() => supervisor.snapshot().stuckRestart.lastResult?.status === 'external_not_managed', 8000);
    const stopOrStart = sidecar.calls.filter((c) => ['stopEngine', 'stopSidecar', 'start'].includes(c.type));
    expect(stopOrStart).toEqual([]);
    expect(sidecar.calls.some((c) => c.type === 'read' && c.signal === true)).toBe(true);
  }, 20000);
});
