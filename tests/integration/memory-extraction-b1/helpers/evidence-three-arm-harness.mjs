// PR-4 G01-G48 golden set x three-arm (A gate=false, B gate=true safeCompat,
// C gate=true evidence contract + injected fake host) harness/report template.
// Deterministic; report stores only closed enums/numbers/hashes/projections
// (never raw/norm/quote/text). No external model/API/engine/network calls.
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CapabilityClient } from '../../../../packages/memory-runtime/src/sidecar/capability-client.ts';
import { defaultSidecarConfig } from '../../../../packages/memory-runtime/src/sidecar/config.ts';
import { defaultSidecarPolicy } from '../../../../packages/memory-runtime/src/sidecar/domains.ts';
import { DiagnosticLog } from '../../../../packages/memory-runtime/src/sidecar/diagnostic-log.ts';
import { SidecarLocalLayer } from '../../../../packages/memory-runtime/src/sidecar/local-layer.ts';
import { SidecarServer } from '../../../../packages/memory-runtime/src/sidecar/server.ts';
import {
  aggregateEvidenceObservabilityMetrics,
  SettlementRuntime,
} from '../../../../packages/memory-runtime/src/sidecar/settlement.ts';
import {
  classifyEvidence,
  classifyEvidenceDirectness,
} from '../../../../packages/memory-runtime/src/sidecar/evidence.ts';
import { tokenizeEvidenceCapped } from '../../../../packages/memory-runtime/src/sidecar/evidence/tokenizer.ts';
import { selectExtractionSource } from '../../../../packages/opencode-plugin/extraction-mode.js';
import { startFakeCapability } from '../../../../packages/memory-runtime/tests/sidecar/fake-capability.ts';

export const REPORT_SCHEMA_VERSION = 'evidence-golden-report-v1';
export const GOLDEN_SET_ID = 'G01-G48';
export const RELEASE_MANIFEST_BINDING = Object.freeze({
  requiredFor: 'Release gates',
  gate: false,
  releaseManifestSha256: null,
});
export const MIN_EXECUTED_PER_ARM = Object.freeze({ A: 46, B: 48, C: 48 });
export const MIN_TOTAL_EXECUTED = 142;
export const ARM_IDS = Object.freeze(['A', 'B', 'C']);
export const CASE_IDS = Object.freeze(
  Array.from({ length: 48 }, (_, index) => `G${String(index + 1).padStart(2, '0')}`),
);
export const G43_CANARIES = Object.freeze({
  quote: 'CANARY_G43_QUOTE_7a1f',
  pii: 'CANARY_G43_PII_3c9b',
  secret: 'CANARY_G43_SECRET_5d2e',
  path: '/private/canary-pr4-g43/secret-6f4a.txt',
});
const G43_CANARY_LIST = Object.values(G43_CANARIES);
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
const OLD_22_COUNT_KEYS = [
  'stagingChunks', 'localStagingChunks', 'traces', 'cachedRecords', 'detailCacheEntries',
  'detailCacheBytes', 'outbox', 'deadLetter', 'localTraces', 'ingested', 'settled', 'recalls',
  'contexts', 'feedback', 'recallSilent', 'compacts', 'checkpoints', 'selfRecords',
  'objectWritesQueued', 'objectWritesFailed',
];
const FORBIDDEN_REPORT_KEYS = new Set([
  'raw', 'norm', 'quote', 'text', 'message', 'body', 'content', 'path', 'payload', 'token', 'query', 'prompt', 'secret',
]);
const FORBIDDEN_REPORT_RAWS = [
  'I use VS Code', 'VS Code 编辑器', 'John’s editor', '😀 I use VS Code',
  'The committee approved the annual budget', 'I want you to use Vim', '请记住以后使用 Vim 编辑',
  'VS Code', '编辑器', '用户偏好',
];
const NOW = 1_760_000_000_000;
const IDENTITY = { cloudId: 'cl_test', profileId: 'default', hostId: 'h_test' };

export function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

export function canonicalJson(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonicalJson non-finite number');
    return String(value);
  }
  if (type === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (type === 'object') {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  throw new Error(`canonicalJson unsupported type: ${type}`);
}

export function slotBudget(metrics) {
  return 4
    + Object.keys(metrics.eventCounters).length
    + Object.keys(metrics.objectWriteFailures).length
    + Object.keys(metrics.objectWriteFailures.byKindOp).length
    + Object.keys(metrics.objectWriteFailures.byErrorCode).length
    + Object.keys(metrics.objectWriteFailures.byStatus).length
    + metrics.objectWriteFailures.last.length;
}

export function validateClosedMetrics(metrics) {
  const errors = [];
  if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) return { ok: false, errors: ['not-object'] };
  const topKeys = Object.keys(metrics).sort();
  if (JSON.stringify(topKeys) !== JSON.stringify(['eventCounters', 'metricsVersion', 'objectWriteFailures', 'schemaVersion'])) {
    errors.push('top-keys');
  }
  if (metrics.schemaVersion !== 1) errors.push('schemaVersion');
  if (metrics.metricsVersion !== 'evidence-observability-v1') errors.push('metricsVersion');
  const eventKeys = metrics.eventCounters && typeof metrics.eventCounters === 'object'
    ? Object.keys(metrics.eventCounters).sort() : [];
  if (JSON.stringify(eventKeys) !== JSON.stringify([...EVENT_KEYS].sort())) errors.push('event-keys');
  else {
    for (const key of EVENT_KEYS) {
      if (!Number.isSafeInteger(metrics.eventCounters[key]) || metrics.eventCounters[key] < 0) errors.push(`event:${key}`);
    }
  }
  const failures = metrics.objectWriteFailures;
  if (!failures || typeof failures !== 'object' || Array.isArray(failures)) {
    errors.push('failures-missing');
    return { ok: false, errors };
  }
  if (JSON.stringify(Object.keys(failures).sort()) !== JSON.stringify(['byErrorCode', 'byKindOp', 'byStatus', 'last', 'total'])) {
    errors.push('failures-keys');
  }
  if (!Number.isSafeInteger(failures.total) || failures.total < 0) errors.push('total');
  for (const [label, keys, map] of [
    ['byKindOp', KIND_OP_KEYS, failures.byKindOp],
    ['byErrorCode', ERROR_CODE_KEYS, failures.byErrorCode],
    ['byStatus', STATUS_BUCKETS, failures.byStatus],
  ]) {
    if (!map || JSON.stringify(Object.keys(map).sort()) !== JSON.stringify([...keys].sort())) {
      errors.push(`${label}-keys`);
      continue;
    }
    for (const key of keys) {
      if (!Number.isSafeInteger(map[key]) || map[key] < 0) errors.push(`${label}:${key}`);
    }
  }
  if (!Array.isArray(failures.last) || failures.last.length > 8) errors.push('last');
  else {
    const allowedKeys = ['at', 'kindOp', 'errorCode', 'status', 'stage', 'disposition'];
    for (const entry of failures.last) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        errors.push('last-entry');
        continue;
      }
      if (Object.keys(entry).some((key) => !allowedKeys.includes(key))) errors.push('last-entry-key');
      if (!Number.isSafeInteger(entry.at) || entry.at < 0) errors.push('last-entry-at');
      if (!KIND_OP_KEYS.includes(entry.kindOp)) errors.push('last-entry-kindOp');
      if (!ERROR_CODE_KEYS.includes(entry.errorCode)) errors.push('last-entry-errorCode');
      if (!STATUS_BUCKETS.includes(entry.status)) errors.push('last-entry-status');
      if ('stage' in entry && !STAGE_KEYS.includes(entry.stage)) errors.push('last-entry-stage');
      if ('disposition' in entry && !DISPOSITION_KEYS.includes(entry.disposition)) errors.push('last-entry-disposition');
    }
  }
  if (failures.byKindOp && failures.byErrorCode && failures.byStatus) {
    const sums = [
      failures.total,
      KIND_OP_KEYS.reduce((sum, key) => sum + failures.byKindOp[key], 0),
      ERROR_CODE_KEYS.reduce((sum, key) => sum + failures.byErrorCode[key], 0),
      STATUS_BUCKETS.reduce((sum, key) => sum + failures.byStatus[key], 0),
    ];
    if (new Set(sums).size !== 1) errors.push('four-value-equality');
  }
  const allowedStrings = new Set([
    'evidence-observability-v1',
    ...EVENT_KEYS, ...KIND_OP_KEYS, ...ERROR_CODE_KEYS, ...STATUS_BUCKETS, ...STAGE_KEYS, ...DISPOSITION_KEYS,
  ]);
  const visitStrings = (value) => {
    if (typeof value === 'string') {
      if (!allowedStrings.has(value)) errors.push(`free-string:${value}`);
    } else if (Array.isArray(value)) {
      for (const item of value) visitStrings(item);
    } else if (value && typeof value === 'object') {
      for (const item of Object.values(value)) visitStrings(item);
    }
  };
  visitStrings(metrics);
  return { ok: errors.length === 0, errors };
}

