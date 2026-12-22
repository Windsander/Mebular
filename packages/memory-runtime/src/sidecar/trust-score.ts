// Closed-form trust score policy `b1-trust-v1` (pure function, no model values).
//
// Write-time static score is baked into provenance.trustScore. Dynamic detail /
// conflict / stale projection is applied only at recall time (effectiveTrustScore)
// and must never be written back to the record.

export const B1_TRUST_POLICY_VERSION = 'b1-trust-v1' as const;

export const B1_EVIDENCE_STATUSES = Object.freeze([
  'verified',
  'partial',
  'summary_only',
  'evidence_unavailable',
  'evidence_invalid',
  'legacy_unverified',
  'unverified_external',
] as const);

export type B1EvidenceStatus = (typeof B1_EVIDENCE_STATUSES)[number];

export const B1_STATIC_WRITE_STATUSES = Object.freeze([
  'verified',
  'partial',
  'summary_only',
  'legacy_unverified',
] as const);

export interface B1TrustScoreInput {
  kind: string;
  /** For observation/episode: role of the primary evidence source (`user` or `assistant`/`tool`). */
  sourceRole?: string | null;
  verifiedUserQuoteCount: number;
  verifiedAssistantToolQuoteCount: number;
  confirmation: string;
  evidenceStatus: string;
  degraded?: boolean;
  fallbackReason?: string | null;
  legacy?: boolean;
  /** Recall-time dynamic inputs. */
  conflictUnresolvedNow?: boolean;
  staleNow?: boolean;
  detailUnavailable?: boolean;
  projectedEvidenceStatus?: string | null;
}

export function roundTrustScore(value: number): number {
  return Math.round((value + Number.EPSILON) * 10000) / 10000;
}

export function clampTrustScore(value: number): number {
  return Math.min(0.99, Math.max(0.05, roundTrustScore(value)));
}

export function formatTrustScore(value: number): string {
  return clampTrustScore(value).toFixed(4);
}

function baseScore(input: B1TrustScoreInput): number {
  const kind = String(input.kind ?? '').toLowerCase();
  const role = String(input.sourceRole ?? 'user').toLowerCase();
  switch (kind) {
    case 'preference': return role === 'user' ? 0.78 : 0.78;
    case 'fact': return 0.74;
    case 'skill': return 0.72;
    case 'episode': return 0.62;
    case 'observation': return role === 'user' ? 0.50 : 0.45;
    default: return 0.50;
  }
}

/** Write-time static score per §7.1 steps 1–5. Returns a fixed 4-decimal string. */
export function computeB1StaticTrustScore(input: B1TrustScoreInput): string {
  const kind = String(input.kind ?? '').toLowerCase();
  const status = String(input.evidenceStatus ?? 'legacy_unverified');
  const degraded = input.degraded === true || Boolean(input.fallbackReason);
  const legacy = input.legacy === true || status === 'legacy_unverified';
  let score = baseScore(input);
  const userQuotes = Number.isFinite(input.verifiedUserQuoteCount) ? Math.max(0, Math.floor(input.verifiedUserQuoteCount)) : 0;
  const assistantQuotes = Number.isFinite(input.verifiedAssistantToolQuoteCount)
    ? Math.max(0, Math.floor(input.verifiedAssistantToolQuoteCount)) : 0;
  if (userQuotes >= 1) {
    score += 0.10;
    if (userQuotes >= 2) score += 0.03;
  } else if (assistantQuotes >= 1 && (kind === 'episode' || kind === 'observation')) {
    score += 0.02;
  }
  if (input.confirmation === 'explicit' && userQuotes >= 1 && (kind === 'fact' || kind === 'preference')) {
    score = Math.max(score, 0.88);
  }
  if (status === 'summary_only') score = Math.min(score, 0.55);
  if (status === 'legacy_unverified') score = Math.min(score, 0.60);
  if (degraded) score -= 0.05;
  if (legacy) score -= 0.05;
  return formatTrustScore(score);
}

/**
 * Recall-time effective score: static stored score + detail outage cap + dynamic
 * conflict/stale penalties. Never baked into record provenance.
 */
export function computeB1EffectiveTrustScore(
  staticScore: number | string,
  input: Pick<B1TrustScoreInput, 'conflictUnresolvedNow' | 'staleNow' | 'detailUnavailable' | 'projectedEvidenceStatus'> = {},
): string {
  let score = typeof staticScore === 'number' ? staticScore : Number(staticScore);
  if (!Number.isFinite(score)) score = 0;
  const projected = input.projectedEvidenceStatus
    ?? (input.detailUnavailable ? 'evidence_unavailable' : null);
  if (projected === 'evidence_unavailable' || projected === 'evidence_invalid') {
    score = Math.min(score, 0.60);
  }
  if (input.conflictUnresolvedNow === true) score -= 0.15;
  if (input.staleNow === true) score -= 0.20;
  return formatTrustScore(score);
}

/** Frozen legacy mapping for pre-B1 records (no trustPolicyVersion). */
export function computeLegacyTrustScore(input: {
  kind: string;
  confirmation?: string | null;
  staleNow?: boolean;
  legacy?: boolean;
  contentConfidence?: number | null;
}): string {
  const kind = String(input.kind ?? '').toLowerCase();
  const frozen: Record<string, number> = {
    preference: 0.85,
    fact: 0.70,
    skill: 0.80,
    episode: 0.72,
    observation: 0.45,
    entity: 0.65,
    compact: 0.60,
  };
  // Legacy migration path is frozen: it does not consult content.confidence.
  let score = frozen[kind] ?? 0.70;
  if (input.confirmation === 'explicit') score = Math.max(score, 0.88);
  if (input.staleNow === true) score -= 0.20;
  if (input.legacy === true) score -= 0.05;
  return formatTrustScore(score);
}

function normalizeQuoteState(status: string): {
  verifiedUserQuoteCount: number;
  verifiedAssistantToolQuoteCount: number;
} {
  // Helper for deterministic status derivation from evidence metadata.
  void status;
  return { verifiedUserQuoteCount: 0, verifiedAssistantToolQuoteCount: 0 };
}
void normalizeQuoteState;
