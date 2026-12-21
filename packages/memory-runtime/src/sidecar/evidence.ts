// B1 evidence authority: stable sourceChunkId, metadata validation, strict
// `nfkc-utf16-v1` + independent `unicodeVersion: 15.1.0` quote spans, prompt
// visibility, limits and object/value substring checks.
//
// Pure module: no @mebular/core import; never stores quote plaintext into
// record provenance.

import { createHash } from 'node:crypto';
import {
  B1_NORMALIZATION_UNICODE_VERSION,
  B1_NORMALIZATION_VERSION,
  computeQuoteSpan,
  normalizeB1,
  normalizeB1RuntimeSupported,
  sha256HexUtf8,
  verifyQuoteSpan,
} from './normalization.js';

export const B1_EVIDENCE_VERSION = 1 as const;
export const B1_MAX_EVIDENCE_PER_CANDIDATE = 4 as const;
export const B1_MAX_QUOTE_CODE_POINTS = 512 as const;
export const B1_MAX_QUOTE_UTF8_BYTES = 2048 as const;
export const B1_MAX_EVIDENCE_JSON_BYTES = 4096 as const;
export const B1_MAX_CANDIDATES_PER_BATCH = 20 as const;
export const B1_OPEN_VALID_TO = 9_999_999_999_999 as const;
export const B1_SOURCE_CHUNK_ID_RE = /^c_[0-9a-f]{40}$/u;
export const B1_SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
export const B1_ROLES = Object.freeze(['user', 'assistant', 'tool', 'system'] as const);
export const B1_EVIDENCE_QUOTE_KINDS = Object.freeze(['quote', 'summary'] as const);

export type B1EvidenceRole = 'user' | 'assistant' | 'tool' | 'system';
export type B1QuoteKind = 'quote' | 'summary';

export interface B1SourceChunkInput {
  agentId: string;
  threadId: string;
  messageId: string;
  role: string;
  chunkIndex: number;
  contentHash: string;
}

/** `sourceChunkId = "c_" + sha256(agentId\0threadId\0messageId\0role\0chunkIndex\0contentHash).slice(0,40)`. */
export function computeB1SourceChunkId(input: B1SourceChunkInput): string {
  const material = [
    String(input.agentId ?? ''),
    String(input.threadId ?? ''),
    String(input.messageId ?? ''),
    String(input.role ?? ''),
    String(input.chunkIndex ?? 0),
    String(input.contentHash ?? ''),
  ].join('\u0000');
  return `c_${sha256HexUtf8(material).slice(0, 40)}`;
}

