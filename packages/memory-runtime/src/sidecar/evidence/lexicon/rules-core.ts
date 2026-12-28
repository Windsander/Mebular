import { HARD_LIMITS } from './hard-limits.js';
import { createStepBudget, currentStepBudget } from './step-budget.js';
import type { StepBudget } from './step-budget.js';
import type { LexiconAstNode, LexiconView } from './lexicon-view.js';
import type { LexiconEntry } from './lexicon-view.js';
import type { LexiconToken, TokenizerCore } from './tokenizer-core.js';
import type { ClauseView, SentenceView, StructureCore } from './structure-core.js';

// Pack-driven positive rules (S1/S2/S3/S4/S6 templates from Lexicon; order from policy schedules).

export interface PositiveRuleRefArg {
  readonly op: string;
  readonly id: string;
}
export interface PositiveRuleMatch {
  readonly ruleId: string;
  readonly supports: string;
  readonly clauseId: string;
}
export interface RuleEvalContext {
  readonly sentence?: SentenceView;
  readonly value?: string | undefined;
  readonly text?: string;
  readonly clause?: ClauseView;
  readonly slotText?: string;
  readonly surface?: string;
  readonly token?: LexiconToken;
  readonly profile?: string;
  readonly kind?: string;
}
export interface RulesCore {
  runPositiveBuiltin(builtinId: string, a: readonly PositiveRuleRefArg[], ints: readonly number[], sentence: SentenceView, value: string | undefined, b?: StepBudget): boolean;
  evalTemplateEntry(entry: LexiconEntry | undefined, sentence: SentenceView, value: string | undefined, b?: StepBudget): boolean;
  evalBooleanAst(node: LexiconAstNode, ctx: RuleEvalContext, b: StepBudget): boolean;
  evidenceSentenceMatchesCoreStructure(sentence: SentenceView, value: string | undefined, b?: StepBudget): boolean;
  evidenceSentenceIsDirective(sentence: SentenceView, b?: StepBudget): boolean;
  evidenceDirectiveSlotTokens(sentences: readonly SentenceView[], b?: StepBudget): string[];
  evidenceSentenceReferencesSlotTokens(sentence: SentenceView, slotTokens: readonly string[], b?: StepBudget): boolean;
  matchEvidenceS1EnglishClause(sentence: SentenceView, assertedValue: string | undefined, b?: StepBudget): boolean;
  matchEvidenceS1English(sentence: SentenceView, assertedValue: string | undefined, b?: StepBudget): boolean;
  matchEvidenceS1Chinese(sentence: SentenceView, anchorValue: string | undefined, b?: StepBudget): boolean;
  matchEvidenceS2English(sentence: SentenceView, assertedValue: string | undefined, b?: StepBudget): boolean;
  matchEvidenceS2Chinese(sentence: SentenceView, assertedValue: string | undefined, b?: StepBudget): boolean;
  matchEvidenceS3English(sentence: SentenceView, assertedValue: string | undefined, b?: StepBudget): boolean;
  matchEvidenceS3Chinese(sentence: SentenceView, assertedValue: string | undefined, b?: StepBudget): boolean;
  evidenceTokensAreDirectiveMarkers(tokens: readonly LexiconToken[], b?: StepBudget): boolean;
  matchEvidenceS4English(sentence: SentenceView, assertedValue: string | undefined, b?: StepBudget): boolean;
  matchEvidenceS4Chinese(sentence: SentenceView, assertedValue: string | undefined, b?: StepBudget): boolean;
  matchEvidenceS4Directive(sentence: SentenceView, assertedValue: string | undefined, b?: StepBudget): boolean;
  matchEvidenceS6HedgeEnglish(sentence: SentenceView, assertedValue: string | undefined, b?: StepBudget): boolean;
  matchEvidenceS6HedgeChinese(sentence: SentenceView, assertedValue: string | undefined, b?: StepBudget): boolean;
  evidenceEnglishDirectiveClauseSeparatorsValid(sentence: SentenceView, b?: StepBudget): boolean;
  matchEvidencePositiveRules(text: string, assertedValue: string | undefined, profile: 'assertion' | 'skill', b?: StepBudget): PositiveRuleMatch | null;
  matchPositiveRulesPack(text: string, assertedValue: string | undefined, profile: 'assertion' | 'skill', b?: StepBudget): PositiveRuleMatch | null;
}

