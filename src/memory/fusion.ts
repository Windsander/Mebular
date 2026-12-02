// Reciprocal Rank Fusion（RRF）与确定性 tie-break。
//
// RRF 只使用各通道的排名，不要求 BM25 与余弦分数同量纲：
//   score(d) = Σ_channel 1 / (k + rank_channel(d))
//
// 约束：
// - 同一通道内重复 id 只计最早排名，避免重复候选放大分数；
// - 分数相同时按 bestRank、稳定 key 排序，保证跨进程/重复查询结果确定；
// - 融合结果有硬上限，候选扩展不能无限增长。

export const DEFAULT_RRF_K = 60;
export const DEFAULT_FUSION_LIMIT = 200;

export interface RankedList<T> {
  /** 通道名（lexical / vector / …），用于解释与去重。 */
  name: string;
  /** 已按相关性降序排好的候选。 */
  items: readonly T[];
}

export interface FusedItem<T> {
  item: T;
  score: number;
  /** 融合后的名次（0-based）。 */
  rank: number;
  /** 命中该候选的通道名（保持输入顺序）。 */
  sources: string[];
}

export interface RrfOptions {
  /** RRF 平滑常数，缺省 60。 */
  k?: number;
  /** 融合结果上限，缺省 {@link DEFAULT_FUSION_LIMIT}。 */
  limit?: number;
}

/**
 * 融合多个已排序通道。
 * `key` 必须返回稳定、可比较的候选 id。
 */
export function rrfFuse<T>(
  lists: ReadonlyArray<RankedList<T>>,
  key: (item: T) => string,
  options: RrfOptions = {},
): FusedItem<T>[] {
  const k = Math.max(1, Math.floor(options.k ?? DEFAULT_RRF_K));
  const limit = Math.max(1, Math.floor(options.limit ?? DEFAULT_FUSION_LIMIT));
  const fused = new Map<string, { item: T; score: number; bestRank: number; sources: string[] }>();

  for (const list of lists) {
    const seen = new Set<string>();
    let rank = 0;
    for (const item of list.items) {
      const id = key(item);
      if (seen.has(id)) continue;
      seen.add(id);
      const previous = fused.get(id);
      const contribution = 1 / (k + rank + 1);
      if (previous) {
        previous.score += contribution;
        previous.bestRank = Math.min(previous.bestRank, rank);
        if (!previous.sources.includes(list.name)) previous.sources.push(list.name);
      } else {
        fused.set(id, {
          item,
          score: contribution,
          bestRank: rank,
          sources: [list.name],
        });
      }
      rank += 1;
    }
  }

  return [...fused.entries()]
    .sort(([leftKey, left], [rightKey, right]) => (
      right.score - left.score
      || left.bestRank - right.bestRank
      || leftKey.localeCompare(rightKey)
    ))
    .slice(0, limit)
    .map(([, entry], rank) => ({
      item: entry.item,
      score: entry.score,
      rank,
      sources: [...entry.sources],
    }));
}
