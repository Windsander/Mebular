// §3 Window/Scope
// §6 Structure parser (U1 pack-driven adapter)
import { B1_DIRECTNESS_LIMITS } from './types.js';
import { E } from './lexicon/engine-singleton.js';
import type { B1GrammarCategory } from './grammar.js';
import type { B1Token } from './tokenizer.js';
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- module-private constant retained for role topConstNames compatibility pin
const B1_AUTH_CONTEXT_WINDOW_CHARS = B1_DIRECTNESS_LIMITS.windowCodeUnits;
export const B1_AUTH_CONTEXT_TRUNCATED_MARKER = E.st.B1_AUTH_CONTEXT_TRUNCATED_MARKER as string;
// B1_AUTH_CONTEXT_WINDOW_CHARS is module-private (not exported), matching baseline:
export interface B1LineFenceBlock {
  readonly start: number;
  readonly end: number;
  readonly closed: boolean;
}
export interface B1Span { text: string; start: number; end: number; }
export interface B1ClauseView extends B1Span {
  clauseId: string;
  tokens: B1Token[];
  valuePresent: boolean;
  capped: boolean;
}
export interface B1SentenceView extends B1Span {
  sentenceId: string;
  clauses: B1ClauseView[];
  valuePresent: boolean;
  capped: boolean;
}
export function b1ScanLineFences(text: string): B1LineFenceBlock[] {
  return E.st.b1ScanLineFences(text);
}

export function resolveQuoteContext(entry: {
  quote: string;
  quoteKind?: string;
  chunk?: { text: string };
  meta?: { spanStart?: number; spanEnd?: number };
}): string {
  return E.st.resolveQuoteContext(entry);
}

export function compactB1Normalized(text: string): string {
  return E.st.compactB1Normalized(text);
}

export function clauseContainsB1Value(text: string, assertedValue: string | undefined): boolean {
  return E.st.clauseContainsB1Value(text, assertedValue);
}

export function pushB1Span(out: B1Span[], text: string, rawStart: number, rawEnd: number): void {
  return E.st.pushB1Span(out, text, rawStart, rawEnd);
}

export function splitB1SentenceSpans(text: string): B1Span[] {
  return E.st.splitB1SentenceSpans(text);
}

export function splitB1ClauseSpans(sentence: B1Span): B1Span[] {
  return E.st.splitB1ClauseSpans(sentence);
}

export function buildB1ClauseView(span: B1Span, assertedValue: string | undefined, clauseId = 's0c0'): B1ClauseView {
  return E.st.buildB1ClauseView(span, assertedValue, clauseId);
}

export function buildB1SentenceView(sentence: B1Span, assertedValue: string | undefined, sentenceId = 's0'): B1SentenceView {
  return E.st.buildB1SentenceView(sentence, assertedValue, sentenceId);
}

export function b1SentenceSpansExceedCap(text: string): boolean {
  return E.st.b1SentenceSpansExceedCap(text);
}

export function parseB1Structure(text: string, assertedValue: string | undefined): B1SentenceView[] {
  return E.st.parseB1Structure(text, assertedValue);
}

export function trimB1EdgePunctuation(text: string): string {
  return E.st.trimB1EdgePunctuation(text);
}

export function b1ListedPhrase(text: string, category: B1GrammarCategory): string | null {
  return E.st.b1ListedPhrase(text, category);
}

export function b1ContainsPhrase(text: string, category: B1GrammarCategory): boolean {
  return E.st.b1ContainsPhrase(text, category);
}

export function b1TextHasClosedCue(text: string, category?: B1GrammarCategory): boolean {
  return E.st.b1TextHasClosedCue(text, category);
}

export function b1TokensHaveCategoryCue(tokens: readonly B1Token[], category: B1GrammarCategory): boolean {
  return E.st.b1TokensHaveCategoryCue(tokens, category);
}

export function b1ClauseHasCategoryCue(clause: B1ClauseView, category: B1GrammarCategory): boolean {
  return E.st.b1ClauseHasCategoryCue(clause, category);
}

export function b1SentenceHasCategoryCue(sentence: B1SentenceView, category: B1GrammarCategory): boolean {
  return E.st.b1SentenceHasCategoryCue(sentence, category);
}

export function b1TokensHaveAnomalousCue(tokens: readonly B1Token[]): boolean {
  return E.st.b1TokensHaveAnomalousCue(tokens);
}

export function b1TokenInCategory(token: B1Token, category: B1GrammarCategory): boolean {
  return E.st.b1TokenInCategory(token, category);
}

export function b1TextHasCategoryToken(text: string, category: B1GrammarCategory): boolean {
  return E.st.b1TextHasCategoryToken(text, category);
}

export function b1ClausePlainTokens(clause: B1ClauseView): B1Token[] {
  return E.st.b1ClausePlainTokens(clause);
}

export function b1SentencePlainTokens(sentence: B1SentenceView): B1Token[] {
  return E.st.b1SentencePlainTokens(sentence);
}

export function b1SlotMatchesValue(slot: string, assertedValue: string | undefined, allowSchemaSuffix: boolean): boolean {
  return E.st.b1SlotMatchesValue(slot, assertedValue, allowSchemaSuffix);
}

export function b1ClauseHasAnaphor(clause: B1ClauseView): boolean {
  return E.st.b1ClauseHasAnaphor(clause);
}

export function b1SentenceHasAnaphor(sentence: B1SentenceView): boolean {
  return E.st.b1SentenceHasAnaphor(sentence);
}

export function b1DirectiveBareValueValid(slot: string): boolean {
  return E.st.b1DirectiveBareValueValid(slot);
}

export function b1ChineseDirectiveSlotFromText(rawText: string): string | null {
  return E.st.b1ChineseDirectiveSlotFromText(rawText);
}

export function b1ChineseDirectiveSlotText(sentence: B1SentenceView): string | null {
  return E.st.b1ChineseDirectiveSlotText(sentence);
}

export function b1EnglishDirectiveSlotText(sentence: B1SentenceView): string | null {
  return E.st.b1EnglishDirectiveSlotText(sentence);
}

export function b1DirectiveSlotText(sentence: B1SentenceView): string | null {
  return E.st.b1DirectiveSlotText(sentence);
}
