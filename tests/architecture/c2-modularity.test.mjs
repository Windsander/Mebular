// R0/R-A/R-B 模块化 Characterization + 架构守卫测试。
//
// - 固定 local-layer / main 运行时导出面（与 R-A/R-B 提取前基线一致）；
// - 证明 C2 新逻辑写入 local-layer.ts / main.ts / memory-capability.mjs 会被守卫拒绝；
// - 与 `npm run check:architecture` 共用 checkC2ModularityTexts。

import { describe, it, expect } from '@jest/globals';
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

  it('BoundedOutbox 公共兼容方法保持可用', () => {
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
      'withLineageLock',
      'withLineageLocks',
    ]) {
      expect(typeof localLayer.BoundedOutbox.prototype[method]).toBe('function');
    }
  });
});

describe('C2 模块化架构守卫有效性', () => {
  it('当前仓库源码通过守卫', async () => {
    expect(checkC2ModularityTexts(await actualInputs())).toEqual([]);
  });

  it('禁止 C2 逻辑直接写入 local-layer.ts', async () => {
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
  });

  it('禁止 C2/runtime 逻辑直接写入 main.ts', async () => {
    const base = await actualInputs();
    const withNewFunction = checkC2ModularityTexts({
      ...base,
      main: `${base.main}\nexport async function probeReconcile() { const server = new SettlementRuntime(); return server; }\n`,
    });
    expect(withNewFunction.some((error) => error.includes('main.ts') && error.includes('不得新增顶层函数'))).toBe(true);
    expect(withNewFunction.some((error) => error.includes('main.ts') && error.includes('startup/probe/discovery'))).toBe(true);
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

  it('outbox 模块不得运行时 import local-layer 形成循环依赖', async () => {
    const base = await actualInputs();
    const errors = checkC2ModularityTexts({
      ...base,
      outboxModuleTexts: {
        'packages/memory-runtime/src/sidecar/outbox/replay.ts':
          "import { BoundedOutbox } from '../local-layer.js';\n",
      },
    });
    expect(errors.some((error) => error.includes('只能 type-only import local-layer'))).toBe(true);
  });
});
