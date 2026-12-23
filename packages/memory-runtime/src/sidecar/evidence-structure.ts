// B1 evidence bounded window, sentence/clause structure and closed structural helpers.
import { normalizeB1 } from './normalization.js';
import { B1_DIRECTNESS_LIMITS } from './evidence-types.js';
import { b1GrammarList, isB1GrammarToken, type B1GrammarCategory } from './evidence-grammar.js';
import {
  b1SpanFindClosedCue,
  b1SpanHasClosedCue,
  b1ValueTextHasBlockedStructure,
  foldB1ClosedToken,
  markB1ValueOverlay,
  tokenMatchesB1GluedCategory,
  tokenizeB1Capped,
  type B1Token,
} from './evidence-tokenizer.js';

// §3 Window/Scope. resolveQuoteContext computes a bounded raw authorization
// window around the verified quote span (UTF-16 offsets preserved); it never
// classifies directness or attribution. All directness decisions belong to §7 Decision.
const B1_AUTH_CONTEXT_WINDOW_CHARS = B1_DIRECTNESS_LIMITS.windowCodeUnits;
export const B1_AUTH_CONTEXT_TRUNCATED_MARKER = '__B1_AUTH_CONTEXT_TRUNCATED__';

export interface B1LineFenceBlock {
  readonly start: number;
  readonly end: number;
  readonly closed: boolean;
}

interface B1FenceLineInfo {
  readonly char: string;
  readonly len: number;
  readonly rest: string;
}

function parseB1FenceLine(line: string): B1FenceLineInfo | null {
  const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
  const match = /^\s*(`{3,}|~{3,})([^\r\n]*)$/u.exec(normalized);
  if (!match) return null;
  const fence = match[1]!;
  return { char: fence[0]!, len: fence.length, rest: match[2] ?? '' };
}

/** Line-level markdown fence scan (optional indentation + fence run at line start). */
export function b1ScanLineFences(text: string): B1LineFenceBlock[] {
  const blocks: B1LineFenceBlock[] = [];
  let open: { start: number; char: string; len: number } | null = null;
  let pos = 0;
  while (pos <= text.length) {
    const newline = text.indexOf('\n', pos);
    const lineEnd = newline === -1 ? text.length : newline;
    const lineNext = newline === -1 ? lineEnd : newline + 1;
    const info = parseB1FenceLine(text.slice(pos, lineEnd));
    if (info) {
      if (!open) {
        open = { start: pos, char: info.char, len: info.len };
      } else if (info.char === open.char && info.len >= open.len && info.rest.trim().length === 0) {
        blocks.push({ start: open.start, end: lineNext, closed: true });
        open = null;
      }
    }
    if (newline === -1) break;
    pos = lineNext;
  }
  if (open) blocks.push({ start: open.start, end: text.length, closed: false });
  return blocks;
}

function stripB1ClosedFenceBlocks(text: string, base: number, blocks: readonly B1LineFenceBlock[]): string {
  let out = '';
  let cursor = base;
  const end = base + text.length;
  for (const block of blocks) {
    if (!block.closed) continue;
    const from = Math.max(base, block.start);
    const to = Math.min(end, block.end);
    if (to <= from) continue;
    if (from > cursor) out += text.slice(cursor - base, from - base);
    out += '\n';
    cursor = Math.max(cursor, to);
  }
  if (cursor < end) out += text.slice(cursor - base);
  return out;
}

function isB1TrueSentenceBoundaryDot(text: string, index: number): boolean {
  const prev = text[index - 1] ?? '';
  const next = text[index + 1] ?? '';
  if (/\d/.test(prev) && /\d/.test(next)) return false;
  const windowText = text.slice(Math.max(0, index - 6), Math.min(text.length, index + 7));
  if (/\.\s*\.\s*\./u.test(windowText)) return false;
  const beforeWindow = text.slice(Math.max(0, index - 16), index + 1);
  if (/(?:^|[^A-Za-z])(?:[A-Za-z]{1,3}\.){2,}$/u.test(beforeWindow)) return false;
  let cursor = index + 1;
  while (cursor < text.length && /[”"'’」』)\]]/u.test(text[cursor] ?? '')) cursor += 1;
  const closingLen = cursor - (index + 1);
  while (cursor < text.length && /\s/u.test(text[cursor] ?? '')) cursor += 1;
  const whitespaceLen = cursor - (index + 1) - closingLen;
  if (cursor >= text.length) return true;
  if (closingLen === 0 && whitespaceLen === 0) return false;
  return !/^[a-z]/.test(text[cursor] ?? '');
}

export function resolveQuoteContext(entry: {
  quote: string;
  quoteKind?: string;
  chunk?: { text: string };
  meta?: { spanStart?: number; spanEnd?: number };
}): string {
  const chunk = entry.chunk;
  const quote = typeof entry.quote === 'string' ? entry.quote : '';
  if (!chunk || typeof chunk.text !== 'string' || entry.quoteKind === 'summary') return quote;
  const start = entry.meta?.spanStart;
  const end = entry.meta?.spanEnd;
  if (typeof start !== 'number' || typeof end !== 'number' || start < 0 || end > chunk.text.length) {
    return quote;
  }
  const fenceBlocks = b1ScanLineFences(chunk.text);
  if (fenceBlocks.some((block) => start < block.end && end > block.start)) {
    return '```\n' + chunk.text.slice(Math.max(0, start - 200), Math.min(chunk.text.length, end + 120));
  }
  const windowStart = Math.max(0, start - B1_AUTH_CONTEXT_WINDOW_CHARS);
  const prefixTruncated = windowStart > 0;
  let prefix = chunk.text.slice(windowStart, start);
  prefix = stripB1ClosedFenceBlocks(prefix, windowStart, fenceBlocks);
  const quoteLineStart = chunk.text.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  const quoteLinePrefix = chunk.text.slice(quoteLineStart, start);
  const quoteInsideBlockquote = /^\s*>\s?/u.test(quoteLinePrefix);
  if (!quoteInsideBlockquote) {
    prefix = prefix.replace(/(?:^|\n)[ \t]*>[^\n]*(?:\n|$)/gu, (matched) => (matched.endsWith('\n') ? '\n' : ''));
  }
  if (prefixTruncated) prefix = `${B1_AUTH_CONTEXT_TRUNCATED_MARKER} ${prefix}`;
  const quoteText = chunk.text.slice(start, end);
  let suffix = chunk.text.slice(end, end + B1_AUTH_CONTEXT_WINDOW_CHARS);
  suffix = stripB1ClosedFenceBlocks(suffix, end, fenceBlocks);
  const suffixTruncated = chunk.text.length > end + B1_AUTH_CONTEXT_WINDOW_CHARS;
  if (suffixTruncated) suffix = `${suffix} ${B1_AUTH_CONTEXT_TRUNCATED_MARKER}`;
  return prefix + quoteText + suffix;
}

