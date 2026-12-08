// 实体键归一化的唯一实现。
//
// 只用于查询期/写入期比较，不得用归一化结果改写权威 content.properties，
// 以免改变 contentHash。可写 alias/entityKey 统一保存在 properties 中。

/** 实体键归一化：NFKC、小写、压缩空白、去掉首尾引号/括号/标点。 */
export function normalizeEntityKey(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^[\s"'`「」『』()（）[\]{}<>《》]+|[\s"'`「」『』()（）[\]{}<>《》]+$/g, '')
    .trim();
}
