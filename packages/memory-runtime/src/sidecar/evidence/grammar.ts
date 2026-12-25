// §0 FrozenData (U1 pack-projected compatibility view from Unified Lexicon canonical seed)
import { C } from './lexicon/engine-singleton.js';
import {
  buildRulesFromView, computeMaxHint, computeMaxCueLen, computeMaxCueTokens,
  buildGrammarLookup, buildGrammarV1,
} from './lexicon/grammar-view-helpers.js';

export type B1GrammarRole = 'PRON1' | 'PRON_OTHER' | 'DET' | 'AUX' | 'NEG' | 'PREP' | 'CONJ' | 'REL' | 'DIRECTIVE' | 'ATTR_OP' | 'STANCE_OP' | 'TIME_HIST' | 'HEDGE' | 'SCHEMA_HEAD' | 'CONTENT' | 'SYMBOL';
export type B1GrammarLang = 'en' | 'zh' | 'und';
export type B1GrammarCategory = 'enFirstPerson' | 'enDet' | 'enConj' | 'enNeg' | 'enCopula' | 'enAttributionPreps' | 'enReportVerbs' | 'enPerception' | 'enExternalPhrases' | 'enDirectivePhrases' | 'zhFirstPerson' | 'schemaEn' | 'schemaZh' | 'enAssertVerbs' | 'zhAssertVerbs' | 'zhAssertAux' | 'zhConj' | 'enDirectiveVerb' | 'enAdverbs' | 'enDirectiveMarkers' | 'enHistory' | 'zhAnaphor' | 'zhQuestion' | 'zhAttributionMarkers' | 'zhReason' | 'enConditional' | 'zhConditional' | 'enModal' | 'zhModal' | 'enPronOther' | 'enDirectiveFrame' | 'enAuxDo' | 'enHedge' | 'zhHedge' | 'enReason' | 'zhNeg' | 'zhHistory' | 'zhAttributionPreps' | 'zhPerception';
export interface B1GrammarEntry { readonly s: string; readonly lang: B1GrammarLang; readonly role: B1GrammarRole; readonly op?: string; }
export interface B1GrammarRule { readonly id: string; readonly template: readonly string[]; readonly profile?: 'assertion' | 'skill'; readonly requires?: readonly string[]; readonly outcome: 'direct'; readonly priority: number; }

const B1_EVIDENCE_GRAMMAR_VERSION = C.compatibility.grammarVersion as string;
const B1_EVIDENCE_GRAMMAR_HASH = C.compatibility.grammarHash as string;
const B1_CATEGORY_META_HASH = C.compatibility.categoryMetaHash as string;
const raw = Object.freeze(Object.fromEntries(C.categoryOrder.map((k: string) => [k, Object.freeze([...new Set(C.listCat(k))])])));
const rules = buildRulesFromView();
const categoryMeta = Object.freeze(Object.fromEntries(C.categoryOrder.map((k: string) => [k, Object.freeze({ role: C.catRoles[k]!, lang: C.catLangs[k]! })])));
const B1_GRAMMAR_MAX_HINT_LENGTH = computeMaxHint(raw);
const B1_GRAMMAR_MAX_CUE_LENGTH = computeMaxCueLen(raw, B1_GRAMMAR_MAX_HINT_LENGTH);
const B1_GRAMMAR_MAX_CUE_TOKENS = computeMaxCueTokens(raw, B1_GRAMMAR_MAX_CUE_LENGTH);
const B1_GRAMMAR_LOOKUP = buildGrammarLookup(raw, categoryMeta);
const B1_EVIDENCE_GRAMMAR_V1 = buildGrammarV1(raw, rules, categoryMeta, B1_EVIDENCE_GRAMMAR_VERSION, B1_EVIDENCE_GRAMMAR_HASH, B1_CATEGORY_META_HASH) as unknown as {
  version: string; hash: string; lists: Readonly<Record<B1GrammarCategory, readonly string[]>>;
  entries: readonly B1GrammarEntry[]; rules: readonly B1GrammarRule[]; canonicalBytes: number;
};

export { B1_EVIDENCE_GRAMMAR_VERSION, B1_EVIDENCE_GRAMMAR_HASH, B1_CATEGORY_META_HASH, B1_EVIDENCE_GRAMMAR_V1 };
export function b1GrammarList(category: B1GrammarCategory): readonly string[] {
  return B1_EVIDENCE_GRAMMAR_V1.lists[category];
}

export function isB1GrammarToken(category: B1GrammarCategory, token: string): boolean {
  return B1_GRAMMAR_LOOKUP.tokenIndex[category]?.[token] === true;
}

export function b1GrammarIsLeadingArticle(folded: string): boolean {
  return B1_GRAMMAR_LOOKUP.leadingArticleIndex[folded] === true;
}

export function b1GrammarIsClosedWord(token: string): boolean {
  return B1_GRAMMAR_LOOKUP.closedIndex[token] === true;
}

export function b1GrammarMaxHintLength(): number {
  return B1_GRAMMAR_MAX_HINT_LENGTH;
}

export function b1GrammarMaxCueLength(): number {
  return B1_GRAMMAR_MAX_CUE_LENGTH;
}

export function b1GrammarMaxCueTokens(): number {
  return B1_GRAMMAR_MAX_CUE_TOKENS;
}

export function b1GrammarLongestCjkPrefix(text: string, index: number): string | null {
  const maxLen = Math.min(4, text.length - index);
  for (let len = maxLen; len >= 1; len -= 1) {
    const candidate = text.slice(index, index + len);
    if (B1_GRAMMAR_LOOKUP.cjkIndex[candidate] === true) return candidate;
  }
  return null;
}

export function b1GrammarEntryCount(): number {
  return B1_EVIDENCE_GRAMMAR_V1.entries.length;
}

export function b1GrammarRuleIds(): readonly string[] {
  return B1_EVIDENCE_GRAMMAR_V1.rules.map((r) => r.id);
}

export function b1GrammarMeta(): Readonly<{
  version: string;
  hash: string;
  entries: number;
  bytes: number;
  rules: number;
}> {
  return Object.freeze({
    version: B1_EVIDENCE_GRAMMAR_V1.version, hash: B1_EVIDENCE_GRAMMAR_V1.hash,
    entries: B1_EVIDENCE_GRAMMAR_V1.entries.length, bytes: B1_EVIDENCE_GRAMMAR_V1.canonicalBytes,
    rules: B1_EVIDENCE_GRAMMAR_V1.rules.length,
  });
}
