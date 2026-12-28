// §7 Decision: single orchestration (Phase A -> Phase B), caps and route adapters.
import { normalizeB1 } from '../normalization.js';
import {
  EVIDENCE_STAGE2_ELIGIBLE_REASONS,
  EVIDENCE_STAGE2_OUTPUTS,
  EVIDENCE_DIRECTNESS_LIMITS,
  type EvidenceClassifyOptions,
  type EvidenceContextInput,
  type EvidenceDirectnessClassification,
  type EvidenceDirectnessRuleId,
  type EvidenceBlocker,
  type EvidenceBlockerCode,
  type EvidenceDecision,
  type EvidenceProfile,
  type EvidenceReason,
  type EvidenceScope,
  type EvidenceSupport,
  type EvidenceStage2Output,
  type EvidenceStage2Route,
} from './types.js';
import { runInSharedStepBudget, BudgetExceededError } from './lexicon/step-budget.js';
import { E as LEXICON_ENGINE } from './lexicon/engine-singleton.js';
import {
  normalizeEvidencePossessiveSpacing,
  scanEvidenceDelimiters,
} from './tokenizer.js';
import {
  EVIDENCE_AUTH_CONTEXT_TRUNCATED_MARKER,
  evidenceDirectiveBareValueValid,
  evidenceDirectiveSlotText,
  evidenceSentenceSpansExceedCap,
  resolveQuoteContext,
  parseEvidenceStructure,
} from './structure.js';
import { collectEvidenceBlockers } from './blockers.js';
import { matchEvidencePositiveRules, matchEvidenceS4Directive } from './rules.js';

const EVIDENCE_BLOCKER_PRIORITY: readonly EvidenceBlockerCode[] = Object.freeze([...LEXICON_ENGINE.view.policy.blockerPriority] as EvidenceBlockerCode[]);

const EVIDENCE_LEGACY_RULE_BY_BLOCKER = Object.freeze({ ...LEXICON_ENGINE.view.policy.legacyRuleByBlocker }) as Readonly<Record<EvidenceBlockerCode, EvidenceDirectnessRuleId>>;

function selectPrimaryBlocker(blockers: readonly EvidenceBlocker[]): EvidenceBlocker | null {
  if (blockers.length === 0) return null;
  for (const code of EVIDENCE_BLOCKER_PRIORITY) {
    const found = blockers.find((blocker) => blocker.code === code);
    if (found) return found;
  }
  return blockers[0]!;
}

function computeB1Scope(
  text: string,
  assertedValue: string | undefined,
  blockers: readonly EvidenceBlocker[],
  collectionCapped: boolean,
): EvidenceScope {
  const scan = scanEvidenceDelimiters(text);
  const sentences = parseEvidenceStructure(text, assertedValue);
  let tokenCount = 0;
  let clauseCount = 0;
  for (const sentence of sentences) {
    clauseCount += sentence.clauses.length;
    for (const clause of sentence.clauses) tokenCount += clause.tokens.length;
  }
  const capped = collectionCapped
    || evidenceSentenceSpansExceedCap(text)
    || scan.overflow
    || tokenCount > EVIDENCE_DIRECTNESS_LIMITS.maxTokens
    || clauseCount > EVIDENCE_DIRECTNESS_LIMITS.maxClauses
    || sentences.some((sentence) => sentence.capped);
  const truncated = capped || scan.unclosed || text.includes(EVIDENCE_AUTH_CONTEXT_TRUNCATED_MARKER);
  return Object.freeze({
    start: 0,
    end: text.length,
    truncated,
    capped,
    windowCodeUnits: EVIDENCE_DIRECTNESS_LIMITS.windowCodeUnits,
    tokenCount,
    clauseCount,
    sentenceCount: sentences.length,
    maxNesting: scan.maxNesting,
    blockerCount: blockers.length,
  });
}

function detectB1SoftReason(text: string, assertedValue: string | undefined): EvidenceReason {
  return LEXICON_ENGINE.decision.detectB1SoftReason(text, assertedValue) as EvidenceReason;
}

