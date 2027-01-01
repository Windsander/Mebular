// PR-4 B1b evidence observability metrics: G41/G42 schema + closed enums +
// slot budget 57/64, validation fail-closed, old 22 preserved on /status,
// G43 canary privacy across status/metrics/diagnostic log, G44 idempotency
// and /metrics still 501, sidecar/index runtime export surface 365.
import { afterEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CapabilityClient } from '../../src/sidecar/capability-client.ts';
import { defaultSidecarConfig } from '../../src/sidecar/config.ts';
import { defaultSidecarPolicy } from '../../src/sidecar/domains.ts';
import { DiagnosticLog } from '../../src/sidecar/diagnostic-log.ts';
import { SidecarLocalLayer } from '../../src/sidecar/local-layer.ts';
import { SidecarServer } from '../../src/sidecar/server.ts';
import {
  aggregateEvidenceObservabilityMetrics,
  SettlementRuntime,
} from '../../src/sidecar/settlement.ts';
import * as sidecarIndex from '../../src/sidecar/index.ts';
import * as settlementModule from '../../src/sidecar/settlement.ts';
import { startFakeCapability } from './fake-capability.ts';

const NOW = 1_760_000_000_000;
const cleanups = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()().catch(() => undefined);
});

const EVENT_KEYS = [
  'ingest.accepted', 'ingest.settled', 'ingest.failed', 'ingest.queued',
  'recall.recalls', 'recall.contexts', 'recall.feedback', 'recall.silent',
  'outbox.active', 'outbox.dead',
  'object.compacts', 'object.checkpoints', 'object.self_records',
  'trust.remote_explicit_floor_suppressed', 'other',
];
const KIND_OP_KEYS = ['record', 'detail', 'compact', 'checkpoint', 'self', 'other'];
const ERROR_CODE_KEYS = [
  'validation_failed', 'invalid_request', 'provenance_authority_required',
  'provenance_formula_mismatch', 'domain_mismatch', 'revision_mismatch',
  'checkpoint_lease_held', 'quota_evicted', 'mode_mismatch',
  'capability_unavailable', 'timeout', 'network_error',
  'payload_too_large', 'internal', 'other',
];
const STATUS_BUCKETS = ['0', '400', '401', '403', '404', '409', '413', '422', '429', '5xx', 'other'];
const STAGE_KEYS = ['enqueue', 'replay', 'settle', 'finalize', 'readback', 'other'];
const DISPOSITION_KEYS = ['conflict', 'retryable', 'permanent', 'ambiguous', 'other'];
const LAST_ENTRY_KEYS = ['at', 'kindOp', 'errorCode', 'status', 'stage', 'disposition'];
const OLD_22_COUNT_KEYS = [
  'stagingChunks', 'localStagingChunks', 'traces', 'cachedRecords', 'detailCacheEntries',
  'detailCacheBytes', 'outbox', 'deadLetter', 'localTraces', 'ingested', 'settled', 'recalls',
  'contexts', 'feedback', 'recallSilent', 'compacts', 'checkpoints', 'selfRecords',
  'objectWritesQueued', 'objectWritesFailed',
];

function runtimeExportNames(moduleNamespace) {
  const synthetic = new Set(['__esModule', 'default', 'module.exports']);
  return Object.keys(moduleNamespace).filter((name) => !synthetic.has(name)).sort();
}

function slotBudget(metrics) {
  return 4
    + Object.keys(metrics.eventCounters).length
    + Object.keys(metrics.objectWriteFailures).length
    + Object.keys(metrics.objectWriteFailures.byKindOp).length
    + Object.keys(metrics.objectWriteFailures.byErrorCode).length
    + Object.keys(metrics.objectWriteFailures.byStatus).length
    + metrics.objectWriteFailures.last.length;
}

function sortedKeys(object) {
  return Object.keys(object).sort();
}

function makeBaseInputFields() {
  return {
    ingest: {
      ingested: 2, settled: 1, failed: 1, queued: 0,
      finalizePending: 0, finalizeExhausted: 0, degraded: false,
    },
    recall: {
      recalls: 1, contexts: 0, feedback: 0, silent: 0,
      traceWrites: 0, provenanceExplicitFloorSuppressed: 0, degraded: false,
    },
    objects: {
      compacts: 0, checkpoints: 0, selfRecords: 0, queued: 0, failed: 0, degraded: false,
    },
  };
}

