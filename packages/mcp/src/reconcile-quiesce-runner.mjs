// C2.3 quiesce runner: external-controller rotation recovery for legacy_outbox quiesce jobs
// (options.quiesceWindow === 'c1_rotation_legacy'). Reuses memory-runtime outbox helpers.

import { join } from 'node:path';
import { readdir } from 'node:fs/promises';
import { canonicalJson, readJsonSafe } from './reconcile-safe-lock.mjs';
import { isAcceptedRotationIntent } from './reconcile-quiesce-classifier.mjs';

let modulesPromise = null;
async function loadRunnerModules() {
  if (!modulesPromise) {
    modulesPromise = (async () => {
      const workerHostUrl = new URL('../../memory-runtime/dist/sidecar/outbox/worker-host.js', import.meta.url);
      const quiesceUrl = new URL('../../memory-runtime/dist/sidecar/outbox/quiesce-runner.js', import.meta.url);
      const [workerHost, quiesceRunner] = await Promise.all([
        import(workerHostUrl.href),
        import(quiesceUrl.href),
      ]);
      return { workerHost, quiesceRunner };
    })();
  }
  return modulesPromise;
}

export function quiesceParentLockCandidates({ home, dataDir }) {
  const candidates = [
    join(home, 'runtime', 'runtime-start.lock'),
    join(dataDir, 'daemon.lock'),
    join(home, 'lock'),
  ];
  return [...new Set(candidates)];
}

/**
 * Filter fixed parent lock candidates via read-only daemon IPC (maintenance.lockOwnership).
 * true -> excluded; false/unknown/IPC failure/timeout -> retained blocker.
 */
export async function resolveQuiesceHostLockPaths({
  home,
  dataDir,
  session,
  callIpc,
  dataDirReaderLocks = [],
  requestId = `quiesce_${process.pid}`,
}) {
  const candidates = quiesceParentLockCandidates({ home, dataDir });
  let owned = candidates.map(() => false);
  if (typeof callIpc === 'function') {
    try {
      let timer = null;
      let response = null;
      try {
        const callPromise = Promise.resolve().then(() => callIpc('maintenance.lockOwnership', {
          v: 1,
          requestId: typeof requestId === 'string' && requestId.length <= 64
            ? requestId : `quiesce_${process.pid}`,
          paths: candidates,
          ownerToken: session.ownerToken,
          epoch: session.epoch,
          workerSession: session.sessionId,
          workerPid: session.pid,
          workerStartTime: session.processStartTime,
          workerTokenHash: session.workerTokenHash,
          fence: { ownerToken: session.ownerToken, epoch: session.epoch },
        }));
        const timeout = new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), 100);
          timer.unref?.();
        });
        response = await Promise.race([callPromise, timeout]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (response && response.v === 1 && Array.isArray(response.ownedByParent)
        && response.ownedByParent.length === candidates.length) {
        owned = response.ownedByParent.map((value) => value === true);
      }
    } catch {
      owned = candidates.map(() => false);
    }
  }
  const retainedParent = candidates.filter((_, index) => owned[index] !== true);
  const readerLocks = Array.isArray(dataDirReaderLocks)
    ? dataDirReaderLocks.filter((path) => typeof path === 'string' && path.length > 0
      && !path.endsWith('start.lock') && !path.includes('reconcile/maintenance.lock'))
    : [];
  return [...new Set([...retainedParent, ...readerLocks])];
}

export async function findQuiesceParentForLineage({ dataDir, lineageRootId }) {
  const outboxRoot = join(dataDir, 'outbox');
  for (const dir of [outboxRoot, join(outboxRoot, 'replaced')]) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
      const item = await readJsonSafe(join(dir, entry.name), null);
      if (!item || item.version !== 1) continue;
      if (typeof item.lineageRootId === 'string' && item.lineageRootId !== lineageRootId
        && typeof item.id !== 'string') continue;
      if (!isAcceptedRotationIntent(item.rotationIntent)) continue;
      const root = item.lineageRootId ?? item.rotationIntent.lineageRootId ?? item.id;
      if (root === lineageRootId) {
        return { item, area: dir === outboxRoot ? 'active' : 'replaced' };
      }
    }
  }
  return null;
}

export async function runQuiesceJob({
  dataDir,
  home,
  job,
  session,
  callIpc,
  now: nowOverride = null,
  hostLockPaths = null,
  dataDirReaderLocks = [],
  rotationFault,
  timeoutMs = 65_000,
  pollIntervalMs = 250,
  fenceAssert = null,
  loadModules = loadRunnerModules,
}) {
  const now = typeof nowOverride === 'function' ? nowOverride : () => Date.now();
  const modules = await loadModules();
  const { workerHost, quiesceRunner } = modules;
  const lineageRootId = typeof job?.lineageRootId === 'string' ? job.lineageRootId : null;
  if (!lineageRootId) {
    return { status: 'terminal', code: 'rotation_conflict', reason: 'lineage_missing' };
  }
  const found = await findQuiesceParentForLineage({ dataDir, lineageRootId });
  if (!found) {
    return { status: 'terminal', code: 'rotation_conflict', reason: 'parent_missing' };
  }
  const effectiveHostLockPaths = Array.isArray(hostLockPaths)
    ? hostLockPaths
    : await resolveQuiesceHostLockPaths({
      home, dataDir, session, callIpc, now, dataDirReaderLocks,
    });
  const host = workerHost.createOutboxWorkerHost({
    dataDir,
    now,
    hostLockPaths: effectiveHostLockPaths,
    ...(typeof rotationFault === 'function' ? { rotationFault } : {}),
  });
  await host.init();
  try {
    const result = await quiesceRunner.runQuiesceRotation(host, {
      parentId: found.item.id,
      lineageRootId,
      timeoutMs,
      pollIntervalMs,
      hostLockPaths: effectiveHostLockPaths,
      now: now(),
      ...(typeof fenceAssert === 'function' ? { fenceAssert } : {}),
    });
    return {
      status: 'done',
      lineageRootId,
      parentId: result.parent.id,
      childId: result.child.id,
      requestId: result.child.requestId,
      generation: result.child.generation,
    };
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'rotation_failed';
    if (error?.terminal === true) {
      return { status: 'terminal', code, reason: error?.message ?? code };
    }
    if (error?.retryable === true) {
      return {
        status: 'retry',
        code,
        retryable: true,
        ...(typeof error?.leaseUntil === 'number' ? { leaseUntil: error.leaseUntil } : {}),
      };
    }
    throw error;
  }
}

export { canonicalJson };
