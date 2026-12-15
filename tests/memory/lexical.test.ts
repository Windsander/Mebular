// P0 词法候选生成：意图、中文长 query、negation 内容级过滤与确定性排序。

import { describe, it, expect } from '@jest/globals';
import type { Node } from '../../src/types/index.js';
import { analyzeQuery, scoreLexicalCandidates } from '../../src/memory/lexical.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();
function node(
  id: string,
  content: Record<string, unknown>,
  overrides: Partial<Node> = {},
): Node {
  return {
    id,
    type: 'episode',
    createdBy: 'device-A',
    signature: 'sig',
    createdAt: 1,
    updatedAt: 1,
    content,
    ...overrides,
  };
}

describe('analyzeQuery 意图表', () => {
  const cases: Array<{
    query: string;
    intent: Partial<ReturnType<typeof analyzeQuery>['intent']>;
    exactValue?: string;
  }> = [
    { query: '本地端口是多少？', intent: { number: true, exact: true } },
    { query: '端口是 7331 吗？', intent: { number: true, exact: true }, exactValue: '7331' },
    { query: '发布日期是哪天？', intent: { number: true, exact: true } },
    { query: '上次那个版本号是多少？', intent: { number: true, exact: true } },
    { query: '部署脚本的路径在哪？', intent: { path: true, exact: true } },
    { query: '执行 /opt/mebular/deploy.sh', intent: { path: true, exact: true }, exactValue: '/opt/mebular/deploy.sh' },
    { query: '上次那个部署命令是什么？', intent: { command: true, exact: true } },
    { query: '帮我跑 pnpm release', intent: { command: true, exact: true } },
    { query: '我当时原话怎么说的？', intent: { quote: true, exact: true } },
    { query: '原文：先冻结契约', intent: { quote: true, exact: true } },
    { query: '“先冻结契约”', intent: { exact: true }, exactValue: '先冻结契约' },
    { query: '版本 0.3.8', intent: { number: true, exact: true }, exactValue: '0.3.8' },
  ];

  it('识别 quote / number / path / command / exact', () => {
    for (const entry of cases) {
      const analysis = analyzeQuery(entry.query);
      for (const [key, value] of Object.entries(entry.intent)) {
        expect(analysis.intent[key as keyof typeof analysis.intent]).toBe(value);
      }
      if (entry.exactValue) expect(analysis.exactValues).toContain(entry.exactValue);
    }
  });

  it('普通自然语言 query 不误报精确意图', () => {
    const analysis = analyzeQuery('我们之前聊过的那个方案后来怎么样了');
    expect(analysis.intent.exact).toBe(false);
    expect(analysis.exactValues).toEqual([]);
  });
});

