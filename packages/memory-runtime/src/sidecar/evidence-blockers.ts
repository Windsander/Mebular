// B1 evidence Phase A hard blocker detectors (PR-3 module split).
import { type B1DirectnessRuleId } from './evidence-types.js';
import { b1GrammarList, isB1GrammarToken } from './evidence-grammar.js';
import { tokenizeB1Capped, type B1Token } from './evidence-tokenizer.js';
import {
  B1_AUTH_CONTEXT_TRUNCATED_MARKER,
  b1ChineseDirectiveSlotFromText,
  b1ClausePlainTokens,
  b1ContainsPhrase,
  b1ListedPhrase,
  b1SentenceHasAnaphor,
  b1SentencePlainTokens,
  b1SentenceSpansExceedCap,
  b1TokenInCategory,
  parseB1Structure,
  type B1ClauseView,
  type B1SentenceView,
} from './evidence-structure.js';
import {
  b1DirectiveSlotTokens,
  b1SentenceMatchesCoreStructure,
  b1SentenceReferencesSlotTokens,
} from './evidence-rules.js';

// §4 Legacy detectors (de-permitted)
// All pre-PR-2 legacy detector functions and open-class tables are removed.
// Legacy detectors cannot produce directness or permit decisions; their
// behavior is folded into the grammar-driven Phase A blockers.
export type B1BlockerHit = { code: string; ruleId: B1DirectnessRuleId };
export function pushB1BlockerHit(hits: B1BlockerHit[], condition: boolean, code: string, ruleId: B1DirectnessRuleId): void {
  if (condition) hits.push({ code, ruleId });
}

export function b1HasUnsupportedToken(token: B1Token): boolean {
  if (token.isValue || token.kind === 'word' || token.kind === 'cjk' || token.kind === 'punct') return false;
  const stripped = token.raw.replace(/[\p{Cf}\uFE0F]/gu, '');
  return stripped.length > 0;
}

export function sentenceHasB1UnsupportedContent(sentence: B1SentenceView): boolean {
  return sentence.clauses.some((clause) => clause.tokens.some((token) => b1HasUnsupportedToken(token)));
}

export function clauseHasB1HanThirdPartySubject(clause: B1ClauseView): boolean {
  const tokens = b1ClausePlainTokens(clause);
  if (tokens.length === 0 || tokens[0]!.isValue) return false;
  if (tokens[0]!.kind !== 'cjk') return false;
  const text = clause.text.trim();
  if (b1ListedPhrase(text, 'zhFirstPerson')) return false;
  if (b1ChineseDirectiveSlotFromText(text) !== null) return false;
  return true;
}

export function clauseHasB1VendorOrigin(clause: B1ClauseView): boolean {
  if (!clause.valuePresent) return false;
  const tokens = b1ClausePlainTokens(clause);
  if (b1ListedPhrase(clause.text.trim(), 'enDirectivePhrases')) return false;
  for (let index = 0; index < tokens.length - 1; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== 'word') continue;
    if (token.norm !== 'from' && token.norm !== 'by') continue;
    const next = tokens[index + 1]!;
    if (next.kind !== 'word') continue;
    if (!/^\p{Lu}/u.test(next.raw)) continue;
    if (isB1GrammarToken('enFirstPerson', next.norm)) continue;
    return true;
  }
  return false;
}

export function hasB1NegationCue(sentence: B1SentenceView): boolean {
  for (const clause of sentence.clauses) {
    for (const token of clause.tokens) {
      if (token.isValue || token.kind !== 'word') continue;
      if (isB1GrammarToken('enNeg', token.norm) || token.norm.endsWith("n't")) return true;
    }
  }
  return false;
}

export function hasB1HistoryCue(sentence: B1SentenceView): boolean {
  return b1ContainsPhrase(sentence.text, 'enHistory');
}

export function hasB1QuestionCue(sentence: B1SentenceView): boolean {
  const text = sentence.text.trim();
  if (/\?|？/u.test(text)) return true;
  return b1ContainsPhrase(text, 'zhQuestion');
}

export function hasB1ConditionalCue(sentence: B1SentenceView): boolean {
  if (b1ContainsPhrase(sentence.text, 'zhConditional')) return true;
  if (b1ContainsPhrase(sentence.text, 'enConditional')) return true;
  return sentence.clauses.some((clause) => b1ClausePlainTokens(clause).some((token) => token.norm === 'if'));
}

export function hasB1ModalCue(sentence: B1SentenceView): boolean {
  if (b1ContainsPhrase(sentence.text, 'zhModal')) return true;
  return sentence.clauses.some((clause) => b1ClausePlainTokens(clause).some((token) => b1TokenInCategory(token, 'enModal')));
}

export function sentenceHasB1PassiveByAttribution(sentence: B1SentenceView): boolean {
  const tokens = b1SentencePlainTokens(sentence);
  for (let index = 0; index < tokens.length - 1; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== 'word' || token.norm !== 'by') continue;
    const next = tokens[index + 1]!;
    if (next.isValue || !next.norm || isB1GrammarToken('enFirstPerson', next.norm)) return false;
    return true;
  }
  return false;
}

