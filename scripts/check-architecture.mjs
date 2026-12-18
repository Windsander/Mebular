#!/usr/bin/env node
// 架构守卫（0.3.0 W1）
//
// 强制边界：
// 1. core（src/**）不得 import @mebular/memory-runtime，也不得 import
//    src/runtime 或 src/inference（包已迁出）。
// 2. core / memory-runtime 根入口不得导出废弃的 RuntimeService。
// 3. memory-runtime 原型允许 import `@mebular/core` 包根公共 API，但不得
//    import core 子路径或逃逸到包外的相对路径。
// 4. 产品源码不得再出现 0.3 原型路径 `/runtime/v1`（docs/design 历史文档除外）。
//
// 只读源码文本，不执行构建产物；`npm run check:architecture` 与 Jest
// tests/architecture/boundaries.test.mjs 共用同一实现。

import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CORE_SRC = join(ROOT, 'src');
const RUNTIME_SRC = join(ROOT, 'packages', 'memory-runtime', 'src');

const IMPORT_PATTERN = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g;

const SOURCE_EXTENSIONS = ['.ts', '.mts', '.js', '.mjs', '.cjs'];
const PRODUCT_SKIP_DIRS = new Set(['node_modules', 'dist', 'tests', 'test', 'fixtures', 'scripts']);

async function listSourceFiles(dir, { product = false } = {}) {
  const out = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (product && PRODUCT_SKIP_DIRS.has(entry.name)) continue;
      out.push(...await listSourceFiles(file, { product }));
    } else if (entry.isFile() && SOURCE_EXTENSIONS.some((extension) => file.endsWith(extension))) {
      out.push(file);
    }
  }
  return out;
}

function importSpecifiers(text) {
  const specs = [];
  for (const match of text.matchAll(IMPORT_PATTERN)) {
    const spec = match[1];
    if (spec) specs.push(spec);
  }
  return specs;
}

function relativeId(fromDir, absoluteTarget) {
  return relative(fromDir, absoluteTarget).split(sep).join('/');
}

async function checkCore(errors) {
  const indexFile = join(CORE_SRC, 'index.ts');
  const indexText = await readFile(indexFile, 'utf-8');
  if (indexText.includes('RuntimeService')) {
    errors.push('src/index.ts 不得导出废弃的 RuntimeService');
  }
  for (const spec of importSpecifiers(indexText)) {
    if (/(^|\/)runtime(\/|$)/.test(spec) || /(^|\/)inference(\/|$)/.test(spec)) {
      errors.push(`src/index.ts 不得导出 runtime/inference：${spec}`);
    }
  }

  for (const file of await listSourceFiles(CORE_SRC)) {
    const text = await readFile(file, 'utf-8');
    const relFile = relativeId(ROOT, file);
    for (const spec of importSpecifiers(text)) {
      if (spec === '@mebular/memory-runtime' || spec.startsWith('@mebular/memory-runtime/')) {
        errors.push(`${relFile} 不得 import memory-runtime：${spec}`);
        continue;
      }
      if (spec.startsWith('src/runtime') || spec.startsWith('src/inference')) {
        errors.push(`${relFile} 不得 import core 内已迁出的模块：${spec}`);
        continue;
      }
      if (!spec.startsWith('.')) continue;
      const target = resolve(dirname(file), spec);
      const rel = relativeId(CORE_SRC, target);
      if (rel === '..' || rel.startsWith('../')) {
        errors.push(`${relFile} 的相对 import 逃逸出 src：${spec}`);
        continue;
      }
      if (rel === 'runtime' || rel.startsWith('runtime/')
        || rel === 'inference' || rel.startsWith('inference/')) {
        errors.push(`${relFile} 不得 import ../runtime 或 ../inference：${spec}`);
      }
    }
  }

  for (const moved of ['runtime', 'inference']) {
    if (existsSync(join(CORE_SRC, moved))) {
      errors.push(`src/${moved} 仍存在；core 不再包含 runtime/inference`);
    }
  }
}

async function checkRuntime(errors) {
  const indexFile = join(RUNTIME_SRC, 'index.ts');
  const indexText = await readFile(indexFile, 'utf-8');
  if (indexText.includes('RuntimeService')) {
    errors.push('packages/memory-runtime/src/index.ts 不得导出废弃的 RuntimeService');
  }
  if (existsSync(join(RUNTIME_SRC, 'runtime', 'RuntimeService.ts'))) {
    errors.push('packages/memory-runtime/src/runtime/RuntimeService.ts 应已删除');
  }

  for (const file of await listSourceFiles(RUNTIME_SRC)) {
    const text = await readFile(file, 'utf-8');
    const relFile = relativeId(ROOT, file);
    for (const spec of importSpecifiers(text)) {
      if (spec.startsWith('@mebular/core/')) {
        errors.push(`${relFile} 不得 import core 子路径：${spec}（只能用 @mebular/core 包根）`);
        continue;
      }
      if (spec.startsWith('src/') || spec.startsWith('packages/')) {
        errors.push(`${relFile} 不得 import 仓库内部路径：${spec}`);
        continue;
      }
      if (!spec.startsWith('.')) continue;
      const target = resolve(dirname(file), spec);
      const rel = relativeId(RUNTIME_SRC, target);
      if (rel === '..' || rel.startsWith('../')) {
        errors.push(`${relFile} 的相对 import 逃逸出 memory-runtime/src：${spec}`);
      }
    }
  }
}

