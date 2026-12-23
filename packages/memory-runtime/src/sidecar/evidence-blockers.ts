// §4 Legacy detectors (de-permitted) / §7 Phase A hard blocker collection.
// Legacy detectors cannot produce directness or permit decisions; all
// detectors are pure and structural; blockers accumulate without early return.
import {
  B1_DIRECTNESS_LIMITS,
  type B1EvidenceBlockerCode,
  type B1EvidenceProfile,
} from './evidence-types.js';
import {
  b1GrammarIsClosedWord,
  isB1GrammarToken,
  type B1GrammarCategory,
} from './evidence-grammar.js';
import {
  b1SpanFindClosedCue,
  b1SpanHasLeadingDetArticleGlue,
  b1ValueTextHasBlockedStructure,
  foldB1SurfaceText,
  markB1ValueOverlay,
  tokenHasB1GluedClosedStructure,
  tokenIsGerundClosedVerb,
  tokenIsInflectedClosedVerb,
  tokenMatchesB1GluedCategory,
  tokenizeB1Capped,
  type B1Token,
} from './evidence-tokenizer.js';
import {
  b1ChineseDirectiveSlotFromText,
  b1ClauseHasCategoryCue,
  b1ClausePlainTokens,
  b1ContainsPhrase,
  b1ListedPhrase,
  b1SentenceHasCategoryCue,
  b1TokensHaveAnomalousCue,
  b1SentenceHasAnaphor,
  b1ScanLineFences,
  b1SentencePlainTokens,
  b1TokenInCategory,
  parseB1Structure,
  trimB1EdgePunctuation,
  type B1ClauseView,
  type B1SentenceView,
} from './evidence-structure.js';

export interface B1BlockerHit {
  readonly code: B1EvidenceBlockerCode;
  readonly clauseId: string;
  readonly offset: number;
}
export interface B1BlockerCollection {
  readonly hits: B1BlockerHit[];
  readonly capped: boolean;
  readonly rawCount: number;
}

function pushBlockerHit(
  hits: B1BlockerHit[],
  condition: boolean,
  code: B1EvidenceBlockerCode,
  clauseId: string,
  offset: number,
): void {
  if (condition) hits.push({ code, clauseId, offset: Math.max(0, offset) });
}
function sentenceOffset(sentence: B1SentenceView): number {
  return sentence.start;
}
function clauseOffset(clause: B1ClauseView): number {
  return clause.start;
}
function tokenOffset(clause: B1ClauseView, token: B1Token): number {
  return clause.start + token.start;
}

export function b1HasUnsupportedToken(token: B1Token): boolean {
  if (token.isValue || token.kind === 'word' || token.kind === 'cjk' || token.kind === 'punct') return false;
  const stripped = token.raw.replace(/[\p{Cf}\uFE0F]/gu, '');
  if (token.kind === 'symbol' && stripped.length === 0) {
    return token.raw.replace(/[\uFEFF\u200B\u2060]/gu, '').length > 0;
  }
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
    if (token.isValue || token.kind !== 'word') continue;
    if (token.norm !== 'from' && token.norm !== 'by') continue;
    const next = tokens[index + 1]!;
    if (next.isValue || next.kind !== 'word') continue;
    if (!/^\p{Lu}/u.test(next.raw)) continue;
    if (isB1GrammarToken('enFirstPerson', next.norm)) continue;
    return true;
  }
  return false;
}

