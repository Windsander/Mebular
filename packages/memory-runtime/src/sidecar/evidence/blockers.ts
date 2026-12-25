// §4 Legacy detectors (U1 pack-driven adapter: all detectors are Lexicon blocker bindings)
// Legacy detectors cannot produce directness or permit decisions; blockers accumulate without early return.
import { E } from './lexicon/engine-singleton.js';
import type { B1EvidenceBlockerCode, B1EvidenceProfile } from './types.js';
import type { B1GrammarCategory } from './grammar.js';
import type { B1Token } from './tokenizer.js';
import type { B1ClauseView, B1SentenceView } from './structure.js';
export interface B1BlockerHit {
  readonly code: B1EvidenceBlockerCode;
  readonly clauseId: string;
  readonly offset: number;
}
export interface B1BlockerCollection {
  readonly hits: B1BlockerHit[];
  readonly capped: boolean;
  readonly rawCount: number;
}
export function b1HasUnsupportedToken(token: B1Token): boolean {
  return E.blockers.b1HasUnsupportedToken(token);
}

export function sentenceHasB1UnsupportedContent(sentence: B1SentenceView): boolean {
  return E.blockers.sentenceHasB1UnsupportedContent(sentence);
}

export function clauseHasB1HanThirdPartySubject(clause: B1ClauseView): boolean {
  return E.blockers.clauseHasB1HanThirdPartySubject(clause);
}

export function clauseHasB1VendorOrigin(clause: B1ClauseView): boolean {
  return E.blockers.clauseHasB1VendorOrigin(clause);
}

export function hasB1NegationCue(sentence: B1SentenceView): boolean {
  return E.blockers.hasB1NegationCue(sentence);
}

export function hasB1HistoryCue(sentence: B1SentenceView): boolean {
  return E.blockers.hasB1HistoryCue(sentence);
}

export function hasB1QuestionCue(sentence: B1SentenceView): boolean {
  return E.blockers.hasB1QuestionCue(sentence);
}

export function hasB1ConditionalCue(sentence: B1SentenceView): boolean {
  return E.blockers.hasB1ConditionalCue(sentence);
}

export function hasB1ModalCue(sentence: B1SentenceView): boolean {
  return E.blockers.hasB1ModalCue(sentence);
}

export function sentenceHasB1PassiveByAttribution(sentence: B1SentenceView): boolean {
  return E.blockers.sentenceHasB1PassiveByAttribution(sentence);
}

export function sentenceHasB1ThirdPartyPossessive(sentence: B1SentenceView): boolean {
  return E.blockers.sentenceHasB1ThirdPartyPossessive(sentence);
}

export function sentenceHasB1PrepositionalAttribution(sentence: B1SentenceView): boolean {
  return E.blockers.sentenceHasB1PrepositionalAttribution(sentence);
}

export function sentenceHasB1SchemaHeadReference(sentence: B1SentenceView): boolean {
  return E.blockers.sentenceHasB1SchemaHeadReference(sentence);
}

export function sentenceHasB1ReportVerb(sentence: B1SentenceView): boolean {
  return E.blockers.sentenceHasB1ReportVerb(sentence);
}

export function sentenceHasB1PerceptionCue(sentence: B1SentenceView): boolean {
  return E.blockers.sentenceHasB1PerceptionCue(sentence);
}

export function b1SentenceHasFirstPersonMarker(sentence: B1SentenceView): boolean {
  return E.blockers.b1SentenceHasFirstPersonMarker(sentence);
}

export function collectStructuralBlockerHits(
  text: string,
  assertedValue: string | undefined,
  profile: B1EvidenceProfile,
): B1BlockerHit[] {
  return E.blockers.collectStructuralBlockerHits(text, assertedValue, profile) as B1BlockerHit[];
}

export function textHasB1ExternalSourceFrame(text: string): boolean {
  return E.blockers.textHasB1ExternalSourceFrame(text);
}

export function collectFormattingBlockerHits(
  text: string,
  trimmed: string,
  assertedValue: string | undefined,
): B1BlockerHit[] {
  return E.blockers.collectFormattingBlockerHits(text, trimmed, assertedValue) as B1BlockerHit[];
}

export function collectB1Blockers(
  text: string,
  assertedValue: string | undefined,
  trimmed: string,
  profile: B1EvidenceProfile,
): B1BlockerCollection {
  return E.blockers.collectB1Blockers(text, assertedValue, trimmed, profile) as B1BlockerCollection;
}
