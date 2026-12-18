// C2.3 read-only quiesce classifier: only accepted C1 rotationIntent creates/upgrades
// legacy_outbox quiesce jobs (options.quiesceWindow='c1_rotation_legacy').

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, readJsonSafe, sha256Hex } from './reconcile-safe-lock.mjs';

export const QUIESCE_CLASSIFIER_PAGE_SIZE = 50;
export const QUIESCE_WINDOW_LEGACY = 'c1_rotation_legacy';

export function isAcceptedRotationIntent(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return value.version === 1
    && value.accepted === true
    && typeof value.reason === 'string'
    && typeof value.createdAt === 'number'
    && typeof value.owner === 'string'
    && typeof value.parentId === 'string'
    && typeof value.lineageRootId === 'string'
    && typeof value.generation === 'number'
    && typeof value.childBodyHash === 'string'
    && typeof value.childRequestId === 'string'
    && value.child !== undefined
    && value.child !== null;
}

export function rotationRecoveryEvidenceHash(intent, lineageRootId, parentId) {
  const child = intent.child ?? {};
  return sha256Hex(canonicalJson({
    v: 1,
    kind: 'rotation_recovery',
    lineageRootId,
    parentId,
    intentChildId: child.id ?? null,
    intentChildRequestId: intent.childRequestId,
    intentChildBodyHash: intent.childBodyHash,
    intentGeneration: intent.generation,
  }));
}

async function listAreaFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json') && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
}

export async function classifyQuiescePage({
  dataDir,
  store,
  cursor = null,
  pageSize = QUIESCE_CLASSIFIER_PAGE_SIZE,
  now = () => Date.now(),
  deadlineAt,
  allowNewJobs = true,
}) {
  const limit = Math.max(1, Math.min(QUIESCE_CLASSIFIER_PAGE_SIZE, Number(pageSize) || QUIESCE_CLASSIFIER_PAGE_SIZE));
  const outboxRoot = join(dataDir, 'outbox');
  const areas = [
    { area: 'active', dir: outboxRoot },
    { area: 'replaced', dir: join(outboxRoot, 'replaced') },
  ];
  let areaIndex = 0;
  let afterEntry = null;
  if (cursor && typeof cursor === 'object' && ['active', 'replaced'].includes(cursor.area)) {
    areaIndex = areas.findIndex((entry) => entry.area === cursor.area);
    if (areaIndex < 0) areaIndex = 0;
    afterEntry = typeof cursor.afterEntry === 'string' ? cursor.afterEntry : null;
  }
  const warnings = [];
  const created = [];
  const upgraded = [];
  let scanned = 0;
  let processed = 0;
  let paused = false;
  let jobs = null;
  const loadJobs = async () => {
    if (!jobs) jobs = await store.listJobs();
    return jobs;
  };
  const openLegacyJobs = async () => (await loadJobs()).filter((job) => (
    job.kind === 'legacy_outbox'
    && ['pending', 'blocked', 'leased'].includes(job.status)
  ));

  for (; areaIndex < areas.length; areaIndex += 1) {
    const { area, dir } = areas[areaIndex];
    const files = await listAreaFiles(dir);
    for (const name of files) {
      if (afterEntry !== null && name <= afterEntry) continue;
      if (typeof deadlineAt === 'number' && now() > deadlineAt) {
        return {
          processed,
          scanned,
          created,
          upgraded,
          warnings,
          paused: true,
          cursor: { area, afterEntry },
        };
      }
      scanned += 1;
      if (processed >= limit) {
        return {
          processed,
          scanned,
          created,
          upgraded,
          warnings,
          paused: true,
          cursor: { area, afterEntry },
        };
      }
      const item = await readJsonSafe(join(dir, name), null);
      if (!item || item.version !== 1 || typeof item.id !== 'string') {
        afterEntry = name;
        continue;
      }
      const intent = item.rotationIntent;
      if (!isAcceptedRotationIntent(intent)) {
        afterEntry = name;
        continue;
      }
      const lineageRootId = typeof item.lineageRootId === 'string' && item.lineageRootId.length > 0
        ? item.lineageRootId
        : (typeof intent.lineageRootId === 'string' && intent.lineageRootId.length > 0
          ? intent.lineageRootId : item.id);
      const parentId = item.id;
      const evidenceHash = rotationRecoveryEvidenceHash(intent, lineageRootId, parentId);
      const existing = (await openLegacyJobs()).filter((job) => (
        job.lineageRootId === lineageRootId
        && (job.conflictId === null || job.conflictId === undefined)
      ));
      if (existing.length > 0) {
        let handled = false;
        let deferred = false;
        for (const job of existing) {
          const alreadyWindow = job.options?.quiesceWindow === QUIESCE_WINDOW_LEGACY;
          const evidenceBound = job.evidenceHash === evidenceHash;
          if (alreadyWindow && evidenceBound) {
            handled = true;
            continue;
          }
          if (job.status === 'pending' || job.status === 'blocked') {
            if (store.leaseLive(job, now())) {
              deferred = true;
              continue;
            }
            try {
              const result = await store.updateJobOptions({
                jobId: job.jobId,
                patch: {
                  quiesceWindow: QUIESCE_WINDOW_LEGACY,
                  ...(evidenceBound ? {} : { evidenceHash }),
                },
                now: now(),
              });
              if (result.ok) {
                upgraded.push(job.jobId);
                handled = true;
                const idx = jobs.findIndex((entry) => entry.jobId === job.jobId);
                if (idx >= 0) jobs[idx] = result.job;
              } else {
                deferred = true;
              }
            } catch {
              warnings.push('quiesce_option_upgrade_failed');
              deferred = true;
            }
          } else {
            // Lease/live state on an existing old job must be drained by Phase J first.
            deferred = true;
          }
        }
        if (handled) {
          processed += 1;
          afterEntry = name;
          continue;
        }
        if (deferred) {
          paused = true;
          return {
            processed,
            scanned,
            created,
            upgraded,
            warnings,
            paused: true,
            cursor: { area, afterEntry },
          };
        }
        processed += 1;
        afterEntry = name;
        continue;
      }
      if (allowNewJobs !== true) {
        paused = true;
        warnings.push('terminal_archive_backpressure');
        return {
          processed,
          scanned,
          created,
          upgraded,
          warnings,
          paused: true,
          cursor: { area, afterEntry },
        };
      }
      try {
        const result = await store.createOrGetJob({
          kind: 'legacy_outbox',
          scopeHash: null,
          lineageRootId,
          conflictId: null,
          evidenceHash,
          options: {
            quiesceWindow: QUIESCE_WINDOW_LEGACY,
            allowPlanner: false,
            plannerPolicyVersion: 1,
            pageSize: 100,
          },
        });
        if (result.reused) warnings.push('quiesce_job_reused');
        else created.push(result.job.jobId);
        jobs = null;
        processed += 1;
        afterEntry = name;
      } catch (error) {
        if (error?.code === 'reconcile_jobs_full') {
          paused = true;
          warnings.push('reconcile_jobs_full');
          return {
            processed,
            scanned,
            created,
            upgraded,
            warnings,
            paused: true,
            full: true,
            cursor: { area, afterEntry },
          };
        }
        warnings.push('quiesce_classifier_failed');
        afterEntry = name;
      }
    }
    afterEntry = null;
  }
  return {
    processed,
    scanned,
    created,
    upgraded,
    warnings,
    paused,
    cursor: null,
  };
}
