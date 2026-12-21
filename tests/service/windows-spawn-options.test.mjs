// #417：Windows 服务子进程必须隐藏控制台窗口；Console 显式刷新/动作失效锚点。
import { describe, it, expect } from '@jest/globals';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('Windows 子进程 windowsHide 守卫（#417）', () => {
  it('service manager 的同步子进程调用都带 windowsHide: true', async () => {
    const source = await readFile(join(root, 'packages', 'service', 'src', 'manager.ts'), 'utf-8');
    const callSites = [...source.matchAll(/\b(?:spawnSync|execFileSync)\(/g)];
    expect(callSites.length).toBeGreaterThanOrEqual(2);
    for (const match of callSites) {
      const call = source.slice(match.index, match.index + 260);
      expect(call).toMatch(/windowsHide:\s*true/);
    }
    // 明确锚定默认 runner 与 build-sha git 兜底，防止后续重构绕开。
    expect(source).toMatch(/spawnSync\(cmd, \[\.\.\.args\], \{ encoding: 'utf-8', windowsHide: true \}\)/);
    expect(source).toMatch(/execFileSync\('git', \['rev-parse', 'HEAD'\], \{ cwd, stdio: \['ignore', 'pipe', 'ignore'\], windowsHide: true \}\)/);
  });

  it('Console 服务重检绕过缓存；serve 安装/卸载动作会失效缓存', async () => {
    const consoleJs = await readFile(join(root, 'packages', 'console', 'console.js'), 'utf-8');
    expect(consoleJs).toContain("api('/admin/api/service?refresh=1')");
    const serve = await readFile(join(root, 'packages', 'mcp', 'src', 'serve.mjs'), 'utf-8');
    expect(serve).toMatch(/invalidateServiceStatusCache\(\)/);
    expect(serve.split('invalidateServiceStatusCache()').length - 1).toBeGreaterThanOrEqual(4);
  });
});
