// UX-2 · 设置 · Agent 集成专区 + 首屏叠加层（纯字符串构建器，无 DOM 依赖，可单测）。
// 与 console.js 的约定：console.js 负责取数/动作/事件，本模块负责
//   归一化（轮 A 注册表形状优先：state/evidence/hasVerify/activation/kind；旧形状 installed/connected 兜底）、
//   单列表 HTML、行内 verify 步骤、自定义 Agent CRUD 表单、常驻运行行、自动修复行、重启向导行、「需要注意」条目推导。
// 状态词投影唯一真源 = ./assistant-status.js 的 projectAssistantStatus（向导/设置页共用，快照断言守护一致）。
//
// i18n：用户可见文案走 console pack（t）；catalog 未加载（单测 / 静态兜底）时回退本文件的中文字面量。

import { projectAssistantStatus } from './assistant-status.js';
import { t, interpolate, getLocale } from './i18n.mjs';

const esc = (s) => String(s ?? '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#39;');

/** 文案：key 命中 catalog 用译文，否则回退中文兜底（单测无 catalog 时保持原有断言）。 */
const tr = (key, fallback, vars) => (t.has(key) ? t(key, vars) : interpolate(fallback, vars));

const CJK_TEXT = /[\u3400-\u9fff]/;

/** 自动修复失败详情再脱敏（服务端已脱敏；防止未来字段变化把 token/密钥带进 DOM）。 */
const redactRepairText = (value) => String(value ?? '')
  .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 <redacted>')
  .replace(/\b(token|secret|password|passwd|api[-_]?key|authorization)\b\s*[:=]\s*[^\s,;]+/gi, '$1=<redacted>')
  .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-<redacted>');
const isEnglishUi = () => !String(getLocale?.() ?? 'zh-CN').trim().toLowerCase().startsWith('zh');

/**
 * 服务端（@mebular/mcp clients.mjs）的 descriptor 不区分界面语言，部分 name / note /
 * evidence / verify 文案是中文。英文界面不能把这些原文透出去：
 * - 已知稳定字段按 id/name 映射 i18n key；
 * - 未知中文按领域退回英文通用文案（保留路径等非中文值）。
 */
function localizeServerName(client) {
  const name = String(client.name ?? client.id ?? '');
  if (client.id === 'generic' && client.builtin !== false) {
    return tr('assistants.generic.name', name);
  }
  return name;
}

function localizeActivationNote(client) {
  const note = String(client.activation?.note ?? '');
  if (!note || !CJK_TEXT.test(note) || !isEnglishUi()) return note;
  const key = `assistants.activation.${client.id}`;
  return t.has(key) ? t(key) : '';
}

function localizeVerifyLabel(step) {
  const label = String(step.label ?? step.name ?? '');
  if (!isEnglishUi() || !CJK_TEXT.test(label)) return label;
  if (step.name === 'readback') return tr('assistants.verify.step.readback', 'Readback check');
  if (step.name === 'cli') return tr('assistants.verify.step.cli', 'CLI check');
  return tr('assistants.verify.step.generic', 'Step');
}

function localizeServerDetail(raw, fallbackKey = 'assistants.detail.evidenceUnavailable', fallbackText = 'Details unavailable in English') {
  const text = String(raw ?? '');
  if (!isEnglishUi() || !CJK_TEXT.test(text)) return text;
  const notPassed = text.match(/^未通过（rc=(\d+)(?:[,，]\s*tools=(\d+))?）$/);
  if (notPassed) {
    return notPassed[2] === undefined
      ? tr('assistants.verify.detail.notPassed', 'Not passed (rc={rc})', { rc: notPassed[1] })
      : tr('assistants.verify.detail.notPassedTools', 'Not passed (rc={rc}, tools={tools})', { rc: notPassed[1], tools: notPassed[2] });
  }
  const matched = text.match(/^命中\s*(.*)$/);
  if (matched) return tr('assistants.verify.detail.matched', 'Matched {value}', { value: matched[1] });
  if (/^mebular 条目已写入/.test(text)) {
    return tr('assistants.verify.detail.readbackWritten', 'mebular entry written; other keys intact');
  }
  const present = text.match(/^存在[:：]\s*(.+)$/);
  if (present) return tr('assistants.detail.evidencePresent', 'Present: {value}', { value: present[1] });
  const missing = text.match(/^不存在[:：]?\s*(.*)$/);
  if (missing) return tr('assistants.detail.evidenceMissing', 'Missing: {value}', { value: missing[1] });
  const probeError = text.match(/^探测异常[:：]?\s*(.*)$/);
  if (probeError && !CJK_TEXT.test(probeError[1])) {
    return tr('assistants.detail.evidenceProbeError', 'Probe error: {value}', { value: probeError[1] });
  }
  return tr(fallbackKey, fallbackText);
}

