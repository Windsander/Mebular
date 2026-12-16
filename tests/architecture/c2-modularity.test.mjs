// R0/R-A/R-B 模块化 Characterization + 架构守卫测试。
//
// - 固定 local-layer / main 运行时导出面（与 base ebd72b0a 一致）；
// - BoundedOutbox public surface 快照来自 base 的 public 成员（private 内部原语不得泄露）；
// - 证明 C2 新逻辑写入 local-layer.ts / main.ts / memory-capability.mjs 会被守卫拒绝；
// - 证明 local-layer 循环依赖守卫覆盖多名称/别名/双引号/省略扩展名/side-effect/dynamic/export-from
//   且不误报合法 type-only import；
// - 与 `npm run check:architecture` 共用 checkC2ModularityTexts。

import { describe, it, expect } from '@jest/globals';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkC2ModularityTexts } from '../../scripts/check-architecture.mjs';
import * as localLayer from '../../packages/memory-runtime/src/sidecar/local-layer.js';
import * as sidecarMain from '../../packages/memory-runtime/src/sidecar/main.js';

const ROOT = process.cwd();
const LOCAL_LAYER_SOURCE = join(ROOT, 'packages', 'memory-runtime', 'src', 'sidecar', 'local-layer.ts');
const MAIN_SOURCE = join(ROOT, 'packages', 'memory-runtime', 'src', 'sidecar', 'main.ts');
const CAPABILITY_SOURCE = join(ROOT, 'packages', 'mcp', 'src', 'memory-capability.mjs');
const OUTBOX_ROTATION_SOURCE = join(ROOT, 'packages', 'memory-runtime', 'src', 'sidecar', 'outbox-rotation.ts');
const REINTENT_SOURCE = join(ROOT, 'packages', 'memory-runtime', 'src', 'sidecar', 'outbox', 'reintent.ts');

// base ebd72b0a BoundedOutbox public surface（属性/getter/公共方法；不含 private）。
const BASE_BOUNDED_OUTBOX_PUBLIC_SURFACE = [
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
].sort();
const BASE_BOUNDED_OUTBOX_PRIVATE_PRIMITIVES = [
  'completeReplayUnlocked', 'withLineageLock', 'withLineageLocks', 'acquireRotationLock',
  'releaseRotationLock', 'refreshRotationLock', 'recoverRotationsUnderMutationLock',
  'recoverReplacementsUnlocked', 'recoverRevivalIntentsUnlocked', 'enforceSingleExecutableLeaf',
  'normalizeLineagesUnlocked', 'acquireReclaimGuard', 'releaseReclaimGuard',
];

async function actualInputs() {
  const [localLayerText, mainText, memoryCapability, outboxRotation, reintent] = await Promise.all([
    readFile(LOCAL_LAYER_SOURCE, 'utf-8'),
    readFile(MAIN_SOURCE, 'utf-8'),
    readFile(CAPABILITY_SOURCE, 'utf-8'),
    readFile(OUTBOX_ROTATION_SOURCE, 'utf-8'),
    readFile(REINTENT_SOURCE, 'utf-8'),
  ]);
  return { localLayer: localLayerText, main: mainText, memoryCapability, outboxRotation, reintent };
}