function sentenceClausesHaveTokenCategory(
  sentence: B1SentenceView,
  category: B1GrammarCategory,
  _skipValue = true,
): boolean {
  return sentence.clauses.some((clause) => b1ClauseHasCategoryCue(clause, category));
}
function sentenceHasClosedPhraseCue(sentence: B1SentenceView, category: B1GrammarCategory): boolean {
  return b1SentenceHasCategoryCue(sentence, category);
}
function clauseHasAnomalousCategoryCue(
  clause: B1ClauseView,
  category: B1GrammarCategory,
  cue?: string,
): boolean {
  let cursor = 0;
  while (cursor < clause.tokens.length) {
    const match = b1SpanFindClosedCue(clause.tokens, cursor, clause.tokens.length, category);
    if (!match) return false;
    if (match.anomalous && (!cue || match.cue === cue)) {
      let hasNonValue = false;
      for (let index = match.startToken; index <= match.endToken; index += 1) {
        if (!clause.tokens[index]!.isValue) hasNonValue = true;
      }
      if (hasNonValue) return true;
    }
    cursor = match.endToken + 1;
  }
  return false;
}
export function hasB1NegationCue(sentence: B1SentenceView): boolean {
  if (sentenceClausesHaveTokenCategory(sentence, 'zhNeg')) return true;
  if (sentenceClausesHaveTokenCategory(sentence, 'enNeg')) return true;
  return sentence.clauses.some((clause) => clause.tokens.some((token) =>
    !token.isValue && token.kind === 'word' && token.norm.endsWith("n't")));
}
export function hasB1HistoryCue(sentence: B1SentenceView): boolean {
  return b1ContainsPhrase(sentence.text, 'enHistory')
    || sentenceHasClosedPhraseCue(sentence, 'zhHistory');
}
export function hasB1QuestionCue(sentence: B1SentenceView): boolean {
  const text = sentence.text.trim();
  if (/\?|？/u.test(text)) return true;
  return b1ContainsPhrase(text, 'zhQuestion');
}
export function hasB1ConditionalCue(sentence: B1SentenceView): boolean {
  if (b1ContainsPhrase(sentence.text, 'zhConditional')) return true;
  if (b1ContainsPhrase(sentence.text, 'enConditional')) return true;
  return sentence.clauses.some((clause) => b1ClausePlainTokens(clause).some((token) =>
    token.norm === 'if' || b1TokenInCategory(token, 'enConditional')));
}
export function hasB1ModalCue(sentence: B1SentenceView): boolean {
  if (b1ContainsPhrase(sentence.text, 'zhModal')) return true;
  return b1ContainsPhrase(sentence.text, 'enModal');
}
function hasB1ReasonCue(sentence: B1SentenceView): boolean {
  if (b1ContainsPhrase(sentence.text, 'zhReason')) return true;
  return sentenceClausesHaveTokenCategory(sentence, 'enReason');
}
function hasB1ZhAttributionPrepositionCue(sentence: B1SentenceView): boolean {
  const prep = sentenceClausesHaveTokenCategory(sentence, 'zhAttributionPreps');
  const perception = sentenceClausesHaveTokenCategory(sentence, 'zhPerception');
  if (!prep && !perception) return false;
  if (perception) return true;
  return sentenceClausesHaveTokenCategory(sentence, 'zhAssertVerbs')
    || b1ContainsPhrase(sentence.text, 'zhHedge');
}
function hasB1GenericYouCue(sentence: B1SentenceView, profile: B1EvidenceProfile): boolean {
  if (profile === 'skill' && sentence.clauses.some((clause) =>
    clause.tokens.some((token) => isB1GrammarToken('enDirectiveFrame', token.norm))
    && clause.tokens.some((token) => isB1GrammarToken('enDirectiveVerb', token.norm)))) return false;
  return sentence.clauses.some((clause) => clause.tokens.some((token) =>
    !token.isValue && token.kind === 'word' && token.norm === 'you'));
}

export function sentenceHasB1PassiveByAttribution(sentence: B1SentenceView): boolean {
  const tokens = b1SentencePlainTokens(sentence).filter((token) => !token.isValue);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== 'word') continue;
    const gluedBy = tokenMatchesB1GluedCategory(token, 'enAttributionPreps')
      && token.norm.startsWith('by');
    if (token.norm !== 'by' && !gluedBy) continue;
    if (gluedBy) return true;
    if (index + 1 >= tokens.length) continue;
    const next = tokens[index + 1]!;
    if (!next.norm || isB1GrammarToken('enFirstPerson', next.norm)) continue;
    if (isB1GrammarToken('enDet', next.norm)) continue;
    return true;
  }
  return sentence.clauses.some((clause) => clauseHasAnomalousCategoryCue(clause, 'enAttributionPreps', 'by'));
}

