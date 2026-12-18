// C2.3 MemoryReconcilePlanner shared closed relation-only contract (MCP + sidecar).
//
// Pure functions/constants only: no storage, no graph, no event log, no write primitive,
// no file/network I/O. Planner inputs/outputs contain only opaque equality labels, enums
// and counters; never content/IDs/raw hashes.

import { createHash } from 'node:crypto';

export const RECONCILE_INPUT_RELATIONS = Object.freeze([
  'same_subject_predicate_conflict',
  'duplicate_triple',
  'ambiguous_write_key',
] as const);

export const RECONCILE_EVIDENCE_KINDS = Object.freeze([
  'fact_conflict',
  'same_subject_predicate_conflict',
  'duplicate_triple',
  'ambiguous_write_key',
] as const);

export const PLANNER_ADVISORY_JOB_KINDS = Object.freeze(['fact_conflict'] as const);

export const RECONCILE_OUTPUT_RELATIONS = Object.freeze([
  'contradictory',
  'coexist',
  'duplicate',
  'insufficient_evidence',
] as const);

export const RECONCILE_CONFIDENCES = Object.freeze(['low', 'medium', 'high'] as const);

export const RECONCILE_RATIONALE_CODES = Object.freeze([
  'dup_same_hash',
  'functional_multi',
  'multi_allowed',
  'ambig_authority',
  'insufficient',
  'model_unspecified',
] as const);

export const RECONCILE_FALLBACK_REASONS = Object.freeze([
  'gate_off',
  'gate_changed',
  'invalid_input',
  'evidence_changed',
  'queue_overflow',
  'busy',
  'busy_priority',
  'queue_timeout',
  'deadline',
  'timeout',
  'cancelled',
  'provider_unavailable',
  'sidecar_unavailable',
  'engine_unavailable',
  'model_unavailable',
  'model_timeout',
  'model_circuit_open',
  'remote_not_allowed',
  'api_not_configured',
  'credential_missing',
  'host_plan_missing',
  'invalid_output',
  'schema_mismatch',
  'response_too_large',
  'failed',
  'barrier_corrupt',
  'planner_paused',
  'worker_fence_failed',
  'unexpected',
] as const);

export const RECONCILE_VALID_FROM_BUCKETS = Object.freeze([
  'lt_1d', 'd1_7d', 'd7_30d', 'gt_30d', 'unknown',
] as const);

export const RECONCILE_PROVENANCE_CLASSES = Object.freeze([
  'user', 'agent', 'heuristic', 'unknown',
] as const);

export const RECONCILE_CARDINALITIES = Object.freeze(['functional', 'multi', 'unknown'] as const);
export const RECONCILE_ROLES = Object.freeze(['left', 'right'] as const);
export const RECONCILE_LIFECYCLES = Object.freeze(['active'] as const);

export const RECONCILE_OBJECT_LABEL_RE = /^eq_[0-9a-f]{32}$/;
export const RECONCILE_MAX_INPUT_BYTES = 4096;
export const RECONCILE_MAX_OUTPUT_BYTES = 1024;
export const RECONCILE_MIN_SIDES = 2;
export const RECONCILE_MAX_SIDES = 16;
export const RECONCILE_DEFAULT_MAX_INPUT_SIDES = 16;

export type ReconcileInputRelation = (typeof RECONCILE_INPUT_RELATIONS)[number];
export type ReconcileEvidenceKind = (typeof RECONCILE_EVIDENCE_KINDS)[number];
export type ReconcileOutputRelation = (typeof RECONCILE_OUTPUT_RELATIONS)[number];
export type ReconcileConfidence = (typeof RECONCILE_CONFIDENCES)[number];
export type ReconcileRationaleCode = (typeof RECONCILE_RATIONALE_CODES)[number];
export type ReconcileFallbackReason = (typeof RECONCILE_FALLBACK_REASONS)[number];
export type ReconcileValidFromBucket = (typeof RECONCILE_VALID_FROM_BUCKETS)[number];
export type ReconcileProvenanceClass = (typeof RECONCILE_PROVENANCE_CLASSES)[number];
export type ReconcileCardinality = (typeof RECONCILE_CARDINALITIES)[number];
export type ReconcileRole = (typeof RECONCILE_ROLES)[number];