/** 归一化客户端条目：轮 A 新形状优先，旧形状推导，未知字段容忍。 */
export function normalizeClient(c = {}) {
  const manual = c.state === 'manual'
    || c.type === 'snippet'
    || c.writer?.strategy === 'manual'
    || Boolean(c.needsManual)
    || c.format === 'generic';
  const installed = c.state
    ? c.state !== 'not-installed' && c.state !== 'detect-failed'
    : Boolean(c.installed);
  const connected = c.state ? c.state === 'connected' : Boolean(c.installed && c.connected);
  const client = {
    id: String(c.id ?? ''),
    name: String(c.name ?? c.id ?? ''),
    custom: (c.kind ?? c.registryKind) === 'custom',
    builtin: (c.kind ?? c.registryKind ?? 'builtin') === 'builtin',
    manual,
    state: c.state ?? null,              // not-installed/not-connected/connected/manual/detect-failed/stale
    installed,
    connected,
    // 陈旧配置（旧 loopback MCP URL）：状态词走「配置已过期 · 请自动修复」，绝不显示绿色已连接。
    stale: c.stale === true || c.landing?.stale === true,
    staleKind: c.staleKind ?? c.landing?.staleKind ?? null,
    staleUrl: c.staleUrl === true || c.landing?.staleUrl === true,
    needsConfirmation: c.needsConfirmation === true || c.landing?.needsConfirmation === true,
    remoteUrl: c.remoteUrl === true || c.landing?.remoteUrl === true,
    staleReason: c.staleReason ?? c.landing?.staleReason ?? null,
    configuredUrl: c.configuredUrl ?? c.landing?.configuredUrl ?? null,
    expectedUrl: c.expectedUrl ?? c.landing?.expectedUrl ?? c.mcpUrl ?? null,
    mcpUrl: c.mcpUrl ?? c.landing?.expectedUrl ?? null,
    evidence: c.evidence ?? null,
    hasVerify: Boolean(c.hasVerify),
    activation: c.activation ?? null,    // { kind: 'hot' | 'user-reload', note? }
    // Host 兼容性门（结构化字段，服务端 clients.mjs 产出）：unsupported 时 UI 必须压过 connected。
    compatibility: c.compatibility ?? null,
    automaticMemory: typeof c.automaticMemory === 'boolean'
      ? c.automaticMemory
      : (c.compatibility?.automaticMemory ?? null),
    requiredVersion: c.requiredVersion ?? c.compatibility?.requiredVersion ?? null,
    hostVersion: c.compatibility?.hostVersion ?? null,
    actionHint: c.actionHint ?? c.compatibility?.actionHint ?? null,
    configPath: c.configPath ?? c.landing?.primaryPath ?? null,
    note: c.note ?? null,
    snippet: c.snippet ?? '',
    skillsDirs: c.skillsDirs ?? [],
    skillsInstalled: Boolean(c.skillsInstalled),
  };
  client.name = localizeServerName(client);
  return client;
}

/** 状态词投影（共享 helper 薄封装；clientRestart 语义 = reloadHint 提示层，不再驱动「待生效」）。 */
export function assistantStatus(client, ui = {}) {
  return projectAssistantStatus(client, {
    busy: ui.clientBusy?.[client.id] ?? null,
    failed: ui.clientFailed?.[client.id] ?? null,
    verifyState: ui.clientVerify?.[client.id]?.state ?? null,
    reloadHint: Boolean(ui.clientRestart?.[client.id]),
  });
}

/** 状态词本地化：key 命中用译文，否则用 assistant-status.js 的中文投影。 */
function statusLabel(status) {
  return status.labelKey ? tr(status.labelKey, status.label) : status.label;
}

/** 排序：需处理优先（未接入/接入失败/验证未过/待生效/检测失败 → 需手动 → 已接入）；未安装单独进底部折叠。 */
export function sortClients(clients) {
  const rank = { 'not-connected': 0, 'connect-failed': 0, 'verify-failed': 0, busy: 0, 'pending-reload': 0, 'detect-failed': 0, 'stale-url': 0, 'needs-confirmation': 0, unsupported: 0, 'compatibility-unknown': 0, manual: 1, connected: 2 };
  const actionable = [], missing = [];
  for (const c of clients) (c.installed ? actionable : missing).push(c);
  actionable.sort((a, b) => (rank[assistantStatus(a).key] ?? 9) - (rank[assistantStatus(b).key] ?? 9));
  return { actionable, missing };
}