export function sentenceHasB1ThirdPartyPossessive(sentence: B1SentenceView): boolean {
  const cleaned = foldB1SurfaceText(sentence.text);
  if (!cleaned.includes("'") && !cleaned.includes('’')) return false;
  const re = /(^|[^\p{L}\p{N}'’._-])([\p{L}\p{N}'’._-]{1,64})\s*['’]\s*s(?![\p{L}\p{N}])/gu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(cleaned)) !== null) {
    const owner = (match[2] ?? '').toLowerCase();
    if (owner === 'my' || owner === 'our' || owner === 'it' || owner === 'there' || owner === 'what') continue;
    return true;
  }
  return false;
}

export function sentenceHasB1PrepositionalAttribution(sentence: B1SentenceView): boolean {
  const tokens = b1SentencePlainTokens(sentence).filter((token) => !token.isValue);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== 'word' || !b1TokenInCategory(token, 'enAttributionPreps')) continue;
    if (tokenMatchesB1GluedCategory(token, 'enAttributionPreps')) return true;
    if (index + 1 >= tokens.length) continue;
    const next = tokens[index + 1]!;
    if (token.norm !== 'per' && (isB1GrammarToken('enFirstPerson', next.norm) || isB1GrammarToken('enDet', next.norm))) continue;
    if (token.norm === 'from' && next.norm === 'now' && tokens[index + 2]?.norm === 'on') continue;
    if (token.norm === 'to' && tokens[index - 1]?.norm === 'used') continue;
    if (token.norm === 'to' && (isB1GrammarToken('enDirectiveVerb', next.norm) || isB1GrammarToken('enDirectiveMarkers', next.norm))) continue;
    if (next.kind !== 'word' && next.kind !== 'cjk') continue;
    return true;
  }
  return sentence.clauses.some((clause) => clauseHasAnomalousCategoryCue(clause, 'enAttributionPreps'));
}

export function sentenceHasB1SchemaHeadReference(sentence: B1SentenceView): boolean {
  return sentence.clauses.some((clause) => clause.tokens.some((token) =>
    token.kind === 'word' && !token.isValue && b1TokenInCategory(token, 'schemaEn')));
}
export function sentenceHasB1ReportVerb(sentence: B1SentenceView): boolean {
  return sentence.clauses.some((clause) => b1ClauseHasCategoryCue(clause, 'enReportVerbs')
    || clause.tokens.some((token) =>
      token.kind === 'word' && !token.isValue
      && (b1TokenInCategory(token, 'enReportVerbs') || tokenIsInflectedClosedVerb(token.norm))));
}
export function sentenceHasB1PerceptionCue(sentence: B1SentenceView): boolean {
  return sentence.clauses.some((clause) => b1ClauseHasCategoryCue(clause, 'enPerception')
    || clause.tokens.some((token) =>
      token.kind === 'word' && !token.isValue
      && (b1TokenInCategory(token, 'enPerception') || tokenIsInflectedClosedVerb(token.norm, 'enPerception'))));
}
export function b1SentenceHasFirstPersonMarker(sentence: B1SentenceView): boolean {
  for (const clause of sentence.clauses) {
    for (const token of clause.tokens) {
      if (token.kind === 'word' && (token.norm === 'i' || token.norm === 'we' || token.norm === 'me' || token.norm === 'us')) return true;
    }
  }
  return b1ListedPhrase(sentence.text.trim(), 'zhFirstPerson') !== null;
}

function cloneTokensWithOverlay(text: string, assertedValue: string | undefined): B1Token[] {
  const { tokens } = tokenizeB1Capped(text);
  markB1ValueOverlay(tokens, assertedValue);
  return tokens;
}

function collectColonBlockers(text: string, assertedValue: string | undefined, hits: B1BlockerHit[]): void {
  const tokens = cloneTokensWithOverlay(text, assertedValue);
  for (const token of tokens) {
    if (token.isValue || token.kind !== 'punct') continue;
    if (token.norm === ':' || token.norm === '：' || token.norm === ';' || token.norm === '；') {
      hits.push({ code: 'COLON_ATTRIBUTION', clauseId: 's0c0', offset: token.start });
      return;
    }
  }
}

