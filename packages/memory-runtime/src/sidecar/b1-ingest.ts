// B1 ingest pipeline helpers: chunk enrichment, model candidate sanitization,
// heuristic deterministic evidence, and role/evidence evaluation wrappers.

import {
  B1_SOURCE_CHUNK_ID_RE,
  computeB1SourceChunkId,
  sanitizeB1EvidenceInput,
  type B1EvidenceChunk,
  type B1EvidenceMeta,
} from './evidence.js';
import {
  evaluateB1Candidate,
  isB1ModelExtractor,
  sanitizeModelCandidateFields,
  synthesizeHeuristicEvidence,
  type B1CandidateKind,
  type B1Confirmation,
} from './role-policy.js';
import type { B1CandidateExtractionMeta, RoutedCandidate } from './candidates.js';
import type { B1EvidenceStatus } from './trust-score.js';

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
