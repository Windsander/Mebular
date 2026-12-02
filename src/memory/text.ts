// 记忆节点的可读文本抽取（关键词基线与 embedding 共用）
//
// 关键词检索与向量索引都建立在「节点的可读文本」上；集中在此避免两处
// 抽取规则漂移。

import type { Node } from '../types/index.js';

const TEXT_FIELDS = [
  'name',
  'description',
  'subject',
  'predicate',
  'object',
  'content',
  'title',
  'category',
] as const;

/** 结构化列表字段（技能步骤/命令等）同样参与词法与 embedding 文本。 */
const LIST_FIELDS = [
  'steps',
  'commands',
  'toolReferences',
  'prerequisites',
  'relatedEntities',
] as const;

export type NodeSearchField = (typeof TEXT_FIELDS)[number] | (typeof LIST_FIELDS)[number] | 'tags';

/**
 * 按字段抽取节点可读文本。
 * 返回的字段名稳定，供 BM25F 一类的字段加权打分使用；缺失字段为空串。
 */
export function nodeSearchFields(node: Node): Partial<Record<NodeSearchField, string>> {
  const fields: Partial<Record<NodeSearchField, string>> = {};
  const content = node.content;
  if (typeof content === 'string') {
    fields.content = content;
  } else if (content && typeof content === 'object') {
    const record = content as Record<string, unknown>;
    for (const key of TEXT_FIELDS) {
      const value = record[key];
      if (typeof value === 'string') fields[key] = value;
    }
    for (const key of LIST_FIELDS) {
      const value = record[key];
      if (Array.isArray(value)) {
        const text = value.filter((entry): entry is string => typeof entry === 'string').join(' ');
        if (text.length > 0) fields[key] = text;
      }
    }
  }
  const tags = (node.tags ?? []).filter((tag): tag is string => typeof tag === 'string');
  if (tags.length > 0) fields.tags = tags.join(' ');
  return fields;
}

/** 抽取节点的可读文本字段（含标签）；无内容时返回空串 */
export function nodeSearchText(node: Node): string {
  const fields = nodeSearchFields(node);
  return Object.values(fields).filter((value): value is string => typeof value === 'string' && value.length > 0).join(' ');
}

/** 关键词匹配：大小写不敏感子串（兼容精确/短词路径） */
export function nodeMatchesKeyword(node: Node, needle: string): boolean {
  return nodeSearchText(node).toLowerCase().includes(needle);
}
