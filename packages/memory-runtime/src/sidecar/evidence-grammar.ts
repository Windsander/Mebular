// B1 evidence frozen grammar table (PR-3 module split).
import { createHash } from 'node:crypto';

// §0 FrozenData
// B1 evidence grammar lexicon: single frozen closed-class grammar table. All
// closed-class operators, schema heads, structural template tokens and blocker
// cue tokens live here; no other word-list tables or static lexicon regexes.
const B1_EVIDENCE_GRAMMAR_VERSION = 'b1-evidence-grammar-v2' as const;
const B1_EVIDENCE_GRAMMAR_HASH = '2f0d8030e7f91075177191ec13aaa1fe78d7c174ed2ece8cc920d289f8d9c7c6';
const B1_EVIDENCE_GRAMMAR_V1 = (() => {
  const raw = {
    enFirstPerson: ['i', 'we', 'me', 'us', 'my', 'our', 'myself', 'ourselves'],
    enDet: ['the', 'a', 'an', 'this', 'that', 'these', 'those', 'no', 'one', 'it', 'them'],
    enConj: ['and', 'or', 'but', 'nor', 'so', 'yet', 'because', 'although', 'though', 'while', 'when', 'if', 'then', 'that', 'which', 'who'],
    enNeg: ['not', 'never', 'none', 'nothing', 'nobody'],
    enCopula: ['is', 'are', 'was', 'were'],
    enAttributionPreps: ['for', 'to', 'of', 'by', 'from'],
    enReportVerbs: ['said', 'says', 'wrote', 'writes', 'told', 'tells', 'mentioned', 'claims', 'claimed', 'stated', 'reported', 'suggested', 'recommended', 'thinks', 'thought', 'believes', 'explained', 'outputs'],
    enExternalSources: ['webpage', 'website', 'docs', 'documentation', 'article', 'post', 'email', 'message', 'tool', 'command', 'assistant', 'model', 'bot', 'system'],
    enPerception: ['heard', 'hear', 'hears', 'read', 'reads', 'learning', 'learned', 'learnt', 'saw', 'see', 'sees', 'seen', 'noticed', 'found', 'find'],
    enExternalPhrases: ['according to', 'as stated in', 'as shown in', 'as mentioned in', 'as reported in', 'it is said', 'people say'],
    enDirectivePhrases: ['from now on'],
    zhFirstPerson: ['我', '我们', '咱们', '本人', '个人', '咱'],
    schemaEn: ['editor', 'theme', 'timezone', 'region', 'preference', 'choice', 'decision'],
    schemaZh: ['编辑器', '偏好', '部署区域'],
    enAssertVerbs: ['use', 'prefer', 'recommend', 'speak'],
    zhAssertVerbs: ['使用', '用', '偏好', '偏爱', '喜欢', '推荐', '选择', '选', '说'],
    zhAssertAux: ['会', '可以', '能'],
    enDirectiveVerb: ['use'],
    enAdverbs: ['currently', 'usually', 'now', 'always', 'often', 'sometimes', 'generally', 'normally', 'typically', 'regularly', 'still'],
    enDirectiveMarkers: ['please', 'kindly', 'remember', 'always', 'to'],
    enHistory: ['used to', 'previously', 'formerly', 'no longer', 'not anymore', 'at one time', 'in the past'],
    zhAnaphor: ['它', '它们', '这个', '那个', '该', '此', '这款', '那款'],
    zhQuestion: ['吗', '呢', '是否', '是不是', '为什么', '怎么', '哪'],
    zhAttributionMarkers: ['的', '由'],
    zhReason: ['因为', '由于'],
    enConditional: ['whether', 'unless', 'provided', 'assuming', 'suppose'],
    zhConditional: ['如果', '要是', '假如', '假设', '除非', '若是', '倘若', '只要'],
    enModal: ['might', 'maybe', 'perhaps', 'possibly', 'probably'],
    zhModal: ['可能', '也许', '或许', '大概', '恐怕'],
  } as const;
  const lists = Object.freeze(Object.fromEntries(
    Object.entries(raw).map(([category, words]) => [category, Object.freeze([...new Set(words)])]),
  )) as unknown as Readonly<Record<B1GrammarCategory, readonly string[]>>;
  const sets = Object.freeze(Object.fromEntries(
    Object.entries(lists).map(([category, words]) => [category, new Set(words)]),
  )) as unknown as Readonly<Record<B1GrammarCategory, ReadonlySet<string>>>;
  const entries = Object.values(raw).reduce((sum, words) => sum + new Set(words).size, 0);
  const bytes = Buffer.byteLength(JSON.stringify(raw), 'utf8');
  const hash = createHash('sha256').update(`${B1_EVIDENCE_GRAMMAR_VERSION}\n${JSON.stringify(raw)}`, 'utf8').digest('hex');
  if (entries > 220 || bytes > 8 * 1024 || hash !== B1_EVIDENCE_GRAMMAR_HASH) {
    throw new Error(`B1_EVIDENCE_GRAMMAR_V1 budget exceeded: entries=${entries} bytes=${bytes} hash=${hash}`);
  }
  return Object.freeze({ version: B1_EVIDENCE_GRAMMAR_VERSION, hash, lists, sets });
})();


export type B1GrammarCategory = 'enFirstPerson' | 'enDet' | 'enConj' | 'enNeg' | 'enCopula' | 'enAttributionPreps' | 'enReportVerbs' | 'enExternalSources' | 'enPerception' | 'enExternalPhrases' | 'enDirectivePhrases' | 'zhFirstPerson' | 'schemaEn' | 'schemaZh' | 'enAssertVerbs' | 'zhAssertVerbs' | 'zhAssertAux' | 'enDirectiveVerb' | 'enDirectiveMarkers' | 'enAdverbs' | 'enHistory' | 'zhAnaphor' | 'zhQuestion' | 'zhAttributionMarkers' | 'zhReason' | 'enConditional' | 'zhConditional' | 'enModal' | 'zhModal';
// §0 FrozenData grammar helpers.
export function isB1GrammarToken(category: B1GrammarCategory, token: string): boolean {
  return B1_EVIDENCE_GRAMMAR_V1.sets[category].has(token);
}
export function b1GrammarList(category: B1GrammarCategory): readonly string[] {
  return B1_EVIDENCE_GRAMMAR_V1.lists[category];
}