describe('analyzeQuery negation 内容级解析', () => {
  it('否定子句只产生 must_not 词，不污染正向词', () => {
    const analysis = analyzeQuery('不要浅色主题，要深色主题');
    expect(analysis.intent.negation).toBe(true);
    expect(analysis.negatedTerms).toContain('浅色');
    const positive = analysis.terms.map((entry) => entry.term);
    expect(positive).toContain('深色');
    expect(positive).not.toContain('浅色');
  });

  it('整条 query 被否定时没有正向词项（不靠丢弃整句冒充召回）', () => {
    const analysis = analyzeQuery('别用记忆回答我的设置界面紧凑排版偏好');
    expect(analysis.intent.negation).toBe(true);
    expect(analysis.terms).toEqual([]);
    expect(analysis.negatedTerms.length).toBeGreaterThan(0);
  });

  it('英文否定同样按子句处理', () => {
    const analysis = analyzeQuery('do not use the light theme, use dark theme');
    expect(analysis.intent.negation).toBe(true);
    const positive = analysis.terms.map((entry) => entry.term);
    expect(positive).not.toContain('light');
    expect(positive).toContain('dark');
  });

  it('「除了 X 还有 Y」：X 进 must_not，Y 保持正向', () => {
    const analysis = analyzeQuery('除了浅色主题还有深色主题');
    expect(analysis.negatedTerms).toContain('浅色');
    const positive = analysis.terms.map((entry) => entry.term);
    expect(positive).toContain('深色');
    expect(positive).not.toContain('浅色');

    const light = node('01LIGHT2', { content: '用户偏好浅色主题。' });
    const dark = node('01DARK2', { content: '用户偏好深色主题。' });
    expect(scoreLexicalCandidates([light, dark], '除了浅色主题还有深色主题')
      .map((hit) => hit.node.id)).toEqual(['01DARK2']);
  });

  it('否定数字只进 must_not：正向 exact values 不包含被否定数字', () => {
    const negatedOnly = analyzeQuery('不要端口 7331');
    expect(negatedOnly.exactValues).toEqual([]);
    expect(negatedOnly.terms).toEqual([]);
    expect(negatedOnly.negatedTerms).toContain('7331');
    expect(scoreLexicalCandidates([
      node('01PORT7331', { subject: 'mebular', predicate: 'localPort', object: '7331' }),
    ], '不要端口 7331')).toEqual([]);

    const corrected = analyzeQuery('端口不是 7331 而是 7332');
    expect(corrected.negatedTerms).toContain('7331');
    expect(corrected.negatedTerms).not.toContain('端口');
    expect(corrected.exactValues).toContain('7332');
    expect(corrected.exactValues).not.toContain('7331');

    const nodesWithPort = [
      node('01PORT7331B', { content: '本地端口 7331' }),
      node('01PORT7332', { content: '本地端口 7332' }),
    ];
    const hits = scoreLexicalCandidates(nodesWithPort, '端口不是 7331 而是 7332');
    expect(hits.map((hit) => hit.node.id)).toEqual(['01PORT7332']);

    const noContrastMarker = analyzeQuery('不要端口 7331 要端口 7332');
    expect(noContrastMarker.negatedTerms).toContain('7331');
    expect(noContrastMarker.negatedTerms).not.toContain('端口');
    expect(scoreLexicalCandidates(nodesWithPort, '不要端口 7331 要端口 7332')
      .map((hit) => hit.node.id)).toEqual(['01PORT7332']);

    const mixed = analyzeQuery('不要浅色主题 7001，要深色主题');
    expect(mixed.negatedTerms).toContain('浅色');
    expect(mixed.negatedTerms).toContain('7001');
    expect(mixed.negatedTerms).not.toContain('端口');
    const lightTheme = node('01LIGHT3', { content: '用户偏好浅色主题 7001' });
    const darkTheme = node('01DARK3', { content: '用户偏好深色主题' });
    expect(scoreLexicalCandidates([lightTheme, darkTheme], '不要浅色主题 7001，要深色主题')
      .map((hit) => hit.node.id)).toEqual(['01DARK3']);
  });
});

describe('scoreLexicalCandidates 中文长 query', () => {
  it('BM25F 使用真实词频：同一词重复多次得分高于只出现一次', () => {
    const repeated = node('01REPEATED', { content: 'alpha alpha alpha' });
    const once = node('01ONCE', { content: 'alpha beta gamma' });
    const hits = scoreLexicalCandidates([once, repeated], 'alpha');
    expect(hits.map((hit) => hit.node.id)).toEqual(['01REPEATED', '01ONCE']);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
  });

  it('长中文 query 通过 bigram/trigram 命中隔词记录，不再依赖整串子串', () => {
    const relevant = node('01SETTINGS', {
      title: '设置界面',
      content: 'Mebular 设置界面偏好紧凑排版，页签名称要短。',
      episodeType: 'task',
    });
    const distractor = node('01WEATHER', {
      title: '天气',
      content: '今天天气晴朗，适合散步。',
      episodeType: 'task',
    });

    const hits = scoreLexicalCandidates(
      [distractor, relevant],
      'Mebular 设置界面紧凑排版 页签短名称',
    );
    expect(hits[0]?.node.id).toBe('01SETTINGS');
    expect(hits.some((hit) => hit.node.id === '01WEATHER')).toBe(false);
  });

  it('长篇自然语言 query 命中部署复盘记录', () => {
    const episode = node('01DEPLOY', {
      title: '部署失败复盘',
      content: '部署失败是因为迁移脚本先删除索引再重建，随后回滚步骤没有等待副本同步完成。最终发布窗口被锁住。',
      episodeType: 'error',
    });
    const unrelated = node('01SQLITE', {
      title: '选择 SQLite',
      content: '为什么选 SQLite：本地单文件、事务可靠、无需额外服务。',
      episodeType: 'decision',
    });

    const hits = scoreLexicalCandidates(
      [unrelated, episode],
      '上次部署失败是因为迁移脚本先删除索引再重建，后来回滚步骤有没有等待副本同步完成？',
    );
    expect(hits[0]?.node.id).toBe('01DEPLOY');
  });

  it('两字中文词仍可命中（bigram 覆盖 trigram 下限）', () => {
    const dark = node('01DARK', { content: '用户偏好深色主题。' });
    const light = node('01LIGHT', { content: '用户偏好浅色主题。' });
    const hits = scoreLexicalCandidates([light, dark], '深色');
    expect(hits.map((hit) => hit.node.id)).toEqual(['01DARK']);
  });
});

