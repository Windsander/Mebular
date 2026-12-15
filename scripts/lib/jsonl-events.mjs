// 读取 JSONL store（兼容 legacy 单 op 行与 v2 batch/compact-chunk）中的当前存活事件。
// 仅脚本验收工具使用；正式读路径走 JsonFileStorage/EventLog。
import { existsSync, readFileSync } from 'node:fs';

export function liveEventsFromJsonl(storePath) {
  const live = new Map();
  if (!existsSync(storePath)) return [];
  const applyOp = (op) => {
    if (!op || typeof op !== 'object') return;
    if (op.op === 'putEvent' && op.value && typeof op.value.id === 'string') {
      live.set(op.value.id, op.value);
    } else if (op.op === 'deleteEvent') {
      const id = typeof op.id === 'string' ? op.id : op.value?.id;
      if (typeof id === 'string') live.delete(id);
    }
  };
  for (const line of readFileSync(storePath, 'utf-8').split('\n')) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!record || typeof record !== 'object') continue;
    if (Array.isArray(record.ops)) {
      for (const op of record.ops) applyOp(op);
      continue;
    }
    if (record.op === 'putEvent' || record.op === 'deleteEvent') {
      applyOp(record);
      continue;
    }
    const event = record.value ?? record;
    if (event?.id && event?.author) applyOp({ op: 'putEvent', value: event });
  }
  return [...live.values()];
}

export function namespaceEventCountInJsonl(storePath, namespace) {
  return liveEventsFromJsonl(storePath).filter((event) => event.namespace === namespace).length;
}