const SIDECAR_SRC = join(RUNTIME_SRC, 'sidecar');
const SIDECAR_FORBIDDEN_IMPORT = /(^|\/)(GraphStore|EventLog|SyncManager|MemoryService)(\/|$|\.)/;

/**
 * W4a 架构守卫：sidecar 只能通过 capability client 访问记忆。
 * 不得 import core / MCP 内部模块，也不得直接打开图/事件日志/同步服务。
 */
async function checkSidecar(errors) {
  for (const file of await listSourceFiles(SIDECAR_SRC)) {
    const text = await readFile(file, 'utf-8');
    const relFile = relativeId(ROOT, file);
    for (const spec of importSpecifiers(text)) {
      if (spec === '@mebular/core' || spec.startsWith('@mebular/core/')) {
        errors.push(`${relFile} 的 sidecar 不得 import @mebular/core：${spec}`);
        continue;
      }
      if (spec === '@mebular/mcp' || spec.startsWith('@mebular/mcp/')) {
        errors.push(`${relFile} 的 sidecar 不得 import @mebular/mcp：${spec}`);
        continue;
      }
      if (spec.includes('packages/mcp') || spec.startsWith('src/graph') || spec.startsWith('src/memory')) {
        errors.push(`${relFile} 的 sidecar 不得 import MCP/core 内部路径：${spec}`);
        continue;
      }
      if (SIDECAR_FORBIDDEN_IMPORT.test(spec)) {
        errors.push(`${relFile} 的 sidecar 不得 import 图/事件/同步/记忆服务：${spec}`);
      }
    }
  }
}

const LEGACY_RUNTIME_PATH = '/runtime/v1';

const CAPABILITY_FILE = join(ROOT, 'packages', 'mcp', 'src', 'memory-capability.mjs');
const SIDECAR_SERVER_FILE = join(SIDECAR_SRC, 'server.ts');
// C2.3 仅允许这两个内部 host-token planner 路由（GET meta 只读 / POST plan advisory）；禁止扩展其它 reconcile/outbox/admin 路由。
const SIDECAR_INTERNAL_PLANNER_ROUTES = new Set(['planner/reconcile/meta', 'planner/reconcile']);

/**
 * W10d 守卫：普通 MemoryRecord 的 capability 路径只能委托 MemoryService。
 * 只有 `internal-object` 区段（compact/self_record/context_checkpoint）允许直接
 * GraphStore 写入；区域由源码标记显式圈定。
 */
