// C2.3 review runtime P2: gate payload bounds/fence, sidecar status restart fields + sourceClass
// error chain, engine read-only running connection and PID identity cleanup safety.

import { describe, it, expect, afterEach } from '@jest/globals';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validatePlannerGatePayload, MemoryReconcilePlanner } from '../../packages/mcp/src/reconcile-planner.mjs';
import { requestReconcilePlan } from '../../packages/mcp/src/reconcile-planner-broker.mjs';
import { SidecarServer } from '../../packages/memory-runtime/src/sidecar/server.ts';
import { defaultSidecarConfig } from '../../packages/memory-runtime/src/sidecar/config.ts';
import { LlamaCppInferenceEngine } from '../../packages/memory-runtime/src/sidecar/inference/engine.ts';
import { LlamaServerEngine } from '../../packages/memory-runtime/src/inference/engine.ts';
import { MemoryRuntimeSupervisor } from '../../packages/mcp/src/memory-runtime-supervisor.mjs';
import { processStartTimeOf } from '../../packages/mcp/src/reconcile-safe-lock.mjs';

const cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await Promise.resolve().then(() => fn()).catch(() => undefined);
});
const INPUT = {
  version: 1, relation: 'same_subject_predicate_conflict', cardinality: 'functional', sideCount: 2,
  sides: [
    { role: 'left', objectLabel: `eq_${'1'.repeat(32)}`, validFromBucket: 'unknown', provenanceClass: 'unknown', lifecycle: 'active' },
    { role: 'right', objectLabel: `eq_${'2'.repeat(32)}`, validFromBucket: 'unknown', provenanceClass: 'unknown', lifecycle: 'active' },
  ],
  evidenceKind: 'fact_conflict',
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('C2.3 review runtime P2', () => {
  it('planner.gate rejects unknown fence fields and >200ms deadline/timeout', () => {
    const now = 1_000_000;
    const base = {
      v: 1, requestId: 'req_1', deadlineAt: now + 100, tickStartAt: now, remainingTickBudgetMs: 1000,
      timeoutMs: 100, ownerToken: 'o', epoch: 1, workerSession: 's', workerPid: 1,
      workerStartTime: 0, workerTokenHash: 'a'.repeat(64), fence: { ownerToken: 'o', epoch: 1 },
    };
    expect(() => validatePlannerGatePayload(base, { now: () => now })).not.toThrow();
    expect(() => validatePlannerGatePayload({ ...base, fence: { ownerToken: 'o', epoch: 1, x: 1 } }, { now: () => now })).toThrow();
    expect(() => validatePlannerGatePayload({ ...base, deadlineAt: now + 300, timeoutMs: 250 }, { now: () => now })).toThrow();
    expect(() => validatePlannerGatePayload({ ...base, timeoutMs: 150 }, { now: () => now })).toThrow();
  });

  it('sidecar status exposes restartAttempts/restartInProgress; error sourceClass survives server->broker->planner', async () => {
    const config = defaultSidecarConfig();
    config.http.port = 0;
    const inference = {
      getReconcilePlannerMeta: () => ({ v: 1, gate: 'model', source: 'api', sourcePresent: true, configFingerprint: 'a'.repeat(64) }),
      planReconcile: async () => ({ ok: false, code: 'model_unavailable', retryable: true, sourceClass: 'api' }),
      getReconcilePlannerStatus: () => ({
        gate: 'model', source: 'api', sourcePresent: true,
        admission: {
          existingActive: 0, existingWaiting: 0, backgroundActive: 0, interventionQueued: 0,
          interventionRunning: 0, reconcileActive: false, reconcileProviderInFlight: false,
          plannerProviderStuck: false, maxWaiters: 32,
        },
        plannerCircuit: { state: 'closed' },
      }),
    };
    const server = new SidecarServer({ config, hostToken: 'host-token', inference });
    await server.listen();
    cleanups.push(() => server.close());
    const statusRes = await fetch(`${server.url}/status`, { headers: { authorization: 'Bearer host-token' } });
    const statusBody = await statusRes.json();
    expect(statusBody.data.policy.planner.reconcile).toMatchObject({ restartAttempts: 0, restartInProgress: false });
    const now = Date.now();
    const planBody = {
      v: 1, requestId: 'req_chain', deadlineAt: now + 500, timeoutMs: 300,
      expectedGateFingerprint: 'a'.repeat(64), input: INPUT,
    };
    const httpRes = await fetch(`${server.url}/planner/reconcile`, {
      method: 'POST',
      headers: { authorization: 'Bearer host-token', 'content-type': 'application/json' },
      body: JSON.stringify(planBody),
    });
    expect(httpRes.status).toBe(409);
    const httpBody = await httpRes.json();
    expect(httpBody.error).toMatchObject({ code: 'model_unavailable', sourceClass: 'api' });
    const brokerResult = await requestReconcilePlan({
      body: planBody, deadlineAt: now + 500, timeoutMs: 300,
      callHostApi: async (path) => {
        const r = await fetch(`${server.url}/${path}`, {
          method: 'POST',
          headers: { authorization: 'Bearer host-token', 'content-type': 'application/json' },
          body: JSON.stringify(planBody),
        });
        return { available: true, ok: r.ok, statusCode: r.status, body: await r.json() };
      },
    });
    expect(brokerResult).toMatchObject({ ok: false, code: 'model_unavailable', sourceClass: 'api' });
    const planner = new MemoryReconcilePlanner({
      invokePlan: async () => brokerResult,
    });
    const out = await planner.plan(INPUT, {
      deadlineAt: Date.now() + 500, attemptKeyHash: 'c'.repeat(64),
      gateSnapshot: { gate: 'model', source: 'auto', sourcePresent: true, configFingerprint: 'a'.repeat(64), timeoutMs: 750, maxInputSides: 16 },
    });
    expect(out).toMatchObject({ status: 'fallback', reason: 'model_unavailable', source: 'api', calls: 1 });
  }, 15000);

  it('LlamaCpp getRunningConnection is strictly read-only (never calls acquire/start)', async () => {
    let acquireCalls = 0;
    let running = true;
    const modelPath = join(tmpdir(), 'm.gguf');
    const connection = { baseUrl: 'http://127.0.0.1:1234/v1', apiKey: 'local', modelPath, port: 1234 };
    const fakeProcess = {
      acquire: async () => { acquireCalls += 1; return connection; },
      getStatus: () => ({ state: running ? 'running' : 'stopped', crashCount: 0, restartCount: 0, health: 'ok', pid: 12345 }),
      peekRunningConnection: () => (running ? connection : null),
    };
    const adapter = new LlamaCppInferenceEngine({
      engineFactory: () => fakeProcess,
      binaryPathProvider: () => join(tmpdir(), 'fake-llama'),
    });
    await adapter.prepare({ packId: 'p', modelPath, modelId: 'm' });
    await adapter.start({ packId: 'p', modelPath, modelId: 'm' });
    expect(acquireCalls).toBe(1);
    const got = await adapter.getRunningConnection();
    expect(got).toMatchObject({ port: 1234 });
    expect(acquireCalls).toBe(1);
    running = false;
    const before = acquireCalls;
    expect(await adapter.getRunningConnection()).toBeNull();
    expect(acquireCalls).toBe(before);
    // Underlying LlamaServerEngine peek never touches/starts while stopped.
    const engine = new LlamaServerEngine({ modelPath, binaryPath: 'llama-server' });
    expect(engine.peekRunningConnection()).toBeNull();
  });

  it('engine cleanup verifies PID start identity cross-platform: unreadable/mismatch/missing never kill; readable match kills', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'c23-engine-pid-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const emptyBin = join(dir, 'empty-bin');
    await mkdir(emptyBin, { recursive: true });
    const spawnChild = async () => {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      cleanups.push(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } });
      expect(Number.isInteger(child.pid)).toBe(true);
      await sleep(150);
      return child;
    };
    const waitAlive = async (child) => {
      for (let i = 0; i < 20; i += 1) {
        if (child.exitCode !== null || child.signalCode !== null) return false;
        try { process.kill(child.pid, 0); } catch { return false; }
        await sleep(25);
      }
      return child.exitCode === null && child.signalCode === null;
    };
    const supervisorFor = (options = {}) => new MemoryRuntimeSupervisor({
      home: dir, config: () => ({ memoryRuntime: { enabled: true } }), env: {}, ...options,
    });

    const child = await spawnChild();
    const pid = child.pid;
    const rawActual = processStartTimeOf(pid);
    // Windows processStartTimeOf(non-self) returns null by platform design; POSIX ps lstart is numeric.
    if (process.platform === 'win32') expect(rawActual).toBeNull();
    else expect(typeof rawActual).toBe('number');
    const identity = typeof rawActual === 'number' ? rawActual : 424242;

    const defaultSupervisor = supervisorFor();
    // Mismatch (raw actual on POSIX; null on Windows -> fail-closed) and missing identity.
    await defaultSupervisor.stopManagedSidecarWithEngineCleanup({ enginePid: pid, engineStartedAt: identity + 6000 });
    expect(await waitAlive(child)).toBe(true);
    await defaultSupervisor.stopManagedSidecarWithEngineCleanup({ enginePid: pid, engineStartedAt: null });
    expect(await waitAlive(child)).toBe(true);
    // Unreadable OS probe (PATH without ps): POSIX exec failure/null and Windows null both fail closed.
    const savedPath = process.env.PATH;
    process.env.PATH = emptyBin;
    try {
      await defaultSupervisor.stopManagedSidecarWithEngineCleanup({ enginePid: pid, engineStartedAt: identity });
      expect(await waitAlive(child)).toBe(true);
    } finally {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
    }
    if (process.platform === 'win32') {
      // Explicitly verify Windows default probe returns null and never blind-kills.
      await defaultSupervisor.stopManagedSidecarWithEngineCleanup({ enginePid: pid, engineStartedAt: Date.now() });
      expect(await waitAlive(child)).toBe(true);
    }
    // Simulated Windows/null probe and readable mismatch fail closed on every platform.
    const nullProbeSupervisor = supervisorFor({ startTimeOf: () => null });
    await nullProbeSupervisor.stopManagedSidecarWithEngineCleanup({ enginePid: pid, engineStartedAt: identity });
    expect(await waitAlive(child)).toBe(true);
    const mismatchProbeSupervisor = supervisorFor({ startTimeOf: () => identity + 6000 });
    await mismatchProbeSupervisor.stopManagedSidecarWithEngineCleanup({ enginePid: pid, engineStartedAt: identity });
    expect(await waitAlive(child)).toBe(true);

    // Readable matching start identity kills: real OS probe on POSIX, injected identity on Windows/null probe.
    if (typeof rawActual === 'number') {
      await defaultSupervisor.stopManagedSidecarWithEngineCleanup({
        enginePid: pid, engineStartedAt: rawActual, stopTimeoutMs: 100,
      });
      expect(await waitAlive(child)).toBe(false);
      // Injected readable identity also proves the cleanup kill branch on POSIX.
      const secondChild = await spawnChild();
      const injectedSupervisor = supervisorFor({
        startTimeOf: (targetPid) => (targetPid === secondChild.pid ? identity : null),
      });
      await injectedSupervisor.stopManagedSidecarWithEngineCleanup({
        enginePid: secondChild.pid, engineStartedAt: identity, stopTimeoutMs: 100,
      });
      expect(await waitAlive(secondChild)).toBe(false);
    } else {
      const injectedSupervisor = supervisorFor({
        startTimeOf: (targetPid) => (targetPid === pid ? identity : null),
      });
      await injectedSupervisor.stopManagedSidecarWithEngineCleanup({
        enginePid: pid, engineStartedAt: identity, stopTimeoutMs: 100,
      });
      expect(await waitAlive(child)).toBe(false);
    }
  }, 20000);
});
