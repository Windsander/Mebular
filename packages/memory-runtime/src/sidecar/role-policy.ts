// B1 role → domain/confirmation authority and deterministic metadata derivation.
//
// sidecar is the sole authority for role/domain/confirmation/evidence/time.
// Model candidates never control these fields; heuristic/legacy paths keep
// legacy behavior when the internal gate is inactive.

import {
  B1_MAX_EVIDENCE_JSON_BYTES,
  B1_MAX_EVIDENCE_PER_CANDIDATE,
  B1_OPEN_VALID_TO,
  B1_EVIDENCE_QUOTE_KINDS,
  B1_ROLES,
  B1_SOURCE_CHUNK_ID_RE,
  candidateValueMatchesQuote,
  evidenceBlockBytes,
  isDirectUserStatementContext,
  quoteLimitsOk,
  resolveCandidateEvidence,
  resolveQuoteContext,
  sanitizeB1EvidenceInput,
  validateSkillEvidence,
  type B1EvidenceChunk,
  type B1EvidenceMeta,
  type B1ResolvedEvidence,
} from './evidence.js';
import {
  B1_EVIDENCE_STATUSES,
  B1_TRUST_POLICY_VERSION,
  computeB1StaticTrustScore,
  type B1EvidenceStatus,
} from './trust-score.js';
import { validateModelTupleCandidate } from './model-tuple.js';

export const B1_MODEL_EXTRACTOR_SET = new Set(['host', 'local', 'api']);

export type B1CandidateKind = 'fact' | 'preference' | 'episode' | 'observation' | 'skill' | 'entity';
export type B1Confirmation = 'explicit' | 'policy' | 'none';

export const B1_CANONICAL_UNTEXT = Object.freeze({
  fact: { subject: 'user' as const },
  preference: { entity: 'user' as const },
});

export function isB1ModelExtractor(extractor: unknown): extractor is 'host' | 'local' | 'api' {
  return typeof extractor === 'string' && B1_MODEL_EXTRACTOR_SET.has(extractor);
}

export interface ModelFieldSanitizeResult {
  value: Record<string, unknown>;
  warnings: string[];
  ignoredFields: string[];
}

const MODEL_TOP_IGNORED = [
  'namespace', 'domain', 'tags', 'relatedTo', 'confirmation',
  'validFrom', 'validTo', 'at', 'source', 'supersedes', 'correction',
  'role', 'provenance', 'confidence', 'model', 'extractor', 'trustScore',
];
const MODEL_CONTENT_IGNORED = [
  'validFrom', 'validTo', 'at', 'source', 'namespace', 'domain', 'tags',
  'relatedTo', 'confirmation', 'confidence', 'supersedes', 'correction',
  'role', 'provenance', 'trustScore', 'evidenceStatus', 'extractor', 'model',
];
const MODEL_EVIDENCE_IGNORED = [
  'spanStart', 'spanEnd', 'quoteHash', 'offset', 'at', 'role',
  'verification', 'detailRef', 'contentHash', 'chunkIndex',
];

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Strip all untrusted model candidate fields. Never mutates input; warnings are
 * stable deduplicated strings. Only model extractors use this path.
 */
export function sanitizeModelCandidateFields(
  input: unknown,
  extractor: string,
): ModelFieldSanitizeResult {
  if (!isB1ModelExtractor(extractor) || !isObject(input)) {
    return {
      value: isObject(input) ? { ...input } : {},
      warnings: [],
      ignoredFields: [],
    };
  }
  const warnings: string[] = [];
  const ignored: string[] = [];
  const ignoredSet = new Set<string>();
  const note = (field: string, warning = 'untrusted_model_field_ignored'): void => {
    if (!ignoredSet.has(field)) {
      ignoredSet.add(field);
      ignored.push(field);
    }
    if (!warnings.includes(warning)) warnings.push(warning);
  };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (MODEL_TOP_IGNORED.includes(key)) {
      note(key, ['validFrom', 'validTo', 'at'].includes(key) ? 'untrusted_time_field_ignored' : 'untrusted_model_field_ignored');
      continue;
    }
    out[key] = value;
  }
  const rawContent = isObject(input.content) ? input.content : (isObject(input.data) ? input.data : null);
  if (rawContent) {
    const cleanContent: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rawContent)) {
      if (MODEL_CONTENT_IGNORED.includes(key)) {
        note(`content.${key}`, ['validFrom', 'validTo', 'at'].includes(key) ? 'untrusted_time_field_ignored' : 'untrusted_model_field_ignored');
        continue;
      }
      cleanContent[key] = value;
    }
    if (isObject(input.data) && !isObject(input.content)) out.data = cleanContent;
    else out.content = cleanContent;
  }
  if (input.evidence !== undefined) {
    const cleanEvidence: unknown[] = [];
    if (Array.isArray(input.evidence)) {
      for (const entry of input.evidence) {
        if (!isObject(entry)) {
          cleanEvidence.push(entry);
          continue;
        }
        const clean: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(entry)) {
          if (MODEL_EVIDENCE_IGNORED.includes(key)) {
            note(`evidence.${key}`, ['spanStart', 'spanEnd', 'quoteHash', 'offset', 'at', 'role'].includes(key)
              ? 'untrusted_evidence_field_ignored' : 'untrusted_model_field_ignored');
            continue;
          }
          clean[key] = value;
        }
        cleanEvidence.push(clean);
      }
    } else {
      cleanEvidence.push(input.evidence);
    }
    out.evidence = cleanEvidence;
  }
  return { value: out, warnings, ignoredFields: ignored };
}

