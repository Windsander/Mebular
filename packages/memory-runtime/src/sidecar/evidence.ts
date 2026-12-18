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
const B1_EN_REPORT_VERB_SOURCE = 'said|says|say|saying|told|tells|tell|telling|wrote|writes|write|writing|mentioned|mentions|mention|mentioning|claimed|claims|claim|claiming|stated|states|state|stating|reported|reports|report|reporting|suggested|suggests|suggest|suggesting|recommended|recommends|recommend|recommending|explained|explains|explain|explaining|insisted|insists|insist|insisting|thinks|think|thought|thinking|believes|believe|believed|believing|argued|argues|argue|arguing|announced|announces|announce|announcing|confirmed|confirms|confirm|confirming|warned|warns|warn|warning|replied|replies|reply|replying|noted|notes|note|noting|remarked|remarks|remark|commenting|commented|comments|comment|admitted|admits|admit|admitting|denied|denies|deny|denying|promised|promises|promise|promising|acknowledged|acknowledges|acknowledge|acknowledging|prefers?|prefer|preferred|preferring|likes?|like|liked|liking|loves?|love|loved|loving|uses?|use|used|using|wants?|want|wanted|wanting|hates?|hate|hated|hating|favors?|favours?|favor|favour|favoring|favouring|enjoys?|enjoy|enjoyed|enjoying|chooses?|choose|chose|choosing|picks?|pick|picked|picking|endorses?|endorse|endorsed|endorsing';
const B1_EN_REPORT_VERB_SOURCE_BOUNDED = `\\b(?:${B1_EN_REPORT_VERB_SOURCE})\\b`;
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
]);
const B1_EN_DIRECT_USER_RE = /\b(?:I|i)(?:'d|'m|'ve|'ll)?\s+(?:(?:have|has|had|would|will|can|could|should|always|usually|really|highly|to)\s+)*(?:use|prefer|like|love|want|need|speak|write|work|live|have|recommend|believe|think|say|know)\b/u;
const B1_ZH_DIRECT_USER_RE = /(?:我(?:个人|一直|始终|不|强烈|必须|会|喜欢|使用|用|偏好|擅长|希望|想要|认为|建议|表示|提到|解释|强调|指出|想|说中文|说英文)|我们|请记住|帮我记住|记住以后|以后使用|默认使用)/u;
const B1_ZH_RELATIVE_RE = /(?:妈|妈妈|母亲|父亲|爸|爸爸|朋友|同事|老师|老板|同学|家人|闺蜜|室友|哥哥|姐姐|弟弟|妹妹|老婆|老公|妻子|丈夫|女朋友|男朋友|孩子|医生|教授|邻居|阿姨|叔叔|舅舅|姑姑|爷爷|奶奶|外婆|外公|亲戚|熟人|别人|有人|对方|公司|团队|部门|单位|学校|班级|工程师|经理|主管|总监|旁边|身边|对面|隔壁|对象|爱人|男友|女友|猫|狗|宠物|客户|用户|路人|陌生人|博主|作者|网友|小组|我们组|我组|组的|组里|组内|项目组|群里|朋友圈)/u;
const B1_EN_RELATIVE_RE = /\b(?:my|our)\s+(?:mother|mom|mum|father|dad|parents?|friends?|colleague|coworker|teammate|boss|manager|lead|cto|ceo|founder|wife|husband|partner|brother|sister|teacher|doctor|professor|child|kids?|son|daughter|family|uncle|aunt|cousin|neighbou?r|cat|dog|pet|client|customer|user|people|person|guy|girl|boy|man|woman|someone|somebody|everyone|team|company|org|organization|group|community|author|blogger|reviewer|expert|engineer|developer|designer|architect|director|admin|moderator)\b/iu;
const B1_EN_DIRECT_CLAUSE_START_RE = /^(?:(?:and|but|so|or|also|then)\s+)?(?:i(?:'m|'ve|'d|'ll)?|we(?:'re|'ve|'d|'ll)?|my|our|please|remember|always|use|prefer|like|love|recommend|choose|pick|default|from now on|personally|honestly|frankly|to be honest|in my opinion)\b/iu;
const B1_EN_SUBJECTLESS_DIRECT_RE = /^(?:monthly\s+budget|budget|timezone|region|deploy\s+region|best\s+editor|preferred\s+editor|favou?rite\s+editor|editor|language|theme|package\s+manager|default|preference|setup|config|configuration|note)\b/iu;
const B1_ZH_DIRECT_CLAUSE_START_RE = /^(?:(?:但|不过|其实|所以|而|并且|而且|另外|同时|总的来说|总之|老实说|坦白说|简单来说|严格来说|客观地说|说实话)[，,\s]*)*(?:我个人|我本人|我们|咱们|本人|个人|我个人的|我的|我|咱|请记住|帮我记住|记住|注意|以后|今后|之后|默认|请|要|必须|可以|应该|应当|最好|直接|务必|一定要|使用|用|偏好|喜欢|推荐|选择|选|采用|坚持|保持|部署到?|配置|设置|设为|放在|位于|住在|生活|工作|运行|安装|调成|改成|改为|开启|关闭)/u;
const B1_CLAUSE_BOUNDARY_RE = /[.!?;:,\n\r。！？；，：]|\b(?:and|but|so|or|because|although|though|while|when|if|then|yet)\b|但是|不过|而且|并且|然后|所以|因为|同时|另外|(?<!不)但|(?<![没不])并/giu;
// Chinese reporting verbs: subject and verb may be separated by spaces,
// punctuation or a newline (including 称/讲/道/说). Lexical words
// 说唱/演说/说明/演讲/讲座/说笑/知道/对称 etc are excluded so direct phrases
// such as 我说中文/我喜欢说唱/演说 stay direct.
const B1_REPORTED_SPEECH_ZH_RE = /(?:^|[\s，,。；;：:！？!?（(])([^\s，,。；;：:！？!?（(]+?)\s*[，,：:；;、]?\s*((?:(?<![小传听据假按再演])说(?!来|明|法|话|服|起|到|唱|谎|笑)|(?<![演听主])讲(?![座演课义师解])|(?<![对名简职堪])称(?!呼|号|谓|为|作|道|赞|霸|快|心|意)|(?<![知味街报频管赤公铁难一正厚])道(?!理|歉|路|德|具|士|别|谢)|声称|宣称|表示|提到|提过|认为|建议|写道|写着|指出|告诉我|跟我说|解释|强调|透露|回复|谈到|讲过|想说|觉得|认定|主张|以为|判断|推测))/gu;
const B1_REPORTED_QUOTE_EN_RE = /\b(?:said|says|wrote|writes|claimed|claims|stated|states|told|mentions?|mentioned)\b\s*[,:\s]*["“'‘「『]/iu;
const B1_REPORTED_QUOTE_ZH_RE = /(?:说|称|道|表示)[:：，,\s]*[“"「『']/u;
const B1_ACCORDING_RE = /\baccording to\b|\bper\s+(?:the\s+)?(?:webpage|website|web\s*page|web\s*site|docs?|documentation|article|email|message|tool)\b|\bas\s+(?:stated|shown|mentioned|reported)\s+(?:in|by|on)\b|\bit\s+is\s+said\b|\bpeople\s+say\b/iu;
const B1_TOOL_OUTPUT_RE = /\btool[_ ]?(?:output|result)s?\b|\bcommand\s+output\b|<tool\b|\[tool\b/iu;
const B1_THIRD_PARTY_ZH_RE = /(?:网页|网站|页面|文档|文章|帖子|邮件|消息|工具输出|命令输出|工具|命令|系统|助手|模型|机器人|接口|输出)(?:说|表示|显示|提到|认为|建议|写道|写着|输出|报告|称|指出)|(?:据|根据|按照).{0,24}(?:网页|网站|页面|文档|文章|报告|工具|他|她)|以下(?:为|是)?(?:引用|转述|粘贴|复制)|(?:引用|转述|粘贴|复制)(?:如下|以下|内容)?[:：]|据说|听说/iu;
const B1_WRAPPED_QUOTE_RE = /^["“'‘「『].*["”'’」』]$/su;
const B1_THIRD_PERSON_CLAUSE_EN_RE = /(?:^|[.!?。！？\n]\s*)(?:he|she|they|someone|somebody|everyone|people|others?|the\s+user|a\s+user|my\s+(?:friend|colleague|boss|coworker|teammate|wife|husband|partner|mom|dad))\s+(?:is|are|was|were|has|have|had|uses?|likes?|prefers?|wants?|loves?|hates?|speaks?|works?|lives?|thinks?|says?|said|wrote|writes)\b/iu;
const B1_THIRD_PERSON_CLAUSE_ZH_RE = /(?:^|[。！？\n]\s*)(?:他|她|他们|她们|别人|有人|大家|用户|朋友|同事|老板)\s*(?:是|有|喜欢|用|使用|偏好|说|认为|希望|想要|住在|工作|支持|反对)/u;
const B1_WORD_TOKEN_RE = /[A-Za-z\u3400-\u9fff][A-Za-z0-9\u3400-\u9fff'’._-]*/gu;
const B1_ZH_STATE_VERB_RE_SOURCE = String.raw`使用|喜欢|偏好|偏爱|常用|最爱|讨厌|想要|(?<![好实通作费耐适日管习应利使常])用(?!来|处|途|法)`;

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

function isEnglishFirstPersonActive(tokens: readonly string[], verb = ''): boolean {
  const normalized = tokens.map((token) => token.toLowerCase().replace(/’/gu, "'"));
  if (!verb.endsWith('ing') && normalized.some((token) => B1_EN_PASSIVE_TOKENS.has(token))) return false;
  let lastFirstPerson = -1;
  for (let index = 0; index < normalized.length; index += 1) {
    if (B1_EN_FIRST_PERSON_TOKENS.has(normalized[index]!)) lastFirstPerson = index;
  }
  if (lastFirstPerson < 0) return false;
  for (let index = lastFirstPerson + 1; index < normalized.length; index += 1) {
    if (!B1_EN_FIRST_PERSON_FOLLOW_TOKENS.has(normalized[index]!)) return false;
  }
  return true;
}

function isDirectUserClauseZh(clause: string, value: string, valueStart: number, trimmedClause: string): boolean {
  const trimmedPrefix = clause.slice(0, valueStart).trim();
  if (B1_ZH_RELATIVE_RE.test(trimmedPrefix)) return false;
  if (B1_ZH_DIRECT_CLAUSE_START_RE.test(trimmedPrefix)) return true;
  if (trimmedPrefix.length === 0) {
    if (B1_ZH_DIRECT_CLAUSE_START_RE.test(trimmedClause)) return true;
    const rest = clause.slice(valueStart + value.length);
    return /(?:我|我们|咱们|本人|个人)/u.test(rest) && !B1_ZH_RELATIVE_RE.test(rest);
  }
  return false;
}

function isDirectUserClauseEn(clause: string, value: string, valueStart: number, trimmedClause: string): boolean {
  const trimmedPrefix = clause.slice(0, valueStart).trim();
  if (B1_EN_RELATIVE_RE.test(trimmedPrefix)) return false;
  if (B1_EN_DIRECT_CLAUSE_START_RE.test(trimmedPrefix) || B1_EN_SUBJECTLESS_DIRECT_RE.test(trimmedPrefix)) return true;
  if (trimmedPrefix.length === 0) {
    if (B1_EN_DIRECT_CLAUSE_START_RE.test(trimmedClause)
      || B1_EN_SUBJECTLESS_DIRECT_RE.test(trimmedClause)) return true;
    const rest = clause.slice(valueStart + value.length);
    return /\b(?:i|i'm|i've|i'd|i'll|we|we're|we've|we'd|we'll|my|our)\b/iu.test(rest)
      && !B1_EN_RELATIVE_RE.test(rest);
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
  if (hasChinese && !B1_ZH_RELATIVE_RE.test(trimmed) && B1_ZH_DIRECT_CLAUSE_START_RE.test(trimmed)) return true;
  if (hasLatin && !B1_EN_RELATIVE_RE.test(trimmed)
    && (B1_EN_DIRECT_CLAUSE_START_RE.test(trimmed)
      || B1_EN_SUBJECTLESS_DIRECT_RE.test(trimmed)
      || /\b(?:my|our)\b/iu.test(trimmed))) return true;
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

/**
 * Positive authorization for privileged fact/preference: the asserted value
 * must occur in an actively established first-person/directive clause. This
 * rejects arbitrary third-party subjects, possessives and source attributions
 * without relying only on a deny-list of report verbs or known names.
 */
function hasDirectUserAuthorization(text: string, assertedValue: string | undefined): boolean {
  if (typeof assertedValue !== 'string' || assertedValue.trim().length === 0) return false;
  const normalizedText = normalizeB1(text).toLowerCase();
  const normalizedValue = normalizeB1(assertedValue).toLowerCase();
  if (!normalizedText || !normalizedValue) return false;
  let foundValue = false;
  let from = 0;
  while (from <= normalizedText.length - normalizedValue.length) {
    const index = normalizedText.indexOf(normalizedValue, from);
    if (index < 0) break;
    foundValue = true;
    const end = index + normalizedValue.length;
    const boundaryRe = new RegExp(B1_CLAUSE_BOUNDARY_RE.source, 'giu');
    let clauseStart = 0;
    let clauseEnd = normalizedText.length;
    let boundary: RegExpExecArray | null;
    while ((boundary = boundaryRe.exec(normalizedText)) !== null) {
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
    const clause = normalizedText.slice(clauseStart, clauseEnd);
    if (isDirectUserClause(clause, normalizedValue, index - clauseStart)) return true;
    from = index + Math.max(1, normalizedValue.length);
  }
  return foundValue ? false : hasAnyDirectUserClause(normalizedText);
}

function hasEnglishReportedSpeech(text: string, assertedValue?: string): boolean {
  const verbRe = new RegExp(B1_EN_REPORT_VERB_SOURCE_BOUNDED, 'giu');
  let match: RegExpExecArray | null;
  while ((match = verbRe.exec(text)) !== null) {
    const tokens = englishSubjectTokensBefore(text, match.index);
    const verb = match[0].toLowerCase();
    if (isEnglishFirstPersonActive(tokens, verb)) continue;
    if (tokens.length === 0 && /^\s*[:：]/u.test(text.slice(match.index + match[0].length))) continue;
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + match[0].length).trimStart();
    const trailingAttribution = after === '' || /^[.!?。！？,，;；]/u.test(after) || /^so\b/iu.test(after);
    if (!trailingAttribution && hasPriorDirectUserClause(before)
      && !containsAssertedValue(text.slice(match.index), assertedValue)) continue;
    return true;
  }
  return false;
}

function hasEnglishThirdPartyPossessive(text: string, assertedValue?: string): boolean {
  const possessiveRe = /\b([A-Za-z][A-Za-z0-9.-]*)['’]s\s+(?:favorite|favourite|opinion|view|belief|claim|statement|words?|perspective|take|recommendation|suggestion|advice|preference|preferences|setup|config|configuration|profile|editor|preferred|favorite|favourite)\b/giu;
  let match: RegExpExecArray | null;
  while ((match = possessiveRe.exec(text)) !== null) {
    const possessor = (match[1] ?? '').toLowerCase();
    if (possessor === 'my' || possessor === 'our') continue;
    const before = text.slice(0, match.index);
    if (hasPriorDirectUserClause(before) && !containsAssertedValue(text.slice(match.index), assertedValue)) continue;
    return true;
  }
  const favoriteRe = /\b([A-Za-z][A-Za-z'’.-]*)\s+(?:favorite|favourite)\b/giu;
  while ((match = favoriteRe.exec(text)) !== null) {
    const possessor = (match[1] ?? '').toLowerCase();
    if (possessor === 'my' || possessor === 'our') continue;
    const before = text.slice(0, match.index);
    if (hasPriorDirectUserClause(before) && !containsAssertedValue(text.slice(match.index), assertedValue)) continue;
    return true;
  }
  const perRe = /(?:^|[.!?;,\n]\s*)per\s+([A-Za-z\u3400-\u9fff][A-Za-z'’.-\u3400-\u9fff]*(?:\s+[A-Za-z\u3400-\u9fff][A-Za-z'’.-\u3400-\u9fff]*){0,2})\s*,/giu;
  while ((match = perRe.exec(text)) !== null) {
    const subject = (match[1] ?? '').trim();
    const first = subject.split(/\s+/u)[0]?.toLowerCase() ?? '';
    if (first === 'my' || first === 'our' || first === 'i' || first === 'we') continue;
    return true;
  }
  return false;
}

function isFirstPersonZhSubjectText(subject: string): boolean {
  const s = subject.trim();
  if (!s) return false;
  if (B1_ZH_RELATIVE_RE.test(s)) return false;
  if (s.length > 16) return false;
  if (s === '个人' || s === '个人的') return true;
  if (s.includes('我') || s.includes('我们') || s.includes('咱们') || s.includes('本人')) return true;
  return s.startsWith('咱');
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
  let match: RegExpExecArray | null;
  while ((match = stateRe.exec(text)) !== null) {
    const subject = chineseSubjectBefore(text, match.index);
    if (!subject || !/[\u3400-\u9fffA-Za-z]/u.test(subject)) continue;
    if (isFirstPersonZhSubjectText(subject)) continue;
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

function hasZhSourceAttribution(text: string): boolean {
  const sourceRe = /(?:根据|按照|据)\s*([^，,。；;：:！？!?\n]{1,32})\s*[，,：:]/gu;
  let match: RegExpExecArray | null;
  while ((match = sourceRe.exec(text)) !== null) {
    const source = (match[1] ?? '').trim();
    if (!source) continue;
    if (/^(?:我|我们|咱们|本人|我的|个人)/u.test(source)) continue;
    return true;
  }
  return false;
}

function hasColonAttribution(text: string, assertedValue?: string): boolean {
  const colonRe = /[:：]/gu;
  const allowedLabelRe = /^(?:请记住|记住|注意|提示|说明|备注|例如|比如|举例|总之|综上|总的来说|老实说|简单来说|严格来说|客观地说|默认|偏好|我的偏好|配置|我的配置|设置|我的设置|个人偏好|个人配置|编辑?器|editor|note|warning|tip|default|setup|config|configuration|preferences?|profile|settings?|my preference|my setup|my config|personally)$/iu;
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
    const hasFirstPersonEn = /\b(?:i|i'm|i've|i'd|i'll|my|we|we're|we've|we'd|we'll|our|me)\b/iu.test(subject);
    if (hasFirstPersonEn || isFirstPersonZhSubjectText(subject.replace(/[A-Za-z0-9\s._:/-]/gu, '')) || allowedLabelRe.test(subject)) continue;
    if (/[A-Za-z\u3400-\u9fff]/.test(subject)) return true;
  }
  return false;
}

/** True for pasted/quoted/third-party/tool/webpage text that is not the user's own direct statement. */
export function hasPastedExternalContent(
  text: string,
  assertedValue?: string,
  options?: { requireDirectSupport?: boolean },
): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/```|~~~/u.test(text)) return true;
  if (/(^|\n)\s*>\s?/u.test(text)) return true;
  if (/https?:\/\/\S+/iu.test(text)) return true;
  if (B1_TOOL_OUTPUT_RE.test(text) || B1_ACCORDING_RE.test(text)) return true;
  if (B1_THIRD_PARTY_EN_RE.test(text) || B1_THIRD_PARTY_ZH_RE.test(text)) return true;
  if (hasEnglishReportedSpeech(text, assertedValue)
    || hasEnglishThirdPartyPossessive(text, assertedValue)
    || hasEnglishThirdPartyFan(text, assertedValue)
    || hasChineseReportedSpeech(text, assertedValue)
    || hasChineseThirdPartyState(text, assertedValue)
    || hasZhSourceAttribution(text)
    || hasColonAttribution(text, assertedValue)) return true;
  if (B1_REPORTED_QUOTE_EN_RE.test(text) || B1_REPORTED_QUOTE_ZH_RE.test(text)) return true;
  if (B1_WRAPPED_QUOTE_RE.test(trimmed)) return true;
  if (B1_THIRD_PERSON_CLAUSE_EN_RE.test(text) || B1_THIRD_PERSON_CLAUSE_ZH_RE.test(text)) return true;
  if (/^\s*[{[]/u.test(trimmed)) return true;
  if (options?.requireDirectSupport === true
    && !hasDirectUserAuthorization(text, assertedValue)) return true;
  return false;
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

/** Context around the verified quote for directness checks (bounded window, fence aware). */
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
  // Prefix: scan the full bounded source chunk before the quote back to the
  // containing sentence start (no fixed 220 code-unit cutoff), so long
  // attributions like `John said + ... + I use VS Code` / `张三说 + …啊… +
  // 我喜欢...` keep the speaker; strip completed prior fence blocks and
  // completed prior blockquotes that do not contain the quote itself.
  let prefixStart = 0;
  const before = chunk.text.slice(0, start);
  let lastSentenceBoundary = -1;
  for (const separator of ['.', '!', '?', '。', '！', '？']) {
    lastSentenceBoundary = Math.max(lastSentenceBoundary, before.lastIndexOf(separator));
  }
  if (lastSentenceBoundary >= 0) prefixStart = lastSentenceBoundary + 1;
  let prefix = chunk.text.slice(prefixStart, start);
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
  const after = chunk.text.slice(end, Math.min(chunk.text.length, end + 160));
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
        const attrLen = attrAtStart(rest);
        if (attrLen > 0) {
          const afterVerb = rest.slice(attrLen);
          const anaphoric = delim === ','
            || /^\s*(?:so\b|[.!?]|$)/iu.test(afterVerb);
          if (anaphoric) suffix = after.slice(0, 1 + attrLen);
        }
      } else {
        const term = after.search(/[.!?。！？\n\r]/u);
        suffix = term >= 0
          ? after.slice(0, term + (/[.!?。！？]/u.test(after[term] ?? '') ? 1 : 0))
          : after;
      }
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
  return /^(?:请|记住|以后|今后|之后|默认|你?要|必须|always|please|remember|from now on|use\s+|prefer\s+|always use\b|I want you to\b)/iu.test(trimmed)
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
