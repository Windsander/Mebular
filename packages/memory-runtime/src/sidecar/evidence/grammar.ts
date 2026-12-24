// §0 FrozenData: single versioned closed-class evidence grammar + closed rule
// templates. No open-class names/vendors/roles/domains/modifiers/products or
// evaluative/collective lists may be added here; additions require a version
// bump, budget/hash update, review and golden update.
import { createHash } from 'node:crypto';

export type B1GrammarRole =
  | 'PRON1'
  | 'PRON_OTHER'
  | 'DET'
  | 'AUX'
  | 'NEG'
  | 'PREP'
  | 'CONJ'
  | 'REL'
  | 'DIRECTIVE'
  | 'ATTR_OP'
  | 'STANCE_OP'
  | 'TIME_HIST'
  | 'HEDGE'
  | 'SCHEMA_HEAD'
  | 'CONTENT'
  | 'SYMBOL';
export type B1GrammarLang = 'en' | 'zh' | 'und';
export interface B1GrammarEntry {
  readonly s: string;
  readonly lang: B1GrammarLang;
  readonly role: B1GrammarRole;
  readonly op?: string;
}
export interface B1GrammarRule {
  readonly id: string;
  readonly template: readonly string[];
  readonly profile?: 'assertion' | 'skill';
  readonly requires?: readonly string[];
  readonly outcome: 'direct';
  readonly priority: number;
}

const B1_EVIDENCE_GRAMMAR_VERSION = 'b1-evidence-grammar-v4' as const;
const B1_EVIDENCE_GRAMMAR_HASH = '0f56f03b4661931616b4c41d6e01e1d8e8aba54569057c79eb3a98581d591bd5';
const B1_CATEGORY_META_HASH = 'ffd9e9df66d16c3ad6ef042489d74acbfb323e8460a54791cdfbbd02c3ccd8a0';

const raw = {
  enFirstPerson: ['i', 'we', 'me', 'us', 'my', 'our'],
  enDet: ['the', 'a', 'an', 'this', 'these', 'those', 'it', 'them'],
  enConj: [
    'and', 'or', 'but', 'nor', 'so', 'yet', 'although', 'though', 'while',
    'when', 'if', 'then', 'that', 'which', 'who', 'since', 'after', 'before',
    'until', 'as', 'whereas', 'however', 'whenever', 'wherever', 'therefore', 'thus', 'otherwise',
  ],
  enNeg: ['not', 'never', 'none', 'nothing', 'nobody'],
  enCopula: ['is', 'are', 'was', 'were'],
  enAttributionPreps: ['for', 'to', 'of', 'by', 'from', 'per'],
  enReportVerbs: ['said', 'say', 'told', 'tell', 'mention', 'claim', 'state', 'report', 'suggest', 'thought', 'believe', 'feel'],
  enPerception: ['heard', 'hear', 'read', 'learn', 'saw', 'see', 'seen', 'notice', 'found', 'find'],
  enExternalPhrases: ['according to'],
  enDirectivePhrases: ['from now on'],
  zhFirstPerson: ['我', '我们', '咱们', '本人'],
  schemaEn: ['editor', 'theme', 'timezone', 'region', 'preference', 'choice', 'decision'],
  schemaZh: ['编辑器', '偏好', '部署区域'],
  enAssertVerbs: ['use', 'prefer', 'recommend', 'speak'],
  zhAssertVerbs: ['使用', '用', '偏好', '偏爱', '喜欢', '推荐', '选择', '选', '说'],
  zhAssertAux: ['会', '可以', '能'],
  zhConj: ['但是', '但', '不过', '和', '与', '及', '而且', '并且', '以及', '或', '所以', '因此'],
  enDirectiveVerb: ['use'],
  enAdverbs: ['currently', 'usually', 'now', 'always', 'often', 'sometimes', 'generally', 'normally', 'typically', 'regularly', 'still'],
  enDirectiveMarkers: ['please', 'kindly', 'remember', 'always', 'to'],
  enHistory: ['used to', 'previously', 'formerly', 'no longer', 'at one time', 'in the past'],
  zhAnaphor: ['它', '这个', '那个', '该', '此', '这款', '那款'],
  zhQuestion: ['吗', '呢', '是否', '是不是', '为什么'],
  zhAttributionMarkers: ['的', '由'],
  zhReason: ['因为', '由于'],
  enConditional: ['whether', 'unless', 'provided', 'assuming', 'suppose'],
  zhConditional: ['如果', '要是', '假如', '假设', '除非', '若是', '倘若', '只要'],
  enModal: ['might', 'maybe', 'perhaps', 'possibly', 'probably', 'would', 'could', 'can', 'may'],
  zhModal: ['可能', '也许'],
  enPronOther: ['he', 'she', 'they', 'you', 'his', 'her', 'their'],
  enDirectiveFrame: ['want'],
  enAuxDo: ['do', 'did'],
  enHedge: ['think'],
  zhHedge: ['我觉得'],
  enReason: ['because'],
  zhNeg: ['不', '没', '没有', '别'],
  zhHistory: ['以前', '曾经', '过去'],
  zhAttributionPreps: ['据', '按照', '根据', '经', '在', '被'],
  zhPerception: ['听说', '看到', '读到', '认为', '觉得', '以为', '感觉', '表示', '称'],
} as const;

