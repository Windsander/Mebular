import { HARD_LIMITS } from './hard-limits.js';
import { createStepBudget, currentStepBudget, BudgetExceededError } from './step-budget.js';
import type { StepBudget } from './step-budget.js';
import type { LexiconView } from './lexicon-view.js';
import type { TokenizerCore } from './tokenizer-core.js';
import type { SentenceView, StructureCore } from './structure-core.js';
import type { BlockerCore } from './blockers-core.js';
import type { RulesCore } from './rules-core.js';

export type Stage2Output = 'observation_only' | 'reject' | 'abstain';
export type Stage2Route = 'none' | 'stage2_eligible';
export const STAGE2_OUTPUTS: readonly Stage2Output[] = Object.freeze(['observation_only', 'reject', 'abstain'] as const);
export const STAGE2_ELIGIBLE_REASONS: readonly string[] = Object.freeze(['NO_POSITIVE_SUPPORT', 'UNRECOGNIZED_STRUCTURE', 'MODIFIER_UNRESOLVED', 'AMBIGUOUS_ANCHOR']);

export interface DecisionBlocker {
  readonly code: string;
  readonly clauseId: string;
  readonly offset: number;
}
export interface DecisionSupport {
  readonly code: string;
  readonly clauseId: string;
}
export interface DecisionScope {
  readonly start: number;
  readonly end: number;
  readonly truncated: boolean;
  readonly capped: boolean;
  readonly windowCodeUnits: number;
  readonly tokenCount: number;
  readonly clauseCount: number;
  readonly sentenceCount: number;
  readonly maxNesting: number;
  readonly blockerCount: number;
}
export interface Decision {
  readonly outcome: 'direct' | 'not_direct' | 'undecided';
  readonly ruleId: string;
  readonly reason: string;
  readonly blockers: readonly DecisionBlocker[];
  readonly supports: readonly DecisionSupport[];
  readonly scope: DecisionScope;
  readonly grammarVersion: string;
  readonly grammarHash: string;
}
export interface SoftBuiltinArg {
  readonly op: string;
  readonly id: string;
}
interface ContextInput {
  readonly profile?: string;
  readonly chunk?: { readonly text?: string };
  readonly quoteKind?: string;
  readonly meta?: { readonly spanStart?: number; readonly spanEnd?: number };
}
interface DecisionOptions {
  readonly profile?: string;
}
export interface DecisionDeps {
  readonly normalizeB1: (text: string) => string;
  readonly summaryQuoteKind?: string;
  readonly skillProfile?: string;
  readonly assertionProfile?: string;
  readonly onBudgetCreated?: (b: StepBudget) => void;
}
export interface DecisionCore {
  classifyEvidence(text: unknown, assertedValue?: unknown, optionsOrContext?: unknown, maybeOptions?: unknown, b?: StepBudget): Decision;
  classifyEvidenceDirectness(text: unknown, assertedValue?: unknown, _options?: unknown, b?: StepBudget): { trusted: boolean; ruleId: string };
  hasPastedExternalContent(text: unknown, assertedValue?: unknown, options?: unknown, b?: StepBudget): boolean;
  isDirectUserStatementContext(context: unknown, assertedValue?: unknown, options?: unknown, b?: StepBudget): boolean;
  evidenceDirectiveSlotMatchesSkillCandidate(slot: string, candidateName: string | undefined, b?: StepBudget): boolean;
  isDirectSkillEvidenceContext(context: string, candidateName?: string, b?: StepBudget): boolean;
  routeUndecided(decision: Decision): Stage2Route;
  parseEvidenceStage2Output(raw: unknown): Stage2Output;
  stage2OutputCanGrantExplicit(_output?: unknown): false;
  isEvidenceStage2Output(value: unknown): value is Stage2Output;
  detectB1SoftReason(text: string, assertedValue: string | undefined, b?: StepBudget): string;
  runSoftBuiltin(builtinId: string, a: readonly SoftBuiltinArg[], ints: readonly number[], sentence: SentenceView, b?: StepBudget): boolean;
}

