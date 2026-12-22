// §7 Decision: single orchestration (Phase A -> Phase B), caps and route adapters.
import { normalizeB1 } from './normalization.js';
import { type B1DirectnessClassification, type B1DirectnessRuleId } from './evidence-types.js';
import { normalizeB1PossessiveSpacing } from './evidence-tokenizer.js';
import {
  b1DirectiveBareValueValid,
  b1DirectiveSlotText,
  parseB1Structure,
} from './evidence-structure.js';
import { collectB1Blockers, type B1BlockerHit } from './evidence-blockers.js';
import { matchB1PositiveRules, matchB1S4Directive } from './evidence-rules.js';

export interface B1PositiveMatch { ruleId: string; supports: string; }
export interface B1DirectnessDecision {
  outcome: 'direct' | 'not_direct';
  ruleId: B1DirectnessRuleId;
  blockers: readonly B1BlockerHit[];
  supports: readonly string[];
}

export function decideB1Directness(text: string, assertedValue: string | undefined, options?: { profile?: 'assertion' | 'skill' }): B1DirectnessDecision {
  const safeText = typeof text === 'string' ? text : '';
  const trimmed = safeText.trim();
  const blockers = collectB1Blockers(safeText, assertedValue, trimmed);
  if (blockers.length > 0) {
    return { outcome: 'not_direct', ruleId: blockers[0]!.ruleId, blockers, supports: [] };
  }
  const profile = options?.profile ?? 'assertion';
  const positive = matchB1PositiveRules(safeText, assertedValue, profile);
  if (!positive) {
    return { outcome: 'not_direct', ruleId: trimmed ? 'missing_direct_support' : 'empty', blockers, supports: [] };
  }
  return { outcome: 'direct', ruleId: 'first_person_direct_assertion', blockers, supports: [positive.supports] };
}

// §8 Public adapters. Existing exported signatures/reasons stay compatible;
// every adapter delegates to the single §7 decision entry.
export function classifyB1Directness(
  text: string,
  assertedValue?: string,
  _options?: { requireDirectSupport?: boolean },
): B1DirectnessClassification {
  const safeText = typeof text === 'string' ? text : '';
  const normalized = normalizeB1PossessiveSpacing(safeText);
  const decision = decideB1Directness(normalized, assertedValue, { profile: 'assertion' });
  return { trusted: decision.outcome === 'direct', ruleId: decision.ruleId };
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
  return decideB1Directness(normalized, slot, { profile: 'skill' }).outcome === 'direct';
}