/** 行内 verify 步骤（回读校验 → CLI 验证 → 待生效/已接入；失败黄态一行 + 详情含输出）。 */
function verifyBlockHtml(client, verify) {
  if (!verify) return '';
  const steps = Array.isArray(verify.steps) ? verify.steps : [];
  const rows = steps.map((s) => {
    const icon = s.ok ? '✓' : '✗';
    const cls = s.ok ? 'ok' : 'todo';
    const detail = localizeServerDetail(s.detail, 'assistants.verify.detail.unavailable', 'Details unavailable');
    // 验证失败但命令没有 stdout/stderr 时也要给出一行可诊断原因：
    // 否则界面只有“未通过（rc=…）”，用户看不到为什么，验收也无法确认输出区存在。
    const out = typeof s.output === 'string' && s.output.trim().length > 0
      ? `<pre class="connect-diff asst-output" data-asst-output>${esc(s.output)}</pre>`
      : (!s.ok ? `<pre class="connect-diff asst-output" data-asst-output>${esc(tr('assistants.verify.noOutput', '（验证命令没有返回输出；{detail}）', {
        detail: detail || tr('assistants.verify.notPassed', '未通过'),
      }))}</pre>` : '');
    return `<p class="asst-line ${cls}">${icon} ${esc(localizeVerifyLabel(s))}${isEnglishUi() ? ': ' : '：'}${esc(detail)}</p>${out}`;
  }).join('');
  let stateLine = '';
  if (verify.state === 'pending-restart') {
    const note = localizeActivationNote(client);
    stateLine = note
      ? `<p class="asst-line todo">${esc(tr('assistants.verify.pendingWithNote', '已接好——重启 {name} 这个软件后生效（{note}）', { name: client.name, note }))}</p>`
      : `<p class="asst-line todo">${esc(tr('assistants.verify.pending', '已接好——重启 {name} 这个软件后生效', { name: client.name }))}</p>`;
  } else if (verify.state === 'connected') {
    stateLine = `<p class="asst-line ok">${esc(tr('assistants.verify.ok', '验证通过，已接入 ✓'))}</p>`;
  } else if (verify.state === 'verify-failed') {
    stateLine = `<p class="asst-line todo">${esc(tr('assistants.verify.failed', '验证未过：按上面失败步骤处理后可「重新验证」。'))}</p>`;
  }
  return `<div class="asst-verify" data-asst-verify="${esc(client.id)}">${rows}${stateLine}</div>`;
}

