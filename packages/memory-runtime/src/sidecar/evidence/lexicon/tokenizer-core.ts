import { HARD_LIMITS } from './hard-limits.js';
import { createStepBudget, currentStepBudget } from './step-budget.js';
import type { StepBudget } from './step-budget.js';
import type { LexiconAffixSpec, LexiconView } from './lexicon-view.js';

// Generic Lexicon-driven tokenizer, closed-cue scanner and P2 value guard (P3a..P3d).
// Zero hardcoded lexical words / cue categories: all come from Lexicon view C.

export type LexiconTokenKind = 'word' | 'cjk' | 'other-letter' | 'symbol' | 'punct';
export interface LexiconToken {
  raw: string;
  norm: string;
  start: number;
  end: number;
  kind: LexiconTokenKind;
  isValue: boolean;
}
export interface LexiconClosedCueMatch {
  startToken: number;
  endToken: number;
  offset: number;
  cue: string;
  categories: readonly string[];
  phrase: boolean;
  clean: boolean;
  anomalous: boolean;
}
export interface LexiconDelimiterScan {
  maxNesting: number;
  unclosed: boolean;
  unclosedOffset: number;
  overflow: boolean;
  overflowOffset: number;
}
export interface TokenizerDeps {
  readonly normalizeB1: (text: string) => string;
}
export interface TokenBounds {
  readonly hint: number;
  readonly cueLen: number;
  readonly cueTokens: number;
}
export interface TokenMeta {
  token: LexiconToken;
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
interface CanonCueRecord {
  categories: string[];
  singleCategories: string[];
  parts: string[][];
  single: boolean;
}
interface GroupSurfaceParts {
  L: string;
  surface: string;
  sForSeg: string;
  lettersRaw: string;
  noisy: boolean;
  hasCombiningMark: boolean;
  cuts: number[];
}
export interface TokenizerCore {
  normalizeEvidencePossessiveSpacing(input: string, b?: StepBudget): string;
  normalizeEvidenceTokenNorm(raw: string, b?: StepBudget): string;
  isEvidenceHanChar(ch: string, b?: StepBudget): boolean;
  consumeEvidenceLatinAtom(text: string, start: number, b?: StepBudget): number;
  consumeEvidenceSymbolCluster(text: string, start: number, b?: StepBudget): number;
  foldEvidenceClosedToken(norm: string, b?: StepBudget): string;
  foldEvidenceSurfaceText(text: string, b?: StepBudget): string;
  evidenceTextHasPossessiveCue(text: string, b?: StepBudget): boolean;
  tokenIsInflectedClosedVerb(norm: string, category?: string, b?: StepBudget): boolean;
  tokenIsGerundClosedVerb(norm: string, b?: StepBudget): boolean;
  evidenceSpanFindClosedCue(tokens: readonly LexiconToken[], start: number, end: number, category?: string, b?: StepBudget): LexiconClosedCueMatch | null;
  evidenceSpanHasClosedCue(tokens: readonly LexiconToken[], start: number, end: number, category?: string, b?: StepBudget): boolean;
  evidenceSpanHasLeadingDetArticleGlue(tokens: readonly LexiconToken[], start: number, end: number, b?: StepBudget): boolean;
  isEvidenceP2DbOpaqueAtomV3(value: string | undefined, b?: StepBudget): boolean;
  evidenceValueTextHasBlockedStructure(value: string | undefined, b?: StepBudget): boolean;
  tokenMatchesEvidenceGluedCategory(token: LexiconToken, category: string, b?: StepBudget): boolean;
  tokenHasEvidenceGluedClosedStructure(token: LexiconToken, b?: StepBudget): boolean;
  markEvidenceValueOverlay(tokens: LexiconToken[], assertedValue: string | undefined, b?: StepBudget): void;
  scanEvidenceDelimiters(text: string, b?: StepBudget): LexiconDelimiterScan;
  tokenizeEvidenceCapped(text: string, b?: StepBudget): { tokens: LexiconToken[]; capped: boolean };
  b1ValueMetasAllowed(metas: TokenMeta[], vs: number, ve: number, b?: StepBudget): boolean;
  b1GroupValueOk(g: readonly TokenMeta[], b?: StepBudget): boolean;
  buildB1TokenMeta(tokens: readonly LexiconToken[], b?: StepBudget): TokenMeta[];
  tokenIsInflectedFolded(folded: string, category: string | undefined, b?: StepBudget): boolean;
  tokenIsGerundFolded(folded: string, b?: StepBudget): boolean;
  foldB1SurfaceForPossessive(text: string, b?: StepBudget): string;
  readonly bounds: TokenBounds;
}

export function createTokenizerCore(C: LexiconView, deps: TokenizerDeps): TokenizerCore {
  const normalizeB1 = deps.normalizeB1;
  const chStraightApo = String.fromCodePoint(C.ccFirstCpKey('straightApostrophe'));
  const cpDot = C.ccFirstCpKey('dotChar');
  const cpSlash = C.ccFirstCpKey('slashChar');
  const cpZwj = C.ccFirstCpKey('zwjChar');
  const cpBom = C.ccFirstCpKey('bomChar');
  const sSuffix = C.setEntryFirst(C.setRefId('possessiveSuffixLetterS'));
  const tSuffix = C.setEntryFirst(C.setRefId('contractionSuffixLetterT'));
  const nPrefix = C.setEntryFirst(C.setRefId('contractionPrefixLetterN'));
  const eLetter = C.setEntryFirst(C.setRefId('letterESuffix'));

  const compileB = createStepBudget(HARD_LIMITS.maxDecisionSharedSteps);
  // Precompiled static O(1) code-point lookup sets for small strip char-classes (bounded few-thousand code points each):
  const ccSetAsciiPrint = C.ccKeySetForKey('foldAsciiPrintable');
  const ccSetAsciiStrip = C.ccKeySetForKey('foldAsciiStrip');
  const ccSetNonAsciiStrip = C.ccKeySetForKey('foldNonAsciiStrip');
  const ccSetRawCleanStrip = C.ccKeySetForKey('rawCleanStrip');
  const localB = (b?: StepBudget): StepBudget => b || (currentStepBudget() || createStepBudget(HARD_LIMITS.maxDecisionSharedSteps));
  const firstCp = (s: string): number => (s.codePointAt(0) === undefined ? -1 : s.codePointAt(0)!);
  const singleCpEq = (s: string, cp: number): boolean => s.length === String.fromCodePoint(cp).length && s.codePointAt(0) === cp;
  const anyCp = (s: string, key: string, b: StepBudget): boolean => {
    for (const ch of s) { b.tick(); if (C.ccKeyHas(key, ch, b)) return true; }
    return false;
  };
  const allCp = (s: string, key: string, b: StepBudget): boolean => {
    for (const ch of s) { b.tick(); if (!C.ccKeyHas(key, ch, b)) return false; }
    return true;
  };
  const asciiDigitsOnly = (s: string, b: StepBudget): boolean => s.length > 0 && allCp(s, 'asciiDigit', b);

  function normalizeEvidencePossessiveSpacing(input: string, b?: StepBudget): string {
    b = localB(b);
    const cps = Array.from(input);
    let out = '';
    let i = 0;
    while (i < cps.length) {
      b.tick();
      if (C.ccKeyHas('posPreChar', cps[i], b)) {
        let j = i + 1;
        while (j < cps.length && C.ccKeyHas('jsWhitespace', cps[j], b)) { b.tick(); j++; }
        if (j < cps.length && C.ccKeyHas('posApostrophe', cps[j], b)) {
          let k = j + 1;
          while (k < cps.length && C.ccKeyHas('jsWhitespace', cps[k], b)) { b.tick(); k++; }
          if (k < cps.length && cps[k] === sSuffix) {
            const nextCh = k + 1 < cps.length ? cps[k + 1] : '';
            if (nextCh === '' || !C.ccKeyHas('asciiWordChar', nextCh, b)) {
              out += cps[i] + chStraightApo + sSuffix;
              i = k + 1;
              continue;
            }
          }
        }
      }
      out += cps[i];
      i++;
    }
    return out;
  }

  function normalizeEvidenceTokenNorm(raw: string, b?: StepBudget): string {
    b = localB(b);
    let out = '';
    for (const ch of normalizeB1(raw).toLowerCase()) {
      b.tick();
      out += C.ccKeyHas('apostropheCurlyVariants', ch, b) ? chStraightApo : ch;
    }
    return out;
  }

  function isEvidenceHanChar(ch: string, b?: StepBudget): boolean {
    b = localB(b);
    return C.ccKeyHas('hanCharExact', ch, b);
  }

  function consumeEvidenceLatinAtom(text: string, start: number, b?: StepBudget): number {
    b = localB(b);
    let index = start;
    while (index < text.length) {
      b.tick();
      const cp = text.codePointAt(index);
      if (cp === undefined) break;
      const ch = String.fromCodePoint(cp);
      if (C.ccKeyHas('latinAtomChar', ch, b)) { index += ch.length; continue; }
      if (cp === cpDot && index + 1 < text.length && C.ccKeyHas('asciiDigit', text[index - 1], b) && C.ccKeyHas('asciiDigit', text[index + 1], b)) {
        index += 1; continue;
      }
      break;
    }
    return index;
  }

  function consumeEvidenceSymbolCluster(text: string, start: number, b?: StepBudget): number {
    b = localB(b);
    const first = text.codePointAt(start);
    if (first === undefined) return start + 1;
    let index = start + String.fromCodePoint(first).length;
    if (C.ccKeyHas('regionalIndicator', text.slice(start, index), b)) {
      if (index < text.length && C.ccKeyHas('regionalIndicator', String.fromCodePoint(text.codePointAt(index)!), b)) {
        index += String.fromCodePoint(text.codePointAt(index)!).length;
      }
      return index;
    }
    while (index < text.length) {
      b.tick();
      const cp = text.codePointAt(index);
      if (cp === undefined) break;
      const ch = String.fromCodePoint(cp);
      if (C.ccKeyHas('variationOrKeycap', ch, b) || C.ccKeyHas('emojiModifier', ch, b)) { index += ch.length; continue; }
      if (cp === cpZwj && index + 1 < text.length) {
        const nextCp = text.codePointAt(index + 1);
        if (nextCp !== undefined && C.ccKeyHas('extPict', String.fromCodePoint(nextCp), b)) {
          index += String.fromCodePoint(cpZwj).length + String.fromCodePoint(nextCp).length;
          continue;
        }
      }
      break;
    }
    return index;
  }

  function foldEvidenceClosedToken(norm: string, b?: StepBudget): string {
    b = localB(b);
    let ascii = true;
    for (let i = 0; i < norm.length; i++) { b.tick(); if (!ccSetAsciiPrint.has(norm.charCodeAt(i)!)) { ascii = false; break; } }
    if (ascii) {
      const parts: string[] = [];
      for (const ch of norm.toLowerCase()) { b.tick(); if (!ccSetAsciiStrip.has(ch.codePointAt(0)!)) parts.push(ch); }
      return parts.join('');
    }
    const parts: string[] = [];
    for (const ch of norm.normalize('NFKC').normalize('NFKD').toLowerCase()) {
      b.tick();
      if (!ccSetNonAsciiStrip.has(ch.codePointAt(0)!)) parts.push(ch);
    }
    return parts.join('');
  }

  function foldB1SurfaceForPossessive(text: string, b?: StepBudget): string {
    b = localB(b);
    let out = '';
    for (const ch of text.normalize('NFKC').normalize('NFKD').toLowerCase()) {
      b.tick();
      if (C.ccKeyHas('surfacePossessiveStrip', ch, b)) continue;
      out += C.ccKeyHas('foldSurfaceApostropheMap', ch, b) ? chStraightApo : ch;
    }
    return out;
  }

  function foldEvidenceSurfaceText(text: string, b?: StepBudget): string {
    return foldB1SurfaceForPossessive(text, b);
  }

  function evidenceTextHasPossessiveCue(text: string, b?: StepBudget): boolean {
    b = localB(b);
    if (typeof text !== 'string' || text.length === 0) return false;
    if (!anyCp(text, 'possessiveTriggerApostrophe', b)) return false;
    const cps = Array.from(foldB1SurfaceForPossessive(text, b));
    for (let i = 0; i < cps.length; i++) {
      b.tick();
      if (cps[i] === chStraightApo) {
        let k = i + 1;
        while (k < cps.length && C.ccKeyHas('jsWhitespace', cps[k], b)) { b.tick(); k++; }
        if (k < cps.length && cps[k] === sSuffix) {
          const next = k + 1 < cps.length ? cps[k + 1] : null;
          if (next === null || !C.ccKeyHas('letterOrNumber', next, b)) return true;
        }
      }
      if (cps[i] === nPrefix && i + 1 < cps.length && cps[i + 1] === chStraightApo) {
        let k = i + 2;
        while (k < cps.length && C.ccKeyHas('jsWhitespace', cps[k], b)) { b.tick(); k++; }
        if (k < cps.length && cps[k] === tSuffix) {
          const next = k + 1 < cps.length ? cps[k + 1] : null;
          if (next === null || !C.ccKeyHas('letterL', next, b)) return true;
        }
      }
    }
    return false;
  }

  const finiteAffixSpecs = C.cats('finiteAffixRuleIds').map((id) => C.getEntry(id)!.affixSpec!);
  const gerundAffixSpec = C.getEntry(C.setRefId('gerundAffixRule'))!.affixSpec!;
  const inflectableCatSet = new Set(C.cats('inflectableVerbCategories'));

  function buildAffixStems(folded: string, spec: LexiconAffixSpec, b?: StepBudget): string[] {
    b = localB(b);
    const base = folded.slice(0, folded.length - spec.forms[0]!.length);
    const stems: string[] = [];
    for (const tr of spec.stemTransforms) {
      b.tick();
      if (tr === 'strip-form') stems.push(base);
      else if (tr === 'append-e') stems.push(base + eLetter);
      else if (tr === 'undouble-final' && base.length > 2 && base.at(-1) === base.at(-2)) stems.push(base.slice(0, -1));
    }
    return stems;
  }

  function tokenIsInflectedFolded(folded: string, category: string | undefined, b?: StepBudget): boolean {
    b = localB(b);
    if (folded.length < C.num('inflectedMinFoldedLength')) return false;
    if (category && !inflectableCatSet.has(category)) return false;
    const categories = category ? [category] : C.cats('inflectableVerbCategories');
    for (const spec of finiteAffixSpecs) {
      b.tick();
      if (!folded.endsWith(spec.forms[0]!)) continue;
      for (const stem of buildAffixStems(folded, spec, b)) {
        for (const cat of categories) if (C.hasCat(cat, stem, b)) return true;
      }
    }
    return false;
  }

  function tokenIsInflectedClosedVerb(norm: string, category?: string, b?: StepBudget): boolean {
    b = localB(b);
    return tokenIsInflectedFolded(foldEvidenceClosedToken(norm, b), category || undefined, b);
  }

  function tokenIsGerundFolded(folded: string, b?: StepBudget): boolean {
    b = localB(b);
    if (!folded.endsWith(gerundAffixSpec.forms[0]!) || folded.length < gerundAffixSpec.minFoldedLength) return false;
    for (const stem of buildAffixStems(folded, gerundAffixSpec, b)) {
      for (const cat of gerundAffixSpec.targetCategories) if (C.hasCat(cat, stem, b)) return true;
    }
    return false;
  }

  function tokenIsGerundClosedVerb(norm: string, b?: StepBudget): boolean {
    b = localB(b);
    return tokenIsGerundFolded(foldEvidenceClosedToken(norm, b), b);
  }

  // Precomputed canonical cue index (one-time at view compile)
  const gluedBlockedCategories = C.cats('gluedBlockedCategories');
  const canonCues = new Map<string, CanonCueRecord>();
  const specialGerundCat = C.cat('gerundSpecialScopeCategory');
  const pronOnlySet = new Set(C.cats('pronOnlyCategories'));
  for (const category of gluedBlockedCategories) {
    for (const entry of C.listCat(category)) {
      const parts = entry.split(/\s+/u).filter(Boolean).map((p) => foldEvidenceClosedToken(p, compileB));
      const cue = foldEvidenceClosedToken(entry, compileB);
      if (!cue) continue;
      let rec = canonCues.get(cue);
      const singlePart = parts.length === 1;
      if (!rec) { rec = { categories: [], singleCategories: [], parts: [], single: false }; canonCues.set(cue, rec); }
      if (!rec.categories.includes(category)) rec.categories.push(category);
      if (singlePart && !rec.singleCategories.includes(category)) rec.singleCategories.push(category);
      rec.single = rec.single || singlePart;
      if (!rec.parts.some((k) => k.length === parts.length && k.every((p, i) => p === parts[i]))) rec.parts.push(parts);
    }
  }

  const bounds: TokenBounds = (() => {
    let maxWordPart = 0, maxJoined = 0, maxWords = 1;
    for (const cat of gluedBlockedCategories) {
      for (const entry of C.listCat(cat)) {
        const ws = entry.trim().split(/\s+/u).filter(Boolean);
        for (const part of ws) if (part.length > maxWordPart) maxWordPart = part.length;
        const joined = entry.replace(/\s+/gu, '').length;
        if (joined > maxJoined) maxJoined = joined;
        if (ws.length > maxWords) maxWords = ws.length;
      }
    }
    const hint = Math.max(16, maxWordPart + 4);
    const cueLen = Math.max(hint, maxJoined);
    return { hint, cueLen, cueTokens: Math.max(maxWords, cueLen) };
  })();

  const cjkPrefixSet = new Set(C.cjkPrefixSurfaces);
  const leadingArticleDict = (() => {
    const anaphor = new Set(C.listSet(C.setRefId('leadingArticleAnaphorDet')));
    const out = new Set();
    for (const w of C.listCat(C.cat('detCategory'))) if (!anaphor.has(w.toLowerCase())) out.add(w.toLowerCase());
    return out;
  })();
  const toWordsSet = (() => {
    const out = new Set();
    for (const w of C.listCat(C.cat('exemptToMarkerCategory'))) {
      const f = foldEvidenceClosedToken(w, compileB);
      if (C.hasCat(C.cat('exemptToPrepCategory'), f)) out.add(f);
    }
    return out;
  })();
  const verbCatSet = new Set(C.cats('verbCategoryNames'));

  function isClosedSingleFolded(folded: string, b: StepBudget): boolean {
    if (!folded) return false;
    const e = canonCues.get(folded);
    return (e !== undefined && e.single) || tokenIsInflectedFolded(folded, undefined, b) || tokenIsGerundFolded(folded, b);
  }
  function isClosedAnyFolded(folded: string, b: StepBudget): boolean {
    return Boolean(folded) && (canonCues.has(folded) || tokenIsInflectedFolded(folded, undefined, b) || tokenIsGerundFolded(folded, b));
  }

  function buildB1TokenMeta(tokens: readonly LexiconToken[], b?: StepBudget): TokenMeta[] {
    b = localB(b);
    return tokens.map((token, index) => {
      b.tick();
      const folded = foldEvidenceClosedToken(token.norm, b);
      const rcParts: string[] = [];
      for (const ch of token.raw) { b.tick(); if (!ccSetRawCleanStrip.has(ch.codePointAt(0)!)) rcParts.push(ch); }
      const rawClean = rcParts.join('').toLowerCase();
      const isContentKind = token.kind === 'word' || token.kind === 'cjk' || token.kind === 'other-letter';
      const atom = isContentKind && folded.length > 0;
      let symbolPlain = false;
      if (token.kind === 'symbol') {
        let symLen = 0;
        for (const ch of token.raw) { b.tick(); if (!C.ccKeyHas('symbolStripCf', ch, b)) symLen += ch.length; }
        symbolPlain = symLen > 0;
      }
      const invisJoiner = !atom && ((token.kind === 'symbol' && !symbolPlain) || (isContentKind && folded.length === 0));
      let visConnPunct = false;
      if (token.kind === 'punct') {
        const nfkc = token.raw.normalize('NFKC');
        visConnPunct = Array.from(nfkc).length === 1 && C.ccKeyHas('visConnector', nfkc, b);
      }
      let isSlash = false;
      if (token.kind === 'punct') {
        isSlash = singleCpEq(token.raw.normalize('NFKC'), cpSlash);
      }
      const cueJoiner = !atom && (invisJoiner || visConnPunct);
      const hardBreak = token.kind === 'punct' && !visConnPunct;
      return {
        token, folded, rawClean, atom, invisJoiner, visConnPunct, cueJoiner,
        invisible: cueJoiner && invisJoiner, hardBreak, isSlash, symbolPlain,
        spaceBefore: index > 0 && token.start > tokens[index - 1]!.end,
      };
    });
  }

  function fillCueResult(metas: TokenMeta[], s: number, e: number, cue: string, categories: readonly string[], phrase: boolean, clean: boolean): LexiconClosedCueMatch {
    return { startToken: s, endToken: e, offset: metas[s]!.token.start, cue, categories, phrase, clean, anomalous: !clean };
  }

  function computeJoinerBreaches(metas: TokenMeta[], boundStart: number, boundEnd: number, b: StepBudget): { breachAt: Uint8Array; runStart: Int32Array } {
    const n = metas.length;
    const breachAt = new Uint8Array(n), runStartArr = new Int32Array(n);
    let invRun = 0, allRun = 0, runStart = boundStart, wStart = boundStart, wJoiners = 0, cumInvisible = 0;
    for (let k = boundStart; k < boundEnd; k++) {
      b.tick();
      const m = metas[k]!;
      if (m.invisible) cumInvisible += 1;
      if (m.atom || m.hardBreak) { invRun = 0; allRun = 0; runStart = k; if (m.hardBreak) { wStart = k + 1; wJoiners = 0; } }
      else if (m.cueJoiner) {
        if (allRun === 0) runStart = k;
        allRun += 1;
        invRun = m.invisible ? invRun + 1 : 0;
        wJoiners += 1;
      }
      while (wStart <= k && k - wStart + 1 > HARD_LIMITS.joinerWindowTokens) {
        b.tick();
        if (metas[wStart]!.cueJoiner) wJoiners -= 1;
        wStart += 1;
      }
      runStartArr[k] = runStart;
      if (invRun > HARD_LIMITS.maxInvJoinerRun || allRun > HARD_LIMITS.maxAllJoinerRun || wJoiners > HARD_LIMITS.maxWindowJoinerCount || cumInvisible > HARD_LIMITS.maxInvisiblePerInput) breachAt[k] = 1;
    }
    return { breachAt, runStart: runStartArr };
  }

  function matchClosedCueAt(metas: TokenMeta[], i: number, boundEnd: number, category: string | undefined, maxAtoms: number, maxLen: number, b: StepBudget): LexiconClosedCueMatch | null {
    const first = metas[i]!;
    if (!first.atom) return null;
    const firstF = first.folded;
    if (firstF.length > maxLen) return null;
    let best = null;
    const single = canonCues.get(firstF);
    if (single && (!category || single.categories.includes(category))) {
      best = fillCueResult(metas, i, i, firstF, single.categories, single.parts.every((p) => p.length > 1), first.rawClean === firstF && single.single);
    }
    if (tokenIsInflectedFolded(firstF, category || undefined, b) || (!category && tokenIsGerundFolded(firstF, b)) || (category === specialGerundCat && tokenIsGerundFolded(firstF, b))) {
      best = fillCueResult(metas, i, i, firstF, category ? [category] : [specialGerundCat], false, first.rawClean === first.folded);
    }
    let acc = firstF, atoms = 1, hadJoiner = false, hadRawNoise = first.rawClean !== first.folded;
    const atomCanon: string[] = [firstF];
    let runInv = 0, runAll = 0, totalJ = 0;
    for (let j = i + 1; j < boundEnd; j++) {
      b.tick();
      const m = metas[j]!;
      if (m.hardBreak) break;
      if (!m.atom) {
        if (!m.cueJoiner) break;
        totalJ += 1; runAll += 1;
        runInv = m.invisible ? runInv + 1 : 0;
        if (runInv > HARD_LIMITS.maxInvJoinerRun || runAll > HARD_LIMITS.maxAllJoinerRun || totalJ > HARD_LIMITS.maxWindowJoinerCount) {
          return fillCueResult(metas, i, j, acc || firstF, category ? [category] : gluedBlockedCategories, true, false);
        }
        hadJoiner = true; continue;
      }
      if (atoms + 1 > maxAtoms) break;
      runInv = 0; runAll = 0;
      acc += m.folded; atoms += 1; atomCanon.push(m.folded);
      if (m.rawClean !== m.folded) hadRawNoise = true;
      if (acc.length > maxLen) break;
      const entry = atoms >= 2 ? canonCues.get(acc) : undefined;
      if (entry && (!category || entry.categories.includes(category))) {
        const clean = !hadJoiner && !hadRawNoise && entry.parts.some((p) => p.length === atomCanon.length && p.every((x, idx) => x === atomCanon[idx]));
        best = fillCueResult(metas, i, j, acc, entry.categories, entry.parts.every((p) => p.length > 1), clean);
      }
    }
    return best;
  }

  function b1SpanFindClosedCueMeta(metas: TokenMeta[], start: number, end: number, category: string | undefined, b?: StepBudget): LexiconClosedCueMatch | null {
    b = localB(b);
    const maxLen = bounds.cueLen, maxAtoms = bounds.cueTokens;
    const boundStart = Math.max(0, start), boundEnd = Math.min(metas.length, end);
    const { breachAt, runStart } = computeJoinerBreaches(metas, boundStart, boundEnd, b);
    let catPrefixes = null;
    if (category) {
      catPrefixes = new Set();
      for (const entry of C.listCat(category)) {
        const f = foldEvidenceClosedToken(entry, b);
        for (let len = 1; len <= f.length; len++) catPrefixes.add(f.slice(0, len));
      }
    }
    for (let i = boundStart; i < boundEnd; i++) {
      b.tick();
      if (breachAt[i]) {
        let s = Math.min(runStart[i]!, i);
        if (s === i && i > boundStart) s = i - 1;
        return fillCueResult(metas, s, i, '', category ? [category] : gluedBlockedCategories, true, false);
      }
      const meta = metas[i]!;
      if (!meta.atom) continue;
      if (catPrefixes && !catPrefixes.has(meta.folded)
        && !tokenIsInflectedFolded(meta.folded, category || undefined, b) && !(category === specialGerundCat && tokenIsGerundFolded(meta.folded, b))) continue;
      const match = matchClosedCueAt(metas, i, boundEnd, category || undefined, maxAtoms, maxLen, b);
      if (match) return match;
    }
    return null;
  }

  function evidenceSpanFindClosedCue(tokens: readonly LexiconToken[], start: number, end: number, category?: string, b?: StepBudget): LexiconClosedCueMatch | null {
    b = localB(b);
    return b1SpanFindClosedCueMeta(buildB1TokenMeta(tokens, b), start, end, category || undefined, b);
  }
  function evidenceSpanHasClosedCue(tokens: readonly LexiconToken[], start: number, end: number, category?: string, b?: StepBudget): boolean {
    b = localB(b);
    return b1SpanFindClosedCueMeta(buildB1TokenMeta(tokens, b), start, end, category || undefined, b) !== null;
  }

  function evidenceSpanHasLeadingDetArticleGlue(tokens: readonly LexiconToken[], start: number, end: number, b?: StepBudget): boolean {
    b = localB(b);
    const metas = buildB1TokenMeta(tokens, b);
    const boundEnd = Math.min(metas.length, end), detCat = C.cat('detCategory');
    for (let index = Math.max(0, start); index < boundEnd; index++) {
      b.tick();
      const meta = metas[index]!;
      if (!meta.atom || meta.token.kind !== 'word' || !C.hasCat(detCat, meta.folded, b)) continue;
      let totalJ = 0;
      for (let cursor = index + 1; cursor < boundEnd; cursor++) {
        b.tick();
        const next = metas[cursor]!;
        if (next.spaceBefore || next.token.start !== metas[cursor - 1]!.token.end) break;
        if (next.atom) {
          if (C.ccKeyHas('upperLu', firstCp(next.token.raw.normalize('NFKC')), b)) return true;
          break;
        }
        if (!next.invisJoiner) break;
        totalJ += 1;
        if (totalJ > C.num('leadingArticleMaxGlueJoiners')) return true;
      }
    }
    return false;
  }

  function camelSegments(text: string, b?: StepBudget): string[] {
    b = localB(b);
    const cps = Array.from(text), out: string[] = [];
    let start = 0;
    for (let i = 1; i < cps.length; i++) {
      b.tick();
      const p = cps[i - 1], n = cps[i], n2 = i + 1 < cps.length ? cps[i + 1] : null;
      const cut =
        ((C.ccKeyHas('lowerLl', p, b) || C.ccKeyHas('digitNd', p, b)) && C.ccKeyHas('upperLu', n, b))
        || (C.ccKeyHas('upperLu', p, b) && C.ccKeyHas('upperLu', n, b) && n2 !== null && C.ccKeyHas('lowerLl', n2, b))
        || (C.ccKeyHas('digitNd', p, b) && C.ccKeyHas('letterL', n, b))
        || (C.ccKeyHas('letterL', p, b) && C.ccKeyHas('digitNd', n, b));
      if (cut) { if (i > start) out.push(cps.slice(start, i).join('')); start = i; }
    }
    if (start < cps.length) out.push(cps.slice(start).join(''));
    return out;
  }

  function isPascalSegShape(seg: string, b?: StepBudget): boolean {
    b = localB(b);
    if (asciiDigitsOnly(seg, b)) return true;
    const cps = Array.from(seg);
    if (cps.length < 2) return false;
    if (!C.ccKeyHas('upperLu', cps[0], b)) return false;
    const tailOk = cps.slice(1).every((ch) => { b.tick(); return C.ccKeyHas('pascalTailChars', ch, b); });
    if (tailOk) return true;
    return cps.every((ch) => { b.tick(); return C.ccKeyHas('upperLu', ch, b); });
  }
  function isSingleUpperShape(seg: string, b: StepBudget): boolean {
    const cps = Array.from(seg);
    return cps.length === 1 && C.ccKeyHas('upperLu', cps[0], b);
  }
  function isPronOnlyCue(folded: string, b: StepBudget): boolean {
    if (!folded || tokenIsInflectedFolded(folded, undefined, b) || tokenIsGerundFolded(folded, b)) return false;
    const e = canonCues.get(folded);
    return Boolean(e && e.single && e.singleCategories.length > 0 && e.singleCategories.every((c) => pronOnlySet.has(c)));
  }
  function isOneLetterPron1Cue(folded: string, b: StepBudget): boolean {
    for (const w of C.listCat(C.cat('pron1Category'))) {
      b.tick();
      if (Array.from(w).length === 1 && foldEvidenceClosedToken(w, b) === folded) return true;
    }
    return false;
  }
  function isEdgeClosedCue(folded: string, b: StepBudget): boolean {
    return Boolean(folded) && !C.hasCat(C.cat('detCategory'), folded, b) && isClosedSingleFolded(folded, b);
  }
  function b1EdgePreSufClosedFree(L: string, edgeMin: number, b: StepBudget): boolean {
    const limit = Math.min(bounds.cueLen, L.length - 1);
    for (let len = edgeMin; len <= limit; len++) {
      b.tick();
      if (isEdgeClosedCue(L.slice(0, len), b) || isEdgeClosedCue(L.slice(L.length - len), b)) return false;
    }
    return true;
  }
  function b1BoundaryCutsClosedFree(L: string, cuts: readonly number[], b: StepBudget): boolean {
    if (L.length < 2 || cuts.length === 0) return true;
    const maxLen = bounds.cueLen;
    const uniq = [...new Set(cuts)].filter((g) => g >= 1 && g <= L.length - 1).sort((a, b) => a - b);
    for (const g of uniq) {
      const sMin = Math.max(0, g - maxLen + 1);
      for (let s = sMin; s < g; s++) {
        for (let e = Math.max(s + 2, g + 1), eMax = Math.min(L.length, s + maxLen); e <= eMax; e++) {
          b.tick();
          if (isClosedAnyFolded(L.slice(s, e), b)) return false;
        }
      }
    }
    return true;
  }
  function b1ValueJoinerBudgetOk(sub: readonly TokenMeta[], b: StepBudget): boolean {
    let invRun = 0, allRun = 0, totalInvisible = 0;
    for (const m of sub) {
      b.tick();
      if (m.invisible) totalInvisible += 1;
      if (m.atom || m.hardBreak) { invRun = 0; allRun = 0; }
      else if (m.cueJoiner) {
        allRun += 1; invRun = m.invisible ? invRun + 1 : 0;
        if (invRun > HARD_LIMITS.maxInvJoinerRun || allRun > HARD_LIMITS.maxAllJoinerRun) return false;
      }
    }
    return totalInvisible <= HARD_LIMITS.maxInvisiblePerInput;
  }
  function b1ValuePossessiveFree(sub: readonly TokenMeta[], b: StepBudget): boolean {
    return !evidenceTextHasPossessiveCue(sub.map((m) => m.token.raw).join(''), b)
      && !evidenceTextHasPossessiveCue(sub.map((m) => m.token.raw).join(' '), b);
  }
  function b1VisibleConnectorsOk(sub: readonly TokenMeta[], b: StepBudget): boolean {
    const n = sub.length;
    for (let k = 0; k < n; k++) {
      b.tick();
      const m = sub[k]!;
      if (m.hardBreak) return false;
      if (!m.visConnPunct) continue;
      let p = k - 1; while (p >= 0 && sub[p]!.invisJoiner) p--;
      let q = k + 1; while (q < n && sub[q]!.invisJoiner) q++;
      if (p < 0 || q >= n || !sub[p]!.atom || !sub[q]!.atom || m.spaceBefore) return false;
      const rawC = m.token.raw.normalize('NFKC'), prevNorm = sub[p]!.token.norm, nextNorm = sub[q]!.token.norm;
      if (singleCpEq(rawC, cpDot)) {
        if (!C.ccKeyHas('asciiDigit', prevNorm.slice(-1), b) || !C.ccKeyHas('asciiDigit', nextNorm.slice(0, 1), b)) return false;
      } else if (singleCpEq(rawC, C.ccFirstCpKey('straightApostrophe'))) {
        if (!C.ccKeyHas('letterL', prevNorm.slice(-1), b) || !C.ccKeyHas('letterL', nextNorm.slice(0, 1), b)) return false;
      } else if (!C.ccKeyHas('letterOrNumber', prevNorm.slice(-1), b) || !C.ccKeyHas('letterOrNumber', nextNorm.slice(0, 1), b)) return false;
    }
    return true;
  }
  function b1ClosedFoldTokenOrPartBlocked(folded: string, isPart: boolean, b: StepBudget): boolean {
    if (!folded || !isClosedAnyFolded(folded, b)) return false;
    if (isPart && isPronOnlyCue(folded, b)) return false;
    return Array.from(folded).length >= 2 || isOneLetterPron1Cue(folded, b);
  }
  function splitByCc(str: string, ccKey: string, b: StepBudget): string[] {
    const out: string[] = [];
    let cur = '';
    for (const ch of str) {
      b.tick();
      if (C.ccKeyHas(ccKey, ch, b)) { if (cur) { out.push(cur); cur = ''; } }
      else cur += ch;
    }
    if (cur) out.push(cur);
    return out;
  }
  function b1AtomSurfacePartsClean(raw: string, b: StepBudget): boolean {
    let surf = '';
    for (const ch of raw.normalize('NFKC')) { b.tick(); if (!C.ccKeyHas('atomPartStrip', ch, b)) surf += ch; }
    for (const ch of splitByCc(surf, 'chunkSplitSep', b)) {
      for (const part of camelSegments(ch, b)) {
        const pf = foldEvidenceClosedToken(part, b);
        if (pf && !asciiDigitsOnly(pf, b) && b1ClosedFoldTokenOrPartBlocked(pf, true, b)) return false;
      }
    }
    return true;
  }
  function b1GroupJoinerTokenOk(g: readonly TokenMeta[], b: StepBudget): boolean {
    const n = g.length;
    for (let k = 0; k < n; k++) {
      b.tick();
      if (!g[k]!.invisJoiner) continue;
      let a = k - 1; while (a >= 0 && g[a]!.invisJoiner) a--;
      let c = k + 1; while (c < n && g[c]!.invisJoiner) c++;
      if (a >= 0 && g[a]!.atom && isClosedSingleFolded(g[a]!.folded, b)) {
        if (Array.from(g[a]!.folded).length >= 2 || isOneLetterPron1Cue(g[a]!.folded, b)) return false;
        if (c >= n || !g[c]!.atom || Array.from(g[c]!.folded).length < 2) return false;
        if (C.ccKeyHas('upperLu', firstCp(g[c]!.token.raw.normalize('NFKC')), b)) return false;
      }
      if (c < n && g[c]!.atom && isClosedSingleFolded(g[c]!.folded, b)) return false;
    }
    return true;
  }
  function b1GroupSurfaceParts(g: readonly TokenMeta[], b: StepBudget): GroupSurfaceParts {
    let L = '', surface = '', noisy = false, hasCombiningMark = false;
    const cuts: number[] = [];
    for (const m of g) {
      b.tick();
      if (m.atom) L += m.folded; else cuts.push(L.length);
      if (!m.invisJoiner) {
        let normRaw = '';
        for (const ch of m.token.raw.normalize('NFKC')) normRaw += C.ccKeyHas('apostropheCurlyVariants', ch, b) ? chStraightApo : ch;
        surface += normRaw;
      }
      const hasM = m.atom && anyCp(m.token.raw, 'markM', b);
      if (m.invisJoiner || m.visConnPunct || hasM) noisy = true;
      if (hasM) hasCombiningMark = true;
    }
    surface = surface.replace(/\p{M}/gu, '');
    const sForSeg = surface.replace(/[+#]+$/u, '');
    const lettersRaw = surface.replace(/[^\p{L}]/gu, '');
    return { L, surface, sForSeg, lettersRaw, noisy, hasCombiningMark, cuts };
  }
  function b1GroupLowerHeadCamelOk(segLists: string[][], noisy: boolean, hasCombiningMark: boolean, b: StepBudget): boolean {
    if (noisy || hasCombiningMark || segLists.length !== 1 || segLists[0]!.length < 2) return false;
    const flat = segLists[0]!, h = flat[0]!;
    if (Array.from(h).length !== 1 || !isOneLetterPron1Cue(foldEvidenceClosedToken(h, b), b)) return false;
    return flat.slice(1).every((s) => isPascalSegShape(s, b));
  }
  function b1GroupUpperCaseShapeOk(segLists: string[][], surface: string, lettersRaw: string, L: string, hasTechSuffix: boolean, b: StepBudget): boolean {
    const hasLower = anyCp(lettersRaw, 'lowerLl', b);
    const isLongAllCaps = !hasLower && lettersRaw.length >= 4;
    const hasApostrophe = surface.includes(chStraightApo);
    let strictPascal = true;
    for (let li = 0; li < segLists.length; li++) {
      for (let si = 0; si < segLists[li]!.length; si++) {
        b.tick();
        const seg = segLists[li]![si]!;
        if (isPascalSegShape(seg, b)) continue;
        strictPascal = false;
        if (!isSingleUpperShape(seg, b)) return false;
        const okInitial = hasApostrophe || (hasTechSuffix && segLists.length === 1 && li === 0 && si === 0)
          || (segLists.length === 1 && segLists[li]!.length === 2 && (si === 0 || si === 1));
        if (!okInitial) return false;
      }
    }
    if (!strictPascal && !b1EdgePreSufClosedFree(L, 2, b)) return false;
    if (isLongAllCaps && !b1EdgePreSufClosedFree(L, 3, b)) return false;
    return true;
  }

  function b1GroupMixedCjkPrefixUpperOk(g: readonly TokenMeta[], noisy: boolean, hasCombiningMark: boolean, surface: string, sForSeg: string, b: StepBudget): boolean {
    if (noisy || hasCombiningMark || surface !== sForSeg) return false;
    const n = g.length;
    let k = 0;
    while (k < n && g[k]!.atom && g[k]!.token.kind === 'cjk') { b.tick(); k++; }
    if (k === 0 || k >= n) return false;
    for (let j = k; j < n; j++) { b.tick(); if (!g[j]!.atom || g[j]!.token.kind !== 'word') return false; }
    const tail = g.slice(k).map((m) => m.token.raw.normalize('NFKC')).join('');
    if (!C.ccKeyHas('latinScript', firstCp(tail), b)) return false;
    for (const ch of Array.from(tail).slice(1)) { b.tick(); if (!C.ccKeyHas('latinOrNd', ch, b)) return false; }
    if (!anyCp(tail, 'upperLu', b)) return false;
    return b1GroupValueOk(g.slice(k), b);
  }

  function b1GroupValueOk(g: readonly TokenMeta[], b?: StepBudget): boolean {
    b = localB(b);
    const n = g.length;
    if (n === 0 || !g.some((m) => m.atom)) return false;
    for (let k = 0; k < n; k++) {
      b.tick();
      const m = g[k]!;
      if (m.hardBreak || m.isSlash || m.symbolPlain) return false;
      if (k > 0 && (m.spaceBefore || m.token.start !== g[k - 1]!.token.end)) return false;
    }
    if (!b1ValueJoinerBudgetOk(g, b) || !b1ValuePossessiveFree(g, b) || !b1VisibleConnectorsOk(g, b)) return false;
    for (const m of g) {
      b.tick();
      if (m.atom && m.token.kind === 'cjk' && isClosedSingleFolded(m.folded, b)) return false;
      if (m.atom && b1ClosedFoldTokenOrPartBlocked(m.folded, false, b)) return false;
      if (m.atom && !b1AtomSurfacePartsClean(m.token.raw, b)) return false;
      if (m.atom && anyCp(m.token.raw, 'emojiVariationOnly', b)) return false;
    }
    if (!b1GroupJoinerTokenOk(g, b)) return false;
    const p = b1GroupSurfaceParts(g, b);
    if (!p.L || isClosedAnyFolded(p.L, b) || anyCp(p.sForSeg, 'plusHash', b)) return false;
    const chunks = splitByCc(p.sForSeg, 'chunkSplitSep', b);
    for (const ch of chunks) {
      const cf = foldEvidenceClosedToken(ch, b);
      if (cf && !asciiDigitsOnly(cf, b) && isClosedSingleFolded(cf, b)) return false;
    }
    if (p.noisy && !b1BoundaryCutsClosedFree(p.L, p.cuts, b)) return false;
    const segLists: string[][] = [];
    for (const ch of chunks) { const sgs = camelSegments(ch, b); if (sgs.length) segLists.push(sgs); }
    for (const sgs of segLists) {
      for (const seg of sgs) {
        b.tick();
        if (asciiDigitsOnly(seg, b)) continue;
        const sf = foldEvidenceClosedToken(seg, b);
        if (sf && isClosedSingleFolded(sf, b) && !isPronOnlyCue(sf, b)) return false;
      }
    }
    const hasUpper = anyCp(p.lettersRaw, 'upperLu', b);
    if (!hasUpper) return true;
    if (C.ccKeyHas('lowerLl', firstCp(p.lettersRaw), b)) return b1GroupLowerHeadCamelOk(segLists, p.noisy, p.hasCombiningMark, b);
    if (C.ccKeyHas('scriptHanPure', firstCp(p.lettersRaw), b)) return b1GroupMixedCjkPrefixUpperOk(g, p.noisy, p.hasCombiningMark, p.surface, p.sForSeg, b);
    return b1GroupUpperCaseShapeOk(segLists, p.surface, p.lettersRaw, p.L, p.sForSeg.length !== p.surface.length, b);
  }

  function isEvidenceP2DbOpaqueAtomV3(value: string, b?: StepBudget): boolean {
    b = localB(b);
    if (typeof value !== 'string' || value.length === 0 || value.length > HARD_LIMITS.maxInputCodeUnits || value.trim().length === 0) return false;
    const { tokens, capped } = tokenizeEvidenceCapped(value, b);
    if (capped || tokens.length === 0) return false;
    return b1GroupValueOk(buildB1TokenMeta(tokens, b), b);
  }

  function b1ValueSymbolOrPathAllowed(sub: readonly TokenMeta[], groups: number[][], b: StepBudget): boolean | null {
    const n = sub.length, hasContentAtom = sub.some((m) => m.atom);
    const visibleTokens = sub.filter((m) => !m.invisJoiner);
    const hasSymbol = visibleTokens.some((m) => m.symbolPlain);
    if (!hasContentAtom) return visibleTokens.length > 0 && visibleTokens.every((m) => m.symbolPlain);
    if (hasSymbol) {
      return n === 3 && groups.length === 1 && sub[0]!.symbolPlain && sub[1]!.visConnPunct
        && singleCpEq(sub[1]!.token.raw.normalize('NFKC'), C.ccFirstCpKey('hyphenMinusChar'))
        && sub[2]!.token.kind === 'word' && asciiDigitsOnly(sub[2]!.token.norm, b)
        && sub[0]!.token.end === sub[1]!.token.start && sub[1]!.token.end === sub[2]!.token.start;
    }
    if (sub.some((m) => m.isSlash)) {
      if (groups.length !== 1 || n < 3) return false;
      for (let k = 0; k < n; k++) {
        b.tick();
        const m = sub[k]!;
        if (m.invisJoiner || m.atom) continue;
        if (!m.isSlash || k === 0 || k === n - 1 || !sub[k - 1]!.atom || !sub[k + 1]!.atom) return false;
      }
      let segStart = 0;
      const slashPositions = sub.map((m, idx) => (m.isSlash ? idx : -1)).filter((idx) => idx >= 0);
      for (const endB of [...slashPositions, n]) {
        let a = segStart, z = endB - 1;
        while (a < endB && sub[a]!.invisJoiner) a++;
        while (z >= segStart && sub[z]!.invisJoiner) z--;
        if (a > z || !b1GroupValueOk(sub.slice(a, z + 1), b)) return false;
        segStart = endB + 1;
      }
      return true;
    }
    return null;
  }

  function b1ComputeExemptGroups(sub: readonly TokenMeta[], groups: number[][], b: StepBudget): boolean[] {
    const exempt = groups.map(() => false);
    if (groups.length >= 2) {
      const s0 = groups[0]![0]!, e0 = groups[0]![1]!;
      if (e0 - s0 === 1 && sub[s0]!.atom && sub[s0]!.token.kind === 'word' && leadingArticleDict.has(sub[s0]!.folded)) exempt[0] = true;
    }
    for (let gi = 0; gi < groups.length - 1; gi++) {
      b.tick();
      const s = groups[gi]![0]!, e = groups[gi]![1]!, s2 = groups[gi + 1]![0]!, e2 = groups[gi + 1]![1]!;
      if (e - s !== 1 || e2 - s2 !== 1 || !sub[s]!.atom || !sub[s2]!.atom) continue;
      const rawA = sub[s]!.token.raw.normalize('NFKC'), rawB = sub[s2]!.token.raw.normalize('NFKC');
      if (toWordsSet.has(sub[s]!.folded) && C.hasCat(C.cat('exemptDoCategory'), sub[s2]!.folded, b)
        && C.ccKeyHas('upperLu', firstCp(rawA), b) && C.ccKeyHas('upperLu', firstCp(rawB), b)) {
        exempt[gi] = true; exempt[gi + 1] = true;
      }
    }
    return exempt;
  }

  function b1CrossGroupCueFree(sub: readonly TokenMeta[], groups: number[][], exempt: readonly boolean[], b: StepBudget): boolean {
    const pseudoTokens: LexiconToken[] = [];
    for (let gi = 0; gi < groups.length; gi++) {
      b.tick();
      if (exempt[gi]) continue;
      const s = groups[gi]![0]!, e = groups[gi]![1]!;
      const rawLetters = sub.slice(s, e).filter((m) => m.atom).map((m) => m.token.raw).join('');
      if (rawLetters) pseudoTokens.push({ raw: rawLetters, norm: rawLetters.toLowerCase(), start: sub[s]!.token.start, end: sub[e - 1]!.token.end, kind: 'word', isValue: false });
    }
    return pseudoTokens.length <= 1 || b1SpanFindClosedCueMeta(buildB1TokenMeta(pseudoTokens, b), 0, pseudoTokens.length, undefined, b) === null;
  }

  function b1ValueMetasAllowed(metas: TokenMeta[], vs: number, ve: number, b?: StepBudget): boolean {
    b = localB(b);
    if (ve <= vs) return false;
    const sub = metas.slice(vs, ve);
    if (!b1ValueJoinerBudgetOk(sub, b) || !b1ValuePossessiveFree(sub, b)) return false;
    const groups: number[][] = [];
    for (let k = 0; k < sub.length; k++) {
      b.tick();
      if (k === 0 || sub[k]!.spaceBefore || sub[k]!.token.start !== sub[k - 1]!.token.end) groups.push([k, k + 1]);
      else groups[groups.length - 1]![1] = k + 1;
    }
    const special = b1ValueSymbolOrPathAllowed(sub, groups, b);
    if (special !== null) return special;
    if (!b1VisibleConnectorsOk(sub, b)) return false;
    if (groups.length === 1) return b1GroupValueOk(sub, b);
    const exempt = b1ComputeExemptGroups(sub, groups, b);
    for (let gi = 0; gi < groups.length; gi++) {
      b.tick();
      if (exempt[gi]) continue;
      const [s, e] = groups[gi]!;
      if (gi > 0) {
        const groupRaw = sub.slice(s, e).map((m) => m.token.raw.normalize('NFKC')).join('');
        if (!C.ccKeyHas('upperLu', firstCp(groupRaw), b) && !anyCp(groupRaw, 'digitNd', b)) return false;
      }
      if (!b1GroupValueOk(sub.slice(s, e), b)) return false;
    }
    return b1CrossGroupCueFree(sub, groups, exempt, b);
  }

  function evidenceValueTextHasBlockedStructure(value: string, b?: StepBudget): boolean {
    b = localB(b);
    if (typeof value !== 'string' || value.length === 0 || value.trim().length === 0) return false;
    if (value.length > HARD_LIMITS.maxInputCodeUnits) return true;
    const { tokens, capped } = tokenizeEvidenceCapped(value, b);
    if (capped || tokens.length === 0) return true;
    return !b1ValueMetasAllowed(buildB1TokenMeta(tokens, b), 0, tokens.length, b);
  }

  function isCanonicalSurfaceToken(token: LexiconToken, folded: string, b: StepBudget): boolean {
    b = localB(b);
    let rawClean = '';
    for (const ch of token.raw.normalize('NFKC')) { b.tick(); if (!C.ccKeyHas('canonicalRawClean', ch, b)) rawClean += ch; }
    const cps = Array.from(rawClean);
    let title = cps.length > 0 && C.ccKeyHas('upperLu', cps[0], b);
    for (let i = 1; i < cps.length && title; i++) { b.tick(); if (!C.ccKeyHas('luTitleTail', cps[i], b)) title = false; }
    return rawClean === folded || rawClean === folded.toUpperCase() || title;
  }

  function tokenMatchesEvidenceGluedCategory(token: LexiconToken, category: string, b?: StepBudget): boolean {
    b = localB(b);
    if (token.kind !== 'word') return false;
    const folded = foldEvidenceClosedToken(token.norm, b);
    if (!folded || isClosedSingleFolded(folded, b) || isCanonicalSurfaceToken(token, folded, b)) return false;
    let surface = '';
    for (const ch of token.raw.normalize('NFKC')) { b.tick(); if (!C.ccKeyHas('atomPartStripInner', ch, b)) surface += ch; }
    for (const part of splitByCc(surface, 'chunkSplitSep', b).flatMap((c) => camelSegments(c, b))) {
      b.tick();
      const pf = foldEvidenceClosedToken(part, b);
      if (!pf || pf === folded) continue;
      if (pf.length >= 2 && C.hasCat(category, pf, b)) return true;
      if (verbCatSet.has(category) && (tokenIsInflectedFolded(pf, category, b) || tokenIsGerundFolded(pf, b))) return true;
    }
    return false;
  }

  function tokenHasEvidenceGluedClosedStructure(token: LexiconToken, b?: StepBudget): boolean {
    b = localB(b);
    if (token.kind !== 'word') return false;
    const folded = foldEvidenceClosedToken(token.norm, b);
    if (!folded || isCanonicalSurfaceToken(token, folded, b)) return false;
    return !b1GroupValueOk(buildB1TokenMeta([token], b), b);
  }

  function valueMatchKey(text: string, b?: StepBudget): string {
    b = localB(b);
    let out = '';
    for (const ch of normalizeEvidenceTokenNorm(text, b)) { b.tick(); if (!C.ccKeyHas('jsWhitespace', ch, b)) out += ch; }
    return out;
  }

  function markEvidenceValueOverlay(tokens: LexiconToken[], assertedValue: string | undefined, b?: StepBudget): void {
    b = localB(b);
    if (typeof assertedValue !== 'string' || assertedValue.length === 0) return;
    if (assertedValue.length > HARD_LIMITS.maxInputCodeUnits || assertedValue.trim().length === 0) return;
    if (evidenceTextHasPossessiveCue(assertedValue, b)) return;
    const valueKey = valueMatchKey(assertedValue, b);
    if (!valueKey) return;
    const metas = buildB1TokenMeta(tokens, b), keys = tokens.map((t) => valueMatchKey(t.norm, b));
    for (let s = 0; s < tokens.length; s++) {
      b.tick();
      if (tokens[s]!.kind === 'punct') continue;
      let joined = '';
      for (let e = s; e < tokens.length; e++) {
        b.tick();
        joined += keys[e];
        if (joined === valueKey) {
          if (b1ValueMetasAllowed(metas, s, e + 1, b)) for (let m = s; m <= e; m++) tokens[m]!.isValue = true;
          break;
        }
        if (joined.length >= valueKey.length) break;
      }
    }
  }

  const delimMap = new Map<string, string>(C.policy.delimiterPairs.map((p) => [p[0], p[1]] as const));
  function scanEvidenceDelimiters(text: string, b?: StepBudget): LexiconDelimiterScan {
    b = localB(b);
    const stack: string[] = [];
    let maxNesting = 0, overflow = false, overflowOffset = 0;
    for (let index = 0; index < text.length; index++) {
      b.tick();
      const ch = text[index]!;
      if (C.ccKeyHas('delimCloseStrict', ch, b)) {
        if (stack.length > 0 && delimMap.get(stack[stack.length - 1]!) === ch) stack.pop();
        continue;
      }
      if (!delimMap.has(ch)) continue;
      stack.push(ch);
      if (stack.length > maxNesting) maxNesting = stack.length;
      if (stack.length > HARD_LIMITS.maxNesting && !overflow) { overflow = true; overflowOffset = index; }
      if (stack.length > HARD_LIMITS.maxNesting * 4) stack.length = HARD_LIMITS.maxNesting + 1;
    }
    return { maxNesting, unclosed: stack.length > 0, unclosedOffset: stack.length > 0 && !overflow ? text.length : 0, overflow, overflowOffset };
  }

  function evidenceGrammarLongestCjkPrefix(text: string, index: number, b?: StepBudget): string | null {
    b = localB(b);
    const maxLen = Math.min(C.num('cjkPrefixMaxScan'), text.length - index);
    for (let len = maxLen; len >= 1; len -= 1) {
      b.tick();
      const candidate = text.slice(index, index + len);
      if (cjkPrefixSet.has(candidate)) return candidate;
    }
    return null;
  }

  function tokenizeEvidenceCapped(text: string, b?: StepBudget): { tokens: LexiconToken[]; capped: boolean } {
    b = localB(b);
    const tokens: LexiconToken[] = [];
    let index = 0;
    while (index < text.length) {
      b.tick();
      if (tokens.length >= HARD_LIMITS.maxTokens) return { tokens, capped: true };
      const ch = text[index]!;
      if (C.ccKeyHas('jsWhitespace', ch, b) && ch.codePointAt(0) !== cpBom) { index += 1; continue; }
      const cp = text.codePointAt(index);
      const full = cp === undefined ? ch! : String.fromCodePoint(cp), start = index;
      if (isEvidenceHanChar(full!, b)) {
        const matched = evidenceGrammarLongestCjkPrefix(text, index, b);
        index += matched ? matched.length : full!.length;
        const raw = text.slice(start, index);
        tokens.push({ raw, norm: normalizeEvidenceTokenNorm(raw, b), start, end: index, kind: 'cjk', isValue: false });
        continue;
      }
      if (C.ccKeyHas('tokenizeLatinStart', full!, b)) {
        index = consumeEvidenceLatinAtom(text, index, b);
        const raw = text.slice(start, index);
        tokens.push({ raw, norm: normalizeEvidenceTokenNorm(raw, b), start, end: index, kind: 'word', isValue: false });
        continue;
      }
      if (C.ccKeyHas('letterL', full!, b) || C.ccKeyHas('markM', full!, b)) {
        index += full!.length;
        while (index < text.length) {
          b.tick();
          const nextCp = text.codePointAt(index);
          const nextFull = nextCp === undefined ? '' : String.fromCodePoint(nextCp);
          if ((!C.ccKeyHas('letterL', nextFull, b) && !C.ccKeyHas('markM', nextFull, b)) || isEvidenceHanChar(nextFull, b) || C.ccKeyHas('asciiLetter', nextFull, b)) break;
          index += nextFull.length;
        }
        const raw = text.slice(start, index);
        tokens.push({ raw, norm: normalizeEvidenceTokenNorm(raw, b), start, end: index, kind: 'other-letter', isValue: false });
        continue;
      }
      if (C.ccKeyHas('symbolStart', full!, b)) {
        index = consumeEvidenceSymbolCluster(text, index, b);
        const raw = text.slice(start, index);
        tokens.push({ raw, norm: normalizeEvidenceTokenNorm(raw, b), start, end: index, kind: 'symbol', isValue: false });
        continue;
      }
      index += full.length;
      tokens.push({ raw: full!, norm: full!, start, end: index, kind: 'punct', isValue: false });
    }
    return { tokens, capped: false };
  }

  return {
    normalizeEvidencePossessiveSpacing, normalizeEvidenceTokenNorm, isEvidenceHanChar, consumeEvidenceLatinAtom, consumeEvidenceSymbolCluster,
    foldEvidenceClosedToken, foldEvidenceSurfaceText, evidenceTextHasPossessiveCue, tokenIsInflectedClosedVerb, tokenIsGerundClosedVerb,
    evidenceSpanFindClosedCue, evidenceSpanHasClosedCue, evidenceSpanHasLeadingDetArticleGlue,
    isEvidenceP2DbOpaqueAtomV3, evidenceValueTextHasBlockedStructure, tokenMatchesEvidenceGluedCategory, tokenHasEvidenceGluedClosedStructure,
    markEvidenceValueOverlay, scanEvidenceDelimiters, tokenizeEvidenceCapped, b1ValueMetasAllowed, b1GroupValueOk, buildB1TokenMeta,
    tokenIsInflectedFolded, tokenIsGerundFolded, foldB1SurfaceForPossessive, bounds,
  };
}
