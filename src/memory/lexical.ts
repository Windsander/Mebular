// 中文优先的词法候选生成（P0，零依赖）。
//
// 目标：把「整串 includes」升级为确定性的字段加权 BM25F：
// - NFKC 归一化 + 拉丁词/数字/路径 token；
// - 中文 bigram（两字词下限）+ trigram（≥3 字短语），长 query 不再只靠整串子串；
// - exact / quote / number / path / command 意图识别与精确值加权；
// - 否定按子句解析为内容级 must_not，而不是把整条 query 简单丢弃；
// - 候选按覆盖率和分数闸门过滤，并有硬上限。
//
// 本模块只读节点文本，不触碰 graph/event log/sync/task；失败不会写回任何权威数据。

import type { Node } from '../types/index.js';
import { nodeSearchFields } from './text.js';

export const MAX_QUERY_TERMS = 32;
export const MAX_EXACT_VALUES = 16;
export const MAX_NEGATED_TERMS = 16;
export const MAX_LEXICAL_CANDIDATES = 200;

const BM25_K1 = 1.2;
const BM25_B = 0.75;
/** 命中精确值（数字/日期/版本/路径/引号）的候选必须明显排在前面。 */
const EXACT_MATCH_BOOST = 8;

const FIELD_WEIGHTS: Record<string, number> = {
  name: 3,
  title: 2.4,
  subject: 2.4,
  predicate: 2,
  object: 2.6,
  description: 1.5,
  content: 1,
  category: 1.4,
  tags: 2,
  steps: 1,
  commands: 1.5,
  toolReferences: 1.2,
  prerequisites: 1,
  relatedEntities: 1,
};

const EN_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'can', 'could', 'did',
  'do', 'does', 'for', 'from', 'had', 'has', 'have', 'he', 'her', 'here', 'him', 'his',
  'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'just', 'me', 'my', 'of', 'on',
  'or', 'our', 'she', 'should', 'so', 'some', 'that', 'the', 'their', 'them', 'then',
  'there', 'these', 'they', 'this', 'those', 'to', 'was', 'we', 'were', 'what', 'when',
  'where', 'which', 'who', 'why', 'will', 'with', 'would', 'you', 'your', 'yours',
  'about', 'again', 'last', 'time', 'remember', 'recall', 'know', 'tell', 'please',
]);

const ZH_STOPWORDS = new Set([
  '的', '了', '吗', '呢', '吧', '啊', '呀', '嘛', '哦', '嗯', '是', '在', '有', '和',
  '与', '就', '都', '也', '还', '很', '太', '我', '你', '他', '她', '它', '我们', '你们',
  '他们', '这个', '那个', '这些', '那些', '什么', '怎么', '怎样', '如何', '一下', '一些',
  '可以', '能否', '请问', '帮我', '告诉', '记得', '回想起', '之前', '刚才', '现在',
  '东西', '事情', '时候', '一个', '没有', '不是', '就是', '到底', '哪个', '哪里',
  '多少', '几个', '哪天', '上次', '后来', '然后', '为什么', '是什么', '是不是', '说的',
]);

/** 高频虚词 bigram：不提供区分度，避免长 query 被这些词稀释覆盖率。 */
const ZH_STOP_BIGRAMS = new Set([
  '我们', '你们', '他们', '这个', '那个', '这些', '那些', '什么', '怎么', '怎样',
  '如何', '一下', '一些', '可以', '能否', '请问', '帮我', '告诉', '记得', '之前',
  '刚才', '现在', '时候', '一个', '没有', '不是', '就是', '到底', '哪个', '哪里',
  '多少', '几个', '哪天', '上次', '后来', '然后', '为什么', '是不', '不是', '说的',
  '是否', '有没', '没有', '的话', '一下', '还是', '以及', '因为', '所以', '但是',
]);

const NEGATION_GENERIC_TERMS = new Set([
  '端口', '设置', '界面', '记忆', '回答', '内容', '信息', '主题', '偏好', '东西',
  '事情', '方案', '记录', '项目', '功能', '系统', '配置', '服务', '工具',
]);