export interface ReconcilePlanSide {
  role: ReconcileRole;
  objectLabel: string;
  validFromBucket: ReconcileValidFromBucket;
  provenanceClass: ReconcileProvenanceClass;
  lifecycle: 'active';
}

export interface ReconcilePlanInput {
  version: 1;
  relation: ReconcileInputRelation;
  cardinality: ReconcileCardinality;
  sideCount: number;
  sides: ReconcilePlanSide[];
  evidenceKind: ReconcileEvidenceKind;
}

export interface ReconcilePlanOutput {
  version: 1;
  relation: ReconcileOutputRelation;
  confidence: ReconcileConfidence;
  rationaleCode: ReconcileRationaleCode;
}

export class ReconcileRelationError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = 'ReconcileRelationError';
    this.code = code;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry) => canonicalizeValue(entry));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) out[key] = canonicalizeValue(entry);
  }
  return out;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function oneOf<T extends readonly string[]>(list: T, value: unknown): value is T[number] {
  return typeof value === 'string' && (list as readonly string[]).includes(value);
}

const FORBIDDEN_INPUT_KEYS = new Set([
  'nodeId', 'outboxId', 'recordId', 'itemId', 'subject', 'predicate', 'object',
  'value', 'objectHash', 'rawObjectHash', 'text', 'content', 'detail', 'state',
  'summary', 'query', 'prompt', 'target', 'jobId', 'attemptKeyHash', 'evidenceHash',
  'inputDigest', 'configFingerprint', 'modelFingerprint', 'sideIds', 'keyHash',
]);

function rejectForbiddenKeys(obj: Record<string, unknown>): void {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_INPUT_KEYS.has(key)) {
      throw new ReconcileRelationError('invalid_input', `forbidden field: ${key}`);
    }
  }
}

const SIDE_SORT_KEYS: readonly (keyof ReconcilePlanSide)[] = [
  'role', 'objectLabel', 'validFromBucket', 'provenanceClass', 'lifecycle',
];

function compareSides(a: ReconcilePlanSide, b: ReconcilePlanSide): number {
  for (const key of SIDE_SORT_KEYS) {
    const left = String(a[key]);
    const right = String(b[key]);
    if (left < right) return -1;
    if (left > right) return 1;
  }
  return 0;
}

/**
 * Strictly validate and canonicalize a relation-only planner input.
 * Throws ReconcileRelationError('invalid_input') on any violation.
 */