function deadItem(overrides = {}) {
  return {
    version: 1,
    id: 'ob_dead_1',
    requestId: 'req_dead_1',
    endpoint: '/write',
    method: 'POST',
    body: { quote: 'CANARY_G41_BODY' },
    createdAt: 999,
    attempts: 1,
    lastAttemptAt: 1000,
    lastError: null,
    deadAt: 1000,
    meta: { kind: 'record' },
    lastFailure: {
      code: 'validation_failed',
      status: 422,
      at: 1000,
      stage: 'settle',
      disposition: 'permanent',
      message: 'canary',
      details: { secret: 'CANARY_G41_DETAILS' },
    },
    ...overrides,
  };
}

function makeG41Input() {
  return {
    ...makeBaseInputFields(),
    outbox: {
      activeItems: [],
      deadItems: [deadItem()],
    },
  };
}

function makeG42DeadItems() {
  const statuses = [0, 400, 401, 403, 404, 409, 413, 422, 429, 503, 999];
  const stages = ['enqueue', 'replay', 'settle', 'finalize', 'readback', 'mystery'];
  const dispositions = ['conflict', 'retryable', 'permanent', 'ambiguous', 'weird'];
  const kindOps = ['record', 'detail', 'compact', 'checkpoint', 'self', 'other'];
  const items = [];
  for (let index = 0; index < 40; index += 1) {
    const kindOp = kindOps[index % kindOps.length];
    const endpoint = kindOp === 'record' ? '/write'
      : kindOp === 'detail' ? '/detail'
        : kindOp === 'compact' || kindOp === 'checkpoint' || kindOp === 'self' ? '/internal-object'
          : '/other';
    const body = kindOp === 'compact' ? { kind: 'compact' }
      : kindOp === 'checkpoint' ? { kind: 'context_checkpoint' }
        : kindOp === 'self' ? { kind: 'self_record' }
          : { quote: `CANARY_G42_BODY_${index}` };
    items.push({
      version: 1,
      id: `ob_dead_${index}`,
      requestId: `req_dead_${index}`,
      endpoint,
      method: 'POST',
      body,
      createdAt: 500 + index,
      attempts: 1,
      lastAttemptAt: 1000 + index,
      lastError: null,
      deadAt: 1000 + index,
      meta: { kind: kindOp === 'other' ? 'unknown' : kindOp },
      lastFailure: {
        code: `unknown_err_${index}`,
        status: statuses[index % statuses.length],
        at: 1000 + index,
        stage: stages[index % stages.length],
        disposition: dispositions[index % dispositions.length],
        message: `CANARY_G42_MESSAGE_${index}`,
      },
    });
  }
  return items;
}

function makeG42Input() {
  return {
    ...makeBaseInputFields(),
    outbox: { activeItems: [], deadItems: makeG42DeadItems() },
  };
}

function expectedLastEntryForG42(index) {
  const statuses = [0, 400, 401, 403, 404, 409, 413, 422, 429, 503, 999];
  const statusMap = { 0: '0', 400: '400', 401: '401', 403: '403', 404: '404', 409: '409', 413: '413', 422: '422', 429: '429' };
  const rawStatus = statuses[index % statuses.length];
  const stage = ['enqueue', 'replay', 'settle', 'finalize', 'readback', 'mystery'][index % 6];
  const disposition = ['conflict', 'retryable', 'permanent', 'ambiguous', 'weird'][index % 5];
  const kindOp = KIND_OP_KEYS[index % KIND_OP_KEYS.length];
  return {
    at: 1000 + index,
    kindOp,
    errorCode: 'other',
    status: rawStatus === 0 ? '0' : statusMap[rawStatus] ?? (rawStatus >= 500 && rawStatus <= 599 ? '5xx' : 'other'),
    stage: STAGE_KEYS.includes(stage) ? stage : 'other',
    disposition: DISPOSITION_KEYS.includes(disposition) ? disposition : 'other',
  };
}

