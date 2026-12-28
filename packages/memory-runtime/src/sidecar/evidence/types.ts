// B1 evidence public types, constants and limits (PR-3 module split; facade re-exports).
// Pure module: no core package import.

import {
  B1_NORMALIZATION_UNICODE_VERSION,
  B1_NORMALIZATION_VERSION,
} from '../normalization.js';

export const EVIDENCE_DIRECTNESS_LIMITS = Object.freeze({
  windowCodeUnits: 2048,
  maxTokens: 256,
  maxClauses: 24,
  maxNesting: 4,
  maxBlockers: 32,
  maxSentenceScan: 64,
  maxInputCodeUnits: 8192,
});
// §1 Public types and limits
export const EVIDENCE_VERSION = 1 as const;
export const MAX_EVIDENCE_PER_CANDIDATE = 4 as const;
export const MAX_EVIDENCE_QUOTE_CODE_POINTS = 512 as const;
export const MAX_EVIDENCE_QUOTE_UTF8_BYTES = 2048 as const;
export const MAX_EVIDENCE_JSON_BYTES = 4096 as const;
export const MAX_EVIDENCE_CANDIDATES_PER_BATCH = 20 as const;
export const EVIDENCE_OPEN_VALID_TO = 9_999_999_999_999 as const;
export const EVIDENCE_SOURCE_CHUNK_ID_RE = /^c_[0-9a-f]{40}$/u;
export const EVIDENCE_SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
export const EVIDENCE_ROLES = Object.freeze(['user', 'assistant', 'tool', 'system'] as const);
export const EVIDENCE_QUOTE_KINDS = Object.freeze(['quote', 'summary'] as const);

export type EvidenceRole = 'user' | 'assistant' | 'tool' | 'system';
export type QuoteKind = 'quote' | 'summary';

export interface SourceChunkInput {
  agentId: string;
  threadId: string;
  messageId: string;
  role: string;
  chunkIndex: number;
  contentHash: string;
}

export interface EvidenceRef {
  sourceChunkId: string;
  messageId: string;
  role: EvidenceRole;
  quote: string;
  quoteKind: QuoteKind;
  /** Ignored model-provided fields (stripped before validation). */
  [key: string]: unknown;
}

export interface DetailRef {
  detailDomain: string;
  detailKind: string;
  threadId: string;
  chunkIndex: number;
  contentHash: string;
  sourceChunkId: string;
  messageId: string;
  role: EvidenceRole;
}

export interface EvidenceMeta {
  sourceChunkId: string;
  messageId: string;
  role: EvidenceRole;
  at: number;
  chunkIndex: number;
  contentHash: string;
  quoteHash: string | null;
  spanStart: number;
  spanEnd: number;
  quoteLength: number;
  normalizationVersion: typeof B1_NORMALIZATION_VERSION;
  unicodeVersion: typeof B1_NORMALIZATION_UNICODE_VERSION;
  detailRef: DetailRef;
  verification: 'verified' | 'summary_only' | 'unverified';
  quoteKind: QuoteKind;
}

export interface EvidenceChunk {
  id?: string;
  sourceChunkId: string;
  messageId: string;
  role: EvidenceRole;
  chunkIndex: number;
  contentHash: string;
  text: string;
  at?: number;
  atValid?: boolean;
  transcriptVisibleChars?: number;
  transcriptTruncated?: boolean;
  detailKind?: string;
  threadId: string;
  agentId: string;
}

export type EvidenceResolveReason =
  | 'evidence_missing'
  | 'evidence_chunk_ambiguous'
  | 'evidence_quote_ambiguous'
  | 'evidence_quote_mismatch'
  | 'evidence_value_mismatch'
  | 'evidence_not_in_prompt_visible_range'
  | 'evidence_quote_too_large'
  | 'evidence_payload_too_large'
  | 'evidence_too_many'
  | 'evidence_metadata_invalid'
  | 'evidence_quote_kind_invalid'
  | 'evidence_role_not_allowed'
  | 'evidence_unicode_unsupported'
  | 'skill_requires_user_directive'
  | 'pasted_external_content_untrusted';

export interface ResolvedEvidence {
  meta: EvidenceMeta;
  chunk: EvidenceChunk;
  quote: string;
  atValid: boolean;
  quotedRole: EvidenceRole;
  verification: 'verified' | 'summary_only';
  quoteKind: QuoteKind;
}

export type EvidenceResolution =
  | { ok: true; evidence: ResolvedEvidence[] }
  | { ok: false; reason: EvidenceResolveReason; evidenceIndex?: number };

export interface EvidenceResolveOptions {
  agentId: string;
  threadId: string;
  detailDomain: string;
  runtimeUnicodeSupported?: boolean;
  requireEvidence?: boolean;
}

/** Structural directness classification rule ids (pure in-memory, test-readable). */
export type EvidenceDirectnessRuleId =
  | 'empty'
  | 'scope_truncated'
  | 'pasted_fence'
  | 'pasted_blockquote'
  | 'external_url'
  | 'external_source'
  | 'hearsay'
  | 'third_party_owner'
  | 'possessive_attribution'
  | 'third_party_attribution'
  | 'reported_speech'
  | 'external_quote'
  | 'structured_payload'
  | 'missing_direct_support'
  | 'first_person_direct_assertion'
  | 'no_external_signal';

export interface EvidenceDirectnessClassification {
  trusted: boolean;
  ruleId: EvidenceDirectnessRuleId;
}

