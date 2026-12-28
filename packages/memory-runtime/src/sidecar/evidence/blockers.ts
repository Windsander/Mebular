// §4 Legacy detectors (U1 pack-driven adapter: all detectors are Lexicon blocker bindings)
// Legacy detectors cannot produce directness or permit decisions; blockers accumulate without early return.
import { E } from './lexicon/engine-singleton.js';
import type { EvidenceBlockerCode, EvidenceProfile } from './types.js';
import type { Token } from './tokenizer.js';
import type { ClauseView, SentenceView } from './structure.js';
export interface BlockerHit {
  readonly code: EvidenceBlockerCode;
  readonly clauseId: string;
  readonly offset: number;
}
export interface BlockerCollection {
  readonly hits: BlockerHit[];
  readonly capped: boolean;
  readonly rawCount: number;
}
export function evidenceHasUnsupportedToken(token: Token): boolean {
  return E.blockers.evidenceHasUnsupportedToken(token);
}

export function sentenceHasEvidenceUnsupportedContent(sentence: SentenceView): boolean {
  return E.blockers.sentenceHasEvidenceUnsupportedContent(sentence);
}

export function clauseHasEvidenceHanThirdPartySubject(clause: ClauseView): boolean {
  return E.blockers.clauseHasEvidenceHanThirdPartySubject(clause);
}

export function clauseHasEvidenceVendorOrigin(clause: ClauseView): boolean {
  return E.blockers.clauseHasEvidenceVendorOrigin(clause);
}

export function hasEvidenceNegationCue(sentence: SentenceView): boolean {
  return E.blockers.hasEvidenceNegationCue(sentence);
}

export function hasEvidenceHistoryCue(sentence: SentenceView): boolean {
  return E.blockers.hasEvidenceHistoryCue(sentence);
}

export function hasEvidenceQuestionCue(sentence: SentenceView): boolean {
  return E.blockers.hasEvidenceQuestionCue(sentence);
}

export function hasEvidenceConditionalCue(sentence: SentenceView): boolean {
  return E.blockers.hasEvidenceConditionalCue(sentence);
}

export function hasEvidenceModalCue(sentence: SentenceView): boolean {
  return E.blockers.hasEvidenceModalCue(sentence);
}

export function sentenceHasEvidencePassiveByAttribution(sentence: SentenceView): boolean {
  return E.blockers.sentenceHasEvidencePassiveByAttribution(sentence);
}

export function sentenceHasEvidenceThirdPartyPossessive(sentence: SentenceView): boolean {
  return E.blockers.sentenceHasEvidenceThirdPartyPossessive(sentence);
}

export function sentenceHasEvidencePrepositionalAttribution(sentence: SentenceView): boolean {
  return E.blockers.sentenceHasEvidencePrepositionalAttribution(sentence);
}

export function sentenceHasEvidenceSchemaHeadReference(sentence: SentenceView): boolean {
  return E.blockers.sentenceHasEvidenceSchemaHeadReference(sentence);
}

export function sentenceHasEvidenceReportVerb(sentence: SentenceView): boolean {
  return E.blockers.sentenceHasEvidenceReportVerb(sentence);
}

export function sentenceHasEvidencePerceptionCue(sentence: SentenceView): boolean {
  return E.blockers.sentenceHasEvidencePerceptionCue(sentence);
}

export function evidenceSentenceHasFirstPersonMarker(sentence: SentenceView): boolean {
  return E.blockers.evidenceSentenceHasFirstPersonMarker(sentence);
}

export function collectStructuralBlockerHits(
  text: string,
  assertedValue: string | undefined,
  profile: EvidenceProfile,
): BlockerHit[] {
  return E.blockers.collectStructuralBlockerHits(text, assertedValue, profile) as BlockerHit[];
}

export function textHasEvidenceExternalSourceFrame(text: string): boolean {
  return E.blockers.textHasEvidenceExternalSourceFrame(text);
}

export function collectFormattingBlockerHits(
  text: string,
  trimmed: string,
  assertedValue: string | undefined,
): BlockerHit[] {
  return E.blockers.collectFormattingBlockerHits(text, trimmed, assertedValue) as BlockerHit[];
}

export function collectEvidenceBlockers(
  text: string,
  assertedValue: string | undefined,
  trimmed: string,
  profile: EvidenceProfile,
): BlockerCollection {
  return E.blockers.collectEvidenceBlockers(text, assertedValue, trimmed, profile) as BlockerCollection;
}
