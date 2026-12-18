// Cleanup MR 表面/架构审计：
// - 公开 `memory-runtime outbox` action/子命令/usage/helper 全部移除；
// - bin 仅通过只读 summary wrapper 获取 status/doctor/logs 数据；
// - 无 outbox/reconcile/reintent/facts mutation HTTP 路由；MCP tools 保持 29。

import { describe, it, expect } from '@jest/globals';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { TOOL_NAMES, TOOL_SPECS, ALL_TOOL_SPECS } from '../../packages/mcp/src/tools.mjs';
import { TASK_TOOL_SPECS } from '../../packages/mcp/src/task-tools.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const BIN = join(ROOT, 'packages', 'mcp', 'bin', 'mebular.mjs');
const DIAGNOSTICS = join(ROOT, 'packages', 'mcp', 'src', 'memory-runtime-diagnostics.mjs');
const SUMMARY = join(ROOT, 'packages', 'mcp', 'src', 'memory-runtime-summary.mjs');
const LOCAL_LAYER = join(ROOT, 'packages', 'memory-runtime', 'src', 'sidecar', 'local-layer.ts');
const SIDECAR_SERVER = join(ROOT, 'packages', 'memory-runtime', 'src', 'sidecar', 'server.ts');
const CAPABILITY = join(ROOT, 'packages', 'mcp', 'src', 'memory-capability.mjs');

const MUTATION_HELPERS = [
  'armMemoryRuntimeOutboxRotation',
  'rotateMemoryRuntimeOutboxItem',
  'rebuildMemoryRuntimeOutboxItem',
  'purgeMemoryRuntimeOutboxItem',
  'requeueMemoryRuntimeOutboxItem',
  'resetLineageMemoryRuntimeOutboxItem',
  'resolveAmbiguousMemoryRuntimeOutboxItem',
];
const CLI_LOCAL_HELPERS = [
  'rebuildForCli',
  'rotateBodyChangeForCli',
  'rotateBodyChangeForCliLocked',
  'purgeForCli',
  'requeueForCli',
  'resetLineageForCli',
  'resolveAmbiguousForCli',
  'withCliMutation',
];
const FORBIDDEN_USAGE_PATTERNS = [
  /memory-runtime\s+outbox/i,
  /outbox\s+(?:list|show|rebuild|rotate|purge|requeue|reset-lineage|resolve|rotation)/i,
  /--readers-stopped/i,
  /--expected-revision/i,
];
const FORBIDDEN_DIAGNOSTIC_EXPORTS = [
  ...MUTATION_HELPERS,
  'loadCliOutbox',
  'loadBoundedOutboxForCli',
  'assertOutboxMutable',
];
// C2.2 唯一允许的 read-only facts 内部路由；不得扩展为 mutation 路由。
const READ_ONLY_FACTS_ROUTES = new Set(['facts/resolve']);
// C2.3 仅允许这两个内部 host-token 路由（GET meta 只读 / POST plan 仅 advisory），不得扩展其它 reconcile 路由。
const INTERNAL_PLANNER_ROUTES = new Map([
  ['planner/reconcile/meta', { method: 'GET', maxResponseBytes: 1024 }],
  ['planner/reconcile', { method: 'POST', maxRequestBytes: 12288, maxResponseBytes: 4096 }],
]);

