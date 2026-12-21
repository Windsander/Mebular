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

// B1 PR-2 evidence authority directness layout (single-file, PR-3 will split):
//   §0 FrozenData        frozen grammar/tables/limits (closed structural data)
//   §1 Public types      existing exported types/limits (unchanged surface)
//   §2 Chunk validation  chunk index/sanitize/quote limits (unchanged)
//   §3 Window/Scope      resolveQuoteContext: bounded raw window only
//   §4 Legacy detectors  @deprecated de-permit: blocker-only adapters/data
//   §5 Tokenizer         linear UTF-16 tokenizer + value overlay
//   §6 Structure         sentence -> clause -> token view parser
//   §7 Decision          Phase A collect blockers -> Phase B S1..S6 rules
//   §8 Public adapters   classifyB1Directness/hasPastedExternalContent/...
// Data flow is one-way: FrozenData -> Window/Scope -> Tokenizer -> Structure
// -> Blockers -> Positive rules -> Public adapters. Lower sections never call
// back into upper sections.

// §0 FrozenData
// B1 evidence grammar lexicon: single frozen closed-class grammar table. All
// closed-class operators, schema heads, structural template tokens and blocker
// cue tokens live here; no other word-list tables or static lexicon regexes.
const B1_EVIDENCE_GRAMMAR_VERSION = 'b1-evidence-grammar-v2' as const;
const B1_EVIDENCE_GRAMMAR_HASH = '0b60adbf121646d4c36d495ef1288b536237929e986dcf50b5fa33bebf0381be';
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
    enReasonBlockedSubjects: ['committee', 'board', 'team', 'company', 'government', 'university', 'school', 'vendor', 'vendors', 'policy', 'decision', 'recommendation', 'group', 'community', 'organization', 'department', 'management', 'boss', 'manager', 'friend', 'colleague', 'parent', 'partner', 'cto', 'ceo', 'author', 'developer', 'engineer', 'reviewer', 'user', 'users', 'people', 'person', 'someone', 'somebody', 'individual'],
    enExternalPhrases: ['according to', 'as stated in', 'as shown in', 'as mentioned in', 'as reported in', 'it is said', 'people say'],
    enDirectivePhrases: ['from now on'],
    zhFirstPerson: ['我', '我们', '咱们', '本人', '个人', '咱'],
    schemaEn: ['editor', 'theme', 'timezone', 'region', 'preference', 'choice', 'decision'],
    schemaZh: ['编辑器', '偏好', '部署区域'],
    enAssertVerbs: ['use', 'prefer', 'recommend', 'speak'],
    zhAssertVerbs: ['使用', '用', '偏好', '偏爱', '喜欢', '推荐', '选择', '选', '说'],
    zhAssertAux: ['会', '可以', '能'],
    enDirectiveVerb: ['use'],
    enHistory: ['used to', 'previously', 'formerly', 'no longer', 'not anymore', 'at one time', 'in the past'],
    zhAnaphor: ['它', '它们', '这个', '那个', '该', '此', '这款', '那款'],
    zhQuestion: ['吗', '呢', '是否', '是不是', '为什么', '怎么', '哪'],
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
type B1GrammarCategory = 'enFirstPerson' | 'enDet' | 'enConj' | 'enNeg' | 'enCopula' | 'enAttributionPreps' | 'enReportVerbs' | 'enExternalSources' | 'enPerception' | 'enReasonBlockedSubjects' | 'enExternalPhrases' | 'enDirectivePhrases' | 'zhFirstPerson' | 'schemaEn' | 'schemaZh' | 'enAssertVerbs' | 'zhAssertVerbs' | 'zhAssertAux' | 'enDirectiveVerb' | 'enHistory' | 'zhAnaphor' | 'zhQuestion' | 'zhReason' | 'enConditional' | 'zhConditional' | 'enModal' | 'zhModal';
function isB1GrammarToken(category: B1GrammarCategory, token: string): boolean {
  return B1_EVIDENCE_GRAMMAR_V1.sets[category].has(token);
}
function b1GrammarList(category: B1GrammarCategory): readonly string[] {
  return B1_EVIDENCE_GRAMMAR_V1.lists[category];
}

const B1_DIRECTNESS_LIMITS = Object.freeze({
  windowCodeUnits: 2048,
  maxTokens: 256,
  maxClauses: 24,
  maxSentenceScan: 64,
});
// §1 Public types and limits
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


// §2 Chunk index/sanitize/validation (unchanged)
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

// §3 Window/Scope. resolveQuoteContext computes a bounded raw authorization
// window around the verified quote span (UTF-16 offsets preserved); it never
// classifies directness or attribution. All directness decisions belong to §7 Decision.
const B1_AUTH_CONTEXT_WINDOW_CHARS = B1_DIRECTNESS_LIMITS.windowCodeUnits;
const B1_AUTH_CONTEXT_TRUNCATED_MARKER = '__B1_AUTH_CONTEXT_TRUNCATED__';

