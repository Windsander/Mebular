// Unified Lexicon U3 proposal schema + fixed-order admission gate + P1-6 privacy hard gates.
// Pure-JS gate executes every check even if Ajv is disabled; Ajv schema validation is also enforced by default.

import { createHash } from 'node:crypto';
import {
  CANONICAL_BLOCKER_CODES,
  CANONICAL_CATEGORY_IDS,
  CANONICAL_RULE_CODES,
  DEFAULT_BUDGET_POLICY,
  validateBudgetPolicy,
  validatePackSet,
  validateWithAjv,
} from './pack-validator.js';
import {
  buildLexiconView,
  type LexiconPack,
  type LexiconView,
} from './lexicon-view.js';
import { createTokenizerCore, type TokenizerCore } from './tokenizer-core.js';
import { SEED_PACKS, SEED_REGISTRY } from './seed-packs.js';
import { createPackDrivenEngine, type PackDrivenEngine } from './index.js';
import { normalizeB1 } from '../../normalization.js';
import { redactB1 } from '../../redaction.js';
import { computeStructuralProof, type StructuralProofOptions, type StructuralProofResult } from './direction-classifier.js';

export const PROPOSAL_SCHEMA_VERSION = 'unified-lexicon-proposal-v1';
export const PROPOSAL_MAX_TTL_MS = 2_592_000_000;
export const PROPOSAL_DEFAULT_TTL_MS = 1_209_600_000;
export const MAX_PROPOSAL_SURFACE_CODE_POINTS = 16;
export const PROPOSAL_SURFACE_CHARSET_RE = /^[A-Za-z0-9._:/-]{1,200}$/;
export const PROPOSAL_LANG_RE = /^(und|[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?)$/;
export const PROPOSAL_PACK_ID_RE = /^[a-z][a-z0-9.-]{1,63}$/;
export const PROPOSAL_DOTTED_PACK_ID_RE = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/;
export const PROPOSAL_ENTRY_ID_DOTTED_RE = /^[a-z][a-z0-9-]{0,24}(?:\.[a-zA-Z0-9_-]{1,40}){1,6}$/;
export const PROPOSAL_ENTRY_AUTO_RE = /^entry\.auto\.([0-9a-f]{16,64})$/;
export const PROPOSAL_GRAY_CATEGORY_RE = /^[a-z]{2,3}-gray-[a-z][a-z0-9-]{0,31}$/;
export const PROPOSAL_64HEX_RE = /^[0-9a-f]{64}$/;
export const PROPOSAL_SOURCE_CHUNK_ID_RE = /^c_[0-9a-f]{40}$/;

export const PROPOSAL_OPS = Object.freeze(['add-entry', 'remove-entry', 'add-surfaces', 'remove-surfaces', 'adjust-entry'] as const);
export const PROPOSAL_TARGET_TIERS = Object.freeze(['gray', 'canonical'] as const);
export const PROPOSAL_DIRECTION_CLAIMS = Object.freeze(['tighten', 'relax', 'equivalent', 'unknown'] as const);
export const PROPOSAL_RATIONALE_CODES = Object.freeze([
  'recurring-undecided-pattern', 'false-negative-cluster', 'overblocking-tighten',
  'segmentation-collision', 'noise-cue-observed', 'community-import', 'auto-consolidation',
] as const);
export const PROPOSAL_PRODUCERS = Object.freeze([
  'local-model', 'host-model', 'api-model', 'gray-auto-consolidator', 'offline-import-script', 'community-external',
] as const);
export const PROPOSAL_PRIVACY_BLACKLIST_KEYS = Object.freeze([
  'quote', 'text', 'content', 'rawtext', 'snippet', 'body', 'transcript', 'prompt', 'completion', 'rationale',
]);
export const PROPOSAL_FORBIDDEN_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);
export const PROPOSAL_MAX_PRIVACY_SCAN_DEPTH = 32;

const CATEGORY_SET = new Set<string>(CANONICAL_CATEGORY_IDS);
const RULE_CODE_SET = new Set<string>(CANONICAL_RULE_CODES);
const OP_SET = new Set<string>(PROPOSAL_OPS);
const TIER_SET = new Set<string>(PROPOSAL_TARGET_TIERS);
const DIRECTION_SET = new Set<string>(PROPOSAL_DIRECTION_CLAIMS);
const RATIONALE_SET = new Set<string>(PROPOSAL_RATIONALE_CODES);
const PRODUCER_SET = new Set<string>(PROPOSAL_PRODUCERS);
const PRIVACY_KEY_SET = new Set<string>([...PROPOSAL_PRIVACY_BLACKLIST_KEYS, ...PROPOSAL_FORBIDDEN_KEYS]);
const ENTRY_KINDS = new Set<string>(['cue', 'surface-set', 'affix-rule', 'char-class', 'template', 'blocker-binding', 'policy-binding', 'observation-cue']);

export interface ProposalGateOptions {
  readonly ajv?: boolean;
  readonly skipAjv?: boolean;
  readonly useAjv?: boolean;
  readonly nowEpochMs?: number;
  readonly now?: () => number;
  readonly policy?: unknown;
  readonly budgetPolicy?: unknown;
  readonly view?: LexiconView;
  readonly packs?: readonly LexiconPack[];
  readonly knownPackIds?: readonly string[];
  readonly knownEntryIds?: readonly string[];
  readonly knownCategories?: readonly string[];
  readonly grayObservationLanguages?: readonly string[];
  readonly basePacks?: readonly LexiconPack[];
  readonly candidatePacks?: readonly LexiconPack[];
  readonly structuralProofOptions?: StructuralProofOptions;
  readonly autoPromotePolicy?: Readonly<Record<string, unknown>>;
  readonly witnesses?: unknown;
  readonly currentDayIndex?: number;
}

export interface ProposalGateStageResult {
  readonly name: string;
  readonly pass: boolean;
  readonly errors: readonly string[];
}

export interface ProposalGateResult {
  readonly ok: boolean;
  readonly valid: boolean;
  readonly pass: boolean;
  readonly accepted: boolean;
  readonly gate: boolean;
  readonly failures: readonly string[];
  readonly errors: readonly string[];
  readonly reason: string | null;
  readonly firstFailure: string | null;
  readonly failedAtStage: string | null;
  readonly stageOrder: readonly string[];
  readonly stages: Readonly<Record<string, ProposalGateStageResult>>;
  readonly surfaceResults: ReadonlyArray<{ readonly surface: string; readonly pass: boolean; readonly errors: readonly string[] }>;
  readonly structuralProof: StructuralProofResult | null;
  readonly schemaAjvErrors: readonly string[];
  readonly ttl: { readonly createdAtEpochMs: number | null; readonly expiresAtEpochMs: number | null; readonly maxTtlMs: number };
}

function isObj(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function isHex64(value: unknown): value is string {
  return typeof value === 'string' && PROPOSAL_64HEX_RE.test(value);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export interface HardenedProposalLimits {
  readonly maxDiskBytesCompressed: number;
  readonly maxUncompressedSegmentBytes: number;
  readonly maxItems: number;
  readonly maxPerDedupKeyItems: number;
  readonly maxAdmissionsPerDay: number;
  readonly defaultTtlMs: number;
  readonly maxTtlMs: number;
  readonly maxEvidenceRefsPerProposal: number;
  readonly maxLiveUncompressedBytes: number;
  readonly gunzipChunkHighWaterMarkBytes: number;
  readonly maxProposalSurfaceCodePoints: number;
  readonly requireCanonicalRedactionUnchanged: true;
  readonly allowMultiWordLearnedSurfaces: false;
  readonly requireMachineIntegrityCredentialOnNonBuiltin: true;
}

export interface HardenedProposalLimitsResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly limits: HardenedProposalLimits;
}

function clonePlain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

// Merge caller overrides into the frozen default budget policy, validate with Ajv+pure JS, and clamp hard gates.
// Any override that weakens hard constants or violates contract bounds is rejected (fail-closed).
export function resolveHardenedProposalLimits(overrides: {
  readonly policy?: unknown;
  readonly budgetPolicy?: unknown;
  readonly limits?: unknown;
} = {}): HardenedProposalLimitsResult {
  const errors: string[] = [];
  const defaultPolicy = clonePlain(DEFAULT_BUDGET_POLICY as unknown as Record<string, unknown>);
  const merged: Record<string, unknown> = { ...defaultPolicy };
  const mergeObjectSection = (key: string, value: unknown): void => {
    if (value === undefined) return;
    if (!isObj(value)) {
      errors.push(`BUDGET_POLICY_SECTION_INVALID:${key}`);
      return;
    }
    const existing = isObj(merged[key]) ? merged[key] as Record<string, unknown> : {};
    merged[key] = { ...existing, ...value };
  };
  const mergePolicy = (input: unknown, label: string): void => {
    if (input === undefined) return;
    if (!isObj(input)) {
      errors.push(`BUDGET_POLICY_INVALID:${label}_not_object`);
      return;
    }
    for (const key of Object.keys(input)) {
      if (key === 'proposalStoreLimits' || key === 'autoPromotePolicy' || key === 'globalIndexBudget' || key === 'scanAndParseCaps'
        || key === 'canonicalPackLimits' || key === 'grayPackLimits') {
        mergeObjectSection(key, input[key]);
      } else {
        merged[key] = input[key];
      }
    }
  };
  mergePolicy(overrides.policy, 'policy');
  mergePolicy(overrides.budgetPolicy, 'budgetPolicy');
  if (overrides.limits !== undefined) {
    if (!isObj(overrides.limits)) errors.push('PROPOSAL_STORE_LIMITS_NOT_OBJECT');
    else mergeObjectSection('proposalStoreLimits', overrides.limits);
  }
  // Reject explicit weakening flags before/after validation for clear reason codes.
  const psRaw = isObj(merged.proposalStoreLimits) ? merged.proposalStoreLimits as Record<string, unknown> : {};
  if (psRaw.requireCanonicalRedactionUnchanged !== undefined && psRaw.requireCanonicalRedactionUnchanged !== true) {
    errors.push('BUDGET_POLICY_REQUIRE_CANONICAL_REDACTION_UNCHANGED_INVALID');
  }
  if (psRaw.allowMultiWordLearnedSurfaces !== undefined && psRaw.allowMultiWordLearnedSurfaces !== false) {
    errors.push('BUDGET_POLICY_ALLOW_MULTI_WORD_LEARNED_SURFACES_INVALID');
  }
  if (psRaw.requireMachineIntegrityCredentialOnNonBuiltin !== undefined && psRaw.requireMachineIntegrityCredentialOnNonBuiltin !== true) {
    errors.push('BUDGET_POLICY_REQUIRE_MACHINE_INTEGRITY_CREDENTIAL_ON_NON_BUILTIN_INVALID');
  }
  const validation = validateBudgetPolicy(merged, { ajv: true });
  for (const e of validation.errors) if (!errors.includes(e)) errors.push(e);
  const defaults = DEFAULT_BUDGET_POLICY.proposalStoreLimits as unknown as Record<string, number>;
  const ps = psRaw;
  const numOr = (value: unknown, fallback: number): number => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback);
  const maxTtlMs = Math.min(numOr(ps.maxTtlMs, PROPOSAL_MAX_TTL_MS), PROPOSAL_MAX_TTL_MS);
  const defaultTtlMs = Math.min(numOr(ps.defaultTtlMs, PROPOSAL_DEFAULT_TTL_MS), maxTtlMs, PROPOSAL_DEFAULT_TTL_MS);
  const limits: HardenedProposalLimits = {
    maxDiskBytesCompressed: Math.min(numOr(ps.maxDiskBytesCompressed, defaults.maxDiskBytesCompressed ?? 16_777_216), 16 * 1024 * 1024),
    maxUncompressedSegmentBytes: Math.min(numOr(ps.maxUncompressedSegmentBytes, defaults.maxUncompressedSegmentBytes ?? 1_048_576), 1024 * 1024),
    maxItems: Math.min(numOr(ps.maxItems, defaults.maxItems ?? 4096), 4096),
    maxPerDedupKeyItems: Math.min(numOr(ps.maxPerDedupKeyItems, defaults.maxPerDedupKeyItems ?? 1), 1),
    maxAdmissionsPerDay: Math.min(numOr(ps.maxAdmissionsPerDay, defaults.maxAdmissionsPerDay ?? 512), 512),
    defaultTtlMs,
    maxTtlMs,
    maxEvidenceRefsPerProposal: Math.min(numOr(ps.maxEvidenceRefsPerProposal, defaults.maxEvidenceRefsPerProposal ?? 32), 32),
    maxLiveUncompressedBytes: Math.min(numOr(ps.maxLiveUncompressedBytes, defaults.maxLiveUncompressedBytes ?? 33_554_432), 32 * 1024 * 1024),
    gunzipChunkHighWaterMarkBytes: Math.min(numOr(ps.gunzipChunkHighWaterMarkBytes, defaults.gunzipChunkHighWaterMarkBytes ?? 16_384), 16_384),
    maxProposalSurfaceCodePoints: Math.min(numOr(ps.maxProposalSurfaceCodePoints, MAX_PROPOSAL_SURFACE_CODE_POINTS), MAX_PROPOSAL_SURFACE_CODE_POINTS),
    requireCanonicalRedactionUnchanged: true,
    allowMultiWordLearnedSurfaces: false,
    requireMachineIntegrityCredentialOnNonBuiltin: true,
  };
  return { ok: errors.length === 0, errors: [...new Set(errors)], limits };
}

