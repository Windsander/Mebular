// §7 Decision: single orchestration (Phase A -> Phase B), caps and route adapters.
import { normalizeB1 } from '../normalization.js';
import {
  B1_EVIDENCE_RULE_PREFIX,
  B1_STAGE2_ELIGIBLE_REASONS,
  B1_STAGE2_OUTPUTS,
  B1_DIRECTNESS_LIMITS,
  type B1ClassifyEvidenceOptions,
  type B1EvidenceContextInput,
  type B1DirectnessClassification,
  type B1DirectnessRuleId,
  type B1EvidenceBlocker,
  type B1EvidenceBlockerCode,
  type B1EvidenceDecision,
  type B1EvidenceProfile,
  type B1EvidenceReason,
  type B1EvidenceScope,
  type B1EvidenceSupport,
  type B1Stage2Output,
  type B1Stage2Route,
} from './types.js';
import { runInSharedStepBudget, BudgetExceededError } from './lexicon/step-budget.js';
import { E as LEXICON_ENGINE } from './lexicon/engine-singleton.js';
import {
  normalizeB1PossessiveSpacing,
  scanB1Delimiters,
} from './tokenizer.js';
import {
  B1_AUTH_CONTEXT_TRUNCATED_MARKER,
  b1DirectiveBareValueValid,
  b1DirectiveSlotText,
  b1SentencePlainTokens,
  b1SentenceSpansExceedCap,
  b1TokenInCategory,
  resolveQuoteContext,
  parseB1Structure,
  type B1SentenceView,
} from './structure.js';
import { collectB1Blockers } from './blockers.js';
import { matchB1PositiveRules, matchB1S4Directive } from './rules.js';

const B1_BLOCKER_PRIORITY: readonly B1EvidenceBlockerCode[] = Object.freeze([...LEXICON_ENGINE.view.policy.blockerPriority] as B1EvidenceBlockerCode[]);

const B1_LEGACY_RULE_BY_BLOCKER = Object.freeze({ ...LEXICON_ENGINE.view.policy.legacyRuleByBlocker }) as Readonly<Record<B1EvidenceBlockerCode, B1DirectnessRuleId>>;

function selectPrimaryBlocker(blockers: readonly B1EvidenceBlocker[]): B1EvidenceBlocker | null {
  if (blockers.length === 0) return null;
  for (const code of B1_BLOCKER_PRIORITY) {
    const found = blockers.find((blocker) => blocker.code === code);
    if (found) return found;
  }
  return blockers[0]!;
}

function computeB1Scope(
  text: string,
  assertedValue: string | undefined,
  blockers: readonly B1EvidenceBlocker[],
  collectionCapped: boolean,
): B1EvidenceScope {
  const scan = scanB1Delimiters(text);
  const sentences = parseB1Structure(text, assertedValue);
  let tokenCount = 0;
  let clauseCount = 0;
  for (const sentence of sentences) {
    clauseCount += sentence.clauses.length;
    for (const clause of sentence.clauses) tokenCount += clause.tokens.length;
  }
  const capped = collectionCapped
    || b1SentenceSpansExceedCap(text)
    || scan.overflow
    || tokenCount > B1_DIRECTNESS_LIMITS.maxTokens
    || clauseCount > B1_DIRECTNESS_LIMITS.maxClauses
    || sentences.some((sentence) => sentence.capped);
  const truncated = capped || scan.unclosed || text.includes(B1_AUTH_CONTEXT_TRUNCATED_MARKER);
  return Object.freeze({
    start: 0,
    end: text.length,
    truncated,
    capped,
    windowCodeUnits: B1_DIRECTNESS_LIMITS.windowCodeUnits,
    tokenCount,
    clauseCount,
    sentenceCount: sentences.length,
    maxNesting: scan.maxNesting,
    blockerCount: blockers.length,
  });
}

function detectB1SoftReason(text: string, assertedValue: string | undefined): B1EvidenceReason {
  return LEXICON_ENGINE.decision.detectB1SoftReason(text, assertedValue) as B1EvidenceReason;
}

function governanceDecision(
  outcome: 'direct' | 'not_direct' | 'undecided',
  ruleCode: string,
  reason: B1EvidenceReason,
  blockers: readonly B1EvidenceBlocker[],
  supports: readonly B1EvidenceSupport[],
  scope: B1EvidenceScope,
): B1EvidenceDecision {
  return Object.freeze({
    outcome,
    ruleId: `${LEXICON_ENGINE.view.compatibility.rulePrefix}${ruleCode}`,
    reason,
    blockers: Object.freeze(blockers.map((blocker) => (Object.isFrozen(blocker) ? blocker : Object.freeze({ ...blocker })))),
    supports: Object.freeze(supports.map((support) => (Object.isFrozen(support) ? support : Object.freeze({ ...support })))),
    scope,
    grammarVersion: LEXICON_ENGINE.view.decisionGrammarVersion,
    grammarHash: LEXICON_ENGINE.view.decisionGrammarHash,
  });
}