function isB1InsideFencedCode(text: string, pos: number): boolean {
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

function isB1TrueSentenceBoundaryDot(text: string, index: number): boolean {
  const prev = text[index - 1] ?? '';
  const next = text[index + 1] ?? '';
  if (/\d/.test(prev) && /\d/.test(next)) return false;
  const windowText = text.slice(Math.max(0, index - 6), Math.min(text.length, index + 7));
  if (/\.\s*\.\s*\./u.test(windowText)) return false;
  const beforeWindow = text.slice(Math.max(0, index - 16), index + 1);
  if (/(?:^|[^A-Za-z])(?:[A-Za-z]{1,3}\.){2,}$/u.test(beforeWindow)) return false;
  let cursor = index + 1;
  while (cursor < text.length && /[”"'’」』)\]]/u.test(text[cursor] ?? '')) cursor += 1;
  const closingLen = cursor - (index + 1);
  while (cursor < text.length && /\s/u.test(text[cursor] ?? '')) cursor += 1;
  const whitespaceLen = cursor - (index + 1) - closingLen;
  if (cursor >= text.length) return true;
  if (closingLen === 0 && whitespaceLen === 0) return false;
  return !/^[a-z]/.test(text[cursor] ?? '');
}

function hasB1SentenceBoundary(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '。' || ch === '！' || ch === '？' || ch === '!' || ch === '?' || ch === '\n') return true;
    if (ch === '.' && isB1TrueSentenceBoundaryDot(text, index)) return true;
  }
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
  if (isB1InsideFencedCode(chunk.text, start)) {
    return '```\n' + chunk.text.slice(Math.max(0, start - 200), Math.min(chunk.text.length, end + 120));
  }
  const windowStart = Math.max(0, start - B1_AUTH_CONTEXT_WINDOW_CHARS);
  let prefix = chunk.text.slice(windowStart, start);
  if (windowStart > 0 && !hasB1SentenceBoundary(prefix)) {
    prefix = `${B1_AUTH_CONTEXT_TRUNCATED_MARKER} ${prefix}`;
  }
  const quoteLineStart = chunk.text.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  const quoteLinePrefix = chunk.text.slice(quoteLineStart, start);
  const quoteInsideBlockquote = /^\s*>\s?/u.test(quoteLinePrefix);
  const lastFence = [...prefix.matchAll(/(?:^|\n)[^\n]*(?:```|~~~)[^\n]*(?:\n|$)/gu)].at(-1);
  if (lastFence && typeof lastFence.index === 'number') {
    prefix = prefix.slice(lastFence.index + lastFence[0].length);
  }
  if (!quoteInsideBlockquote) {
    prefix = prefix.replace(/(?:^|\n)[ \t]*>[^\n]*(?:\n|$)/gu, (matched) => (matched.endsWith('\n') ? '\n' : ''));
  }
  const quoteText = chunk.text.slice(start, end);
  let suffix = chunk.text.slice(end, end + B1_AUTH_CONTEXT_WINDOW_CHARS);
  const fenceIdx = suffix.search(/```|~~~/u);
  if (fenceIdx >= 0) suffix = suffix.slice(0, fenceIdx);
  return prefix + quoteText + suffix;
}


// §4 Legacy detectors (de-permitted)
// All pre-PR-2 legacy detector functions and open-class tables are removed.
// Legacy detectors cannot produce directness or permit decisions; their
// behavior is folded into the grammar-driven Phase A blockers in §7.

// §5 Tokenizer/segmenter.
function normalizeB1PossessiveSpacing(input: string): string {
  return input.replace(/([\p{L}\p{M}\p{N}\p{Extended_Pictographic}\p{S}\p{Cf}])\s*['’]\s*s\b/gu, "$1's");
}

// Linear UTF-16 scan with original offsets; Latin
// atoms keep hyphens/digits/tech suffix, Han is character-level, emoji/ZWJ/
// symbols stay grapheme-safe, unknown scripts are kept as other-letter tokens.
type B1TokenKind = 'word' | 'cjk' | 'other-letter' | 'symbol' | 'punct';
interface B1Token {
  raw: string;
  norm: string;
  start: number;
  end: number;
  kind: B1TokenKind;
  isValue: boolean;
}

function normalizeB1TokenNorm(raw: string): string {
  return normalizeB1(raw).toLowerCase().replace(/’/gu, "'");
}

function isB1HanChar(ch: string): boolean {
  return /\p{Script=Han}/u.test(ch) && !/\p{Script=Hiragana}|\p{Script=Katakana}/u.test(ch);
}

function consumeB1LatinAtom(text: string, start: number): number {
  let index = start;
  while (index < text.length) {
    const cp = text.codePointAt(index);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    if (/[\p{Script=Latin}\p{M}0-9_'’+\-#]/u.test(ch)) { index += ch.length; continue; }
    if (ch === '.' && index + 1 < text.length && /[\p{Script=Latin}0-9]/u.test(String.fromCodePoint(text.codePointAt(index + 1) ?? 0))) {
      index += 1;
      continue;
    }
    break;
  }
  return index;
}

function consumeB1SymbolCluster(text: string, start: number): number {
  const first = text.codePointAt(start);
  if (first === undefined) return start + 1;
  let index = start + String.fromCodePoint(first).length;
  while (index < text.length) {
    const cp = text.codePointAt(index);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    if (ch === '\uFE0F' || ch === '\u200D' || ch === '\u20E3') {
      index += ch.length;
      if (ch === '\u200D' && index < text.length) {
        const next = text.codePointAt(index);
        if (next !== undefined) index += String.fromCodePoint(next).length;
      }
      continue;
    }
    if (/\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Component}/u.test(ch)) {
      index += ch.length;
      continue;
    }
    break;
  }
  return index;
}

function markB1ValueOverlay(tokens: B1Token[], assertedValue: string | undefined): void {
  if (typeof assertedValue !== 'string' || assertedValue.trim().length === 0) return;
  const valueCompact = normalizeB1(assertedValue).toLowerCase().replace(/\s+/gu, '');
  if (!valueCompact) return;
  for (let start = 0; start < tokens.length; start += 1) {
    let joined = '';
    for (let end = start; end < tokens.length && end < start + 12; end += 1) {
      joined += tokens[end]!.norm.replace(/\s+/gu, '');
      if (joined === valueCompact) {
        for (let mark = start; mark <= end; mark += 1) tokens[mark]!.isValue = true;
        start = end;
        break;
      }
      if (joined.length >= valueCompact.length) break;
    }
  }
}

function tokenizeB1Capped(text: string): { tokens: B1Token[]; capped: boolean } {
  const tokens: B1Token[] = [];
  let index = 0;
  while (index < text.length) {
    if (tokens.length >= B1_DIRECTNESS_LIMITS.maxTokens) return { tokens, capped: true };
    const ch = text[index]!;
    if (/\s/u.test(ch)) { index += 1; continue; }
    const cp = text.codePointAt(index);
    const full = cp === undefined ? ch : String.fromCodePoint(cp);
    const start = index;
    if (isB1HanChar(full)) {
      index += full.length;
      tokens.push({ raw: full, norm: full, start, end: index, kind: 'cjk', isValue: false });
      continue;
    }
    if (/[\p{Script=Latin}0-9]/u.test(full)) {
      index = consumeB1LatinAtom(text, index);
      const raw = text.slice(start, index);
      tokens.push({ raw, norm: normalizeB1TokenNorm(raw), start, end: index, kind: 'word', isValue: false });
      continue;
    }
    if (/\p{L}/u.test(full) || /\p{M}/u.test(full)) {
      index += full.length;
      while (index < text.length) {
        const next = text.codePointAt(index);
        const nextFull = next === undefined ? '' : String.fromCodePoint(next);
        if (!/\p{L}|\p{M}/u.test(nextFull) || isB1HanChar(nextFull) || /[A-Za-z]/.test(nextFull)) break;
        index += nextFull.length;
      }
      const raw = text.slice(start, index);
      tokens.push({ raw, norm: normalizeB1TokenNorm(raw), start, end: index, kind: 'other-letter', isValue: false });
      continue;
    }
    if (/[\p{Extended_Pictographic}\p{S}\p{Cf}\p{Regional_Indicator}]/u.test(full)) {
      index = consumeB1SymbolCluster(text, index);
      const raw = text.slice(start, index);
      tokens.push({ raw, norm: raw, start, end: index, kind: 'symbol', isValue: false });
      continue;
    }
    index += full.length;
    tokens.push({ raw: full, norm: full, start, end: index, kind: 'punct', isValue: false });
  }
  return { tokens, capped: false };
}

// §6 Structure parser. Sentences -> clauses -> bounded token views with
// candidate value overlay; pure data, no decision.
function compactB1Normalized(text: string): string {
  return normalizeB1(text).toLowerCase().replace(/\s+/gu, '');
}

function clauseContainsB1Value(text: string, assertedValue: string | undefined): boolean {
  if (typeof assertedValue !== 'string' || assertedValue.trim().length === 0) return false;
  const value = compactB1Normalized(assertedValue);
  return value.length > 0 && compactB1Normalized(text).includes(value);
}

interface B1Span { text: string; start: number; end: number; }
interface B1ClauseView extends B1Span { tokens: B1Token[]; valuePresent: boolean; capped: boolean; }
interface B1SentenceView extends B1Span { clauses: B1ClauseView[]; valuePresent: boolean; capped: boolean; }

function pushB1Span(out: B1Span[], text: string, rawStart: number, rawEnd: number): void {
  let start = rawStart;
  let end = rawEnd;
  while (start < end && /\s/u.test(text[start] ?? '')) start += 1;
  while (end > start && /\s/u.test(text[end - 1] ?? '')) end -= 1;
  if (end > start) out.push({ text: text.slice(start, end), start, end });
}

function splitB1SentenceSpans(text: string): B1Span[] {
  const spans: B1Span[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!;
    const boundary = ch === '\n' || ch === '。' || ch === '！' || ch === '？' || ch === '!' || ch === '?'
      || (ch === '.' && isB1TrueSentenceBoundaryDot(text, index));
    if (!boundary) continue;
    pushB1Span(spans, text, start, index + 1);
    start = index + 1;
  }
  pushB1Span(spans, text, start, text.length);
  return spans;
}

function splitB1ClauseSpans(sentence: B1Span): B1Span[] {
  const relative: B1Span[] = [];
  const boundaryRe = /[,;，；、:：]/gu;
  let relativeStart = 0;
  let match: RegExpExecArray | null;
  while ((match = boundaryRe.exec(sentence.text)) !== null) {
    pushB1Span(relative, sentence.text, relativeStart, match.index);
    relativeStart = match.index + match[0].length;
    if (boundaryRe.lastIndex === match.index) boundaryRe.lastIndex += 1;
  }
  pushB1Span(relative, sentence.text, relativeStart, sentence.text.length);
  return relative.map((span) => ({ text: span.text, start: sentence.start + span.start, end: sentence.start + span.end }));
}

function buildB1ClauseView(span: B1Span, assertedValue: string | undefined): B1ClauseView {
  const { tokens, capped } = tokenizeB1Capped(span.text);
  markB1ValueOverlay(tokens, assertedValue);
  return { ...span, tokens, valuePresent: clauseContainsB1Value(span.text, assertedValue), capped };
}

function buildB1SentenceView(sentence: B1Span, assertedValue: string | undefined): B1SentenceView {
  const clauseSpans = splitB1ClauseSpans(sentence);
  let clauses = clauseSpans.map((clause) => buildB1ClauseView(clause, assertedValue));
  if (clauses.length > B1_DIRECTNESS_LIMITS.maxClauses) {
    clauses = clauses.slice(0, B1_DIRECTNESS_LIMITS.maxClauses);
  }
  return {
    ...sentence,
    clauses,
    valuePresent: clauses.some((clause) => clause.valuePresent),
    capped: clauses.some((clause) => clause.capped),
  };
}

function parseB1Structure(text: string, assertedValue: string | undefined): B1SentenceView[] {
  const spans = splitB1SentenceSpans(text);
  const bounded = spans.slice(0, B1_DIRECTNESS_LIMITS.maxSentenceScan);
  return bounded
    .map((span) => buildB1SentenceView(span, assertedValue))
    .filter((sentence) => sentence.text.length > 0);
}


// §7 Decision. Single gate: Phase A collects every hard blocker on the raw
// bounded authorization scope (legacy detectors are blocker-only); only when
// zero blockers were collected does Phase B evaluate the closed S1..S6 positive
// templates. forbid-overrides-permit; no permit early-return.
type B1BlockerHit = { code: string; ruleId: B1DirectnessRuleId };
interface B1PositiveMatch { ruleId: string; supports: string; }
interface B1DirectnessDecision {
  outcome: 'direct' | 'not_direct';
  ruleId: B1DirectnessRuleId;
  blockers: readonly B1BlockerHit[];
  supports: readonly string[];
}

function pushB1BlockerHit(hits: B1BlockerHit[], condition: boolean, code: string, ruleId: B1DirectnessRuleId): void {
  if (condition) hits.push({ code, ruleId });
}

function trimB1EdgePunctuation(text: string): string {
  return text.replace(/^[\s"'“”‘’「」『』（）(),，.。!！?？;；:：]+/u, '').replace(/[\s"'“”‘’「」『』（）(),，.。!！?？;；:：]+$/u, '');
}

function b1ListedPhrase(text: string, category: B1GrammarCategory): string | null {
  const lower = text.toLowerCase();
  let best: string | null = null;
  for (const phrase of b1GrammarList(category)) {
    const candidate = phrase.toLowerCase();
    if (lower.startsWith(candidate) && (!best || candidate.length > best.length)) best = candidate;
  }
  return best;
}

function b1ContainsPhrase(text: string, category: B1GrammarCategory): boolean {
  const lower = text.toLowerCase();
  for (const phrase of b1GrammarList(category)) {
    if (lower.includes(phrase.toLowerCase())) return true;
  }
  return false;
}

function b1TokenInCategory(token: B1Token, category: B1GrammarCategory): boolean {
  return isB1GrammarToken(category, token.norm);
}

function b1ClausePlainTokens(clause: B1ClauseView): B1Token[] {
  return clause.tokens.filter((token) => token.kind !== 'punct');
}

function b1SentencePlainTokens(sentence: B1SentenceView): B1Token[] {
  return sentence.clauses.flatMap((clause) => b1ClausePlainTokens(clause));
}

function b1SlotMatchesValue(slot: string, assertedValue: string | undefined, allowSchemaSuffix: boolean): boolean {
  const trimmedSlot = trimB1EdgePunctuation(slot);
  if (!trimmedSlot) return false;
  if (typeof assertedValue !== 'string' || assertedValue.trim().length === 0) return true;
  const slotCompact = compactB1Normalized(trimmedSlot);
  if (!slotCompact) return false;
  const valueCompact = compactB1Normalized(assertedValue);
  if (!valueCompact) return true;
  if (slotCompact === valueCompact) return true;
  if (allowSchemaSuffix) {
    for (const head of b1GrammarList('schemaEn')) {
      if (slotCompact === `${valueCompact}${compactB1Normalized(head)}`) return true;
    }
  }
  return false;
}

function b1ClauseHasAnaphor(clause: B1ClauseView): boolean {
  for (const token of clause.tokens) {
    if (token.kind !== 'word') continue;
    if (token.norm === 'it' || token.norm === 'them' || token.norm === 'this' || token.norm === 'that' || token.norm === 'these' || token.norm === 'those') return true;
  }
  for (const phrase of b1GrammarList('zhAnaphor')) {
    if (clause.text.includes(phrase)) return true;
  }
  return false;
}

function b1SentenceHasAnaphor(sentence: B1SentenceView): boolean {
  return sentence.clauses.some((clause) => b1ClauseHasAnaphor(clause));
}

function isB1InnocentPriorFinitePossessive(sentence: B1SentenceView): boolean {
  if (sentence.valuePresent || b1SentenceHasAnaphor(sentence)) return false;
  const tokens = b1SentencePlainTokens(sentence);
  if (tokens.length < 4) return false;
  const owner = tokens[0]!;
  if (owner.kind !== 'word' || !/['’]s$/u.test(owner.norm)) return false;
  return b1TokenInCategory(tokens[2]!, 'enCopula');
}

function buildB1AuthorizationScope(text: string, assertedValue: string | undefined): string {
  if (typeof assertedValue !== 'string' || assertedValue.trim().length === 0) return text;
  const sentences = parseB1Structure(text, assertedValue);
  if (sentences.length <= 1) return text;
  const firstAnchor = sentences.findIndex((sentence) => sentence.valuePresent);
  if (firstAnchor < 0) return text;
  const kept = sentences.filter((sentence, index) => {
    if (sentence.valuePresent) return true;
    if (index < firstAnchor && isB1InnocentPriorFinitePossessive(sentence)) return false;
    return true;
  });
  return kept.length > 0 ? kept.map((sentence) => sentence.text).join(' ') : text;
}

function b1HasUnsupportedToken(token: B1Token): boolean {
  if (token.isValue || token.kind === 'word' || token.kind === 'cjk' || token.kind === 'punct') return false;
  const stripped = token.raw.replace(/[\p{Cf}\uFE0F]/gu, '');
  return stripped.length > 0;
}

function sentenceHasB1UnsupportedContent(sentence: B1SentenceView): boolean {
  return sentence.clauses.some((clause) => clause.tokens.some((token) => b1HasUnsupportedToken(token)));
}

function clauseHasB1HanThirdPartySubject(clause: B1ClauseView): boolean {
  const tokens = b1ClausePlainTokens(clause);
  if (tokens.length === 0 || tokens[0]!.isValue) return false;
  if (tokens[0]!.kind !== 'cjk') return false;
  const text = clause.text.trim();
  if (b1ListedPhrase(text, 'zhFirstPerson') || text.startsWith('请记住')) return false;
  return true;
}

function clauseHasB1VendorOrigin(clause: B1ClauseView): boolean {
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

function hasB1NegationCue(sentence: B1SentenceView): boolean {
  for (const clause of sentence.clauses) {
    for (const token of clause.tokens) {
      if (token.isValue || token.kind !== 'word') continue;
      if (isB1GrammarToken('enNeg', token.norm) || token.norm.endsWith("n't")) return true;
    }
  }
  return false;
}

function hasB1HistoryCue(sentence: B1SentenceView): boolean {
  return b1ContainsPhrase(sentence.text, 'enHistory');
}

function hasB1QuestionCue(sentence: B1SentenceView): boolean {
  const text = sentence.text.trim();
  if (/\?|？/u.test(text)) return true;
  return b1ContainsPhrase(text, 'zhQuestion');
}

function hasB1ConditionalCue(sentence: B1SentenceView): boolean {
  if (b1ContainsPhrase(sentence.text, 'zhConditional')) return true;
  if (b1ContainsPhrase(sentence.text, 'enConditional')) return true;
  return sentence.clauses.some((clause) => b1ClausePlainTokens(clause).some((token) => token.norm === 'if'));
}

function hasB1ModalCue(sentence: B1SentenceView): boolean {
  if (b1ContainsPhrase(sentence.text, 'zhModal')) return true;
  return sentence.clauses.some((clause) => b1ClausePlainTokens(clause).some((token) => b1TokenInCategory(token, 'enModal')));
}

function b1SentenceMatchesCoreStructure(sentence: B1SentenceView, value: string | undefined): boolean {
  return matchB1S1English(sentence, value)
    || matchB1S1Chinese(sentence, value)
    || matchB1S2English(sentence, value)
    || matchB1S2Chinese(sentence, value)
    || matchB1S3English(sentence, value)
    || matchB1S3Chinese(sentence, value)
    || matchB1S6HedgeEnglish(sentence, value)
    || matchB1S6HedgeChinese(sentence, value)
    || matchB1S5Beneficiary(sentence, value)
    || matchB1S4Directive(sentence, value);
}

function b1RightAfterCommaIsFiniteIndependentClause(sentence: B1SentenceView): boolean {
  const text = sentence.text;
  const comma = text.indexOf(',');
  if (comma < 0) return false;
  const right = text.slice(comma + 1).trim();
  if (!right) return false;
  const tokens = tokenizeB1Capped(right).tokens.filter((token) => token.kind !== 'punct');
  if (tokens.length < 5) return false;
  const first = tokens[0]!;
  if (first.kind !== 'word' || (first.norm !== 'the' && first.norm !== 'a' && first.norm !== 'an')) return false;
  if (tokens.slice(1).some((token) => token.kind === 'word' && b1TokenInCategory(token, 'enConj'))) return false;
  const subject = tokens[1]!;
  if (subject.kind !== 'word' || subject.norm.length < 2) return false;
  if (b1TokenInCategory(subject, 'enDet') || b1TokenInCategory(subject, 'enFirstPerson')
    || b1TokenInCategory(subject, 'enNeg')) return false;
  const finite = tokens[2]!;
  if (finite.kind !== 'word' || finite.norm.length < 5 || !/^[a-z]+$/u.test(finite.norm)) return false;
  if (!finite.norm.endsWith('ed') && !finite.norm.endsWith('en')) return false;
  const objectHead = tokens[3]!;
  if (objectHead.kind !== 'word') return false;
  if (!b1TokenInCategory(objectHead, 'enDet') && !b1TokenInCategory(objectHead, 'enFirstPerson')) return false;
  if (tokens.slice(3).some((token) => token.kind === 'word' && b1TokenInCategory(token, 'enAttributionPreps'))) return false;
  return true;
}

function sentenceHasB1PassiveByAttribution(sentence: B1SentenceView): boolean {
  const tokens = b1SentencePlainTokens(sentence);
  for (let index = 0; index < tokens.length - 1; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== 'word' || token.norm !== 'by') continue;
    if (b1RightAfterCommaIsFiniteIndependentClause(sentence)) return false;
    const next = tokens[index + 1]!;
    if (next.isValue || !next.norm || isB1GrammarToken('enFirstPerson', next.norm)) return false;
    return true;
  }
  return false;
}

function sentenceHasB1ThirdPartyPossessive(sentence: B1SentenceView): boolean {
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

function b1ChineseDirectiveSlotText(sentence: B1SentenceView): string | null {
  const text = trimB1EdgePunctuation(sentence.text);
  if (!text.startsWith('请记住')) return null;
  let rest = text.slice(3);
  if (!rest.startsWith('以后')) return null;
  rest = rest.slice(2);
  if (rest.startsWith('都')) rest = rest.slice(1);
  if (!rest.startsWith('使用')) return null;
  rest = rest.slice(2);
  if (!rest.endsWith('编辑')) return null;
  const slot = rest.slice(0, -2).trim();
  if (!slot || /[.!?。！？]/u.test(slot)) return null;
  if (b1ContainsPhrase(slot, 'zhReason')) return null;
  return slot;
}

function b1EnglishDirectiveSlotText(sentence: B1SentenceView): string | null {
  const clause = sentence.clauses[0];
  if (!clause) return null;
  const useToken = clause.tokens.find((token) => b1TokenInCategory(token, 'enDirectiveVerb'));
  if (!useToken) return null;
  const slot = trimB1EdgePunctuation(clause.text.slice(useToken.end));
  if (!slot || /[.!?。！？]/u.test(slot)) return null;
  if (b1ContainsPhrase(slot, 'enConj') || b1ContainsPhrase(slot, 'zhReason')) return null;
  return slot;
}

function b1DirectiveSlotText(sentence: B1SentenceView): string | null {
  return b1ChineseDirectiveSlotText(sentence) ?? b1EnglishDirectiveSlotText(sentence);
}

function b1SentenceIsDirective(sentence: B1SentenceView): boolean {
  return matchB1S4English(sentence, undefined) || matchB1S4Chinese(sentence);
}

function b1DirectiveSlotTokens(sentences: readonly B1SentenceView[]): string[] {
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

function b1SentenceReferencesSlotTokens(sentence: B1SentenceView, slotTokens: readonly string[]): boolean {
  if (slotTokens.length === 0) return false;
  const compact = compactB1Normalized(sentence.text);
  for (const token of slotTokens) {
    if (compact.includes(compactB1Normalized(token))) return true;
  }
  return false;
}

function sentenceHasB1PrepositionalAttribution(sentence: B1SentenceView): boolean {
  const tokens = b1SentencePlainTokens(sentence);
  for (let index = 0; index < tokens.length - 1; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== 'word' || !isB1GrammarToken('enAttributionPreps', token.norm)) continue;
    if ((token.norm === 'by' || token.norm === 'from') && b1RightAfterCommaIsFiniteIndependentClause(sentence)) continue;
    const next = tokens[index + 1]!;
    if (next.kind !== 'word' && next.kind !== 'cjk') continue;
    if (isB1GrammarToken('enFirstPerson', next.norm)) continue;
    if (isB1GrammarToken('enDet', next.norm)) continue;
    return true;
  }
  return false;
}

function sentenceHasB1SchemaHeadReference(sentence: B1SentenceView): boolean {
  for (const clause of sentence.clauses) {
    for (const token of clause.tokens) {
      if (token.kind === 'word' && b1TokenInCategory(token, 'schemaEn')) return true;
    }
  }
  return false;
}

function sentenceHasB1ReportVerb(sentence: B1SentenceView): boolean {
  for (const clause of sentence.clauses) {
    for (const token of clause.tokens) {
      if (token.kind === 'word' && b1TokenInCategory(token, 'enReportVerbs')) return true;
    }
  }
  return false;
}

function sentenceHasB1PerceptionCue(sentence: B1SentenceView): boolean {
  for (const clause of sentence.clauses) {
    for (const token of clause.tokens) {
      if (token.kind === 'word' && b1TokenInCategory(token, 'enPerception')) return true;
    }
  }
  return false;
}


function b1SentenceHasFirstPersonMarker(sentence: B1SentenceView): boolean {
  for (const clause of sentence.clauses) {
    for (const token of clause.tokens) {
      if (token.kind === 'word' && (token.norm === 'i' || token.norm === 'we' || token.norm === 'me' || token.norm === 'us')) return true;
    }
  }
  const text = sentence.text.trim();
  return b1ListedPhrase(text, 'zhFirstPerson') !== null;
}

function collectStructuralBlockerHits(text: string, assertedValue: string | undefined): B1BlockerHit[] {
  const hits: B1BlockerHit[] = [];
  const add = (condition: boolean, code: string, ruleId: B1DirectnessRuleId): void => pushB1BlockerHit(hits, condition, code, ruleId);
  const sentences = parseB1Structure(text, assertedValue);
  const hasAnchor = sentences.some((sentence) => sentence.valuePresent);
  const firstAnchor = sentences.findIndex((sentence) => sentence.valuePresent);
  for (let sentenceIndex = 0; sentenceIndex < sentences.length; sentenceIndex += 1) {
    const sentence = sentences[sentenceIndex]!;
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

function textHasB1ExternalSourceFrame(text: string): boolean {
  const tokens = tokenizeB1Capped(text).tokens.filter((token) => token.kind === 'word');
  for (let index = 0; index < tokens.length; index += 1) {
    if (!isB1GrammarToken('enExternalSources', tokens[index]!.norm)) continue;
    for (let next = index + 1; next < Math.min(tokens.length, index + 4); next += 1) {
      if (isB1GrammarToken('enReportVerbs', tokens[next]!.norm)) return true;
    }
  }
  return false;
}

function collectFormattingBlockerHits(text: string, trimmed: string): B1BlockerHit[] {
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

function collectB1Blockers(text: string, assertedValue: string | undefined, trimmed: string): B1BlockerHit[] {
  const scoped = buildB1AuthorizationScope(text, assertedValue);
  const hits: B1BlockerHit[] = [];
  hits.push(...collectFormattingBlockerHits(text, trimmed));
  hits.push(...collectStructuralBlockerHits(scoped, assertedValue));
  return hits;
}

function matchB1S1EnglishClause(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  const text = trimB1EdgePunctuation(sentence.text);
  if (!text) return false;
  const tokens = b1SentencePlainTokens(sentence);
  if (tokens.length < 3) return false;
  if (!b1TokenInCategory(tokens[0]!, 'enFirstPerson')) return false;
  if (tokens[0]!.norm !== 'i' && tokens[0]!.norm !== 'we') return false;
  if (!b1TokenInCategory(tokens[1]!, 'enAssertVerbs')) return false;
  if (sentence.text.toLowerCase().includes(' because ')) return false;
  const verbEnd = sentence.clauses[0]?.tokens.find((token) => token.norm === tokens[1]!.norm)?.end ?? 0;
  const slot = sentence.text.slice(verbEnd);
  return b1SlotMatchesValue(slot, assertedValue, true);
}

function isB1EnglishReasonEffect(reasonText: string): boolean {
  const sentence = parseB1Structure(trimB1EdgePunctuation(reasonText), undefined)[0];
  if (!sentence || sentence.clauses.length !== 1) return false;
  const plain = b1SentencePlainTokens(sentence);
  if (plain.length !== 5) return false;
  if (plain[0]!.norm !== 'the') return false;
  const subject = plain[1]!;
  if (subject.kind !== 'word') return false;
  if (subject.raw.length < 2 || !/^[a-z][a-z0-9-]*$/u.test(subject.raw)) return false;
  if (b1TokenInCategory(subject, 'enReasonBlockedSubjects')) return false;
  if (b1TokenInCategory(subject, 'enDet') || b1TokenInCategory(subject, 'enFirstPerson')
    || b1TokenInCategory(subject, 'enConj') || b1TokenInCategory(subject, 'enNeg')
    || b1TokenInCategory(subject, 'enAttributionPreps') || b1TokenInCategory(subject, 'enReportVerbs')
    || b1TokenInCategory(subject, 'enExternalSources') || b1TokenInCategory(subject, 'enPerception')) return false;
  return plain[2]!.norm === 'makes'
    && plain[3]!.norm === 'it'
    && plain[4]!.norm === 'easy';
}

function matchB1S1English(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  const becauseIndex = sentence.text.toLowerCase().indexOf(' because ');
  if (becauseIndex >= 0) {
    const mainText = sentence.text.slice(0, becauseIndex).trim();
    const reasonText = sentence.text.slice(becauseIndex + ' because '.length).trim();
    if (!isB1EnglishReasonEffect(reasonText)) return false;
    const mainSentence = parseB1Structure(mainText, assertedValue)[0];
    if (!mainSentence) return false;
    if (!matchB1S1EnglishClause(mainSentence, assertedValue)) return false;
    return true;
  }
  return matchB1S1EnglishClause(sentence, assertedValue);
}

function matchB1S1Chinese(sentence: B1SentenceView, anchorValue: string | undefined): boolean {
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
  if (b1ContainsPhrase(slot, 'zhReason')) return false;
  return b1SlotMatchesValue(slot, anchorValue, true);
}

function matchB1S2English(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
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

function matchB1S2Chinese(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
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

function matchB1S3English(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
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

function matchB1S3Chinese(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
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
    return compactB1Normalized(valueSlot) === compactB1Normalized(assertedValue);
  }
  return true;
}

function matchB1S4English(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  if (sentence.clauses.length !== 1) return false;
  const tokens = b1SentencePlainTokens(sentence);
  if (tokens.length < 2) return false;
  const raw = trimB1EdgePunctuation(sentence.text);
  const n0 = tokens[0]?.norm;
  const n1 = tokens[1]?.norm;
  const n2 = tokens[2]?.norm;
  const n3 = tokens[3]?.norm;
  const n4 = tokens[4]?.norm;
  let useIndex = -1;
  if (n0 === 'i' && n1 === 'want' && n2 === 'you' && n3 === 'to' && n4 === 'use' && tokens.length >= 6) useIndex = 4;
  else if (n0 === 'please' && n1 === 'use') useIndex = 1;
  else if (n0 === 'please' && n1 === 'always' && n2 === 'use') useIndex = 2;
  else if (n0 === 'please' && n1 === 'remember' && n2 === 'to' && n3 === 'use') useIndex = 3;
  else if (n0 === 'remember' && n1 === 'to' && n2 === 'use') useIndex = 2;
  else if (n0 === 'remember' && n1 === 'to' && n2 === 'always' && n3 === 'use') useIndex = 3;
  else if (n0 === 'kindly' && n1 === 'use') useIndex = 1;
  else if (n0 === 'always' && n1 === 'use') useIndex = 1;
  else if (n0 === 'from' && n1 === 'now' && n2 === 'on' && n3 === 'use') useIndex = 3;
  else if (n0 === 'use') useIndex = 0;
  if (useIndex < 0 || useIndex >= tokens.length - 1) return false;
  if (tokens.slice(useIndex + 1).some((token) => b1TokenInCategory(token, 'enConj') || b1TokenInCategory(token, 'zhReason'))) return false;
  const slot = b1EnglishDirectiveSlotText(sentence);
  if (!raw || !slot) return false;
  return b1SlotMatchesValue(slot, assertedValue, false);
}

function matchB1S4Chinese(sentence: B1SentenceView): boolean {
  if (sentence.clauses.length !== 1) return false;
  return b1ChineseDirectiveSlotText(sentence) !== null;
}

function matchB1S4Directive(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  return matchB1S4English(sentence, assertedValue) || matchB1S4Chinese(sentence);
}

function matchB1S5Beneficiary(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  const text = trimB1EdgePunctuation(sentence.text);
  const tokens = b1SentencePlainTokens(sentence);
  if (!text || tokens.length < 5) return false;
  if (text.startsWith('For me,')) {
    if (tokens.length < 7) return false;
    if (tokens[tokens.length - 4]!.norm !== 'is') return false;
    if (tokens[tokens.length - 3]!.norm !== 'the') return false;
    if (tokens[tokens.length - 2]!.norm !== 'best') return false;
    if (tokens[tokens.length - 1]!.norm !== 'editor') return false;
    if (tokens[0]!.norm !== 'for' || tokens[1]!.norm !== 'me') return false;
    const slotStart = sentence.text.indexOf(',') + 1;
    const isIndex = sentence.text.lastIndexOf(' is ');
    if (slotStart <= 0 || isIndex <= slotStart) return false;
    return b1SlotMatchesValue(sentence.text.slice(slotStart, isIndex), assertedValue, false);
  }
  if (tokens.length < 5) return false;
  if (tokens[tokens.length - 4]!.norm !== 'works') return false;
  if (tokens[tokens.length - 3]!.norm !== 'great') return false;
  if (tokens[tokens.length - 2]!.norm !== 'for') return false;
  if (tokens[tokens.length - 1]!.norm !== 'me') return false;
  const worksIndex = sentence.text.toLowerCase().lastIndexOf(' works ');
  if (worksIndex <= 0) return false;
  return b1SlotMatchesValue(sentence.text.slice(0, worksIndex), assertedValue, false);
}

function matchB1S6HedgeEnglish(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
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

function matchB1S6HedgeChinese(sentence: B1SentenceView, assertedValue: string | undefined): boolean {
  const text = trimB1EdgePunctuation(sentence.text);
  if (!text.startsWith('我觉得')) return false;
  const rest = text.slice(3).trim();
  if (!rest) return false;
  const restSentence = parseB1Structure(rest, assertedValue)[0];
  if (!restSentence) return false;
  return matchB1S1Chinese(restSentence, assertedValue);
}

function matchB1PositiveRules(text: string, assertedValue: string | undefined, profile: 'assertion' | 'skill'): B1PositiveMatch | null {
  const sentences = parseB1Structure(text, assertedValue);
  const anchorValue = sentences.some((sentence) => sentence.valuePresent) ? assertedValue : undefined;
  for (const sentence of sentences) {
    if (sentence.capped) continue;
    if (profile === 'skill') {
      if (matchB1S4Directive(sentence, anchorValue)) return { ruleId: 'S4_DIRECTIVE', supports: 'S4_DIRECTIVE' };
      continue;
    }
    if (matchB1S1English(sentence, anchorValue) || matchB1S1Chinese(sentence, anchorValue)) return { ruleId: 'S1_FIRST_PERSON_ASSERTION', supports: 'S1_FIRST_PERSON_ASSERTION' };
    if (matchB1S2English(sentence, anchorValue) || matchB1S2Chinese(sentence, anchorValue)) return { ruleId: 'S2_SELF_POSSESSIVE', supports: 'S2_SELF_POSSESSIVE' };
    if (matchB1S3English(sentence, anchorValue) || matchB1S3Chinese(sentence, anchorValue)) return { ruleId: 'S3_VALUE_FIRST_RELATIVE', supports: 'S3_VALUE_FIRST_RELATIVE' };
    if (matchB1S6HedgeEnglish(sentence, anchorValue) || matchB1S6HedgeChinese(sentence, anchorValue)) return { ruleId: 'S6_SELF_HEDGE', supports: 'S6_SELF_HEDGE' };
    if (matchB1S5Beneficiary(sentence, anchorValue)) return { ruleId: 'S5_BENEFICIARY', supports: 'S5_BENEFICIARY' };
  }
  return null;
}

function decideB1Directness(text: string, assertedValue: string | undefined, options?: { profile?: 'assertion' | 'skill' }): B1DirectnessDecision {
  const safeText = typeof text === 'string' ? text : '';
  const trimmed = safeText.trim();
  const blockers = collectB1Blockers(safeText, assertedValue, trimmed);
  if (blockers.length > 0) {
    return { outcome: 'not_direct', ruleId: blockers[0]!.ruleId, blockers, supports: [] };
  }
  const profile = options?.profile ?? 'assertion';
  const positive = matchB1PositiveRules(safeText, assertedValue, profile);
  if (!positive) {
    return { outcome: 'not_direct', ruleId: trimmed ? 'missing_direct_support' : 'empty', blockers, supports: [] };
  }
  return { outcome: 'direct', ruleId: 'first_person_direct_assertion', blockers, supports: [positive.supports] };
}


// §8 Public adapters. Existing exported signatures/reasons stay compatible;
// every adapter delegates to the single §7 decision entry.
export function classifyB1Directness(
  text: string,
  assertedValue?: string,
  _options?: { requireDirectSupport?: boolean },
): B1DirectnessClassification {
  const safeText = typeof text === 'string' ? text : '';
  const normalized = normalizeB1PossessiveSpacing(safeText);
  const decision = decideB1Directness(normalized, assertedValue, { profile: 'assertion' });
  return { trusted: decision.outcome === 'direct', ruleId: decision.ruleId };
}

/** True for pasted/quoted/third-party/tool/webpage text that is not the user's own direct statement. */
export function hasPastedExternalContent(
  text: string,
  assertedValue?: string,
  options?: { requireDirectSupport?: boolean },
): boolean {
  return !classifyB1Directness(text, assertedValue, options).trusted;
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
  const normalized = normalizeB1PossessiveSpacing(trimmed);
  const decision = decideB1Directness(normalized, undefined, { profile: 'skill' });
  return decision.outcome === 'direct';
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

function isB1DirectSkillContext(context: string): boolean {
  const trimmed = context.trim();
  if (!trimmed) return false;
  const normalized = normalizeB1PossessiveSpacing(trimmed);
  let slot: string | null = null;
  for (const sentence of parseB1Structure(normalized, undefined)) {
    if (!matchB1S4Directive(sentence, undefined)) continue;
    slot = b1DirectiveSlotText(sentence);
    if (slot) break;
  }
  return decideB1Directness(normalized, slot ?? undefined, { profile: 'skill' }).outcome === 'direct';
}

export function validateSkillEvidence(
  evidence: readonly B1ResolvedEvidence[],
): { ok: true } | { ok: false; reason: B1EvidenceResolveReason } {
  if (evidence.some((entry) => entry.quotedRole !== 'user')) {
    return { ok: false, reason: 'evidence_role_not_allowed' };
  }
  const hasPasted = evidence.some((entry) => !isB1DirectSkillContext(resolveQuoteContext({
    quote: entry.quote,
    quoteKind: entry.quoteKind,
    chunk: entry.chunk,
    meta: entry.meta,
  })));
  if (hasPasted) return { ok: false, reason: 'pasted_external_content_untrusted' };
  const directives = evidence.filter((entry) => entry.quotedRole === 'user'
    && entry.verification === 'verified'
    && isB1DirectSkillContext(entry.quote));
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