function rowHtml(client, ui, status) {
  const id = esc(client.id);
  const msg = localizeServerDetail(ui.clientMsg?.[client.id] ?? '', 'assistants.failed.label', 'Connection failed');
  const diff = ui.clientDiff?.[client.id] ?? '';
  const pending = status.key === 'pending-reload';
  const staleUrl = status.key === 'stale-url';
  const needsConfirmation = status.key === 'needs-confirmation';
  const unsupported = status.key === 'unsupported';
  const compatibilityUnknown = status.key === 'compatibility-unknown';
  const incompatible = unsupported || compatibilityUnknown;
  // 不兼容/无法确认的宿主上，旧的 verify/failed 结果（可能写着「验证通过，已接入」）不得再渲染。
  const verify = incompatible ? null : (ui.clientVerify?.[client.id] ?? null);
  const failed = incompatible ? null : (ui.clientFailed?.[client.id] ?? null);
  let action;
  if (status.key === 'busy') action = `<button class="btn btn-small btn-crt" type="button" disabled>${esc(statusLabel(status))}</button>`;
  else if (incompatible) action = `<button class="btn btn-small btn-crt" type="button" data-cli-action="recheck" data-cli-id="${id}">${esc(tr('assistants.action.recheck', '重新检测'))}</button>
      <button class="btn btn-small" type="button" data-cli-action="details" data-cli-id="${id}">${esc(tr('assistants.action.details', '详情 ›'))}</button>`;
  else if (status.key === 'connected') action = `<button class="btn btn-small" type="button" data-cli-action="details" data-cli-id="${id}">${esc(tr('assistants.action.details', '详情 ›'))}</button>`;
  else if (staleUrl || needsConfirmation) action = `<button class="btn btn-small btn-crt" type="button" data-cli-action="connect" data-cli-id="${id}">${esc(tr('assistants.action.repair', '自动修复'))}</button>\n      <button class="btn btn-small" type="button" data-cli-action="details" data-cli-id="${id}">${esc(tr('assistants.action.details', '详情 ›'))}</button>`;
  else if (status.key === 'manual') action = `<button class="btn btn-small" type="button" data-cli-action="details" data-cli-id="${id}">${esc(tr('assistants.action.snippet', '查看片段 ›'))}</button>`;
  else if (status.key === 'not-installed') action = `<button class="btn btn-small" type="button" data-cli-action="details" data-cli-id="${id}">${esc(tr('assistants.action.install', '怎么装 ›'))}</button>`;
  else if (pending) {
    action = client.hasVerify
      ? `<button class="btn btn-small btn-crt" type="button" data-cli-action="verify-confirm" data-cli-id="${id}">${esc(tr('assistants.action.verifyAfterReload', '我已重载，验证'))}</button>`
      : `<button class="btn btn-small btn-crt" type="button" data-cli-action="recheck" data-cli-id="${id}">${esc(tr('assistants.action.verifyAfterReload', '我已重载，验证'))}</button>`;
  } else if (status.key === 'verify-failed') action = `<button class="btn btn-small btn-crt" type="button" data-cli-action="verify" data-cli-id="${id}">${esc(tr('assistants.action.reverify', '重新验证'))}</button>`;
  else if (status.key === 'connect-failed') action = `<button class="btn btn-small btn-crt" type="button" data-cli-action="connect" data-cli-id="${id}">${esc(tr('assistants.action.retry', '重试'))}</button>\n      <button class="btn btn-small" type="button" data-cli-action="details" data-cli-id="${id}">${esc(tr('assistants.action.details', '详情 ›'))}</button>`;
  else if (status.key === 'detect-failed') action = `<button class="btn btn-small btn-crt" type="button" data-cli-action="recheck" data-cli-id="${id}">${esc(tr('assistants.action.recheck', '重新检测'))}</button>`;
  else action = `<button class="btn btn-small btn-crt" type="button" data-cli-action="connect" data-cli-id="${id}">${esc(tr('assistants.action.connect', '接入'))}</button>\n      <button class="btn btn-small" type="button" data-cli-action="details" data-cli-id="${id}">${esc(tr('assistants.action.details', '详情 ›'))}</button>`;

  // 行内展开（默认收起；有消息/失败/重载提醒/待生效/旧 URL/待确认/验证结果/打开详情时展开）
  const reloadHint = status.reloadHint === true;
  const open = Boolean(msg) || Boolean(failed) || reloadHint || pending || staleUrl || needsConfirmation || incompatible || Boolean(verify) || ui.clientOpen?.[client.id];
  const detailBits = [];
  if (unsupported) {
    detailBits.push(`<p class="asst-line todo">${esc(tr(
      'assistants.unsupported.reason',
      '自动记忆不可用：{name} 需要 OpenCode >= {required}（当前 {current}）。请升级后重新检测。',
      {
        name: client.name,
        required: client.requiredVersion ?? '2.2.0',
        current: client.hostVersion ?? tr('assistants.unsupported.unknownVersion', '未知'),
      },
    ))}</p>`);
  } else if (compatibilityUnknown) {
    detailBits.push(`<p class="asst-line todo">${esc(tr(
      'assistants.compatibilityUnknown.reason',
      '无法确认 {name} 的兼容性（版本探测超时或无输出）。自动记忆可能不可用：请确认 OpenCode >= {required} 后重新检测。',
      {
        name: client.name,
        required: client.requiredVersion ?? '2.2.0',
      },
    ))}</p>`);
  }
  if (staleUrl) {
    detailBits.push(`<p class="asst-line todo">${esc(tr(
      'assistants.staleUrl.reason',
      'MCP 地址已过期：{configured}（当前为 {expected}）',
      { configured: client.configuredUrl ?? '—', expected: client.expectedUrl ?? client.mcpUrl ?? '—' },
    ))}</p>`);
  }
  if (needsConfirmation) {
    detailBits.push(`<p class="asst-line todo">${esc(tr(
      'assistants.remoteUrl.reason',
      '自定义远端 MCP 地址与当前端点不一致：{configured}（当前为 {expected}）；不会自动覆盖，请确认或手动修复。',
      { configured: client.configuredUrl ?? '—', expected: client.expectedUrl ?? client.mcpUrl ?? '—' },
    ))}</p>`);
  }
  // 补丁 3 增补：提示层与状态层分离——「已写入 · 请重载」小字提醒不覆盖「已接入 ✓」
  if (reloadHint && (status.key === 'connected' || pending)) {
    detailBits.push(`<p class="asst-line muted">${esc(tr('assistants.reloadHintPrefix', '已写入 · 重启 {name} 这个软件后生效 · ', { name: client.name }))}<button class="btn btn-small" type="button" data-cli-action="${client.hasVerify ? 'verify-confirm' : 'recheck'}" data-cli-id="${id}">${esc(tr('assistants.action.verifyAfterReload', '我已重载，验证'))}</button></p>`);
  }
  // 补丁 3：接入失败反馈——一行原因（人话/脱敏）+ rolledBack 明示「已自动还原原配置」+ 查看详情（备份/命令摘要）
  if (failed) {
    detailBits.push(`<p class="asst-line todo">${esc(localizeServerDetail(
      failed.reason,
      'assistants.failed.label',
      'Connection failed',
    ) || tr('assistants.failed.label', '接入失败'))}</p>`);
    if (failed.rolledBack) {
      const cmds = Array.isArray(failed.commands) && failed.commands.length > 0
        ? `<br />${esc(tr('assistants.failed.commands', '命令摘要：{commands}', {
          commands: failed.commands
            .map((c) => tr('assistants.failed.commandItem', '{cmd}（rc={code}）', { cmd: c.cmd, code: c.code }))
            .join('；'),
        }))}`
        : '';
      detailBits.push(`<p class="asst-line">${esc(tr('assistants.failed.rolledBack', '已自动还原原配置。备份：{backup}', {
        backup: failed.backupPath ?? '—',
      }))}${cmds}</p>`);
    }
  }
  if (verify) {
    detailBits.push(verifyBlockHtml(client, verify));
  } else if (pending) {
    detailBits.push(`<p class="asst-line todo">${esc(tr('assistants.verify.pending', '已接好——重启 {name} 这个软件后生效', { name: client.name }))}</p>
      <p class="asst-line muted">${tr('assistants.verify.pendingSteps', '① 完全退出该软件（退出进程，不是只关窗口）② 重新打开 ③ 工具列表应出现 <code>mebular</code>。我们不会替你重启它。')}</p>`);
  } else if (msg) {
    detailBits.push(`<p class="asst-line${status.tone === 'todo' ? ' todo' : ''}">${esc(msg)}</p>`);
  }
  if (msg && verify) detailBits.push(`<p class="asst-line">${esc(msg)}</p>`);
  if (diff) detailBits.push(`<pre class="connect-diff" data-cli-diff="${id}">${esc(diff)}</pre>`);
  if (ui.clientOpen?.[client.id] || pending) {
    const bits = [];
    if (client.configPath) bits.push(tr('assistants.detail.criteria', '判据/落面：{path}', { path: `<code>${esc(client.configPath)}</code>` }));
    if (Array.isArray(client.evidence) && client.evidence.length > 0) {
      bits.push(client.evidence
        .map((e) => esc(`${e?.kind ?? ''}: ${localizeServerDetail(e?.detail)}`))
        .join(isEnglishUi() ? '; ' : '；'));
    } else if (client.evidence) {
      bits.push(esc(typeof client.evidence === 'string' ? localizeServerDetail(client.evidence) : JSON.stringify(client.evidence)));
    }
    if (!client.hasVerify && status.key === 'connected') bits.push(esc(tr('assistants.detail.configOnly', '仅配置级验证（该 Agent 未提供验证命令）')));
    const customActions = client.custom
      ? `<button class="btn btn-small" type="button" data-asst-edit="${id}">${esc(tr('assistants.action.edit', '编辑'))}</button>
         <button class="btn btn-small" type="button" data-asst-remove="${id}">${esc(tr('assistants.action.remove', '移除'))}</button>`
      : '';
    detailBits.push(`<div class="asst-detail-panel" data-asst-detail="${id}">
      <p class="muted">${bits.join(' · ') || esc(tr('assistants.detail.none', '（无判据明细）'))}</p>
      <div class="asst-detail-actions">
        ${client.hasVerify ? `<button class="btn btn-small btn-crt" type="button" data-cli-action="verify" data-cli-id="${id}">${esc(tr('assistants.action.verify', '验证'))}</button>` : ''}
        ${client.manual ? '' : `<button class="btn btn-small" type="button" data-cli-action="preview" data-cli-id="${id}">${esc(tr('assistants.action.preview', '查看改动'))}</button>
        <button class="btn btn-small" type="button" data-cli-action="rollback" data-cli-id="${id}">${esc(tr('assistants.action.rollback', '回滚'))}</button>`}
        ${(client.skillsDirs ?? []).length > 0 ? `<button class="btn btn-small" type="button" data-cli-action="skills" data-cli-id="${id}">${esc(tr('assistants.action.skills', '安装 Skill'))}</button>` : ''}
        <button class="btn btn-small" type="button" data-cli-action="copy" data-cli-id="${id}">${esc(tr('assistants.action.copySnippet', '复制片段'))}</button>
        <button class="btn btn-small" type="button" data-cli-action="recheck" data-cli-id="${id}">${esc(tr('assistants.action.recheck', '重新检测'))}</button>
        ${customActions}
      </div></div>`);
  }
  const customTag = client.custom ? `<span class="asst-tag">${esc(tr('assistants.tag.custom', '自定义'))}</span>` : '';
  return `<div class="asst-row" data-asst-row="${id}">
      <span class="asst-name">${esc(client.name)}${customTag}</span>
      <span class="asst-st${status.tone === 'ok' ? ' ok' : status.tone === 'todo' ? ' todo' : ''}">${esc(statusLabel(status))}</span>
      <span class="asst-sp"></span>${action}
    </div>
    <div class="asst-xp"${open ? '' : ' hidden'} data-asst-xp="${id}">${detailBits.join('')}</div>`;
}

