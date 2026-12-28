// §0 FrozenData (U1 pack-projected compatibility view from Unified Lexicon canonical seed)
import { C } from './lexicon/engine-singleton.js';
import {
  buildRulesFromView, computeMaxHint, computeMaxCueLen, computeMaxCueTokens,
  buildGrammarLookup, buildGrammarV1,
} from './lexicon/grammar-view-helpers.js';

export type GrammarRole = 'PRON1' | 'PRON_OTHER' | 'DET' | 'AUX' | 'NEG' | 'PREP' | 'CONJ' | 'REL' | 'DIRECTIVE' | 'ATTR_OP' | 'STANCE_OP' | 'TIME_HIST' | 'HEDGE' | 'SCHEMA_HEAD' | 'CONTENT' | 'SYMBOL';
export type GrammarLang = 'en' | 'zh' | 'und';
export type GrammarCategory = 'enFirstPerson' | 'enDet' | 'enConj' | 'enNeg' | 'enCopula' | 'enAttributionPreps' | 'enReportVerbs' | 'enPerception' | 'enExternalPhrases' | 'enDirectivePhrases' | 'zhFirstPerson' | 'schemaEn' | 'schemaZh' | 'enAssertVerbs' | 'zhAssertVerbs' | 'zhAssertAux' | 'zhConj' | 'enDirectiveVerb' | 'enAdverbs' | 'enDirectiveMarkers' | 'enHistory' | 'zhAnaphor' | 'zhQuestion' | 'zhAttributionMarkers' | 'zhReason' | 'enConditional' | 'zhConditional' | 'enModal' | 'zhModal' | 'enPronOther' | 'enDirectiveFrame' | 'enAuxDo' | 'enHedge' | 'zhHedge' | 'enReason' | 'zhNeg' | 'zhHistory' | 'zhAttributionPreps' | 'zhPerception';
export interface GrammarEntry { readonly s: string; readonly lang: GrammarLang; readonly role: GrammarRole; readonly op?: string; }
export interface GrammarRule { readonly id: string; readonly template: readonly string[]; readonly profile?: 'assertion' | 'skill'; readonly requires?: readonly string[]; readonly outcome: 'direct'; readonly priority: number; }

const EVIDENCE_GRAMMAR_VERSION = C.compatibility.grammarVersion as string;
const EVIDENCE_GRAMMAR_HASH = C.compatibility.grammarHash as string;
const EVIDENCE_CATEGORY_META_HASH = C.compatibility.categoryMetaHash as string;
const raw = Object.freeze(Object.fromEntries(C.categoryOrder.map((k: string) => [k, Object.freeze([...new Set(C.listCat(k))])])));
const rules = buildRulesFromView();
const categoryMeta = Object.freeze(Object.fromEntries(C.categoryOrder.map((k: string) => [k, Object.freeze({ role: C.catRoles[k]!, lang: C.catLangs[k]! })])));
const EVIDENCE_GRAMMAR_MAX_HINT_LENGTH = computeMaxHint(raw);
const EVIDENCE_GRAMMAR_MAX_CUE_LENGTH = computeMaxCueLen(raw, EVIDENCE_GRAMMAR_MAX_HINT_LENGTH);
const EVIDENCE_GRAMMAR_MAX_CUE_TOKENS = computeMaxCueTokens(raw, EVIDENCE_GRAMMAR_MAX_CUE_LENGTH);
const EVIDENCE_GRAMMAR_LOOKUP = buildGrammarLookup(raw, categoryMeta);
const EVIDENCE_GRAMMAR_V1 = buildGrammarV1(raw, rules, categoryMeta, EVIDENCE_GRAMMAR_VERSION, EVIDENCE_GRAMMAR_HASH, EVIDENCE_CATEGORY_META_HASH) as unknown as {
  version: string; hash: string; lists: Readonly<Record<GrammarCategory, readonly string[]>>;
  entries: readonly GrammarEntry[]; rules: readonly GrammarRule[]; canonicalBytes: number;
};

export { EVIDENCE_GRAMMAR_VERSION, EVIDENCE_GRAMMAR_HASH, EVIDENCE_CATEGORY_META_HASH, EVIDENCE_GRAMMAR_V1 };
export function evidenceGrammarList(category: GrammarCategory): readonly string[] {
  return EVIDENCE_GRAMMAR_V1.lists[category];
}

export function isEvidenceGrammarToken(category: GrammarCategory, token: string): boolean {
  return EVIDENCE_GRAMMAR_LOOKUP.tokenIndex[category]?.[token] === true;
}

export function evidenceGrammarIsLeadingArticle(folded: string): boolean {
  return EVIDENCE_GRAMMAR_LOOKUP.leadingArticleIndex[folded] === true;
}

export function evidenceGrammarIsClosedWord(token: string): boolean {
  return EVIDENCE_GRAMMAR_LOOKUP.closedIndex[token] === true;
}

export function evidenceGrammarMaxHintLength(): number {
  return EVIDENCE_GRAMMAR_MAX_HINT_LENGTH;
}

export function evidenceGrammarMaxCueLength(): number {
  return EVIDENCE_GRAMMAR_MAX_CUE_LENGTH;
}

export function evidenceGrammarMaxCueTokens(): number {
  return EVIDENCE_GRAMMAR_MAX_CUE_TOKENS;
}

export function evidenceGrammarLongestCjkPrefix(text: string, index: number): string | null {
  const maxLen = Math.min(4, text.length - index);
  for (let len = maxLen; len >= 1; len -= 1) {
    const candidate = text.slice(index, index + len);
    if (EVIDENCE_GRAMMAR_LOOKUP.cjkIndex[candidate] === true) return candidate;
  }
  return null;
}

export function evidenceGrammarEntryCount(): number {
  return EVIDENCE_GRAMMAR_V1.entries.length;
}

export function evidenceGrammarRuleIds(): readonly string[] {
  return EVIDENCE_GRAMMAR_V1.rules.map((r) => r.id);
}

export function evidenceGrammarMeta(): Readonly<{
  version: string;
  hash: string;
  entries: number;
  bytes: number;
  rules: number;
}> {
  return Object.freeze({
    version: EVIDENCE_GRAMMAR_V1.version, hash: EVIDENCE_GRAMMAR_V1.hash,
    entries: EVIDENCE_GRAMMAR_V1.entries.length, bytes: EVIDENCE_GRAMMAR_V1.canonicalBytes,
    rules: EVIDENCE_GRAMMAR_V1.rules.length,
  });
}
