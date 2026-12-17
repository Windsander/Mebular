// 记忆信封 metadata 保留标记（C2.2 legacy 自由文本 note 识别；跨 core/MCP 共享）。
//
// 规则：
// - 公共 `memory_write(type='fact')` 自由文本信封是唯一合法的 legacy note 来源；
// - 新结构化 fact/preference 写入带 structured 标记，永不落入历史形状 fallback；
// - 标记 key 是受保护 metadata 字段：capability /update、MemoryService.updateRecords 等拒绝
//   用户写入；MemoryService.writeRecords 会剥离调用方传入的标记，仅内部公开写入路径可生成；
// - marker 分支与历史 fallback 都必须满足完整 legacy envelope 不变量（type=fact/
//   predicate=note/非 preference 标签/无 provenance/internal/object 非空且 subject===userId）。

import type { Node } from '../types/index.js';

export const MEMORY_ENVELOPE_METADATA_KEY = 'mebularEnvelope';
export const LEGACY_FREEFORM_NOTE_ENVELOPE = 'legacy-freeform-note-v1';
export const STRUCTURED_RECORD_ENVELOPE = 'structured-record-v1';

export interface LegacyFreeformNoteCandidateInput {
  nodeType?: unknown;
  predicate?: unknown;
  subject?: unknown;
  object?: unknown;
  tags?: readonly unknown[] | null;
  metadata?: Record<string, unknown> | null;
}

/**
 * 判断节点形状是否可作为 legacy 自由文本 note 信封候选（不含 subject===userId 绑定）。
 * namespaces 不限制：历史公共 memory_write fact 可通过 metadata.namespace 指定任意 namespace；
 * 新结构化写入必须带 structured 标记或 provenance，不会进入该候选。
 */
export function isLegacyFreeformNoteEnvelopeCandidate(
  input: LegacyFreeformNoteCandidateInput,
): boolean {
  if (input.nodeType !== 'fact' || input.predicate !== 'note') return false;
  if (typeof input.subject !== 'string' || input.subject.length === 0) return false;
  if (typeof input.object !== 'string' || input.object.trim().length === 0) return false;
  if (Array.isArray(input.tags) && input.tags.includes('preference')) return false;
  const metadata = input.metadata ?? {};
  const envelope = metadata[MEMORY_ENVELOPE_METADATA_KEY];
  if (envelope !== undefined && envelope !== LEGACY_FREEFORM_NOTE_ENVELOPE) return false;
  if (metadata.provenance !== undefined || metadata.internal === true) return false;
  return true;
}

export interface LegacyFreeformNoteTriple {
  subject: string;
  predicate: string;
  object: string;
}

export function isLegacyFreeformNoteNode(
  node: Node | null | undefined,
  triple: LegacyFreeformNoteTriple | null | undefined,
  userId: string,
): boolean {
  if (!node || !triple) return false;
  if (triple.subject !== userId) return false;
  return isLegacyFreeformNoteEnvelopeCandidate({
    nodeType: node.type,
    predicate: triple.predicate,
    subject: triple.subject,
    object: triple.object,
    tags: node.tags,
    metadata: (node.metadata ?? null) as Record<string, unknown> | null,
  });
}