function validateClosedMetrics(metrics) {
  const errors = [];
  if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) return { ok: false, errors: ['not-object'] };
  if (JSON.stringify(sortedKeys(metrics)) !== JSON.stringify(['eventCounters', 'metricsVersion', 'objectWriteFailures', 'schemaVersion'])) {
    errors.push('top-keys');
  }
  if (metrics.schemaVersion !== 1) errors.push('schemaVersion');
  if (metrics.metricsVersion !== 'evidence-observability-v1') errors.push('metricsVersion');
  if (!metrics.eventCounters || JSON.stringify(sortedKeys(metrics.eventCounters)) !== JSON.stringify([...EVENT_KEYS].sort())) {
    errors.push('eventCounters-keys');
  } else {
    for (const key of EVENT_KEYS) {
      if (!Number.isSafeInteger(metrics.eventCounters[key]) || metrics.eventCounters[key] < 0) errors.push(`event:${key}`);
    }
  }
  const failures = metrics.objectWriteFailures;
  if (!failures || JSON.stringify(sortedKeys(failures)) !== JSON.stringify(['byErrorCode', 'byKindOp', 'byStatus', 'last', 'total'])) {
    errors.push('failures-keys');
  } else {
    if (!Number.isSafeInteger(failures.total) || failures.total < 0) errors.push('failures-total');
    for (const [label, expectedKeys, map] of [
      ['byKindOp', KIND_OP_KEYS, failures.byKindOp],
      ['byErrorCode', ERROR_CODE_KEYS, failures.byErrorCode],
      ['byStatus', STATUS_BUCKETS, failures.byStatus],
    ]) {
      if (!map || JSON.stringify(sortedKeys(map)) !== JSON.stringify([...expectedKeys].sort())) {
        errors.push(`${label}-keys`);
        continue;
      }
      for (const key of expectedKeys) {
        if (!Number.isSafeInteger(map[key]) || map[key] < 0) errors.push(`${label}:${key}`);
      }
    }
    if (!Array.isArray(failures.last) || failures.last.length > 8) errors.push('last-shape');
    else {
      for (const entry of failures.last) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          errors.push('last-entry-object');
          continue;
        }
        const keys = Object.keys(entry);
        if (keys.some((key) => !LAST_ENTRY_KEYS.includes(key))) errors.push('last-entry-extra-key');
        if (!Number.isSafeInteger(entry.at) || entry.at < 0) errors.push('last-entry-at');
        if (!KIND_OP_KEYS.includes(entry.kindOp)) errors.push('last-entry-kindOp');
        if (!ERROR_CODE_KEYS.includes(entry.errorCode)) errors.push('last-entry-errorCode');
        if (!STATUS_BUCKETS.includes(entry.status)) errors.push('last-entry-status');
        if ('stage' in entry && !STAGE_KEYS.includes(entry.stage)) errors.push('last-entry-stage');
        if ('disposition' in entry && !DISPOSITION_KEYS.includes(entry.disposition)) errors.push('last-entry-disposition');
      }
    }
    const byKindSum = KIND_OP_KEYS.reduce((sum, key) => sum + failures.byKindOp[key], 0);
    const byErrorSum = ERROR_CODE_KEYS.reduce((sum, key) => sum + failures.byErrorCode[key], 0);
    const byStatusSum = STATUS_BUCKETS.reduce((sum, key) => sum + failures.byStatus[key], 0);
    if (!(failures.total === byKindSum && failures.total === byErrorSum && failures.total === byStatusSum)) {
      errors.push('four-value-equality');
    }
    if (failures.last.length > 8) errors.push('last-length');
  }
  return { ok: errors.length === 0, errors };
}

function assertNoFreeStrings(metrics) {
  const allowedValues = new Set([
    'evidence-observability-v1',
    ...EVENT_KEYS, ...KIND_OP_KEYS, ...ERROR_CODE_KEYS, ...STATUS_BUCKETS, ...STAGE_KEYS, ...DISPOSITION_KEYS,
  ]);
  const values = [];
  const visit = (value) => {
    if (typeof value === 'string') values.push(value);
    else if (Array.isArray(value)) for (const item of value) visit(item);
    else if (value && typeof value === 'object') for (const item of Object.values(value)) visit(item);
  };
  visit(metrics);
  for (const value of values) expect(allowedValues.has(value)).toBe(true);
}

