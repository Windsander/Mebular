// B1 evidence Phase B closed positive rules (S1, S2, S3, S4, S6) — U1 pack-driven template rules
import { E } from './lexicon/engine-singleton.js';
import type { B1EvidenceSupportCode } from './types.js';
import type { B1Token } from './tokenizer.js';
import type { B1SentenceView } from './structure.js';
export interface B1PositiveMatch { ruleId: B1EvidenceSupportCode; supports: B1EvidenceSupportCode; clauseId: string; }
export function b1SentenceMatchesCoreStructure(sentence: B1SentenceView, value: string | undefined): boolean {
  return E.rules.b1SentenceMatchesCoreStructure(sentence, value);
}

export function b1SentenceIsDirective(sentence: B1SentenceView): boolean {
  return E.rules.b1SentenceIsDirective(sentence);
}

export function b1DirectiveSlotTokens(sentences: readonly B1SentenceView[]): string[] {
  return E.rules.b1DirectiveSlotTokens(sentences);
}

export function b1SentenceReferencesSlotTokens(sentence: B1SentenceView, slotTokens: readonly string[]): boolean {
  return E.rules.b1SentenceReferencesSlotTokens(sentence, slotTokens);
}

export function matchB1S1EnglishClause(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchB1S1EnglishClause(sentence, assertedValue);
}

export function matchB1S1English(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchB1S1English(sentence, assertedValue);
}

export function matchB1S1Chinese(sentence: B1SentenceView, anchorValue: string | undefined): boolean {
  return E.rules.matchB1S1Chinese(sentence, anchorValue);
}

export function matchB1S2English(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchB1S2English(sentence, assertedValue);
}

export function matchB1S2Chinese(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchB1S2Chinese(sentence, assertedValue);
}

export function matchB1S3English(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchB1S3English(sentence, assertedValue);
}

export function matchB1S3Chinese(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchB1S3Chinese(sentence, assertedValue);
}

export function b1TokensAreDirectiveMarkers(tokens: readonly B1Token[]): boolean {
  return E.rules.b1TokensAreDirectiveMarkers(tokens);
}

export function b1EnglishDirectiveClauseSeparatorsValid(sentence: B1SentenceView): boolean {
  return E.rules.b1EnglishDirectiveClauseSeparatorsValid(sentence);
}

export function matchB1S4English(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchB1S4English(sentence, assertedValue);
}

export function matchB1S4Chinese(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchB1S4Chinese(sentence, assertedValue);
}

export function matchB1S4Directive(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchB1S4Directive(sentence, assertedValue);
}

export function matchB1S6HedgeEnglish(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchB1S6HedgeEnglish(sentence, assertedValue);
}

export function matchB1S6HedgeChinese(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  return E.rules.matchB1S6HedgeChinese(sentence, assertedValue);
}

export function matchB1PositiveRules(text: string, assertedValue: string | undefined, profile: 'assertion' | 'skill'): B1PositiveMatch | null {
  return E.rules.matchPositiveRulesPack(text, assertedValue, profile) as B1PositiveMatch | null;
}