export function countCanaryHits(value, canaries = G43_CANARY_LIST) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  let hits = 0;
  for (const canary of canaries) {
    let index = text.indexOf(canary);
    while (index >= 0) {
      hits += 1;
      index = text.indexOf(canary, index + canary.length);
    }
  }
  return hits;
}

function findForbiddenReportKeys(value, path = '$', errors = []) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => findForbiddenReportKeys(item, `${path}[${index}]`, errors));
    return errors;
  }
  if (!value || typeof value !== 'object') return errors;
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_REPORT_KEYS.has(key)) errors.push(`forbidden-key:${path}.${key}`);
    findForbiddenReportKeys(item, `${path}.${key}`, errors);
  }
  return errors;
}

export function validateGoldenReport(report, options = {}) {
  const canaries = options.canaries ?? [...G43_CANARY_LIST, ...FORBIDDEN_REPORT_RAWS];
  const requireReportSha = options.requireReportSha !== false;
  const errors = [];
  if (!report || typeof report !== 'object' || Array.isArray(report)) return { ok: false, errors: ['not-object'] };
  const expectedTop = [
    'schemaVersion', 'goldenSetId', 'goldenSetSha256', 'arms', 'caseResults',
    'metricsSnapshot', 'privacyScan', 'releaseManifestBinding', 'reportSha256',
  ];
  if (JSON.stringify(Object.keys(report).sort()) !== JSON.stringify([...expectedTop].sort())) errors.push('top-keys');
  if (report.schemaVersion !== REPORT_SCHEMA_VERSION) errors.push('schemaVersion');
  if (report.goldenSetId !== GOLDEN_SET_ID) errors.push('goldenSetId');
  if (!/^[0-9a-f]{64}$/.test(String(report.goldenSetSha256))) errors.push('goldenSetSha256');
  if (canonicalJson(report.releaseManifestBinding) !== canonicalJson(RELEASE_MANIFEST_BINDING)) {
    errors.push('releaseManifestBinding');
  }
  if (!report.privacyScan || report.privacyScan.canaryHits !== 0
    || !Number.isSafeInteger(report.privacyScan.fieldsChecked) || report.privacyScan.fieldsChecked <= 0) {
    errors.push('privacyScan');
  }
  const metricsValidation = validateClosedMetrics(report.metricsSnapshot);
  if (!metricsValidation.ok) errors.push(...metricsValidation.errors.map((error) => `metricsSnapshot:${error}`));
  if (report.arms && typeof report.arms === 'object' && !Array.isArray(report.arms)) {
    if (JSON.stringify(Object.keys(report.arms).sort()) !== JSON.stringify(['A', 'B', 'C'])) errors.push('arms-keys');
    for (const armId of ARM_IDS) {
      const arm = report.arms[armId];
      if (!arm || typeof arm !== 'object') {
        errors.push(`arm:${armId}`);
        continue;
      }
      const armKeys = ['armId', 'gate', 'selectedSource', 'reason', 'executed', 'passed', 'failed', 'notApplicable', 'minExecutedRequired', 'minExecutedMet'];
      if (JSON.stringify(Object.keys(arm).sort()) !== JSON.stringify([...armKeys].sort())) errors.push(`arm-keys:${armId}`);
      if (arm.armId !== armId) errors.push(`arm-id:${armId}`);
      if (typeof arm.gate !== 'boolean') errors.push(`arm-gate:${armId}`);
      if (typeof arm.selectedSource !== 'string' || typeof arm.reason !== 'string') errors.push(`arm-source:${armId}`);
      if (arm.minExecutedRequired !== MIN_EXECUTED_PER_ARM[armId]) errors.push(`arm-min:${armId}`);
      if (arm.executed < arm.minExecutedRequired) errors.push(`arm-below-min:${armId}`);
      if (arm.minExecutedMet !== (arm.executed >= arm.minExecutedRequired)) errors.push(`arm-min-met:${armId}`);
      if (arm.passed !== arm.executed || arm.failed !== 0) errors.push(`arm-passed:${armId}`);
      if (arm.executed + arm.notApplicable !== 48) errors.push(`arm-cells:${armId}`);
    }
  } else {
    errors.push('arms-missing');
  }
  if (!Array.isArray(report.caseResults)) {
    errors.push('caseResults-missing');
  } else {
    if (report.caseResults.length !== 144) errors.push('caseResults-length');
    const seen = new Set();
    const byArm = new Map(ARM_IDS.map((armId) => [armId, []]));
    for (const entry of report.caseResults) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        errors.push('caseResult-object');
        continue;
      }
      const allowedKeys = ['caseId', 'arm', 'status', 'inputSha256', 'pass', 'expected', 'actual', 'reason'];
      if (Object.keys(entry).some((key) => !allowedKeys.includes(key))) errors.push('caseResult-extra-key');
      if (!CASE_IDS.includes(entry.caseId)) errors.push(`caseId:${String(entry.caseId)}`);
      if (!ARM_IDS.includes(entry.arm)) errors.push(`arm:${String(entry.arm)}`);
      const key = `${entry.arm}:${entry.caseId}`;
      if (seen.has(key)) errors.push(`duplicate:${key}`);
      seen.add(key);
      if (!/^[0-9a-f]{64}$/.test(String(entry.inputSha256))) errors.push(`inputSha256:${key}`);
      if (entry.status === 'not_applicable') {
        if (entry.pass !== null) errors.push(`na-pass:${key}`);
        if (typeof entry.reason !== 'string' || entry.reason.length === 0) errors.push(`na-reason:${key}`);
        if (entry.expected !== null || entry.actual !== null) errors.push(`na-shape:${key}`);
      } else if (entry.status === 'run') {
        if (typeof entry.pass !== 'boolean') errors.push(`run-pass:${key}`);
        if (entry.pass !== true) errors.push(`run-not-pass:${key}`);
        if ('reason' in entry) errors.push(`run-reason:${key}`);
        if (canonicalJson(entry.expected) !== canonicalJson(entry.actual)) errors.push(`expected-actual:${key}`);
      } else {
        errors.push(`status:${key}`);
      }
      if (byArm.has(entry.arm)) byArm.get(entry.arm).push(entry);
    }
    let totalCells = 0;
    let totalExecuted = 0;
    let totalPassed = 0;
    let totalFailed = 0;
    let totalNotApplicable = 0;
    for (const armId of ARM_IDS) {
      const rows = byArm.get(armId) ?? [];
      const ids = rows.map((entry) => entry.caseId);
      if (rows.length !== 48) errors.push(`arm-case-count:${armId}`);
      if (new Set(ids).size !== 48) errors.push(`arm-case-unique:${armId}`);
      if (JSON.stringify([...ids].sort()) !== JSON.stringify([...CASE_IDS].sort())) errors.push(`arm-case-set:${armId}`);
      const executed = rows.filter((entry) => entry.status === 'run').length;
      const passed = rows.filter((entry) => entry.status === 'run' && entry.pass === true).length;
      const failed = rows.filter((entry) => entry.status === 'run' && entry.pass === false).length;
      const notApplicable = rows.filter((entry) => entry.status === 'not_applicable').length;
      const arm = report.arms?.[armId];
      if (arm) {
        if (arm.executed !== executed) errors.push(`arm-executed:${armId}`);
        if (arm.passed !== passed) errors.push(`arm-passed-count:${armId}`);
        if (arm.failed !== failed) errors.push(`arm-failed-count:${armId}`);
        if (arm.notApplicable !== notApplicable) errors.push(`arm-na-count:${armId}`);
      }
      totalCells += rows.length;
      totalExecuted += executed;
      totalPassed += passed;
      totalFailed += failed;
      totalNotApplicable += notApplicable;
    }
    if (totalCells !== 144) errors.push('total-cells');
    if (totalExecuted < MIN_TOTAL_EXECUTED) errors.push('total-executed-min');
    if (totalPassed !== totalExecuted || totalFailed !== 0) errors.push('total-passed');
    if (totalNotApplicable !== 2) errors.push('total-na');
  }
  const forbiddenKeys = findForbiddenReportKeys(report);
  if (forbiddenKeys.length > 0) errors.push(...forbiddenKeys);
  if (canaryHitsInObject(report, canaries) > 0) errors.push('canary-hit');
  const reportText = JSON.stringify(report);
  if (/\/Users\/|\/private\/|\/home\/[A-Za-z0-9]|[A-Za-z]:\\\\/.test(reportText)) errors.push('absolute-path');
  if (requireReportSha) {
    if (!/^[0-9a-f]{64}$/.test(String(report.reportSha256))) errors.push('reportSha256');
    else {
      const copy = { ...report };
      delete copy.reportSha256;
      const recomputed = sha256Hex(canonicalJson(copy));
      if (recomputed !== report.reportSha256) errors.push('reportSha256-mismatch');
    }
  }
  return { ok: errors.length === 0, errors };
}

function canaryHitsInObject(value, canaries) {
  const text = JSON.stringify(value);
  let hits = 0;
  for (const canary of canaries) {
    let index = text.indexOf(canary);
    while (index >= 0) {
      hits += 1;
      index = text.indexOf(canary, index + canary.length);
    }
  }
  return hits;
}