// §6 Structure parser: sentences -> clauses -> bounded token views.
export function compactB1Normalized(text: string): string {
  return normalizeB1(text).toLowerCase().replace(/\s+/gu, '');
}

export function clauseContainsB1Value(text: string, assertedValue: string | undefined): boolean {
  if (typeof assertedValue !== 'string' || assertedValue.trim().length === 0) return false;
  if (assertedValue.length > B1_DIRECTNESS_LIMITS.maxInputCodeUnits) return false;
  const value = compactB1Normalized(assertedValue);
  return value.length > 0 && compactB1Normalized(text).includes(value);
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

export function pushB1Span(out: B1Span[], text: string, rawStart: number, rawEnd: number): void {
  let start = rawStart;
  let end = rawEnd;
  while (start < end && /\s/u.test(text[start] ?? '')) start += 1;
  while (end > start && /\s/u.test(text[end - 1] ?? '')) end -= 1;
  if (end > start) out.push({ text: text.slice(start, end), start, end });
}

export function splitB1SentenceSpans(text: string): B1Span[] {
  const spans: B1Span[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!;
    const boundary = ch === '\n' || ch === '。' || ch === '！' || ch === '？' || ch === '!' || ch === '?'
      || (ch === '.' && isB1TrueSentenceBoundaryDot(text, index));
    if (!boundary) continue;
    pushB1Span(spans, text, start, index + 1);
    start = index + 1;
  }
  pushB1Span(spans, text, start, text.length);
  return spans;
}

export function splitB1ClauseSpans(sentence: B1Span): B1Span[] {
  const relative: B1Span[] = [];
  const boundaryRe = /[,;，；、:：]/gu;
  let relativeStart = 0;
  let match: RegExpExecArray | null;
  while ((match = boundaryRe.exec(sentence.text)) !== null) {
    pushB1Span(relative, sentence.text, relativeStart, match.index);
    relativeStart = match.index + match[0].length;
    if (boundaryRe.lastIndex === match.index) boundaryRe.lastIndex += 1;
  }
  pushB1Span(relative, sentence.text, relativeStart, sentence.text.length);
  return relative.map((span) => ({ text: span.text, start: sentence.start + span.start, end: sentence.start + span.end }));
}

export function buildB1ClauseView(span: B1Span, assertedValue: string | undefined, clauseId = 's0c0'): B1ClauseView {
  const { tokens, capped } = tokenizeB1Capped(span.text);
  markB1ValueOverlay(tokens, assertedValue);
  return { ...span, clauseId, tokens, valuePresent: tokens.some((token) => token.isValue), capped };
}

export function buildB1SentenceView(sentence: B1Span, assertedValue: string | undefined, sentenceId = 's0'): B1SentenceView {
  const clauseSpans = splitB1ClauseSpans(sentence);
  const truncatedClauses = clauseSpans.length > B1_DIRECTNESS_LIMITS.maxClauses;
  const clauses = clauseSpans
    .slice(0, B1_DIRECTNESS_LIMITS.maxClauses)
    .map((clause, clauseIndex) => buildB1ClauseView(clause, assertedValue, `${sentenceId}c${clauseIndex}`));
  return {
    ...sentence,
    sentenceId,
    clauses,
    valuePresent: clauses.some((clause) => clause.valuePresent),
    capped: truncatedClauses || clauses.some((clause) => clause.capped),
  };
}

export function b1SentenceSpansExceedCap(text: string): boolean {
  return splitB1SentenceSpans(text).length > B1_DIRECTNESS_LIMITS.maxSentenceScan;
}

export function parseB1Structure(text: string, assertedValue: string | undefined): B1SentenceView[] {
  const spans = splitB1SentenceSpans(text);
  const bounded = spans.slice(0, B1_DIRECTNESS_LIMITS.maxSentenceScan);
  return bounded
    .map((span, index) => buildB1SentenceView(span, assertedValue, `s${index}`))
    .filter((sentence) => sentence.text.length > 0);
}

export function trimB1EdgePunctuation(text: string): string {
  return text.replace(/^[\s"'“”‘’「」『』（）(),，.。!！?？;；:：]+/u, '').replace(/[\s"'“”‘’「」『』（）(),，.。!！?？;；:：]+$/u, '');
}

export function b1ListedPhrase(text: string, category: B1GrammarCategory): string | null {
  const lower = text.toLowerCase();
  let best: string | null = null;
  for (const phrase of b1GrammarList(category)) {
    const candidate = phrase.toLowerCase();
    if (lower.startsWith(candidate) && (!best || candidate.length > best.length)) best = candidate;
  }
  return best;
}

export function b1ContainsPhrase(text: string, category: B1GrammarCategory): boolean {
  const { tokens } = tokenizeB1Capped(text);
  return b1SpanHasClosedCue(tokens, 0, tokens.length, category)
    || tokens.some((token) => token.kind !== 'punct' && b1TokenInCategory(token, category));
}
export function b1TextHasClosedCue(text: string, category?: B1GrammarCategory): boolean {
  const { tokens } = tokenizeB1Capped(text);
  return b1SpanHasClosedCue(tokens, 0, tokens.length, category);
}
export function b1TokensHaveCategoryCue(tokens: readonly B1Token[], category: B1GrammarCategory): boolean {
  return b1SpanHasClosedCue(tokens, 0, tokens.length, category)
    || tokens.some((token) => token.kind !== 'punct' && b1TokenInCategory(token, category));
}
export function b1ClauseHasCategoryCue(clause: B1ClauseView, category: B1GrammarCategory): boolean {
  return b1TokensHaveCategoryCue(clause.tokens, category);
}
export function b1SentenceHasCategoryCue(sentence: B1SentenceView, category: B1GrammarCategory): boolean {
  return sentence.clauses.some((clause) => b1ClauseHasCategoryCue(clause, category));
}
export function b1TokensHaveAnomalousCue(tokens: readonly B1Token[]): boolean {
  let cursor = 0;
  while (cursor < tokens.length) {
    const match = b1SpanFindClosedCue(tokens, cursor, tokens.length);
    if (!match) return false;
    if (match.anomalous) {
      let hasNonValue = false;
      for (let index = match.startToken; index <= match.endToken; index += 1) {
        if (!tokens[index]!.isValue) hasNonValue = true;
      }
      if (hasNonValue) return true;
    }
    cursor = match.endToken + 1;
  }
  return false;
}

export function b1TokenInCategory(token: B1Token, category: B1GrammarCategory): boolean {
  if (isB1GrammarToken(category, token.norm)) return true;
  const folded = foldB1ClosedToken(token.norm);
  if (folded !== token.norm && isB1GrammarToken(category, folded)) return true;
  return token.kind === 'word' && tokenMatchesB1GluedCategory(token, category);
}
export function b1TextHasCategoryToken(text: string, category: B1GrammarCategory): boolean {
  const { tokens } = tokenizeB1Capped(text);
  return b1TokensHaveCategoryCue(tokens, category);
}

export function b1ClausePlainTokens(clause: B1ClauseView): B1Token[] {
  return clause.tokens.filter((token) => token.kind !== 'punct');
}

export function b1SentencePlainTokens(sentence: B1SentenceView): B1Token[] {
  return sentence.clauses.flatMap((clause) => b1ClausePlainTokens(clause));
}

export function b1SlotMatchesValue(slot: string, assertedValue: string | undefined, allowSchemaSuffix: boolean): boolean {
  const trimmedSlot = trimB1EdgePunctuation(slot);
  if (!trimmedSlot) return false;
  if (typeof assertedValue !== 'string' || assertedValue.trim().length === 0) {
    return !b1ValueTextHasBlockedStructure(trimmedSlot);
  }
  if (b1ValueTextHasBlockedStructure(assertedValue)) return false;
  const slotCompact = compactB1Normalized(trimmedSlot);
  if (!slotCompact) return false;
  const valueCompact = compactB1Normalized(assertedValue);
  if (!valueCompact) return true;
  if (slotCompact === valueCompact) return !b1ValueTextHasBlockedStructure(trimmedSlot);
  if (allowSchemaSuffix) {
    for (const head of b1GrammarList('schemaEn')) {
      if (slotCompact === `${valueCompact}${compactB1Normalized(head)}`) return true;
    }
  }
  return false;
}

export function b1ClauseHasAnaphor(clause: B1ClauseView): boolean {
  for (const token of clause.tokens) {
    if (token.kind !== 'word') continue;
    if (token.norm === 'it' || token.norm === 'them' || token.norm === 'this' || token.norm === 'that' || token.norm === 'these' || token.norm === 'those') return true;
  }
  return b1SpanHasClosedCue(clause.tokens, 0, clause.tokens.length, 'zhAnaphor');
}

export function b1SentenceHasAnaphor(sentence: B1SentenceView): boolean {
  return sentence.clauses.some((clause) => b1ClauseHasAnaphor(clause));
}

export function b1DirectiveBareValueValid(slot: string): boolean {
  if (!slot || /\s/u.test(slot) || /[.!?。！？，,;；:：、]/u.test(slot)) return false;
  const tokens = tokenizeB1Capped(slot).tokens;
  const plain = tokens.filter((token) => token.kind !== 'punct');
  if (plain.length !== 1) return false;
  const token = plain[0]!;
  if (token.kind === 'cjk') return Array.from(token.raw).length === 1;
  return token.kind === 'word' || token.kind === 'other-letter' || token.kind === 'symbol';
}

export function b1ChineseDirectiveSlotFromText(rawText: string): string | null {
  const text = trimB1EdgePunctuation(rawText);
  if (!text.startsWith('请记住')) return null;
  let rest = text.slice(3);
  if (!rest.startsWith('以后')) return null;
  rest = rest.slice(2);
  if (rest.startsWith('都')) rest = rest.slice(1);
  if (!rest.startsWith('使用')) return null;
  rest = rest.slice(2);
  if (!rest.endsWith('编辑')) return null;
  const slot = rest.slice(0, -2).trim();
  if (!slot || /[.!?。！？，,;；:：、]/u.test(slot)) return null;
  if (b1TextHasCategoryToken(slot, 'zhReason') || b1TextHasCategoryToken(slot, 'zhAssertVerbs')
    || b1TextHasCategoryToken(slot, 'zhAttributionMarkers') || b1TextHasCategoryToken(slot, 'zhQuestion')
    || b1TextHasCategoryToken(slot, 'zhConditional') || b1TextHasCategoryToken(slot, 'zhModal')
    || b1TextHasCategoryToken(slot, 'zhNeg') || b1TextHasCategoryToken(slot, 'zhHistory')
    || b1TextHasCategoryToken(slot, 'zhAttributionPreps') || b1TextHasCategoryToken(slot, 'zhPerception')
    || b1TextHasCategoryToken(slot, 'zhHedge')
    || b1TextHasCategoryToken(slot, 'enConj') || b1TextHasCategoryToken(slot, 'enReportVerbs')
    || b1TextHasCategoryToken(slot, 'enPerception') || b1TextHasCategoryToken(slot, 'enAssertVerbs')) return null;
  return slot;
}

export function b1ChineseDirectiveSlotText(sentence: B1SentenceView): string | null {
  return b1ChineseDirectiveSlotFromText(sentence.text);
}

export function b1EnglishDirectiveSlotText(sentence: B1SentenceView): string | null {
  const clause = sentence.clauses[sentence.clauses.length - 1];
  if (!clause) return null;
  const useToken = clause.tokens.find((token) => b1TokenInCategory(token, 'enDirectiveVerb'));
  if (!useToken) return null;
  const slot = trimB1EdgePunctuation(clause.text.slice(useToken.end));
  if (!slot || /[.!?。！？]/u.test(slot)) return null;
  if (b1TextHasCategoryToken(slot, 'enConj') || b1TextHasCategoryToken(slot, 'zhReason')) return null;
  return slot;
}

export function b1DirectiveSlotText(sentence: B1SentenceView): string | null {
  return b1ChineseDirectiveSlotText(sentence) ?? b1EnglishDirectiveSlotText(sentence);
}
