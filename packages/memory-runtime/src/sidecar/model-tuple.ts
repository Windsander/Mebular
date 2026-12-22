// B1 model-candidate tuple allowlist `B1_MODEL_TUPLE_ALLOWLIST_V1`.
//
// Applies ONLY to model candidates from extractor in {host, local, api}.
// Default heuristic/legacy extraction never goes through these rules. Frozen
// against tests/fixtures/memory-extraction-b1/b1-r10-tuple-allowlist-v1.json.

import { normalizeB1 } from './normalization.js';

export const B1_MODEL_TUPLE_ALLOWLIST_VERSION = 'B1_MODEL_TUPLE_ALLOWLIST_V1' as const;

export const B1_MODEL_TUPLE_SLOTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  deploy_region: Object.freeze(['部署区域', '部署地区', '部署到', 'deploy region', 'deployment region', 'deploy to', '部署在']),
  editor: Object.freeze(['编辑器', 'editor', 'IDE', 'Vim', 'Neovim', 'Emacs', 'VS Code', 'VSCode', 'Cursor', 'Zed', 'JetBrains', 'IntelliJ', 'PyCharm', 'WebStorm']),
  language: Object.freeze(['语言', 'language', '讲', 'speak', '说中文', '说英文', '中文', '英文', '英语', '日语', '日文', '韩语', '粤语', '普通话']),
  monthly_budget: Object.freeze(['月预算', '月度预算', '每月预算', 'monthly budget', '预算', 'budget', '每月花', '月度开销']),
  package_manager: Object.freeze(['包管理器', 'package manager', 'npm', 'pnpm', 'yarn', 'bun', 'pip', 'uv', 'poetry', 'cargo', 'go modules', 'brew', 'Homebrew', 'apt', 'dnf', 'pacman']),
  region: Object.freeze(['区域', '地区', 'region', '地域', '所在地区', '居住地']),
  theme: Object.freeze(['主题', 'theme', '配色', '深色', '浅色', '暗色', '暗黑', '亮色', 'dark', 'light']),
  timezone: Object.freeze(['时区', 'timezone', 'time zone', 'UTC', 'GMT', '北京时间', '东八区', '西五区', '太平洋时间', 'PST', 'PDT', 'EST', 'EDT', 'CST']),
});

export const B1_MODEL_TUPLE_SLOT_NAMES: readonly string[] = Object.freeze(Object.keys(B1_MODEL_TUPLE_SLOTS).sort());

export const B1_MODEL_EXTRACTORS: readonly string[] = Object.freeze(['host', 'local', 'api']);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function isAsciiKeyword(keyword: string): boolean {
  return /^[\x00-\x7F]+$/u.test(keyword);
}

export function keywordMatchesQuote(quoteNormalized: string, keyword: string): boolean {
  if (!keyword) return false;
  const normalizedKeyword = normalizeB1(keyword);
  if (!isAsciiKeyword(normalizedKeyword)) {
    return quoteNormalized.includes(normalizedKeyword);
  }
  if (normalizedKeyword.length < 2) return false;
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_])${escapeRegExp(normalizedKeyword)}(?![A-Za-z0-9_])`,
    'iu',
  );
  return pattern.test(quoteNormalized);
}

export function matchingSlotsForQuote(quote: string): string[] {
  const normalized = normalizeB1(String(quote ?? ''));
  const matched: string[] = [];
  for (const slot of B1_MODEL_TUPLE_SLOT_NAMES) {
    const keywords = B1_MODEL_TUPLE_SLOTS[slot] ?? [];
    if (keywords.some((keyword) => keywordMatchesQuote(normalized, keyword))) matched.push(slot);
  }
  return matched;
}

export type B1ModelTupleRejectReason =
  | 'wrong_subject'
  | 'predicate_not_allowed'
  | 'predicate_quote_mismatch'
  | 'predicate_ambiguous_multiple_slots';

export type B1ModelTupleResult =
  | { ok: true; applicable: false; reason: 'not_model_candidate' }
  | { ok: true; applicable: true; slot: string }
  | { ok: false; applicable: true; reason: B1ModelTupleRejectReason };

function canonicalUser(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return normalizeB1(value).trim().toLowerCase() === 'user';
}

export function validateModelTupleCandidate(input: {
  extractor: string;
  kind: string;
  content: Record<string, unknown>;
  quote: string;
}): B1ModelTupleResult {
  const extractor = String(input.extractor ?? '').toLowerCase();
  if (!B1_MODEL_EXTRACTORS.includes(extractor)) {
    return { ok: true, applicable: false, reason: 'not_model_candidate' };
  }
  if (input.kind !== 'fact' && input.kind !== 'preference') {
    return { ok: true, applicable: false, reason: 'not_model_candidate' };
  }
  const content = input.content ?? {};
  const subjectValue = input.kind === 'fact' ? content.subject : content.entity;
  if (!canonicalUser(subjectValue)) {
    return { ok: false, applicable: true, reason: 'wrong_subject' };
  }
  const slotValue = input.kind === 'fact' ? content.predicate : content.preferenceType;
  if (typeof slotValue !== 'string' || !Object.prototype.hasOwnProperty.call(B1_MODEL_TUPLE_SLOTS, slotValue)) {
    return { ok: false, applicable: true, reason: 'predicate_not_allowed' };
  }
  const quoteNormalized = normalizeB1(String(input.quote ?? ''));
  if (quoteNormalized.length === 0) {
    return { ok: false, applicable: true, reason: 'predicate_quote_mismatch' };
  }
  const objectValue = input.kind === 'fact' ? content.object : content.value;
  if (typeof objectValue !== 'string' || objectValue.length === 0) {
    return { ok: false, applicable: true, reason: 'predicate_quote_mismatch' };
  }
  const normalizedObject = normalizeB1(objectValue);
  if (!quoteNormalized.includes(normalizedObject)) {
    return { ok: false, applicable: true, reason: 'predicate_quote_mismatch' };
  }
  const slotKeywords = B1_MODEL_TUPLE_SLOTS[slotValue] ?? [];
  if (!slotKeywords.some((keyword) => keywordMatchesQuote(quoteNormalized, keyword))) {
    return { ok: false, applicable: true, reason: 'predicate_quote_mismatch' };
  }
  const matchedSlots = matchingSlotsForQuote(input.quote);
  if (matchedSlots.length > 1) {
    return { ok: false, applicable: true, reason: 'predicate_ambiguous_multiple_slots' };
  }
  if (matchedSlots.length === 0 || matchedSlots[0] !== slotValue) {
    return { ok: false, applicable: true, reason: 'predicate_quote_mismatch' };
  }
  return { ok: true, applicable: true, slot: slotValue };
}