// Pure JS mirror of the frozen proposal schema (all checks execute without Ajv).
function validateSchemaPure(proposal: unknown, limits: { maxEvidenceRefsPerProposal: number }): string[] {
  const errors: string[] = [];
  if (!isObj(proposal)) return ['SCHEMA_INVALID:proposal_not_object'];
  const required = [
    'schemaVersion', 'proposalId', 'targetTier', 'op', 'target', 'rationaleCode', 'confidenceMilli',
    'impactHint', 'evidence', 'ttl', 'provenance',
  ];
  const allowed = [...required, 'delta'];
  for (const key of required) if (!hasOwn(proposal, key)) errors.push(`SCHEMA_INVALID:missing_required:${key}`);
  for (const key of Object.keys(proposal)) if (!allowed.includes(key)) errors.push(`SCHEMA_INVALID:additional_property:${key}`);
  if (proposal.schemaVersion !== PROPOSAL_SCHEMA_VERSION) errors.push('SCHEMA_INVALID:schemaVersion');
  if (!isHex64(proposal.proposalId)) errors.push('SCHEMA_INVALID:proposalId');
  if (typeof proposal.targetTier !== 'string' || !TIER_SET.has(proposal.targetTier)) errors.push('SCHEMA_INVALID:targetTier');
  if (typeof proposal.op !== 'string' || !OP_SET.has(proposal.op)) errors.push('SCHEMA_INVALID:op');
  if (typeof proposal.rationaleCode !== 'string' || !RATIONALE_SET.has(proposal.rationaleCode)) errors.push('SCHEMA_INVALID:rationaleCode');
  if (!isSafeInt(proposal.confidenceMilli) || proposal.confidenceMilli < 0 || proposal.confidenceMilli > 1000) errors.push('SCHEMA_INVALID:confidenceMilli');

  // target
  if (!isObj(proposal.target)) errors.push('SCHEMA_INVALID:target');
  else {
    const t = proposal.target;
    const tReq = ['lang', 'packId', 'category', 'entryId'];
    for (const k of tReq) if (!hasOwn(t, k)) errors.push(`SCHEMA_INVALID:target_missing:${k}`);
    for (const k of Object.keys(t)) if (!tReq.includes(k)) errors.push(`SCHEMA_INVALID:target_additional_property:${k}`);
    if (typeof t.lang !== 'string' || !PROPOSAL_LANG_RE.test(t.lang)) errors.push('SCHEMA_INVALID:target.lang');
    if (typeof t.packId !== 'string' || !PROPOSAL_PACK_ID_RE.test(t.packId)) errors.push('SCHEMA_INVALID:target.packId');
    if (typeof t.category !== 'string' || !/^[a-z][a-zA-Z0-9._-]{0,63}$/.test(t.category)) errors.push('SCHEMA_INVALID:target.category');
    if (t.entryId !== null) {
      if (typeof t.entryId !== 'string' || t.entryId.length > 128 || !PROPOSAL_ENTRY_ID_DOTTED_RE.test(t.entryId)) {
        errors.push('SCHEMA_INVALID:target.entryId');
      }
    }
  }

  // delta
  if (hasOwn(proposal, 'delta')) {
    if (!isObj(proposal.delta)) errors.push('SCHEMA_INVALID:delta');
    else {
      const d = proposal.delta;
      const dAllowed = ['surfaces', 'priority', 'newEntry'];
      for (const k of Object.keys(d)) if (!dAllowed.includes(k)) errors.push(`SCHEMA_INVALID:delta_additional_property:${k}`);
      if (hasOwn(d, 'surfaces')) {
        if (!Array.isArray(d.surfaces) || d.surfaces.length < 1 || d.surfaces.length > 64) errors.push('SCHEMA_INVALID:delta.surfaces');
        else for (const s of d.surfaces) {
          if (typeof s !== 'string' || s.length < 1 || s.length > 256) errors.push('SCHEMA_INVALID:delta.surfaces_item');
        }
      }
      if (hasOwn(d, 'priority')) {
        if (!isSafeInt(d.priority) || d.priority < 0 || d.priority > 10000) errors.push('SCHEMA_INVALID:delta.priority');
      }
      if (hasOwn(d, 'newEntry')) {
        if (!isObj(d.newEntry)) errors.push('SCHEMA_INVALID:delta.newEntry');
        else errors.push(...validateEntryPure(d.newEntry));
      }
    }
  }

  // impactHint
  if (!isObj(proposal.impactHint)) errors.push('SCHEMA_INVALID:impactHint');
  else {
    const ih = proposal.impactHint;
    const ihAllowed = ['directionClaim', 'affectedCategories', 'affectedRuleCodes'];
    for (const k of Object.keys(ih)) if (!ihAllowed.includes(k)) errors.push(`SCHEMA_INVALID:impactHint_additional_property:${k}`);
    if (typeof ih.directionClaim !== 'string' || !DIRECTION_SET.has(ih.directionClaim)) errors.push('SCHEMA_INVALID:impactHint.directionClaim');
    for (const listKey of ['affectedCategories', 'affectedRuleCodes'] as const) {
      if (!hasOwn(ih, listKey)) continue;
      const list = ih[listKey];
      if (!Array.isArray(list) || list.length > 16) { errors.push(`SCHEMA_INVALID:impactHint.${listKey}`); continue; }
      if (new Set(list.map((x) => String(x))).size !== list.length) errors.push(`SCHEMA_INVALID:impactHint.${listKey}_unique`);
      for (const v of list) {
        if (typeof v !== 'string') { errors.push(`SCHEMA_INVALID:impactHint.${listKey}_item`); continue; }
        if (listKey === 'affectedCategories' && !CATEGORY_SET.has(v)) errors.push(`SCHEMA_INVALID:impactHint.affectedCategories_item:${v}`);
        if (listKey === 'affectedRuleCodes' && !RULE_CODE_SET.has(v)) errors.push(`SCHEMA_INVALID:impactHint.affectedRuleCodes_item:${v}`);
      }
    }
  }

  // evidence
  if (!isObj(proposal.evidence)) errors.push('SCHEMA_INVALID:evidence');
  else {
    const ev = proposal.evidence;
    const evReq = ['sampleCount', 'positiveCount', 'negativeCount', 'counterexampleCount', 'sourceChunkRefs', 'featureHashes'];
    for (const k of evReq) if (!hasOwn(ev, k)) errors.push(`SCHEMA_INVALID:evidence_missing:${k}`);
    for (const k of Object.keys(ev)) if (!evReq.includes(k)) errors.push(`SCHEMA_INVALID:evidence_additional_property:${k}`);
    if (!isSafeInt(ev.sampleCount) || ev.sampleCount < 1 || ev.sampleCount > 10000) errors.push('SCHEMA_INVALID:evidence.sampleCount');
    for (const k of ['positiveCount', 'negativeCount', 'counterexampleCount'] as const) {
      if (!isSafeInt(ev[k]) || ev[k] < 0 || ev[k] > 10000) errors.push(`SCHEMA_INVALID:evidence.${k}`);
    }
    if (!Array.isArray(ev.sourceChunkRefs) || ev.sourceChunkRefs.length > limits.maxEvidenceRefsPerProposal) errors.push('SCHEMA_INVALID:evidence.sourceChunkRefs');
    else {
      for (let i = 0; i < ev.sourceChunkRefs.length; i += 1) {
        const ref = ev.sourceChunkRefs[i];
        if (!isObj(ref)) { errors.push(`SCHEMA_INVALID:evidence.sourceChunkRefs[${i}]`); continue; }
        const req = ['sourceChunkId', 'contentHash', 'spanStart', 'spanEnd', 'quoteHash'];
        for (const k of req) if (!hasOwn(ref, k)) errors.push(`SCHEMA_INVALID:sourceChunkRefs[${i}].missing:${k}`);
        for (const k of Object.keys(ref)) if (!req.includes(k)) errors.push(`SCHEMA_INVALID:sourceChunkRefs[${i}].additional_property:${k}`);
        if (typeof ref.sourceChunkId !== 'string' || !PROPOSAL_SOURCE_CHUNK_ID_RE.test(ref.sourceChunkId)) errors.push(`SCHEMA_INVALID:sourceChunkRefs[${i}].sourceChunkId`);
        if (!isHex64(ref.contentHash)) errors.push(`SCHEMA_INVALID:sourceChunkRefs[${i}].contentHash`);
        if (!isSafeInt(ref.spanStart) || ref.spanStart < 0 || ref.spanStart > 100000000) errors.push(`SCHEMA_INVALID:sourceChunkRefs[${i}].spanStart`);
        if (!isSafeInt(ref.spanEnd) || ref.spanEnd < 1 || ref.spanEnd > 100000000) errors.push(`SCHEMA_INVALID:sourceChunkRefs[${i}].spanEnd`);
        if (!isHex64(ref.quoteHash)) errors.push(`SCHEMA_INVALID:sourceChunkRefs[${i}].quoteHash`);
      }
    }
    if (!Array.isArray(ev.featureHashes) || ev.featureHashes.length > 64) errors.push('SCHEMA_INVALID:evidence.featureHashes');
    else for (let i = 0; i < ev.featureHashes.length; i += 1) {
      if (!isHex64(ev.featureHashes[i])) errors.push(`SCHEMA_INVALID:evidence.featureHashes[${i}]`);
    }
  }

  // ttl
  if (!isObj(proposal.ttl)) errors.push('SCHEMA_INVALID:ttl');
  else {
    const ttl = proposal.ttl;
    const req = ['createdAtEpochMs', 'expiresAtEpochMs'];
    for (const k of req) if (!hasOwn(ttl, k)) errors.push(`SCHEMA_INVALID:ttl_missing:${k}`);
    for (const k of Object.keys(ttl)) if (!req.includes(k)) errors.push(`SCHEMA_INVALID:ttl_additional_property:${k}`);
    if (!isSafeInt(ttl.createdAtEpochMs) || ttl.createdAtEpochMs < 0) errors.push('SCHEMA_INVALID:ttl.createdAtEpochMs');
    if (!isSafeInt(ttl.expiresAtEpochMs) || ttl.expiresAtEpochMs < 1) errors.push('SCHEMA_INVALID:ttl.expiresAtEpochMs');
  }

  // provenance
  if (!isObj(proposal.provenance)) errors.push('SCHEMA_INVALID:provenance');
  else {
    const p = proposal.provenance;
    const req = ['producer', 'modelDigest', 'promptTemplateHash'];
    for (const k of req) if (!hasOwn(p, k)) errors.push(`SCHEMA_INVALID:provenance_missing:${k}`);
    for (const k of Object.keys(p)) if (!req.includes(k)) errors.push(`SCHEMA_INVALID:provenance_additional_property:${k}`);
    if (typeof p.producer !== 'string' || !PRODUCER_SET.has(p.producer)) errors.push('SCHEMA_INVALID:provenance.producer');
    if (typeof p.modelDigest !== 'string' || p.modelDigest.length < 1 || p.modelDigest.length > 128 || !/^[A-Za-z0-9._:-]{1,128}$/.test(p.modelDigest)) errors.push('SCHEMA_INVALID:provenance.modelDigest');
    if (!isHex64(p.promptTemplateHash)) errors.push('SCHEMA_INVALID:provenance.promptTemplateHash');
  }
  return errors;
}

function checkExactKeysPure(obj: Record<string, unknown>, required: readonly string[], allowed: readonly string[], label: string, errors: string[]): void {
  for (const k of required) if (!hasOwn(obj, k)) errors.push(`SCHEMA_INVALID:${label}_missing:${k}`);
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) errors.push(`SCHEMA_INVALID:${label}_additional_property:${k}`);
}

