// B1 evidence Phase B closed positive rules (S1, S2, S3, S4, S6).
import { type B1EvidenceSupportCode } from './evidence-types.js';
import { b1GrammarList } from './evidence-grammar.js';
import { b1ValueTextHasBlockedStructure, tokenizeB1Capped, type B1Token } from './evidence-tokenizer.js';
import {
  b1ChineseDirectiveSlotText,
  b1ClausePlainTokens,
  b1DirectiveSlotText,
  b1ListedPhrase,
  b1SentencePlainTokens,
  b1SlotMatchesValue,
  b1TextHasCategoryToken,
  b1TokenInCategory,
  compactB1Normalized,
  parseB1Structure,
  trimB1EdgePunctuation,
  type B1SentenceView,
} from './evidence-structure.js';

export interface B1PositiveMatch { ruleId: B1EvidenceSupportCode; supports: B1EvidenceSupportCode; clauseId: string; }

export function b1SentenceMatchesCoreStructure(sentence: B1SentenceView, value: string | undefined): boolean {
  return matchB1S1English(sentence, value)
    || matchB1S1Chinese(sentence, value)
    || matchB1S2English(sentence, value)
    || matchB1S2Chinese(sentence, value)
    || matchB1S3English(sentence, value)
    || matchB1S3Chinese(sentence, value)
    || matchB1S6HedgeEnglish(sentence, value)
    || matchB1S6HedgeChinese(sentence, value)
    || matchB1S4Directive(sentence, value);
}

export function b1SentenceIsDirective(sentence: B1SentenceView): boolean {
  return matchB1S4English(sentence, undefined) || matchB1S4Chinese(sentence, undefined);
}

export function b1DirectiveSlotTokens(sentences: readonly B1SentenceView[]): string[] {
  const tokens: string[] = [];
  for (const sentence of sentences) {
    if (!b1SentenceIsDirective(sentence)) continue;
    const slot = b1DirectiveSlotText(sentence);
    if (!slot) continue;
    for (const token of tokenizeB1Capped(slot).tokens) {
      if (token.kind === 'punct' || token.norm.length === 0) continue;
      if (token.kind === 'word' && token.norm.length < 2) continue;
      tokens.push(token.norm);
    }
  }
  return tokens;
}

export function b1SentenceReferencesSlotTokens(sentence: B1SentenceView, slotTokens: readonly string[]): boolean {
  if (slotTokens.length === 0) return false;
  const compact = compactB1Normalized(sentence.text);
  for (const token of slotTokens) {
    if (compact.includes(compactB1Normalized(token))) return true;
  }
  return false;
}

export function matchB1S1EnglishClause(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  const text = trimB1EdgePunctuation(sentence.text);
  if (!text) return false;
  const tokens = b1SentencePlainTokens(sentence);
  if (tokens.length < 3) return false;
  if (!b1TokenInCategory(tokens[0]!, 'enFirstPerson')) return false;
  if (tokens[0]!.norm !== 'i' && tokens[0]!.norm !== 'we') return false;
  let verbIndex = 1;
  while (verbIndex < tokens.length && tokens[verbIndex]!.kind === 'word'
    && b1TokenInCategory(tokens[verbIndex]!, 'enAdverbs')) {
    verbIndex += 1;
  }
  if (verbIndex >= tokens.length - 1) return false;
  if (!b1TokenInCategory(tokens[verbIndex]!, 'enAssertVerbs')) return false;
  if (sentence.text.toLowerCase().includes(' because ')) return false;
  const verbNorm = tokens[verbIndex]!.norm;
  const verbEnd = sentence.clauses[0]?.tokens.find((token) => token.norm === verbNorm)?.end ?? 0;
  const slot = sentence.text.slice(verbEnd);
  return b1SlotMatchesValue(slot, assertedValue, true);
}

export function matchB1S1English(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  if (sentence.text.toLowerCase().includes(' because ')) return false;
  return matchB1S1EnglishClause(sentence, assertedValue);
}