function boundedOutboxVisibility(source) {
  const start = source.indexOf('export class BoundedOutbox');
  const end = source.indexOf('export class JsonCache', start + 1);
  const block = source.slice(start, end);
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

const runtimeExportNames = (module) => Object.keys(module)
  .filter((name) => name !== '__esModule' && name !== 'default' && name !== 'module.exports')
  .sort();

describe('C2 前置导出面快照', () => {
  it('local-layer.ts 运行时导出保持兼容 barrel 基线', () => {
    expect(runtimeExportNames(localLayer)).toEqual([
      'BoundedOutbox',
      'JsonCache',
      'LOCAL_MAINTENANCE_INTERVAL_MS',
      'LocalLayerError',
      'OUTBOX_DEAD_RETENTION_DAYS',
      'OUTBOX_MAX_QUEUE_MS',
      'OUTBOX_REPLAY_LEASE_MS',
      'SidecarLocalLayer',
      'ensureSidecarDirectories',
      'projectOutboxLineages',
    ]);
  });

  it('main.ts 运行时导出保持兼容入口基线', () => {
    expect(runtimeExportNames(sidecarMain)).toEqual([
      'SidecarStartupError',
      'getSidecarStatus',
      'getSidecarVersion',
      'isSidecarProcessAlive',
      'main',
      'startSidecar',
    ]);
  });

  it('BoundedOutbox public surface 与 base ebd72b0a 精确一致，内部原语保持 private', async () => {
    const { localLayer: source } = await actualInputs();
    const { publicNames, privateNames } = boundedOutboxVisibility(source);
    expect([...publicNames].sort()).toEqual(BASE_BOUNDED_OUTBOX_PUBLIC_SURFACE);
    for (const primitive of BASE_BOUNDED_OUTBOX_PRIVATE_PRIMITIVES) {
      expect(publicNames.has(primitive)).toBe(false);
      expect(privateNames.has(primitive)).toBe(true);
    }
  });

  it('构建产物 local-layer.d.ts 不泄露内部锁/原语为 public API', async () => {
    const dtsPath = join(ROOT, 'packages', 'memory-runtime', 'dist', 'sidecar', 'local-layer.d.ts');
    if (!existsSync(dtsPath)) return;
    const dts = await readFile(dtsPath, 'utf-8');
    const start = dts.indexOf('export declare class BoundedOutbox');
    const end = dts.indexOf('export declare class JsonCache', start + 1);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const block = dts.slice(start, end);
    for (const primitive of BASE_BOUNDED_OUTBOX_PRIVATE_PRIMITIVES) {
      expect(block).toMatch(new RegExp(`private ${primitive};`));
      expect(block).not.toMatch(new RegExp(`^\\s*${primitive}\\(`, 'm'));
    }
    expect(dts).not.toContain('class OutboxHost');
  });

  it('BoundedOutbox 公共兼容方法保持可用（base public 成员）', () => {
    for (const method of [
      'init',
      'enqueue',
      'replaceWithRetryChild',
      'rotateLineage',
      'recoverRotations',
      'normalizeLineages',
      'acquireReplayLease',
      'renewReplayLease',
      'completeReplay',
      'markCommitted',
      'markNeedsFinalize',
      'clearFinalizeMarker',
      'listNeedsFinalize',
      'linkExtraction',
      'recordAttempt',
      'deadLetter',
      'cleanupDead',
      'cleanup',
      'cleanupDependencies',
      'withLeasedStagingProtected',
      'resolveAmbiguousNotCommitted',
      'registerReader',
      'heartbeatReader',
      'unregisterReader',
      'listReaders',
      'armRotation',
      'quiesceReadersAndArmRotation',
      'rotationStatus',
    ]) {
      expect(BASE_BOUNDED_OUTBOX_PUBLIC_SURFACE).toContain(method);
      expect(typeof localLayer.BoundedOutbox.prototype[method]).toBe('function');
    }
  });
});

describe('C2 模块化架构守卫有效性', () => {
  it('当前仓库源码通过守卫', async () => {
    expect(checkC2ModularityTexts(await actualInputs())).toEqual([]);
  });

  it('禁止 C2 逻辑直接写入 local-layer.ts / 泄露 BoundedOutbox 内部原语', async () => {
    const base = await actualInputs();
    const withTopLevelFn = checkC2ModularityTexts({
      ...base,
      localLayer: `${base.localLayer}\nexport async function recoverReintents() { return []; }\n`,
    });
    expect(withTopLevelFn.some((error) => error.includes('local-layer.ts') && error.includes('顶层 outbox 函数'))).toBe(true);

    const boundedStart = base.localLayer.indexOf('export class BoundedOutbox');
    const injectedAt = base.localLayer.indexOf('\n', boundedStart);
    const withInlineBody = checkC2ModularityTexts({
      ...base,
      localLayer: `${base.localLayer.slice(0, injectedAt)}
  async reconcileInline() { if (this.recoveryBlockedFlag) { await this.init(); } }
${base.localLayer.slice(injectedAt)}`,
    });
    expect(withInlineBody.some((error) => error.includes('BoundedOutbox 组合根不得包含业务实现'))).toBe(true);
    expect(withInlineBody.some((error) => error.includes('不得新增/泄露 public 成员 reconcileInline'))).toBe(true);

    const leakedPrimitive = checkC2ModularityTexts({
      ...base,
      localLayer: base.localLayer.replace(
        '  private async completeReplayUnlocked(',
        '  async completeReplayUnlocked(',
      ),
    });
    expect(leakedPrimitive.some((error) => error.includes('不得新增/泄露 public 成员 completeReplayUnlocked'))).toBe(true);
    expect(leakedPrimitive.some((error) => error.includes('内部原语 completeReplayUnlocked 不得变为 public'))).toBe(true);
  });

  it('禁止向 JsonCache / SidecarLocalLayer 新增方法', async () => {
    const base = await actualInputs();
    const jsonStart = base.localLayer.indexOf('export class JsonCache');
    const localStart = base.localLayer.indexOf('export class SidecarLocalLayer');
    const withJsonMethod = base.localLayer.slice(0, jsonStart)
      + base.localLayer.slice(jsonStart, localStart).replace(
        '\n  async init(): Promise<void> {',
        '\n  async reconcileLocal(): Promise<void> {}\n\n  async init(): Promise<void> {',
      )
      + base.localLayer.slice(localStart);
    const jsonErrors = checkC2ModularityTexts({ ...base, localLayer: withJsonMethod });
    expect(jsonErrors.some((error) => error.includes('JsonCache 不得新增方法 reconcileLocal'))).toBe(true);

    const withLocalMethod = base.localLayer.slice(0, localStart)
      + base.localLayer.slice(localStart).replace(
        '\n  async init(): Promise<void> {',
        '\n  async reconcileLocal(): Promise<void> {}\n\n  async init(): Promise<void> {',
      );
    const localErrors = checkC2ModularityTexts({ ...base, localLayer: withLocalMethod });
    expect(localErrors.some((error) => error.includes('SidecarLocalLayer 不得新增方法 reconcileLocal'))).toBe(true);

    // 既有方法体注入 C2/reintent 调用（不新增方法名）也必须被拒绝。
    const retryStart = base.localLayer.indexOf('  async retryBlockedRecovery(): Promise<boolean> {');
    expect(retryStart).toBeGreaterThan(-1);
    const retryBodyStart = base.localLayer.indexOf('{', retryStart);
    const injectedRetry = `${base.localLayer.slice(0, retryBodyStart + 1)}
    await recoverReintentsUnderMutationLock(this.outbox, this.now());${base.localLayer.slice(retryBodyStart + 1)}`;
    const retryErrors = checkC2ModularityTexts({ ...base, localLayer: injectedRetry });
    expect(retryErrors.some((error) => error.includes('local-layer.ts') && error.includes('C2 逻辑符号'))).toBe(true);

    const injectedImport = `import { recoverReintentsUnderMutationLock } from './outbox/reintent.js';\n${base.localLayer}`;
    const importErrors = checkC2ModularityTexts({ ...base, localLayer: injectedImport });
    expect(importErrors.some((error) => error.includes('local-layer.ts') && error.includes('import C2 模块'))).toBe(true);
  });

  it('禁止 C2/runtime 逻辑直接写入 main.ts（含塞入既有允许函数体）', async () => {
    const base = await actualInputs();
    const withNewFunction = checkC2ModularityTexts({
      ...base,
      main: `${base.main}\nexport async function probeReconcile() { const server = new SettlementRuntime(); return server; }\n`,
    });
    expect(withNewFunction.some((error) => error.includes('main.ts') && error.includes('不得新增顶层函数'))).toBe(true);
    expect(withNewFunction.some((error) => error.includes('main.ts') && error.includes('startup/probe/discovery'))).toBe(true);

    const withBodyStuffing = checkC2ModularityTexts({
      ...base,
      main: base.main.replace(
        'handle = await startSidecarProcess({ ...options, startedAt });',
        'await writeDiscovery(handle?.discovery as any);\n    handle = await startSidecarProcess({ ...options, startedAt });',
      ),
    });
    expect(withBodyStuffing.some((error) => error.includes('main.ts') && error.includes('startup/probe/discovery'))).toBe(true);

    const withReintentImport = `import { recoverReintentsUnderMutationLock } from './outbox/reintent.js';\n${base.main}`;
    const withReintentCall = base.main.replace(
      'handle = await startSidecarProcess({ ...options, startedAt });',
      'await recoverReintentsUnderMutationLock(handle?.local.outbox as any, Date.now());\n    handle = await startSidecarProcess({ ...options, startedAt });',
    );
    const reintentImportErrors = checkC2ModularityTexts({ ...base, main: withReintentImport });
    expect(reintentImportErrors.some((error) => error.includes('main.ts') && error.includes('import C2 模块'))).toBe(true);
    const reintentCallErrors = checkC2ModularityTexts({ ...base, main: withReintentCall });
    expect(reintentCallErrors.some((error) => error.includes('main.ts') && error.includes('C2 逻辑符号'))).toBe(true);
  });

  it('禁止继续把 C2 新逻辑塞进 memory-capability.mjs', async () => {
    const base = await actualInputs();
    const withC2Class = checkC2ModularityTexts({
      ...base,
      memoryCapability: `${base.memoryCapability}\nclass FactIndex {}\nfunction myReconcileCoordinator() { return null; }\n`,
    });
    expect(withC2Class.some((error) => error.includes('memory-capability.mjs') && error.includes('C2 实现声明'))).toBe(true);

    const withRawProtocol = checkC2ModularityTexts({
      ...base,
      memoryCapability: `${base.memoryCapability}\nconst ledger = 'outbox/reintent';\nconst barrierFile = 'capability-barriers.sqlite';\n`,
    });
    expect(withRawProtocol.some((error) => error.includes('memory-capability.mjs') && error.includes('outbox/reconcile 协议路径'))).toBe(true);

    const baseLines = base.memoryCapability.split('\n').length;
    const withGrowth = checkC2ModularityTexts({
      ...base,
      memoryCapability: `${base.memoryCapability}${'\n// filler'.repeat(baseLines + 200)}`,
    });
    expect(withGrowth.some((error) => error.includes('memory-capability.mjs') && error.includes('薄路由预算'))).toBe(true);
  });

  it('local-layer 循环依赖守卫：合法 type-only import 不误报，绕过面全部拦截', async () => {
    const base = await actualInputs();
    const allowed = [
      "import type { BoundedOutbox } from '../local-layer.js';",
      'import { type BoundedOutbox } from "../local-layer";',
      'import { type BoundedOutbox, type OutboxItem } from "../local-layer";',
      'import type {\n  BoundedOutbox,\n  OutboxItem,\n} from \'../local-layer\';',
      'import { type BoundedOutbox as Host, type OutboxItem as Item } from "../local-layer.js";',
      'export type { BoundedOutbox, OutboxItem } from "../local-layer";',
    ];
    for (const text of allowed) {
      const errors = checkC2ModularityTexts({
        ...base,
        outboxModuleTexts: { 'packages/memory-runtime/src/sidecar/outbox/example.ts': `${text}\n` },
      });
      expect(errors).toEqual([]);
    }
    const disallowed = [
      "import { BoundedOutbox } from '../local-layer.js';",
      `import { BoundedOutbox } from "../local-layer";`,
      "import { type BoundedOutbox, OutboxItem } from '../local-layer.js';",
      "import { BoundedOutbox as Host } from '../local-layer';",
      "import * as LocalLayer from '../local-layer.js';",
      "import '../local-layer';",
      "import '../local-layer.js';",
      "const mod = await import('../local-layer.js');",
      `const mod = await import("../local-layer");`,
      "export { BoundedOutbox } from '../local-layer.js';",
      "export * from '../local-layer';",
      "const mod = require('../local-layer');",
    ];
    for (const text of disallowed) {
      const errors = checkC2ModularityTexts({
        ...base,
        outboxModuleTexts: { 'packages/memory-runtime/src/sidecar/outbox/example.ts': `${text}\n` },
      });
      expect(errors.some((error) => error.includes('example.ts') && error.includes('只能 type-only import local-layer'))).toBe(true);
    }
  });

  it('outbox-rotation.ts 任何对 local-layer 的 import 均报错（含 type/dynamic/双引号）', async () => {
    const base = await actualInputs();
    for (const text of [
      "import type { BoundedOutbox } from '../local-layer.js';",
      'import { X } from "../local-layer";',
      "const x = await import('../local-layer');",
    ]) {
      const errors = checkC2ModularityTexts({ ...base, outboxRotation: `${base.outboxRotation}\n${text}\n` });
      expect(errors.some((error) => error.includes('outbox-rotation.ts 不得 import local-layer'))).toBe(true);
    }
  });
});
