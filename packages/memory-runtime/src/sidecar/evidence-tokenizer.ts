// §5 Tokenizer/segmenter: canonical stream, closed-cue scanner and positive value shape.
// Single pure implementation; original UTF-16 offsets preserved on every token.
import { normalizeB1 } from './normalization.js';
import { B1_DIRECTNESS_LIMITS } from './evidence-types.js';
import {
  b1GrammarIsLeadingArticle,
  b1GrammarList,
  b1GrammarLongestCjkPrefix,
  b1GrammarMaxCueLength,
  b1GrammarMaxCueTokens,
  isB1GrammarToken,
  type B1GrammarCategory,
} from './evidence-grammar.js';

export function normalizeB1PossessiveSpacing(input: string): string {
  return input.replace(/([\p{L}\p{M}\p{N}\p{Extended_Pictographic}\p{S}\p{Cf}])\s*['’‘\u02bc\u2032]\s*s\b/gu, "$1's");
}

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
  return normalizeB1(raw).toLowerCase().replace(/[’‘\u02bc\u2032]/gu, "'");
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
    if (/[\p{Script=Latin}\p{M}0-9\p{Nd}_'’‘\u02bc\u2032+\-\uFF0D#]/u.test(ch)) { index += ch.length; continue; }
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
  const base = text.slice(start, index);
  if (/\p{Regional_Indicator}/u.test(base)) {
    if (index < text.length && /\p{Regional_Indicator}/u.test(String.fromCodePoint(text.codePointAt(index) ?? 0))) {
      index += String.fromCodePoint(text.codePointAt(index) ?? 0).length;
    }
    return index;
  }
  while (index < text.length) {
    const cp = text.codePointAt(index);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    if (ch === '\uFE0F' || ch === '\uFE0E' || ch === '\u20E3' || (/\p{Emoji_Modifier}/u.test(ch))) { index += ch.length; continue; }
    if (ch === '\u200D' && index + 1 < text.length) {
      const nextCp = text.codePointAt(index + 1);
      if (nextCp !== undefined && /\p{Extended_Pictographic}/u.test(String.fromCodePoint(nextCp))) {
        index += 1 + String.fromCodePoint(nextCp).length;
        continue;
      }
    }
    break;
  }
  return index;
}

// Retained declarations for static top-level name pin only; closure predicates below never read these two arrays.
/* eslint-disable @typescript-eslint/no-unused-vars */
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
/* eslint-enable @typescript-eslint/no-unused-vars */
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
  readonly singleCategories: readonly B1GrammarCategory[];
  readonly parts: readonly (readonly string[])[];
  readonly single: boolean;
}

const B1_CANONICAL_CUES: Readonly<Record<string, B1CanonicalCueEntry>> = (() => {
  const table: Record<string, { categories: B1GrammarCategory[]; singleCategories: B1GrammarCategory[]; parts: string[][]; single: boolean }> = Object.create(null);
  for (const category of B1_GLUED_BLOCKED_CATEGORIES) {
    for (const entry of b1GrammarList(category)) {
      const parts = entry.split(/\s+/u).filter(Boolean).map((part) => foldB1ClosedToken(part));
      const cue = foldB1ClosedToken(entry);
      if (!cue) continue;
      const existing = table[cue];
      const isSinglePart = parts.length === 1;
      if (existing) {
        if (!existing.categories.includes(category)) existing.categories.push(category);
        if (isSinglePart && !existing.singleCategories.includes(category)) existing.singleCategories.push(category);
        existing.single = existing.single || isSinglePart;
        if (!existing.parts.some((known) => known.length === parts.length && known.every((p, i) => p === parts[i]))) {
          existing.parts.push(parts);
        }
      } else {
        table[cue] = {
          categories: [category],
          singleCategories: isSinglePart ? [category] : [],
          parts: [parts],
          single: isSinglePart,
        };
      }
    }
  }
  const frozen: Record<string, B1CanonicalCueEntry> = Object.create(null);
  for (const cue of Object.keys(table)) {
    const entry = table[cue]!;
    frozen[cue] = Object.freeze({
      categories: Object.freeze([...entry.categories]),
      singleCategories: Object.freeze([...entry.singleCategories]),
      parts: Object.freeze(entry.parts.map((parts) => Object.freeze([...parts]))),
      single: entry.single,
    });
  }
  return Object.freeze(frozen);
})();

export function foldB1ClosedToken(norm: string): string {
  if (/^[\x20-\x7E]*$/u.test(norm)) return norm.toLowerCase().replace(/[_'`.\-\s]/gu, '');
  return norm
    .normalize('NFKC')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\p{M}\p{Cf}\uFE0E\uFE0F_'’‘`.\u02bc\u2032·・\-\u2010-\u2015\u2212\s]/gu, '');
}

function foldB1SurfaceForPossessive(text: string): string {
  return text.normalize('NFKC').normalize('NFKD').toLowerCase()
    .replace(/[\p{M}\p{Cf}\uFE0E\uFE0F]/gu, '')
    .replace(/[’‘`´\u02bc\u2032]/gu, "'");
}

export function foldB1SurfaceText(text: string): string {
  return foldB1SurfaceForPossessive(text).replace(/'/gu, "'");
}

export function b1TextHasPossessiveCue(text: string): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  if (!/['’‘\u02bc\u2032`]/u.test(text)) return false;
  const cleaned = foldB1SurfaceForPossessive(text);
  return /'\s*s(?![\p{L}\p{N}])/u.test(cleaned) || /n'\s*t(?!\p{L})/u.test(cleaned);
}

function isB1InflectableVerbCategory(category: B1GrammarCategory): boolean {
  return category === 'enAssertVerbs' || category === 'enReportVerbs' || category === 'enDirectiveVerb'
    || category === 'enDirectiveFrame' || category === 'enHedge' || category === 'enPerception' || category === 'enAuxDo';
}

function tokenIsInflectedFolded(folded: string, category?: B1GrammarCategory): boolean {
  if (folded.length < 3) return false;
  if (category && !isB1InflectableVerbCategory(category)) return false;
  const stems: string[] = [];
  if (/s$/u.test(folded)) stems.push(folded.slice(0, -1));
  if (/es$/u.test(folded)) stems.push(folded.slice(0, -2));
  if (/ed$/u.test(folded)) {
    const base = folded.slice(0, -2);
    stems.push(base, `${base}e`);
    if (base.length > 2 && base.at(-1) === base.at(-2)) stems.push(base.slice(0, -1));
  }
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
export function tokenIsInflectedClosedVerb(norm: string, category?: B1GrammarCategory): boolean {
  return tokenIsInflectedFolded(foldB1ClosedToken(norm), category);
}

function tokenIsGerundFolded(folded: string): boolean {
  if (!/ing$/u.test(folded) || folded.length < 5) return false;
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
export function tokenIsGerundClosedVerb(norm: string): boolean {
  return tokenIsGerundFolded(foldB1ClosedToken(norm));
}

function isClosedSingleFolded(folded: string): boolean {
  return Boolean(folded) && (B1_CANONICAL_CUES[folded]?.single === true || tokenIsInflectedFolded(folded) || tokenIsGerundFolded(folded));
}
function isClosedAnyFolded(folded: string): boolean {
  return Boolean(folded) && (B1_CANONICAL_CUES[folded] !== undefined || tokenIsInflectedFolded(folded) || tokenIsGerundFolded(folded));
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

function buildB1TokenMeta(tokens: readonly B1Token[]): B1TokenMeta[] {
  return tokens.map((token, index) => {
    const folded = foldB1ClosedToken(token.norm);
    const rawClean = token.raw.replace(/[\p{Cf}\u00ad\uFEFF]/gu, '').toLowerCase();
    const isContentKind = token.kind === 'word' || token.kind === 'cjk' || token.kind === 'other-letter';
    const atom = isContentKind && folded.length > 0;
    const symbolPlain = token.kind === 'symbol' && token.raw.replace(/[\p{Cf}\uFE0E\uFE0F]/gu, '').length > 0;
    const orphanMark = isContentKind && folded.length === 0;
    const invisJoiner = !atom && ((token.kind === 'symbol' && !symbolPlain) || orphanMark);
    const visConnPunct = token.kind === 'punct' && /^[-_'’‘`.\u02bc\u2032·・\uFF0D]$/u.test(token.raw.normalize('NFKC'));
    const isSlash = token.kind === 'punct' && token.raw.normalize('NFKC') === '/';
    const cueJoiner = !atom && (invisJoiner || visConnPunct);
    const hardBreak = token.kind === 'punct' && !visConnPunct;
    const invisible = cueJoiner && invisJoiner;
    const spaceBefore = index > 0 && token.start > tokens[index - 1]!.end;
    return { token, folded, rawClean, atom, invisJoiner, visConnPunct, cueJoiner, invisible, hardBreak, isSlash, symbolPlain, spaceBefore };
  });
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

function fillCueResult(
  metas: readonly B1TokenMeta[], s: number, e: number, cue: string,
  categories: readonly B1GrammarCategory[], phrase: boolean, clean: boolean,
): B1ClosedCueMatch {
  return { startToken: s, endToken: e, offset: metas[s]!.token.start, cue, categories, phrase, clean, anomalous: !clean };
}

function computeJoinerBreaches(
  metas: readonly B1TokenMeta[], boundStart: number, boundEnd: number,
): { breachAt: Uint8Array; runStart: Int32Array } {
  const n = metas.length;
  const breachAt = new Uint8Array(n);
  const runStartArr = new Int32Array(n);
  let invRun = 0, allRun = 0, runStart = boundStart, wStart = boundStart, wJoiners = 0, cumInvisible = 0;
  for (let k = boundStart; k < boundEnd; k++) {
    const m = metas[k]!;
    if (m.invisible) cumInvisible += 1;
    if (m.atom || m.hardBreak) {
      invRun = 0; allRun = 0; runStart = k;
      if (m.hardBreak) { wStart = k + 1; wJoiners = 0; }
    } else if (m.cueJoiner) {
      if (allRun === 0) runStart = k;
      allRun += 1;
      invRun = m.invisible ? invRun + 1 : 0;
      wJoiners += 1;
    }
    while (wStart <= k && k - wStart + 1 > 64) {
      if (metas[wStart]!.cueJoiner) wJoiners -= 1;
      wStart += 1;
    }
    runStartArr[k] = runStart;
    if (invRun > 4 || allRun > 8 || wJoiners > 32 || cumInvisible > 32) breachAt[k] = 1;
  }
  return { breachAt, runStart: runStartArr };
}

function matchClosedCueAt(
  metas: readonly B1TokenMeta[], i: number, boundEnd: number,
  category: B1GrammarCategory | undefined, maxAtoms: number, maxLen: number,
): B1ClosedCueMatch | null {
  const first = metas[i]!;
  if (!first.atom) return null;
  const firstF = first.folded;
  if (firstF.length > maxLen) return null;
  let best: B1ClosedCueMatch | null = null;
  const single = B1_CANONICAL_CUES[firstF];
  if (single && (!category || single.categories.includes(category))) {
    const clean = first.rawClean === firstF && single.single;
    best = fillCueResult(metas, i, i, firstF, single.categories, single.parts.every((p) => p.length > 1), clean);
  }
  if (tokenIsInflectedFolded(firstF, category) || (!category && tokenIsGerundFolded(firstF)) || (category === 'enAssertVerbs' && tokenIsGerundFolded(firstF))) {
    const clean = first.rawClean === first.folded;
    best = fillCueResult(metas, i, i, firstF, category ? [category] : ['enAssertVerbs'], false, clean);
  }
  let acc = firstF;
  let atoms = 1;
  const atomCanon: string[] = [firstF];
  let hadJoiner = false;
  let hadRawNoise = first.rawClean !== first.folded;
  let runInv = 0, runAll = 0, totalJ = 0;
  for (let j = i + 1; j < boundEnd; j++) {
    const m = metas[j]!;
    if (m.hardBreak) break;
    if (!m.atom) {
      if (!m.cueJoiner) break;
      totalJ += 1; runAll += 1;
      runInv = m.invisible ? runInv + 1 : 0;
      if (runInv > 4 || runAll > 8 || totalJ > 32) {
        return fillCueResult(metas, i, j, acc || firstF, category ? [category] : B1_GLUED_BLOCKED_CATEGORIES, true, false);
      }
      hadJoiner = true;
      continue;
    }
    if (atoms + 1 > maxAtoms) break;
    runInv = 0; runAll = 0;
    acc += m.folded;
    atoms += 1;
    atomCanon.push(m.folded);
    if (m.rawClean !== m.folded) hadRawNoise = true;
    if (acc.length > maxLen) break;
    const entry = atoms >= 2 ? B1_CANONICAL_CUES[acc] : undefined;
    if (entry && (!category || entry.categories.includes(category))) {
      const clean = !hadJoiner && !hadRawNoise
        && entry.parts.some((p) => p.length === atomCanon.length && p.every((x, idx) => x === atomCanon[idx]));
      best = fillCueResult(metas, i, j, acc, entry.categories, entry.parts.every((p) => p.length > 1), clean);
    }
  }
  return best;
}

function b1SpanFindClosedCueMeta(
  metas: readonly B1TokenMeta[], start: number, end: number, category?: B1GrammarCategory,
): B1ClosedCueMatch | null {
  const maxLen = b1GrammarMaxCueLength();
  const maxAtoms = b1GrammarMaxCueTokens();
  const boundStart = Math.max(0, start);
  const boundEnd = Math.min(metas.length, end);
  const { breachAt, runStart } = computeJoinerBreaches(metas, boundStart, boundEnd);
  const catPrefixes: Record<string, true> | null = category
    ? (() => {
      const dict: Record<string, true> = Object.create(null) as Record<string, true>;
      for (const entry of b1GrammarList(category)) {
        const f = foldB1ClosedToken(entry);
        for (let len = 1; len <= f.length; len++) dict[f.slice(0, len)] = true;
      }
      return dict;
    })()
    : null;
  for (let i = boundStart; i < boundEnd; i++) {
    if (breachAt[i]) {
      let s = Math.min(runStart[i]!, i);
      if (s === i && i > boundStart) s = i - 1;
      return fillCueResult(metas, s, i, '', category ? [category] : B1_GLUED_BLOCKED_CATEGORIES, true, false);
    }
    const meta = metas[i]!;
    if (!meta.atom) continue;
    if (catPrefixes && !catPrefixes[meta.folded]
      && !tokenIsInflectedFolded(meta.folded, category) && !(category === 'enAssertVerbs' && tokenIsGerundFolded(meta.folded))) continue;
    const match = matchClosedCueAt(metas, i, boundEnd, category, maxAtoms, maxLen);
    if (match) return match;
  }
  return null;
}

export function b1SpanFindClosedCue(
  tokens: readonly B1Token[], start: number, end: number, category?: B1GrammarCategory,
): B1ClosedCueMatch | null {
  return b1SpanFindClosedCueMeta(buildB1TokenMeta(tokens), start, end, category);
}
export function b1SpanHasClosedCue(
  tokens: readonly B1Token[], start: number, end: number, category?: B1GrammarCategory,
): boolean {
  return b1SpanFindClosedCueMeta(buildB1TokenMeta(tokens), start, end, category) !== null;
}

// Leading article + adjacent uppercase content across transparent joiners (anomaly check).
export function b1SpanHasLeadingDetArticleGlue(tokens: readonly B1Token[], start: number, end: number): boolean {
  const metas = buildB1TokenMeta(tokens);
  const boundEnd = Math.min(metas.length, end);
  for (let index = Math.max(0, start); index < boundEnd; index++) {
    const meta = metas[index]!;
    if (!meta.atom || meta.token.kind !== 'word' || !isB1GrammarToken('enDet', meta.folded)) continue;
    let totalJ = 0;
    for (let cursor = index + 1; cursor < boundEnd; cursor++) {
      const next = metas[cursor]!;
      if (next.spaceBefore || next.token.start !== metas[cursor - 1]!.token.end) break;
      if (next.atom) {
        if (/^\p{Lu}/u.test(next.token.raw.normalize('NFKC'))) return true;
        break;
      }
      if (!next.invisJoiner) break;
      totalJ += 1;
      if (totalJ > 8) return true;
    }
  }
  return false;
}

function camelSegments(text: string): string[] {
  return text.split(/(?<=[\p{Ll}\p{Nd}])(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})|(?<=\p{Nd})(?=\p{L})|(?<=\p{L})(?=\p{Nd})/u).filter(Boolean);
}
function isPascalSegShape(seg: string): boolean {
  return /^\d+$/u.test(seg) || /^\p{Lu}[\p{Ll}\p{Lo}\p{Lm}\p{Nd}]+$/u.test(seg) || /^\p{Lu}{2,}$/u.test(seg);
}
function isSingleUpperShape(seg: string): boolean {
  return seg.length === 1 && /^\p{Lu}$/u.test(seg);
}
function isPronOnlyCue(folded: string): boolean {
  if (!folded || tokenIsInflectedFolded(folded) || tokenIsGerundFolded(folded)) return false;
  const e = B1_CANONICAL_CUES[folded];
  if (!e || !e.single || e.singleCategories.length === 0) return false;
  return e.singleCategories.every((c) => c === 'enFirstPerson' || c === 'enPronOther');
}
function isOneLetterPron1Cue(folded: string): boolean {
  return b1GrammarList('enFirstPerson').some((w) => Array.from(w).length === 1 && foldB1ClosedToken(w) === folded);
}
function isEdgeClosedCue(folded: string): boolean {
  if (!folded || isB1GrammarToken('enDet', folded)) return false;
  return isClosedSingleFolded(folded);
}
function b1EdgePreSufClosedFree(L: string, edgeMin: number): boolean {
  const limit = Math.min(b1GrammarMaxCueLength(), L.length - 1);
  for (let len = edgeMin; len <= limit; len++) {
    if (isEdgeClosedCue(L.slice(0, len)) || isEdgeClosedCue(L.slice(L.length - len))) return false;
  }
  return true;
}

function b1BoundaryCutsClosedFree(L: string, cuts: readonly number[]): boolean {
  if (L.length < 2 || cuts.length === 0) return true;
  const maxLen = b1GrammarMaxCueLength();
  const uniq = [...new Set(cuts)].filter((g) => g >= 1 && g <= L.length - 1).sort((a, b) => a - b);
  for (const g of uniq) {
    const sMin = Math.max(0, g - maxLen + 1);
    for (let start = sMin; start < g; start++) {
      const eMin = Math.max(start + 2, g + 1);
      const eMax = Math.min(L.length, start + maxLen);
      for (let end = eMin; end <= eMax; end++) {
        if (isClosedAnyFolded(L.slice(start, end))) return false;
      }
    }
  }
  return true;
}

function b1ValueJoinerBudgetOk(sub: readonly B1TokenMeta[]): boolean {
  let invRun = 0, allRun = 0, totalInvisible = 0;
  for (const m of sub) {
    if (m.invisible) totalInvisible += 1;
    if (m.atom || m.hardBreak) { invRun = 0; allRun = 0; }
    else if (m.cueJoiner) {
      allRun += 1;
      invRun = m.invisible ? invRun + 1 : 0;
      if (invRun > 4 || allRun > 8) return false;
    }
  }
  return totalInvisible <= 32;
}

function b1ValuePossessiveFree(sub: readonly B1TokenMeta[]): boolean {
  const rawCompact = sub.map((m) => m.token.raw).join('');
  const rawSpaced = sub.map((m) => m.token.raw).join(' ');
  return !b1TextHasPossessiveCue(rawCompact) && !b1TextHasPossessiveCue(rawSpaced);
}

function b1VisibleConnectorsOk(sub: readonly B1TokenMeta[]): boolean {
  const n = sub.length;
  for (let k = 0; k < n; k++) {
    const m = sub[k]!;
    if (m.hardBreak) return false;
    if (!m.visConnPunct) continue;
    let p = k - 1; while (p >= 0 && sub[p]!.invisJoiner) p--;
    let q = k + 1; while (q < n && sub[q]!.invisJoiner) q++;
    if (p < 0 || q >= n || !sub[p]!.atom || !sub[q]!.atom || m.spaceBefore) return false;
    const rawC = m.token.raw.normalize('NFKC');
    const prevNorm = sub[p]!.token.norm, nextNorm = sub[q]!.token.norm;
    if (rawC === '.') {
      if (!/[0-9]$/u.test(prevNorm) || !/^[0-9]/u.test(nextNorm)) return false;
    } else if (rawC === "'") {
      if (!/\p{L}$/u.test(prevNorm) || !/^\p{L}/u.test(nextNorm)) return false;
    } else if (!/[\p{L}\p{N}]$/u.test(prevNorm) || !/^[\p{L}\p{N}]/u.test(nextNorm)) return false;
  }
  return true;
}

function b1ClosedFoldTokenOrPartBlocked(folded: string, isPart: boolean): boolean {
  if (!folded || !isClosedAnyFolded(folded)) return false;
  if (isPart && isPronOnlyCue(folded)) return false;
  return Array.from(folded).length >= 2 || isOneLetterPron1Cue(folded);
}

function b1AtomSurfacePartsClean(raw: string): boolean {
  const surf = raw.normalize('NFKC').replace(/[\p{Cf}\u00ad\uFEFF\p{M}\uFE0E\uFE0F]/gu, '');
  for (const ch of surf.split(/[-_'’‘`.\u02bc\u2032·・\uFF0D\u2010-\u2015\u2212]+/u).filter(Boolean)) {
    for (const part of camelSegments(ch)) {
      const pf = foldB1ClosedToken(part);
      if (pf && !/^\d+$/u.test(pf) && b1ClosedFoldTokenOrPartBlocked(pf, true)) return false;
    }
  }
  return true;
}

function b1GroupJoinerTokenOk(g: readonly B1TokenMeta[]): boolean {
  const n = g.length;
  for (let k = 0; k < n; k++) {
    if (!g[k]!.invisJoiner) continue;
    let a = k - 1; while (a >= 0 && g[a]!.invisJoiner) a--;
    let b = k + 1; while (b < n && g[b]!.invisJoiner) b++;
    if (a >= 0 && g[a]!.atom && isClosedSingleFolded(g[a]!.folded)) {
      const la = Array.from(g[a]!.folded).length;
      if (la >= 2 || isOneLetterPron1Cue(g[a]!.folded)) return false;
      if (b >= n || !g[b]!.atom || Array.from(g[b]!.folded).length < 2) return false;
      if (/^\p{Lu}/u.test(g[b]!.token.raw.normalize('NFKC'))) return false;
    }
    if (b < n && g[b]!.atom && isClosedSingleFolded(g[b]!.folded)) return false;
  }
  return true;
}

function b1GroupSurfaceParts(g: readonly B1TokenMeta[]): {
  L: string; surface: string; sForSeg: string; lettersRaw: string; noisy: boolean; hasCombiningMark: boolean; cuts: number[];
} {
  let L = '', surface = '';
  let noisy = false, hasCombiningMark = false;
  const cuts: number[] = [];
  for (const m of g) {
    if (m.atom) L += m.folded;
    else cuts.push(L.length);
    if (!m.invisJoiner) surface += m.token.raw.normalize('NFKC').replace(/[’‘\u02bc\u2032]/gu, "'");
    if (m.invisJoiner || m.visConnPunct || (m.atom && /\p{M}/u.test(m.token.raw))) noisy = true;
    if (m.atom && /\p{M}/u.test(m.token.raw)) hasCombiningMark = true;
  }
  surface = surface.replace(/\p{M}/gu, '');
  const sForSeg = surface.replace(/[+#]+$/u, '');
  return { L, surface, sForSeg, lettersRaw: surface.replace(/[^\p{L}]/gu, ''), noisy, hasCombiningMark, cuts };
}

function b1GroupLowerHeadCamelOk(segLists: readonly (readonly string[])[], noisy: boolean, hasCombiningMark: boolean): boolean {
  if (noisy || hasCombiningMark || segLists.length !== 1) return false;
  const flat = segLists[0]!;
  if (flat.length < 2) return false;
  const h = flat[0]!;
  if (Array.from(h).length !== 1 || !isOneLetterPron1Cue(foldB1ClosedToken(h))) return false;
  for (const seg of flat.slice(1)) if (!isPascalSegShape(seg)) return false;
  return true;
}

function b1GroupUpperCaseShapeOk(
  segLists: readonly (readonly string[])[], surface: string, lettersRaw: string, L: string, hasTechSuffix: boolean,
): boolean {
  const hasLower = /\p{Ll}/u.test(lettersRaw);
  const isLongAllCaps = !hasLower && lettersRaw.length >= 4;
  const hasApostrophe = surface.includes("'");
  let strictPascal = true;
  for (let li = 0; li < segLists.length; li++) {
    const sgs = segLists[li]!;
    for (let si = 0; si < sgs.length; si++) {
      const seg = sgs[si]!;
      if (isPascalSegShape(seg)) continue;
      strictPascal = false;
      if (!isSingleUpperShape(seg)) return false;
      const okInitial = hasApostrophe
        || (hasTechSuffix && segLists.length === 1 && li === 0 && si === 0)
        || (segLists.length === 1 && sgs.length === 2 && (si === 0 || si === 1));
      if (!okInitial) return false;
    }
  }
  if (!strictPascal && !b1EdgePreSufClosedFree(L, 2)) return false;
  if (isLongAllCaps && !b1EdgePreSufClosedFree(L, 3)) return false;
  return true;
}

function b1GroupMixedCjkPrefixUpperOk(
  g: readonly B1TokenMeta[], noisy: boolean, hasCombiningMark: boolean, surface: string, sForSeg: string,
): boolean {
  if (noisy || hasCombiningMark || surface !== sForSeg) return false;
  const n = g.length;
  let k = 0;
  while (k < n && g[k]!.atom && g[k]!.token.kind === 'cjk') k++;
  if (k === 0 || k >= n) return false;
  for (let j = k; j < n; j++) {
    const m = g[j]!;
    if (!m.atom || m.token.kind !== 'word') return false;
  }
  const tailSurface = g.slice(k).map((m) => m.token.raw.normalize('NFKC')).join('');
  if (!/^\p{Script=Latin}[\p{Script=Latin}\p{Nd}]*$/u.test(tailSurface)) return false;
  if (!/\p{Lu}/u.test(tailSurface)) return false;
  return b1GroupValueOk(g.slice(k));
}

function b1GroupValueOk(g: readonly B1TokenMeta[]): boolean {
  const n = g.length;
  if (n === 0 || !g.some((m) => m.atom)) return false;
  for (let k = 0; k < n; k++) {
    const m = g[k]!;
    if (m.hardBreak || m.isSlash || m.symbolPlain) return false;
    if (k > 0 && (m.spaceBefore || m.token.start !== g[k - 1]!.token.end)) return false;
  }
  if (!b1ValueJoinerBudgetOk(g) || !b1ValuePossessiveFree(g) || !b1VisibleConnectorsOk(g)) return false;
  for (const m of g) {
    if (m.atom && m.token.kind === 'cjk' && isClosedSingleFolded(m.folded)) return false;
    if (m.atom && b1ClosedFoldTokenOrPartBlocked(m.folded, false)) return false;
    if (m.atom && !b1AtomSurfacePartsClean(m.token.raw)) return false;
    if (m.atom && /[\uFE0E\uFE0F\u20E3]/u.test(m.token.raw)) return false;
  }
  if (!b1GroupJoinerTokenOk(g)) return false;
  const p = b1GroupSurfaceParts(g);
  if (!p.L || isClosedAnyFolded(p.L)) return false;
  if (/[+#]/u.test(p.sForSeg)) return false;
  const chunks = p.sForSeg.split(/[-_'’‘`.\u02bc\u2032·・\uFF0D\u2010-\u2015\u2212]+/u).filter(Boolean);
  for (const ch of chunks) {
    const cf = foldB1ClosedToken(ch);
    if (cf && !/^\d+$/u.test(cf) && isClosedSingleFolded(cf)) return false;
  }
  if (p.noisy && !b1BoundaryCutsClosedFree(p.L, p.cuts)) return false;
  const segLists: string[][] = [];
  for (const ch of chunks) {
    const sgs = camelSegments(ch);
    if (sgs.length) segLists.push(sgs);
  }
  for (const sgs of segLists) {
    for (const seg of sgs) {
      if (/^\d+$/u.test(seg)) continue;
      const sf = foldB1ClosedToken(seg);
      if (sf && isClosedSingleFolded(sf) && !isPronOnlyCue(sf)) return false;
    }
  }
  const hasUpper = /\p{Lu}/u.test(p.lettersRaw);
  if (!hasUpper) return true;
  if (/^\p{Ll}/u.test(p.lettersRaw)) return b1GroupLowerHeadCamelOk(segLists, p.noisy, p.hasCombiningMark);
  if (/^\p{Script=Han}/u.test(p.lettersRaw)) return b1GroupMixedCjkPrefixUpperOk(g, p.noisy, p.hasCombiningMark, p.surface, p.sForSeg);
  return b1GroupUpperCaseShapeOk(segLists, p.surface, p.lettersRaw, p.L, p.sForSeg.length !== p.surface.length);
}

export function isB1P2DbOpaqueAtomV3(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > B1_DIRECTNESS_LIMITS.maxInputCodeUnits || value.trim().length === 0) return false;
  const { tokens, capped } = tokenizeB1Capped(value);
  if (capped || tokens.length === 0) return false;
  return b1GroupValueOk(buildB1TokenMeta(tokens));
}

function b1ValueSymbolOrPathAllowed(sub: readonly B1TokenMeta[], groups: Array<[number, number]>): boolean | null {
  const n = sub.length;
  const hasContentAtom = sub.some((m) => m.atom);
  const visibleTokens = sub.filter((m) => !m.invisJoiner);
  const hasSymbol = visibleTokens.some((m) => m.symbolPlain);
  if (!hasContentAtom) {
    return visibleTokens.length > 0 && visibleTokens.every((m) => m.symbolPlain);
  }
  if (hasSymbol) {
    return n === 3 && groups.length === 1
      && sub[0]!.symbolPlain && sub[1]!.visConnPunct && sub[1]!.token.raw.normalize('NFKC') === '-'
      && sub[2]!.token.kind === 'word' && /^[0-9]+$/u.test(sub[2]!.token.norm)
      && sub[0]!.token.end === sub[1]!.token.start && sub[1]!.token.end === sub[2]!.token.start;
  }
  if (sub.some((m) => m.isSlash)) {
    if (groups.length !== 1 || n < 3) return false;
    for (let k = 0; k < n; k++) {
      const m = sub[k]!;
      if (m.invisJoiner || m.atom) continue;
      if (!m.isSlash || k === 0 || k === n - 1 || !sub[k - 1]!.atom || !sub[k + 1]!.atom) return false;
    }
    let segStart = 0;
    const slashPositions = sub.map((m, idx) => (m.isSlash ? idx : -1)).filter((idx) => idx >= 0);
    for (const endB of [...slashPositions, n]) {
      let a = segStart, b = endB - 1;
      while (a < endB && sub[a]!.invisJoiner) a++;
      while (b >= segStart && sub[b]!.invisJoiner) b--;
      if (a > b || !b1GroupValueOk(sub.slice(a, b + 1))) return false;
      segStart = endB + 1;
    }
    return true;
  }
  return null;
}

function b1ComputeExemptGroups(sub: readonly B1TokenMeta[], groups: Array<[number, number]>): boolean[] {
  const exempt = groups.map(() => false);
  if (groups.length >= 2) {
    const [s0, e0] = groups[0]!;
    if (e0 - s0 === 1 && sub[s0]!.atom && sub[s0]!.token.kind === 'word' && b1GrammarIsLeadingArticle(sub[s0]!.folded)) exempt[0] = true;
  }
  const toWords: Record<string, true> = Object.create(null) as Record<string, true>;
  for (const w of b1GrammarList('enDirectiveMarkers')) {
    const f = foldB1ClosedToken(w);
    if (isB1GrammarToken('enAttributionPreps', f)) toWords[f] = true;
  }
  for (let gi = 0; gi < groups.length - 1; gi++) {
    const [s, e] = groups[gi]!;
    const [s2, e2] = groups[gi + 1]!;
    if (e - s !== 1 || e2 - s2 !== 1 || !sub[s]!.atom || !sub[s2]!.atom) continue;
    const rawA = sub[s]!.token.raw.normalize('NFKC'), rawB = sub[s2]!.token.raw.normalize('NFKC');
    if (toWords[sub[s]!.folded] && isB1GrammarToken('enAuxDo', sub[s2]!.folded) && /^\p{Lu}/u.test(rawA) && /^\p{Lu}/u.test(rawB)) {
      exempt[gi] = true; exempt[gi + 1] = true;
    }
  }
  return exempt;
}

function b1CrossGroupCueFree(sub: readonly B1TokenMeta[], groups: Array<[number, number]>, exempt: readonly boolean[]): boolean {
  const pseudoTokens: B1Token[] = [];
  for (let gi = 0; gi < groups.length; gi++) {
    if (exempt[gi]) continue;
    const [s, e] = groups[gi]!;
    const rawLetters = sub.slice(s, e).filter((m) => m.atom).map((m) => m.token.raw).join('');
    if (!rawLetters) continue;
    pseudoTokens.push({ raw: rawLetters, norm: rawLetters.toLowerCase(), start: sub[s]!.token.start, end: sub[e - 1]!.token.end, kind: 'word', isValue: false });
  }
  return pseudoTokens.length <= 1 || b1SpanFindClosedCueMeta(buildB1TokenMeta(pseudoTokens), 0, pseudoTokens.length) === null;
}

function b1ValueMetasAllowed(metas: readonly B1TokenMeta[], vs: number, ve: number): boolean {
  if (ve <= vs) return false;
  const sub = metas.slice(vs, ve);
  if (!b1ValueJoinerBudgetOk(sub) || !b1ValuePossessiveFree(sub)) return false;
  const groups: Array<[number, number]> = [];
  for (let k = 0; k < sub.length; k++) {
    if (k === 0 || sub[k]!.spaceBefore || sub[k]!.token.start !== sub[k - 1]!.token.end) groups.push([k, k + 1]);
    else groups[groups.length - 1]![1] = k + 1;
  }
  const special = b1ValueSymbolOrPathAllowed(sub, groups);
  if (special !== null) return special;
  if (!b1VisibleConnectorsOk(sub)) return false;
  if (groups.length === 1) return b1GroupValueOk(sub);
  const exempt = b1ComputeExemptGroups(sub, groups);
  for (let gi = 0; gi < groups.length; gi++) {
    if (exempt[gi]) continue;
    const [s, e] = groups[gi]!;
    if (gi > 0) {
      const groupRaw = sub.slice(s, e).map((m) => m.token.raw.normalize('NFKC')).join('');
      if (!/^\p{Lu}/u.test(groupRaw) && !/\p{Nd}/u.test(groupRaw)) return false;
    }
    if (!b1GroupValueOk(sub.slice(s, e))) return false;
  }
  return b1CrossGroupCueFree(sub, groups, exempt);
}

export function b1ValueTextHasBlockedStructure(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.trim().length === 0) return false;
  if (value.length > B1_DIRECTNESS_LIMITS.maxInputCodeUnits) return true;
  const { tokens, capped } = tokenizeB1Capped(value);
  if (capped || tokens.length === 0) return true;
  return !b1ValueMetasAllowed(buildB1TokenMeta(tokens), 0, tokens.length);
}

function isCanonicalSurfaceToken(token: B1Token, folded: string): boolean {
  const rawClean = token.raw.normalize('NFKC').replace(/[\p{Cf}\u00ad\uFEFF\p{M}]/gu, '');
  return rawClean === folded || rawClean === folded.toUpperCase() || /^\p{Lu}[\p{Ll}\p{Nd}]*$/u.test(rawClean);
}

export function tokenMatchesB1GluedCategory(token: B1Token, category: B1GrammarCategory): boolean {
  if (token.kind !== 'word') return false;
  const folded = foldB1ClosedToken(token.norm);
  if (!folded || isClosedSingleFolded(folded) || isCanonicalSurfaceToken(token, folded)) return false;
  const surface = token.raw.normalize('NFKC').replace(/[\p{Cf}\u00ad\uFEFF\p{M}]/gu, '');
  const parts = surface.split(/[-_'’‘`.\u02bc\u2032·・\uFF0D\u2010-\u2015\u2212]+/u).filter(Boolean).flatMap((chunk) => camelSegments(chunk));
  for (const part of parts) {
    const pf = foldB1ClosedToken(part);
    if (!pf || pf === folded) continue;
    if (pf.length >= 2 && isB1GrammarToken(category, pf)) return true;
    if (isB1GrammarVerbCategory(category) && (tokenIsInflectedFolded(pf, category) || tokenIsGerundFolded(pf))) return true;
  }
  return false;
}

function isB1GrammarVerbCategory(category: B1GrammarCategory): boolean {
  return category === 'enReportVerbs' || category === 'enPerception'
    || category === 'enAssertVerbs' || category === 'enHedge'
    || category === 'enAuxDo' || category === 'enDirectiveVerb' || category === 'enDirectiveFrame';
}

export function tokenHasB1GluedClosedStructure(token: B1Token): boolean {
  if (token.kind !== 'word') return false;
  const folded = foldB1ClosedToken(token.norm);
  if (!folded || isCanonicalSurfaceToken(token, folded)) return false;
  const metas = buildB1TokenMeta([token]);
  return !b1GroupValueOk(metas);
}

function valueMatchKey(text: string): string {
  return normalizeB1TokenNorm(text).replace(/\s+/gu, '');
}

export function markB1ValueOverlay(tokens: B1Token[], assertedValue: string | undefined): void {
  if (typeof assertedValue !== 'string' || assertedValue.length === 0) return;
  if (assertedValue.length > B1_DIRECTNESS_LIMITS.maxInputCodeUnits || assertedValue.trim().length === 0) return;
  if (b1TextHasPossessiveCue(assertedValue)) return;
  const valueKey = valueMatchKey(assertedValue);
  if (!valueKey) return;
  const metas = buildB1TokenMeta(tokens);
  const keys = tokens.map((token) => valueMatchKey(token.norm));
  for (let start = 0; start < tokens.length; start++) {
    if (tokens[start]!.kind === 'punct') continue;
    let joined = '';
    for (let end = start; end < tokens.length; end++) {
      joined += keys[end]!;
      if (joined === valueKey) {
        if (b1ValueMetasAllowed(metas, start, end + 1)) {
          for (let mark = start; mark <= end; mark++) tokens[mark]!.isValue = true;
        }
        break;
      }
      if (joined.length >= valueKey.length) break;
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

export function scanB1Delimiters(text: string): B1DelimiterScan {
  const stack: string[] = [];
  let maxNesting = 0, overflow = false, overflowOffset = 0;
  for (let index = 0; index < text.length; index++) {
    const ch = text[index]!;
    if (ch === '”' || ch === ')' || ch === ']' || ch === '}' || ch === '）' || ch === '】' || ch === '」' || ch === '』') {
      if (stack.length > 0 && closingB1Delimiter(stack[stack.length - 1]!) === ch) stack.pop();
      continue;
    }
    if (!isB1OpeningDelimiter(ch)) continue;
    stack.push(ch);
    if (stack.length > maxNesting) maxNesting = stack.length;
    if (stack.length > B1_DIRECTNESS_LIMITS.maxNesting && !overflow) {
      overflow = true;
      overflowOffset = index;
    }
    if (stack.length > B1_DIRECTNESS_LIMITS.maxNesting * 4) stack.length = B1_DIRECTNESS_LIMITS.maxNesting + 1;
  }
  const unclosedOffset = stack.length > 0 && !overflow ? text.length : 0;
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
      index += matched ? matched.length : full.length;
      const raw = text.slice(start, index);
      tokens.push({ raw, norm: normalizeB1TokenNorm(raw), start, end: index, kind: 'cjk', isValue: false });
      continue;
    }
    if (/[\p{Script=Latin}0-9\p{Nd}\u02bc]/u.test(full)) {
      index = consumeB1LatinAtom(text, index);
      const raw = text.slice(start, index);
      tokens.push({ raw, norm: normalizeB1TokenNorm(raw), start, end: index, kind: 'word', isValue: false });
      continue;
    }
    if (/\p{L}/u.test(full) || /\p{M}/u.test(full)) {
      index += full.length;
      while (index < text.length) {
        const nextCp = text.codePointAt(index);
        const nextFull = nextCp === undefined ? '' : String.fromCodePoint(nextCp);
        if (!/\p{L}|\p{M}/u.test(nextFull) || isB1HanChar(nextFull) || /[A-Za-z]/u.test(nextFull)) break;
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