/** ＋接入 Agent 表单（选文件 = merge-key 自动写；粘片段 = manual 只给片段，绝不出现「接入」）。 */
export function assistantAddFormHtml({ edit = null, error = '' } = {}) {
  const e = edit ?? {};
  const mode = e.writer?.strategy === 'manual' ? 'snippet' : 'file';
  return `
    <div class="asst-form" id="asst-add-form" data-edit-id="${esc(e.id ?? '')}">
      <p class="asst-line">${esc(edit
        ? tr('assistants.form.editTitle', '编辑自定义 Agent「{name}」', { name: e.name ?? e.id })
        : tr('assistants.form.addTitle', '登记一个我们还不认识的 Agent：给一个它的 MCP 配置文件，或粘一段配置片段。'))}</p>
      <div class="asst-form-modes" role="radiogroup" aria-label="${esc(tr('assistants.form.modesAria', '登记方式'))}">
        <label class="asst-mode"><input type="radio" name="asst-mode" value="file"${mode === 'file' ? ' checked' : ''} /> ${esc(tr('assistants.form.modeFile', '选文件（自动合并写入，写前备份）'))}</label>
        <label class="asst-mode"><input type="radio" name="asst-mode" value="snippet"${mode === 'snippet' ? ' checked' : ''} /> ${esc(tr('assistants.form.modeSnippet', '粘片段（只生成片段，手动合并）'))}</label>
      </div>
      <div class="asst-form-grid">
        <label>${esc(tr('assistants.form.name', '名称'))} <input id="asst-add-name" class="crt-input" type="text" placeholder="${esc(tr('assistants.form.namePlaceholder', '我的 Agent'))}" value="${esc(e.name ?? '')}" /></label>
        <label>${esc(tr('assistants.form.id', '标识（小写 kebab）'))} <input id="asst-add-id" class="crt-input" type="text" placeholder="my-assistant" value="${esc(e.id ?? '')}"${edit ? ' disabled' : ''} /></label>
        <label class="asst-mode-file"${mode === 'snippet' ? ' hidden' : ''}>${esc(tr('assistants.form.path', '配置文件路径'))} <input id="asst-add-path" class="crt-input" type="text" placeholder="~/.config/my-assistant/mcp.json" value="${esc(e.landing?.primaryPath ?? '')}" /></label>
        <label class="asst-mode-file"${mode === 'snippet' ? ' hidden' : ''}>${esc(tr('assistants.form.format', '配置格式'))}
          <select id="asst-add-format" class="crt-input">
            ${['mcpServers', 'opencode', 'dsh'].map((f) => `<option value="${f}"${(e.landing?.format ?? 'mcpServers') === f ? ' selected' : ''}>${f}</option>`).join('')}
          </select>
        </label>
      </div>
      <p class="asst-line muted asst-mode-snippet"${mode === 'snippet' ? '' : ' hidden'}>${esc(tr('assistants.form.snippetNote', '粘片段模式：登记后该行永远显示「需手动」，详情里给可复制片段——不会出现自动写「接入」。'))}</p>
      <p class="asst-line todo" id="asst-add-error"${error ? '' : ' hidden'}>${esc(error)}</p>
      <div class="asst-detail-actions">
        <button class="btn btn-small btn-crt" type="button" id="asst-add-submit">${esc(edit ? tr('assistants.form.save', '保存修改') : tr('assistants.form.submit', '登记'))}</button>
        <button class="btn btn-small" type="button" id="asst-add-cancel">${esc(tr('assistants.form.cancel', '取消'))}</button>
      </div>
    </div>`;
}