export function matchB1S1Chinese(sentence: B1SentenceView, anchorValue: string | undefined): boolean {
  let rest = trimB1EdgePunctuation(sentence.text);
  const subject = b1ListedPhrase(rest, 'zhFirstPerson');
  if (!subject) return false;
  rest = rest.slice(subject.length);
  const aux = b1ListedPhrase(rest, 'zhAssertAux');
  if (aux) rest = rest.slice(aux.length);
  let verbs = 0;
  while (verbs < 4) {
    const verb = b1ListedPhrase(rest, 'zhAssertVerbs');
    if (!verb) break;
    rest = rest.slice(verb.length);
    verbs += 1;
  }
  if (verbs === 0) return false;
  const slot = trimB1EdgePunctuation(rest);
  if (!slot) return false;
  if (b1TextHasCategoryToken(slot, 'zhReason')) return false;
  return b1SlotMatchesValue(slot, anchorValue, true);
}

export function matchB1S2English(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  const tokens = b1SentencePlainTokens(sentence);
  if (tokens.length < 4) return false;
  if (tokens[0]!.norm !== 'my' && tokens[0]!.norm !== 'our') return false;
  if (!b1TokenInCategory(tokens[1]!, 'schemaEn')) return false;
  if (!b1TokenInCategory(tokens[2]!, 'enCopula')) return false;
  const copulaEnd = sentence.clauses[0]?.tokens.find((token) => token.norm === tokens[2]!.norm)?.end ?? 0;
  const slot = sentence.text.slice(copulaEnd);
  if (!b1SlotMatchesValue(slot, assertedValue, false)) return false;
  if (tokens.slice(3).some((token) => token.norm === 'that' || token.norm === 'which')) return false;
  return true;
}

export function matchB1S2Chinese(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  let rest = trimB1EdgePunctuation(sentence.text);
  if (!rest.startsWith('我的')) return false;
  rest = rest.slice(2);
  const head = b1ListedPhrase(rest, 'schemaZh');
  if (!head) return false;
  rest = rest.slice(head.length).trim();
  if (rest.startsWith('是')) rest = rest.slice(1);
  else if (rest.startsWith('为')) rest = rest.slice(1);
  else return false;
  const slot = trimB1EdgePunctuation(rest);
  return b1SlotMatchesValue(slot, assertedValue, false);
}

export function matchB1S3English(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  const tokens = b1SentencePlainTokens(sentence);
  if (tokens.length < 6) return false;
  if (tokens[0]!.norm !== 'the') return false;
  if (!b1TokenInCategory(tokens[1]!, 'schemaEn')) return false;
  if (tokens[2]!.norm !== 'i' && tokens[2]!.norm !== 'we') return false;
  if (!b1TokenInCategory(tokens[3]!, 'enAssertVerbs')) return false;
  if (!b1TokenInCategory(tokens[4]!, 'enCopula')) return false;
  const clauseTokens = sentence.clauses[0]?.tokens ?? [];
  const copulaEnd = clauseTokens.find((token) => token.norm === tokens[4]!.norm)?.end ?? 0;
  const slot = sentence.text.slice(copulaEnd);
  return b1SlotMatchesValue(slot, assertedValue, false);
}

export function matchB1S3Chinese(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  const text = trimB1EdgePunctuation(sentence.text);
  const cut = text.indexOf('是');
  if (cut <= 0) return false;
  const valuePart = text.slice(0, cut).trim();
  let after = text.slice(cut + 1).trim();
  if (after.startsWith('为')) after = after.slice(1).trim();
  let suffix = '';
  for (const candidate of ['我选的', '我的首选编辑器', '我的决定', '我的选择']) {
    if (after === candidate) suffix = candidate;
  }
  if (!suffix) return false;
  const valueSlot = trimB1EdgePunctuation(valuePart);
  if (!valueSlot) return false;
  if (typeof assertedValue === 'string' && assertedValue.trim().length > 0) {
    if (b1ValueTextHasBlockedStructure(assertedValue) || b1ValueTextHasBlockedStructure(valueSlot)) return false;
    return compactB1Normalized(valueSlot) === compactB1Normalized(assertedValue);
  }
  return true;
}