async function setupRuntime({ withDiagnostics = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'pr4-metrics-'));
  const local = new SidecarLocalLayer({ root: join(home, 'memory-runtime'), now: () => NOW });
  await local.init();
  const fake = await startFakeCapability({ now: () => NOW, filterQuery: true });
  const client = new CapabilityClient({ baseUrl: fake.baseUrl, token: 'cap-token', retries: 0, retryDelayMs: 0 });
  const config = defaultSidecarConfig();
  config.http.port = 0;
  config.model.sourcePresent = false;
  const diagnostics = withDiagnostics
    ? new DiagnosticLog({ dir: join(home, 'diag'), now: () => NOW })
    : null;
  if (diagnostics) await diagnostics.init();
  const runtime = new SettlementRuntime({
    config,
    local,
    client,
    identity: { cloudId: 'cl_test', profileId: 'default', hostId: 'h_test' },
    policy: defaultSidecarPolicy(),
    dependencies: { b1ReleaseGate: true, runtimeUnicodeSupported: true, runtimeUnicodeVersion: '15.1.0' },
    autoStartReplayer: false,
    now: () => NOW,
    ...(diagnostics ? { diagnostics } : {}),
  });
  await runtime.init();
  const identity = { cloudId: 'cl_test', profileId: 'default', hostId: 'h_test' };
  const baseStatus = () => ({
    mode: 'immersive',
    identity,
    capability: { reachable: true, version: 1, lastOkAt: NOW, error: null },
    model: { configured: 'heuristic', active: 'heuristic', degraded: false, reason: null },
    limits: {
      maxChunkBytes: config.limits.maxChunkBytes,
      maxContextTokens: config.limits.maxContextTokens,
      maxRecall: config.limits.maxRecall,
    },
    warnings: [],
  });
  const server = new SidecarServer({
    config,
    hostToken: 'host-token',
    adminToken: 'admin-token',
    identity,
    getStatus: () => runtime.statusSnapshot(baseStatus()),
    ingest: runtime,
    namespaces: runtime,
    recall: runtime,
    objects: runtime,
    intervention: runtime,
    getDegraded: () => runtime.degraded,
  });
  await server.listen();
  cleanups.push(async () => {
    await runtime.stop().catch(() => undefined);
    await server.close().catch(() => undefined);
    await fake.close().catch(() => undefined);
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
  });
  return { home, local, fake, client, config, runtime, server, diagnostics, baseStatus, identity };
}

async function httpJson(url, headers = {}) {
  const response = await fetch(url, { headers });
  return { status: response.status, body: await response.json() };
}