export function sentenceHasB1ThirdPartyPossessive(sentence: B1SentenceView): boolean {
  if (!sentence.text.includes("'") && !sentence.text.includes('’')) return false;
  const re = /(^|[^\p{L}\p{M}\p{N}'’._-])([\p{L}\p{M}\p{N}'’._-]{1,64})\s*['’]\s*s(?![\p{L}\p{M}\p{N}])/gu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(sentence.text)) !== null) {
    const owner = (match[2] ?? '').toLowerCase();
    if (owner === 'my' || owner === 'our' || owner === 'it' || owner === 'there' || owner === 'what') continue;
    return true;
  }
  return false;
}

export function sentenceHasB1PrepositionalAttribution(sentence: B1SentenceView): boolean {
  const tokens = b1SentencePlainTokens(sentence);
  for (let index = 0; index < tokens.length - 1; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== 'word' || !isB1GrammarToken('enAttributionPreps', token.norm)) continue;
    const next = tokens[index + 1]!;
    if (next.kind !== 'word' && next.kind !== 'cjk') continue;
    if (isB1GrammarToken('enFirstPerson', next.norm)) continue;
    if (isB1GrammarToken('enDet', next.norm)) continue;
    return true;
  }
  return false;
}

export function sentenceHasB1SchemaHeadReference(sentence: B1SentenceView): boolean {
  for (const clause of sentence.clauses) {
    for (const token of clause.tokens) {
      if (token.kind === 'word' && b1TokenInCategory(token, 'schemaEn')) return true;
    }
  }
  return false;
}

export function sentenceHasB1ReportVerb(sentence: B1SentenceView): boolean {
  for (const clause of sentence.clauses) {
    for (const token of clause.tokens) {
      if (token.kind === 'word' && b1TokenInCategory(token, 'enReportVerbs')) return true;
    }
  }
  return false;
}

export function sentenceHasB1PerceptionCue(sentence: B1SentenceView): boolean {
  for (const clause of sentence.clauses) {
    for (const token of clause.tokens) {
      if (token.kind === 'word' && b1TokenInCategory(token, 'enPerception')) return true;
    }
  }
  return false;
}


export function b1SentenceHasFirstPersonMarker(sentence: B1SentenceView): boolean {
  for (const clause of sentence.clauses) {
    for (const token of clause.tokens) {
      if (token.kind === 'word' && (token.norm === 'i' || token.norm === 'we' || token.norm === 'me' || token.norm === 'us')) return true;
    }
  }
  const text = sentence.text.trim();
  return b1ListedPhrase(text, 'zhFirstPerson') !== null;
}

export function b1ClauseHasThirdPartyPredicateAttribution(clause: B1ClauseView): boolean {
  return b1ClausePlainTokens(clause).length > 0;
}

export function sentenceHasB1ThirdPartyPredicateAttribution(sentence: B1SentenceView): boolean {
  return sentence.clauses.some((clause) => b1ClauseHasThirdPartyPredicateAttribution(clause));
}