/** 专区主体：注脚 + ＋接入 Agent + 单列表 + 底部「未安装（n）›」折叠。 */
export function assistantsPanelHtml({ clients, ui = {} } = {}) {
  if (!clients) return `<p class="muted">${esc(tr('assistants.loading', '集成列表加载中…'))}</p>`;
  const norm = clients.map(normalizeClient);
  const { actionable, missing } = sortClients(norm);
  const rows = actionable.map((c) => rowHtml(c, ui, assistantStatus(c, ui))).join('');
  const missingRows = missing.map((c) => rowHtml(c, ui, assistantStatus(c, ui))).join('');
  return `
    <div class="asst-head">
      <p class="muted" title="${esc(tr('assistants.head.note', '接入只改 Agent 的一条配置，写前自动备份；重启对应软件后生效。'))}">${esc(tr('assistants.head.note', '接入只改 Agent 的一条配置，写前自动备份；重启对应软件后生效。'))}</p>
      <button class="btn btn-small btn-crt" type="button" id="asst-add">${esc(tr('assistants.add', '＋ 接入 Agent'))}</button>
    </div>
    <div class="asst-xp" id="asst-add-flow"${ui.addForm ? '' : ' hidden'}>${ui.addForm ?? ''}</div>
    <div id="assistants-list">${rows || `<p class="muted">${esc(tr('assistants.empty', '还没有接入任何 Agent：点「＋ 接入 Agent」开始。'))}</p>`}</div>
    ${missing.length > 0 ? `
      <div class="asst-row asst-fold"><span class="asst-name muted">${esc(tr('assistants.missing', '未安装（{count}）', { count: missing.length }))}</span><span class="asst-sp"></span>
        <button class="btn btn-small" type="button" id="asst-missing-toggle">${esc(tr('assistants.missing.expand', '展开 ›'))}</button></div>
      <div class="asst-xp" id="asst-missing" hidden>${missingRows}</div>` : ''}`;
}

