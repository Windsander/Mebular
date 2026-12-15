// 0.3.2 WS2/WS3：平台 adapter（dsh / opencode / claude-code）契约测试。
//
// 全部使用 `process.execPath` + fixture JS，不依赖本机真实 CLI；覆盖：
// - DSH 默认 stdin / 可选 arg / 非 0 / timeout / health 缺失；
// - OpenCode `run` 与 Claude Code `-p` 的 argv 形状；
// - config 接受新 kind（不要求 command）且继续拒绝未知 kind；
// - registry 映射到正确 executor/descriptor，能力卡只暴露安全数值。

import { describe, it, expect, afterEach } from '@jest/globals';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ClaudeCodeAgent,
  DshHeadlessAgent,
  OpenCodeAgent,
  buildRegistry,
  compileCapabilityCards,
  findResumeArg,
  reduceTaskEvents,
  validateFleetConfig,
  type TaskState,
} from '../../packages/fleet/src/index.js';
import { mkEvent } from './helpers.js';
import { useHeavyTimeout } from '../helpers/timeouts.js';
import { PlatformCliAdapter, probeCliVersion } from '../../packages/fleet/src/runtime/platform-cli.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();
useHeavyTimeout();

const FIXTURE = join(process.cwd(), 'tests/fleet/fixtures/fake-platform-cli.mjs');

/** 唯一 taskId，避免测试间执行记录/缓存相互影响。 */
let sequence = 0;
function task(intent: string): TaskState {
  sequence += 1;
  return reduceTaskEvents([
    mkEvent('created', `platform-${sequence}`, {
      to: { device: 'device-B', agent: 'worker' },
      intent,
      trace: { chain: [] },
    }),
  ])!;
}

function baseConfig() {
  return {
    v: 1,
    device: 'device-A',
    dir: '/tmp/fleet',
    storagePath: '/tmp/fleet/store.jsonl',
    masterKeyFile: '/tmp/fleet/master-key.json',
    namespace: 'tasks',
    listen: '/ip4/127.0.0.1/tcp/0',
    peers: [],
  };
}

describe('DSH headless adapter', () => {
  it('descriptor：kind=dsh / CLI / 可取消 / 默认 stdin', () => {
    const agent = new DshHeadlessAgent({ dshPath: process.execPath });
    expect(agent.descriptor).toMatchObject({
      kind: 'dsh',
      executionMode: 'cli',
      supportsCancel: true,
      promptMode: 'stdin',
      sessionMode: 'fresh',
    });
  });

  it('默认 stdin：prompt 写入 stdin，固定 --profile headless', async () => {
    const outcome = await new DshHeadlessAgent({
      dshPath: process.execPath,
      baseArgs: [FIXTURE],
    }).execute(task('hello via stdin'));
    expect(outcome.ok).toBe(true);
    expect(outcome.resultRef).toBe('IN:hello via stdin');
  });

  it('arg 模式：prompt 作为最后一个参数，且固定 --profile headless', async () => {
    const prompt = 'arg prompt with spaces';
    const outcome = await new DshHeadlessAgent({
      dshPath: process.execPath,
      baseArgs: [FIXTURE, '--mode', 'args'],
      promptMode: 'arg',
    }).execute(task(prompt));
    expect(outcome.ok).toBe(true);
    const argv = JSON.parse(outcome.resultRef!) as string[];
    expect(argv).toEqual(['--mode', 'args', '--profile', 'headless', prompt]);
    expect(findResumeArg(argv)).toBeUndefined();
  });

  it('非 0 退出：EXIT_<code> + stderr 尾巴', async () => {
    const outcome = await new DshHeadlessAgent({
      dshPath: process.execPath,
      baseArgs: [FIXTURE, '--mode', 'fail', '--exit', '4', '--stderr', 'dsh failed'],
    }).execute(task('fail'));
    expect(outcome).toEqual({ ok: false, reason: 'EXIT_4: dsh failed' });
  });

  it('timeout：归一为 TIMEOUT', async () => {
    const outcome = await new DshHeadlessAgent({
      dshPath: process.execPath,
      baseArgs: [FIXTURE, '--mode', 'sleep', '--sleep', '5000'],
      timeoutMs: 80,
    }).execute(task('slow'));
    expect(outcome).toEqual({ ok: false, reason: 'TIMEOUT after 80ms' });
  });

  it('health：命令缺失 → unavailable，且详情不含 env/token', async () => {
    const missing = join(tmpdir(), `fleet-missing-dsh-${process.pid}`, 'dsh');
    const health = await new DshHeadlessAgent({ dshPath: missing }).health(500);
    expect(health.status).toBe('unavailable');
    expect(health.detail).toContain('not found');
    expect(health.detail).not.toContain('TOKEN');
    expect(health.detail).not.toContain('API_KEY');
  });
});