async function checkMemoryCapabilityWritePath(errors) {
  const text = await readFile(CAPABILITY_FILE, 'utf-8');
  const start = text.indexOf('[internal-object-write]');
  const end = text.indexOf('[/internal-object-write]');
  if (start === -1 || end === -1 || end <= start) {
    errors.push('packages/mcp/src/memory-capability.mjs 缺少 internal-object 写入区段标记');
    return;
  }
  const pattern = /\.graph\.(createNode|updateNode|deleteNode)\s*\(/g;
  for (const match of text.matchAll(pattern)) {
    if (match.index >= start && match.index < end) continue;
    const line = text.slice(0, match.index).split('\n').length;
    errors.push(
      `packages/mcp/src/memory-capability.mjs:${line} 普通 MemoryRecord 路径不得直接 GraphStore.${match[1]}`,
    );
  }
  if (!text.includes('currentService.writeRecords(')) {
    errors.push('packages/mcp/src/memory-capability.mjs 的 /write 必须委托 MemoryService.writeRecords');
  }
  if (!text.includes('currentService.updateRecord(') && !text.includes('currentService.updateRecords(')) {
    errors.push('packages/mcp/src/memory-capability.mjs 的 /update 必须委托 MemoryService.updateRecord(s)');
  }
}

/**
 * C2.2 路由表面守卫：capability 路由只允许只读 `facts/resolve` 这一 facts 路径；
 * 禁止 outbox/reconcile/reintent/facts mutation 路由；WRITE_ENDPOINTS 固定不变；
 * facts/resolve handler 块不得引入幂等写 receipt/写锁/图写/文件写。
 */
async function checkCapabilityRouteSurface(errors) {
  const text = await readFile(CAPABILITY_FILE, 'utf-8');
  const writeMatch = /const WRITE_ENDPOINTS = new Set\(\[([^\]]+)\]\)/.exec(text);
  if (!writeMatch) {
    errors.push('memory-capability.mjs 缺少 WRITE_ENDPOINTS 声明');
    return;
  }
  const writeEndpoints = [...writeMatch[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
  const expected = ['write', 'update', 'retire', 'delete', 'archive', 'internal-object', 'sync'];
  if (JSON.stringify(writeEndpoints) !== JSON.stringify(expected)) {
    errors.push(`memory-capability.mjs WRITE_ENDPOINTS 必须保持 ${expected.join(',')}；实际 ${writeEndpoints.join(',')}`);
  }
  if (writeEndpoints.some((route) => /outbox|reconcile|reintent|facts/i.test(route))) {
    errors.push('memory-capability.mjs WRITE_ENDPOINTS 不得包含 outbox/reconcile/reintent/facts 写端点');
  }
  const routes = [
    ...[...text.matchAll(/route === '([^']+)'/g)].map((match) => match[1]),
    ...[...text.matchAll(/else if \(route === '([^']+)'\)/g)].map((match) => match[1]),
  ];
  const factsRoutes = [...new Set(routes.filter((route) => /facts/i.test(route)))];
  if (JSON.stringify(factsRoutes) !== JSON.stringify(['facts/resolve'])) {
    errors.push(`memory-capability.mjs 仅允许只读 facts/resolve 路由；实际 facts 路由：${factsRoutes.join(',') || 'none'}`);
  }
  for (const route of routes) {
    if (route === 'facts/resolve') continue;
    if (/outbox|reconcile|reintent|facts/i.test(route)) {
      errors.push(`memory-capability.mjs 不得新增 outbox/reconcile/reintent/facts 路由：${route}`);
    }
  }
  const factsStart = text.indexOf("if (route === 'facts/resolve')");
  if (factsStart > 0) {
    const nextRoute = text.indexOf('if (route ===', factsStart + 1);
    const block = text.slice(factsStart, nextRoute > factsStart ? nextRoute : factsStart + 800);
    if (/withIdempotency|withWriteLock|handle(?:Write|Update|Retire|Delete|Archive|InternalObject|Sync)|\.graph\.(?:create|update|delete)|writeFile|appendFile/.test(block)) {
      errors.push('memory-capability.mjs /facts/resolve handler 必须严格只读（禁止写锁/幂等 receipt/图写/文件写）');
    }
  }
}

/**
 * C2.3 sidecar 路由表面守卫：仅精确允许两个内部 host-token planner 路由
 * (GET planner/reconcile/meta 只读 + POST planner/reconcile advisory)；
 * 继续禁止 outbox/reconcile/reintent/retire/facts/mutation 与 admin 外部路由。
 */
async function checkSidecarRouteSurface(errors) {
  const text = await readFile(SIDECAR_SERVER_FILE, 'utf-8');
  const routes = [
    ...[...text.matchAll(/relative === '([^']+)'/g)].map((match) => match[1]),
    ...[...text.matchAll(/relative\.startsWith\('([^']+)'\)/g)].map((match) => match[1]),
  ];
  if (routes.length === 0) {
    errors.push('packages/memory-runtime/src/sidecar/server.ts 未解析到任何相对路由');
    return;
  }
  const plannerRoutes = [...new Set(routes.filter((route) => /planner|reconcile/i.test(route)))].sort();
  const expected = [...SIDECAR_INTERNAL_PLANNER_ROUTES].sort();
  if (JSON.stringify(plannerRoutes) !== JSON.stringify(expected)) {
    errors.push(`sidecar server.ts 仅允许内部 planner 路由 ${expected.join(',')}；实际 ${plannerRoutes.join(',') || 'none'}`);
  }
  for (const route of routes) {
    if (SIDECAR_INTERNAL_PLANNER_ROUTES.has(route)) continue;
    if (/outbox|reconcile|reintent|retire|facts|mutation|planner/i.test(route)) {
      errors.push(`sidecar server.ts 不得新增 outbox/reconcile/reintent/retire/facts/mutation/planner 路由：${route}`);
    }
    if (/^admin(?:\/|$)|^\/admin/i.test(route)) {
      errors.push(`sidecar server.ts 不得暴露 admin 外部路由：${route}`);
    }
  }
  if (/(?:pathname|route|relative)\s*===\s*['"`]\/(?:outbox|reconcile|reintent|retire|admin)/.test(text)) {
    errors.push('sidecar server.ts 不得匹配外部 /outbox /reconcile /reintent /retire /admin 路由');
  }
  const authIndex = text.indexOf('const authorization = this.authorize(req);');
  const metaIndex = text.indexOf("if (relative === 'planner/reconcile/meta')");
  const planIndex = text.indexOf("if (relative === 'planner/reconcile')");
  if (authIndex < 0 || metaIndex <= authIndex || planIndex <= metaIndex) {
    errors.push('sidecar planner 内部路由必须位于 host-token authorize 之后且顺序为 meta -> plan');
    return;
  }
  const metaBlock = text.slice(metaIndex, planIndex);
  const nextAfterPlan = text.indexOf("if (relative === 'inference')", planIndex);
  const planBlock = text.slice(planIndex, nextAfterPlan > planIndex ? nextAfterPlan : planIndex + 6000);
  const writePattern = /writeFile|appendFile|withWriteLock|handle(?:Write|Update|Retire|Delete|Archive|InternalObject|Sync)|\.graph\./;
  if (!metaBlock.includes('if (!isGet)') || !metaBlock.includes("'method_not_allowed'")
    || !metaBlock.includes('getReconcilePlannerMeta') || !metaBlock.includes('> 1024')
    || !metaBlock.includes("'planner_response_too_large'") || writePattern.test(metaBlock)) {
    errors.push('sidecar planner/reconcile/meta 必须是 host-token GET 只读、<=1024B、无写副作用');
  }
  if (!planBlock.includes('if (!isPost)') || !planBlock.includes("'method_not_allowed'")
    || !planBlock.includes('readJsonBody(req, 12288)') || !planBlock.includes('planReconcile')
    || !planBlock.includes('> 4096') || !planBlock.includes("'planner_input_invalid'")
    || !planBlock.includes("'planner_response_too_large'") || writePattern.test(planBlock)) {
    errors.push('sidecar planner/reconcile 必须是 host-token POST advisory、body<=12288B、envelope<=4096B、无写副作用');
  }
}

/**
 * W10c 守卫：任务 handler 只有 @mebular/fleet 一份。
 * - MCP 只能适配 fleet 根入口的 TASK_TOOLS，不得 import fleet 内部 store/runtime；
 * - sidecar 本次不暴露任务，不得 import fleet；
 * - TASK_TOOLS 定义全仓唯一，且必须在 packages/fleet/src/surface.ts。
 */
async function checkTaskSurface(errors) {
  const sources = [
    ...await listSourceFiles(join(ROOT, 'packages', 'mcp', 'src')),
    ...await listSourceFiles(SIDECAR_SRC),
  ];
  for (const file of sources) {
    const text = await readFile(file, 'utf-8');
    const relFile = relativeId(ROOT, file);
    const sidecar = file.startsWith(SIDECAR_SRC);
    for (const spec of importSpecifiers(text)) {
      if (sidecar && (spec === '@mebular/fleet' || spec.startsWith('@mebular/fleet/') || /(^|\/)fleet(\/|$)/.test(spec))) {
        errors.push(`${relFile} 的 sidecar 不得 import fleet：${spec}（任务端点本次不实现）`);
        continue;
      }
      if (!sidecar && (spec.includes('packages/fleet/src') || /fleet\/(?:dist|src)\/(?:store|runtime|collab|protocol)(\/|\.|$)/.test(spec))) {
        errors.push(`${relFile} 不得 import fleet 内部 store/runtime：${spec}（只允许 TASK_TOOLS 根入口）`);
      }
    }
    if (!sidecar && /MebularTaskEventStore|reduceTaskEvents|FleetNode/.test(text)) {
      errors.push(`${relFile} 不得复制/直接使用 fleet 任务实现（只允许 TASK_TOOLS 适配）`);
    }
  }

  const taskToolSources = [
    ...await listSourceFiles(join(ROOT, 'packages', 'fleet', 'src')),
    ...await listSourceFiles(join(ROOT, 'packages', 'mcp', 'src')),
    ...await listSourceFiles(SIDECAR_SRC),
  ];
  const definitions = [];
  for (const file of taskToolSources) {
    const text = await readFile(file, 'utf-8');
    if (/export const TASK_TOOLS\b/.test(text)) definitions.push(relativeId(ROOT, file));
  }
  if (definitions.length !== 1 || definitions[0] !== 'packages/fleet/src/surface.ts') {
    errors.push(`TASK_TOOLS 定义必须全仓唯一且在 packages/fleet/src/surface.ts：${definitions.join(', ') || 'none'}`);
  }
  const adapter = await readFile(join(ROOT, 'packages', 'mcp', 'src', 'task-tools.mjs'), 'utf-8');
  if (!adapter.includes('tool.handler(')) {
    errors.push('packages/mcp/src/task-tools.mjs 必须直接调用 fleet TASK_TOOLS 的 handler');
  }
}

const ADMIN_SOURCE = join(ROOT, 'packages', 'mcp', 'src', 'admin.mjs');
const SERVE_SOURCE = join(ROOT, 'packages', 'mcp', 'src', 'serve.mjs');
const RAW_GRAPH_DEBUG_MARKER = '[raw-graph-debug]';

/**
 * W10b 守卫：Console 管理读面必须走 MemoryService 统一读接口。
 * `admin.mjs` 不得再直接 listNodes 做记忆列表/域统计；原始图调试端点
 * （serve.mjs `/app/nodes`）保留，但必须显式标注 `[raw-graph-debug]`。
 */
async function checkAdminMemoryReadPath(errors) {
  const adminText = await readFile(ADMIN_SOURCE, 'utf-8');
  for (const match of adminText.matchAll(/\.(?:storage|graph)\.listNodes\s*\(/g)) {
    const line = adminText.slice(0, match.index).split('\n').length;
    errors.push(
      `packages/mcp/src/admin.mjs:${line} 记忆列表/域统计必须走 MemoryService.listRecords/namespaceStats，不得直接 listNodes`,
    );
  }
  if (!/service\.listRecords\s*\(/.test(adminText)) {
    errors.push('packages/mcp/src/admin.mjs 的 buildMemories 必须委托 MemoryService.listRecords');
  }
  if (!/service\.namespaceStats\s*\(/.test(adminText)) {
    errors.push('packages/mcp/src/admin.mjs 的 buildNamespaces 必须委托 MemoryService.namespaceStats');
  }

  const serveText = await readFile(SERVE_SOURCE, 'utf-8');
  if (/\.(?:storage|graph)\.listNodes\s*\(/.test(serveText)
    && !serveText.includes(RAW_GRAPH_DEBUG_MARKER)) {
    errors.push(
      `packages/mcp/src/serve.mjs 原始图 listNodes 必须标注 ${RAW_GRAPH_DEBUG_MARKER}（调试例外，不是普通记忆读路径）`,
    );
  }
}

/**
 * A8：产品源码不得再提供 0.3 原型 `/runtime/v1`。
 * 只扫产品目录；docs/design、tests、验证脚本和构建产物不在范围内。
 */
async function checkLegacyRuntimePath(errors) {
  for (const file of await listSourceFiles(CORE_SRC, { product: true })) {
    const text = await readFile(file, 'utf-8');
    if (text.includes(LEGACY_RUNTIME_PATH)) {
      errors.push(`${relativeId(ROOT, file)} 不得出现旧路径 ${LEGACY_RUNTIME_PATH}`);
    }
  }
  for (const file of await listSourceFiles(join(ROOT, 'packages'), { product: true })) {
    const text = await readFile(file, 'utf-8');
    if (text.includes(LEGACY_RUNTIME_PATH)) {
      errors.push(`${relativeId(ROOT, file)} 不得出现旧路径 ${LEGACY_RUNTIME_PATH}`);
    }
  }
}


const LOCAL_LAYER_SOURCE = join(SIDECAR_SRC, 'local-layer.ts');
const MAIN_SIDECAR_SOURCE = join(SIDECAR_SRC, 'main.ts');
const OUTBOX_DIR = join(SIDECAR_SRC, 'outbox');
const REINTENT_SOURCE = join(OUTBOX_DIR, 'reintent.ts');
const OUTBOX_ROTATION_SOURCE = join(SIDECAR_SRC, 'outbox-rotation.ts');

const LOCAL_LAYER_ALLOWED_CLASSES = new Set(['BoundedOutbox', 'JsonCache', 'SidecarLocalLayer']);
const MAIN_ALLOWED_FUNCTIONS = new Set([
  'startSidecar',
  'getSidecarStatus',
  'getSidecarVersion',
  'cliValue',
  'parseInteger',
  'parseServeArgs',
  'parseStatusArgs',
  'parseLogArgs',
  'main',
]);
const MAIN_FORBIDDEN_IMPLEMENTATION = /(?:SettlementRuntime|SidecarServer|SidecarLocalLayer|LifecycleGate|OutboxReplayer|probeCapability|refreshCapabilityProbe|createDiscoveryController|stageReadyDiscovery|publishDiscovery|touchDiscoveryGuarded|rollbackOwnDiscovery|withDiscoveryLock|readyTempFilename|writeDiscovery|clearDiscovery)/;
// C2 新逻辑/协议符号/模块路径 token（用于扫描 local-layer.ts/main.ts 既有方法体，禁止塞入 C2 逻辑）。
const C2_FORBIDDEN_LOGIC = /\b(?:reintent\w*|recoverReintents\w*|reconcile(?!Root|-removed|['"])\w*|FactIndex|ConflictProjection|MemoryReconcilePlanner|BoundedPlannerQueue|PredicateCardinality\w*|FactResolve\w*|settleReconcileHold|reconcileHold\w*|barrierCorrupt|capability-barriers|proof-consumption|reconcile\/jobs|reconcile\/maintenance|outbox\/reintent)\b/i;
const C2_FORBIDDEN_IMPORT_SPEC = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"][^'"]*(?:reintent|reconcile|fact-index|fact-resolve|predicate-cardinality|conflict-projection|bounded-planner|reconcile-worker|reconcile-coordinator)[^'"]*['"]/i;
const BOUNDED_OUTBOX_FORBIDDEN_BODY_TOKENS = ['await ', 'if (', 'for (', 'while (', 'try {', 'switch (', '.then('];
// base ebd72b0a 的 BoundedOutbox public surface（属性/getter/公共方法；private 内部原语不得变 public）。
const BOUNDED_OUTBOX_BASE_PUBLIC_SURFACE = new Set([
  'acquireReplayLease', 'armRotation', 'cleanup', 'cleanupDead', 'cleanupDependencies',
  'clearFinalizeMarker', 'completeReplay', 'deadCount', 'deadLetter', 'deadRoot', 'deadStats',
  'enqueue', 'get', 'getDead', 'heartbeatReader', 'init', 'linkExtraction', 'list', 'listDead',
  'listNeedsFinalize', 'listReaders', 'locksRoot', 'markCommitted', 'markNeedsFinalize',
  'maxBytes', 'maxItems', 'normalizeLineages', 'quiesceReadersAndArmRotation', 'readerFloor',
  'readersRoot', 'reconcileRoot', 'recordAttempt', 'recoverRotations', 'recoveryBlocked',
  'registerReader', 'remove', 'renewReplayLease', 'replaceWithRetryChild', 'replacedRoot',
  'replacementPendingRoot', 'resolveAmbiguousNotCommitted', 'revivalIntentRoot', 'root',
  'rotateLineage', 'rotationArmActive', 'rotationStatus', 'setRecoveryBlocked', 'stats',
  'unregisterReader', 'withLeasedStagingProtected',
]);
const BOUNDED_OUTBOX_INTERNAL_PRIMITIVES = new Set([
  'completeReplayUnlocked', 'withLineageLock', 'withLineageLocks', 'acquireRotationLock',
  'releaseRotationLock', 'refreshRotationLock', 'recoverRotationsUnderMutationLock',
  'recoverReplacementsUnlocked', 'recoverRevivalIntentsUnlocked', 'enforceSingleExecutableLeaf',
  'normalizeLineagesUnlocked', 'acquireReclaimGuard', 'releaseReclaimGuard',
]);
const LOCAL_LAYER_MAX_LINES = 1450;
const MAIN_MAX_LINES = 420;
// memory-capability.mjs 只允许薄路由/委托；C2 业务必须落在独立新模块。
const MEMORY_CAPABILITY_BASELINE_LINES = 7799;
const MEMORY_CAPABILITY_THIN_ROUTING_BUDGET = 150;
const MEMORY_CAPABILITY_C2_DEFINITION = /\b(?:class|function|const|let|var)\s+(?:FactIndex|ConflictProjection|MemoryReconcilePlanner|ReconcileCoordinator|Reintent\w*|Reconcile\w*|PredicateCardinality\w*|FactResolve\w*|BoundedPlannerQueue)\b/g;
const MEMORY_CAPABILITY_C2_RAW_PATHS = /(?:capability-barriers\.sqlite|proof-consumption|outbox\/reintent|reconcile\/jobs|reconcile\/maintenance)/g;

// R-D 前保留在 local-layer.ts 的组合根类方法基线：禁止向内联 C2 逻辑新增方法（移除/委托抽离不报错）。
const JSON_CACHE_ALLOWED_METHODS = new Set([
  'constructor', 'init', 'pathFor', 'exclusive', 'readEntriesUnlocked', 'getEntry', 'get', 'set',
  'delete', 'clear', 'list', 'cleanup', 'stats',
]);
const SIDECAR_LOCAL_LAYER_ALLOWED_METHODS = new Set([
  'constructor', 'init', 'recoveryBlocked', 'retryBlockedRecovery', 'stats',
  'setStagingDependencyHandler', 'setMaintenanceDependencyHandler', 'setDeadLetterHandler',
  'setStagingDeadLetterHandler', 'notifyStagingDeadLetters', 'notifyDeadLetters',
  'putStagingChunk', 'failStagingDependents', 'expiredStagingIds', 'cleanup', 'cleanupIfDue',
  'runMaintenance', 'startMaintenance', 'stopMaintenance', 'idleMaintenance', 'maintenanceStatus',
  'clearStaging', 'detailCacheKey', 'getCachedDetail', 'putCachedDetail', 'invalidateCachedDetail',
]);

function isLocalLayerSpecifier(specifier) {
  const cleaned = String(specifier).replace(/[?#].*$/, '').replace(/\.(?:[cm]?[jt]s)$/, '');
  return cleaned.split('/').pop() === 'local-layer';
}

function namedClauseIsTypeOnly(clause) {
  const trimmed = clause.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) return true;
  return inner.split(',').map((part) => part.trim()).filter((part) => part.length > 0)
    .every((part) => /^type\s+[A-Za-z_$][\w$]*(?:\s+as\s+[A-Za-z_$][\w$]*)?$/.test(part));
}

/**
 * 收集对 local-layer 的引用；兼容多名称/多行/单双引号/省略扩展名/type-only 语法，
 * 同时覆盖动态 import / require / export-from / side-effect import 绕过面。
 */
function findLocalLayerImports(text) {
  const refs = [];
  const staticRe = /(?:^|\n)\s*(import|export)\s+(type\s+)?([^;]*?)\bfrom\s+(['"])([^'"]+)\4/g;
  for (const match of text.matchAll(staticRe)) {
    const specifier = match[5];
    if (!isLocalLayerSpecifier(specifier)) continue;
    const kind = match[1];
    const wholeTypeOnly = Boolean(match[2]);
    const typeOnly = (kind === 'import' || kind === 'export')
      && (wholeTypeOnly || namedClauseIsTypeOnly(match[3]));
    refs.push({ kind, typeOnly, specifier, raw: match[0].trim() });
  }
  const sideEffectRe = /(?:^|\n)\s*import\s+(['"])([^'"]+)\1/g;
  for (const match of text.matchAll(sideEffectRe)) {
    if (!isLocalLayerSpecifier(match[2])) continue;
    refs.push({ kind: 'side-effect-import', typeOnly: false, specifier: match[2], raw: match[0].trim() });
  }
  for (const match of text.matchAll(/\bimport\s*\(\s*([^)]*local-layer[^)]*)\)/g)) {
    refs.push({ kind: 'dynamic-import', typeOnly: false, specifier: 'local-layer', raw: match[0].trim() });
  }
  for (const match of text.matchAll(/\brequire\s*\(\s*([^)]*local-layer[^)]*)\)/g)) {
    refs.push({ kind: 'require', typeOnly: false, specifier: 'local-layer', raw: match[0].trim() });
  }
  return refs;
}

function classMethodNames(block) {
  const names = new Set();
  for (const line of block.split('\n')) {
    if (!line.startsWith('  ') || line.startsWith('   ')) continue;
    const match = /^ {2}(?:private |public |protected |static |async |readonly )*(?:get )?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\(/.exec(line);
    if (match) names.add(match[1]);
  }
  return names;
}

function classMemberVisibility(block) {
  const publicNames = new Set();
  const privateNames = new Set();
  for (const line of block.split('\n')) {
    if (!line.startsWith('  ') || line.startsWith('   ') || line.startsWith('  *')
      || line.startsWith('  /') || !line.trim()) continue;
    const match = /^ {2}(private )?(?:readonly )?(?:async )?(?:get )?([A-Za-z_$][\w$]*)/.exec(line);
    if (!match) continue;
    const name = match[2];
    if (name === 'constructor') continue;
    if (match[1]) privateNames.add(name);
    else publicNames.add(name);
  }
  return { publicNames, privateNames };
}

/**
 * R0/R-A/R-B 模块化守卫（纯文本，便于单测证明有效性）：
 * - local-layer.ts 只能是兼容 barrel + 组合根，不得新增顶层逻辑/BoundedOutbox 业务实现；
 * - main.ts 只能是薄入口/兼容导出，startup/probe/discovery 实现必须在 runtime/*；
 * - memory-capability.mjs 不得继续内联 C2 新逻辑（必须新模块 + 薄路由/委托）。
 */
export function checkC2ModularityTexts({ localLayer, main, memoryCapability, outboxRotation, reintent, outboxModuleTexts = {} }) {
  const errors = [];
  const lineCount = (text) => text.split('\n').length;

  // local-layer.ts 结构守卫
  const localLines = localLayer.split('\n');
  for (let index = 0; index < localLines.length; index += 1) {
    const rawLine = localLines[index];
    if (/^\s/.test(rawLine) || rawLine.length === 0) continue;
    if (/^(?:export\s+)?(?:async\s+)?function\s+/.test(rawLine)) {
      errors.push(`local-layer.ts:${index + 1} 不得定义顶层 outbox 函数（必须迁移到 outbox/* 模块）`);
    }
    if (/^(?:export\s+)?(?:const|let|var|interface)\s+/.test(rawLine)) {
      errors.push(`local-layer.ts:${index + 1} 不得新增顶层常量/类型实现（仅允许兼容导出与组合根类）`);
    }
    if (/^(?:export\s+)?type\s+[A-Za-z_$]/.test(rawLine)) {
      errors.push(`local-layer.ts:${index + 1} 不得新增顶层类型声明（必须迁移到 outbox/types.ts 等模块）`);
    }
    const classMatch = /^(?:export\s+)?class\s+([A-Za-z0-9_]+)/.exec(rawLine);
    if (classMatch && !LOCAL_LAYER_ALLOWED_CLASSES.has(classMatch[1])) {
      errors.push(`local-layer.ts:${index + 1} 不得新增顶层类 ${classMatch[1]}（新逻辑必须进 outbox/* 或后续 R-D 模块）`);
    }
  }
  if (lineCount(localLayer) > LOCAL_LAYER_MAX_LINES) {
    errors.push(`local-layer.ts 行数 ${lineCount(localLayer)} 超过兼容 barrel/组合根预算 ${LOCAL_LAYER_MAX_LINES}：C2 逻辑不得直接写入本文件`);
  }
  if (C2_FORBIDDEN_IMPORT_SPEC.test(localLayer)) {
    errors.push('local-layer.ts 不得 import C2 模块（reintent/reconcile/fact/planner/conflict 等必须保持在独立模块）');
  }
  {
    const match = C2_FORBIDDEN_LOGIC.exec(localLayer);
    if (match) {
      const line = localLayer.slice(0, match.index).split('\n').length;
      errors.push(`local-layer.ts:${line} 不得在既有类/方法体中写入 C2 逻辑符号 ${JSON.stringify(match[0])}`);
    }
  }
  const boundedStart = localLayer.indexOf('export class BoundedOutbox');
  const boundedEnd = localLayer.indexOf('export class JsonCache', boundedStart + 1);
  if (boundedStart < 0 || boundedEnd < 0) {
    errors.push('local-layer.ts 必须保留 BoundedOutbox 组合根与 JsonCache（R-D 前）');
  } else {
    const boundedBlock = localLayer.slice(boundedStart, boundedEnd);
    for (const token of BOUNDED_OUTBOX_FORBIDDEN_BODY_TOKENS) {
      if (boundedBlock.includes(token)) {
        errors.push(`local-layer.ts BoundedOutbox 组合根不得包含业务实现片段 ${JSON.stringify(token)}（必须委托 outbox/* 模块）`);
      }
    }
    const { publicNames, privateNames } = classMemberVisibility(boundedBlock);
    for (const name of publicNames) {
      if (!BOUNDED_OUTBOX_BASE_PUBLIC_SURFACE.has(name)) {
        errors.push(`local-layer.ts BoundedOutbox 不得新增/泄露 public 成员 ${name}（内部锁/原语必须保持 private，与 base public surface 一致）`);
      }
    }
    for (const name of BOUNDED_OUTBOX_BASE_PUBLIC_SURFACE) {
      if (!publicNames.has(name)) {
        errors.push(`local-layer.ts BoundedOutbox 公共成员 ${name} 缺失（必须保持 base public 签名兼容）`);
      }
    }
    for (const name of BOUNDED_OUTBOX_INTERNAL_PRIMITIVES) {
      if (publicNames.has(name)) {
        errors.push(`local-layer.ts BoundedOutbox 内部原语 ${name} 不得变为 public（公共 .d.ts 面不得泄露）`);
      }
      if (privateNames.has(name) === false && publicNames.has(name) === false) {
        // 允许后续 R-D 移出，但当前 R-A/R-B 应保持 private 兼容包装。
        void name;
      }
    }
  }

  // main.ts 薄入口守卫
  const mainLines = main.split('\n');
  if (lineCount(main) > MAIN_MAX_LINES) {
    errors.push(`main.ts 行数 ${lineCount(main)} 超过薄入口预算 ${MAIN_MAX_LINES}：runtime 逻辑不得写回 main.ts`);
  }
  for (let index = 0; index < mainLines.length; index += 1) {
    const rawLine = mainLines[index];
    if (/^\s/.test(rawLine) || rawLine.length === 0) continue;
    const fnMatch = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_]+)/.exec(rawLine);
    if (fnMatch && !MAIN_ALLOWED_FUNCTIONS.has(fnMatch[1])) {
      errors.push(`main.ts:${index + 1} 不得新增顶层函数 ${fnMatch[1]}（启动/探测/发现逻辑必须进 runtime/*）`);
    }
    if (/^(?:export\s+)?(?:class|interface|const|let|var)\s+/.test(rawLine)
      && !/^const\s+USAGE\s*=/.test(rawLine)) {
      errors.push(`main.ts:${index + 1} 不得新增顶层声明（仅允许兼容入口/CLI 常量和既有导出）`);
    }
    if (/^type\s+[A-Za-z_$]/.test(rawLine)) {
      errors.push(`main.ts:${index + 1} 不得新增顶层类型声明（必须进 runtime/types.ts）`);
    }
  }
  if (MAIN_FORBIDDEN_IMPLEMENTATION.test(main)) {
    errors.push('main.ts 不得包含 startup/probe/discovery 业务实现（必须委托 runtime/* 模块）');
  }
  if (C2_FORBIDDEN_IMPORT_SPEC.test(main)) {
    errors.push('main.ts 不得 import C2 模块（reintent/reconcile/fact/planner/conflict 等必须保持在独立模块）');
  }
  {
    const match = C2_FORBIDDEN_LOGIC.exec(main);
    if (match) {
      const line = main.slice(0, match.index).split('\n').length;
      errors.push(`main.ts:${line} 不得在允许函数体/入口中写入 C2 逻辑符号 ${JSON.stringify(match[0])}`);
    }
  }

  // memory-capability.mjs 边界守卫
  const capabilityLineCount = lineCount(memoryCapability);
  if (capabilityLineCount > MEMORY_CAPABILITY_BASELINE_LINES + MEMORY_CAPABILITY_THIN_ROUTING_BUDGET) {
    errors.push(
      `packages/mcp/src/memory-capability.mjs 行数 ${capabilityLineCount} 超过薄路由预算 `
      + `${MEMORY_CAPABILITY_BASELINE_LINES + MEMORY_CAPABILITY_THIN_ROUTING_BUDGET}：C2 新逻辑必须进独立模块`,
    );
  }
  for (const match of memoryCapability.matchAll(MEMORY_CAPABILITY_C2_DEFINITION)) {
    errors.push(`packages/mcp/src/memory-capability.mjs 不得内联 C2 实现声明 ${JSON.stringify(match[0])}（必须拆到独立模块）`);
  }
  for (const match of memoryCapability.matchAll(MEMORY_CAPABILITY_C2_RAW_PATHS)) {
    errors.push(`packages/mcp/src/memory-capability.mjs 不得直接实现 C2 outbox/reconcile 协议路径 ${JSON.stringify(match[0])}（必须委托独立模块）`);
  }

  // JsonCache / SidecarLocalLayer（R-D 前组合根）：禁止新增方法塞入 C2 逻辑。
  const jsonCacheStart = localLayer.indexOf('export class JsonCache');
  const sidecarLocalStart = localLayer.indexOf('export class SidecarLocalLayer', jsonCacheStart + 1);
  if (jsonCacheStart >= 0 && sidecarLocalStart > jsonCacheStart) {
    const jsonMethods = classMethodNames(localLayer.slice(jsonCacheStart, sidecarLocalStart));
    for (const method of jsonMethods) {
      if (!JSON_CACHE_ALLOWED_METHODS.has(method)) {
        errors.push(`local-layer.ts JsonCache 不得新增方法 ${method}（C2/local 逻辑必须进独立模块）`);
      }
    }
    const localMethods = classMethodNames(localLayer.slice(sidecarLocalStart));
    for (const method of localMethods) {
      if (!SIDECAR_LOCAL_LAYER_ALLOWED_METHODS.has(method)) {
        errors.push(`local-layer.ts SidecarLocalLayer 不得新增方法 ${method}（C2/local 逻辑必须进独立模块）`);
      }
    }
  }

  // outbox 模块边界：outbox-rotation 保持数据形状；outbox 模块只能 type-only 引用 local-layer；reintent 骨架存在。
  if (findLocalLayerImports(outboxRotation).length > 0) {
    errors.push('outbox-rotation.ts 不得 import local-layer（保持数据形状/纯函数模块）');
  }
  if (!reintent || !reintent.includes('export async function recoverReintentsUnderMutationLock')) {
    errors.push('outbox/reintent.ts 缺少 C2.1 最小模块入口 recoverReintentsUnderMutationLock');
  }
  for (const [file, text] of Object.entries(outboxModuleTexts ?? {})) {
    for (const ref of findLocalLayerImports(text)) {
      if (!ref.typeOnly) {
        errors.push(`${file} 只能 type-only import local-layer（${ref.kind} 禁止运行时循环依赖）`);
      }
    }
  }
  return errors;
}


async function checkC2Modularity(errors) {
  let localLayer = '';
  let main = '';
  let memoryCapability = '';
  let outboxRotation = '';
  let reintent = '';
  try {
    localLayer = await readFile(LOCAL_LAYER_SOURCE, 'utf-8');
    main = await readFile(MAIN_SIDECAR_SOURCE, 'utf-8');
    memoryCapability = await readFile(CAPABILITY_FILE, 'utf-8');
    outboxRotation = await readFile(OUTBOX_ROTATION_SOURCE, 'utf-8');
    reintent = await readFile(REINTENT_SOURCE, 'utf-8');
  } catch (error) {
    errors.push(`C2 模块化守卫无法读取源码：${error?.message ?? error}`);
    return;
  }
  const outboxModuleTexts = {};
  for (const file of await listSourceFiles(OUTBOX_DIR)) {
    outboxModuleTexts[relativeId(ROOT, file)] = await readFile(file, 'utf-8');
  }
  errors.push(...checkC2ModularityTexts({
    localLayer,
    main,
    memoryCapability,
    outboxRotation,
    reintent,
    outboxModuleTexts,
  }));
}

/** @returns {Promise<string[]>} 架构违规列表；空数组表示通过。 */
export async function checkArchitecture() {
  const errors = [];
  await checkCore(errors);
  await checkRuntime(errors);
  await checkSidecar(errors);
  await checkMemoryCapabilityWritePath(errors);
  await checkCapabilityRouteSurface(errors);
  await checkSidecarRouteSurface(errors);
  await checkTaskSurface(errors);
  await checkAdminMemoryReadPath(errors);
  await checkLegacyRuntimePath(errors);
  await checkC2Modularity(errors);
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const errors = await checkArchitecture();
  if (errors.length > 0) {
    console.error('[check-architecture] 发现架构违规：');
    for (const error of errors) console.error(`  - ${error}`);
    process.exitCode = 1;
  } else {
    console.error('[check-architecture] OK：core 无 runtime/inference 反向依赖，旧 /runtime/v1 已退场');
  }
}
