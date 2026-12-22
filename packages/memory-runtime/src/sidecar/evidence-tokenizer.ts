// §5 Tokenizer/segmenter: bounded linear tokenizer with UTF-16 offsets and value overlay.
import { normalizeB1 } from './normalization.js';
import { B1_DIRECTNESS_LIMITS } from './evidence-types.js';
import {
  b1GrammarIsClosedWord,
  b1GrammarList,
  b1GrammarLongestCjkPrefix,
  b1GrammarMaxCueLength,
  b1GrammarMaxCueTokens,
  b1GrammarMaxHintLength,
  isB1GrammarToken,
  type B1GrammarCategory,
} from './evidence-grammar.js';

export function normalizeB1PossessiveSpacing(input: string): string {
  return input.replace(/([\p{L}\p{M}\p{N}\p{Extended_Pictographic}\p{S}\p{Cf}])\s*['’]\s*s\b/gu, "$1's");
}

// Linear UTF-16 scan with original offsets; Latin
// atoms keep hyphens/digits/tech suffix, Han is character-level, emoji/ZWJ/
// symbols stay grapheme-safe, unknown scripts are kept as other-letter tokens.
export type B1TokenKind = 'word' | 'cjk' | 'other-letter' | 'symbol' | 'punct';
export interface B1Token {
  raw: string;
  norm: string;
  start: number;
  end: number;
  kind: B1TokenKind;
  isValue: boolean;
}

export function normalizeB1TokenNorm(raw: string): string {
  return normalizeB1(raw).toLowerCase().replace(/’/gu, "'");
}

export function isB1HanChar(ch: string): boolean {
  return /\p{Script=Han}/u.test(ch) && !/\p{Script=Hiragana}|\p{Script=Katakana}/u.test(ch);
}

export function consumeB1LatinAtom(text: string, start: number): number {
  let index = start;
  while (index < text.length) {
    const cp = text.codePointAt(index);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    if (/[\p{Script=Latin}\p{M}0-9\p{Nd}_'’+\-#]/u.test(ch)) { index += ch.length; continue; }
    if (ch === '.' && index + 1 < text.length
      && /[0-9]/u.test(text[index - 1] ?? '')
      && /[0-9]/u.test(text[index + 1] ?? '')) {
      index += 1;
      continue;
    }
    break;
  }
  return index;
}

export function consumeB1SymbolCluster(text: string, start: number): number {
  const first = text.codePointAt(start);
  if (first === undefined) return start + 1;
  let index = start + String.fromCodePoint(first).length;
  while (index < text.length) {
    const cp = text.codePointAt(index);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    if (ch === '\uFE0F' || ch === '\u200D' || ch === '\u20E3') {
      index += ch.length;
      if (ch === '\u200D' && index < text.length) {
        const next = text.codePointAt(index);
        if (next !== undefined) index += String.fromCodePoint(next).length;
      }
      continue;
    }
    if (/\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Component}/u.test(ch)) {
      index += ch.length;
      continue;
    }
    break;
  }
  return index;
}

const B1_VALUE_BLOCKED_CATEGORIES: readonly B1GrammarCategory[] = Object.freeze([
  'enConj', 'enConditional', 'zhConditional', 'zhReason', 'zhConj', 'enReason',
  'enNeg', 'zhNeg', 'enModal', 'zhModal', 'enPronOther', 'zhAnaphor',
  'enReportVerbs', 'enPerception', 'zhPerception', 'enHedge', 'zhHedge',
  'zhQuestion', 'zhHistory', 'enHistory', 'zhAttributionMarkers', 'zhAttributionPreps',
  'enAssertVerbs', 'zhAssertVerbs', 'zhAssertAux', 'enDirectiveVerb', 'enDirectiveFrame',
  'enCopula', 'schemaEn', 'schemaZh', 'enFirstPerson', 'zhFirstPerson',
  'enAdverbs', 'enAuxDo',
] as const);
const B1_VALUE_BLOCKED_PHRASE_CATEGORIES: readonly B1GrammarCategory[] = Object.freeze([
  'enHistory', 'enExternalPhrases', 'enDirectivePhrases',
] as const);
const B1_GLUED_BLOCKED_CATEGORIES: readonly B1GrammarCategory[] = Object.freeze([
  'enAdverbs', 'enAssertVerbs', 'enAttributionPreps', 'enAuxDo', 'enConditional', 'enConj',
  'enCopula', 'enDet', 'enDirectiveFrame', 'enDirectiveMarkers', 'enDirectivePhrases',
  'enDirectiveVerb', 'enExternalPhrases', 'enFirstPerson', 'enHedge', 'enHistory', 'enModal',
  'enNeg', 'enPerception', 'enPronOther', 'enReason', 'enReportVerbs', 'schemaEn', 'schemaZh',
  'zhAnaphor', 'zhAssertAux', 'zhAssertVerbs', 'zhAttributionMarkers', 'zhAttributionPreps',
  'zhConditional', 'zhConj', 'zhFirstPerson', 'zhHedge', 'zhHistory', 'zhModal', 'zhNeg',
  'zhPerception', 'zhQuestion', 'zhReason',
] as const);

interface B1CanonicalCueEntry {
  readonly categories: readonly B1GrammarCategory[];
  readonly parts: readonly (readonly string[])[];
}
const B1_CANONICAL_CUES: Readonly<Record<string, B1CanonicalCueEntry>> = (() => {
  const table: Record<string, { categories: B1GrammarCategory[]; parts: string[][] }> = Object.create(null);
  for (const category of B1_GLUED_BLOCKED_CATEGORIES) {
    for (const entry of b1GrammarList(category)) {
      const parts = entry.toLowerCase().split(/\s+/u).filter(Boolean).map((part) => foldB1ClosedToken(part));
      const cue = foldB1ClosedToken(entry);
      if (!cue) continue;
      const existing = table[cue];
      if (existing) {
        if (!existing.categories.includes(category)) existing.categories.push(category);
        if (!existing.parts.some((known) => known.length === parts.length && known.every((p, i) => p === parts[i]))) {
          existing.parts.push(parts);
        }
      } else {
        table[cue] = { categories: [category], parts: [parts] };
      }
    }
  }
  const frozen: Record<string, B1CanonicalCueEntry> = Object.create(null);
  for (const cue of Object.keys(table)) {
    const entry = table[cue]!;
    frozen[cue] = Object.freeze({
      categories: Object.freeze([...entry.categories]),
      parts: Object.freeze(entry.parts.map((parts) => Object.freeze([...parts]))),
    });
  }
  return Object.freeze(frozen);
})();

function nextNonPunctToken(tokens: readonly B1Token[], index: number, endBound: number): number {
  for (let cursor = index + 1; cursor < endBound; cursor += 1) {
    if (tokens[cursor]!.kind !== 'punct') return cursor;
  }
  return -1;
}
export function foldB1ClosedToken(norm: string): string {
  return norm
    .normalize('NFKC')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[\p{Cf}\u00AD\uFEFF]/gu, '')
    .replace(/[-_'’‘`.·・\u2010-\u2015\u2212]/gu, '')
    .replace(/\s+/gu, '')
    .toLowerCase();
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
function b1RawCleanupToken(raw: string): string {
  return raw.replace(/[\p{Cf}\u00AD\uFEFF]/gu, '').toLowerCase();
}
function b1DerivedCueCategories(folded: string, category?: B1GrammarCategory): readonly B1GrammarCategory[] | null {
  const inflected = tokenIsInflectedClosedVerb(folded);
  const gerund = tokenIsGerundClosedVerb(folded);
  if (!inflected && !gerund) return null;
  if (category) {
    if (category === 'enReportVerbs') return inflected ? [category] : null;
    if (category === 'enPerception') {
      return tokenIsInflectedClosedVerb(folded, 'enPerception') ? [category] : null;
    }
    if (category === 'enAssertVerbs' || category === 'enHedge' || category === 'enAuxDo'
      || category === 'enDirectiveVerb' || category === 'enDirectiveFrame') {
      const stemMatch = tokenIsInflectedClosedVerb(folded, category);
      const gerundMatch = category === 'enAssertVerbs' && gerund;
      return stemMatch || gerundMatch ? [category] : null;
    }
    return null;
  }
  return inflected
    ? ['enReportVerbs', 'enPerception', 'enAssertVerbs', 'enHedge', 'enAuxDo', 'enDirectiveVerb', 'enDirectiveFrame']
    : ['enAssertVerbs'];
}
function b1TokenIsCueJoiner(token: B1Token): boolean {
  if (token.kind === 'symbol') return tokenIsFormatOnlySymbol(token) || tokenIsJoinableZeroWidth(token);
  if (token.kind === 'punct') return foldB1ClosedToken(token.norm) === '';
  return false;
}
function b1SingleTokenCueClean(token: B1Token, canonical: string, entry: B1CanonicalCueEntry): boolean {
  const rawClean = b1RawCleanupToken(token.raw);
  if (rawClean !== canonical) return false;
  return entry.parts.some((parts) => parts.length === 1 && parts[0] === canonical);
}
function b1CueMatchIsClean(
  atomCanonicals: readonly string[],
  hadJoiner: boolean,
  hadRawNoise: boolean,
  entry: B1CanonicalCueEntry,
): boolean {
  if (hadJoiner || hadRawNoise) return false;
  return entry.parts.some((parts) => parts.length === atomCanonicals.length
    && parts.every((part, index) => part === atomCanonicals[index]));
}
function b1FillCueResult(
  startToken: number,
  endToken: number,
  tokens: readonly B1Token[],
  cue: string,
  categories: readonly B1GrammarCategory[],
  phrase: boolean,
  clean: boolean,
): B1ClosedCueMatch {
  return {
    startToken,
    endToken,
    offset: tokens[startToken]!.start,
    cue,
    categories,
    phrase,
    clean,
    anomalous: !clean,
  };
}
function b1MatchClosedCueStartingAt(
  tokens: readonly B1Token[],
  i: number,
  boundEnd: number,
  category: B1GrammarCategory | undefined,
  maxLen: number,
  maxTokens: number,
): B1ClosedCueMatch | null {
  const first = tokens[i]!;
  if (first.kind !== 'word' && first.kind !== 'cjk' && first.kind !== 'other-letter') return null;
  const firstCanonical = foldB1ClosedToken(first.norm);
  if (!firstCanonical || firstCanonical.length > maxLen) return null;
  let best: B1ClosedCueMatch | null = null;
  const singleEntry = B1_CANONICAL_CUES[firstCanonical];
  if (singleEntry && (!category || singleEntry.categories.includes(category))) {
    const clean = b1SingleTokenCueClean(first, firstCanonical, singleEntry);
    best = b1FillCueResult(i, i, tokens, firstCanonical, singleEntry.categories,
      singleEntry.parts.some((parts) => parts.length > 1), clean);
  }
  const derived = b1DerivedCueCategories(firstCanonical, category);
  if (derived) {
    const clean = b1RawCleanupToken(first.raw) === firstCanonical;
    best = b1FillCueResult(i, i, tokens, firstCanonical, derived, false, clean);
  }
  let acc = '';
  let atoms = 0;
  let hadJoiner = false;
  let hadRawNoise = false;
  const atomCanonicals: string[] = [];
  for (let j = i; j < boundEnd && j - i < maxTokens; j += 1) {
    const token = tokens[j]!;
    if (j > i && !(token.kind === 'word' || token.kind === 'cjk' || token.kind === 'other-letter')) {
      if (b1TokenIsCueJoiner(token)) {
        hadJoiner = true;
        continue;
      }
      break;
    }
    const canonical = foldB1ClosedToken(token.norm);
    if (!canonical) {
      hadJoiner = true;
      continue;
    }
    if (b1RawCleanupToken(token.raw) !== canonical) hadRawNoise = true;
    acc += canonical;
    atoms += 1;
    atomCanonicals.push(canonical);
    if (acc.length > maxLen) break;
    if (atoms >= 2) {
      const entry = B1_CANONICAL_CUES[acc];
      if (entry && (!category || entry.categories.includes(category))) {
        const clean = b1CueMatchIsClean(atomCanonicals, hadJoiner, hadRawNoise, entry);
        best = b1FillCueResult(i, j, tokens, acc, entry.categories,
          entry.parts.every((parts) => parts.length > 1), clean);
      } else {
        const derivedMulti = b1DerivedCueCategories(acc, category);
        if (derivedMulti) {
          const clean = !hadJoiner && !hadRawNoise && atomCanonicals.length === 1;
          best = b1FillCueResult(i, j, tokens, acc, derivedMulti, false, clean);
        }
      }
    }
  }
  return best;
}
export function b1SpanFindClosedCue(
  tokens: readonly B1Token[],
  start: number,
  end: number,
  category?: B1GrammarCategory,
): B1ClosedCueMatch | null {
  const maxLen = b1GrammarMaxCueLength();
  const maxTokens = b1GrammarMaxCueTokens();
  const boundStart = Math.max(0, start);
  const boundEnd = Math.min(tokens.length, end);
  for (let i = boundStart; i < boundEnd; i += 1) {
    const match = b1MatchClosedCueStartingAt(tokens, i, boundEnd, category, maxLen, maxTokens);
    if (match) return match;
  }
  return null;
}
export function b1SpanHasClosedCue(
  tokens: readonly B1Token[],
  start: number,
  end: number,
  category?: B1GrammarCategory,
): boolean {
  return b1SpanFindClosedCue(tokens, start, end, category) !== null;
}
function b1SpanStartsClosedCue(
  tokens: readonly B1Token[],
  index: number,
  endBound: number,
): B1ClosedCueMatch | null {
  const maxTokens = b1GrammarMaxCueTokens();
  const limit = Math.min(endBound, index + maxTokens);
  return b1MatchClosedCueStartingAt(tokens, index, limit, undefined,
    b1GrammarMaxCueLength(), maxTokens);
}
function b1CueBlocksValueAt(cue: B1ClosedCueMatch): boolean {
  if (cue.endToken > cue.startToken || cue.phrase) return true;
  return cue.categories.some((category) => B1_VALUE_BLOCKED_PHRASE_CATEGORIES.includes(category));
}
function foldedHasAnyClosedCue(folded: string, excludeDet = false): boolean {
  const entry = B1_CANONICAL_CUES[folded];
  if (entry && entry.categories.some((category) => !excludeDet || category !== 'enDet')) return true;
  return tokenIsInflectedClosedVerb(folded) || tokenIsGerundClosedVerb(folded);
}
export function foldB1SurfaceText(text: string): string {
  return text
    .normalize('NFKC')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[\p{Cf}\u00AD\uFEFF]/gu, '')
    .toLowerCase();
}
export function b1TextHasPossessiveCue(text: string): boolean {
  if (typeof text !== 'string' || (!text.includes("'") && !text.includes('’'))) return false;
  const cleaned = foldB1SurfaceText(text);
  return /['’]\s*s(?!\p{L})/u.test(cleaned);
}
export function tokenIsInflectedClosedVerb(norm: string, category?: B1GrammarCategory): boolean {
  const folded = foldB1ClosedToken(norm);
  if (folded.length < 3) return false;
  const stems: string[] = [];
  if (folded.endsWith('s')) stems.push(folded.slice(0, -1));
  if (folded.endsWith('es')) stems.push(folded.slice(0, -2));
  if (folded.endsWith('ed')) {
    const base = folded.slice(0, -2);
    stems.push(base, `${base}e`);
    if (base.length > 2 && base.at(-1) === base.at(-2)) stems.push(base.slice(0, -1));
  }
  if (folded.endsWith('d')) stems.push(folded.slice(0, -1));
  const categories: readonly B1GrammarCategory[] = category
    ? [category]
    : ['enAssertVerbs', 'enReportVerbs', 'enDirectiveVerb', 'enDirectiveFrame', 'enHedge', 'enPerception', 'enAuxDo'];
  for (const stem of stems) {
    for (const cat of categories) {
      if (isB1GrammarToken(cat, stem)) return true;
    }
  }
  return false;
}
export function tokenIsGerundClosedVerb(norm: string): boolean {
  const folded = foldB1ClosedToken(norm);
  if (!folded.endsWith('ing') || folded.length < 5) return false;
  const base = folded.slice(0, -3);
  const stems = [base, `${base}e`];
  if (base.length > 2 && base.at(-1) === base.at(-2)) stems.push(base.slice(0, -1));
  const categories: readonly B1GrammarCategory[] = [
    'enAssertVerbs', 'enReportVerbs', 'enPerception', 'enDirectiveVerb',
    'enDirectiveFrame', 'enHedge', 'enAuxDo',
  ];
  for (const stem of stems) {
    for (const category of categories) {
      if (isB1GrammarToken(category, stem)) return true;
    }
  }
  return false;
}
function tokenIsFormatOnlySymbol(token: B1Token): boolean {
  if (token.kind !== 'symbol') return false;
  return token.raw.replace(/[\p{Cf}\uFE0F]/gu, '').length === 0;
}
function tokenIsJoinableZeroWidth(token: B1Token): boolean {
  if (token.kind !== 'symbol') return false;
  return token.raw.length > 0 && token.raw.replace(/[\uFEFF\u200B\u2060]/gu, '').length === 0;
}
function isB1PathAtomToken(token: B1Token | undefined): boolean {
  return token !== undefined && (token.kind === 'word' || token.kind === 'cjk' || token.kind === 'other-letter');
}
function spanIsCompactSlashPath(tokens: readonly B1Token[], valueStart: number, endBound: number): boolean {
  if (endBound - valueStart < 3) return false;
  let sawSlash = false;
  for (let index = valueStart; index < endBound; index += 1) {
    const token = tokens[index]!;
    if (index > valueStart && token.start !== tokens[index - 1]!.end) return false;
    if (token.kind === 'punct') {
      if (token.raw !== '/' || index === valueStart || index + 1 >= endBound) return false;
      if (!isB1PathAtomToken(tokens[index - 1]) || !isB1PathAtomToken(tokens[index + 1])) return false;
      sawSlash = true;
      continue;
    }
    if (!isB1PathAtomToken(token)) return false;
  }
  return sawSlash;
}
function spanHasContentAtom(tokens: readonly B1Token[], valueStart: number, endBound: number): boolean {
  for (let index = valueStart; index < endBound; index += 1) {
    if (isB1PathAtomToken(tokens[index])) return true;
  }
  return false;
}
function spanIsSymbolNumericTag(tokens: readonly B1Token[], valueStart: number, endBound: number): boolean {
  let sawSymbol = false;
  let sawDigit = false;
  let expectDigit = false;
  for (let index = valueStart; index < endBound; index += 1) {
    const token = tokens[index]!;
    if (index > valueStart && token.start !== tokens[index - 1]!.end) return false;
    if (token.kind === 'symbol' && !tokenIsFormatOnlySymbol(token) && !tokenIsJoinableZeroWidth(token)) {
      if (expectDigit) return false;
      sawSymbol = true;
      continue;
    }
    if (token.kind === 'punct' && token.raw === '-') {
      if (!sawSymbol || expectDigit) return false;
      expectDigit = true;
      continue;
    }
    if (token.kind === 'word' && /^[0-9]+$/u.test(token.norm)) {
      if (!expectDigit) return false;
      sawDigit = true;
      expectDigit = false;
      continue;
    }
    return false;
  }
  return sawSymbol && sawDigit && !expectDigit;
}
function tokenIsValueConnector(tokens: readonly B1Token[], index: number, endBound: number, valueStart = 0): boolean {
  const token = tokens[index]!;
  if (token.kind !== 'punct' || index === 0 || index + 1 >= endBound) return false;
  const prev = tokens[index - 1]!;
  const next = tokens[index + 1]!;
  if (prev.end !== token.start || token.end !== next.start) return false;
  if (prev.kind === 'punct' || next.kind === 'punct') return false;
  if (token.raw === '/') return spanIsCompactSlashPath(tokens, valueStart, endBound);
  if (token.raw !== '-' && token.raw !== "'" && token.raw !== '’' && token.raw !== '.') return false;
  if (token.raw === '.') {
    return /[0-9]$/u.test(prev.raw) && /^[0-9]/u.test(next.raw);
  }
  return true;
}
function foldedIsAnyGluedClosedToken(folded: string): boolean {
  return foldedHasAnyClosedCue(folded);
}
function foldedSpanHasClosedStructure(combined: string, formatJoined: boolean, slashJoined: boolean): boolean {
  const maxLen = b1GrammarMaxHintLength();
  if (combined.length >= 2 && foldedHasAnyClosedCue(combined)) return true;
  if (slashJoined && !formatJoined) return false;
  const limit = Math.min(combined.length - 1, maxLen);
  for (let len = 2; len <= limit; len += 1) {
    const prefix = combined.slice(0, len);
    if (foldedHasAnyClosedCue(prefix, true)) return true;
    const suffix = combined.slice(combined.length - len);
    if (foldedHasAnyClosedCue(suffix, true)) return true;
  }
  return false;
}
function spanStartsFoldedClosedWord(
  tokens: readonly B1Token[],
  index: number,
  endBound: number,
  valueStart: number,
): boolean {
  const startKind = tokens[index]?.kind;
  if (startKind !== 'word' && startKind !== 'cjk' && startKind !== 'other-letter') return false;
  const firstToken = tokens[index]!;
  const firstFolded = foldB1ClosedToken(firstToken.norm);
  if (firstToken.kind === 'word' && firstFolded && isB1GrammarToken('enDet', firstFolded)) {
    let nextAtom: B1Token | undefined;
    for (let cursor = index + 1; cursor < endBound; cursor += 1) {
      const nextToken = tokens[cursor]!;
      if (nextToken.start !== tokens[cursor - 1]!.end) break;
      if (nextToken.kind === 'word' || nextToken.kind === 'cjk' || nextToken.kind === 'other-letter') {
        if (foldB1ClosedToken(nextToken.norm)) { nextAtom = nextToken; break; }
        continue;
      }
      if (b1TokenIsCueJoiner(nextToken)) continue;
      break;
    }
    if (nextAtom && /^\p{Lu}/u.test(nextAtom.raw)) return true;
  }
  let combined = '';
  let pieces = 0;
  let formatJoined = false;
  let slashJoined = false;
  for (let cursor = index; cursor < endBound && cursor - index <= 10; cursor += 1) {
    const token = tokens[cursor]!;
    if (cursor > index && token.start !== tokens[cursor - 1]!.end) break;
    if (token.kind === 'word' || token.kind === 'cjk' || token.kind === 'other-letter') {
      const piece = foldB1ClosedToken(token.norm);
      if (piece) {
        combined += piece;
        pieces += 1;
        if (pieces >= 2 && foldedSpanHasClosedStructure(combined, formatJoined, slashJoined)) return true;
        if (combined.length > 32) break;
      }
      continue;
    }
    if (token.kind === 'punct' && tokenIsValueConnector(tokens, cursor, endBound, valueStart)) {
      if (token.raw === '/') slashJoined = true;
      continue;
    }
    if (!tokenIsFormatOnlySymbol(token) && !tokenIsJoinableZeroWidth(token)) break;
    formatJoined = true;
  }
  return false;
}
export function b1SpanHasLeadingDetArticleGlue(tokens: readonly B1Token[], start: number, end: number): boolean {
  for (let index = start; index < end; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== 'word') continue;
    const folded = foldB1ClosedToken(token.norm);
    if (!folded || !isB1GrammarToken('enDet', folded)) continue;
    for (let cursor = index + 1; cursor < end; cursor += 1) {
      const next = tokens[cursor]!;
      if (next.start !== tokens[cursor - 1]!.end) break;
      if (next.kind === 'word' || next.kind === 'cjk' || next.kind === 'other-letter') {
        if (foldB1ClosedToken(next.norm) && /^\p{Lu}/u.test(next.raw)) return true;
        break;
      }
      if (b1TokenIsCueJoiner(next)) continue;
      break;
    }
  }
  return false;
}
function categoryUsesB1GlueVerbInflection(category: B1GrammarCategory): boolean {
  return category === 'enReportVerbs' || category === 'enPerception'
    || category === 'enAssertVerbs' || category === 'enHedge'
    || category === 'enAuxDo' || category === 'enDirectiveVerb' || category === 'enDirectiveFrame';
}
function b1GlueCandidates(token: B1Token): Array<{ text: string; weak: boolean }> {
  if (token.kind !== 'word') return [];
  const rawBase = token.raw
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[\u00AD\u200B-\u200F\u2060\uFEFF]/gu, '');
  const rawFolded = rawBase.toLowerCase();
  const chunks = rawBase.split(/[_\-'’.]+/u).filter(Boolean);
  const pieces: string[] = [];
  for (const chunk of chunks) {
    for (const piece of chunk.split(/(?<=[\p{Ll}\p{Nd}])(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u)) {
      if (piece) pieces.push(piece);
    }
  }
  const candidates: Array<{ text: string; weak: boolean }> = [];
  const splitOccurred = chunks.length > 1 || pieces.length > 1;
  const maxHintLength = b1GrammarMaxHintLength();
  if (splitOccurred) {
    for (const piece of pieces) candidates.push({ text: piece, weak: false });
  }
  for (const piece of pieces) {
    const limit = Math.min(piece.length - 1, maxHintLength);
    const hasUpper = piece !== piece.toLowerCase();
    const suffixMin = hasUpper ? 2 : 3;
    for (let len = suffixMin; len <= limit; len += 1) {
      candidates.push({ text: piece.slice(piece.length - len), weak: false });
    }
    if (!splitOccurred && !hasUpper) {
      for (let len = 3; len <= limit; len += 1) {
        candidates.push({ text: piece.slice(0, len), weak: true });
      }
    }
  }
  const foldedWhole = foldB1ClosedToken(token.norm);
  if (foldedWhole.length >= 2) {
    const hasUpper = rawBase !== rawFolded;
    const isTitle = /^\p{Lu}[\p{Ll}\p{Nd}]*$/u.test(rawBase);
    const foldedChunks = chunks.map((chunk) => foldB1ClosedToken(chunk));
    const chunkHasUpper = chunks.some((chunk) => chunk !== chunk.toLowerCase());
    if (splitOccurred && chunkHasUpper) {
      for (const foldedChunk of foldedChunks) {
        if (foldedChunk.length >= 2) candidates.push({ text: foldedChunk, weak: false });
      }
    }
    const edgeMin = splitOccurred || hasUpper ? 2 : 3;
    const prefixLimit = Math.min(foldedWhole.length - 1, maxHintLength);
    const hasSeparators = chunks.length > 1;
    const firstChunkFoldedLen = foldedChunks[0]?.length ?? 0;
    const lastChunkFoldedLen = foldedChunks[foldedChunks.length - 1]?.length ?? 0;
    const chunkCanonical = (chunk: string | undefined): boolean => chunk !== undefined
      && (chunk === chunk.toLowerCase() || /^\p{Lu}[\p{Ll}\p{Nd}]*$/u.test(chunk));
    if (!isTitle) {
      for (let len = edgeMin; len <= prefixLimit; len += 1) {
        if (hasSeparators && len <= firstChunkFoldedLen && chunkCanonical(chunks[0])) continue;
        candidates.push({ text: foldedWhole.slice(0, len), weak: !hasUpper && !splitOccurred });
      }
    }
    for (let len = edgeMin; len <= prefixLimit; len += 1) {
      if (hasSeparators && len <= lastChunkFoldedLen && chunkCanonical(chunks[chunks.length - 1])) continue;
      candidates.push({
        text: foldedWhole.slice(foldedWhole.length - len),
        weak: !hasUpper && !splitOccurred,
      });
    }
  }
  return candidates;
}
export function tokenMatchesB1GluedCategory(token: B1Token, category: B1GrammarCategory): boolean {
  if (b1GrammarIsClosedWord(foldB1ClosedToken(token.norm))) return false;
  const weakCategories: readonly B1GrammarCategory[] = ['enAuxDo', 'schemaEn'];
  for (const candidate of b1GlueCandidates(token)) {
    const folded = foldB1ClosedToken(candidate.text);
    if (candidate.weak && (weakCategories.includes(category)
      || (category === 'enModal' && folded.length <= 3))) continue;
    if (folded.length < 2) {
      if (category === 'enDet' && folded === 'a' && candidate.text.length === 1) return true;
      continue;
    }
    if (isB1GrammarToken(category, folded)) return true;
    if (categoryUsesB1GlueVerbInflection(category)
      && (tokenIsInflectedClosedVerb(candidate.text) || tokenIsGerundClosedVerb(candidate.text))) return true;
  }
  return false;
}
export function tokenHasB1GluedClosedStructure(token: B1Token): boolean {
  if (token.kind !== 'word') return false;
  const folded = foldB1ClosedToken(token.norm);
  if (b1GrammarIsClosedWord(folded)) {
    const rawBase = token.raw
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .replace(/[\u00AD\u200B-\u200F\u2060\uFEFF]/gu, '');
    const canonical = rawBase === folded || rawBase === folded.toUpperCase()
      || /^\p{Lu}[\p{Ll}\p{Nd}]*$/u.test(rawBase);
    return !canonical;
  }
  for (const candidate of b1GlueCandidates(token)) {
    const foldedCandidate = foldB1ClosedToken(candidate.text);
    if (candidate.weak && ((isB1GrammarToken('enModal', foldedCandidate) && foldedCandidate.length <= 3)
      || isB1GrammarToken('enAuxDo', foldedCandidate) || isB1GrammarToken('schemaEn', foldedCandidate))) continue;
    if (foldedCandidate.length < 2) {
      if (foldedCandidate === 'a' && candidate.text.length === 1) return true;
      continue;
    }
    if (foldedIsAnyGluedClosedToken(foldedCandidate)
      || tokenIsInflectedClosedVerb(candidate.text) || tokenIsGerundClosedVerb(candidate.text)) return true;
  }
  return false;
}
function tokenIsBlockedValueToken(tokens: readonly B1Token[], index: number, endBound: number, valueStart = 0): boolean {
  const token = tokens[index]!;
  if (token.kind === 'punct') return !tokenIsValueConnector(tokens, index, endBound, valueStart);
  if (token.kind === 'symbol') {
    if (tokenIsJoinableZeroWidth(token)) return false;
    if (tokenIsFormatOnlySymbol(token)) return true;
    if (/[\p{Nd}]/u.test(token.raw)) return true;
    if (/[\x21-\x2F\x3A-\x40\x5B-\x60\x7B-\x7E]/u.test(token.raw)) return true;
    return spanHasContentAtom(tokens, valueStart, endBound)
      && !spanIsSymbolNumericTag(tokens, valueStart, endBound);
  }
  if (token.kind !== 'word' && token.kind !== 'cjk' && token.kind !== 'other-letter') return true;
  const norm = token.norm;
  const folded = foldB1ClosedToken(norm);
  if (!folded) return true;
  const cue = b1SpanStartsClosedCue(tokens, index, endBound);
  if (cue && b1CueBlocksValueAt(cue)) return true;
  if (spanStartsFoldedClosedWord(tokens, index, endBound, valueStart)) return true;
  if (token.kind === 'word') {
    if (/['’]s$/u.test(norm) || /n't$/u.test(norm)) return true;
    if (tokenIsInflectedClosedVerb(folded) || tokenIsGerundClosedVerb(folded)) return true;
    if (isB1GrammarToken('enDet', folded)) return index !== valueStart;
    if (isB1GrammarToken('enAttributionPreps', folded)) {
      const nextIndex = nextNonPunctToken(tokens, index, endBound);
      if (nextIndex < 0) return true;
      const next = tokens[nextIndex]!;
      const nextFolded = next.kind === 'word' ? foldB1ClosedToken(next.norm) : next.norm;
      if (next.kind === 'word' && (isB1GrammarToken('enFirstPerson', nextFolded)
        || isB1GrammarToken('enPronOther', nextFolded)
        || isB1GrammarToken('enDet', nextFolded))) return true;
      if (next.kind === 'word' && !b1GrammarIsClosedWord(nextFolded)) return true;
      if (next.kind !== 'word') return true;
      return false;
    }
    if (isB1GrammarToken('enDirectiveMarkers', folded)) return true;
    if (isB1GrammarToken('enAuxDo', folded)) {
      // Narrow product-name exception: only closed aux after attribution prep "to"
      // (e.g. Microsoft To Do); every other aux/do form in a value is blocked.
      const prev = index > 0 ? tokens[index - 1] : undefined;
      if (prev?.kind === 'word' && foldB1ClosedToken(prev.norm) === 'to'
        && isB1GrammarToken('enAttributionPreps', 'to')) return false;
      return true;
    }
    if (tokenHasB1GluedClosedStructure(token)) return true;
  }
  for (const category of B1_VALUE_BLOCKED_CATEGORIES) {
    if (isB1GrammarToken(category, folded)) return true;
  }
  return false;
}
export function b1ValueTextHasBlockedStructure(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value.length > B1_DIRECTNESS_LIMITS.maxInputCodeUnits) return true;
  if (value.trim().length === 0) return false;
  if (b1TextHasPossessiveCue(value)) return true;
  const { tokens, capped } = tokenizeB1Capped(value);
  if (capped) return true;
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokenIsBlockedValueToken(tokens, index, tokens.length, 0)) return true;
  }
  return false;
}
export function markB1ValueOverlay(tokens: B1Token[], assertedValue: string | undefined): void {
  if (typeof assertedValue !== 'string' || assertedValue.length === 0) return;
  if (assertedValue.length > B1_DIRECTNESS_LIMITS.maxInputCodeUnits) return;
  if (assertedValue.trim().length === 0) return;
  if (b1TextHasPossessiveCue(assertedValue)) return;
  const valueCompact = normalizeB1(assertedValue).toLowerCase().replace(/\s+/gu, '');
  if (!valueCompact) return;
  for (let start = 0; start < tokens.length; start += 1) {
    let joined = '';
    for (let end = start; end < tokens.length; end += 1) {
      joined += tokens[end]!.norm.replace(/\s+/gu, '');
      if (joined === valueCompact) {
        let admissibleEnd = end;
        for (let cursor = start; cursor <= end; cursor += 1) {
          if (tokenIsBlockedValueToken(tokens, cursor, end + 1, start)) { admissibleEnd = cursor - 1; break; }
        }
        for (let mark = start; mark <= admissibleEnd; mark += 1) tokens[mark]!.isValue = true;
        start = end;
        break;
      }
      if (joined.length >= valueCompact.length) break;
    }
  }
}

export interface B1DelimiterScan {
  maxNesting: number;
  unclosed: boolean;
  unclosedOffset: number;
  overflow: boolean;
  overflowOffset: number;
}

function closingB1Delimiter(open: string): string | null {
  if (open === '(') return ')';
  if (open === '[') return ']';
  if (open === '{') return '}';
  if (open === '（') return '）';
  if (open === '【') return '】';
  if (open === '「') return '」';
  if (open === '『') return '』';
  if (open === '"') return '"';
  if (open === '“') return '”';
  return null;
}

function isB1OpeningDelimiter(ch: string): boolean {
  return closingB1Delimiter(ch) !== null;
}

/** Linear delimiter stack scan: unclosed or depth > maxNesting fails closed. */
export function scanB1Delimiters(text: string): B1DelimiterScan {
  const stack: string[] = [];
  let maxNesting = 0;
  let overflow = false;
  let overflowOffset = 0;
  let unclosedOffset = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!;
    if (ch === '”' || ch === ')' || ch === ']' || ch === '}' || ch === '）' || ch === '】' || ch === '」' || ch === '』') {
      const top = stack[stack.length - 1];
      if (top !== undefined && closingB1Delimiter(top) === ch) stack.pop();
      continue;
    }
    if (!isB1OpeningDelimiter(ch)) continue;
    stack.push(ch);
    if (stack.length > maxNesting) maxNesting = stack.length;
    if (stack.length > B1_DIRECTNESS_LIMITS.maxNesting && !overflow) {
      overflow = true;
      overflowOffset = index;
    }
    if (stack.length > B1_DIRECTNESS_LIMITS.maxNesting * 4) {
      // Bound pathological nesting input while remaining O(window).
      stack.length = B1_DIRECTNESS_LIMITS.maxNesting + 1;
    }
  }
  if (stack.length > 0 && !overflow) unclosedOffset = text.length;
  return { maxNesting, unclosed: stack.length > 0, unclosedOffset, overflow, overflowOffset };
}

export function tokenizeB1Capped(text: string): { tokens: B1Token[]; capped: boolean } {
  const tokens: B1Token[] = [];
  let index = 0;
  while (index < text.length) {
    if (tokens.length >= B1_DIRECTNESS_LIMITS.maxTokens) return { tokens, capped: true };
    const ch = text[index]!;
    if (/\s/u.test(ch) && ch !== '\uFEFF') { index += 1; continue; }
    const cp = text.codePointAt(index);
    const full = cp === undefined ? ch : String.fromCodePoint(cp);
    const start = index;
    if (isB1HanChar(full)) {
      const matched = b1GrammarLongestCjkPrefix(text, index);
      if (matched) {
        index += matched.length;
        tokens.push({ raw: matched, norm: normalizeB1TokenNorm(matched), start, end: index, kind: 'cjk', isValue: false });
      } else {
        index += full.length;
        tokens.push({ raw: full, norm: normalizeB1TokenNorm(full), start, end: index, kind: 'cjk', isValue: false });
      }
      continue;
    }
    if (/[\p{Script=Latin}0-9\p{Nd}]/u.test(full)) {
      index = consumeB1LatinAtom(text, index);
      const raw = text.slice(start, index);
      tokens.push({ raw, norm: normalizeB1TokenNorm(raw), start, end: index, kind: 'word', isValue: false });
      continue;
    }
    if (/\p{L}/u.test(full) || /\p{M}/u.test(full)) {
      index += full.length;
      while (index < text.length) {
        const next = text.codePointAt(index);
        const nextFull = next === undefined ? '' : String.fromCodePoint(next);
        if (!/\p{L}|\p{M}/u.test(nextFull) || isB1HanChar(nextFull) || /[A-Za-z]/.test(nextFull)) break;
        index += nextFull.length;
      }
      const raw = text.slice(start, index);
      tokens.push({ raw, norm: normalizeB1TokenNorm(raw), start, end: index, kind: 'other-letter', isValue: false });
      continue;
    }
    if (/[\p{Extended_Pictographic}\p{S}\p{Cf}\p{Regional_Indicator}]/u.test(full)) {
      index = consumeB1SymbolCluster(text, index);
      const raw = text.slice(start, index);
      tokens.push({ raw, norm: normalizeB1TokenNorm(raw), start, end: index, kind: 'symbol', isValue: false });
      continue;
    }
    index += full.length;
    tokens.push({ raw: full, norm: full, start, end: index, kind: 'punct', isValue: false });
  }
  return { tokens, capped: false };
}