const B1_GRAMMAR_MAX_HINT_LENGTH = (() => {
  let max = 0;
  for (const entries of Object.values(raw)) {
    for (const entry of entries) {
      for (const part of entry.split(/\s+/u)) {
        if (part.length > max) max = part.length;
      }
    }
  }
  return Math.max(16, max + 4);
})();

const B1_GRAMMAR_MAX_CUE_LENGTH = (() => {
  let max = 0;
  for (const entries of Object.values(raw)) {
    for (const entry of entries) {
      const joined = entry.replace(/\s+/gu, '').length;
      if (joined > max) max = joined;
    }
  }
  return Math.max(B1_GRAMMAR_MAX_HINT_LENGTH, max);
})();

const B1_GRAMMAR_MAX_CUE_TOKENS = (() => {
  let max = 1;
  for (const entries of Object.values(raw)) {
    for (const entry of entries) {
      const words = entry.trim().split(/\s+/u).filter(Boolean).length;
      if (words > max) max = words;
    }
  }
  return Math.max(max, B1_GRAMMAR_MAX_CUE_LENGTH);
})();

const rules = [
  { id: 'S1_FIRST_PERSON_ASSERTION', template: ['PRON1', 'ADV*', 'STANCE_OP', 'VALUE'], profile: 'assertion', outcome: 'direct', priority: 1 },
  { id: 'S2_SELF_POSSESSIVE', template: ['PRON1_POSSESSIVE', 'SCHEMA_HEAD', 'AUX', 'VALUE'], profile: 'assertion', outcome: 'direct', priority: 2 },
  { id: 'S3_VALUE_FIRST_RELATIVE', template: ['VALUE', 'AUX', 'SCHEMA_HEAD', 'REL?', 'PRON1', 'STANCE_OP'], profile: 'assertion', outcome: 'direct', priority: 3 },
  { id: 'S4_DIRECTIVE', template: ['DIRECTIVE*', 'IMPERATIVE_USE', 'VALUE'], profile: 'skill', outcome: 'direct', priority: 4 },
  { id: 'S6_SELF_HEDGE', template: ['PRON1', 'HEDGE', 'SELF_ASSERTION'], profile: 'assertion', outcome: 'direct', priority: 5 },
] as const;