describe('OpenCode adapter', () => {
  it('descriptor：kind=opencode / CLI / 默认 arg', () => {
    const agent = new OpenCodeAgent({ opencodePath: process.execPath });
    expect(agent.descriptor).toMatchObject({
      kind: 'opencode',
      executionMode: 'cli',
      supportsCancel: true,
      promptMode: 'arg',
      sessionMode: 'fresh',
    });
  });

  it('入口为 opencode run <prompt>，且 argv 不含 resume 参数', async () => {
    const prompt = 'opencode prompt';
    const outcome = await new OpenCodeAgent({
      opencodePath: process.execPath,
      baseArgs: [FIXTURE, '--mode', 'args'],
    }).execute(task(prompt));
    expect(outcome.ok).toBe(true);
    const argv = JSON.parse(outcome.resultRef!) as string[];
    expect(argv).toEqual(['--mode', 'args', 'run', prompt]);
    expect(findResumeArg(argv)).toBeUndefined();
  });
});

describe('Claude Code adapter', () => {
  it('descriptor：kind=claude-code / CLI / 默认 arg', () => {
    const agent = new ClaudeCodeAgent({ claudePath: process.execPath });
    expect(agent.descriptor).toMatchObject({
      kind: 'claude-code',
      executionMode: 'cli',
      supportsCancel: true,
      promptMode: 'arg',
      sessionMode: 'fresh',
    });
  });

  it('入口为 claude -p <prompt>，且 argv 不含 resume 参数', async () => {
    const prompt = 'claude prompt';
    const outcome = await new ClaudeCodeAgent({
      claudePath: process.execPath,
      baseArgs: [FIXTURE, '--mode', 'args'],
    }).execute(task(prompt));
    expect(outcome.ok).toBe(true);
    const argv = JSON.parse(outcome.resultRef!) as string[];
    expect(argv).toEqual(['--mode', 'args', '-p', prompt]);
    expect(findResumeArg(argv)).toBeUndefined();
  });
});

