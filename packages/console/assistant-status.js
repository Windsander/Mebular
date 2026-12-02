// UX-2 补丁 3 增补 · 助手状态投影**单一真源**（纯函数，无 DOM/node 依赖）。
// 消费方：设置 · AI 助手（packages/console/assistants.js）与桌面向导（wizard-view.mjs
// 相对路径 import）——两面投影一致由快照断言守护（tests/）。
//
// 语义铁律（修复"服务端已接入、UI 永远待生效"的黏性态事故）：
//   1. 状态词永远跟**服务端真值**走：list state=connected → 「已接入 ✓」；
//      任何客户端"刚写入"记忆（reloadHint）**不得**把它覆盖成「待生效」。
//   2. 「待生效」唯一的正当来源 = 服务端 verify 结果 pending-restart
//      （配置已落面、运行时未生效——用户还没重载助手）。
//   3. 重载提醒走**提示层**（reloadHint=true → 调用方渲染小字/徽标），不进状态词。

/**
 * @param client 归一化或原始 list 项：{ id, state?, installed?, connected?, manual?/needsManual? }
 * @param ui 该行瞬时态：{ busy?: string|null, failed?: {kind:'connect'|'verify'}|null,
 *   verifyState?: 'connected'|'pending-restart'|'verify-failed'|null, reloadHint?: boolean }
 * @returns {{ key: string, label: string, tone: 'ok'|'todo'|'muted', busy?: boolean, reloadHint: boolean }}
 */
export function projectAssistantStatus(client = {}, ui = {}) {
  const noHint = { reloadHint: false };
  // 在途（写入中…/验证中…）最优先：操作进行时不展示任何其他态
  if (ui.busy) {
    return {
      key: 'busy',
      label: ui.busy === 'verify' || ui.busy === 'verify-confirm' ? '验证中…' : '写入中…',
      labelKey: ui.busy === 'verify' || ui.busy === 'verify-confirm' ? 'assistants.status.busyVerify' : 'assistants.status.busyWrite',
      tone: 'todo',
      busy: true,
      ...noHint,
    };
  }
  // 失败态：接入失败 / 验证未过（绝不落入「待生效」）
  if (ui.failed) {
    return ui.failed.kind === 'verify'
      ? { key: 'verify-failed', label: '验证未过', labelKey: 'assistants.status.verifyFailed', tone: 'todo', ...noHint }
      : { key: 'connect-failed', label: '接入失败', labelKey: 'assistants.status.connectFailed', tone: 'todo', ...noHint };
  }
  // Host 兼容性门（如 OpenCode < 2.2.0）：插件运行时禁用 → 自动记忆不可用。
  // 必须压过 connected/verify 结果，绝不能把不可用的宿主显示成绿色「已接入 ✓」。
  const compatibility = client.compatibility ?? null;
  const unsupported = client.state === 'unsupported'
    || (client.state === 'connected'
      && (compatibility?.supported === false || client.automaticMemory === false));
  if (unsupported) {
    return {
      key: 'unsupported',
      label: '自动记忆不可用 · 需升级',
      labelKey: 'assistants.status.unsupported',
      tone: 'todo',
      ...noHint,
    };
  }
  // 版本探测超时/无输出：兼容性无法确认 → 保守显示，不得落到 connected。
  const compatibilityUnknown = client.state === 'compatibility-unknown'
    || (client.state === 'connected'
      && compatibility !== null
      && compatibility !== undefined
      && compatibility.supported === null);
  if (compatibilityUnknown) {
    return {
      key: 'compatibility-unknown',
      label: '无法确认兼容性 · 请重新检测',
      labelKey: 'assistants.status.compatibilityUnknown',
      tone: 'todo',
      ...noHint,
    };
  }
  // 最近一次服务端 verify 真值
  if (ui.verifyState === 'verify-failed') {
    return { key: 'verify-failed', label: '验证未过', labelKey: 'assistants.status.verifyFailed', tone: 'todo', ...noHint };
  }
  if (ui.verifyState === 'pending-restart') {
    // 唯一正当的「待生效」：服务端 verify 判定配置在、运行时未生效
    return { key: 'pending-reload', label: '待生效', labelKey: 'assistants.status.pendingReload', tone: 'todo', reloadHint: true };
  }
  // 服务端 list 真值
  const state = client.state ?? null;
  const manual = client.manual === true || client.needsManual === true || state === 'manual';
  const installed = state ? state !== 'not-installed' && state !== 'detect-failed' : Boolean(client.installed);
  const connected = state ? state === 'connected' : Boolean(client.installed && client.connected);
  if (state === 'detect-failed') return { key: 'detect-failed', label: '检测失败', labelKey: 'assistants.status.detectFailed', tone: 'todo', ...noHint };
  // 自定义远端 / 非 loopback URL 与当前端点不一致：不自动覆盖，显式提示用户确认或手动修复。
  if (state === 'needs-confirmation') {
    return { key: 'needs-confirmation', label: '需要修复/请确认', labelKey: 'assistants.status.needsConfirmation', tone: 'todo', ...noHint };
  }
  // 配置里的 loopback MCP URL 与当前守护端点不一致（旧端口/旧路径）→ 配置已过期，需自动修复。
  // 不得显示「已接入 ✓」；与 stdio 形态的「需升级为直连」区分开。
  const staleUrl = client.staleUrl === true || client.staleKind === 'url' || client.landing?.staleUrl === true;
  if (state === 'stale' && staleUrl) {
    return { key: 'stale-url', label: '配置已过期 · 请自动修复', labelKey: 'assistants.status.staleUrl', tone: 'todo', ...noHint };
  }
  // F-FIX-B（#116）：已写入但过时（stdio 形态）→ 需升级为 HTTP 直连（待处理黄色，非「未接入」）
  if (state === 'stale') return { key: 'stale', label: '已写入·需升级为直连', labelKey: 'assistants.status.stale', tone: 'todo', ...noHint };
  if (manual) return { key: 'manual', label: '需手动', labelKey: 'assistants.status.manual', tone: 'muted', ...noHint };
  if (!installed) return { key: 'not-installed', label: '未安装', labelKey: 'assistants.status.notInstalled', tone: 'muted', ...noHint };
  if (connected) {
    // 已接入 ✓；刚写入未验证时 reloadHint=true（提示层：小字「已写入 · 请重载助手后生效」）
    return { key: 'connected', label: '已接入 ✓', labelKey: 'assistants.status.connected', tone: 'ok', reloadHint: Boolean(ui.reloadHint) };
  }
  return { key: 'not-connected', label: '未接入', labelKey: 'assistants.status.notConnected', tone: 'muted', ...noHint };
}

