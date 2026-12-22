// §5 Tokenizer/segmenter: bounded linear tokenizer with UTF-16 offsets and value overlay.
import { normalizeB1 } from './normalization.js';
import { B1_DIRECTNESS_LIMITS } from './evidence-types.js';
import {
  b1GrammarIsClosedWord,
  b1GrammarList,
  b1GrammarLongestCjkPrefix,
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
    if (ch === '.' && index + 1 < text.length && /[\p{Script=Latin}0-9\p{Nd}]/u.test(String.fromCodePoint(text.codePointAt(index + 1) ?? 0))) {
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
  'enConj', 'enConditional', 'zhConditional', 'zhReason', 'enReason',
  'enNeg', 'zhNeg', 'enModal', 'zhModal', 'enPronOther', 'zhAnaphor',
  'enReportVerbs', 'enPerception', 'zhPerception', 'enHedge', 'zhHedge',
  'zhQuestion', 'zhHistory', 'enHistory', 'zhAttributionMarkers', 'zhAttributionPreps',
  'enAssertVerbs', 'zhAssertVerbs', 'zhAssertAux', 'enDirectiveVerb', 'enDirectiveFrame',
  'enCopula', 'schemaEn', 'schemaZh', 'enFirstPerson', 'zhFirstPerson', 'enGerund',
] as const);
const B1_VALUE_BLOCKED_PHRASE_CATEGORIES: readonly B1GrammarCategory[] = Object.freeze([
  'enHistory', 'enExternalPhrases', 'enDirectivePhrases',
] as const);

function nextNonPunctToken(tokens: readonly B1Token[], index: number, endBound: number): number {
  for (let cursor = index + 1; cursor < endBound; cursor += 1) {
    if (tokens[cursor]!.kind !== 'punct') return cursor;
  }
  return -1;
}
function tokenStartsGrammarPhrase(
  tokens: readonly B1Token[],
  index: number,
  endBound: number,
  phrase: string,
): boolean {
  const parts = phrase.toLowerCase().split(/\s+/u).filter(Boolean);
  if (parts.length < 2 || index + parts.length > endBound) return false;
  for (let offset = 0; offset < parts.length; offset += 1) {
    const token = tokens[index + offset]!;
    if (token.kind !== 'word' || token.norm !== parts[offset]) return false;
  }
  return true;
}
export function tokenIsInflectedClosedVerb(norm: string): boolean {
  if (norm.length < 3) return false;
  const stems: string[] = [];
  if (norm.endsWith('s')) stems.push(norm.slice(0, -1));
  if (norm.endsWith('es')) stems.push(norm.slice(0, -2));
  if (norm.endsWith('ed')) {
    const base = norm.slice(0, -2);
    stems.push(base);
    if (base.length > 2 && base.at(-1) === base.at(-2)) stems.push(base.slice(0, -1));
  }
  for (const stem of stems) {
    if (isB1GrammarToken('enAssertVerbs', stem)
      || isB1GrammarToken('enReportVerbs', stem)
      || isB1GrammarToken('enDirectiveVerb', stem)
      || isB1GrammarToken('enDirectiveFrame', stem)) return true;
  }
  return false;
}
function tokenIsBlockedValueToken(tokens: readonly B1Token[], index: number, endBound: number): boolean {
  const token = tokens[index]!;
  if (token.kind === 'punct') return /[()[\]{}（）【】「」『』"'“”‘’.,;:!?，。；：！？、]/u.test(token.raw);
  if (token.kind === 'symbol') return false;
  if (token.kind !== 'word' && token.kind !== 'cjk' && token.kind !== 'other-letter') return false;
  const norm = token.norm;
  if (token.kind === 'word') {
    if (/'s$/u.test(norm)) return true;
    if (tokenIsInflectedClosedVerb(norm)) return true;
    if (isB1GrammarToken('enAttributionPreps', norm)) {
      const nextIndex = nextNonPunctToken(tokens, index, endBound);
      if (nextIndex < 0) return true;
      const next = tokens[nextIndex]!;
      if (next.kind === 'word' && (isB1GrammarToken('enFirstPerson', next.norm)
        || isB1GrammarToken('enPronOther', next.norm)
        || isB1GrammarToken('enDet', next.norm))) return true;
      if (next.kind === 'word' && !b1GrammarIsClosedWord(next.norm)) return true;
      if (next.kind !== 'word') return true;
      return false;
    }
    if (isB1GrammarToken('enDirectiveMarkers', norm)) return true;
  }
  for (const category of B1_VALUE_BLOCKED_CATEGORIES) {
    if (isB1GrammarToken(category, norm)) return true;
  }
  for (const category of B1_VALUE_BLOCKED_PHRASE_CATEGORIES) {
    for (const phrase of b1GrammarList(category)) {
      if (tokenStartsGrammarPhrase(tokens, index, endBound, phrase)) return true;
    }
  }
  return false;
}
export function b1ValueTextHasBlockedStructure(value: string): boolean {
  if (typeof value !== 'string' || value.trim().length === 0) return false;
  const { tokens, capped } = tokenizeB1Capped(value);
  if (capped) return true;
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokenIsBlockedValueToken(tokens, index, tokens.length)) return true;
  }
  return false;
}
export function markB1ValueOverlay(tokens: B1Token[], assertedValue: string | undefined): void {
  if (typeof assertedValue !== 'string' || assertedValue.trim().length === 0) return;
  const valueCompact = normalizeB1(assertedValue).toLowerCase().replace(/\s+/gu, '');
  if (!valueCompact) return;
  for (let start = 0; start < tokens.length; start += 1) {
    let joined = '';
    for (let end = start; end < tokens.length; end += 1) {
      joined += tokens[end]!.norm.replace(/\s+/gu, '');
      if (joined === valueCompact) {
        let admissibleEnd = end;
        for (let cursor = start; cursor <= end; cursor += 1) {
          if (tokenIsBlockedValueToken(tokens, cursor, end + 1)) { admissibleEnd = cursor - 1; break; }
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
    if (/\s/u.test(ch)) { index += 1; continue; }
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