const categoryMeta: Readonly<Record<keyof typeof raw, { role: B1GrammarRole; lang: B1GrammarLang }>> = Object.freeze({
  enFirstPerson: { role: 'PRON1', lang: 'en' },
  enDet: { role: 'DET', lang: 'en' },
  enConj: { role: 'CONJ', lang: 'en' },
  enNeg: { role: 'NEG', lang: 'en' },
  enCopula: { role: 'AUX', lang: 'en' },
  enAttributionPreps: { role: 'PREP', lang: 'en' },
  enReportVerbs: { role: 'ATTR_OP', lang: 'en' },
  enPerception: { role: 'ATTR_OP', lang: 'en' },
  enExternalPhrases: { role: 'ATTR_OP', lang: 'en' },
  enDirectivePhrases: { role: 'DIRECTIVE', lang: 'en' },
  zhFirstPerson: { role: 'PRON1', lang: 'zh' },
  schemaEn: { role: 'SCHEMA_HEAD', lang: 'en' },
  schemaZh: { role: 'SCHEMA_HEAD', lang: 'zh' },
  enAssertVerbs: { role: 'STANCE_OP', lang: 'en' },
  zhAssertVerbs: { role: 'STANCE_OP', lang: 'zh' },
  zhAssertAux: { role: 'AUX', lang: 'zh' },
  zhConj: { role: 'CONJ', lang: 'zh' },
  enDirectiveVerb: { role: 'DIRECTIVE', lang: 'en' },
  enAdverbs: { role: 'TIME_HIST', lang: 'en' },
  enDirectiveMarkers: { role: 'DIRECTIVE', lang: 'en' },
  enHistory: { role: 'TIME_HIST', lang: 'en' },
  zhAnaphor: { role: 'PRON_OTHER', lang: 'zh' },
  zhQuestion: { role: 'AUX', lang: 'zh' },
  zhAttributionMarkers: { role: 'PREP', lang: 'zh' },
  zhReason: { role: 'CONJ', lang: 'zh' },
  enConditional: { role: 'CONJ', lang: 'en' },
  zhConditional: { role: 'CONJ', lang: 'zh' },
  enModal: { role: 'AUX', lang: 'en' },
  zhModal: { role: 'AUX', lang: 'zh' },
  enPronOther: { role: 'PRON_OTHER', lang: 'en' },
  enDirectiveFrame: { role: 'DIRECTIVE', lang: 'en' },
  enAuxDo: { role: 'AUX', lang: 'en' },
  enHedge: { role: 'HEDGE', lang: 'en' },
  zhHedge: { role: 'HEDGE', lang: 'zh' },
  enReason: { role: 'CONJ', lang: 'en' },
  zhNeg: { role: 'NEG', lang: 'zh' },
  zhHistory: { role: 'TIME_HIST', lang: 'zh' },
  zhAttributionPreps: { role: 'PREP', lang: 'zh' },
  zhPerception: { role: 'ATTR_OP', lang: 'zh' },
});

type B1GrammarCategory = keyof typeof raw;

function canonicalGrammarJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalGrammarJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalGrammarJson(record[key])}`).join(',')}}`;
}

const B1_EVIDENCE_GRAMMAR_V1 = (() => {
  const lists = Object.freeze(Object.fromEntries(
    Object.entries(raw).map(([category, words]) => [category, Object.freeze([...new Set(words)])]),
  )) as unknown as Readonly<Record<B1GrammarCategory, readonly string[]>>;
  const entries: B1GrammarEntry[] = [];
  const allowedRoles = ['PRON1', 'PRON_OTHER', 'DET', 'AUX', 'NEG', 'PREP', 'CONJ', 'REL', 'DIRECTIVE', 'ATTR_OP', 'STANCE_OP', 'TIME_HIST', 'HEDGE', 'SCHEMA_HEAD', 'CONTENT', 'SYMBOL'];
  const allowedLangs = ['en', 'zh', 'und'];
  for (const category of Object.keys(raw) as B1GrammarCategory[]) {
    const meta = categoryMeta[category];
    if (!meta || !allowedRoles.includes(meta.role) || !allowedLangs.includes(meta.lang)) {
      throw new Error(`B1_EVIDENCE_GRAMMAR_V1 invalid category metadata: ${category}`);
    }
    for (const s of lists[category]) entries.push(Object.freeze({ s, lang: meta.lang, role: meta.role }));
  }
  const categoryKeys = Object.keys(categoryMeta);
  const rawKeys = Object.keys(raw);
  if (categoryKeys.length !== rawKeys.length || rawKeys.some((key) => !Object.prototype.hasOwnProperty.call(categoryMeta, key))) {
    throw new Error('B1_EVIDENCE_GRAMMAR_V1 category metadata mismatch');
  }
  const metaHash = createHash('sha256').update(canonicalGrammarJson(categoryMeta), 'utf8').digest('hex');
  if (metaHash !== B1_CATEGORY_META_HASH) {
    throw new Error('B1_EVIDENCE_GRAMMAR_V1 category metadata hash mismatch');
  }
  for (const meta of Object.values(categoryMeta)) Object.freeze(meta);
  const frozenRules: B1GrammarRule[] = rules.map((rule) => Object.freeze({
    ...rule,
    template: Object.freeze([...rule.template]),
  }));
  const entriesCount = entries.length;
  const canonical = canonicalGrammarJson({ entries: raw, rules });
  const bytes = Buffer.byteLength(canonical, 'utf8');
  const hash = createHash('sha256').update(`${B1_EVIDENCE_GRAMMAR_VERSION}\n${canonical}`, 'utf8').digest('hex');
  if (entriesCount > 220 || frozenRules.length > 16 || bytes > 8 * 1024 || hash !== B1_EVIDENCE_GRAMMAR_HASH) {
    throw new Error(`B1_EVIDENCE_GRAMMAR_V1 budget exceeded: entries=${entriesCount} bytes=${bytes} hash=${hash}`);
  }
  return Object.freeze({
    version: B1_EVIDENCE_GRAMMAR_VERSION,
    hash,
    lists,
    entries: Object.freeze(entries),
    rules: Object.freeze(frozenRules),
    canonicalBytes: bytes,
  });
})();

