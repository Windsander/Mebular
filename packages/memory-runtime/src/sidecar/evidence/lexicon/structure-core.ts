import { HARD_LIMITS } from './hard-limits.js';
import { createStepBudget, currentStepBudget } from './step-budget.js';
import type { StepBudget } from './step-budget.js';
import type { LexiconView } from './lexicon-view.js';
import type { LexiconToken, TokenizerCore } from './tokenizer-core.js';

export const EVIDENCE_AUTH_CONTEXT_TRUNCATED_MARKER = '__B1_AUTH_CONTEXT_TRUNCATED__';

export interface Span {
  text: string;
  start: number;
  end: number;
}
export interface ClauseView extends Span {
  clauseId: string;
  tokens: LexiconToken[];
  valuePresent: boolean;
  capped: boolean;
}
export interface SentenceView extends Span {
  sentenceId: string;
  clauses: ClauseView[];
  valuePresent: boolean;
  capped: boolean;
}
export interface LineFenceBlock {
  readonly start: number;
  readonly end: number;
  readonly closed: boolean;
}
interface FenceLineInfo {
  readonly char: string;
  readonly len: number;
  readonly rest: string;
}
interface OpenFence {
  readonly start: number;
  readonly char: string;
  readonly len: number;
}
interface BlockquoteBranch {
  readonly endPos: number;
  readonly text: string;
}
export interface StructureDeps {
  readonly normalizeB1: (text: string) => string;
  readonly summaryQuoteKind?: string;
}
export interface QuoteContextEntry {
  readonly quote: string;
  readonly quoteKind?: string;
  readonly chunk?: { readonly text?: string };
  readonly meta?: { readonly spanStart?: number; readonly spanEnd?: number };
}
interface ChineseDirectiveConfig {
  readonly rememberSetId: string;
  readonly afterSetId: string;
  readonly douSetId: string;
  readonly useSetId: string;
  readonly editSetId: string;
  readonly forbiddenCatListKey: string;
  readonly slotPunctCcId: string;
}
export interface StructureCore {
  readonly EVIDENCE_AUTH_CONTEXT_TRUNCATED_MARKER: string;
  evidenceScanLineFences(text: string, b?: StepBudget): LineFenceBlock[];
  resolveQuoteContext(entry: QuoteContextEntry, b?: StepBudget): string;
  compactEvidenceNormalized(text: string, b?: StepBudget): string;
  clauseContainsEvidenceValue(text: string, assertedValue: string | undefined, b?: StepBudget): boolean;
  splitEvidenceSentenceSpans(text: string, b?: StepBudget): Span[];
  splitEvidenceClauseSpans(sentence: Span, b?: StepBudget): Span[];
  pushEvidenceSpan(out: Span[], text: string, rawStart: number, rawEnd: number, b?: StepBudget): void;
  buildEvidenceClauseView(span: Span, assertedValue: string | undefined, clauseId?: string, b?: StepBudget): ClauseView;
  buildEvidenceSentenceView(sentence: Span, assertedValue: string | undefined, sentenceId?: string, b?: StepBudget): SentenceView;
  evidenceSentenceSpansExceedCap(text: string, b?: StepBudget): boolean;
  parseEvidenceStructure(text: string, assertedValue: string | undefined, b?: StepBudget): SentenceView[];
  trimEvidenceEdgePunctuation(text: string, b?: StepBudget): string;
  evidenceListedPhrase(text: string, category: string, b?: StepBudget): string | null;
  evidenceContainsPhrase(text: string, category: string, b?: StepBudget): boolean;
  evidenceTextHasClosedCue(text: string, category?: string, b?: StepBudget): boolean;
  evidenceTokensHaveCategoryCue(tokens: readonly LexiconToken[], category: string, b?: StepBudget): boolean;
  evidenceClauseHasCategoryCue(clause: ClauseView, category: string, b?: StepBudget): boolean;
  evidenceSentenceHasCategoryCue(sentence: SentenceView, category: string, b?: StepBudget): boolean;
  evidenceTokensHaveAnomalousCue(tokens: readonly LexiconToken[], b?: StepBudget): boolean;
  evidenceTokenInCategory(token: LexiconToken, category: string, b?: StepBudget): boolean;
  evidenceTextHasCategoryToken(text: string, category: string, b?: StepBudget): boolean;
  evidenceClausePlainTokens(clause: ClauseView, b?: StepBudget): LexiconToken[];
  evidenceSentencePlainTokens(sentence: SentenceView, b?: StepBudget): LexiconToken[];
  evidenceSlotMatchesValue(slot: string, assertedValue: string | undefined, allowSchemaSuffix: boolean, b?: StepBudget): boolean;
  evidenceClauseHasAnaphor(clause: ClauseView, b?: StepBudget): boolean;
  evidenceSentenceHasAnaphor(sentence: SentenceView, b?: StepBudget): boolean;
  evidenceDirectiveBareValueValid(slot: string, b?: StepBudget): boolean;
  evidenceChineseDirectiveSlotFromText(rawText: string, b?: StepBudget): string | null;
  evidenceChineseDirectiveSlotText(sentence: SentenceView, b?: StepBudget): string | null;
  evidenceEnglishDirectiveSlotText(sentence: SentenceView, b?: StepBudget): string | null;
  evidenceDirectiveSlotText(sentence: SentenceView, b?: StepBudget): string | null;
  chineseDirectiveSlotFromTextWithConfig(rawText: string, cfg: ChineseDirectiveConfig, b?: StepBudget): string | null;
  isB1TrueSentenceBoundaryDot(text: string, index: number, b?: StepBudget): boolean;
}

