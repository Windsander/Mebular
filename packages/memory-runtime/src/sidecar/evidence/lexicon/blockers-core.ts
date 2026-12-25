import { HARD_LIMITS } from './hard-limits.js';
import { createStepBudget, currentStepBudget } from './step-budget.js';
import type { StepBudget } from './step-budget.js';
import type { LexiconBlockerSpec, LexiconEntry, LexiconView } from './lexicon-view.js';
import type { LexiconToken, TokenizerCore } from './tokenizer-core.js';
import type { ClauseView, SentenceView, StructureCore } from './structure-core.js';

// Pack-driven blocker collection: 37 active push sites resolved by pack schedules (phase -> ordered entry IDs).
// Each site is a blockerSpec.condition builtin-predicate whose args supply all categories/sets/char-classes.

export interface B1BlockerHit {
  readonly code: string;
  readonly clauseId: string;
  readonly offset: number;
}
export interface B1BlockerCollection {
  readonly hits: B1BlockerHit[];
  readonly capped: boolean;
  readonly rawCount: number;
}
export interface BlockerRefArg {
  readonly op: string;
  readonly id: string;
}
export interface BlockerContext {
  readonly text: string;
  readonly value: string | undefined;
  readonly trimmed: string;
  readonly profile: string;
  readonly sentence?: SentenceView;
  readonly clause?: ClauseView;
}
export interface BlockerEvalResult {
  readonly hit: boolean;
  readonly offset?: number;
  readonly clauseId?: string;
  readonly code?: string;
}
interface ZhDirCfg {
  readonly rememberSetId: string;
  readonly afterSetId: string;
  readonly douSetId: string;
  readonly useSetId: string;
  readonly editSetId: string;
  readonly forbiddenCatListKey: string;
  readonly slotPunctCcId: string;
}
interface ZhThirdCfg {
  readonly zhHedge: string;
  readonly zhFirstPerson: string;
  readonly hanCc: string;
  readonly asciiCc: string;
  readonly deSetId: string;
  readonly schemaZh: string;
  readonly zhAssertVerbs: string;
  readonly zhAssertAux: string;
  readonly zhNeg: string;
  readonly zhAttrMarkers: string;
}
export interface BlockerCore {
  collectB1Blockers(text: string, assertedValue: string | undefined, trimmed: string, profile: string, b?: StepBudget): B1BlockerCollection;
  collectStructuralOnly(text: string, assertedValue: string | undefined, profile: string, b?: StepBudget): B1BlockerHit[];
  formattingHitsOnly(text: string, assertedValue: string | undefined, trimmed: string, b?: StepBudget): B1BlockerHit[];
  runBlockerSiteBuiltin(builtinId: string, a: readonly BlockerRefArg[], spec: LexiconBlockerSpec, ints: readonly number[], ctx: BlockerContext, b?: StepBudget): BlockerEvalResult;
  evalSiteEntry(entry: LexiconEntry | undefined, ctx: BlockerContext, b?: StepBudget): BlockerEvalResult;
  b1HasUnsupportedToken(token: LexiconToken, b?: StepBudget): boolean;
  sentenceHasB1UnsupportedContent(sentence: SentenceView, b?: StepBudget): boolean;
  clauseHasB1HanThirdPartySubject(clause: ClauseView, b?: StepBudget): boolean;
  clauseHasB1VendorOrigin(clause: ClauseView, b?: StepBudget): boolean;
  hasB1NegationCue(sentence: SentenceView, b?: StepBudget): boolean;
  hasB1HistoryCue(sentence: SentenceView, b?: StepBudget): boolean;
  hasB1QuestionCue(sentence: SentenceView, b?: StepBudget): boolean;
  hasB1ConditionalCue(sentence: SentenceView, b?: StepBudget): boolean;
  hasB1ModalCue(sentence: SentenceView, b?: StepBudget): boolean;
  sentenceHasB1PassiveByAttribution(sentence: SentenceView, b?: StepBudget): boolean;
  sentenceHasB1ThirdPartyPossessive(sentence: SentenceView, b?: StepBudget): boolean;
  sentenceHasB1PrepositionalAttribution(sentence: SentenceView, b?: StepBudget): boolean;
  sentenceHasB1SchemaHeadReference(sentence: SentenceView, b?: StepBudget): boolean;
  sentenceHasB1ReportVerb(sentence: SentenceView, b?: StepBudget): boolean;
  sentenceHasB1PerceptionCue(sentence: SentenceView, b?: StepBudget): boolean;
  b1SentenceHasFirstPersonMarker(sentence: SentenceView, b?: StepBudget): boolean;
  collectStructuralBlockerHits(text: string, assertedValue: string | undefined, profile: string, b?: StepBudget): B1BlockerHit[];
  textHasB1ExternalSourceFrame(text: string, b?: StepBudget): boolean;
  collectFormattingBlockerHits(text: string, trimmed: string, assertedValue: string | undefined, b?: StepBudget): B1BlockerHit[];
}