const B1_GRAMMAR_LOOKUP = (() => {
  const tokenIndex: Record<string, Readonly<Record<string, true>>> = {};
  for (const category of Object.keys(raw) as B1GrammarCategory[]) {
    const dict: Record<string, true> = Object.create(null) as Record<string, true>;
    for (const token of B1_EVIDENCE_GRAMMAR_V1.lists[category]) dict[token] = true;
    tokenIndex[category] = Object.freeze(dict);
  }
  const closedIndex: Record<string, true> = Object.create(null) as Record<string, true>;
  const cjkIndex: Record<string, true> = Object.create(null) as Record<string, true>;
  for (const entry of B1_EVIDENCE_GRAMMAR_V1.entries) {
    if (!entry.s.includes(' ')) closedIndex[entry.s] = true;
    else for (const part of entry.s.split(/\s+/u)) if (part) closedIndex[part.toLowerCase()] = true;
    if (entry.lang === 'zh' && /^[\p{Script=Han}]+$/u.test(entry.s)) cjkIndex[entry.s] = true;
  }
  const leadingArticleIndex: Record<string, true> = Object.create(null) as Record<string, true>;
  const anaphorDet: Record<string, true> = Object.create(null) as Record<string, true>;
  for (const w of ['it', 'them', 'this', 'these', 'those']) anaphorDet[w] = true;
  for (const w of B1_EVIDENCE_GRAMMAR_V1.lists.enDet) {
    const f = w.toLowerCase();
    if (!anaphorDet[f]) leadingArticleIndex[f] = true;
  }
  return Object.freeze({
    tokenIndex: Object.freeze(tokenIndex),
    closedIndex: Object.freeze(closedIndex),
    cjkIndex: Object.freeze(cjkIndex),
    leadingArticleIndex: Object.freeze(leadingArticleIndex),
  });
})();

export { B1_EVIDENCE_GRAMMAR_VERSION, B1_EVIDENCE_GRAMMAR_HASH, B1_CATEGORY_META_HASH, B1_EVIDENCE_GRAMMAR_V1 };
export type { B1GrammarCategory };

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
  return B1_EVIDENCE_GRAMMAR_V1.rules.map((rule) => rule.id);
}
export function b1GrammarMeta(): Readonly<{
  version: string;
  hash: string;
  entries: number;
  bytes: number;
  rules: number;
}> {
  return Object.freeze({
    version: B1_EVIDENCE_GRAMMAR_V1.version,
    hash: B1_EVIDENCE_GRAMMAR_V1.hash,
    entries: B1_EVIDENCE_GRAMMAR_V1.entries.length,
    bytes: B1_EVIDENCE_GRAMMAR_V1.canonicalBytes,
    rules: B1_EVIDENCE_GRAMMAR_V1.rules.length,
  });
}
