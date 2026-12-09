// 向量检索接口（phase-4-plan 4.3：接口先行、缺省关闭）
//
// 可插拔设计：实现方（如本地 embedding 适配器）在 MemoryStore 构造时注入；
// 未配置时检索走关键词基线，并由 MemoryService 携带归一化 lexical relevance
// （不是向量相似度；图扩展/纯图命中仍诚实缺失，不伪造分数）。

import type { Node } from '../types/index.js';

export interface VectorIndexHit {
  nodeId: string;
  score: number;
}

export interface VectorIndex {
  /** 写入/更新节点的向量索引 */
  index(node: Node): Promise<void>;
  /** 移除节点的向量索引 */
  remove(nodeId: string): Promise<void>;
  /** 语义检索：返回按相关度降序的命中（低于实现阈值的不返回） */
  query(text: string, k: number): Promise<VectorIndexHit[]>;
  /**
   * 返回所有高于阈值的命中（不截断），**必须按相关度降序**。
   * 用于完整总数与 ACL/type 过滤；未实现时 MemoryStore 会对未知 size 的
   * 旧索引做指数 probe 兼容扫描。
   */
  queryAll?(text: string): Promise<VectorIndexHit[]>;
  /** 是否已索引指定节点（可选；用于惰性增量回填） */
  has?(nodeId: string): boolean;
  /** 已索引节点 ID（可选；用于删除/墓碑剪枝） */
  ids?(): string[];
  /** 已索引节点数（可选；诊断/惰性重建判定） */
  readonly size?: number;
}