export function createBlockerCore(C: LexiconView, tok: TokenizerCore, st: StructureCore): BlockerCore {
  const localB = (b?: StepBudget): StepBudget => b || (currentStepBudget() || createStepBudget(HARD_LIMITS.maxDecisionSharedSteps));
  const firstCp = (s: string): number => (s.codePointAt(0) === undefined ? -1 : s.codePointAt(0)!);
  const startsWithFirstOfSet = (s: string, set: readonly string[], b: StepBudget): string | null => {
    for (const cand of set) { b.tick(); if (s.startsWith(cand)) return cand; }
    return null;
  };
  const listFromSetArg = (a: BlockerRefArg): readonly string[] => (a.op === 'ref-category-list' ? C.cats(a.id) : C.listSet(a.id));
  const setObjFromArg = (a: BlockerRefArg): { has(s: string, b: StepBudget): boolean } => {
    if (a.op === 'ref-category') {
      // Category token membership predicate wrapper:
      return { has: (s: string, b: StepBudget) => C.hasCat(a.id, s, b) };
    }
    const set = C.setForArg(a.id);
    return { has: (s: string, b: StepBudget) => { b.tick(); return set.has(s); } };
  };

  function plainTokensOfClause(cl: ClauseView, b: StepBudget = localB()): LexiconToken[] { return st.b1ClausePlainTokens(cl, b); }
  function plainTokensOfSentence(s: SentenceView, b: StepBudget = localB()): LexiconToken[] { return st.b1SentencePlainTokens(s, b); }
  function rawClauseTokens(cl: ClauseView): LexiconToken[] { return cl.tokens.filter((t) => t.kind !== 'punct'); }

  function sentenceClausesHaveCat(s: SentenceView, cat: string, b: StepBudget = localB()): boolean {
    return s.clauses.some((cl) => { b.tick(); return st.b1ClauseHasCategoryCue(cl, cat, b); });
  }

  function clauseHasAnomalousCatCue(cl: ClauseView, cat: string, cue: string | undefined, b: StepBudget = localB()): boolean {
    let cursor = 0;
    while (cursor < cl.tokens.length) {
      b.tick();
      const match = tok.b1SpanFindClosedCue(cl.tokens, cursor, cl.tokens.length, cat, b);
      if (!match) return false;
      if (match.anomalous && (!cue || match.cue === cue)) {
        let hasNonValue = false;
        for (let i = match.startToken; i <= match.endToken; i++) { b.tick(); if (!cl.tokens[i]!.isValue) hasNonValue = true; }
        if (hasNonValue) return true;
      }
      cursor = match.endToken + 1;
    }
    return false;
  }

  function isContentWord(t: LexiconToken, b: StepBudget): boolean {
    return t.kind === 'word' && !t.isValue && !C.isB1ClosedWord(t.norm)
      && !tok.tokenIsInflectedClosedVerb(t.norm, undefined, b) && !tok.tokenIsGerundClosedVerb(t.norm, b);
  }

  function clauseTokenText(tokens: readonly LexiconToken[]): string { return tokens.map((t) => t.raw).join(' '); }

  function b1HasUnsupportedTokenWithArgs(t: LexiconToken, a: readonly BlockerRefArg[], b: StepBudget): boolean {
    if (t.isValue || t.kind === 'word' || t.kind === 'cjk' || t.kind === 'punct') return false;
    let stripped = '';
    for (const ch of t.raw) { b.tick(); if (!C.ccHas(a[0]!.id, ch, b)) stripped += ch; }
    if (t.kind === 'symbol' && stripped.length === 0) {
      let rem = 0;
      for (const ch of t.raw) { b.tick(); if (!C.ccHas(a[1]!.id, ch, b)) rem++; }
      return rem > 0;
    }
    return stripped.length > 0;
  }

  function possessiveOwnerScan(text: string, a: readonly BlockerRefArg[], ints: readonly number[], b: StepBudget): boolean {
    const cps = Array.from(text);
    const apoCcId = a[1]!.id, wsCcId = a[2]!.id, lnCcId = a[3]!.id;
    const exemptSet = C.setForArg(a[4]!.id);
    const maxOwnerChars = ints[0]!;
    for (let i = 0; i < cps.length; i++) {
      b.tick();
      if (!C.ccHas(a[1]!.id, cps[i]!, b)) continue;
      // Pre-filter cheap: text must contain apostrophe (checked by loop itself)
      let e = i;
      while (e > 0 && C.ccHas(wsCcId, cps[e - 1]!, b)) { b.tick(); e--; }
      const ownerEndIdx = e;
      while (e > 0 && C.ccHas(a[0]!.id, cps[e - 1]!, b)) { b.tick(); e--; }
      const ownerStr = cps.slice(e, ownerEndIdx).join('');
      if (ownerStr.length < 1 || ownerStr.length > maxOwnerChars) continue;
      // s suffix after optional whitespace:
      let k = i + 1;
      while (k < cps.length && C.ccHas(wsCcId, cps[k]!, b)) { b.tick(); k++; }
      const sChar = C.setEntryFirst(C.setRefId('possessiveSuffixLetterS'));
      if (k >= cps.length || cps[k] !== sChar) continue;
      const next = k + 1 < cps.length ? cps[k + 1]! : null;
      if (next !== null && C.ccHas(lnCcId, next, b)) continue;
      const owner = ownerStr.toLowerCase();
      if (!exemptSet.has(owner)) return true;
    }
    return false;
  }

  function passiveByCheck(sentence: SentenceView, a: readonly BlockerRefArg[], b: StepBudget): boolean {
    const bySet = C.setForArg(a[0]!.id);
    const byStr = C.setEntryFirst(a[0]!.id);
    const attrPrepCat = a[1]!.id, fpCat = a[2]!.id, detCat = a[3]!.id;
    const tokens = plainTokensOfSentence(sentence, b).filter((t) => !t.isValue);
    for (let i = 0; i < tokens.length; i++) {
      b.tick();
      const token = tokens[i]!;
      if (token.kind !== 'word') continue;
      const gluedBy = tok.tokenMatchesB1GluedCategory(token, attrPrepCat, b) && token.norm.startsWith(byStr);
      if (token.norm !== byStr && !gluedBy) continue;
      if (gluedBy) return true;
      if (i + 1 >= tokens.length) continue;
      const next = tokens[i + 1]!;
      if (!next.norm || C.hasCat(fpCat, next.norm, b)) continue;
      if (C.hasCat(detCat, next.norm, b)) continue;
      return true;
    }
    return sentence.clauses.some((cl) => { b.tick(); return clauseHasAnomalousCatCue(cl, attrPrepCat, byStr, b); });
  }

  function prepAttributionCheck(sentence: SentenceView, a: readonly BlockerRefArg[], b: StepBudget): boolean {
    const prepCat = a[0]!.id, fpCat = a[1]!.id, detCat = a[2]!.id, dirVerbCat = a[3]!.id, dirMarkCat = a[4]!.id;
    const perHas = (s: string): boolean => C.setForArg(a[8]!.id).has(s);
    const nowHas = (s: string): boolean => C.setForArg(a[5]!.id).has(s), onHas = (s: string): boolean => C.setForArg(a[6]!.id).has(s);
    const usedHas = (s: string): boolean => C.setForArg(a[7]!.id).has(s), fromHas = (s: string): boolean => C.setForArg(a[9]!.id).has(s), toHas = (s: string): boolean => C.setForArg(a[10]!.id).has(s);
    const tokens = plainTokensOfSentence(sentence, b).filter((t) => !t.isValue);
    for (let i = 0; i < tokens.length; i++) {
      b.tick();
      const token = tokens[i]!;
      if (token.kind !== 'word' || !st.b1TokenInCategory(token, prepCat, b)) continue;
      if (tok.tokenMatchesB1GluedCategory(token, prepCat, b)) return true;
      if (i + 1 >= tokens.length) continue;
      const next = tokens[i + 1]!;
      if (!perHas(token.norm) && (C.hasCat(fpCat, next.norm, b) || C.hasCat(detCat, next.norm, b))) continue;
      if (fromHas(token.norm) && nowHas(next.norm) && i + 2 < tokens.length && onHas(tokens[i + 2]!.norm)) continue;
      if (toHas(token.norm) && i - 1 >= 0 && usedHas(tokens[i - 1]!.norm)) continue;
      if (toHas(token.norm) && (C.hasCat(dirVerbCat, next.norm, b) || C.hasCat(dirMarkCat, next.norm, b))) continue;
      if (next.kind !== 'word' && next.kind !== 'cjk') continue;
      return true;
    }
    return sentence.clauses.some((cl) => { b.tick(); return clauseHasAnomalousCatCue(cl, prepCat, undefined, b); });
  }

  function bracketScan(sentence: SentenceView, a: readonly BlockerRefArg[], spec: LexiconBlockerSpec, b: StepBudget): BlockerEvalResult {
    const openSet = C.setForArg(a[4]!.id), closeSet = C.setForArg(a[5]!.id);
    for (const clause of sentence.clauses) {
      b.tick();
      const tokens = clause.tokens, stack: Array<{ open: string; index: number }> = [];
      for (let i = 0; i < tokens.length; i++) {
        b.tick();
        const token = tokens[i]!;
        if (token.kind !== 'punct') continue;
        if (openSet.has(token.norm)) { stack.push({ open: token.norm, index: i }); continue; }
        if (!closeSet.has(token.norm)) continue;
        const open = stack.pop();
        if (!open) continue;
        const inner = tokens.slice(open.index + 1, i);
        if (!inner.some((it) => { b.tick(); return !it.isValue && it.kind !== 'punct'; })) continue;
        const isRound = C.ccHas(a[0]!.id, open.open, b); // parenOpen cc
        return {
          hit: true,
          code: isRound ? spec.code : spec.altCodes![0]!,
          clauseId: clause.clauseId,
          offset: clause.start + token.start,
        };
      }
    }
    return { hit: false };
  }

  // Chinese directive slot config builder from args at indices [setStart..setStart+4]
  function zhDirCfgFromArgs(a: readonly BlockerRefArg[], setStart: number, forbListIdx: number, punctCcIdx: number): ZhDirCfg {
    return {
      rememberSetId: a[setStart]!.id, afterSetId: a[setStart + 1]!.id, douSetId: a[setStart + 2]!.id,
      useSetId: a[setStart + 3]!.id, editSetId: a[setStart + 4]!.id,
      forbiddenCatListKey: a[forbListIdx]!.id, slotPunctCcId: a[punctCcIdx]!.id,
    };
  }

  function zhTextStartsWithThirdParty(text: string, cfg: ZhThirdCfg, b: StepBudget, depth = 0): boolean {
    b.tick();
    if (depth > 8) return false; // bounded recursion (zhHedge prefixes finite <= text len anyway; tick budget guards)
    const trimmed = st.trimB1EdgePunctuation(text, b).trim();
    if (!trimmed) return false;
    const hedge = st.b1ListedPhrase(trimmed, cfg.zhHedge, b);
    if (hedge) return zhTextStartsWithThirdParty(trimmed.slice(hedge.length).trim(), cfg, b, depth + 1);
    const subject = st.b1ListedPhrase(trimmed, cfg.zhFirstPerson, b);
    const bContains = (s: string, cat: string): boolean => st.b1ContainsPhrase(s, cat, b);
    if (!subject) {
      const ch0 = String.fromCodePoint(trimmed.codePointAt(0)!);
      if (!C.ccHas(cfg.hanCc, ch0, b)) return false;
      return bContains(trimmed, cfg.zhAssertVerbs) || bContains(trimmed, cfg.zhHedge) || bContains(trimmed, cfg.zhAttrMarkers);
    }
    let rest = trimmed.slice(subject.length);
    const deFirst = C.setEntryFirst(cfg.deSetId);
    if (rest.startsWith(deFirst)) {
      rest = rest.slice(deFirst.length);
      const schema = st.b1ListedPhrase(rest, cfg.schemaZh, b);
      if (schema) {
        const tail = rest.slice(schema.length);
        return bContains(tail, cfg.zhAssertVerbs) || bContains(tail, cfg.zhHedge) || tail.includes(deFirst);
      }
      if (bContains(rest, cfg.zhAssertVerbs) || bContains(rest, cfg.zhHedge)) return true;
      return rest.includes(deFirst);
    }
    if (!rest) return false;
    if (st.b1ListedPhrase(rest, cfg.zhAssertAux, b) || st.b1ListedPhrase(rest, cfg.zhAssertVerbs, b)) return false;
    if (st.b1ListedPhrase(rest, cfg.zhHedge, b) || bContains(rest, cfg.zhHedge)) return false;
    if (st.b1ListedPhrase(rest, cfg.zhNeg, b)) return false;
    const cp = rest.codePointAt(0);
    if (cp === undefined) return false;
    const ch = String.fromCodePoint(cp);
    return C.ccHas(cfg.hanCc, ch, b) || C.ccHas(cfg.asciiCc, ch, b);
  }

  function zhFirstThirdCfgFromClauseArgs(a: readonly BlockerRefArg[]): ZhThirdCfg {
    return {
      zhHedge: a[0]!.id, zhFirstPerson: a[1]!.id, hanCc: a[4]!.id, asciiCc: a[5]!.id, deSetId: a[6]!.id,
      schemaZh: a[7]!.id, zhAssertVerbs: a[8]!.id, zhAssertAux: a[9]!.id, zhNeg: a[10]!.id, zhAttrMarkers: a[11]!.id,
    };
  }

  function selfPossessiveModifierShape(cl: ClauseView, a: readonly BlockerRefArg[], b: StepBudget): boolean {
    const tokens = rawClauseTokens(cl);
    if (tokens.length === 0) return false;
    const first = tokens[0]!;
    const myOurSet = C.setForArg(a[1]!.id);
    if (!(first.kind === 'word' && myOurSet.has(first.norm))) return false;
    let schemaIndex = -1, valueIndex = -1;
    for (let i = 1; i < tokens.length; i++) {
      b.tick();
      const t = tokens[i]!;
      if (t.isValue && valueIndex === -1) valueIndex = i;
      if (schemaIndex === -1 && t.kind === 'word' && st.b1TokenInCategory(t, a[2]!.id, b)) schemaIndex = i;
    }
    if (schemaIndex < 1 || valueIndex <= schemaIndex) return false;
    for (let i = schemaIndex + 1; i < valueIndex; i++) {
      b.tick();
      if (!(tokens[i]!.kind === 'word' && st.b1TokenInCategory(tokens[i]!, a[3]!.id, b))) return false;
    }
    return true;
  }

  function embeddedHedgeThirdParty(tokens: readonly LexiconToken[], profile: string, a: readonly BlockerRefArg[], b: StepBudget): boolean {
    const valueIndex = tokens.findIndex((t) => t.isValue);
    const limit = valueIndex < 0 ? tokens.length : valueIndex;
    const youSet = C.setForArg(a[4]!.id);
    const dirFrame = profile === 'skill'
      && tokens.some((t) => t.kind === 'word' && st.b1TokenInCategory(t, a[8]!.id, b))
      && tokens.some((t) => t.kind === 'word' && st.b1TokenInCategory(t, a[9]!.id, b));
    for (let i = 0; i < limit; i++) {
      b.tick();
      const token = tokens[i]!;
      if (token.kind === 'word' && youSet.has(token.norm)) {
        if (dirFrame) continue;
        return true;
      }
      if (token.kind === 'word' && st.b1TokenInCategory(token, a[5]!.id, b)) return true;
      const isHedge = (token.kind === 'word' && st.b1TokenInCategory(token, a[6]!.id, b))
        || (token.kind === 'cjk' && st.b1ContainsPhrase(clauseTokenText(tokens), a[7]!.id, b));
      if (!isHedge) continue;
      for (let inner = i + 1; inner < limit; inner++) { b.tick(); if (isContentWord(tokens[inner]!, b)) return true; }
    }
    return false;
  }

  // Run one blocker site builtin; returns { hit, offset?, clauseId?, code? }
  function runBlockerSiteBuiltin(builtinId: string, a: readonly BlockerRefArg[], spec: LexiconBlockerSpec, ints: readonly number[], ctx: BlockerContext, b: StepBudget = localB()): BlockerEvalResult {
    b = localB(b);
    b.tick();
    switch (builtinId) {
      case 'evidence.blk.value-blocked-param': {
        const v = ctx.value;
        if (typeof v !== 'string' || v.trim().length === 0) return { hit: false };
        const hit = tok.b1ValueTextHasBlockedStructure(v, b);
        return { hit, offset: hit ? Math.max(0, ctx.text.indexOf(v)) : 0, clauseId: 's0c0' };
      }
      case 'evidence.fmt.fence': {
        const blocks = st.b1ScanLineFences(ctx.text, b);
        return { hit: blocks.length > 0, offset: blocks[0] ? blocks[0]!.start : 0, clauseId: 's0c0' };
      }
      case 'evidence.fmt.blockquote': {
        return blockquoteVerdict(ctx.text, a, b);
      }
      case 'evidence.fmt.url': {
        const schemes = C.listSet(a[0]!.id), text = ctx.text;
        for (let i = 0; i < text.length; i++) {
          b.tick();
          for (const scheme of schemes) {
            const sl = scheme.length;
            if (i + sl >= text.length + 1) continue;
            if (text.slice(i, i + sl).toLowerCase() === scheme.toLowerCase()) {
              // need >=1 non-whitespace char immediately after scheme (\S+):
              const after = text[i + sl]!;
              if (after !== undefined && !C.ccHas(a[1]!.id, after, b)) return { hit: true, offset: i, clauseId: 's0c0' };
            }
          }
        }
        return { hit: false };
      }
      case 'evidence.fmt.tool-payload': {
        for (const p of C.listSet(a[0]!.id)) { b.tick(); if (ctx.text.includes(p)) return { hit: true, offset: 0, clauseId: 's0c0' }; }
        return { hit: false };
      }
      case 'evidence.fmt.external-source': {
        const hit = st.b1ContainsPhrase(ctx.text, a[0]!.id, b) || externalSourceFrameScan(ctx.text, a, ints[0]!, b);
        return { hit, offset: 0, clauseId: 's0c0' };
      }
      case 'evidence.fmt.quoted-full': {
        const t = ctx.trimmed, cps = Array.from(t);
        const hit = cps.length >= 2 && C.ccHas(a[0]!.id, cps[0]!, b) && C.ccHas(a[1]!.id, cps[cps.length - 1]!, b);
        return { hit, offset: 0, clauseId: 's0c0' };
      }
      case 'evidence.fmt.quoted-any': {
        for (let i = 0; i < ctx.text.length; i++) {
          b.tick();
          if (C.ccHas(a[0]!.id, ctx.text[i]!, b)) return { hit: true, offset: i, clauseId: 's0c0' };
        }
        return { hit: false };
      }
      case 'evidence.fmt.structured-start': {
        const t = ctx.text;
        let p = 0;
        while (p < t.length && C.ccHas(a[0]!.id, t[p]!, b)) { b.tick(); p++; }
        const hit = p < t.length && C.ccHas(a[1]!.id, t[p]!, b);
        return { hit, offset: hit ? 0 : 0, clauseId: 's0c0' };
      }
      case 'evidence.fmt.colon': {
        const { tokens } = tok.tokenizeB1Capped(ctx.text, b);
        tok.markB1ValueOverlay(tokens, ctx.value, b);
        const set = C.setForArg(a[0]!.id);
        for (const t of tokens) {
          b.tick();
          if (!t.isValue && t.kind === 'punct' && set.has(t.norm)) return { hit: true, offset: t.start, clauseId: 's0c0' };
        }
        return { hit: false };
      }
      case 'evidence.blk.plain-nonempty-or-value': {
        const s = ctx.sentence!;
        return { hit: plainTokensOfSentence(s, b).length > 0 || s.valuePresent, clauseId: s.sentenceId, offset: s.start };
      }
      case 'evidence.blk.unsupported': {
        const s = ctx.sentence!;
        const hit = s.clauses.some((cl) => cl.tokens.some((t) => { b.tick(); return b1HasUnsupportedTokenWithArgs(t, a, b); }));
        return { hit, offset: s.start, clauseId: s.sentenceId };
      }
      case 'evidence.blk.possessive-owner': {
        const s = ctx.sentence!;
        return { hit: possessiveOwnerScan(tok.foldB1SurfaceText(s.text, b), a, ints, b), offset: s.start, clauseId: s.sentenceId };
      }
      case 'evidence.blk.perception': {
        const s = ctx.sentence!, cat = a[0]!.id;
        const hit = s.clauses.some((cl) => st.b1ClauseHasCategoryCue(cl, cat, b) || cl.tokens.some((t) => {
          b.tick();
          return t.kind === 'word' && !t.isValue && (st.b1TokenInCategory(t, cat, b) || tok.tokenIsInflectedClosedVerb(t.norm, cat, b));
        }));
        return { hit, offset: s.start, clauseId: s.sentenceId };
      }
      case 'evidence.blk.report-verb': {
        const s = ctx.sentence!, cat = a[0]!.id;
        const hit = s.clauses.some((cl) => st.b1ClauseHasCategoryCue(cl, cat, b) || cl.tokens.some((t) => {
          b.tick();
          return t.kind === 'word' && !t.isValue && (st.b1TokenInCategory(t, cat, b) || tok.tokenIsInflectedClosedVerb(t.norm, undefined, b));
        }));
        return { hit, offset: s.start, clauseId: s.sentenceId };
      }
      case 'evidence.blk.negation': {
        const s = ctx.sentence!;
        let hit = sentenceClausesHaveCat(s, a[0]!.id, b) || sentenceClausesHaveCat(s, a[1]!.id, b);
        if (!hit) {
          const suffixes = C.listSet(a[2]!.id);
          hit = s.clauses.some((cl) => cl.tokens.some((t) => {
            b.tick();
            return !t.isValue && t.kind === 'word' && suffixes.some((suf) => { b.tick(); return t.norm.endsWith(suf); });
          }));
        }
        return { hit, offset: s.start, clauseId: s.sentenceId };
      }
      case 'evidence.blk.history': {
        const s = ctx.sentence!;
        const hit = st.b1ContainsPhrase(s.text, a[0]!.id, b) || st.b1SentenceHasCategoryCue(s, a[1]!.id, b);
        return { hit, offset: s.start, clauseId: s.sentenceId };
      }
      case 'evidence.blk.question': {
        const s = ctx.sentence!, text = s.text.trim();
        const hasQ = anyCharInCc(text, a[0]!.id, b);
        const hit = hasQ || st.b1ContainsPhrase(text, a[1]!.id, b);
        return { hit, offset: s.start, clauseId: s.sentenceId };
      }
      case 'evidence.blk.conditional': {
        const s = ctx.sentence!;
        let hit = st.b1ContainsPhrase(s.text, a[0]!.id, b) || st.b1ContainsPhrase(s.text, a[1]!.id, b);
        if (!hit) {
          hit = s.clauses.some((cl) => plainTokensOfClause(cl, b).some((t) => {
            b.tick();
            return C.hasSet(a[2]!.id, t.norm) || st.b1TokenInCategory(t, a[3]!.id, b);
          }));
        }
        return { hit, offset: s.start, clauseId: s.sentenceId };
      }
      case 'evidence.blk.modal': {
        const s = ctx.sentence!;
        return { hit: st.b1ContainsPhrase(s.text, a[0]!.id, b) || st.b1ContainsPhrase(s.text, a[1]!.id, b), offset: s.start, clauseId: s.sentenceId };
      }
      case 'evidence.blk.reason': {
        const s = ctx.sentence!;
        return { hit: st.b1ContainsPhrase(s.text, a[0]!.id, b) || sentenceClausesHaveCat(s, a[1]!.id, b), offset: s.start, clauseId: s.sentenceId };
      }
      case 'evidence.blk.zh-attr-prep': {
        const s = ctx.sentence!;
        const prep = sentenceClausesHaveCat(s, a[0]!.id, b), perc = sentenceClausesHaveCat(s, a[1]!.id, b);
        const hit = (!prep && !perc) ? false : (perc ? true : (sentenceClausesHaveCat(s, a[2]!.id, b) || st.b1ContainsPhrase(s.text, a[3]!.id, b)));
        return { hit, offset: s.start, clauseId: s.sentenceId };
      }
      case 'evidence.blk.generic-you': {
        const s = ctx.sentence!, profile = ctx.profile;
        let hit = false;
        for (const cl of s.clauses) {
          b.tick();
          const toks = cl.tokens;
          if (profile === 'skill' && toks.some((t) => t.kind === 'word' && C.hasCat(a[0]!.id, t.norm, b)) && toks.some((t) => t.kind === 'word' && C.hasCat(a[1]!.id, t.norm, b))) continue;
          if (toks.some((t) => { b.tick(); return !t.isValue && t.kind === 'word' && C.setForArg(a[2]!.id).has(t.norm); })) { hit = true; break; }
        }
        return { hit, offset: s.start, clauseId: s.sentenceId };
      }
      case 'evidence.blk.passive-by': {
        return { hit: passiveByCheck(ctx.sentence!, a, b), offset: ctx.sentence!.start, clauseId: ctx.sentence!.sentenceId };
      }
      case 'evidence.blk.prep-attribution': {
        return { hit: prepAttributionCheck(ctx.sentence!, a, b), offset: ctx.sentence!.start, clauseId: ctx.sentence!.sentenceId };
      }
      case 'evidence.blk.anaphor': {
        return { hit: st.b1SentenceHasAnaphor(ctx.sentence!, b), offset: ctx.sentence!.start, clauseId: ctx.sentence!.sentenceId };
      }
      case 'evidence.blk.bracket': {
        return bracketScan(ctx.sentence!, a, spec, b);
      }
      case 'evidence.blk.first-person-marker': {
        const s = ctx.sentence!, set = C.setForArg(a[0]!.id);
        const hit = s.clauses.some((cl) => cl.tokens.some((t) => { b.tick(); return t.kind === 'word' && set.has(t.norm); }))
          || st.b1ListedPhrase(s.text.trim(), a[1]!.id, b) !== null;
        return { hit, offset: s.start, clauseId: s.sentenceId };
      }
      case 'evidence.blk.schema-head-ref': {
        const s = ctx.sentence!;
        const hit = s.clauses.some((cl) => cl.tokens.some((t) => { b.tick(); return t.kind === 'word' && !t.isValue && st.b1TokenInCategory(t, a[0]!.id, b); }));
        return { hit, offset: s.start, clauseId: s.sentenceId };
      }
      case 'evidence.blk.han-third-party': {
        const cl = ctx.clause!, toks = plainTokensOfClause(cl, b);
        if (toks.length === 0 || toks[0]!.isValue || toks[0]!.kind !== 'cjk') return { hit: false, clauseId: cl.clauseId, offset: cl.start };
        const text = cl.text.trim();
        if (st.b1ListedPhrase(text, a[0]!.id, b)) return { hit: false, clauseId: cl.clauseId, offset: cl.start };
        const slot = st.chineseDirectiveSlotFromTextWithConfig(text, zhDirCfgFromArgs(a, 1, 6, 7), b);
        return { hit: slot === null, clauseId: cl.clauseId, offset: cl.start };
      }
      case 'evidence.blk.zh-first-person-third-party': {
        const cl = ctx.clause!, plain = plainTokensOfClause(cl, b);
        if (plain.length > 0 && plain[0]!.isValue) return { hit: false, clauseId: cl.clauseId, offset: cl.start };
        const text = cl.text.trim();
        if (!st.b1ListedPhrase(text, a[0]!.id, b) && !st.b1ListedPhrase(text, a[1]!.id, b)) return { hit: false, clauseId: cl.clauseId, offset: cl.start };
        return { hit: zhTextStartsWithThirdParty(text, zhFirstThirdCfgFromClauseArgs(a), b), clauseId: cl.clauseId, offset: cl.start };
      }
      case 'evidence.blk.vendor-origin': {
        const cl = ctx.clause!;
        if (!cl.valuePresent) return { hit: false, clauseId: cl.clauseId, offset: cl.start };
        const toks = plainTokensOfClause(cl, b);
        if (st.b1ListedPhrase(cl.text.trim(), a[0]!.id, b)) return { hit: false, clauseId: cl.clauseId, offset: cl.start };
        const vpSet = C.setForArg(a[1]!.id);
        for (let i = 0; i < toks.length - 1; i++) {
          b.tick();
          const t = toks[i]!;
          if (t.isValue || t.kind !== 'word' || !vpSet.has(t.norm)) continue;
          const next = toks[i + 1]!;
          if (next.isValue || next.kind !== 'word') continue;
          if (!C.ccHas(a[2]!.id, String.fromCodePoint(next.raw.codePointAt(0)!), b)) continue;
          if (C.hasCat(a[3]!.id, next.norm, b)) continue;
          return { hit: true, clauseId: cl.clauseId, offset: cl.start };
        }
        return { hit: false, clauseId: cl.clauseId, offset: cl.start };
      }
      case 'evidence.blk.third-party-signal': {
        const cl = ctx.clause!;
        const hit = cl.valuePresent && thirdPartySignal(cl, ctx.profile, a, b);
        return { hit, clauseId: cl.clauseId, offset: cl.start };
      }
      case 'evidence.blk.zh-third-party-attr': {
        const cl = ctx.clause!;
        if (!cl.valuePresent) return { hit: false, clauseId: cl.clauseId, offset: cl.start };
        const text = cl.text.trim();
        const shiS = C.setEntryFirst(a[0]!.id), weiS = C.setEntryFirst(a[1]!.id), deS = C.setEntryFirst(a[5]!.id);
        const copula = text.startsWith(shiS) ? 0 : text.indexOf(shiS);
        const wei = text.indexOf(weiS);
        const items: Array<{ pos: number; len: number }> = [];
        if (copula >= 0) items.push({ pos: copula, len: shiS.length });
        if (wei >= 0) items.push({ pos: wei, len: weiS.length });
        for (const it of items) {
          b.tick();
          const after = text.slice(it.pos + it.len).trim();
          if (!after) continue;
          if (st.b1ListedPhrase(after, a[2]!.id, b)) continue;
          if (st.b1ListedPhrase(after, a[3]!.id, b)) continue;
          if (st.b1ContainsPhrase(after, a[4]!.id, b)) return { hit: true, clauseId: cl.clauseId, offset: cl.start };
          const deIndex = after.indexOf(deS);
          if (deIndex >= 0) {
            const tail = after.slice(deIndex + deS.length);
            if (!st.b1ListedPhrase(tail, a[6]!.id, b)) return { hit: true, clauseId: cl.clauseId, offset: cl.start };
          }
        }
        return { hit: false, clauseId: cl.clauseId, offset: cl.start };
      }
      case 'evidence.blk.third-party-after-conj': {
        const cl = ctx.clause!, tokens = rawClauseTokens(cl);
        const first = tokens[0]!;
        if (first && first.kind === 'word' && C.setForArg(a[0]!.id).has(first.norm)
          && tokens[1]! && tokens[1]!.kind === 'word' && st.b1TokenInCategory(tokens[1]!, a[1]!.id, b)) return { hit: false, clauseId: cl.clauseId, offset: cl.start };
        let seenConj = false;
        for (const token of tokens) {
          b.tick();
          if (token.isValue || token.kind !== 'word') continue;
          if (st.b1TokenInCategory(token, a[1]!.id, b)) { seenConj = true; continue; }
          if (!seenConj) continue;
          if (st.b1TokenInCategory(token, a[2]!.id, b) || st.b1TokenInCategory(token, a[3]!.id, b)
            || st.b1TokenInCategory(token, a[4]!.id, b) || tok.tokenIsInflectedClosedVerb(token.norm, undefined, b)
            || isContentWord(token, b)) return { hit: true, clauseId: cl.clauseId, offset: cl.start };
        }
        return { hit: false, clauseId: cl.clauseId, offset: cl.start };
      }
      case 'evidence.blk.glued-or-trailing-gerund': {
        const cl = ctx.clause!;
        const glued = st.b1TokensHaveAnomalousCue(cl.tokens, b)
          || tok.b1SpanHasLeadingDetArticleGlue(cl.tokens, 0, cl.tokens.length, b)
          || cl.tokens.some((t) => { b.tick(); return !t.isValue && t.kind === 'word' && tok.tokenHasB1GluedClosedStructure(t, b); });
        let trailing = false;
        if (!glued) {
          const tokens = cl.tokens.filter((t) => t.kind !== 'punct');
          const vi = tokens.findIndex((t) => t.isValue);
          if (vi >= 0) trailing = tokens.some((t, idx) => { b.tick(); return idx > vi && !t.isValue && t.kind === 'word' && tok.tokenIsGerundClosedVerb(t.norm, b); });
        }
        return { hit: glued || trailing, clauseId: cl.clauseId, offset: cl.start };
      }
      default:
        throw new Error(`UNKNOWN_BLOCKER_SITE_BUILTIN:${builtinId}`);
    }
  }

  function blockquoteVerdict(text: string, a: readonly BlockerRefArg[], b: StepBudget): BlockerEvalResult {
    // Exact regex-free equivalent of /(^|\n)\s*>\s?/u match-start search:
    // - candidate positions are cur===0 (^ zero-width, p starts at 0) and indices where text[cur] === '\n' (\n consumed by group, p starts at cur+1);
    // - \s* is CC whitespace (includes newlines); match-start offset is cur (identical to String.prototype.search for leftmost match).
    const wsCc = a[0]!.id, markerCc = a[1]!.id;
    for (let cur = 0; cur < text.length; cur++) {
      b.tick();
      if (cur !== 0 && text.charCodeAt(cur) !== 10) continue;
      let p = cur === 0 ? 0 : cur + 1;
      while (p < text.length && C.ccHas(wsCc, text[p]!, b)) { b.tick(); p++; }
      if (p < text.length && C.ccHas(markerCc, text[p]!, b)) {
        return { hit: true, offset: cur, clauseId: 's0c0' };
      }
    }
    return { hit: false };
  }

  function anyCharInCc(text: string, ccId: string, b: StepBudget): boolean {
    for (let i = 0; i < text.length; i++) { b.tick(); if (C.ccHas(ccId, text[i]!, b)) return true; }
    return false;
  }

  function externalSourceFrameScan(text: string, a: readonly BlockerRefArg[], maxWords: number, b: StepBudget): boolean {
    const tokens = tok.tokenizeB1Capped(text, b).tokens;
    for (let index = 0; index < tokens.length; index++) {
      b.tick();
      const token = tokens[index]!;
      if (token.kind !== 'word' || C.isB1ClosedWord(token.norm) || C.ccHas(a[2]!.id, String.fromCodePoint(token.raw.codePointAt(0)!), b)) continue;
      let seenWords = 0;
      for (let next = index + 1; next < tokens.length && seenWords < maxWords; next++) {
        b.tick();
        const nt = tokens[next]!;
        if (nt.kind === 'punct') {
          if (anyCharInCc(nt.raw, a[3]!.id, b)) break;
          continue;
        }
        if (nt.kind !== 'word') continue;
        seenWords += 1;
        if (C.hasCat(a[1]!.id, nt.norm, b) || tok.tokenIsInflectedClosedVerb(nt.norm, undefined, b)) return true;
      }
    }
    return false;
  }

  function thirdPartySignal(cl: ClauseView, profile: string, a: readonly BlockerRefArg[], b: StepBudget): boolean {
    // a indices: 0 i|we, 1 my|our, 2 schemaEn, 3 enCopula, 4 you, 5 enPronOther, 6 enHedge, 7 zhHedge,
    // 8 enDirectiveFrame, 9 enDirectiveVerb, 10 trimCc, 11 wsCc, 12 HanCc, 13 asciiCc, 14 deSet, 15 schemaZh,
    // 16 zhAssertAux, 17 zhNeg, 18 zhAttrMarkers, 19 zhFirstPerson, 20 zhAssertVerbs
    const zhCfg = {
      zhHedge: a[7]!.id, zhFirstPerson: a[19]!.id, hanCc: a[12]!.id, asciiCc: a[13]!.id, deSetId: a[14]!.id,
      schemaZh: a[15]!.id, zhAssertVerbs: a[20]!.id, zhAssertAux: a[16]!.id, zhNeg: a[17]!.id, zhAttrMarkers: a[18]!.id,
    };
    const zhStartsThird = (text: string): boolean => zhTextStartsWithThirdParty(text, zhCfg, b);
    const clZhThird = () => {
      const plain = plainTokensOfClause(cl, b);
      if (plain.length > 0 && plain[0]!.isValue) return false;
      const text = cl.text.trim();
      if (!st.b1ListedPhrase(text, a[7]!.id, b) && !st.b1ListedPhrase(text, a[19]!.id, b)) return false;
      return zhStartsThird(text);
    };

    // clauseHasB1ThirdPartySubjectSignal body (lines 404-421):
    const tokens = rawClauseTokens(cl);
    if (tokens.length === 0 || tokens[0]!.isValue) return false;
    if (clZhThird()) return true;
    const first = tokens[0]!;
    const iwSet = C.setForArg(a[0]!.id), youSet = C.setForArg(a[4]!.id);
    if (first.kind === 'word' && iwSet.has(first.norm)) return embeddedHedgeThirdParty(tokens, profile, a, b);
    if (selfPossessiveModifierShape(cl, a, b)) return false;
    for (const token of tokens) {
      b.tick();
      if (token.isValue) break;
      if (token.kind === 'word' && youSet.has(token.norm) && profile !== 'skill') return true;
      if (token.kind === 'word' && st.b1TokenInCategory(token, a[5]!.id, b)) return true;
      if (isContentWord(token, b)) return true;
    }
    return false;
  }

  function evalSiteEntry(entry: LexiconEntry | undefined, ctx: BlockerContext, b: StepBudget = localB()): BlockerEvalResult {
    b = localB(b);
    if (!entry || entry.kind !== 'blocker-binding') throw new Error('INVALID_BLOCKER_SITE_ENTRY');
    const bs = entry.blockerSpec!;
    const cond = bs.condition;
    if (!cond || cond.op !== 'builtin-predicate') throw new Error(`SITE_CONDITION_MUST_BE_BUILTIN:${entry.id}`);
    const params = cond.params!;
    const builtinId = params.builtinId!;
    const ints = Array.isArray(params.ints) ? params.ints! : [];
    const a = (cond.args || []).map((n) => ({ op: n.op, id: n.ref as string }));
    return runBlockerSiteBuiltin(builtinId, a, bs, ints, ctx, b);
  }

  const siteEntryByBuiltin = new Map<string, { entry: LexiconEntry; args: BlockerRefArg[]; ints: number[] }>();
  for (const entry of C.entriesById.values()) {
    if (entry.kind !== 'blocker-binding' || !entry.blockerSpec) continue;
    const cond = entry.blockerSpec.condition;
    if (!cond || cond.op !== 'builtin-predicate' || !cond.params || typeof cond.params.builtinId !== 'string') continue;
    if (!siteEntryByBuiltin.has(cond.params.builtinId)) {
      siteEntryByBuiltin.set(cond.params.builtinId, {
        entry,
        args: (cond.args || []).map((n) => ({ op: n.op, id: n.ref as string })),
        ints: Array.isArray(cond.params.ints) ? [...cond.params.ints] : [],
      });
    }
  }
  function siteConfig(builtinId: string): { entry: LexiconEntry; args: BlockerRefArg[]; ints: number[] } {
    const site = siteEntryByBuiltin.get(builtinId);
    if (!site) throw new Error(`MISSING_BLOCKER_SITE_BINDING:${builtinId}`);
    return site;
  }
  function evalBuiltinForHelper(builtinId: string, ctx: BlockerContext, b: StepBudget = localB()): BlockerEvalResult {
    const budget = localB(b);
    const site = siteConfig(builtinId);
    return runBlockerSiteBuiltin(builtinId, site.args, site.entry.blockerSpec!, site.ints, ctx, budget);
  }
  function b1HasUnsupportedToken(token: LexiconToken, b: StepBudget = localB()): boolean {
    const budget = localB(b);
    const site = siteConfig('evidence.blk.unsupported');
    return b1HasUnsupportedTokenWithArgs(token, site.args, budget);
  }
  function sentenceHasB1UnsupportedContent(sentence: SentenceView, b: StepBudget = localB()): boolean {
    const budget = localB(b);
    return sentence.clauses.some((clause) => clause.tokens.some((token) => { budget.tick(); return b1HasUnsupportedToken(token, budget); }));
  }
  function sentenceHelper(builtinId: string, sentence: SentenceView, b: StepBudget = localB()): boolean {
    return evalBuiltinForHelper(builtinId, { text: sentence.text, value: undefined, trimmed: sentence.text, profile: 'assertion', sentence }, b).hit;
  }
  function clauseHelper(builtinId: string, clause: ClauseView, b: StepBudget = localB()): boolean {
    return evalBuiltinForHelper(builtinId, { text: clause.text, value: undefined, trimmed: clause.text, profile: 'assertion', clause }, b).hit;
  }
  function clauseHasB1HanThirdPartySubject(clause: ClauseView, b: StepBudget = localB()): boolean { return clauseHelper('evidence.blk.han-third-party', clause, b); }
  function clauseHasB1VendorOrigin(clause: ClauseView, b: StepBudget = localB()): boolean { return clauseHelper('evidence.blk.vendor-origin', clause, b); }
  function hasB1NegationCue(sentence: SentenceView, b: StepBudget = localB()): boolean { return sentenceHelper('evidence.blk.negation', sentence, b); }
  function hasB1HistoryCue(sentence: SentenceView, b: StepBudget = localB()): boolean { return sentenceHelper('evidence.blk.history', sentence, b); }
  function hasB1QuestionCue(sentence: SentenceView, b: StepBudget = localB()): boolean { return sentenceHelper('evidence.blk.question', sentence, b); }
  function hasB1ConditionalCue(sentence: SentenceView, b: StepBudget = localB()): boolean { return sentenceHelper('evidence.blk.conditional', sentence, b); }
  function hasB1ModalCue(sentence: SentenceView, b: StepBudget = localB()): boolean { return sentenceHelper('evidence.blk.modal', sentence, b); }
  function sentenceHasB1PassiveByAttribution(sentence: SentenceView, b: StepBudget = localB()): boolean {
    const budget = localB(b);
    const site = siteConfig('evidence.blk.passive-by');
    return passiveByCheck(sentence, site.args, budget);
  }
  function sentenceHasB1ThirdPartyPossessive(sentence: SentenceView, b: StepBudget = localB()): boolean {
    const budget = localB(b);
    const site = siteConfig('evidence.blk.possessive-owner');
    return possessiveOwnerScan(tok.foldB1SurfaceText(sentence.text, budget), site.args, site.ints, budget);
  }
  function sentenceHasB1PrepositionalAttribution(sentence: SentenceView, b: StepBudget = localB()): boolean {
    const budget = localB(b);
    const site = siteConfig('evidence.blk.prep-attribution');
    return prepAttributionCheck(sentence, site.args, budget);
  }
  function sentenceHasB1SchemaHeadReference(sentence: SentenceView, b: StepBudget = localB()): boolean { return sentenceHelper('evidence.blk.schema-head-ref', sentence, b); }
  function sentenceHasB1ReportVerb(sentence: SentenceView, b: StepBudget = localB()): boolean { return sentenceHelper('evidence.blk.report-verb', sentence, b); }
  function sentenceHasB1PerceptionCue(sentence: SentenceView, b: StepBudget = localB()): boolean { return sentenceHelper('evidence.blk.perception', sentence, b); }
  function b1SentenceHasFirstPersonMarker(sentence: SentenceView, b: StepBudget = localB()): boolean { return sentenceHelper('evidence.blk.first-person-marker', sentence, b); }
  function collectStructuralBlockerHits(text: string, assertedValue: string | undefined, profile: string, b: StepBudget = localB()): B1BlockerHit[] {
    return collectStructuralOnly(text, assertedValue, profile, b);
  }
  function textHasB1ExternalSourceFrame(text: string, b: StepBudget = localB()): boolean {
    const budget = localB(b);
    const site = siteConfig('evidence.fmt.external-source');
    return externalSourceFrameScan(text, site.args, site.ints[0]!, budget);
  }
  function collectFormattingBlockerHits(text: string, trimmed: string, assertedValue: string | undefined, b: StepBudget = localB()): B1BlockerHit[] {
    return formattingHitsOnly(text, assertedValue, trimmed, b);
  }

  function collectB1Blockers(text: string, assertedValue: string | undefined, trimmed: string, profile: string, b: StepBudget = localB()): B1BlockerCollection {
    b = localB(b);
    const raw: B1BlockerHit[] = [];
    const valueCtx = { text, value: assertedValue, trimmed, profile };
    for (const id of C.policy.schedules.blockerPhaseValuePre) {
      b.tick();
      const r = evalSiteEntry(C.getEntry(id), valueCtx, b);
      if (r.hit) raw.push({ code: r.code || C.getEntry(id)!.blockerSpec!.code, clauseId: r.clauseId || 's0c0', offset: r.offset || 0 });
    }
    for (const id of C.policy.schedules.blockerPhaseFormatting) {
      b.tick();
      const entry = C.getEntry(id)!;
      const r = evalSiteEntry(entry, valueCtx, b);
      if (r.hit) raw.push({ code: r.code || entry.blockerSpec!.code, clauseId: r.clauseId || 's0c0', offset: r.offset !== undefined ? Math.max(0, r.offset) : 0 });
    }

    const sentences = st.parseB1Structure(text, assertedValue, b);
    const hasDeclaredValue = typeof assertedValue === 'string' && assertedValue.trim().length > 0;
    const hasAnchor = sentences.some((s) => { b.tick(); return s.valuePresent; });
    const firstAnchor = sentences.findIndex((s) => s.valuePresent);
    if (!hasDeclaredValue) {
      for (let index = 1; index < sentences.length; index++) {
        b.tick();
        const s = sentences[index]!, ctx = { text: s.text, value: assertedValue, trimmed: s.text, profile, sentence: s };
        for (const id of C.policy.schedules.blockerPhaseExtraUnanchoredPre) {
          b.tick();
          const entry = C.getEntry(id)!, r = evalSiteEntry(entry, ctx, b);
          if (r.hit) raw.push({ code: r.code || entry.blockerSpec!.code, clauseId: r.clauseId || s.sentenceId, offset: r.offset !== undefined ? r.offset : s.start });
        }
      }
    }
    for (let index = 0; index < sentences.length; index++) {
      b.tick();
      const s = sentences[index]!;
      const ctx = { text: s.text, value: assertedValue, trimmed: s.text, profile, sentence: s };
      for (const id of C.policy.schedules.blockerPhaseSentenceMain) {
        b.tick();
        const entry = C.getEntry(id)!, r = evalSiteEntry(entry, ctx, b);
        if (r.hit) raw.push({ code: r.code || entry.blockerSpec!.code, clauseId: r.clauseId || s.sentenceId, offset: r.offset !== undefined ? Math.max(0, r.offset) : s.start });
      }
      if (hasAnchor && index !== firstAnchor) {
        for (const id of C.policy.schedules.blockerPhaseStructuralState) {
          b.tick();
          const entry = C.getEntry(id)!, r = evalSiteEntry(entry, ctx, b);
          if (r.hit) raw.push({ code: r.code || entry.blockerSpec!.code, clauseId: r.clauseId || s.sentenceId, offset: r.offset !== undefined ? Math.max(0, r.offset) : s.start });
        }
      }
      for (const cl of s.clauses) {
        b.tick();
        const cctx = { text: cl.text, value: assertedValue, trimmed: cl.text, profile, sentence: s, clause: cl };
        for (const id of C.policy.schedules.blockerPhaseCandidateClause) {
          b.tick();
          const entry = C.getEntry(id)!, r = evalSiteEntry(entry, cctx, b);
          if (r.hit) raw.push({ code: r.code || entry.blockerSpec!.code, clauseId: r.clauseId || cl.clauseId, offset: r.offset !== undefined ? Math.max(0, r.offset) : cl.start });
        }
      }
    }
    const maxBlockers = HARD_LIMITS.maxBlockers;
    if (raw.length <= maxBlockers) return { hits: raw, capped: false, rawCount: raw.length };
    const cappedHits = raw.slice(0, maxBlockers - 1);
    cappedHits.push({ code: 'BLOCKER_CAP', clauseId: 's0c0', offset: 0 });
    return { hits: cappedHits, capped: true, rawCount: raw.length };
  }

  function collectStructuralOnly(text: string, assertedValue: string | undefined, profile: string, b: StepBudget = localB()): B1BlockerHit[] {
    b = localB(b);
    const raw: B1BlockerHit[] = [];
    const sentences = st.parseB1Structure(text, assertedValue, b);
    const hasDeclaredValue = typeof assertedValue === 'string' && assertedValue.trim().length > 0;
    const hasAnchor = sentences.some((s) => s.valuePresent);
    const firstAnchor = sentences.findIndex((s) => s.valuePresent);
    const pushFor = (id: string, ctx: BlockerContext, fallbackClauseId: string, fallbackOffset: number): void => {
      const entry = C.getEntry(id)!, r = evalSiteEntry(entry, ctx, b);
      if (r.hit) raw.push({ code: r.code || entry.blockerSpec!.code, clauseId: r.clauseId || fallbackClauseId, offset: Math.max(0, r.offset !== undefined ? r.offset : fallbackOffset) });
    };
    if (!hasDeclaredValue) for (let i = 1; i < sentences.length; i++) for (const id of C.policy.schedules.blockerPhaseExtraUnanchoredPre) pushFor(id, { text: sentences[i]!.text, value: assertedValue, trimmed: sentences[i]!.text, profile, sentence: sentences[i] }, sentences[i]!.sentenceId, sentences[i]!.start);
    for (let i = 0; i < sentences.length; i++) {
      const s = sentences[i]!, ctx = { text: s.text, value: assertedValue, trimmed: s.text, profile, sentence: s };
      for (const id of C.policy.schedules.blockerPhaseSentenceMain) pushFor(id, ctx, s.sentenceId, s.start);
      if (hasAnchor && i !== firstAnchor) for (const id of C.policy.schedules.blockerPhaseStructuralState) pushFor(id, ctx, s.sentenceId, s.start);
      for (const cl of s.clauses) for (const id of C.policy.schedules.blockerPhaseCandidateClause) pushFor(id, { text: cl.text, value: assertedValue, trimmed: cl.text, profile, sentence: s, clause: cl }, cl.clauseId, cl.start);
    }
    return raw;
  }
  function formattingHitsOnly(text: string, assertedValue: string | undefined, trimmed: string, b: StepBudget = localB()): B1BlockerHit[] {
    b = localB(b);
    const raw: B1BlockerHit[] = [];
    for (const id of C.policy.schedules.blockerPhaseFormatting) {
      const entry = C.getEntry(id)!, r = evalSiteEntry(entry, { text, value: assertedValue, trimmed, profile: 'assertion' }, b);
      if (r.hit) raw.push({ code: r.code || entry.blockerSpec!.code, clauseId: r.clauseId || 's0c0', offset: Math.max(0, r.offset !== undefined ? r.offset : 0) });
    }
    return raw;
  }
  return {
    collectB1Blockers, collectStructuralOnly, formattingHitsOnly, runBlockerSiteBuiltin, evalSiteEntry,
    b1HasUnsupportedToken, sentenceHasB1UnsupportedContent, clauseHasB1HanThirdPartySubject, clauseHasB1VendorOrigin,
    hasB1NegationCue, hasB1HistoryCue, hasB1QuestionCue, hasB1ConditionalCue, hasB1ModalCue,
    sentenceHasB1PassiveByAttribution, sentenceHasB1ThirdPartyPossessive, sentenceHasB1PrepositionalAttribution,
    sentenceHasB1SchemaHeadReference, sentenceHasB1ReportVerb, sentenceHasB1PerceptionCue, b1SentenceHasFirstPersonMarker,
    collectStructuralBlockerHits, textHasB1ExternalSourceFrame, collectFormattingBlockerHits,
  };
}
