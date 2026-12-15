// RRF 融合：排名语义、重复项、确定性 tie-break 与候选上限。

import { describe, it, expect } from '@jest/globals';
import { rrfFuse } from '../../src/memory/fusion.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();
interface Item {
  id: string;
}

function fit(...ids: string[]): Item[] {
  return ids.map((id) => ({ id }));
}

function ids(items: Item[]): string[] {
  return items.map((item) => item.id);
}

describe('rrfFuse', () => {
  it('两路共同命中的候选排在单路命中之前', () => {
    const fused = rrfFuse(
      [
        { name: 'lexical', items: fit('a', 'b', 'c') },
        { name: 'vector', items: fit('c', 'b') },
      ],
      (item) => item.id,
    );
    // c: 1/63 + 1/61；b: 1/62 + 1/62；c 略高于 b，a 只有单路。
    expect(ids(fused.map((entry) => entry.item))).toEqual(['c', 'b', 'a']);
    expect(fused[0]?.sources).toEqual(['lexical', 'vector']);
  });

  it('同一通道内重复 id 只计最早排名，不放大分数', () => {
    const withDuplicate = rrfFuse(
      [{ name: 'lexical', items: fit('a', 'a', 'b') }],
      (item) => item.id,
    );
    const withoutDuplicate = rrfFuse(
      [{ name: 'lexical', items: fit('a', 'b') }],
      (item) => item.id,
    );
    expect(withDuplicate.map((entry) => [entry.item.id, entry.score]))
      .toEqual(withoutDuplicate.map((entry) => [entry.item.id, entry.score]));
  });

  it('完全同分时按稳定 key 排序，重复调用结果一致', () => {
    const run = (): string[] => ids(rrfFuse(
      [
        { name: 'left', items: fit('charlie', 'alpha') },
        { name: 'right', items: fit('bravo', 'delta') },
      ],
      (item) => item.id,
    ).map((entry) => entry.item));
    const first = run();
    const second = run();
    expect(first).toEqual(second);
    expect([...first].sort()).toEqual(['alpha', 'bravo', 'charlie', 'delta']);
  });

  it('融合结果受候选上限约束', () => {
    const fused = rrfFuse(
      [{ name: 'lexical', items: fit('a', 'b', 'c', 'd') }],
      (item) => item.id,
      { limit: 2 },
    );
    expect(fused).toHaveLength(2);
    expect(fused.map((entry) => entry.rank)).toEqual([0, 1]);
  });

  it('空通道不改变其它通道的排名', () => {
    const fused = rrfFuse(
      [
        { name: 'lexical', items: [] },
        { name: 'vector', items: fit('a', 'b') },
      ],
      (item) => item.id,
    );
    expect(ids(fused.map((entry) => entry.item))).toEqual(['a', 'b']);
  });
});