function isEvidenceContextInput(value: unknown): value is B1EvidenceContextInput {
  return value !== null && value !== undefined && typeof value === 'object'
    && ('chunk' in value || 'quoteKind' in value || 'meta' in value);
}

function cappedDecision(end: number): B1EvidenceDecision {
  const cappedScope = Object.freeze({
    start: 0,
    end,
    truncated: true,
    capped: true,
    windowCodeUnits: B1_DIRECTNESS_LIMITS.windowCodeUnits,
    tokenCount: 0,
    clauseCount: 0,
    sentenceCount: 0,
    maxNesting: 0,
    blockerCount: 0,
  });
  return governanceDecision('undecided', 'SCOPE_OR_TOKEN_CAP', 'SCOPE_OR_TOKEN_CAP', [], [], cappedScope);
}

function addSummaryOnlyBlocker(
  blockers: B1EvidenceBlocker[],
  collectionCapped: boolean,
): { blockers: B1EvidenceBlocker[]; capped: boolean } {
  const max = B1_DIRECTNESS_LIMITS.maxBlockers;
  const summary = Object.freeze({ code: 'SUMMARY_ONLY' as const, clauseId: 's0c0', offset: 0 });
  if (blockers.length < max) return { blockers: [summary, ...blockers], capped: collectionCapped };
  const last = blockers[max - 1];
  if (last?.code === 'BLOCKER_CAP') {
    return { blockers: [summary, ...blockers.slice(0, max - 2), last], capped: true };
  }
  const cap = Object.freeze({ code: 'BLOCKER_CAP' as const, clauseId: 's0c0', offset: 0 });
  return { blockers: [summary, ...blockers.slice(0, max - 2), cap], capped: true };
}

export function classifyB1Evidence(
  text: string,
  assertedValue?: string,
  optionsOrContext?: B1ClassifyEvidenceOptions | B1EvidenceContextInput,
  maybeOptions?: B1ClassifyEvidenceOptions,
): B1EvidenceDecision {
  try {
    return runInSharedStepBudget(LEXICON_ENGINE.view.maxDecisionSharedSteps, () => {
  const context = isEvidenceContextInput(optionsOrContext) ? optionsOrContext : null;
  const options = maybeOptions ?? (context
    ? { profile: context.profile }
    : optionsOrContext as B1ClassifyEvidenceOptions | undefined);
  const inputText = typeof text === 'string' ? text : '';
  const value = typeof assertedValue === 'string' ? assertedValue : undefined;
  if (inputText.length > B1_DIRECTNESS_LIMITS.maxInputCodeUnits) return cappedDecision(inputText.length);
  const contextChunkLength = context?.chunk && typeof context.chunk.text === 'string'
    ? context.chunk.text.length : null;
  if (contextChunkLength !== null && contextChunkLength > B1_DIRECTNESS_LIMITS.maxInputCodeUnits) {
    return cappedDecision(contextChunkLength);
  }
  const safeText = context
    ? resolveQuoteContext({
      quote: inputText,
      quoteKind: context.quoteKind,
      chunk: context.chunk,
      meta: context.meta,
    })
    : inputText;
  const summaryOnly = context?.quoteKind === 'summary';
  const profile: B1EvidenceProfile = options?.profile === 'skill' ? 'skill' : 'assertion';
  if (safeText.length > B1_DIRECTNESS_LIMITS.maxInputCodeUnits) return cappedDecision(safeText.length);
  const trimmed = safeText.trim();
  if (!trimmed && !summaryOnly) {
    const scope = computeB1Scope(safeText, value, [], false);
    return governanceDecision('undecided', 'EMPTY', 'EMPTY', [], [], scope);
  }
  const collected = collectB1Blockers(safeText, value, trimmed, profile);
  let blockers: B1EvidenceBlocker[] = collected.hits.map((hit) => Object.freeze({
    code: hit.code,
    clauseId: hit.clauseId,
    offset: hit.offset,
  }));
  let collectionCapped = collected.capped;
  if (summaryOnly) {
    const injected = addSummaryOnlyBlocker(blockers, collectionCapped);
    blockers = injected.blockers;
    collectionCapped = injected.capped;
  }
  const scope = computeB1Scope(safeText, value, blockers, collectionCapped);
  if (blockers.length > 0) {
    const primary = selectPrimaryBlocker(blockers)!;
    return governanceDecision('not_direct', primary.code, primary.code, blockers, [], scope);
  }
  if (scope.capped || scope.truncated) {
    return governanceDecision('undecided', 'SCOPE_OR_TOKEN_CAP', 'SCOPE_OR_TOKEN_CAP', [], [], scope);
  }
  const positive = matchB1PositiveRules(safeText, value, profile);
  if (positive) {
    const supports: B1EvidenceSupport[] = [Object.freeze({ code: positive.supports, clauseId: positive.clauseId })];
    return governanceDecision('direct', positive.ruleId, 'DIRECT', [], supports, scope);
  }
  const reason = detectB1SoftReason(safeText, value);
  return governanceDecision('undecided', reason, reason, [], [], scope);
    });
  } catch (error) {
    if (error instanceof BudgetExceededError || (error as { code?: string } | null)?.code === 'SCOPE_OR_TOKEN_CAP') {
      return cappedDecision(typeof text === 'string' ? text.length : 0);
    }
    throw error;
  }
}