/** Content hash used by sourceChunkId / detail/evidence metadata (raw sha256 hex). */
export function b1ContentHashHex(text: string): string {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

export interface B1EvidenceRef {
  sourceChunkId: string;
  messageId: string;
  role: B1EvidenceRole;
  quote: string;
  quoteKind: B1QuoteKind;
  /** Ignored model-provided fields (stripped before validation). */
  [key: string]: unknown;
}

export interface B1DetailRef {
  detailDomain: string;
  detailKind: string;
  threadId: string;
  chunkIndex: number;
  contentHash: string;
  sourceChunkId: string;
  messageId: string;
  role: B1EvidenceRole;
}

export interface B1EvidenceMeta {
  sourceChunkId: string;
  messageId: string;
  role: B1EvidenceRole;
  at: number;
  chunkIndex: number;
  contentHash: string;
  quoteHash: string | null;
  spanStart: number;
  spanEnd: number;
  quoteLength: number;
  normalizationVersion: typeof B1_NORMALIZATION_VERSION;
  unicodeVersion: typeof B1_NORMALIZATION_UNICODE_VERSION;
  detailRef: B1DetailRef;
  verification: 'verified' | 'summary_only' | 'unverified';
  quoteKind: B1QuoteKind;
}

export interface B1EvidenceChunk {
  id?: string;
  sourceChunkId: string;
  messageId: string;
  role: B1EvidenceRole;
  chunkIndex: number;
  contentHash: string;
  text: string;
  at?: number;
  atValid?: boolean;
  transcriptVisibleChars?: number;
  transcriptTruncated?: boolean;
  detailKind?: string;
  threadId: string;
  agentId: string;
}

export type B1EvidenceResolveReason =
  | 'evidence_missing'
  | 'evidence_chunk_ambiguous'
  | 'evidence_quote_ambiguous'
  | 'evidence_quote_mismatch'
  | 'evidence_value_mismatch'
  | 'evidence_not_in_prompt_visible_range'
  | 'evidence_quote_too_large'
  | 'evidence_payload_too_large'
  | 'evidence_too_many'
  | 'evidence_metadata_invalid'
  | 'evidence_quote_kind_invalid'
  | 'evidence_role_not_allowed'
  | 'evidence_unicode_unsupported'
  | 'skill_requires_user_directive'
  | 'pasted_external_content_untrusted';

export interface B1ResolvedEvidence {
  meta: B1EvidenceMeta;
  chunk: B1EvidenceChunk;
  quote: string;
  atValid: boolean;
  quotedRole: B1EvidenceRole;
  verification: 'verified' | 'summary_only';
  quoteKind: B1QuoteKind;
}

export type B1EvidenceResolution =
  | { ok: true; evidence: B1ResolvedEvidence[] }
  | { ok: false; reason: B1EvidenceResolveReason; evidenceIndex?: number };

export interface B1EvidenceResolveOptions {
  agentId: string;
  threadId: string;
  detailDomain: string;
  runtimeUnicodeSupported?: boolean;
  requireEvidence?: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function unicodeSupported(override: boolean | undefined): boolean {
  return override === undefined ? normalizeB1RuntimeSupported() : override === true;
}

function roleOf(value: unknown): B1EvidenceRole | null {
  return typeof value === 'string' && (B1_ROLES as readonly string[]).includes(value)
    ? value as B1EvidenceRole
    : null;
}

/** Validate chunk metadata and enforce stable sourceChunkId / ambiguity rules. */
export function validateB1ChunkForEvidence(
  chunk: Partial<B1EvidenceChunk> & { text: string },
  context: { agentId: string; threadId: string },
): { ok: true; chunk: B1EvidenceChunk } | { ok: false; reason: B1EvidenceResolveReason } {
  const role = roleOf(chunk.role);
  if (!role) return { ok: false, reason: 'evidence_metadata_invalid' };
  const messageId = chunk.messageId;
  if (typeof messageId !== 'string' || messageId.length === 0) {
    return { ok: false, reason: 'evidence_chunk_ambiguous' };
  }
  const chunkIndex = typeof chunk.chunkIndex === 'number' && Number.isInteger(chunk.chunkIndex) && chunk.chunkIndex >= 0
    ? chunk.chunkIndex
    : 0;
  const contentHash = typeof chunk.contentHash === 'string' && B1_SHA256_HEX_RE.test(chunk.contentHash)
    ? chunk.contentHash
    : b1ContentHashHex(chunk.text);
  const actualHash = b1ContentHashHex(chunk.text);
  if (contentHash !== actualHash) return { ok: false, reason: 'evidence_metadata_invalid' };
  if (typeof chunk.sourceChunkId !== 'string' || !B1_SOURCE_CHUNK_ID_RE.test(chunk.sourceChunkId)) {
    return { ok: false, reason: 'evidence_chunk_ambiguous' };
  }
  const expected = computeB1SourceChunkId({
    agentId: context.agentId,
    threadId: context.threadId,
    messageId,
    role,
    chunkIndex,
    contentHash,
  });
  if (chunk.sourceChunkId !== expected) return { ok: false, reason: 'evidence_chunk_ambiguous' };
  const visible = typeof chunk.transcriptVisibleChars === 'number'
    && Number.isFinite(chunk.transcriptVisibleChars) && chunk.transcriptVisibleChars >= 0
    ? Math.min(Math.floor(chunk.transcriptVisibleChars), chunk.text.length)
    : chunk.text.length;
  return {
    ok: true,
    chunk: {
      ...(typeof chunk.id === 'string' ? { id: chunk.id } : {}),
      sourceChunkId: chunk.sourceChunkId,
      messageId,
      role,
      chunkIndex,
      contentHash,
      text: chunk.text,
      ...(typeof chunk.at === 'number' && Number.isFinite(chunk.at) ? { at: chunk.at } : {}),
      ...(typeof chunk.atValid === 'boolean' ? { atValid: chunk.atValid } : {}),
      transcriptVisibleChars: visible,
      transcriptTruncated: chunk.transcriptTruncated === true,
      ...(typeof chunk.detailKind === 'string' ? { detailKind: chunk.detailKind } : {}),
      threadId: context.threadId,
      agentId: context.agentId,
    },
  };
}

/** Build and validate the batch B1 chunk index; duplicate/ambiguous ids fail closed. */
export function buildB1ChunkIndex(
  chunks: ReadonlyArray<Partial<B1EvidenceChunk> & { text: string }>,
  context: { agentId: string; threadId: string },
): { ok: true; chunks: Map<string, B1EvidenceChunk>; chunkList: B1EvidenceChunk[] }
  | { ok: false; reason: B1EvidenceResolveReason } {
  const map = new Map<string, B1EvidenceChunk>();
  const list: B1EvidenceChunk[] = [];
  for (const raw of chunks) {
    const validated = validateB1ChunkForEvidence(raw, context);
    if (!validated.ok) return validated;
    if (map.has(validated.chunk.sourceChunkId)) {
      return { ok: false, reason: 'evidence_chunk_ambiguous' };
    }
    map.set(validated.chunk.sourceChunkId, validated.chunk);
    list.push(validated.chunk);
  }
  return { ok: true, chunks: map, chunkList: list };
}

/** Detect old messageId-only references that are ambiguous across multi-part chunks. */
export function isMessageIdAmbiguous(
  messageId: unknown,
  role: unknown,
  chunks: readonly B1EvidenceChunk[],
): boolean {
  if (typeof messageId !== 'string' || messageId.length === 0) return false;
  const matches = chunks.filter((chunk) => chunk.messageId === messageId
    && (role === undefined || role === null || chunk.role === role));
  return matches.length !== 1;
}

export function quoteLimitsOk(quote: string): boolean {
  if (typeof quote !== 'string' || quote.length === 0) return false;
  const codePoints = Array.from(quote).length;
  if (codePoints > B1_MAX_QUOTE_CODE_POINTS) return false;
  return Buffer.byteLength(quote, 'utf8') <= B1_MAX_QUOTE_UTF8_BYTES;
}

function codePointCount(value: string): number {
  return Array.from(value).length;
}

/** Strip untrusted model-supplied evidence fields (never trust offsets/role/at/hash). */
export function sanitizeB1EvidenceInput(raw: unknown): {
  evidence: Array<Record<string, unknown>>;
  warnings: string[];
} {
  const warnings: string[] = [];
  if (!Array.isArray(raw)) return { evidence: [], warnings };
  const evidence: Array<Record<string, unknown>> = [];
  for (const entry of raw) {
    if (!isObject(entry)) {
      evidence.push({});
      continue;
    }
    const clean: Record<string, unknown> = {};
    for (const key of ['sourceChunkId', 'messageId', 'quote', 'quoteKind']) {
      if (entry[key] !== undefined) clean[key] = entry[key];
    }
    for (const ignored of ['spanStart', 'spanEnd', 'quoteHash', 'offset', 'at', 'role', 'verification', 'detailRef', 'contentHash', 'chunkIndex', 'sourceId']) {
      if (entry[ignored] !== undefined) warnings.push('untrusted_evidence_field_ignored');
    }
    evidence.push(clean);
  }
  return { evidence, warnings: [...new Set(warnings)] };
}

const B1_THIRD_PARTY_EN_RE = /\b(?:webpage|web\s*page|website|web\s*site|the\s+website|the\s+docs?|documentation|article|the\s+article|post|email|message|tool|tool\s*output|tool_output|command\s*output|assistant|the\s+model|the\s+bot|system)\s+(?:said|says|say|wrote|writes|told|tells|mentioned|mentions|claimed|claims|stated|states|showed|shows|reported|reports|suggested|suggests|recommended|recommends|recommend|output|outputs|thinks|thought)\b/iu;
const B1_EN_REPORT_VERB_SOURCE = 'said|says|say|saying|told|tells|tell|telling|wrote|writes|write|writing|mentioned|mentions|mention|mentioning|claimed|claims|claim|claiming|stated|states|state|stating|reported|reports|report|reporting|suggested|suggests|suggest|suggesting|recommended|recommends|recommend|recommending|explained|explains|explain|explaining|insisted|insists|insist|insisting|thinks|think|thought|thinking|believes|believe|believed|believing|argued|argues|argue|arguing|announced|announces|announce|announcing|confirmed|confirms|confirm|confirming|warned|warns|warn|warning|replied|replies|reply|replying|noted|notes|note|noting|remarked|remarks|remark|commenting|commented|comments|comment|admitted|admits|admit|admitting|denied|denies|deny|denying|promised|promises|promise|promising|acknowledged|acknowledges|acknowledge|acknowledging|prefers?|prefer|preferred|preferring|likes?|like|liked|liking|loves?|love|loved|loving|uses?|use|used|using|wants?|want|wanted|wanting|hates?|hate|hated|hating|favors?|favours?|favor|favour|favoring|favouring|enjoys?|enjoy|enjoyed|enjoying|chooses?|choose|chose|choosing|picks?|pick|picked|picking|endorses?|endorse|endorsed|endorsing|asks?|asked|asking|wonders?|wondered|wondering|curious|unsure|uncertain|questions?|questioned|questioning|doubts?|doubted|doubting';
const B1_EN_REPORT_VERB_SOURCE_BOUNDED = `\\b(?:${B1_EN_REPORT_VERB_SOURCE})\\b`;
const B1_EN_DIRECT_PREFERENCE_VERB_RE = /^(?:uses?|use|used|using|prefers?|prefer|preferred|preferring|likes?|like|liked|liking|loves?|love|loved|loving|wants?|want|wanted|wanting|hates?|hate|hated|hating|favors?|favours?|favor|favour|favoring|favouring|enjoys?|enjoy|enjoyed|enjoying|chooses?|choose|chose|choosing|picks?|pick|picked|picking|endorses?|endorse|endorsed|endorsing|recommends?|recommend|recommended|recommending)$/iu;
const B1_EN_SUBJECT_SOURCE = String.raw`(?!(?:and|but|so|or|because|although|though|while|when|if|then|as|for|yet|however)\b)(?:[A-Za-z\u3400-\u9fff][A-Za-z0-9\u3400-\u9fff'’._-]*(?:\s+[A-Za-z\u3400-\u9fff][A-Za-z0-9\u3400-\u9fff'’._-]*){0,3}|he|she|they|we)`;
const B1_EN_FIRST_PERSON_TOKENS = new Set(['i', 'we', "i'd", "i'm", "i've", "i'll", "we'd", "we're", "we've", "we'll"]);
const B1_EN_PASSIVE_TOKENS = new Set(['was', 'were', 'am', 'is', 'are', 'got', 'get', 'been', 'being', 'be', "i'm", "we're"]);
const B1_EN_FIRST_PERSON_FOLLOW_TOKENS = new Set([
  'have', 'has', 'had', 'having', 'would', 'will', 'can', 'could', 'should', 'shall', 'may', 'might', 'must',
  'do', 'does', 'did', 'done', 'to', 'be', 'been', 'being', 'am', 'is', 'are', 'was', 'were', 'get', 'got',
  'always', 'usually', 'really', 'highly', 'never', 'often', 'sometimes', 'just', 'also', 'still', 'not',
  'so', 'very', 'much', 'already', 'ever', 'once', 'before', 'previously', 'generally', 'typically', 'mostly',
  'normally', 'frequently', 'rarely', 'seldom', 'hardly', 'barely', 'merely', 'only', 'even', 'too', 'either',
  'definitely', 'certainly', 'probably', 'actually', 'genuinely', 'truly', 'honestly', 'personally', 'frankly',
  'simply', 'absolutely', 'totally', 'completely', 'strongly', 'wholeheartedly', 'quite', 'rather', 'pretty',
  'think', 'believe', 'hope', 'want', 'plan', 'wish', 'try', 'need', 'intend', 'expect', 'decide', 'choose',
  'prefer', 'like', 'love', 'hate', 'say', 'tell', 'know', 'feel', 'used',
  'currently', 'mainly', 'now', 'started', 'start', 'decided', 'decide', 'chose', 'choose', 'chosen',
  'keep', 'keeping', 'kept', 'began', 'begin', 'continue', 'continued', 'continuing', 'tend', 'tends', 'tried', 'trying',
  'ended', 'up', 'switched', 'learn', 'learns', 'learned', 'learnt', 'learning', 'how',
]);
const B1_EN_DIRECT_USER_RE = /\b(?:I|i)(?:'d|'m|'ve|'ll)?\s+(?:(?:have|has|had|would|will|can|could|should|always|usually|really|highly|to)\s+)*(?:use|prefer|like|love|want|need|speak|write|work|live|have|recommend|believe|think|say|know)\b/u;
const B1_ZH_DIRECT_USER_RE = /(?:我(?:个人|一直|始终|不|强烈|必须|会|喜欢|使用|用|偏好|擅长|希望|想要|认为|建议|表示|提到|解释|强调|指出|想|说中文|说英文)|我们|请记住|帮我记住|记住以后|以后使用|默认使用)/u;
const B1_ZH_RELATIVE_RE = /(?:妈|妈妈|母亲|父亲|爸|爸爸|朋友|同事|老师|老板|同学|家人|闺蜜|室友|哥哥|姐姐|弟弟|妹妹|老婆|老公|妻子|丈夫|女朋友|男朋友|孩子|医生|教授|邻居|阿姨|叔叔|舅舅|姑姑|爷爷|奶奶|外婆|外公|亲戚|熟人|别人|有人|对方|公司|团队|部门|单位|学校|班级|工程师|经理|主管|总监|旁边|身边|对面|隔壁|对象|爱人|男友|女友|猫|狗|宠物|客户|用户|路人|陌生人|博主|作者|网友|小组|我们组|我组|组的|组里|组内|项目组|群里|朋友圈)/u;
const B1_EN_RELATIVE_RE = /\b(?:my|our)\s+(?:mother|mom|mum|father|dad|parents?|friends?|colleague|coworker|teammate|boss|manager|lead|cto|ceo|founder|wife|husband|partner|brother|sister|teacher|doctor|professor|child|kids?|son|daughter|family|uncle|aunt|cousin|neighbou?r|cat|dog|pet|client|customer|user|people|person|guy|girl|boy|man|woman|someone|somebody|everyone|team|company|org|organization|group|community|author|blogger|reviewer|expert|engineer|developer|designer|architect|director|admin|moderator)\b/iu;
const B1_EN_THIRD_PARTY_POSSESSOR_RE = /^(?:roommate|supervisor|lecturer|department|mentor|advisor|mother|mom|mum|father|dad|parent|friends?|colleague|coworker|teammate|boss|manager|lead|cto|ceo|founder|wife|husband|partner|brother|sister|teacher|doctor|professor|child|kids?|son|daughter|family|uncle|aunt|cousin|neighbou?r|grandma|grandpa|grandmother|grandfather|team|company|org|organization|group|community|client|customer|user|people|person|guy|girl|boy|man|woman|someone|somebody|everyone|author|blogger|reviewer|expert|engineer|developer|designer|architect|director|admin|moderator)$/iu;
// B1 evidence grammar lexicon: closed-class functional tokens only. No open-class
// names, roles, vendors, domains, modifiers, products or verbs belong here.
const B1_EVIDENCE_GRAMMAR_VERSION = 'b1-evidence-grammar-v1' as const;
const B1_EVIDENCE_GRAMMAR_V1 = (() => {
  const raw = {
    enFirstPerson: ['i', 'we', 'me', 'us', 'my', 'our', 'myself', 'ourselves'],
    enAux: ['am', 'is', 'are', 'was', 'were', 'be', 'have', 'has', 'had', 'do', 'does', 'did', 'can', 'could', 'will', 'would', 'should', 'must'],
    enDet: ['the', 'a', 'an', 'this', 'that', 'these', 'those', 'your', 'his', 'her', 'their', 'no'],
    enPrep: ['of', 'in', 'on', 'at', 'to', 'for', 'with', 'by', 'from', 'about', 'as', 'into', 'over', 'under', 'between', 'during', 'before', 'after', 'until', 'without', 'like', 'than'],
    enConj: ['and', 'or', 'but', 'nor', 'so', 'yet', 'because', 'although', 'though', 'while', 'when', 'if', 'then', 'that', 'which', 'who'],
    enNeg: ['not', 'never', 'none', 'nothing', 'nobody'],
    enPoliteness: ['please', 'kindly', 'remember', 'just', 'always', 'now'],
    enTime: ['today', 'tomorrow', 'yesterday', 'tonight', 'currently', 'recently', 'later', 'earlier', 'daily'],
    zhFirstPerson: ['我', '我们', '咱们', '本人', '个人', '咱'],
    zhAux: ['是', '为', '有', '会', '能', '可以', '能够', '要', '需要', '必须', '应该', '愿意', '希望', '想', '想要', '打算', '计划', '准备'],
    zhDet: ['这个', '那个', '这些', '那些', '这种', '那种', '一个', '某个', '任何', '所有', '这', '那'],
    zhPrep: ['在', '于', '以', '按照', '根据', '据', '由', '通过', '因为', '由于', '对于', '关于', '作为', '给', '跟', '向', '对', '和', '与', '将', '把', '被'],
    zhConj: ['和', '与', '及', '或', '或者', '但是', '不过', '而且', '并且', '然后', '所以', '因为', '虽然', '尽管', '如果', '要是', '那么', '同时', '另外', '而', '但', '并', '且', '以及'],
    zhNeg: ['不', '没', '没有', '别', '未', '无', '勿', '非'],
    zhPoliteness: ['请', '请记住', '帮我记住', '记住', '注意', '默认', '以后', '今后', '之后', '务必', '一定', '直接', '以后请', '下次请', '默认使用'],
    zhTime: ['今天', '明天', '昨天', '现在', '刚才', '最近', '后来', '平时', '目前', '如今', '以前', '之前', '过去', '将来', '未来', '曾经', '已经', '一直', '日常'],
  } as const;
  const sets = Object.freeze(Object.fromEntries(
    Object.entries(raw).map(([category, words]) => [category, new Set(words)]),
  )) as unknown as Readonly<Record<B1GrammarCategory, ReadonlySet<string>>>;
  const entries = Object.values(raw).reduce((sum, words) => sum + new Set(words).size, 0);
  const bytes = Buffer.byteLength(JSON.stringify(raw), 'utf8');
  if (entries > 220 || bytes > 8 * 1024) {
    throw new Error(`B1_EVIDENCE_GRAMMAR_V1 budget exceeded: entries=${entries} bytes=${bytes}`);
  }
  return Object.freeze({ version: B1_EVIDENCE_GRAMMAR_VERSION, sets });
})();
type B1GrammarCategory = 'enFirstPerson' | 'enAux' | 'enDet' | 'enPrep' | 'enConj' | 'enNeg' | 'enPoliteness' | 'enTime' | 'zhFirstPerson' | 'zhAux' | 'zhDet' | 'zhPrep' | 'zhConj' | 'zhNeg' | 'zhPoliteness' | 'zhTime';
function isB1GrammarToken(category: B1GrammarCategory, token: string): boolean {
  return B1_EVIDENCE_GRAMMAR_V1.sets[category].has(token);
}

function isEnglishFiniteIrregular(token: string): boolean {
  return /^(?:chose|made|took|gave|went|came|saw|knew|thought|said|told|found|held|kept|left|felt|became|began|ran|brought|bought|caught|taught|built|sent|spent|paid|put|cut|let|set|read|wrote|drove|spoke|broke|rose|grew|threw|drew|flew|blew|showed|wore|tore|swore|bore|sang|drank|swam|rang|sank|shrank|sprang|stood|understood|won|lost|met|sat|slept|fed|led|fled|dealt|meant|heard|had|did)$/u.test(token);
}

function isEnglishFinitePredicateWord(token: string): boolean {
  const lower = token.toLowerCase().replace(/’/gu, "'");
  if (!lower) return false;
  if (isB1GrammarToken('enAux', lower)) return true;
  if (B1_EN_DIRECT_PREFERENCE_VERB_RE.test(lower)) return true;
  if (isEnglishFiniteIrregular(lower)) return true;
  return /^[a-z]{3,}(?:s|ed|ing)$/u.test(lower);
}

function isEnglishTargetStopToken(token: string, first: boolean): boolean {
  const lower = token.toLowerCase();
  if (!lower) return true;
  if (first) return isB1GrammarToken('enAux', lower);
  return isB1GrammarToken('enAux', lower)
    || isB1GrammarToken('enPrep', lower)
    || isB1GrammarToken('enConj', lower)
    || isB1GrammarToken('enDet', lower)
    || isB1GrammarToken('enFirstPerson', lower);
}

function isEnglishStructuralModifierToken(word: string): boolean {
  if (/^[A-Z]{2,4}$/u.test(word)) return true;
  if (/^[A-Za-z][A-Za-z0-9]*(?:\+\+|#)$/u.test(word)) return true;
  return /[a-z]/u.test(word) && /[A-Z]/u.test(word.slice(1));
}


const B1_CONTENT_ATOM_RE = /(?:\p{Script=Latin}[\p{Script=Latin}\p{M}\p{N}'’._-]*|[\p{Extended_Pictographic}\p{So}\p{Sk}\p{Cf}\uFE0F\u200D\p{N}]+|\p{Script=Han}+|(?:(?![\p{Script=Latin}\p{Script=Han}])[\p{L}\p{M}])+)/gu;
function matchB1ContentAtoms(input: string): string[] {
  return input.match(B1_CONTENT_ATOM_RE) ?? [];
}

function normalizeB1PossessiveSpacing(input: string): string {
  return input.replace(/([\p{L}\p{M}\p{N}\p{Extended_Pictographic}\p{S}\p{Cf}])\s*['’]\s*s\b/gu, "$1's");
}

function hasUnsupportedScriptLetter(input: string): boolean {
  for (const ch of input) {
    if (!/\p{L}/u.test(ch)) continue;
    if (/\p{Script=Latin}/u.test(ch) || /\p{Script=Han}/u.test(ch)) continue;
    return true;
  }
  return false;
}

function hasEnglishUnicodePassiveAgent(text: string): boolean {
  const byRe = /(?<![A-Za-z0-9-])by\s+/giu;
  let match: RegExpExecArray | null;
  while ((match = byRe.exec(text)) !== null) {
    const before = text.slice(0, match.index);
    if (!hasEnglishPassiveSelfChoiceBeforePrep(before)) continue;
    const after = text.slice(match.index + match[0].length).trimStart();
    const target = matchB1ContentAtoms(after)[0] ?? '';
    if (!target) continue;
    const lower = target.toLowerCase();
    if (/^(?:me|myself|us|ourselves|i|we|自己|本人|我|我们)$/iu.test(lower)) continue;
    return true;
  }
  return false;
}

function hasEnglishUnicodeEmphaticAgent(s: string): boolean {
  const emphatic = /^it\s+(?:was|is)\s+(.+?)\s+(?:who|that)\b/iu.exec(s);
  if (!emphatic) return false;
  const agent = (emphatic[1] ?? '').trim();
  const tokens = matchB1ContentAtoms(agent);
  if (tokens.length === 0) return false;
  const joined = tokens.join(' ').toLowerCase();
  if (/^(?:me|myself|us|ourselves|i|we|自己|本人|我|我们)$/iu.test(joined)) return false;
  return true;
}

function isEnglishWhatRelativeThirdPartyAttribution(s: string): boolean {
  const match = /\b(?:is|are|was|were)\s+what\s+(.+)$/iu.exec(s);
  if (!match) return false;
  const tail = (match[1] ?? '').trim();
  if (!tail) return false;
  const tokens = matchB1ContentAtoms(tail);
  if (tokens.length < 2) return false;
  const firstLower = (tokens[0] ?? '').toLowerCase();
  if (/^(?:i|we)(?:'m|'ve|'d|'ll)?$/iu.test(firstLower)) return false;
  if ((firstLower === 'my' || firstLower === 'our') && B1_EN_SELF_ATTRIBUTE_START_RE.test(tail)) return false;
  return true;
}

function extractEnglishProperSourceTarget(after: string): string {
  const tokens = after.match(/[A-Za-z][A-Za-z0-9&.'’+-]*/gu) ?? [];
  if (tokens.length === 0) return '';
  if (!/^[A-Z]/u.test(tokens[0] ?? '')) return '';
  const taken: string[] = [];
  for (const token of tokens.slice(0, 4)) {
    if (!/^[A-Z]/u.test(token)) break;
    taken.push(token);
  }
  if (taken.length === 0) return '';
  const firstLower = (taken[0] ?? '').replace(/['’]s$/u, '').toLowerCase();
  if (B1_EN_COMMON_PERSON_NAME_RE.test(firstLower)) return '';
  if (B1_EN_THIRD_PARTY_POSSESSOR_RE.test(firstLower)) return '';
  return taken.join(' ');
}

function isEnglishOriginSourceContext(beforePrep: string): boolean {
  if (!beforePrep.trim()) return false;
  if (!/[A-Za-z]/u.test(beforePrep)) return false;
  if (hasEnglishPassiveSelfChoiceBeforePrep(beforePrep)) return false;
  return true;
}

function isEnglishAttributionPossessionHead(afterPhrase: string): boolean {
  const phrase = afterPhrase.trim().toLowerCase();
  if (!phrase) return false;
  const head = /^[a-z][a-z'’-]*/u.exec(phrase)?.[0] ?? '';
  if (!head) return false;
  // Existing schema/preference nouns (closed B1 context vocabulary).
  if (/^(?:favorite|favourite|opinion|view|belief|claim|statement|words?|perspective|take|recommendation|suggestion|advice|preference|preferences|setup|config|configuration|profile|editor|preferred|go-to)$/u.test(head)) return true;
  // Deverbal decision/attribution nouns by morphology; `session` is ordinary
  // context, and plural product nouns (extensions) do not end in singular -sion.
  if (/^(?!session$)[a-z]+(?:sion|tion|ment|ance|ence)$/u.test(head)) return true;
  // Small closed set of irregular decision/choice nouns without those suffixes.
  return /^(?:choice|design|idea|pick|plan|verdict|call)$/u.test(head);
}
const B1_EN_SELF_ATTRIBUTE_MODIFIER_WORDS = 'own|personal|current|present|secondary|backup|alternate|alternative|previous|prior|custom|absolute|favorite|favourite|preferred|primary|main|top|new|old|original|latest|recent|last|next|first|second|third|daily|everyday|usual|normal|regular|standard|default|work|working|professional|code|coding|development|learning|writing|editing|programming|study|school|home|office|mobile|desktop|better|best|ideal|perfect|other|another|final|initial|existing|future|planned|selected|chosen|go-to|travel|research|open|source|open-source|all-time|long-time|text|linux|windows|macos|macbook|ubuntu|debian|fedora|arch|vim|neovim|emacs|python|typescript|javascript|rust|golang|java|kotlin|swift|ruby|php|react|vue|svelte|node|deno|bun|pnpm|npm|yarn|homebrew|nixos|data|science|design|art|music|audio|video|photo|photography|fashion|finance|fitness|health|medical|legal|academic|security|network|cloud|web|software|hardware|practice|project|teamwork|portable|experimental|temporary|offline|online|gaming|trusty|chatgpt|github|gitlab|docker|kubernetes|notion|slack|discord|figma|obsidian|chrome|firefox|safari|edge|simple|basic|advanced|modern|smart|compact|durable|stable|fast|quick|efficient|effective|reliable|secure|private|public|creative|technical|scientific|permanent|remote|local|cloud-based|closed-source|short-term|long-term|full-time|part-time|dedicated|separate|shared|spare|extra|additional|ultimate|lightweight|minimal|fancy|high-end|low-end|high-quality|low-cost|budget|premium|standard|regular|primary|secondary|favored|preferred|trusted|proven|tested|latest|newest|new|recent|previous|prior|original|initial|default|usual|normal|daily|everyday|weekend|weekday|workday|morning|evening|night|travel|gaming|photography|reading|writing|editing|cooking|learning|study|school|college|university|office|business|home|personal|professional|casual|formal|simple|code|coding|development|programming|design|data|science|math|physics|chemistry|biology|history|language|text|word|spreadsheet|email|browser|terminal|mobile|desktop|laptop|tablet|phone|linux|windows|macos|macbook|chatgpt|dev|web|backend|frontend|go|deep|side|hobby|pet|day-to-day|daily-driver|vscode|markdown|thesis|ml|ai|analysis|notebook|student|freelance|side-project|work-from-home|front-end|back-end';
const B1_EN_SELF_ATTRIBUTE_MODIFIER_TOKEN = `(?:${B1_EN_SELF_ATTRIBUTE_MODIFIER_WORDS}|[A-Z]{2,4}|(?=[A-Za-z0-9]*[a-z])[A-Za-z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*|[A-Za-z][A-Za-z0-9]*(?:\\+\\+|#))`;
const B1_EN_SELF_ATTRIBUTE_MODIFIER_SOURCE = `(?:${B1_EN_SELF_ATTRIBUTE_MODIFIER_TOKEN}\\s+)`;
const B1_EN_SELF_ATTRIBUTE_MODIFIER_PREFIX = `(?:${B1_EN_SELF_ATTRIBUTE_MODIFIER_SOURCE}){0,4}`;
const B1_EN_SELF_ATTRIBUTE_BASE_NOUN_SOURCE = 'preference|preferences|setup|config|configuration|settings?|profile|opinion|view|choice|default|editor|favou?rite(?:\\s+editor)?|preferred(?:\\s+editor)?|go-to(?:\\s+editor)?|timezone|region|language|theme|package\\s+manager|budget|environment|workflow|system|machine|computer|laptop|phone|keyboard|terminal|shell|ide|browser|framework|database|os|operating\\s+system|goal|plan|project|routine|style|habits?';
const B1_EN_SELF_ATTRIBUTE_NOUN_SOURCE = `${B1_EN_SELF_ATTRIBUTE_MODIFIER_PREFIX}(?:${B1_EN_SELF_ATTRIBUTE_BASE_NOUN_SOURCE})`;
const B1_EN_SELF_ATTRIBUTE_START_RE = new RegExp(`^(?:my|our)\\s+(?:${B1_EN_SELF_ATTRIBUTE_NOUN_SOURCE})\\b`, 'iu');
const B1_EN_SELF_ATTRIBUTE_CLAUSE_RE = new RegExp(`^(?:my|our)\\s+(?:${B1_EN_SELF_ATTRIBUTE_NOUN_SOURCE})(?:\\s+(?:is|are|was|were)(?:\\s+(?:using|to\\s+use|preferring|to\\s+prefer|liking|to\\s+like|loving|to\\s+love|choosing|to\\s+choose|picking|to\\s+pick|working\\s+with))?)?\\s*$`, 'iu');
const B1_EN_SELF_ATTRIBUTE_PREFIX_RE = new RegExp(`^(?:my|our)\\s+(?:${B1_EN_SELF_ATTRIBUTE_NOUN_SOURCE})`, 'iu');
const B1_EN_SELF_ATTRIBUTE_PHRASE_RE = new RegExp(`\\b(?:my|our)\\s+(?:${B1_EN_SELF_ATTRIBUTE_NOUN_SOURCE})\\b`, 'iu');
const B1_EN_LEADING_FRAME_RE = /^(?:(?:and|but|so|or|also|then|usually|typically|normally|generally|currently|mainly|mostly|now|always|often|sometimes|personally|honestly|frankly|to be honest|for me|in my opinion|in my view|in my experience|from my perspective|most of the time|on my side|every\s+day|everyday|daily|these\s+days|right\s+now|for\s+now|at\s+work|at\s+home|at\s+the\s+office|in\s+the\s+office|on\s+my\s+(?:laptop|computer|machine|phone|desktop|pc|workstation)|for\s+(?:coding|programming|work|development|writing|editing)|as\s+an?\s+[a-z][a-z-]*(?:\s+(?!i\b|we\b|my\b|our\b)[a-z][a-z-]*)?)\b[\s,]*)+/iu;
const B1_EN_DIRECT_USER_START_RE = /^(?:i|we)(?:'m|'ve|'d|'ll)?(?:\s|$)/iu;
const B1_EN_COGNITION_FRAME_RE = /^(?:i|we)(?:'m|'ve|'d|'ll)?\s+(?:(?:have|has|had|having|would|will|can|could|should|shall|may|might|must|always|usually|really|highly|never|often|sometimes|just|also|still|actually|genuinely|truly|personally|firmly|strongly|honestly|frankly|simply|absolutely|totally|completely|generally|typically|normally|currently|mainly|mostly|now)\s+)*(?:think|thinks|thought|thinking|believe|believes|believed|believing|know|knows|knew|known|heard|hear|hears|hearing|saw|see|sees|seeing|seen|feel|feels|felt|guess|guesses|guessed|suppose|supposes|supposed|imagine|imagines|imagined|notice|notices|noticed|realize|realizes|realized|remember|remembers|remembered|forget|forgot|understand|understands|understood|assume|assumes|assumed|expect|expects|expected|suspect|suspects|suspected|doubt|doubts|doubted|say|says|said|tell|tells|told|wonder|wonders|wondered|ask|asks|asked|read|reads|reading|learn|learns|learned|learnt)\b(?:\s+that)?\s*/iu;
const B1_EN_HEARSAY_MODIFIER_TOKENS = new Set([
  'have', 'has', 'had', 'having', 'would', 'will', 'can', 'could', 'should', 'shall', 'may', 'might', 'must',
  'do', 'does', 'did', 'not', 'no', 'never', 'ever', 'just', 'now', 'already', 'only', 'merely', 'even', 'also',
  'still', 'once', 'before', 'previously', 'recently', 'somewhere', 'always', 'usually', 'often', 'sometimes',
  'normally', 'generally', 'actually', 'really', 'quite', 'rather', 'almost', 'nearly', 'hardly', 'barely',
  'simply', 'totally', 'completely', 'absolutely', 'probably', 'possibly', 'certainly', 'to', 'been', 'being',
  'be', 'was', 'were', 'am', 'is', 'are', 'get', 'gets', 'got', 'getting', 'gotten',
]);
const B1_EN_HEARSAY_ACQUISITION_TOKENS = new Set(['got', 'get', 'gets', 'getting', 'gotten', 'came', 'come', 'comes', 'coming']);
const B1_EN_HEARSAY_DIRECT_TOKENS = new Set([
  'heard', 'hear', 'hears', 'hearing', 'read', 'reads', 'reading', 'learned', 'learn', 'learns', 'learning', 'learnt',
  'saw', 'see', 'sees', 'seeing', 'seen', 'notice', 'notices', 'noticed', 'noticing', 'find', 'finds', 'found', 'finding',
]);
const B1_EN_HEARSAY_ACQUISITION_TARGETS = new Set([
  'hear', 'hears', 'hearing', 'heard', 'read', 'reads', 'reading', 'learn', 'learns', 'learning', 'learned', 'learnt',
  'know', 'knows', 'knowing', 'knew', 'known',
]);
const B1_EN_PASSIVE_AUX_TOKENS = new Set(['was', 'were', 'am', 'is', 'are', 'got', 'get', 'gets', 'been', 'being', 'be']);

function hasEnglishHearsayClause(text: string): boolean {
  const tokens = (normalizeB1(text).toLowerCase().match(/[a-z][a-z'’-]*/gu) ?? [])
    .map((token) => token.replace(/’/gu, "'"));
  for (let index = 0; index < tokens.length; index += 1) {
    if (!B1_EN_FIRST_PERSON_TOKENS.has(tokens[index]!)) continue;
    let cursor = index + 1;
    while (cursor < tokens.length) {
      const token = tokens[cursor]!;
      const next = tokens[cursor + 1] ?? '';
      if (B1_EN_PASSIVE_AUX_TOKENS.has(token) && (next === 'told' || next === 'informed')) return true;
      if (B1_EN_HEARSAY_ACQUISITION_TOKENS.has(token)) {
        let lookahead = cursor + 1;
        if (tokens[lookahead] === 'to') lookahead += 1;
        if (lookahead < tokens.length && B1_EN_HEARSAY_ACQUISITION_TARGETS.has(tokens[lookahead]!)) return true;
      }
      if (B1_EN_HEARSAY_DIRECT_TOKENS.has(token)) return true;
      if (B1_EN_HEARSAY_MODIFIER_TOKENS.has(token) || (token.length > 2 && token.endsWith('ly'))) {
        cursor += 1;
        continue;
      }
      break;
    }
  }
  return false;
}
const B1_EN_NON_OWNER_TARGET_RE = /^(?:(?:a|an|the)\s+)?(?:editor|language|theme|timezone|region|preference|preferences|setup|config|configuration|settings?|profile|default|choice|favou?rite|favourite|style|workflow|environment|work|coding|programming|development|writing|editing|reading|emails?|email|personal(?:\s+use)?|office|study|school|gaming|design|travel|daily(?:\s+use)?|general(?:\s+use)?|everyday(?:\s+use)?|productivity|communication|business|home|learning|research|notes|tasks?|projects?|jobs?|needs?|taste|habits?|routine|machine|computer|laptop|phone|browser|framework|database|system|device|use|hobbies|personalization|accessibility|security|privacy|storage|sync|interests?|comfort|convenience|fun|speed|performance|quality)$/iu;
const B1_ZH_EVALUATIVE_OWNER_RE = /^(?:正确|明智|错误|合理|好|坏|最佳|最好|很棒|不错|成功|伟大|合适|恰当|有效|有益|必要|重要|难得|幸运|正常|自然|必然|当然|真实|极好|很好|唯一|最终|共同|理性|聪明|愚蠢|良好|极佳|优秀|完美|理想|安全|方便|实用|高效|省心|划算|值得|勇敢|大胆|谨慎|不错|极好)$/u;
const B1_EN_THIRD_PERSON_PRONOUN_TOKENS = new Set(['he', 'she', 'they', 'him', 'her', 'them', 'his', 'their', 'hers', 'theirs', 'you', 'your', 'yours']);
const B1_EN_PREDICATE_AFTER_SUBJECT_RE = /^(?:is|are|was|were|am|has|have|had|uses?|used|using|prefers?|preferred|preferring|likes?|liked|loving|loves?|wants?|wanted|hates?|recommends?|recommended|enjoys?|favors?|favours?|chooses?|picks?|works?|runs?|teaches?|swears?|adores?|adores?|favors?|advocates?|bought|buys?|said|says|told|tells?|thinks?|thought|believes?|believed|knows?|knew|heard|hears?|reads?|reading|learns?|learned|learnt|notices?|noticed|saw|sees?|feels?|felt|wonders?|wondered|asks?|asked|explains?|explained|claims?|claimed|argues?|argued|announces?|announced|confirms?|confirmed|admits?|admitted|promises?|promised|can|could|will|would|should|must|may|might|does|did)$/iu;
const B1_EN_ALLOWED_SUBJECT_NOUN_RE = /^(?:editor|editors|language|theme|timezone|region|setup|config|configuration|preference|preferences|profile|opinion|view|choice|default|workflow|environment|system|machine|computer|laptop|phone|keyboard|terminal|shell|ide|browser|framework|database|os|goal|plan|project|routine|style|habit|habits|work|use|feature|tool|app|software|option|thing|it|this|that|there|these|those|one)$/iu;
const B1_EN_ALLOWED_PROPER_TOKENS = new Set(['vs', 'vscode', 'code', 'vim', 'neovim', 'emacs', 'cursor', 'zed', 'jetbrains', 'intellij', 'pycharm', 'webstorm', 'github', 'gitlab', 'docker', 'kubernetes', 'linux', 'windows', 'macos', 'ios', 'android', 'chrome', 'firefox', 'safari', 'edge', 'notion', 'slack', 'discord', 'figma', 'obsidian', 'sublime', 'atom', 'clion', 'rider', 'goland', 'rubymine', 'datagrip', 'phpstorm', 'rustrover', 'wezterm', 'alacritty', 'kitty', 'ghostty', 'tmux', 'fish', 'zsh', 'bash', 'powershell', 'python', 'typescript', 'javascript', 'rust', 'go', 'java', 'kotlin', 'swift', 'ruby', 'php', 'react', 'vue', 'svelte', 'next', 'node', 'deno', 'bun', 'pnpm', 'npm', 'yarn', 'homebrew', 'nixos', 'ubuntu', 'debian', 'fedora', 'arch']);
const B1_EN_CLAUSE_SPLIT_RE = /[.!?;,\n]|\b(?:and|but|so|or|because|although|though|while|when|then|yet|since)\b/giu;
const B1_ZH_CLAUSE_SPLIT_RE = /[，,。；;！？!?\n]|因为|但是|不过|而且|并且|然后|所以|同时|另外|(?<!不)但|(?<![没不])并/gu;
const B1_ZH_HEARSAY_SOURCE_RE = /(?:看到|读到|听说|听到|了解到|得知|获知|看见|看过|读过|获悉|据说)/u;
const B1_ALLOWED_LABEL_RE = /^(?:请记住|记住|注意|提示|说明|备注|例如|比如|举例|总之|综上|总的来说|老实说|简单来说|严格来说|客观地说|说实话|默认|偏好|我的偏好|配置|我的配置|设置|我的设置|个人偏好|个人配置|编辑?器|语言|主题|区域|地区|时区|editor|language|theme|region|timezone|note|warning|tip|default|preference|preferences|setup|config|configuration|profile|settings?|my preference|my preferences|my setup|my config|my configuration|my view|my opinion|my favorite|my favourite|favou?rite\s+editor|personally|in my opinion|in my view|from my perspective|在我看来|依我看)$/iu;
const B1_EN_SUBJECTLESS_DIRECT_RE = /^(?:monthly\s+budget|budget|timezone|region|deploy\s+region|best\s+editor|preferred\s+editor|favou?rite\s+editor|editor|language|theme|package\s+manager|default|preference|setup|config|configuration|note)\b/iu;
const B1_ZH_SELF_ATTRIBUTE_ALLOWED_MODIFIERS = '最终|个人|自己|首选|首要|核心|标准|专业|代码|常用|默认|主要|主力|当前|目前|平时|日常|工作|学习|开发|编程|写作|备用|次要|第一|第二|第三|首个|新|旧|最|偏好|旅行|旅游|出行|开源|游戏|摄影|研究|科研|学术|艺术|音乐|视频|影视|阅读|办公|设计|数据|网络|软件|硬件|安全|财务|金融|健康|运动|健身|时尚|烹饪|桌面|移动|云端|本地|文本|文字|私人|便携|临时|实验|试验|离线|在线|轻量|极简|简约|简单|简洁|精简|绿色|免费|付费|高级|基础|自定义|远程|商用|美观|舒适|稳定|快速|方便|轻巧|紧凑|耐用|现代|智能|个性|专属|通用|高效|普通|高颜值|高分辨率|高配|低配|轻便|实用|省心|优雅|大气|漂亮|好看|干净|清爽|安全|可靠|工作用|学习用|办公用|游戏用|旅行用|机器|深度|前端|后端|前端开发|后端开发|副业|业余|大学|测试|演示|轻量级|跨平台|论文|论文写作|算法|中文|英文|高效率|效率|高清|高清屏|笔记本|台式|专业';
const B1_ZH_SELF_ATTRIBUTE_MODIFIER_TOKEN = `(?:${B1_ZH_SELF_ATTRIBUTE_ALLOWED_MODIFIERS})`;
const B1_ZH_SELF_ATTRIBUTE_MODIFIER_SOURCE = `(?:${B1_ZH_SELF_ATTRIBUTE_MODIFIER_TOKEN})`;
const B1_ZH_SELF_ATTRIBUTE_NOUN_SOURCE = `(?:${B1_ZH_SELF_ATTRIBUTE_MODIFIER_SOURCE}){0,4}(?:偏好设置|偏好|配置|设置|选择|建议|意见|看法|观点|想法|理解|解释|强调|说明|计划|要求|需求|最爱|喜好|习惯|原则|风格|模式|环境|系统|设备|电脑|手机|键盘|输入法|字体|颜色|主题|语言|工具|编辑器|ide|框架|数据库|浏览器|操作系统|时区|地区|区域|部署区域|部署地区|部署环境|部署目标|部署平台|位置|地址|端口|名字|昵称|邮箱|手机号|预算|目标|角色|身份|职业|工作|项目|日常|规则|标准|方式|方法|流程|问题|答案|决定|结论|态度|立场|记录|经验|观察|了解)`;
const B1_ZH_SELF_ATTRIBUTE_PHRASE_RE = new RegExp(`^的(?:${B1_ZH_SELF_ATTRIBUTE_NOUN_SOURCE})`, 'u');
const B1_ZH_DIRECT_CONTINUATION_RE = new RegExp(`^(?:个人|自己|一直|始终|平时|通常|一般|日常|现在|目前|主要|也|都|不|没|没有|很|最|比较|非常|特别|真的|确实|其实|当然|还是|更|挺|蛮|超|十分|相当|总是|经常|常常|时常|向来|一向|从未|从来不|从不|偶尔|有时|有时候|每天|天天|已经|曾经|曾|早就|早已|刚|刚刚|才|又|还|再|只|仅仅|就|强烈|必须|务必|一定|会|可以|能|能够|愿意|希望|想要|想|认为|以为|觉得|发现|知道|明白|懂得|清楚|记得|忘记|相信|怀疑|担心|期待|打算|计划|准备|决定|选择|选|推荐|支持|喜欢|爱|讨厌|受不了|习惯|默认|常用|最爱|需要|要|使用|用|偏好|偏爱|擅长|表示|提到|提过|解释|强调|指出|说|讲|告诉|问|回答|建议|承认|宣布|声称|表明|说明|透露|回复|谈到|写过|写着|坦白|实话|老实|简单|客观|严格|确保|保证|承诺|要求|规定|提醒|补充|确认|试过|尝试|学|学习|从事|做|干|搞|写|读|中文|英文|英语|工作|生活|住|在|有|是|部署|的(?:${B1_ZH_SELF_ATTRIBUTE_NOUN_SOURCE}))`, 'u');
const B1_ZH_LEADING_FRAME_RE = /^(?:(?:但|不过|其实|所以|而|并且|而且|另外|同时|总的来说|总之|老实说|坦白说|简单来说|严格来说|客观地说|说实话|一般情况(?:下)?|大多数时候|大多数时间|很多时候|多数时候|日常生活中|平时|一般|通常|日常|每天早上|每天晚上|每天|天天|在家|在家里|在公司|在办公室|在学校|在单位|工作中|工作上|生活上|写代码(?:时|的时候)?|电脑上|电脑里|机器上|系统里|手机上|请记住|帮我记住|记住|注意|以后|今后|之后|默认|请|必须|可以|应该|应当|最好|直接|务必|一定要)[，,\s]*)*/u;
const B1_ZH_DIRECT_PREDICATE_START_RE = /^(?:使用|用|偏好|偏爱|喜欢|推荐|选择|选|采用|坚持|保持|部署到?|配置|设置|设为|放在|位于|住在|生活|工作|运行|安装|调成|改成|改为|开启|关闭|用的是|用着|选的是|设置为|默认使用|默认用)/u;
const B1_ZH_TOPIC_CONFIG_START_RE = /^(?:编辑器|主题|语言|工具|配置|设置|默认|电脑|电脑上|工作上|工作里|写代码(?:时)?|日常|生活上|系统|环境|浏览器|数据库|框架|时区|地区|区域|端口|预算)(?:上|里|中|时|情况下)?\s*(?:(?:我|我们|咱们|本人|个人)(?:个人|自己)?\s*)?(?:用的是|用着|选的是|使用|用|选|选择|是|偏好|喜欢|推荐|设为|设置为|调成|改成|改为|放在|位于|住在|工作|生活|部署到?)/u;
const B1_ZH_ADVERB_PREFIX_RE = /^(?:个人|自己|一直|始终|平时|通常|一般|日常|现在|目前|也|都|不|没|没有|很|最|比较|非常|特别|真的|确实|其实|当然|还是|更|挺|蛮|超|十分|相当|总是|经常|常常|时常|向来|一向|从未|从来不|从不|偶尔|有时|有时候|每天|天天|已经|曾经|曾|早就|早已|刚|刚刚|才|又|还|再|只|仅仅|就|强烈|必须|务必|一定|会|可以|能|能够|愿意|希望|想要|想|打算|计划|准备)(?:[\s，,]*)?/u;
const B1_ZH_COMPLEMENT_FRAME_RE = /^(?:的(?:意思|看法|观点|意见|建议|想法)(?:(?:就)?是|为)?|(?:觉得|认为|知道|猜|相信|听说|感觉|发现|意识到|记得|忘记|忘了|以为|看(?:到)?(?!来)|表示|说(?:过|道)?|讲|建议|解释(?:一下|一遍|下)?|强调(?:一下|一遍|下)?|指出|提到(?:过|一下)?|坦白(?:说)?|老实(?:说)?|简单(?:来说|说)?|严格(?:来说|说)?|客观(?:地说|说)?|告诉(?:我)?|问|回答|承认|宣布|声称|表明|说明|透露|回复|谈到|写过|写着|确认|补充|提醒|保证|确保|承诺|要求|规定))/u;
const B1_CLAUSE_BOUNDARY_RE = /[.!?;:,\n\r。！？；，：]|\b(?:and|but|so|or|because|although|though|while|when|then|yet)\b|但是|不过|而且|并且|然后|所以|因为|同时|另外|(?<!不)但|(?<![没不])并/giu;
// Chinese reporting verbs: subject and verb may be separated by spaces,
// punctuation or a newline (including 称/讲/道/说). Lexical words
// 说唱/演说/说明/演讲/讲座/说笑/知道/对称 etc are excluded so direct phrases
// such as 我说中文/我喜欢说唱/演说 stay direct.
const B1_REPORTED_SPEECH_ZH_RE = /(?:^|[\s，,。；;：:！？!?（(])([^\s，,。；;：:！？!?（(]+?)\s*[，,：:；;、]?\s*((?:(?<![小传听据假按再演])说(?!来|明|法|话|服|起|到|唱|谎|笑)|(?<![演听主])讲(?![座演课义师解])|(?<![对名简职堪])称(?!呼|号|谓|为|作|道|赞|霸|快|心|意)|(?<![知味街报频管赤公铁难一正厚])道(?!理|歉|路|德|具|士|别|谢)|声称|宣称|表示|提到|提过|认为|建议|写道|写着|指出|告诉我|跟我说|解释|强调|透露|回复|谈到|讲过|想说|觉得|认定|主张|以为|判断|推测))/gu;
const B1_REPORTED_QUOTE_EN_RE = /\b(?:said|says|wrote|writes|claimed|claims|stated|states|told|mentions?|mentioned)\b\s*[,:\s]*["“'‘「『]/iu;
const B1_REPORTED_QUOTE_ZH_RE = /(?:说|称|道|表示)[:：，,\s]*[“"「『']/u;
const B1_ACCORDING_RE = /\baccording to\b|\bper\s+(?:the\s+)?(?:webpage|website|web\s*page|web\s*site|docs?|documentation|article|email|message|tool)\b|\bas\s+(?:stated|shown|mentioned|reported)\s+(?:in|by|on)\b|\bit\s+is\s+said\b|\bpeople\s+say\b/iu;
const B1_TOOL_OUTPUT_RE = /\btool[_ ]?(?:output|result)s?\b|\bcommand\s+output\b|<tool\b|\[tool\b/iu;
const B1_THIRD_PARTY_ZH_RE = /(?:网页|网站|页面|文档|文章|帖子|邮件|消息|工具输出|命令输出|工具|命令|系统|助手|模型|机器人|接口|输出)(?:说|表示|显示|提到|认为|建议|写道|写着|输出|报告|称|指出)|(?:据|根据|按照).{0,24}(?:网页|网站|页面|文档|文章|报告|工具|他|她)|以下(?:为|是)?(?:引用|转述|粘贴|复制)|(?:引用|转述|粘贴|复制)(?:如下|以下|内容)?[:：]/iu;
const B1_WRAPPED_QUOTE_RE = /^["“'‘「『].*["”'’」』]$/su;
const B1_THIRD_PERSON_CLAUSE_EN_RE = /(?:^|[.!?。！？\n]\s*)(?:he|she|they|someone|somebody|everyone|people|others?|the\s+user|a\s+user|my\s+(?:friend|colleague|boss|coworker|teammate|wife|husband|partner|mom|dad))\s+(?:is|are|was|were|has|have|had|uses?|likes?|prefers?|wants?|loves?|hates?|speaks?|works?|lives?|thinks?|says?|said|wrote|writes)\b/iu;
const B1_THIRD_PERSON_CLAUSE_ZH_RE = /(?:^|[。！？\n]\s*)(?:他|她|他们|她们|别人|有人|大家|用户|朋友|同事|老板)\s*(?:是|有|喜欢|用|使用|偏好|说|认为|希望|想要|住在|工作|支持|反对)/u;
const B1_WORD_TOKEN_RE = /[\p{L}\p{M}][\p{L}\p{M}\p{N}'’._-]*/gu;
const B1_ZH_STATE_VERB_RE_SOURCE = String.raw`使用|喜欢|偏好|偏爱|常用|最爱|讨厌|想要|(?<![好实通作费耐适日管习应利使常备])用(?!来|处|途|法)`;

function hasPriorDirectUserClause(text: string): boolean {
  return B1_EN_DIRECT_USER_RE.test(text)
    || B1_ZH_DIRECT_USER_RE.test(text)
    || /(?:请记住|帮我记住|记住以后|以后使用|默认使用)/u.test(text);
}

function containsAssertedValue(text: string, assertedValue: string | undefined): boolean {
  if (typeof assertedValue !== 'string' || assertedValue.trim().length === 0) return false;
  const normalizedText = normalizeB1(text).toLowerCase();
  const normalizedValue = normalizeB1(assertedValue).toLowerCase();
  return normalizedValue.length > 0 && normalizedText.includes(normalizedValue);
}

function englishSubjectTokensBefore(text: string, index: number): string[] {
  const before = text.slice(0, index);
  const boundaryRe = /(?:[.!?;:\n,]|\b(?:and|but|so|because|although|though|while|when|if|then)\b)/giu;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = boundaryRe.exec(before)) !== null) {
    last = match.index + match[0].length;
    if (boundaryRe.lastIndex === match.index) boundaryRe.lastIndex += 1;
  }
  return before.slice(last).match(B1_WORD_TOKEN_RE) ?? [];
}

function englishClauseSegmentBefore(text: string, index: number): string {
  const before = text.slice(0, index);
  const boundaryRe = /(?:[.!?;:\n,]|\b(?:and|but|so|because|although|though|while|when|if|then)\b)/giu;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = boundaryRe.exec(before)) !== null) {
    last = match.index + match[0].length;
    if (boundaryRe.lastIndex === match.index) boundaryRe.lastIndex += 1;
  }
  return before.slice(last);
}

function isEnglishFirstPersonActive(tokens: readonly string[], verb = ''): boolean {
  const normalized = tokens.map((token) => token.toLowerCase().replace(/’/gu, "'"));
  let lastFirstPerson = -1;
  for (let index = 0; index < normalized.length; index += 1) {
    if (B1_EN_FIRST_PERSON_TOKENS.has(normalized[index]!)) lastFirstPerson = index;
  }
  if (lastFirstPerson < 0) return false;
  if (!verb.endsWith('ing') && normalized.slice(lastFirstPerson).some((token) => B1_EN_PASSIVE_TOKENS.has(token))) return false;
  for (let index = lastFirstPerson + 1; index < normalized.length; index += 1) {
    const token = normalized[index]!;
    if (!B1_EN_FIRST_PERSON_FOLLOW_TOKENS.has(token) && !/^[a-z]+n't$/u.test(token)) return false;
  }
  return true;
}

function stripZhLeadingFrames(text: string): string {
  const s = text.trimStart();
  const re = new RegExp(B1_ZH_LEADING_FRAME_RE.source, 'u');
  const match = re.exec(s);
  if (!match || match[0].length === 0) return s;
  return s.slice(match[0].length);
}

function stripZhLeadingAdverbs(text: string): string {
  let rest = text;
  while (rest.length > 0) {
    const match = B1_ZH_ADVERB_PREFIX_RE.exec(rest);
    if (!match || match[0].length === 0) break;
    rest = rest.slice(match[0].length);
  }
  return rest.trimStart();
}

function isDirectZhClauseCore(text: string, depth = 0): boolean {
  if (depth > 5) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  const stripped = stripZhLeadingFrames(trimmed).trim();
  if (!stripped) return true;
  if (isDirectZhFirstPersonSubjectText(stripped, depth + 1)) return true;
  if (B1_ZH_DIRECT_PREDICATE_START_RE.test(stripped)) return true;
  if (B1_ZH_TOPIC_CONFIG_START_RE.test(stripped)) return true;
  return false;
}

function isDirectZhClauseStart(text: string): boolean {
  return isDirectZhClauseCore(text, 0);
}

function isDirectZhFirstPersonSubjectText(text: string, depth = 0): boolean {
  if (depth > 5) return false;
  const trimmedText = text.trim();
  if (!trimmedText) return false;
  const frameStripped = stripZhLeadingFrames(trimmedText).trim();
  if (!frameStripped) return false;
  const s = frameStripped;
  const match = /^(?:我个人|我本人|我们|咱们|本人|个人|我|咱)/u.exec(s);
  if (!match) return false;
  const rest = s.slice(match[0].length);
  if (rest.length === 0 || rest === '的') return true;
  const directAddr1 = /^(?:告诉|通知|提醒|问)([^，,。；;：:！？!?\n]{1,16}?)(我(?:个人|本人|们)?|咱们|本人|个人|咱)(.*)$/u.exec(rest);
  if (directAddr1) {
    const comp = `${directAddr1[2] ?? ''}${directAddr1[3] ?? ''}`;
    return isDirectZhClauseCore(comp, depth + 1);
  }
  const directAddr2 = /^(?:对|跟|向|给|和)([^，,。；;：:！？!?\n]{1,16}?)(?:说|讲|表示|解释|告诉|问)(.*)$/u.exec(rest);
  if (directAddr2) {
    const comp = (directAddr2[2] ?? '').trim();
    if (!comp) return true;
    return isDirectZhClauseCore(comp, depth + 1);
  }
  if (/^(?:对|跟|向|给|和)[^，,。；;：:！？!?\n]{1,16}$/u.test(rest)) return true;
  const compound = /^(?:和|跟|与|同)[^，,。；;：:！？!?\n]{1,24}?(?:都|也|一起|共同|一块儿?|同时|均)(.*)$/u.exec(rest);
  if (compound) {
    const tail = (compound[1] ?? '').trim();
    if (!tail) return true;
    return B1_ZH_DIRECT_CONTINUATION_RE.test(tail)
      || isDirectZhFirstPersonSubjectText(tail, depth + 1)
      || isDirectZhClauseCore(tail, depth + 1);
  }
  if (rest.startsWith('的')) {
    const poss = B1_ZH_COMPLEMENT_FRAME_RE.exec(rest);
    if (poss && poss[0].startsWith('的')) {
      const after = rest.slice(poss[0].length).trim();
      if (!after) return true;
      return isDirectZhClauseCore(after, depth + 1);
    }
    const selfAttr = B1_ZH_SELF_ATTRIBUTE_PHRASE_RE.exec(rest);
    if (selfAttr) {
      let after = rest.slice(selfAttr[0].length).trim();
      if (!after) return true;
      const copula = /^(?:就是|是|为)\s*/u.exec(after);
      if (copula) {
        after = after.slice(copula[0].length).trim();
        if (!after) return true;
        if (isDirectZhFirstPersonSubjectText(after, depth + 1)) return true;
        if (isDirectZhClauseCore(after, depth + 1)) return true;
        if (/^[\dA-Za-z]/u.test(after)) {
          const latinLead = /^[A-Za-z0-9][A-Za-z0-9._'’+-]*(?:\s+[A-Z0-9][A-Za-z0-9._'’+-]*)*/u.exec(after);
          const remainder = (latinLead ? after.slice(latinLead[0].length) : after).trim();
          const firstLatin = /^[A-Za-z0-9][A-Za-z0-9._'’+-]*/u.exec(after)?.[0] ?? '';
          const valueLikeToken = /[-+.#0-9]/u.test(firstLatin);
          if (remainder) {
            if (/[\u3400-\u9fff]/u.test(remainder)) return false;
            if (/[A-Za-z]/u.test(remainder)) {
              if (!valueLikeToken) return false;
              const remainderTokens = remainder.match(/[A-Za-z][A-Za-z0-9._'’+-]*/gu) ?? [];
              if (remainderTokens.length !== 1 || !/^[a-z][a-z0-9_-]*$/u.test(remainder.trim())) return false;
            }
          }
          return true;
        }
        return false;
      }
      return isDirectZhClauseCore(after, depth + 1);
    }
    return B1_ZH_DIRECT_CONTINUATION_RE.test(rest);
  }
  const afterAdverbs = stripZhLeadingAdverbs(rest);
  if (!afterAdverbs) return true;
  if (/^(?:我个人|我本人|我们|咱们|本人|个人|我|咱)/u.test(afterAdverbs)) {
    return isDirectZhFirstPersonSubjectText(afterAdverbs, depth + 1);
  }
  const frame = B1_ZH_COMPLEMENT_FRAME_RE.exec(afterAdverbs);
  if (frame && frame[0].length > 0) {
    const after = afterAdverbs.slice(frame[0].length).trim();
    if (!after) return true;
    return isDirectZhClauseCore(after, depth + 1);
  }
  return B1_ZH_DIRECT_CONTINUATION_RE.test(afterAdverbs);
}

function stripEnglishLeadingFrames(text: string): { rest: string; hadFrame: boolean } {
  const s = text.trimStart();
  const match = B1_EN_LEADING_FRAME_RE.exec(s);
  if (!match || match[0].length === 0) return { rest: s, hadFrame: false };
  return { rest: s.slice(match[0].length).trimStart(), hadFrame: true };
}

function isPureEnglishFrame(text: string): boolean {
  const s = text.trim();
  if (!s) return false;
  const match = B1_EN_LEADING_FRAME_RE.exec(s);
  return Boolean(match && match[0].length > 0 && s.slice(match[0].length).trim().length === 0);
}

function isPureZhFrame(text: string): boolean {
  const s = text.trim();
  if (!s) return false;
  const rest = stripZhLeadingFrames(s);
  return rest.length === 0 || rest.trim().length === 0;
}

function splitClausesBy(text: string, boundarySource: string): string[] {
  const re = new RegExp(boundarySource, 'gu');
  const clauses: string[] = [];
  let start = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    clauses.push(text.slice(start, match.index));
    start = match.index + match[0].length;
    if (re.lastIndex === match.index) re.lastIndex += 1;
  }
  clauses.push(text.slice(start));
  return clauses.filter((clause) => clause.trim().length > 0);
}

function hasEnglishFirstPersonSubjectBeforeVerb(segment: string): boolean {
  const tokens = (segment.match(B1_WORD_TOKEN_RE) ?? [])
    .map((token) => token.toLowerCase().replace(/’/gu, "'"));
  const bridgeTokens = new Set([...B1_EN_FIRST_PERSON_FOLLOW_TOKENS,
    'about', 'with', 'like', 'for', 'as', 'of', 'on', 'in', 'by', 'at', 'from', 'to', 'that', 'which', 'who', 'while', 'when',
  ]);
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const token = tokens[index]!;
    if (B1_EN_FIRST_PERSON_TOKENS.has(token)) return true;
    if (bridgeTokens.has(token)) continue;
    return false;
  }
  return false;
}

function hasEnglishAddresseeFollow(tokens: ReadonlyArray<{ lower: string }>, indexAfter: number): boolean {
  let index = indexAfter;
  if (tokens[index]?.lower === 'that') index += 1;
  const next = tokens[index]?.lower ?? '';
  return B1_EN_FIRST_PERSON_TOKENS.has(next);
}

function hasEnglishThirdPartySubjectInPrefix(candidate: string): boolean {
  const cognitionFrame = B1_EN_COGNITION_FRAME_RE.exec(candidate);
  if (cognitionFrame) {
    const rest = candidate.slice(cognitionFrame[0].length).trim();
    if (rest) {
      const restLower = rest.toLowerCase();
      const directRest = /^(?:that\s+)?(?:like\s+)?(?:i|we)(?:'m|'ve|'d|'ll)?(?:\s|$)/u.test(restLower)
        || /^(?:that\s+)?(?:like\s+)?[a-z]+ing\b/u.test(restLower)
        || /^(?:to\s+)?(?:[a-z][a-z'.-]*\s+){1,5}(?:that\s+)?(?:i|we)(?:'m|'ve|'d|'ll)?(?:\s|$)/u.test(restLower)
        || /^the\s+[a-z][a-z0-9 _-]*\s+i\s+(?:use|prefer|like|love|want|need|choose|recommend)\b/iu.test(rest)
        || (B1_EN_SELF_ATTRIBUTE_START_RE.test(rest) && !B1_EN_RELATIVE_RE.test(rest) && isDirectEnglishSelfAttributePrefix(rest));
      if (!directRest) return true;
    }
  }
  const lowerCandidate = candidate.toLowerCase();
  const myRe = /\b(?:my|our)\s+/gu;
  let myMatch: RegExpExecArray | null;
  while ((myMatch = myRe.exec(lowerCandidate)) !== null) {
    const tail = lowerCandidate.slice(myMatch.index);
    if (B1_EN_SELF_ATTRIBUTE_START_RE.test(tail)) continue;
    const beforeMy = lowerCandidate.slice(0, myMatch.index).trim();
    const addresseeContext = /(?:told|tells?|ask(?:ed|s)?|say(?:s)?\s+to|said\s+to|(?:explain|explained|mention|mentioned|speak|spoke|talk|talked|write|wrote|message|messaged|email|emailed|inform|informed|notify|notified|remind|reminded)\s+to)\s*$/u.test(beforeMy);
    if (addresseeContext && /^(?:my|our)\s+(?:[a-z][a-z'.-]*\s+){1,4}(?:that\s+)?(?:i|we)\b/u.test(tail)) continue;
    const bodyMatch = /^(?:my|our)\s+([a-z][a-z'.-]*)(?:\s+(.*))?$/u.exec(tail);
    const remainder = (bodyMatch?.[2] ?? '').trim();
    if (/^(?:that\s+)?(?:i|we)\b/u.test(remainder)) continue;
    const firstPhrase = tail.slice(myMatch[0].length).match(/^(?:(?:a|an|the)\s+)?[a-z][a-z'.-]*(?:\s+[a-z][a-z'.-]*)?/u)?.[0] ?? '';
    if (firstPhrase && B1_EN_NON_OWNER_TARGET_RE.test(firstPhrase)) continue;
    return true;
  }
  const tokens = [...candidate.matchAll(/[A-Za-z][A-Za-z'’-]*/gu)].map((match) => ({
    raw: match[0],
    lower: match[0].toLowerCase().replace(/’/gu, "'"),
  }));
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (index === 0 && (token.lower === 'i' || token.lower === 'we' || /^(?:i|we)['’](?:m|ve|d|ll)$/u.test(token.lower))) continue;
    if (B1_EN_FIRST_PERSON_TOKENS.has(token.lower)) continue;
    if (B1_EN_THIRD_PERSON_PRONOUN_TOKENS.has(token.lower)) {
      if (hasEnglishAddresseeFollow(tokens, index + 1)) continue;
      return true;
    }
    if (/^[A-Z][a-z]/u.test(token.raw) && !/^[A-Z]+$/u.test(token.raw) && !B1_EN_ALLOWED_PROPER_TOKENS.has(token.lower)) {
      const previousRaw = tokens[index - 1]?.raw ?? '';
      if (/^[A-Z]+$/u.test(previousRaw)) continue;
      const nextLower = tokens[index + 1]?.lower ?? '';
      if (hasEnglishAddresseeFollow(tokens, index + 1)) continue;
      if (/^[A-Za-z'’-]*['’]s$/u.test(token.raw)) {
        const hasFollowingPredicate = tokens.slice(index + 1).some((later) => (
          B1_EN_PREDICATE_AFTER_SUBJECT_RE.test(later.lower)
          || B1_EN_DIRECT_PREFERENCE_VERB_RE.test(later.lower)
          || /^[a-z]{2,}(?:s|ed|ing)$/u.test(later.lower)
        ));
        if (hasFollowingPredicate) return true;
        continue;
      }
      if (nextLower.length === 0) continue;
      if (B1_EN_PREDICATE_AFTER_SUBJECT_RE.test(nextLower)
        || B1_EN_DIRECT_PREFERENCE_VERB_RE.test(nextLower)
        || /^[a-z]{2,}(?:s|ed|ing)$/u.test(nextLower)) return true;
    }
  }
  const bridgeTokens = new Set([...B1_EN_FIRST_PERSON_FOLLOW_TOKENS,
    'about', 'with', 'like', 'for', 'as', 'of', 'on', 'in', 'by', 'at', 'from', 'to', 'that', 'which',
  ]);
  for (const verb of ['use', 'uses', 'used', 'using', 'prefer', 'prefers', 'preferred', 'preferring', 'like', 'likes', 'loved', 'loves', 'love', 'choose', 'chooses', 'chose', 'choosing', 'recommend', 'recommends', 'recommended', 'recommending', 'enjoy', 'enjoys', 'enjoyed', 'enjoying', 'favor', 'favors', 'favour', 'favours', 'endorse', 'endorses', 'endorsed']) {
    bridgeTokens.add(verb);
  }
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const tokenLower = token.lower;
    const isKnownPredicate = B1_EN_PREDICATE_AFTER_SUBJECT_RE.test(tokenLower)
      || B1_EN_DIRECT_PREFERENCE_VERB_RE.test(tokenLower);
    const isSuffixPredicate = /^[a-z]{3,}(?:s|es|ies|ed|ing|ied)$/u.test(tokenLower)
      && !B1_EN_FIRST_PERSON_TOKENS.has(tokenLower)
      && !B1_EN_ALLOWED_SUBJECT_NOUN_RE.test(tokenLower)
      && !B1_EN_ALLOWED_PROPER_TOKENS.has(tokenLower)
      && !B1_EN_HEARSAY_MODIFIER_TOKENS.has(tokenLower)
      && !tokenLower.endsWith('ly');
    if (!isKnownPredicate && !isSuffixPredicate) continue;
    let cursor = index - 1;
    let resolved = false;
    while (cursor >= 0) {
      const subject = tokens[cursor]!.lower;
      const passiveAux = B1_EN_PASSIVE_AUX_TOKENS.has(subject) || subject === "i'm" || subject === "we're";
      if (passiveAux && !tokenLower.endsWith('ing')) return true;
      if (B1_EN_FIRST_PERSON_TOKENS.has(subject) || B1_EN_ALLOWED_SUBJECT_NOUN_RE.test(subject) || B1_EN_ALLOWED_PROPER_TOKENS.has(subject)) {
        resolved = true;
        break;
      }
      if (bridgeTokens.has(subject)) {
        cursor -= 1;
        continue;
      }
      return true;
    }
    if (!resolved) return true;
  }
  const pairSkip = new Set([...B1_EN_FIRST_PERSON_TOKENS, ...B1_EN_FIRST_PERSON_FOLLOW_TOKENS,
    'the', 'a', 'an', 'this', 'that', 'these', 'those', 'my', 'our', 'your', 'his', 'her', 'their', 'its', 'to', 'of', 'in', 'on', 'at', 'for', 'with', 'by', 'from', 'as', 'about', 'like', 'and', 'but', 'or', 'so', 'if', 'then', 'when', 'while', 'because', 'although', 'though', 'since', 'yet', 'not', 'no', 'yes', 'very', 'too', 'also', 'just', 'even', 'much', 'many', 'more', 'most', 'some', 'any', 'all', 'each', 'every', 'both', 'either', 'neither', 'one', 'two', 'three', 'here', 'there', 'now', 'who', 'which', 'what', 'where', 'why', 'how', 'sure', 'really', 'truly', 'honestly', 'personally', 'frankly', 'simply', 'absolutely', 'totally', 'completely', 'strongly', 'firmly', 'genuinely', 'actually', 'definitely', 'certainly', 'probably', 'currently', 'mainly', 'mostly', 'usually', 'typically', 'normally', 'generally', 'always', 'often', 'sometimes', 'never', 'ever', 'still', 'already', 'before', 'previously',
  ]);
  const thirdPartyRoleWordRe = B1_EN_THIRD_PARTY_POSSESSOR_RE;
  const isPotentialPredicate = (token: { raw: string; lower: string }): boolean => {
    if (!/^[a-z]{3,}$/u.test(token.raw)) return false;
    if (!/^[a-z]/.test(token.raw)) return false;
    if (pairSkip.has(token.lower)) return false;
    if (B1_EN_ALLOWED_PROPER_TOKENS.has(token.lower)) return false;
    if (B1_EN_ALLOWED_SUBJECT_NOUN_RE.test(token.lower)) return false;
    if (thirdPartyRoleWordRe.test(token.lower)) return false;
    return true;
  };
  const pairFrameRe = /^(?:think|thinks|thought|thinking|believe|believes|believed|believing|know|knows|knew|known|feel|feels|felt|agree|agrees|agreed|confirm|confirms|confirmed|admit|admits|admitted|sure|confident|certain|guess|guesses|guessed|suppose|supposes|supposed|imagine|imagines|imagined|notice|notices|noticed|realize|realizes|realized|remember|remembers|remembered|understand|understands|understood|assume|assumes|assumed|expect|expects|expected|suspect|suspects|suspected|doubt|doubts|doubted|say|says|said|tell|tells|told|claim|claims|claimed|argue|argues|argued|suggest|suggests|suggested|recommend|recommends|recommended|insist|insists|insisted|deny|denies|denied|see|sees|saw|seen|hear|hears|heard|read|reads|reading|learn|learns|learned|learnt|watch|watches|watched)$/u;
  const hasPairFrameBefore = (subjectIndex: number): boolean => tokens.slice(1, subjectIndex).some((token) => pairFrameRe.test(token.lower));
  for (let index = 1; index < tokens.length - 1; index += 1) {
    const subject = tokens[index]!;
    if (B1_EN_FIRST_PERSON_TOKENS.has(subject.lower)) continue;
    if (pairSkip.has(subject.lower) && !thirdPartyRoleWordRe.test(subject.lower)) continue;
    const isPronoun = B1_EN_THIRD_PERSON_PRONOUN_TOKENS.has(subject.lower);
    if (isPronoun && hasEnglishAddresseeFollow(tokens, index + 1)) continue;
    const isRole = thirdPartyRoleWordRe.test(subject.lower);
    const isCapitalizedUnknown = /^[A-Z][a-z]/u.test(subject.raw)
      && !/^[A-Z]+$/u.test(subject.raw)
      && !B1_EN_ALLOWED_PROPER_TOKENS.has(subject.lower)
      && !/^(?:I|I'm|I've)$/u.test(subject.raw);
    const isUnknownLower = /^[a-z]{2,}$/u.test(subject.raw)
      && !pairSkip.has(subject.lower)
      && !B1_EN_ALLOWED_PROPER_TOKENS.has(subject.lower)
      && !B1_EN_ALLOWED_SUBJECT_NOUN_RE.test(subject.lower)
      && !thirdPartyRoleWordRe.test(subject.lower);
    if (!isPronoun && !isRole && !isCapitalizedUnknown && !isUnknownLower) continue;
    if (!hasPairFrameBefore(index)) continue;
    if (hasEnglishAddresseeFollow(tokens, index + 1)) continue;
    const next = tokens[index + 1]!;
    if (isPotentialPredicate(next)) return true;
  }
  return false;
}

function isDirectEnglishClausePrefix(prefix: string, allowPureFrame: boolean): boolean {
  const normalizedPrefix = prefix.replace(/’/gu, "'");
  const { rest, hadFrame } = stripEnglishLeadingFrames(normalizedPrefix);
  const candidate = rest.trim();
  if (candidate.length === 0) return allowPureFrame && hadFrame;
  if (hasEnglishHearsayClause(candidate)) return false;
  if (B1_EN_SELF_ATTRIBUTE_START_RE.test(candidate)) return isDirectEnglishSelfAttributePrefix(candidate);
  if (/^(?:my|our)\b/iu.test(candidate)) return false;
  if (B1_EN_DIRECT_USER_START_RE.test(candidate)) return !hasEnglishThirdPartySubjectInPrefix(candidate);
  if (/^the\s+[a-z][a-z0-9 _-]*\s+(?:that\s+)?i\s+(?:use|prefer|like|love|want|need|choose|recommend)\b/iu.test(candidate)) return true;
  if (B1_EN_SUBJECTLESS_DIRECT_RE.test(candidate)) return true;
  if (/^(?:please|remember|always|use|prefer|like|love|recommend|choose|pick|default|from now on)\b/iu.test(candidate)) return true;
  return false;
}

function isDirectEnglishColonSubject(subject: string): boolean {
  const s = subject.trim();
  if (!s) return false;
  if (B1_EN_RELATIVE_RE.test(s)) return false;
  if (/^(?:in\s+)?my\s+(?:opinion|view)$/iu.test(s)) return true;
  if (/^from\s+my\s+perspective$/iu.test(s)) return true;
  if (B1_EN_SELF_ATTRIBUTE_CLAUSE_RE.test(s)) return true;
  if (B1_EN_DIRECT_USER_START_RE.test(s)) return true;
  if (B1_EN_SELF_ATTRIBUTE_PHRASE_RE.test(s)) return true;
  return false;
}

function hasZhThirdPartyOwnerInSuffix(rest: string): boolean {
  const trimmed = rest.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('的是')) {
    const owner = trimmed.slice(2).trim();
    if (!owner) return false;
    if (owner.startsWith('我') || owner.startsWith('我们') || owner.startsWith('咱们') || owner.startsWith('本人') || owner.startsWith('个人')) {
      return !isDirectZhFirstPersonSubjectText(owner);
    }
    return true;
  }
  if (!trimmed.startsWith('是')) return false;
  const after = trimmed.slice(1).trim();
  if (!after) return false;
  if (isDirectZhFirstPersonSubjectText(after)) return false;
  if (isDirectZhClauseStart(after)) return false;
  const ownerMatch = /^([^，,。；;：:！？!?\n]{1,24}?)的/u.exec(after);
  if (ownerMatch?.[1]) {
    const owner = ownerMatch[1].trim();
    if (B1_ZH_EVALUATIVE_OWNER_RE.test(owner)) return false;
    return true;
  }
  return false;
}

function isDirectUserClauseZh(clause: string, value: string, valueStart: number, trimmedClause: string): boolean {
  const trimmedPrefix = clause.slice(0, valueStart).trim();
  const rest = clause.slice(valueStart + value.length);
  if (hasZhThirdPartyOwnerInSuffix(rest)) return false;
  if (trimmedPrefix.length > 0) return isDirectZhClauseStart(trimmedPrefix);
  if (isDirectZhClauseStart(trimmedClause)) return true;
  const trimmedRest = rest.trim();
  if (!/(?:我|我们|咱们|本人|个人)/u.test(trimmedRest) || B1_ZH_RELATIVE_RE.test(trimmedRest)) return false;
  return /^(?:是|为|就是|[:：])?\s*(?:我|我们|咱们|本人|个人)/u.test(trimmedRest);
}

function isEnglishSelfReferenceTarget(rawTarget: string): boolean {
  const lower = rawTarget.trim().replace(/[.,;:!?]+$/u, '').toLowerCase();
  if (/^(?:me|myself|us|ourselves)$/u.test(lower)) return true;
  if (!/^(?:my|our)\b/u.test(lower)) return false;
  let rest = lower.replace(/^(?:my|our)\s+/u, '').trim();
  rest = rest.replace(/^(?:(?:own|personal|current|my|our)\s+)+/u, '');
  return /^(?:preference|preferences|experience|experiences|knowledge|understanding|opinion|view|choice|use|usage|habit|routine|setup|config|configuration|editor|language|theme|timezone|region|style|workflow|environment|needs?|taste|judg(?:e)?ment|assessment|analysis|observation|research|study|reading|practice|intuition|instinct|memory|testing|results?|requirements?|perspective|standards?)$/u.test(rest);
}

function isChineseTemporalOrOrdinaryOwner(owner: string): boolean {
  const s = owner.trim();
  if (!s) return true;
  return /^(?:今天|明天|昨天|后天|前天|今年|明年|去年|前年|本周|这周|下周|上周|本月|下月|上月|早上|上午|中午|下午|晚上|今晚|凌晨|清晨|周末|工作日|当天|次日|目前|现在|如今|刚才|以后|之前|之后|后来|最近|近期|将来|未来|过去|当前|每天|每周|每月|每年|平时|日常|今日|明日|昨日)/u.test(s);
}

const B1_EN_TEMPORAL_POSSESSOR_RE = /^(?:today|yesterday|tomorrow|tonight|morning|afternoon|evening|night|week|month|year|day|hour|minute|second|time|season|spring|summer|autumn|fall|winter|weekend|weekday|monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december|now|future|past|present|current|next|last|this|that|q[1-4]|fy\d*|h[12]|\d{2,4}|community|company|project|update|build|release|session|workflow|policy|product|service|platform|app|application|software|hardware|device|laptop|computer|phone|browser|system|machine|network|server|database|cloud|file|folder|code|repo|repository|branch|commit|version|feature|function|module|package|library|framework|api|ui|ux|backend|frontend|website|site|page|document|docs|article|post|note|message|email|calendar|schedule|task|script|command|tool|utility|widget|setting|option|default|style|format|layout|design|editor|language|theme|timezone|region|preference|setup|config|profile)$/iu;
const B1_EN_COMMON_PERSON_NAME_RE = /^(?:john|johnny|sarah|sara|alice|bob|bobby|michael|mike|david|dave|james|jim|mary|maria|jane|emma|emily|sophia|olivia|ava|mia|isabella|charlotte|amelia|harper|evelyn|abigail|ella|elizabeth|liz|lisa|laura|karen|nancy|betty|helen|sandra|donna|carol|ruth|sharon|michelle|amanda|melissa|deborah|stephanie|rebecca|lauren|rachel|hannah|natalie|grace|zoe|chloe|lily|lucy|anna|anne|kate|katherine|catherine|jennifer|jessica|ashley|samantha|victoria|diana|julia|julie|joyce|janet|judy|susan|patricia|barbara|margaret|dorothy|virginia|carolyn|frances|gloria|teresa|kathryn|diane|heather|christine|christina|kelly|andrea|cheryl|megan|denise|amber|marilyn|beverly|danielle|theresa|brittany|alexis|kayla|rose|madison|morgan|taylor|jordan|casey|riley|avery|quinn|parker|mason|logan|liam|noah|ethan|lucas|oliver|elijah|william|benjamin|henry|alexander|daniel|jacob|jackson|sebastian|jack|aiden|owen|samuel|matthew|joseph|levi|wyatt|carter|julian|luke|grayson|isaac|jayden|gabriel|anthony|dylan|leo|lincoln|jaxon|asher|christopher|josiah|andrew|thomas|joshua|ezra|hudson|charles|caleb|isaiah|ryan|nathan|adrian|christian|colton|elias|aaron|eli|landon|jonathan|nolan|hunter|cameron|connor|santiago|jeremiah|easton|carson|robert|rob|angel|brayden|nicholas|jace|dominic|adam|ian|justin|greyson|theodore|jason|cooper|miles|jose|gavin|luis|bryson|xavier|jayce|tyler|ezekiel|eric|erik|patrick|peter|paul|mark|steven|stephen|kevin|brian|george|timothy|ronald|edward|jeffrey|gary|larry|scott|brandon|raymond|gregory|frank|dennis|jerry|walter|jeremy|keith|roger|gerald|carl|terry|sean|austin|arthur|lawrence|jesse|bryan|joe|billy|bruce|albert|willie|alan|juan|wayne|roy|ralph|randy|eugene|vincent|russell|louis|philip|dave|steve|tom|tommy|sam|sammy|ben|benny|dan|danny|jimmy|andy|tony|chris|nick|matt|zach|zack|gabe|nate|pat|rick|rich|ron|don|ken|kent|greg|jeff|marc|max|alex|charlie|fred|ted|ed|tim|simon|oscar|felix|hugo|theo|zara|priya|ahmed|sophie|claire|clara|marie|jill|joan|jean|june|beth|leah|nina|tina|gina|liza|maya|mya|nora|cora|dora|katie|kathy|sue|meg|amy|may|fay|kay|jay|ray|joy|eva|ivy|ada|ida|una|ruby|iris|jade|faye|kim)$/iu;

function isEnglishThirdPartyPossessor(rawPossessor: string): boolean {
  const raw = rawPossessor.trim();
  const possessor = raw.toLowerCase();
  if (!possessor) return false;
  if (['my', 'our', 'it', 'that', 'there', 'what', 'let', 'this', 'here', 'who', 'where', 'he', 'she'].includes(possessor)) return false;
  if (B1_EN_ALLOWED_PROPER_TOKENS.has(possessor)) return false;
  if (B1_EN_NON_OWNER_TARGET_RE.test(possessor)) return false;
  if (B1_EN_TEMPORAL_POSSESSOR_RE.test(possessor)) return false;
  if (/^[\u3400-\u9fff]/u.test(raw)) return !isChineseTemporalOrOrdinaryOwner(raw);
  if (/^[A-Z]/u.test(raw) && !/^[A-Z]+$/u.test(raw)) return true;
  if (B1_EN_THIRD_PARTY_POSSESSOR_RE.test(possessor)) return true;
  if (B1_EN_COMMON_PERSON_NAME_RE.test(possessor)) return true;
  return false;
}

function hasEnglishThirdPartyPossessiveAttribution(text: string): boolean {
  const normalizedText = normalizeB1PossessiveSpacing(text);
  const possessiveRe = /(^|[^\p{L}\p{M}\p{N}\p{Extended_Pictographic}\p{S}\p{Cf}._-])([\p{L}\p{M}\p{N}\p{Extended_Pictographic}\p{S}\p{Cf}._-]+)\s*['’]\s*s\b/gu;
  let match: RegExpExecArray | null;
  while ((match = possessiveRe.exec(normalizedText)) !== null) {
    const rawPossessor = match[2] ?? '';
    const possessorStart = match.index + (match[1]?.length ?? 0);
    const beforePossessor = normalizedText.slice(0, possessorStart);
    const afterPossessor = normalizedText.slice(match.index + match[0].length).split(/[.,;!?。！？\n]/u)[0] ?? '';
    const afterPhrase = afterPossessor.trim().toLowerCase();
    if (isEnglishAttributionPossessionHead(afterPhrase)) {
      const beforeLower = beforePossessor.toLowerCase();
      const directObjectContext = /^\s*(?:i|we)\b[^.!?;]*\b(?:use|prefer|like|love|want|need|choose|pick|recommend|enjoy|have)\b/iu.test(beforeLower)
        && !/(?:^|\s)(?:is|was|were|are)$/iu.test(beforeLower.trim());
      if (!directObjectContext) return true;
    }
    // Reverse possessive predicate: `The recommendation is <owner>'s.`
    const beforeTrim = beforePossessor.trim();
    if (/\b(?:is|are|was|were)$/iu.test(beforeTrim)) {
      const prior = beforeTrim.replace(/\b(?:is|are|was|were)$/iu, '').trim();
      const priorTokens = matchB1ContentAtoms(prior);
      const lastHead = (priorTokens[priorTokens.length - 1] ?? '').toLowerCase();
      if (lastHead && isEnglishAttributionPossessionHead(lastHead)) return true;
    }
    if (/^(?:[a-z][a-z'.-]*\s+){0,3}(?:is|are|was|were|remains?|stands?)\s+(?:final|clear|decisive)\b/u.test(afterPhrase)) return true;
    if (/\b(?:use|prefer|like|love|want|need|choose|pick|recommend|enjoy|have)\s+(?:[a-z][a-z'.-]*\s+){0,3}$/iu.test(beforePossessor.trimEnd() + ' ')) continue;
    if (/(?:^|\b)(?:for|to)\s+(?:(?:my|our|the|a|an|this|that)\s+)?$/iu.test(beforePossessor)
      && /^[a-z][a-z'.-]*(?:ing|ment)\b/u.test(afterPhrase)) continue;
    if (/(?:^|\b)(?:for|to)\s+(?:(?:my|our|the|a|an|this|that)\s+)?$/iu.test(beforePossessor)) {
      const tokens = afterPossessor.match(/[A-Za-z][A-Za-z0-9'’+#.-]*/gu) ?? [];
      const last = (tokens[tokens.length - 1] ?? '').toLowerCase();
      if (/^(?:projects?|works?|tasks?|features?|apps?|applications?|development|programming|coding|learning|study|studies|thesis|dissertation|exams?|blog|internship|homework|coursework|use|usage|data|analysis|research|design|gaming|travel|photography|emails?|notes?|writing|reading|editing|presentations?|demos?|testing|practice|training|production|devops|backend|frontend|web|mobile|python|rust|typescript|javascript|linux|macos|sql|html|c\+\+|c#|embedded|ai)$/u.test(last)) continue;
    }
    if (isEnglishThirdPartyPossessor(rawPossessor)) return true;
  }
  return false;
}
function hasEnglishBareThirdPartyPossessiveFragment(segment: string): boolean {
  const s = segment.trim().replace(/^[“"'‘「『（(]+|[”"'’」』）)。.!！?？]+$/gu, '').trim();
  if (!s) return false;
  const match = /^(?:(?:the|a|an|my|our)\s+)?([A-Za-z\u3400-\u9fff][A-Za-z0-9\u3400-\u9fff.-]*)['’]s\s+([A-Za-z][A-Za-z0-9'’-]*(?:\s+[A-Za-z][A-Za-z0-9'’-]*){0,5})$/u.exec(s);
  if (!match) return false;
  const owner = match[1] ?? '';
  const rest = (match[2] ?? '').trim();
  if (!isEnglishThirdPartyPossessor(owner)) return false;
  const restTokens = rest.toLowerCase().split(/\s+/u).filter(Boolean);
  const predicateTokens = restTokens.slice(1);
  if (predicateTokens.some((token) => /^(?:is|are|was|were|be|been|being|am|has|have|had|do|does|did|can|could|will|would|should|may|might|must|went|ran|made|took|gave|got|keeps?|runs?|works?|passes?|fails?|went|became|seems?|looks?|starts?|ends?|helps?|allows?|offers?|provides?|requires?|improves?|increased?|decreased?)$/u.test(token)
    || /^[a-z]{2,}(?:s|ed|ing)$/u.test(token))) return false;
  return true;
}

function isChineseDiscourseOrDirectFragment(segment: string): boolean {
  const s = segment.trim();
  if (!s) return true;
  if (/^(?:我|我们|咱们|本人|个人|咱)/u.test(s)) return true;
  if (/^(?:这个|那个|这些|那些|这种|那种|一个|某个|任何|所有|每个|几个|许多|今天|明天|昨天|后天|前天|今年|明年|去年|本周|这周|下周|上周|本月|下月|上月|早上|上午|中午|下午|晚上|今晚|凌晨|清晨|周末|工作日|当天|次日)/u.test(s)) return true;
  return /^(?:请|记住|帮我记住|注意|以后|今后|之后|默认|是的?|对|好|行|嗯|哦|当然|其实|不过|但是|所以|然后|另外|同时|总之|总的来说|老实说|坦白说|简单来说|严格来说|客观地说|说实话|一般|通常|平时|日常|根据|按照|如果|要是|因为|由于|虽然|尽管|而且|并且|或者|还是|比如|例如|特别是|尤其|电脑上|工作上|生活上|编辑器|语言|主题|时区|地区|区域|配置|设置|端口|预算)/u.test(s);
}

function stripLeadingZhGrammarTime(input: string): string {
  let s = input.trimStart();
  for (let round = 0; round < 4 && s.length > 0; round += 1) {
    let stripped = false;
    for (const length of [4, 3, 2, 1]) {
      if (s.length < length) continue;
      const prefix = s.slice(0, length);
      if (isB1GrammarToken('zhTime', prefix)) {
        s = s.slice(length).trimStart();
        stripped = true;
        break;
      }
    }
    if (!stripped) break;
  }
  return s;
}

function normalizeChineseAttributionCandidate(raw: string): string {
  let s = raw.trim().replace(/^[“"'‘「『（(]+|[”"'’」』）)。.!！?？]+$/gu, '').trim();
  let previous = '';
  for (let round = 0; round < 4 && s && s !== previous; round += 1) {
    previous = s;
    s = s.replace(/^(?:还有就是|然后|但是|不过|而且|并且|所以|因此|另外|同时|其实|当然|总之|总的来说|老实说|坦白说|简单来说|严格来说|客观地说|说实话)\s*[，,]?\s*/u, '').trim();
    s = s.replace(/^(?:今天|明天|昨天|后天|前天|今年|明年|去年|前年|本周|这周|下周|上周|本月|下月|上月|早上|上午|中午|下午|晚上|今晚|凌晨|清晨|周末|工作日|当天|次日)\s*/u, '').trim();
    s = stripLeadingZhGrammarTime(s);
    s = s.replace(/^(?:就是|是|为)\s*/u, '').trim();
    s = s.replace(/^(?:在|于|为了|基于|以|按照|根据|依据|依照|据|由|经|经过|通过|因为|由于|对于|关于|随着|作为)\s*/u, '').trim();
  }
  s = s.replace(/(?:下|中|里|上|来看|来说|而言)$/u, '').trim();
  return s;
}

function isChineseRelativePersonOwner(phrase: string): boolean {
  const s = phrase.trim();
  const match = /^(?:我|我们|咱们)(?:的)?(.*)$/u.exec(s);
  if (!match) return false;
  const rest = (match[1] ?? '').trim();
  if (!rest) return false;
  // Structural self-attribute phrases (`我的编辑器`, `我的便携编辑器`) are not
  // third-party relational owners.
  if (B1_ZH_SELF_ATTRIBUTE_PHRASE_RE.test(`的${rest}`)) return false;
  const ownerPart = rest.includes('的') ? rest.slice(0, rest.indexOf('的')).trim() : rest;
  if (!ownerPart) return false;
  if (isB1GrammarToken('zhFirstPerson', ownerPart) || ownerPart === '自己') return false;
  // Clause-like owner prefix (spaces/Latin/value/copula/punctuation) is not a
  // compact relational owner NP.
  if (/[\sA-Za-z,，。；;：:！？!?]|是/u.test(ownerPart)) return false;
  return true;
}
function looksLikeChineseThirdPartyAttributionFragment(segment: string): boolean {
  const normalized = normalizeChineseAttributionCandidate(segment);
  if (!normalized || normalized.length > 48) return false;
  const relativeOwner = isChineseRelativePersonOwner(normalized);
  if (!relativeOwner && isChineseDiscourseOrDirectFragment(normalized)) return false;
  if (isChineseTemporalOrOrdinaryOwner(normalized)) return false;
  const actionMatch = /(?:推荐|推荐了|选了|选|选择了|选择|决定了|决定|建议了|建议|指定了|指定|安排了|安排|挑了|挑|定了|批准了|批准|同意了|同意|认可了|认可)/u.exec(normalized);
  const attributionTailRe = /^(?:决定|决策|推荐|选择|选|挑|建议|主意|想法|意见|要求|命令|规定|指示|意图|安排|创意|点子|主张|偏好|方案|计划|设计|评估|判断|结论|看法|观点|态度|立场|策略|规则|标准|批准|同意|认可|青睐|钟爱)(.*)$/u;
  const isIndependentChinesePredicateTail = (tail: string): boolean => /^(?:了|过|着|已|已经|正在|改变|影响|导致)/u.test(tail.trim());
  if (actionMatch) {
    const subject = normalized.slice(0, actionMatch.index).trim();
    const actionTail = normalized.slice(actionMatch.index + actionMatch[0].length).trim();
    const subjectRelative = isChineseRelativePersonOwner(subject);
    const subjectFirstPerson = /(?:我|我们|咱们|本人|个人)/u.test(subject) && !subjectRelative;
    const possessiveNounAction = subject.endsWith('的') && isIndependentChinesePredicateTail(actionTail);
    if (subject && !isChineseTemporalOrOrdinaryOwner(subject)
      && (subjectRelative || (!isChineseDiscourseOrDirectFragment(subject) && !subjectFirstPerson))
      && !possessiveNounAction) return true;
  }
  // Any remaining third-party clause with an anaphoric object pronoun (or
  // demonstrative) is attribution, even when its predicate verb is unknown.
  const objectRef = /(?:它|它们|这个|那个|此|该|这款|那款)/u.exec(normalized);
  if (objectRef && objectRef.index >= 2) {
    const beforeObject = normalized.slice(0, objectRef.index).trim();
    const featureSubject = /^(?:更新|插件|版本|应用|功能|扩展|界面|终端|性能|速度|主题|编辑器|软件|工具|语言|系统|平台|产品)/u.test(beforeObject);
    if (!featureSubject && /[\u3400-\u9fff]{2,}/u.test(beforeObject)) return true;
  }
  const poss = /^([A-Za-z\u3400-\u9fff][A-Za-z0-9\u3400-\u9fff'’._-]{0,20})的(.*)$/u.exec(normalized);
  if (!poss) return false;
  const owner = poss[1] ?? '';
  const rest = (poss[2] ?? '').trim();
  if (!owner || !rest) return false;
  const attrRest = attributionTailRe.exec(rest);
  const restIsIndependent = attrRest && isIndependentChinesePredicateTail((attrRest[1] ?? '').trim());
  if (isChineseRelativePersonOwner(owner)) return Boolean(attrRest) && !restIsIndependent;
  if (isChineseDiscourseOrDirectFragment(owner)) return false;
  if (isChineseTemporalOrOrdinaryOwner(owner)) return false;
  if (/(?:我|我们|咱们|本人|个人)/u.test(owner)) return false;
  return Boolean(attrRest) && !restIsIndependent;
}

function looksLikeChineseParentheticalThirdPartyAttribution(content: string): boolean {
  const normalized = normalizeChineseAttributionCandidate(content);
  if (!normalized) return false;
  if (/^(?:首选|首要|最佳|最好|不错|正确|明智|合理|优秀|完美|理想|最终|强烈|极力|大力|高度|一致|优先|值得|好|很棒|很|超|太|挺|蛮|极|最|更|比较|相当|非常|特别|十分|真心|真诚|诚挚|建议|推荐)/u.test(normalized)) return false;
  return looksLikeChineseThirdPartyAttributionFragment(content);
}

function hasChineseThirdPartyAttributionFragment(text: string): boolean {
  const segments = text.split(/[，,。；;：:！？!?、\n]/u);
  for (const segment of segments) {
    if (looksLikeChineseThirdPartyAttributionFragment(segment)) return true;
  }
  const bracketRe = /（([^）\n]{1,48})）|\(([^)\n]{1,48})\)|【([^】\n]{1,48})】|\[([^\]\n]{1,48})\]|「([^」\n]{1,48})」/gu;
  let bracket: RegExpExecArray | null;
  while ((bracket = bracketRe.exec(text)) !== null) {
    const content = bracket[1] ?? bracket[2] ?? bracket[3] ?? bracket[4] ?? bracket[5] ?? '';
    if (looksLikeChineseParentheticalThirdPartyAttribution(content)) return true;
  }
  return false;
}

function isEnglishNonOwnerAttributionPhrase(rawTarget: string, prepKeyword: string): boolean {
  const lower = rawTarget.trim().toLowerCase().replace(/\s+/gu, ' ');
  if (!lower) return true;
  const tokens = lower.match(/[a-z0-9\u3400-\u9fff][a-z0-9\u3400-\u9fff'’+#.-]*/gu) ?? [];
  if (tokens.length === 0) return false;
  if (/^(?:the\s+way|course|sure|far|default|now|then|example|design|definition|comparison|contrast|hand|heart|itself|nature|and\s+large|all\s+means|any\s+means|no\s+means|all\s+accounts|all\s+things|some\s+reason|the\s+most\s+part|a\s+long\s+time|the\s+record|good|be\s+honest|be\s+fair|be\s+clear|data\s+science|years?|months?|weeks?|days?|hours?|minutes?|seconds?|decades?|many\s+years?)$/u.test(lower)) return true;
  if (B1_EN_NON_OWNER_TARGET_RE.test(lower)) return true;
  if (tokens.length > 0 && tokens.every((token) => B1_EN_ALLOWED_PROPER_TOKENS.has(token.replace(/['’]s$/u, '')))) return true;
  const lastToken = tokens[tokens.length - 1] ?? '';
  const purposePhrase = /^(?:my|our)\s+(?:studies|study|hobby|hobbies|thesis|blog|internship|dissertation|coursework|schoolwork|homework|personal\s+laptop|home\s+computer|work\s+laptop|side\s+projects?|daily\s+work|personal\s+projects?|home\s+office|research|projects?|work)$/u.test(lower);
  if ((prepKeyword === 'for' || prepKeyword === 'to') && purposePhrase) return true;
  if ((prepKeyword === 'for' || prepKeyword === 'to') && tokens.some((token) => token === 'home') && lastToken === 'office') return true;
  const isPurposeActivity = /^(?:development|programming|coding|work|working|projects?|tasks?|jobs?|learning|study|studies|studying|research|writing|editing|reading|design|gaming|travel|photography|emails?|notes?|business|productivity|communication|collaboration|teamwork|personal|use|usage|daily|everyday|general|hobbies|hobby|thesis|blog|internship|dissertation|coursework|schoolwork|homework|course|college|university|school|class|lab|lecture|seminar|exams?|interview|meeting|frontend|backend|web|data|ai|ml|sql|html|css|devops|mobile|embedded|c\+\+|c#|async|features?|apps?|applications?|software|hardware|cloud|network|security|dev|engineering|analysis|math|physics|chemistry|biology|history|finance|marketing|sales|support|operations|music|video|art)$/u.test(lastToken)
    || (/^[a-z][a-z-]*(?:ment|ing)$/u.test(lastToken) && !B1_EN_THIRD_PARTY_POSSESSOR_RE.test(lastToken));
  if ((prepKeyword === 'for' || prepKeyword === 'to') && isPurposeActivity) return true;
  const rawTokens = rawTarget.trim().match(/[A-Za-z][A-Za-z0-9'’+#.-]*/gu) ?? [];
  if (prepKeyword === 'for' || prepKeyword === 'to') {
    const firstRawToken = rawTokens[0] ?? '';
    const firstRawLower = firstRawToken.toLowerCase();
    const articleStart = /^(?:the|a|an|my|our)$/u.test(firstRawLower);
    const roleRe = B1_EN_THIRD_PARTY_POSSESSOR_RE;
    const hasRoleOwner = rawTokens.some((token) => {
      const bare = token.replace(/['’]s$/u, '');
      return roleRe.test(bare) || B1_EN_COMMON_PERSON_NAME_RE.test(bare.toLowerCase());
    });
    const hasPossessive = rawTokens.some((token) => /['’]s$/u.test(token));
    if (!articleStart && !hasPossessive && !hasRoleOwner && rawTokens.length >= 2) return true;
    if (!articleStart && !hasRoleOwner && rawTokens.length === 1
      && /^[A-Z][A-Za-z0-9.+-]*$/u.test(firstRawToken)
      && !B1_EN_ALLOWED_PROPER_TOKENS.has(firstRawLower)) return true;
  }
  if (prepKeyword === 'to' && /^(?:with|in|on|at|for|from|by)$/u.test(lastToken)) return true;
  if (prepKeyword === 'to' && tokens.length >= 2 && B1_EN_ALLOWED_PROPER_TOKENS.has(lastToken)) return true;
  if (prepKeyword === 'for' && tokens.length >= 2
    && B1_EN_ALLOWED_PROPER_TOKENS.has((tokens[0] ?? '').toLowerCase())
    && /^(?:users?|developers?|programmers?|engineers?|coders?|fans?|lovers?)$/u.test(lastToken)) return true;
  const thirdPartySignal = tokens.some((token) => {
    if (/['’]s$/u.test(token)) return true;
    const bare = token.replace(/['’]s$/u, '').toLowerCase();
    if (B1_EN_THIRD_PARTY_POSSESSOR_RE.test(bare)) return true;
    return /^[A-Z]/u.test(token) && !B1_EN_ALLOWED_PROPER_TOKENS.has(bare);
  });
  if (thirdPartySignal) return false;
  return false;
}

function hasEnglishPassiveSelfChoiceBeforePrep(beforePrep: string): boolean {
  const cleaned = beforePrep.replace(/[^A-Za-z'’ -]+/gu, ' ').trim();
  const words = cleaned.match(/[A-Za-z][A-Za-z'’-]*/gu) ?? [];
  const particles = new Set(['up', 'out', 'off', 'down', 'back', 'over', 'away', 'around', 'about']);
  while (words.length > 0 && particles.has((words[words.length - 1] ?? '').toLowerCase())) words.pop();
  const last = (words[words.length - 1] ?? '').toLowerCase();
  if (!last) return false;
  if (/^(?:and|but|not|that|what|with|for|the|this|it|is|are|was|were|am|be|been|being|to|of|by|in|on|at|as|if|so|or)$/u.test(last)) return false;
  if (/^[a-z]{2,}(?:ed|en)$/u.test(last)) return true;
  return /^(?:made|found|held|told|sold|said|paid|laid|read|had|did|seen|been|shown|grown|known|flown|drawn|thrown|blown|gone|done|worn|torn|sworn|borne|chosen|broken|spoken|stolen|driven|risen|written|eaten|beaten|forgotten|hidden|ridden|fallen|given|taken|set|upset|reset|offset|put|cut|let|met|built|sent|spent|kept|left|felt|meant|dealt|lost|cost|brought|bought|caught|taught|thought|fought|sought)$/u.test(last);
}

function looksLikeEnglishExternalAttributionFragment(segment: string): boolean {
  const trimmed = segment.trim();
  if (!trimmed) return false;
  const indirect = /\b(?:on|at|upon)\s+(?:(?:the|a|an)\s+)?(?:advice|recommendations?|suggestions?)\s+(?:of|from)\s+/iu;
  if (indirect.test(trimmed)) return true;
  if (/\bas\s+[a-z][a-z-]*(?:ed|en|t)\s+(?:by|for|to|of|belonging\s+to)\s+/iu.test(trimmed)
    && !/^(?:i|we)\b/iu.test(trimmed)) return true;
  if (/^(?:i|we)(?:'m|'ve|'d|'ll)?\b/iu.test(trimmed)) return false;
  return /^(?:(?:also|then|and|so|but)[,\s]+)?(?:as\s+)?(?:(?:[a-z][a-z-]*(?:ed|en|t))(?:\s+(?:up|out|off|down|back|over|away))?[,\s]+)?(?:by|for|to|of|belonging\s+to)\s+/iu.test(trimmed);
}

function isEnglishDirectUserClauseShape(clause: string): boolean {
  const s = clause.trim();
  if (!s) return false;
  return /^(?:i|we)(?:'m|'ve|'d|'ll)?\b/iu.test(s)
    || /^(?:my|our)\b/iu.test(s)
    || /^the\s+[a-z][a-z0-9 _-]*\s+(?:that\s+)?i\s+(?:use|prefer|like|love|want|need|choose|recommend)\b/iu.test(s)
    || /^(?:the\s+)?(?:editor|preference|preferences|setup|config|configuration|settings?|profile|default|choice|language|theme|timezone|region|style|workflow|environment)\b/iu.test(s)
    || /^(?:vs\s+code|vim|neovim|emacs|cursor|zed)\b/iu.test(s);
}

function hasEnglishFiniteClause(clause: string): boolean {
  const s = clause.trim();
  if (!s) return false;
  if (/^(?:a|an|the)\s+[a-z][a-z-]*\s+(?:called|named|known\s+as|titled|dubbed|referred\s+to\s+as)\b/iu.test(s)) return false;
  const tokens = s.match(/[A-Za-z][A-Za-z'’-]*/gu) ?? [];
  if (tokens.length < 3) return false;
  const lower = tokens.map((token) => token.toLowerCase());
  return lower.some((token, index) => {
    if (index === 0) return false;
    if (isB1GrammarToken('enAux', token) || isEnglishFiniteIrregular(token)) return true;
    return /^[a-z]{3,}(?:ed|s)$/u.test(token);
  });
}
function hasEnglishCandidateRelatedRightClause(rightClause: string): boolean {
  const s = rightClause.trim();
  if (!s) return false;
  if (/\b(?:it|them|this|that|vs\s+code|vscode|vim|neovim|emacs|editor|preference|choice|setup|config)\b/iu.test(s)) return true;
  const tokens = s.match(/[A-Za-z][A-Za-z0-9'’.-]*/gu) ?? [];
  return tokens.slice(1).some((token) => /^[A-Z]/u.test(token) && !/^(?:I|I'm|I've|We|We're|We've)$/u.test(token));
}

function hasEnglishIndependentClauseAfterAttributionComma(sentence: string): boolean {
  const comma = /^([^,]+),\s*(.+)$/u.exec(sentence.trim());
  if (!comma) return false;
  const left = (comma[1] ?? '').trim();
  const right = (comma[2] ?? '').trim();
  if (!left || !right) return false;
  const leftLooksAttribution = (looksLikeEnglishExternalAttributionFragment(left) && hasEnglishExternalAttributionPhrase(left))
    || /\b(?:as\s+)?[a-z][a-z-]*(?:ed|en|t)\s+(?:by|for|to|of|belonging\s+to)\b/iu.test(left)
    || /\bwidely\s+regarded\s+as\b/iu.test(left);
  if (!leftLooksAttribution) return false;
  if (isEnglishDirectUserClauseShape(right)) return false;
  if (/^(?:who|whom|whose|which|that)\b/iu.test(right)) return false;
  if (!hasEnglishFiniteClause(right)) return false;
  if (hasEnglishCandidateRelatedRightClause(right)) return false;
  return true;
}

function hasEnglishExternalAttributionBoundary(text: string): boolean {
  const sentences = text.split(/[.!?;。！？\n]/u).map((segment) => segment.trim()).filter(Boolean);
  for (const sentence of sentences) {
    if (hasEnglishIndependentClauseAfterAttributionComma(sentence)) continue;
    if (hasEnglishBareThirdPartyPossessiveFragment(sentence)) return true;
    const clauses = sentence.split(/[,，]/u).map((clause) => clause.trim()).filter(Boolean);
    if (clauses.length > 1) {
      for (let index = 0; index < clauses.length; index += 1) {
        const clause = clauses[index]!;
        if (looksLikeEnglishExternalAttributionFragment(clause)
          && hasEnglishExternalAttributionPhrase(clause)) return true;
      }
    } else if (looksLikeEnglishExternalAttributionFragment(sentence)
      && hasEnglishExternalAttributionPhrase(sentence)) return true;
  }
  return false;
}

function isEnglishOriginSourcePhrase(rawTarget: string, prepKeyword: string, beforePrep: string): boolean {
  if (prepKeyword !== 'from' && prepKeyword !== 'by') return false;
  if (!isEnglishOriginSourceContext(beforePrep)) return false;
  const tokens = rawTarget.trim().match(/[A-Za-z][A-Za-z0-9&.'’+-]*/gu) ?? [];
  if (tokens.length === 0 || tokens.length > 4) return false;
  if (tokens.some((token) => !/^[A-Z]/u.test(token))) return false;
  const firstLower = (tokens[0] ?? '').replace(/['’]s$/u, '').toLowerCase();
  if (B1_EN_COMMON_PERSON_NAME_RE.test(firstLower)) return false;
  if (B1_EN_THIRD_PARTY_POSSESSOR_RE.test(firstLower)) return false;
  return true;
}
function hasEnglishExternalAttributionPhrase(text: string): boolean {
  const prepRe = /(?<![A-Za-z0-9-])(?:belonging\s+to|for|of|to|by|from)\s+/giu;
  let prep: RegExpExecArray | null;
  while ((prep = prepRe.exec(text)) !== null) {
    const firstWord = (prep[0].trim().split(/\s+/u)[0] ?? '').toLowerCase();
    const prepKeyword = firstWord === 'belonging' ? 'to' : firstWord;
    if (prepKeyword === 'from' && /^from\s+now\s+on\b/iu.test(text.slice(prep.index))) continue;
    const afterRaw = text.slice(prep.index + prep[0].length);
    const targetStop = afterRaw.search(/[,，;；:：\n]/u);
    const after = targetStop >= 0 ? afterRaw.slice(0, targetStop) : afterRaw;
    if (prepKeyword === 'from' || prepKeyword === 'by') {
      const properSource = extractEnglishProperSourceTarget(after);
      if (properSource && isEnglishOriginSourcePhrase(properSource, prepKeyword, text.slice(0, prep.index))) continue;
    }
    const words: string[] = [];
    for (const token of after.match(/[A-Za-z\u3400-\u9fff][A-Za-z0-9\u3400-\u9fff'’+#.-]*/gu) ?? []) {
      if (isEnglishTargetStopToken(token, words.length === 0)) break;
      words.push(token);
      if (words.length === 1 && /^(?:me|myself|us|ourselves)$/iu.test(token)) break;
      if (words.length >= 6) break;
    }
    const rawTarget = words.join(' ');
    if (!rawTarget) continue;
    if (isEnglishNonOwnerAttributionPhrase(rawTarget, prepKeyword)) continue;
    if (isEnglishSelfReferenceTarget(rawTarget)) {
      if ((prepKeyword === 'to' || prepKeyword === 'for')
        && hasEnglishPassiveSelfChoiceBeforePrep(text.slice(0, prep.index))) return true;
      continue;
    }
    if (isEnglishThirdPartyTargetPhrase(rawTarget)) return true;
  }
  return false;
}

function isEnglishThirdPartyTargetPhrase(rawTarget: string): boolean {
  const target = rawTarget.trim().replace(/[.,;:!?]+$/u, '');
  if (!target) return false;
  if (isEnglishSelfReferenceTarget(target)) return false;
  const lower = target.toLowerCase().replace(/\s+/gu, ' ');
  if (B1_EN_SELF_ATTRIBUTE_START_RE.test(lower)) return false;
  if (B1_EN_NON_OWNER_TARGET_RE.test(lower)) return false;
  const tokens = target.match(/[A-Za-z\u3400-\u9fff][A-Za-z0-9\u3400-\u9fff'’+#.-]*/gu) ?? [];
  if (tokens.length === 0) return false;
  const thirdPartyRoleRe = B1_EN_THIRD_PARTY_POSSESSOR_RE;
  for (const token of tokens) {
    const bare = token.replace(/['’]s$/u, '');
    const bareLower = bare.toLowerCase();
    if (/['’]s$/u.test(token)) {
      if (B1_EN_ALLOWED_PROPER_TOKENS.has(bareLower) || B1_EN_NON_OWNER_TARGET_RE.test(bareLower)) continue;
      return true;
    }
    if (thirdPartyRoleRe.test(bareLower)) return true;
    if (B1_EN_THIRD_PERSON_PRONOUN_TOKENS.has(bareLower)) return true;
    if (/[\u3400-\u9fff]/u.test(bare)) return true;
    if (/^[A-Z]/u.test(bare) && !/^(?:I|I'm|I've)$/iu.test(bare) && !B1_EN_ALLOWED_PROPER_TOKENS.has(bareLower)) return true;
  }
  if (tokens.every((token) => B1_EN_ALLOWED_PROPER_TOKENS.has(token.replace(/['’]s$/u, '').toLowerCase()))) return false;
  return true;
}

function hasEnglishThirdPartyTargetStructure(text: string): boolean {
  const headRe = /\b(?:editor|theme|timezone|region|language|preference|preferences|setup|config|configuration|settings?|profile|default|choice|favou?rite|favourite|style|workflow|environment)\b/giu;
  let head: RegExpExecArray | null;
  while ((head = headRe.exec(text)) !== null) {
    const tailStart = head.index + head[0].length;
    const tailRaw = text.slice(tailStart, Math.min(text.length, tailStart + 240));
    const stopMatch = tailRaw.search(/[.?!。！？\n]/u);
    const tail = stopMatch >= 0 ? tailRaw.slice(0, stopMatch) : tailRaw;
    const prepRe = /(?<![A-Za-z0-9-])(?:belonging\s+to|for|of|to|by)\s+/giu;
    let prep: RegExpExecArray | null;
    while ((prep = prepRe.exec(tail)) !== null) {
      const firstWord = (prep[0].trim().split(/\s+/u)[0] ?? '').toLowerCase();
      const prepKeyword = firstWord === 'belonging' ? 'to' : firstWord;
      const afterRaw = tail.slice(prep.index + prep[0].length);
      const targetStop = afterRaw.search(/[,，;；:：\n]/u);
      const after = targetStop >= 0 ? afterRaw.slice(0, targetStop) : afterRaw;
      if (prepKeyword === 'from' || prepKeyword === 'by') {
        const properSource = extractEnglishProperSourceTarget(after);
        if (properSource && isEnglishOriginSourcePhrase(properSource, prepKeyword, tail.slice(0, prep.index))) continue;
      }
      const words: string[] = [];
      for (const token of after.match(/[A-Za-z\u3400-\u9fff][A-Za-z0-9\u3400-\u9fff'’+#.-]*/gu) ?? []) {
        if (isEnglishTargetStopToken(token, words.length === 0)) break;
        words.push(token);
        if (words.length === 1 && /^(?:me|myself|us|ourselves)$/iu.test(token)) break;
        if (words.length >= 6) break;
      }
      const rawTarget = words.join(' ');
      if (!rawTarget) continue;
      if (isEnglishNonOwnerAttributionPhrase(rawTarget, prepKeyword)) continue;
      if (isEnglishSelfReferenceTarget(rawTarget)) {
        if ((prepKeyword === 'to' || prepKeyword === 'for')
          && hasEnglishPassiveSelfChoiceBeforePrep(tail.slice(0, prep.index))) return true;
        continue;
      }
      if (isEnglishThirdPartyTargetPhrase(rawTarget)) return true;
    }
    if (headRe.lastIndex === head.index) headRe.lastIndex += 1;
  }
  return false;
}

function hasEnglishThirdPartyOwnerInSuffix(rest: string, contextBefore = ''): boolean {
  if (!rest.trim()) return false;
  if (hasEnglishThirdPartyTargetStructure(rest)) return true;
  if (hasEnglishThirdPartyPossessiveAttribution(rest)) return true;
  let match: RegExpExecArray | null;
  const byRe = /(?<![A-Za-z0-9-])by\s+/giu;
  while ((match = byRe.exec(rest)) !== null) {
    const afterBy = rest.slice(match.index);
    const afterRaw = afterBy.replace(/^by\s+/iu, '');
    const targetStop = afterRaw.search(/[,，;；:：.!?\n]/u);
    const afterSlice = targetStop >= 0 ? afterRaw.slice(0, targetStop) : afterRaw;
    const properAgent = extractEnglishProperSourceTarget(afterSlice);
    if (properAgent && isEnglishOriginSourcePhrase(properAgent, 'by', `${contextBefore}${rest.slice(0, match.index)}`)) continue;
    const words: string[] = [];
    for (const token of afterSlice.match(/[A-Za-z\u3400-\u9fff][A-Za-z0-9\u3400-\u9fff'’+#.-]*/gu) ?? []) {
      if (isEnglishTargetStopToken(token, words.length === 0)) break;
      words.push(token);
      if (words.length === 1 && /^(?:me|myself|us|ourselves)$/iu.test(token)) break;
      if (words.length >= 6) break;
    }
    const rawAgent = words.join(' ');
    if (!rawAgent) continue;
    if (isEnglishNonOwnerAttributionPhrase(rawAgent, 'by')) continue;
    if (isEnglishSelfReferenceTarget(rawAgent)) continue;
    const phraseMatch = /^((?:my|our)\s+(?:own\s+|personal\s+)?[A-Za-z][A-Za-z'’.-]*)/iu.exec(rawAgent);
    if (phraseMatch && isEnglishSelfReferenceTarget(phraseMatch[1] ?? '')) continue;
    if (isEnglishThirdPartyTargetPhrase(rawAgent)) return true;
  }
  return false;
}

function hasUnexpectedEnglishSelfAttributeName(candidate: string): boolean {
  const head = candidate.replace(/^(?:my|our)\s+/iu, '');
  const words = head.match(/[A-Za-z][A-Za-z0-9'’+#.-]*/gu) ?? [];
  const stopAt = words.findIndex((word) => /^(?:is|are|was|were|for|of|to|by|belonging)$/iu.test(word));
  const relevant = stopAt >= 0 ? words.slice(0, stopAt) : words;
  const baseRe = new RegExp(`^(?:${B1_EN_SELF_ATTRIBUTE_BASE_NOUN_SOURCE})$`, 'iu');
  const baseWordRe = /^(?:preference|preferences|setup|config|configuration|settings?|profile|opinion|view|choice|default|editor|favorite|favourite|preferred|go-to|timezone|region|language|theme|package|manager|budget|environment|workflow|system|machine|computer|laptop|phone|keyboard|terminal|shell|ide|browser|framework|database|os|operating|goal|plan|project|routine|style|habit|habits)$/iu;
  const modifierWordRe = new RegExp(`^(?:${B1_EN_SELF_ATTRIBUTE_MODIFIER_WORDS})$`, 'iu');
  for (const word of relevant) {
    const lower = word.toLowerCase().replace(/’/gu, "'");
    if (B1_EN_ALLOWED_PROPER_TOKENS.has(lower)) continue;
    if (modifierWordRe.test(lower) || baseRe.test(lower) || baseWordRe.test(lower)) continue;
    if (isEnglishStructuralModifierToken(word)) continue;
    return true;
  }
  return false;
}

function isDirectEnglishSelfAttributePrefix(candidate: string): boolean {
  if (hasUnexpectedEnglishSelfAttributeName(candidate)) return false;
  const match = B1_EN_SELF_ATTRIBUTE_PREFIX_RE.exec(candidate);
  if (!match) return false;
  if (hasEnglishThirdPartyTargetStructure(candidate) || hasEnglishThirdPartyOwnerInSuffix(candidate)) return false;
  let rest = candidate.slice(match[0].length).trim();
  if (!rest) return true;
  if (hasEnglishThirdPartyTargetStructure(rest) || hasEnglishThirdPartyOwnerInSuffix(rest)) return false;
  const copula = /^(?:is|are|was|were)\b/iu.exec(rest);
  if (!copula) {
    return /^(?:for|of|to|by|belonging\s+to)\b|^[a-z]+(?:ed|ing)\b/iu.test(rest);
  }
  rest = rest.slice(copula[0].length).trim();
  if (!rest) return true;
  if (/^(?:using|to\s+use|preferring|to\s+prefer|liking|to\s+like|loving|to\s+love|choosing|to\s+choose|picking|to\s+pick|working\s+with)\b/iu.test(rest)) return true;
  if (/^that\b/iu.test(rest)) {
    const afterThat = rest.replace(/^that\b/iu, '').trim();
    if (!afterThat) return true;
    return isDirectEnglishClausePrefix(afterThat, false);
  }
  return false;
}

function isEnglishNeutralHearsayMentionClause(clause: string, valueStart: number): boolean {
  const lower = clause.toLowerCase();
  if (!/^\s*(?:i|we)\b/iu.test(lower)) return false;
  const before = lower.slice(0, valueStart).trim();
  if (!before) return false;
  if (!/\b(?:heard|hear|hears?|read|reads?|reading|learn(?:ed|t)?|learns?|learning|saw|see|sees?|seen|noticed?|finding?|found)\b/iu.test(before)) return false;
  if (/\b(?:about|of)\b/iu.test(before)) return true;
  if (/\blearn(?:ed|t)?\b[^]*\b(?:how\s+)?to\s+(?:use|work\s+with|learn)\b$/iu.test(before)) return true;
  return false;
}

function hasEnglishDirectPronounPreferenceSupport(text: string): boolean {
  const normalizedText = text.replace(/’/gu, "'");
  if (!/^\s*(?:i|we)\b/iu.test(normalizedText)) return false;
  const lexicalPrefix = /^(?:(?:would|will|can|could|should|shall|may|might|must|do|does|did|have|has|had|really|truly|also|still|just|always|usually|definitely|certainly|probably|actually|simply|absolutely|totally|completely|firmly|strongly)\s+)*/u;
  const verbPronoun = /^(?:prefer|use|like|love|choose|pick|enjoy|favor|favour|recommend|want)\s+(?:it|them|this|that)\b/u;
  for (const clause of splitClausesBy(normalizedText, B1_EN_CLAUSE_SPLIT_RE.source)) {
    const normalized = clause.trim().toLowerCase().replace(/[.!?;:]+$/u, '').trim();
    if (!normalized) continue;
    const rest = normalized.replace(/^(?:i|we)(?:'d|'ll|'ve|'m)?\b/u, '').trim();
    if (!rest) continue;
    const withoutLexicalPrefix = rest.replace(lexicalPrefix, '');
    if (verbPronoun.test(withoutLexicalPrefix)) return true;
  }
  return false;
}

function isEnglishValueFirstExplanationClause(clause: string, valueStart: number, valueLength: number): boolean {
  if (clause.slice(0, valueStart).trim().length > 0) return false;
  const rest = clause.slice(valueStart + valueLength).trim();
  if (!rest) return false;
  return /^(?:is|are|was|were|has|have|had|works?|functions?|runs?|feels?|looks?|seems?|supports?|offers?|provides?|includes?|contains?|comes?|lets?|allows?|enables?|helps?|makes?|gives?|needs?|lacks?|becomes?|stays?|remains?|can|could|will|would|should)\b/iu.test(rest);
}

function isZhValueFirstExplanationClause(clause: string, valueStart: number, valueLength: number): boolean {
  if (clause.slice(0, valueStart).trim().length > 0) return false;
  const rest = clause.slice(valueStart + valueLength).trim();
  if (!rest) return false;
  return /^(?:很|非常|特别|挺|真|确实|是|有|可|能|支持|提供|包含|好用|不错|快|强|方便|适合|让|使|可以|能够|需要|自带|内置)/u.test(rest);
}

function isDirectUserClauseEn(clause: string, value: string, valueStart: number, trimmedClause: string): boolean {
  const trimmedPrefix = clause.slice(0, valueStart).trim();
  const rest = clause.slice(valueStart + value.length);
  if (hasEnglishThirdPartyOwnerInSuffix(rest, clause.slice(0, valueStart + value.length))) return false;
  if (trimmedPrefix.length > 0) {
    if (isDirectEnglishClausePrefix(trimmedPrefix, true)) return true;
  } else {
    if (isDirectEnglishClausePrefix(trimmedClause, true)) return true;
    if (B1_EN_SUBJECTLESS_DIRECT_RE.test(trimmedClause)) return true;
  }
  const normalizedRest = rest.trim();
  if (trimmedPrefix.length === 0) {
    if (B1_EN_RELATIVE_RE.test(rest)) return false;
    if (/\b(?:is|are|was|were)\s+(?:my|our)\s+(?:[a-z][a-z-]*(?:\s+[a-z][a-z-]*)?)\b/iu.test(rest)) return true;
    if (/\b(?:is|are)\s+(?:the\s+)?[a-z][a-z0-9 _-]*\s+(?:i|we)\s+(?:use|prefer|like|love|want|need|choose|recommend)\b/iu.test(rest)) return true;
    if (/^\s*(?:is|are|was|were|has\s+been|have\s+been|had\s+been)\s+(?:being\s+)?[a-z]+(?:ed|en|t)\s+by\s+(?:me|myself|us|ourselves)\b/iu.test(rest)) return true;
    if (/\b(?:for|to)\s+me\b/iu.test(rest)) return true;
    if (/\b(?:suits?|fits?|helps?)\s+me\b/iu.test(rest)) return true;
    if (/\b(?:which|that)\s+(?:i|we)\s+(?:use|prefer|like|love|want|need|choose|recommend)\b/iu.test(rest)) return true;
  }
  if (/^(?:using|preferring|liking|loving|choosing|picking|working\s+with)\b/iu.test(trimmedPrefix)
    && /^(?:(?:is|are)\s+)?(?:my|our)\s+(?:preference|choice|default|favou?rite|style|setup|config|configuration|editor)\b/iu.test(normalizedRest)) {
    return true;
  }
  return false;
}

function isDirectUserClause(clause: string, value: string, valueStart: number): boolean {
  const trimmedClause = clause.trim();
  if (!trimmedClause) return false;
  const hasChinese = /[\u3400-\u9fff]/u.test(clause);
  const hasLatin = /[A-Za-z]/u.test(clause);
  if (hasChinese && isDirectUserClauseZh(clause, value, valueStart, trimmedClause)) return true;
  if (hasLatin && isDirectUserClauseEn(clause, value, valueStart, trimmedClause)) return true;
  return false;
}

function isDirectUserClauseShape(clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed) return false;
  const hasChinese = /[\u3400-\u9fff]/u.test(trimmed);
  const hasLatin = /[A-Za-z]/u.test(trimmed);
  if (hasChinese && isDirectZhClauseStart(trimmed)) return true;
  if (hasLatin) {
    if (B1_EN_RELATIVE_RE.test(trimmed)) return false;
    if (isDirectEnglishClausePrefix(trimmed, true)) return true;
    if (B1_EN_SELF_ATTRIBUTE_PHRASE_RE.test(trimmed)) return true;
  }
  return false;
}

function hasAnyDirectUserClause(normalizedText: string): boolean {
  const boundaryRe = new RegExp(B1_CLAUSE_BOUNDARY_RE.source, 'giu');
  let clauseStart = 0;
  let boundary: RegExpExecArray | null;
  while ((boundary = boundaryRe.exec(normalizedText)) !== null) {
    if (isDirectUserClauseShape(normalizedText.slice(clauseStart, boundary.index))) return true;
    clauseStart = boundary.index + boundary[0].length;
    if (boundaryRe.lastIndex === boundary.index) boundaryRe.lastIndex += 1;
  }
  return isDirectUserClauseShape(normalizedText.slice(clauseStart));
}

function isPrecededByDirectFrame(normalizedText: string, clauseStart: number): boolean {
  const rawBefore = normalizedText.slice(0, clauseStart).trimEnd();
  if (!/[,，]$/u.test(rawBefore)) return false;
  const before = rawBefore.slice(0, -1);
  const boundary = Math.max(
    before.lastIndexOf('.'),
    before.lastIndexOf('!'),
    before.lastIndexOf('?'),
    before.lastIndexOf(';'),
    before.lastIndexOf('\n'),
    before.lastIndexOf('。'),
    before.lastIndexOf('！'),
    before.lastIndexOf('？'),
  );
  const segment = before.slice(boundary + 1).trim();
  if (!segment) return false;
  return isPureEnglishFrame(segment) || isPureZhFrame(segment);
}

function isPrecededByDirectLabel(normalizedText: string, clauseStart: number): boolean {
  const rawBefore = normalizedText.slice(0, clauseStart).trimEnd();
  if (!/[:：]$/u.test(rawBefore)) return false;
  const beforeColon = rawBefore.slice(0, -1);
  const boundary = Math.max(
    beforeColon.lastIndexOf('.'),
    beforeColon.lastIndexOf('!'),
    beforeColon.lastIndexOf('?'),
    beforeColon.lastIndexOf(';'),
    beforeColon.lastIndexOf('\n'),
    beforeColon.lastIndexOf(','),
    beforeColon.lastIndexOf('，'),
    beforeColon.lastIndexOf('。'),
    beforeColon.lastIndexOf('！'),
    beforeColon.lastIndexOf('？'),
  );
  const label = beforeColon.slice(boundary + 1).trim();
  if (!label) return false;
  if (B1_ALLOWED_LABEL_RE.test(label)) return true;
  if (isDirectEnglishColonSubject(label)) return true;
  const zhLabel = label.replace(/[A-Za-z0-9\s._:/-]/gu, '');
  return isDirectZhFirstPersonSubjectText(zhLabel);
}

function hasDirectTrailingRelativeSupport(normalizedText: string, valueEnd: number): boolean {
  const after = normalizedText.slice(valueEnd);
  return /^[\s,，]*[,，]\s*(?:which|that)\s+(?:i|we)\s+(?:use|prefer|like|love|want|need|choose|recommend|work\s+with|write\s+in|code\s+in|rely\s+on)\b/iu.test(after);
}

/**
 * Positive authorization for privileged fact/preference: the asserted value
 * must occur in an actively established first-person/directive clause. This
 * rejects arbitrary third-party subjects, possessives and source attributions
 * without relying only on a deny-list of report verbs or known names.
 */
function hasDirectUserAuthorization(text: string, assertedValue: string | undefined): boolean {
  if (typeof assertedValue !== 'string' || assertedValue.trim().length === 0) return false;
  const normalizedText = normalizeB1(text);
  const normalizedValue = normalizeB1(assertedValue);
  const searchText = normalizedText.toLowerCase();
  const searchValue = normalizedValue.toLowerCase();
  if (!searchText || !searchValue) return false;
  const textForClauses = searchText.length === normalizedText.length ? normalizedText : searchText;
  let foundValue = false;
  let directCount = 0;
  let neutralMention = false;
  let from = 0;
  while (from <= searchText.length - searchValue.length) {
    const index = searchText.indexOf(searchValue, from);
    if (index < 0) break;
    foundValue = true;
    const end = index + searchValue.length;
    const boundaryRe = new RegExp(B1_CLAUSE_BOUNDARY_RE.source, 'giu');
    let clauseStart = 0;
    let clauseEnd = searchText.length;
    let boundary: RegExpExecArray | null;
    while ((boundary = boundaryRe.exec(searchText)) !== null) {
      const bStart = boundary.index;
      const bEnd = boundary.index + boundary[0].length;
      if (bEnd <= index) {
        clauseStart = Math.max(clauseStart, bEnd);
      } else if (bStart >= end) {
        clauseEnd = Math.min(clauseEnd, bStart);
        break;
      }
      if (boundaryRe.lastIndex === boundary.index) boundaryRe.lastIndex += 1;
    }
    const clause = textForClauses.slice(clauseStart, clauseEnd);
    const valueStart = index - clauseStart;
    const normalizedClause = normalizeB1(clause).toLowerCase();
    const sentenceBoundaryRe = /[.!?\u3002\uff01\uff1f\n]/gu;
    let clauseSentenceStart = 0;
    const beforeClauseForSentence = textForClauses.slice(0, clauseStart);
    let sentenceBoundaryMatch: RegExpExecArray | null;
    while ((sentenceBoundaryMatch = sentenceBoundaryRe.exec(beforeClauseForSentence)) !== null) {
      clauseSentenceStart = sentenceBoundaryMatch.index + sentenceBoundaryMatch[0].length;
    }
    const frontedPrefix = textForClauses.slice(clauseSentenceStart, clauseStart).trimEnd();
    if (/[,，]$/u.test(frontedPrefix)) {
      for (const rawSegment of frontedPrefix.slice(0, -1).split(/[,，]/u)) {
        const trimmedSegment = rawSegment.trim();
        if (!trimmedSegment) continue;
        if (isTrailingAttributionFragment(trimmedSegment, assertedValue)) return false;
      }
    }
    const afterValueGlobal = textForClauses.slice(end);
    const sentenceStop = afterValueGlobal.search(/[.!?\u3002\uff01\uff1f\n]/u);
    const afterValueSentence = sentenceStop >= 0 ? afterValueGlobal.slice(0, sentenceStop) : afterValueGlobal;
    if (hasEnglishThirdPartyOwnerInSuffix(afterValueSentence, textForClauses.slice(clauseStart, end)) || hasZhThirdPartyOwnerInSuffix(afterValueSentence)) return false;
    if (sentenceStop >= 0) {
      const afterBoundary = afterValueGlobal.slice(sentenceStop + 1).trimStart();
      if (afterBoundary) {
        const nextSegments = afterBoundary.split(/[.!?\u3002\uff01\uff1f\n]+/u).map((segment) => segment.trim()).filter(Boolean);
        for (const nextSegment of nextSegments.slice(0, 12)) {
          if (isTrailingAttributionFragment(nextSegment, assertedValue)) return false;
        }
      }
    }
    if (isEnglishNeutralHearsayMentionClause(normalizedClause, valueStart)) {
      neutralMention = true;
      from = index + Math.max(1, searchValue.length);
      continue;
    }
    if (hasEnglishHearsayClause(clause) && normalizedClause.includes(searchValue)) return false;
    let occurrenceDirect = isDirectUserClause(clause, searchValue, valueStart);
    const clausePrefix = clause.slice(0, valueStart).trim();
    const clauseSuffix = clause.slice(valueStart + searchValue.length);
    const suffixHasOwner = hasEnglishThirdPartyOwnerInSuffix(clauseSuffix, clause.slice(0, valueStart + searchValue.length)) || hasZhThirdPartyOwnerInSuffix(clauseSuffix);
    if (!occurrenceDirect && clausePrefix.length === 0 && !suffixHasOwner) {
      occurrenceDirect = hasDirectTrailingRelativeSupport(textForClauses, end)
        || isPrecededByDirectFrame(textForClauses, clauseStart)
        || isPrecededByDirectLabel(textForClauses, clauseStart);
    }
    if (!occurrenceDirect) {
      if (!suffixHasOwner && (isEnglishValueFirstExplanationClause(clause, valueStart, searchValue.length)
        || isZhValueFirstExplanationClause(clause, valueStart, searchValue.length))) {
        from = index + Math.max(1, searchValue.length);
        continue;
      }
      return false;
    }
    directCount += 1;
    from = index + Math.max(1, searchValue.length);
  }
  if (!foundValue) return hasAnyDirectUserClause(textForClauses);
  if (directCount > 0) return true;
  if (neutralMention) return hasEnglishDirectPronounPreferenceSupport(textForClauses);
  return false;
}

function isEnglishDirectiveLead(segment: string): boolean {
  const normalized = segment.trim().toLowerCase();
  if (!normalized) return true;
  const tokens = normalized.split(/\s+/u).filter(Boolean);
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (/^(?:please|kindly|just|always|remember)$/u.test(token)) {
      index += 1;
      continue;
    }
    if (token === 'to' && index > 0 && tokens[index - 1] === 'remember') {
      index += 1;
      continue;
    }
    if (token === 'from' && tokens[index + 1] === 'now' && tokens[index + 2] === 'on') {
      index += 3;
      continue;
    }
    return false;
  }
  return tokens.length > 0;
}

function hasEnglishReportedSpeech(text: string, assertedValue?: string): boolean {
  const verbRe = new RegExp(B1_EN_REPORT_VERB_SOURCE_BOUNDED, 'giu');
  let match: RegExpExecArray | null;
  while ((match = verbRe.exec(text)) !== null) {
    if (typeof assertedValue === 'string' && assertedValue.trim().length > 0) {
      const lowerText = text.toLowerCase();
      const lowerValue = normalizeB1(assertedValue).toLowerCase();
      let valuePos = lowerText.indexOf(lowerValue);
      let insideValue = false;
      while (valuePos >= 0) {
        if (match.index >= valuePos && match.index < valuePos + lowerValue.length) { insideValue = true; break; }
        valuePos = lowerText.indexOf(lowerValue, valuePos + Math.max(1, lowerValue.length));
      }
      if (insideValue) continue;
    }
    const tokens = englishSubjectTokensBefore(text, match.index);
    const verb = match[0].toLowerCase();
    if (isEnglishFirstPersonActive(tokens, verb)) continue;
    const directPreferenceVerb = B1_EN_DIRECT_PREFERENCE_VERB_RE.test(verb);
    const localSegmentRaw = englishClauseSegmentBefore(text, match.index);
    if (/^\s*(?:for|of|in|with|by|on|at|from|as|about|to|into|during|before|after|without)\s+(?:(?:the|a|an|my|our|some|any|this|that)\s+)?$/iu.test(localSegmentRaw)) continue;
    if (directPreferenceVerb) {
      if (tokens.length === 0) continue;
      const localSegment = localSegmentRaw.trim();
      if (verb === 'use'
        && /\b(?:for|of|in|with|by|on|at|from|as)\s+(?:[a-z][a-z-]*\s+)?$/iu.test(localSegmentRaw)) continue;
      if (verb === 'use' && /\b(?:my|our)\s+(?:[a-z][a-z-]*\s+)*$/iu.test(localSegmentRaw)) continue;
      if (verb === 'preferred'
        && /\b(?:my|our)\s*$/iu.test(localSegmentRaw)
        && new RegExp(`^\\s+(?:${B1_EN_SELF_ATTRIBUTE_NOUN_SOURCE})\\b`, 'iu').test(text.slice(match.index + match[0].length))) continue;
      if (/\b(?:is|are|was|were|am|been|being|be)\s*$/iu.test(localSegmentRaw)
        && /^\s+by\s+(?:me|myself|us|ourselves)\b/iu.test(text.slice(match.index + match[0].length))) continue;
      if (B1_EN_SELF_ATTRIBUTE_CLAUSE_RE.test(localSegment)) continue;
      if (hasEnglishFirstPersonSubjectBeforeVerb(localSegmentRaw)) continue;
      if (isEnglishDirectiveLead(localSegmentRaw)) continue;
    }
    if (tokens.length === 0 && /^\s*[:：]/u.test(text.slice(match.index + match[0].length))) continue;
    const before = text.slice(0, match.index);
    const afterRaw = text.slice(match.index + match[0].length);
    const after = afterRaw.trimStart();
    const trailingAttribution = after === '' || /^[.!?。！？,，;；]/u.test(after) || /^so\b/iu.test(after);
    if (!trailingAttribution && hasPriorDirectUserClause(before)
      && !containsAssertedValue(text.slice(match.index), assertedValue)
      && !/^\s+(?:it|them|this|that)\b/iu.test(afterRaw)) continue;
    return true;
  }
  return false;
}

function isEnglishPerNonAttributionSource(rawSubject: string): boolean {
  const lower = rawSubject.trim().replace(/[.,;:!?]+$/u, '').toLowerCase();
  if (isEnglishSelfReferenceTarget(lower)) return true;
  if (/^(?:my|our)\s+/.test(lower)) {
    const body = lower.replace(/^(?:my|our)\s+(?:(?:own|personal|current)\s+)*/u, '');
    if (/^(?:project|projects|task|tasks|work|experience|preference|preferences|choice|setup|config)$/u.test(body)) return true;
  }
  return /^(?:se|project|task|day|week|month|year|quarter|hour|minute|second|person|user|item|request|record|session|call|file|line|page|unit|case|run|batch|message|token|document|feature|team|member|employee|student|seat|share|capita|step|visit|store|branch|country|city|site|machine|device|node|process|thread|channel|bucket|class|module|package|test|build|release|version|iteration|sprint|cycle|use|account|profile|workspace|tenant|organization|department|group|course|lesson|slide|screen|view|click|impression|transaction|order|customer|client|pixel|byte|kilobyte|megabyte|gigabyte)$/u.test(lower);
}

function hasEnglishThirdPartyPossessive(text: string, assertedValue?: string): boolean {
  const possessiveRe = /\b([A-Za-z][A-Za-z0-9.-]*)['’]s\s+(?:favorite|favourite|opinion|view|belief|claim|statement|words?|perspective|take|recommendation|suggestion|advice|preference|preferences|setup|config|configuration|profile|editor|preferred|favorite|favourite)\b/giu;
  let match: RegExpExecArray | null;
  while ((match = possessiveRe.exec(text)) !== null) {
    const rawPossessor = match[1] ?? '';
    const possessor = rawPossessor.toLowerCase();
    if (possessor === 'my' || possessor === 'our') continue;
    if (!isEnglishThirdPartyPossessor(rawPossessor)) continue;
    const before = text.slice(0, match.index);
    if (hasPriorDirectUserClause(before) && !containsAssertedValue(text.slice(match.index), assertedValue)) continue;
    return true;
  }
  const favoriteRe = /\b([A-Za-z][A-Za-z'’.-]*)\s+(?:favorite|favourite)\b/giu;
  const thirdPartyPossessorRe = B1_EN_THIRD_PARTY_POSSESSOR_RE;
  while ((match = favoriteRe.exec(text)) !== null) {
    const rawPossessor = match[1] ?? '';
    const possessor = rawPossessor.toLowerCase();
    if (possessor === 'my' || possessor === 'our') continue;
    if (!/^[A-Z]/u.test(rawPossessor) && !thirdPartyPossessorRe.test(possessor)) continue;
    const before = text.slice(0, match.index);
    if (hasPriorDirectUserClause(before) && !containsAssertedValue(text.slice(match.index), assertedValue)) continue;
    return true;
  }
  const perRe = /\bper\s+([A-Za-z\u3400-\u9fff][A-Za-z0-9'’.-\u3400-\u9fff]*(?:\s+[A-Za-z\u3400-\u9fff][A-Za-z0-9'’.-\u3400-\u9fff]*){0,3})/giu;
  while ((match = perRe.exec(text)) !== null) {
    const subject = (match[1] ?? '').trim();
    if (isEnglishPerNonAttributionSource(subject)) continue;
    return true;
  }
  return false;
}

function isFirstPersonZhSubjectText(subject: string): boolean {
  return isDirectZhFirstPersonSubjectText(subject);
}

function isNonAttributionZhSubject(subject: string, verb: string): boolean {
  const s = subject.trim();
  if (!s) return false;
  if (verb.startsWith('说') && /^(?:总的来?|简单来?|相对来?|总体来?|大体来?|一般来?|客观(?:地|来)?|严格(?:地|来)?|坦率(?:地|来)?|老实|坦白|准确|诚实(?:地)?|实话说?|换句话说?|换个角度)$/u.test(s)) {
    return true;
  }
  return isFirstPersonZhSubjectText(s);
}

function hasChineseReportedSpeech(text: string, assertedValue?: string): boolean {
  const re = new RegExp(B1_REPORTED_SPEECH_ZH_RE.source, 'gu');
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const subject = match[1] ?? '';
    const verb = match[2] ?? '';
    if (!isNonAttributionZhSubject(subject, verb)) {
      const before = text.slice(0, match.index);
      const after = text.slice(match.index + match[0].length).trimStart();
      const trailingAttribution = after === '' || /^[.!?。！？,，;；]/u.test(after) || /^so\b/iu.test(after);
      if (!trailingAttribution && hasPriorDirectUserClause(before)
        && !containsAssertedValue(text.slice(match.index), assertedValue)) {
        // direct user clause followed by unrelated trailing report is allowed
      } else {
        return true;
      }
    }
    if (re.lastIndex === match.index) re.lastIndex += 1;
  }
  return false;
}

function chineseSubjectBefore(text: string, index: number): string {
  const before = text.slice(Math.max(0, index - 48), index);
  const boundaryRe = /(?:[，,。；;：:！？!?\n]|并且|然后|但是|而且|所以|因为|同时|另外|不过|并|且|但|而|and|but|so)/gu;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = boundaryRe.exec(before)) !== null) {
    last = match.index + match[0].length;
    if (boundaryRe.lastIndex === match.index) boundaryRe.lastIndex += 1;
  }
  return before.slice(last).trim();
}

function hasChineseThirdPartyState(text: string, assertedValue?: string): boolean {
  const stateRe = new RegExp(B1_ZH_STATE_VERB_RE_SOURCE, 'gu');
  const firstPersonSelfAttrPrefixRe = new RegExp(`^(?:我|我们|咱们|本人|个人)(?:\\s*的(?:${B1_ZH_SELF_ATTRIBUTE_MODIFIER_SOURCE})*)?\\s*$`, 'u');
  let match: RegExpExecArray | null;
  while ((match = stateRe.exec(text)) !== null) {
    const statePrefix = text.slice(0, match.index);
    if (/(?:我|我们|本人|个人)(?:的|最)?$/u.test(statePrefix)) continue;
    const subject = chineseSubjectBefore(text, match.index);
    if (!subject || !/[\u3400-\u9fffA-Za-z]/u.test(subject)) continue;
    if (isFirstPersonZhSubjectText(subject)) continue;
    if (firstPersonSelfAttrPrefixRe.test(subject.trim())) continue;
    if (isPureZhFrame(subject) || stripZhLeadingAdverbs(subject).trim().length === 0) continue;
    if (/^(?:请记住|记住|帮我记住|请|要|必须|可以|应该|最好|直接|默认|以后|今后|之后)/u.test(subject)
      || /(?:请记住|帮我记住|默认|以后|今后|之后)/u.test(subject)) continue;
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + match[0].length).trimStart();
    const trailingAttribution = after === '' || /^[.!?。！？,，;；]/u.test(after) || /^so\b/iu.test(after);
    if (!trailingAttribution && hasPriorDirectUserClause(before)
      && !containsAssertedValue(text.slice(match.index), assertedValue)) continue;
    return true;
  }
  return false;
}

function hasEnglishThirdPartyFan(text: string, assertedValue?: string): boolean {
  const fanRe = /\b(?:is|are|was|were)\s+(?:a\s+)?(?:big\s+|huge\s+|massive\s+)?(?:fan|supporter|user|lover)\s+of\b/giu;
  let match: RegExpExecArray | null;
  while ((match = fanRe.exec(text)) !== null) {
    const before = text.slice(0, match.index);
    const tokens = englishSubjectTokensBefore(text, match.index);
    if (isEnglishFirstPersonActive(tokens)) continue;
    if (tokens.length === 0) continue;
    const subject = tokens.join(' ').toLowerCase();
    if (/\bmy\s+(?:mother|mom|mum|father|dad|parents?|friends?|colleague|boss|coworker|teammate|wife|husband|partner|brother|sister|teacher|doctor|professor|child|kids?|son|daughter|family|uncle|aunt|cousin|neighbou?r)\b/iu.test(subject)) return true;
    if (!/(?:^|\s)(?:i|we|my|our)(?:\s|$)/iu.test(subject)) return true;
    if (hasPriorDirectUserClause(before) && !containsAssertedValue(text.slice(match.index), assertedValue)) continue;
    return true;
  }
  return false;
}

function hasEnglishHearsayAttribution(text: string, assertedValue?: string): boolean {
  const valueNorm = typeof assertedValue === 'string' ? normalizeB1(assertedValue).toLowerCase() : '';
  if (!valueNorm) return hasEnglishHearsayClause(text);
  for (const clause of splitClausesBy(text, B1_EN_CLAUSE_SPLIT_RE.source)) {
    const normalizedClause = normalizeB1(clause).toLowerCase();
    if (!hasEnglishHearsayClause(clause)) continue;
    const valueIndex = normalizedClause.indexOf(valueNorm);
    if (valueIndex < 0) continue;
    if (isEnglishNeutralHearsayMentionClause(normalizedClause, valueIndex)) continue;
    return true;
  }
  return false;
}

function hasZhHearsayAttribution(text: string, assertedValue?: string): boolean {
  const valueNorm = typeof assertedValue === 'string' ? normalizeB1(assertedValue).toLowerCase() : '';
  if (!valueNorm) return B1_ZH_HEARSAY_SOURCE_RE.test(normalizeB1(text));
  for (const clause of splitClausesBy(text, B1_ZH_CLAUSE_SPLIT_RE.source)) {
    const normalizedClause = normalizeB1(clause).toLowerCase();
    if (B1_ZH_HEARSAY_SOURCE_RE.test(normalizedClause) && normalizedClause.includes(valueNorm)) return true;
  }
  return false;
}

function hasEnglishFirstPersonFrameThirdParty(text: string, assertedValue?: string): boolean {
  const valueNorm = typeof assertedValue === 'string' ? normalizeB1(assertedValue).toLowerCase() : '';
  for (const clause of splitClausesBy(text, B1_EN_CLAUSE_SPLIT_RE.source)) {
    const normalized = normalizeB1(clause).toLowerCase();
    if (valueNorm && !normalized.includes(valueNorm)) continue;
    const source = B1_EN_COGNITION_FRAME_RE.source.replace(/^\^/, '\\b');
    const frameRe = new RegExp(source, 'giu');
    let match: RegExpExecArray | null;
    while ((match = frameRe.exec(normalized)) !== null) {
      if (frameRe.lastIndex === match.index) frameRe.lastIndex += 1;
      const rest = normalized.slice(match.index + match[0].length).trimStart();
      if (!rest || /^[.!?,;:。！？；，：]/u.test(rest)) continue;
      if (valueNorm && rest.startsWith(valueNorm)) continue;
      if (B1_EN_SELF_ATTRIBUTE_PHRASE_RE.test(rest) && !B1_EN_RELATIVE_RE.test(rest)) continue;
      if (isDirectEnglishClausePrefix(rest, true)) continue;
      if (B1_EN_SELF_ATTRIBUTE_START_RE.test(rest) && !B1_EN_RELATIVE_RE.test(rest)) continue;
      return true;
    }
  }
  return false;
}

function clauseReferencesAssertedValue(clause: string, assertedValue?: string): boolean {
  const normalizedClause = normalizeB1(clause).toLowerCase();
  if (typeof assertedValue === 'string' && assertedValue.trim().length > 0) {
    const normalizedValue = normalizeB1(assertedValue).toLowerCase();
    if (normalizedValue && normalizedClause.includes(normalizedValue)) return true;
    const compactClause = normalizedClause.replace(/\s+/gu, '');
    const compactValue = normalizedValue.replace(/\s+/gu, '');
    if (compactValue.length >= 2 && compactClause.includes(compactValue)) return true;
  }
  if (/\b(?:it|them|this|that|the\s+editor|the\s+choice|the\s+preference|the\s+setup|the\s+config|the\s+selection|the\s+language|the\s+theme|the\s+timezone|the\s+region)\b/iu.test(normalizedClause)) return true;
  if (/[它它们这个那个该此这款那款]/u.test(normalizedClause)) return true;
  if (typeof assertedValue !== 'string' || assertedValue.trim().length === 0) {
    const tokens = matchB1ContentAtoms(clause);
    if (tokens.length < 2) return false;
    let predicateIndex = tokens.findIndex((token, index) => index >= 1 && isEnglishFinitePredicateWord(token.toLowerCase()));
    if (predicateIndex < 0) {
      predicateIndex = tokens.findIndex((token, index) => index >= 1
        && /[\p{Ll}\p{M}]/u.test(token)
        && !/^(?:it|them|this|that)$/iu.test(token));
    }
    if (predicateIndex < 0) return false;
    const predicateLower = (tokens[predicateIndex] ?? '').toLowerCase();
    const copulaPredicate = /^(?:is|are|was|were|be|am)$/iu.test(predicateLower);
    const after = tokens.slice(predicateIndex + 1);
    if (after.some((token, index) => {
      if (!/^\p{Lu}/u.test(token)) return false;
      const previous = (after[index - 1] ?? '').toLowerCase();
      if (!copulaPredicate && /^(?:at|in)$/iu.test(previous)) return false;
      return true;
    })) return true;
    return after.some((token) => /^(?:it|them|this|that)$/iu.test(token));
  }
  return false;
}

function isEnglishDifferentValueAttribution(s: string, assertedValue?: string): boolean {
  if (typeof assertedValue !== 'string' || assertedValue.trim().length === 0) return false;
  if (clauseReferencesAssertedValue(s, assertedValue)) return false;
  const tokens = matchB1ContentAtoms(s);
  if (tokens.length < 3) return false;
  for (let index = 1; index < tokens.length; index += 1) {
    if (!B1_EN_DIRECT_PREFERENCE_VERB_RE.test((tokens[index] ?? '').toLowerCase())) continue;
    const after = tokens.slice(index + 1);
    if (after.some((token) => /^\p{Lu}/u.test(token))) return true;
  }
  return false;
}

function isEnglishReportedFirstPersonOtherValuePreference(s: string, candidateText: string): boolean {
  const match = /(?:^|[\s,])(?:i|we)(?:'m|'ve|'d|'ll)?\b([^.!?;]{0,80})/iu.exec(s);
  if (!match) return false;
  const tail = match[1] ?? '';
  if (/\b(?:it|them|this|that)\b/iu.test(tail)) return false;
  const properTokens = matchB1ContentAtoms(tail).filter((token) => /^\p{Lu}/u.test(token));
  if (properTokens.length === 0) return false;
  const candidateTokens = new Set(matchB1ContentAtoms(candidateText).map((token) => token.toLowerCase()));
  if (candidateTokens.size === 0) return false;
  return properTokens.every((token) => !candidateTokens.has(token.toLowerCase()));
}
function isEnglishFeatureEffectClause(s: string): boolean {
  const head = (/^(?:the|a|an)\s+([\p{L}\p{M}][\p{L}\p{M}\p{N}'’.-]*)/iu.exec(s)?.[1] ?? '').toLowerCase();
  if (!head) return false;
  if (B1_EN_THIRD_PARTY_POSSESSOR_RE.test(head)) return false;
  if (B1_EN_COMMON_PERSON_NAME_RE.test(head)) return false;
  return /\b(?:makes?|made|helps?|helped|allows?|allowed|enables?|enabled|lets?|provides?|provided|offers?|offered|gives?|gave|supports?|supported|works?|worked|runs?|ran|improves?|improved|handles?|handled|built|integrated)\b/iu.test(s);
}

function isEnglishThirdPartyAttributionClause(clause: string, assertedValue?: string): boolean {
  let s = clause.trim().replace(/^[“"'‘「『（(]+|[”"'’」』）)。.!！?？]+$/gu, '').trim();
  if (!s) return false;
  s = normalizeB1PossessiveSpacing(s);
  if (hasUnsupportedScriptLetter(s) && !/^(?:i|we)(?:'m|'ve|'d|'ll)?\b/iu.test(s)) return true;
  if (!/\p{Script=Latin}/u.test(s)) return false;
  if (/\p{Script=Han}/u.test(s)) {
    if (isDirectZhClauseStart(s)
      || /^(?:我|我们|咱们|本人|个人|咱|请记住|帮我记住|记住|注意|请|以后|今后|之后|默认)/u.test(s)) return false;
    if (s.split(/[，,。；;：:]/u).some((part) => {
      const trimmedPart = part.trim();
      return trimmedPart.length > 0
        && /\p{Script=Han}/u.test(trimmedPart)
        && (isDirectZhClauseStart(trimmedPart)
          || /^(?:我|我们|咱们|本人|个人|咱|请记住|帮我记住|记住|注意|请|以后|今后|之后|默认)/u.test(trimmedPart));
    })) return false;
    const normalizedHan = normalizeB1(s).toLowerCase();
    const valueLower = typeof assertedValue === 'string' && assertedValue.trim().length > 0
      ? normalizeB1(assertedValue).toLowerCase().replace(/\s+/gu, '')
      : '';
    const compactHan = normalizedHan.replace(/\s+/gu, '');
    const withoutHanValue = valueLower && compactHan.includes(valueLower)
      ? compactHan.split(valueLower).join(' ')
      : compactHan;
    const latinTokens = matchB1ContentAtoms(withoutHanValue).filter((token) => /\p{Script=Latin}/u.test(token));
    if (latinTokens.length === 0) return false;
  }
  if (/^(?:of course|sure|okay|ok|well|anyway|by the way|in fact|actually|honestly|to be honest|as you know|needless to say|for sure|no doubt|indeed|really)$/iu.test(s)) return false;
  // Colon/semicolon labels and speaker clauses: analyze right half and combined clause.
  if (/[:：]/u.test(s)) {
    const colonIndex = s.search(/[:：]/u);
    const left = s.slice(0, colonIndex).trim();
    const right = s.slice(colonIndex + 1).trim();
    if (!right) return false;
    if (isEnglishThirdPartyAttributionClause(right, assertedValue)) return true;
    if (!left) return false;
    if (B1_ALLOWED_LABEL_RE.test(left) || isDirectEnglishColonSubject(left) || isDirectZhFirstPersonSubjectText(left)) return false;
    return isEnglishThirdPartyAttributionClause(`${left} ${right}`, assertedValue);
  }
  if (/^(?:i|we)(?:'m|'ve|'d|'ll)?\b/iu.test(s)) return false;
  if (isDirectEnglishClausePrefix(s, false)) return false;
  if (B1_EN_SELF_ATTRIBUTE_START_RE.test(s)) return false;
  if (hasUnsupportedScriptLetter(s)) return true;
  if (isEnglishWhatRelativeThirdPartyAttribution(s)) return true;
  if (hasEnglishUnicodePassiveAgent(s)) return true;
  if (hasEnglishUnicodeEmphaticAgent(s)) return true;
  if (/^[A-Za-z]+(?:ed|en|t)\s+by\s+(?:me|myself|us|ourselves)\b/iu.test(s)) return false;
  if (hasEnglishIndependentClauseAfterAttributionComma(s)) return false;
  if (hasEnglishThirdPartyPossessiveAttribution(s)) return true;
  if (hasEnglishExternalAttributionPhrase(s)) return true;
  if (isEnglishFeatureEffectClause(s)) return false;
  const contentTokens = matchB1ContentAtoms(s);
  const firstContentToken = contentTokens[0] ?? '';
  const firstContentLower = firstContentToken.toLowerCase();
  const normalizedAsserted = typeof assertedValue === 'string' && assertedValue.trim().length > 0
    ? normalizeB1(assertedValue).toLowerCase()
    : '';
  if (isEnglishDifferentValueAttribution(s, assertedValue)) return false;
  if (isEnglishReportedFirstPersonOtherValuePreference(s, assertedValue ?? '')) return false;
  if (firstContentLower === 'my' || firstContentLower === 'our') {
    if (!firstContentToken) return false;
    const firstPersonPossessive = /^(?:my|our)\s+([\p{L}\p{M}\p{N}\p{Extended_Pictographic}\p{S}\p{Cf}._-]+)\s*['’]\s*s\s+/iu.exec(s);
    if (firstPersonPossessive && B1_EN_TEMPORAL_POSSESSOR_RE.test((firstPersonPossessive[1] ?? '').toLowerCase())) return false;
    if (hasEnglishReportedSpeech(s, assertedValue)) return true;
    return clauseReferencesAssertedValue(s, assertedValue);
  }
  const possessiveSubject = /^([\p{L}\p{M}\p{N}\p{Extended_Pictographic}\p{S}\p{Cf}._-]+)\s*['’]\s*s\s+/u.exec(s);
  if (possessiveSubject && B1_EN_TEMPORAL_POSSESSOR_RE.test((possessiveSubject[1] ?? '').toLowerCase())) return false;
  const emphatic = /^it\s+(?:was|is)\s+(.+?)\s+(?:who|that)\b/iu.exec(s);
  if (emphatic) {
    const agent = (emphatic[1] ?? '').trim();
    if (agent && hasEnglishUnicodeEmphaticAgent(s)) return true;
  }
  if (/^(?:it|this|that|there|here)\b/iu.test(s)) return false;
  const articleSubject = /^(the|a|an)\s+([\p{L}\p{M}][\p{L}\p{M}\p{N}'’.-]*)(?:\s+(.*))?$/iu.exec(s);
  if (articleSubject) {
    const noun = articleSubject[2] ?? '';
    const rest = (articleSubject[3] ?? '').trim();
    if (!rest) return false;
    if (/['’]s$/u.test(noun)) return false;
    if (hasEnglishReportedSpeech(s, assertedValue)) return true;
    return clauseReferencesAssertedValue(s, assertedValue);
  }
  if (/^(?:he|she|they)\b/iu.test(s)) {
    return hasEnglishReportedSpeech(s, assertedValue) || clauseReferencesAssertedValue(s, assertedValue);
  }
  if (!firstContentToken) return false;
  if (normalizedAsserted && normalizeB1(s).toLowerCase().startsWith(normalizedAsserted)) return false;
  if (firstContentLower === 'per' && !clauseReferencesAssertedValue(s, assertedValue)) return false;
  if (isB1GrammarToken('enPrep', firstContentLower)
    || isB1GrammarToken('enConj', firstContentLower)
    || isB1GrammarToken('enDet', firstContentLower)
    || isB1GrammarToken('enFirstPerson', firstContentLower)
    || isB1GrammarToken('enNeg', firstContentLower)
    || isB1GrammarToken('enPoliteness', firstContentLower)
    || isB1GrammarToken('enTime', firstContentLower)
    || B1_EN_DIRECT_PREFERENCE_VERB_RE.test(firstContentLower)
    || isEnglishFiniteIrregular(firstContentLower)
    || isB1GrammarToken('enAux', firstContentLower)) return false;
  if (B1_EN_SUBJECTLESS_DIRECT_RE.test(s)) return false;
  if (/^[A-Z][a-z]+ing\b/u.test(firstContentToken)) return false;
  if (/\p{Script=Han}/u.test(firstContentToken)) {
    const normalized = normalizeB1(s).toLowerCase();
    const withoutValue = normalizedAsserted ? normalized.split(normalizedAsserted).join(' ') : normalized;
    const leftover = matchB1ContentAtoms(withoutValue);
    if (leftover.length <= 1) return false;
  }
  // value-first copular description (VS Code is fast/great) is not attribution
  if (/^(?:[\p{Lu}][\p{L}\p{M}\p{N}+.#-]*\s+){1,3}[\p{Lu}][\p{L}\p{M}\p{N}+.#-]*\s+(?:is|are|was|were)\b/u.test(s)) return false;
  if (!clauseReferencesAssertedValue(s, assertedValue) && contentTokens.length <= 2) return false;
  if (hasEnglishReportedSpeech(s, assertedValue)) return true;
  if (clauseReferencesAssertedValue(s, assertedValue)) return true;
  if (contentTokens.length === 2 && /^(?:it|them|this|that)$/iu.test(contentTokens[1] ?? '')) return true;
  if (contentTokens.length >= 3) return true;
  return false;
}
function looksLikeEnglishFullSentenceAttribution(segment: string, assertedValue?: string): boolean {
  const s = segment.trim().replace(/^[“"'‘「『（(]+|[”"'’」』）)。.!！?？]+$/gu, '').trim();
  if (!s) return false;
  if (/^(?:我|我们|咱们|本人|个人)/u.test(s)) return false;
  if (hasEnglishIndependentClauseAfterAttributionComma(s)) return false;
  const firstPersonStart = /^(?:i|we)(?:'m|'ve|'d|'ll)?\b/iu.test(s);
  if (!firstPersonStart && hasEnglishExternalAttributionPhrase(s)) return true;
  if (firstPersonStart) {
    const indirect = /\b(?:on|at|upon)\s+(?:(?:the|a|an)\s+)?(?:advice|recommendations?|suggestions?)\s+(?:of|from)\s+/iu.exec(s);
    if (indirect) {
      const tail = s.slice(indirect.index);
      if (hasEnglishExternalAttributionPhrase(tail)) return true;
    }
  }
  const leadingFrame = stripEnglishLeadingFrames(s);
  const clauseSource = leadingFrame.hadFrame ? leadingFrame.rest.trim() : s;
  const parts = clauseSource.split(/\b(?:because|since|after|before|when|while|if|though|although|but|and|so|as)\b|[,;]/iu)
    .map((part) => part.trim()).filter(Boolean);
  for (const part of parts) {
    if (isEnglishThirdPartyAttributionClause(part, assertedValue)) return true;
  }
  return false;
}

function hasEnglishFullSentenceAttribution(text: string, assertedValue?: string): boolean {
  const segments = text.split(/[.!?。！？\n]/u);
  for (const segment of segments) {
    if (looksLikeEnglishFullSentenceAttribution(segment, assertedValue)) return true;
  }
  return false;
}

function hasEnglishThirdPartyOwnerOrTarget(text: string): boolean {
  if (hasEnglishThirdPartyTargetStructure(text)) return true;
  if (hasEnglishExternalAttributionBoundary(text)) return true;
  const lower = text.toLowerCase();
  const myRe = /\b(?:my|our)\s+/gu;
  let match: RegExpExecArray | null;
  while ((match = myRe.exec(lower)) !== null) {
    const tail = lower.slice(match.index);
    if (B1_EN_SELF_ATTRIBUTE_START_RE.test(tail)) continue;
    const ordinaryPossessiveOwner = /^(?:my|our)\s+([a-z][a-z'.-]*)['’]s\b/u.exec(tail)?.[1] ?? '';
    if (/^(?:my|our)\s+[a-z][a-z'-]*(?:\s+[a-z][a-z'-]*){0,2}\s+(?:preference|preferences|setup|config|configuration|settings?|profile|opinion|view|choice|default|editor|timezone|region|language|theme|style|workflow|environment|system|device|laptop|computer|account)\b/u.test(tail)) {
      if (ordinaryPossessiveOwner && !isEnglishThirdPartyPossessor(ordinaryPossessiveOwner)) continue;
      return true;
    }
  }
  const targetRe = /\b(?:editor|theme|timezone|region|language|preference|preferences|setup|config|configuration|settings?|profile|default|choice|favou?rite|favourite|style|workflow|environment)\s+(?:preference\s+)?(?:for|of|belonging\s+to)\s+((?:[A-Za-z\u3400-\u9fff][A-Za-z0-9\u3400-\u9fff'’+#.-]*\s+)*?[A-Za-z\u3400-\u9fff][A-Za-z0-9\u3400-\u9fff'’+#.-]*)\s+(?:is|are|was|were)\b/giu;
  while ((match = targetRe.exec(text)) !== null) {
    const rawTarget = (match[1] ?? '').trim();
    if (!rawTarget) continue;
    if (isEnglishNonOwnerAttributionPhrase(rawTarget, 'for')) continue;
    if (isEnglishThirdPartyTargetPhrase(rawTarget)) return true;
  }
  return false;
}

function hasZhFirstPersonFrameThirdParty(text: string, assertedValue?: string): boolean {
  const valueNorm = typeof assertedValue === 'string' ? normalizeB1(assertedValue).toLowerCase() : '';
  for (const clause of splitClausesBy(text, B1_ZH_CLAUSE_SPLIT_RE.source)) {
    const normalized = normalizeB1(clause);
    if (valueNorm && !normalized.toLowerCase().includes(valueNorm)) continue;
    const frameRe = /(?:我个人|我本人|我)(?:(?:个人|自己|一直|始终|平时|通常|一般|现在|目前|主要|也|都|不|没|没有|很|最|比较|非常|特别|真的|确实|其实|当然|还是|更|挺|蛮|超|十分|相当|总是|经常|常常|时常|向来|一向|从未|从来不|从不|偶尔|有时|已经|曾经|曾|早就|早已|刚|刚刚|才|又|还|再|只|仅仅|就|强烈|必须|务必|一定|会|可以|能|能够|愿意|希望|想要|想|打算|计划|准备|并)[，,\s]*)*(?:的(?:意思|看法|观点|意见|建议|想法)(?:(?:就)?是|为)?|觉得|认为|知道|猜|相信|听说|感觉|发现|意识到|记得|忘记|忘了|以为|看(?:到)?(?!来)|表示|说(?!来|明|法|话|服|起|到|唱|谎|笑)(?:过|道)?|讲|建议|解释(?:一下|一遍|下)?|强调(?:一下|一遍|下)?|指出|提到(?:过|一下)?|坦白(?:说)?|老实(?:说)?|简单(?:来说|说)?|严格(?:来说|说)?|客观(?:地说|说)?|告诉(?:我)?|回答|承认|宣布|声称|表明|说明|透露|回复|谈到|写过|写着|确认|补充|提醒)/gu;
    let match: RegExpExecArray | null;
    while ((match = frameRe.exec(normalized)) !== null) {
      if (frameRe.lastIndex === match.index) frameRe.lastIndex += 1;
      const rest = normalized.slice(match.index + match[0].length).replace(/^[\s，,]+/u, '');
      if (!rest || /^[.!?,;:。！？；，：]/u.test(rest)) continue;
      if (valueNorm && rest.toLowerCase().startsWith(valueNorm)) continue;
      if (isDirectZhClauseStart(rest) || isDirectZhFirstPersonSubjectText(rest)) continue;
      if (/^[A-Za-z][A-Za-z0-9._-]*\b/u.test(rest)) continue;
      return true;
    }
  }
  return false;
}

function hasZhSubjectlessOwnershipAttribution(text: string, assertedValue?: string): boolean {
  const valueNorm = typeof assertedValue === 'string' ? normalizeB1(assertedValue).toLowerCase() : '';
  const ownerIsValue = (owner: string): boolean => {
    const normalizedOwner = normalizeB1(owner).toLowerCase();
    return valueNorm.length > 0 && normalizedOwner.startsWith(valueNorm);
  };
  const ownerOfRe = /(?:使用|用|选择|选|喜欢|偏好|偏爱|采用|坚持|保持|配置|设置|推荐|部署|决定|建议|提出|选用|选定|购买|买|安装|换成|改用|启用)[^，,。；;：:！？!?\n]{0,40}?是\s*([^，,。；;：:！？!?\n]{1,24}?)的(?:主意|决定|想法|意思|建议|推荐|选择|偏好|观点|看法|要求|命令|规定|指示|意图|安排|创意|点子|主张)/gu;
  let match: RegExpExecArray | null;
  while ((match = ownerOfRe.exec(text)) !== null) {
    const owner = (match[1] ?? '').trim();
    if (!owner || B1_ZH_EVALUATIVE_OWNER_RE.test(owner)) continue;
    if (!ownerIsValue(owner) && !isDirectZhFirstPersonSubjectText(owner)) return true;
  }
  const ownerByRe = /(?:使用|用|选择|选|喜欢|偏好|偏爱|采用|坚持|保持|配置|设置|推荐|部署|决定|建议|提出|选用|选定|购买|买|安装|换成|改用|启用)[^，,。；;：:！？!?\n]{0,40}?的是\s*([^，,。；;：:！？!?\n]{1,24})/gu;
  while ((match = ownerByRe.exec(text)) !== null) {
    const owner = (match[1] ?? '').trim();
    if (!owner || B1_ZH_EVALUATIVE_OWNER_RE.test(owner)) continue;
    if (!ownerIsValue(owner) && !isDirectZhFirstPersonSubjectText(owner)) return true;
  }
  return false;
}

function hasZhSourceAttribution(text: string): boolean {
  const sourceRe = /(?:根据|按照|依据|依照|基于|据)\s*([^，,。；;：:！？!?\n]{1,32})\s*[，,：:]/gu;
  let match: RegExpExecArray | null;
  while ((match = sourceRe.exec(text)) !== null) {
    const source = (match[1] ?? '').trim();
    if (!source) continue;
    if (isDirectZhFirstPersonSubjectText(source)) continue;
    return true;
  }
  return false;
}

function hasColonAttribution(text: string, assertedValue?: string): boolean {
  const colonRe = /[:：]/gu;
  let match: RegExpExecArray | null;
  while ((match = colonRe.exec(text)) !== null) {
    const afterRaw = text.slice(match.index + 1).trimStart();
    const after = afterRaw.replace(/^["“'‘「『]\s*/u, '');
    const directAfter = /^(?:I\b|I'm\b|I've\b|I'd\b|I'll\b|my\b|we\b|our\b|me\b|please\b|remember\b|note\b|use\b|prefer\b|请记住|以后|今后|默认|记住|注意|使用|用|我喜欢|我使用|我偏好|我认为|我建议|我表示|我提到|我想|我的|我)/iu.test(after);
    if (!directAfter && !containsAssertedValue(afterRaw, assertedValue)) continue;
    const before = text.slice(Math.max(0, match.index - 120), match.index);
    const segmentStart = Math.max(
      before.lastIndexOf('\n'),
      before.lastIndexOf('.'),
      before.lastIndexOf('!'),
      before.lastIndexOf('?'),
      before.lastIndexOf(';'),
      before.lastIndexOf('。'),
      before.lastIndexOf('！'),
      before.lastIndexOf('？'),
    ) + 1;
    const subject = before.slice(segmentStart).trim();
    if (!subject) continue;
    const lower = subject.toLowerCase();
    if (/\bmy\s+(?:mother|mom|mum|father|dad|parents?|friends?|colleague|boss|coworker|teammate|wife|husband|partner|brother|sister|teacher|doctor|professor|child|kids?|son|daughter|family|uncle|aunt|cousin|neighbou?r)\b/iu.test(lower)) return true;
    if (/(?:我妈|我的?妈|我母亲|我父亲|我爸|我朋友|我同事|我老师|我老板|我同学|我家人|我闺蜜|我室友|我哥哥|我姐姐|我弟弟|我妹妹|我老婆|我老公|我妻子|我丈夫|我女朋友|我男朋友|我孩子|我医生|我教授|我们公司|我公司|我的(?:妈|母亲|父亲|朋友|同事|老师|老板|同学|家人|闺蜜|室友|哥哥|姐姐|弟弟|妹妹|老婆|老公|妻子|丈夫|女朋友|男朋友|孩子|医生|教授|公司|团队|部门|单位))/u.test(subject)) return true;
    const zhSubject = subject.replace(/[A-Za-z0-9\s._:/-]/gu, '');
    const isZhAddresseeSubject = /^我(?:告诉|通知|提醒|问|对|跟|向|给|和)[^，,。；;：:！？!?\n]{1,16}$/u.test(subject)
      && /(?:告诉|通知|提醒|问|对|跟|向|给|和)/u.test(subject);
    if (isZhAddresseeSubject) {
      if (directAfter) continue;
      return true;
    }
    if (isDirectEnglishColonSubject(subject)
      || isDirectZhFirstPersonSubjectText(zhSubject)
      || B1_ALLOWED_LABEL_RE.test(subject)) continue;
    if (/[A-Za-z\u3400-\u9fff]/.test(subject)) return true;
  }
  return false;
}

/** Structural directness classification rule ids (pure in-memory, test-readable). */
export type B1DirectnessRuleId =
  | 'empty'
  | 'scope_truncated'
  | 'pasted_fence'
  | 'pasted_blockquote'
  | 'external_url'
  | 'external_source'
  | 'hearsay'
  | 'third_party_owner'
  | 'possessive_attribution'
  | 'third_party_attribution'
  | 'reported_speech'
  | 'external_quote'
  | 'structured_payload'
  | 'missing_direct_support'
  | 'first_person_direct_assertion'
  | 'no_external_signal';

export interface B1DirectnessClassification {
  trusted: boolean;
  ruleId: B1DirectnessRuleId;
}

/** Bounded authorization window (code units) around the verified quote span. */
const B1_AUTH_CONTEXT_WINDOW_CHARS = 2048;
const B1_AUTH_CONTEXT_TRUNCATED_MARKER = '__B1_AUTH_CONTEXT_TRUNCATED__';

/** Classify directness without side effects; callers map trusted=false to existing reasons. */
export function classifyB1Directness(
  text: string,
  assertedValue?: string,
  options?: { requireDirectSupport?: boolean },
): B1DirectnessClassification {
  const reject = (ruleId: B1DirectnessRuleId): B1DirectnessClassification => ({ trusted: false, ruleId });
  if (typeof text !== 'string' || text.length === 0) return { trusted: true, ruleId: 'empty' };
  let trimmed = text.trim();
  if (!trimmed) return { trusted: true, ruleId: 'empty' };
  // Whitespace around possessive apostrophe (`John ’s`, `John ’ s`) must not
  // create a gap that changes owner attribution.
  text = normalizeB1PossessiveSpacing(text);
  trimmed = text.trim();
  if (text.includes(B1_AUTH_CONTEXT_TRUNCATED_MARKER)) return reject('scope_truncated');
  if (/```|~~~/u.test(text)) return reject('pasted_fence');
  if (/(^|\n)\s*>\s?/u.test(text)) return reject('pasted_blockquote');
  if (/https?:\/\/\S+/iu.test(text)) return reject('external_url');
  if (B1_TOOL_OUTPUT_RE.test(text) || B1_ACCORDING_RE.test(text)) return reject('external_source');
  if (B1_THIRD_PARTY_EN_RE.test(text) || B1_THIRD_PARTY_ZH_RE.test(text)) return reject('external_source');
  if (hasEnglishHearsayAttribution(text, assertedValue) || hasZhHearsayAttribution(text, assertedValue)) return reject('hearsay');
  if (hasEnglishThirdPartyOwnerOrTarget(text)) return reject('third_party_owner');
  if (hasEnglishThirdPartyPossessiveAttribution(text)) return reject('possessive_attribution');
  if (hasEnglishFullSentenceAttribution(text, assertedValue)
    || hasChineseThirdPartyAttributionFragment(text)
    || hasZhSubjectlessOwnershipAttribution(text, assertedValue)) return reject('third_party_attribution');
  if (!assertedValue
    && (hasEnglishFirstPersonFrameThirdParty(text, assertedValue)
      || hasZhFirstPersonFrameThirdParty(text, assertedValue))) return reject('reported_speech');
  if (hasEnglishReportedSpeech(text, assertedValue) || hasChineseReportedSpeech(text, assertedValue)) return reject('reported_speech');
  if (hasEnglishThirdPartyPossessive(text, assertedValue)
    || hasEnglishThirdPartyFan(text, assertedValue)
    || hasChineseThirdPartyState(text, assertedValue)) return reject('third_party_owner');
  if (hasZhSourceAttribution(text) || hasColonAttribution(text, assertedValue)) return reject('reported_speech');
  if (B1_REPORTED_QUOTE_EN_RE.test(text) || B1_REPORTED_QUOTE_ZH_RE.test(text)) return reject('reported_speech');
  if (B1_WRAPPED_QUOTE_RE.test(trimmed)) return reject('external_quote');
  if (B1_THIRD_PERSON_CLAUSE_EN_RE.test(text) || B1_THIRD_PERSON_CLAUSE_ZH_RE.test(text)) return reject('third_party_owner');
  if (/^\s*[{[]/u.test(trimmed)) return reject('structured_payload');
  if (options?.requireDirectSupport === true && !hasDirectUserAuthorization(text, assertedValue)) {
    return reject('missing_direct_support');
  }
  return {
    trusted: true,
    ruleId: options?.requireDirectSupport === true ? 'first_person_direct_assertion' : 'no_external_signal',
  };
}

/** True for pasted/quoted/third-party/tool/webpage text that is not the user's own direct statement. */
export function hasPastedExternalContent(
  text: string,
  assertedValue?: string,
  options?: { requireDirectSupport?: boolean },
): boolean {
  return !classifyB1Directness(text, assertedValue, options).trusted;
}

function isInsideFencedCode(text: string, pos: number): boolean {
  let offset = 0;
  let open = false;
  for (const line of text.split('\n')) {
    const lineEnd = offset + line.length;
    if (/^\s*(?:```|~~~)/u.test(line)) open = !open;
    if (pos >= offset && pos <= lineEnd && open) return true;
    offset = lineEnd + 1;
  }
  return false;
}

const B1_EN_SENTENCE_ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc', 'inc', 'ltd', 'co', 'corp',
  'no', 'fig', 'approx', 'dept', 'est', 'gen', 'col', 'sgt', 'capt', 'lt', 'rev', 'hon', 'pres',
  'gov', 'sen', 'rep', 'mt', 'ft', 'ave', 'blvd', 'rd', 'sq', 'min', 'max', 'al', 'ed', 'eds',
  'vol', 'vols', 'pp', 'p', 'ch', 'sec', 'art', 'para', 'ref', 'eq', 'tel', 'ext',
]);

function isTrueSentenceBoundaryDot(text: string, index: number): boolean {
  const prev = text[index - 1] ?? '';
  const next = text[index + 1] ?? '';
  if (/\d/.test(prev) && /\d/.test(next)) return false;
  const windowText = text.slice(Math.max(0, index - 6), Math.min(text.length, index + 7));
  if (/\.\s*\.\s*\./u.test(windowText)) return false;
  const upto = text.slice(0, index + 1);
  if (/(?:^|[^A-Za-z])(?:[A-Za-z]{1,3}\.){2,}$/u.test(upto)) return false;
  const word = /([A-Za-z]+)$/u.exec(text.slice(0, index))?.[1]?.toLowerCase();
  if (word && B1_EN_SENTENCE_ABBREVIATIONS.has(word)) return false;
  const rest = text.slice(index + 1);
  const match = /^([”"'’」』)\]]*)(\s*)(.*)$/su.exec(rest);
  if (!match) return false;
  const closing = match[1] ?? '';
  const whitespace = match[2] ?? '';
  const remainder = match[3] ?? '';
  if (remainder.length === 0) return true;
  if (closing.length === 0 && whitespace.length === 0) return false;
  return /^[A-Z]/u.test(remainder);
}

function findLastTrueSentenceBoundary(text: string): number {
  let last = -1;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '。' || ch === '！' || ch === '？' || ch === '!' || ch === '?') {
      last = index;
    } else if (ch === '.' && isTrueSentenceBoundaryDot(text, index)) {
      last = index;
    }
  }
  return last;
}

/** Context around the verified quote for directness checks (bounded window, fence aware). */
function isTrailingAttributionFragment(segment: string, assertedValue?: string): boolean {
  const s = normalizeB1PossessiveSpacing(segment.trim());
  if (!s) return false;
  if (isEnglishDifferentValueAttribution(s, assertedValue)) return false;
  if (hasEnglishIndependentClauseAfterAttributionComma(s)) return false;
  if (hasEnglishThirdPartyPossessiveAttribution(s)) return true;
  if (looksLikeEnglishExternalAttributionFragment(s) && hasEnglishExternalAttributionPhrase(s)) return true;
  if (looksLikeEnglishFullSentenceAttribution(s, assertedValue)) return true;
  if (looksLikeChineseThirdPartyAttributionFragment(s)) return true;
  return false;
}

export function resolveQuoteContext(entry: {
  quote: string;
  quoteKind?: string;
  chunk?: { text: string };
  meta?: { spanStart?: number; spanEnd?: number };
}): string {
  const chunk = entry.chunk;
  const quote = typeof entry.quote === 'string' ? entry.quote : '';
  if (!chunk || typeof chunk.text !== 'string' || entry.quoteKind === 'summary') return quote;
  const start = entry.meta?.spanStart;
  const end = entry.meta?.spanEnd;
  if (typeof start !== 'number' || typeof end !== 'number' || start < 0 || end > chunk.text.length) {
    return quote;
  }
  if (isInsideFencedCode(chunk.text, start)) {
    // Include a fence marker so the shared pasted/external detector rejects it.
    return '```\n' + chunk.text.slice(Math.max(0, start - 200), Math.min(chunk.text.length, end + 120));
  }
  // Prefix: bounded authorization scope around the quote span (fixed window
  // plus its containing/adjacent sentence), never an unbounded message scan.
  // If the containing sentence itself extends past the window, emit a
  // fail-closed truncation marker so an out-of-window speaker cannot be lost.
  const prefixWindowStart = Math.max(0, start - B1_AUTH_CONTEXT_WINDOW_CHARS);
  const before = chunk.text.slice(prefixWindowStart, start);
  const lastSentenceBoundary = findLastTrueSentenceBoundary(before);
  let prefix = lastSentenceBoundary >= 0
    ? before.slice(lastSentenceBoundary + 1)
    : before;
  if (lastSentenceBoundary >= 0) {
    const preceding = before.slice(0, lastSentenceBoundary);
    const priorBoundary = findLastTrueSentenceBoundary(preceding);
    const prevSegment = preceding.slice(priorBoundary + 1).trim();
    if (prevSegment) {
      const prevCore = normalizeB1PossessiveSpacing(prevSegment.replace(/[.!?。！？]+$/u, '').trim());
      if (prevCore && !isEnglishReportedFirstPersonOtherValuePreference(prevCore, quote)
        && isTrailingAttributionFragment(prevCore)
        && clauseReferencesAssertedValue(prevCore, undefined)) {
        prefix = `${prevSegment}${before[lastSentenceBoundary] ?? '.'} ${prefix}`;
      }
    }
  }
  if (lastSentenceBoundary < 0 && prefixWindowStart > 0) {
    prefix = `${B1_AUTH_CONTEXT_TRUNCATED_MARKER} ${prefix}`;
  }
  const fenceLines = [...prefix.matchAll(/(?:^|\n)[^\n]*(?:```|~~~)[^\n]*(?:\n|$)/g)];
  if (fenceLines.length > 0) {
    const lastFence = fenceLines[fenceLines.length - 1]!;
    prefix = prefix.slice((lastFence.index ?? 0) + lastFence[0].length);
  }
  const quoteLineStart = chunk.text.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  const quoteLinePrefix = chunk.text.slice(quoteLineStart, start);
  if (!/^\s*>\s?/u.test(quoteLinePrefix)) {
    prefix = prefix.replace(/(?:^|\n)[ \t]*>[^\n]*(?:\n|$)/gu, (matched) => (matched.endsWith('\n') ? '\n' : ''));
  }
  // Suffix: only the quote's own clause. Immediate trailing attribution
  // (", he said." / ", John claims." / "; he said so" / `"...," he said.`) is
  // included so it can be rejected, while a following independent clause or
  // sentence on the same line and any code fence outside the quote are not.
  const quoteText = chunk.text.slice(start, end);
  const after = chunk.text.slice(end, end + B1_AUTH_CONTEXT_WINDOW_CHARS);
  let suffix = '';
  const attrAtStart = (rest: string): number => {
    const re = new RegExp(String.raw`^\s*${B1_EN_SUBJECT_SOURCE}\s+(?:${B1_EN_REPORT_VERB_SOURCE})\b`, 'iu');
    const matched = re.exec(rest);
    return matched ? matched[0].length : 0;
  };
  if (after.length > 0) {
    const closing = /^[.,;!?]?\s*["”'’」』][.,;!?]?\s*/u.exec(after);
    if (closing) {
      const rest = after.slice(closing[0].length);
      const attrLen = attrAtStart(rest.replace(/^[,;]\s*/u, ''));
      if (attrLen > 0) {
        const prefixPunct = /^[,;]\s*/u.exec(rest)?.[0].length ?? 0;
        suffix = after.slice(0, closing[0].length + prefixPunct + attrLen);
      } else {
        suffix = after.slice(0, closing[0].length).trimEnd();
      }
    } else if (!/[.!?。！？]$/u.test(quoteText)) {
      const next = after[0]!;
      if (next === '\n' || next === '\r') {
        suffix = '';
      } else if ('.!?。！？'.includes(next)) {
        suffix = next;
      } else if (next === ',' || next === ';') {
        const delim = next;
        const rest = after.slice(1);
        const perMatch = /^(\s*per\s+[^,.;!?]{1,40})/iu.exec(rest);
        if (perMatch) {
          suffix = after.slice(0, 1 + perMatch[0].length);
        } else if (delim === ';') {
          const term = rest.search(/[.!?。！？\n\r]/u);
          suffix = term >= 0
            ? after.slice(0, 1 + term + (/[.!?。！？]/u.test(rest[term] ?? '') ? 1 : 0))
            : after;
        } else {
          const attrLen = attrAtStart(rest);
          if (attrLen > 0) {
            suffix = after.slice(0, 1 + attrLen);
          } else {
            const term = rest.search(/[.!?。！？\n\r]/u);
            suffix = term >= 0
              ? after.slice(0, 1 + term + (/[.!?。！？]/u.test(rest[term] ?? '') ? 1 : 0))
              : after;
          }
        }
      } else {
        const term = after.search(/[.!?。！？\n\r]/u);
        suffix = term >= 0
          ? after.slice(0, term + (/[.!?。！？]/u.test(after[term] ?? '') ? 1 : 0))
          : after;
      }
    }
  }
  const quoteEndsSentence = /[.!?。！？]$/u.test(quoteText);
  const afterBoundaryStart = /^[.!?。！？\n\r]/u.test(after);
  const suffixEndsBoundary = suffix.length > 0 && /[.!?。！？\n\r]$/u.test(suffix);
  if (after.length > suffix.length && (quoteEndsSentence || afterBoundaryStart || suffixEndsBoundary)) {
    let cursor = suffix.length;
    let appended = '';
    let iterations = 0;
    while (cursor < after.length && iterations < 30) {
      iterations += 1;
      const remaining = after.slice(cursor);
      if (remaining.includes('```') || remaining.includes('~~~')) break;
      const lead = /^[\s.!?。！？;；:：,，]+/u.exec(remaining);
      const leadLen = lead ? lead[0].length : 0;
      const body = remaining.slice(leadLen);
      if (!body.trim()) break;
      const termMatch = /[.!?。！？\n\r]/u.exec(body);
      const segEnd = termMatch ? termMatch.index : body.length;
      const segment = body.slice(0, segEnd).trim();
      const endOffset = termMatch ? segEnd + termMatch[0].length : body.length;
      cursor += leadLen + endOffset;
      if (!segment) continue;
      if (!isEnglishReportedFirstPersonOtherValuePreference(segment, quoteText)
        && isTrailingAttributionFragment(segment)) {
        appended += `${appended ? ' ' : ''}${segment}`;
      }
    }
    if (appended) {
      const baseSuffix = suffix.replace(/\s+$/u, '');
      suffix = baseSuffix ? `${baseSuffix} ${appended}` : ` ${appended}`;
    }
  }
  const fenceIdx = suffix.search(/```|~~~/u);
  if (fenceIdx >= 0) suffix = suffix.slice(0, fenceIdx);
  return prefix + quoteText + suffix;
}

/** Direct user statement/preference check: reject pasted/quoted/third-party contexts. */
export function isDirectUserStatementContext(
  context: string,
  assertedValue?: string,
  options?: { requireDirectSupport?: boolean },
): boolean {
  return !hasPastedExternalContent(context, assertedValue, options);
}

function isUserDirective(quote: string): boolean {
  const trimmed = quote.trim();
  if (!trimmed) return false;
  if (hasPastedExternalContent(trimmed)) return false;
  // Conservative first-person/direct imperative markers only.
  return /^(?:请|记住|以后|今后|之后|默认|你?要|必须|always|please|kindly|remember|from now on|use\s+|prefer\s+|always use\b|I want you to\b)/iu.test(trimmed)
    || /(?:请记住|帮我记住|以后请|下次请|默认使用|always use|remember to\b|from now on)/iu.test(trimmed);
}

function visibleLimit(chunk: B1EvidenceChunk): number {
  if (typeof chunk.transcriptVisibleChars === 'number' && Number.isFinite(chunk.transcriptVisibleChars)) {
    return Math.min(Math.max(0, Math.floor(chunk.transcriptVisibleChars)), chunk.text.length);
  }
  return chunk.transcriptTruncated === true ? 0 : chunk.text.length;
}

/**
 * Resolve candidate evidence against verified chunks. Strictly derives span/hash/
 * normalization versions server-side; model offsets/hashes/roles are ignored.
 */
export function resolveCandidateEvidence(
  rawEvidence: unknown,
  chunks: readonly B1EvidenceChunk[],
  options: B1EvidenceResolveOptions,
): B1EvidenceResolution {
  if (!unicodeSupported(options.runtimeUnicodeSupported)) {
    return { ok: false, reason: 'evidence_unicode_unsupported' };
  }
  const rawList = Array.isArray(rawEvidence) ? rawEvidence : [];
  const requireEvidence = options.requireEvidence !== false;
  if (rawList.length === 0) {
    return requireEvidence ? { ok: false, reason: 'evidence_missing' } : { ok: true, evidence: [] };
  }
  if (rawList.length > B1_MAX_EVIDENCE_PER_CANDIDATE) {
    return { ok: false, reason: 'evidence_too_many' };
  }
  if (Buffer.byteLength(JSON.stringify(rawEvidence), 'utf8') > B1_MAX_EVIDENCE_JSON_BYTES) {
    return { ok: false, reason: 'evidence_payload_too_large' };
  }
  const bySource = new Map<string, B1EvidenceChunk>();
  for (const chunk of chunks) {
    if (bySource.has(chunk.sourceChunkId)) {
      return { ok: false, reason: 'evidence_chunk_ambiguous' };
    }
    bySource.set(chunk.sourceChunkId, chunk);
  }
  const resolved: B1ResolvedEvidence[] = [];
  const seenEvidenceKeys = new Set<string>();
  for (let index = 0; index < rawList.length; index += 1) {
    const raw = rawList[index];
    if (!isObject(raw)) return { ok: false, reason: 'evidence_missing', evidenceIndex: index };
    const sourceChunkId = raw.sourceChunkId;
    if (typeof sourceChunkId !== 'string' || sourceChunkId.length === 0) {
      // Old messageId-only reference: ambiguous when the message has multiple parts.
      if (isMessageIdAmbiguous(raw.messageId, roleOf(raw.role), chunks)) {
        return { ok: false, reason: 'evidence_chunk_ambiguous', evidenceIndex: index };
      }
      return { ok: false, reason: 'evidence_missing', evidenceIndex: index };
    }
    if (!B1_SOURCE_CHUNK_ID_RE.test(sourceChunkId)) {
      return { ok: false, reason: 'evidence_chunk_ambiguous', evidenceIndex: index };
    }
    const chunk = bySource.get(sourceChunkId);
    if (!chunk) {
      // Old messageId-only may be ambiguous even if source id unknown.
      if (isMessageIdAmbiguous(raw.messageId, roleOf(raw.role), chunks)) {
        return { ok: false, reason: 'evidence_chunk_ambiguous', evidenceIndex: index };
      }
      return { ok: false, reason: 'evidence_chunk_ambiguous', evidenceIndex: index };
    }
    const messageId = raw.messageId;
    if (messageId !== undefined && messageId !== null) {
      if (typeof messageId !== 'string' || messageId !== chunk.messageId) {
        return { ok: false, reason: 'evidence_chunk_ambiguous', evidenceIndex: index };
      }
    }
    // Model-supplied role is ignored; if wire role is present it must match chunk.
    if (raw.role !== undefined && raw.role !== null) {
      if (typeof raw.role !== 'string' || raw.role !== chunk.role) {
        return { ok: false, reason: 'evidence_chunk_ambiguous', evidenceIndex: index };
      }
    }
    if (typeof raw.messageId !== 'string' || raw.messageId.length === 0) {
      return { ok: false, reason: 'evidence_missing', evidenceIndex: index };
    }
    const quote = raw.quote;
    if (typeof quote !== 'string' || quote.length === 0) {
      return { ok: false, reason: 'evidence_missing', evidenceIndex: index };
    }
    if (!quoteLimitsOk(quote)) {
      return { ok: false, reason: 'evidence_quote_too_large', evidenceIndex: index };
    }
    if (raw.quoteKind === undefined || raw.quoteKind === null) {
      return { ok: false, reason: 'evidence_quote_kind_invalid', evidenceIndex: index };
    }
    const quoteKind = raw.quoteKind;
    if (quoteKind !== 'quote' && quoteKind !== 'summary') {
      return { ok: false, reason: 'evidence_quote_kind_invalid', evidenceIndex: index };
    }
    const quoteText = String(quote);
    const duplicateKey = `${sourceChunkId}\u0000${quoteText}\u0000${quoteKind}`;
    if (seenEvidenceKeys.has(duplicateKey)) {
      return { ok: false, reason: 'evidence_quote_ambiguous', evidenceIndex: index };
    }
    seenEvidenceKeys.add(duplicateKey);
    const detailRef: B1DetailRef = {
      detailDomain: options.detailDomain,
      detailKind: chunk.detailKind ?? (chunk.role === 'tool' ? 'tool_output' : 'raw_chunk'),
      threadId: options.threadId,
      chunkIndex: chunk.chunkIndex,
      contentHash: chunk.contentHash,
      sourceChunkId: chunk.sourceChunkId,
      messageId: chunk.messageId,
      role: chunk.role,
    };
    const atValid = chunk.atValid !== false
      && typeof chunk.at === 'number'
      && Number.isFinite(chunk.at)
      && chunk.at > 0;
    const base = {
      sourceChunkId: chunk.sourceChunkId,
      messageId: chunk.messageId,
      role: chunk.role,
      at: atValid ? chunk.at! : 0,
      chunkIndex: chunk.chunkIndex,
      contentHash: chunk.contentHash,
      detailRef,
    };
    if (quoteKind === 'summary') {
      resolved.push({
        meta: {
          ...base,
          quoteHash: null,
          spanStart: 0,
          spanEnd: 0,
          quoteLength: 0,
          normalizationVersion: B1_NORMALIZATION_VERSION,
          unicodeVersion: B1_NORMALIZATION_UNICODE_VERSION,
          verification: 'summary_only',
          quoteKind: 'summary',
        },
        chunk,
        quote: quoteText,
        atValid,
        quotedRole: chunk.role,
        verification: 'summary_only',
        quoteKind: 'summary',
      });
      continue;
    }
    const span = computeQuoteSpan(chunk.text, quoteText);
    if (!span.ok) {
      if (span.reason === 'quote_ambiguous') {
        return { ok: false, reason: 'evidence_quote_ambiguous', evidenceIndex: index };
      }
      if (span.reason === 'quote_empty') {
        return { ok: false, reason: 'evidence_missing', evidenceIndex: index };
      }
      return { ok: false, reason: 'evidence_quote_mismatch', evidenceIndex: index };
    }
    const promptVisible = visibleLimit(chunk);
    if (span.spanEnd > promptVisible || (chunk.transcriptTruncated === true && chunk.transcriptVisibleChars === undefined)) {
      return { ok: false, reason: 'evidence_not_in_prompt_visible_range', evidenceIndex: index };
    }
    // Strict re-verification with both fixed version fields.
    if (!verifyQuoteSpan(chunk.text, span)) {
      return { ok: false, reason: 'evidence_quote_mismatch', evidenceIndex: index };
    }
    const slice = chunk.text.slice(span.spanStart, span.spanEnd);
    if (slice.length !== span.quoteLength
      || sha256HexUtf8(slice) !== span.quoteHash) {
      return { ok: false, reason: 'evidence_quote_mismatch', evidenceIndex: index };
    }
    resolved.push({
      meta: {
        ...base,
        quoteHash: span.quoteHash,
        spanStart: span.spanStart,
        spanEnd: span.spanEnd,
        quoteLength: span.quoteLength,
        normalizationVersion: B1_NORMALIZATION_VERSION,
        unicodeVersion: B1_NORMALIZATION_UNICODE_VERSION,
        verification: 'verified',
        quoteKind: 'quote',
      },
      chunk,
      quote: quoteText,
      atValid,
      quotedRole: chunk.role,
      verification: 'verified',
      quoteKind: 'quote',
    });
  }
  return { ok: true, evidence: resolved };
}

/** Ensure candidate semantic object/value is a normalized substring of the verified quote. */
export function candidateValueMatchesQuote(
  kind: string,
  content: Record<string, unknown>,
  quote: string,
): boolean {
  const value = kind === 'fact' ? content.object : kind === 'preference' ? content.value : null;
  if (typeof value !== 'string' || value.length === 0) return false;
  const normalizedValue = normalizeB1(value);
  if (normalizedValue.length === 0) return false;
  return normalizeB1(quote).includes(normalizedValue);
}

export function validateSkillEvidence(
  evidence: readonly B1ResolvedEvidence[],
): { ok: true } | { ok: false; reason: B1EvidenceResolveReason } {
  if (evidence.some((entry) => entry.quotedRole !== 'user')) {
    return { ok: false, reason: 'evidence_role_not_allowed' };
  }
  const hasPasted = evidence.some((entry) => hasPastedExternalContent(entry.quote)
    || !isDirectUserStatementContext(resolveQuoteContext({
      quote: entry.quote,
      quoteKind: entry.quoteKind,
      chunk: entry.chunk,
      meta: entry.meta,
    })));
  if (hasPasted) return { ok: false, reason: 'pasted_external_content_untrusted' };
  const directives = evidence.filter((entry) => entry.quotedRole === 'user'
    && entry.verification === 'verified'
    && isUserDirective(entry.quote));
  if (directives.length === 0) {
    return { ok: false, reason: 'skill_requires_user_directive' };
  }
  return { ok: true };
}

export function isUserDirectiveQuote(quote: string): boolean {
  return isUserDirective(quote);
}

export function ensureEvidenceMetaNoQuote(meta: Record<string, unknown>): boolean {
  const forbidden = ['quote', 'text', 'content', 'rawText', 'snippet', 'body'];
  for (const key of forbidden) {
    if (Object.prototype.hasOwnProperty.call(meta, key)) return false;
  }
  return true;
}

export function validateEvidenceMetaShape(value: unknown): value is B1EvidenceMeta {
  if (!isObject(value)) return false;
  if (!ensureEvidenceMetaNoQuote(value)) return false;
  if (typeof value.sourceChunkId !== 'string' || !B1_SOURCE_CHUNK_ID_RE.test(value.sourceChunkId)) return false;
  if (typeof value.messageId !== 'string' || value.messageId.length === 0) return false;
  if (!roleOf(value.role)) return false;
  if (!Number.isSafeInteger(value.chunkIndex) || (value.chunkIndex as number) < 0) return false;
  if (typeof value.contentHash !== 'string' || !B1_SHA256_HEX_RE.test(value.contentHash)) return false;
  if (value.normalizationVersion !== B1_NORMALIZATION_VERSION) return false;
  if (value.unicodeVersion !== B1_NORMALIZATION_UNICODE_VERSION) return false;
  if (value.quoteKind !== 'quote' && value.quoteKind !== 'summary') return false;
  if (value.verification !== 'verified' && value.verification !== 'summary_only' && value.verification !== 'unverified') return false;
  if (!isObject(value.detailRef)) return false;
  if (!Number.isSafeInteger(value.spanStart) || !Number.isSafeInteger(value.spanEnd) || !Number.isSafeInteger(value.quoteLength)) return false;
  if ((value.spanStart as number) < 0 || (value.quoteLength as number) < 0) return false;
  if ((value.spanEnd as number) < (value.spanStart as number)) return false;
  if ((value.spanEnd as number) - (value.spanStart as number) !== (value.quoteLength as number)) return false;
  if (value.quoteKind === 'quote' && value.verification === 'verified') {
    if ((value.quoteLength as number) <= 0) return false;
    if (typeof value.quoteHash !== 'string' || !B1_SHA256_HEX_RE.test(value.quoteHash)) return false;
  } else if (value.quoteHash !== null && typeof value.quoteHash !== 'string') {
    return false;
  }
  if (value.at !== null && (!Number.isFinite(value.at) || (value.at as number) <= 0)) return false;
  return true;
}

export function evidenceBlockBytes(evidence: readonly unknown[]): number {
  return Buffer.byteLength(JSON.stringify(evidence), 'utf8');
}

export function quoteSpanCodes(quote: string): { codePoints: number; utf8Bytes: number } {
  return {
    codePoints: codePointCount(quote),
    utf8Bytes: Buffer.byteLength(quote, 'utf8'),
  };
}