function collectBracketBlockers(sentence: B1SentenceView, hits: B1BlockerHit[]): void {
  for (const clause of sentence.clauses) {
    const tokens = clause.tokens;
    const stack: Array<{ open: string; index: number }> = [];
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      if (token.kind !== 'punct') continue;
      if (token.norm === '(' || token.norm === '（' || token.norm === '[' || token.norm === '【') {
        stack.push({ open: token.norm, index });
        continue;
      }
      if (token.norm !== ')' && token.norm !== '）' && token.norm !== ']' && token.norm !== '】') continue;
      const open = stack.pop();
      if (!open) continue;
      const inner = tokens.slice(open.index + 1, index);
      if (!inner.some((innerToken) => !innerToken.isValue && innerToken.kind !== 'punct')) continue;
      const isRound = open.open === '(' || open.open === '（';
      hits.push({
        code: isRound ? 'PARENTHETICAL_ATTRIBUTION' : 'BRACKET_ATTRIBUTION',
        clauseId: clause.clauseId,
        offset: tokenOffset(clause, token),
      });
      return;
    }
  }
}

function rawClauseTokens(clause: B1ClauseView): B1Token[] {
  return clause.tokens.filter((token) => token.kind !== 'punct');
}

function clauseHasB1SelfPossessiveModifierShape(clause: B1ClauseView): boolean {
  const tokens = rawClauseTokens(clause);
  if (tokens.length === 0) return false;
  const first = tokens[0]!;
  if (!(first.kind === 'word' && (first.norm === 'my' || first.norm === 'our'))) return false;
  let schemaIndex = -1;
  let valueIndex = -1;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.isValue && valueIndex === -1) valueIndex = index;
    if (schemaIndex === -1 && token.kind === 'word'
      && b1TokenInCategory(token, 'schemaEn')) schemaIndex = index;
  }
  if (schemaIndex < 1 || valueIndex <= schemaIndex) return false;
  for (let index = schemaIndex + 1; index < valueIndex; index += 1) {
    const token = tokens[index]!;
    if (!(token.kind === 'word' && b1TokenInCategory(token, 'enCopula'))) return false;
  }
  return true;
}

function zhTextStartsWithThirdParty(text: string): boolean {
  const trimmed = trimB1EdgePunctuation(text).trim();
  if (!trimmed) return false;
  const hedge = b1ListedPhrase(trimmed, 'zhHedge');
  if (hedge) return zhTextStartsWithThirdParty(trimmed.slice(hedge.length).trim());
  const subject = b1ListedPhrase(trimmed, 'zhFirstPerson');
  if (!subject) {
    const cp = trimmed.codePointAt(0);
    if (cp === undefined) return false;
    const first = String.fromCodePoint(cp);
    if (!/[\p{Script=Han}]/u.test(first)) return false;
    return b1ContainsPhrase(trimmed, 'zhAssertVerbs')
      || b1ContainsPhrase(trimmed, 'zhHedge')
      || b1ContainsPhrase(trimmed, 'zhAttributionMarkers');
  }
  let rest = trimmed.slice(subject.length);
  if (rest.startsWith('的')) {
    rest = rest.slice(1);
    const schema = b1ListedPhrase(rest, 'schemaZh');
    if (schema) {
      const tail = rest.slice(schema.length);
      return b1ContainsPhrase(tail, 'zhAssertVerbs') || b1ContainsPhrase(tail, 'zhHedge') || tail.includes('的');
    }
    if (b1ContainsPhrase(rest, 'zhAssertVerbs') || b1ContainsPhrase(rest, 'zhHedge')) return true;
    return rest.includes('的');
  }
  if (!rest) return false;
  if (b1ListedPhrase(rest, 'zhAssertAux') || b1ListedPhrase(rest, 'zhAssertVerbs')) return false;
  if (b1ListedPhrase(rest, 'zhHedge') || b1ContainsPhrase(rest, 'zhHedge')) return false;
  if (b1ListedPhrase(rest, 'zhNeg')) return false;
  const cp = rest.codePointAt(0);
  if (cp === undefined) return false;
  const nextChar = String.fromCodePoint(cp);
  return /[\p{Script=Han}A-Za-z]/u.test(nextChar);
}
function clauseHasB1ZhFirstPersonThirdParty(clause: B1ClauseView): boolean {
  const plain = b1ClausePlainTokens(clause);
  if (plain.length > 0 && plain[0]!.isValue) return false;
  const text = clause.text.trim();
  if (!b1ListedPhrase(text, 'zhHedge') && !b1ListedPhrase(text, 'zhFirstPerson')) return false;
  return zhTextStartsWithThirdParty(text);
}

