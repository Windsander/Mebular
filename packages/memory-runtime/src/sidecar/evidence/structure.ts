// §3 Window/Scope
// §6 Structure parser (U1 pack-driven adapter)
import { EVIDENCE_DIRECTNESS_LIMITS } from './types.js';
import { E } from './lexicon/engine-singleton.js';
import type { GrammarCategory } from './grammar.js';
import type { Token } from './tokenizer.js';
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- module-private constant retained for role topConstNames compatibility pin
const EVIDENCE_AUTH_CONTEXT_WINDOW_CHARS = EVIDENCE_DIRECTNESS_LIMITS.windowCodeUnits;
export const EVIDENCE_AUTH_CONTEXT_TRUNCATED_MARKER = E.st.EVIDENCE_AUTH_CONTEXT_TRUNCATED_MARKER as string;
// B1_AUTH_CONTEXT_WINDOW_CHARS is module-private (not exported), matching baseline:
export interface LineFenceBlock {
  readonly start: number;
  readonly end: number;
  readonly closed: boolean;
}
export interface Span { text: string; start: number; end: number; }
export interface ClauseView extends Span {
  clauseId: string;
  tokens: Token[];
  valuePresent: boolean;
  capped: boolean;
}
export interface SentenceView extends Span {
  sentenceId: string;
  clauses: ClauseView[];
  valuePresent: boolean;
  capped: boolean;
}
export function evidenceScanLineFences(text: string): LineFenceBlock[] {
  return E.st.evidenceScanLineFences(text);
}

export function resolveQuoteContext(entry: {
  quote: string;
  quoteKind?: string;
  chunk?: { text: string };
  meta?: { spanStart?: number; spanEnd?: number };
}): string {
  return E.st.resolveQuoteContext(entry);
}

export function compactEvidenceNormalized(text: string): string {
  return E.st.compactEvidenceNormalized(text);
}

export function clauseContainsEvidenceValue(text: string, assertedValue: string | undefined): boolean {
  return E.st.clauseContainsEvidenceValue(text, assertedValue);
}

export function pushEvidenceSpan(out: Span[], text: string, rawStart: number, rawEnd: number): void {
  return E.st.pushEvidenceSpan(out, text, rawStart, rawEnd);
}

export function splitEvidenceSentenceSpans(text: string): Span[] {
  return E.st.splitEvidenceSentenceSpans(text);
}

export function splitEvidenceClauseSpans(sentence: Span): Span[] {
  return E.st.splitEvidenceClauseSpans(sentence);
}

export function buildEvidenceClauseView(span: Span, assertedValue: string | undefined, clauseId = 's0c0'): ClauseView {
  return E.st.buildEvidenceClauseView(span, assertedValue, clauseId);
}

export function buildEvidenceSentenceView(sentence: Span, assertedValue: string | undefined, sentenceId = 's0'): SentenceView {
  return E.st.buildEvidenceSentenceView(sentence, assertedValue, sentenceId);
}

export function evidenceSentenceSpansExceedCap(text: string): boolean {
  return E.st.evidenceSentenceSpansExceedCap(text);
}

export function parseEvidenceStructure(text: string, assertedValue: string | undefined): SentenceView[] {
  return E.st.parseEvidenceStructure(text, assertedValue);
}

export function trimEvidenceEdgePunctuation(text: string): string {
  return E.st.trimEvidenceEdgePunctuation(text);
}

export function evidenceListedPhrase(text: string, category: GrammarCategory): string | null {
  return E.st.evidenceListedPhrase(text, category);
}

export function evidenceContainsPhrase(text: string, category: GrammarCategory): boolean {
  return E.st.evidenceContainsPhrase(text, category);
}

export function evidenceTextHasClosedCue(text: string, category?: GrammarCategory): boolean {
  return E.st.evidenceTextHasClosedCue(text, category);
}

export function evidenceTokensHaveCategoryCue(tokens: readonly Token[], category: GrammarCategory): boolean {
  return E.st.evidenceTokensHaveCategoryCue(tokens, category);
}

export function evidenceClauseHasCategoryCue(clause: ClauseView, category: GrammarCategory): boolean {
  return E.st.evidenceClauseHasCategoryCue(clause, category);
}

export function evidenceSentenceHasCategoryCue(sentence: SentenceView, category: GrammarCategory): boolean {
  return E.st.evidenceSentenceHasCategoryCue(sentence, category);
}

export function evidenceTokensHaveAnomalousCue(tokens: readonly Token[]): boolean {
  return E.st.evidenceTokensHaveAnomalousCue(tokens);
}

export function evidenceTokenInCategory(token: Token, category: GrammarCategory): boolean {
  return E.st.evidenceTokenInCategory(token, category);
}

export function evidenceTextHasCategoryToken(text: string, category: GrammarCategory): boolean {
  return E.st.evidenceTextHasCategoryToken(text, category);
}

export function evidenceClausePlainTokens(clause: ClauseView): Token[] {
  return E.st.evidenceClausePlainTokens(clause);
}

export function evidenceSentencePlainTokens(sentence: SentenceView): Token[] {
  return E.st.evidenceSentencePlainTokens(sentence);
}

export function evidenceSlotMatchesValue(slot: string, assertedValue: string | undefined, allowSchemaSuffix: boolean): boolean {
  return E.st.evidenceSlotMatchesValue(slot, assertedValue, allowSchemaSuffix);
}

export function evidenceClauseHasAnaphor(clause: ClauseView): boolean {
  return E.st.evidenceClauseHasAnaphor(clause);
}

export function evidenceSentenceHasAnaphor(sentence: SentenceView): boolean {
  return E.st.evidenceSentenceHasAnaphor(sentence);
}

export function evidenceDirectiveBareValueValid(slot: string): boolean {
  return E.st.evidenceDirectiveBareValueValid(slot);
}

export function evidenceChineseDirectiveSlotFromText(rawText: string): string | null {
  return E.st.evidenceChineseDirectiveSlotFromText(rawText);
}

export function evidenceChineseDirectiveSlotText(sentence: SentenceView): string | null {
  return E.st.evidenceChineseDirectiveSlotText(sentence);
}

export function evidenceEnglishDirectiveSlotText(sentence: SentenceView): string | null {
  return E.st.evidenceEnglishDirectiveSlotText(sentence);
}

export function evidenceDirectiveSlotText(sentence: SentenceView): string | null {
  return E.st.evidenceDirectiveSlotText(sentence);
}