export function synthesizeHeuristicEvidence(
  chunk: B1EvidenceChunk,
  quote: string,
): Array<Record<string, unknown>> {
  return [{
    sourceChunkId: chunk.sourceChunkId,
    messageId: chunk.messageId,
    role: chunk.role,
    quote,
    quoteKind: 'quote',
  }];
}

export interface B1RoleEvaluationInput {
  kind: B1CandidateKind;
  content: Record<string, unknown>;
  rawEvidence: unknown;
  chunks: readonly B1EvidenceChunk[];
  agentId: string;
  threadId: string;
  extractor: string;
  /** Model extractor is host/local/api; heuristic/legacy never run tuple allowlist. */
  modelExtractor: 'host' | 'local' | 'api' | null;
  receivedAt: number;
  runtimeUnicodeSupported?: boolean;
  /** True when this is legacy_unverified (no verified evidence); tightening blocks privileged write. */
  legacyUnverified?: boolean;
  degraded?: boolean;
  fallbackReason?: string | null;
}

export type B1RoleEvaluation =
  | {
    ok: true;
    kind: B1CandidateKind;
    domain: string;
    confirmation: B1Confirmation;
    role: 'user' | 'agent' | 'other';
    evidence: B1EvidenceMeta[];
    evidenceStatus: B1EvidenceStatus;
    validFrom: number;
    validTo: number;
    trustScore: string;
    trustPolicyVersion: typeof B1_TRUST_POLICY_VERSION;
    verifiedUserQuoteCount: number;
    verifiedAssistantToolQuoteCount: number;
    warnings: string[];
    sourceRole: string;
  }
  | { ok: false; reason: string; warnings: string[] };

export function deriveB1ValidFrom(
  evidence: readonly B1EvidenceMeta[],
  receivedAt: number,
): { validFrom: number; evidenceAt: number[]; warnings: string[] } {
  const warnings: string[] = [];
  const userAts: number[] = [];
  const outAt: number[] = [];
  for (const entry of evidence) {
    const hasValidAt = typeof entry.at === 'number'
      && Number.isFinite(entry.at)
      && entry.at > 0
      && entry.at <= receivedAt;
    if (hasValidAt) {
      // Evidence.at always keeps the chunk's valid host time (any verified
      // role); validFrom below is derived only from user verified quotes.
      outAt.push(entry.at);
      if (entry.role === 'user' && entry.quoteKind === 'quote' && entry.verification === 'verified') {
        userAts.push(entry.at);
      }
    } else {
      if (typeof entry.at === 'number' && entry.at > receivedAt) {
        warnings.push('evidence_at_invalid_ignored');
      } else if (entry.role === 'user' && entry.quoteKind === 'quote') {
        warnings.push('evidence_at_invalid_ignored');
      }
      outAt.push(receivedAt);
    }
  }
  const validFrom = userAts.length > 0 ? Math.min(...userAts) : receivedAt;
  return { validFrom, evidenceAt: outAt, warnings: [...new Set(warnings)] };
}