function isB1ContentWord(token: B1Token): boolean {
  return token.kind === 'word' && !token.isValue && !b1GrammarIsClosedWord(token.norm)
    && !tokenIsInflectedClosedVerb(token.norm) && !tokenIsGerundClosedVerb(token.norm);
}
function clauseHasB1EmbeddedHedgeThirdParty(tokens: readonly B1Token[], profile: B1EvidenceProfile): boolean {
  const valueIndex = tokens.findIndex((token) => token.isValue);
  const limit = valueIndex < 0 ? tokens.length : valueIndex;
  const directiveFrame = profile === 'skill'
    && tokens.some((token) => token.kind === 'word' && b1TokenInCategory(token, 'enDirectiveFrame'))
    && tokens.some((token) => token.kind === 'word' && b1TokenInCategory(token, 'enDirectiveVerb'));
  for (let index = 0; index < limit; index += 1) {
    const token = tokens[index]!;
    if (token.kind === 'word' && token.norm === 'you') {
      if (directiveFrame) continue;
      return true;
    }
    if (token.kind === 'word' && b1TokenInCategory(token, 'enPronOther')) return true;
    const isHedge = (token.kind === 'word' && b1TokenInCategory(token, 'enHedge'))
      || (token.kind === 'cjk' && b1ContainsPhrase(clauseTokenText(tokens), 'zhHedge'));
    if (!isHedge) continue;
    for (let inner = index + 1; inner < limit; inner += 1) {
      if (isB1ContentWord(tokens[inner]!)) return true;
    }
  }
  return false;
}
function clauseTokenText(tokens: readonly B1Token[]): string {
  return tokens.map((token) => token.raw).join(' ');
}
function clauseHasB1ThirdPartySubjectSignal(clause: B1ClauseView, profile: B1EvidenceProfile): boolean {
  const tokens = rawClauseTokens(clause);
  if (tokens.length === 0 || tokens[0]!.isValue) return false;
  if (clauseHasB1ZhFirstPersonThirdParty(clause)) return true;
  const first = tokens[0]!;
  if (first.kind === 'word' && (first.norm === 'i' || first.norm === 'we')) {
    return clauseHasB1EmbeddedHedgeThirdParty(tokens, profile);
  }
  const modifierShape = clauseHasB1SelfPossessiveModifierShape(clause);
  if (modifierShape) return false;
  for (const token of tokens) {
    if (token.isValue) break;
    if (token.kind === 'word' && token.norm === 'you' && profile !== 'skill') return true;
    if (token.kind === 'word' && b1TokenInCategory(token, 'enPronOther')) return true;
    if (isB1ContentWord(token)) return true;
  }
  return false;
}

function clauseHasB1ThirdPartyContentAfterConjunction(clause: B1ClauseView): boolean {
  const tokens = rawClauseTokens(clause);
  const first = tokens[0];
  if (first?.kind === 'word' && (first.norm === 'i' || first.norm === 'we')
    && tokens[1]?.kind === 'word' && b1TokenInCategory(tokens[1]!, 'enConj')) return false;
  let seenConj = false;
  for (const token of tokens) {
    if (token.isValue || token.kind !== 'word') continue;
    if (b1TokenInCategory(token, 'enConj')) {
      seenConj = true;
      continue;
    }
    if (!seenConj) continue;
    if (b1TokenInCategory(token, 'enPronOther')
      || b1TokenInCategory(token, 'enReportVerbs')
      || b1TokenInCategory(token, 'enAssertVerbs')
      || tokenIsInflectedClosedVerb(token.norm)
      || isB1ContentWord(token)) return true;
  }
  return false;
}