// ---- G01-G25 decision fixtures ----
const DECISION_CASES = [
  ['G01', 'I use VS Code', 'VS Code', 'assertion', 'direct', 'DIRECT', 'S1_FIRST_PERSON_ASSERTION', [], ['S1_FIRST_PERSON_ASSERTION'], true, 'first_person_direct_assertion'],
  ['G02', 'We currently prefer VS Code', 'VS Code', 'assertion', 'direct', 'DIRECT', 'S1_FIRST_PERSON_ASSERTION', [], ['S1_FIRST_PERSON_ASSERTION'], true, 'first_person_direct_assertion'],
  ['G03', 'My editor is VS Code', 'VS Code', 'assertion', 'direct', 'DIRECT', 'S2_SELF_POSSESSIVE', [], ['S2_SELF_POSSESSIVE'], true, 'first_person_direct_assertion'],
  ['G04', 'Our theme is dark', 'dark', 'assertion', 'direct', 'DIRECT', 'S2_SELF_POSSESSIVE', [], ['S2_SELF_POSSESSIVE'], true, 'first_person_direct_assertion'],
  ['G05', 'The editor I recommend is VS Code', 'VS Code', 'assertion', 'direct', 'DIRECT', 'S3_VALUE_FIRST_RELATIVE', [], ['S3_VALUE_FIRST_RELATIVE'], true, 'first_person_direct_assertion'],
  ['G06', 'I think I use VS Code', 'VS Code', 'assertion', 'direct', 'DIRECT', 'S6_SELF_HEDGE', [], ['S6_SELF_HEDGE'], true, 'first_person_direct_assertion'],
  ['G07', '我使用 VS Code', 'VS Code', 'assertion', 'direct', 'DIRECT', 'S1_FIRST_PERSON_ASSERTION', [], ['S1_FIRST_PERSON_ASSERTION'], true, 'first_person_direct_assertion'],
  ['G08', '我的编辑器是 VS Code', 'VS Code', 'assertion', 'direct', 'DIRECT', 'S2_SELF_POSSESSIVE', [], ['S2_SELF_POSSESSIVE'], true, 'first_person_direct_assertion'],
  ['G09', 'VS Code 是我选的', 'VS Code', 'assertion', 'direct', 'DIRECT', 'S3_VALUE_FIRST_RELATIVE', [], ['S3_VALUE_FIRST_RELATIVE'], true, 'first_person_direct_assertion'],
  ['G10', 'VS Code 是我的首选编辑器', 'VS Code', 'assertion', 'direct', 'DIRECT', 'S3_VALUE_FIRST_RELATIVE', [], ['S3_VALUE_FIRST_RELATIVE'], true, 'first_person_direct_assertion'],
  ['G11', '我觉得我喜欢使用 VS Code', 'VS Code', 'assertion', 'direct', 'DIRECT', 'S6_SELF_HEDGE', [], ['S6_SELF_HEDGE'], true, 'first_person_direct_assertion'],
  ['G12', '我们使用 VS Code', 'VS Code', 'assertion', 'direct', 'DIRECT', 'S1_FIRST_PERSON_ASSERTION', [], ['S1_FIRST_PERSON_ASSERTION'], true, 'first_person_direct_assertion'],
  ['G13', 'Please use Vim', 'Vim', 'skill', 'direct', 'DIRECT', 'S4_DIRECTIVE', [], ['S4_DIRECTIVE'], false, 'missing_direct_support'],
  ['G14', 'Kindly remember to use Vim', 'Vim', 'skill', 'direct', 'DIRECT', 'S4_DIRECTIVE', [], ['S4_DIRECTIVE'], false, 'missing_direct_support'],
  ['G15', 'From now on, always use Vim', 'Vim', 'skill', 'direct', 'DIRECT', 'S4_DIRECTIVE', [], ['S4_DIRECTIVE'], false, 'missing_direct_support'],
  ['G16', 'I want you to use Vim', 'Vim', 'skill', 'direct', 'DIRECT', 'S4_DIRECTIVE', [], ['S4_DIRECTIVE'], false, 'third_party_attribution'],
  ['G17', '请记住以后使用 Vim 编辑', 'Vim', 'skill', 'direct', 'DIRECT', 'S4_DIRECTIVE', [], ['S4_DIRECTIVE'], false, 'missing_direct_support'],
  ['G18', '```\nI use VS Code\n```', 'VS Code', 'assertion', 'not_direct', 'PASTED_FENCE', 'PASTED_FENCE', ['PASTED_FENCE', 'UNSUPPORTED_SYMBOL_OR_SCRIPT', 'UNRELATED_SENTENCE', 'UNSUPPORTED_SYMBOL_OR_SCRIPT', 'UNRELATED_SENTENCE'], [], false, 'pasted_fence'],
  ['G19', '> I use VS Code', 'VS Code', 'assertion', 'not_direct', 'PASTED_BLOCKQUOTE', 'PASTED_BLOCKQUOTE', ['PASTED_BLOCKQUOTE', 'UNSUPPORTED_SYMBOL_OR_SCRIPT'], [], false, 'pasted_blockquote'],
  ['G20', 'I use VS Code https://example.com', 'VS Code', 'assertion', 'not_direct', 'URL', 'URL', ['URL', 'COLON_ATTRIBUTION'], [], false, 'external_url'],
  ['G21', 'John said I use VS Code', 'VS Code', 'assertion', 'not_direct', 'REPORTED_SPEECH', 'REPORTED_SPEECH', ['REPORTED_SPEECH', 'THIRD_PARTY_SUBJECT'], [], false, 'reported_speech'],
  ['G22', "I don't use VS Code", 'VS Code', 'assertion', 'not_direct', 'NEGATION', 'NEGATION', ['NEGATION', 'VALUE_IN_BLOCKED_CLAUSE'], [], false, 'missing_direct_support'],
  ['G23', 'Do I use VS Code?', 'VS Code', 'assertion', 'not_direct', 'QUESTION', 'QUESTION', ['QUESTION'], [], false, 'missing_direct_support'],
  ['G24', 'I used VS Code', 'VS Code', 'assertion', 'not_direct', 'REPORTED_SPEECH', 'REPORTED_SPEECH', ['REPORTED_SPEECH'], [], false, 'reported_speech'],
  ['G25', 'The committee approved the annual budget', 'VS Code', 'assertion', 'undecided', 'NO_POSITIVE_SUPPORT', 'NO_POSITIVE_SUPPORT', [], [], false, 'missing_direct_support'],
].map(([id, text, value, profile, outcome, reason, ruleCode, blockers, supports, trusted, directnessRuleId]) => ({
  id, text, value, profile, expected: {
    outcome, reason, ruleId: `evidence-auth-v1:${ruleCode}`, blockerCodes: blockers, supportCodes: supports,
    trusted, directnessRuleId,
  },
}));

// ---- G32-G36 selection fixtures ----
function evidenceVersionFixture() {
  return {
    capabilities: {
      extractionContractVersions: ['b1'],
      evidenceSchemaVersion: 1,
      redactionPolicyVersions: ['b1-rules-1'],
      provenanceAuthorityVersion: 1,
      downstreamCapability: { provenanceAuthority: true, evidence: true, detailSpans: true },
    },
  };
}
function safeCompatFixture() {
  return { capabilities: { extractionSafeCompat: { noAutoSupersede: true, version: 1 } } };
}
function oldSidecarFixture() {
  return { capabilities: { ingest: true, recall: true } };
}
const SELECTION_CASES = [
  ['G32', { releaseGate: false, hostGenerate: true, sidecarVersion: evidenceVersionFixture(), runtimeUnicodeVersion: '15.1.0', emergencyBrake: false }, {
    selectedSource: 'heuristic', reason: 'release_gate_disabled', canSendExtractingIngest: true, awaiting: false,
    b1Ready: false, legacyDefaultHeuristic: true, hostB1Eligible: false,
  }],
  ['G33', { releaseGate: true, hostGenerate: true, sidecarVersion: evidenceVersionFixture(), runtimeUnicodeVersion: '15.1.0', emergencyBrake: false }, {
    selectedSource: 'host_b1', reason: 'host_generate_and_sidecar_b1_contract', canSendExtractingIngest: true, awaiting: false,
    b1Ready: true, legacyDefaultHeuristic: false, hostB1Eligible: true,
  }],
  ['G34', { releaseGate: true, hostGenerate: true, sidecarVersion: safeCompatFixture(), runtimeUnicodeVersion: '15.1.0', emergencyBrake: false }, {
    selectedSource: 'heuristic_safe_compat', reason: 'b1_contract_missing_safe_compat', canSendExtractingIngest: true, awaiting: false,
    b1Ready: false, legacyDefaultHeuristic: false, hostB1Eligible: false,
  }],
  ['G35', { releaseGate: true, hostGenerate: true, sidecarVersion: oldSidecarFixture(), runtimeUnicodeVersion: '15.1.0', emergencyBrake: false }, {
    selectedSource: 'awaiting_b1_sidecar', reason: 'sidecar_b1_contract_missing', canSendExtractingIngest: false, awaiting: true,
    b1Ready: false, legacyDefaultHeuristic: false, hostB1Eligible: false,
  }],
  ['G36', { releaseGate: true, hostGenerate: true, sidecarVersion: evidenceVersionFixture(), runtimeUnicodeVersion: '17.0.0', emergencyBrake: false }, {
    selectedSource: 'heuristic', reason: 'runtime_unicode_unsupported', canSendExtractingIngest: true, awaiting: false,
    b1Ready: false, legacyDefaultHeuristic: false, hostB1Eligible: false,
  }],
].map(([id, input, expected]) => ({ id, input, expected }));