describe('PR-4 evidence observability metrics aggregate G41/G42 and closed schema', () => {
  it('exposes only aggregate on sidecar/index (365) and keeps slot budget private', () => {
    const indexExports = runtimeExportNames(sidecarIndex);
    expect(indexExports).toHaveLength(365);
    expect(indexExports).toContain('aggregateEvidenceObservabilityMetrics');
    expect(indexExports).not.toContain('evidenceMetricsSlotBudget');
    expect(typeof sidecarIndex.aggregateEvidenceObservabilityMetrics).toBe('function');
    expect(Object.prototype.hasOwnProperty.call(sidecarIndex, 'evidenceMetricsSlotBudget')).toBe(false);
    const settlementExports = runtimeExportNames(settlementModule);
    expect(settlementExports).toContain('aggregateEvidenceObservabilityMetrics');
    expect(settlementExports).not.toContain('evidenceMetricsSlotBudget');
    expect(typeof aggregateEvidenceObservabilityMetrics).toBe('function');
  });

  it('G41: validates closed schema/15 event counters/other=0/total=1/slotBudget=57/four-value equality/no message', () => {
    const input = makeG41Input();
    const before = JSON.stringify(input);
    const metrics = aggregateEvidenceObservabilityMetrics(input);
    expect(JSON.stringify(input)).toBe(before);
    const validation = validateClosedMetrics(metrics);
    expect(validation).toEqual({ ok: true, errors: [] });
    expect(metrics.schemaVersion).toBe(1);
    expect(metrics.metricsVersion).toBe('evidence-observability-v1');
    expect(Object.keys(metrics)).toHaveLength(4);
    expect(sortedKeys(metrics.eventCounters)).toEqual([...EVENT_KEYS].sort());
    expect(Object.keys(metrics.eventCounters)).toHaveLength(15);
    expect(metrics.eventCounters.other).toBe(0);
    expect(metrics.eventCounters['ingest.accepted']).toBe(2);
    expect(metrics.eventCounters['ingest.settled']).toBe(1);
    expect(metrics.eventCounters['ingest.failed']).toBe(1);
    expect(metrics.eventCounters['recall.recalls']).toBe(1);
    expect(metrics.eventCounters['outbox.active']).toBe(0);
    expect(metrics.eventCounters['outbox.dead']).toBe(1);
    expect(metrics.objectWriteFailures.total).toBe(1);
    expect(metrics.objectWriteFailures.byKindOp.record).toBe(1);
    expect(metrics.objectWriteFailures.byErrorCode.validation_failed).toBe(1);
    expect(metrics.objectWriteFailures.byStatus['422']).toBe(1);
    expect(metrics.objectWriteFailures.last).toHaveLength(1);
    expect(metrics.objectWriteFailures.last[0]).toEqual({
      at: 1000, kindOp: 'record', errorCode: 'validation_failed', status: '422', stage: 'settle', disposition: 'permanent',
    });
    expect(metrics.objectWriteFailures.last[0]).not.toHaveProperty('message');
    expect(JSON.stringify(metrics)).not.toContain('canary');
    expect(JSON.stringify(metrics)).not.toContain('CANARY_G41');
    expect(slotBudget(metrics)).toBe(57);
    const failures = metrics.objectWriteFailures;
    const sums = [
      failures.total,
      KIND_OP_KEYS.reduce((sum, key) => sum + failures.byKindOp[key], 0),
      ERROR_CODE_KEYS.reduce((sum, key) => sum + failures.byErrorCode[key], 0),
      STATUS_BUCKETS.reduce((sum, key) => sum + failures.byStatus[key], 0),
    ];
    expect(sums).toEqual([1, 1, 1, 1]);
    expect(new Set(sums).size).toBe(1);
    assertNoFreeStrings(metrics);
  });

  it('G42: 40 dead items with 40 unknown codes -> byErrorCode.other=40, last=8, event other=0, slotBudget=64', () => {
    const input = makeG42Input();
    const metrics = aggregateEvidenceObservabilityMetrics(input);
    const validation = validateClosedMetrics(metrics);
    expect(validation).toEqual({ ok: true, errors: [] });
    expect(metrics.objectWriteFailures.total).toBe(40);
    expect(metrics.objectWriteFailures.byErrorCode.other).toBe(40);
    for (const code of ERROR_CODE_KEYS.filter((key) => key !== 'other')) {
      expect(metrics.objectWriteFailures.byErrorCode[code]).toBe(0);
    }
    expect(Object.keys(metrics.objectWriteFailures.byKindOp)).toHaveLength(6);
    expect(Object.keys(metrics.objectWriteFailures.byStatus)).toHaveLength(11);
    expect(metrics.eventCounters.other).toBe(0);
    expect(metrics.objectWriteFailures.last).toHaveLength(8);
    expect(metrics.objectWriteFailures.last.map((entry) => entry.at)).toEqual([1039, 1038, 1037, 1036, 1035, 1034, 1033, 1032]);
    expect(metrics.objectWriteFailures.last).toEqual([39, 38, 37, 36, 35, 34, 33, 32].map(expectedLastEntryForG42));
    expect(slotBudget(metrics)).toBe(64);
    const failures = metrics.objectWriteFailures;
    const sums = [
      failures.total,
      KIND_OP_KEYS.reduce((sum, key) => sum + failures.byKindOp[key], 0),
      ERROR_CODE_KEYS.reduce((sum, key) => sum + failures.byErrorCode[key], 0),
      STATUS_BUCKETS.reduce((sum, key) => sum + failures.byStatus[key], 0),
    ];
    expect(sums).toEqual([40, 40, 40, 40]);
    expect(JSON.stringify(metrics)).not.toContain('CANARY_G42');
    assertNoFreeStrings(metrics);
  });

  it('fails closed on invalid input with stable TypeError and ignores extra stats fields', () => {
    const invalidInputs = [
      null,
      [],
      {},
      makeBaseInputFields(),
      { ...makeBaseInputFields(), ingest: null, outbox: { activeItems: [], deadItems: [] } },
      { ...makeBaseInputFields(), ingest: { ...makeBaseInputFields().ingest, degraded: 'false' }, outbox: { activeItems: [], deadItems: [] } },
      { ...makeBaseInputFields(), ingest: { ...makeBaseInputFields().ingest, ingested: -1 }, outbox: { activeItems: [], deadItems: [] } },
      { ...makeBaseInputFields(), ingest: { ...makeBaseInputFields().ingest, ingested: 1.5 }, outbox: { activeItems: [], deadItems: [] } },
      { ...makeBaseInputFields(), recall: { ...makeBaseInputFields().recall, recalls: '1' }, outbox: { activeItems: [], deadItems: [] } },
      { ...makeBaseInputFields(), objects: { ...makeBaseInputFields().objects, compacts: NaN }, outbox: { activeItems: [], deadItems: [] } },
      { ...makeBaseInputFields(), outbox: { activeItems: null, deadItems: [] } },
      { ...makeBaseInputFields(), outbox: { activeItems: [], deadItems: ['bad'] } },
    ];
    for (const input of invalidInputs) {
      expect(() => aggregateEvidenceObservabilityMetrics(input)).toThrow(TypeError);
      try {
        aggregateEvidenceObservabilityMetrics(input);
      } catch (error) {
        expect(error.message).toBe('evidence-observability-metrics-input-invalid');
      }
    }
    const base = makeG41Input();
    const withExtras = {
      ...base,
      extraTop: true,
      ingest: { ...base.ingest, lastError: null, extraIngest: 1 },
      recall: { ...base.recall, lastPlanner: null, plannerQueue: { queued: 0 }, extraRecall: 'x' },
      objects: { ...base.objects, lastError: null, extraObjects: 2 },
      outbox: { ...base.outbox, extraOutbox: 3 },
    };
    const baseMetrics = aggregateEvidenceObservabilityMetrics(base);
    const extraMetrics = aggregateEvidenceObservabilityMetrics(withExtras);
    expect(extraMetrics).toEqual(baseMetrics);
    expect(extraMetrics.eventCounters.other).toBe(0);

    const fallbackInput = {
      ...makeBaseInputFields(),
      outbox: {
        activeItems: [],
        deadItems: [
          {
            version: 1, id: 'a', requestId: 'r1', endpoint: '/detail', method: 'POST', body: {},
            createdAt: 10, attempts: 1, lastAttemptAt: 20, lastError: null, deadAt: 30,
            error: 'revision_mismatch',
          },
          {
            version: 1, id: 'b', requestId: 'r2', endpoint: '/other', method: 'POST', body: {},
            createdAt: 11, attempts: 1, lastAttemptAt: 21, lastError: 'timeout', deadAt: 31,
            lastFailure: { code: 'payload_too_large', status: 503, at: 40, stage: 'weird', disposition: 'unknown' },
          },
          {
            version: 1, id: 'c', requestId: 'r3', endpoint: '/internal-object', method: 'POST',
            body: { kind: 'compact' }, createdAt: 12, attempts: 1, lastAttemptAt: 22, lastError: null,
            deadAt: 32,
            lastFailure: { code: 'mystery', status: 0, at: 50 },
          },
        ],
      },
    };
    const fallbackMetrics = aggregateEvidenceObservabilityMetrics(fallbackInput);
    expect(validateClosedMetrics(fallbackMetrics)).toEqual({ ok: true, errors: [] });
    expect(fallbackMetrics.objectWriteFailures.total).toBe(3);
    expect(fallbackMetrics.objectWriteFailures.byKindOp).toMatchObject({ detail: 1, compact: 1, other: 1 });
    expect(fallbackMetrics.objectWriteFailures.byErrorCode).toMatchObject({
      revision_mismatch: 1, payload_too_large: 1, other: 1,
    });
    expect(fallbackMetrics.objectWriteFailures.byErrorCode.timeout).toBe(0);
    expect(fallbackMetrics.objectWriteFailures.byStatus).toMatchObject({ '0': 1, '5xx': 1, other: 1 });
    const sortedLast = fallbackMetrics.objectWriteFailures.last;
    expect(sortedLast.map((entry) => entry.at)).toEqual([50, 40, 30]);
    expect(sortedLast[0]).toEqual({ at: 50, kindOp: 'compact', errorCode: 'other', status: '0' });
    expect(sortedLast[1]).toEqual({
      at: 40, kindOp: 'other', errorCode: 'payload_too_large', status: '5xx', stage: 'other', disposition: 'other',
    });
    expect(sortedLast[2]).toEqual({
      at: 30, kindOp: 'detail', errorCode: 'revision_mismatch', status: 'other',
    });
  });
});