export function b1TokensAreDirectiveMarkers(tokens: readonly B1Token[]): boolean {
  let index = 0;
  while (index < tokens.length) {
    let phraseMatched = false;
    for (const phrase of b1GrammarList('enDirectivePhrases')) {
      const parts = phrase.split(' ');
      if (parts.length < 2 || index + parts.length > tokens.length) continue;
      let matches = true;
      for (let offset = 0; offset < parts.length; offset += 1) {
        const token = tokens[index + offset]!;
        if (token.kind !== 'word' || token.norm !== parts[offset]!.toLowerCase()) {
          matches = false;
          break;
        }
      }
      if (matches) {
        index += parts.length;
        phraseMatched = true;
        break;
      }
    }
    if (phraseMatched) continue;
    const token = tokens[index]!;
    if (token.kind !== 'word' || !b1TokenInCategory(token, 'enDirectiveMarkers')) return false;
    index += 1;
  }
  return true;
}

export function b1EnglishDirectiveClauseSeparatorsValid(sentence: B1SentenceView): boolean {
  for (let index = 0; index < sentence.clauses.length - 1; index += 1) {
    const current = sentence.clauses[index]!;
    const next = sentence.clauses[index + 1]!;
    const separator = sentence.text.slice(current.end - sentence.start, next.start - sentence.start);
    if (!/^\s*,\s*$/u.test(separator)) return false;
  }
  return true;
}

export function matchB1S4English(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  if (sentence.clauses.length === 0) return false;
  let useCount = 0;
  let useClause = -1;
  let useLocalIndex = -1;
  for (let clauseIndex = 0; clauseIndex < sentence.clauses.length; clauseIndex += 1) {
    const clauseTokens = b1ClausePlainTokens(sentence.clauses[clauseIndex]!);
    for (let tokenIndex = 0; tokenIndex < clauseTokens.length; tokenIndex += 1) {
      const token = clauseTokens[tokenIndex]!;
      if (token.kind === 'word' && b1TokenInCategory(token, 'enDirectiveVerb')) {
        useCount += 1;
        useClause = clauseIndex;
        useLocalIndex = tokenIndex;
      }
    }
  }
  if (useCount !== 1 || useClause !== sentence.clauses.length - 1) return false;
  const lastClause = sentence.clauses[sentence.clauses.length - 1]!;
  const lastTokens = b1ClausePlainTokens(lastClause);
  if (useLocalIndex < 0 || useLocalIndex >= lastTokens.length - 1) return false;
  const useToken = lastTokens[useLocalIndex]!;
  const slot = trimB1EdgePunctuation(lastClause.text.slice(useToken.end));
  if (!slot || /[.!?。！？]/u.test(slot)) return false;
  if (b1TextHasCategoryToken(slot, 'enConj') || b1TextHasCategoryToken(slot, 'zhReason')) return false;
  if (!b1SlotMatchesValue(slot, assertedValue, false)) return false;
  const beforeUse = lastTokens.slice(0, useLocalIndex);
  if (sentence.clauses.length === 1 && useLocalIndex === 4
    && beforeUse[0]!.norm === 'i' && beforeUse[1]!.norm === 'want'
    && beforeUse[2]!.norm === 'you' && beforeUse[3]!.norm === 'to') return true;
  if (sentence.clauses.length > 1) {
    if (!b1EnglishDirectiveClauseSeparatorsValid(sentence)) return false;
    for (let index = 0; index < sentence.clauses.length - 1; index += 1) {
      const clauseTokens = b1ClausePlainTokens(sentence.clauses[index]!);
      if (clauseTokens.length === 0 || !b1TokensAreDirectiveMarkers(clauseTokens)) return false;
    }
  }
  return beforeUse.length === 0 || b1TokensAreDirectiveMarkers(beforeUse);
}