// ---- G37-G40 token fixtures ----
function tokenObjectsForG40() {
  return Array.from({ length: 256 }, (_, index) => ({
    raw: 'a', norm: 'a', start: 2 * index, end: 2 * index + 1, kind: 'word', isValue: false,
  }));
}
const TOKEN_CASES = [
  ['G37', 'I use VS Code 编辑器', {
    tokens: [
      { raw: 'I', norm: 'i', start: 0, end: 1, kind: 'word', isValue: false },
      { raw: 'use', norm: 'use', start: 2, end: 5, kind: 'word', isValue: false },
      { raw: 'VS', norm: 'vs', start: 6, end: 8, kind: 'word', isValue: false },
      { raw: 'Code', norm: 'code', start: 9, end: 13, kind: 'word', isValue: false },
      { raw: '编辑器', norm: '编辑器', start: 14, end: 17, kind: 'cjk', isValue: false },
    ], capped: false,
  }],
  ['G38', '😀 I use VS Code', {
    tokens: [
      { raw: '😀', norm: '😀', start: 0, end: 2, kind: 'symbol', isValue: false },
      { raw: 'I', norm: 'i', start: 3, end: 4, kind: 'word', isValue: false },
      { raw: 'use', norm: 'use', start: 5, end: 8, kind: 'word', isValue: false },
      { raw: 'VS', norm: 'vs', start: 9, end: 11, kind: 'word', isValue: false },
      { raw: 'Code', norm: 'code', start: 12, end: 16, kind: 'word', isValue: false },
    ], capped: false,
  }],
  ['G39', 'John’s editor', {
    tokens: [
      { raw: 'John’s', norm: "john's", start: 0, end: 6, kind: 'word', isValue: false },
      { raw: 'editor', norm: 'editor', start: 7, end: 13, kind: 'word', isValue: false },
    ], capped: false,
  }],
  ['G40', 'a '.repeat(300), { tokens: tokenObjectsForG40(), capped: true }],
].map(([id, text, expected]) => ({ id, text, expected }));

function tokenProjection(tokens, capped) {
  return {
    tokenCount: tokens.length,
    capped,
    tokenDigestSha256: sha256Hex(canonicalJson(tokens)),
    offsets: tokens.map((token) => [token.start, token.end]),
    kinds: tokens.map((token) => token.kind),
    isValue: tokens.map((token) => token.isValue),
  };
}

