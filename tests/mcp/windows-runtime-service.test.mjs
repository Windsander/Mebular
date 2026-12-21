// #416：runtime-service 对 Windows 注册失败/启动失败/UTF-16 回滚的处理。
import { describe, it, expect, afterEach } from '@jest/globals';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installRuntimeService } from '../../packages/mcp/src/runtime-service.mjs';

const tempDirs = [];
async function tempDir(prefix = 'win-rt-svc-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop(), { recursive: true, force: true });
});

describe('installRuntimeService Windows 语义（#416）', () => {
  it('注册成功但启动失败：不回滚删除已注册任务，返回 service_start_failed', async () => {
    const root = await tempDir('win-rt-root-');
    const home = await tempDir('win-rt-home-');
    const serviceHome = await tempDir('win-rt-unit-');
    const cliPath = join(root, 'mebular.mjs');
    await writeFile(cliPath, '// fake cli\n', 'utf-8');
    let installCalls = 0;
    const serviceLib = {
      serviceStatus: () => ({
        ok: true,
        installed: false,
        registered: false,
        running: false,
        registration: { mechanism: 'scheduled-task', verified: false },
        label: null,
        autostart: true,
        foreign: false,
        unitPath: join(serviceHome, '.mebular', 'services', 'tasks', 'mebular-serve.xml'),
      }),
      installService: (_descriptor, _options) => {
        installCalls += 1;
        return {
          ok: true,
          registered: true,
          started: false,
          startError: '启动校验超时：未见新的新鲜心跳',
          unitPath: join(serviceHome, '.mebular', 'services', 'tasks', 'mebular-serve.xml'),
          manifestPath: join(serviceHome, '.mebular', 'services', 'mebular-serve.json'),
          autostart: true,
        };
      },
      restartService: () => ({ ok: true }),
    };
    const result = await installRuntimeService({
      root,
      home,
      serviceHome,
      platform: 'win32',
      serviceLib,
      fallbackProvider: {
        path: cliPath,
        kind: 'cli',
        owner: 'cli',
        version: '0.3.9',
        execPath: process.execPath,
      },
    });
    expect(installCalls).toBe(1);
    expect(result).toMatchObject({
      ok: false,
      reason: 'service_start_failed',
      registered: true,
      installed: true,
      started: false,
      restored: false,
    });
    expect(result.message).toContain('启动校验超时');
  });

  it('注册失败：不写 manifest；回滚保留旧 XML 的原始 UTF-16LE BOM 字节', async () => {
    const root = await tempDir('win-rt-root-');
    const home = await tempDir('win-rt-home-');
    const serviceHome = await tempDir('win-rt-unit-');
    const cliPath = join(root, 'mebular.mjs');
    await writeFile(cliPath, '// fake cli\n', 'utf-8');
    const unitPath = join(serviceHome, '.mebular', 'services', 'tasks', 'mebular-serve.xml');
    await mkdir(join(serviceHome, '.mebular', 'services', 'tasks'), { recursive: true });
    const oldXml = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<?xml version="1.0" encoding="UTF-16"?><old/>', 'utf16le')]);
    await writeFile(unitPath, oldXml);
    const serviceLib = {
      serviceStatus: () => ({
        ok: true,
        installed: true,
        registered: true,
        running: false,
        registration: { mechanism: 'scheduled-task', verified: true },
        label: 'com.mebular.mebular-serve.test',
        autostart: true,
        foreign: false,
        unitPath,
      }),
      installService: () => {
        // 模拟失败安装覆盖 XML（旧实现会按 UTF-8 读回滚，损坏 UTF-16 编码）。
        writeFileSync(unitPath, Buffer.from('corrupted', 'utf-8'));
        return {
          ok: false,
          registered: false,
          started: false,
          error: 'task_register_failed',
          startError: 'ERROR: Access is denied.',
          unitPath,
          manifestPath: join(serviceHome, '.mebular', 'services', 'mebular-serve.json'),
          autostart: true,
        };
      },
    };
    const result = await installRuntimeService({
      root,
      home,
      serviceHome,
      platform: 'win32',
      serviceLib,
      fallbackProvider: {
        path: cliPath,
        kind: 'cli',
        owner: 'cli',
        version: '0.3.9',
        execPath: process.execPath,
      },
    });
    expect(result).toMatchObject({ ok: false, reason: 'service_install_failed' });
    expect(result.restored).toBe(true);
    expect(await readFile(unitPath)).toEqual(oldXml);
    expect(existsSync(join(serviceHome, '.mebular', 'services', 'mebular-serve.json'))).toBe(false);
  });
});