/** 常驻运行行（设置 · 常用）：40 行 = label + 状态/动作；说明归 title，「更多」只保留取消常驻。 */
export function serviceRowHtml(service, serviceMsg = '') {
  if (!service) return `<p class="muted">${esc(tr('settings.service.loading', '常驻状态加载中…'))}</p>`;
  const registered = Boolean(service.registered);
  const badge = registered
    ? tr(service.running ? 'settings.service.badge.running' : 'settings.service.badge.registered',
      service.running ? '已常驻·运行中' : '已常驻·未运行')
    : tr('settings.service.badge.temporary', '未常驻（临时运行）');
  const note = tr('settings.service.note', '开机自启、崩溃自动拉起。');
  const more = registered ? `<span class="settings-more" data-settings-more>
      <button class="btn btn-small btn-crt" type="button" data-settings-more-trigger aria-haspopup="menu" aria-expanded="false">${esc(tr('settings.service.more', '更多'))}</button>
      <div class="settings-more-panel" role="menu" aria-label="${esc(tr('settings.service.more', '更多'))}" hidden>
        <button class="btn" type="button" role="menuitem" data-svc-action="uninstall">${esc(tr('settings.service.uninstall', '取消常驻'))}</button>
      </div>
    </span>` : '';
  const primary = registered
    ? `<button class="btn" type="button" data-svc-action="recheck">${esc(tr('settings.service.recheck', '重新检测'))}</button>`
    : `<button class="btn btn-crt" type="button" data-svc-action="install">${esc(tr('settings.service.install', '让 Mebular 常驻'))}</button>`;
  return `<div class="asst-row settings-resident-row" data-service-row title="${esc(`${badge} · ${note}${serviceMsg ? ` ${serviceMsg}` : ''}`)}">
      <span class="asst-name">${esc(tr('settings.service.title', '常驻运行'))}</span>
      <span class="settings-row-status">${esc(badge)}</span>
      <div class="settings-row-actions">
        ${primary}
        ${more}
      </div>
    </div>`;
}

/** 立即重启是独立 40px 行；不进入「更多」菜单。 */
export function restartRowHtml() {
  const label = tr('settings.service.restart', '立即重启');
  return `<div class="asst-row settings-restart-row" title="${esc(label)}">
    <span class="asst-name">${esc(label)}</span>
    <button class="btn btn-small btn-crt" type="button" data-svc-action="restart">${esc(label)}</button>
  </div>`;
}

/** 重启向导是常驻组最后一个 40px 行；web 无 preload 桥时不渲染不可用动作。 */
export function wizardRowHtml(hasBridge) {
  if (!hasBridge) return '';
  const note = tr('settings.wizard.note', '重新走一遍首次设置（不动已有配置）');
  return `<div class="asst-row settings-wizard-row" title="${esc(note)}">
    <span class="asst-name">${esc(tr('settings.wizard.title', '重启向导'))}</span>
    <button class="btn btn-small btn-crt" type="button" id="settings-open-wizard" title="${esc(note)}">${esc(tr('settings.wizard.action', '重启向导 ›'))}</button>
  </div>`;
}

/**
 * 自动修复行（设置 · 常用）：只修客户端接入（MCP 条目 + Skill），
 * 不依赖 host.openWizard，因此 browser / desktop / DSH 都渲染。
 */
export function repairRowHtml(repair = {}) {
  const busy = repair.busy === true;
  const tone = repair.tone === 'error' ? ' todo' : '';
  const message = String(repair.message ?? '');
  const details = Array.isArray(repair.details) ? repair.details : [];
  const detailHtml = details.length > 0
    ? `<details class="settings-repair-details" id="settings-repair-details">
        <summary>${esc(tr('settings.repair.details', '失败详情（{count}）', { count: details.length }))}</summary>
        <ul>${details.map((entry) => {
          const name = redactRepairText(entry?.name ?? entry?.id ?? '—');
          const reasons = Array.isArray(entry?.reasons)
            ? entry.reasons.filter(Boolean).map(redactRepairText)
            : [];
          return `<li><b>${esc(name)}</b><span>${esc(reasons.join('；') || tr('settings.repair.unknownReason', '原因未返回'))}</span></li>`;
        }).join('')}</ul>
      </details>`
    : '';
  return `<div class="asst-row settings-repair-row">
    <span class="asst-name">${esc(tr('settings.repair.title', '自动修复'))}</span>
    <span class="asst-st" title="${esc(tr('settings.repair.note', '强制重跑已检测 Agent 的 MCP 接入与 Skill；不动记忆/身份/订阅/任务/审计'))}">${esc(tr('settings.repair.note', '强制重跑已检测 Agent 的 MCP 接入与 Skill；不动记忆/身份/订阅/任务/审计'))}</span>
    <span class="asst-sp"></span>
    <button class="btn btn-small btn-crt" type="button" id="settings-repair"${busy ? ' disabled' : ''}>${esc(busy ? tr('settings.repair.busy', '修复中…') : tr('settings.repair.action', '开始修复'))}</button>
  </div>
  ${message ? `<p class="asst-line settings-repair-msg${tone}" id="settings-repair-msg">${esc(message)}</p>` : ''}
  ${detailHtml}`;
}