export function createDecisionCore(C: LexiconView, tok: TokenizerCore, st: StructureCore, blockers: BlockerCore, rules: RulesCore, deps: DecisionDeps): DecisionCore {
  const normalizeB1 = deps.normalizeB1;
  const localB = (b?: StepBudget): StepBudget => b || (currentStepBudget() || createStepBudget(HARD_LIMITS.maxDecisionSharedSteps));
  const summaryKind = deps.summaryQuoteKind || 'summary';
  const skillProfile = deps.skillProfile || 'skill';
  const assertionProfile = deps.assertionProfile || 'assertion';
  const rulePrefix = C.compatibility.rulePrefix || 'evidence-auth-v1:';
  const priorityList = C.policy.blockerPriority;
  const legacyMap = C.policy.legacyRuleByBlocker;

  function selectPrimaryBlocker(list: readonly DecisionBlocker[], b: StepBudget): DecisionBlocker | null {
    if (list.length === 0) return null;
    for (const code of priorityList) {
      b.tick();
      const found = list.find((bl) => bl.code === code);
      if (found) return found;
    }
    return list[0]!;
  }

  function computeB1Scope(text: string, value: string | undefined, list: readonly DecisionBlocker[], collectionCapped: boolean, b: StepBudget): DecisionScope {
    const scan = tok.scanEvidenceDelimiters(text, b);
    const sentences = st.parseEvidenceStructure(text, value, b);
    let tokenCount = 0, clauseCount = 0;
    for (const s of sentences) {
      b.tick();
      clauseCount += s.clauses.length;
      for (const cl of s.clauses) { b.tick(); tokenCount += cl.tokens.length; }
    }
    const capped = collectionCapped || st.evidenceSentenceSpansExceedCap(text, b) || scan.overflow
      || tokenCount > HARD_LIMITS.maxTokens || clauseCount > HARD_LIMITS.maxClauses || sentences.some((s) => s.capped);
    const truncated = capped || scan.unclosed || text.includes(st.EVIDENCE_AUTH_CONTEXT_TRUNCATED_MARKER);
    return Object.freeze({
      start: 0, end: text.length, truncated, capped, windowCodeUnits: HARD_LIMITS.windowCodeUnits,
      tokenCount, clauseCount, sentenceCount: sentences.length, maxNesting: scan.maxNesting, blockerCount: list.length,
    });
  }

  function governanceDecision(outcome: Decision['outcome'], ruleCode: string, reason: string, list: readonly DecisionBlocker[], supports: readonly DecisionSupport[], scope: DecisionScope): Decision {
    return Object.freeze({
      outcome,
      ruleId: `${rulePrefix}${ruleCode}`,
      reason,
      blockers: Object.freeze(list.map((blocker) => (Object.isFrozen(blocker) ? blocker : Object.freeze({ ...blocker })))),
      supports: Object.freeze(supports.map((support) => (Object.isFrozen(support) ? support : Object.freeze({ ...support })))),
      scope,
      grammarVersion: C.decisionGrammarVersion,
      grammarHash: C.decisionGrammarHash,
    });
  }

  function cappedDecision(end: number): Decision {
    const scope = Object.freeze({
      start: 0, end, truncated: true, capped: true, windowCodeUnits: HARD_LIMITS.windowCodeUnits,
      tokenCount: 0, clauseCount: 0, sentenceCount: 0, maxNesting: 0, blockerCount: 0,
    });
    return governanceDecision('undecided', 'SCOPE_OR_TOKEN_CAP', 'SCOPE_OR_TOKEN_CAP', [], [], scope);
  }

  function addSummaryOnlyBlocker(list: readonly DecisionBlocker[], collectionCapped: boolean, _b: StepBudget): { blockers: DecisionBlocker[]; capped: boolean } {
    const max = HARD_LIMITS.maxBlockers;
    const summary = Object.freeze({ code: 'SUMMARY_ONLY', clauseId: 's0c0', offset: 0 });
    if (list.length < max) return { blockers: [summary, ...list], capped: collectionCapped };
    const last = list[max - 1];
    if (last?.code === 'BLOCKER_CAP') return { blockers: [summary, ...list.slice(0, max - 2), last], capped: true };
    const cap = Object.freeze({ code: 'BLOCKER_CAP', clauseId: 's0c0', offset: 0 });
    return { blockers: [summary, ...list.slice(0, max - 2), cap], capped: true };
  }

  function isEvidenceContextInput(v: unknown): v is ContextInput {
    return v !== null && v !== undefined && typeof v === 'object' && ('chunk' in v || 'quoteKind' in v || 'meta' in v);
  }

  function runSoftBuiltin(builtinId: string, a: readonly SoftBuiltinArg[], ints: readonly number[], sentence: SentenceView, b: StepBudget = localB()): boolean {
    b = localB(b);
    b.tick();
    switch (builtinId) {
      case 'evidence.soft.ambiguous-coord': {
        if (!sentence.valuePresent) return false;
        const tokens = st.evidenceSentencePlainTokens(sentence, b);
        if (tokens.length < ints[0]!) return false;
        const first = tokens[0]!, second = tokens[1]!;
        if (!(first.kind === 'word' && C.setForArg(a[0]!.id).has(first.norm))) return false;
        if (!(second.kind === 'word' && C.setForArg(a[1]!.id).has(second.norm))) return false;
        const vi = tokens.findIndex((t) => t.isValue);
        if (vi < 0) return false;
        return tokens.slice(2, vi).some((t) => { b.tick(); return t.kind === 'word' && !t.isValue; });
      }
      case 'evidence.soft.loose-possessive': {
        if (!sentence.valuePresent) return false;
        const tokens = st.evidenceSentencePlainTokens(sentence, b);
        if (tokens.length === 0) return false;
        const first = tokens[0]!;
        if (first.kind === 'word' && C.setForArg(a[0]!.id).has(first.norm)) {
          const vi = tokens.findIndex((t) => t.isValue);
          let si = -1, ci = -1;
          for (let i = 1; i < tokens.length; i++) {
            b.tick();
            if (si < 0 && tokens[i]!.kind === 'word' && st.evidenceTokenInCategory(tokens[i]!, a[1]!.id, b)) si = i;
            if (ci < 0 && tokens[i]!.kind === 'word' && st.evidenceTokenInCategory(tokens[i]!, a[2]!.id, b)) ci = i;
          }
          if (si > 1 && ci > si && vi > ci) return true;
        }
        const text = sentence.text.trim();
        const woDeStr = C.setEntryFirst(a[3]!.id);
        const shiWeiSet = C.setForArg(a[4]!.id);
        let hasShiOrWei = false;
        for (const ch of text) { b.tick(); if (shiWeiSet.has(ch)) { hasShiOrWei = true; break; } }
        if (text.startsWith(woDeStr) && hasShiOrWei) {
          // Touch arg6 whitespace cc budget once for budget accounting; slice offset = woDe UTF-16 code-unit length
          C.ccHas(a[6]!.id, woDeStr[0], b);
          for (const schema of C.listCat(a[5]!.id)) {
            b.tick();
            if (text.slice(woDeStr.length).includes(schema)) return true;
          }
        }
        return false;
      }
      case 'evidence.soft.bare-evaluation': {
        if (!sentence.valuePresent) return false;
        const tokens = st.evidenceSentencePlainTokens(sentence, b);
        if (tokens.length === 0 || !tokens[0]!.isValue) return false;
        return tokens.some((t) => { b.tick(); return t.kind === 'word' && st.evidenceTokenInCategory(t, a[0]!.id, b); });
      }
      default:
        throw new Error(`UNKNOWN_SOFT_BUILTIN:${builtinId}`);
    }
  }

  function detectB1SoftReason(text: string, value: string | undefined, b: StepBudget = localB()): string {
    b = localB(b);
    const sentences = st.parseEvidenceStructure(text, value, b);
    const specs = C.policy.softReasonSpecs || [];
    for (const spec of specs) {
      b.tick();
      if (spec.stepKind === 'no-value-anchor') {
        if (!sentences.some((s) => { b.tick(); return s.valuePresent; })) return spec.reasonCode;
      } else {
        const a = (spec.args || []).map((n) => ({ op: n.op, id: n.ref! }));
        const ints = Array.isArray(spec.ints) ? spec.ints : [];
        if (sentences.some((s) => { b.tick(); return runSoftBuiltin(spec.builtinId!, a, ints, s, b); })) return spec.reasonCode;
      }
    }
    return 'UNRECOGNIZED_STRUCTURE';
  }

  function classifyB1EvidenceImpl(text: unknown, assertedValue: unknown, optionsOrContext: unknown, maybeOptions: unknown, b: StepBudget): Decision {
    const context = isEvidenceContextInput(optionsOrContext) ? optionsOrContext : null;
    const options = (maybeOptions ?? (context ? { profile: context.profile } : optionsOrContext)) as DecisionOptions | undefined;
    const inputText = typeof text === 'string' ? text : '';
    const value = typeof assertedValue === 'string' ? assertedValue : undefined;
    if (inputText.length > HARD_LIMITS.maxInputCodeUnits) return cappedDecision(inputText.length);
    const contextChunkLength = context?.chunk && typeof context.chunk.text === 'string' ? context.chunk.text.length : null;
    if (contextChunkLength !== null && contextChunkLength > HARD_LIMITS.maxInputCodeUnits) return cappedDecision(contextChunkLength);
    const safeText = context
      ? st.resolveQuoteContext({ quote: inputText, quoteKind: context.quoteKind, chunk: context.chunk, meta: context.meta }, b)
      : inputText;
    const summaryOnly = context?.quoteKind === summaryKind;
    const profile: 'assertion' | 'skill' = options?.profile === skillProfile ? skillProfile as 'skill' : assertionProfile as 'assertion';
    if (safeText.length > HARD_LIMITS.maxInputCodeUnits) return cappedDecision(safeText.length);
    const trimmed = safeText.trim();
    if (!trimmed && !summaryOnly) {
      const scope = computeB1Scope(safeText, value, [], false, b);
      return governanceDecision('undecided', 'EMPTY', 'EMPTY', [], [], scope);
    }
    const collected = blockers.collectEvidenceBlockers(safeText, value, trimmed, profile, b);
    let blockersList = collected.hits.map((hit) => { b.tick(); return Object.freeze({ code: hit.code, clauseId: hit.clauseId, offset: hit.offset }); });
    let collectionCapped = collected.capped;
    if (summaryOnly) {
      const injected = addSummaryOnlyBlocker(blockersList, collectionCapped, b);
      blockersList = injected.blockers;
      collectionCapped = injected.capped;
    }
    const scope = computeB1Scope(safeText, value, blockersList, collectionCapped, b);
    if (blockersList.length > 0) {
      const primary = selectPrimaryBlocker(blockersList, b);
      return governanceDecision('not_direct', primary!.code, primary!.code, blockersList, [], scope);
    }
    if (scope.capped || scope.truncated) return governanceDecision('undecided', 'SCOPE_OR_TOKEN_CAP', 'SCOPE_OR_TOKEN_CAP', [], [], scope);
    const positive = rules.matchEvidencePositiveRules(safeText, value, profile, b);
    if (positive) return governanceDecision('direct', positive.ruleId, 'DIRECT', [], [Object.freeze({ code: positive.supports, clauseId: positive.clauseId })], scope);
    const reason = detectB1SoftReason(safeText, value, b);
    return governanceDecision('undecided', reason, reason, [], [], scope);
  }

  function classifyEvidence(text: unknown, assertedValue?: unknown, optionsOrContext?: unknown, maybeOptions?: unknown, b?: StepBudget): Decision {
    b = b || (currentStepBudget() || createStepBudget(C.maxDecisionSharedSteps || HARD_LIMITS.maxDecisionSharedSteps));
    if (deps.onBudgetCreated) deps.onBudgetCreated(b);
    try {
      return classifyB1EvidenceImpl(text, assertedValue, optionsOrContext, maybeOptions, b);
    } catch (err) {
      if (err instanceof BudgetExceededError || (err as { code?: string } | null)?.code === 'SCOPE_OR_TOKEN_CAP') {
        return cappedDecision(typeof text === 'string' ? text.length : 0);
      }
      throw err;
    }
  }

  function directnessRuleIdFor(decision: Decision, b: StepBudget): string {
    if (decision.outcome === 'direct') return 'first_person_direct_assertion';
    if (decision.reason === 'EMPTY') return 'empty';
    if (decision.scope.capped || decision.scope.truncated) return 'scope_truncated';
    if (decision.blockers.length > 0) {
      const primary = selectPrimaryBlocker(decision.blockers, b);
      if (primary) return legacyMap[primary.code]!;
    }
    return 'missing_direct_support';
  }

  function classifyEvidenceDirectness(text: unknown, assertedValue?: unknown, _options?: unknown, b?: StepBudget): { trusted: boolean; ruleId: string } {
    b = localB(b);
    const safeText = typeof text === 'string' ? text : '';
    const decision = safeText.length > HARD_LIMITS.maxInputCodeUnits
      ? classifyEvidence(safeText, assertedValue, { profile: assertionProfile }, undefined, b)
      : classifyEvidence(tok.normalizeEvidencePossessiveSpacing(safeText, b), assertedValue, { profile: assertionProfile }, undefined, b);
    return { trusted: decision.outcome === 'direct', ruleId: directnessRuleIdFor(decision, b) };
  }

  function hasPastedExternalContent(text: unknown, assertedValue?: unknown, options?: unknown, b?: StepBudget): boolean {
    return !classifyEvidenceDirectness(text, assertedValue, options, b).trusted;
  }
  function isDirectUserStatementContext(context: unknown, assertedValue?: unknown, options?: unknown, b?: StepBudget): boolean {
    return !hasPastedExternalContent(context, assertedValue, options, b);
  }

  function evidenceDirectiveSlotMatchesSkillCandidate(slot: string, candidateName: string | undefined, b?: StepBudget): boolean {
    b = localB(b);
    if (!st.evidenceDirectiveBareValueValid(slot, b)) return false;
    if (candidateName === undefined) return true;
    if (typeof candidateName !== 'string') return false;
    const nc = normalizeB1(candidateName).toLowerCase();
    return nc.length > 0 && normalizeB1(slot).toLowerCase() === nc;
  }

  function isDirectSkillEvidenceContext(context: string, candidateName?: string, b?: StepBudget): boolean {
    b = localB(b);
    const trimmed = context.trim();
    if (!trimmed) return false;
    const normalized = tok.normalizeEvidencePossessiveSpacing(trimmed, b);
    let slot = null;
    for (const sentence of st.parseEvidenceStructure(normalized, undefined, b)) {
      b.tick();
      if (!rules.matchEvidenceS4Directive(sentence, undefined, b)) continue;
      slot = st.evidenceDirectiveSlotText(sentence, b);
      if (slot) break;
    }
    if (!slot || !evidenceDirectiveSlotMatchesSkillCandidate(slot, candidateName, b)) return false;
    return classifyEvidence(normalized, slot, { profile: skillProfile }, undefined, b).outcome === 'direct';
  }

  function routeUndecided(decision: Decision): Stage2Route {
    if (decision.outcome !== 'undecided' || decision.blockers.length > 0) return 'none';
    if (!STAGE2_ELIGIBLE_REASONS.includes(decision.reason)) return 'none';
    return 'stage2_eligible';
  }
  function parseEvidenceStage2Output(raw: unknown): Stage2Output {
    if (typeof raw === 'string') return (STAGE2_OUTPUTS as readonly string[]).includes(raw) ? raw as Stage2Output : 'abstain';
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'abstain';
    const keys = Reflect.ownKeys(raw);
    if (keys.length !== 1 || keys[0] !== 'output') return 'abstain';
    const value = (raw as { output?: unknown }).output;
    return typeof value === 'string' && (STAGE2_OUTPUTS as readonly string[]).includes(value) ? value as Stage2Output : 'abstain';
  }
  function stage2OutputCanGrantExplicit(): false { return false; }
  function isEvidenceStage2Output(value: unknown): value is Stage2Output { return typeof value === 'string' && (STAGE2_OUTPUTS as readonly string[]).includes(value); }

  return {
    classifyEvidence, classifyEvidenceDirectness, hasPastedExternalContent, isDirectUserStatementContext,
    evidenceDirectiveSlotMatchesSkillCandidate, isDirectSkillEvidenceContext, routeUndecided, parseEvidenceStage2Output,
    stage2OutputCanGrantExplicit, isEvidenceStage2Output,
    detectB1SoftReason, runSoftBuiltin,
  };
}
