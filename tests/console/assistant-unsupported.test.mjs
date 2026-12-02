// Host 兼容性门 UI：OpenCode < 2.2.0 必须显示「自动记忆不可用 · 需升级」，
// 绝不能把服务端 connected 投影成绿色「已接入 ✓」。

import { describe, it, expect } from '@jest/globals';
import { projectAssistantStatus, reconcileAssistantUi } from '../../packages/console/assistant-status.js';
import { assistantsPanelHtml, normalizeClient } from '../../packages/console/assistants.js';

function client(overrides = {}) {
  return {
    id: 'opencode',
    name: 'OpenCode',
    state: 'unsupported',
    installed: true,
    connected: false,
    automaticMemory: false,
    requiredVersion: '2.2.0',
    hostVersion: '2.0.29',
    compatibility: {
      supported: false,
      hostVersion: '2.0.29',
      requiredVersion: '2.2.0',
      automaticMemory: false,
      actionHint: 'upgrade_opencode',
      reason: 'opencode_version_unsupported',
    },
    ...overrides,
  };
}

describe('assistant status · host compatibility', () => {
  it('unsupported OpenCode 2.0.29 → 黄色「需升级」，不是 connected', () => {
    const status = projectAssistantStatus(client());
    expect(status.key).toBe('unsupported');
    expect(status.tone).toBe('todo');
    expect(status.labelKey).toBe('assistants.status.unsupported');

    // 即使上游错误地给出 connected:true，兼容性门也必须压过它。
    const forced = projectAssistantStatus(client({ state: 'unsupported', connected: true }));
    expect(forced.key).toBe('unsupported');
  });

  it('normalizeClient 透传结构化兼容字段', () => {
    const normalized = normalizeClient(client());
    expect(normalized.compatibility).toMatchObject({ supported: false, hostVersion: '2.0.29' });
    expect(normalized.automaticMemory).toBe(false);
    expect(normalized.requiredVersion).toBe('2.2.0');
    expect(normalized.hostVersion).toBe('2.0.29');
    expect(normalized.actionHint).toBe('upgrade_opencode');
  });

  it('面板渲染：显示原因与版本，不出现「已接入 ✓」/「接入」动作', () => {
    const html = assistantsPanelHtml({ clients: [client()] });
    expect(html).toContain('自动记忆不可用');
    expect(html).toContain('2.2.0');
    expect(html).toContain('2.0.29');
    expect(html).not.toContain('已接入 ✓');
    expect(html).not.toContain('data-cli-action="connect"');
    expect(html).toContain('data-cli-action="recheck"');
  });

  it('stale verify 残留：unsupported 行不得再渲染「验证通过，已接入」并清理映射', () => {
    // 上游 verify 结果仍写着 connected；状态投影和行渲染都必须压过它。
    expect(projectAssistantStatus(client(), { verifyState: 'connected', reloadHint: true }).key).toBe('unsupported');
    const html = assistantsPanelHtml({
      clients: [client()],
      ui: { clientVerify: { opencode: { state: 'connected', steps: [] } } },
    });
    expect(html).not.toContain('验证通过，已接入');

    const maps = {
      reloadHints: { opencode: true },
      verifyStates: { opencode: { state: 'connected' } },
      failed: { opencode: { kind: 'verify', at: Date.now() } },
      busy: { opencode: 'verify' },
    };
    expect(reconcileAssistantUi(client(), maps)).toBe(true);
    expect(maps).toEqual({ reloadHints: {}, verifyStates: {}, failed: {}, busy: {} });
  });

  it('版本未知（超时/无输出）→ compatibility-unknown，不得显示已接入', () => {
    const unknown = client({
      state: 'compatibility-unknown',
      connected: false,
      automaticMemory: null,
      hostVersion: null,
      compatibility: {
        supported: null,
        hostVersion: null,
        requiredVersion: '2.2.0',
        automaticMemory: null,
        actionHint: 'verify_host_version',
        reason: 'opencode_version_unknown',
      },
    });
    const status = projectAssistantStatus(unknown);
    expect(status.key).toBe('compatibility-unknown');
    expect(status.tone).toBe('todo');

    const html = assistantsPanelHtml({ clients: [unknown] });
    expect(html).toContain('无法确认');
    expect(html).not.toContain('已接入 ✓');
    expect(html).not.toContain('data-cli-action="connect"');
    expect(html).toContain('data-cli-action="recheck"');

    const maps = { verifyStates: { opencode: { state: 'connected' } }, failed: {}, busy: {}, reloadHints: {} };
    reconcileAssistantUi(unknown, maps);
    expect(maps.verifyStates).toEqual({});
  });

  it('>= 2.2.0 supported 对照：仍显示「已接入 ✓」', () => {
    const ok = client({
      state: 'connected',
      connected: true,
      automaticMemory: true,
      hostVersion: '2.2.0',
      compatibility: {
        supported: true,
        hostVersion: '2.2.0',
        requiredVersion: '2.2.0',
        automaticMemory: true,
      },
    });
    const status = projectAssistantStatus(ok);
    expect(status.key).toBe('connected');
    expect(status.tone).toBe('ok');
    const html = assistantsPanelHtml({ clients: [ok] });
    expect(html).toContain('已接入 ✓');
    expect(html).not.toContain('自动记忆不可用');
  });
});