/**
 * 首屏状态总览条（纯只读；对端计数不含本机）。
 * `daemonRunning` 是当前 App/进程托管的 daemon 是否在跑（overview.status.running）；
 * `service.running` 只代表常驻服务（launchd/systemd）是否在跑，两者不能混为一谈。
 */
export function statusPillHtml({ service, daemonRunning = null, devices, memoryCount, selfId = null } = {}) {
  const serviceRunning = service?.running === true;
  const serviceRegistered = service?.registered === true;
  const daemonUp = daemonRunning === true || serviceRunning;
  let daemon = '—';
  if (service || daemonRunning === true) {
    if (daemonUp) {
      if (serviceRunning && serviceRegistered) {
        daemon = tr('statusPill.daemonRunningRegistered', '运行中 · 常驻');
      } else if (serviceRegistered) {
        daemon = tr('statusPill.daemonRunningTemporaryRegistered', '运行中 · 临时 / 常驻服务未运行');
      } else {
        daemon = tr('statusPill.daemonRunningTemporary', '运行中 · 临时 / 常驻服务未安装');
      }
    } else {
      daemon = tr('statusPill.daemonStopped', '未运行');
    }
  }
  const peers = (Array.isArray(devices) ? devices : []).filter((d) => d.deviceId && d.deviceId !== selfId);
  const online = peers.filter((d) => d.connected || d.online).length;
  return `<span>${esc(tr('statusPill.daemon', '守护'))} <b>${esc(daemon)}</b></span><span class="dotsep"></span>
    <span>${tr('statusPill.peers', '对端 <b>{online}</b>/{total} 已连', { online, total: peers.length })}</span><span class="dotsep"></span>
    <span>${tr('statusPill.memory', '记忆 <b>{count}</b>', { count: memoryCount ?? '—' })}</span>`;
}

/** 「需要注意」条目（条件渲染，无事不出现；本机不计入对端未连接）。
 *  S3：安全项 = medium 未导入动态码种子 / 待批准（他机发起）/ 验收拒绝（rejections）。 */
export function attentionItems({ clients, ui = {}, devices, selfId = null, security = null } = {}) {
  const items = [];
  for (const raw of clients ?? []) {
    const c = normalizeClient(raw);
    const st = assistantStatus(c, ui);
    if (st.key === 'pending-reload') items.push({ id: `asst-${c.id}`, label: tr('attention.asstPendingReload', '{name} 待生效', { name: c.name }), action: 'assistants' });
    if (st.key === 'verify-failed') items.push({ id: `asst-${c.id}`, label: tr('attention.asstVerifyFailed', '{name} 验证未过', { name: c.name }), action: 'assistants' });
    if (st.key === 'stale-url') items.push({ id: `asst-${c.id}`, label: tr('attention.asstStaleUrl', '{name} 配置已过期', { name: c.name }), action: 'assistants' });
    if (st.key === 'needs-confirmation') items.push({ id: `asst-${c.id}`, label: tr('attention.asstNeedsConfirmation', '{name} 需要修复/请确认', { name: c.name }), action: 'assistants' });
  }
  if (security !== null && security !== undefined) {
    if (security.level === 'medium' && security.totp?.imported !== true) {
      items.push({ id: 'security-totp', label: tr('attention.securityTotp', '动态码种子未导入'), action: 'security' });
    }
    const pending = (security.pendingApprovals ?? []).filter((a) => a?.initiator !== selfId);
    if (pending.length > 0) {
      items.push({ id: 'security-approvals', label: tr('attention.securityApprovals', '待批准 {count} 项', { count: pending.length }), action: 'security-approvals' });
    }
    const rejected = (security.rejections ?? []).length;
    if (rejected > 0) {
      items.push({ id: 'security-rejections', label: tr('attention.securityRejections', '{count} 条安全操作被拒绝', { count: rejected }), action: 'security' });
    }
  }
  for (const d of devices ?? []) {
    if (!d.deviceId || d.deviceId === selfId) continue;
    const online = d.connected || d.online;
    if (online === false) items.push({ id: `dev-${d.deviceId}`, label: tr('attention.deviceOffline', '{device} 未连接', { device: d.deviceId }), action: 'device' });
  }
  return items;
}
