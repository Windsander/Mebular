// Memory Runtime sidecar 用户级配置：只读模型来源（轻量/未就绪时的展示回退）。
//
// 契约（0.3.0 immersive product contract §1.4 / §1.5 / §4.3）：
// - 用户在「高级」只选择 model.source（heuristic/local/host/api/auto）；
// - 配置真值在 sidecar；MCP 不再写 `<home>/memory-runtime/config.json`；
// - 浏览器不接触 sidecar host token / endpoint / API key / keyRef / 模型路径；
// - 读取不创建目录。
//
// 本模块不 import sidecar 业务实现，也不读写图/事件日志。

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveMemoryRuntimePaths } from './memory-runtime-supervisor.mjs';

export const MEMORY_RUNTIME_MODEL_SOURCES = Object.freeze([
  'heuristic',
  'local',
  'host',
  'api',
  'auto',
]);

export const DEFAULT_MEMORY_RUNTIME_MODEL_SOURCE = 'heuristic';
export const RECONCILE_PLANNER_DEFAULT_TIMEOUT_MS = 750;
export const RECONCILE_PLANNER_MIN_TIMEOUT_MS = 50;
export const RECONCILE_PLANNER_MAX_TIMEOUT_MS = 2000;
export const RECONCILE_PLANNER_TICK_CAP_MS = 750;
export const RECONCILE_PLANNER_DEFAULT_MAX_INPUT_SIDES = 16;
export const RECONCILE_PLANNER_MIN_INPUT_SIDES = 2;
export const RECONCILE_PLANNER_MAX_INPUT_SIDES = 16;

/**
 * Read/validate memoryRuntime.reconcilePlanner internal config (no independent gate).
 * Unknown/legacy enabled/mode are ignored with stable warning; disk values are normalized
 * only for runtime safety, never silently clamped on write (write path validates strictly).
 */
export function readReconcilePlannerConfig(config, { warnings = [] } = {}) {
  const rp = isObject(config?.memoryRuntime?.reconcilePlanner) ? config.memoryRuntime.reconcilePlanner : {};
  if (rp.enabled !== undefined || rp.mode !== undefined) warnings.push('reconcile_planner_gate_ignored');
  const timeoutRaw = rp.timeoutMs;
  const timeoutMs = Number.isInteger(timeoutRaw)
    && timeoutRaw >= RECONCILE_PLANNER_MIN_TIMEOUT_MS
    && timeoutRaw <= RECONCILE_PLANNER_MAX_TIMEOUT_MS
    ? timeoutRaw : RECONCILE_PLANNER_DEFAULT_TIMEOUT_MS;
  if (timeoutMs > RECONCILE_PLANNER_TICK_CAP_MS) {
    warnings.push('reconcile_planner_timeout_above_tick_cap');
  }
  const maxRaw = rp.maxInputSides;
  const maxInputSides = Number.isInteger(maxRaw)
    && maxRaw >= RECONCILE_PLANNER_MIN_INPUT_SIDES
    && maxRaw <= RECONCILE_PLANNER_MAX_INPUT_SIDES
    ? maxRaw : RECONCILE_PLANNER_DEFAULT_MAX_INPUT_SIDES;
  return { timeoutMs, maxInputSides, warnings: [...new Set(warnings)] };
}

export class MemoryRuntimeConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MemoryRuntimeConfigError';
    this.code = code;
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 归一化模型来源；未知值返回 null（调用方决定回退或报错）。 */
export function normalizeMemoryRuntimeModelSource(value) {
  if (typeof value !== 'string') return null;
  const source = value.trim().toLowerCase();
  return MEMORY_RUNTIME_MODEL_SOURCES.includes(source) ? source : null;
}

/** sidecar 配置路径（与 supervisor 使用同一 home/data-dir 解析规则）。 */
export function memoryRuntimeConfigPath({ home, env = process.env } = {}) {
  const paths = resolveMemoryRuntimePaths({ home, env });
  return join(paths.dataDir, 'config.json');
}

async function readRawConfig(path) {
  let text;
  try {
    text = await readFile(path, 'utf-8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, raw: {} };
    throw new MemoryRuntimeConfigError('config_unreadable', '无法读取记忆运行时配置');
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new MemoryRuntimeConfigError('config_invalid', '记忆运行时配置不是合法 JSON');
  }
  if (!isObject(parsed)) {
    throw new MemoryRuntimeConfigError('config_invalid', '记忆运行时配置必须是 JSON 对象');
  }
  return { exists: true, raw: parsed };
}

/**
 * 读取当前模型来源。返回给浏览器的最小视图：
 * 只有 source / 默认值 / 合法选项 / 是否存在，不返回配置正文或路径。
 */
export async function readMemoryRuntimeModelSource({ home, env = process.env } = {}) {
  const path = memoryRuntimeConfigPath({ home, env });
  const { exists, raw } = await readRawConfig(path);
  const model = isObject(raw.model) ? raw.model : {};
  const normalized = normalizeMemoryRuntimeModelSource(model.source);
  return {
    source: normalized ?? DEFAULT_MEMORY_RUNTIME_MODEL_SOURCE,
    /** 缺失 ≠ 显式 heuristic；effective mode 依赖这个标志。 */
    sourcePresent: model.source !== undefined && model.source !== null,
    defaultSource: DEFAULT_MEMORY_RUNTIME_MODEL_SOURCE,
    values: [...MEMORY_RUNTIME_MODEL_SOURCES],
    exists,
    ...(model.source !== undefined && normalized === null ? { warnings: ['invalid_model_source'] } : {}),
  };
}