function clauseHasB1ZhThirdPartyAttribution(clause: B1ClauseView): boolean {
  if (!clause.valuePresent) return false;
  const text = clause.text.trim();
  const copula = text.startsWith('是') ? 0 : text.indexOf('是');
  const wei = text.indexOf('为');
  const indices = [copula, wei].filter((index) => index >= 0);
  for (const index of indices) {
    const after = text.slice(index + 1).trim();
    if (!after) continue;
    if (b1ListedPhrase(after, 'zhFirstPerson')) continue;
    if (b1ListedPhrase(after, 'zhHedge')) continue;
    if (b1ContainsPhrase(after, 'zhAssertVerbs')) return true;
    const deIndex = after.indexOf('的');
    if (deIndex >= 0) {
      const tail = after.slice(deIndex + 1);
      if (!b1ListedPhrase(tail, 'schemaZh')) return true;
    }
  }
  return false;
}
function collectSentenceBlockers(
  sentence: B1SentenceView,
  assertedValue: string | undefined,
  profile: B1EvidenceProfile,
  hits: B1BlockerHit[],
): void {
  const offset = sentenceOffset(sentence);
  pushBlockerHit(hits, sentenceHasB1UnsupportedContent(sentence), 'UNSUPPORTED_SYMBOL_OR_SCRIPT', sentence.sentenceId, offset);
  pushBlockerHit(hits, sentenceHasB1ThirdPartyPossessive(sentence), 'THIRD_PARTY_OWNER', sentence.sentenceId, offset);
  pushBlockerHit(hits, sentenceHasB1PerceptionCue(sentence), 'HEARSAY_EVIDENTIAL', sentence.sentenceId, offset);
  pushBlockerHit(hits, sentenceHasB1ReportVerb(sentence), 'REPORTED_SPEECH', sentence.sentenceId, offset);
  pushBlockerHit(hits, hasB1NegationCue(sentence), 'NEGATION', sentence.sentenceId, offset);
  pushBlockerHit(hits, hasB1HistoryCue(sentence), 'HISTORICAL_CURRENT_PREF', sentence.sentenceId, offset);
  pushBlockerHit(hits, hasB1QuestionCue(sentence), 'QUESTION', sentence.sentenceId, offset);
  pushBlockerHit(hits, hasB1ConditionalCue(sentence), 'CONDITIONAL', sentence.sentenceId, offset);
  pushBlockerHit(hits, hasB1ModalCue(sentence), 'MODAL_POSSIBLE', sentence.sentenceId, offset);
  pushBlockerHit(hits, hasB1ReasonCue(sentence), 'REASON_EFFECT', sentence.sentenceId, offset);
  pushBlockerHit(hits, hasB1ZhAttributionPrepositionCue(sentence), 'THIRD_PARTY_SUBJECT', sentence.sentenceId, offset);
  pushBlockerHit(hits, hasB1GenericYouCue(sentence, profile), 'GENERIC_YOU', sentence.sentenceId, offset);
  pushBlockerHit(hits, sentenceHasB1PassiveByAttribution(sentence), 'PASSIVE_NON_USER_AGENT', sentence.sentenceId, offset);
  pushBlockerHit(hits, sentenceHasB1PrepositionalAttribution(sentence), 'PREPOSITIONAL_ATTRIBUTION', sentence.sentenceId, offset);
  pushBlockerHit(hits, b1SentenceHasAnaphor(sentence), 'ANAPHOR_ATTRIBUTION', sentence.sentenceId, offset);
  collectBracketBlockers(sentence, hits);
}

