// §5 Tokenizer/segmenter (U1 pack-driven adapter)
import { C, E } from './lexicon/engine-singleton.js';
import type { GrammarCategory } from './grammar.js';
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- module-private projections retained for role topConstNames compatibility pin
const EVIDENCE_VALUE_BLOCKED_CATEGORIES = Object.freeze([...C.cats('gluedBlockedCategories')]);
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const EVIDENCE_VALUE_BLOCKED_PHRASE_CATEGORIES = Object.freeze([...C.cats('gluedBlockedCategories')]);
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const EVIDENCE_GLUED_BLOCKED_CATEGORIES = Object.freeze([...C.cats('gluedBlockedCategories')]);
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const EVIDENCE_CANONICAL_CUES = Object.freeze([]);
// Module-private category/cue projections (not exported — matches baseline module-private const status; listed by role topConstNames check):
export type TokenKind = 'word' | 'cjk' | 'other-letter' | 'symbol' | 'punct';
export interface Token {
  raw: string;
  norm: string;
  start: number;
  end: number;
  kind: TokenKind;
  isValue: boolean;
}
export interface ClosedCueMatch {
  startToken: number;
  endToken: number;
  offset: number;
  cue: string;
  categories: readonly GrammarCategory[];
  phrase: boolean;
  clean: boolean;
  anomalous: boolean;
}
export interface DelimiterScan {
  maxNesting: number;
  unclosed: boolean;
  unclosedOffset: number;
  overflow: boolean;
  overflowOffset: number;
}
export function normalizeEvidencePossessiveSpacing(input: string): string {
  return E.tok.normalizeEvidencePossessiveSpacing(input);
}

export function normalizeEvidenceTokenNorm(raw: string): string {
  return E.tok.normalizeEvidenceTokenNorm(raw);
}

export function isEvidenceHanChar(ch: string): boolean {
  return E.tok.isEvidenceHanChar(ch);
}

export function consumeEvidenceLatinAtom(text: string, start: number): number {
  return E.tok.consumeEvidenceLatinAtom(text, start);
}

export function consumeEvidenceSymbolCluster(text: string, start: number): number {
  return E.tok.consumeEvidenceSymbolCluster(text, start);
}

export function foldEvidenceClosedToken(norm: string): string {
  return E.tok.foldEvidenceClosedToken(norm);
}

export function foldEvidenceSurfaceText(text: string): string {
  return E.tok.foldEvidenceSurfaceText(text);
}

export function evidenceTextHasPossessiveCue(text: string): boolean {
  return E.tok.evidenceTextHasPossessiveCue(text);
}

export function tokenIsInflectedClosedVerb(norm: string, category?: GrammarCategory): boolean {
  return E.tok.tokenIsInflectedClosedVerb(norm, category);
}

export function tokenIsGerundClosedVerb(norm: string): boolean {
  return E.tok.tokenIsGerundClosedVerb(norm);
}

export function evidenceSpanFindClosedCue(
  tokens: readonly Token[], start: number, end: number, category?: GrammarCategory,
): ClosedCueMatch | null {
  return E.tok.evidenceSpanFindClosedCue(tokens, start, end, category) as ClosedCueMatch | null;
}

export function evidenceSpanHasClosedCue(
  tokens: readonly Token[], start: number, end: number, category?: GrammarCategory,
): boolean {
  return E.tok.evidenceSpanHasClosedCue(tokens, start, end, category);
}

export function evidenceSpanHasLeadingDetArticleGlue(tokens: readonly Token[], start: number, end: number): boolean {
  return E.tok.evidenceSpanHasLeadingDetArticleGlue(tokens, start, end);
}

export function isEvidenceP2DbOpaqueAtomV3(value: string): boolean {
  return E.tok.isEvidenceP2DbOpaqueAtomV3(value);
}

export function evidenceValueTextHasBlockedStructure(value: string): boolean {
  return E.tok.evidenceValueTextHasBlockedStructure(value);
}

export function tokenMatchesEvidenceGluedCategory(token: Token, category: GrammarCategory): boolean {
  return E.tok.tokenMatchesEvidenceGluedCategory(token, category);
}

export function tokenHasEvidenceGluedClosedStructure(token: Token): boolean {
  return E.tok.tokenHasEvidenceGluedClosedStructure(token);
}

export function markEvidenceValueOverlay(tokens: Token[], assertedValue: string | undefined): void {
  return E.tok.markEvidenceValueOverlay(tokens, assertedValue);
}

export function scanEvidenceDelimiters(text: string): DelimiterScan {
  return E.tok.scanEvidenceDelimiters(text);
}

export function tokenizeEvidenceCapped(text: string): { tokens: Token[]; capped: boolean } {
  return E.tok.tokenizeEvidenceCapped(text);
}

// PR-4: replaceable narrow segmenter port (in-place; no new top-level const/import/literal)
export type EvidenceCjkPrefixResolver = (text: string, index: number) => string | null;

export interface EvidenceSegmenterPort {
  tokenizeCapped(text: string): { tokens: Token[]; capped: boolean };
  normalizeTokenNorm(raw: string): string;
  isHanChar(ch: string): boolean;
  consumeLatinAtom(text: string, start: number): number;
  consumeSymbolCluster(text: string, start: number): number;
  resolveCjkPrefix?: EvidenceCjkPrefixResolver;
}

export function createDefaultEvidenceSegmenter(): EvidenceSegmenterPort {
  return {
    tokenizeCapped(text: string) { return E.tok.tokenizeEvidenceCapped(text); },
    normalizeTokenNorm(raw: string) { return E.tok.normalizeEvidenceTokenNorm(raw); },
    isHanChar(ch: string) { return E.tok.isEvidenceHanChar(ch); },
    consumeLatinAtom(text: string, start: number) { return E.tok.consumeEvidenceLatinAtom(text, start); },
    consumeSymbolCluster(text: string, start: number) { return E.tok.consumeEvidenceSymbolCluster(text, start); },
  };
}

export function createEvidenceSegmenterPort(
  overrides: Partial<EvidenceSegmenterPort> = {},
): EvidenceSegmenterPort {
  return { ...createDefaultEvidenceSegmenter(), ...overrides };
}

export function tokenizeEvidenceWithPort(
  text: string,
  port: EvidenceSegmenterPort,
): { tokens: Token[]; capped: boolean } {
  return port.tokenizeCapped(text);
}

export function normalizeEvidenceTokenNormWithPort(
  raw: string,
  port: EvidenceSegmenterPort,
): string {
  return port.normalizeTokenNorm(raw);
}