describe('Cleanup MR outbox 公开表面审计', () => {
  it('mebular.mjs memory-runtime actions/usage/doctor 仅保留只读/进程控制命令，无 outbox 入口或操作提示', async () => {
    const source = await readFile(BIN, 'utf-8');
    const actionMatch = /const actions = \[([^\]]+)\];/.exec(source);
    expect(actionMatch).not.toBeNull();
    const actions = [...actionMatch[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
    expect(actions).toEqual(['status', 'start', 'stop', 'restart', 'logs', 'doctor']);
    expect(source).toContain('mebular memory-runtime <status|start|stop|restart|logs|doctor>');
    expect(source).not.toContain('<status|start|stop|restart|logs|doctor|outbox>');
    expect(source).not.toContain("action === 'outbox'");
    for (const helper of [...MUTATION_HELPERS, ...CLI_LOCAL_HELPERS]) {
      expect(source).not.toContain(helper);
    }
    for (const pattern of FORBIDDEN_USAGE_PATTERNS) {
      expect(source).not.toMatch(pattern);
    }
    // doctor/status next 文案只能是只读诊断/自动维护状态，不出现任何 outbox mutation 建议。
    expect(source).not.toMatch(/(?:显式|执行|先看).*outbox|outbox.*(?:rebuild|purge|requeue|reset|rotate|resolve|arm)/i);
  });

  it('bin/mebular.mjs 仅 import 只读 summary wrapper，不 import diagnostics inspect 函数', async () => {
    const binSource = await readFile(BIN, 'utf-8');
    expect(binSource).not.toContain('memory-runtime-diagnostics');
    // 动态 import 路径在 bin 中；断言只出现 summary wrapper，不出现任何 diagnostics 只读导出。
    expect(binSource).toMatch(/import\('\.\.\/src\/memory-runtime-summary\.mjs'\)/);
    for (const name of [
      'inspectMemoryRuntimeOutbox',
      'inspectMemoryRuntimeOutboxRotation',
      'inspectMemoryRuntimeLocalCounts',
      'memoryRuntimeDiskUsage',
      'memoryRuntimeLogStatus',
      'readMemoryRuntimeLogs',
      'sanitizeMemoryRuntimeEvent',
      'appendMemoryRuntimeLog',
    ]) {
      expect(binSource).not.toContain(name);
    }
    const summarySource = await readFile(SUMMARY, 'utf-8');
    expect(summarySource).not.toMatch(/\b(?:writeFile|appendFile|mkdir|rename|rm|unlink)\s*\(/);
    for (const pattern of FORBIDDEN_USAGE_PATTERNS) {
      expect(summarySource).not.toMatch(pattern);
    }
  });

  it('diagnostics 只保留内部/测试只读 export；mutation helpers 与非导出 CLI helpers 已删除', async () => {
    const source = await readFile(DIAGNOSTICS, 'utf-8');
    const module = await import('../../packages/mcp/src/memory-runtime-diagnostics.mjs');
    const exports = Object.keys(module);
    for (const forbidden of FORBIDDEN_DIAGNOSTIC_EXPORTS) {
      expect(exports).not.toContain(forbidden);
      expect(source).not.toMatch(new RegExp(`\\b${forbidden}\\s*\\(`));
    }
    expect(exports.filter((name) => /ForCli/.test(name))).toEqual([]);
    expect(source).not.toMatch(/\bForCli\b/);
    expect(source).not.toMatch(/outbox\s+(?:rotation|rebuild|purge|requeue|reset-lineage|resolve|list|show)/i);
    // 只读 inspect/diagnostics 仍作为内部/测试 export 保留。
    for (const readonlyExport of [
      'inspectMemoryRuntimeOutbox',
      'inspectMemoryRuntimeOutboxRotation',
      'memoryRuntimeDiskUsage',
      'inspectMemoryRuntimeLocalCounts',
      'readMemoryRuntimeLogs',
      'memoryRuntimeLogStatus',
      'sanitizeMemoryRuntimeEvent',
      'assertSafeMemoryRuntimeDataDir',
    ]) {
      expect(exports).toContain(readonlyExport);
    }
    // 诊断模块不使用 BoundedOutbox 执行任何 mutation（仅只读投影函数）。
    expect(source).not.toMatch(/BoundedOutbox/);
  });

  it('summary wrapper 只导出只读 summary/logs/dataDir 校验，不导出 mutation/outbox 写函数', async () => {
    const module = await import('../../packages/mcp/src/memory-runtime-summary.mjs');
    const exports = Object.keys(module).sort();
    expect(exports).toEqual([
      'assertSafeMemoryRuntimeDataDir',
      'summarizeMemoryRuntime',
      'summarizeMemoryRuntimeDoctor',
      'summarizeMemoryRuntimeLogs',
      'summarizeMemoryRuntimeStatus',
    ]);
    for (const forbidden of [...MUTATION_HELPERS, ...CLI_LOCAL_HELPERS]) {
      expect(exports).not.toContain(forbidden);
    }
    expect(exports.filter((name) => /ForCli|outbox.*(?:rotate|rebuild|purge|requeue|reset|resolve|arm)/i.test(name))).toEqual([]);
  });

  it('local-layer.ts 删除公开 CLI 方法与 withCliMutation，仅保留内部通用原语', async () => {
    const source = await readFile(LOCAL_LAYER, 'utf-8');
    for (const helper of CLI_LOCAL_HELPERS) {
      expect(source).not.toMatch(new RegExp(`\\b${helper}\\b`));
    }
    expect(source).not.toMatch(/--readers-stopped|outbox rotation arm|outbox rotation 需要/i);
    for (const primitive of [
      'async rotateLineage(',
      'async replaceWithRetryChild(',
      'async resolveAmbiguousNotCommitted(',
      'async cleanupDead(',
      'async recoverRotations(',
    ]) {
      expect(source).toContain(primitive);
    }
  });

  it('server.ts 与 memory-capability routes 无 outbox/reconcile/reintent/facts mutation 路由（仅精确允许内部 planner meta/plan 与只读 facts/resolve）', async () => {
    const serverSource = await readFile(SIDECAR_SERVER, 'utf-8');
    const sidecarRoutes = [
      ...[...serverSource.matchAll(/relative === '([^']+)'/g)].map((match) => match[1]),
      ...[...serverSource.matchAll(/relative\.startsWith\('([^']+)'\)/g)].map((match) => match[1]),
    ];
    expect(sidecarRoutes.length).toBeGreaterThan(0);
    const uniqueRoutes = [...new Set(sidecarRoutes)];
    const plannerOrReconcileRoutes = uniqueRoutes
      .filter((route) => /planner|reconcile/i.test(route))
      .sort();
    expect(plannerOrReconcileRoutes).toEqual([...INTERNAL_PLANNER_ROUTES.keys()].sort());
    for (const route of sidecarRoutes) {
      if (INTERNAL_PLANNER_ROUTES.has(route)) continue;
      expect(route).not.toMatch(/outbox|reconcile|reintent|retire|facts|mutation|planner/i);
      expect(route).not.toMatch(/^admin(?:\/|$)|^\/admin/i);
    }
    expect(serverSource).not.toMatch(/(?:pathname|route|relative)\s*===\s*['"`]\/(?:outbox|reconcile|reintent|retire|admin)/);
    // 两个内部 planner 路由必须在 host-token authorize 之后，且方法/大小上限/角色精确受控。
    const authIndex = serverSource.indexOf('const authorization = this.authorize(req);');
    expect(authIndex).toBeGreaterThan(0);
    const metaIndex = serverSource.indexOf("if (relative === 'planner/reconcile/meta')");
    const planIndex = serverSource.indexOf("if (relative === 'planner/reconcile')");
    expect(metaIndex).toBeGreaterThan(authIndex);
    expect(planIndex).toBeGreaterThan(metaIndex);
    const metaBlock = serverSource.slice(metaIndex, planIndex);
    expect(metaBlock).toContain('if (!isGet)');
    expect(metaBlock).toContain("'method_not_allowed'");
    expect(metaBlock).toContain('getReconcilePlannerMeta');
    expect(metaBlock).toContain('> 1024');
    expect(metaBlock).toContain("'planner_response_too_large'");
    expect(metaBlock).not.toMatch(/writeFile|appendFile|withWriteLock|handle(?:Write|Update|Retire|Delete|Archive|InternalObject|Sync)|\.graph\./);
    const nextAfterPlan = serverSource.indexOf("if (relative === 'inference')", planIndex);
    const planBlock = serverSource.slice(planIndex, nextAfterPlan > planIndex ? nextAfterPlan : planIndex + 6000);
    expect(planBlock).toContain('if (!isPost)');
    expect(planBlock).toContain("'method_not_allowed'");
    expect(planBlock).toContain('readJsonBody(req, 12288)');
    expect(planBlock).toContain('planReconcile');
    expect(planBlock).toContain('> 4096');
    expect(planBlock).toContain("'planner_input_invalid'");
    expect(planBlock).toContain("'planner_response_too_large'");
    expect(planBlock).not.toMatch(/writeFile|appendFile|withWriteLock|handle(?:Write|Update|Retire|Delete|Archive|InternalObject|Sync)|\.graph\./);

    const capabilitySource = await readFile(CAPABILITY, 'utf-8');
    const writeEndpointsMatch = /const WRITE_ENDPOINTS = new Set\(\[([^\]]+)\]\)/.exec(capabilitySource);
    expect(writeEndpointsMatch).not.toBeNull();
    const writeEndpoints = [...writeEndpointsMatch[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
    expect(writeEndpoints).toEqual(['write', 'update', 'retire', 'delete', 'archive', 'internal-object', 'sync']);
    const capabilityRoutes = [
      ...[...capabilitySource.matchAll(/route === '([^']+)'/g)].map((match) => match[1]),
      ...[...capabilitySource.matchAll(/else if \(route === '([^']+)'\)/g)].map((match) => match[1]),
    ];
    expect(capabilityRoutes.length).toBeGreaterThan(0);
    // C2.2：只读 /facts/resolve 是唯一允许的 facts 路由；必须显式存在且不在写端点集合。
    const factsRoutes = [...new Set(capabilityRoutes.filter((route) => /facts/i.test(route)))];
    expect(factsRoutes).toEqual(['facts/resolve']);
    expect(writeEndpoints.some((route) => /facts/i.test(route))).toBe(false);
    for (const route of capabilityRoutes) {
      if (READ_ONLY_FACTS_ROUTES.has(route)) continue;
      expect(route).not.toMatch(/outbox|reconcile|reintent|facts/i);
    }
    // facts/resolve handler 块必须保持只读：无幂等写 receipt / 写锁 / 图写 / 文件写。
    const factsStart = capabilitySource.indexOf("if (route === 'facts/resolve')");
    expect(factsStart).toBeGreaterThan(0);
    const factsEnd = capabilitySource.indexOf('if (route ===', factsStart + 1);
    const factsBlock = capabilitySource.slice(factsStart, factsEnd > factsStart ? factsEnd : factsStart + 800);
    expect(factsBlock).not.toMatch(/withIdempotency|withWriteLock|handle(?:Write|Update|Retire|Delete|Archive|InternalObject|Sync)|\.graph\.(?:create|update|delete)|writeFile|appendFile/);
    // 无 C2/outbox 专用写路由路径；无 facts mutation 命名空间。
    expect(capabilitySource).not.toMatch(/['"`]\/(?:outbox|reconcile|reintent|facts\/)/);
    expect(capabilitySource).not.toMatch(/route === '(?:outbox|reconcile|reintent)'/);
    expect(capabilitySource).not.toMatch(/route === 'facts\/(?!resolve')/);
    expect(capabilitySource).not.toMatch(/\bfacts\/(?:write|update|delete|retire|archive|internal-object|sync)\b/);
  });

  it('MCP tools 保持 29 项，不新增 outbox/reconcile/reintent/retire mutation tool', () => {
    expect(TOOL_SPECS).toHaveLength(13);
    expect(TASK_TOOL_SPECS).toHaveLength(16);
    expect(ALL_TOOL_SPECS).toHaveLength(29);
    expect(TOOL_NAMES).toHaveLength(29);
    expect(new Set(TOOL_NAMES).size).toBe(29);
    for (const name of TOOL_NAMES) {
      expect(name).not.toMatch(/outbox|reconcile|reintent|retire/i);
    }
  });
});