const probeDirs: string[] = [];
afterEach(async () => {
  await Promise.all(probeDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function writeProbeScript(body: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-probe-'));
  probeDirs.push(dir);
  const file = join(dir, 'probe');
  await writeFile(file, `#!/bin/sh\n${body}\n`, 'utf-8');
  await chmod(file, 0o755);
  return file;
}

const itPosix = process.platform === 'win32' ? it.skip : it;

describe('PlatformCliAdapter / probeCliVersion', () => {
  it('无 optional baseArgs/fixedArgs 时默认 arg，且 descriptor 只暴露安全元数据', () => {
    const adapter = new PlatformCliAdapter({ kind: 'probe', command: process.execPath });
    expect(adapter.descriptor).toMatchObject({
      kind: 'probe',
      executionMode: 'cli',
      supportsCancel: true,
      promptMode: 'arg',
      sessionMode: 'fresh',
    });
  });

  itPosix('health：成功版本输出取首行', async () => {
    const command = await writeProbeScript("printf 'fake-probe 1.2.3\\n'");
    const health = await probeCliVersion(command, 2_000);
    expect(health.status).toBe('ok');
    expect(health.detail).toContain('fake-probe 1.2.3');
  });

  itPosix('health：空输出仍为 ok，使用固定兜底文案', async () => {
    const command = await writeProbeScript('exit 0');
    const health = await probeCliVersion(command, 2_000);
    expect(health.status).toBe('ok');
    expect(health.detail).toContain('--version ok');
  });

  itPosix('health：非 0 退出 → unavailable，且不泄露 stderr', async () => {
    const command = await writeProbeScript("printf 'secret-like-stderr\\n' >&2; exit 7");
    // 10s：覆盖并行 coverage worker 下的进程启动抖动；脚本本身立即退出。
    const health = await probeCliVersion(command, 10_000);
    expect(health.status).toBe('unavailable');
    expect(health.detail).toContain('exited 7');
    expect(health.detail).not.toContain('secret-like-stderr');
  });

  itPosix('health：超时 → unavailable', async () => {
    const command = await writeProbeScript('sleep 5');
    const health = await probeCliVersion(command, 80);
    expect(health.status).toBe('unavailable');
    expect(health.detail).toContain('timed out');
  });
});

describe('config / registry / capability card：kind 扩展', () => {
  it('新 kind 不要求 command，合法配置通过校验', () => {
    const errors = validateFleetConfig({
      ...baseConfig(),
      agents: [
        { name: 'd', kind: 'dsh' },
        { name: 'oc', kind: 'opencode' },
        { name: 'cc', kind: 'claude-code' },
      ],
    });
    expect(errors).toEqual([]);
  });

  it('未知 kind 仍被 config 拒绝', () => {
    const errors = validateFleetConfig({ ...baseConfig(), agents: [{ name: 'x', kind: 'nope' }] });
    expect(errors.some((error) => error.includes('agent.kind'))).toBe(true);
  });

  it('registry 映射到正确 executor/descriptor', () => {
    const registry = buildRegistry([
      { name: 'e', kind: 'echo' },
      { name: 'c', kind: 'command', command: process.execPath },
      { name: 'h', kind: 'hermes' },
      { name: 'o', kind: 'openchamber' },
      { name: 'd', kind: 'dsh' },
      { name: 'oc', kind: 'opencode' },
      { name: 'cc', kind: 'claude-code' },
    ]);
    expect(registry.names()).toEqual(['c', 'cc', 'd', 'e', 'h', 'o', 'oc']);
    expect(registry.resolve('d')).toBeInstanceOf(DshHeadlessAgent);
    expect(registry.resolve('oc')).toBeInstanceOf(OpenCodeAgent);
    expect(registry.resolve('cc')).toBeInstanceOf(ClaudeCodeAgent);
    expect(registry.descriptorOf('d')).toMatchObject({ kind: 'dsh', executionMode: 'cli', supportsCancel: true, sessionMode: 'fresh' });
    expect(registry.descriptorOf('oc')).toMatchObject({ kind: 'opencode', executionMode: 'cli', supportsCancel: true, sessionMode: 'fresh' });
    expect(registry.descriptorOf('cc')).toMatchObject({ kind: 'claude-code', executionMode: 'cli', supportsCancel: true, sessionMode: 'fresh' });
  });

  it('能力卡对长跑平台 kind 使用安全默认超时，不包含 command/env', () => {
    const config = {
      ...baseConfig(),
      agents: [
        { name: 'd', kind: 'dsh' as const },
        { name: 'oc', kind: 'opencode' as const },
        { name: 'cc', kind: 'claude-code' as const },
        { name: 'o', kind: 'openchamber' as const },
      ],
    };
    const cards = compileCapabilityCards({ config, now: 1_700_000_000_000 });
    expect(cards.map((card) => card.limits.timeoutMs)).toEqual([600_000, 600_000, 600_000, 600_000]);
    const serialized = JSON.stringify(cards);
    expect(serialized).not.toContain('"command"');
    expect(serialized).not.toContain('"env"');
  });
});
