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
  return input.replace(/([\p{L}\p{M}\p{N}\p{Extended_Pictographic}\p{S}\p{Cf}])\s*['’\u02BC]\s*s\b/gu, "$1's");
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
  if (/^[\x21-\x7E]*$/u.test(raw)) return raw.toLowerCase();
  return normalizeB1(raw).toLowerCase().replace(/[’\u02BC]/gu, "'");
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
    if (/[\p{Script=Latin}\p{M}0-9\p{Nd}_'’\u02BC+\-#]/u.test(ch)) { index += ch.length; continue; }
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
interface B1TokenMeta {
  token: B1Token;
  folded: string;
  rawClean: string;
  formatOnly: boolean;
  zeroWidth: boolean;
  joiner: boolean;
  atom: boolean;
  invisible: boolean;
  glueClosed?: boolean;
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
  if (/^[\x20-\x7E]*$/u.test(norm)) return norm.toLowerCase().replace(/[_'`.\-\s]/gu, '');
  return norm
    .normalize('NFKD')
    .replace(/[\p{M}\p{Cf}\u00AD\uFEFF_'’‘`.·・\u02BC\u2010-\u2015\u2212\s-]/gu, '')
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
  const inflected = tokenIsInflectedFolded(folded);
  const gerund = tokenIsGerundFolded(folded);
  if (!inflected && !gerund) return null;
  if (category) {
    if (category === 'enReportVerbs') return inflected ? [category] : null;
    if (category === 'enPerception') {
      return tokenIsInflectedFolded(folded, 'enPerception') ? [category] : null;
    }
    if (category === 'enAssertVerbs' || category === 'enHedge' || category === 'enAuxDo'
      || category === 'enDirectiveVerb' || category === 'enDirectiveFrame') {
      const stemMatch = tokenIsInflectedFolded(folded, category);
      const gerundMatch = category === 'enAssertVerbs' && gerund;
      return stemMatch || gerundMatch ? [category] : null;
    }
    return null;
  }
  return inflected
    ? ['enReportVerbs', 'enPerception', 'enAssertVerbs', 'enHedge', 'enAuxDo', 'enDirectiveVerb', 'enDirectiveFrame']
    : ['enAssertVerbs'];
}
function buildB1TokenMeta(tokens: readonly B1Token[]): B1TokenMeta[] {
  return tokens.map((token) => {
    const folded = foldB1ClosedToken(token.norm);
    const rawClean = b1RawCleanupToken(token.raw);
    const formatOnly = tokenIsFormatOnlySymbol(token);
    const zeroWidth = tokenIsJoinableZeroWidth(token);
    const atom = (token.kind === 'word' || token.kind === 'cjk' || token.kind === 'other-letter')
      && folded.length > 0;
    const joiner = !atom && (formatOnly || zeroWidth || folded.length === 0);
    const invisible = joiner && token.kind !== 'punct';
    return { token, folded, rawClean, formatOnly, zeroWidth, joiner, atom, invisible };
  });
}
function b1SingleTokenCueClean(meta: B1TokenMeta, canonical: string, entry: B1CanonicalCueEntry): boolean {
  if (meta.rawClean !== canonical) return false;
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
  metas: readonly B1TokenMeta[],
  startToken: number,
  endToken: number,
  cue: string,
  categories: readonly B1GrammarCategory[],
  phrase: boolean,
  clean: boolean,
): B1ClosedCueMatch {
  return {
    startToken,
    endToken,
    offset: metas[startToken]!.token.start,
    cue,
    categories,
    phrase,
    clean,
    anomalous: !clean,
  };
}
function b1MatchClosedCueStartingAt(
  metas: readonly B1TokenMeta[],
  i: number,
  boundEnd: number,
  category: B1GrammarCategory | undefined,
  maxLen: number,
  maxAtoms: number,
): B1ClosedCueMatch | null {
  const first = metas[i]!;
  if (!first.atom) return null;
  const firstCanonical = first.folded;
  if (!firstCanonical || firstCanonical.length > maxLen) return null;
  let best: B1ClosedCueMatch | null = null;
  const singleEntry = B1_CANONICAL_CUES[firstCanonical];
  if (singleEntry && (!category || singleEntry.categories.includes(category))) {
    const clean = b1SingleTokenCueClean(first, firstCanonical, singleEntry);
    best = b1FillCueResult(metas, i, i, firstCanonical, singleEntry.categories,
      singleEntry.parts.some((parts) => parts.length > 1), clean);
  }
  const derived = b1DerivedCueCategories(firstCanonical, category);
  if (derived) {
    const clean = first.rawClean === firstCanonical;
    best = b1FillCueResult(metas, i, i, firstCanonical, derived, false, clean);
  }
  let acc = '';
  let atoms = 0;
  let hadJoiner = false;
  let hadRawNoise = false;
  let runInvisible = 0;
  let runAll = 0;
  let totalJoiners = 0;
  const atomCanonicals: string[] = [];
  for (let j = i; j < boundEnd; j += 1) {
    const meta = metas[j]!;
    if (!meta.atom) {
      if (!meta.joiner) break;
      totalJoiners += 1;
      runAll += 1;
      if (meta.invisible) runInvisible += 1;
      if (runInvisible > 4 || runAll > 8 || totalJoiners > 2 * maxAtoms) {
        return b1FillCueResult(metas, i, j - 1, acc, B1_GLUED_BLOCKED_CATEGORIES, true, false);
      }
      hadJoiner = true;
      continue;
    }
    if (atoms + 1 > maxAtoms) break;
    runInvisible = 0;
    runAll = 0;
    const canonical = meta.folded;
    acc += canonical;
    atoms += 1;
    atomCanonicals.push(canonical);
    if (meta.rawClean !== canonical) hadRawNoise = true;
    if (acc.length > maxLen) break;
    if (atoms >= 2) {
      const entry = B1_CANONICAL_CUES[acc];
      if (entry && (!category || entry.categories.includes(category))) {
        const clean = b1CueMatchIsClean(atomCanonicals, hadJoiner, hadRawNoise, entry);
        best = b1FillCueResult(metas, i, j, acc, entry.categories,
          entry.parts.every((parts) => parts.length > 1), clean);
      } else {
        const derivedMulti = b1DerivedCueCategories(acc, category);
        if (derivedMulti) {
          const clean = !hadJoiner && !hadRawNoise && atomCanonicals.length === 1;
          best = b1FillCueResult(metas, i, j, acc, derivedMulti, false, clean);
        }
      }
    }
  }
  return best;
}
function b1SpanFindClosedCueWithMeta(
  metas: readonly B1TokenMeta[],
  start: number,
  end: number,
  category?: B1GrammarCategory,
): B1ClosedCueMatch | null {
  const maxLen = b1GrammarMaxCueLength();
  const maxTokens = b1GrammarMaxCueTokens();
  const prefixes = category
    ? b1GrammarList(category).map((entry) => foldB1ClosedToken(entry))
    : null;
  const boundStart = Math.max(0, start);
  const boundEnd = Math.min(metas.length, end);
  for (let i = boundStart; i < boundEnd; i += 1) {
    const meta = metas[i]!;
    if (!meta.atom) {
      if (!meta.joiner) continue;
      let runInvisible = 0;
      let runAll = 0;
      let totalJoiners = 0;
      for (let j = i; j < boundEnd; j += 1) {
        const current = metas[j]!;
        if (!current.joiner) break;
        totalJoiners += 1;
        runAll += 1;
        if (current.invisible) runInvisible += 1;
        if (runInvisible > 4 || runAll > 8 || totalJoiners > 2 * maxTokens) {
          return b1FillCueResult(metas, i, j - 1, '', B1_GLUED_BLOCKED_CATEGORIES, true, false);
        }
      }
      continue;
    }
    if (prefixes && !tokenIsInflectedFolded(meta.folded) && !tokenIsGerundFolded(meta.folded)
      && !prefixes.some((prefix) => prefix.startsWith(meta.folded))) continue;
    const match = b1MatchClosedCueStartingAt(metas, i, boundEnd, category, maxLen, maxTokens);
    if (match) return match;
  }
  return null;
}
export function b1SpanFindClosedCue(
  tokens: readonly B1Token[],
  start: number,
  end: number,
  category?: B1GrammarCategory,
): B1ClosedCueMatch | null {
  return b1SpanFindClosedCueWithMeta(buildB1TokenMeta(tokens), start, end, category);
}
export function b1SpanHasClosedCue(
  tokens: readonly B1Token[],
  start: number,
  end: number,
  category?: B1GrammarCategory,
): boolean {
  return b1SpanFindClosedCueWithMeta(buildB1TokenMeta(tokens), start, end, category) !== null;
}
function b1SpanStartsClosedCue(
  metas: readonly B1TokenMeta[],
  index: number,
  endBound: number,
): B1ClosedCueMatch | null {
  return b1MatchClosedCueStartingAt(metas, index, endBound, undefined,
    b1GrammarMaxCueLength(), b1GrammarMaxCueTokens());
}
function b1CueBlocksValueAt(cue: B1ClosedCueMatch): boolean {
  if (cue.endToken > cue.startToken || cue.phrase) return true;
  return cue.categories.some((category) => B1_VALUE_BLOCKED_PHRASE_CATEGORIES.includes(category));
}
function foldedHasAnyClosedCue(folded: string, excludeDet = false): boolean {
  const entry = B1_CANONICAL_CUES[folded];
  if (entry && entry.categories.some((category) => !excludeDet || category !== 'enDet')) return true;
  return tokenIsInflectedFolded(folded) || tokenIsGerundFolded(folded);
}
export function foldB1SurfaceText(text: string): string {
  return text
    .normalize('NFKC')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[\p{Cf}\u00AD\uFEFF]/gu, '')
    .replace(/\u02BC/gu, "'")
    .toLowerCase();
}
export function b1TextHasPossessiveCue(text: string): boolean {
  if (typeof text !== 'string' || (!text.includes("'") && !text.includes('’') && !text.includes('\u02BC'))) return false;
  const cleaned = foldB1SurfaceText(text);
  return /['’]\s*s(?!\p{L})/u.test(cleaned);
}
function tokenIsInflectedFolded(folded: string, category?: B1GrammarCategory): boolean {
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
export function tokenIsInflectedClosedVerb(norm: string, category?: B1GrammarCategory): boolean { return tokenIsInflectedFolded(foldB1ClosedToken(norm), category); }
function tokenIsGerundFolded(folded: string): boolean {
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
export function tokenIsGerundClosedVerb(norm: string): boolean { return tokenIsGerundFolded(foldB1ClosedToken(norm)); }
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
function b1LeadingDetGlueAt(
  metas: readonly B1TokenMeta[],
  index: number,
  endBound: number,
): boolean {
  const meta = metas[index]!;
  if (meta.token.kind !== 'word' || !meta.atom || !isB1GrammarToken('enDet', meta.folded)) return false;
  let runInvisible = 0;
  let runAll = 0;
  let totalJoiners = 0;
  for (let cursor = index + 1; cursor < endBound; cursor += 1) {
    const next = metas[cursor]!;
    if (next.token.start !== metas[cursor - 1]!.token.end) break;
    if (next.atom) return /^\p{Lu}/u.test(next.token.raw);
    if (!next.joiner) break;
    totalJoiners += 1;
    runAll += 1;
    if (next.invisible) runInvisible += 1;
    if (runInvisible > 4 || runAll > 8 || totalJoiners > 2 * b1GrammarMaxCueTokens()) return true;
  }
  return false;
}
function spanStartsFoldedClosedWord(
  tokens: readonly B1Token[],
  metas: readonly B1TokenMeta[],
  index: number,
  endBound: number,
  valueStart: number,
): boolean {
  const startMeta = metas[index];
  if (!startMeta?.atom) return false;
  if (startMeta.token.kind === 'word' && isB1GrammarToken('enDet', startMeta.folded)
    && b1LeadingDetGlueAt(metas, index, endBound)) return true;
  const maxTokens = b1GrammarMaxCueTokens();
  let combined = '';
  let pieces = 0;
  let formatJoined = false;
  let slashJoined = false;
  let runInvisible = 0;
  let runAll = 0;
  let totalJoiners = 0;
  for (let cursor = index; cursor < endBound; cursor += 1) {
    const meta = metas[cursor]!;
    if (cursor > index && meta.token.start !== metas[cursor - 1]!.token.end) break;
    if (meta.atom) {
      if (pieces + 1 > maxTokens) break;
      pieces += 1;
      runInvisible = 0;
      runAll = 0;
      combined += meta.folded;
      if (pieces >= 2 && foldedSpanHasClosedStructure(combined, formatJoined, slashJoined)) return true;
      if (combined.length > 32) break;
      continue;
    }
    if (!meta.joiner) break;
    totalJoiners += 1;
    runAll += 1;
    if (meta.invisible) runInvisible += 1;
    if (runInvisible > 4 || runAll > 8 || totalJoiners > 2 * maxTokens) return true;
    const isConnector = meta.token.kind === 'punct'
      && tokenIsValueConnector(tokens, cursor, endBound, valueStart);
    if (isConnector) {
      if (meta.token.raw === '/') slashJoined = true;
      continue;
    }
    if (meta.token.kind !== 'punct') formatJoined = true;
  }
  return false;
}
export function b1SpanHasLeadingDetArticleGlue(tokens: readonly B1Token[], start: number, end: number): boolean {
  const metas = buildB1TokenMeta(tokens);
  const boundStart = Math.max(0, start);
  const boundEnd = Math.min(tokens.length, end);
  for (let index = boundStart; index < boundEnd; index += 1) {
    if (b1LeadingDetGlueAt(metas, index, boundEnd)) return true;
  }
  return false;
}
function categoryUsesB1GlueVerbInflection(category: B1GrammarCategory): boolean {
  return category === 'enReportVerbs' || category === 'enPerception'
    || category === 'enAssertVerbs' || category === 'enHedge'
    || category === 'enAuxDo' || category === 'enDirectiveVerb' || category === 'enDirectiveFrame';
}
function b1GlueCandidates(token: B1Token): Array<{ text: string; folded: string; weak: boolean }> {
  if (token.kind !== 'word') return [];
  if (token.raw.length <= 2 && token.raw === token.raw.toLowerCase()
    && !/[_\-.'’\u02BC]/u.test(token.raw)) return [];
  const rawBase = token.raw
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[\u00AD\u200B-\u200F\u2060\uFEFF\u02BC]/gu, '');
  const chunks = rawBase.split(/[_\-'’.\u02BC]+/u).filter(Boolean);
  const pieces: string[] = [];
  for (const chunk of chunks) {
    for (const piece of chunk.split(/(?<=[\p{Ll}\p{Nd}])(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u)) {
      if (piece) pieces.push(piece);
    }
  }
  const splitOccurred = chunks.length > 1 || pieces.length > 1;
  const candidates: Array<{ text: string; folded: string; weak: boolean }> = [];
  const push = (text: string, weak: boolean): void => {
    candidates.push({ text, weak, folded: foldB1ClosedToken(text) });
  };
  const foldedWhole = foldB1ClosedToken(token.norm);
  if (splitOccurred) {
    for (const piece of pieces) push(piece, false);
    if (foldedWhole.length < 3) return candidates;
    const edgeMax = Math.min(foldedWhole.length - 3, b1GrammarMaxHintLength());
    if (edgeMax < 3) return candidates;
    const hasSeparators = chunks.length > 1;
    const foldedChunks = chunks.map((chunk) => foldB1ClosedToken(chunk));
    const firstLen = foldedChunks[0]?.length ?? 0;
    const lastLen = foldedChunks[foldedChunks.length - 1]?.length ?? 0;
    const canonical = (chunk: string | undefined): boolean => chunk !== undefined
      && (chunk === chunk.toLowerCase() || /^\p{Lu}[\p{Ll}\p{Nd}]*$/u.test(chunk));
    for (let len = 3; len <= edgeMax; len += 1) {
      if (!(hasSeparators && len <= firstLen && canonical(chunks[0]))) {
        push(foldedWhole.slice(0, len), true);
      }
      if (!(hasSeparators && len <= lastLen && canonical(chunks[chunks.length - 1]))) {
        push(foldedWhole.slice(foldedWhole.length - len), true);
      }
    }
    return candidates;
  }
  if (foldedWhole.length < 3) return candidates;
  const isTitle = /^\p{Lu}[\p{Ll}\p{Nd}]*$/u.test(rawBase);
  if (isTitle) {
    const edgeMax = Math.min(foldedWhole.length - 3, b1GrammarMaxHintLength());
    for (let len = 3; len <= edgeMax; len += 1) {
      push(foldedWhole.slice(foldedWhole.length - len), true);
    }
    return candidates;
  }
  const limit = Math.min(foldedWhole.length - 1, b1GrammarMaxHintLength());
  for (let len = 3; len <= limit; len += 1) {
    push(foldedWhole.slice(0, len), true);
    push(foldedWhole.slice(foldedWhole.length - len), false);
  }
  return candidates;
}
export function tokenMatchesB1GluedCategory(token: B1Token, category: B1GrammarCategory): boolean {
  if (token.raw.length <= 2 && token.raw === token.raw.toLowerCase()
    && !/[_\-.'’\u02BC]/u.test(token.raw)) return false;
  if (b1GrammarIsClosedWord(foldB1ClosedToken(token.norm))) return false;
  const weakCategories: readonly B1GrammarCategory[] = ['enAuxDo', 'schemaEn'];
  for (const candidate of b1GlueCandidates(token)) {
    if (candidate.weak && (weakCategories.includes(category)
      || (category === 'enModal' && candidate.folded.length <= 3))) continue;
    if (candidate.folded.length < 2) {
      if (category === 'enDet' && candidate.folded === 'a' && candidate.text.length === 1) return true;
      continue;
    }
    if (isB1GrammarToken(category, candidate.folded)) return true;
    if (categoryUsesB1GlueVerbInflection(category)
      && (tokenIsInflectedFolded(candidate.folded) || tokenIsGerundFolded(candidate.folded))) return true;
  }
  return false;
}
export function tokenHasB1GluedClosedStructure(token: B1Token): boolean {
  if (token.kind !== 'word') return false;
  if (token.raw.length <= 2 && token.raw === token.raw.toLowerCase()
    && !/[_\-.'’\u02BC]/u.test(token.raw)) return false;
  const folded = foldB1ClosedToken(token.norm);
  if (b1GrammarIsClosedWord(folded)) {
    const rawBase = token.raw
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .replace(/[\u00AD\u200B-\u200F\u2060\uFEFF\u02BC]/gu, '');
    const canonical = rawBase === folded || rawBase === folded.toUpperCase()
      || /^\p{Lu}[\p{Ll}\p{Nd}]*$/u.test(rawBase);
    return !canonical;
  }
  for (const candidate of b1GlueCandidates(token)) {
    if (candidate.weak && ((isB1GrammarToken('enModal', candidate.folded) && candidate.folded.length <= 3)
      || isB1GrammarToken('enAuxDo', candidate.folded) || isB1GrammarToken('schemaEn', candidate.folded))) continue;
    if (candidate.folded.length < 2) {
      if (candidate.folded === 'a' && candidate.text.length === 1) return true;
      continue;
    }
    if (foldedHasAnyClosedCue(candidate.folded)
      || tokenIsInflectedFolded(candidate.folded) || tokenIsGerundFolded(candidate.folded)) return true;
  }
  return false;
}
function b1JoinerRunOverBudget(
  metas: readonly B1TokenMeta[],
  start: number,
  endBound: number,
): boolean {
  let runInvisible = 0;
  let runAll = 0;
  let totalJoiners = 0;
  for (let cursor = start; cursor < endBound; cursor += 1) {
    const meta = metas[cursor]!;
    if (!meta.joiner) break;
    totalJoiners += 1;
    runAll += 1;
    if (meta.invisible) runInvisible += 1;
    if (runInvisible > 4 || runAll > 8 || totalJoiners > 2 * b1GrammarMaxCueTokens()) return true;
  }
  return false;
}
function tokenIsBlockedValueToken(
  tokens: readonly B1Token[],
  metas: readonly B1TokenMeta[],
  index: number,
  endBound: number,
  valueStart = 0,
): boolean {
  const meta = metas[index]!;
  const token = meta.token;
  if (meta.joiner && b1JoinerRunOverBudget(metas, index, endBound)) return true;
  if (token.kind === 'punct') return !tokenIsValueConnector(tokens, index, endBound, valueStart);
  if (token.kind === 'symbol') {
    if (meta.zeroWidth) return false;
    if (meta.formatOnly) return true;
    if (/[\p{Nd}]/u.test(token.raw)) return true;
    if (/[\x21-\x2F\x3A-\x40\x5B-\x60\x7B-\x7E]/u.test(token.raw)) return true;
    return spanHasContentAtom(tokens, valueStart, endBound)
      && !spanIsSymbolNumericTag(tokens, valueStart, endBound);
  }
  if (!meta.atom) return true;
  const norm = token.norm;
  const folded = meta.folded;
  const cue = b1SpanStartsClosedCue(metas, index, endBound);
  if (cue && b1CueBlocksValueAt(cue)) return true;
  if (spanStartsFoldedClosedWord(tokens, metas, index, endBound, valueStart)) return true;
  if (token.kind === 'word') {
    if (/['’\u02BC]s$/u.test(norm) || /n't$/u.test(norm)) return true;
    if (tokenIsInflectedFolded(folded) || tokenIsGerundFolded(folded)) return true;
    if (isB1GrammarToken('enDet', folded)) return index !== valueStart;
    if (isB1GrammarToken('enAttributionPreps', folded)) {
      const nextIndex = nextNonPunctToken(tokens, index, endBound);
      if (nextIndex < 0) return true;
      const next = tokens[nextIndex]!;
      const nextFolded = next.kind === 'word' ? metas[nextIndex]!.folded : next.norm;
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
      const prev = index > 0 ? metas[index - 1] : undefined;
      if (prev?.token.kind === 'word' && prev.folded === 'to'
        && isB1GrammarToken('enAttributionPreps', 'to')) return false;
      return true;
    }
    meta.glueClosed ??= tokenHasB1GluedClosedStructure(token);
    if (meta.glueClosed) return true;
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
  const metas = buildB1TokenMeta(tokens);
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokenIsBlockedValueToken(tokens, metas, index, tokens.length, 0)) return true;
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
  const metas = buildB1TokenMeta(tokens);
  const compactNorms = tokens.map((token) => token.norm.replace(/\s+/gu, ''));
  for (let start = 0; start < tokens.length; start += 1) {
    let joined = '';
    for (let end = start; end < tokens.length; end += 1) {
      joined += compactNorms[end]!;
      if (joined === valueCompact) {
        let admissibleEnd = end;
        for (let cursor = start; cursor <= end; cursor += 1) {
          if (tokenIsBlockedValueToken(tokens, metas, cursor, end + 1, start)) {
            admissibleEnd = cursor - 1;
            break;
          }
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
    if (/[\p{Script=Latin}0-9\p{Nd}\u02BC]/u.test(full)) {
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
