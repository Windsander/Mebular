// §5 Tokenizer/segmenter (U1 pack-driven adapter)
import { C, E } from './lexicon/engine-singleton.js';
import type { B1GrammarCategory } from './grammar.js';
const B1_VALUE_BLOCKED_CATEGORIES = Object.freeze([...C.cats('gluedBlockedCategories')]);
const B1_VALUE_BLOCKED_PHRASE_CATEGORIES = Object.freeze([...C.cats('gluedBlockedCategories')]);
const B1_GLUED_BLOCKED_CATEGORIES = Object.freeze([...C.cats('gluedBlockedCategories')]);
const B1_CANONICAL_CUES = Object.freeze([]);
// Module-private category/cue projections (not exported — matches baseline module-private const status; listed by role topConstNames check):
export type B1TokenKind = 'word' | 'cjk' | 'other-letter' | 'symbol' | 'punct';
export interface B1Token {
  raw: string;
  norm: string;
  start: number;
  end: number;
  kind: B1TokenKind;
  isValue: boolean;
}
interface B1CanonicalCueEntry {
  readonly categories: readonly B1GrammarCategory[];
  readonly singleCategories: readonly B1GrammarCategory[];
  readonly parts: readonly (readonly string[])[];
  readonly single: boolean;
}
interface B1TokenMeta {
  token: B1Token;
  folded: string;
  rawClean: string;
  atom: boolean;
  invisJoiner: boolean;
  visConnPunct: boolean;
  cueJoiner: boolean;
  invisible: boolean;
  hardBreak: boolean;
  isSlash: boolean;
  symbolPlain: boolean;
  spaceBefore: boolean;
  glueClosed?: boolean;
}
export interface B1ClosedCueMatch {
  startToken: number;
  endToken: number;
  offset: number;
  cue: string;
  categories: readonly B1GrammarCategory[];
  phrase: boolean;
  clean: boolean;
  anomalous: boolean;
}
export interface B1DelimiterScan {
  maxNesting: number;
  unclosed: boolean;
  unclosedOffset: number;
  overflow: boolean;
  overflowOffset: number;
}
export function normalizeB1PossessiveSpacing(input: string): string {
  return E.tok.normalizeB1PossessiveSpacing(input);
}

export function normalizeB1TokenNorm(raw: string): string {
  return E.tok.normalizeB1TokenNorm(raw);
}

export function isB1HanChar(ch: string): boolean {
  return E.tok.isB1HanChar(ch);
}

export function consumeB1LatinAtom(text: string, start: number): number {
  return E.tok.consumeB1LatinAtom(text, start);
}

export function consumeB1SymbolCluster(text: string, start: number): number {
  return E.tok.consumeB1SymbolCluster(text, start);
}

export function foldB1ClosedToken(norm: string): string {
  return E.tok.foldB1ClosedToken(norm);
}

export function foldB1SurfaceText(text: string): string {
  return E.tok.foldB1SurfaceText(text);
}

export function b1TextHasPossessiveCue(text: string): boolean {
  return E.tok.b1TextHasPossessiveCue(text);
}

export function tokenIsInflectedClosedVerb(norm: string, category?: B1GrammarCategory): boolean {
  return E.tok.tokenIsInflectedClosedVerb(norm, category);
}

export function tokenIsGerundClosedVerb(norm: string): boolean {
  return E.tok.tokenIsGerundClosedVerb(norm);
}

export function b1SpanFindClosedCue(
  tokens: readonly B1Token[], start: number, end: number, category?: B1GrammarCategory,
): B1ClosedCueMatch | null {
  return E.tok.b1SpanFindClosedCue(tokens, start, end, category) as B1ClosedCueMatch | null;
}

export function b1SpanHasClosedCue(
  tokens: readonly B1Token[], start: number, end: number, category?: B1GrammarCategory,
): boolean {
  return E.tok.b1SpanHasClosedCue(tokens, start, end, category);
}

export function b1SpanHasLeadingDetArticleGlue(tokens: readonly B1Token[], start: number, end: number): boolean {
  return E.tok.b1SpanHasLeadingDetArticleGlue(tokens, start, end);
}

export function isB1P2DbOpaqueAtomV3(value: string): boolean {
  return E.tok.isB1P2DbOpaqueAtomV3(value);
}

export function b1ValueTextHasBlockedStructure(value: string): boolean {
  return E.tok.b1ValueTextHasBlockedStructure(value);
}

export function tokenMatchesB1GluedCategory(token: B1Token, category: B1GrammarCategory): boolean {
  return E.tok.tokenMatchesB1GluedCategory(token, category);
}

export function tokenHasB1GluedClosedStructure(token: B1Token): boolean {
  return E.tok.tokenHasB1GluedClosedStructure(token);
}

export function markB1ValueOverlay(tokens: B1Token[], assertedValue: string | undefined): void {
  return E.tok.markB1ValueOverlay(tokens, assertedValue);
}

export function scanB1Delimiters(text: string): B1DelimiterScan {
  return E.tok.scanB1Delimiters(text);
}

export function tokenizeB1Capped(text: string): { tokens: B1Token[]; capped: boolean } {
  return E.tok.tokenizeB1Capped(text);
}