export function normalizeReconcilePlanInput(
  raw: unknown,
  options: { maxInputSides?: number } = {},
): ReconcilePlanInput {
  if (!isPlainObject(raw)) throw new ReconcileRelationError('invalid_input', 'input must be object');
  rejectForbiddenKeys(raw);
  const maxInputSides = Math.min(
    RECONCILE_MAX_SIDES,
    Math.max(RECONCILE_MIN_SIDES, Math.trunc(options.maxInputSides ?? RECONCILE_DEFAULT_MAX_INPUT_SIDES)),
  );
  const allowedTop = new Set(['version', 'relation', 'cardinality', 'sideCount', 'sides', 'evidenceKind']);
  for (const key of Object.keys(raw)) {
    if (!allowedTop.has(key)) throw new ReconcileRelationError('invalid_input', `unknown field: ${key}`);
  }
  if (raw.version !== 1) throw new ReconcileRelationError('invalid_input', 'version must be 1');
  if (!oneOf(RECONCILE_INPUT_RELATIONS, raw.relation)) {
    throw new ReconcileRelationError('invalid_input', 'invalid relation');
  }
  if (!oneOf(RECONCILE_CARDINALITIES, raw.cardinality)) {
    throw new ReconcileRelationError('invalid_input', 'invalid cardinality');
  }
  if (!oneOf(RECONCILE_EVIDENCE_KINDS, raw.evidenceKind)) {
    throw new ReconcileRelationError('invalid_input', 'invalid evidenceKind');
  }
  if (!Array.isArray(raw.sides)) throw new ReconcileRelationError('invalid_input', 'sides must be array');
  if (raw.sides.length < RECONCILE_MIN_SIDES || raw.sides.length > maxInputSides) {
    throw new ReconcileRelationError('invalid_input', 'sides length out of bounds');
  }
  if (raw.sideCount !== raw.sides.length) {
    throw new ReconcileRelationError('invalid_input', 'sideCount must equal sides.length');
  }
  const sides: ReconcilePlanSide[] = [];
  for (const entry of raw.sides) {
    if (!isPlainObject(entry)) throw new ReconcileRelationError('invalid_input', 'side must be object');
    rejectForbiddenKeys(entry);
    const allowedSide = new Set([
      'role', 'objectLabel', 'validFromBucket', 'provenanceClass', 'lifecycle',
    ]);
    for (const key of Object.keys(entry)) {
      if (!allowedSide.has(key)) throw new ReconcileRelationError('invalid_input', `unknown side field: ${key}`);
    }
    if (!oneOf(RECONCILE_ROLES, entry.role)) {
      throw new ReconcileRelationError('invalid_input', 'invalid side role');
    }
    if (typeof entry.objectLabel !== 'string' || !RECONCILE_OBJECT_LABEL_RE.test(entry.objectLabel)) {
      throw new ReconcileRelationError('invalid_input', 'invalid objectLabel');
    }
    const validFromBucket = entry.validFromBucket === undefined ? 'unknown' : entry.validFromBucket;
    if (!oneOf(RECONCILE_VALID_FROM_BUCKETS, validFromBucket)) {
      throw new ReconcileRelationError('invalid_input', 'invalid validFromBucket');
    }
    const provenanceClass = entry.provenanceClass === undefined ? 'unknown' : entry.provenanceClass;
    if (!oneOf(RECONCILE_PROVENANCE_CLASSES, provenanceClass)) {
      throw new ReconcileRelationError('invalid_input', 'invalid provenanceClass');
    }
    const lifecycle = entry.lifecycle === undefined ? 'active' : entry.lifecycle;
    if (!oneOf(RECONCILE_LIFECYCLES, lifecycle)) {
      throw new ReconcileRelationError('invalid_input', 'invalid lifecycle');
    }
    sides.push({
      role: entry.role,
      objectLabel: entry.objectLabel,
      validFromBucket,
      provenanceClass,
      lifecycle,
    });
  }
  sides.sort(compareSides);
  // Preserve the declared cardinality/relation enums; sides are canonicalized in place.
  const canonical: ReconcilePlanInput = {
    version: 1,
    relation: raw.relation,
    cardinality: raw.cardinality,
    sideCount: sides.length,
    sides,
    evidenceKind: raw.evidenceKind,
  };
  let serialized: string;
  try {
    serialized = canonicalJson(canonical);
  } catch {
    throw new ReconcileRelationError('invalid_input', 'canonical serialization failed');
  }
  if (utf8ByteLength(serialized) > RECONCILE_MAX_INPUT_BYTES) {
    throw new ReconcileRelationError('invalid_input', 'canonical input exceeds 4096 bytes');
  }
  // Validate exact top/side key shapes after defaults (no extra keys left).
  return canonical;
}

/** Non-throwing variant: {ok:true,input,canonical,bytes} | {ok:false,code}. */
export function validateReconcilePlanInput(
  raw: unknown,
  options: { maxInputSides?: number } = {},
): { ok: true; input: ReconcilePlanInput; canonical: string; bytes: number }
  | { ok: false; code: 'invalid_input' } {
  try {
    const input = normalizeReconcilePlanInput(raw, options);
    const canonical = canonicalJson(input);
    return { ok: true, input, canonical, bytes: utf8ByteLength(canonical) };
  } catch {
    return { ok: false, code: 'invalid_input' };
  }
}

export function computeReconcileInputDigest(input: ReconcilePlanInput): string {
  const canonical = canonicalJson(input);
  return createHash('sha256')
    .update(`mebular-reconcile-input-v1\n${canonical}`, 'utf8')
    .digest('hex');
}