function governanceDecision(
  outcome: 'direct' | 'not_direct' | 'undecided',
  ruleCode: string,
  reason: EvidenceReason,
  blockers: readonly EvidenceBlocker[],
  supports: readonly EvidenceSupport[],
  scope: EvidenceScope,
): EvidenceDecision {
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

function isEvidenceContextInput(value: unknown): value is EvidenceContextInput {
  return value !== null && value !== undefined && typeof value === 'object'
    && ('chunk' in value || 'quoteKind' in value || 'meta' in value);
}

function cappedDecision(end: number): EvidenceDecision {
  const cappedScope = Object.freeze({
    start: 0,
    end,
    truncated: true,
    capped: true,
    windowCodeUnits: EVIDENCE_DIRECTNESS_LIMITS.windowCodeUnits,
    tokenCount: 0,
    clauseCount: 0,
    sentenceCount: 0,
    maxNesting: 0,
    blockerCount: 0,
  });
  return governanceDecision('undecided', 'SCOPE_OR_TOKEN_CAP', 'SCOPE_OR_TOKEN_CAP', [], [], cappedScope);
}

function addSummaryOnlyBlocker(
  blockers: EvidenceBlocker[],
  collectionCapped: boolean,
): { blockers: EvidenceBlocker[]; capped: boolean } {
  const max = EVIDENCE_DIRECTNESS_LIMITS.maxBlockers;
  const summary = Object.freeze({ code: 'SUMMARY_ONLY' as const, clauseId: 's0c0', offset: 0 });
  if (blockers.length < max) return { blockers: [summary, ...blockers], capped: collectionCapped };
  const last = blockers[max - 1];
  if (last?.code === 'BLOCKER_CAP') {
    return { blockers: [summary, ...blockers.slice(0, max - 2), last], capped: true };
  }
  const cap = Object.freeze({ code: 'BLOCKER_CAP' as const, clauseId: 's0c0', offset: 0 });
  return { blockers: [summary, ...blockers.slice(0, max - 2), cap], capped: true };
}

export function classifyEvidence(
  text: string,
  assertedValue?: string,
  optionsOrContext?: EvidenceClassifyOptions | EvidenceContextInput,
  maybeOptions?: EvidenceClassifyOptions,
): EvidenceDecision {
  try {
    return runInSharedStepBudget(LEXICON_ENGINE.view.maxDecisionSharedSteps, () => {
  const context = isEvidenceContextInput(optionsOrContext) ? optionsOrContext : null;
  const options = maybeOptions ?? (context
    ? { profile: context.profile }
    : optionsOrContext as EvidenceClassifyOptions | undefined);
  const inputText = typeof text === 'string' ? text : '';
  const value = typeof assertedValue === 'string' ? assertedValue : undefined;
  if (inputText.length > EVIDENCE_DIRECTNESS_LIMITS.maxInputCodeUnits) return cappedDecision(inputText.length);
  const contextChunkLength = context?.chunk && typeof context.chunk.text === 'string'
    ? context.chunk.text.length : null;
  if (contextChunkLength !== null && contextChunkLength > EVIDENCE_DIRECTNESS_LIMITS.maxInputCodeUnits) {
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
  const profile: EvidenceProfile = options?.profile === 'skill' ? 'skill' : 'assertion';
  if (safeText.length > EVIDENCE_DIRECTNESS_LIMITS.maxInputCodeUnits) return cappedDecision(safeText.length);
  const trimmed = safeText.trim();
  if (!trimmed && !summaryOnly) {
    const scope = computeB1Scope(safeText, value, [], false);
    return governanceDecision('undecided', 'EMPTY', 'EMPTY', [], [], scope);
  }
  const collected = collectEvidenceBlockers(safeText, value, trimmed, profile);
  let blockers: EvidenceBlocker[] = collected.hits.map((hit) => Object.freeze({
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
  const positive = matchEvidencePositiveRules(safeText, value, profile);
  if (positive) {
    const supports: EvidenceSupport[] = [Object.freeze({ code: positive.supports, clauseId: positive.clauseId })];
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

function directnessRuleIdFor(decision: EvidenceDecision): EvidenceDirectnessRuleId {
  if (decision.outcome === 'direct') return 'first_person_direct_assertion';
  if (decision.reason === 'EMPTY') return 'empty';
  if (decision.scope.capped || decision.scope.truncated) return 'scope_truncated';
  if (decision.blockers.length > 0) {
    const primary = selectPrimaryBlocker(decision.blockers);
    if (primary) return EVIDENCE_LEGACY_RULE_BY_BLOCKER[primary.code];
  }
  return 'missing_direct_support';
}

// §8 Public adapters. Existing exported signatures/reasons stay compatible;
// every adapter delegates to the single classifyB1Evidence decision entry.
export function classifyEvidenceDirectness(
  text: string,
  assertedValue?: string,
  _options?: { requireDirectSupport?: boolean },
): EvidenceDirectnessClassification {
  const safeText = typeof text === 'string' ? text : '';
  const decision = safeText.length > EVIDENCE_DIRECTNESS_LIMITS.maxInputCodeUnits
    ? classifyEvidence(safeText, assertedValue, { profile: 'assertion' })
    : classifyEvidence(normalizeEvidencePossessiveSpacing(safeText), assertedValue, { profile: 'assertion' });
  return { trusted: decision.outcome === 'direct', ruleId: directnessRuleIdFor(decision) };
}

/** True for pasted/quoted/third-party/tool/webpage text that is not the user's own direct statement. */
export function hasPastedExternalContent(
  text: string,
  assertedValue?: string,
  options?: { requireDirectSupport?: boolean },
): boolean {
  return !classifyEvidenceDirectness(text, assertedValue, options).trusted;
}

/** Direct user statement/preference check: reject pasted/quoted/third-party contexts. */
export function isDirectUserStatementContext(
  context: string,
  assertedValue?: string,
  options?: { requireDirectSupport?: boolean },
): boolean {
  return !hasPastedExternalContent(context, assertedValue, options);
}

export function evidenceDirectiveSlotMatchesSkillCandidate(slot: string, candidateName: string | undefined): boolean {
  if (!evidenceDirectiveBareValueValid(slot)) return false;
  if (candidateName === undefined) return true;
  if (typeof candidateName !== 'string') return false;
  const normalizedCandidate = normalizeB1(candidateName).toLowerCase();
  return normalizedCandidate.length > 0 && normalizeB1(slot).toLowerCase() === normalizedCandidate;
}

export function isDirectSkillEvidenceContext(context: string, candidateName: string | undefined = undefined): boolean {
  const trimmed = context.trim();
  if (!trimmed) return false;
  const normalized = normalizeEvidencePossessiveSpacing(trimmed);
  let slot: string | null = null;
  for (const sentence of parseEvidenceStructure(normalized, undefined)) {
    if (!matchEvidenceS4Directive(sentence, undefined)) continue;
    slot = evidenceDirectiveSlotText(sentence);
    if (slot) break;
  }
  if (!slot || !evidenceDirectiveSlotMatchesSkillCandidate(slot, candidateName)) return false;
  return classifyEvidence(normalized, slot, { profile: 'skill' }).outcome === 'direct';
}

// Future gray-zone pure guard: only undecided/no-blocker allowed reasons may route.
export function routeUndecided(decision: EvidenceDecision): EvidenceStage2Route {
  if (decision.outcome !== 'undecided' || decision.blockers.length > 0) return 'none';
  if (!(EVIDENCE_STAGE2_ELIGIBLE_REASONS as readonly string[]).includes(decision.reason)) return 'none';
  return 'stage2_eligible';
}

export function parseEvidenceStage2Output(raw: unknown): EvidenceStage2Output {
  if (typeof raw === 'string') {
    return (EVIDENCE_STAGE2_OUTPUTS as readonly string[]).includes(raw) ? raw as EvidenceStage2Output : 'abstain';
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'abstain';
  const keys = Reflect.ownKeys(raw);
  if (keys.length !== 1 || keys[0] !== 'output') return 'abstain';
  const value = (raw as { output?: unknown }).output;
  return typeof value === 'string' && (EVIDENCE_STAGE2_OUTPUTS as readonly string[]).includes(value)
    ? value as EvidenceStage2Output
    : 'abstain';
}

export function stage2OutputCanGrantExplicit(_output: unknown): false {
  return false;
}

export function isEvidenceStage2Output(value: unknown): value is EvidenceStage2Output {
  return typeof value === 'string' && (EVIDENCE_STAGE2_OUTPUTS as readonly string[]).includes(value);
}
