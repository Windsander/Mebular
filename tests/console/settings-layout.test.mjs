// 设置 · 常用最终行结构：重启与向导都有独立入口，更多只承担取消常驻。

import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  restartRowHtml,
  serviceRowHtml,
  statusPillHtml,
  wizardRowHtml,
} from '../../packages/console/assistants.js';

const consoleSource = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'packages', 'console', 'console.js'),
  'utf-8',
);

describe('首屏 · 守护状态条（daemon 与常驻 service 分开）', () => {
  const base = { devices: [], memoryCount: 3 };

  it('App-managed daemon 运行、常驻服务未安装：显示运行中，不显示未运行', () => {
    const html = statusPillHtml({ ...base, service: { registered: false, running: false }, daemonRunning: true });
    expect(html).toContain('运行中 · 临时 / 常驻服务未安装');
    expect(html).not.toContain('<b>未运行</b>');
  });

  it('daemon 运行、常驻服务已安装但未运行：说明常驻服务未运行', () => {
    const html = statusPillHtml({ ...base, service: { registered: true, running: false }, daemonRunning: true });
    expect(html).toContain('运行中 · 临时 / 常驻服务未运行');
    expect(html).not.toContain('<b>未运行</b>');
  });

  it('daemon 与常驻服务都运行：显示常驻', () => {
    const html = statusPillHtml({ ...base, service: { registered: true, running: true }, daemonRunning: true });
    expect(html).toContain('运行中 · 常驻');
  });

  it('daemon 与常驻服务都未运行：才显示未运行', () => {
    const html = statusPillHtml({ ...base, service: { registered: true, running: false }, daemonRunning: false });
    expect(html).toContain('<b>未运行</b>');
  });

  it('旧调用方只给 service 时保持原有语义（运行中临时 / 未运行）', () => {
    expect(statusPillHtml({ ...base, service: { registered: false, running: true } }))
      .toContain('运行中 · 临时 / 常驻服务未安装');
    expect(statusPillHtml({ ...base, service: { registered: false, running: false } }))
      .toContain('<b>未运行</b>');
  });
});

describe('顶栏/状态总览 · 记忆数口径', () => {
  it('读取 overview.status.counts.memoryRecords（与 stats/listRecords 同源），不使用图节点总数 nodeCount', () => {
    expect(consoleSource).toMatch(/function memoryRecordCountOf\(status\) \{[\s\S]*?status\?\.counts\?\.memoryRecords/);
    expect(consoleSource).toMatch(/memoryRecordCountOf\(status\) \?\? '—'/);
    expect(consoleSource).toMatch(/memoryCount: memoryRecordCountOf\(state\.overview\?\.status\)/);
    expect(consoleSource).not.toMatch(/topbar\.memory\.count[^\n]*status\.nodeCount/);
    expect(consoleSource).not.toMatch(/memoryCount:\s*state\.overview\?\.status\?\.nodeCount/);
  });

  it('?mock=1 的 overview.status 带 counts.memoryRecords（与有效演示记忆一致）', () => {
    expect(consoleSource).toMatch(/nodeCount: 128[\s\S]{0,240}counts:\s*\{[\s\S]{0,200}memoryRecords:\s*mockMemoryRecords/);
    expect(consoleSource).toMatch(/const mockMemoryRecords = MOCK_MEMORIES\.filter\(\(m\) => !m\.archived && !m\.deleted\)\.length/);
  });
});

describe('设置 · 本机运行行', () => {
  it('临时运行：保留安装与独立重启，不渲染无动作的更多菜单', () => {
    const service = serviceRowHtml({ registered: false, running: true });
    expect(service).toContain('data-svc-action="install"');
    expect(service).toContain('asst-row settings-resident-row');
    expect(service).toContain('settings-row-status');
    expect(service).toContain('开机自启');
    expect(service).not.toContain('kv-dot');
    expect(service).not.toContain('settings-row-stack');
    expect(service).not.toContain('settings-row-meta');
    expect(service).not.toContain('data-settings-more');
    expect(restartRowHtml()).toContain('class="asst-row settings-restart-row"');
    expect(restartRowHtml()).toContain('data-svc-action="restart"');
  });

  it('已常驻：更多只含取消常驻，重新检测仍在主行', () => {
    const service = serviceRowHtml({ registered: true, running: true });
    expect(service).toContain('data-svc-action="recheck"');
    expect(service).toContain('data-svc-action="uninstall"');
    expect(service).not.toContain('data-svc-action="restart"');
    expect(service).toContain('aria-haspopup="menu"');
  });

  it('重启向导：仅在桌面桥可用时渲染独立行与既有 id/title', () => {
    expect(wizardRowHtml(false)).toBe('');
    const row = wizardRowHtml(true);
    expect(row).toContain('class="asst-row settings-wizard-row"');
    expect(row).toContain('id="settings-open-wizard"');
    expect(row).toContain('title="');
    expect(row).toContain('已有配置');
  });
});