function verificationCounts(evidence: readonly B1ResolvedEvidence[]): {
  verifiedUserQuoteCount: number;
  verifiedAssistantToolQuoteCount: number;
} {
  let verifiedUserQuoteCount = 0;
  let verifiedAssistantToolQuoteCount = 0;
  for (const entry of evidence) {
    if (entry.verification !== 'verified') continue;
    if (entry.quotedRole === 'user') verifiedUserQuoteCount += 1;
    else if (entry.quotedRole === 'assistant' || entry.quotedRole === 'tool') verifiedAssistantToolQuoteCount += 1;
  }
  return { verifiedUserQuoteCount, verifiedAssistantToolQuoteCount };
}

function deriveEvidenceStatus(
  kind: B1CandidateKind,
  evidence: readonly B1ResolvedEvidence[],
  allMetaVerified: boolean,
): B1EvidenceStatus {
  if (evidence.length === 0) {
    return kind === 'episode' || kind === 'observation' || kind === 'entity'
      ? 'summary_only' : 'legacy_unverified';
  }
  const quoteEvidence = evidence.filter((entry) => entry.quoteKind === 'quote');
  if (quoteEvidence.length === 0) return 'summary_only';
  if (quoteEvidence.some((entry) => entry.verification !== 'verified') || !allMetaVerified) return 'partial';
  if (evidence.some((entry) => entry.quoteKind !== 'quote' || entry.verification !== 'verified')) return 'partial';
  return 'verified';
}

function derivedDomainFor(
  kind: B1CandidateKind,
  agentId: string,
  threadId: string,
): string {
  switch (kind) {
    case 'fact':
    case 'preference':
      return 'user';
    case 'episode':
      return threadId ? `task:${threadId}` : 'default';
    case 'observation':
    case 'skill':
      return `agent:${agentId}`;
    default:
      return 'default';
  }
}

/**
 * Evaluate one B1 candidate: evidence, role table §6.1, model tuple allowlist,
 * validFrom formula and static trustScore. Rejection returns stable warning reason.
 */