function collectSentenceStructuralState(
  sentence: B1SentenceView,
  assertedValue: string | undefined,
  hasAnchor: boolean,
  isPrimaryAnchor: boolean,
  hits: B1BlockerHit[],
): void {
  if (!hasAnchor && (typeof assertedValue !== 'string' || assertedValue.trim().length === 0)) return;
  if (!hasAnchor) return;
  if (isPrimaryAnchor) return;
  const offset = sentenceOffset(sentence);
  pushBlockerHit(hits, b1SentencePlainTokens(sentence).length > 0 || sentence.valuePresent, 'UNRELATED_SENTENCE', sentence.sentenceId, offset);
  pushBlockerHit(hits, b1SentenceHasFirstPersonMarker(sentence), 'EMBEDDED_FIRST_PERSON_ATTRIBUTION', sentence.sentenceId, offset);
  pushBlockerHit(hits, sentenceHasB1SchemaHeadReference(sentence), 'CANDIDATE_HEAD_ATTRIBUTION', sentence.sentenceId, offset);
}

function clauseHasB1GluedStructure(clause: B1ClauseView): boolean {
  if (b1TokensHaveAnomalousCue(clause.tokens)) return true;
  if (b1SpanHasLeadingDetArticleGlue(clause.tokens, 0, clause.tokens.length)) return true;
  return clause.tokens.some((token) =>
    !token.isValue && token.kind === 'word' && tokenHasB1GluedClosedStructure(token));
}
function clauseHasB1TrailingGerund(clause: B1ClauseView): boolean {
  const tokens = clause.tokens.filter((token) => token.kind !== 'punct');
  const valueIndex = tokens.findIndex((token) => token.isValue);
  if (valueIndex < 0) return false;
  return tokens.some((token, index) =>
    index > valueIndex && !token.isValue && token.kind === 'word' && tokenIsGerundClosedVerb(token.norm));
}
function collectCandidateClauseBlockers(
  clause: B1ClauseView,
  profile: B1EvidenceProfile,
  hits: B1BlockerHit[],
): void {
  pushBlockerHit(hits, clauseHasB1HanThirdPartySubject(clause), 'THIRD_PARTY_SUBJECT', clause.clauseId, clauseOffset(clause));
  pushBlockerHit(hits, clauseHasB1ZhFirstPersonThirdParty(clause), 'THIRD_PARTY_OWNER', clause.clauseId, clauseOffset(clause));
  pushBlockerHit(hits, clauseHasB1VendorOrigin(clause), 'VENDOR_ORIGIN', clause.clauseId, clauseOffset(clause));
  pushBlockerHit(hits, clause.valuePresent && clauseHasB1ThirdPartySubjectSignal(clause, profile), 'THIRD_PARTY_SUBJECT', clause.clauseId, clauseOffset(clause));
  pushBlockerHit(hits, clauseHasB1ZhThirdPartyAttribution(clause), 'THIRD_PARTY_MATRIX_EMBEDDED', clause.clauseId, clauseOffset(clause));
  pushBlockerHit(hits, clauseHasB1ThirdPartyContentAfterConjunction(clause), 'THIRD_PARTY_MATRIX_EMBEDDED', clause.clauseId, clauseOffset(clause));
  pushBlockerHit(hits, clauseHasB1GluedStructure(clause) || clauseHasB1TrailingGerund(clause),
    'VALUE_IN_BLOCKED_CLAUSE', clause.clauseId, clauseOffset(clause));
}

export function collectStructuralBlockerHits(
  text: string,
  assertedValue: string | undefined,
  profile: B1EvidenceProfile,
): B1BlockerHit[] {
  const hits: B1BlockerHit[] = [];
  const sentences = parseB1Structure(text, assertedValue);
  const hasDeclaredValue = typeof assertedValue === 'string' && assertedValue.trim().length > 0;
  const hasAnchor = sentences.some((sentence) => sentence.valuePresent);
  const firstAnchor = sentences.findIndex((sentence) => sentence.valuePresent);
  if (!hasDeclaredValue) {
    for (let index = 1; index < sentences.length; index += 1) {
      const extra = sentences[index]!;
      pushBlockerHit(hits, b1SentencePlainTokens(extra).length > 0 || extra.valuePresent,
        'UNRELATED_SENTENCE', extra.sentenceId, sentenceOffset(extra));
    }
  }
  for (let index = 0; index < sentences.length; index += 1) {
    const sentence = sentences[index]!;
    collectSentenceBlockers(sentence, assertedValue, profile, hits);
    collectSentenceStructuralState(sentence, assertedValue, hasAnchor, index === firstAnchor, hits);
    for (const clause of sentence.clauses) {
      collectCandidateClauseBlockers(clause, profile, hits);
    }
  }
  return hits;
}