export function normalizeReconcilePlanOutput(raw: unknown): ReconcilePlanOutput {
  if (!isPlainObject(raw)) throw new ReconcileRelationError('invalid_output', 'output must be object');
  const allowed = new Set(['version', 'relation', 'confidence', 'rationaleCode']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new ReconcileRelationError('invalid_output', `unknown field: ${key}`);
  }
  if (raw.version !== 1) throw new ReconcileRelationError('invalid_output', 'version must be 1');
  if (!oneOf(RECONCILE_OUTPUT_RELATIONS, raw.relation)) {
    throw new ReconcileRelationError('invalid_output', 'invalid relation');
  }
  if (!oneOf(RECONCILE_CONFIDENCES, raw.confidence)) {
    throw new ReconcileRelationError('invalid_output', 'invalid confidence');
  }
  if (!oneOf(RECONCILE_RATIONALE_CODES, raw.rationaleCode)) {
    throw new ReconcileRelationError('invalid_output', 'invalid rationaleCode');
  }
  const output: ReconcilePlanOutput = {
    version: 1,
    relation: raw.relation,
    confidence: raw.confidence,
    rationaleCode: raw.rationaleCode,
  };
  const bytes = utf8ByteLength(canonicalJson(output));
  if (bytes > RECONCILE_MAX_OUTPUT_BYTES) {
    throw new ReconcileRelationError('invalid_output', 'canonical output exceeds 1024 bytes');
  }
  return output;
}

export function validateReconcilePlanOutput(
  raw: unknown,
): { ok: true; output: ReconcilePlanOutput; canonical: string }
  | { ok: false; code: 'invalid_output' } {
  try {
    const output = normalizeReconcilePlanOutput(raw);
    return { ok: true, output, canonical: canonicalJson(output) };
  } catch {
    return { ok: false, code: 'invalid_output' };
  }
}

/** Pure local heuristic rules (no model/network/queue). */
export function heuristicReconcilePlan(input: ReconcilePlanInput): ReconcilePlanOutput {
  if (input.relation === 'duplicate_triple'
    && input.sides.length >= 2
    && input.sides.every((side) => side.objectLabel === input.sides[0]?.objectLabel)) {
    return { version: 1, relation: 'duplicate', confidence: 'medium', rationaleCode: 'dup_same_hash' };
  }
  if (input.relation === 'same_subject_predicate_conflict') {
    if (input.cardinality === 'functional') {
      const distinct = new Set(input.sides.map((side) => side.objectLabel));
      if (distinct.size >= 2) {
        return { version: 1, relation: 'contradictory', confidence: 'medium', rationaleCode: 'functional_multi' };
      }
    } else {
      return { version: 1, relation: 'coexist', confidence: 'low', rationaleCode: 'multi_allowed' };
    }
  }
  if (input.relation === 'ambiguous_write_key') {
    return { version: 1, relation: 'insufficient_evidence', confidence: 'low', rationaleCode: 'ambig_authority' };
  }
  return { version: 1, relation: 'insufficient_evidence', confidence: 'low', rationaleCode: 'insufficient' };
}

/**
 * Fixed pure advisory mapping to deterministic resolver relation class.
 * insufficient_evidence never signals a mismatch (returns null).
 */
export function mapPlannerAdvisory(
  output: ReconcilePlanOutput | null | undefined,
): 'contradictory' | 'coexist' | 'duplicate' | null {
  if (!output) return null;
  if (output.relation === 'insufficient_evidence') return null;
  return output.relation;
}

export function isReconcileFallbackReason(value: unknown): value is ReconcileFallbackReason {
  return oneOf(RECONCILE_FALLBACK_REASONS, value);
}

export function isPlannerAdvisoryJobKind(kind: unknown): kind is (typeof PLANNER_ADVISORY_JOB_KINDS)[number] {
  return typeof kind === 'string' && (PLANNER_ADVISORY_JOB_KINDS as readonly string[]).includes(kind);
}