const NEGATION_PATTERN = /(?:不要|别用|别再|别把|别给|别提|不用|无需|不必|不需要|排除|除了|忽略|忘掉|忘记|(?<!有)没有|(?<!是)不是|\b(?:not|no|without|except|exclude|don't|dont|never)\b)/i;
const CONTRAST_PATTERN = /(?:但是|但|不过|而是|改成|改为|换成)/;
const CLAUSE_SPLIT_PATTERN = /[，。！？；,.!?;\n]+/;

export type LexicalTermKind = 'latin' | 'cjk-bigram' | 'cjk-trigram' | 'cjk-phrase' | 'exact';

export interface LexicalTerm {
  term: string;
  weight: number;
  kind: LexicalTermKind;
}

export interface LexicalIntent {
  /** 任意精确意图（quote/number/path/command 或检测到精确值）。 */
  exact: boolean;
  quote: boolean;
  number: boolean;
  path: boolean;
  command: boolean;
  negation: boolean;
}

export interface LexicalQuery {
  raw: string;
  normalized: string;
  terms: LexicalTerm[];
  exactValues: string[];
  negatedTerms: string[];
  intent: LexicalIntent;
}

export interface LexicalHit {
  node: Node;
  score: number;
  coverage: number;
  matchedTerms: number;
  exactMatched: boolean;
  matchedBy: 'lexical';
}

export interface LexicalScoreOptions {
  /** 候选上限，缺省 {@link MAX_LEXICAL_CANDIDATES}。 */
  limit?: number;
  /** 额外后置过滤（ACL/entity/current-valid 等）；在统计 total 前执行。 */
  accept?: (node: Node) => boolean;
}

export interface LexicalScoreResult {
  /** 截断到 limit 的候选。 */
  hits: LexicalHit[];
  /** 通过 accept 的完整匹配数（不受 limit 截断影响）。 */
  totalMatches: number;
  /** 通过 accept 的完整节点 id 集合（用于与向量通道计算精确 union）。 */
  matchedIds: string[];
}

interface FieldTokens {
  counts: Map<string, number>;
  length: number;
}

interface PreparedNode {
  node: Node;
  fields: Record<string, FieldTokens>;
  text: string;
}

export function normalizeLexicalText(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 4000);
}

function addTerm(
  out: Map<string, LexicalTerm>,
  term: string,
  weight: number,
  kind: LexicalTermKind,
): void {
  const value = term.trim();
  if (value.length === 0) return;
  if (kind !== 'exact' && EN_STOPWORDS.has(value)) return;
  if (kind === 'cjk-bigram' && (ZH_STOPWORDS.has(value) || ZH_STOP_BIGRAMS.has(value))) return;
  if (kind === 'cjk-trigram' && ZH_STOPWORDS.has(value)) return;
  if (kind === 'cjk-phrase' && ZH_STOPWORDS.has(value)) return;
  const previous = out.get(value);
  if (!previous || previous.weight < weight) out.set(value, { term: value, weight, kind });
}

function addLatinTerms(out: Map<string, LexicalTerm>, text: string, weight = 1.8): void {
  for (const match of text.matchAll(/[a-z0-9][a-z0-9._:/\\+~-]*/g)) {
    const token = match[0]!.replace(/[._:/\\+~-]+$/g, '');
    if (token.length < 2) continue;
    if (/^\d{1,3}$/.test(token)) continue;
    addTerm(out, token, weight, 'latin');
  }
}

function addCjkTerms(out: Map<string, LexicalTerm>, text: string): void {
  for (const match of text.matchAll(/[\u3400-\u9fff]+/g)) {
    const run = match[0]!;
    if (run.length === 1) {
      addTerm(out, run, 0.6, 'cjk-bigram');
      continue;
    }
    // 两字词由 bigram 承担（FTS5 trigram 无法覆盖 <3 字）。
    for (let index = 0; index < run.length - 1; index += 1) {
      addTerm(out, run.slice(index, index + 2), run.length === 2 ? 1.5 : 1, 'cjk-bigram');
    }
    // 三字及以上补 trigram，提升短语/专有名词的区分度。
    for (let index = 0; index < run.length - 2; index += 1) {
      addTerm(out, run.slice(index, index + 3), 1.35, 'cjk-trigram');
    }
    // 短句整体作为 phrase 词项，帮助“向量时钟”这类连续短语精确排序。
    if (run.length <= 8) addTerm(out, run, 1.9, 'cjk-phrase');
  }
}

function collectTerms(text: string): LexicalTerm[] {
  const out = new Map<string, LexicalTerm>();
  addLatinTerms(out, text);
  addCjkTerms(out, text);
  return [...out.values()];
}

function pushUnique(out: string[], value: string): void {
  const token = value.trim();
  if (token.length === 0 || out.includes(token)) return;
  out.push(token);
}

/** 抽取精确值：引号/路径/URL/日期/版本/独立数字/反引号命令。 */
export function extractExactValues(normalized: string): string[] {
  const out: string[] = [];
  for (const match of normalized.matchAll(/[「『“"'`]([^」』”"'`\n]{2,120})[」』”"'`]/g)) {
    pushUnique(out, match[1]!);
  }
  for (const match of normalized.matchAll(/https?:\/\/[^\s<>()（）"']+/g)) {
    pushUnique(out, match[0]);
  }
  for (const match of normalized.matchAll(/(?:^|[\s(（])((?:\/|\.{1,2}\/)[a-z0-9._~@%+/-]{2,})/g)) {
    pushUnique(out, match[1]!);
  }
  for (const match of normalized.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)) {
    pushUnique(out, match[0]);
  }
  for (const match of normalized.matchAll(/\bv?\d+\.\d+(?:\.\d+)?(?:[-+][a-z0-9.-]+)?\b/g)) {
    pushUnique(out, match[0]);
  }
  // 独立数字才算精确值；不能从 marker/hash（如 ba488527、0890b65b3dfd5）里
  // 截出 488527/65，否则唯一 marker 查询会被同 RUN 的其它记录误命中。
  for (const match of normalized.matchAll(/(?<![a-z0-9._-])\d{2,6}(?![a-z0-9._-])/g)) {
    pushUnique(out, match[0]);
  }
  return out
    .sort((left, right) => right.length - left.length || left.localeCompare(right))
    .slice(0, MAX_EXACT_VALUES);
}

function splitClauses(normalized: string): string[] {
  const pieces: string[] = [];
  // 路径/版本/URL/带点 identifier 里的 `.` 不能当作句号切开。
  const protectedText = normalized.replace(
    /[a-z0-9_/:-]+(?:\.[a-z0-9_/:-]+)+/g,
    (value) => value.replace(/\./g, '\u0001'),
  );
  // 「除了 X 还有 Y」「X 以及 Y」没有标点时也要拆成否定子句 + 正向子句，
  // 否则「还有深色」会被整句丢掉。
  const expanded = protectedText
    .replace(/(?:还有|以及|也包括|另外)/g, '，')
    // 「不要端口 7331 要端口 7332」没有标点/“而是”时，第二个“要”起正向子句；
    // 排除 不要/需要/重要/主要/想要/只要 里的“要”。
    .replace(/(?<![不重需主想只])要(?=[\u3400-\u9fff]*\s*\d)/g, '，');
  for (const part of expanded.split(CLAUSE_SPLIT_PATTERN)) {
    for (const clause of part.split(CONTRAST_PATTERN)) {
      const value = clause.trim().replace(/\u0001/g, '.');
      if (value.length > 0) pieces.push(value);
    }
  }
  return pieces;
}

function negatedTermsOf(clauses: readonly string[], positiveTerms: ReadonlySet<string>): string[] {
  const terms: string[] = [];
  for (const clause of clauses) {
    const marker = NEGATION_PATTERN.exec(clause);
    if (!marker || marker.index === undefined) continue;
    // 否定作用域 = 否定标记之后的子句内容。「端口不是 7331」只否定 7331，
    // 不会把主语「端口」当成 must_not，从而误伤 7332 这类正向候选。
    const scoped = clause.slice(marker.index + marker[0].length);
    const candidates: string[] = [];
    for (const entry of collectTerms(scoped)) {
      if (entry.term.length < 2) continue;
      if (positiveTerms.has(entry.term)) continue;
      candidates.push(entry.term);
    }
    for (const match of scoped.matchAll(/(?<![a-z0-9._-])\d{2,6}(?![a-z0-9._-])/g)) {
      if (!positiveTerms.has(match[0])) candidates.push(match[0]);
    }
    // 通用主语词（端口/设置…）不是 must_not；但中文内容（浅色/主题）必须保留，
    // 即使同一否定子句里还出现了数字。
    const filtered = candidates.filter((term) => (
      !/^[\u3400-\u9fff]+$/.test(term) || !NEGATION_GENERIC_TERMS.has(term)
    ));
    for (const term of (filtered.length > 0 ? filtered : candidates)) {
      pushUnique(terms, term);
      if (terms.length >= MAX_NEGATED_TERMS) return terms;
    }
  }
  return terms;
}

function intentOf(normalized: string, exactValues: readonly string[], negated: readonly string[]): LexicalIntent {
  const quote = /原话|原文|怎么说的|说过|verbatim|word for word|quote/i.test(normalized);
  const command = /命令|脚本|怎么部署|部署命令|执行命令|command|script|\b(?:pnpm|npm|yarn|git|docker|kubectl|curl)\b/i.test(normalized);
  const path = exactValues.some((value) => value.includes('/')) || /路径|目录|path|folder/i.test(normalized);
  const number = exactValues.some((value) => /^\d/.test(value))
    || /多少|端口|日期|版本|数字|号码|number|port|version|date/i.test(normalized);
  return {
    exact: quote || command || path || number || exactValues.length > 0,
    quote,
    number,
    path,
    command,
    negation: negated.length > 0,
  };
}

/**
 * 查询分析：输出正向词项、精确值、内容级否定词与意图。
 * 否定子句不参与正向检索；若整条 query 都被否定，正向词项为空 → 不召回。
 */
export function analyzeQuery(raw: string): LexicalQuery {
  const normalized = normalizeLexicalText(raw);
  const clauses = splitClauses(normalized);
  const positiveClauses = clauses.filter((clause) => !NEGATION_PATTERN.test(clause));
  const positiveText = (positiveClauses.length > 0 ? positiveClauses.join(' ') : '');
  // 精确值只从正向子句抽取；否定子句里的数字只进 must_not，不能变成正向 exact term。
  const exactValues = extractExactValues(positiveText);
  const terms = collectTerms(positiveText);

  for (const value of exactValues) {
    const previous = terms.find((entry) => entry.term === value);
    if (previous) {
      previous.weight = Math.max(previous.weight, 4);
      previous.kind = 'exact';
    } else {
      terms.push({ term: value, weight: 4, kind: 'exact' });
    }
  }

  terms.sort((left, right) => (
    right.weight - left.weight
    || right.term.length - left.term.length
    || left.term.localeCompare(right.term)
  ));

  const negatedTerms = negatedTermsOf(clauses, new Set(terms.map((entry) => entry.term)));
  return {
    raw,
    normalized,
    terms: terms.slice(0, MAX_QUERY_TERMS),
    exactValues,
    negatedTerms,
    intent: intentOf(normalized, exactValues, negatedTerms),
  };
}

function addLatinTermCounts(counts: Map<string, number>, text: string): void {
  for (const match of text.matchAll(/[a-z0-9][a-z0-9._:/\\+~-]*/g)) {
    const token = match[0]!.replace(/[._:/\\+~-]+$/g, '');
    if (token.length < 2) continue;
    if (/^\d{1,3}$/.test(token)) continue;
    if (EN_STOPWORDS.has(token)) continue;
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
}

function addCjkTermCounts(counts: Map<string, number>, text: string): void {
  const add = (term: string, kind: LexicalTermKind): void => {
    if (kind === 'cjk-bigram' && (ZH_STOPWORDS.has(term) || ZH_STOP_BIGRAMS.has(term))) return;
    if (kind === 'cjk-trigram' && ZH_STOPWORDS.has(term)) return;
    if (kind === 'cjk-phrase' && ZH_STOPWORDS.has(term)) return;
    counts.set(term, (counts.get(term) ?? 0) + 1);
  };
  for (const match of text.matchAll(/[\u3400-\u9fff]+/g)) {
    const run = match[0]!;
    if (run.length === 1) {
      counts.set(run, (counts.get(run) ?? 0) + 1);
      continue;
    }
    for (let index = 0; index < run.length - 1; index += 1) {
      add(run.slice(index, index + 2), 'cjk-bigram');
    }
    for (let index = 0; index < run.length - 2; index += 1) {
      add(run.slice(index, index + 3), 'cjk-trigram');
    }
    // 两字/三字 run 的 phrase 与 bigram/trigram 是同一个词，不重复计数。
    if (run.length >= 4 && run.length <= 8) add(run, 'cjk-phrase');
  }
}

/** 文档侧真实词频（重复词计数）与总 token 数；不能退化成 unique term 数。 */
function tokenizeField(text: string): FieldTokens {
  const counts = new Map<string, number>();
  const normalized = text.normalize('NFKC').toLowerCase();
  addLatinTermCounts(counts, normalized);
  addCjkTermCounts(counts, normalized);
  let length = 0;
  for (const count of counts.values()) length += count;
  return { counts, length };
}

function prepareNode(node: Node): PreparedNode {
  const fields: Record<string, FieldTokens> = {};
  const pieces: string[] = [];
  for (const [field, text] of Object.entries(nodeSearchFields(node))) {
    if (typeof text !== 'string' || text.length === 0) continue;
    fields[field] = tokenizeField(text.toLowerCase());
    pieces.push(text);
  }
  return { node, fields, text: pieces.join(' ').normalize('NFKC').toLowerCase() };
}

function fieldWeightedTf(
  prepared: PreparedNode,
  term: string,
  averages: Record<string, number>,
): number {
  let weighted = 0;
  for (const [field, weight] of Object.entries(FIELD_WEIGHTS)) {
    const tokens = prepared.fields[field];
    if (!tokens) continue;
    const tf = tokens.counts.get(term);
    if (!tf) continue;
    const average = averages[field] ?? 1;
    const norm = 1 - BM25_B + BM25_B * (tokens.length / average);
    weighted += weight * (tf / Math.max(norm, 0.01));
  }
  return weighted;
}

function isIdentifierLikeQuery(normalized: string): boolean {
  return /[/_:=-]/.test(normalized) || /[a-f0-9]{8,}/.test(normalized);
}

function finalizeLexicalHits(
  hits: LexicalHit[],
  limit: number,
  accept?: (node: Node) => boolean,
): LexicalScoreResult {
  const accepted = accept ? hits.filter((hit) => accept(hit.node)) : hits;
  return {
    hits: accepted.slice(0, limit),
    totalMatches: accepted.length,
    matchedIds: accepted.map((hit) => hit.node.id),
  };
}

/**
 * 在**已按 ACL/type/namespace 过滤后的节点集合**上生成词法候选，并保留
 * 未截断的完整匹配数。过滤必须在调用方完成；本函数不做权限判断。
 */
export function scoreLexicalCandidatesWithTotal(
  nodes: readonly Node[],
  rawQuery: string,
  options: LexicalScoreOptions = {},
): LexicalScoreResult {
  const limit = Math.max(1, Math.floor(options.limit ?? MAX_LEXICAL_CANDIDATES));
  const analysis = analyzeQuery(rawQuery);
  if (analysis.normalized.length === 0) {
    const all = nodes.map((node): LexicalHit => ({
      node,
      score: 0,
      coverage: 0,
      matchedTerms: 0,
      exactMatched: false,
      matchedBy: 'lexical',
    }));
    return finalizeLexicalHits(all, limit, options.accept);
  }
  if (analysis.terms.length === 0 || nodes.length === 0) return { hits: [], totalMatches: 0, matchedIds: [] };

  const prepared = nodes.map(prepareNode);

  // identifier-like query（含 -/_: 或长 hash）才启用完整 query 精确子串优先：
  // 唯一 marker（USER-FACT-…、CROSS-…、OFFLINE-QUEUED-…）不能被共享 token 稀释；
  // 普通词 query 继续走 BM25F，避免 exact raw 掩盖词频/覆盖率行为。
  const exactRawMatches = analysis.intent.negation || !isIdentifierLikeQuery(analysis.normalized)
    ? []
    : prepared.filter((entry) => entry.text.includes(analysis.normalized));
  if (exactRawMatches.length > 0) {
    const all = exactRawMatches
      .sort((left, right) => (
        (right.node.updatedAt ?? 0) - (left.node.updatedAt ?? 0)
        || left.node.id.localeCompare(right.node.id)
      ))
      .map((entry): LexicalHit => ({
        node: entry.node,
        score: 1,
        coverage: 1,
        matchedTerms: analysis.terms.length,
        exactMatched: true,
        matchedBy: 'lexical',
      }));
    return finalizeLexicalHits(all, limit, options.accept);
  }

  // 没有完整 query 精确命中时走 bigram/trigram + 真实词频 BM25F 宽召回。
  const totals: Record<string, number> = {};
  for (const entry of prepared) {
    for (const field of Object.keys(entry.fields)) {
      totals[field] = (totals[field] ?? 0) + entry.fields[field]!.length;
    }
  }
  const averages: Record<string, number> = {};
  for (const [field, total] of Object.entries(totals)) {
    averages[field] = Math.max(1, total / prepared.length);
  }

  const documentFrequency = new Map<string, number>();
  for (const term of analysis.terms) {
    let count = 0;
    for (const entry of prepared) {
      if (fieldWeightedTf(entry, term.term, averages) > 0) count += 1;
    }
    documentFrequency.set(term.term, count);
  }

  const totalWeight = analysis.terms.reduce((sum, term) => sum + term.weight, 0);
  const minMatches = analysis.terms.length <= 2 ? 1 : 2;
  // 单个连续中文短语（如“归档候选事实”）是强精确意图：覆盖率门槛更高，
  // 避免只共享前缀的“归档候选技能”也进入结果。带空格/标点的长句按普通
  // 长 query 处理，保持宽召回。
  const singleCjkRun = /^[\u3400-\u9fff]{4,}$/.test(analysis.normalized);
  const minCoverage = singleCjkRun ? 0.7 : analysis.terms.length >= 8 ? 0.35 : 0.34;
  const hits: LexicalHit[] = [];

  for (const entry of prepared) {
    if (analysis.negatedTerms.some((term) => entry.text.includes(term))) continue;

    let score = 0;
    let matchedTerms = 0;
    let matchedWeight = 0;
    for (const term of analysis.terms) {
      const df = documentFrequency.get(term.term) ?? 0;
      if (df === 0) continue;
      const weightedTf = fieldWeightedTf(entry, term.term, averages);
      if (weightedTf <= 0) continue;
      matchedTerms += 1;
      matchedWeight += term.weight;
      const idf = Math.log(1 + (prepared.length - df + 0.5) / (df + 0.5));
      const saturation = (weightedTf * (BM25_K1 + 1)) / (BM25_K1 + weightedTf);
      score += term.weight * idf * saturation;
    }

    const exactMatched = analysis.exactValues.some((value) => entry.text.includes(value));
    if (exactMatched) score += EXACT_MATCH_BOOST;
    const coverage = totalWeight > 0 ? matchedWeight / totalWeight : 0;
    if (!exactMatched && (matchedTerms < minMatches || coverage < minCoverage)) continue;

    hits.push({
      node: entry.node,
      score: Number(score.toFixed(6)),
      coverage: Number(coverage.toFixed(4)),
      matchedTerms,
      exactMatched,
      matchedBy: 'lexical',
    });
  }

  hits.sort((left, right) => (
    right.score - left.score
    || Number(right.exactMatched) - Number(left.exactMatched)
    || (right.node.updatedAt ?? 0) - (left.node.updatedAt ?? 0)
    || left.node.id.localeCompare(right.node.id)
  ));
  return finalizeLexicalHits(hits, limit, options.accept);
}

export function scoreLexicalCandidates(
  nodes: readonly Node[],
  rawQuery: string,
  options: LexicalScoreOptions = {},
): LexicalHit[] {
  return scoreLexicalCandidatesWithTotal(nodes, rawQuery, options).hits;
}