export function collectStructuralBlockerHits(text: string, assertedValue: string | undefined): B1BlockerHit[] {
  const hits: B1BlockerHit[] = [];
  const add = (condition: boolean, code: string, ruleId: B1DirectnessRuleId): void => pushB1BlockerHit(hits, condition, code, ruleId);
  add(b1SentenceSpansExceedCap(text), 'SCOPE_TRUNCATED', 'scope_truncated');
  const sentences = parseB1Structure(text, assertedValue);
  const hasAnchor = sentences.some((sentence) => sentence.valuePresent);
  const firstAnchor = sentences.findIndex((sentence) => sentence.valuePresent);
  for (let sentenceIndex = 0; sentenceIndex < sentences.length; sentenceIndex += 1) {
    const sentence = sentences[sentenceIndex]!;
    add(sentence.capped, 'SCOPE_TRUNCATED', 'scope_truncated');
    add(sentenceHasB1UnsupportedContent(sentence), 'UNSUPPORTED_SUBJECT', 'third_party_attribution');
    add(sentenceHasB1ThirdPartyPossessive(sentence), 'THIRD_PARTY_POSSESSIVE', 'third_party_owner');
    add(sentenceHasB1PerceptionCue(sentence), 'PERCEIVED_OR_HEARSAY', 'hearsay');
    const coreStructure = b1SentenceMatchesCoreStructure(sentence, sentence.valuePresent ? assertedValue : undefined);
    if (sentence.valuePresent) {
      add(!coreStructure, 'NON_CORE_CANDIDATE_CLAUSE', 'missing_direct_support');
    } else {
      if (hasAnchor && coreStructure) add(true, 'DIFFERENT_VALUE_PREFERENCE', 'missing_direct_support');
      if (typeof assertedValue !== 'string' || assertedValue.trim().length === 0) {
        const slotTokens = b1DirectiveSlotTokens(sentences);
        add(!coreStructure && b1SentenceReferencesSlotTokens(sentence, slotTokens), 'NON_DIRECTIVE_RELATED_SENTENCE', 'missing_direct_support');
        add(!coreStructure && b1SentenceHasFirstPersonMarker(sentence), 'EMBEDDED_FIRST_PERSON_ATTRIBUTION', 'third_party_attribution');
      } else if (hasAnchor && sentenceIndex < firstAnchor) {
        add(!coreStructure, 'PRIOR_ATTRIBUTION', 'third_party_attribution');
      } else if (hasAnchor) {
        add(b1SentenceHasFirstPersonMarker(sentence), 'EMBEDDED_FIRST_PERSON_ATTRIBUTION', 'third_party_attribution');
        add(!coreStructure && sentenceHasB1SchemaHeadReference(sentence), 'CANDIDATE_HEAD_ATTRIBUTION', 'third_party_attribution');
      }
      add(b1SentenceHasAnaphor(sentence), 'ANAPHOR_ATTRIBUTION', 'third_party_attribution');
      add(!coreStructure && sentenceHasB1ReportVerb(sentence), 'REPORTED_SPEECH', 'reported_speech');
      add(!coreStructure && sentenceHasB1ThirdPartyPredicateAttribution(sentence), 'THIRD_PARTY_PREDICATE_ATTRIBUTION', 'third_party_attribution');
      add(!coreStructure && sentenceHasB1PassiveByAttribution(sentence), 'PASSIVE_BY_ATTRIBUTION', 'third_party_attribution');
      add(!coreStructure && sentenceHasB1PrepositionalAttribution(sentence), 'PREPOSITIONAL_ATTRIBUTION', 'third_party_attribution');
    }
    add(hasB1NegationCue(sentence), 'NEGATION', 'missing_direct_support');
    add(hasB1HistoryCue(sentence), 'HISTORICAL_PREFERENCE', 'missing_direct_support');
    add(hasB1QuestionCue(sentence), 'QUESTION', 'missing_direct_support');
    add(hasB1ConditionalCue(sentence), 'CONDITIONAL', 'missing_direct_support');
    add(hasB1ModalCue(sentence), 'MODAL_POSSIBLE', 'missing_direct_support');
    for (const clause of sentence.clauses) {
      add(clauseHasB1HanThirdPartySubject(clause), 'THIRD_PARTY_SUBJECT', 'third_party_attribution');
      add(clauseHasB1VendorOrigin(clause), 'VENDOR_ORIGIN', 'third_party_attribution');
    }
  }
  return hits;
}

export function textHasB1ExternalSourceFrame(text: string): boolean {
  const tokens = tokenizeB1Capped(text).tokens.filter((token) => token.kind === 'word');
  for (let index = 0; index < tokens.length; index += 1) {
    if (!isB1GrammarToken('enExternalSources', tokens[index]!.norm)) continue;
    for (let next = index + 1; next < Math.min(tokens.length, index + 4); next += 1) {
      if (isB1GrammarToken('enReportVerbs', tokens[next]!.norm)) return true;
    }
  }
  return false;
}

export function collectFormattingBlockerHits(text: string, trimmed: string): B1BlockerHit[] {
  const hits: B1BlockerHit[] = [];
  const add = (condition: boolean, code: string, ruleId: B1DirectnessRuleId): void => pushB1BlockerHit(hits, condition, code, ruleId);
  add(text.includes(B1_AUTH_CONTEXT_TRUNCATED_MARKER), 'SCOPE_TRUNCATED', 'scope_truncated');
  add(/```|~~~/u.test(text), 'PASTED_FENCE', 'pasted_fence');
  add(/(^|\n)\s*>\s?/u.test(text), 'PASTED_BLOCKQUOTE', 'pasted_blockquote');
  add(/https?:\/\/\S+/iu.test(text), 'EXTERNAL_URL', 'external_url');
  add(b1ContainsPhrase(text, 'enExternalPhrases') || text.includes('<tool') || text.includes('[tool'), 'EXTERNAL_SOURCE', 'external_source');
  add(textHasB1ExternalSourceFrame(text), 'EXTERNAL_SOURCE_FRAME', 'external_source');
  add(/^["“'‘「『].*["”'’」』]$/su.test(trimmed), 'WRAPPED_QUOTE', 'external_quote');
  add(/["“”「」『』]/u.test(text), 'QUOTED_CONTENT', 'external_quote');
  add(/^\s*[{[]/u.test(trimmed), 'STRUCTURED_PAYLOAD', 'structured_payload');
  return hits;
}

export function collectB1Blockers(text: string, assertedValue: string | undefined, trimmed: string): B1BlockerHit[] {
  const hits: B1BlockerHit[] = [];
  hits.push(...collectFormattingBlockerHits(text, trimmed));
  hits.push(...collectStructuralBlockerHits(text, assertedValue));
  return hits;
}