export function matchB1S4Chinese(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  if (sentence.clauses.length !== 1) return false;
  const slot = b1ChineseDirectiveSlotText(sentence);
  if (!slot) return false;
  return b1SlotMatchesValue(slot, assertedValue, false);
}

export function matchB1S4Directive(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  return matchB1S4English(sentence, assertedValue) || matchB1S4Chinese(sentence, assertedValue);
}

export function matchB1S6HedgeEnglish(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  const tokens = b1SentencePlainTokens(sentence);
  if (tokens.length < 5) return false;
  if (tokens[0]!.norm !== 'i' || tokens[1]!.norm !== 'think') return false;
  if (tokens[2]!.norm === 'i' || tokens[2]!.norm === 'we') {
    if (tokens.length < 5) return false;
    if (!b1TokenInCategory(tokens[3]!, 'enAssertVerbs')) return false;
    if (sentence.text.toLowerCase().includes(' because ')) return false;
    const verbEnd = sentence.clauses[0]?.tokens.find((token) => token.norm === tokens[3]!.norm)?.end ?? 0;
    return b1SlotMatchesValue(sentence.text.slice(verbEnd), assertedValue, true);
  }
  if (tokens[2]!.norm !== 'using') return false;
  if (tokens[tokens.length - 2]!.norm !== 'is' || tokens[tokens.length - 1]!.norm !== 'good') return false;
  const usingEnd = sentence.clauses[0]?.tokens.find((token) => token.norm === 'using')?.end ?? 0;
  const isStart = sentence.text.toLowerCase().lastIndexOf(' is good');
  if (usingEnd <= 0 || isStart <= usingEnd) return false;
  return b1SlotMatchesValue(sentence.text.slice(usingEnd, isStart), assertedValue, true);
}

export function matchB1S6HedgeChinese(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  const text = trimB1EdgePunctuation(sentence.text);
  if (!text.startsWith('我觉得')) return false;
  const rest = text.slice(3).trim();
  if (!rest) return false;
  const restSentence = parseB1Structure(rest, assertedValue)[0];
  if (!restSentence) return false;
  return matchB1S1Chinese(restSentence, assertedValue);
}

export function matchB1PositiveRules(text: string, assertedValue: string | undefined, profile: 'assertion' | 'skill'): B1PositiveMatch | null {
  const sentences = parseB1Structure(text, assertedValue);
  const hasDeclaredValue = typeof assertedValue === 'string' && assertedValue.trim().length > 0;
  const hasAnchor = sentences.some((sentence) => sentence.valuePresent);
  if (hasDeclaredValue && !hasAnchor) return null;
  const anchorValue = hasDeclaredValue ? assertedValue : undefined;
  for (const sentence of sentences) {
    if (sentence.capped) continue;
    const clauseId = sentence.clauses[0]?.clauseId ?? sentence.sentenceId;
    if (profile === 'skill') {
      if (matchB1S4Directive(sentence, anchorValue)) return { ruleId: 'S4_DIRECTIVE', supports: 'S4_DIRECTIVE', clauseId };
      continue;
    }
    if (matchB1S1English(sentence, anchorValue) || matchB1S1Chinese(sentence, anchorValue)) return { ruleId: 'S1_FIRST_PERSON_ASSERTION', supports: 'S1_FIRST_PERSON_ASSERTION', clauseId };
    if (matchB1S2English(sentence, anchorValue) || matchB1S2Chinese(sentence, anchorValue)) return { ruleId: 'S2_SELF_POSSESSIVE', supports: 'S2_SELF_POSSESSIVE', clauseId };
    if (matchB1S3English(sentence, anchorValue) || matchB1S3Chinese(sentence, anchorValue)) return { ruleId: 'S3_VALUE_FIRST_RELATIVE', supports: 'S3_VALUE_FIRST_RELATIVE', clauseId };
    if (matchB1S6HedgeEnglish(sentence, anchorValue) || matchB1S6HedgeChinese(sentence, anchorValue)) return { ruleId: 'S6_SELF_HEDGE', supports: 'S6_SELF_HEDGE', clauseId };
  }
  return null;
}