describe('PR-4 /status old 22, G44 idempotency and /metrics 501', () => {
  it('preserves old 22 count/outbox scalars across statusSnapshot + /status HTTP and is idempotent', async () => {
    const { local, runtime, server, baseStatus } = await setupRuntime();
    await local.outbox.enqueue({
      id: 'ob_active_old22', requestId: 'req_active_old22', endpoint: '/write',
      body: { items: [] }, createdAt: NOW, expiresAt: NOW + 60_000,
    });
    await local.outbox.enqueue({
      id: 'ob_dead_old22', requestId: 'req_dead_old22', endpoint: '/write',
      body: { items: [] }, createdAt: NOW + 1, expiresAt: NOW + 60_000,
    });
    await local.outbox.deadLetter('ob_dead_old22', 'validation_failed', {
      code: 'validation_failed', status: 422, at: NOW + 2, stage: 'settle', disposition: 'permanent',
    });
    await runtime.handleRecall({ agentId: 'opencode', threadId: 'th_status', query: 'nothing', domains: ['user'], limit: 5 });
    const snapshot1 = await runtime.statusSnapshot(baseStatus());
    const stats = await local.stats();
    const outboxStats = await local.outbox.stats();
    const ingest = runtime.ingest.stats();
    const recall = runtime.recall.stats();
    const objects = runtime.objects.stats();
    const expectedCounts = {
      stagingChunks: stats.stagingChunks,
      localStagingChunks: stats.stagingChunks,
      traces: stats.traces,
      cachedRecords: stats.cacheEntries,
      detailCacheEntries: stats.detailCacheEntries,
      detailCacheBytes: stats.detailCacheBytes,
      outbox: stats.outboxItems,
      deadLetter: stats.deadLetter,
      localTraces: stats.traces,
      ingested: ingest.ingested,
      settled: ingest.settled,
      recalls: recall.recalls,
      contexts: recall.contexts,
      feedback: recall.feedback,
      recallSilent: recall.silent,
      compacts: objects.compacts,
      checkpoints: objects.checkpoints,
      selfRecords: objects.selfRecords,
      objectWritesQueued: objects.queued,
      objectWritesFailed: objects.failed,
    };
    expect(sortedKeys(snapshot1.counts)).toEqual([...OLD_22_COUNT_KEYS].sort());
    for (const key of OLD_22_COUNT_KEYS) {
      expect({ key, value: snapshot1.counts[key] }).toMatchObject({ key, value: expectedCounts[key] });
    }
    expect(snapshot1.outbox.items).toBe(outboxStats.items);
    expect(snapshot1.outbox.bytes).toBe(outboxStats.bytes);
    expect(snapshot1.counts.outbox).toBe(outboxStats.items);
    expect(snapshot1.details.outbox).toEqual({ items: outboxStats.items, bytes: outboxStats.bytes });
    expect(snapshot1.metrics).toBeTruthy();
    expect(validateClosedMetrics(snapshot1.metrics)).toEqual({ ok: true, errors: [] });
    expect(snapshot1.metrics.eventCounters['outbox.active']).toBe(1);
    expect(snapshot1.metrics.eventCounters['outbox.dead']).toBe(1);
    expect(snapshot1.metrics.eventCounters['recall.recalls']).toBe(1);
    expect(snapshot1.metrics.objectWriteFailures.total).toBe(1);
    expect(snapshot1.metrics.objectWriteFailures.byErrorCode.validation_failed).toBe(1);
    const snapshot2 = await runtime.statusSnapshot(baseStatus());
    expect(snapshot2.metrics).toEqual(snapshot1.metrics);
    expect(snapshot2.counts).toEqual(snapshot1.counts);
    expect(snapshot2.outbox).toEqual(snapshot1.outbox);
    expect(snapshot2.details.outbox).toEqual(snapshot1.details.outbox);
    expect(slotBudget(snapshot2.metrics)).toBeLessThanOrEqual(64);

    const statusRes = await httpJson(`${server.url}/status`, { authorization: 'Bearer host-token' });
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.ok).toBe(true);
    const httpStatus = statusRes.body.data;
    expect(httpStatus.metrics).toEqual(snapshot1.metrics);
    for (const key of OLD_22_COUNT_KEYS) expect(httpStatus.counts[key]).toBe(snapshot1.counts[key]);
    expect(httpStatus.outbox.items).toBe(snapshot1.outbox.items);
    expect(httpStatus.outbox.bytes).toBe(snapshot1.outbox.bytes);

    const metricsRes = await httpJson(`${server.url}/metrics`, { authorization: 'Bearer host-token' });
    expect(metricsRes.status).toBe(501);
    expect(metricsRes.body.ok).toBe(false);
    expect(metricsRes.body.error.code).toBe('not_implemented');

    const snapshot3 = await runtime.statusSnapshot(baseStatus());
    expect(snapshot3.metrics).toEqual(snapshot1.metrics);
    for (const key of OLD_22_COUNT_KEYS) expect(snapshot3.counts[key]).toBe(snapshot1.counts[key]);
  });
});