const ENTRY_POLARITY_VALUES = new Set(['assertive', 'negative', 'restrictive', 'attenuating', 'neutral']);
const ENTRY_ROLE_VALUES = new Set(['PRON1', 'PRON_OTHER', 'DET', 'AUX', 'NEG', 'PREP', 'CONJ', 'REL', 'DIRECTIVE', 'ATTR_OP', 'STANCE_OP', 'TIME_HIST', 'HEDGE', 'SCHEMA_HEAD', 'CONTENT', 'SYMBOL', 'NONE']);
const ENTRY_MATCH_MODE_VALUES = new Set(['exact', 'folded-exact', 'prefix-longest', 'index-of-first', 'ends-with', 'token-membership', 'span-cue', 'char-set', 'pattern-ast', 'none']);
const ENTRY_MATCH_NORMALIZATION_VALUES = new Set(['none', 'NFKC', 'evidence-normalize-v1', 'closed-fold-v1']);
const ENTRY_MATCH_BOUNDARY_VALUES = new Set(['none', 'non-letter-digit', 'not-letter-digit', 'whitespace-or-edge', 'token-boundary']);
const ENTRY_JOINER_POLICY_VALUES = new Set(['none', 'legacy-closed-cue-v1', 'opaque-atom-v3']);
const ENTRY_TOKEN_STRATEGY_VALUES = new Set(['none', 'canonical-evidence-v1', 'cjk-dict-atom', 'latin-atom', 'token-stream']);
const ENTRY_GLUE_CLASS_VALUES = new Set(['none', 'closed-cue-joiner-v1']);
const ENTRY_ORIGIN_VALUES = new Set(['imported-evidence-v3.5', 'seed-authored', 'model-observation', 'auto-refactor', 'community-external', 'gray-auto']);
const ENTRY_LICENSE_VALUES = new Set(['MIT', 'not-applicable-local-derived', 'external-declared']);
const ENTRY_ORIGIN_CLASS_VALUES = new Set(['built-in-open-source', 'local-user-derived', 'community-external']);
const ENTRY_TEMPLATE_PROFILE_VALUES = new Set(['assertion', 'skill', 'any']);
const ENTRY_TEMPLATE_OUTCOME_VALUES = new Set(['direct', 'predicate', 'observation']);
const ENTRY_TEMPLATE_SLOT_SOURCE_VALUES = new Set(['category', 'surface-set', 'char-class', 'value-overlay', 'affix-rule']);
const ENTRY_BLOCKER_SCOPE_VALUES = new Set(['sentence', 'clause', 'formatting', 'value', 'cross-sentence']);
const ENTRY_BLOCKER_OFFSET_VALUES = new Set(['sentence-start', 'clause-start', 'token-start', 'match-start', 'value-index', 'zero']);
const ENTRY_BLOCKER_PROFILE_VALUES = new Set(['any', 'assertion', 'skill']);
const ENTRY_BLOCKER_PHASE_VALUES = new Set(['valuePre', 'formatting', 'extraUnanchoredPre', 'sentenceMain', 'structuralState', 'candidateClause']);
const ENTRY_STEM_TRANSFORM_VALUES = new Set(['strip-form', 'append-e', 'undouble-final']);
const ENTRY_UNICODE_PROPERTY_VALUES = new Set(['White_Space', 'M', 'Cf', 'Lu', 'Ll', 'L', 'N', 'Nd', 'S', 'Script=Han', 'Script=Latin', 'Script=Hiragana', 'Script=Katakana', 'Extended_Pictographic', 'Emoji_Modifier', 'Regional_Indicator']);

const AST_OP_VALUES = new Set(['seq', 'alt', 'not', 'ref-set', 'ref-category', 'ref-char-class', 'ref-category-list', 'ref-template', 'builtin-predicate', 'cond-sentence-cue-absent', 'cond-text-cue-absent', 'cond-token-in-category', 'cond-value-blocked', 'cond-value-not-blocked', 'cond-slot-matches-value', 'cond-surface-in-set', 'cond-clause-value-present', 'cond-sentence-value-present', 'cond-profile-is']);
const AST_REF_OPS = new Set(['ref-set', 'ref-category', 'ref-char-class', 'ref-category-list', 'ref-template']);
const BOOLEAN_AST_OP_VALUES = new Set(['seq', 'alt', 'not', 'cond-sentence-cue-absent', 'cond-text-cue-absent', 'cond-token-in-category', 'cond-value-blocked', 'cond-value-not-blocked', 'cond-slot-matches-value', 'cond-surface-in-set', 'cond-clause-value-present', 'cond-sentence-value-present', 'cond-profile-is', 'builtin-predicate']);
const BOOLEAN_BUILTIN_VALUES = new Set(['evidence.pos.s1-en', 'evidence.pos.s1-zh', 'evidence.pos.s2-en', 'evidence.pos.s2-zh', 'evidence.pos.s3-en', 'evidence.pos.s3-zh', 'evidence.pos.s4-combined', 'evidence.pos.s4-en', 'evidence.pos.s4-zh', 'evidence.pos.s6-en', 'evidence.pos.s6-zh']);
const BLOCKER_BUILTIN_VALUES = new Set(['evidence.blk.anaphor', 'evidence.blk.bracket', 'evidence.blk.conditional', 'evidence.blk.first-person-marker', 'evidence.blk.generic-you', 'evidence.blk.glued-or-trailing-gerund', 'evidence.blk.han-third-party', 'evidence.blk.history', 'evidence.blk.modal', 'evidence.blk.negation', 'evidence.blk.passive-by', 'evidence.blk.perception', 'evidence.blk.plain-nonempty-or-value', 'evidence.blk.possessive-owner', 'evidence.blk.prep-attribution', 'evidence.blk.question', 'evidence.blk.reason', 'evidence.blk.report-verb', 'evidence.blk.schema-head-ref', 'evidence.blk.third-party-after-conj', 'evidence.blk.third-party-signal', 'evidence.blk.unsupported', 'evidence.blk.value-blocked-param', 'evidence.blk.vendor-origin', 'evidence.blk.zh-attr-prep', 'evidence.blk.zh-first-person-third-party', 'evidence.blk.zh-third-party-attr', 'evidence.fmt.blockquote', 'evidence.fmt.colon', 'evidence.fmt.external-source', 'evidence.fmt.fence', 'evidence.fmt.quoted-any', 'evidence.fmt.quoted-full', 'evidence.fmt.structured-start', 'evidence.fmt.tool-payload', 'evidence.fmt.url']);
const AST_PARAM_KEYS = ['intParam0', 'intParam1', 'boolParam0', 'boolParam1', 'mode', 'builtinId', 'ints', 'flags'];
const AST_PARAM_MODE_VALUES = new Set(['default', 'allow-schema-suffix', 'disallow-schema-suffix', 'strict-compact-eq', 'sentence-start', 'clause-start', 'token-start', 'after-token-end', 'between-tokens', 'exclude-value-tokens', 'include-value-tokens', 'non-value-non-punct', 'token-norm', 'plain-token-index', 'value-param', 'text', 'trimmed', 'slot-text', 'predicate-boolean', 'assertion', 'skill']);
const ALL_BUILTIN_UTF8 = new Set([...BOOLEAN_BUILTIN_VALUES, ...BLOCKER_BUILTIN_VALUES, 'evidence.soft.ambiguous-coord', 'evidence.soft.bare-evaluation', 'evidence.soft.loose-possessive']);