export function evaluateB1Candidate(input: B1RoleEvaluationInput): B1RoleEvaluation {
  const warnings: string[] = [];
  const evidenceInput = isObject(input.rawEvidence) || Array.isArray(input.rawEvidence)
    ? input.rawEvidence
    : [];
  if (Array.isArray(evidenceInput) && evidenceInput.length > 0) {
    // Shape validation happens inside resolveCandidateEvidence; keep limits here too.
    if (evidenceInput.length > B1_MAX_EVIDENCE_PER_CANDIDATE) {
      return { ok: false, reason: 'evidence_too_many', warnings: ['evidence_too_many'] };
    }
    if (evidenceBlockBytes(evidenceInput) > B1_MAX_EVIDENCE_JSON_BYTES) {
      return { ok: false, reason: 'evidence_payload_too_large', warnings: ['evidence_payload_too_large'] };
    }
    for (const entry of evidenceInput) {
      if (!isObject(entry)) continue;
      if (typeof entry.quote === 'string' && !quoteLimitsOk(entry.quote)) {
        return { ok: false, reason: 'evidence_quote_too_large', warnings: ['evidence_quote_too_large'] };
      }
    }
  }
  const isPrivilegedKind = input.kind === 'fact' || input.kind === 'preference';
  const isSkill = input.kind === 'skill';
  const requireEvidence = true;
  // All B1 kinds require evidence; only privileged legacy_unverified keeps its
  // dedicated tightening error (never writes user explicit).
  if (requireEvidence && (!Array.isArray(evidenceInput) || evidenceInput.length === 0)) {
    if (!isPrivilegedKind || input.legacyUnverified !== true) {
      return { ok: false, reason: 'evidence_missing', warnings: ['evidence_missing'] };
    }
  }
  const provisionalDomain = derivedDomainFor(input.kind, input.agentId, input.threadId);
  const resolved = resolveCandidateEvidence(evidenceInput, input.chunks, {
    agentId: input.agentId,
    threadId: input.threadId,
    detailDomain: provisionalDomain,
    ...(input.runtimeUnicodeSupported !== undefined
      ? { runtimeUnicodeSupported: input.runtimeUnicodeSupported } : {}),
    requireEvidence: requireEvidence && !(isPrivilegedKind && input.legacyUnverified === true),
  });
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason, warnings: [resolved.reason] };
  }
  let evidence = resolved.evidence;
  let counts = verificationCounts(evidence);
  if (input.legacyUnverified === true && isPrivilegedKind) {
    return { ok: false, reason: 'legacy_privileged_write_forbidden', warnings: ['legacy_privileged_write_forbidden'] };
  }
  // Role table §6.1
  if (isPrivilegedKind) {
    if (counts.verifiedUserQuoteCount < 1) {
      // assistant/tool-only fact/preference never writes user explicit.
      return { ok: false, reason: 'evidence_role_not_allowed', warnings: ['evidence_role_not_allowed'] };
    }
    if (evidence.some((entry) => entry.quotedRole === 'tool' || entry.quotedRole === 'system')) {
      return { ok: false, reason: 'evidence_role_not_allowed', warnings: ['evidence_role_not_allowed'] };
    }
    const userEvidence = evidence.filter((entry) => entry.quotedRole === 'user');
    const assertedValue = input.kind === 'fact' ? input.content.object : input.content.value;
    const assertedValueText = typeof assertedValue === 'string' ? assertedValue : undefined;
    const isDirect = (entry: (typeof evidence)[number]): boolean => {
      const valueMatches = candidateValueMatchesQuote(input.kind, input.content, entry.quote);
      return isDirectUserStatementContext(
        resolveQuoteContext({
          quote: entry.quote,
          quoteKind: entry.quoteKind,
          chunk: entry.chunk,
          meta: entry.meta,
        }),
        valueMatches ? assertedValueText : undefined,
        { requireDirectSupport: true },
      );
    };
    // Conservative: any pasted/quoted/third-party user evidence in a privileged
    // candidate rejects the whole candidate (order-independent), preventing an
    // external secondary quote from contributing tuple/counts/trust/storage.
    if (userEvidence.some((entry) => !isDirect(entry))) {
      return { ok: false, reason: 'pasted_external_content_untrusted', warnings: ['pasted_external_content_untrusted'] };
    }
    const verifiedUserEvidence = userEvidence.filter((entry) => entry.verification === 'verified');
    // Supporting set = direct user evidence whose quote matches the candidate
    // value. Tuple validation, verified counts/trust and stored evidence all
    // share exactly this set.
    const supportingUserEvidence = verifiedUserEvidence.filter((entry) =>
      candidateValueMatchesQuote(input.kind, input.content, entry.quote));
    if (supportingUserEvidence.length === 0) {
      return { ok: false, reason: 'evidence_value_mismatch', warnings: ['evidence_value_mismatch'] };
    }
    evidence = supportingUserEvidence;
    counts = verificationCounts(evidence);
  }
  if (evidence.some((entry) => entry.quotedRole === 'tool' || entry.quotedRole === 'system')) {
    return { ok: false, reason: 'evidence_role_not_allowed', warnings: ['evidence_role_not_allowed'] };
  }
  if (isSkill) {
    const candidateName = typeof input.content?.name === 'string' && input.content.name.trim().length > 0
      ? input.content.name
      : null;
    if (candidateName === null) {
      return { ok: false, reason: 'skill_requires_user_directive', warnings: ['skill_requires_user_directive'] };
    }
    const skillCheck = validateSkillEvidence(evidence, candidateName);
    if (!skillCheck.ok) {
      return { ok: false, reason: skillCheck.reason, warnings: [skillCheck.reason] };
    }
  }
  // Model tuple allowlist applies ONLY to model candidates fact/preference.
  if (input.modelExtractor && isPrivilegedKind) {
    // Validate every supporting (direct + value-matching) user quote; any
    // multi-slot/ambiguous/non-matching quote rejects the candidate.
    for (const entry of evidence) {
      const tuple = validateModelTupleCandidate({
        extractor: input.modelExtractor,
        kind: input.kind,
        content: input.content,
        quote: entry.quote,
      });
      if (tuple.applicable && !tuple.ok) {
        return { ok: false, reason: tuple.reason, warnings: [tuple.reason] };
      }
    }
  }
  const domain = provisionalDomain;
  let confirmation: B1Confirmation = 'none';
  let sourceRole = evidence[0]?.quotedRole ?? 'user';
  if (input.kind === 'fact' || input.kind === 'preference') {
    confirmation = 'explicit';
    sourceRole = 'user';
  } else if (input.kind === 'skill') {
    confirmation = 'policy';
    sourceRole = 'user';
  } else if (input.kind === 'observation') {
    const hasAssistantEvidence = evidence.some((entry) => entry.quotedRole === 'assistant' || entry.quotedRole === 'tool');
    sourceRole = hasAssistantEvidence
      ? 'assistant'
      : (evidence.some((entry) => entry.quotedRole === 'user') ? 'user' : 'assistant');
  } else if (input.kind === 'episode') {
    sourceRole = evidence.some((entry) => entry.quotedRole === 'assistant') ? 'assistant' : 'user';
  } else if (input.kind === 'entity') {
    sourceRole = evidence.some((entry) => entry.quotedRole === 'user') ? 'user' : 'assistant';
  }
  const evidenceStatus = deriveEvidenceStatus(
    input.kind,
    evidence,
    evidence.every((entry) => entry.verification === 'verified' || entry.verification === 'summary_only'),
  );
  // Derive validFrom / evidence.at deterministically.
  const metaDraft: B1EvidenceMeta[] = evidence.map((entry) => ({
    ...entry.meta,
    // raw meta role is chunk role; quotedRole equals chunk role by construction.
    detailRef: { ...entry.meta.detailRef, detailDomain: domain },
    at: entry.atValid ? (entry.meta.at ?? 0) : 0,
  }));
  const time = deriveB1ValidFrom(metaDraft, input.receivedAt);
  warnings.push(...time.warnings);
  const evidenceMeta: B1EvidenceMeta[] = metaDraft.map((meta, index) => ({
    ...meta,
    at: time.evidenceAt[index] ?? input.receivedAt,
  }));
  const degraded = input.degraded === true || Boolean(input.fallbackReason);
  const trustScore = computeB1StaticTrustScore({
    kind: input.kind,
    sourceRole,
    verifiedUserQuoteCount: counts.verifiedUserQuoteCount,
    verifiedAssistantToolQuoteCount: counts.verifiedAssistantToolQuoteCount,
    confirmation,
    evidenceStatus,
    degraded,
    fallbackReason: input.fallbackReason ?? null,
    legacy: evidenceStatus === 'legacy_unverified',
  });
  return {
    ok: true,
    kind: input.kind,
    domain,
    confirmation,
    role: domain === 'user' ? 'user' : domain.startsWith('agent:') ? 'agent' : 'other',
    evidence: evidenceMeta,
    evidenceStatus,
    validFrom: time.validFrom,
    validTo: B1_OPEN_VALID_TO,
    trustScore,
    trustPolicyVersion: B1_TRUST_POLICY_VERSION,
    verifiedUserQuoteCount: counts.verifiedUserQuoteCount,
    verifiedAssistantToolQuoteCount: counts.verifiedAssistantToolQuoteCount,
    warnings: [...new Set(warnings)],
    sourceRole,
  };
}

