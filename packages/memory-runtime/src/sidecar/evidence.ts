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

const B1_THIRD_PARTY_EN_RE = /\b(?:webpage|web\s*page|website|web\s*site|the\s+website|the\s+docs?|documentation|article|the\s+article|post|email|message|tool|tool\s*output|tool_output|command\s*output|assistant|the\s+model|the\s+bot|system)\s+(?:said|says|wrote|writes|told|tells|mentioned|mentions|claimed|claims|stated|states|showed|shows|reported|reports|suggested|suggests|recommended|recommends|output|outputs|thinks|thought)\b/iu;
// Arbitrary named/personal subject reported speech (John said that I...,
// My mother says that I..., 张三说我喜欢...) without requiring quotation
// marks. The forward form accepts that/which clauses, quotes, first-person/
// user clauses and imperatives; trailing attribution after ,/; is handled
// separately. Incidental trailing speech ("... and earlier he said hello")
// still does not misclassify a direct first-person statement.
const B1_REPORTED_SPEECH_EN_RE = /(?:^|[^A-Za-z])(?:[A-Za-z][A-Za-z'’.-]*\s+){1,8}(?:said|says|say|told|tells|tell|wrote|writes|write|mentioned|mentions|mention|claimed|claims|claim|stated|states|state|reported|reports|report|suggested|suggests|suggest|recommended|recommends|recommend|explained|explains|explain|insisted|insists|insist|noted|notes|note|argued|argues|argue|announced|announces|announce|confirmed|confirms|confirm|warned|warns|warn|replied|replies|reply|added|adds|add|continued|continues|continue|remarked|remarks|commented|comments|admitted|admits|denied|denies|promised|promises|acknowledged|acknowledges)(?=\s*[,:\s]*(?:that|which)\b|\s*[,:\s]*["“'‘「『]|\s*[,:\s]*(?:I|I'm|I've|I'd|me|my|we|our|the\s+user)\b|\s*[,:\s]*(?:please|remember|always|from\s+now\s+on|use|prefer|don't|do\s+not)\b|\s*[,:\s]*so\b)/iu;
const B1_TRAILING_REPORT_EN_RE = /[,;]\s*(?:he|she|they|we|[A-Za-z][A-Za-z'’.-]*(?:\s+[A-Za-z][A-Za-z'’.-]*){0,3})\s+(?:said|says|mentioned|wrote|stated|claimed|replied|added|continued|explained|insisted)\b(?=\s*(?:[.!?]|$|\bso\b|\bthat\b|\bI\b))/iu;
// Chinese reported speech: subject and verb may be separated by spaces,
// punctuation or a newline (including 称/讲/道/说). First-person opinion
// clauses (我认为/我建议/我想说/我的建议/请记住我建议...) are filtered out in
// hasChineseReportedSpeech() so genuine direct user opinions stay accepted.
const B1_REPORTED_SPEECH_ZH_RE = /(?:^|[\s，,。；;：:！？!?（(])([^\s，,。；;：:！？!?（(]{1,16}?)\s*[，,：:；;、]?\s*((?:(?<![小传听据假按再])说(?!来|明|法|话|服|起|到)|讲|称|声称|宣称|道|表示|提到|提过|认为|建议|写道|写着|指出|告诉我|跟我说|解释|强调|透露|回复|谈到|讲过|想说))/gu;
const B1_REPORTED_QUOTE_EN_RE = /\b(?:said|says|wrote|writes|claimed|claims|stated|states|told|mentions?|mentioned)\b\s*[,:\s]*["“'‘「『]/iu;
const B1_REPORTED_QUOTE_ZH_RE = /(?:说|称|道|表示)[:：，,\s]*[“"「『']/u;
const B1_ACCORDING_RE = /\baccording to\b|\bper\s+(?:the\s+)?(?:webpage|website|web\s*page|web\s*site|docs?|documentation|article|email|message|tool)\b|\bas\s+(?:stated|shown|mentioned|reported)\s+(?:in|by|on)\b|\bit\s+is\s+said\b|\bpeople\s+say\b/iu;
const B1_TOOL_OUTPUT_RE = /\btool[_ ]?(?:output|result)s?\b|\bcommand\s+output\b|<tool\b|\[tool\b/iu;
const B1_THIRD_PARTY_ZH_RE = /(?:网页|网站|页面|文档|文章|帖子|邮件|消息|工具输出|命令输出|工具|命令|系统|助手|模型|机器人|接口|输出)(?:说|表示|显示|提到|认为|建议|写道|写着|输出|报告|称|指出)|(?:据|根据|按照).{0,24}(?:网页|网站|页面|文档|文章|报告|工具|他|她)|以下(?:为|是)?(?:引用|转述|粘贴|复制)|(?:引用|转述|粘贴|复制)(?:如下|以下|内容)?[:：]|据说|听说/iu;
const B1_WRAPPED_QUOTE_RE = /^["“'‘「『].*["”'’」』]$/su;
const B1_THIRD_PERSON_CLAUSE_EN_RE = /(?:^|[.!?。！？\n]\s*)(?:he|she|they|someone|somebody|everyone|people|others?|the\s+user|a\s+user|my\s+(?:friend|colleague|boss|coworker|teammate|wife|husband|partner|mom|dad))\s+(?:is|are|was|were|has|have|had|uses?|likes?|prefers?|wants?|loves?|hates?|speaks?|works?|lives?|thinks?|says?|said|wrote|writes)\b/iu;
const B1_THIRD_PERSON_CLAUSE_ZH_RE = /(?:^|[。！？\n]\s*)(?:他|她|他们|她们|别人|有人|大家|用户|朋友|同事|老板)\s*(?:是|有|喜欢|用|使用|偏好|说|认为|希望|想要|住在|工作|支持|反对)/u;

function isFirstPersonZhReportSubject(subject: string, verb: string): boolean {
  const s = subject.trim();
  if (!s) return false;
  if (s === '我' || s === '我们' || s === '咱们' || s === '本人') return true;
  if (s.endsWith('我') || s.endsWith('我们') || s.endsWith('本人')) return true;
  if (s === '我的' && /^(?:建议|意见|看法|观点|想法|理解|解释|强调|说明)/u.test(verb)) return true;
  return false;
}

function hasChineseReportedSpeech(text: string): boolean {
  const re = new RegExp(B1_REPORTED_SPEECH_ZH_RE.source, 'gu');
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const subject = match[1] ?? '';
    const verb = match[2] ?? '';
    if (!isFirstPersonZhReportSubject(subject, verb)) return true;
    if (re.lastIndex === match.index) re.lastIndex += 1;
  }
  return false;
}

/** True for pasted/quoted/third-party/tool/webpage text that is not the user's own direct statement. */
export function hasPastedExternalContent(text: string): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/```|~~~/u.test(text)) return true;
  if (/(^|\n)\s*>\s?/u.test(text)) return true;
  if (/https?:\/\/\S+/iu.test(text)) return true;
  if (B1_TOOL_OUTPUT_RE.test(text) || B1_ACCORDING_RE.test(text)) return true;
  if (B1_THIRD_PARTY_EN_RE.test(text) || B1_THIRD_PARTY_ZH_RE.test(text)) return true;
  if (B1_REPORTED_SPEECH_EN_RE.test(text) || B1_TRAILING_REPORT_EN_RE.test(text)
    || hasChineseReportedSpeech(text)) return true;
  if (B1_REPORTED_QUOTE_EN_RE.test(text) || B1_REPORTED_QUOTE_ZH_RE.test(text)) return true;
  if (B1_WRAPPED_QUOTE_RE.test(trimmed)) return true;
  if (B1_THIRD_PERSON_CLAUSE_EN_RE.test(text) || B1_THIRD_PERSON_CLAUSE_ZH_RE.test(text)) return true;
  if (/^\s*[{[]/u.test(trimmed)) return true;
  return false;
}

function lineContainsPosition(text: string, pos: number): { start: number; end: number } {
  const clamped = Math.max(0, Math.min(text.length, pos));
  const start = text.lastIndexOf('\n', Math.max(0, clamped - 1)) + 1;
  let end = text.indexOf('\n', clamped);
  if (end < 0) end = text.length;
  return { start, end };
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
  // Prefix: at most the previous line + current line, back to the last
  // sentence boundary (keeping reported speech across a newline like
  // 张三\n说...). Strip any earlier code-fence block outside the quote.
  const line = lineContainsPosition(chunk.text, start);
  const previousLineStart = line.start > 0 ? lineContainsPosition(chunk.text, line.start - 1).start : 0;
  let prefixStart = Math.max(previousLineStart, start - 220);
  const before = chunk.text.slice(prefixStart, start);
  let lastSentenceBoundary = -1;
  for (const separator of ['.', '!', '?', '。', '！', '？']) {
    lastSentenceBoundary = Math.max(lastSentenceBoundary, before.lastIndexOf(separator));
  }
  if (lastSentenceBoundary >= 0) prefixStart += lastSentenceBoundary + 1;
  let prefix = chunk.text.slice(prefixStart, start);
  const fenceLines = [...prefix.matchAll(/(?:^|\n)[^\n]*(?:```|~~~)[^\n]*(?:\n|$)/g)];
  if (fenceLines.length > 0) {
    const lastFence = fenceLines[fenceLines.length - 1]!;
    prefix = prefix.slice((lastFence.index ?? 0) + lastFence[0].length);
  }
  // Suffix: only the quote's own clause. Immediate trailing attribution
  // (", he said." / ", John said." / "; he said so") is included so it can be
  // rejected, but a following independent sentence/clause on the same line
  // (". My friend said ...", "; he said I use Vim.") is not.
  const quoteText = chunk.text.slice(start, end);
  const after = chunk.text.slice(end, Math.min(chunk.text.length, end + 160));
  let suffixEnd = end;
  if (!/[.!?。！？]$/u.test(quoteText) && after.length > 0) {
    const next = after[0]!;
    if (next === '\n' || next === '\r') {
      suffixEnd = end;
    } else if ('.!?。！？'.includes(next)) {
      suffixEnd = end + 1;
    } else if (next === ';') {
      const anaphoricTail = /^;\s*(?:[A-Za-z][A-Za-z'’.-]*(?:\s+[A-Za-z][A-Za-z'’.-]*){0,3})\s+(?:said|says|mentioned|wrote|stated|claimed|replied|added|continued|explained|insisted)\b(?=\s*(?:so\b|[.!?]|$))/iu.test(after);
      if (anaphoricTail) {
        const term = after.slice(1).search(/[.!?。！？\n\r]/u);
        suffixEnd = term >= 0 ? end + 1 + term + (/[.!?。！？]/u.test(after[1 + term] ?? '') ? 1 : 0) : Math.min(chunk.text.length, end + 160);
      }
    } else {
      const term = after.search(/[.!?。！？\n\r]/u);
      suffixEnd = term >= 0
        ? end + term + (/[.!?。！？]/u.test(after[term] ?? '') ? 1 : 0)
        : Math.min(chunk.text.length, end + 160);
    }
  }
  return prefix + quoteText + chunk.text.slice(end, suffixEnd);
}

/** Direct user statement/preference check: reject pasted/quoted/third-party contexts. */
export function isDirectUserStatementContext(context: string): boolean {
  return !hasPastedExternalContent(context);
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