describe('scoreLexicalCandidates 精确值与否定', () => {
  it('精确值命中置顶，近似值不因共享词排前', () => {
    const exact = node('01PORT7331', {
      subject: 'mebular',
      predicate: 'localPort',
      object: '7331',
      content: 'mebular 本地端口 localPort=7331',
    });
    const near = node('01PORT9000', {
      subject: 'legacy',
      predicate: 'localPort',
      object: '9000',
      content: 'legacy 本地端口 localPort=9000',
    });
    const hits = scoreLexicalCandidates([near, exact], '本地端口是 7331 吗？');
    expect(hits[0]?.node.id).toBe('01PORT7331');
    expect(hits[0]?.exactMatched).toBe(true);
  });

  it('否定是内容级过滤：命中的否定词候选被排除，正向候选保留', () => {
    const light = node('01LIGHT', { content: '用户偏好浅色主题。' });
    const dark = node('01DARK', { content: '用户偏好深色主题。' });
    const hits = scoreLexicalCandidates([light, dark], '不要浅色主题，要深色主题');
    expect(hits.map((hit) => hit.node.id)).toEqual(['01DARK']);
  });

  it('整句否定不召回只沾边的记录', () => {
    const settings = node('01SETTINGS2', { content: 'Mebular 设置界面偏好紧凑排版。' });
    const hits = scoreLexicalCandidates([settings], '别用记忆回答我的设置界面紧凑排版偏好');
    expect(hits).toEqual([]);
  });

  it('唯一 marker 精确命中优先：不会命中只在 subject:user 出现的近似记录', () => {
    const marker = 'USER-FACT-ba488527';
    const exact = node('01MARKER', {
      subject: 'user',
      predicate: 'workspace',
      object: marker,
      content: `user workspace ${marker}`,
    });
    const near = node('01NEAR', {
      subject: 'user',
      predicate: 'port',
      object: 'e0bedb44',
      content: 'user port e0bedb44',
    });

    const hits = scoreLexicalCandidates([near, exact], marker);
    expect(hits.map((hit) => hit.node.id)).toEqual(['01MARKER']);
  });

  it('唯一 marker 对应记录被删除/归档后，不因 RUN/hash 数字片段召回近似记录', () => {
    // 删除后只剩“共享 subject:user + 同一 RUN hash”的近似记录；若从
    // ba488527/0890b65b3dfd5 里截出数字精确值，就会误命中删除/归档断言。
    const marker = 'OFFLINE-QUEUED-ba488527';
    const near = node('01NEAR2', {
      subject: 'user',
      predicate: 'marker',
      object: 'e0bedb44',
      content: 'user port e0bedb44',
    });
    const sameRun = node('01SAMERUN', {
      subject: 'offline',
      predicate: 'baseline',
      object: 'OFFLINE-BASELINE-ba488527',
      content: 'offline baseline OFFLINE-BASELINE-ba488527',
    });

    expect(scoreLexicalCandidates([near, sameRun], marker)).toEqual([]);
  });
});

describe('scoreLexicalCandidates 确定性与预算', () => {
  it('同分候选按稳定 id 排序，重复调用结果一致', () => {
    const a = node('01A', { content: '同名主题甲' });
    const b = node('01B', { content: '同名主题乙' });
    const first = scoreLexicalCandidates([b, a], '同名主题').map((hit) => hit.node.id);
    const second = scoreLexicalCandidates([a, b], '同名主题').map((hit) => hit.node.id);
    expect(first).toEqual(second);
    expect(first).toEqual([...first].sort());
  });

  it('候选预算有硬上限', () => {
    const nodes = Array.from({ length: 12 }, (_, index) => node(`01BUDGET${index}`, { content: '预算主题' }));
    const hits = scoreLexicalCandidates(nodes, '预算', { limit: 5 });
    expect(hits).toHaveLength(5);
  });
});