/**
 * 对账（每轮刷新后调用）：清掉与服务端真值矛盾的客户端残留。
 * 规则：list state=not-connected（配置已不在）→ 清 hint/verify/failed；
 *       verify 已确认 connected → 清 reloadHint（提醒完成使命）。
 * 直接改传进来的 maps（Set/Map/对象均可），返回是否有变更。
 */
export function reconcileAssistantUi(client, maps) {
  let changed = false;
  const id = client.id;
  const state = client.state ?? null;
  const connected = state ? state === 'connected' : Boolean(client.installed && client.connected);
  const gone = state ? state === 'not-connected' || state === 'not-installed' : !client.installed;
  const unsupported = state === 'unsupported'
    || (state === 'connected'
      && (client.compatibility?.supported === false || client.automaticMemory === false));
  const compatibilityUnknown = state === 'compatibility-unknown'
    || (state === 'connected'
      && client.compatibility !== null
      && client.compatibility !== undefined
      && client.compatibility.supported === null);
  const del = (m) => {
    if (!m) return;
    if (m instanceof Set || m instanceof Map) {
      if (m.has(id)) { m.delete(id); changed = true; }
    } else if (Object.prototype.hasOwnProperty.call(m, id)) {
      delete m[id];
      changed = true;
    }
  };
  if (gone) {
    for (const m of [maps.reloadHints, maps.busy]) del(m);
    // 失败态是**刚发生的显式动作结果**，与 not-connected 不矛盾：保留到用户重试/重新检测。
    // 但「旧失败」不应黏住：有 at 且超过 10s 的失败随真值清掉（无 at 的旧形状按旧口径清）。
    const rawFailed = maps.failed instanceof Map ? maps.failed.get(id) : maps.failed?.[id];
    const freshFailure = rawFailed
      && typeof rawFailed === 'object'
      && typeof rawFailed.at === 'number'
      && Date.now() - rawFailed.at < 10_000;
    if (!freshFailure) del(maps.failed);
    // verify-failed 同理保留到「重新检测/重新验证」；pending-restart/connected 等旧结论才清。
    const rawVerify = maps.verifyStates instanceof Map ? maps.verifyStates.get(id) : maps.verifyStates?.[id];
    const verifyState = typeof rawVerify === 'object' && rawVerify !== null ? rawVerify.state : rawVerify;
    if (verifyState !== 'verify-failed') del(maps.verifyStates);
  } else if (unsupported || compatibilityUnknown) {
    // 不兼容/无法确认的宿主上不存在「已接入/待重载/验证通过」：清掉全部瞬时残留，
    // 避免旧的 verify 块在「需升级」行里留下「验证通过，已接入 ✓」。
    for (const m of [maps.reloadHints, maps.verifyStates, maps.failed, maps.busy]) del(m);
  } else if (connected) {
    // 服务端 verify 确认运行时生效 → 重载提醒退场（verifyStates 值可为 'connected' 或 {state:'connected'}）
    const raw = maps.verifyStates instanceof Map ? maps.verifyStates.get(id) : maps.verifyStates?.[id];
    const vs = typeof raw === 'object' && raw !== null ? raw.state : raw;
    if (vs === 'connected') del(maps.reloadHints);
    del(maps.failed);
  }
  return changed;
}