function directnessRuleIdFor(decision: B1EvidenceDecision): B1DirectnessRuleId {
  if (decision.outcome === 'direct') return 'first_person_direct_assertion';
  if (decision.reason === 'EMPTY') return 'empty';
  if (decision.scope.capped || decision.scope.truncated) return 'scope_truncated';
  if (decision.blockers.length > 0) {
    const primary = selectPrimaryBlocker(decision.blockers);
    if (primary) return B1_LEGACY_RULE_BY_BLOCKER[primary.code];
  }
  return 'missing_direct_support';
}

// §8 Public adapters. Existing exported signatures/reasons stay compatible;
// every adapter delegates to the single classifyB1Evidence decision entry.
export function classifyB1Directness(
  text: string,
  assertedValue?: string,
  _options?: { requireDirectSupport?: boolean },
): B1DirectnessClassification {
  const safeText = typeof text === 'string' ? text : '';
  const decision = safeText.length > B1_DIRECTNESS_LIMITS.maxInputCodeUnits
    ? classifyB1Evidence(safeText, assertedValue, { profile: 'assertion' })
    : classifyB1Evidence(normalizeB1PossessiveSpacing(safeText), assertedValue, { profile: 'assertion' });
  return { trusted: decision.outcome === 'direct', ruleId: directnessRuleIdFor(decision) };
}

/** True for pasted/quoted/third-party/tool/webpage text that is not the user's own direct statement. */
export function hasPastedExternalContent(
  text: string,
  assertedValue?: string,
  options?: { requireDirectSupport?: boolean },
): boolean {
  return !classifyB1Directness(text, assertedValue, options).trusted;
}

/** Direct user statement/preference check: reject pasted/quoted/third-party contexts. */
export function isDirectUserStatementContext(
  context: string,
  assertedValue?: string,
  options?: { requireDirectSupport?: boolean },
): boolean {
  return !hasPastedExternalContent(context, assertedValue, options);
}

export function b1DirectiveSlotMatchesSkillCandidate(slot: string, candidateName: string | undefined): boolean {
  if (!b1DirectiveBareValueValid(slot)) return false;
  if (candidateName === undefined) return true;
  if (typeof candidateName !== 'string') return false;
  const normalizedCandidate = normalizeB1(candidateName).toLowerCase();
  return normalizedCandidate.length > 0 && normalizeB1(slot).toLowerCase() === normalizedCandidate;
}

export function isB1DirectSkillContext(context: string, candidateName: string | undefined = undefined): boolean {
  const trimmed = context.trim();
  if (!trimmed) return false;
  const normalized = normalizeB1PossessiveSpacing(trimmed);
  let slot: string | null = null;
  for (const sentence of parseB1Structure(normalized, undefined)) {
    if (!matchB1S4Directive(sentence, undefined)) continue;
    slot = b1DirectiveSlotText(sentence);
    if (slot) break;
  }
  if (!slot || !b1DirectiveSlotMatchesSkillCandidate(slot, candidateName)) return false;
  return classifyB1Evidence(normalized, slot, { profile: 'skill' }).outcome === 'direct';
}

// Future gray-zone pure guard: only undecided/no-blocker allowed reasons may route.
export function routeUndecided(decision: B1EvidenceDecision): B1Stage2Route {
  if (decision.outcome !== 'undecided' || decision.blockers.length > 0) return 'none';
  if (!(B1_STAGE2_ELIGIBLE_REASONS as readonly string[]).includes(decision.reason)) return 'none';
  return 'stage2_eligible';
}

export function parseB1Stage2Output(raw: unknown): B1Stage2Output {
  if (typeof raw === 'string') {
    return (B1_STAGE2_OUTPUTS as readonly string[]).includes(raw) ? raw as B1Stage2Output : 'abstain';
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'abstain';
  const keys = Reflect.ownKeys(raw);
  if (keys.length !== 1 || keys[0] !== 'output') return 'abstain';
  const value = (raw as { output?: unknown }).output;
  return typeof value === 'string' && (B1_STAGE2_OUTPUTS as readonly string[]).includes(value)
    ? value as B1Stage2Output
    : 'abstain';
}

export function stage2OutputCanGrantExplicit(_output: unknown): false {
  return false;
}

export function isB1Stage2Output(value: unknown): value is B1Stage2Output {
  return typeof value === 'string' && (B1_STAGE2_OUTPUTS as readonly string[]).includes(value);
}