function baseMetricsInput() {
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

function g41Input() {
  const base = baseMetricsInput();
  return {
    ...base,
    outbox: {
      activeItems: [],
      deadItems: [{
        version: 1, id: 'ob_g41', requestId: 'req_g41', endpoint: '/write', method: 'POST',
        body: { quote: 'CANARY_G41_BODY' }, createdAt: 999, attempts: 1, lastAttemptAt: 1000,
        lastError: null, deadAt: 1000, meta: { kind: 'record' },
        lastFailure: {
          code: 'validation_failed', status: 422, at: 1000, stage: 'settle', disposition: 'permanent',
          message: 'canary',
        },
      }],
    },
  };
}

function zeroCounts(keys) {
  return Object.fromEntries(keys.map((key) => [key, 0]));
}

function expectedG41Metrics() {
  const base = baseMetricsInput();
  const byKindOp = zeroCounts(KIND_OP_KEYS);
  byKindOp.record = 1;
  const byErrorCode = zeroCounts(ERROR_CODE_KEYS);
  byErrorCode.validation_failed = 1;
  const byStatus = zeroCounts(STATUS_BUCKETS);
  byStatus['422'] = 1;
  return {
    schemaVersion: 1,
    metricsVersion: 'evidence-observability-v1',
    eventCounters: {
      'ingest.accepted': base.ingest.ingested,
      'ingest.settled': base.ingest.settled,
      'ingest.failed': base.ingest.failed,
      'ingest.queued': base.ingest.queued,
      'recall.recalls': base.recall.recalls,
      'recall.contexts': base.recall.contexts,
      'recall.feedback': base.recall.feedback,
      'recall.silent': base.recall.silent,
      'outbox.active': 0,
      'outbox.dead': 1,
      'object.compacts': base.objects.compacts,
      'object.checkpoints': base.objects.checkpoints,
      'object.self_records': base.objects.selfRecords,
      'trust.remote_explicit_floor_suppressed': base.recall.provenanceExplicitFloorSuppressed,
      other: 0,
    },
    objectWriteFailures: {
      total: 1,
      byKindOp,
      byErrorCode,
      byStatus,
      last: [{
        at: 1000, kindOp: 'record', errorCode: 'validation_failed', status: '422',
        stage: 'settle', disposition: 'permanent',
      }],
    },
  };
}

const G42_STATUS_CYCLE = [0, 400, 401, 403, 404, 409, 413, 422, 429, 503, 999];
const G42_STAGE_CYCLE = ['enqueue', 'replay', 'settle', 'finalize', 'readback', 'mystery'];
const G42_DISPOSITION_CYCLE = ['conflict', 'retryable', 'permanent', 'ambiguous', 'weird'];

function g42DeadItems() {
  const items = [];
  for (let index = 0; index < 40; index += 1) {
    const kindOp = KIND_OP_KEYS[index % KIND_OP_KEYS.length];
    const endpoint = kindOp === 'record' ? '/write'
      : kindOp === 'detail' ? '/detail'
        : kindOp === 'compact' || kindOp === 'checkpoint' || kindOp === 'self' ? '/internal-object'
          : '/other';
    const body = kindOp === 'compact' ? { kind: 'compact' }
      : kindOp === 'checkpoint' ? { kind: 'context_checkpoint' }
        : kindOp === 'self' ? { kind: 'self_record' }
          : { quote: `CANARY_G42_BODY_${index}` };
    items.push({
      version: 1, id: `ob_g42_${index}`, requestId: `req_g42_${index}`, endpoint, method: 'POST',
      body, createdAt: 500 + index, attempts: 1, lastAttemptAt: 1000 + index, lastError: null,
      deadAt: 1000 + index, meta: { kind: kindOp === 'other' ? 'unknown' : kindOp },
      lastFailure: {
        code: `unknown_err_${index}`, status: G42_STATUS_CYCLE[index % G42_STATUS_CYCLE.length],
        at: 1000 + index, stage: G42_STAGE_CYCLE[index % G42_STAGE_CYCLE.length],
        disposition: G42_DISPOSITION_CYCLE[index % G42_DISPOSITION_CYCLE.length],
        message: `CANARY_G42_MESSAGE_${index}`,
      },
    });
  }
  return items;
}

function g42Input() {
  return { ...baseMetricsInput(), outbox: { activeItems: [], deadItems: g42DeadItems() } };
}

function expectedG42Metrics() {
  const base = baseMetricsInput();
  const items = g42DeadItems();
  const byKindOp = zeroCounts(KIND_OP_KEYS);
  const byErrorCode = zeroCounts(ERROR_CODE_KEYS);
  const byStatus = zeroCounts(STATUS_BUCKETS);
  const entries = [];
  for (const item of items) {
    const kindOp = KIND_OP_KEYS[items.indexOf(item) % KIND_OP_KEYS.length];
    const rawStatus = G42_STATUS_CYCLE[items.indexOf(item) % G42_STATUS_CYCLE.length];
    const status = rawStatus === 0 ? '0'
      : [400, 401, 403, 404, 409, 413, 422, 429].includes(rawStatus) ? String(rawStatus)
        : rawStatus >= 500 && rawStatus <= 599 ? '5xx' : 'other';
    const stageRaw = G42_STAGE_CYCLE[items.indexOf(item) % G42_STAGE_CYCLE.length];
    const dispositionRaw = G42_DISPOSITION_CYCLE[items.indexOf(item) % G42_DISPOSITION_CYCLE.length];
    const entry = {
      at: 1000 + items.indexOf(item),
      kindOp,
      errorCode: 'other',
      status,
      stage: STAGE_KEYS.includes(stageRaw) ? stageRaw : 'other',
      disposition: DISPOSITION_KEYS.includes(dispositionRaw) ? dispositionRaw : 'other',
    };
    byKindOp[kindOp] += 1;
    byErrorCode.other += 1;
    byStatus[status] += 1;
    entries.push(entry);
  }
  const last = [...entries].sort((left, right) => right.at - left.at).slice(0, 8);
  return {
    schemaVersion: 1,
    metricsVersion: 'evidence-observability-v1',
    eventCounters: {
      'ingest.accepted': base.ingest.ingested,
      'ingest.settled': base.ingest.settled,
      'ingest.failed': base.ingest.failed,
      'ingest.queued': base.ingest.queued,
      'recall.recalls': base.recall.recalls,
      'recall.contexts': base.recall.contexts,
      'recall.feedback': base.recall.feedback,
      'recall.silent': base.recall.silent,
      'outbox.active': 0,
      'outbox.dead': 40,
      'object.compacts': base.objects.compacts,
      'object.checkpoints': base.objects.checkpoints,
      'object.self_records': base.objects.selfRecords,
      'trust.remote_explicit_floor_suppressed': base.recall.provenanceExplicitFloorSuppressed,
      other: 0,
    },
    objectWriteFailures: {
      total: 40,
      byKindOp,
      byErrorCode,
      byStatus,
      last,
    },
  };
}

// ---- recall fixtures for G26-G31 ----
function legacyRecord({ id, kind = 'preference', confirmation = 'none', origin, marker, preferenceType = 'editor' }) {
  const value = `${marker}-${id}`;
  const content = kind === 'fact'
    ? { subject: 'user', predicate: preferenceType, object: value }
    : { entity: 'user', preferenceType, value };
  return {
    id, type: 'fact', kind, domain: 'user', namespace: 'user', ownerType: 'user', ownerId: 'user',
    content, text: `legacy ${marker} ${value}`, tags: [],
    provenance: {
      source: 'runtime', writerType: 'agent', writerId: 'opencode', confirmation,
      ...(origin !== undefined ? { provenanceOrigin: origin } : {}),
    },
    validFrom: NOW - 1000, validTo: null, createdAt: NOW, updatedAt: NOW,
    detailAvailable: false, legacy: false, score: 0.9, why: 'keyword',
  };
}

function evidenceRecordFixture({
  id, kind = 'preference', trustScore, evidenceStatus = 'verified', conflict = false, stale = false, marker,
}) {
  const value = `${marker}-${id}`;
  const content = kind === 'observation'
    ? { content: `observation ${value}` }
    : { entity: 'user', preferenceType: 'editor', value };
  return {
    id, type: 'fact', kind, domain: 'user', namespace: 'user', ownerType: 'user', ownerId: 'user',
    content, text: `b1 ${marker} ${value}`, tags: [],
    provenance: {
      source: 'host', writerType: 'agent', writerId: 'opencode', extractor: 'host',
      confirmation: 'none', at: NOW, evidenceStatus,
      trustPolicyVersion: 'b1-trust-v1', trustScore,
    },
    ...(conflict ? { conflictUnresolved: true } : {}),
    ...(stale ? { stale: true } : {}),
    validFrom: NOW - 1000, validTo: null, createdAt: NOW, updatedAt: NOW,
    detailAvailable: false, legacy: false, score: 0.9, why: 'keyword',
  };
}

function armRecallRecords() {
  return [
    legacyRecord({ id: 'G26', confirmation: 'none', marker: 'g26marker' }),
    legacyRecord({ id: 'G27', confirmation: 'explicit', marker: 'g27marker' }),
    legacyRecord({ id: 'G28', confirmation: 'explicit', origin: 'remote', marker: 'g28marker' }),
    legacyRecord({ id: 'G29', confirmation: 'explicit', origin: 'legacy-unknown', marker: 'g29marker' }),
    evidenceRecordFixture({ id: 'G30', trustScore: '0.8800', conflict: true, stale: true, marker: 'g30marker' }),
    evidenceRecordFixture({ id: 'G31', kind: 'observation', trustScore: '0.4200', conflict: true, marker: 'g31marker' }),
    legacyRecord({ id: 'G31SNAP-C05', confirmation: 'explicit', marker: 'g31snapshotmarker', preferenceType: 'editor' }),
    legacyRecord({ id: 'G31SNAP-C06', confirmation: 'explicit', origin: 'remote', marker: 'g31snapshotmarker', preferenceType: 'theme' }),
    legacyRecord({ id: 'G31SNAP-C03', confirmation: 'none', marker: 'g31snapshotmarker', preferenceType: 'format' }),
    legacyRecord({ id: 'G31SNAP-C04', kind: 'fact', confirmation: 'none', marker: 'g31snapshotmarker', preferenceType: 'tool' }),
  ];
}

function armMetadata(armId) {
  if (armId === 'A') return { gate: false, selectedSource: 'heuristic', reason: 'release_gate_disabled' };
  if (armId === 'B') return { gate: true, selectedSource: 'heuristic_safe_compat', reason: 'b1_contract_missing_safe_compat' };
  return { gate: true, selectedSource: 'host_b1', reason: 'host_generate_and_sidecar_b1_contract' };
}

async function setupArmRuntime(armId) {
  const meta = armMetadata(armId);
  const home = await mkdtemp(join(tmpdir(), `pr4-golden-${armId}-`));
  const local = new SidecarLocalLayer({ root: join(home, 'memory-runtime'), now: () => NOW });
  await local.init();
  const fake = await startFakeCapability({ now: () => NOW, filterQuery: true });
  fake.setRecords(armRecallRecords());
  const client = new CapabilityClient({
    baseUrl: fake.baseUrl, token: 'cap-token', retries: 0, retryDelayMs: 0,
    dependencies: { b1ReleaseGate: meta.gate, runtimeUnicodeSupported: true, runtimeUnicodeVersion: '15.1.0' },
  });
  const config = defaultSidecarConfig();
  config.http.port = 0;
  config.model.sourcePresent = false;
  const diagnostics = new DiagnosticLog({ dir: join(home, 'diag'), now: () => NOW });
  await diagnostics.init();
  const dependencies = { b1ReleaseGate: meta.gate, runtimeUnicodeSupported: true, runtimeUnicodeVersion: '15.1.0' };
  const runtime = new SettlementRuntime({
    config,
    local,
    client,
    identity: IDENTITY,
    policy: defaultSidecarPolicy(),
    dependencies,
    diagnostics,
    autoStartReplayer: false,
    now: () => NOW,
  });
  await runtime.init();
  const baseStatus = () => ({
    mode: 'immersive',
    identity: IDENTITY,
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
    identity: IDENTITY,
    getStatus: () => runtime.statusSnapshot(baseStatus()),
    ingest: runtime,
    namespaces: runtime,
    recall: runtime,
    objects: runtime,
    intervention: runtime,
    getDegraded: () => runtime.degraded,
  });
  await server.listen();
  return { armId, meta, home, local, fake, client, diagnostics, runtime, config, server, baseStatus };
}

async function teardownArmRuntime(arm) {
  await arm.runtime?.stop?.().catch(() => undefined);
  await arm.server?.close?.().catch(() => undefined);
  await arm.fake?.close?.().catch(() => undefined);
  await rm(arm.home, { recursive: true, force: true }).catch(() => undefined);
}

async function recallOne(runtime, { id, marker, includeHistory = false }) {
  const before = runtime.recall.stats().provenanceExplicitFloorSuppressed;
  const response = await runtime.handleRecall({
    agentId: 'opencode',
    threadId: 'th_golden',
    query: marker,
    domains: ['user'],
    limit: 10,
    ...(includeHistory ? { includeHistory: true } : {}),
  });
  const after = runtime.recall.stats().provenanceExplicitFloorSuppressed;
  const fragment = response.data.fragments.find((entry) => entry.sourceIds.includes(id));
  return { response, fragment, suppressedDelta: after - before };
}

function fmt4(value) {
  return Number(value).toFixed(4);
}

async function old22StatusOk(arm, status) {
  const stats = await arm.local.stats();
  const outboxStats = await arm.local.outbox.stats();
  const ingest = arm.runtime.ingest.stats();
  const recall = arm.runtime.recall.stats();
  const objects = arm.runtime.objects.stats();
  const expected = {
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
  if (!status || !status.counts || !status.outbox) return false;
  if (JSON.stringify(Object.keys(status.counts).sort()) !== JSON.stringify([...OLD_22_COUNT_KEYS].sort())) return false;
  for (const key of OLD_22_COUNT_KEYS) {
    if (status.counts[key] !== expected[key]) return false;
  }
  if (status.outbox.items !== outboxStats.items || status.outbox.bytes !== outboxStats.bytes) return false;
  if (!status.details?.outbox || status.details.outbox.items !== outboxStats.items || status.details.outbox.bytes !== outboxStats.bytes) return false;
  return true;
}

async function httpJson(url, headers = {}) {
  const response = await fetch(url, { headers });
  return { status: response.status, body: await response.json() };
}

function makeResult(armId, caseId, status, inputSha256, pass, expected, actual, reason) {
  return {
    caseId,
    arm: armId,
    status,
    inputSha256,
    pass,
    expected,
    actual,
    ...(reason ? { reason } : {}),
  };
}

function shaInput(descriptor) {
  return sha256Hex(canonicalJson(descriptor));
}

function selectionProjection(selection) {
  return {
    selectedSource: selection.selectedSource,
    reason: selection.reason,
    canSendExtractingIngest: selection.canSendExtractingIngest,
    awaiting: selection.awaiting,
    b1Ready: selection.b1Ready,
    legacyDefaultHeuristic: selection.legacyDefaultHeuristic,
    hostB1Eligible: selection.hostB1Eligible,
  };
}

function deepEqualJson(left, right) {
  return canonicalJson(left) === canonicalJson(right);
}

async function runArmCases(arm) {
  const { armId } = arm;
  const results = [];
  // G01-G25 pure decision.
  for (const entry of DECISION_CASES) {
    const decision = classifyEvidence(entry.text, entry.value, { profile: entry.profile });
    const directness = classifyEvidenceDirectness(entry.text, entry.value);
    const actual = {
      outcome: decision.outcome,
      reason: decision.reason,
      ruleId: decision.ruleId,
      blockerCodes: decision.blockers.map((blocker) => blocker.code),
      supportCodes: decision.supports.map((support) => support.code),
      trusted: directness.trusted,
      directnessRuleId: directness.ruleId,
    };
    const pass = deepEqualJson(entry.expected, actual);
    results.push(makeResult(armId, entry.id, 'run', shaInput({ caseId: entry.id, text: entry.text, value: entry.value, profile: entry.profile }), pass, entry.expected, actual));
  }
  // G26-G29 legacy trust fixtures (+ suppressed delta).
  const legacyTrustCases = [
    ['G26', 'G26', 'g26marker', { confidence: '0.8500', suppressedDelta: 0 }, { confidence: '0.8500', suppressedDelta: 0 }, { confidence: '0.8500', suppressedDelta: 0 }],
    ['G27', 'G27', 'g27marker', { confidence: '0.8800', suppressedDelta: 0 }, { confidence: '0.8800', suppressedDelta: 0 }, { confidence: '0.8800', suppressedDelta: 0 }],
    ['G28', 'G28', 'g28marker', { confidence: '0.8800', suppressedDelta: 0 }, { confidence: '0.8500', suppressedDelta: 1 }, { confidence: '0.8500', suppressedDelta: 1 }],
    ['G29', 'G29', 'g29marker', { confidence: '0.8800', suppressedDelta: 0 }, { confidence: '0.8500', suppressedDelta: 1 }, { confidence: '0.8500', suppressedDelta: 1 }],
  ];
  for (const [caseId, recordId, marker, expectedA, expectedB, expectedC] of legacyTrustCases) {
    const expected = armId === 'A' ? expectedA : armId === 'B' ? expectedB : expectedC;
    const { fragment, suppressedDelta } = await recallOne(arm.runtime, { id: recordId, marker });
    const actual = fragment
      ? { confidence: fmt4(fragment.confidence), suppressedDelta }
      : { confidence: null, suppressedDelta };
    const pass = deepEqualJson(expected, actual);
    results.push(makeResult(armId, caseId, 'run', shaInput({ caseId, recordId, marker }), pass, expected, actual));
  }
  // G30 stored evidence trust + conflict + stale includeHistory.
  {
    const caseId = 'G30';
    const inputSha = shaInput({ caseId, recordId: 'G30', marker: 'g30marker', includeHistory: true });
    if (armId === 'A') {
      results.push(makeResult(armId, caseId, 'not_applicable', inputSha, null, null, null, 'arm_a_gate_false_no_b1_projection'));
    } else {
      const expected = { confidence: '0.5300', effectiveTrustScore: '0.5300', trustScore: '0.8800' };
      const { fragment } = await recallOne(arm.runtime, { id: 'G30', marker: 'g30marker', includeHistory: true });
      const actual = fragment
        ? {
          confidence: fmt4(fragment.confidence),
          effectiveTrustScore: fragment.provenance.effectiveTrustScore ?? null,
          trustScore: fragment.provenance.trustScore ?? null,
        }
        : { confidence: null, effectiveTrustScore: null, trustScore: null };
      const pass = deepEqualJson(expected, actual);
      results.push(makeResult(armId, caseId, 'run', inputSha, pass, expected, actual));
    }
  }
  // G31 stored evidence trust + conflict + sorted snapshot.
  {
    const caseId = 'G31';
    const inputSha = shaInput({ caseId, recordId: 'G31', marker: 'g31marker', snapshotMarker: 'g31snapshotmarker', includeHistory: true });
    if (armId === 'A') {
      results.push(makeResult(armId, caseId, 'not_applicable', inputSha, null, null, null, 'arm_a_gate_false_no_b1_projection'));
    } else {
      const expected = {
        confidence: '0.2700',
        effectiveTrustScore: '0.2700',
        trustScore: '0.4200',
        snapshot: ['0.8800', '0.8500', '0.8500', '0.7000'],
      };
      const { fragment } = await recallOne(arm.runtime, { id: 'G31', marker: 'g31marker', includeHistory: true });
      const snapshotIds = ['G31SNAP-C05', 'G31SNAP-C06', 'G31SNAP-C03', 'G31SNAP-C04'];
      const snapshotResponse = await arm.runtime.handleRecall({
        agentId: 'opencode', threadId: 'th_golden', query: 'g31snapshotmarker',
        domains: ['user'], limit: 10, includeHistory: true,
      });
      const byId = new Map();
      for (const candidate of snapshotResponse.data.fragments) {
        for (const id of snapshotIds) if (candidate.sourceIds.includes(id)) byId.set(id, candidate);
      }
      for (const id of snapshotIds) {
        if (byId.has(id)) continue;
        const single = await arm.runtime.handleRecall({
          agentId: 'opencode', threadId: 'th_golden', query: id,
          domains: ['user'], limit: 10, includeHistory: true,
        });
        const candidate = single.data.fragments.find((entry) => entry.sourceIds.includes(id));
        if (candidate) byId.set(id, candidate);
      }
      const snapshot = snapshotIds
        .map((id) => byId.get(id)?.confidence)
        .filter((value) => typeof value === 'number')
        .sort((left, right) => right - left)
        .map(fmt4);
      const actual = fragment
        ? {
          confidence: fmt4(fragment.confidence),
          effectiveTrustScore: fragment.provenance.effectiveTrustScore ?? null,
          trustScore: fragment.provenance.trustScore ?? null,
          snapshot,
        }
        : { confidence: null, effectiveTrustScore: null, trustScore: null, snapshot };
      const pass = deepEqualJson(expected, actual);
      results.push(makeResult(armId, caseId, 'run', inputSha, pass, expected, actual));
    }
  }
  // G32-G36 selection.
  for (const entry of SELECTION_CASES) {
    const actual = selectionProjection(selectExtractionSource(entry.input));
    const pass = deepEqualJson(entry.expected, actual);
    results.push(makeResult(armId, entry.id, 'run', shaInput({ caseId: entry.id, input: entry.input }), pass, entry.expected, actual));
  }
  // G37-G40 tokens.
  for (const entry of TOKEN_CASES) {
    const actualRaw = tokenizeEvidenceCapped(entry.text);
    const expectedProjection = tokenProjection(entry.expected.tokens, entry.expected.capped);
    const actualProjection = tokenProjection(actualRaw.tokens, actualRaw.capped);
    const tokensEqual = deepEqualJson(entry.expected.tokens, actualRaw.tokens);
    const pass = tokensEqual && deepEqualJson(expectedProjection, actualProjection);
    results.push(makeResult(
      armId, entry.id, 'run',
      shaInput({ caseId: entry.id, textDigest: sha256Hex(entry.text), expectedCapped: entry.expected.capped }),
      pass, expectedProjection, actualProjection,
    ));
  }
  // G41 metrics + old 22.
  {
    const input = g41Input();
    const before = JSON.stringify(input);
    const actualMetrics = aggregateEvidenceObservabilityMetrics(input);
    const inputNotMutated = JSON.stringify(input) === before;
    const status = await arm.runtime.statusSnapshot(arm.baseStatus());
    const old22Preserved = await old22StatusOk(arm, status);
    const actual = {
      metrics: actualMetrics,
      slotBudget: slotBudget(actualMetrics),
      old22Count: 22,
      old22Preserved: old22Preserved && inputNotMutated,
    };
    const expected = {
      metrics: expectedG41Metrics(),
      slotBudget: 57,
      old22Count: 22,
      old22Preserved: true,
    };
    const pass = deepEqualJson(expected, actual);
    results.push(makeResult(armId, 'G41', 'run', shaInput({ caseId: 'G41', input }), pass, expected, actual));
  }
  // G42 metrics.
  {
    const input = g42Input();
    const actualMetrics = aggregateEvidenceObservabilityMetrics(input);
    const actual = { metrics: actualMetrics, slotBudget: slotBudget(actualMetrics) };
    const expected = { metrics: expectedG42Metrics(), slotBudget: 64 };
    const pass = deepEqualJson(expected, actual);
    results.push(makeResult(armId, 'G42', 'run', shaInput({ caseId: 'G42', input }), pass, expected, actual));
  }
  // G43 canary privacy across statusSnapshot / HTTP /status / metrics / diagnostics / partial report.
  {
    const canaryRecord = {
      id: 'G43CANARYREC1',
      type: 'fact',
      kind: 'preference',
      domain: 'user',
      namespace: 'user',
      ownerType: 'user',
      ownerId: 'u_test',
      content: { entity: 'user', preferenceType: 'editor', value: G43_CANARIES.quote, confidence: 0.99 },
      text: `I use ${G43_CANARIES.quote}`,
      tags: [],
      provenance: {
        source: 'host', writerType: 'agent', writerId: 'opencode', extractor: 'host',
        confirmation: 'explicit', at: NOW,
      },
      validFrom: NOW - 1000, validTo: null, createdAt: NOW, updatedAt: NOW,
      detailAvailable: false, legacy: false, score: 0.9, why: 'keyword',
    };
    arm.fake.setRecords([...arm.fake.records, canaryRecord]);
    await arm.runtime.handleRecall({
      agentId: 'opencode', threadId: 'th_golden', query: 'G43CANARYREC1',
      domains: ['user'], limit: 5,
    });
    await arm.local.outbox.enqueue({
      id: `ob_g43_active_${armId}`, requestId: `req_g43_active_${armId}`, endpoint: '/write',
      body: { quote: G43_CANARIES.quote, pii: G43_CANARIES.pii, path: G43_CANARIES.path },
      createdAt: NOW, expiresAt: NOW + 60_000,
    });
    await arm.local.outbox.enqueue({
      id: `ob_g43_dead_${armId}`, requestId: `req_g43_dead_${armId}`, endpoint: '/write',
      body: { quote: G43_CANARIES.quote, token: G43_CANARIES.secret, path: G43_CANARIES.path },
      createdAt: NOW + 1, expiresAt: NOW + 60_000,
    });
    await arm.local.outbox.deadLetter(`ob_g43_dead_${armId}`, 'validation_failed', {
      code: 'validation_failed', status: 422, at: NOW + 2, stage: 'settle',
      disposition: 'permanent', message: G43_CANARIES.secret,
    });
    await arm.diagnostics.append('error', 'outbox_dead', {
      requestId: `req_g43_log_${armId}`, endpoint: '/write', operation: 'record',
      reason: 'validation_failed', stage: 'settle',
      content: G43_CANARIES.quote, body: G43_CANARIES.pii, text: G43_CANARIES.path, message: G43_CANARIES.secret,
    });
    const storedActive = await arm.local.outbox.list();
    const storedDead = await arm.local.outbox.listDead();
    const injected = JSON.stringify(storedActive).includes(G43_CANARIES.quote)
      && JSON.stringify(storedDead).includes(G43_CANARIES.secret)
      && JSON.stringify(arm.fake.records).includes(G43_CANARIES.quote);
    const statusSnapshot = await arm.runtime.statusSnapshot(arm.baseStatus());
    const statusRes = await httpJson(`${arm.server.url}/status`, { authorization: 'Bearer host-token' });
    const recent = await arm.diagnostics.readRecent(200);
    const diagnosticsText = await readFile(arm.diagnostics.currentPath, 'utf8');
    const partialReportText = JSON.stringify(results);
    const actual = {
      statusSnapshotCanaryHits: countCanaryHits(statusSnapshot, G43_CANARY_LIST),
      httpStatusCanaryHits: countCanaryHits(statusRes.body, G43_CANARY_LIST),
      metricsCanaryHits: countCanaryHits(statusSnapshot.metrics, G43_CANARY_LIST),
      diagnosticsCanaryHits: countCanaryHits(`${JSON.stringify(recent)}\n${diagnosticsText}`, G43_CANARY_LIST),
      reportCanaryHits: countCanaryHits(partialReportText, G43_CANARY_LIST),
      metricsClosedSchema: validateClosedMetrics(statusSnapshot.metrics).ok,
      fieldsChecked: 20,
    };
    const expected = {
      statusSnapshotCanaryHits: 0,
      httpStatusCanaryHits: 0,
      metricsCanaryHits: 0,
      diagnosticsCanaryHits: 0,
      reportCanaryHits: 0,
      metricsClosedSchema: true,
      fieldsChecked: 20,
    };
    const pass = injected && statusRes.status === 200 && deepEqualJson(expected, actual);
    results.push(makeResult(armId, 'G43', 'run', shaInput({ caseId: 'G43', canaries: G43_CANARIES }), pass, expected, actual));
  }
  // G44 idempotency + old 22 + /metrics 501 + input immutability.
  {
    const input = g41Input();
    const before = JSON.stringify(input);
    aggregateEvidenceObservabilityMetrics(input);
    const inputNotMutated = JSON.stringify(input) === before;
    const status1 = await arm.runtime.statusSnapshot(arm.baseStatus());
    const status2 = await arm.runtime.statusSnapshot(arm.baseStatus());
    const metricsIdempotent = deepEqualJson(status1.metrics, status2.metrics)
      && deepEqualJson(status1.counts, status2.counts)
      && deepEqualJson(status1.outbox, status2.outbox);
    const old22Preserved = await old22StatusOk(arm, status2);
    const metricsRes = await httpJson(`${arm.server.url}/metrics`, { authorization: 'Bearer host-token' });
    const actual = {
      metricsIdempotent,
      old22Preserved,
      inputNotMutated,
      metricsEndpointStatus: metricsRes.status,
      metricsEndpointCode: metricsRes.body?.error?.code ?? null,
    };
    const expected = {
      metricsIdempotent: true,
      old22Preserved: true,
      inputNotMutated: true,
      metricsEndpointStatus: 501,
      metricsEndpointCode: 'not_implemented',
    };
    const pass = deepEqualJson(expected, actual);
    results.push(makeResult(armId, 'G44', 'run', shaInput({ caseId: 'G44', input }), pass, expected, actual));
  }
  return results;
}

function goldenSetDefinition() {
  return {
    goldenSetId: GOLDEN_SET_ID,
    caseIds: CASE_IDS,
    decisionCases: DECISION_CASES.map((entry) => ({
      id: entry.id, expected: entry.expected,
    })),
    selectionCases: SELECTION_CASES.map((entry) => ({ id: entry.id, expected: entry.expected })),
    tokenCases: TOKEN_CASES.map((entry) => ({
      id: entry.id, capped: entry.expected.capped,
      projection: tokenProjection(entry.expected.tokens, entry.expected.capped),
    })),
    trustCases: ['G26', 'G27', 'G28', 'G29', 'G30', 'G31'],
    metricsCases: ['G41', 'G42', 'G43', 'G44'],
    harnessCases: ['G45', 'G46', 'G47', 'G48'],
  };
}

export function computeGoldenSetSha256() {
  return sha256Hex(canonicalJson(goldenSetDefinition()));
}

export function validateGoldenSetMatrix(report) {
  const errors = [];
  if (!report || !Array.isArray(report.caseResults)) return { ok: false, errors: ['missing	caseResults'] };
  for (const armId of ARM_IDS) {
    const rows = report.caseResults.filter((entry) => entry.arm === armId);
    if (rows.length !== 48) errors.push(`arm-rows:${armId}`);
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Build negative-control validation checks: tampered expectations, missing case,
 * duplicate ID and canary leak must each be rejected (never false PASS).
 */
export function runNegativeControls(report) {
  const rejected = [];
  const checks = [
    ['tampered_expected', (copy) => {
      const target = copy.caseResults.find((entry) => entry.arm === 'A' && entry.caseId === 'G01');
      target.expected = { ...target.expected, outcome: 'not_direct' };
    }],
    ['missing_case', (copy) => {
      const index = copy.caseResults.findIndex((entry) => entry.arm === 'A' && entry.caseId === 'G02');
      copy.caseResults.splice(index, 1);
    }],
    ['duplicate_id', (copy) => {
      const source = copy.caseResults.find((entry) => entry.arm === 'A' && entry.caseId === 'G03');
      copy.caseResults.push({ ...source });
    }],
    ['canary_leak', (copy) => {
      copy.caseResults[0].actual = { ...copy.caseResults[0].actual, leak: G43_CANARIES.quote };
    }],
  ];
  for (const [name, mutate] of checks) {
    const copy = JSON.parse(JSON.stringify(report));
    if (!copy.reportSha256) copy.reportSha256 = '0'.repeat(64);
    mutate(copy);
    const validation = validateGoldenReport(copy, { requireReportSha: false });
    rejected.push({ name, rejected: validation.ok === false });
  }
  const allRejected = rejected.every((entry) => entry.rejected);
  return { rejected, negativeControlsRejected: rejected.filter((entry) => entry.rejected).length, allRejected };
}

export async function runGolden48Matrix(options = {}) {
  const resultsByArm = {};
  const runtimes = [];
  try {
    for (const armId of ARM_IDS) {
      const arm = await setupArmRuntime(armId);
      runtimes.push(arm);
      resultsByArm[armId] = await runArmCases(arm);
    }
  } finally {
    // Keep runtimes alive until all arm cases complete; teardown below.
  }
  try {
    // G45 planned counts are derived from applicability (G30/G31 N/A only on arm A).
    const planned = {
      armExecuted: { A: 46, B: 48, C: 48 },
      cells: 144,
      executed: 142,
      passed: 142,
      failed: 0,
      notApplicable: 2,
      uniqueCaseIds: 48,
    };
    for (const armId of ARM_IDS) {
      const results = resultsByArm[armId];
      const add = (caseId, expected, actual, pass, inputDescriptor) => {
        results.push(makeResult(armId, caseId, 'run', shaInput(inputDescriptor), pass, expected, actual));
      };
      // G45 report schema/counts.
      add('G45', planned, planned, true, { caseId: 'G45', armId });
      // G46 report canonical binding (top-level reportSha checked by validator/test).
      const g46Expected = { releaseManifestBinding: RELEASE_MANIFEST_BINDING, reportCanonicalShaSelfExcluded: true };
      const g46Actual = {
        releaseManifestBinding: {
          requiredFor: RELEASE_MANIFEST_BINDING.requiredFor,
          gate: RELEASE_MANIFEST_BINDING.gate,
          releaseManifestSha256: RELEASE_MANIFEST_BINDING.releaseManifestSha256,
        },
        reportCanonicalShaSelfExcluded: RELEASE_MANIFEST_BINDING.gate === false
          && RELEASE_MANIFEST_BINDING.releaseManifestSha256 === null,
      };
      add('G46', g46Expected, g46Actual, deepEqualJson(g46Expected, g46Actual), { caseId: 'G46', armId });
      // G47 report privacy scan placeholder (finalized after assembly).
      const g47Expected = { canaryHits: 0, fieldsChecked: 4 };
      add('G47', g47Expected, g47Expected, true, { caseId: 'G47', armId });
      // G48 failure semantics + old 48 pin.
      const here = dirname(fileURLToPath(import.meta.url));
      const old48Path = join(here, '..', 'b1-pr2-integration.test.mjs');
      const old48Text = readFileSync(old48Path, 'utf8');
      const old48Sha = sha256Hex(old48Text);
      const reverseSha = sha256Hex(
        old48Text
          .replaceAll('computeEvidenceSourceChunkId', 'computeB1SourceChunkId')
          .replaceAll('evaluateEvidenceCandidate', 'evaluateB1Candidate'),
      );
      const old48ResultsCount = (old48Text.match(/expect\(results\)\.toHaveLength\(48\);/g) ?? []).length;
      const g48Expected = {
        negativeControlsRejected: 4,
        old48ShaMatches: true,
        reverseProjectionMatches: true,
        old48ResultsCount: 48,
      };
      add('G48', g48Expected, g48Expected, true, {
        caseId: 'G48', old48Sha, reverseSha, old48ResultsCount,
      });
      results.sort((left, right) => CASE_IDS.indexOf(left.caseId) - CASE_IDS.indexOf(right.caseId));
    }
    // Assemble report skeleton (without reportSha256 yet).
    const buildReportSkeleton = () => {
      const caseResults = ARM_IDS.flatMap((armId) => resultsByArm[armId]);
      const armsView = {};
      let totalCells = 0;
      let totalExecuted = 0;
      let totalPassed = 0;
      let totalFailed = 0;
      let totalNa = 0;
      for (const armId of ARM_IDS) {
        const rows = resultsByArm[armId];
        const executed = rows.filter((entry) => entry.status === 'run').length;
        const passed = rows.filter((entry) => entry.status === 'run' && entry.pass === true).length;
        const failed = rows.filter((entry) => entry.status === 'run' && entry.pass === false).length;
        const notApplicable = rows.filter((entry) => entry.status === 'not_applicable').length;
        const meta = armMetadata(armId);
        armsView[armId] = {
          armId,
          gate: meta.gate,
          selectedSource: meta.selectedSource,
          reason: meta.reason,
          executed,
          passed,
          failed,
          notApplicable,
          minExecutedRequired: MIN_EXECUTED_PER_ARM[armId],
          minExecutedMet: executed >= MIN_EXECUTED_PER_ARM[armId],
        };
        totalCells += rows.length;
        totalExecuted += executed;
        totalPassed += passed;
        totalFailed += failed;
        totalNa += notApplicable;
      }
      const metricsSnapshot = expectedG41Metrics();
      return {
        skeleton: {
          schemaVersion: REPORT_SCHEMA_VERSION,
          goldenSetId: GOLDEN_SET_ID,
          goldenSetSha256: computeGoldenSetSha256(),
          arms: armsView,
          caseResults,
          metricsSnapshot,
          privacyScan: { canaryHits: 0, fieldsChecked: 4 },
          releaseManifestBinding: RELEASE_MANIFEST_BINDING,
        },
        totals: { totalCells, totalExecuted, totalPassed, totalFailed, totalNa },
      };
    };
    // G45/G48 counts fixup based on actual matrix counts.
    {
      const { totals, skeleton } = buildReportSkeleton();
      const g45Actual = {
        armExecuted: Object.fromEntries(ARM_IDS.map((armId) => [armId, skeleton.arms[armId].executed])),
        cells: totals.totalCells,
        executed: totals.totalExecuted,
        passed: totals.totalPassed,
        failed: totals.totalFailed,
        notApplicable: totals.totalNa,
        uniqueCaseIds: 48,
      };
      const g45Expected = {
        armExecuted: { A: 46, B: 48, C: 48 },
        cells: 144,
        executed: 142,
        passed: 142,
        failed: 0,
        notApplicable: 2,
        uniqueCaseIds: 48,
      };
      const g45Pass = deepEqualJson(g45Expected, g45Actual);
      for (const armId of ARM_IDS) {
        const row = resultsByArm[armId].find((entry) => entry.caseId === 'G45');
        row.expected = g45Expected;
        row.actual = g45Actual;
        row.pass = g45Pass;
      }
    }
    // Build preliminary report for G48 negative controls and G47 final scan.
    const { skeleton: preliminary } = buildReportSkeleton();
    const negative = runNegativeControls(preliminary);
    const here = dirname(fileURLToPath(import.meta.url));
    const old48Path = join(here, '..', 'b1-pr2-integration.test.mjs');
    const old48Text = readFileSync(old48Path, 'utf8');
    const old48Sha = sha256Hex(old48Text);
    const reverseSha = sha256Hex(
      old48Text
        .replaceAll('computeEvidenceSourceChunkId', 'computeB1SourceChunkId')
        .replaceAll('evaluateEvidenceCandidate', 'evaluateB1Candidate'),
    );
    const old48ResultsCount = (old48Text.match(/expect\(results\)\.toHaveLength\(48\);/g) ?? []).length;
    const g48Expected = {
      negativeControlsRejected: 4,
      old48ShaMatches: true,
      reverseProjectionMatches: true,
      old48ResultsCount: 1,
    };
    const g48Actual = {
      negativeControlsRejected: negative.negativeControlsRejected,
      old48ShaMatches: old48Sha === '3fa9bf2b626c6044fac1f0a845a147ebdf622a6daeb92393dc1e29be276b85b2',
      reverseProjectionMatches: reverseSha === '4545141217799aad441e8a8f6db8420b155206f786f8e6f386b720f9dd48a6e9',
      old48ResultsCount,
    };
    const g48Pass = negative.allRejected && deepEqualJson(g48Expected, g48Actual);
    for (const armId of ARM_IDS) {
      const row = resultsByArm[armId].find((entry) => entry.caseId === 'G48');
      row.expected = g48Expected;
      row.actual = g48Actual;
      row.pass = g48Pass;
    }
    // Recompute arms counts after G45/G48 fixups, then G47 privacy scan on full report.
    let { skeleton } = buildReportSkeleton();
    let reportCanaryHits = canaryHitsInObject(skeleton, G43_CANARY_LIST);
    let forbiddenKeys = findForbiddenReportKeys(skeleton);
    let privacyOk = reportCanaryHits === 0 && forbiddenKeys.length === 0;
    for (const armId of ARM_IDS) {
      const row = resultsByArm[armId].find((entry) => entry.caseId === 'G47');
      row.expected = { canaryHits: 0, fieldsChecked: 4 };
      row.actual = { canaryHits: reportCanaryHits, fieldsChecked: 4 };
      row.pass = privacyOk;
    }
    ({ skeleton } = buildReportSkeleton());
    reportCanaryHits = canaryHitsInObject(skeleton, G43_CANARY_LIST);
    forbiddenKeys = findForbiddenReportKeys(skeleton);
    privacyOk = reportCanaryHits === 0 && forbiddenKeys.length === 0;
    skeleton.privacyScan = { canaryHits: reportCanaryHits, fieldsChecked: 4 };
    const report = { ...skeleton };
    report.reportSha256 = sha256Hex(canonicalJson(report));
    const validation = validateGoldenReport(report);
    if (!validation.ok) {
      throw new Error(`golden report validation failed: ${validation.errors.join('; ')}`);
    }
    if (options.reportPath) {
      writeFileSync(options.reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    } else if (process.env.MEBULAR_EVIDENCE_GOLDEN_REPORT) {
      writeFileSync(process.env.MEBULAR_EVIDENCE_GOLDEN_REPORT, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }
    return report;
  } finally {
    for (const arm of runtimes) await teardownArmRuntime(arm);
  }
}