describe('PR-4 G43 privacy canary scope', () => {
  it('never leaks content/quote/outbox body canaries into statusSnapshot, /status, metrics or diagnostic log', async () => {
    const { local, fake, runtime, server, diagnostics, baseStatus } = await setupRuntime({ withDiagnostics: true });
    const canaries = {
      quote: 'CANARY_QUOTE_9f3a',
      pii: 'CANARY_PII_2b7c',
      secret: 'CANARY_SECRET_7e4d',
      path: '/private/canary/secret-file-8c9e.txt',
    };
    fake.setRecords([{
      id: '01PR4CANARYREC1',
      type: 'fact',
      kind: 'preference',
      domain: 'user',
      namespace: 'user',
      ownerType: 'user',
      ownerId: 'u_test',
      content: { entity: 'user', preferenceType: 'editor', value: canaries.quote, confidence: 0.99 },
      text: `I use ${canaries.quote}`,
      tags: [],
      provenance: {
        source: 'host',
        writerType: 'agent',
        writerId: 'opencode',
        extractor: 'host',
        confirmation: 'explicit',
        at: NOW,
        evidence: [{ quote: canaries.quote, quoteKind: 'quote', verification: 'verified' }],
      },
      validFrom: NOW - 1000,
      validTo: null,
      createdAt: NOW,
      updatedAt: NOW,
      detailAvailable: false,
      legacy: false,
      score: 0.9,
      why: 'keyword',
    }]);
    await runtime.handleRecall({
      agentId: 'opencode', threadId: 'th_canary', query: canaries.quote, domains: ['user'], limit: 5,
    });
    await local.putStagingChunk('cl_test', {
      schema: 1,
      id: 'rc_pr4_canary_1',
      threadId: 'th_canary',
      agentId: 'opencode',
      hostId: 'h_test',
      role: 'user',
      text: `staging ${canaries.quote} ${canaries.pii}`,
      mime: 'text/plain',
      at: NOW,
      contentHash: 'a'.repeat(64),
      redaction: { applied: false, rules: [] },
      expiresAt: NOW + 60_000,
    });
    await local.outbox.enqueue({
      id: 'ob_canary_active',
      requestId: 'req_canary_active',
      endpoint: '/write',
      body: { quote: canaries.quote, pii: canaries.pii, path: canaries.path },
      createdAt: NOW,
      expiresAt: NOW + 60_000,
    });
    await local.outbox.enqueue({
      id: 'ob_canary_dead',
      requestId: 'req_canary_dead',
      endpoint: '/write',
      body: { quote: canaries.quote, token: canaries.secret, path: canaries.path },
      createdAt: NOW + 1,
      expiresAt: NOW + 60_000,
    });
    await local.outbox.deadLetter('ob_canary_dead', 'validation_failed', {
      code: 'validation_failed', status: 422, at: NOW + 2, stage: 'settle',
      disposition: 'permanent', message: canaries.secret,
    });
    await diagnostics.append('error', 'outbox_dead', {
      requestId: 'req_canary_log', endpoint: '/write', operation: 'record',
      reason: 'validation_failed', stage: 'settle',
      content: canaries.quote, body: canaries.pii, text: canaries.path, message: canaries.secret,
    });
    const storedActive = await local.outbox.list();
    const storedDead = await local.outbox.listDead();
    expect(JSON.stringify(storedActive)).toContain(canaries.quote);
    expect(JSON.stringify(storedDead)).toContain(canaries.secret);
    expect(JSON.stringify(fake.records)).toContain(canaries.quote);

    const snapshot = await runtime.statusSnapshot(baseStatus());
    const metrics = snapshot.metrics;
    expect(validateClosedMetrics(metrics)).toEqual({ ok: true, errors: [] });
    const snapshotText = JSON.stringify(snapshot);
    const metricsText = JSON.stringify(metrics);
    for (const canary of Object.values(canaries)) {
      expect(snapshotText).not.toContain(canary);
      expect(metricsText).not.toContain(canary);
    }
    expect(metrics.objectWriteFailures.last.every((entry) => Object.keys(entry).every((key) => LAST_ENTRY_KEYS.includes(key)))).toBe(true);
    expect(JSON.stringify(metrics)).not.toContain('"message"');
    expect(JSON.stringify(metrics)).not.toContain('"details"');
    assertNoFreeStrings(metrics);
    const statusRes = await httpJson(`${server.url}/status`, { authorization: 'Bearer host-token' });
    expect(statusRes.status).toBe(200);
    const statusText = JSON.stringify(statusRes.body);
    for (const canary of Object.values(canaries)) {
      expect(statusText).not.toContain(canary);
    }
    const recent = await diagnostics.readRecent(200);
    const recentText = JSON.stringify(recent);
    const fileText = await readFile(diagnostics.currentPath, 'utf8');
    for (const canary of Object.values(canaries)) {
      expect(recentText).not.toContain(canary);
      expect(fileText).not.toContain(canary);
    }
    expect(recent.some((event) => event.event === 'outbox_dead')).toBe(true);
  });
});
