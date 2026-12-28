// B1 evidence Phase B closed positive rules (S1, S2, S3, S4, S6) — U1 pack-driven template rules
import { E } from './lexicon/engine-singleton.js';
import type { EvidenceSupportCode } from './types.js';
import type { Token } from './tokenizer.js';
import type { SentenceView } from './structure.js';
export interface PositiveMatch { ruleId: EvidenceSupportCode; supports: EvidenceSupportCode; clauseId: string; }
export function evidenceSentenceMatchesCoreStructure(sentence: SentenceView, value: string | undefined): boolean {
  return E.rules.evidenceSentenceMatchesCoreStructure(sentence, value);
}

export function evidenceSentenceIsDirective(sentence: SentenceView): boolean {
  return E.rules.evidenceSentenceIsDirective(sentence);
}

export function evidenceDirectiveSlotTokens(sentences: readonly SentenceView[]): string[] {
  return E.rules.evidenceDirectiveSlotTokens(sentences);
}

export function evidenceSentenceReferencesSlotTokens(sentence: SentenceView, slotTokens: readonly string[]): boolean {
  return E.rules.evidenceSentenceReferencesSlotTokens(sentence, slotTokens);
}

export function matchEvidenceS1EnglishClause(sentence: SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchEvidenceS1EnglishClause(sentence, assertedValue);
}

export function matchEvidenceS1English(sentence: SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchEvidenceS1English(sentence, assertedValue);
}

export function matchEvidenceS1Chinese(sentence: SentenceView, anchorValue: string | undefined): boolean {
  return E.rules.matchEvidenceS1Chinese(sentence, anchorValue);
}

export function matchEvidenceS2English(sentence: SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchEvidenceS2English(sentence, assertedValue);
}

export function matchEvidenceS2Chinese(sentence: SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchEvidenceS2Chinese(sentence, assertedValue);
}

export function matchEvidenceS3English(sentence: SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchEvidenceS3English(sentence, assertedValue);
}

export function matchEvidenceS3Chinese(sentence: SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchEvidenceS3Chinese(sentence, assertedValue);
}

export function evidenceTokensAreDirectiveMarkers(tokens: readonly Token[]): boolean {
  return E.rules.evidenceTokensAreDirectiveMarkers(tokens);
}

export function evidenceEnglishDirectiveClauseSeparatorsValid(sentence: SentenceView): boolean {
  return E.rules.evidenceEnglishDirectiveClauseSeparatorsValid(sentence);
}

export function matchEvidenceS4English(sentence: SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchEvidenceS4English(sentence, assertedValue);
}

export function matchEvidenceS4Chinese(sentence: SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchEvidenceS4Chinese(sentence, assertedValue);
}

export function matchEvidenceS4Directive(sentence: SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchEvidenceS4Directive(sentence, assertedValue);
}

export function matchEvidenceS6HedgeEnglish(sentence: SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchEvidenceS6HedgeEnglish(sentence, assertedValue);
}

export function matchEvidenceS6HedgeChinese(sentence: SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchEvidenceS6HedgeChinese(sentence, assertedValue);
}

export function matchEvidencePositiveRules(text: string, assertedValue: string | undefined, profile: 'assertion' | 'skill'): PositiveMatch | null {
  return E.rules.matchPositiveRulesPack(text, assertedValue, profile) as PositiveMatch | null;
}