// §1 PR-3 evidence decision types (pure in-memory; no text payloads).
export type EvidenceOutcome = 'direct' | 'not_direct' | 'undecided';
export type EvidenceProfile = 'assertion' | 'skill';

export type EvidenceBlockerCode =
  | 'SCOPE_TRUNCATED'
  | 'SCOPE_OR_STRUCTURE_AMBIGUOUS'
  | 'BLOCKER_CAP'
  | 'PASTED_FENCE'
  | 'PASTED_BLOCKQUOTE'
  | 'URL'
  | 'TOOL_PAYLOAD'
  | 'STRUCTURED_PAYLOAD'
  | 'SUMMARY_ONLY'
  | 'EXTERNAL_SOURCE_FRAME'
  | 'COLON_ATTRIBUTION'
  | 'HEARSAY_EVIDENTIAL'
  | 'REPORTED_SPEECH'
  | 'QUOTED_OR_NESTED'
  | 'MIXED'
  | 'UNCLOSED_DELIMITER'
  | 'THIRD_PARTY_SUBJECT'
  | 'THIRD_PARTY_OWNER'
  | 'THIRD_PARTY_HOLDER'
  | 'POSSESSIVE_CHAIN'
  | 'THIRD_PARTY_MATRIX_EMBEDDED'
  | 'TRAILING_ATTRIBUTION'
  | 'PARENTHETICAL_ATTRIBUTION'
  | 'BRACKET_ATTRIBUTION'
  | 'PASSIVE_NON_USER_AGENT'
  | 'PASSIVE_AGENTLESS'
  | 'VALUE_IN_BLOCKED_CLAUSE'
  | 'VENDOR_ORIGIN'
  | 'PREPOSITIONAL_ATTRIBUTION'
  | 'ANAPHOR_ATTRIBUTION'
  | 'CANDIDATE_HEAD_ATTRIBUTION'
  | 'EMBEDDED_FIRST_PERSON_ATTRIBUTION'
  | 'PRIOR_ATTRIBUTION'
  | 'DIFFERENT_VALUE_PREFERENCE'
  | 'NON_DIRECTIVE_RELATED_SENTENCE'
  | 'UNRELATED_SENTENCE'
  | 'UNSUPPORTED_SYMBOL_OR_SCRIPT'
  | 'NEGATION'
  | 'QUESTION'
  | 'CONDITIONAL'
  | 'MODAL_POSSIBLE'
  | 'PURPOSE'
  | 'GENERIC_YOU'
  | 'HISTORICAL_CURRENT_PREF'
  | 'REASON_EFFECT';

export type EvidenceSupportCode =
  | 'S1_FIRST_PERSON_ASSERTION'
  | 'S2_SELF_POSSESSIVE'
  | 'S3_VALUE_FIRST_RELATIVE'
  | 'S4_DIRECTIVE'
  | 'S6_SELF_HEDGE';

export type EvidenceReason =
  | 'DIRECT'
  | 'EMPTY'
  | 'NO_POSITIVE_SUPPORT'
  | 'UNRECOGNIZED_STRUCTURE'
  | 'MODIFIER_UNRESOLVED'
  | 'AMBIGUOUS_ANCHOR'
  | 'SCOPE_OR_TOKEN_CAP'
  | EvidenceBlockerCode;

export interface EvidenceBlocker {
  readonly code: EvidenceBlockerCode;
  readonly clauseId: string;
  readonly offset: number;
}

export interface EvidenceSupport {
  readonly code: EvidenceSupportCode;
  readonly clauseId: string;
}

export interface EvidenceScope {
  readonly start: number;
  readonly end: number;
  readonly truncated: boolean;
  readonly capped: boolean;
  readonly windowCodeUnits: number;
  readonly tokenCount: number;
  readonly clauseCount: number;
  readonly sentenceCount: number;
  readonly maxNesting: number;
  readonly blockerCount: number;
}

export interface EvidenceDecision {
  readonly outcome: EvidenceOutcome;
  readonly ruleId: string;
  readonly reason: EvidenceReason;
  readonly blockers: readonly EvidenceBlocker[];
  readonly supports: readonly EvidenceSupport[];
  readonly scope: EvidenceScope;
  readonly grammarVersion: string;
  readonly grammarHash: string;
}

export interface EvidenceClassifyOptions {
  profile?: EvidenceProfile;
  requireDirectSupport?: boolean;
}

export interface EvidenceContextInput {
  chunk?: { text: string };
  quoteKind?: string;
  meta?: { spanStart?: number; spanEnd?: number };
  profile?: EvidenceProfile;
  requireDirectSupport?: boolean;
}

export const EVIDENCE_RULE_PREFIX = 'evidence-auth-v1:' as const;

// Future Stage 2 gray-zone contract: pure types only, no model / no storage.
export const EVIDENCE_STAGE2_OUTPUTS = Object.freeze(['observation_only', 'reject', 'abstain'] as const);
export type EvidenceStage2Output = typeof EVIDENCE_STAGE2_OUTPUTS[number];
export type EvidenceStage2Route = 'stage2_eligible' | 'none';
export const EVIDENCE_STAGE2_ELIGIBLE_REASONS = Object.freeze([
  'NO_POSITIVE_SUPPORT',
  'UNRECOGNIZED_STRUCTURE',
  'MODIFIER_UNRESOLVED',
  'AMBIGUOUS_ANCHOR',
] as const);


// §2 Chunk validation helper types (kept in facade implementations).