/** Normalize raw evidence for storage / checks and enforce no plaintext quote fields. */
export function assertEvidenceMetaMetadataOnly(evidence: readonly Record<string, unknown>[]): boolean {
  for (const entry of evidence) {
    for (const key of Object.keys(entry)) {
      if (key === 'quote' || key === 'text' || key === 'content' || key === 'rawText' || key === 'snippet') return false;
    }
  }
  return true;
}

export function isAllowedEvidenceStatus(value: unknown): value is B1EvidenceStatus {
  return typeof value === 'string' && (B1_EVIDENCE_STATUSES as readonly string[]).includes(value);
}

export function evidenceStatusFromCounts(input: {
  kind: string;
  verifiedUserQuoteCount: number;
  verifiedAssistantToolQuoteCount: number;
  summaryOnly: boolean;
  degraded?: boolean;
  fallbackReason?: string | null;
}): B1EvidenceStatus {
  if (input.summaryOnly) return 'summary_only';
  if (input.verifiedUserQuoteCount > 0 || input.verifiedAssistantToolQuoteCount > 0) return 'verified';
  return input.kind === 'episode' || input.kind === 'observation' ? 'summary_only' : 'legacy_unverified';
}

export function roleFromEvidenceMeta(role: unknown): 'user' | 'assistant' | 'tool' | 'system' | null {
  return typeof role === 'string' && (B1_ROLES as readonly string[]).includes(role)
    ? role as 'user' | 'assistant' | 'tool' | 'system'
    : null;
}

void B1_EVIDENCE_QUOTE_KINDS;
void B1_SOURCE_CHUNK_ID_RE;
void sanitizeB1EvidenceInput;
void validateB1EvidenceUnused;

function validateB1EvidenceUnused(): void {
  // Reserved for future pure helpers; keeps tree-shaking/stable export surface.
}
