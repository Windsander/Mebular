// B1 ingest pipeline helpers: chunk enrichment, model candidate sanitization,
// heuristic deterministic evidence, and role/evidence evaluation wrappers.

import {
  B1_MAX_EVIDENCE_JSON_BYTES,
  B1_OPEN_VALID_TO,
  B1_SOURCE_CHUNK_ID_RE,
  computeB1SourceChunkId,
  sanitizeB1EvidenceInput,
  type B1EvidenceChunk,
  type B1EvidenceMeta,
} from './evidence.js';
import { SidecarSettlementError } from './errors.js';
import {
  B1_TRUST_POLICY_VERSION,
  computeB1StaticTrustScore,
  type B1EvidenceStatus,
} from './trust-score.js';
import {
  evaluateB1Candidate,
  isB1ModelExtractor,
  sanitizeModelCandidateFields,
  synthesizeHeuristicEvidence,
  type B1CandidateKind,
  type B1Confirmation,
} from './role-policy.js';
import type { B1CandidateExtractionMeta, RoutedCandidate } from './candidates.js';

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function buildB1EvidenceChunks(
  chunks: ReadonlyArray<{
    sourceChunkId?: string;
    messageId?: string;
    role: string;
    chunkIndex?: number;
    contentHash: string;
    text: string;
    at?: number;
    atValid?: boolean;
    transcriptVisibleChars?: number;
    transcriptTruncated?: boolean;
    detailKind?: string;
  }>,
  context: { agentId: string; threadId: string },
): { chunks: B1EvidenceChunk[]; ambiguous: boolean } {
  const counts = new Map<string, number>();
  for (const chunk of chunks) {
    const chunkIndex = typeof chunk.chunkIndex === 'number' ? chunk.chunkIndex : 0;
    const id = computeB1SourceChunkId({
      agentId: context.agentId,
      threadId: context.threadId,
      messageId: chunk.messageId ?? '',
      role: chunk.role,
      chunkIndex,
      contentHash: chunk.contentHash,
    });
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  let ambiguous = false;
  const out: B1EvidenceChunk[] = [];
  for (const chunk of chunks) {
    const chunkIndex = typeof chunk.chunkIndex === 'number' ? chunk.chunkIndex : 0;
    const computed = computeB1SourceChunkId({
      agentId: context.agentId,
      threadId: context.threadId,
      messageId: chunk.messageId ?? '',
      role: chunk.role,
      chunkIndex,
      contentHash: chunk.contentHash,
    });
    const duplicates = (counts.get(computed) ?? 0) > 1;
    if (duplicates) ambiguous = true;
    // Wire sourceChunkId must exactly equal the formula; invalid/unknown ids
    // are represented by an invalid sentinel so evidence referencing them is
    // rejected as evidence_chunk_ambiguous.
    const validId = typeof chunk.sourceChunkId === 'string'
      && B1_SOURCE_CHUNK_ID_RE.test(chunk.sourceChunkId)
      && chunk.sourceChunkId === computed
      && typeof chunk.messageId === 'string'
      && chunk.messageId.length > 0
      && !duplicates;
    out.push({
      ...(typeof chunk.sourceChunkId === 'string' ? { rawSourceChunkId: chunk.sourceChunkId } : {}),
      sourceChunkId: validId ? computed : `c_invalid_${computed.slice(2)}`,
      messageId: typeof chunk.messageId === 'string' ? chunk.messageId : '',
      role: chunk.role as B1EvidenceChunk['role'],
      chunkIndex,
      contentHash: chunk.contentHash,
      text: chunk.text,
      ...(typeof chunk.at === 'number' ? { at: chunk.at } : {}),
      ...(typeof chunk.atValid === 'boolean' ? { atValid: chunk.atValid } : {}),
      ...(typeof chunk.transcriptVisibleChars === 'number' ? { transcriptVisibleChars: chunk.transcriptVisibleChars } : {}),
      ...(typeof chunk.transcriptTruncated === 'boolean' ? { transcriptTruncated: chunk.transcriptTruncated } : {}),
      ...(typeof chunk.detailKind === 'string' ? { detailKind: chunk.detailKind } : {}),
      threadId: context.threadId,
      agentId: context.agentId,
    } as B1EvidenceChunk);
  }
  return { chunks: out, ambiguous };
}

export function prepareModelCandidateForB1(
  raw: unknown,
  extractor: string,
): {
  sanitized: Record<string, unknown>;
  rawEvidence: unknown;
  warnings: string[];
} {
  if (!isB1ModelExtractor(extractor) || !isObject(raw)) {
    return {
      sanitized: isObject(raw) ? { ...raw } : {},
      rawEvidence: isObject(raw) ? raw.evidence : undefined,
      warnings: [],
    };
  }
  const sanitizedResult = sanitizeModelCandidateFields(raw, extractor);
  const evidenceResult = sanitizeB1EvidenceInput(raw.evidence);
  const sanitized = { ...sanitizedResult.value, evidence: evidenceResult.evidence };
  return {
    sanitized,
    rawEvidence: evidenceResult.evidence,
    warnings: [...new Set([...sanitizedResult.warnings, ...evidenceResult.warnings])],
  };
}

function truncateUtf8(value: string, maxCodePoints: number, maxBytes: number): string {
  let out = '';
  let codePoints = 0;
  for (const ch of value) {
    if (codePoints >= maxCodePoints) break;
    if (Buffer.byteLength(out + ch, 'utf8') > maxBytes) break;
    out += ch;
    codePoints += 1;
  }
  return out;
}

export function heuristicEvidenceForCandidate(
  kind: string,
  content: Record<string, unknown>,
  chunk: B1EvidenceChunk,
): Array<Record<string, unknown>> {
  let quote: string | null = null;
  if (kind === 'fact' && typeof content.object === 'string') quote = content.object;
  else if (kind === 'preference' && typeof content.value === 'string') quote = content.value;
  if (quote && quote.length > 0) {
    const bounded = truncateUtf8(quote, 512, 2048);
    if (bounded.length > 0) {
      const candidate = synthesizeHeuristicEvidence(chunk, bounded);
      // Ensure bounded quote actually occurs in normalized chunk text; fallback below.
      if (chunk.text.includes(bounded) || chunk.text.normalize('NFKC').includes(bounded.normalize('NFKC'))) {
        return candidate;
      }
    }
  }
  const fallback = truncateUtf8(chunk.text, 512, 2048);
  if (fallback.length === 0) return [];
  return synthesizeHeuristicEvidence(chunk, fallback);
}

export interface B1EvaluatedCandidateResult {
  ok: true;
  routed: RoutedCandidate;
  warnings: string[];
}

export interface B1RejectedCandidateResult {
  ok: false;
  reason: string;
  warnings: string[];
}

export function evaluateB1NormalizedCandidate(input: {
  kind: B1CandidateKind;
  content: Record<string, unknown>;
  rawEvidence: unknown;
  chunks: readonly B1EvidenceChunk[];
  agentId: string;
  threadId: string;
  extractor: string;
  modelExtractor: 'host' | 'local' | 'api' | null;
  receivedAt: number;
  runtimeUnicodeSupported: boolean;
  extraction: B1CandidateExtractionMeta;
  legacyUnverified?: boolean;
}): B1EvaluatedCandidateResult | B1RejectedCandidateResult {
  const cleanContent: Record<string, unknown> = { ...input.content };
  // B1 canonical:v1 forbids floats and model confidence is untrusted; B1
  // records never carry content.confidence/source (legacy gate=false keeps them).
  delete cleanContent.confidence;
  delete cleanContent.source;
  const evaluation = evaluateB1Candidate({
    kind: input.kind,
    content: cleanContent,
    rawEvidence: input.rawEvidence,
    chunks: input.chunks,
    agentId: input.agentId,
    threadId: input.threadId,
    extractor: input.extractor,
    modelExtractor: input.modelExtractor,
    receivedAt: input.receivedAt,
    runtimeUnicodeSupported: input.runtimeUnicodeSupported,
    degraded: input.extraction.degraded,
    fallbackReason: input.extraction.fallbackReason,
    ...(input.legacyUnverified !== undefined ? { legacyUnverified: input.legacyUnverified } : {}),
  });
  if (!evaluation.ok) {
    return { ok: false, reason: evaluation.reason, warnings: evaluation.warnings };
  }
  const b1 = {
    evidence: evaluation.evidence,
    evidenceStatus: evaluation.evidenceStatus,
    trustScore: evaluation.trustScore,
    trustPolicyVersion: evaluation.trustPolicyVersion,
    sourceRole: evaluation.sourceRole,
    verifiedUserQuoteCount: evaluation.verifiedUserQuoteCount,
    verifiedAssistantToolQuoteCount: evaluation.verifiedAssistantToolQuoteCount,
    extraction: {
      ...input.extraction,
      extractor: input.extraction.extractor,
    },
  };
  const routed: RoutedCandidate = {
    kind: input.kind,
    content: cleanContent,
    domainHint: null,
    tags: [],
    relatedTo: [],
    validFrom: evaluation.validFrom,
    validTo: evaluation.validTo,
    confirmation: evaluation.confirmation,
    domain: evaluation.domain,
    finalConfirmation: evaluation.confirmation as B1Confirmation,
    warnings: [...evaluation.warnings],
    b1,
  };
  return {
    ok: true,
    routed,
    warnings: [...evaluation.warnings],
  };
}

export function extractionMetaForRequest(
  input: Record<string, unknown>,
  fallback: { extractor: string; degraded: boolean; fallbackReason: string | null },
): B1CandidateExtractionMeta {
  const raw = isObject(input.extraction) ? input.extraction : {};
  return {
    batchId: typeof raw.batchId === 'string' ? raw.batchId : null,
    promptVersion: typeof raw.promptVersion === 'string' ? raw.promptVersion : null,
    schemaVersion: typeof raw.schemaVersion === 'string' ? raw.schemaVersion : 'b1',
    extractor: typeof raw.extractor === 'string' ? raw.extractor : fallback.extractor,
    degraded: typeof raw.degraded === 'boolean' ? raw.degraded : fallback.degraded,
    fallbackReason: typeof raw.fallbackReason === 'string'
      ? raw.fallbackReason
      : fallback.fallbackReason,
  };
}

export interface B1DetailChunkEvidence {
  sourceChunkId: string;
  messageId: string;
  role: B1EvidenceChunk['role'];
  quoteHash: string | null;
  quoteLength: number;
  spanStart: number;
  spanEnd: number;
  normalizationVersion: string;
  unicodeVersion: string;
}

export function firstQuoteEvidenceForChunk(
  evidence: readonly B1EvidenceMeta[],
  sourceChunkId: string,
): B1EvidenceMeta | null {
  return evidence.find((entry) => entry.sourceChunkId === sourceChunkId) ?? null;
}

export function sortAndTrimDetailItems<T extends Record<string, unknown>>(
  items: readonly T[],
  maxItems = 32,
  maxBlockBytes = 4096,
): { items: T[]; truncated: boolean } {
  const sorted = [...items].sort((left, right) => {
    const lr = String(left.recordId ?? '');
    const rr = String(right.recordId ?? '');
    if (lr !== rr) return lr < rr ? -1 : 1;
    const ls = String(left.sourceChunkId ?? '');
    const rs = String(right.sourceChunkId ?? '');
    if (ls !== rs) return ls < rs ? -1 : 1;
    return Number(left.spanStart ?? 0) - Number(right.spanStart ?? 0);
  });
  let working = sorted.slice(0, maxItems);
  let truncated = sorted.length > maxItems;
  while (working.length > 0 && Buffer.byteLength(JSON.stringify(working), 'utf8') > maxBlockBytes) {
    working = working.slice(0, -1);
    truncated = true;
  }
  return { items: working, truncated };
}

export type { B1EvidenceStatus };

// ---------- final complete provenance sizing/truncation (8KiB / 4KiB) ----------

export const B1_MAX_PROVENANCE_BYTES = 8192;
export const B1_MAX_EVIDENCE_PER_CANDIDATE = 4;
export const B1_MAX_SPANS = 32;
export const B1_MAX_EVIDENCE_REFS = 32;

export interface B1WriteIdentity {
  hostId: string | null;
  userId?: string | null;
  deviceId: string | null;
  /** Capability APP_VERSION for exact writer-field byte sizing. */
  version?: string;
}

export interface B1WriteFinalizeInput {
  kind: string;
  confirmation: 'explicit' | 'policy' | 'none';
  evidence: B1EvidenceMeta[];
  evidenceStatus: B1EvidenceStatus;
  trustScore: string;
  extraction: B1CandidateExtractionMeta;
  source: string;
  extractor: string;
  model: string | null;
  agentId: string;
  agentName?: string | null;
  threadId?: string | null;
  messageIds?: string[];
  rawChunkIds?: string[];
  at: number;
  identity: B1WriteIdentity;
  /** Optional original validFrom (kept unless truncated user ats change). */
  validFrom?: number;
}

export interface B1WriteFinalizeResult {
  evidence: B1EvidenceMeta[];
  evidenceStatus: B1EvidenceStatus;
  trustScore: string;
  trustPolicyVersion: typeof B1_TRUST_POLICY_VERSION;
  validFrom: number | undefined;
  warnings: string[];
  truncated: boolean;
}

function byteSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function isRequiredUserEvidence(entry: B1EvidenceMeta): boolean {
  return entry.role === 'user' && entry.verification === 'verified' && entry.quoteKind === 'quote';
}

function normalizedExtraction(extraction: B1CandidateExtractionMeta): Record<string, unknown> {
  return {
    batchId: extraction.batchId ?? null,
    promptVersion: extraction.promptVersion ?? null,
    schemaVersion: extraction.schemaVersion ?? null,
    extractor: extraction.extractor ?? null,
    degraded: extraction.degraded === true,
    fallbackReason: extraction.fallbackReason ?? null,
  };
}

/** Exact final /write provenance shape produced by capability buildWriteProvenance + B1 merge. */
export function buildFinalRecordProvenanceForSizing(input: {
  source: string;
  extractor: string;
  model: string | null;
  agentId: string;
  agentName?: string | null;
  threadId?: string | null;
  messageIds?: string[];
  rawChunkIds?: string[];
  confirmation: string;
  at: number;
  identity: B1WriteIdentity;
  evidence: B1EvidenceMeta[];
  evidenceStatus: string;
  trustScore: string;
  extraction: B1CandidateExtractionMeta;
}): Record<string, unknown> {
  return {
    source: input.source,
    writerType: 'agent',
    writerId: input.agentId,
    extractor: input.extractor,
    model: input.model ?? null,
    version: input.identity.version ?? '0.3.9',
    deviceId: input.identity.deviceId ?? null,
    hostId: input.identity.hostId ?? null,
    threadId: input.threadId ?? null,
    agentId: input.agentId,
    agentName: input.agentName ?? null,
    messageIds: [...(input.messageIds ?? [])],
    rawChunkIds: [...(input.rawChunkIds ?? [])],
    confirmation: input.confirmation,
    at: input.at,
    evidenceVersion: 1,
    evidence: input.evidence,
    evidenceStatus: input.evidenceStatus,
    trustScore: input.trustScore,
    trustPolicyVersion: B1_TRUST_POLICY_VERSION,
    extraction: normalizedExtraction(input.extraction),
  };
}

function countsOf(evidence: readonly B1EvidenceMeta[]): {
  verifiedUserQuoteCount: number;
  verifiedAssistantToolQuoteCount: number;
} {
  let verifiedUserQuoteCount = 0;
  let verifiedAssistantToolQuoteCount = 0;
  for (const entry of evidence) {
    if (entry.verification !== 'verified') continue;
    if (entry.role === 'user') verifiedUserQuoteCount += 1;
    else if (entry.role === 'assistant' || entry.role === 'tool') verifiedAssistantToolQuoteCount += 1;
  }
  return { verifiedUserQuoteCount, verifiedAssistantToolQuoteCount };
}

function derivedSourceRole(kind: string, evidence: readonly B1EvidenceMeta[]): string {
  if (kind === 'observation') {
    if (evidence.some((entry) => entry.role === 'assistant' || entry.role === 'tool')) return 'assistant';
    return evidence.some((entry) => entry.role === 'user') ? 'user' : 'assistant';
  }
  return evidence.some((entry) => entry.role === 'user') ? 'user' : 'assistant';
}

function dropIndexFor(evidence: readonly B1EvidenceMeta[]): number {
  const hasRequiredUser = evidence.some(isRequiredUserEvidence);
  const isProtected = (entry: B1EvidenceMeta, index: number): boolean => {
    if (hasRequiredUser) return isRequiredUserEvidence(entry);
    return index === 0;
  };
  // Drop secondary refs from the tail (latest original index first).
  for (let index = evidence.length - 1; index >= 0; index -= 1) {
    if (!isProtected(evidence[index]!, index)) return index;
  }
  // All remaining are protected: drop a non-earliest user required ref (max
  // at, then tail) so validFrom stays min and the single required ref remains.
  const protectedIndices: number[] = [];
  for (let index = 0; index < evidence.length; index += 1) {
    if (isProtected(evidence[index]!, index)) protectedIndices.push(index);
  }
  if (protectedIndices.length <= 1) return -1;
  if (hasRequiredUser) {
    let drop = protectedIndices[protectedIndices.length - 1]!;
    let maxAt = -Infinity;
    for (const index of protectedIndices) {
      const at = typeof evidence[index]!.at === 'number' ? evidence[index]!.at! : 0;
      if (at >= maxAt) {
        maxAt = at;
        drop = index;
      }
    }
    return drop;
  }
  return -1;
}

function computeFinalValidFrom(evidence: readonly B1EvidenceMeta[], original: number | undefined): number | undefined {
  const userAts = evidence
    .filter((entry) => entry.role === 'user' && entry.quoteKind === 'quote')
    .map((entry) => entry.at)
    .filter((at) => typeof at === 'number' && Number.isFinite(at) && at > 0);
  if (userAts.length > 0) return Math.min(...userAts);
  return original;
}

/**
 * Finalize a B1 /write item's provenance against the exact final complete
 * object (including all capability writer fields). Returns recomputed
 * evidenceStatus/trustScore (formula matches capability b1-trust-v1) and
 * warnings; throws 413 provenance_too_large if one required ref never fits.
 */
export function finalizeB1WriteProvenance(input: B1WriteFinalizeInput): B1WriteFinalizeResult {
  const evidence = input.evidence.map((entry) => ({ ...entry, detailRef: { ...entry.detailRef } }));
  let evidenceStatus = input.evidenceStatus;
  let trustScore = input.trustScore;
  let validFrom = input.validFrom;
  const originalStatus = evidenceStatus;
  let truncated = false;
  const warnings: string[] = [];

  const finalSize = (list: readonly B1EvidenceMeta[], status: string, trust: string): number => byteSize(
    buildFinalRecordProvenanceForSizing({
      source: input.source,
      extractor: input.extractor,
      model: input.model,
      agentId: input.agentId,
      agentName: input.agentName ?? null,
      threadId: input.threadId ?? null,
      messageIds: input.messageIds ?? [],
      rawChunkIds: input.rawChunkIds ?? [],
      confirmation: input.confirmation,
      at: input.at,
      identity: input.identity,
      evidence: list as unknown as B1EvidenceMeta[],
      evidenceStatus: status,
      trustScore: trust,
      extraction: input.extraction,
    }),
  );

  const recomputeDerived = (): void => {
    const counts = countsOf(evidence);
    const sourceRole = derivedSourceRole(input.kind, evidence);
    trustScore = computeB1StaticTrustScore({
      kind: input.kind,
      sourceRole,
      verifiedUserQuoteCount: counts.verifiedUserQuoteCount,
      verifiedAssistantToolQuoteCount: counts.verifiedAssistantToolQuoteCount,
      confirmation: input.confirmation,
      evidenceStatus,
      degraded: input.extraction.degraded === true || Boolean(input.extraction.fallbackReason),
      fallbackReason: input.extraction.fallbackReason,
      legacy: evidenceStatus === 'legacy_unverified',
    });
    validFrom = computeFinalValidFrom(evidence, validFrom);
  };

  const overLimits = (): boolean => (
    evidence.length > B1_MAX_EVIDENCE_PER_CANDIDATE
    || byteSize(evidence) > B1_MAX_EVIDENCE_JSON_BYTES
    || finalSize(evidence, evidenceStatus, trustScore) > B1_MAX_PROVENANCE_BYTES
  );

  while (overLimits()) {
    const dropIndex = dropIndexFor(evidence);
    if (dropIndex < 0) break;
    evidence.splice(dropIndex, 1);
    truncated = true;
    // Only a fully verified item degrades to partial; summary_only keeps its
    // cap and legacy_unverified stays legacy (matches capability finalize).
    if (originalStatus === 'verified') {
      evidenceStatus = 'partial';
    }
    recomputeDerived();
  }
  // Ensure status/trust reflect any prior derived state even if no trimming occurred.
  if (!truncated) recomputeDerived();

  if (byteSize(evidence) > B1_MAX_EVIDENCE_JSON_BYTES || evidence.length > B1_MAX_EVIDENCE_PER_CANDIDATE) {
    throw new SidecarSettlementError('provenance_too_large', '最终 provenance 超过 8192 字节', {
      status: 413,
      details: { maxBytes: B1_MAX_PROVENANCE_BYTES, evidenceBytes: byteSize(evidence) },
    });
  }
  const finalBytes = finalSize(evidence, evidenceStatus, trustScore);
  if (finalBytes > B1_MAX_PROVENANCE_BYTES) {
    throw new SidecarSettlementError('provenance_too_large', '最终 provenance 超过 8192 字节', {
      status: 413,
      details: { maxBytes: B1_MAX_PROVENANCE_BYTES, bytes: finalBytes },
    });
  }
  if (truncated && !warnings.includes('evidence_truncated')) warnings.push('evidence_truncated');
  return {
    evidence,
    evidenceStatus,
    trustScore,
    trustPolicyVersion: B1_TRUST_POLICY_VERSION,
    validFrom,
    warnings,
    truncated,
  };
}

/** Exact final /detail provenance shape produced by capability buildWriteProvenance + B1 merge. */
export function buildFinalDetailProvenanceForSizing(input: {
  source: string;
  extractor: string;
  model: string | null;
  agentId: string;
  agentName?: string | null;
  threadId?: string | null;
  messageIds?: string[];
  rawChunkIds?: string[];
  confirmation: string;
  at: number;
  identity: B1WriteIdentity;
  evidenceVersion: number;
  sourceChunkId: unknown;
  messageId: unknown;
  role: unknown;
  quoteHash: unknown;
  normalizationVersion: unknown;
  unicodeVersion: unknown;
  spans: Array<Record<string, unknown>>;
  evidenceRefs: Array<Record<string, unknown>>;
}): Record<string, unknown> {
  return {
    source: input.source,
    writerType: 'agent',
    writerId: input.agentId,
    extractor: input.extractor,
    model: input.model ?? null,
    version: input.identity.version ?? '0.3.9',
    deviceId: input.identity.deviceId ?? null,
    hostId: input.identity.hostId ?? null,
    threadId: input.threadId ?? null,
    agentId: input.agentId,
    agentName: input.agentName ?? null,
    messageIds: [...(input.messageIds ?? [])],
    rawChunkIds: [...(input.rawChunkIds ?? [])],
    confirmation: input.confirmation,
    at: input.at,
    evidenceVersion: 1,
    sourceChunkId: input.sourceChunkId,
    messageId: input.messageId,
    role: input.role,
    quoteHash: input.quoteHash ?? null,
    normalizationVersion: input.normalizationVersion,
    unicodeVersion: input.unicodeVersion,
    spans: input.spans,
    evidenceRefs: input.evidenceRefs,
  };
}

export function finalizeB1DetailProvenance(input: {
  provenance: Record<string, unknown>;
  agentId: string;
  agentName?: string | null;
  threadId?: string | null;
  source: string;
  extractor: string;
  model: string | null;
  confirmation: string;
  spans: Array<Record<string, unknown>>;
  evidenceRefs: Array<Record<string, unknown>>;
  at: number;
  identity: B1WriteIdentity;
}): { spans: Array<Record<string, unknown>>; evidenceRefs: Array<Record<string, unknown>>; warnings: string[] } {
  let spans = input.spans.map((entry) => ({ ...entry }));
  let evidenceRefs = input.evidenceRefs.map((entry) => ({ ...entry }));
  const warnings: string[] = [];
  const provenance = input.provenance;
  const messageIds = Array.isArray(provenance.messageIds)
    ? provenance.messageIds.filter((id): id is string => typeof id === 'string') : [];
  const rawChunkIds = Array.isArray(provenance.rawChunkIds)
    ? provenance.rawChunkIds.filter((id): id is string => typeof id === 'string') : [];
  const size = (): number => byteSize(buildFinalDetailProvenanceForSizing({
    source: input.source,
    extractor: input.extractor,
    model: input.model,
    agentId: input.agentId,
    agentName: input.agentName ?? null,
    threadId: input.threadId ?? null,
    messageIds,
    rawChunkIds,
    confirmation: input.confirmation,
    at: input.at,
    identity: input.identity,
    evidenceVersion: 1,
    sourceChunkId: provenance.sourceChunkId,
    messageId: provenance.messageId,
    role: provenance.role,
    quoteHash: provenance.quoteHash ?? null,
    normalizationVersion: provenance.normalizationVersion,
    unicodeVersion: provenance.unicodeVersion,
    spans,
    evidenceRefs,
  }));
  let truncated = spans.length > B1_MAX_SPANS || evidenceRefs.length > B1_MAX_EVIDENCE_REFS;
  if (spans.length > B1_MAX_SPANS) spans = spans.slice(0, B1_MAX_SPANS);
  if (evidenceRefs.length > B1_MAX_EVIDENCE_REFS) evidenceRefs = evidenceRefs.slice(0, B1_MAX_EVIDENCE_REFS);
  while ((byteSize(spans) > B1_MAX_EVIDENCE_JSON_BYTES || byteSize(evidenceRefs) > B1_MAX_EVIDENCE_JSON_BYTES
    || size() > B1_MAX_PROVENANCE_BYTES)
    && (spans.length > 0 || evidenceRefs.length > 0)) {
    if (evidenceRefs.length >= spans.length && evidenceRefs.length > 0) evidenceRefs = evidenceRefs.slice(0, -1);
    else if (spans.length > 0) spans = spans.slice(0, -1);
    else break;
    truncated = true;
  }
  if (byteSize(spans) > B1_MAX_EVIDENCE_JSON_BYTES || byteSize(evidenceRefs) > B1_MAX_EVIDENCE_JSON_BYTES
    || size() > B1_MAX_PROVENANCE_BYTES) {
    throw new SidecarSettlementError('provenance_too_large', 'detail 最终 provenance 超过 8192 字节', {
      status: 413,
      details: { maxBytes: B1_MAX_PROVENANCE_BYTES, bytes: size() },
    });
  }
  if (truncated) warnings.push('evidence_truncated');
  return { spans, evidenceRefs, warnings };
}

void B1_OPEN_VALID_TO;