export function createStructureCore(C: LexiconView, tok: TokenizerCore, deps: StructureDeps): StructureCore {
  const normalizeB1 = deps.normalizeB1;
  const localB = (b?: StepBudget): StepBudget => b || (currentStepBudget() || createStepBudget(HARD_LIMITS.maxDecisionSharedSteps));
  const cpNewline = C.ccFirstCpKey('newlineChar');
  const chNewline = String.fromCodePoint(cpNewline);
  const chDot = String.fromCodePoint(C.ccFirstCpKey('dotChar'));
  const cpCr = C.ccFirstCpKey('crChar');
  const chCr = String.fromCodePoint(cpCr);
  const cpGt = C.ccFirstCpKey('blockquoteMarker');

  function parseB1FenceLine(line: string, b: StepBudget): FenceLineInfo | null {
    let s = line;
    if (s.length > 0 && s.charCodeAt(s.length - 1) === cpCr) s = s.slice(0, -1);
    let i = 0;
    while (i < s.length) {
      b.tick();
      const cp = s.codePointAt(i), ch = String.fromCodePoint(cp!);
      if (!C.ccKeyHas('jsWhitespace', ch, b)) break;
      i += ch.length;
    }
    if (i >= s.length) return null;
    const firstCp = s.codePointAt(i);
    const firstCh = String.fromCodePoint(firstCp!);
    if (!C.ccKeyHas('fenceMarkers', firstCh, b)) return null;
    let j = i;
    while (j < s.length && s[j] === firstCh) { b.tick(); j++; }
    const runLen = j - i;
    if (runLen < C.num('fenceMinRun')) return null;
    const rest = s.slice(j);
    if (rest.includes(chCr) || rest.includes(chNewline)) return null;
    return { char: firstCh, len: runLen, rest };
  }

  function evidenceScanLineFences(text: string, b: StepBudget = localB()): LineFenceBlock[] {
    b = localB(b);
    const blocks: LineFenceBlock[] = [];
    let open: OpenFence | null = null, pos = 0;
    while (pos <= text.length) {
      b.tick();
      const newline = text.indexOf(chNewline, pos);
      const lineEnd = newline === -1 ? text.length : newline;
      const lineNext = newline === -1 ? lineEnd : newline + 1;
      const info = parseB1FenceLine(text.slice(pos, lineEnd), b);
      if (info) {
        if (!open) open = { start: pos, char: info.char, len: info.len };
        else if (info.char === open.char && info.len >= open.len && info.rest.trim().length === 0) {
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

  function stripB1ClosedFenceBlocks(text: string, base: number, blocks: readonly LineFenceBlock[], b: StepBudget): string {
    b = localB(b);
    let out = '', cursor = base;
    const end = base + text.length;
    for (const block of blocks) {
      b.tick();
      if (!block.closed) continue;
      const from = Math.max(base, block.start), to = Math.min(end, block.end);
      if (to <= from) continue;
      if (from > cursor) out += text.slice(cursor - base, from - base);
      out += chNewline;
      cursor = Math.max(cursor, to);
    }
    if (cursor < end) out += text.slice(cursor - base);
    return out;
  }

  function isB1TrueSentenceBoundaryDot(text: string, index: number, b: StepBudget = localB()): boolean {
    b = localB(b);
    const prev = text[index - 1] ?? '', next = text[index + 1] ?? '';
    if (prev && next && C.ccKeyHas('asciiDigit', prev, b) && C.ccKeyHas('asciiDigit', next, b)) return false;
    const w1 = C.num('dotWindowHalfChars'), w2 = C.num('dotLookaheadWindowChars');
    const windowText = text.slice(Math.max(0, index - w1), Math.min(text.length, index + w2));
    // \.\s*\.\s*\. regex-free search with cursor advance matching JS regex semantics:
    const wCps = Array.from(windowText);
    let foundDots = false;
    for (let s = 0; s < wCps.length && !foundDots; s++) {
      b.tick();
      if (wCps[s]!.codePointAt(0) !== C.ccFirstCpKey('dotChar')) continue;
      let k = s + 1;
      while (k < wCps.length && C.ccKeyHas('jsWhitespace', wCps[k]!, b)) { b.tick(); k++; }
      if (k >= wCps.length || k === s + 1 && false) continue;
      if (wCps[k]!.codePointAt(0) !== C.ccFirstCpKey('dotChar')) continue;
      let m = k + 1;
      while (m < wCps.length && C.ccKeyHas('jsWhitespace', wCps[m]!, b)) { b.tick(); m++; }
      if (m < wCps.length && wCps[m]!.codePointAt(0) === C.ccFirstCpKey('dotChar')) foundDots = true;
    }
    if (foundDots) return false;

    const beforeWindow = text.slice(Math.max(0, index - C.num('dotBeforeWindowChars')), index + 1);
    // /(?:^|[^A-Za-z])(?:[A-Za-z]{1,3}\.){2,}$/u
    let abbrevMatch = false;
    for (let s = 0; s < beforeWindow.length && !abbrevMatch; s++) {
      b.tick();
      if (s > 0 && C.ccKeyHas('asciiLetter', beforeWindow[s - 1], b)) continue; // preceding char inside slice must be non-letter or s===0
      if (s > 0 && beforeWindow[s] && C.ccKeyHas('asciiLetter', beforeWindow[s], b)) { /* handled by tail pattern */ }
      // Check suffix starting at s consists of >=2 groups of [A-Za-z]{1,3}\. reaching exact end:
      let p = s, groups = 0, ok = true;
      while (p < beforeWindow.length) {
        b.tick();
        let letters = 0;
        while (p < beforeWindow.length && letters < 3 && C.ccKeyHas('asciiLetter', beforeWindow[p], b)) { b.tick(); p++; letters++; }
        if (letters < 1 || p >= beforeWindow.length || beforeWindow[p] !== '.') { ok = false; break; }
        p++; groups++;
      }
      if (ok && groups >= 2 && p === beforeWindow.length) abbrevMatch = true;
    }
    if (abbrevMatch) return false;

    let cursor = index + 1;
    while (cursor < text.length && C.ccKeyHas('dotBoundaryCloseQuote', text[cursor], b)) { b.tick(); cursor++; }
    const closingLen = cursor - (index + 1);
    while (cursor < text.length && C.ccKeyHas('jsWhitespace', text[cursor], b)) { b.tick(); cursor++; }
    const whitespaceLen = cursor - (index + 1) - closingLen;
    if (cursor >= text.length) return true;
    if (closingLen === 0 && whitespaceLen === 0) return false;
    return !C.ccKeyHas('asciiLower', text[cursor], b);
  }

  function tryBqBranchAt(prefix: string, cur: number, mode: string, b: StepBudget): BlockquoteBranch | null {
    const len = prefix.length;
    let p = mode === 'start' ? cur : cur + 1;
    while (p < len && C.ccKeyHas('spaceOrTab', prefix[p], b)) { b.tick(); p++; }
    if (p < len && prefix.codePointAt(p) === cpGt) {
      while (p < len && prefix.codePointAt(p) !== cpNewline) { b.tick(); p++; }
      const hadNewline = p < len && prefix.codePointAt(p) === cpNewline;
      if (hadNewline) p++;
      return { endPos: p, text: hadNewline ? chNewline : '' };
    }
    return null;
  }

  function stripBlockquoteLinesOutsideQuote(prefix: string, b: StepBudget): string {
    b = localB(b);
    let out = '', cursor = 0;
    while (cursor < prefix.length) {
      b.tick();
      let m: BlockquoteBranch | null = null;
      if (cursor === 0) m = tryBqBranchAt(prefix, cursor, 'start', b);
      if (!m && cursor < prefix.length && prefix.codePointAt(cursor) === cpNewline) m = tryBqBranchAt(prefix, cursor, 'nl', b);
      if (m) { out += m.text; cursor = m.endPos; }
      else { out += prefix[cursor]; cursor++; }
    }
    return out;
  }

  function resolveQuoteContext(entry: QuoteContextEntry, b: StepBudget = localB()): string {
    b = localB(b);
    const chunk = entry.chunk, quote = typeof entry.quote === 'string' ? entry.quote : '';
    if (!chunk || typeof chunk.text !== 'string' || entry.quoteKind === deps.summaryQuoteKind) return quote;
    const start = entry.meta?.spanStart, end = entry.meta?.spanEnd;
    if (typeof start !== 'number' || typeof end !== 'number' || start < 0 || end > chunk.text.length) return quote;
    const fenceBlocks = evidenceScanLineFences(chunk.text, b);
    if (fenceBlocks.some((block) => start < block.end && end > block.start)) {
      return '```' + chNewline + chunk.text.slice(Math.max(0, start - 200), Math.min(chunk.text.length, end + 120));
    }
    const windowStart = Math.max(0, start - HARD_LIMITS.windowCodeUnits);
    const prefixTruncated = windowStart > 0;
    let prefix = chunk.text.slice(windowStart, start);
    prefix = stripB1ClosedFenceBlocks(prefix, windowStart, fenceBlocks, b);
    const quoteLineStart = chunk.text.lastIndexOf(chNewline, Math.max(0, start - 1)) + 1;
    const quoteLinePrefix = chunk.text.slice(quoteLineStart, start);
    // quoteInsideBlockquote: /^\s*>\s?/u
    let qi = 0;
    const qCps = Array.from(quoteLinePrefix);
    while (qi < qCps.length && C.ccKeyHas('jsWhitespace', qCps[qi]!, b)) { b.tick(); qi++; }
    const quoteInsideBlockquote = qi < qCps.length && qCps[qi]!.codePointAt(0) === cpGt;
    if (!quoteInsideBlockquote) prefix = stripBlockquoteLinesOutsideQuote(prefix, b);
    if (prefixTruncated) prefix = `${EVIDENCE_AUTH_CONTEXT_TRUNCATED_MARKER} ${prefix}`;
    const quoteText = chunk.text.slice(start, end);
    let suffix = chunk.text.slice(end, end + HARD_LIMITS.windowCodeUnits);
    suffix = stripB1ClosedFenceBlocks(suffix, end, fenceBlocks, b);
    const suffixTruncated = chunk.text.length > end + HARD_LIMITS.windowCodeUnits;
    if (suffixTruncated) suffix = `${suffix} ${EVIDENCE_AUTH_CONTEXT_TRUNCATED_MARKER}`;
    return prefix + quoteText + suffix;
  }

  function compactEvidenceNormalized(text: string, b: StepBudget = localB()): string {
    b = localB(b);
    let out = '';
    for (const ch of normalizeB1(text).toLowerCase()) { b.tick(); if (!C.ccKeyHas('jsWhitespace', ch, b)) out += ch; }
    return out;
  }

  function clauseContainsEvidenceValue(text: string, assertedValue: string | undefined, b: StepBudget = localB()): boolean {
    b = localB(b);
    if (typeof assertedValue !== 'string' || assertedValue.trim().length === 0) return false;
    if (assertedValue.length > HARD_LIMITS.maxInputCodeUnits) return false;
    const value = compactEvidenceNormalized(assertedValue, b);
    return value.length > 0 && compactEvidenceNormalized(text, b).includes(value);
  }

  function pushEvidenceSpan(out: Span[], text: string, rawStart: number, rawEnd: number, b: StepBudget = localB()): void {
    let start = rawStart, end = rawEnd;
    while (start < end && C.ccKeyHas('jsWhitespace', text[start], b)) { b.tick(); start++; }
    while (end > start && C.ccKeyHas('jsWhitespace', text[end - 1], b)) { b.tick(); end--; }
    if (end > start) out.push({ text: text.slice(start, end), start, end });
  }

  function splitEvidenceSentenceSpans(text: string, b: StepBudget = localB()): Span[] {
    b = localB(b);
    const spans: Span[] = [];
    let start = 0;
    for (let index = 0; index < text.length; index++) {
      b.tick();
      const ch = text[index];
      const boundary = ch === chNewline || C.ccKeyHas('sentenceHardEnd', ch, b)
        || (ch === chDot && isB1TrueSentenceBoundaryDot(text, index, b));
      if (!boundary) continue;
      pushEvidenceSpan(spans, text, start, index + 1, b);
      start = index + 1;
    }
    pushEvidenceSpan(spans, text, start, text.length, b);
    return spans;
  }

  function splitEvidenceClauseSpans(sentence: Span, b: StepBudget = localB()): Span[] {
    b = localB(b);
    const relative: Span[] = [];
    let relativeStart = 0;
    for (let i = 0; i < sentence.text.length; i++) {
      b.tick();
      if (!C.ccKeyHas('clauseSep', sentence.text[i], b)) continue;
      pushEvidenceSpan(relative, sentence.text, relativeStart, i, b);
      relativeStart = i + 1;
    }
    pushEvidenceSpan(relative, sentence.text, relativeStart, sentence.text.length, b);
    return relative.map((span) => ({ text: span.text, start: sentence.start + span.start, end: sentence.start + span.end }));
  }

  function buildEvidenceClauseView(span: Span, assertedValue: string | undefined, clauseId = 's0c0', b: StepBudget = localB()): ClauseView {
    b = localB(b);
    const { tokens, capped } = tok.tokenizeEvidenceCapped(span.text, b);
    tok.markEvidenceValueOverlay(tokens, assertedValue, b);
    return { ...span, clauseId, tokens, valuePresent: tokens.some((t) => t.isValue), capped };
  }

  function buildEvidenceSentenceView(sentence: Span, assertedValue: string | undefined, sentenceId = 's0', b: StepBudget = localB()): SentenceView {
    b = localB(b);
    const clauseSpans = splitEvidenceClauseSpans(sentence, b);
    const truncatedClauses = clauseSpans.length > HARD_LIMITS.maxClauses;
    const clauses = clauseSpans.slice(0, HARD_LIMITS.maxClauses).map((cl, ci) => buildEvidenceClauseView(cl, assertedValue, `${sentenceId}c${ci}`, b));
    return {
      ...sentence, sentenceId, clauses,
      valuePresent: clauses.some((cl) => cl.valuePresent),
      capped: truncatedClauses || clauses.some((cl) => cl.capped),
    };
  }

  function evidenceSentenceSpansExceedCap(text: string, b: StepBudget = localB()): boolean {
    b = localB(b);
    return splitEvidenceSentenceSpans(text, b).length > HARD_LIMITS.maxSentenceScan;
  }

  function parseEvidenceStructure(text: string, assertedValue: string | undefined, b: StepBudget = localB()): SentenceView[] {
    b = localB(b);
    const spans = splitEvidenceSentenceSpans(text, b);
    return spans.slice(0, HARD_LIMITS.maxSentenceScan).map((span, i) => buildEvidenceSentenceView(span, assertedValue, `s${i}`, b)).filter((s) => s.text.length > 0);
  }

  function trimEvidenceEdgePunctuation(text: string, b: StepBudget = localB()): string {
    b = localB(b);
    const cps = Array.from(text);
    let s = 0, e = cps.length;
    while (s < e && C.ccKeyHas('trimEdge', cps[s], b)) { b.tick(); s++; }
    while (e > s && C.ccKeyHas('trimEdge', cps[e - 1], b)) { b.tick(); e--; }
    return cps.slice(s, e).join('');
  }

  function evidenceListedPhrase(text: string, category: string, b: StepBudget = localB()): string | null {
    b = localB(b);
    const lower = text.toLowerCase();
    let best: string | null = null;
    for (const phrase of C.listCat(category)) {
      b.tick();
      const candidate = phrase.toLowerCase();
      if (lower.startsWith(candidate) && (!best || candidate.length > best.length)) best = candidate;
    }
    return best;
  }

  function evidenceTokenInCategory(token: LexiconToken, category: string, b: StepBudget = localB()): boolean {
    b = localB(b);
    if (C.hasCat(category, token.norm, b)) return true;
    const folded = tok.foldEvidenceClosedToken(token.norm, b);
    if (folded !== token.norm && C.hasCat(category, folded, b)) return true;
    return token.kind === 'word' && tok.tokenMatchesEvidenceGluedCategory(token, category, b);
  }

  function evidenceTokensHaveCategoryCue(tokens: readonly LexiconToken[], category: string, b: StepBudget = localB()): boolean {
    b = localB(b);
    return tok.evidenceSpanHasClosedCue(tokens, 0, tokens.length, category, b)
      || tokens.some((t) => { b.tick(); return t.kind !== 'punct' && evidenceTokenInCategory(t, category, b); });
  }

  function evidenceContainsPhrase(text: string, category: string, b: StepBudget = localB()): boolean {
    b = localB(b);
    const { tokens } = tok.tokenizeEvidenceCapped(text, b);
    return evidenceTokensHaveCategoryCue(tokens, category, b);
  }
  function evidenceTextHasClosedCue(text: string, category: string | undefined, b: StepBudget = localB()): boolean {
    b = localB(b);
    const { tokens } = tok.tokenizeEvidenceCapped(text, b);
    return tok.evidenceSpanHasClosedCue(tokens, 0, tokens.length, category || undefined, b);
  }
  function evidenceClauseHasCategoryCue(clause: ClauseView, category: string, b: StepBudget): boolean {
    return evidenceTokensHaveCategoryCue(clause.tokens, category, b);
  }
  function evidenceSentenceHasCategoryCue(sentence: SentenceView, category: string, b: StepBudget = localB()): boolean {
    b = localB(b);
    return sentence.clauses.some((c) => { b.tick(); return evidenceClauseHasCategoryCue(c, category, b); });
  }
  function evidenceTokensHaveAnomalousCue(tokens: readonly LexiconToken[], b: StepBudget = localB()): boolean {
    b = localB(b);
    let cursor = 0;
    while (cursor < tokens.length) {
      b.tick();
      const match = tok.evidenceSpanFindClosedCue(tokens, cursor, tokens.length, undefined, b);
      if (!match) return false;
      if (match.anomalous) {
        let hasNonValue = false;
        for (let i = match.startToken; i <= match.endToken; i++) { b.tick(); if (!tokens[i]!.isValue) hasNonValue = true; }
        if (hasNonValue) return true;
      }
      cursor = match.endToken + 1;
    }
    return false;
  }
  function evidenceTextHasCategoryToken(text: string, category: string, b: StepBudget = localB()): boolean {
    b = localB(b);
    const { tokens } = tok.tokenizeEvidenceCapped(text, b);
    return evidenceTokensHaveCategoryCue(tokens, category, b);
  }
  function evidenceClausePlainTokens(clause: ClauseView, _b: StepBudget = localB()): LexiconToken[] {
    return clause.tokens.filter((t) => t.kind !== 'punct');
  }
  function evidenceSentencePlainTokens(sentence: SentenceView, b: StepBudget = localB()): LexiconToken[] {
    b = localB(b);
    return sentence.clauses.flatMap((c) => evidenceClausePlainTokens(c, b));
  }

  function evidenceSlotMatchesValue(slot: string, assertedValue: string | undefined, allowSchemaSuffix: boolean, b: StepBudget = localB()): boolean {
    b = localB(b);
    const trimmedSlot = trimEvidenceEdgePunctuation(slot, b);
    if (!trimmedSlot) return false;
    if (typeof assertedValue !== 'string' || assertedValue.trim().length === 0) return !tok.evidenceValueTextHasBlockedStructure(trimmedSlot, b);
    if (tok.evidenceValueTextHasBlockedStructure(assertedValue, b)) return false;
    const slotCompact = compactEvidenceNormalized(trimmedSlot, b);
    if (!slotCompact) return false;
    const valueCompact = compactEvidenceNormalized(assertedValue, b);
    if (!valueCompact) return true;
    if (slotCompact === valueCompact) return !tok.evidenceValueTextHasBlockedStructure(trimmedSlot, b);
    if (allowSchemaSuffix) {
      const cats = C.cats('slotSchemaSuffixCategories');
      for (const cat of cats) {
        for (const head of C.listCat(cat)) {
          b.tick();
          if (slotCompact === `${valueCompact}${compactEvidenceNormalized(head, b)}`) return true;
        }
      }
    }
    return false;
  }

  function evidenceClauseHasAnaphor(clause: ClauseView, b: StepBudget = localB()): boolean {
    b = localB(b);
    const anaphorSet = C.listSet(C.setRefId('enAnaphorPronounSet'));
    const anaphorSetObj = new Set(anaphorSet);
    for (const token of clause.tokens) {
      b.tick();
      if (token.kind !== 'word') continue;
      if (anaphorSetObj.has(token.norm)) return true;
    }
    return tok.evidenceSpanHasClosedCue(clause.tokens, 0, clause.tokens.length, C.cat('anaphorZhCategory'), b);
  }
  function evidenceSentenceHasAnaphor(sentence: SentenceView, b: StepBudget = localB()): boolean {
    b = localB(b);
    return sentence.clauses.some((c) => { b.tick(); return evidenceClauseHasAnaphor(c, b); });
  }

  function evidenceDirectiveBareValueValid(slot: string, b: StepBudget = localB()): boolean {
    b = localB(b);
    if (!slot || anySpaceOrPunct(slot, b)) return false;
    const { tokens } = tok.tokenizeEvidenceCapped(slot, b);
    const plain = tokens.filter((t) => t.kind !== 'punct');
    if (plain.length !== 1) return false;
    const t = plain[0]!;
    if (t.kind === 'cjk') return Array.from(t.raw).length === 1;
    return t.kind === 'word' || t.kind === 'other-letter' || t.kind === 'symbol';
  }

  function anySpaceOrPunct(slot: string, b: StepBudget): boolean {
    for (const ch of slot) {
      b.tick();
      if (C.ccKeyHas('jsWhitespace', ch, b) || C.ccKeyHas('slotBareForbiddenPunct', ch, b)) return true;
    }
    return false;
  }

  // Parameterized Chinese directive slot helper (takes config via pack setEntryRefs/charClassRefs/categoryLists)
  function chineseDirectiveSlotFromTextWithConfig(rawText: string, cfg: ChineseDirectiveConfig, b: StepBudget = localB()): string | null {
    b = localB(b);
    const text = trimEvidenceEdgePunctuation(rawText, b);
    const rem = C.listSet(cfg.rememberSetId), aft = C.listSet(cfg.afterSetId), dou = C.listSet(cfg.douSetId), use = C.listSet(cfg.useSetId), ed = C.listSet(cfg.editSetId);
    const startsWithAny = (s: string, arr: readonly string[]): string | null => arr.find((x) => s.startsWith(x)) || null;
    const r1 = startsWithAny(text, rem);
    if (!r1) return null;
    let rest = text.slice(r1.length);
    const r2 = startsWithAny(rest, aft);
    if (!r2) return null;
    rest = rest.slice(r2.length);
    const r3 = startsWithAny(rest, dou);
    if (r3) rest = rest.slice(r3.length);
    const r4 = startsWithAny(rest, use);
    if (!r4) return null;
    rest = rest.slice(r4.length);
    // endsWith edit (2 chars literal in seed; use matched surface length)
    const editMatch = ed.find((x) => rest.endsWith(x));
    if (!editMatch) return null;
    const slot = rest.slice(0, rest.length - editMatch.length).trim();
    if (!slot || anyPunctIn(slot, cfg.slotPunctCcId, b)) return null;
    const forbidCats = C.cats(cfg.forbiddenCatListKey);
    for (const cat of forbidCats) {
      b.tick();
      if (evidenceTextHasCategoryToken(slot, cat, b)) return null;
    }
    return slot;
  }

  function anyPunctIn(s: string, ccId: string, b: StepBudget): boolean {
    for (const ch of s) { b.tick(); if (C.ccHas(ccId, ch, b)) return true; }
    return false;
  }

  function zhDirectiveConfig(): ChineseDirectiveConfig {
    return {
      rememberSetId: C.setRefId('zhDirRemember'), afterSetId: C.setRefId('zhDirAfter'), douSetId: C.setRefId('zhDirDou'),
      useSetId: C.setRefId('zhDirUse'), editSetId: C.setRefId('zhDirEdit'),
      forbiddenCatListKey: 'zhDirectiveSlotForbiddenCategories', slotPunctCcId: C.ccRefId('slotBareForbiddenPunct'),
    };
  }

  function evidenceChineseDirectiveSlotFromText(rawText: string, b: StepBudget = localB()): string | null {
    return chineseDirectiveSlotFromTextWithConfig(rawText, zhDirectiveConfig(), b);
  }
  function evidenceChineseDirectiveSlotText(sentence: SentenceView, b: StepBudget = localB()): string | null {
    return evidenceChineseDirectiveSlotFromText(sentence.text, b);
  }

  function evidenceEnglishDirectiveSlotText(sentence: SentenceView, b: StepBudget = localB()): string | null {
    b = localB(b);
    const clause = sentence.clauses[sentence.clauses.length - 1];
    if (!clause) return null;
    const dirCat = C.cat('englishDirectiveVerbCatKey');
    const useToken = clause.tokens.find((t) => { b.tick(); return evidenceTokenInCategory(t, dirCat, b); });
    if (!useToken) return null;
    const slot = trimEvidenceEdgePunctuation(clause.text.slice(useToken.end), b);
    if (!slot || anyPunctIn(slot, C.ccRefId('slotEndPunct'), b)) return null;
    const forbidCats = C.cats('englishDirectiveSlotForbiddenCategories');
    for (const cat of forbidCats) if (evidenceTextHasCategoryToken(slot, cat, b)) return null;
    return slot;
  }

  function evidenceDirectiveSlotText(sentence: SentenceView, b: StepBudget = localB()): string | null {
    b = localB(b);
    return evidenceChineseDirectiveSlotText(sentence, b) || evidenceEnglishDirectiveSlotText(sentence, b);
  }

  return {
    EVIDENCE_AUTH_CONTEXT_TRUNCATED_MARKER,
    evidenceScanLineFences, resolveQuoteContext, compactEvidenceNormalized, clauseContainsEvidenceValue,
    splitEvidenceSentenceSpans, splitEvidenceClauseSpans, pushEvidenceSpan, buildEvidenceClauseView, buildEvidenceSentenceView,
    evidenceSentenceSpansExceedCap, parseEvidenceStructure, trimEvidenceEdgePunctuation, evidenceListedPhrase,
    evidenceContainsPhrase, evidenceTextHasClosedCue, evidenceTokensHaveCategoryCue, evidenceClauseHasCategoryCue,
    evidenceSentenceHasCategoryCue, evidenceTokensHaveAnomalousCue, evidenceTokenInCategory, evidenceTextHasCategoryToken,
    evidenceClausePlainTokens, evidenceSentencePlainTokens, evidenceSlotMatchesValue, evidenceClauseHasAnaphor, evidenceSentenceHasAnaphor,
    evidenceDirectiveBareValueValid, evidenceChineseDirectiveSlotFromText, evidenceChineseDirectiveSlotText,
    evidenceEnglishDirectiveSlotText, evidenceDirectiveSlotText,
    chineseDirectiveSlotFromTextWithConfig,
    isB1TrueSentenceBoundaryDot,
  };
}