export function textHasB1ExternalSourceFrame(text: string): boolean {
  const tokens = tokenizeB1Capped(text).tokens;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== 'word' || b1GrammarIsClosedWord(token.norm) || /^\p{Lu}/u.test(token.raw)) continue;
    let seenWords = 0;
    for (let next = index + 1; next < tokens.length && seenWords < 3; next += 1) {
      const nextToken = tokens[next]!;
      if (nextToken.kind === 'punct') {
        if (/[.!?。！？,;:，；：]/u.test(nextToken.raw)) break;
        continue;
      }
      if (nextToken.kind !== 'word') continue;
      seenWords += 1;
      if (isB1GrammarToken('enReportVerbs', nextToken.norm)
        || tokenIsInflectedClosedVerb(nextToken.norm)) return true;
    }
  }
  return false;
}

export function collectFormattingBlockerHits(
  text: string,
  trimmed: string,
  assertedValue: string | undefined,
): B1BlockerHit[] {
  const hits: B1BlockerHit[] = [];
  const add = (condition: boolean, code: B1EvidenceBlockerCode, offset = 0): void => pushBlockerHit(hits, condition, code, 's0c0', offset);
  const fenceBlocks = b1ScanLineFences(text);
  add(fenceBlocks.length > 0, 'PASTED_FENCE', fenceBlocks[0]?.start ?? 0);
  add(/(^|\n)\s*>\s?/u.test(text), 'PASTED_BLOCKQUOTE', text.search(/(^|\n)\s*>\s?/u));
  add(/https?:\/\/\S+/iu.test(text), 'URL', text.search(/https?:\/\/\S+/iu));
  add(text.includes('<tool') || text.includes('[tool'), 'TOOL_PAYLOAD');
  add(b1ContainsPhrase(text, 'enExternalPhrases') || textHasB1ExternalSourceFrame(text), 'EXTERNAL_SOURCE_FRAME');
  add(/^["“'‘「『].*["”'’」』]$/su.test(trimmed), 'QUOTED_OR_NESTED');
  add(/["“”「」『』]/u.test(text), 'QUOTED_OR_NESTED', text.search(/["“”「」『』]/u));
  add(/^\s*[{[]/u.test(trimmed), 'STRUCTURED_PAYLOAD', text.search(/^\s*[{[]/u));
  collectColonBlockers(text, assertedValue, hits);
  return hits;
}

export function collectB1Blockers(
  text: string,
  assertedValue: string | undefined,
  trimmed: string,
  profile: B1EvidenceProfile,
): B1BlockerCollection {
  const raw: B1BlockerHit[] = [];
  if (typeof assertedValue === 'string' && assertedValue.trim().length > 0
    && b1ValueTextHasBlockedStructure(assertedValue)) {
    const valueIndex = text.indexOf(assertedValue);
    raw.push({ code: 'VALUE_IN_BLOCKED_CLAUSE', clauseId: 's0c0', offset: Math.max(0, valueIndex) });
  }
  raw.push(...collectFormattingBlockerHits(text, trimmed, assertedValue));
  raw.push(...collectStructuralBlockerHits(text, assertedValue, profile));
  const maxBlockers = B1_DIRECTNESS_LIMITS.maxBlockers;
  if (raw.length <= maxBlockers) return { hits: raw, capped: false, rawCount: raw.length };
  const cappedHits = raw.slice(0, maxBlockers - 1);
  cappedHits.push({ code: 'BLOCKER_CAP', clauseId: 's0c0', offset: 0 });
  return { hits: cappedHits, capped: true, rawCount: raw.length };
}