function validateAstNodePure(node: unknown, label: string, mode: 'blocker' | 'boolean' | 'pattern', errors: string[], depth = 0): void {
  if (depth > 8) { errors.push(`SCHEMA_INVALID:${label}.depth`); return; }
  if (!isObj(node)) { errors.push(`SCHEMA_INVALID:${label}`); return; }
  const allowedKeys = ['op', 'ref', 'args', 'min', 'max', 'slot', 'params'];
  for (const k of Object.keys(node)) if (!allowedKeys.includes(k)) errors.push(`SCHEMA_INVALID:${label}_additional_property:${k}`);
  if (typeof node.op !== 'string' || !AST_OP_VALUES.has(node.op)) {
    errors.push(`SCHEMA_INVALID:${label}.op`);
    return;
  }
  const op = node.op;
  if (mode === 'boolean' && !BOOLEAN_AST_OP_VALUES.has(op)) errors.push(`SCHEMA_INVALID:${label}.op`);
  if (mode === 'blocker' && op !== 'builtin-predicate') errors.push(`SCHEMA_INVALID:${label}.op`);
  if (AST_REF_OPS.has(op)) {
    if (typeof node.ref !== 'string' || node.ref.length === 0 || node.ref.length > 192) errors.push(`SCHEMA_INVALID:${label}.ref`);
    else if (op === 'ref-category' || op === 'ref-category-list') {
      if (!/^[a-z][a-zA-Z0-9._:-]{1,127}$/.test(node.ref)) errors.push(`SCHEMA_INVALID:${label}.ref`);
    } else if (!/^([a-z][a-z0-9.-]{1,63}#)?[a-z][a-zA-Z0-9._:-]{1,127}$/.test(node.ref)) errors.push(`SCHEMA_INVALID:${label}.ref`);
    if (node.args !== undefined && (!Array.isArray(node.args) || node.args.length !== 0)) errors.push(`SCHEMA_INVALID:${label}.args`);
  }
  if (node.ref !== undefined && (typeof node.ref !== 'string' || node.ref.length > 192)) errors.push(`SCHEMA_INVALID:${label}.ref`);
  if (node.args !== undefined) {
    if (!Array.isArray(node.args) || node.args.length > 32) errors.push(`SCHEMA_INVALID:${label}.args`);
    else {
      if ((op === 'seq' || op === 'alt') && node.args.length < 1) errors.push(`SCHEMA_INVALID:${label}.args`);
      if (op === 'not' && node.args.length !== 1) errors.push(`SCHEMA_INVALID:${label}.args`);
      const childMode: 'boolean' | 'pattern' = mode === 'boolean' && (op === 'seq' || op === 'alt' || op === 'not') ? 'boolean' : 'pattern';
      for (let i = 0; i < node.args.length; i += 1) validateAstNodePure(node.args[i], `${label}.args[${i}]`, childMode, errors, depth + 1);
    }
  } else if (op === 'seq' || op === 'alt' || op === 'not' || op === 'builtin-predicate' || op.startsWith('cond-')) {
    errors.push(`SCHEMA_INVALID:${label}_missing:args`);
  }
  if (node.min !== undefined && (!isSafeInt(node.min) || node.min < 0 || node.min > 64)) errors.push(`SCHEMA_INVALID:${label}.min`);
  if (node.max !== undefined && (!isSafeInt(node.max) || node.max < 0 || node.max > 64)) errors.push(`SCHEMA_INVALID:${label}.max`);
  if (node.slot !== undefined && (typeof node.slot !== 'string' || !/^[A-Z][A-Z0-9_]{0,31}$/.test(node.slot))) errors.push(`SCHEMA_INVALID:${label}.slot`);
  if (node.params !== undefined) {
    if (!isObj(node.params)) errors.push(`SCHEMA_INVALID:${label}.params`);
    else {
      for (const k of Object.keys(node.params)) if (!AST_PARAM_KEYS.includes(k)) errors.push(`SCHEMA_INVALID:${label}.params_additional_property:${k}`);
      const p = node.params;
      if (hasOwn(p, 'intParam0') && (!isSafeInt(p.intParam0) || p.intParam0 < 0 || p.intParam0 > 8192)) errors.push(`SCHEMA_INVALID:${label}.params.intParam0`);
      if (hasOwn(p, 'intParam1') && (!isSafeInt(p.intParam1) || p.intParam1 < 0 || p.intParam1 > 8192)) errors.push(`SCHEMA_INVALID:${label}.params.intParam1`);
      if (hasOwn(p, 'boolParam0') && typeof p.boolParam0 !== 'boolean') errors.push(`SCHEMA_INVALID:${label}.params.boolParam0`);
      if (hasOwn(p, 'boolParam1') && typeof p.boolParam1 !== 'boolean') errors.push(`SCHEMA_INVALID:${label}.params.boolParam1`);
      if (hasOwn(p, 'mode') && (typeof p.mode !== 'string' || !AST_PARAM_MODE_VALUES.has(p.mode))) errors.push(`SCHEMA_INVALID:${label}.params.mode`);
      if (hasOwn(p, 'builtinId') && (typeof p.builtinId !== 'string' || !ALL_BUILTIN_UTF8.has(p.builtinId))) errors.push(`SCHEMA_INVALID:${label}.params.builtinId`);
      if (hasOwn(p, 'ints') && (!Array.isArray(p.ints) || p.ints.length > 16 || !p.ints.every((x) => isSafeInt(x) && x >= 0 && x <= 8192))) errors.push(`SCHEMA_INVALID:${label}.params.ints`);
      if (hasOwn(p, 'flags') && (!Array.isArray(p.flags) || p.flags.length > 8 || !p.flags.every((x) => typeof x === 'boolean'))) errors.push(`SCHEMA_INVALID:${label}.params.flags`);
    }
  }
  if (op === 'builtin-predicate') {
    if (!isObj(node.params)) errors.push(`SCHEMA_INVALID:${label}_missing:params`);
    else {
      if (typeof node.params.builtinId !== 'string') errors.push(`SCHEMA_INVALID:${label}_missing:params.builtinId`);
      if (!Array.isArray(node.params.ints)) errors.push(`SCHEMA_INVALID:${label}_missing:params.ints`);
      if (mode === 'boolean' && typeof node.params.builtinId === 'string' && !BOOLEAN_BUILTIN_VALUES.has(node.params.builtinId)) errors.push(`SCHEMA_INVALID:${label}.params.builtinId`);
      if (mode === 'blocker' && typeof node.params.builtinId === 'string' && !BLOCKER_BUILTIN_VALUES.has(node.params.builtinId)) errors.push(`SCHEMA_INVALID:${label}.params.builtinId`);
    }
  }
}

function validateEntryPure(entry: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const required = ['id', 'version', 'order', 'lang', 'kind', 'category', 'surfaces', 'match', 'tokenization', 'polarity', 'role', 'priority', 'budget', 'provenance'];
  const allowed = [...required, 'categoryBindings', 'charClassSpec', 'affixSpec', 'template', 'blockerSpec', 'policySpec'];
  checkExactKeysPure(entry, required, allowed, 'newEntry', errors);
  if (typeof entry.id !== 'string' || !/^[a-z][a-zA-Z0-9._:-]{1,127}$/.test(entry.id)) errors.push('SCHEMA_INVALID:newEntry.id');
  if (typeof entry.version !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(entry.version)) errors.push('SCHEMA_INVALID:newEntry.version');
  if (!isSafeInt(entry.order) || entry.order < 0 || entry.order > 1000000) errors.push('SCHEMA_INVALID:newEntry.order');
  if (typeof entry.lang !== 'string' || !PROPOSAL_LANG_RE.test(entry.lang)) errors.push('SCHEMA_INVALID:newEntry.lang');
  if (typeof entry.kind !== 'string' || !ENTRY_KINDS.has(entry.kind)) errors.push('SCHEMA_INVALID:newEntry.kind');
  if (typeof entry.category !== 'string' || !/^[a-z][a-zA-Z0-9._-]{0,63}$/.test(entry.category)) errors.push('SCHEMA_INVALID:newEntry.category');
  if (!Array.isArray(entry.surfaces) || entry.surfaces.length < 1 || entry.surfaces.length > 256 || !entry.surfaces.every((s) => typeof s === 'string' && s.length >= 1 && s.length <= 256)) errors.push('SCHEMA_INVALID:newEntry.surfaces');
  if (typeof entry.polarity !== 'string' || !ENTRY_POLARITY_VALUES.has(entry.polarity)) errors.push('SCHEMA_INVALID:newEntry.polarity');
  if (typeof entry.role !== 'string' || !ENTRY_ROLE_VALUES.has(entry.role)) errors.push('SCHEMA_INVALID:newEntry.role');
  if (!isSafeInt(entry.priority) || entry.priority < 0 || entry.priority > 10000) errors.push('SCHEMA_INVALID:newEntry.priority');
  if (!isObj(entry.match)) errors.push('SCHEMA_INVALID:newEntry.match');
  else {
    const match = entry.match;
    const req = ['mode', 'caseFold', 'normalization', 'boundary', 'joinerPolicy', 'maxSurfaceCodePoints', 'maxTokenSpan'];
    checkExactKeysPure(match, req, req, 'newEntry.match', errors);
    if (typeof match.mode !== 'string' || !ENTRY_MATCH_MODE_VALUES.has(match.mode)) errors.push('SCHEMA_INVALID:newEntry.match.mode');
    if (typeof match.caseFold !== 'boolean') errors.push('SCHEMA_INVALID:newEntry.match.caseFold');
    if (typeof match.normalization !== 'string' || !ENTRY_MATCH_NORMALIZATION_VALUES.has(match.normalization)) errors.push('SCHEMA_INVALID:newEntry.match.normalization');
    if (typeof match.boundary !== 'string' || !ENTRY_MATCH_BOUNDARY_VALUES.has(match.boundary)) errors.push('SCHEMA_INVALID:newEntry.match.boundary');
    if (typeof match.joinerPolicy !== 'string' || !ENTRY_JOINER_POLICY_VALUES.has(match.joinerPolicy)) errors.push('SCHEMA_INVALID:newEntry.match.joinerPolicy');
    if (!isSafeInt(match.maxSurfaceCodePoints) || match.maxSurfaceCodePoints < 1 || match.maxSurfaceCodePoints > 64) errors.push('SCHEMA_INVALID:newEntry.match.maxSurfaceCodePoints');
    if (!isSafeInt(match.maxTokenSpan) || match.maxTokenSpan < 1 || match.maxTokenSpan > 8) errors.push('SCHEMA_INVALID:newEntry.match.maxTokenSpan');
  }
  if (!isObj(entry.tokenization)) errors.push('SCHEMA_INVALID:newEntry.tokenization');
  else {
    const tok = entry.tokenization;
    const req = ['strategy', 'participatesInCjkPrefix', 'glueClass'];
    checkExactKeysPure(tok, req, req, 'newEntry.tokenization', errors);
    if (typeof tok.strategy !== 'string' || !ENTRY_TOKEN_STRATEGY_VALUES.has(tok.strategy)) errors.push('SCHEMA_INVALID:newEntry.tokenization.strategy');
    if (typeof tok.glueClass !== 'string' || !ENTRY_GLUE_CLASS_VALUES.has(tok.glueClass)) errors.push('SCHEMA_INVALID:newEntry.tokenization.glueClass');
    if (typeof tok.participatesInCjkPrefix !== 'boolean') errors.push('SCHEMA_INVALID:newEntry.tokenization.participatesInCjkPrefix');
  }
  if (!isObj(entry.budget)) errors.push('SCHEMA_INVALID:newEntry.budget');
  else {
    const budget = entry.budget;
    const req = ['maxSurfaces', 'maxSurfaceCodePoints', 'maxCanonicalBytes'];
    checkExactKeysPure(budget, req, req, 'newEntry.budget', errors);
    if (!isSafeInt(budget.maxSurfaces) || budget.maxSurfaces < 1 || budget.maxSurfaces > 256) errors.push('SCHEMA_INVALID:newEntry.budget.maxSurfaces');
    if (!isSafeInt(budget.maxSurfaceCodePoints) || budget.maxSurfaceCodePoints < 1 || budget.maxSurfaceCodePoints > 128) errors.push('SCHEMA_INVALID:newEntry.budget.maxSurfaceCodePoints');
    if (!isSafeInt(budget.maxCanonicalBytes) || budget.maxCanonicalBytes < 64 || budget.maxCanonicalBytes > 65536) errors.push('SCHEMA_INVALID:newEntry.budget.maxCanonicalBytes');
  }
  if (!isObj(entry.provenance)) errors.push('SCHEMA_INVALID:newEntry.provenance');
  else {
    const prov = entry.provenance;
    const req = ['origin', 'sourceRef', 'evidenceHashes', 'createdAtEpochMs', 'license', 'originClass'];
    const pAllowed = [...req, 'dcoSignoffPresent', 'licenseExpression'];
    checkExactKeysPure(prov, req, pAllowed, 'newEntry.provenance', errors);
    if (typeof prov.origin !== 'string' || !ENTRY_ORIGIN_VALUES.has(prov.origin)) errors.push('SCHEMA_INVALID:newEntry.provenance.origin');
    if (typeof prov.sourceRef !== 'string' || prov.sourceRef.length < 1 || prov.sourceRef.length > 200 || !/^[A-Za-z0-9._:/#*;=-]{1,200}$/.test(prov.sourceRef)) errors.push('SCHEMA_INVALID:newEntry.provenance.sourceRef');
    if (!Array.isArray(prov.evidenceHashes) || prov.evidenceHashes.length > 32 || !prov.evidenceHashes.every((h) => isHex64(h))) errors.push('SCHEMA_INVALID:newEntry.provenance.evidenceHashes');
    if (!isSafeInt(prov.createdAtEpochMs) || prov.createdAtEpochMs < 0) errors.push('SCHEMA_INVALID:newEntry.provenance.createdAtEpochMs');
    if (typeof prov.license !== 'string' || !ENTRY_LICENSE_VALUES.has(prov.license)) errors.push('SCHEMA_INVALID:newEntry.provenance.license');
    if (typeof prov.originClass !== 'string' || !ENTRY_ORIGIN_CLASS_VALUES.has(prov.originClass)) errors.push('SCHEMA_INVALID:newEntry.provenance.originClass');
    if (hasOwn(prov, 'dcoSignoffPresent') && typeof prov.dcoSignoffPresent !== 'boolean') errors.push('SCHEMA_INVALID:newEntry.provenance.dcoSignoffPresent');
    if (hasOwn(prov, 'licenseExpression') && (typeof prov.licenseExpression !== 'string' || !/^[A-Za-z0-9.+-]{1,64}$/.test(prov.licenseExpression))) errors.push('SCHEMA_INVALID:newEntry.provenance.licenseExpression');
  }
  if (hasOwn(entry, 'categoryBindings')) {
    const cb = entry.categoryBindings;
    if (!Array.isArray(cb) || cb.length > 8) errors.push('SCHEMA_INVALID:newEntry.categoryBindings');
    else for (let i = 0; i < cb.length; i += 1) {
      const item = cb[i];
      if (!isObj(item)) { errors.push(`SCHEMA_INVALID:newEntry.categoryBindings[${i}]`); continue; }
      checkExactKeysPure(item, ['category', 'role'], ['category', 'role'], `newEntry.categoryBindings[${i}]`, errors);
      if (typeof item.category !== 'string' || !/^[a-z][a-zA-Z0-9._-]{0,63}$/.test(item.category)) errors.push(`SCHEMA_INVALID:newEntry.categoryBindings[${i}].category`);
      if (typeof item.role !== 'string' || !ENTRY_ROLE_VALUES.has(item.role)) errors.push(`SCHEMA_INVALID:newEntry.categoryBindings[${i}].role`);
    }
  }
  if (hasOwn(entry, 'charClassSpec')) {
    const cc = entry.charClassSpec;
    if (!isObj(cc)) errors.push('SCHEMA_INVALID:newEntry.charClassSpec');
    else {
      checkExactKeysPure(cc, ['ranges', 'unicodeProperties'], ['ranges', 'unicodeProperties'], 'newEntry.charClassSpec', errors);
      if (!Array.isArray(cc.ranges) || cc.ranges.length > 8192) errors.push('SCHEMA_INVALID:newEntry.charClassSpec.ranges');
      else for (let i = 0; i < cc.ranges.length; i += 1) {
        const pair = cc.ranges[i];
        if (!Array.isArray(pair) || pair.length !== 2 || !pair.every((x) => isSafeInt(x) && x >= 0 && x <= 1114111)) errors.push(`SCHEMA_INVALID:newEntry.charClassSpec.ranges[${i}]`);
      }
      if (!Array.isArray(cc.unicodeProperties) || cc.unicodeProperties.length > 8 || new Set(cc.unicodeProperties).size !== cc.unicodeProperties.length || !cc.unicodeProperties.every((x) => typeof x === 'string' && ENTRY_UNICODE_PROPERTY_VALUES.has(x))) errors.push('SCHEMA_INVALID:newEntry.charClassSpec.unicodeProperties');
    }
  }
  if (hasOwn(entry, 'affixSpec')) {
    const af = entry.affixSpec;
    if (!isObj(af)) errors.push('SCHEMA_INVALID:newEntry.affixSpec');
    else {
      const req = ['forms', 'stemTransforms', 'targetCategories', 'minFoldedLength'];
      checkExactKeysPure(af, req, req, 'newEntry.affixSpec', errors);
      if (!Array.isArray(af.forms) || af.forms.length < 1 || af.forms.length > 16 || !af.forms.every((x) => typeof x === 'string' && x.length >= 1 && x.length <= 16)) errors.push('SCHEMA_INVALID:newEntry.affixSpec.forms');
      if (!Array.isArray(af.stemTransforms) || af.stemTransforms.length < 1 || af.stemTransforms.length > 8 || new Set(af.stemTransforms).size !== af.stemTransforms.length || !af.stemTransforms.every((x) => typeof x === 'string' && ENTRY_STEM_TRANSFORM_VALUES.has(x))) errors.push('SCHEMA_INVALID:newEntry.affixSpec.stemTransforms');
      if (!Array.isArray(af.targetCategories) || af.targetCategories.length < 1 || af.targetCategories.length > 39 || new Set(af.targetCategories).size !== af.targetCategories.length || !af.targetCategories.every((x) => typeof x === 'string')) errors.push('SCHEMA_INVALID:newEntry.affixSpec.targetCategories');
      if (!isSafeInt(af.minFoldedLength) || af.minFoldedLength < 1 || af.minFoldedLength > 32) errors.push('SCHEMA_INVALID:newEntry.affixSpec.minFoldedLength');
    }
  }
  if (hasOwn(entry, 'template')) {
    const tpl = entry.template;
    if (!isObj(tpl)) errors.push('SCHEMA_INVALID:newEntry.template');
    else {
      const req = ['patternId', 'profile', 'outcome', 'ruleCode', 'priority', 'pattern', 'slots', 'legacySummary'];
      checkExactKeysPure(tpl, req, [...req, 'grammarTokens'], 'newEntry.template', errors);
      if (typeof tpl.patternId !== 'string' || !/^[a-z][a-zA-Z0-9._:-]{1,127}$/.test(tpl.patternId)) errors.push('SCHEMA_INVALID:newEntry.template.patternId');
      if (typeof tpl.profile !== 'string' || !ENTRY_TEMPLATE_PROFILE_VALUES.has(tpl.profile)) errors.push('SCHEMA_INVALID:newEntry.template.profile');
      if (typeof tpl.outcome !== 'string' || !ENTRY_TEMPLATE_OUTCOME_VALUES.has(tpl.outcome)) errors.push('SCHEMA_INVALID:newEntry.template.outcome');
      if (typeof tpl.ruleCode !== 'string' || !/^[A-Z][A-Z0-9_]{1,63}$/.test(tpl.ruleCode)) errors.push('SCHEMA_INVALID:newEntry.template.ruleCode');
      if (!isSafeInt(tpl.priority) || tpl.priority < 1 || tpl.priority > 10000) errors.push('SCHEMA_INVALID:newEntry.template.priority');
      if (!isObj(tpl.pattern)) errors.push('SCHEMA_INVALID:newEntry.template.pattern');
      else validateAstNodePure(tpl.pattern, 'newEntry.template.pattern', 'boolean', errors);
      if (!Array.isArray(tpl.slots) || tpl.slots.length > 16) errors.push('SCHEMA_INVALID:newEntry.template.slots');
      else for (let i = 0; i < tpl.slots.length; i += 1) {
        const slot = tpl.slots[i];
        if (!isObj(slot)) { errors.push(`SCHEMA_INVALID:newEntry.template.slots[${i}]`); continue; }
        const sreq = ['name', 'sourceKind', 'ref', 'allowMultiple', 'maxRepeats'];
        checkExactKeysPure(slot, sreq, sreq, `newEntry.template.slots[${i}]`, errors);
        if (typeof slot.name !== 'string' || !/^[A-Z][A-Z0-9_]{0,31}$/.test(slot.name)) errors.push(`SCHEMA_INVALID:newEntry.template.slots[${i}].name`);
        if (typeof slot.sourceKind !== 'string' || !ENTRY_TEMPLATE_SLOT_SOURCE_VALUES.has(slot.sourceKind)) errors.push(`SCHEMA_INVALID:newEntry.template.slots[${i}].sourceKind`);
        if (typeof slot.ref !== 'string') errors.push(`SCHEMA_INVALID:newEntry.template.slots[${i}].ref`);
        if (typeof slot.allowMultiple !== 'boolean') errors.push(`SCHEMA_INVALID:newEntry.template.slots[${i}].allowMultiple`);
        if (!isSafeInt(slot.maxRepeats) || slot.maxRepeats < 1 || slot.maxRepeats > 16) errors.push(`SCHEMA_INVALID:newEntry.template.slots[${i}].maxRepeats`);
      }
      if (hasOwn(tpl, 'grammarTokens') && (!Array.isArray(tpl.grammarTokens) || tpl.grammarTokens.length > 32 || !tpl.grammarTokens.every((x) => typeof x === 'string' && x.length <= 64))) errors.push('SCHEMA_INVALID:newEntry.template.grammarTokens');
      if (!hasOwn(tpl, 'legacySummary') || (tpl.legacySummary !== null && !isObj(tpl.legacySummary))) errors.push('SCHEMA_INVALID:newEntry.template.legacySummary');
    }
  }
  if (hasOwn(entry, 'blockerSpec')) {
    const bs = entry.blockerSpec;
    if (!isObj(bs)) errors.push('SCHEMA_INVALID:newEntry.blockerSpec');
    else {
      checkExactKeysPure(bs, ['code', 'scope', 'offsetMode', 'condition'], ['code', 'scope', 'offsetMode', 'condition', 'requiresProfile', 'phase', 'altCodes'], 'newEntry.blockerSpec', errors);
      if (typeof bs.code !== 'string' || !CANONICAL_BLOCKER_CODES.includes(bs.code)) errors.push('SCHEMA_INVALID:newEntry.blockerSpec.code');
      if (typeof bs.scope !== 'string' || !ENTRY_BLOCKER_SCOPE_VALUES.has(bs.scope)) errors.push('SCHEMA_INVALID:newEntry.blockerSpec.scope');
      if (typeof bs.offsetMode !== 'string' || !ENTRY_BLOCKER_OFFSET_VALUES.has(bs.offsetMode)) errors.push('SCHEMA_INVALID:newEntry.blockerSpec.offsetMode');
      if (!isObj(bs.condition)) errors.push('SCHEMA_INVALID:newEntry.blockerSpec.condition');
      else validateAstNodePure(bs.condition, 'newEntry.blockerSpec.condition', 'blocker', errors);
      if (hasOwn(bs, 'requiresProfile') && (typeof bs.requiresProfile !== 'string' || !ENTRY_BLOCKER_PROFILE_VALUES.has(bs.requiresProfile))) errors.push('SCHEMA_INVALID:newEntry.blockerSpec.requiresProfile');
      if (hasOwn(bs, 'phase') && (typeof bs.phase !== 'string' || !ENTRY_BLOCKER_PHASE_VALUES.has(bs.phase))) errors.push('SCHEMA_INVALID:newEntry.blockerSpec.phase');
      if (hasOwn(bs, 'altCodes') && (!Array.isArray(bs.altCodes) || bs.altCodes.length > 4 || new Set(bs.altCodes).size !== bs.altCodes.length || !bs.altCodes.every((x) => typeof x === 'string' && CANONICAL_BLOCKER_CODES.includes(x)))) errors.push('SCHEMA_INVALID:newEntry.blockerSpec.altCodes');
    }
  }
  if (hasOwn(entry, 'policySpec')) {
    const ps = entry.policySpec;
    if (!isObj(ps)) errors.push('SCHEMA_INVALID:newEntry.policySpec');
    else {
      const req = ['blockerPriority', 'legacyRuleByBlocker', 'categoryLists', 'numericParams'];
      const pAllowed = [...req, 'schedules', 'delimiterPairs', 'setEntryRefs', 'charClassRefs', 'softReasonSpecs'];
      checkExactKeysPure(ps, req, pAllowed, 'newEntry.policySpec', errors);
      if (!Array.isArray(ps.blockerPriority) || ps.blockerPriority.length > 64 || new Set(ps.blockerPriority).size !== ps.blockerPriority.length || !ps.blockerPriority.every((x) => typeof x === 'string' && CANONICAL_BLOCKER_CODES.includes(x))) errors.push('SCHEMA_INVALID:newEntry.policySpec.blockerPriority');
      if (!isObj(ps.legacyRuleByBlocker)) errors.push('SCHEMA_INVALID:newEntry.policySpec.legacyRuleByBlocker');
      if (!isObj(ps.categoryLists)) errors.push('SCHEMA_INVALID:newEntry.policySpec.categoryLists');
      if (!isObj(ps.numericParams)) errors.push('SCHEMA_INVALID:newEntry.policySpec.numericParams');
      if (hasOwn(ps, 'softReasonSpecs') && (!Array.isArray(ps.softReasonSpecs) || ps.softReasonSpecs.length > 8)) errors.push('SCHEMA_INVALID:newEntry.policySpec.softReasonSpecs');
    }
  }
  return errors;
}

function scanPrivacyKeys(value: unknown, path: string, depth: number, errors: string[]): void {
  if (depth > PROPOSAL_MAX_PRIVACY_SCAN_DEPTH) {
    errors.push(`PRIVACY_SCAN_DEPTH_EXCEEDED:${path}`);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) scanPrivacyKeys(value[i], `${path}[${i}]`, depth + 1, errors);
    return;
  }
  const record = value as Record<string, unknown>;
  const keys = new Set<string>([...Object.keys(record), ...Object.getOwnPropertyNames(record)]);
  for (const key of keys) {
    const lower = key.toLowerCase();
    const childPath = path ? `${path}.${key}` : key;
    if (PRIVACY_KEY_SET.has(lower)) {
      errors.push(`PRIVACY_KEY_FORBIDDEN:${childPath}`);
    }
    scanPrivacyKeys(record[key], childPath, depth + 1, errors);
  }
}

let cachedSeedEngine: PackDrivenEngine | null = null;

function seedEngineForGate(): PackDrivenEngine {
  if (!cachedSeedEngine) {
    cachedSeedEngine = createPackDrivenEngine(SEED_PACKS, { normalizeB1, registry: SEED_REGISTRY });
  }
  return cachedSeedEngine;
}

function tokenizerForOptions(options: ProposalGateOptions): { tokenizer: TokenizerCore; view: LexiconView } {
  if (options.view) {
    return { tokenizer: createTokenizerCore(options.view, { normalizeB1 }), view: options.view };
  }
  if (options.packs && options.packs.length > 0) {
    const view = buildLexiconView(options.packs, { seedActiveRecords: SEED_REGISTRY.activeCanonical });
    return { tokenizer: createTokenizerCore(view, { normalizeB1 }), view };
  }
  const engine = seedEngineForGate();
  return { tokenizer: engine.tok, view: engine.view };
}

function checkSurfaceHardGates(
  surface: unknown,
  _index: number,
  tokenizer: TokenizerCore,
  view: LexiconView,
  limits: HardenedProposalLimits,
): { surface: string; pass: boolean; errors: string[] } {
  const errors: string[] = [];
  if (typeof surface !== 'string' || surface.length === 0) {
    return { surface: String(surface), pass: false, errors: ['SURFACE_NOT_NONEMPTY_STRING'] };
  }
  const s = surface;
  const redaction = redactB1(s);
  // P1-4 hard gate: canonical redaction must be unchanged; never configurable off.
  if (redaction.applied !== false || redaction.text !== s) {
    errors.push('SURFACE_MODIFIED_BY_CANONICAL_REDACTION');
  }
  const codePoints = Array.from(s);
  if (codePoints.length > limits.maxProposalSurfaceCodePoints || codePoints.length > MAX_PROPOSAL_SURFACE_CODE_POINTS) errors.push('SURFACE_CODE_POINTS_EXCEEDS_16');
  let hasWhitespaceOrBoundary = false;
  for (const ch of codePoints) {
    const cp = ch.codePointAt(0)!;
    const ws = /\s/u.test(ch) || (() => { try { return view.ccKeyHas('jsWhitespace', cp); } catch { return false; } })();
    const boundary = (() => { try { return view.ccKeyHas('trimEdge', cp); } catch { return false; } })();
    if (ws || boundary) hasWhitespaceOrBoundary = true;
    if (ws) errors.push('SURFACE_CONTAINS_WHITESPACE_OR_MULTI_WORD');
    if (boundary) errors.push('SURFACE_CONTAINS_BOUNDARY_PUNCTUATION');
  }
  // Hard gate: learned surfaces are single token/atom only; multi-word phrases never allowed.
  if (hasWhitespaceOrBoundary) errors.push('SURFACE_MULTI_WORD_PHRASE_FORBIDDEN');
  if (s.trim() !== s || /\s/u.test(s)) errors.push('SURFACE_MULTI_WORD_PHRASE_FORBIDDEN');
  let tokensResult: { tokens: Array<{ raw: string; norm: string; start: number; end: number; kind: string }>; capped: boolean };
  try {
    tokensResult = tokenizer.tokenizeEvidenceCapped(s) as { tokens: Array<{ raw: string; norm: string; start: number; end: number; kind: string }>; capped: boolean };
  } catch {
    tokensResult = { tokens: [], capped: true };
  }
  if (tokensResult.capped) errors.push('SURFACE_TOKENIZE_CAPPED');
  if (tokensResult.tokens.length !== 1) {
    errors.push('SURFACE_MULTI_TOKEN_PHRASE_FORBIDDEN');
  } else {
    const t = tokensResult.tokens[0]!;
    if (t.kind === 'punct' || t.kind === 'symbol') errors.push('SURFACE_TOKEN_PUNCT_OR_SYMBOL_FORBIDDEN');
    if (t.start !== 0 || t.end !== s.length) errors.push('SURFACE_TOKEN_ROUNDTRIP_MISMATCH');
  }
  return { surface: s, pass: errors.length === 0, errors: [...new Set(errors)] };
}

interface StringWhitelistContext {
  readonly proposalId: string | null;
  readonly view: LexiconView;
  readonly knownPackIds: Set<string>;
  readonly knownEntryIds: Set<string>;
  readonly knownCategories: Set<string>;
  readonly targetTier: string | null;
  readonly targetEntryId: string | null;
}

const ENTRY_ENUM_STRINGS = new Set<string>([
  'cue', 'surface-set', 'affix-rule', 'char-class', 'template', 'blocker-binding', 'policy-binding', 'observation-cue',
  'folded-exact', 'token-membership', 'pattern-ast', 'none', 'trimmed', 'token', 'case-fold', 'strip-form', 'append-e',
  'undouble-final', 'assertion', 'skill', 'direct', 'restrictive', 'neutral', 'positive', 'negative', 'NONE', 'any',
  'imported-evidence-v3.5', 'model-observation', 'auto-refactor', 'gray-auto', 'built-in-open-source', 'local-user-derived',
  'community-external', 'MIT', 'not-applicable-local-derived', 'external-declared', 'builtin', 'no-value-anchor',
  'seq', 'alt', 'not', 'ref-set', 'ref-category', 'ref-char-class', 'ref-category-list', 'ref-template', 'builtin-predicate',
  'cond-sentence-cue-absent', 'cond-text-cue-absent', 'cond-token-in-category', 'cond-value-blocked', 'cond-value-not-blocked',
  'cond-slot-matches-value', 'cond-surface-in-set', 'cond-clause-value-present', 'cond-sentence-value-present', 'cond-profile-is',
  ...CANONICAL_BLOCKER_CODES, ...CANONICAL_RULE_CODES,
]);
const STRUCTURED_ID_RE = /^[A-Za-z0-9._:/-]{1,200}$/;
const STRUCTURED_REF_RE = /^[a-z][a-zA-Z0-9._:-]{1,127}$/;

function classifyNonSurfaceString(
  path: string,
  key: string,
  value: string,
  ctx: StringWhitelistContext,
  errors: string[],
): void {
  if (!PROPOSAL_SURFACE_CHARSET_RE.test(value)) {
    errors.push(`PROPOSAL_STRING_CHARSET_VIOLATION:${path}`);
    return;
  }
  const parts = path.split('.').map((segment) => segment.replace(/\[\d+\]$/u, ''));
  const root = parts[0];
  // exact field path dispatch
  if (root === 'schemaVersion') {
    if (value !== PROPOSAL_SCHEMA_VERSION) errors.push(`PROPOSAL_SCHEMA_ENUM_INVALID:${path}`);
    return;
  }
  if (root === 'proposalId') {
    if (!PROPOSAL_64HEX_RE.test(value)) errors.push(`PROPOSAL_HASH_FIELD_INVALID:${path}`);
    return;
  }
  if (root === 'targetTier') {
    if (!TIER_SET.has(value)) errors.push(`PROPOSAL_SCHEMA_ENUM_INVALID:${path}`);
    return;
  }
  if (root === 'op') {
    if (!OP_SET.has(value)) errors.push(`PROPOSAL_SCHEMA_ENUM_INVALID:${path}`);
    return;
  }
  if (root === 'rationaleCode') {
    if (!RATIONALE_SET.has(value)) errors.push(`PROPOSAL_SCHEMA_ENUM_INVALID:${path}`);
    return;
  }
  if (root === 'target') {
    if (parts[1] === 'lang') {
      if (!PROPOSAL_LANG_RE.test(value)) errors.push(`PROPOSAL_LANG_INVALID:${path}`);
      return;
    }
    if (parts[1] === 'packId') {
      if (!PROPOSAL_PACK_ID_RE.test(value)) errors.push(`PROPOSAL_PACK_ID_INVALID:${path}`);
      if (!ctx.knownPackIds.has(value) && !PROPOSAL_DOTTED_PACK_ID_RE.test(value)) {
        errors.push(`PROPOSAL_PACK_ID_UNKNOWN_PURE_WORD:${path}`);
      }
      return;
    }
    if (parts[1] === 'category') {
      if (!CATEGORY_SET.has(value) && !ctx.knownCategories.has(value) && !PROPOSAL_GRAY_CATEGORY_RE.test(value)) {
        errors.push(`PROPOSAL_CATEGORY_NOT_CLOSED:${path}`);
      }
      return;
    }
    if (parts[1] === 'entryId') {
      if (value.length > 128 || !PROPOSAL_ENTRY_ID_DOTTED_RE.test(value)) {
        errors.push(`PROPOSAL_ENTRY_ID_NOT_DOTTED_NAMESPACE:${path}`);
        return;
      }
      if (ctx.knownEntryIds.has(value)) return;
      const autoMatch = PROPOSAL_ENTRY_AUTO_RE.exec(value);
      if (autoMatch) {
        const suffix = autoMatch[1]!;
        if (!ctx.proposalId || !ctx.proposalId.startsWith(suffix)) {
          errors.push(`PROPOSAL_ENTRY_ID_AUTO_SUFFIX_MISMATCH:${path}`);
        }
        return;
      }
      errors.push(`PROPOSAL_ENTRY_ID_NOT_RESOLVABLE:${path}`);
      return;
    }
    errors.push(`PROPOSAL_UNCLASSIFIED_NON_SURFACE_STRING:${path}`);
    return;
  }
  if (root === 'impactHint') {
    if (parts[1] === 'directionClaim') {
      if (!DIRECTION_SET.has(value)) errors.push(`PROPOSAL_IMPACT_HINT_DIRECTION_NOT_CLOSED:${path}`);
      return;
    }
    if (parts[1] === 'affectedCategories') {
      if (!CATEGORY_SET.has(value)) errors.push(`PROPOSAL_IMPACT_HINT_CATEGORY_NOT_CLOSED:${path}`);
      return;
    }
    if (parts[1] === 'affectedRuleCodes') {
      if (!RULE_CODE_SET.has(value)) errors.push(`PROPOSAL_IMPACT_HINT_RULE_CODE_NOT_CLOSED:${path}`);
      return;
    }
    errors.push(`PROPOSAL_UNCLASSIFIED_NON_SURFACE_STRING:${path}`);
    return;
  }
  if (root === 'evidence') {
    if (parts[1] === 'sourceChunkRefs') {
      if (parts[2] === 'sourceChunkId') {
        if (!PROPOSAL_SOURCE_CHUNK_ID_RE.test(value)) errors.push(`PROPOSAL_SOURCE_CHUNK_ID_INVALID:${path}`);
        return;
      }
      if (parts[2] === 'contentHash' || parts[2] === 'quoteHash') {
        if (!PROPOSAL_64HEX_RE.test(value)) errors.push(`PROPOSAL_HASH_FIELD_INVALID:${path}`);
        return;
      }
      errors.push(`PROPOSAL_UNCLASSIFIED_NON_SURFACE_STRING:${path}`);
      return;
    }
    if (parts[1] === 'featureHashes') {
      if (!PROPOSAL_64HEX_RE.test(value)) errors.push(`PROPOSAL_HASH_FIELD_INVALID:${path}`);
      return;
    }
    errors.push(`PROPOSAL_UNCLASSIFIED_NON_SURFACE_STRING:${path}`);
    return;
  }
  if (root === 'provenance') {
    if (parts[1] === 'producer') {
      if (!PRODUCER_SET.has(value)) errors.push(`PROPOSAL_SCHEMA_ENUM_INVALID:${path}`);
      return;
    }
    if (parts[1] === 'modelDigest') {
      if (!/^[A-Za-z0-9._:-]{1,128}$/.test(value)) errors.push(`PROPOSAL_MODEL_DIGEST_INVALID:${path}`);
      return;
    }
    if (parts[1] === 'promptTemplateHash') {
      if (!PROPOSAL_64HEX_RE.test(value)) errors.push(`PROPOSAL_HASH_FIELD_INVALID:${path}`);
      return;
    }
    errors.push(`PROPOSAL_UNCLASSIFIED_NON_SURFACE_STRING:${path}`);
    return;
  }
  if (root === 'delta') {
    if (parts[1] === 'newEntry') {
      if (key === 'id') {
        if (!/^[a-z][a-zA-Z0-9._:-]{1,127}$/.test(value)) { errors.push(`PROPOSAL_ENTRY_ID_INVALID:${path}`); return; }
        if (value.startsWith('entry.auto.')) {
          const m = PROPOSAL_ENTRY_AUTO_RE.exec(value);
          if (!m || !ctx.proposalId || !ctx.proposalId.startsWith(m[1]!)) {
            errors.push(`PROPOSAL_ENTRY_ID_AUTO_SUFFIX_MISMATCH:${path}`);
          }
          return;
        }
        const looksStructured = /[._:-]/.test(value) || ctx.knownEntryIds.has(value)
          || (ctx.targetEntryId !== null && value === ctx.targetEntryId);
        if (!looksStructured) errors.push(`PROPOSAL_UNCLASSIFIED_NON_SURFACE_STRING:${path}`);
        return;
      }
      if (key === 'lang') {
        if (!PROPOSAL_LANG_RE.test(value)) errors.push(`PROPOSAL_LANG_INVALID:${path}`);
        return;
      }
      const sub = parts.slice(2);
      const directKeys = new Set(['id', 'version', 'lang', 'kind', 'category', 'polarity', 'role']);
      const sectionKeys: Record<string, Set<string>> = {
        match: new Set(['mode', 'normalization', 'boundary', 'joinerPolicy']),
        tokenization: new Set(['strategy', 'glueClass']),
        provenance: new Set(['origin', 'sourceRef', 'license', 'originClass', 'licenseExpression']),
        template: new Set(['patternId', 'profile', 'outcome', 'ruleCode', 'op', 'ref', 'slot', 'builtinId', 'mode']),
        blockerSpec: new Set(['code', 'scope', 'offsetMode', 'requiresProfile', 'phase', 'op', 'ref', 'slot', 'builtinId', 'mode']),
        policySpec: new Set(['stepKind', 'reasonCode', 'builtinId', 'op', 'ref', 'mode']),
        affixSpec: new Set(['stemTransforms', 'targetCategories']),
        charClassSpec: new Set(['unicodeProperties']),
        categoryBindings: new Set(['const', 'mode']),
      };
      if (sub.length === 1) {
        if (!directKeys.has(key)) { errors.push(`PROPOSAL_UNCLASSIFIED_NON_SURFACE_STRING:${path}`); return; }
        if (key === 'id') {
          if (!/^[a-z][a-zA-Z0-9._:-]{1,127}$/.test(value)) errors.push(`PROPOSAL_ENTRY_ID_INVALID:${path}`);
          return;
        }
        if (key === 'version') {
          if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(value)) errors.push(`PROPOSAL_SCHEMA_ENUM_INVALID:${path}`);
          return;
        }
        if (key === 'kind' || key === 'category' || key === 'polarity' || key === 'role') {
          const allowed = key === 'kind' ? ENTRY_KINDS.has(value)
            : key === 'polarity' ? ENTRY_POLARITY_VALUES.has(value)
              : key === 'role' ? ENTRY_ROLE_VALUES.has(value)
                : /^[a-z][a-zA-Z0-9._-]{0,63}$/.test(value);
          if (!allowed) errors.push(`PROPOSAL_SCHEMA_ENUM_INVALID:${path}`);
          return;
        }
        return;
      }
      const section = sub[0]!;
      if (section === 'provenance' && key === 'evidenceHashes') {
        if (!isHex64(value)) errors.push(`PROPOSAL_HASH_FIELD_INVALID:${path}`);
        return;
      }
      if (section === 'template' && sub[1] === 'pattern' && key === 'ref') {
        if (!STRUCTURED_REF_RE.test(value)) errors.push(`PROPOSAL_STRUCTURED_IDENTIFIER_INVALID:${path}`);
        return;
      }
      const allowedSectionKeys = sectionKeys[section];
      if (!allowedSectionKeys || !allowedSectionKeys.has(key)) {
        errors.push(`PROPOSAL_UNCLASSIFIED_NON_SURFACE_STRING:${path}`);
        return;
      }
      if (section === 'provenance' && key === 'sourceRef') {
        if (!PROPOSAL_SURFACE_CHARSET_RE.test(value)) errors.push(`PROPOSAL_STRUCTURED_IDENTIFIER_INVALID:${path}`);
        return;
      }
      if (key === 'op') {
        if (!AST_OP_VALUES.has(value)) errors.push(`PROPOSAL_SCHEMA_ENUM_INVALID:${path}`);
        return;
      }
      if (ENTRY_ENUM_STRINGS.has(value)) return;
      if (key === 'ref' || key === 'builtinId' || key === 'patternId') {
        if (!STRUCTURED_REF_RE.test(value)) errors.push(`PROPOSAL_STRUCTURED_IDENTIFIER_INVALID:${path}`);
        return;
      }
      if (!STRUCTURED_ID_RE.test(value)) errors.push(`PROPOSAL_STRUCTURED_IDENTIFIER_INVALID:${path}`);
      return;
    }
    errors.push(`PROPOSAL_UNCLASSIFIED_NON_SURFACE_STRING:${path}`);
    return;
  }
  errors.push(`PROPOSAL_UNCLASSIFIED_NON_SURFACE_STRING:${path}`);
}

function validateStringWhitelistRecursive(
  value: unknown,
  path: string,
  ctx: StringWhitelistContext,
  errors: string[],
  depth = 0,
): void {
  if (depth > PROPOSAL_MAX_PRIVACY_SCAN_DEPTH) return;
  if (typeof value === 'string') {
    if (path.startsWith('delta.newEntry.surfaces[') || path.startsWith('delta.surfaces[')) return;
    // find key from path last segment
    const lastDot = path.lastIndexOf('.');
    let key = lastDot >= 0 ? path.slice(lastDot + 1) : path;
    key = key.replace(/\[\d+\]$/, '');
    classifyNonSurfaceString(path, key, value, ctx, errors);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      validateStringWhitelistRecursive(value[i], `${path}[${i}]`, ctx, errors, depth + 1);
    }
    return;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    const childPath = path ? `${path}.${key}` : key;
    validateStringWhitelistRecursive((value as Record<string, unknown>)[key], childPath, ctx, errors, depth + 1);
  }
}

function collectKnownIds(options: ProposalGateOptions): {
  view: LexiconView;
  knownPackIds: Set<string>;
  knownEntryIds: Set<string>;
  knownCategories: Set<string>;
} {
  const engine = seedEngineForGate();
  let view = options.view ?? engine.view;
  if (!options.view && options.packs && options.packs.length > 0) {
    try { view = buildLexiconView(options.packs, { seedActiveRecords: SEED_REGISTRY.activeCanonical }); } catch { view = engine.view; }
  }
  const knownPackIds = new Set<string>();
  const knownEntryIds = new Set<string>();
  const knownCategories = new Set<string>();
  for (const p of view.packs) knownPackIds.add(p.packId);
  for (const p of SEED_PACKS) knownPackIds.add(p.packId);
  for (const id of view.entriesById.keys()) knownEntryIds.add(id);
  for (const p of SEED_PACKS) for (const e of p.entries) knownEntryIds.add(e.id);
  for (const c of Object.keys(view.catLists)) knownCategories.add(c);
  if (Array.isArray(options.packs)) {
    for (const p of options.packs) {
      if (!isObj(p)) continue;
      if (typeof p.packId === 'string') knownPackIds.add(p.packId);
      if (Array.isArray(p.entries)) {
        for (const e of p.entries) {
          if (!isObj(e)) continue;
          if (typeof e.id === 'string') knownEntryIds.add(e.id);
          if (typeof e.category === 'string') knownCategories.add(e.category);
        }
      }
    }
  }
  for (const p of options.knownPackIds ?? []) knownPackIds.add(p);
  for (const e of options.knownEntryIds ?? []) knownEntryIds.add(e);
  for (const c of options.knownCategories ?? []) knownCategories.add(c);
  return { view, knownPackIds, knownEntryIds, knownCategories };
}

export function validateProposalGate(proposal: unknown, options: ProposalGateOptions = {}): ProposalGateResult {
  const hardened = resolveHardenedProposalLimits({
    policy: options.policy,
    budgetPolicy: options.budgetPolicy,
  });
  const limits = hardened.limits;
  const stageOrder = ['schema', 'ttl', 'privacyKeys', 'surfaceHardGates', 'impactHintAndStringWhitelist', 'targetAndTierGates'] as const;
  const stageErrors: Record<string, string[]> = {
    schema: [],
    ttl: [],
    privacyKeys: [],
    surfaceHardGates: [],
    impactHintAndStringWhitelist: [],
    targetAndTierGates: [],
  };
  if (!hardened.ok) {
    stageErrors.schema!.push('BUDGET_POLICY_INVALID');
    for (const e of hardened.errors) stageErrors.schema!.push(`BUDGET_POLICY_INVALID:${e}`);
  }

  // (1) schema: Ajv + pure JS always executed (pure JS never depends on Ajv result).
  let schemaAjvErrors: string[] = [];
  const runAjv = options.ajv !== false && options.skipAjv !== true && options.useAjv !== false;
  if (runAjv) {
    try { schemaAjvErrors = validateWithAjv('proposal', proposal); } catch { schemaAjvErrors = ['AJV_PROPOSAL_VALIDATOR_ERROR']; }
  }
  const pureSchemaErrors = validateSchemaPure(proposal, limits);
  stageErrors.schema!.push(...schemaAjvErrors, ...pureSchemaErrors);
  const proposalObj = isObj(proposal) ? proposal : null;

  // (2) TTL.
  let ttlCreated: number | null = null;
  let ttlExpires: number | null = null;
  if (proposalObj && isObj(proposalObj.ttl)) {
    const ttl = proposalObj.ttl;
    if (isSafeInt(ttl.createdAtEpochMs)) ttlCreated = ttl.createdAtEpochMs;
    if (isSafeInt(ttl.expiresAtEpochMs)) ttlExpires = ttl.expiresAtEpochMs;
    if (ttlCreated !== null && ttlExpires !== null) {
      if (ttlExpires <= ttlCreated) stageErrors.ttl!.push('TTL_EXPIRES_NOT_AFTER_CREATED');
      if (ttlExpires - ttlCreated > limits.maxTtlMs) stageErrors.ttl!.push('TTL_EXCEEDS_MAX_TTL');
      let now: number | undefined;
      if (typeof options.nowEpochMs === 'number') now = options.nowEpochMs;
      else if (typeof options.now === 'function') now = options.now();
      if (now !== undefined) {
        if (!Number.isFinite(now)) stageErrors.ttl!.push('TTL_INVALID_CLOCK');
        else if (ttlExpires <= now) stageErrors.ttl!.push('TTL_EXPIRED');
        if (now > ttlCreated + limits.maxTtlMs) stageErrors.ttl!.push('TTL_MAX_LIFETIME_EXCEEDED_FROM_NOW');
      }
    }
  } else if (proposalObj) {
    stageErrors.ttl!.push('TTL_MISSING');
  }

  // (3) recursive privacy key scan.
  scanPrivacyKeys(proposal, '', 0, stageErrors.privacyKeys!);

  // (4) surface hard gates for delta.surfaces and delta.newEntry.surfaces.
  const { tokenizer, view } = tokenizerForOptions(options);
  const surfaceResults: Array<{ surface: string; pass: boolean; errors: readonly string[] }> = [];
  if (proposalObj && isObj(proposalObj.delta)) {
    const delta = proposalObj.delta;
    const surfaceLists: unknown[] = [];
    if (Array.isArray(delta.surfaces)) surfaceLists.push(...delta.surfaces);
    if (isObj(delta.newEntry) && Array.isArray(delta.newEntry.surfaces)) surfaceLists.push(...delta.newEntry.surfaces);
    for (let i = 0; i < surfaceLists.length; i += 1) {
      const res = checkSurfaceHardGates(surfaceLists[i], i, tokenizer, view, limits);
      surfaceResults.push(res);
      for (const err of res.errors) stageErrors.surfaceHardGates!.push(err);
    }
  }

  // (3b) impactHint closed domains + string char whitelist and path dispatch.
  const known = collectKnownIds(options);
  const targetObj = proposalObj && isObj(proposalObj.target) ? proposalObj.target : null;
  const whitelistCtx: StringWhitelistContext = {
    proposalId: proposalObj && typeof proposalObj.proposalId === 'string' ? proposalObj.proposalId : null,
    view: known.view,
    knownPackIds: known.knownPackIds,
    knownEntryIds: known.knownEntryIds,
    knownCategories: known.knownCategories,
    targetTier: proposalObj && typeof proposalObj.targetTier === 'string' ? proposalObj.targetTier : null,
    targetEntryId: targetObj && typeof targetObj.entryId === 'string' ? targetObj.entryId : null,
  };
  if (proposalObj && isObj(proposalObj.impactHint)) {
    const ih = proposalObj.impactHint;
    if (hasOwn(ih, 'affectedCategories')) {
      if (!Array.isArray(ih.affectedCategories) || ih.affectedCategories.length > 16) stageErrors.impactHintAndStringWhitelist!.push('IMPACT_HINT_AFFECTED_CATEGORIES_INVALID');
      else {
        if (new Set(ih.affectedCategories as unknown[]).size !== ih.affectedCategories.length) stageErrors.impactHintAndStringWhitelist!.push('IMPACT_HINT_AFFECTED_CATEGORIES_NOT_UNIQUE');
        for (const c of ih.affectedCategories as unknown[]) {
          if (typeof c !== 'string' || !CATEGORY_SET.has(c)) stageErrors.impactHintAndStringWhitelist!.push(`IMPACT_HINT_CATEGORY_NOT_CLOSED:${String(c)}`);
        }
      }
    }
    if (hasOwn(ih, 'affectedRuleCodes')) {
      if (!Array.isArray(ih.affectedRuleCodes) || ih.affectedRuleCodes.length > 16) stageErrors.impactHintAndStringWhitelist!.push('IMPACT_HINT_AFFECTED_RULE_CODES_INVALID');
      else {
        if (new Set(ih.affectedRuleCodes as unknown[]).size !== ih.affectedRuleCodes.length) stageErrors.impactHintAndStringWhitelist!.push('IMPACT_HINT_AFFECTED_RULE_CODES_NOT_UNIQUE');
        for (const c of ih.affectedRuleCodes as unknown[]) {
          if (typeof c !== 'string' || !RULE_CODE_SET.has(c)) stageErrors.impactHintAndStringWhitelist!.push(`IMPACT_HINT_RULE_CODE_NOT_CLOSED:${String(c)}`);
        }
      }
    }
  }
  if (proposalObj) validateStringWhitelistRecursive(proposalObj, '', whitelistCtx, stageErrors.impactHintAndStringWhitelist!);

  // Extra pure-JS closed checks (also guarantee gate:true => Ajv:true for enums/patterns).
  if (proposalObj && targetObj) {
    const t = targetObj;
    if (typeof t.category === 'string') {
      if (!CATEGORY_SET.has(t.category) && !known.knownCategories.has(t.category) && !PROPOSAL_GRAY_CATEGORY_RE.test(t.category)) {
        stageErrors.targetAndTierGates!.push(`PROPOSAL_TARGET_CATEGORY_NOT_CLOSED:${t.category}`);
      }
    }
    if (typeof t.packId === 'string') {
      if (!known.knownPackIds.has(t.packId) && !PROPOSAL_DOTTED_PACK_ID_RE.test(t.packId)) {
        stageErrors.targetAndTierGates!.push(`PROPOSAL_TARGET_PACK_ID_NOT_NAMESPACED_OR_KNOWN:${t.packId}`);
      }
    }
    if (typeof t.entryId === 'string') {
      if (!PROPOSAL_ENTRY_ID_DOTTED_RE.test(t.entryId)) {
        stageErrors.targetAndTierGates!.push('PROPOSAL_TARGET_ENTRY_ID_NOT_DOTTED_NAMESPACE');
      } else if (!known.knownEntryIds.has(t.entryId)) {
        const auto = PROPOSAL_ENTRY_AUTO_RE.exec(t.entryId);
        if (!auto) stageErrors.targetAndTierGates!.push('PROPOSAL_TARGET_ENTRY_ID_NOT_RESOLVABLE');
        else if (!whitelistCtx.proposalId || !whitelistCtx.proposalId.startsWith(auto[1]!)) {
          stageErrors.targetAndTierGates!.push('PROPOSAL_TARGET_ENTRY_ID_AUTO_SUFFIX_MISMATCH');
        }
      }
    }
    if (proposalObj.op === 'adjust-entry') {
      stageErrors.targetAndTierGates!.push('ADJUST_ENTRY_ALWAYS_REJECTED');
    }
  }

  // (5) target tier specific gates.
  let structuralProof: StructuralProofResult | null = null;
  if (proposalObj && proposalObj.targetTier === 'canonical') {
    if (proposalObj.op === 'adjust-entry' && !stageErrors.targetAndTierGates!.includes('ADJUST_ENTRY_ALWAYS_REJECTED')) {
      stageErrors.targetAndTierGates!.push('ADJUST_ENTRY_ALWAYS_REJECTED');
    }
    if (Array.isArray(options.basePacks) && Array.isArray(options.candidatePacks)) {
      const proofOptions: StructuralProofOptions = {
        ...(options.structuralProofOptions ?? {}),
        ...(options.autoPromotePolicy !== undefined ? { autoPromotePolicy: options.autoPromotePolicy } : {}),
        ...(options.witnesses !== undefined ? { witnesses: options.witnesses } : {}),
        ...(proposalObj.op === 'adjust-entry' ? { proposalOp: 'adjust-entry' } : {}),
        ...(proposalObj.op !== undefined && typeof proposalObj.op === 'string' ? { proposalOp: proposalObj.op } : {}),
      };
      structuralProof = computeStructuralProof(options.basePacks, options.candidatePacks, proofOptions);
      if (!structuralProof.candidateAdmissionPass) stageErrors.targetAndTierGates!.push('CANDIDATE_PACK_SET_ADMISSION_INVALID');
      if (!structuralProof.packEnvelopeMetadataFrozen) stageErrors.targetAndTierGates!.push('PACK_ENVELOPE_METADATA_CHANGED');
      if (!structuralProof.p2dbInputsFrozen) stageErrors.targetAndTierGates!.push('O2_P2DB_INPUT_SET_CHANGED');
      if (!structuralProof.classEligible) stageErrors.targetAndTierGates!.push(`CANONICAL_STRUCTURAL_PROOF_REJECTED:${structuralProof.effectiveReason}`);
      if (!structuralProof.protectedGolden.pass) stageErrors.targetAndTierGates!.push('PROTECTED_GOLDEN_REGRESSION');
    } else {
      // P1-5 fail-closed: canonical proposals require fresh base/candidate packs structural proof (O-2/PG enforced).
      stageErrors.targetAndTierGates!.push('CANONICAL_STRUCTURAL_PROOF_REQUIRED');
      if (proposalObj.op === 'adjust-entry') stageErrors.targetAndTierGates!.push('ADJUST_ENTRY_ALWAYS_REJECTED');
    }
  } else if (proposalObj && proposalObj.targetTier === 'gray') {
    if (Array.isArray(options.grayObservationLanguages)) {
      const lang = typeof targetObj?.lang === 'string' ? targetObj.lang : '';
      if (!options.grayObservationLanguages.includes(lang)) {
        stageErrors.targetAndTierGates!.push(`GRAY_LANGUAGE_NOT_ALLOWED:${lang}`);
      }
    }
    const newEntry = proposalObj.delta && isObj(proposalObj.delta) && isObj(proposalObj.delta.newEntry)
      ? proposalObj.delta.newEntry : null;
    if (newEntry) {
      if (newEntry.kind !== 'observation-cue') stageErrors.targetAndTierGates!.push('GRAY_PROPOSAL_MUST_TARGET_OBSERVATION_CUE');
      if (newEntry.role !== 'NONE') stageErrors.targetAndTierGates!.push('GRAY_OBSERVATION_ROLE_MUST_BE_NONE');
      if (isObj(newEntry.match) && newEntry.match.joinerPolicy !== 'none') stageErrors.targetAndTierGates!.push('GRAY_OBSERVATION_JOINER_POLICY_MUST_BE_NONE');
      if (isObj(newEntry.tokenization) && newEntry.tokenization.participatesInCjkPrefix !== false) {
        stageErrors.targetAndTierGates!.push('GRAY_OBSERVATION_CJK_PREFIX_MUST_BE_FALSE');
      }
      if (typeof newEntry.category === 'string' && !PROPOSAL_GRAY_CATEGORY_RE.test(newEntry.category)) {
        stageErrors.targetAndTierGates!.push('GRAY_OBSERVATION_CATEGORY_NAMESPACE_INVALID');
      }
    }
    if (Array.isArray(options.candidatePacks)) {
      const validation = validatePackSet(options.candidatePacks, {
        ajv: false,
        budgetPolicy: DEFAULT_BUDGET_POLICY,
        grayObservationLanguages: options.grayObservationLanguages,
      });
      if (!validation.ok) {
        stageErrors.targetAndTierGates!.push('GRAY_PACK_SET_OR_BUDGET_INVALID');
      }
    }
  }

  const stages: Record<string, ProposalGateStageResult> = {};
  const failures: string[] = [];
  let firstFailure: string | null = null;
  let failedAtStage: string | null = null;
  for (const name of stageOrder) {
    const uniqueErrors = [...new Set(stageErrors[name] ?? [])];
    stages[name] = { name, pass: uniqueErrors.length === 0, errors: uniqueErrors };
    if (uniqueErrors.length > 0) {
      if (failedAtStage === null) failedAtStage = name;
      for (const e of uniqueErrors) {
        failures.push(e);
        if (firstFailure === null) firstFailure = e;
      }
    }
  }
  const ok = failures.length === 0;
  return {
    ok,
    valid: ok,
    pass: ok,
    accepted: ok,
    gate: ok,
    failures,
    errors: failures,
    reason: firstFailure,
    firstFailure,
    failedAtStage,
    stageOrder: [...stageOrder],
    stages,
    surfaceResults,
    structuralProof,
    schemaAjvErrors,
    ttl: { createdAtEpochMs: ttlCreated, expiresAtEpochMs: ttlExpires, maxTtlMs: limits.maxTtlMs },
  };
}

// Strict whitelist reconstruction for persistence: only schema-allowed hashes/refs/counts/closed enums.
// Never copies arbitrary free-string values; modelDigest is stored as a safe hash; delta/newEntry raw surfaces are hashed only.
export function sanitizeProposalForPersistence(proposal: unknown): Record<string, unknown> | null {
  if (!isObj(proposal)) return null;
  const out: Record<string, unknown> = {};
  if (proposal.schemaVersion === PROPOSAL_SCHEMA_VERSION) out.schemaVersion = PROPOSAL_SCHEMA_VERSION;
  if (typeof proposal.proposalId === 'string' && PROPOSAL_64HEX_RE.test(proposal.proposalId)) out.proposalId = proposal.proposalId;
  if (typeof proposal.targetTier === 'string' && TIER_SET.has(proposal.targetTier)) out.targetTier = proposal.targetTier;
  if (typeof proposal.op === 'string' && OP_SET.has(proposal.op)) out.op = proposal.op;
  if (typeof proposal.rationaleCode === 'string' && RATIONALE_SET.has(proposal.rationaleCode)) out.rationaleCode = proposal.rationaleCode;
  if (isSafeInt(proposal.confidenceMilli) && proposal.confidenceMilli >= 0 && proposal.confidenceMilli <= 1000) out.confidenceMilli = proposal.confidenceMilli;
  if (isObj(proposal.target)) {
    const target: Record<string, unknown> = {};
    const t = proposal.target;
    if (typeof t.lang === 'string' && PROPOSAL_LANG_RE.test(t.lang)) target.lang = t.lang;
    if (typeof t.packId === 'string' && PROPOSAL_PACK_ID_RE.test(t.packId)) target.packId = t.packId;
    if (typeof t.category === 'string' && (/^[a-z][a-zA-Z0-9._-]{0,63}$/.test(t.category))) target.category = t.category;
    if (t.entryId === null) target.entryId = null;
    else if (typeof t.entryId === 'string' && t.entryId.length <= 128 && PROPOSAL_ENTRY_ID_DOTTED_RE.test(t.entryId)) target.entryId = t.entryId;
    if (Object.keys(target).length > 0) out.target = target;
  }
  if (isObj(proposal.impactHint)) {
    const ih: Record<string, unknown> = {};
    if (typeof proposal.impactHint.directionClaim === 'string' && DIRECTION_SET.has(proposal.impactHint.directionClaim)) ih.directionClaim = proposal.impactHint.directionClaim;
    if (Array.isArray(proposal.impactHint.affectedCategories)) {
      const list = proposal.impactHint.affectedCategories.filter((c): c is string => typeof c === 'string' && CATEGORY_SET.has(c)).slice(0, 16);
      if (list.length > 0) ih.affectedCategories = [...new Set(list)];
    }
    if (Array.isArray(proposal.impactHint.affectedRuleCodes)) {
      const list = proposal.impactHint.affectedRuleCodes.filter((c): c is string => typeof c === 'string' && RULE_CODE_SET.has(c)).slice(0, 16);
      if (list.length > 0) ih.affectedRuleCodes = [...new Set(list)];
    }
    if (Object.keys(ih).length > 0) out.impactHint = ih;
  }
  if (isObj(proposal.evidence)) {
    const ev: Record<string, unknown> = {};
    for (const k of ['sampleCount', 'positiveCount', 'negativeCount', 'counterexampleCount'] as const) {
      const v = proposal.evidence[k];
      if (isSafeInt(v) && v >= 0 && v <= 10000) ev[k] = v;
    }
    if (Array.isArray(proposal.evidence.sourceChunkRefs)) {
      const refs: Array<Record<string, unknown>> = [];
      for (const rawRef of proposal.evidence.sourceChunkRefs.slice(0, 32)) {
        if (!isObj(rawRef)) continue;
        const ref: Record<string, unknown> = {};
        if (typeof rawRef.sourceChunkId === 'string' && PROPOSAL_SOURCE_CHUNK_ID_RE.test(rawRef.sourceChunkId)) ref.sourceChunkId = rawRef.sourceChunkId;
        if (typeof rawRef.contentHash === 'string' && PROPOSAL_64HEX_RE.test(rawRef.contentHash)) ref.contentHash = rawRef.contentHash;
        if (isSafeInt(rawRef.spanStart) && rawRef.spanStart >= 0 && rawRef.spanStart <= 100000000) ref.spanStart = rawRef.spanStart;
        if (isSafeInt(rawRef.spanEnd) && rawRef.spanEnd >= 1 && rawRef.spanEnd <= 100000000) ref.spanEnd = rawRef.spanEnd;
        if (typeof rawRef.quoteHash === 'string' && PROPOSAL_64HEX_RE.test(rawRef.quoteHash)) ref.quoteHash = rawRef.quoteHash;
        if (Object.keys(ref).length > 0) refs.push(ref);
      }
      if (refs.length > 0) ev.sourceChunkRefs = refs;
    }
    if (Array.isArray(proposal.evidence.featureHashes)) {
      const hashes = proposal.evidence.featureHashes.filter((h): h is string => typeof h === 'string' && PROPOSAL_64HEX_RE.test(h)).slice(0, 64);
      if (hashes.length > 0) ev.featureHashes = hashes;
    }
    if (Object.keys(ev).length > 0) out.evidence = ev;
  }
  if (isObj(proposal.ttl)) {
    const ttl: Record<string, unknown> = {};
    if (isSafeInt(proposal.ttl.createdAtEpochMs) && proposal.ttl.createdAtEpochMs >= 0) ttl.createdAtEpochMs = proposal.ttl.createdAtEpochMs;
    if (isSafeInt(proposal.ttl.expiresAtEpochMs) && proposal.ttl.expiresAtEpochMs >= 1) ttl.expiresAtEpochMs = proposal.ttl.expiresAtEpochMs;
    if (Object.keys(ttl).length > 0) out.ttl = ttl;
  }
  if (isObj(proposal.provenance)) {
    const prov: Record<string, unknown> = {};
    if (typeof proposal.provenance.producer === 'string' && PRODUCER_SET.has(proposal.provenance.producer)) prov.producer = proposal.provenance.producer;
    if (typeof proposal.provenance.modelDigest === 'string' && proposal.provenance.modelDigest.length > 0) {
      prov.modelDigest = sha256Hex(proposal.provenance.modelDigest);
    }
    if (typeof proposal.provenance.promptTemplateHash === 'string' && PROPOSAL_64HEX_RE.test(proposal.provenance.promptTemplateHash)) {
      prov.promptTemplateHash = proposal.provenance.promptTemplateHash;
    }
    if (Object.keys(prov).length > 0) out.provenance = prov;
  }
  if (isObj(proposal.delta)) {
    const delta: Record<string, unknown> = {};
    if (Array.isArray(proposal.delta.surfaces)) {
      delta.surfaceHashes = proposal.delta.surfaces.map((s) => sha256Hex(String(s)));
      delta.surfaceCount = proposal.delta.surfaces.length;
    }
    if (isSafeInt(proposal.delta.priority) && proposal.delta.priority >= 0 && proposal.delta.priority <= 10000) delta.priority = proposal.delta.priority;
    if (isObj(proposal.delta.newEntry)) {
      const rawEntry = proposal.delta.newEntry;
      if (Array.isArray(rawEntry.surfaces)) {
        delta.newEntrySurfaceHashes = rawEntry.surfaces.map((s) => sha256Hex(String(s)));
        delta.newEntrySurfaceCount = rawEntry.surfaces.length;
      }
      try { delta.newEntryHash = sha256Hex(JSON.stringify(rawEntry)); } catch { delta.newEntryHash = sha256Hex('[unserializable]'); }
    }
    if (Object.keys(delta).length > 0) out.delta = delta;
  }
  return out;
}