export function createRulesCore(C: LexiconView, tok: TokenizerCore, st: StructureCore): RulesCore {
  const localB = (b?: StepBudget): StepBudget => b || (currentStepBudget() || createStepBudget(HARD_LIMITS.maxDecisionSharedSteps));
  const prefixLongestFromList = (text: string, list: readonly string[]): string | null => {
    let best: string | null = null;
    for (const p of list) if (text.startsWith(p) && (!best || p.length > best.length)) best = p;
    return best;
  };

  function runPositiveBuiltin(builtinId: string, a: readonly PositiveRuleRefArg[], ints: readonly number[], sentence: SentenceView, value: string | undefined, b: StepBudget = localB()): boolean {
    b = localB(b);
    b.tick();
    switch (builtinId) {
      case 'evidence.pos.s1-en': {
        if (st.evidenceSentenceHasCategoryCue(sentence, a[4]!.id, b)) return false;
        const text = st.trimEvidenceEdgePunctuation(sentence.text, b);
        if (!text) return false;
        const tokens = st.evidenceSentencePlainTokens(sentence, b);
        if (tokens.length < ints[0]!) return false;
        if (!st.evidenceTokenInCategory(tokens[0]!, a[0]!.id, b)) return false;
        if (!C.setForArg(a[1]!.id).has(tokens[0]!.norm)) return false;
        let vi = 1;
        while (vi < tokens.length && tokens[vi]!.kind === 'word' && st.evidenceTokenInCategory(tokens[vi]!, a[2]!.id, b)) { b.tick(); vi++; }
        if (vi >= tokens.length - 1) return false;
        if (!st.evidenceTokenInCategory(tokens[vi]!, a[3]!.id, b)) return false;
        const verbNorm = tokens[vi]!.norm;
        const verbEnd = sentence.clauses[0]?.tokens.find((t) => t.norm === verbNorm)?.end ?? 0;
        return st.evidenceSlotMatchesValue(sentence.text.slice(verbEnd), value, true, b);
      }
      case 'evidence.pos.s1-zh': {
        let rest = st.trimEvidenceEdgePunctuation(sentence.text, b);
        const subject = st.evidenceListedPhrase(rest, a[0]!.id, b);
        if (!subject) return false;
        rest = rest.slice(subject.length);
        const aux = st.evidenceListedPhrase(rest, a[1]!.id, b);
        if (aux) rest = rest.slice(aux.length);
        let verbs = 0;
        while (verbs < ints[0]!) {
          b.tick();
          const verb = st.evidenceListedPhrase(rest, a[2]!.id, b);
          if (!verb) break;
          rest = rest.slice(verb.length);
          verbs++;
        }
        if (verbs === 0) return false;
        const slot = st.trimEvidenceEdgePunctuation(rest, b);
        if (!slot) return false;
        if (st.evidenceTextHasCategoryToken(slot, a[3]!.id, b)) return false;
        return st.evidenceSlotMatchesValue(slot, value, true, b);
      }
      case 'evidence.pos.s2-en': {
        const tokens = st.evidenceSentencePlainTokens(sentence, b);
        if (tokens.length < ints[0]!) return false;
        if (!C.setForArg(a[0]!.id).has(tokens[0]!.norm)) return false;
        if (!st.evidenceTokenInCategory(tokens[1]!, a[1]!.id, b)) return false;
        if (!st.evidenceTokenInCategory(tokens[2]!, a[2]!.id, b)) return false;
        const copulaEnd = sentence.clauses[0]?.tokens.find((t) => t.norm === tokens[2]!.norm)?.end ?? 0;
        const slot = sentence.text.slice(copulaEnd);
        if (!st.evidenceSlotMatchesValue(slot, value, false, b)) return false;
        const excl = C.setForArg(a[3]!.id);
        if (tokens.slice(3).some((t) => { b.tick(); return excl.has(t.norm); })) return false;
        return true;
      }
      case 'evidence.pos.s2-zh': {
        let rest = st.trimEvidenceEdgePunctuation(sentence.text, b);
        const woDe = prefixLongestFromList(rest, C.listSet(a[0]!.id));
        if (!woDe) return false;
        rest = rest.slice(woDe.length);
        const head = st.evidenceListedPhrase(rest, a[1]!.id, b);
        if (!head) return false;
        rest = rest.slice(head.length).trim();
        const shiList = C.listSet(a[2]!.id), weiList = C.listSet(a[3]!.id);
        const shiM = prefixLongestFromList(rest, shiList);
        if (shiM) rest = rest.slice(shiM.length);
        else {
          const weiM = prefixLongestFromList(rest, weiList);
          if (weiM) rest = rest.slice(weiM.length);
          else return false;
        }
        const slot = st.trimEvidenceEdgePunctuation(rest, b);
        return st.evidenceSlotMatchesValue(slot, value, false, b);
      }
      case 'evidence.pos.s3-en': {
        const tokens = st.evidenceSentencePlainTokens(sentence, b);
        if (tokens.length < ints[0]!) return false;
        if (!C.setForArg(a[0]!.id).has(tokens[0]!.norm)) return false;
        if (!st.evidenceTokenInCategory(tokens[1]!, a[1]!.id, b)) return false;
        if (!C.setForArg(a[2]!.id).has(tokens[2]!.norm)) return false;
        if (!st.evidenceTokenInCategory(tokens[3]!, a[3]!.id, b)) return false;
        if (!st.evidenceTokenInCategory(tokens[4]!, a[4]!.id, b)) return false;
        const clauseTokens = sentence.clauses[0]?.tokens ?? [];
        const copulaEnd = clauseTokens.find((t) => t.norm === tokens[4]!.norm)?.end ?? 0;
        return st.evidenceSlotMatchesValue(sentence.text.slice(copulaEnd), value, false, b);
      }
      case 'evidence.pos.s3-zh': {
        const text = st.trimEvidenceEdgePunctuation(sentence.text, b);
        const shiStr = C.setEntryFirst(a[0]!.id), weiStr = C.setEntryFirst(a[1]!.id);
        const cut = text.indexOf(shiStr);
        if (cut < ints[0]!) return false;
        const valuePart = text.slice(0, cut).trim();
        let after = text.slice(cut + shiStr.length).trim();
        if (after.startsWith(weiStr)) after = after.slice(weiStr.length).trim();
        let suffix = '';
        for (const cand of C.listSet(a[2]!.id)) { b.tick(); if (after === cand) suffix = cand; }
        if (!suffix) return false;
        const valueSlot = st.trimEvidenceEdgePunctuation(valuePart, b);
        if (!valueSlot) return false;
        if (typeof value === 'string' && value.trim().length > 0) {
          if (tok.evidenceValueTextHasBlockedStructure(value, b) || tok.evidenceValueTextHasBlockedStructure(valueSlot, b)) return false;
          return st.compactEvidenceNormalized(valueSlot, b) === st.compactEvidenceNormalized(value, b);
        }
        return true;
      }
      case 'evidence.pos.s4-en': {
        if (sentence.clauses.length === 0) return false;
        let useCount = 0, useClause = -1, useLocalIndex = -1;
        for (let ci = 0; ci < sentence.clauses.length; ci++) {
          b.tick();
          const cts = st.evidenceClausePlainTokens(sentence.clauses[ci]!, b);
          for (let ti = 0; ti < cts.length; ti++) {
            b.tick();
            if (cts[ti]!.kind === 'word' && st.evidenceTokenInCategory(cts[ti]!, a[0]!.id, b)) { useCount++; useClause = ci; useLocalIndex = ti; }
          }
        }
        if (useCount !== 1 || useClause !== sentence.clauses.length - 1) return false;
        const lastTokens = st.evidenceClausePlainTokens(sentence.clauses[sentence.clauses.length - 1]!, b);
        if (useLocalIndex < 0 || useLocalIndex >= lastTokens.length - 1) return false;
        const useToken = lastTokens[useLocalIndex]!;
        const slot = st.trimEvidenceEdgePunctuation(sentence.clauses[sentence.clauses.length - 1]!.text.slice(useToken.end), b);
        if (!slot || anyInCc(slot, a[10]!.id, b)) return false;
        if (st.evidenceTextHasCategoryToken(slot, a[3]!.id, b) || st.evidenceTextHasCategoryToken(slot, a[4]!.id, b)) return false;
        if (!st.evidenceSlotMatchesValue(slot, value, false, b)) return false;
        const beforeUse = lastTokens.slice(0, useLocalIndex);
        if (sentence.clauses.length === 1 && useLocalIndex === ints[0]!) {
          if (C.setForArg(a[8]!.id).has(beforeUse[0]?.norm as string) && C.setForArg(a[5]!.id).has(beforeUse[1]?.norm as string)
            && C.setForArg(a[6]!.id).has(beforeUse[2]?.norm as string) && C.setForArg(a[7]!.id).has(beforeUse[3]?.norm as string)) return true;
        }
        if (sentence.clauses.length > 1) {
          if (!s4SeparatorsValid(sentence, a, b)) return false;
          for (let i = 0; i < sentence.clauses.length - 1; i++) {
            b.tick();
            const ct = st.evidenceClausePlainTokens(sentence.clauses[i]!, b);
            if (ct.length === 0 || !tokensAreDirectiveMarkers(ct, a, b)) return false;
          }
        }
        return beforeUse.length === 0 || tokensAreDirectiveMarkers(beforeUse, a, b);
      }
      case 'evidence.pos.s4-zh': {
        if (sentence.clauses.length !== 1) return false;
        const slot = st.evidenceChineseDirectiveSlotText(sentence, b);
        if (!slot) return false;
        return st.evidenceSlotMatchesValue(slot, value, false, b);
      }
      case 'evidence.pos.s4-combined': {
        const enOk = evalTemplateEntry(C.getEntry(a[0]!.id), sentence, value, b);
        const zhOk = enOk ? true : evalTemplateEntry(C.getEntry(a[1]!.id), sentence, value, b);
        if (!enOk && !zhOk) return false;
        const slot = st.evidenceDirectiveSlotText(sentence, b);
        if (!slot || !st.evidenceDirectiveBareValueValid(slot, b) || tok.evidenceValueTextHasBlockedStructure(slot, b)) return false;
        return true;
      }
      case 'evidence.pos.s6-en': {
        const tokens = st.evidenceSentencePlainTokens(sentence, b);
        if (tokens.length < ints[0]!) return false;
        if (!C.setForArg(a[0]!.id).has(tokens[0]!.norm) || !C.setForArg(a[1]!.id).has(tokens[1]!.norm)) return false;
        if (C.setForArg(a[2]!.id).has(tokens[2]!.norm)) {
          if (tokens.length < ints[0]!) return false;
          if (!st.evidenceTokenInCategory(tokens[3]!, a[3]!.id, b)) return false;
          if (st.evidenceSentenceHasCategoryCue(sentence, a[7]!.id, b)) return false;
          const verbEnd = sentence.clauses[0]?.tokens.find((t) => t.norm === tokens[3]!.norm)?.end ?? 0;
          return st.evidenceSlotMatchesValue(sentence.text.slice(verbEnd), value, true, b);
        }
        const usingStr = C.setEntryFirst(a[4]!.id);
        if (tokens[2]!.norm !== usingStr) return false;
        if (!C.setForArg(a[5]!.id).has(tokens[tokens.length - 2]!.norm) || !C.setForArg(a[6]!.id).has(tokens[tokens.length - 1]!.norm)) return false;
        const usingEnd = sentence.clauses[0]?.tokens.find((t) => t.norm === usingStr)?.end ?? 0;
        const isGoodStr = ' ' + C.setEntryFirst(a[5]!.id) + ' ' + C.setEntryFirst(a[6]!.id);
        const isStart = sentence.text.toLowerCase().lastIndexOf(isGoodStr);
        if (usingEnd <= 0 || isStart <= usingEnd) return false;
        return st.evidenceSlotMatchesValue(sentence.text.slice(usingEnd, isStart), value, true, b);
      }
      case 'evidence.pos.s6-zh': {
        const text = st.trimEvidenceEdgePunctuation(sentence.text, b);
        const hedge = st.evidenceListedPhrase(text, a[0]!.id, b);
        if (!hedge) return false;
        const rest = text.slice(hedge.length).trim();
        if (!rest) return false;
        const restSentence = st.parseEvidenceStructure(rest, value, b)[0];
        if (!restSentence) return false;
        return evalTemplateEntry(C.getEntry(a[1]!.id), restSentence, value, b);
      }
      default:
        throw new Error(`UNKNOWN_POSITIVE_BUILTIN:${builtinId}`);
    }
  }

  function anyInCc(s: string, ccId: string, b: StepBudget): boolean {
    for (let i = 0; i < s.length; i++) { b.tick(); if (C.ccHas(ccId, s[i], b)) return true; }
    return false;
  }

  function tokensAreDirectiveMarkers(tokens: readonly LexiconToken[], a: readonly PositiveRuleRefArg[], b: StepBudget): boolean {
    let index = 0;
    while (index < tokens.length) {
      b.tick();
      const match = tok.evidenceSpanFindClosedCue(tokens, index, tokens.length, a[1]!.id, b);
      if (match && match.startToken === index && match.clean) { index = match.endToken + 1; continue; }
      const token = tokens[index]!;
      if (token.kind !== 'word' || !st.evidenceTokenInCategory(token, a[2]!.id, b)) return false;
      index += 1;
    }
    return true;
  }

  function s4SeparatorsValid(sentence: SentenceView, a: readonly PositiveRuleRefArg[], b: StepBudget): boolean {
    const commaCc = a[11]!.id, wsCc = a[12]!.id;
    for (let i = 0; i < sentence.clauses.length - 1; i++) {
      b.tick();
      const cur = sentence.clauses[i]!, next = sentence.clauses[i + 1]!;
      const sep = sentence.text.slice(cur.end - sentence.start, next.start - sentence.start);
      // ^\s*,\s*$ exact match via char classes:
      let p = 0;
      while (p < sep.length && C.ccHas(wsCc, sep[p], b)) { b.tick(); p++; }
      if (p >= sep.length || !C.ccHas(commaCc, sep[p], b)) return false;
      p++;
      while (p < sep.length && C.ccHas(wsCc, sep[p], b)) { b.tick(); p++; }
      if (p !== sep.length) return false;
    }
    return true;
  }

  function evalTemplateEntry(entry: LexiconEntry | undefined, sentence: SentenceView, value: string | undefined, b: StepBudget = localB()): boolean {
    b = localB(b);
    b.tick();
    if (!entry || entry.kind !== 'template') throw new Error('INVALID_TEMPLATE_ENTRY');
    const pat = entry.template!.pattern;
    if (pat.op === 'builtin-predicate') {
      const a = (pat.args || []).map((n) => ({ op: n.op, id: n.ref! }));
      const ints = Array.isArray(pat.params?.ints) ? pat.params!.ints! : [];
      return Boolean(runPositiveBuiltin(pat.params!.builtinId!, a, ints, sentence, value, b));
    }
    return evalBooleanAst(pat, { sentence, value, text: sentence?.text || '', kind: 'positive' }, b);
  }

  // Generic boolean AST evaluator (also used for blocker AST compositions & tests; no memo, budget ticks every node)
  function evalBooleanAst(node: LexiconAstNode, ctx: RuleEvalContext, b: StepBudget): boolean {
    b.tick();
    switch (node.op) {
      case 'seq': return (node.args || []).every((c) => { b.tick(); return evalBooleanAst(c, ctx, b); });
      case 'alt': return (node.args || []).some((c) => { b.tick(); return evalBooleanAst(c, ctx, b); });
      case 'not': return !evalBooleanAst(node.args![0]!, ctx, b);
      case 'cond-sentence-cue-absent': return !st.evidenceSentenceHasCategoryCue(ctx.sentence!, node.args![0]!.ref!, b);
      case 'cond-text-cue-absent': return !st.evidenceTextHasCategoryToken(ctx.sentence ? ctx.sentence.text : (ctx.text || ''), node.args![0]!.ref!, b);
      case 'cond-clause-value-present': return Boolean(ctx.clause ? ctx.clause.valuePresent : ctx.sentence?.valuePresent);
      case 'cond-sentence-value-present': return Boolean(ctx.sentence?.valuePresent);
      case 'cond-value-blocked': return tok.evidenceValueTextHasBlockedStructure(node.params?.mode === 'value-param' ? ctx.value : ctx.text, b);
      case 'cond-value-not-blocked': return !tok.evidenceValueTextHasBlockedStructure(node.params?.mode === 'value-param' ? ctx.value : ctx.text, b);
      case 'cond-slot-matches-value': return st.evidenceSlotMatchesValue(ctx.slotText || ctx.sentence?.text || '', ctx.value, node.params?.mode === 'allow-schema-suffix', b);
      case 'cond-surface-in-set': return C.hasSet(node.args![0]!.ref!, ctx.surface ?? ctx.token?.norm ?? '', b);
      case 'cond-token-in-category': {
        const idx = node.params?.ints?.[0] ?? 0;
        const toks = ctx.sentence ? st.evidenceSentencePlainTokens(ctx.sentence, b) : (ctx.clause ? st.evidenceClausePlainTokens(ctx.clause, b) : []);
        return idx < toks.length && st.evidenceTokenInCategory(toks[idx]!, node.args![0]!.ref!, b);
      }
      case 'cond-profile-is': return ctx.profile === (node.params?.mode || 'assertion');
      case 'builtin-predicate': {
        const a = (node.args || []).map((n) => ({ op: n.op, id: n.ref! }));
        const ints = node.params?.ints || [];
        return Boolean(runPositiveBuiltin(node.params!.builtinId!, a, ints, ctx.sentence!, ctx.value, b));
      }
      default:
        throw new Error(`UNSUPPORTED_AST_OP:${node.op}`);
    }
  }

  function matchByTemplateId(tplId: string, sentence: SentenceView, value: string | undefined, b: StepBudget = localB()): boolean {
    b = localB(b);
    return evalTemplateEntry(C.getEntry(tplId), sentence, value, b);
  }

  const T = {
    s1en: 'tpl.s1.first-person.en', s1zh: 'tpl.s1.first-person.zh',
    s2en: 'tpl.s2.self-possessive.en', s2zh: 'tpl.s2.self-possessive.zh',
    s3en: 'tpl.s3.value-first-relative.en', s3zh: 'tpl.s3.value-first-relative.zh',
    s4en: 'tpl.s4.directive.en', s4zh: 'tpl.s4.directive.zh', s4c: 'tpl.s4.combined',
    s6en: 'tpl.s6.self-hedge.en', s6zh: 'tpl.s6.self-hedge.zh',
  };

  function evidenceSentenceMatchesCoreStructure(sentence: SentenceView, value: string | undefined, b: StepBudget = localB()): boolean {
    b = localB(b);
    return C.policy.schedules.coreStructureTemplateOrder.some((id) => { b.tick(); return matchByTemplateId(id, sentence, value, b); });
  }
  function evidenceSentenceIsDirective(sentence: SentenceView, b: StepBudget = localB()): boolean {
    b = localB(b);
    return matchByTemplateId(T.s4en, sentence, undefined, b) || matchByTemplateId(T.s4zh, sentence, undefined, b);
  }
  function evidenceDirectiveSlotTokens(sentences: readonly SentenceView[], b: StepBudget = localB()): string[] {
    b = localB(b);
    const out: string[] = [];
    for (const s of sentences) {
      b.tick();
      if (!evidenceSentenceIsDirective(s, b)) continue;
      const slot = st.evidenceDirectiveSlotText(s, b);
      if (!slot) continue;
      for (const token of tok.tokenizeEvidenceCapped(slot, b).tokens) {
        b.tick();
        if (token.kind === 'punct' || token.norm.length === 0) continue;
        if (token.kind === 'word' && token.norm.length < 2) continue;
        out.push(token.norm);
      }
    }
    return out;
  }
  function evidenceSentenceReferencesSlotTokens(sentence: SentenceView, slotTokens: readonly string[], b: StepBudget = localB()): boolean {
    b = localB(b);
    if (slotTokens.length === 0) return false;
    const compact = st.compactEvidenceNormalized(sentence.text, b);
    for (const token of slotTokens) { b.tick(); if (compact.includes(st.compactEvidenceNormalized(token, b))) return true; }
    return false;
  }

  function matchEvidencePositiveRules(text: string, assertedValue: string | undefined, profile: 'assertion' | 'skill', b: StepBudget = localB()): PositiveRuleMatch | null {
    b = localB(b);
    const sentences = st.parseEvidenceStructure(text, assertedValue, b);
    const hasDeclaredValue = typeof assertedValue === 'string' && assertedValue.trim().length > 0;
    const hasAnchor = sentences.some((s) => { b.tick(); return s.valuePresent; });
    if (hasDeclaredValue && !hasAnchor) return null;
    const anchorValue = hasDeclaredValue ? assertedValue : undefined;
    const schedule = profile === 'skill' ? C.policy.schedules.positiveSkillTemplateOrder : C.policy.schedules.positiveAssertionTemplateOrder;
    for (const sentence of sentences) {
      b.tick();
      if (sentence.capped) continue;
      const clauseId = sentence.clauses[0]?.clauseId ?? sentence.sentenceId;
      for (const tplId of schedule) {
        b.tick();
        const entry = C.getEntry(tplId);
        if (evalTemplateEntry(entry, sentence, anchorValue, b)) {
          return { ruleId: entry!.template!.ruleCode, supports: entry!.template!.ruleCode, clauseId };
        }
      }
    }
    return null;
  }

  return {
    evidenceSentenceMatchesCoreStructure, evidenceSentenceIsDirective, evidenceDirectiveSlotTokens, evidenceSentenceReferencesSlotTokens,
    matchEvidenceS1EnglishClause: (s: SentenceView, v: string | undefined, b?: StepBudget) => matchByTemplateId(T.s1en, s, v, b), // note clause vs outer reason check handled below
    matchEvidenceS1English: (s: SentenceView, v: string | undefined, b?: StepBudget) => matchByTemplateId(T.s1en, s, v, b),
    matchEvidenceS1Chinese: (s: SentenceView, v: string | undefined, b?: StepBudget) => matchByTemplateId(T.s1zh, s, v, b),
    matchEvidenceS2English: (s: SentenceView, v: string | undefined, b?: StepBudget) => matchByTemplateId(T.s2en, s, v, b),
    matchEvidenceS2Chinese: (s: SentenceView, v: string | undefined, b?: StepBudget) => matchByTemplateId(T.s2zh, s, v, b),
    matchEvidenceS3English: (s: SentenceView, v: string | undefined, b?: StepBudget) => matchByTemplateId(T.s3en, s, v, b),
    matchEvidenceS3Chinese: (s: SentenceView, v: string | undefined, b?: StepBudget) => matchByTemplateId(T.s3zh, s, v, b),
    evidenceTokensAreDirectiveMarkers: (tokens: readonly LexiconToken[], b?: StepBudget) => {
      // uses S4 en template args for marker categories
      const a = C.entriesById.get(T.s4en)!.template!.pattern.args!.map((n) => ({ op: n.op, id: n.ref! }));
      return tokensAreDirectiveMarkers(tokens, a, localB(b));
    },
    matchEvidenceS4English: (s: SentenceView, v: string | undefined, b?: StepBudget) => matchByTemplateId(T.s4en, s, v, b),
    matchEvidenceS4Chinese: (s: SentenceView, v: string | undefined, b?: StepBudget) => matchByTemplateId(T.s4zh, s, v, b),
    matchEvidenceS4Directive: (s: SentenceView, v: string | undefined, b?: StepBudget) => matchByTemplateId(T.s4c, s, v, b),
    matchEvidenceS6HedgeEnglish: (s: SentenceView, v: string | undefined, b?: StepBudget) => matchByTemplateId(T.s6en, s, v, b),
    matchEvidenceS6HedgeChinese: (s: SentenceView, v: string | undefined, b?: StepBudget) => matchByTemplateId(T.s6zh, s, v, b),
    evidenceEnglishDirectiveClauseSeparatorsValid: (sentence: SentenceView, b?: StepBudget) => {
      const a = C.entriesById.get(T.s4en)!.template!.pattern.args!.map((n) => ({ op: n.op, id: n.ref! }));
      return s4SeparatorsValid(sentence, a, localB(b));
    },
    matchEvidencePositiveRules, matchPositiveRulesPack: matchEvidencePositiveRules, evalTemplateEntry, evalBooleanAst, runPositiveBuiltin,
  };
}
