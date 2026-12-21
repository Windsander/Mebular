// Mebular 控制台前端（vanilla ES module，零依赖）
//
// 三个视图：星图（Canvas2D）/ 域视图（表格）/ 审计时间线。
// 右侧设备卡；顶栏本机身份与连接对端（本机视角）。
// D1 只读；写交互由服务端 features.writes 开关控制（D2 打开）。
//
// `?mock=1` 使用内置演示数据，便于无网络验收。

import { StarStage, namespaceColor, shortId, buildHoverRoutes, buildNetworkScene, normalizeFleetEvent, resolveTaskNamespace, summarizeHoverRoutes } from './starfield.js';
import { initialViewFromSearch } from './deep-link.js';
import { createWizardState, wizardReduce, WIZARD_STEPS } from './wizard.js';
import { IA_TABS, IA_ADVANCED_SECTIONS, IA_MCP_SECTIONS, IA_FIELD_COPY, IA_SETTINGS_EXTRA, IA_SETTINGS_FOLDS, IA_SECURITY_SECTIONS, IA_MCP_DANGER_LINE_KEYS, INVITE_TTL_OPTIONS, INVITE_TTL_DEFAULT_MS, SECURITY_LEVEL_LABEL, SECURITY_LEVEL_TITLE_KEY, SECURITY_LEVEL_NOTE_KEY, SECURITY_BOUNDARY_KEY, SCHEMA_CONFIGURED_VALUE, localizeSchemaReason, refreshCsrfToken, withCsrfRetry, memoryRuntimeEnabledOf, runtimeSidecarStateKey, memoryRuntimeModeOf, runtimeShowsModelSettings, runtimeModelSourceOf, runtimeModelSourceAvailable, runtimeModelSourceReady, runtimeModelJobActive, runtimeModelStatusOf, runtimeModelActionOf, formatBytes, settingsListenHostPort, settingsEndpointHostPort, IA_RUNTIME_MODEL_SOURCES, IA_RUNTIME_MODEL_SOURCE_DEFAULT } from './settings-ia.js';
import { assistantsPanelHtml, serviceRowHtml, restartRowHtml, wizardRowHtml, repairRowHtml, statusPillHtml, attentionItems, assistantAddFormHtml } from './assistants.js';
import { reconcileAssistantUi } from './assistant-status.js';
import { createConsoleHost, markEmbeddedDocument } from './host.js';
import { t, getLocale, setLocale, onLocaleChange, applyStaticI18n, languageSettingsRowHtml, initI18n, reconcileDesktopLocale, LOCALE_STORAGE_KEY, formatDate as formatLocaleDate, formatDateTime as formatLocaleDateTime, formatExpiry } from './i18n.mjs';
import { enhanceSelect, enhanceSelects } from './dropdown.mjs';
import qrcode from './qrcode.js';
import {
  buildPairingPayload,
  controllerLists,
  controllerErrorKey,
  pairingCountdown,
  revokeRequestBody,
  summarizeAccessUri,
} from './mobile.js';
import {
  bindFirstRunCoachActions,
  confirmFirstRunDisclosure,
  firstRunDisclosureAckFor,
  firstRunDisclosureSubmitPayload,
} from './first-run-disclosure.js';

const $ = (selector) => document.querySelector(selector);
// 静态筛选器使用紧凑 variant；动态设置/邀请/助手表单在渲染后统一 enhance。
const FILTER_SELECT_IDS = ['audit-filter-action', 'audit-filter-device', 'audit-filter-namespace', 'audit-filter-time', 'mem-filter-namespace'];
function enhanceFilterSelects() {
  for (const id of FILTER_SELECT_IDS) {
    const select = document.getElementById(id);
    if (select) enhanceSelect(select, { variant: 'compact' });
  }
}
const params = new URLSearchParams(location.search);
const MOCK = params.get('mock') === '1';
const POLL_MS = 3000;
// 宿主能力统一收敛到 host adapter（desktop preload / DSH iframe / 普通浏览器）。
// `?embed=dsh` 优先于 preload；data-embed 在任何渲染与 i18n 初始化之前落位。
const host = createConsoleHost({ search: location.search, win: window });
markEmbeddedDocument(document, host.kind);

const ICONS = { online: '●', offline: '○', revoked: '⊘' };

/** 折叠标题单一真源（IA_SETTINGS_FOLDS）；缺失时回退 id 便于定位。 */
const foldLabel = (id) => {
  const fold = IA_SETTINGS_FOLDS.find((entry) => entry.id === id);
  if (!fold) return id;
  return fold.labelKey ? t(fold.labelKey) : fold.label;
};

const state = {
  view: 'map',
  // P3：无 current 时主控制台保持可见但锁定（共享/记忆/审计/设备卡/数据操作禁用）。
  locked: false,
  provision: null,
  overview: null,
  devices: [],
  policy: [],
  namespaces: [],
  selectedNamespace: null,
  // G-ML-1：记忆生命周期视图（动作式；默认过滤已删除/已归档）
  memories: null,
  memoryFilters: { archived: false, deleted: false, namespace: '' },
  // 0.3：记忆运行时（状态 / 治理 / 模型 / 轨迹）；数据只在相关视图/设置页按需加载。
  runtime: {
    status: null,
    // 记忆 · 模型来源（GET /admin/api/memory-runtime/model-source；浏览器不接触 sidecar 配置）
    modelSource: null,
    // 记忆 · 本地模型目录 / 当前安装任务 / 行内错误（GET /admin/api/models）
    models: null,
    modelJob: null,
    modelError: null,
    modelAction: null,
    modelSourceBrowse: null,
    pendingActivatePack: null,
    modelPollTimer: null,
    modelPollSeq: 0,
    traces: null,
    traceMeta: null,
    traceDetails: {},
    errors: {},
    loading: false,
    loadedAt: 0,
    traceOpen: {},
  },
  settings: null,
  // E2-A2：忆云列表/卡片与加入弹层（clouds 端点旧守护可能没有 → 卡片显示升级提示）
  clouds: null,
  cloudsError: null,
  cloudRename: null,
  cloudRenameError: '',
  // 本机设备名编辑（关于本机 → 身份与存储）
  deviceRename: null,
  deviceRenameError: '',
  cloudJoinInspect: null,
  cloudJoinResult: null,
  cloudJoinNameAuto: true,
  // S3：安全三档只读状态（GET /admin/api/security）+ 活动流（写操作弹层）
  security: null,
  securityFlow: null,
  healthz: null,
  settingsTab: 'common',
  rawConfig: null,
  cfgDraft: {},
  inviteToken: null,
  inviteTtlMs: INVITE_TTL_DEFAULT_MS,
  selected: null,
  degraded: null,
  error: null,
  clientRestart: {},
  clientOpen: {},
  clientVerify: {},
  clientBusy: {},
  clientFailed: {},
  addForm: null,
  csrf: readCookie('mebular_csrf'),
  token: params.get('token') ?? localStorage.getItem('mebular_token') ?? null,
  features: { writes: false },
  // H-1：常驻运行 + AI 助手接入
  service: null,
  clients: null,
  // Mobile v1：控制器列表 / 一次性配对 / Join via phone 引导（端点缺席时明确不可用，不造数）
  mobile: {
    loading: false,
    loadedAt: 0,
    data: null,
    error: null,
    pairing: null,
    pairingError: null,
    revoking: null,
  },
  serviceMsg: '',
  clientMsg: {},
  clientDiff: {},
  // 设置 · 常用「自动修复」：只修客户端接入，独立于重启向导。
  repair: { busy: false, message: '', tone: null, details: [] },
};

const stage = new StarStage($('#stage'));

// i18n foundation：先等 manifest + locale pack 加载完成，再同步静态顶栏/导航（避免首屏 key 闪烁）。
// 语言行已默认开放；只有 ?lang= 或已保存偏好才覆盖默认 zh-CN。
// 未选择时不跟随英文系统语言，避免首次打开就落入半翻译界面。
// 加载失败不抛：保留 index.html 的静态中文兜底，设置/语言行在下次成功加载后恢复。
let hasExplicitLocale = Boolean(params.get('lang')?.trim()) || Boolean(localStorage.getItem(LOCALE_STORAGE_KEY));
// 桌面壳：localStorage 可能缺失（首启 / 清站点数据 / 端口变化）或陈旧（崩溃前未落盘）。
// 以壳层 <home>/.desktop-state.json 的 locale 为准做一次对齐（既有 preload getLocale）；
// 重启后既不会回中文，也不会让旧 localStorage 反写主进程。?lang= 深链仍优先。
try {
  if (await reconcileDesktopLocale({ hasQueryLocale: Boolean(params.get('lang')?.trim()) })) {
    hasExplicitLocale = true;
  }
  await initI18n({ languages: hasExplicitLocale ? undefined : [] });
} catch (error) {
  // i18n 启动异常：立刻解除首帧门，露出 index.html 的静态中文兜底（不能停在占位）。
  // 异常继续上抛并记录 —— 不吞错误，界面与诊断信息都保留。
  document.documentElement.classList.remove('console-booting');
  console.error('[console] i18n init failed; showing static zh-CN fallback', error);
  throw error;
}
if (!hasExplicitLocale && getLocale() !== 'zh-CN') setLocale('zh-CN', { persist: false });
applyStaticI18n(document);
enhanceFilterSelects();
onLocaleChange(() => {
  applyStaticI18n(document);
  lastSettingsSignature = null;
  lastAboutSignature = null;
  render();
  if (!$('#wizard').hidden) renderWizard();
  if (!$('#handoff').hidden) renderHandoffCopy();
  if (!$('#invite').hidden && state.inviteToken) showInviteResult(state.inviteToken);
  if (!$('#cloud-join').hidden) {
    updateCloudJoinWarning();
    renderCloudJoinInspect();
    if (state.cloudJoinResult) renderCloudJoinResult();
    updateCloudJoinSubmitState();
  }
});

// ---------- 网络 ----------

function readCookie(name) {
  const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : null;
}

// refresh 代际号（并发刷新丢弃过期完成；见 refresh()）
let refreshSeq = 0;
// refresh 单飞承诺（在途刷新未完结时复用，防请求雪崩堆叠——serve 变慢时系统仍能收敛）
let refreshPromise = null;

// ---------- bearer 令牌（App 内输入；Electron 不支持 window.prompt） ----------
let authTokenPromise = null;
let authTokenResolve = null;

function requestAuthToken() {
  if (authTokenPromise) return authTokenPromise;
  const modal = $('#auth-token');
  const input = $('#auth-token-input');
  const error = $('#auth-token-error');
  const help = $('#auth-token-help');
  if (!modal || !input) return Promise.resolve(null);
  input.value = '';
  if (error) { error.hidden = true; error.textContent = ''; }
  if (help) help.innerHTML = t('authToken.help', { command: '<code>mebular token grant --scope memory.read,memory.admin</code>' });
  modal.hidden = false;
  setTimeout(() => input.focus(), 0);
  authTokenPromise = new Promise((resolve) => { authTokenResolve = resolve; });
  return authTokenPromise;
}

function settleAuthToken(value) {
  const modal = $('#auth-token');
  if (modal) modal.hidden = true;
  if (authTokenResolve) authTokenResolve(value);
  authTokenResolve = null;
  authTokenPromise = null;
}

function submitAuthToken() {
  const value = $('#auth-token-input')?.value?.trim() ?? '';
  if (!value) {
    const error = $('#auth-token-error');
    if (error) { error.textContent = t('authToken.error.required'); error.hidden = false; }
    return;
  }
  settleAuthToken(value);
}

async function api(path, options = {}) {
  const send = async () => {
    const headers = { accept: 'application/json', ...(options.headers ?? {}) };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    if (state.token) headers.authorization = `Bearer ${state.token}`;
    if (options.method && options.method !== 'GET') {
      if (state.csrf) headers['x-mebular-csrf'] = state.csrf;
    }
    const res = await fetch(path, {
      ...options,
      credentials: 'same-origin',
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      // 有界等待：serve 事件循环被同步探针占住时，慢请求到点中止——
      // allSettled 得以完结、连接池得以释放（否则刷新永远等不到全部响应，控制台永久卡死）
      signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 12000),
    });
    const csrfHeader = res.headers.get('x-mebular-csrf');
    if (csrfHeader) state.csrf = csrfHeader;
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      if (res.status === 401 && !state.token) {
        const token = await requestAuthToken();
        if (token) {
          state.token = token;
          localStorage.setItem('mebular_token', token);
          startEvents();
        }
      }
      const error = new Error(data?.message ?? data?.error ?? `HTTP ${res.status}`);
      error.status = res.status;
      error.payload = data;
      throw error;
    }
    return data;
  };
  // CSRF 403（长开页面 / 守护重启后旧 token）→ 重取一次 token，原样重试一次。
  // 不刷新页面、不动表单；仍失败由 settings-ia.js 的共享 helper 给统一友好文案。
  return withCsrfRetry(send, async () => {
    const token = await refreshCsrfToken({ readCookie });
    if (token) state.csrf = token;
    return token;
  });
}

function refresh() {
  // 单飞：在途刷新未完结 → 复用同一承诺（调用方拿到同一份结果；轮询不再堆叠请求批次）
  refreshPromise ??= refreshOnce().finally(() => { refreshPromise = null; });
  return refreshPromise;
}

async function refreshOnce() {
  // P3：锁定态不触碰 admin 数据面（除 /admin/api/clients 外的端点均 409 provision_required）。
  // 解锁时 enterNormalConsole() 会显式刷新一次。
  if (state.locked) return;
  // 代际号：并发刷新（3s 轮询 vs 动作后即时刷新）时，丢弃先发出后完成的旧数据，防旧列表覆盖新状态
  const seq = ++refreshSeq;
  if (MOCK) {
    const mock = await mockData();
    state.overview = mock.overview;
    state.devices = mock.devices;
    state.policy = mock.policy;
    state.namespaces = mock.namespaces;
    state.memories = mock.memories;
    state.security = mock.security ?? null;
    state.clouds = mock.clouds ?? null;
    state.cloudsError = null;
    state.features = { writes: false };
    state.error = null;
    state.degraded = mock.degraded;
    await ensureRuntimeData();
    render();
    return;
  }
  const results = await Promise.allSettled([
    api('/admin/api/overview'),
    api('/admin/api/devices'),
    api('/admin/api/policy'),
    api('/admin/api/namespaces'),
    api('/admin/api/settings'),
    api('/admin/api/config'),
    api(`/admin/api/memories${memQuery()}`),
    api('/admin/api/service'),
    api('/admin/api/clients'),
    api('/healthz'),
    api('/admin/api/security'),
    api('/admin/api/clouds'),
  ]);
  const [overview, devices, policy, namespaces, settings, configView, memories, serviceView, clientsView, healthz, securityView, cloudsView] = results;
  if (seq !== refreshSeq) return; // 已有更新的刷新在途/完成：本轮数据过期，整体丢弃
  if (healthz && healthz.status === 'fulfilled') state.healthz = healthz.value;
  let firstError = null;
  if (overview.status === 'fulfilled') state.overview = overview.value;
  else firstError = overview.reason;
  if (devices.status === 'fulfilled') state.devices = devices.value;
  else firstError = firstError ?? devices.reason;
  if (policy.status === 'fulfilled') state.policy = policy.value;
  if (namespaces.status === 'fulfilled') state.namespaces = namespaces.value;
  if (settings.status === 'fulfilled') state.settings = settings.value;
  if (configView.status === 'fulfilled') state.rawConfig = configView.value;
  if (memories.status === 'fulfilled') state.memories = memories.value;
  if (serviceView.status === 'fulfilled') state.service = serviceView.value;
  if (clientsView.status === 'fulfilled') state.clients = clientsView.value.clients ?? [];
  // S3：安全状态只读；旧版 serve（无端点）→ null（徽章显示 —，不阻塞控制台）
  if (securityView.status === 'fulfilled') state.security = securityView.value;
  // E2-A2：忆云列表只读；失败不阻塞总览（旧守护 404 / 自定义 home 403 → 卡片给可读说明）
  if (cloudsView.status === 'fulfilled') {
    state.clouds = cloudsView.value;
    state.cloudsError = null;
  } else {
    state.clouds = null;
    const payload = cloudsView.reason?.payload ?? null;
    state.cloudsError = {
      code: payload?.error ?? (cloudsView.reason?.status === 404 ? 'CLOUD_UNSUPPORTED' : 'CLOUD_LIST_FAILED'),
      message: payload?.message ?? cloudsView.reason?.message ?? t('cloud.error.cloudListFailed'),
    };
  }
  // 补丁 3 增补 · 对账：每轮刷新清掉与服务端真值矛盾的客户端残留
  // （配置不在了 → 清提示/verify/失败残留；verify 确认 connected → 重载提醒退场）
  for (const c of state.clients ?? []) {
    reconcileAssistantUi(c, {
      reloadHints: state.clientRestart,
      verifyStates: state.clientVerify,
      failed: state.clientFailed,
      busy: state.clientBusy,
    });
  }
  state.features = { writes: Boolean(state.overview?.features?.writes) };
  state.error = firstError;
  state.degraded = computeDegraded();
  // 若加入弹层在首轮数据到达前已打开：补齐当前忆云名与默认名字（不覆盖用户已输入内容）。
  syncCloudJoinMeta();
  await ensureRuntimeData();
  render();
}

function computeDegraded() {
  if (state.error) return t('status.degraded.disconnected', { message: localizeError(state.error, 'errors.unknown') });
  const status = state.overview?.status;
  if (!status) return t('status.degraded.noStatus');
  if (!status.running) return t('status.degraded.p2pOff');
  return null;
}

// ---------- 渲染 ----------

const CJK_TEXT = /[\u3400-\u9fff]/;
const isChineseLocale = () => String(getLocale()).toLowerCase().startsWith('zh');

/** 错误码 → errors.<code> key（大写/小写/连字符统一成小写蛇形）。 */
function errorTranslationKey(code) {
  const raw = typeof code === 'string' ? code.trim() : '';
  if (!raw) return null;
  if (raw.startsWith('errors.')) return raw;
  const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return slug ? `errors.${slug}` : null;
}

function errorCodeOf(error) {
  const payload = error?.payload ?? null;
  const candidate = payload?.errorKey ?? payload?.code ?? payload?.error ?? error?.code;
  return typeof candidate === 'string' ? candidate : null;
}

function translateOrFallback(key, fallbackKey) {
  if (key && t.has(key)) return t(key);
  if (fallbackKey && t.has(fallbackKey)) return t(fallbackKey);
  if (t.has('errors.unknown')) return t('errors.unknown');
  return t('common.actionFailed');
}

/**
 * 服务端动态错误 → 界面文案：
 * - 中文界面保留服务端原文（语义最完整）；
 * - 英文界面优先使用稳定错误码（payload.errorKey / error）对应的 errors pack；
 * - 非中文原文（技术英文）原样保留；
 * - 未知中文错误绝不透出，退回本动作的英文兜底（再退 errors.unknown）。
 */
function localizeError(error, fallbackKey = 'common.actionFailed') {
  const message = String(typeof error === 'string'
    ? error
    : (error?.payload?.message ?? error?.message ?? ''))
    .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
    .trim();
  const code = errorCodeOf(error);
  const key = errorTranslationKey(code);
  if (isChineseLocale()) return message || translateOrFallback(key, fallbackKey);
  const messageIsCode = typeof code === 'string' && message.toLowerCase() === code.toLowerCase();
  const genericHttp = /^HTTP\s+\d+$/i.test(message);
  if (message && !CJK_TEXT.test(message) && !messageIsCode && !genericHttp) return message;
  return translateOrFallback(key, fallbackKey);
}

/** 兼容旧调用点：动态错误详情。 */
function displayErrorDetail(error, fallbackKey = 'common.actionFailed') {
  return localizeError(error, fallbackKey);
}

/** 配置原因等服务端纯文本：英文界面遇到未映射的中文原文时给通用英文兜底。 */
function localizeReasonText(reason, fallbackKey = 'settings.schema.reason.dynamicFallback') {
  const text = String(reason ?? '').trim();
  if (!text) return '';
  if (isChineseLocale() || !CJK_TEXT.test(text)) return text;
  return t(fallbackKey);
}

/** config-schema reason：先按已知模板本地化，未命中的中文再走通用兜底。 */
function localizeEffectiveReason(path, reason) {
  return localizeReasonText(localizeSchemaReason(path, reason, t));
}

function render() {
  if (state.locked) {
    // 锁定态：只渲染壳与星图（背景 + 本机 ghost 地球仪）；不渲染任何依赖 admin 数据面的内容。
    renderTopbar();
    renderLockedChrome();
    renderLegend();
    renderStageScene();
    renderDeviceCard();
    renderOverlays();
    if (!$('#settings').hidden) renderSettings();
    if (!$('#about').hidden) renderAbout();
    renderBanner();
    return;
  }
  const selectParam = new URLSearchParams(location.search).get('select');
  if (!state.selected && selectParam) {
    state.selected = state.devices.find((d) => d.deviceId === selectParam) ?? null;
  }
  renderTopbar();
  renderLegend();
  renderStageScene();
  renderDeviceCard();
  renderDomains();
  renderAudit();
  renderMemories();
  renderRuntime();
  renderOverlays();
  if (!$('#settings').hidden) renderSettings();
  if (!$('#about').hidden) renderAbout();
  renderBanner();
}

/** P3：锁定主控制台的静态外壳（导航禁用 / 顶栏入口切换 / 视觉标记）。 */
function renderLockedChrome() {
  document.body.classList.add('is-locked');
  const app = $('#app');
  if (app) app.dataset.locked = 'true';
  document.querySelectorAll('#view-nav .view-btn').forEach((button) => {
    const disabled = button.dataset.view !== 'map';
    button.classList.toggle('is-locked', disabled);
    if (disabled) {
      button.setAttribute('aria-disabled', 'true');
      button.title = t('nav.lockedHint');
    } else {
      button.removeAttribute('aria-disabled');
      button.removeAttribute('title');
    }
  });
  const create = $('#create-cloud');
  const invite = $('#invite-device');
  const join = $('#join-cloud');
  if (create) create.hidden = false;
  if (invite) invite.hidden = true;
  if (join) join.hidden = false;
  create?.classList.add('is-onboarding');
  join?.classList.add('is-onboarding');
  create?.removeAttribute('aria-disabled');
  join?.removeAttribute('aria-disabled');
  syncEmbedActions();
}

function clearLockedChrome() {
  state.locked = false;
  document.body.classList.remove('is-locked');
  const app = $('#app');
  if (app) delete app.dataset.locked;
  document.querySelectorAll('#view-nav .view-btn').forEach((button) => {
    button.classList.remove('is-locked');
    button.removeAttribute('aria-disabled');
    button.removeAttribute('title');
  });
  const create = $('#create-cloud');
  const invite = $('#invite-device');
  const join = $('#join-cloud');
  if (create) create.hidden = true;
  if (invite) invite.hidden = false;
  if (join) join.hidden = false;
  create?.classList.remove('is-onboarding');
  join?.classList.remove('is-onboarding');
  syncEmbedActions();
}

/**
 * DSH 内嵌态把 topbar 隐藏了，但仍保留同状态的云操作：
 * 锁定态 = 新建 / 加入；READY = 加入 / 邀请设备。普通 App/web 不显示此操作条。
 */
function syncEmbedActions() {
  const box = $('#embed-actions');
  if (!box) return;
  const create = $('#embed-create-cloud');
  const join = $('#embed-join-cloud');
  const invite = $('#embed-invite-device');
  if (create) create.hidden = !state.locked;
  if (join) join.hidden = false;
  if (invite) invite.hidden = state.locked;
  box.hidden = false;
}

function topbarSecurityLevel(level) {
  const key = `security.level.${level}`;
  const label = t(key);
  return label === key ? (SECURITY_LEVEL_LABEL[level] ?? level) : label;
}

/** 有效用户记忆记录数：唯一来源 overview.status.counts.memoryRecords（与 stats/listRecords 同口径）。 */
function memoryRecordCountOf(status) {
  const count = status?.counts?.memoryRecords;
  return typeof count === 'number' && Number.isFinite(count) ? count : null;
}

function renderTopbar() {
  const status = state.overview?.status;
  const selfEl = $('#self-badge');
  const onlineEl = $('#online-badge');
  const memEl = $('#memory-badge');
  if (state.locked) {
    // 锁定态只显示「未初始化」真值，不显示任何猜测的设备/记忆数据。
    const cloudEl = $('#cloud-badge');
    if (cloudEl) { cloudEl.hidden = true; cloudEl.textContent = ''; }
    selfEl.textContent = t('topbar.self.uninitialized');
    selfEl.title = t('topbar.self.openAbout');
    onlineEl.textContent = t('topbar.online.uninitialized');
    onlineEl.className = 'badge badge-muted';
    memEl.textContent = t('topbar.memory.none');
    memEl.className = 'badge badge-muted';
    const secEl = $('#security-badge');
    if (secEl) {
      secEl.textContent = t('topbar.security.none');
      secEl.className = 'badge badge-button badge-muted';
      secEl.title = t('nav.lockedHint');
    }
    const pendingBadge = $('#settings-pending-badge');
    if (pendingBadge) pendingBadge.hidden = true;
    renderLockedChrome();
    return;
  }
  // E2-A2：忆云名只取 overview.cloud.name；旧守护没有该字段 → 徽章隐藏（绝不用端口/目录猜）。
  const cloudEl = $('#cloud-badge');
  if (cloudEl) {
    const cloud = state.overview?.cloud ?? null;
    if (typeof cloud?.name === 'string' && cloud.name.trim().length > 0) {
      const currentConflict = state.clouds?.nameConflicts?.currentDuplicate === true
        || (state.clouds?.profiles ?? []).some((profile) => profile.current && profile.duplicateName);
      const duplicateDot = `<span class="cloud-warning-dot" title="${escapeHtml(t('topbar.cloud.duplicateDot'))}" aria-label="${escapeHtml(t('topbar.cloud.duplicateAria'))}"></span>`;
      cloudEl.hidden = false;
      cloudEl.innerHTML = `<svg class="cloud-mark" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.6 12.2h6.9a2.7 2.7 0 0 0 .4-5.37A4.2 4.2 0 0 0 3.4 7.1a2.6 2.6 0 0 0 1.2 5.1Z" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg><span class="cloud-name">${escapeHtml(cloud.name)}</span>${currentConflict ? duplicateDot : ''}`;
      cloudEl.title = currentConflict
        ? t('topbar.cloud.currentConflictHint', { name: cloud.name })
        : t('topbar.cloud.currentHint', { name: cloud.name });
      cloudEl.setAttribute('aria-label', currentConflict
        ? t('topbar.cloud.ariaConflict', { name: cloud.name })
        : t('topbar.cloud.aria', { name: cloud.name }));
    } else {
      cloudEl.hidden = true;
      cloudEl.textContent = '';
    }
  }
  if (state.overview?.device) {
    selfEl.textContent = t('topbar.self.current', { deviceId: state.overview.device.deviceId });
    selfEl.title = t('topbar.self.openAboutWithId', { deviceId: state.overview.device.deviceId });
  } else {
    selfEl.textContent = t('topbar.self.placeholder');
    selfEl.title = t('topbar.self.openAbout');
  }
  const online = Boolean(status?.running);
  onlineEl.textContent = online ? t('topbar.online.enabled') : t('topbar.online.disabled');
  onlineEl.className = `badge ${online ? 'badge-ok' : 'badge-muted'}`;
  memEl.textContent = status
    ? t('topbar.memory.count', { count: memoryRecordCountOf(status) ?? '—' })
    : t('topbar.memory.placeholder');
  memEl.className = 'badge badge-muted';
  // S3：只读安全徽章（点击 = 打开安全卡；不做写操作）
  const secEl = $('#security-badge');
  if (secEl) {
    const level = state.security?.level ?? null;
    const levelLabel = level ? topbarSecurityLevel(level) : '';
    secEl.textContent = level ? t('topbar.security.badge', { level: levelLabel }) : t('topbar.security.none');
    secEl.className = `badge badge-button ${level === 'high' ? 'badge-ok' : level === 'medium' ? 'badge-warn' : 'badge-muted'}`;
    const pending = (state.security?.pendingApprovals ?? []).filter((a) => a?.initiator !== state.overview?.device?.deviceId).length;
    const rejected = (state.security?.rejections ?? []).length;
    secEl.title = level
      ? t('topbar.security.title', {
        level: levelLabel,
        pending: pending ? t('topbar.security.pending', { count: pending }) : '',
        rejected: rejected ? t('topbar.security.rejected', { count: rejected }) : '',
      })
      : t('topbar.security.unavailable');
  }
  const pendingBadge = $('#settings-pending-badge');
  if (pendingBadge) {
    const count = pendingRestartItems().length;
    pendingBadge.hidden = count === 0;
    pendingBadge.textContent = count > 0 ? t('topbar.pendingRestart', { count }) : '';
  }
}

function allNamespaceNames() {
  const names = new Set();
  for (const entry of state.namespaces) names.add(entry.namespace);
  for (const device of state.devices) {
    for (const ns of device.subscriptions ?? []) names.add(ns);
  }
  for (const event of state.policy) {
    for (const ns of event.namespaces ?? []) names.add(ns);
  }
  return [...names].sort();
}

function renderLegend() {
  const list = $('#namespace-legend');
  const names = allNamespaceNames();
  list.innerHTML = '';
  if (names.length === 0) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = t('legend.empty');
    list.append(li);
    return;
  }
  for (const name of names) {
    const li = document.createElement('li');
    const chip = document.createElement('span');
    chip.className = 'legend-chip ns-chip';
    chip.style.background = namespaceColor(name);
    chip.textContent = '';
    const label = document.createElement('span');
    label.textContent = name;
    li.append(chip, label);
    list.append(li);
  }
}

function buildScene() {
  if (state.locked) {
    // P6A：锁定态保留星图背景，用一个 CRT 虚影地球仪占住「本机」位置；
    // 只表达「本机尚未初始化」，不映射成任何设备/记忆数据。
    return {
      nodes: [{
        id: 'local-ghost',
        label: t('lock.ghostLabel'),
        self: true,
        ghost: true,
        online: false,
        blocked: false,
      }],
      edges: [],
    };
  }
  const selfId = state.overview?.device?.deviceId;
  if (!selfId) return { nodes: [], edges: [] };
  // 忆云设备网络：本机 + 所有已知设备（含离线/已移除）都在图上；
  // 基础边由纯函数两两生成，坐标留给 starfield 每帧绑定星位。
  return buildNetworkScene({
    devices: state.devices,
    selfId,
    selfLabel: t('stage.selfLabel'),
    labelFor: (device) => shortId(device.deviceId),
  });
}

/** 悬停 H 的任务域航道：仅 hover 时存在；scene 中不保留路由业务数据。 */
function syncHoverRoutes(node) {
  if (state.locked || !node) {
    stage.setRoutes([]);
    return;
  }
  stage.setRoutes(buildHoverRoutes({
    nodes: stage.scene.nodes,
    hoveredId: node.id,
    taskNamespace: resolveTaskNamespace(state.settings),
  }));
}

function renderStageScene() {
  stage.setScene(buildScene());
  stage.setSelected(state.selected?.deviceId ?? null);
  // setScene 会清空旧航道；若指针仍停在星星上，按新场景重算（设备列表 3s 刷新时不闪断）。
  if (stage.hovered) {
    const hoveredNode = stage.scene.nodes.find((node) => node.id === stage.hovered) ?? null;
    syncHoverRoutes(hoveredNode);
  }
  const canvas = $('#stage');
  if (canvas) {
    // 验收/辅助技术可读的诚实标记；视觉本体仍由 Canvas 绘制。
    canvas.dataset.scene = state.locked ? 'locked-ghost' : 'ready';
    canvas.setAttribute('aria-label', state.locked ? t('lock.canvasAria') : t('stage.aria'));
  }
  // E2E：仅 ?mock=1 演示模式暴露只读场景，用于断言逐边 solid/dashed；真实设备数据不落到 window。
  if (MOCK && typeof window !== 'undefined') window.__mebularMockStarScene = stage.scene;
}

function renderBanner() {
  const banner = $('#banner');
  // 常驻横幅可见时给 .stage-wrap 打标——窄屏下面板视图据此让位，不被横幅压住标题/统计
  const wrap = document.querySelector('.stage-wrap');
  if (state.locked) {
    banner.hidden = false;
    banner.className = 'banner is-locked';
    banner.textContent = t('lock.banner');
    wrap?.classList.add('has-banner');
    return;
  }
  if (state.error) {
    banner.hidden = false;
    banner.className = 'banner is-error';
    banner.textContent = t('banner.error', { message: localizeError(state.error, 'errors.unknown') });
    wrap?.classList.add('has-banner');
    return;
  }
  if (state.degraded) {
    banner.hidden = false;
    banner.className = 'banner';
    banner.textContent = state.degraded;
    wrap?.classList.add('has-banner');
    return;
  }
  banner.hidden = true;
  wrap?.classList.remove('has-banner');
}

function renderDomains() {
  const list = $('#domains-list');
  const detail = $('#domain-detail');
  const stats = $('#domains-stats');
  const layout = $('#domains-layout');
  const empty = $('#domains-empty');
  const note = $('#domains-note');
  const items = state.namespaces ?? [];

  if (stats) {
    if (items.length === 0) {
      stats.innerHTML = `<span class="crt-tag">${escapeHtml(t('domains.stats.localView'))}</span>`;
    } else {
      const subscribed = items.filter((n) => n.subscribed).length;
      stats.innerHTML = `<span class="crt-tag">${escapeHtml(t('domains.stats.total', { count: items.length }))}</span>`
        + (subscribed > 0 ? `<span class="crt-tag">${escapeHtml(t('domains.stats.subscribed', { count: subscribed }))}</span>` : '');
    }
  }
  if (items.length === 0) {
    state.selectedNamespace = null;
    list.innerHTML = '';
    detail.innerHTML = '';
    if (layout) layout.hidden = true;
    if (empty) empty.hidden = false;
    if (note) note.hidden = false;
    return;
  }
  if (layout) layout.hidden = false;
  if (empty) empty.hidden = true;
  if (note) note.hidden = false;
  if (!items.some((n) => n.namespace === state.selectedNamespace)) {
    state.selectedNamespace = items[0].namespace;
  }
  const selected = items.find((n) => n.namespace === state.selectedNamespace);
  const taskNs = state.settings?.fleet?.namespace ?? null;
  list.innerHTML = items.map((n) => {
    const active = n.namespace === state.selectedNamespace;
    const isTask = taskNs !== null && n.namespace === taskNs;
    const meta = t('domains.item.count', { count: n.count })
      + (n.subscribed ? '' : t('domains.item.unsubscribed'))
      + (isTask ? t('domains.item.task') : '');
    return `<div class="sector-item${active ? ' is-active' : ''}">
      <button class="sector-main" data-sector="${escapeHtml(n.namespace)}" type="button">
        <span class="sector-dot${n.subscribed ? ' is-on' : ''}"></span>
        <span class="sector-name"><span class="ns-chip" style="background:${namespaceColor(n.namespace)}">${escapeHtml(n.namespace)}</span></span>
        <span class="sector-meta${n.subscribed ? '' : ' off'}">${meta}</span>
      </button>
      <button class="sector-more" type="button" data-domain-menu="${escapeHtml(n.namespace)}" title="${escapeHtml(t('common.more'))}" aria-label="${escapeHtml(t('common.moreActions'))}">⋯</button>
    </div>`;
  }).join('');
  renderDomainDetail(selected);

  list.querySelectorAll('[data-sector]').forEach((button) => {
    button.addEventListener('click', () => {
      state.selectedNamespace = button.dataset.sector;
      renderDomains();
    });
  });
  list.querySelectorAll('[data-domain-menu]').forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      openHandoff(button.dataset.domainMenu);
    });
  });
}

function renderDomainDetail(n) {
  const detail = $('#domain-detail');
  if (!n) {
    detail.innerHTML = '';
    return;
  }
  const writes = state.features.writes && !MOCK;
  const ns = n.namespace;
  const selfId = state.overview?.device?.deviceId ?? null;
  const subscribers = Array.isArray(n.subscribers) ? n.subscribers : [];
  const others = subscribers.filter((m) => m !== selfId);
  const othersText = others.slice(0, 4).map((m) => escapeHtml(m)).join(t('common.listSeparator'))
    + (others.length > 4 ? escapeHtml(t('domains.detail.andMore', { count: others.length })) : '');
  const relation = others.length === 0
    ? t('domains.detail.relationNone')
    : t('domains.detail.relationOthers', { devices: othersText });
  const ordered = [...subscribers].sort((a, b) => (a === selfId ? -1 : 0) - (b === selfId ? -1 : 0));
  const subscriberChips = subscribers.length
    ? ordered.map((m) => `<span class="member-chip is-effective">${m === selfId ? escapeHtml(t('common.self')) : escapeHtml(m)}</span>`).join(' ')
    : `<span class="muted">${escapeHtml(t('domains.detail.noSubscribers'))}</span>`;

  const rejoin = n.rejoinReset
    ? `<div class="ctx-row">
        <span>⟳ ${escapeHtml(t('domains.rejoin.note'))}</span>
        <button class="link-btn" type="button" data-rejoin="${escapeHtml(ns)}" ${writes ? '' : 'disabled'} title="${escapeHtml(writes ? t('domains.rejoin.title') : t('common.readOnlyMode'))}">${escapeHtml(t('domains.rejoin.action'))}</button>
      </div>`
    : '';

  const isTaskNs = (state.settings?.fleet?.namespace ?? null) === ns;
  const subscribeState = n.subscribed ? t('domains.subscribed') : t('domains.unsubscribed');
  detail.innerHTML = `<article class="sector-readout crt-surface crt-corners">
    <header class="readout-head">
      <span class="ns-chip" style="background:${namespaceColor(ns)}">${escapeHtml(ns)}</span>${isTaskNs ? `<span class="crt-tag">${escapeHtml(t('domains.taskTag'))}</span>` : ''}
      <span class="readout-meta">${escapeHtml(t('domains.detail.meta', { count: n.count, time: n.lastUpdatedAt ? formatTime(n.lastUpdatedAt) : '—' }))}</span>
      <span class="ns-subscribe"><label class="toggle" title="${escapeHtml(t('domains.subscribe.title'))}"><input id="ns-subscribe" type="checkbox" data-ns-subscribe="${escapeHtml(ns)}" aria-label="${escapeHtml(t('domains.subscribe.aria', { state: subscribeState }))}" ${n.subscribed ? 'checked' : ''} ${writes ? '' : 'disabled'}><span class="slider"></span></label><span class="readout-meta">${escapeHtml(subscribeState)}</span></span>
    </header>
    ${isTaskNs ? `<p class="muted" style="font-size:11px;margin:6px 0 0">${escapeHtml(t('domains.task.note'))}</p>` : ''}
    <p class="relation">${relation}</p>
    <p class="subscribe-note">${escapeHtml(t('domains.subscribe.note'))}</p>
    <details class="share" open>
      <summary>${escapeHtml(t('domains.detail.subscribers'))}</summary>
      <div class="share-row"><span class="lbl">${escapeHtml(t('domains.subscribed'))}</span><div class="chip-wrap">${subscriberChips}</div></div>
      <div class="share-row"><span class="lbl"></span><span class="share-hint">${escapeHtml(t('domains.detail.subscribersHint'))}</span></div>
    </details>
    ${rejoin}
    <div class="danger-zone">
      <button class="danger-link" type="button" data-handoff="${escapeHtml(ns)}" ${writes ? '' : 'disabled'}>${escapeHtml(t('domains.handoff.action'))}</button>
      <span class="hint">${escapeHtml(t('domains.handoff.hint'))}</span>
    </div>
  </article>`;

  bindDomainActions();
}

function bindDomainActions() {
  const detail = $('#domain-detail');
  detail.querySelectorAll('[data-ns-subscribe]').forEach((el) => {
    el.addEventListener('change', () => {
      const ns = el.dataset.nsSubscribe;
      const on = el.checked;
      const current = Array.isArray(state.settings?.sync?.subscriptions) ? state.settings.sync.subscriptions : [];
      const all = (state.namespaces ?? []).map((x) => x.namespace).filter((x) => x !== ns);
      const next = on
        ? (current.length === 0 ? [] : [...new Set([...current, ns])])
        : (current.length === 0 ? all : current.filter((x) => x !== ns));
      if (!on && current.length === 0) {
        void (async () => {
          const ok = await confirmModal({
            title: t('domains.unsubscribeSome.title'),
            body: t('domains.unsubscribeSome.body', { namespace: ns, count: all.length }),
            confirmLabel: t('common.confirm'),
          });
          if (!ok) {
            el.checked = true;
            return;
          }
          void applySubscription(ns, false, next);
        })();
        return;
      }
      void applySubscription(ns, on, next);
    });
  });
  detail.querySelectorAll('[data-rejoin]').forEach((button) => {
    button.addEventListener('click', () => doRejoin(button.dataset.rejoin));
  });
  detail.querySelectorAll('[data-handoff]').forEach((button) => {
    button.addEventListener('click', () => openHandoff(button.dataset.handoff));
  });
}

async function applySubscription(ns, active, nextNamespaces) {
  if (MOCK) {
    window.alert(t('common.mockReadOnly'));
    return;
  }
  try {
    await api('/admin/api/subscriptions', {
      method: 'POST',
      body: { namespace: ns, active, ...(nextNamespaces !== undefined ? { nextNamespaces } : {}) },
    });
    showToast(active ? t('domains.toast.subscribed', { namespace: ns }) : t('domains.toast.unsubscribed', { namespace: ns }));
    await refresh();
  } catch (error) {
    window.alert(t('common.operationFailed', { message: localizeError(error, 'errors.unknown') }));
    await refresh();
  }
}

function openNamespaceNew() {
  if (MOCK) {
    window.alert(t('common.mockReadOnly'));
    return;
  }
  const modal = $('#namespace-new-modal');
  const input = $('#namespace-new-name');
  const error = $('#namespace-new-error');
  if (!modal || !input) return;
  if (error) { error.hidden = true; error.textContent = ''; }
  input.value = '';
  modal.hidden = false;
  setTimeout(() => input.focus(), 0);
}

function closeNamespaceNew() {
  const modal = $('#namespace-new-modal');
  if (modal) modal.hidden = true;
}

async function createNamespace(rawName) {
  if (MOCK) {
    window.alert(t('common.mockReadOnly'));
    return;
  }
  const namespace = String(rawName ?? '').trim();
  const error = $('#namespace-new-error');
  const showError = (message) => {
    if (!error) return;
    error.textContent = message;
    error.hidden = false;
  };
  if (namespace.length === 0) {
    showError(t('domains.create.error.empty'));
    return;
  }
  try {
    // 服务端默认自订阅（active:true）：创建完就能写；用户仍可随时退订。
    await api('/admin/api/namespaces', { method: 'POST', body: { namespace, subscribe: true } });
    state.selectedNamespace = namespace;
    closeNamespaceNew();
    await refresh();
    showToast(t('domains.create.success', { namespace }));
  } catch (err) {
    showError(t('domains.create.failed', { message: localizeError(err, 'errors.unknown') }));
  }
}

function submitNamespaceNew() {
  void createNamespace($('#namespace-new-name')?.value ?? '');
}

async function doRejoin(ns) {
  if (MOCK) {
    window.alert(t('common.mockReadOnly'));
    return;
  }
  const ok = await confirmModal({
    title: t('domains.rejoin.confirmTitle', { namespace: ns }),
    body: t('domains.rejoin.confirmBody', { namespace: ns }),
    confirmLabel: t('domains.rejoin.confirmAction'),
  });
  if (!ok) return;
  try {
    const result = await api(`/admin/api/namespaces/${encodeURIComponent(ns)}/rejoin`, { method: 'POST', body: {} });
    if (result?.ok) showToast(t('domains.rejoin.toast.done', { namespace: ns }));
    else showToast(t('domains.rejoin.toast.failed', { reason: localizeReasonText(result?.reason, 'domains.rejoin.failedFallback') || t('domains.rejoin.failedFallback') }));
    await refresh();
  } catch (error) {
    window.alert(t('common.operationFailed', { message: localizeError(error, 'errors.unknown') }));
  }
}

// ---------- 退出并交接（plan 预检 + 强确认；force 不提供） ----------

let handoffNs = null;

function renderHandoffCopy() {
  if (!handoffNs) return;
  const title = $('#handoff-title');
  const desc = $('#handoff-desc');
  if (title) title.textContent = t('handoff.title', { namespace: handoffNs });
  if (desc) desc.textContent = t('handoff.desc');
}

function openHandoff(ns) {
  handoffNs = ns;
  renderHandoffCopy();
  $('#handoff-successor').value = '';
  $('#handoff-result').hidden = true;
  $('#handoff-result').textContent = '';
  $('#handoff-confirm').disabled = true;
  $('#handoff').hidden = false;
}

async function runHandoffPlan() {
  const ns = handoffNs;
  const successor = ($('#handoff-successor').value ?? '').trim();
  if (!ns || !successor) return;
  const pre = $('#handoff-result');
  try {
    const plan = await api(`/admin/api/namespaces/${encodeURIComponent(ns)}/handoff-plan?successor=${encodeURIComponent(successor)}`);
    pre.hidden = false;
    pre.textContent = JSON.stringify(plan, null, 2);
    $('#handoff-confirm').disabled = plan?.ok !== true;
  } catch (error) {
    pre.hidden = false;
    pre.textContent = t('handoff.planFailed', { message: localizeError(error, 'errors.unknown') });
    $('#handoff-confirm').disabled = true;
  }
}

async function confirmHandoff() {
  const ns = handoffNs;
  const successor = ($('#handoff-successor').value ?? '').trim();
  if (!ns || !successor) return;
  const ok = await confirmModal({
    title: t('handoff.confirmTitle', { namespace: ns }),
    body: t('handoff.confirmBody', { namespace: ns, successor }),
    confirmLabel: t('handoff.confirmLabel'),
  });
  if (!ok) return;
  try {
    const result = await api(`/admin/api/namespaces/${encodeURIComponent(ns)}/leave`, { method: 'POST', body: { successor } });
    showToast(result?.ok
      ? t('handoff.toast.done', { namespace: ns })
      : t('handoff.toast.aborted', { reason: localizeReasonText(result?.reason, 'handoff.abortedFallback') || t('handoff.abortedFallback') }));
    $('#handoff').hidden = true;
    await refresh();
  } catch (error) {
    window.alert(t('common.operationFailed', { message: localizeError(error, 'errors.unknown') }));
  }
}

// ---------- 设置卡（本机；运行时 vs 需改配置重启） ----------

// ---------- 设置卡：常用配置编辑器（curated；保存写入 config.json，需重启生效） ----------

// A：编辑器字段元数据来自**服务端单一真源**（config-schema.mjs → /admin/api/settings.configSchema）；
// 控制台不再重复声明字段（曾散在 serve/admin/console/settings-ia 四处 → 漂移）。
// 曝光面：editable 渲染编辑器；status-only 只读展示（自动池 / 推导状态）；internal 不出现在 GUI。

let CONFIG_FIELDS_BY_PATH = new Map();

/** IA 字段展示文案：key 优先（locale pack），缺 key 时回退中文兜底。 */
function localizedFieldCopy(path) {
  const copy = IA_FIELD_COPY[path];
  if (!copy) return {};
  const { labelKey = null, helpKey = null, warnKey = null, ...rest } = copy;
  return {
    ...rest,
    ...(labelKey ? { label: t(labelKey) } : {}),
    ...(helpKey ? { help: t(helpKey) } : {}),
    ...(warnKey ? { warn: t(warnKey) } : {}),
  };
}

/**
 * config-schema 的 ui 文案：labelKey / helpKey / warnKey / optionKeys 优先（t 渲染）；
 * 中文 label/help/warn/options 仅作 catalog 缺 key 时的兜底，不进入英文界面。
 */
function localizeSchemaUi(ui = {}) {
  const { labelKey = null, helpKey = null, warnKey = null, optionKeys = null, ...rest } = ui;
  const localized = { ...rest };
  if (labelKey) localized.label = t(labelKey);
  if (helpKey) localized.help = t(helpKey);
  if (warnKey) localized.warn = t(warnKey);
  if (Array.isArray(ui.options)) {
    localized.options = ui.options.map(([value, label]) => [
      value,
      optionKeys?.[value] ? t(optionKeys[value]) : label,
    ]);
  }
  return localized;
}

function rebuildConfigFields() {
  const list = Array.isArray(state.settings?.configSchema) ? state.settings.configSchema : [];
  CONFIG_FIELDS_BY_PATH = new Map(list.map((entry) => [entry.path, {
    path: entry.path,
    kind: entry.kind,
    requiresRestart: entry.requiresRestart !== false,
    ...localizeSchemaUi(entry.ui ?? {}),
    // 展示层覆盖：短帮助/统一词；校验、默认值与写入行为仍由服务端 schema 决定。
    ...localizedFieldCopy(entry.path),
  }]));
}

function configFields() {
  return [...CONFIG_FIELDS_BY_PATH.values()];
}

// D：服务端三元组（已配置 / 实际 / 未生效原因）按 path 索引——原因由服务端计算，前端只渲染。
function effectiveRowOf(path) {
  const rows = Array.isArray(state.settings?.effective) ? state.settings.effective : [];
  return rows.find((row) => row.path === path) ?? null;
}

function statusRows() {
  const schema = Array.isArray(state.settings?.statusSchema) ? state.settings.statusSchema : [];
  return schema.map((entry) => {
    const ui = localizeSchemaUi(entry.ui ?? {});
    const row = { ...entry, ...(effectiveRowOf(entry.path) ?? {}), label: ui.label ?? entry.path };
    // reason 保持服务端原文（逻辑判定/诊断导出仍用它）；reasonText 只负责界面文案。
    return { ...row, reasonText: localizeEffectiveReason(entry.path, row.reason) };
  });
}

// configSchema/statusSchema 不包含 internal；待重启横幅仍可能列出「可写 internal」（API 写入）。
const INTERNAL_LABEL_KEYS = {
  'sync.antiEntropy.intervalMs': 'settings.schema.internal.antiEntropyInterval.label',
  'sync.antiEntropy.jitterRatio': 'settings.schema.internal.jitterRatio.label',
  'sync.snapshotThreshold': 'settings.schema.internal.snapshotThreshold.label',
  'semantic.minScore': 'settings.schema.internal.semanticMinScore.label',
  'network.libp2p.relayUnlimited': 'settings.schema.internal.relayUnlimited.label',
};

/** 字段展示名（可编辑 / 只读 / 可写 internal 三套来源；均缺时返回 null）。 */
function schemaLabelFor(path) {
  const editable = CONFIG_FIELDS_BY_PATH.get(path);
  if (editable?.label) return editable.label;
  const status = statusRows().find((row) => row.path === path);
  if (status?.label) return status.label;
  const internalKey = INTERNAL_LABEL_KEYS[path];
  return internalKey ? t(internalKey) : null;
}
// ---------- 待重启（pendingRestart）：配置已保存，但当前实例尚未重启 ----------
// 服务端 settings.pendingRestart 列出「磁盘值与启动快照不一致」的 curated 配置项（形如 { path, file, running }）。

const RESTART_LABELS = {
  'sync.autoSync': 'settings.restartLabel.autoSync',
  'sync.pushOnWrite': 'settings.restartLabel.pushOnWrite',
};

function pendingRestartItems() {
  return Array.isArray(state.settings?.pendingRestart) ? state.settings.pendingRestart : [];
}

function restartLabel(path) {
  const key = RESTART_LABELS[path];
  return schemaLabelFor(path) ?? (key ? t(key) : path);
}

// 服务由 launchd/systemd/计划任务拉起（注入 MEBULAR_SERVICE_KIND/SHA）→ service restart；否则给 nohup 启动命令。
// R-1 高-4：路径不写死 ~/.mebular——优先用服务端上报的真实 home（state.service.home）。
function restartCommand() {
  const home = state.service?.home;
  return state.settings?.restart?.serviceManaged
    ? 'mebular service restart'
    : `nohup mebular serve > ${home ?? '<MEBULAR_HOME>'}/serve.log 2>&1 &`;
}

function formatRestartValue(value) {
  if (value === null || value === undefined) return t('settings.editor.unset');
  if (Array.isArray(value)) return value.length ? value.join(', ') : t('settings.editor.unset');
  if (typeof value === 'boolean') return value ? t('settings.editor.on') : t('settings.editor.off');
  return String(value);
}

/** G：最近一次「保存即生效」结果横幅（绿=已生效 / 红=未按预期生效 / 红=已回滚）。
 *  - in-progress：重启中（页面已在等待恢复）
 *  - applied 且 verify 全 ok：绿色「已生效（字段清单）」
 *  - applied 但有 verify.ok===false：红色「未按预期生效：<字段>（已配置 X / 实际 Y）」
 *  - rolled-back / rollback-failed：红色「未按预期生效（原因：…）：已回滚」
 */
function applyResultBanner() {
  const apply = state.settings?.lastApply;
  if (!apply || typeof apply.status !== 'string') return '';
  const labelOf = (path) => CONFIG_FIELDS_BY_PATH.get(path)?.label ?? path;
  const fields = Array.isArray(apply.fields) ? apply.fields : [];
  const fieldText = fields.length ? fields.map(labelOf).join(t('common.listSeparator')) : t('settings.apply.fieldsNone');
  if (apply.status === 'in-progress') {
    return `<div class="pending-restart" data-apply-result="in-progress" title="${escapeHtml(`${t('settings.apply.inProgress.note', { fields: fields.join(', ') })}`)}">
      <span class="crt-tag crt-tag-warn">${escapeHtml(t('settings.apply.inProgress.tag'))}</span>
      <span class="pending-restart-head"><span class="muted">${escapeHtml(t('settings.apply.inProgress.short'))}</span></span>
    </div>`;
  }
  if (apply.status === 'applied') {
    const verify = Array.isArray(apply.verify) ? apply.verify : [];
    const failed = verify.filter((row) => row.ok === false);
    if (failed.length > 0) {
      const detail = failed.map((row) => `${labelOf(row.path)} (${row.path}) ${t('settings.apply.fieldDetail', {
        configured: formatRestartValue(row.configured),
        actual: formatRestartValue(row.actual),
      })}${row.reason ? ` · ${localizeEffectiveReason(row.path, String(row.reason))}` : ''}`).join('；');
      return `<div class="pending-restart is-error" data-apply-result="mismatch" title="${escapeHtml(detail)}">
        <span class="crt-tag crt-tag-error">${escapeHtml(t('settings.apply.mismatch.tag'))}</span>
        <span class="pending-restart-head"><span class="muted">${escapeHtml(t('settings.apply.mismatch.summary', { count: failed.length }))}</span></span>
        <span class="pending-restart-list">${escapeHtml(failed.map((row) => labelOf(row.path)).join(t('common.listSeparator')))}</span>
      </div>`;
    }
    return `<div class="pending-restart is-ok" data-apply-result="applied" title="${escapeHtml(t('settings.apply.applied.note', { time: String(apply.at ?? '') }))}">
      <span class="crt-tag crt-tag-ok">${escapeHtml(t('settings.apply.applied.tag'))}</span>
      <span class="pending-restart-head"><span class="muted">${escapeHtml(fieldText)}</span></span>
    </div>`;
  }
  if (apply.status === 'rolled-back' || apply.status === 'rollback-failed' || apply.status === 'failed') {
    const rolled = apply.status === 'rolled-back';
    return `<div class="pending-restart is-error" data-apply-result="${escapeHtml(apply.status)}">
      <span class="crt-tag crt-tag-error">${escapeHtml(t('settings.apply.mismatch.tag'))}</span>
      <span class="pending-restart-head"><span class="muted">${escapeHtml(t(rolled ? 'settings.apply.rolledBack' : 'settings.apply.rollbackFailed'))}</span></span>
    </div>`;
  }
  return '';
}

function pendingRestartBadge() {
  const count = pendingRestartItems().length;
  return count > 0 ? `<span class="crt-tag crt-tag-warn">${escapeHtml(t('settings.pending.count', { count }))}</span>` : '';
}

function pendingRestartBanner() {
  const items = pendingRestartItems();
  if (items.length === 0) return '';
  const envOverrides = Array.isArray(state.settings?.pendingRestartEnvOverrides) ? state.settings.pendingRestartEnvOverrides : [];
  const cmd = restartCommand();
  const managed = state.settings?.restart?.serviceManaged === true;
  const names = items.map((item) => restartLabel(item.path)).join(t('common.listSeparator'));
  const detail = items.map((item) => `${item.path} · ${restartLabel(item.path)} ${t('settings.apply.fieldDetail', {
    configured: formatRestartValue(item.file),
    actual: formatRestartValue(item.running),
  })} · ${t('settings.pending.reason', { reason: String(localizeEffectiveReason(item.path, item.reason) || t('settings.pending.reasonFallback')) })}`).join('；')
    + (envOverrides.length > 0 ? ` · ${t('settings.pending.noteEnv', { vars: envOverrides.join(', ') })}` : '')
    + (managed ? '' : ` · ${t('settings.pending.manual')}`);
  return `<div class="pending-restart" data-pending-restart="1" title="${escapeHtml(detail)}">
    <span class="crt-tag crt-tag-warn">${escapeHtml(t('settings.pending.count', { count: items.length }))}</span>
    <span class="pending-restart-head"><span class="muted">${escapeHtml(`${names} ${t('settings.pending.head')}`)}</span></span>
    <div class="pending-restart-cmd">
      <button class="btn btn-small btn-crt" type="button" data-cfg-action="restart" ${state.features?.writes && !MOCK ? '' : 'disabled'}>${escapeHtml(t('settings.pending.restart'))}</button>
      <button class="btn btn-small btn-crt" type="button" data-copy="${escapeHtml(cmd)}">${escapeHtml(t('settings.pending.copyCommand'))}</button>
    </div>
  </div>`;
}

function cfgGet(obj, path) {
  return path.split('.').reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), obj);
}

function cfgSet(root, path, value) {
  const keys = path.split('.');
  let node = root;
  for (const key of keys.slice(0, -1)) {
    if (!node[key] || typeof node[key] !== 'object') node[key] = {};
    node = node[key];
  }
  node[keys[keys.length - 1]] = value;
}

function currentConfigFile() {
  return state.rawConfig?.config ?? {};
}

function formatRuntimeValue(value) {
  if (value === undefined || value === null) return '—';
  // config-schema 对敏感文本字段只回「已配置」哨兵值；按当前 locale 渲染。
  if (value === SCHEMA_CONFIGURED_VALUE) return t('settings.schema.value.configured');
  if (Array.isArray(value)) return value.length ? value.join(', ') : t('settings.editor.emptyDefault');
  if (typeof value === 'boolean') return value ? t('settings.editor.on') : t('settings.editor.off');
  return String(value);
}

function fieldInitial(field) {
  const raw = cfgGet(currentConfigFile(), field.path);
  if (raw !== undefined) return { value: raw, isDefault: false };
  // 未写入 config.json：用服务端三元组的「实际」值（= 运行时生效值）作为初值，避免卡片失真
  const row = effectiveRowOf(field.path);
  if (row) return { value: row.actual ?? field.default ?? null, isDefault: true };
  return { value: field.default ?? null, isDefault: true };
}

function fieldToConfig(field, formValue) {
  if (field.type === 'bool') return Boolean(formValue);
  if (field.type === 'minutes') {
    const n = Number(formValue);
    return formValue === '' || !Number.isFinite(n) || n <= 0 ? null : Math.round(n * 60000);
  }
  if (field.type === 'number') {
    const n = Number(formValue);
    return formValue === '' || !Number.isFinite(n) ? null : n;
  }
  if (field.type === 'list') {
    return String(formValue ?? '').split(/[,，\n]/).map((x) => x.trim()).filter(Boolean);
  }
  if (field.type === 'select') return String(formValue);
  return String(formValue ?? '').trim();
}

function normalizedFieldValue(field) {
  const v = fieldInitial(field).value;
  if (field.type === 'bool') return Boolean(v);
  if (field.type === 'minutes') return typeof v === 'number' ? v : null;
  if (field.type === 'number') return typeof v === 'number' ? v : null;
  if (field.type === 'list') return Array.isArray(v) ? v : [];
  if (field.type === 'select') return typeof v === 'string' ? v : (field.options?.[0]?.[0] ?? '');
  return typeof v === 'string' ? v : '';
}

function collectConfigChanges(root) {
  const changes = [];
  for (const field of configFields()) {
    const el = root.querySelector(`[data-cfg-path="${CSS.escape(field.path)}"]`);
    if (!el) continue;
    const next = fieldToConfig(field, field.type === 'bool' ? el.checked : el.value);
    const current = normalizedFieldValue(field);
    if (JSON.stringify(next) === JSON.stringify(current)) continue;
    changes.push({ path: field.path, value: next });
  }
  return changes;
}

/**
 * D：三元组渲染（已配置 X / 实际 Y / **未生效原因**）。
 * configured/actual/reason 均由服务端 /admin/api/settings.effective 计算（单一真源，前端不推导）。
 * 轮 C · 呈现分级：三元组相等（且无异常原因）时收成一行「生效中」；异常才完整呈现。
 */
function reasonIsFatal(reason) {
  return /(失败|被占|占用|未生效|无法|拒绝|EADDRINUSE|缺证书|MCP_INSECURE_CONFIG)/i.test(String(reason ?? ''));
}

/**
 * 行状态单一判定：runtimeCompareLine（异常三元组）与 runtimeStatusCell（右侧状态列）共用。
 * status: ok=生效中 / pending=待重启 / mismatch=未生效 / none=无 effective 行（如模型来源）。
 */
function runtimeFieldState(field) {
  const row = effectiveRowOf(field.path);
  if (!row) return { row: null, status: 'none' };
  const configured = row.configured;
  const actual = row.actual;
  const mismatch = configured !== null && configured !== undefined
    && JSON.stringify(configured ?? null) !== JSON.stringify(actual ?? null);
  const reason = typeof row.reason === 'string' && row.reason.length > 0 ? row.reason : '';
  // 「已生效：… / 已装配：…」是生效说明，不是未生效原因；其它原因才作为异常自动出现。
  // 布尔开关本就关闭时（如语义召回未启用），原因属于「为什么没开」的说明 → 收进详情，不占常显。
  const infoReason = reason.length > 0 && /^(已生效|已装配)/.test(reason);
  const boolOff = field.type === 'bool' && configured !== true && actual !== true && !reasonIsFatal(reason);
  const showReason = reason.length > 0 && !infoReason && !boolOff;
  const pendingItem = pendingRestartItems().find((item) => item.path === field.path) ?? null;
  // 待重启优先于「未生效」：保存值尚未加载时，先提示需要重启。
  const status = pendingItem ? 'pending' : (mismatch || showReason ? 'mismatch' : 'ok');
  return { row, status, configured, actual, mismatch, showReason, pendingItem };
}

function runtimeCompareLine(field) {
  const s = runtimeFieldState(field);
  // 常态不占行：只有待重启/不一致/未生效时才在字段下展开。
  if (!s.row || s.status === 'ok') return '';
  const { configured, actual, mismatch, showReason, pendingItem } = s;
  const reason = typeof s.row.reason === 'string' ? s.row.reason : '';
  const reasonText = localizeEffectiveReason(field.path, reason);
  return `<p class="cfg-effective${mismatch ? ' is-mismatch' : ''}" data-cfg-state="exception">`
    + `<span><span class="cfg-eff-key">${escapeHtml(t('settings.editor.configured'))}</span> ${escapeHtml(formatRuntimeValue(configured))}</span>`
    + '<span>/</span>'
    + `<span><span class="cfg-eff-key">${escapeHtml(t('settings.editor.actual'))}</span> ${escapeHtml(formatRuntimeValue(actual))}</span>`
    + (pendingItem ? `<span class="cfg-pending"><span class="cfg-eff-key">${escapeHtml(t('settings.editor.pendingKey'))}</span> ${escapeHtml(t('settings.editor.pendingValue', { saved: formatRestartValue(pendingItem.file), current: formatRestartValue(pendingItem.running) }))}</span>` : '')
    + (showReason ? `<span class="cfg-reason"><span class="cfg-eff-key">${escapeHtml(t('settings.editor.reasonKey'))}</span> ${escapeHtml(reasonText)}</span>` : '')
    + (mismatch && !showReason ? `<span class="cfg-warn">${escapeHtml(t('settings.editor.mismatch'))}</span>` : '')
    + '</p>';
}

/** 右侧状态列：正常=纯文字「生效中」；异常=琥珀「待重启 / 未生效」；无 effective 行留空。 */
function runtimeStatusCell(field) {
  const s = runtimeFieldState(field);
  if (s.status === 'none') return '<span class="cfg-status" data-cfg-status="none"></span>';
  const label = s.status === 'ok'
    ? t('settings.editor.inEffect')
    : s.status === 'pending'
      ? t('settings.editor.pendingShort')
      : t('settings.editor.mismatchShort');
  return `<span class="cfg-status${s.status === 'ok' ? ' is-ok' : ' is-warn'}" data-cfg-status="${s.status}">${escapeHtml(label)}</span>`;
}

/** 收进「详情」的原因（仅布尔开关关闭时的说明；异常原因仍走常显三元组）。 */
function runtimeFoldedReason(field) {
  if (field.type !== 'bool' || field.hideStatusReason) return '';
  const row = effectiveRowOf(field.path);
  if (!row) return '';
  const configured = row.configured;
  const actual = row.actual;
  if (configured === true || actual === true) return '';
  const reason = typeof row.reason === 'string' ? row.reason.trim() : '';
  if (!reason || /^(已生效|已装配)/.test(reason) || reasonIsFatal(reason)) return '';
  return localizeEffectiveReason(field.path, reason);
}

function renderCfgField(field) {
  const initial = fieldInitial(field);
  const value = Object.prototype.hasOwnProperty.call(state.cfgDraft, field.path)
    ? state.cfgDraft[field.path]
    : (field.type === 'bool' ? Boolean(initial.value)
      : field.type === 'minutes' ? (typeof initial.value === 'number' ? Math.round((initial.value / 60000) * 100) / 100 : '')
      : field.type === 'number' ? (typeof initial.value === 'number' ? initial.value : '')
      : field.type === 'list' ? (Array.isArray(initial.value) ? initial.value.join(', ') : '')
      : field.type === 'select' ? (typeof initial.value === 'string' ? initial.value : field.options[0][0])
      : (typeof initial.value === 'string' ? initial.value : ''));
  const id = `cfg-${field.path.replace(/\./g, '-')}`;
  const helpTitle = [field.help, field.warn].filter(Boolean).join(' ');
  const controlTitle = helpTitle ? ` title="${escapeHtml(helpTitle)}"` : '';
  // 空输入时把「默认值 / 短提示」收进 placeholder；有值时 placeholder 不显示，帮助在聚焦时展开。
  const defaultHint = initial.isDefault && field.default !== null && field.default !== undefined
    ? t('settings.editor.defaultHint', { value: field.default }) : '';
  const placeholderText = field.placeholder || defaultHint || field.help || '';
  let control;
  if (field.type === 'bool') {
    control = `<label class="toggle cfg-toggle"${controlTitle}><input id="${id}" type="checkbox" data-cfg-path="${escapeHtml(field.path)}" ${value ? 'checked' : ''}><span class="slider"></span></label>`;
  } else if (field.type === 'select') {
    control = `<select id="${id}" class="crt-input" data-cfg-path="${escapeHtml(field.path)}"${controlTitle}>`
      + field.options.map(([v, label]) => `<option value="${escapeHtml(v)}" ${v === value ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('')
      + '</select>';
  } else {
    const type = field.type === 'number' || field.type === 'minutes' ? 'number' : 'text';
    const attrs = [
      field.type === 'number' || field.type === 'minutes' ? `step="${field.step ?? 1}"` : '',
      field.min !== undefined ? `min="${field.min}"` : '',
      field.max !== undefined ? `max="${field.max}"` : '',
      placeholderText ? `placeholder="${escapeHtml(placeholderText)}"` : '',
      controlTitle,
    ].filter(Boolean).join(' ');
    control = `<input id="${id}" class="crt-input cfg-input" type="${type}" data-cfg-path="${escapeHtml(field.path)}" value="${escapeHtml(String(value))}" ${attrs} />`;
  }
  const hasDefault = field.default !== null && field.default !== undefined && field.default !== '';
  const defaultTag = initial.isDefault && hasDefault ? `<span class="cfg-default">${escapeHtml(t('settings.editor.default'))}</span>` : '';
  const warnMark = field.warn ? `<span class="cfg-warn-mark" title="${escapeHtml(t('settings.editor.riskTitle'))}" aria-label="${escapeHtml(t('settings.editor.riskAria'))}">⚠</span>` : '';
  const foldedReason = runtimeFoldedReason(field);
  const helpBits = [
    field.help ? `<p class="cfg-help muted">${escapeHtml(field.help)}</p>` : '',
    foldedReason ? `<p class="cfg-help muted">${escapeHtml(foldedReason)}</p>` : '',
  ].filter(Boolean);
  // 风险说明与异常三元组都放在 40px 行之外：行下静态 11px 警告，默认可见、不依赖 focus。
  const warnLine = field.warn ? `<p class="settings-warn-line cfg-warn-line">⚠ ${escapeHtml(field.warn)}</p>` : '';
  return `<div class="cfg-row">
    <label class="cfg-label" for="${id}">${escapeHtml(field.label)}${defaultTag}${warnMark}</label>
    <div class="cfg-control">${control}</div>
    ${runtimeStatusCell(field)}
    ${helpBits.join('')}
  </div>${warnLine}${runtimeCompareLine(field)}`;
}

// 单一行模板：label | value | action 三列固定（动作列不撑高行；空值统一 muted 占位）
function kvRow(label, value, copyPayload = null, options = {}) {
  return { label, value, copyPayload, ...options };
}

function copyRowOf(label, value) {
  return kvRow(label, `<code>${escapeHtml(value)}</code>`, value);
}

function emptyRowOf(label, text) {
  return kvRow(label, `<span class="kv-empty">${escapeHtml(text)}</span>`, null);
}

function kvRows(rows) {
  const hasActions = rows.some((row) => row.copyPayload !== null && row.copyPayload !== undefined);
  const body = rows.map((row) => {
    const meta = row.meta
      ? `<span class="kv-meta" title="${escapeHtml(row.meta)}">${escapeHtml(row.meta)}</span>`
      : '';
    const value = row.tone
      ? `<span class="kv-inline"><span class="kv-dot ${escapeHtml(row.tone)}" aria-hidden="true"></span>${row.value}</span>`
      : row.value;
    return `<div class="kv-row"><dt>${escapeHtml(row.label)}</dt>`
      + `<dd class="kv-value${row.meta ? ' has-meta' : ''}">${value}${meta}</dd>`
      + `<dd class="kv-action">${row.copyPayload === null || row.copyPayload === undefined
        ? ''
        : `<button class="btn btn-small btn-crt" type="button" data-copy="${escapeHtml(row.copyPayload)}">${escapeHtml(t('common.copy'))}</button>`}</dd></div>`;
  }).join('');
  return `<dl class="settings-kv${hasActions ? '' : ' settings-kv-no-action'}">${body}</dl>`;
}

// 主值 + 次行（已配置 / 实际）；一致=暗色，不一致=警示色；长值换行悬挂在值列
function valueWithEffective(mainHtml, { configured, effective }) {
  const mismatch = configured !== undefined && JSON.stringify(configured ?? null) !== JSON.stringify(effective ?? null);
  return `<span class="kv-main">${mainHtml}</span>`
    + `<span class="kv-sub${mismatch ? ' is-mismatch' : ''}">`
    + `<span>${escapeHtml(t('settings.editor.configured'))} ${escapeHtml(formatRuntimeValue(configured))}</span>`
    + `<span>/</span>`
    + `<span>${escapeHtml(t('settings.editor.actual'))} ${escapeHtml(formatRuntimeValue(effective))}</span>`
    + (mismatch ? `<span class="cfg-warn">${escapeHtml(t('settings.editor.mismatch'))}</span>` : '')
    + '</span>';
}

function fieldOf(path) {
  const field = CONFIG_FIELDS_BY_PATH.get(path);
  // 容错：schema 缺项（旧服务端 / 载荷异常）时退化为文本行，不整页崩
  if (!field) return { path, type: 'text', label: path, help: t('settings.editor.notInSchema') };
  return field;
}

function renderEditor(paths) {
  return `<div class="cfg-editor">${paths.map((path) => renderCfgField(fieldOf(path))).join('')}</div>`;
}

/** v2 分组：10px 标签在面板外 + 一层内嵌面板；只读用后缀，不再挂 pill。 */
function settingsSectionHtml({ id, title, desc = '', chip = '', body = '', foot = '', suffix = '', hint = '' }) {
  const contextTitle = [hint, desc, foot].filter(Boolean).join(' ');
  return `
    <section class="settings-group" data-settings-section="${escapeHtml(id)}"${contextTitle ? ` title="${escapeHtml(contextTitle)}"` : ''}>
      <div class="settings-group-head">
        <h3>${escapeHtml(title)}</h3>
        ${suffix ? `<span class="settings-group-suffix">· ${escapeHtml(suffix)}</span>` : ''}
        ${chip || ''}
      </div>
      <div class="settings-group-body">${body}</div>
      ${desc ? `<p class="settings-group-desc">${escapeHtml(desc)}</p>` : ''}
      ${foot ? `<p class="settings-group-foot">${escapeHtml(foot)}</p>` : ''}
    </section>`;
}

/** IA 分区标题/说明：key 优先（locale pack），缺 key 时回退中文兜底。 */
function localizedSection(section) {
  return {
    ...section,
    title: section.titleKey ? t(section.titleKey) : section.title,
    desc: section.descKey ? t(section.descKey) : section.desc,
  };
}

function renderAdvancedSections() {
  return IA_ADVANCED_SECTIONS.map((section) => {
    const copy = localizedSection(section);
    return settingsSectionHtml({
      id: copy.id,
      title: copy.title,
      desc: copy.desc,
      body: renderEditor(copy.fields),
    });
  }).join('');
}

function renderMcpSections() {
  const pending = pendingRestartItems().filter((item) => String(item.path) === 'mcp.http.port');
  const warning = pending.length > 0
    ? `<p class="settings-warn-line">${pending.map((item) => escapeHtml(t('settings.mcp.pendingLine', {
      configured: formatRestartValue(item.file),
      running: formatRestartValue(item.running),
    }))).join(' ')}</p>`
    : '';
  return IA_MCP_SECTIONS.map((section) => {
    const copy = localizedSection(section);
    return settingsSectionHtml({
      id: copy.id,
      title: copy.title,
      desc: copy.desc,
      body: `${renderEditor(copy.fields)}${section.id === 'connection' ? warning : ''}`,
    });
  }).join('');
}

// ---------- Mobile v1 · 控制器 / 配对 / Join via phone ----------

function mobileErrorFromResult(result, fallback = 'controllers_failed') {
  const error = new Error(result?.message ?? fallback);
  error.status = result?.status ?? 0;
  error.code = result?.code ?? fallback;
  error.payload = { error: error.code, message: error.message };
  return error;
}

async function requestMobileControllers() {
  if (host.capabilities.mobileControllers) {
    const result = await host.mobileControllers();
    if (!result?.ok) throw mobileErrorFromResult(result);
    return result.data ?? {};
  }
  return api('/admin/api/controllers');
}

async function requestMobilePairing() {
  if (host.capabilities.mobileControllers) {
    const result = await host.mobilePair();
    if (!result?.ok) throw mobileErrorFromResult(result, 'pairing_failed');
    return result.data ?? {};
  }
  return api('/admin/api/controllers/pairing', { method: 'POST', body: {} });
}

async function requestMobileRevoke(grantId, subject) {
  if (host.capabilities.mobileControllers) {
    const result = await host.mobileRevoke(grantId, subject);
    if (!result?.ok) throw mobileErrorFromResult(result, 'revoke_failed');
    return result.data ?? {};
  }
  const body = revokeRequestBody({ grantId, subject }) ?? { grantId };
  return api('/admin/api/controllers/revoke', { method: 'POST', body });
}

function mobileQrDataUrl(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const svg = qr.createSvgTag({ cellSize: 4, margin: 1 });
  return `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}`;
}

let mobilePairingTimer = null;

function stopMobilePairingTimer() {
  if (mobilePairingTimer !== null) {
    clearInterval(mobilePairingTimer);
    mobilePairingTimer = null;
  }
}

function clearMobilePairing() {
  stopMobilePairingTimer();
  state.mobile.pairing = null;
  state.mobile.pairingError = null;
}

function startMobilePairingTimer() {
  stopMobilePairingTimer();
  mobilePairingTimer = setInterval(() => {
    const pairing = state.mobile?.pairing;
    if (!pairing) { stopMobilePairingTimer(); return; }
    const countdown = pairingCountdown(pairing.expiresAt);
    const el = document.querySelector('[data-mobile-countdown]');
    if (el) el.textContent = countdown.text;
    if (countdown.expired && !pairing.expired) {
      pairing.expired = true;
      stopMobilePairingTimer();
      lastSettingsSignature = null;
      if (!$('#settings').hidden && state.settingsTab === 'mobile') renderSettings('mobile');
    }
  }, 1000);
}

async function loadMobileControllers({ force = false } = {}) {
  if (state.mobile.loading) return;
  if (!force && state.mobile.loadedAt > 0) return;
  state.mobile.loading = true;
  state.mobile.error = null;
  lastSettingsSignature = null;
  if (state.settingsTab === 'mobile' && !$('#settings').hidden) renderSettings('mobile');
  try {
    const data = await requestMobileControllers();
    state.mobile.data = data;
    state.mobile.error = null;
    state.mobile.loadedAt = Date.now();
  } catch (error) {
    state.mobile.data = null;
    state.mobile.error = error;
    state.mobile.loadedAt = Date.now();
  } finally {
    state.mobile.loading = false;
    lastSettingsSignature = null;
    if (state.settingsTab === 'mobile' && !$('#settings').hidden) renderSettings('mobile');
  }
}

function ensureMobileControllers() {
  if (!state.mobile.loading && state.mobile.loadedAt === 0) void loadMobileControllers();
}

async function startMobilePairing() {
  state.mobile.pairingError = null;
  state.mobile.pairing = null;
  lastSettingsSignature = null;
  renderSettings('mobile');
  try {
    const data = await requestMobilePairing();
    const built = buildPairingPayload(data);
    if (!built.ok) {
      const error = new Error(t('settings.mobile.pair.incomplete'));
      error.payload = { error: built.code, missing: built.missing };
      throw error;
    }
    state.mobile.pairing = {
      uri: built.uri,
      qrDataUrl: mobileQrDataUrl(built.uri),
      expiresAt: built.payload.session.expiresAt,
      expired: false,
      payload: built.payload,
    };
    state.mobile.loadedAt = 0; // 配对成功后刷新列表，grant 出现在下一次读取里
    startMobilePairingTimer();
  } catch (error) {
    state.mobile.pairingError = error;
  } finally {
    lastSettingsSignature = null;
    if (state.settingsTab === 'mobile' && !$('#settings').hidden) renderSettings('mobile');
  }
}

async function revokeMobileController(grantId, subject, name) {
  const ok = await confirmModal({
    title: t('settings.mobile.revoke.confirmTitle'),
    body: t('settings.mobile.revoke.confirmBody', { name: name || t('settings.mobile.unknownName') }),
    confirmLabel: t('settings.mobile.revoke.confirm'),
  });
  if (!ok) return;
  state.mobile.revoking = grantId;
  lastSettingsSignature = null;
  if (state.settingsTab === 'mobile' && !$('#settings').hidden) renderSettings('mobile');
  try {
    await requestMobileRevoke(grantId, subject);
    showToast(t('settings.mobile.revoke.success'));
    await loadMobileControllers({ force: true });
  } catch (error) {
    state.mobile.pairingError = error;
    showToast(t('settings.mobile.revoke.failed', { message: localizeError(error, 'settings.mobile.error.generic') }));
  } finally {
    state.mobile.revoking = null;
    lastSettingsSignature = null;
    if (state.settingsTab === 'mobile' && !$('#settings').hidden) renderSettings('mobile');
  }
}

function mobileRowMeta(row) {
  const parts = [];
  if (row.issuedAt !== null) parts.push(t('settings.mobile.issued', { time: formatLocaleDateTime(row.issuedAt) }));
  if (row.expiresAt !== null) parts.push(t('settings.mobile.expiresAt', { time: formatLocaleDateTime(row.expiresAt) }));
  if (row.lastSeen !== null) parts.push(t('settings.mobile.lastSeen', { time: formatLocaleDateTime(row.lastSeen) }));
  return parts.join(' · ');
}

function mobileControllerRowHtml(row, { revoked = false } = {}) {
  const statusKey = `settings.mobile.status.${row.status}`;
  const statusTag = row.status === 'active' ? 'crt-tag-ok' : row.status === 'revoked' ? 'crt-tag-error' : 'crt-tag';
  const platform = row.platform === 'android' ? 'Android' : 'iOS';
  const busy = state.mobile.revoking === row.grantId;
  return `<li class="mobile-controller${revoked ? ' is-revoked' : ''}" data-mobile-controller="${escapeHtml(row.grantId)}">
    <div class="mobile-controller-head">
      <strong>${escapeHtml(row.name || t('settings.mobile.unknownName'))}</strong>
      <span class="crt-tag">${escapeHtml(platform)}</span>
      <span class="crt-tag ${statusTag}">${escapeHtml(t(statusKey))}</span>
    </div>
    <div class="mobile-controller-meta muted"><code>${escapeHtml(row.grantId.slice(0, 8))}…</code> · ${escapeHtml(mobileRowMeta(row) || '—')}</div>
    <div class="chip-wrap mobile-controller-scopes">
      ${row.scope.map((scope) => `<span class="crt-tag">${escapeHtml(scope)}</span>`).join('')}
      <span class="crt-tag">${escapeHtml(t('settings.mobile.tier', { tier: row.maxSecurityTier }))}</span>
    </div>
    ${revoked ? '' : `<div class="domain-actions">
      <button class="btn btn-small btn-crt" type="button" data-mobile-revoke="${escapeHtml(row.grantId)}" data-mobile-subject="${escapeHtml(row.subject)}" data-mobile-name="${escapeHtml(row.name)}" ${busy ? 'disabled' : ''}>${escapeHtml(busy ? t('settings.mobile.revoking') : t('settings.mobile.revoke'))}</button>
    </div>`}
  </li>`;
}

function renderMobilePairing() {
  const pairing = state.mobile.pairing;
  const error = state.mobile.pairingError;
  const errorText = error ? localizeError(error, controllerErrorKey(error)) : '';
  const missing = Array.isArray(error?.payload?.missing) ? error.payload.missing : [];
  const unavailable = state.mobile.error && (state.mobile.error.status === 404 || state.mobile.error.status === 405
    || state.mobile.error.code === 'controllers_unavailable');
  if (unavailable) {
    return `<div class="mobile-pair is-unavailable">
      <h4>${escapeHtml(t('settings.mobile.pair.title'))}</h4>
      <p class="muted">${escapeHtml(t('settings.mobile.pair.unavailable'))}</p>
    </div>`;
  }
  if (pairing) {
    const countdown = pairingCountdown(pairing.expiresAt);
    return `<div class="mobile-pair" data-mobile-pairing>
      <h4>${escapeHtml(t('settings.mobile.pair.title'))}</h4>
      <p class="muted">${escapeHtml(t('settings.mobile.pair.scan'))}</p>
      ${pairing.expired
        ? `<p class="crt-warn" role="alert">${escapeHtml(t('settings.mobile.pair.expired'))}</p>`
        : `<div class="mobile-pair-grid">
            <img class="qr-img mobile-pair-qr" alt="${escapeHtml(t('settings.mobile.pair.qrAlt'))}" src="${pairing.qrDataUrl}" />
            <div class="mobile-pair-copy">
              <p class="muted">${escapeHtml(t('settings.mobile.pair.expires'))}
                <span data-mobile-countdown class="mobile-countdown">${escapeHtml(countdown.text)}</span></p>
              <label class="mobile-link-label" for="mobile-pair-link">${escapeHtml(t('settings.mobile.pair.linkLabel'))}</label>
              <textarea id="mobile-pair-link" class="crt-input mobile-pair-link" rows="3" readonly spellcheck="false">${escapeHtml(pairing.uri)}</textarea>
              <div class="domain-actions">
                <button class="btn btn-small btn-crt" type="button" data-mobile-copy-pairing>${escapeHtml(t('settings.mobile.pair.copy'))}</button>
                <button class="btn btn-small" type="button" data-mobile-pair>${escapeHtml(t('settings.mobile.pair.new'))}</button>
              </div>
            </div>
          </div>`}
      ${pairing.expired ? `<div class="domain-actions"><button class="btn btn-small btn-crt" type="button" data-mobile-pair>${escapeHtml(t('settings.mobile.pair.new'))}</button></div>` : ''}
      <p class="mobile-note">${escapeHtml(t('settings.mobile.pair.securityNote'))}</p>
    </div>`;
  }
  return `<div class="mobile-pair">
    <h4>${escapeHtml(t('settings.mobile.pair.title'))}</h4>
    <p class="muted">${escapeHtml(t('settings.mobile.pair.desc'))}</p>
    <div class="domain-actions"><button class="btn btn-small btn-crt" type="button" data-mobile-pair ${state.mobile.loading ? 'disabled' : ''}>${escapeHtml(t('settings.mobile.pair.action'))}</button></div>
    ${errorText ? `<p class="crt-warn mobile-inline-error" role="alert">${escapeHtml(errorText)}${missing.length > 0 ? ` (${escapeHtml(missing.join(', '))})` : ''}</p>` : ''}
  </div>`;
}

function renderMobileJoinCard() {
  const canOpen = host.capabilities.mobileJoin;
  return `<div class="mobile-join">
    <h4>${escapeHtml(t('settings.mobile.join.title'))}</h4>
    <p class="muted">${escapeHtml(t('settings.mobile.join.desc'))}</p>
    <p class="muted">${escapeHtml(t('settings.mobile.join.steps'))}</p>
    <pre class="snippet mobile-join-command"><code>${escapeHtml('access-client request --json')}</code></pre>
    <div class="domain-actions">
      ${canOpen ? `<button class="btn btn-small btn-crt" type="button" data-mobile-join-open>${escapeHtml(t('settings.mobile.join.openDesktop'))}</button>` : ''}
      <button class="btn btn-small" type="button" data-mobile-preview-access>${escapeHtml(t('settings.mobile.join.preview'))}</button>
    </div>
    <div class="mobile-access-preview" data-mobile-access-preview hidden>
      <label class="mobile-link-label" for="mobile-access-link">${escapeHtml(t('settings.mobile.join.linkLabel'))}</label>
      <textarea id="mobile-access-link" class="crt-input mobile-pair-link" rows="2" spellcheck="false" placeholder="mebular://access?d=…"></textarea>
      <p class="muted" data-mobile-access-summary></p>
    </div>
    <p class="mobile-note">${escapeHtml(t('settings.mobile.join.noFake'))}</p>
  </div>`;
}

function renderMobileControllers() {
  const mobile = state.mobile;
  const lists = controllerLists(mobile.data, Date.now());
  const unavailable = mobile.error && (mobile.error.status === 404 || mobile.error.status === 405
    || mobile.error.code === 'controllers_unavailable');
  const errorText = mobile.error && !unavailable ? localizeError(mobile.error, controllerErrorKey(mobile.error)) : '';
  return `<section class="settings-group" data-settings-section="mobile-controllers">
    <div class="settings-group-head">
      <h3>${escapeHtml(t('settings.mobile.title'))}</h3>
      <span class="settings-group-suffix">· ${escapeHtml(t('settings.mobile.readonly'))}</span>
      <button class="btn btn-small" type="button" data-mobile-refresh ${mobile.loading ? 'disabled' : ''}>${escapeHtml(mobile.loading ? t('settings.mobile.loading') : t('settings.mobile.refresh'))}</button>
    </div>
    <div class="settings-group-body">
      <p class="muted">${escapeHtml(t('settings.mobile.desc'))}</p>
      ${unavailable ? `<div class="mobile-unavailable" role="status">
        <strong>${escapeHtml(t('settings.mobile.unavailable.title'))}</strong>
        <p class="muted">${escapeHtml(t('settings.mobile.unavailable.body'))}</p>
        <p class="muted"><code>GET /admin/api/controllers</code> · <code>POST /admin/api/controllers/pairing</code> · <code>POST /admin/api/controllers/revoke</code></p>
      </div>` : ''}
      ${errorText ? `<p class="crt-warn" role="alert">${escapeHtml(errorText)}</p>` : ''}
      ${mobile.loading && !mobile.data ? `<p class="muted">${escapeHtml(t('settings.mobile.loading'))}</p>` : ''}
      ${!mobile.loading && !mobile.error && lists.active.length === 0 && lists.revoked.length === 0 && lists.expired.length === 0
        ? `<p class="muted">${escapeHtml(t('settings.mobile.empty'))}</p>` : ''}
      ${lists.active.length > 0 ? `<h4 class="mobile-list-title">${escapeHtml(t('settings.mobile.active'))}</h4><ul class="mobile-controller-list">${lists.active.map((row) => mobileControllerRowHtml(row)).join('')}</ul>` : ''}
      ${(lists.revoked.length > 0 || lists.expired.length > 0) ? `<h4 class="mobile-list-title">${escapeHtml(t('settings.mobile.revoked'))}</h4><ul class="mobile-controller-list">${[...lists.revoked, ...lists.expired].map((row) => mobileControllerRowHtml(row, { revoked: true })).join('')}</ul>` : ''}
      ${renderMobilePairing()}
      ${renderMobileJoinCard()}
    </div>
  </section>`;
}



function runtimeStatusStateLabel(status) {
  if (!status) return t('runtime.loadingShort');
  if (status.enabled === false) return t('runtime.sidecar.state.disabled');
  return t(runtimeSidecarStateKey(status.state));
}

function runtimeStatusErrorText(status) {
  const error = status?.error;
  if (!error) return '';
  return String(error.message || error.code || error)
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 <redacted>')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-<redacted>')
    .replace(/\b(?:host|capability)[-_ ]?token(?:File)?\b/gi, '运行时凭据')
    .replace(/\btoken(?:File)?\b/gi, '凭据')
    .replace(/\bdiscovery\b/gi, '运行时发现')
    .replace(/\bsidecar\b/gi, '记忆运行时');
}

function runtimeModelSourceLabel(source) {
  const raw = String(source ?? '').trim().toLowerCase();
  if (!raw) return '—';
  const key = `runtime.modelSource.${raw}`;
  return t.has(key) ? t(key) : raw;
}

function runtimeModelReasonLabel(reason) {
  if (!reason) return '—';
  const key = `runtime.modelReason.${String(reason).replace(/[^a-z0-9_]/gi, '_')}`;
  return t.has(key) ? t(key) : t('runtime.modelReason.unknown');
}

/** 运行时状态带单一色调：ok / warn / error / idle（文字始终同时出现，不只靠颜色）。 */
function runtimeStatusTone(status) {
  if (!status) return 'idle';
  if (status.enabled === false) return 'idle';
  if (status.state === 'failed') return 'error';
  if (status.degraded || status.state === 'degraded') return 'warn';
  if (status.state === 'starting' || status.state === 'stopping') return 'warn';
  if (status.state === 'ready') return 'ok';
  return 'idle';
}

function runtimeStatusBandCell(label, value, className = '') {
  return `<div class="rt-band-cell"><span class="rt-band-label">${escapeHtml(label)}</span><span class="rt-band-value${className ? ` ${className}` : ''}">${value}</span></div>`;
}

/** 设置 · 记忆页运行状态只读卡：mode / state / degraded / error / version；不显示 token、pid 或配置路径。 */
function runtimeStatusFactsHtml(status) {
  if (!status) return `<p class="muted">${escapeHtml(t('runtime.loading'))}</p>`;
  const error = runtimeStatusErrorText(status);
  const stateLabel = runtimeStatusStateLabel(status);
  const enabled = memoryRuntimeEnabledOf(status, currentConfigFile());
  const value = (text, tone = '') => `<dd class="rt-value${tone ? ` ${tone}` : ''}">${escapeHtml(text)}</dd>`;
  const stateWarn = status.degraded || status.state === 'failed';
  const version = status.runtimeVersion ?? '';
  return `<dl class="runtime-kv" data-rt-sidecar-status>
    <div class="kv-row"><dt>${escapeHtml(t('runtime.status.mode'))}</dt>${value(enabled ? t('runtime.sidecar.immersive') : t('runtime.sidecar.lightweight'))}</div>
    <div class="kv-row"><dt>${escapeHtml(t('runtime.sidecar.state'))}</dt>${value(stateLabel, stateWarn ? 'is-warn' : '')}</div>
    <div class="kv-row"><dt>${escapeHtml(t('runtime.sidecar.degraded'))}</dt>${value(status.degraded ? t('runtime.sidecar.degradedYes') : t('runtime.sidecar.degradedNo'), status.degraded ? 'is-warn' : '')}</div>
    <div class="kv-row"><dt>${escapeHtml(t('runtime.sidecar.error'))}</dt>${error ? value(error, 'is-warn') : value('—', 'is-empty')}</div>
    <div class="kv-row"><dt>${escapeHtml(t('runtime.sidecar.version'))}</dt>${version ? value(version) : value('—', 'is-empty')}</div>
  </dl>`;
}

/**
 * 运行时页面顶部四格状态带（服务状态 / 记忆模式 / 模型来源 / 版本）。
 * 正常时只有这一条；降级、错误、未启用才追加一条独立状态行（左侧细条 + role=status/alert）。
 */
function runtimeStatusBandHtml(status, error = '') {
  if (!status) {
    if (error) {
      return `<div class="rt-state is-error" role="alert" data-rt-status-error>${escapeHtml(t('runtime.error', { message: error }))}</div>`;
    }
    return `<div class="rt-state" aria-busy="true">${escapeHtml(t('runtime.loading'))}</div>`;
  }
  const enabled = memoryRuntimeEnabledOf(status, currentConfigFile());
  const stateLabel = runtimeStatusStateLabel(status);
  const tone = runtimeStatusTone(status);
  const runtimeError = runtimeStatusErrorText(status) || String(error || '');
  const modeLabel = enabled ? t('runtime.sidecar.immersive') : t('runtime.sidecar.lightweight');
  const model = status.model ?? null;
  const source = enabled ? (state.runtime.modelSource?.source ?? model?.configured ?? '') : '';
  const modelLabel = source ? runtimeModelSourceLabel(source) : t('runtime.band.unavailable');
  const version = status.runtimeVersion ? String(status.runtimeVersion) : '—';
  const statusValue = `<span class="rt-status-dot is-${escapeHtml(tone)}" aria-hidden="true"></span><span class="rt-value rt-status-text" title="${escapeHtml(`${t('runtime.sidecar.state')}：${stateLabel}`)}">${escapeHtml(stateLabel)}</span>`;
  const band = `<div class="rt-band" data-rt-sidecar-status role="group" aria-label="${escapeHtml(t('runtime.band.label'))}">
    ${runtimeStatusBandCell(t('runtime.band.service'), statusValue, `is-${tone}`)}
    ${runtimeStatusBandCell(t('runtime.band.mode'), `<span id="runtime-head-mode" title="${escapeHtml(`${t('runtime.status.mode')}：${modeLabel}`)}">${escapeHtml(modeLabel)}</span>`)}
    ${runtimeStatusBandCell(t('runtime.band.modelSource'), escapeHtml(modelLabel), enabled && source ? '' : 'is-muted')}
    ${runtimeStatusBandCell(t('runtime.sidecar.version'), escapeHtml(version), status.runtimeVersion ? '' : 'is-muted')}
  </div>`;
  let warning = '';
  let alert = false;
  if (runtimeError) {
    warning = t('runtime.band.error', { message: runtimeError });
    alert = true;
  } else if (status.state === 'failed') {
    warning = t('runtime.band.failed');
    alert = true;
  } else if (status.degraded || status.state === 'degraded') {
    warning = t('runtime.band.degraded', { label: t('runtime.sidecar.degraded') });
  } else if (status.enabled === false) {
    warning = t('runtime.band.disabled');
  } else if (enabled && status.available === false && status.state !== 'starting') {
    warning = t('runtime.sidecar.notReady');
  }
  return `${band}${warning ? `<p class="rt-alert${alert ? ' is-error' : ''}" role="${alert ? 'alert' : 'status'}" aria-label="${escapeHtml(alert ? t('runtime.sidecar.error') : t('runtime.sidecar.state'))}">${escapeHtml(warning)}</p>` : ''}`;
}

function runtimeModeSettingsHtml() {
  const status = state.runtime.status;
  const mode = memoryRuntimeModeOf(status, currentConfigFile());
  const enabled = mode === 'immersive';
  const disabled = !state.features.writes || MOCK;
  const option = (value, labelKey) => {
    const selected = mode === value;
    return `<button class="btn btn-small btn-crt runtime-mode-option" type="button" data-rt-mode="${value}" aria-pressed="${selected}" ${disabled ? 'disabled' : ''}>${escapeHtml(t(labelKey))}${selected ? ' <span class="runtime-mode-check" aria-hidden="true">✓</span>' : ''}</button>`;
  };
  return settingsSectionHtml({
    id: 'runtime-mode',
    title: t('settings.runtime.mode.title'),
    hint: t(enabled ? 'settings.runtime.mode.immersiveDesc' : 'settings.runtime.mode.lightDesc'),
    body: `<div class="runtime-mode-actions" role="group" aria-label="${escapeHtml(t('settings.runtime.mode.title'))}" data-rt-mode-group>
      <div class="runtime-mode-seg">
        ${option('lightweight', 'settings.runtime.mode.lightweight')}
        ${option('immersive', 'settings.runtime.mode.immersive')}
      </div>
    </div>
    <p class="settings-section-foot muted" data-rt-mode-hint>${escapeHtml(t(enabled ? 'settings.runtime.mode.immersiveDesc' : 'settings.runtime.mode.lightDesc'))}</p>`,
  });
}

function runtimeModelStatusHtml(status) {
  const model = status?.model ?? null;
  const rows = model
    ? [
      [t('settings.runtime.modelStatus.configured'), runtimeModelSourceLabel(model.configured)],
      [t('settings.runtime.modelStatus.active'), runtimeModelSourceLabel(model.active)],
      [t('settings.runtime.modelStatus.degraded'), model.degraded ? t('runtime.sidecar.degradedYes') : t('runtime.sidecar.degradedNo')],
      [t('settings.runtime.modelStatus.reason'), runtimeModelReasonLabel(model.reason)],
      [t('settings.runtime.modelStatus.sources'), (model.sources ?? []).map(runtimeModelSourceLabel).join(t('common.listSeparator')) || '—'],
    ]
    : [[t('settings.runtime.modelStatus.state'), t('settings.runtime.modelStatus.unavailable')]];
  return settingsSectionHtml({
    id: 'runtime-model-status',
    title: t('settings.runtime.modelStatus.title'),
    desc: t('settings.runtime.modelStatus.desc'),
    body: `<dl class="runtime-kv" data-rt-model-status>${rows.map(([label, value]) => `<div class="kv-row"><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(String(value))}</dd></div>`).join('')}</dl>`,
  });
}

const RUNTIME_MODEL_POLL_MS = 2000;

const RUNTIME_MODEL_STATUS_KEYS = Object.freeze({
  not_installed: 'settings.runtime.models.status.not_installed',
  downloading: 'settings.runtime.models.status.downloading',
  verifying: 'settings.runtime.models.status.verifying',
  installing: 'settings.runtime.models.status.installing',
  installed: 'settings.runtime.models.status.installed',
  enabled: 'settings.runtime.models.status.enabled',
  unsupported: 'settings.runtime.models.status.unsupported',
  failed: 'settings.runtime.models.status.failed',
  cancelled: 'settings.runtime.models.status.cancelled',
  interrupted: 'settings.runtime.models.status.interrupted',
});

const RUNTIME_MODEL_TIER_KEYS = Object.freeze({
  light: 'settings.runtime.models.tier.light',
  default: 'settings.runtime.models.tier.default',
  quality: 'settings.runtime.models.tier.quality',
  high: 'settings.runtime.models.tier.high',
});

function runtimeModelPacks() {
  return Array.isArray(state.runtime.models?.packs) ? state.runtime.models.packs : [];
}

function runtimeModelName(pack) {
  return String(pack?.displayName || pack?.modelId || pack?.packId || '—');
}

/** 用户正在浏览本地模型（尚未写 model.source=local）时也保持 local 选中。 */
function runtimeModelSourceSelected() {
  const actual = runtimeModelSourceOf(state.runtime.modelSource?.source ?? IA_RUNTIME_MODEL_SOURCE_DEFAULT);
  if (actual === 'local') return 'local';
  return state.runtime.modelSourceBrowse === 'local' ? 'local' : actual;
}

function runtimeModelSourceActual() {
  return runtimeModelSourceOf(state.runtime.modelSource?.source ?? IA_RUNTIME_MODEL_SOURCE_DEFAULT);
}

function runtimeModelActivePackId() {
  if (runtimeModelSourceActual() !== 'local') return null;
  return state.runtime.models?.active?.packId ?? null;
}

function runtimeModelActivePack() {
  const packId = runtimeModelActivePackId();
  return packId ? runtimeModelPacks().find((pack) => pack.packId === packId) ?? null : null;
}

function runtimeModelTierLabel(tier) {
  const key = RUNTIME_MODEL_TIER_KEYS[tier];
  return key && t.has(key) ? t(key) : String(tier ?? '—');
}

function runtimeModelStatusLabel(pack, job = state.runtime.modelJob) {
  const status = runtimeModelStatusOf(pack, job);
  if (status === 'installing' && job?.packId === pack.packId && job.phase === 'engine') {
    return t('settings.runtime.models.status.installingEngine');
  }
  return t(RUNTIME_MODEL_STATUS_KEYS[status] ?? RUNTIME_MODEL_STATUS_KEYS.not_installed);
}

function runtimeModelRequirementText(pack) {
  const requirements = pack?.requirements ?? {};
  const size = Number(pack?.estimatedDownloadBytes ?? pack?.expectedBytes ?? 0);
  const memory = Number(requirements.minMemoryBytes ?? 0);
  const disk = Number(requirements.minDiskBytes ?? 0);
  const parts = [];
  if (size > 0) parts.push(t('settings.runtime.models.meta.size', { size: formatBytes(size, { locale: getLocale() }) }));
  if (memory > 0) parts.push(t('settings.runtime.models.meta.memory', { size: formatBytes(memory, { locale: getLocale() }) }));
  if (disk > 0) parts.push(t('settings.runtime.models.meta.disk', { size: formatBytes(disk, { locale: getLocale() }) }));
  return parts.join(' · ');
}

function runtimeModelHardwareText() {
  const hardware = state.runtime.models?.hardware;
  if (!hardware) return '';
  const parts = [];
  if (Number(hardware.totalMemoryBytes) > 0) {
    parts.push(t('settings.runtime.models.hardware.memory', {
      size: formatBytes(hardware.totalMemoryBytes, { locale: getLocale() }),
    }));
  }
  if (Number(hardware.diskAvailableBytes) >= 0) {
    parts.push(t('settings.runtime.models.hardware.disk', {
      size: formatBytes(hardware.diskAvailableBytes, { locale: getLocale() }),
    }));
  }
  if (hardware.platform) parts.push(`${String(hardware.platform)}/${String(hardware.arch ?? '—')}`);
  return parts.join(' · ');
}

function runtimeModelReasonText(pack) {
  const warnings = Array.isArray(pack?.warnings) ? pack.warnings : [];
  const requirements = pack?.requirements ?? {};
  if (warnings.includes('memory_insufficient')) {
    return t('settings.runtime.models.reason.memory', {
      memory: formatBytes(requirements.minMemoryBytes, { locale: getLocale() }),
    });
  }
  if (warnings.includes('disk_insufficient')) {
    return t('settings.runtime.models.reason.disk', {
      disk: formatBytes(requirements.minDiskBytes, { locale: getLocale() }),
    });
  }
  if (warnings.includes('platform_unsupported')) return t('settings.runtime.models.reason.platform');
  if (warnings.includes('manifest_missing') || pack?.manifest?.available === false) {
    return t('settings.runtime.models.reason.manifest');
  }
  if (pack?.supported === false) return t('settings.runtime.models.reason.generic');
  return '';
}

function runtimeModelErrorText(error) {
  const code = String(error?.code ?? error?.error?.code ?? error?.payload?.code ?? '');
  const mapped = code === 'memory_insufficient' ? 'memory'
    : code === 'disk_insufficient' ? 'disk'
      : code === 'platform_unsupported' ? 'platform'
        : ['manifest_missing', 'manifest_invalid', 'manifest_mismatch'].includes(code) ? 'manifest'
          : ['install_in_progress', 'already_installed', 'install_not_running'].includes(code) ? 'busy'
            : ['not_installed'].includes(code) ? 'notInstalled'
              : ['model_corrupt', 'storage_unavailable'].includes(code) ? 'corrupt'
                : code.startsWith('engine_') ? 'engine'
                  : code === 'cancelled' ? 'cancelled'
                    : code === 'interrupted' ? 'interrupted'
                      : '';
  if (mapped) return t(`settings.runtime.models.error.${mapped}`);
  const localized = localizeError(error, 'settings.runtime.models.error.generic');
  return localized && localized !== 'settings.runtime.models.error.generic'
    ? localized
    : t('settings.runtime.models.error.generic');
}

function runtimeModelEtaText(ms) {
  const seconds = Math.max(1, Math.ceil(Number(ms) / 1000));
  if (seconds < 60) return t('settings.runtime.models.eta.seconds', { seconds });
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return t('settings.runtime.models.eta.minutes', { minutes });
  return t('settings.runtime.models.eta.hours', { hours: Math.ceil(minutes / 60) });
}

function runtimeModelProgressHtml(pack, job) {
  if (!job || job.packId !== pack?.packId || !runtimeModelJobActive(job)) return '';
  const progress = Math.max(0, Math.min(1, Number(job.progress) || 0));
  const percent = Math.round(progress * 100);
  const phaseKey = job.phase === 'engine'
    ? 'settings.runtime.models.phase.engine'
    : 'settings.runtime.models.phase.model';
  const details = [];
  const total = Number(job.totalBytes) || 0;
  const done = Number(job.downloadedBytes) || 0;
  if (total > 0) {
    details.push(t('settings.runtime.models.bytes', {
      done: formatBytes(done, { locale: getLocale() }),
      total: formatBytes(total, { locale: getLocale() }),
    }));
  } else if (done > 0) {
    details.push(formatBytes(done, { locale: getLocale() }));
  }
  if (Number(job.speedBytesPerSecond) > 0) {
    details.push(t('settings.runtime.models.speed', {
      speed: formatBytes(job.speedBytesPerSecond, { locale: getLocale() }),
    }));
  }
  if (Number.isFinite(job.etaMs) && job.etaMs > 0) details.push(runtimeModelEtaText(job.etaMs));
  return `<div class="runtime-model-progress" data-rt-model-progress="${escapeHtml(pack.packId)}">
    <div class="runtime-model-progress-head">
      <span>${escapeHtml(t('settings.runtime.models.progress', {
        phase: t(phaseKey),
        percent,
      }))}</span>
    </div>
    <div class="runtime-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"
      aria-label="${escapeHtml(t('settings.runtime.models.progressLabel', { name: runtimeModelName(pack) }))}"><span style="--rt-progress:${percent}"></span></div>
    <p class="runtime-model-progress-text" role="status" aria-live="polite">${escapeHtml(details.join(' · '))}</p>
  </div>`;
}

function runtimeModelActionsHtml(pack) {
  const action = runtimeModelActionOf(pack, state.runtime.modelJob);
  const busy = state.runtime.modelAction?.pack === pack.packId;
  const disabled = !state.features.writes || MOCK || busy;
  const button = (name, key, extra = '') => `<button class="btn btn-small btn-crt${extra}" type="button"
    data-rt-model-action="${name}" data-rt-model-pack="${escapeHtml(pack.packId)}" ${disabled ? 'disabled' : ''}>${escapeHtml(t(key))}</button>`;
  const buttons = [];
  if (action === 'cancel') buttons.push(button('cancel', 'settings.runtime.models.action.cancel'));
  else if (action === 'disable') buttons.push(button('disable', 'settings.runtime.models.action.disable'));
  else if (action === 'enable') buttons.push(button('enable', 'settings.runtime.models.action.enable'));
  else if (action === 'download') buttons.push(button('download', 'settings.runtime.models.action.download'));
  if (action !== 'cancel' && pack?.installed === true && pack?.active !== true) {
    buttons.push(button('remove', 'settings.runtime.models.action.remove', ' btn-crt-danger'));
  }
  return buttons.length > 0 ? `<div class="runtime-model-actions">${buttons.join('')}</div>` : '';
}

function runtimeModelCardHtml(pack) {
  const status = runtimeModelStatusOf(pack, state.runtime.modelJob);
  const statusTone = status === 'enabled' ? ' crt-tag-ok'
    : ['failed', 'unsupported', 'cancelled', 'interrupted'].includes(status) ? ' crt-tag-warn' : '';
  const recommended = state.runtime.models?.recommended?.packId === pack.packId
    || state.runtime.models?.recommendation?.packId === pack.packId;
  const reason = runtimeModelReasonText(pack);
  const error = state.runtime.modelError?.pack === pack.packId ? state.runtime.modelError : null;
  const activating = state.runtime.modelAction?.pack === pack.packId
    && state.runtime.modelAction.action === 'select';
  const statusLabel = activating
    ? t('settings.runtime.models.status.activating')
    : runtimeModelStatusLabel(pack);
  return `<article class="runtime-model-card crt-surface" data-rt-model-card="${escapeHtml(pack.packId)}">
    <div class="runtime-model-card-head">
      <p class="runtime-model-name">${escapeHtml(runtimeModelName(pack))}</p>
      <span class="runtime-model-tags">
        <span class="crt-tag">${escapeHtml(runtimeModelTierLabel(pack.tier))}</span>
        <span class="crt-tag">${escapeHtml(String(pack.quantization ?? '—'))}</span>
        ${recommended ? `<span class="crt-tag crt-tag-ok">${escapeHtml(t('settings.runtime.models.recommended'))}</span>` : ''}
        ${pack.active === true ? `<span class="crt-tag crt-tag-ok">${escapeHtml(t('settings.runtime.models.current'))}</span>` : ''}
      </span>
    </div>
    <p class="runtime-model-meta">${escapeHtml(runtimeModelRequirementText(pack))}</p>
    <p class="runtime-model-state"><span class="crt-tag${statusTone}">${escapeHtml(statusLabel)}</span></p>
    ${reason ? `<p class="runtime-model-reason">${escapeHtml(reason)}</p>` : ''}
    ${runtimeModelProgressHtml(pack, state.runtime.modelJob)}
    ${error ? `<p class="runtime-model-error" role="alert">${escapeHtml(error.message)}</p>` : ''}
    ${runtimeModelActionsHtml(pack)}
  </article>`;
}

function runtimeModelListBodyHtml() {
  if (!state.runtime.models) {
    const error = state.runtime.errors?.models;
    return `<p class="runtime-model-empty">${escapeHtml(error
      ? t('settings.runtime.models.loadFailed')
      : t('settings.runtime.models.loading'))}</p>`;
  }
  const packs = runtimeModelPacks();
  const active = runtimeModelActivePack();
  const hardware = runtimeModelHardwareText();
  const loadError = state.runtime.errors?.models ? `<p class="runtime-model-error" role="alert">${escapeHtml(t('settings.runtime.models.loadFailed'))}</p>` : '';
  return `<div class="runtime-model-head"><h4>${escapeHtml(t('settings.runtime.models.heading'))}</h4></div>
    <p class="runtime-model-intro muted">${escapeHtml(t('settings.runtime.models.intro'))}</p>
    ${hardware ? `<p class="runtime-model-hardware">${escapeHtml(hardware)}</p>` : ''}
    ${active ? `<p class="runtime-model-active" data-rt-model-active>${escapeHtml(t('settings.runtime.models.currentLine', { name: runtimeModelName(active) }))}</p>` : ''}
    ${loadError}
    ${packs.length === 0 ? `<p class="runtime-model-empty">${escapeHtml(t('settings.runtime.models.empty'))}</p>` : `<div class="runtime-model-grid">${packs.map(runtimeModelCardHtml).join('')}</div>`}`;
}

function runtimeModelSourceNote() {
  const meta = state.runtime.modelSource;
  const enabled = memoryRuntimeModeOf(state.runtime.status, currentConfigFile()) === 'immersive';
  if (!enabled) return t('settings.runtime.modelSource.light');
  if (!meta) return t('settings.runtime.modelSource.loading');
  if (meta.available !== true) return t('settings.runtime.modelSource.notReady');
  if (runtimeModelSourceSelected() === 'local') {
    if (!state.runtime.models) return t('settings.runtime.models.note.loading');
    if (runtimeModelJobActive(state.runtime.modelJob)) return t('settings.runtime.models.note.installing');
    const active = runtimeModelActivePack();
    if (active) return t('settings.runtime.models.note.active', { name: runtimeModelName(active) });
    const installed = runtimeModelPacks().filter((pack) => pack.installed === true);
    if (installed.length === 0) return t('settings.runtime.models.note.noInstalled');
    return t('settings.runtime.models.note.choose');
  }
  return meta.applies === 'next_start'
    ? t('settings.runtime.modelSource.nextStartHint')
    : t('settings.runtime.modelSource.hotHint');
}

function runtimeModelSourceSectionHtml() {
  const meta = state.runtime.modelSource;
  const status = state.runtime.status;
  const enabled = memoryRuntimeModeOf(status, currentConfigFile()) === 'immersive';
  const source = runtimeModelSourceSelected();
  const model = meta?.model ?? status?.model ?? null;
  const values = Array.isArray(meta?.values) && meta.values.length > 0 ? meta.values : IA_RUNTIME_MODEL_SOURCES;
  const ready = enabled && runtimeModelSourceReady(meta);
  const disabled = !state.features.writes || MOCK || !ready;
  const showModels = enabled && ready && source === 'local';
  const note = runtimeModelSourceNote();
  const options = values.map((value) => {
    const normalized = runtimeModelSourceOf(value);
    const unavailable = !runtimeModelSourceAvailable(normalized, model) && normalized !== source;
    return `<option value="${escapeHtml(normalized)}" ${normalized === source ? 'selected' : ''} ${unavailable ? 'disabled' : ''}>${escapeHtml(runtimeModelSourceLabel(normalized))}${unavailable ? ` · ${escapeHtml(t('settings.runtime.modelSource.unavailableOption'))}` : ''}</option>`;
  }).join('');
  const noteTitle = `${t('settings.runtime.modelSource.desc')} ${t('settings.runtime.modelSource.foot')}`;
  return settingsSectionHtml({
    id: 'model-source',
    title: t('settings.runtime.modelSource.title'),
    hint: noteTitle,
    body: `<div class="cfg-row">
      <label class="cfg-label" for="rt-model-source">${escapeHtml(t('settings.runtime.modelSource.rowLabel'))}</label>
      <div class="cfg-control">
        <select id="rt-model-source" class="crt-input" data-rt-model-source ${disabled ? 'disabled' : ''} title="${escapeHtml(noteTitle)}">${options}</select>
      </div>
      <span class="cfg-status" data-cfg-status="none"></span>
    </div>
    <p class="settings-group-note" data-rt-model-source-note title="${escapeHtml(noteTitle)}">${escapeHtml(note)}</p>
    ${showModels ? `<div class="runtime-model-list" data-rt-model-list>${runtimeModelListBodyHtml()}</div>` : ''}`,
  });
}

function renderRuntimeSettings() {
  const status = state.runtime.status;
  const statusError = state.runtime.errors.status;
  const enabled = runtimeShowsModelSettings(status, currentConfigFile());
  return `
    ${!status && statusError ? `<p class="crt-warn" role="alert">${escapeHtml(t('settings.runtime.error', { message: statusError }))}</p>` : ''}
    ${!status && !statusError ? `<p class="muted">${escapeHtml(t('settings.runtime.loading'))}</p>` : ''}
    ${runtimeModeSettingsHtml()}
    ${runtimeModelSourceSectionHtml()}
    ${enabled ? runtimeModelStatusHtml(status) : ''}
    ${settingsSectionHtml({
      id: 'runtime-status-card',
      title: t('runtime.status.title'),
      body: runtimeStatusFactsHtml(status),
    })}
    <p class="settings-note muted">${escapeHtml(t('settings.runtime.scope.desc'))}</p>
  `;
}

/**
 * P3：锁定态设置页 = 排错入口（不请求 admin 数据面，不白屏）。
 * 给出状态真值 + 两个入口；可复制诊断信息给支持人员。
 */
function renderLockedSettings(body) {
  if (!body) return;
  const status = state.provision ?? {};
  body.innerHTML = `
    <div class="settings-scroll">
      <section class="settings-section" data-locked-settings>
        <h3>${escapeHtml(t('lock.settings.title'))} <span class="crt-tag crt-tag-warn">${escapeHtml(t('lock.settings.tag'))}</span></h3>
        <p class="settings-section-desc muted">${escapeHtml(t('lock.settings.desc'))}</p>
        <p class="settings-section-desc muted">${escapeHtml(t('lock.settings.guide'))}</p>
      </section>
      <section class="settings-section" data-locked-diagnostics>
        <h3>${escapeHtml(t('lock.settings.diagnostics'))} <span class="badge badge-muted">${escapeHtml(t('lock.settings.readonly'))}</span></h3>
        ${kvRows([
          kvRow(t('lock.settings.phase'), escapeHtml(String(status.phase ?? 'UNINITIALIZED'))),
          kvRow(t('lock.settings.home'), `<code>${escapeHtml(String(status.home ?? '—'))}</code>`),
          kvRow(t('lock.settings.deviceName'), escapeHtml(String(status.defaultDeviceName ?? status.hostname ?? '—'))),
          kvRow(t('lock.settings.port'), escapeHtml(String(status.mcpPort ?? '—'))),
        ])}
        <p class="settings-section-foot muted">${escapeHtml(t('lock.settings.foot'))}</p>
        <button class="btn btn-small btn-crt" type="button" id="settings-locked-copy">${escapeHtml(t('lock.settings.copy'))}</button>
      </section>
    </div>
  `;
  body.querySelector('#settings-locked-copy')?.addEventListener('click', (event) => {
    const payload = {
      phase: status.phase ?? 'UNINITIALIZED',
      home: status.home ?? null,
      deviceName: status.defaultDeviceName ?? status.hostname ?? null,
      mcpPort: status.mcpPort ?? null,
      href: location.href,
      userAgent: navigator.userAgent,
    };
    void copyText(JSON.stringify(payload, null, 2), event.currentTarget);
  });
}

let lastSettingsSignature = null;

// render() 每 3s 轮询会调用 renderSettings；内容签名用于判断是否真的需要重建 DOM。
// 覆盖渲染依赖：activeTab（即 settingsTab）、settings、rawConfig、writes、healthz、本机 deviceId、
// AI 助手专区依赖（clients / service / 行内动作消息与展开态）。
function settingsSignature(activeTab) {
  // Runtime 状态会影响「记忆」面板（模式/模型来源/模型状态/运行状态）与「高级」
  // （诊断折叠仍读状态）；MCP/常用/安全 tab 不应因模型状态/轨迹轮询而重建 DOM
  // （否则原生 select 弹层会被销毁）。
  const runtimeRelevant = activeTab === 'runtime' || activeTab === 'advanced';
  return JSON.stringify([
    activeTab,
    getLocale(),
    state.settings ?? null,
    state.security ?? null,
    state.rawConfig ?? null,
    state.features?.writes ?? null,
    state.healthz ?? null,
    state.overview?.device?.deviceId ?? null,
    // E2-A2：忆云卡随轮询更新名字/当前项；改名编辑态也纳入签名（输入值只放 state，不触发每键重建）
    state.clouds ?? null,
    state.cloudsError ?? null,
    state.cloudRename?.id ?? null,
    state.cloudRenameError ?? '',
    runtimeRelevant && state.runtime ? [
      state.runtime.status?.enabled ?? null,
      state.runtime.status?.state ?? null,
      state.runtime.status?.available ?? null,
      state.runtime.status?.pid ?? null,
      state.runtime.status?.runtimeVersion ?? null,
      state.runtime.status?.degraded ?? null,
      state.runtime.status?.error?.code ?? null,
      state.runtime.status?.model ?? null,
      // 模型来源只取稳定投影：sidecar 状态里的 warnings/时间戳变化不应导致设置 DOM 重建。
      state.runtime.modelSource ? [
        state.runtime.modelSource.source ?? null,
        state.runtime.modelSource.available ?? null,
        state.runtime.modelSource.applies ?? null,
        state.runtime.modelSource.enabled ?? null,
        state.runtime.modelSource.state ?? null,
        state.runtime.modelSource.degraded ?? null,
        state.runtime.modelSource.model?.active ?? null,
        state.runtime.modelSource.model?.configured ?? null,
        state.runtime.modelSource.model?.degraded ?? null,
        state.runtime.modelSource.model?.reason ?? null,
      ] : null,
      state.runtime.modelSourceBrowse ?? null,
      state.runtime.traceMeta ?? null,
      state.runtime.errors ?? null,
    ] : null,
    // AI 助手专区依赖：只取稳定投影（整对象序列化会因服务端易变字段导致每 3s 重建）
    (state.clients ?? null) && (state.clients ?? []).map((c) => [c.id, Boolean(c.installed), Boolean(c.connected), c.state ?? null, c.compatibility?.supported ?? null, c.compatibility?.hostVersion ?? null]),
    state.service ? [Boolean(state.service.registered), Boolean(state.service.running)] : null,
    state.serviceMsg ?? '',
    state.clientMsg ?? null,
    state.clientDiff ?? null,
    state.clientRestart ?? null,
    state.clientOpen ?? null,
    state.clientVerify ?? null,
    state.clientBusy ?? null,
    state.clientFailed ?? null,
    state.repair ?? null,
    state.addForm ?? null,
    // 诊断 · 状态指纹（来自记忆域的 stateHash；轮询内变化时重建）
    (state.namespaces ?? []).map((n) => [n.namespace, n.stateHash ?? null]),
    // Mobile v1：只在该 tab 打开时纳入签名，避免后台轮询重建其他设置面板。
    activeTab === 'mobile' ? [
      state.mobile?.loading ?? null,
      state.mobile?.loadedAt ?? null,
      state.mobile?.error?.status ?? null,
      state.mobile?.error?.message ?? null,
      state.mobile?.data ?? null,
      state.mobile?.pairing?.uri ?? null,
      state.mobile?.pairing?.expiresAt ?? null,
      state.mobile?.pairing?.expired ?? null,
      state.mobile?.pairingError?.message ?? null,
      state.mobile?.revoking ?? null,
    ] : null,
  ]);
}

/** 设置页折叠块稳定键（跨轮询保留展开态；设置内只保留白名单折叠）。 */
function settingsFoldKey(el) {
  const key = el.dataset?.settingsFold;
  return key ?? null;
}

// U-4 设置壳：宽屏为左侧 160px 竖轨，≤900 折叠回顶部横排。
// 布局由 CSS 断点承担；这里只同步 tablist 的 aria-orientation（不触发重渲染）。
const settingsRailMedia = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(max-width: 900px)')
  : null;

function settingsTabsOrientation() {
  return settingsRailMedia?.matches ? 'horizontal' : 'vertical';
}

settingsRailMedia?.addEventListener?.('change', () => {
  const list = document.querySelector('#settings-body .settings-tabs');
  if (list) list.setAttribute('aria-orientation', settingsTabsOrientation());
});

/**
 * 设置页可能被多条路径重建（轮询 / 局部 patch / mock 渲染）；正常路径在
 * renderSettings 末尾统一 enhanceSelects，但任何新增的原生 select 都应在下一
 * 微任务被增强，避免运行时的模型来源下拉退化成未增强的原生控件。
 * 只观察 childList：enhance 内部的属性/文本同步不会再次触发。
 */
const settingsSelectObserver = typeof MutationObserver === 'function'
  ? new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.matches?.('select:not(.crt-select-native)')) enhanceSelect(node);
        for (const select of node.querySelectorAll?.('select:not(.crt-select-native)') ?? []) {
          enhanceSelect(select);
        }
      }
    }
  })
  : null;

function observeSettingsSelects(root) {
  if (!settingsSelectObserver || !root) return;
  settingsSelectObserver.observe(root, { childList: true, subtree: true });
}

function renderSettings(activeTab = state.settingsTab ?? 'common') {
  const prevTab = state.settingsTab ?? 'common';
  state.settingsTab = activeTab;
  if (activeTab !== 'runtime') stopRuntimeModelPolling();
  const body = $('#settings-body');
  observeSettingsSelects(body);
  if (state.locked) {
    renderLockedSettings(body);
    return;
  }
  if (activeTab === 'mobile') ensureMobileControllers();
  if (['runtime', 'advanced'].includes(activeTab) && !state.runtime.loading && Date.now() - state.runtime.loadedAt > RUNTIME_REFRESH_MS) {
    void ensureRuntimeData({ force: true }).then(() => {
      lastSettingsSignature = null;
      if (!$('#settings').hidden && (state.settingsTab ?? 'common') === activeTab) renderSettings(activeTab);
    });
  }
  // 轮询时内容未变则跳过重建，避免原生 <select> 弹层/焦点/选择被销毁
  const signature = settingsSignature(activeTab);
  if (signature === lastSettingsSignature && body.childElementCount > 0) return;
  lastSettingsSignature = signature;
  const prevActive = document.activeElement;
  const prevPath = prevActive?.dataset?.cfgPath ?? null;
  const prevRtPath = prevActive?.dataset?.rtPath ?? null;
  const prevStart = prevActive?.selectionStart ?? null;
  const prevEnd = prevActive?.selectionEnd ?? null;
  // 轮 C/U-3：只有提示下划线以下的内容滚动；重建时保留同一 Tab 的滚动位与折叠展开态
  const sameTab = prevTab === activeTab;
  const prevScroller = body.querySelector('.settings-scroll') ?? null;
  const prevScrollTop = sameTab ? (prevScroller?.scrollTop ?? 0) : 0;
  const openFolds = sameTab
    ? new Set([...body.querySelectorAll('details[open]')].map(settingsFoldKey).filter(Boolean))
    : new Set();
  const s = state.settings;
  const tabLabel = (tab) => t(tab.labelKey ?? `settings.tab.${tab.id}`);
  const tabButton = (tab) => `<button id="settings-tab-${tab.id}" class="settings-tab${tab.id === activeTab ? ' is-active' : ''}"`
    + ` data-settings-tab="${tab.id}" type="button" role="tab" aria-selected="${tab.id === activeTab}" aria-controls="settings-panel-${tab.id}">${escapeHtml(tabLabel(tab))}</button>`;
  const extraButton = (item) => {
    const label = item.labelKey ? t(item.labelKey) : item.label;
    return `<button class="settings-tab settings-tab-extra" type="button" data-settings-extra="${escapeHtml(item.opens)}" aria-label="${escapeHtml(label)}">${escapeHtml(label)}</button>`;
  };
  const panel = (id, inner) => `<section id="settings-panel-${id}" class="settings-panel" data-settings-panel="${id}" role="tabpanel"`
    + ` aria-labelledby="settings-tab-${id}"${id === activeTab ? '' : ' hidden'}>${inner}</section>`;
  // 页签轨（竖轨）+ 底部「关于本机」foot；正常分支与 ?mock=1 分支共用。
  const railHtml = `
    <div class="settings-rail">
      <div class="settings-tabs" role="tablist" aria-orientation="${settingsTabsOrientation()}" aria-label="${escapeHtml(t('settings.tabsAria'))}" data-i18n-aria-label="settings.tabsAria">${IA_TABS.map(tabButton).join('')}</div>
      <div class="settings-rail-foot">${IA_SETTINGS_EXTRA.map(extraButton).join('')}</div>
    </div>`;
  const shellHtml = (inner) => `<div class="settings-shell">${railHtml}<div class="settings-scroll">${inner}</div></div>`;
  if (!s) {
    // ?mock=1 无 settings 载荷：仍渲染五页签与安全卡（无网络验收路径；其余设置保持加载态）
    if (MOCK && state.security) {
      body.innerHTML = shellHtml(`
        ${panel('common', `<section class="settings-section" data-settings-common-status><h3>${escapeHtml(t('settings.mock.commonTitle'))} <span class="badge badge-muted">${escapeHtml(t('settings.common.readonly'))}</span></h3><p class="muted">${escapeHtml(t('settings.mock.commonNote'))}</p></section>`)}
        ${panel('security', `<section id="settings-security-slot" class="settings-slot" data-settings-slot="security" data-security-level="${escapeHtml(state.security?.level ?? 'low')}" tabindex="-1">${securityCardHtml()}</section>`)}
        ${panel('assistants', `<p class="muted">${escapeHtml(t('settings.mock.assistants'))}</p>`)}
        ${panel('mobile', `<p class="muted">${escapeHtml(t('settings.mobile.mockUnavailable'))}</p>`)}
        ${panel('runtime', renderRuntimeSettings())}
        ${panel('mcp', `<p class="muted">${escapeHtml(t('settings.mock.config'))}</p>`)}
        ${panel('advanced', `<p class="muted">${escapeHtml(t('settings.mock.config'))}</p>`)}
      `);
      bindSecurityCard(body);
      enhanceSelects(body);
      return;
    }
    body.innerHTML = `<p class="muted">${escapeHtml(t('settings.loading'))}</p>`;
    return;
  }
  rebuildConfigFields();
  const securityLevel = state.security?.level ?? null;

  body.innerHTML = `
    ${pendingRestartBanner()}
    ${applyResultBanner()}
    ${shellHtml(`
    ${panel('common', `
      <section class="settings-group" data-settings-group="interface">
        <div class="settings-group-head"><h3>${escapeHtml(t('settings.group.interface'))}</h3></div>
        <div class="settings-group-body">${languageSettingsRowHtml()}</div>
      </section>
      <section class="settings-group" data-settings-group="resident">
        <div class="settings-group-head"><h3>${escapeHtml(t('settings.common.group.runs'))}</h3></div>
        <div class="settings-group-body" id="settings-resident">${serviceRowHtml(state.service, state.serviceMsg)}${restartRowHtml()}${repairRowHtml(state.repair)}${wizardRowHtml(host.capabilities.openWizard)}</div>
      </section>
      <section class="settings-group" data-settings-common-status>
        <div class="settings-group-head"><h3>${escapeHtml(t('settings.common.statusTitle'))}</h3><span class="settings-group-suffix">· ${escapeHtml(t('settings.common.readonly'))}</span></div>
        <div class="settings-group-body">${kvRows([
          kvRow('P2P', s.network.enabled ? t('settings.common.enabled') : t('settings.common.disabled'), null, { tone: s.network.enabled ? 'ok' : 'off', meta: settingsListenHostPort(s.network.listen?.[0]) }),
          kvRow(t('settings.common.inviteService'), s.join?.enabled ? t('settings.common.enabled') : t('settings.common.inviteDisabled'), null, { tone: s.join?.enabled ? 'ok' : 'off', meta: settingsEndpointHostPort(s.join?.endpoint) }),
          kvRow(t('settings.common.securityLevel'), securityLevel ? securityLevelLabel(securityLevel) : '—', null, { tone: securityLevel ? (securityLevel === 'medium' ? 'warn' : 'ok') : 'off', meta: securityLevel ? t(`settings.common.securityMeta.${securityLevel}`) : '—' }),
        ])}</div>
      </section>
      ${cloudCardHtml()}
    `)}
    ${panel('security', `<section id="settings-security-slot" class="settings-slot" data-settings-slot="security" data-security-level="${escapeHtml(state.security?.level ?? 'low')}" tabindex="-1">${securityCardHtml()}</section>`)}
    ${panel('assistants', `<section class="settings-group" data-settings-section="assistants">
      <div class="settings-group-head"><h3>${escapeHtml(t('settings.assistants.group'))}</h3></div>
      <div class="settings-group-body"><div id="assistants-panel">${assistantsPanelHtml({ clients: state.clients, ui: { ...state, addForm: state.addForm ? assistantAddFormHtml(state.addForm) : '' } })}</div></div>
    </section>`)}
    ${panel('mobile', renderMobileControllers())}
    ${panel('runtime', renderRuntimeSettings())}
    ${panel('mcp', `
      ${renderMcpSections()}
      <details class="settings-fold" id="mcp-danger-fold" data-settings-fold="mcp-danger">
        <summary>${escapeHtml(foldLabel('mcp-danger'))}</summary>
        ${IA_MCP_DANGER_LINE_KEYS.map((key) => `<p class="muted">${escapeHtml(t(key))}</p>`).join('')}
      </details>
    `)}
    ${panel('advanced', `
      ${renderAdvancedSections()}
      <details class="settings-fold" id="diag-fold" data-settings-fold="diagnostics">
        <summary>${escapeHtml(foldLabel('diagnostics'))}</summary>
        ${renderDiagnostics()}
      </details>
    `)}
    `)}
  `;

  // 恢复折叠展开态（仅设置页的字段/卡片/机制折叠）
  body.querySelectorAll('details').forEach((el) => {
    const key = settingsFoldKey(el);
    if (key && openFolds.has(key)) el.open = true;
  });

  body.querySelectorAll('[data-copy]').forEach((button) => {
    button.addEventListener('click', () => copyText(button.dataset.copy, button));
  });
  bindSecurityCard(body);
  bindMoreMenus(body);
  bindConfigEditor();
  // 设置页整体重建后重新增强：语言行 / MCP auth select / 助手配置格式等动态控件。
  enhanceSelects(body);
  if (prevPath) {
    const el = body.querySelector(`[data-cfg-path="${CSS.escape(prevPath)}"]`);
    if (el && typeof el.focus === 'function') {
      el.focus();
      if (prevStart !== null && typeof el.setSelectionRange === 'function' && el.type === 'text') {
        try { el.setSelectionRange(prevStart, prevEnd ?? prevStart); } catch { /* 忽略 */ }
      }
    }
  }
  if (prevRtPath) {
    const el = body.querySelector(`[data-rt-path="${CSS.escape(prevRtPath)}"]`);
    if (el && typeof el.focus === 'function') {
      el.focus();
      if (prevStart !== null && typeof el.setSelectionRange === 'function' && el.type === 'text') {
        try { el.setSelectionRange(prevStart, prevEnd ?? prevStart); } catch { /* 忽略 */ }
      }
    }
  }
  const nextScroller = body.querySelector('.settings-scroll');
  if (nextScroller && prevScrollTop > 0) nextScroller.scrollTop = prevScrollTop;
  if (activeTab === 'runtime' && runtimeModelJobActive(state.runtime.modelJob)) startRuntimeModelPolling();
}

// ---------- S3 · 安全三档（安全卡 / 三操作改道 / 批准侧 / 恢复码） ----------

const SECURITY_LEVEL_ORDER = { low: 0, medium: 1, high: 2 };
const SECURITY_REJECTION_KEYS = {
  'missing-proof': 'settings.security.rejection.missingProof',
  'invalid-proof': 'settings.security.rejection.invalidProof',
  'approval-missing-or-not-causal': 'settings.security.rejection.approvalMissing',
  'approval-approver-revoked-at-its-order': 'settings.security.rejection.approverRevoked',
  'approver-not-admitted-at-approval': 'settings.security.rejection.approverNotAdmitted',
  'approver-equals-author': 'settings.security.rejection.approverEqualsAuthor',
  'approver-equals-subject': 'settings.security.rejection.approverEqualsSubject',
  'stale-or-replayed-nonce': 'settings.security.rejection.nonceReplayed',
};

function securityLevelLabel(level) {
  const key = `security.level.${level}`;
  if (t.has(key)) return t(key);
  return SECURITY_LEVEL_LABEL[level] ?? '—';
}

function securityLevelTag(level) {
  return level === 'high' ? 'crt-tag-ok' : level === 'medium' ? 'crt-tag-warn' : 'crt-tag';
}

function securityReasonLabel(reason) {
  const key = SECURITY_REJECTION_KEYS[reason];
  if (key) return t(key);
  return localizeReasonText(reason, 'settings.security.unknownReason') || t('settings.security.unknownReason');
}

function securityOpText(record) {
  const target = record?.target ?? '—';
  if (record?.op === 'kick') return t('settings.security.op.kick', { target });
  if (record?.op === 'restore') return t('settings.security.op.restore', { target });
  if (record?.op === 'join') {
    return record.namespace
      ? t('settings.security.op.joinNs', { namespace: record.namespace })
      : t('settings.security.op.join');
  }
  if (record?.op === 'tier') return t('settings.security.op.tier', { level: securityLevelLabel(record.level) });
  return record?.op ?? '—';
}

function inviteNamespace() {
  const configured = state.settings?.sync?.subscriptions;
  return Array.isArray(configured) && configured.length > 0 ? configured[0] : 'tasks';
}

function securitySelfId() {
  return state.overview?.device?.deviceId ?? state.settings?.identity?.deviceId ?? null;
}

/** 安全状态卡外壳（section 保持 data-settings-section，E2 断言按顺序查询）。
 *  state：effective = 已生效/已配置（实心状态点 + 左侧荧光条）；off = 未配置（空心点 + 中性底）。 */
function securitySectionCard({ id, index, titleId, title, state: cardState = 'effective', chip = '', body = '', actions = '' }) {
  const off = cardState === 'off';
  return `
    <section class="settings-section sec-card ${off ? 'is-off' : 'is-effective'}" data-settings-section="${escapeHtml(id)}" aria-labelledby="${escapeHtml(titleId)}">
      <span class="sec-card-idx" aria-hidden="true">${escapeHtml(index)}</span>
      <div class="sec-card-main">
        <div class="sec-card-head"><span class="sec-dot${off ? ' is-off' : ''}" aria-hidden="true"></span><h3 id="${escapeHtml(titleId)}">${escapeHtml(title)}</h3>${chip}</div>
        ${body}
      </div>
      <div class="sec-card-actions">${actions}</div>
    </section>`;
}

/** 三档列表：只在「更改等级」弹框里出现（页面保持简洁，不内联展开）。 */
function securityTierList(level, writes) {
  const disabled = writes ? '' : 'disabled';
  return ['low', 'medium', 'high'].map((tier) => {
    const current = tier === level;
    const canUpgrade = SECURITY_LEVEL_ORDER[tier] > SECURITY_LEVEL_ORDER[level];
    const action = current
      ? `<span class="crt-tag sec-tag-current">${escapeHtml(t('settings.security.current'))}</span>`
      : `<button class="btn btn-small ${canUpgrade ? 'btn-crt' : 'btn-crt btn-crt-danger'}" type="button" data-security-action="${canUpgrade ? 'upgrade' : 'downgrade'}" data-level="${tier}" ${disabled}>${escapeHtml(t(canUpgrade ? 'settings.security.upgradeTo' : 'settings.security.downgradeTo', { level: securityLevelLabel(tier) }))}</button>`;
    return `<li class="sec-tier${current ? ' is-current' : ''}" data-security-tier="${tier}">
      <div class="sec-tier-main">
        <div class="sec-tier-head"><span class="sec-tier-title">${escapeHtml(t(SECURITY_LEVEL_TITLE_KEY[tier]))}</span></div>
        <p class="sec-tier-note">${escapeHtml(t(SECURITY_LEVEL_NOTE_KEY[tier]))}</p>
      </div>
      <div class="sec-tier-action">${action}</div>
    </li>`;
  }).join('');
}

/** 「更改等级」弹框：三档差异 + 可会签设备 + 边界/降级门槛；按钮仍走既有确认与会签流程。 */
function securityLevelChooser() {
  const sec = state.security ?? {};
  const level = sec.level ?? 'low';
  const writes = Boolean(state.features?.writes) && !MOCK;
  const admitted = Array.isArray(sec.admitted) ? sec.admitted : [];
  const body = securityModalConfig({
    title: t('settings.security.card.level.change'),
    hideClose: false,
    body: `<p class="muted">${escapeHtml(t(`settings.security.card.level.line.${level}`))}</p>
      <ol class="sec-ladder sec-ladder-modal" aria-label="${escapeHtml(t('settings.security.ladderAria'))}">${securityTierList(level, writes)}</ol>
      <p class="crt-warn">${escapeHtml(t(SECURITY_BOUNDARY_KEY))}</p>
      ${admitted.length > 0 ? `<p class="cfg-help muted">${escapeHtml(t('settings.security.admitted', { count: admitted.length, devices: admitted.join(' · ') }))}</p>` : ''}
      ${level !== 'low' ? `<p class="cfg-help muted">${escapeHtml(t('settings.security.details.gate'))}</p>` : ''}`,
  });
  body.querySelectorAll('[data-security-action]').forEach((button) => {
    button.addEventListener('click', () => void securityStartLevelChange(button.dataset.level));
  });
}

/** 「核对处理」弹框：配对号/到期/批准/拒绝；写操作仍复用 securityApprove / securityDeny。 */
function securityPendingReview() {
  const sec = state.security ?? {};
  const selfId = securitySelfId();
  const pending = Array.isArray(sec.pendingApprovals) ? sec.pendingApprovals : [];
  const incoming = pending.filter((a) => a?.initiator !== selfId);
  const outgoing = pending.filter((a) => a?.initiator === selfId);
  const writes = Boolean(state.features?.writes) && !MOCK;
  const disabled = writes ? '' : 'disabled';
  const rows = incoming.map((a) => `
    <div class="sec-review-row" data-approval-id="${escapeHtml(a.approvalId)}">
      <div class="sec-approval-head"><b>${escapeHtml(securityOpText(a))}</b><span>${escapeHtml(t('settings.security.approval.from', { device: a.initiator ?? '—' }))}</span></div>
      <div class="sec-pairing sec-pairing-lg" data-security-pairing aria-live="polite">${escapeHtml(a.pairingCode ?? '—')}</div>
      <p class="sec-approval-meta">${escapeHtml(t('settings.security.approval.verifyMeta', { time: formatTime(a.expiresAt) }))}</p>
      <div class="sec-approval-actions">
        <button class="btn btn-small btn-crt" type="button" data-security-approve="${escapeHtml(a.approvalId)}" ${disabled}>${escapeHtml(t('settings.security.approval.approve'))}</button>
        <button class="btn btn-small btn-crt btn-crt-danger" type="button" data-security-deny="${escapeHtml(a.approvalId)}" ${disabled}>${escapeHtml(t('settings.security.approval.deny'))}</button>
      </div>
    </div>`).join('');
  const outgoingHtml = outgoing.length > 0
    ? `<p class="sec-outgoing">${escapeHtml(t('settings.security.approval.waitingPrefix'))}${outgoing.map((a) => t('settings.security.approval.item', {
      op: escapeHtml(securityOpText(a)),
      code: `<span class="sec-pairing-inline">${escapeHtml(a.pairingCode ?? '—')}</span>`,
    })).join(escapeHtml(t('common.listSeparator')))}</p>`
    : '';
  const body = securityModalConfig({
    title: t('settings.security.approval.pending'),
    hideClose: false,
    body: `${rows}${outgoingHtml}`,
  });
  const bindDecision = (button, approve) => {
    button.addEventListener('click', async () => {
      const id = approve ? button.dataset.securityApprove : button.dataset.securityDeny;
      const had = (state.security?.pendingApprovals ?? []).some((a) => a?.approvalId === id);
      await (approve ? securityApprove(id) : securityDeny(id));
      const still = (state.security?.pendingApprovals ?? []).some((a) => a?.approvalId === id);
      if (had && !still) closeSecurityAction();
    });
  };
  body.querySelectorAll('[data-security-approve]').forEach((button) => bindDecision(button, true));
  body.querySelectorAll('[data-security-deny]').forEach((button) => bindDecision(button, false));
}

/** 待批准条：页面只留一行；配对号/批准/拒绝进「核对处理」弹框。 */
function securityPendingStrip({ incoming, outgoing }) {
  const first = incoming[0] ?? null;
  const more = incoming.length > 1 ? ` ${t('settings.security.pending.more', { count: incoming.length - 1 })}` : '';
  const title = incoming.length > 0
    ? t('settings.security.pending.title', { count: incoming.length })
    : t('settings.security.pending.waiting');
  const sub = first
    ? `${t('settings.security.pending.sub', { op: securityOpText(first), device: first.initiator ?? '—' })}${more}`
    : outgoing.map((a) => securityOpText(a)).join(t('common.listSeparator'));
  return `<div class="sec-pending" data-security-pending>
      <span class="sec-pending-ico" aria-hidden="true">!</span>
      <span class="sec-pending-copy"><b>${escapeHtml(title)}</b><span>${escapeHtml(sub)}</span></span>
      <button class="btn btn-small btn-crt" type="button" data-security-pending-review>${escapeHtml(t('settings.security.pending.review'))}</button>
    </div>`;
}

/** 安全审计一行流：取既有 security_* 事件的最新一条；没有就完全隐藏（不造数据）。 */
function securityAuditLine() {
  const types = ['security_tier', 'security_approval', 'security_recovery', 'security_totp'];
  const event = (state.policy ?? [])
    .filter((item) => item && types.includes(item.type))
    .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))[0];
  if (!event) return '';
  const when = event.at ? formatTime(event.at) : '';
  return `<p class="sec-audit-line" data-security-audit>
    ${when ? `<span class="sec-audit-time">${escapeHtml(when)}</span>` : ''}
    <span class="sec-audit-type">${escapeHtml(actionLabel(event.type))}</span>
    <span class="sec-audit-desc">${describeEvent(event)}</span>
  </p>`;
}

/** 安全 tab：待批准条 + 三张状态卡（不内联展开；详情/危险动作统一进弹框）。 */
function securityCardHtml() {
  const sec = state.security;
  if (!sec) {
    return settingsSectionHtml({
      id: 'security-level',
      title: t(IA_SECURITY_SECTIONS.level.titleKey),
      desc: t(IA_SECURITY_SECTIONS.level.descKey),
      body: `<p class="muted sec-loading">${escapeHtml(t('settings.security.loading'))}</p>`,
    });
  }
  const level = sec.level ?? 'low';
  const selfId = securitySelfId();
  const writes = Boolean(state.features?.writes) && !MOCK;
  const disabled = writes ? '' : 'disabled';
  const isRoot = state.settings?.identity?.mode === 'root';
  const pending = Array.isArray(sec.pendingApprovals) ? sec.pendingApprovals : [];
  const incoming = pending.filter((a) => a?.initiator !== selfId);
  const outgoing = pending.filter((a) => a?.initiator === selfId);
  const rejections = Array.isArray(sec.rejections) ? sec.rejections : [];
  const totp = sec.totp ?? { imported: false };
  const recovery = sec.recovery ?? { registered: false };
  const fps = [...new Set((state.policy ?? [])
    .filter((event) => event.type === 'security_totp' && typeof event.fingerprint === 'string')
    .map((event) => event.fingerprint))];
  const mismatch = totp.imported === true && fps.some((fp) => fp !== totp.fingerprint);

  const levelCard = securitySectionCard({
    id: 'security-level',
    index: '01',
    titleId: 'settings-security-level-title',
    title: t(IA_SECURITY_SECTIONS.level.titleKey),
    state: 'effective',
    chip: '',
    body: `<p class="sec-card-value"><strong>${escapeHtml(securityLevelLabel(level))}</strong><span>${escapeHtml(t(`settings.security.card.level.mech.${level}`))}</span></p>
      <p class="sec-card-line">${escapeHtml(t(`settings.security.card.level.line.${level}`))}</p>
      <p class="sec-card-meta"><span data-security-current>${escapeHtml(t('settings.security.current'))}</span></p>`,
    actions: `<button class="btn btn-small btn-crt" type="button" data-security-change-level>${escapeHtml(t('settings.security.card.level.change'))}</button>`,
  });

  const fingerprint = totp.fingerprint ?? null;
  const seedImported = totp.imported === true;
  const seedChip = mismatch
    ? `<span class="crt-tag crt-tag-error">${escapeHtml(t('settings.security.totp.mismatchTag'))}</span>`
    : '';
  const seedMeta = seedImported
    ? `<p class="sec-card-meta"><code>${escapeHtml(fingerprint ?? '—')}</code><span class="sec-sep" aria-hidden="true">·</span><span>${escapeHtml(t('settings.security.card.seed.meta'))}</span></p>`
    : `<p class="sec-card-meta"><span class="sec-card-warn">${escapeHtml(t('settings.security.totp.notImportedNote'))}</span></p>`;
  const seedCard = securitySectionCard({
    id: 'security-totp',
    index: '02',
    titleId: 'settings-security-totp-title',
    title: t(IA_SECURITY_SECTIONS.totp.titleKey),
    state: seedImported ? 'effective' : 'off',
    chip: seedChip,
    body: `<p class="sec-card-value"><strong>${escapeHtml(t(seedImported ? 'settings.security.totp.imported' : 'settings.security.totp.notImported'))}</strong></p>
      <p class="sec-card-line">${escapeHtml(t('settings.security.totp.desc'))}</p>
      ${seedMeta}`,
    actions: `${seedImported
      ? `<button class="btn btn-small btn-crt" type="button" data-security-action="totp-show" ${disabled}>${escapeHtml(t('settings.security.totp.show'))}</button>`
      : ''}
      <button class="btn btn-small btn-crt" type="button" data-security-action="totp-import" ${disabled}>${escapeHtml(t('settings.security.totp.import'))}</button>`,
  });

  const registered = recovery.registered === true;
  const recoveryMeta = registered
    ? `<p class="sec-card-meta"><code>${escapeHtml(String(recovery.keyId ?? '').slice(0, 8))}</code><span class="sec-sep" aria-hidden="true">·</span><span>${escapeHtml(t('settings.security.card.recovery.meta', { time: formatLocaleDate(recovery.createdAt) }))}</span>${recovery.current === false ? `<span class="crt-tag crt-tag-warn">${escapeHtml(t('settings.security.recovery.keyMismatch'))}</span>` : ''}</p>`
    : `<p class="sec-card-meta"><span>${escapeHtml(t('settings.security.recovery.whenHigh'))}</span></p>`;
  const recoveryActions = registered
    ? `<button class="btn btn-small btn-crt" type="button" data-security-action="recovery-rotate" ${disabled}>${escapeHtml(t('settings.security.recovery.rotate'))}</button>`
    : level === 'high'
      ? `<button class="btn btn-small btn-crt" type="button" data-security-action="recovery-generate" ${disabled}>${escapeHtml(t('settings.security.recovery.generate'))}</button>`
      : '';
  const recoveryCard = securitySectionCard({
    id: 'security-recovery',
    index: '03',
    titleId: 'settings-security-recovery-title',
    title: t(IA_SECURITY_SECTIONS.recovery.titleKey),
    state: registered ? 'effective' : 'off',
    body: `<p class="sec-card-value"><strong>${escapeHtml(t(registered ? 'settings.security.recovery.generated' : 'settings.security.recovery.notGeneratedShort'))}</strong></p>
      <p class="sec-card-line">${escapeHtml(t('settings.security.recovery.desc'))}</p>
      ${recoveryMeta}`,
    actions: recoveryActions,
  });

  const rejectionReasons = [...new Set(rejections.map((r) => securityReasonLabel(r.reason)))];
  const rejectionFoot = rejections.length > 0
    ? `<p class="sec-rejections-line" data-security-rejections>${escapeHtml(t('settings.security.rejections', {
      count: rejections.length,
      reasons: rejectionReasons.length > 3
        ? t('settings.security.rejectionsMore', { reasons: rejectionReasons.slice(0, 3).join(t('common.listSeparator')) })
        : rejectionReasons.join(t('common.listSeparator')),
    }))}</p>`
    : '';

  return `${incoming.length > 0 || outgoing.length > 0 ? securityPendingStrip({ incoming, outgoing }) : ''}
    ${levelCard}
    ${seedCard}
    ${recoveryCard}
    ${securityAuditLine()}
    ${rejectionFoot}`;
}

/** 安全卡事件（settings 每次重建都重新绑定；全部委托在本节点内）。 */
/** 常驻「更多」popover：button + 面板（fixed 不裁切）；Esc / 点外关闭并回焦。 */
function bindMoreMenus(root) {
  root.querySelectorAll('[data-settings-more]').forEach((wrap) => {
    const trigger = wrap.querySelector('[data-settings-more-trigger]');
    const panel = wrap.querySelector('.settings-more-panel');
    if (!trigger || !panel) return;
    const close = (focusBack) => {
      if (panel.hidden) return;
      panel.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      if (focusBack) trigger.focus();
    };
    const open = () => {
      document.querySelectorAll('.settings-more-panel:not([hidden])').forEach((other) => { other.hidden = true; });
      panel.hidden = false;
      const rect = trigger.getBoundingClientRect();
      const width = panel.offsetWidth;
      panel.style.top = `${Math.round(rect.bottom + 4)}px`;
      panel.style.left = `${Math.round(Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)))}px`;
      trigger.setAttribute('aria-expanded', 'true');
      panel.querySelector('.btn')?.focus();
    };
    trigger.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (panel.hidden) open(); else close(true);
    });
    wrap.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close(true);
      }
    });
    panel.addEventListener('click', () => close(false));
  });
}

document.addEventListener('click', (event) => {
  if (event.target.closest?.('[data-settings-more]')) return;
  document.querySelectorAll('[data-settings-more] [data-settings-more-trigger][aria-expanded="true"]').forEach((trigger) => {
    const panel = trigger.closest('[data-settings-more]')?.querySelector('.settings-more-panel');
    if (panel) panel.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
  });
});

function bindSecurityCard(root) {
  root.querySelectorAll('[data-security-change-level]').forEach((button) => {
    button.addEventListener('click', () => securityLevelChooser());
  });
  root.querySelectorAll('[data-security-pending-review]').forEach((button) => {
    button.addEventListener('click', () => securityPendingReview());
  });
  root.querySelectorAll('[data-security-action]').forEach((button) => {
    button.addEventListener('click', () => {
      const action = button.dataset.securityAction;
      const level = button.dataset.level;
      if (action === 'upgrade') void securityStartLevelChange(level);
      else if (action === 'downgrade') void securityStartLevelChange(level);
      else if (action === 'totp-import') securityTotpImport();
      else if (action === 'totp-show') void securityTotpShow();
      else if (action === 'totp-generate') void securityTotpGenerate();
      else if (action === 'recovery-rotate') void securityRecoveryRotate();
      else if (action === 'recovery-generate') void securityRecoveryGenerate();
    });
  });
  root.querySelectorAll('[data-security-approve]').forEach((button) => {
    button.addEventListener('click', () => void securityApprove(button.dataset.securityApprove));
  });
  root.querySelectorAll('[data-security-deny]').forEach((button) => {
    button.addEventListener('click', () => void securityDeny(button.dataset.securityDeny));
  });
}

function securitySetError(message) {
  const el = $('#security-action-error');
  if (!el) return;
  el.hidden = !message;
  el.textContent = message ?? '';
}

function stopSecurityPoll() {
  if (state.securityFlow?.timer) clearTimeout(state.securityFlow.timer);
  if (state.securityFlow) state.securityFlow.timer = null;
}

function closeSecurityAction({ silent = false } = {}) {
  const opener = state.securityFlow?.opener ?? null;
  stopSecurityPoll();
  state.securityFlow = null;
  const modal = $('#security-action');
  if (modal) modal.hidden = true;
  const body = $('#security-action-body');
  if (body) body.innerHTML = '';
  securitySetError('');
  if (opener && typeof opener.focus === 'function' && !silent) {
    try { opener.focus(); } catch { /* 已卸载 */ }
  }
}

function securityModalConfig({ title, body, confirmLabel = t('common.confirm'), onConfirm = null, hideClose = false, blockClose = false, recovery = null } = {}) {
  stopSecurityPoll();
  state.securityFlow = {
    ...(state.securityFlow ?? {}),
    opener: state.securityFlow?.opener ?? document.activeElement,
    onConfirm,
    blockClose,
    recovery,
    timer: null,
  };
  $('#security-action-title').textContent = title;
  $('#security-action-body').innerHTML = body;
  securitySetError('');
  const confirm = $('#security-action-confirm');
  confirm.hidden = typeof onConfirm !== 'function';
  confirm.disabled = false;
  confirm.textContent = confirmLabel;
  $('#security-action-close').hidden = hideClose;
  $('#security-action').hidden = false;
  return $('#security-action-body');
}

async function securityConfirmHandler() {
  const flow = state.securityFlow;
  if (!flow?.onConfirm) return;
  const confirm = $('#security-action-confirm');
  const label = confirm.textContent;
  confirm.disabled = true;
  confirm.textContent = t('security.dialog.busy');
  securitySetError('');
  try {
    await flow.onConfirm();
  } catch (error) {
    securitySetError(localizeError(error, 'errors.unknown'));
  } finally {
    if (state.securityFlow) {
      confirm.disabled = false;
      confirm.textContent = label;
    }
  }
}

function securityCodeModal({ title, intro, confirmLabel = t('security.code.confirm'), onSubmit }) {
  securityModalConfig({
    title,
    body: `<p class="muted">${escapeHtml(intro)}</p>
      <div class="field"><label for="security-code">${escapeHtml(t('security.code.label'))}</label>
      <input id="security-code" class="crt-input" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" aria-describedby="security-code-help" /></div>
      <p id="security-code-help" class="cfg-help muted">${escapeHtml(t('security.code.help'))}</p>`,
    confirmLabel,
    onConfirm: async () => {
      const code = $('#security-code')?.value?.trim() ?? '';
      if (!/^\d{6}$/.test(code)) {
        securitySetError(t('security.code.invalid'));
        return;
      }
      await onSubmit(code);
    },
  });
  setTimeout(() => $('#security-code')?.focus(), 0);
}

async function securityPostTier(level, extra = {}) {
  const result = await api('/admin/api/security/tier', { method: 'POST', body: { level, ...extra } });
  await refresh();
  if (result?.recoveryCode) {
    securityShowRecoveryOnce(result.recoveryCodeFormatted ?? result.recoveryCode, {
      title: t('security.upgrade.recoveryOnce.title'),
      intro: t('security.upgrade.recoveryOnce.intro'),
    });
  } else {
    showToast(t('security.tier.set', { level: securityLevelLabel(level) }));
    closeSecurityAction();
  }
  return result;
}

async function securityStartLevelChange(targetLevel) {
  const current = state.security?.level ?? 'low';
  if (targetLevel === current) return;
  const targetLabel = securityLevelLabel(targetLevel);
  try {
    if (SECURITY_LEVEL_ORDER[targetLevel] > SECURITY_LEVEL_ORDER[current]) {
      if (current === 'medium') {
        securityCodeModal({
          title: t('security.upgrade.title', { level: targetLabel }),
          intro: t('security.upgrade.codeIntro'),
          confirmLabel: t('security.upgrade.title', { level: targetLabel }),
          onSubmit: async (code) => {
            closeSecurityAction();
            await securityPostTier(targetLevel, { code });
          },
        });
        return;
      }
      const ok = await confirmModal({
        title: t('security.upgrade.title', { level: targetLabel }),
        body: targetLevel === 'high'
          ? t('security.upgrade.highBody')
          : t('security.upgrade.mediumBody'),
        confirmLabel: t('security.upgrade.title', { level: targetLabel }),
      });
      if (!ok) return;
      await securityPostTier(targetLevel);
      return;
    }
    // 降级
    if (current === 'high') {
      await securityStartApproval({
        title: t('security.downgrade.coSignTitle', { level: targetLabel }),
        op: 'tier',
        level: targetLevel,
        intro: `${t('security.downgrade.coSignIntro')}\n${t('security.downgrade.warnHigh')}`,
        onApproved: async (approvalId) => {
          await api('/admin/api/security/tier', { method: 'POST', body: { level: targetLevel, approvalId } });
          closeSecurityAction();
          await refresh();
          showToast(t('security.tier.set', { level: targetLabel }));
        },
        recovery: () => securityTierViaRecovery(targetLevel),
      });
      return;
    }
    securityCodeModal({
      title: t('security.downgrade.title', { level: targetLabel }),
      intro: `${t('security.downgrade.codeIntro')}\n${t('security.downgrade.warnMedium')}`,
      confirmLabel: t('security.downgrade.confirm', { level: targetLabel }),
      onSubmit: async (code) => {
        closeSecurityAction();
        await securityPostTier(targetLevel, { code });
      },
    });
  } catch (error) {
    window.alert(t('security.tier.failed', { message: localizeError(error, 'errors.unknown') }));
  }
}

/** 发起会签请求 → 展示配对号 → 轮询批准/拒绝/过期 → 自动执行最终动作。 */
async function securityStartApproval({ title, op, target, level, intro, onApproved, recovery = null }) {
  const payload = {
    op,
    ...(op === 'kick' || op === 'restore' ? { target } : {}),
    ...(op === 'join' ? { namespace: inviteNamespace() } : {}),
    ...(op === 'tier' ? { level } : {}),
  };
  const request = await api('/admin/api/security/approvals', { method: 'POST', body: payload });
  const self = securitySelfId();
  const admitted = state.security?.admitted ?? [];
  securityModalConfig({
    title,
    hideClose: false,
    body: `<p class="muted">${escapeHtml(intro ?? '')}</p>
      <div class="sec-pairing sec-pairing-lg" data-security-pairing aria-live="polite">${escapeHtml(request.pairingCode ?? '—')}</div>
      <p class="cfg-help muted">${escapeHtml(t('security.approval.pairingHelp'))}</p>
      ${kvRows([
        kvRow(t('security.approval.kvAction'), escapeHtml(securityOpText(request))),
        kvRow(t('security.approval.kvInitiator'), `<code>${escapeHtml(self ?? '—')}</code>`),
        kvRow(t('security.approval.kvExpires'), escapeHtml(formatTime(request.expiresAt))),
        kvRow(t('security.approval.kvAdmitted'), admitted.length ? escapeHtml(admitted.join(' · ')) : `<span class="muted">${escapeHtml(t('security.approval.noAdmitted'))}</span>`),
      ])}
      <p class="sec-wait" id="security-wait-status" aria-live="polite"><span class="sec-wait-dot" aria-hidden="true"></span>${escapeHtml(t('security.approval.waitingDots'))}</p>
      <p class="cfg-help muted">${escapeHtml(t('security.approval.whySafe'))}</p>
      ${typeof recovery === 'function'
        ? `<div class="domain-actions"><button class="btn btn-small btn-crt" type="button" data-security-recovery-switch>${escapeHtml(t('security.approval.useRecovery'))}</button></div>
           <p class="cfg-help muted">${escapeHtml(t('security.approval.recoverySwitchNote'))}</p>`
        : ''}`,
    recovery,
  });
  const started = Date.now();
  const tick = async () => {
    if (state.securityFlow === null || $('#security-action')?.hidden !== false) return;
    try {
      const sec = await api('/admin/api/security', { timeoutMs: 8000 });
      const records = Array.isArray(sec?.recentApprovals) ? sec.recentApprovals : [];
      const decided = records.find((r) => r?.approvalId === request.approvalId && r?.decision !== 'request');
      if (decided?.decision === 'approve') {
        stopSecurityPoll();
        const status = $('#security-wait-status');
        if (status) status.innerHTML = `<span class="sec-ok">${escapeHtml(t('security.approval.approved'))}</span>`;
        try {
          await onApproved(request.approvalId, decided);
        } catch (error) {
          if (status) status.innerHTML = `<span class="crt-warn">${escapeHtml(t('security.approval.approvedFailed', { message: localizeError(error, 'errors.unknown') }))}</span>`;
          securitySetError(t('security.approval.executeFailed', { message: localizeError(error, 'errors.unknown') }));
        }
        return;
      }
      if (decided?.decision === 'deny') {
        stopSecurityPoll();
        const status = $('#security-wait-status');
        if (status) {
          status.innerHTML = `<span class="crt-warn">${escapeHtml(t('security.approval.denied'))}</span> <span class="muted">${escapeHtml(t('security.approval.deniedNote'))}</span>`;
          status.dataset.securityDenied = '1';
        }
        void refresh();
        return;
      }
      const expired = typeof request.expiresAt === 'number' && Date.now() > request.expiresAt;
      if (expired) {
        stopSecurityPoll();
        const status = $('#security-wait-status');
        if (status) status.innerHTML = `<span class="crt-warn">${escapeHtml(t('security.approval.expired'))}</span> <span class="muted">${escapeHtml(t('security.approval.expiredNote'))}</span>`;
        return;
      }
      const status = $('#security-wait-status');
      if (status) {
        const left = Math.max(0, Math.ceil((request.expiresAt - Date.now()) / 1000));
        status.innerHTML = `<span class="sec-wait-dot" aria-hidden="true"></span>${escapeHtml(t('security.approval.waitingDots'))} <span class="muted">${escapeHtml(t('security.approval.waitingLeft', { seconds: left }))}</span>`;
      }
    } catch {
      // 轮询失败保持等待，下轮再试（不把瞬时网络错误当拒绝）
    }
    if (state.securityFlow?.timer !== null) {
      state.securityFlow.timer = setTimeout(tick, Math.max(500, 2500 - ((Date.now() - started) % 500)));
    }
  };
  state.securityFlow.timer = setTimeout(tick, 500);
}

async function securityApprove(approvalId) {
  const record = (state.security?.pendingApprovals ?? []).find((a) => a?.approvalId === approvalId);
  if (!record) return;
  const ok = await confirmModal({
    title: t('security.approval.confirmTitle', { op: securityOpText(record) }),
    body: t('security.approval.confirmBody', {
      device: record.initiator,
      code: record.pairingCode,
      time: formatTime(record.expiresAt),
    }),
    confirmLabel: t('settings.security.approval.approve'),
  });
  if (!ok) return;
  try {
    await api(`/admin/api/security/approvals/${encodeURIComponent(approvalId)}/approve`, { method: 'POST', body: {} });
    await refresh();
    showToast(t('security.approval.approvedToast'));
  } catch (error) {
    window.alert(t('security.approval.approveFailed', { message: localizeError(error, 'errors.unknown') }));
  }
}

async function securityDeny(approvalId) {
  const record = (state.security?.pendingApprovals ?? []).find((a) => a?.approvalId === approvalId);
  if (!record) return;
  const ok = await confirmModal({
    title: t('security.deny.title'),
    body: t('security.deny.body', { op: securityOpText(record), device: record.initiator }),
    confirmLabel: t('settings.security.approval.deny'),
  });
  if (!ok) return;
  try {
    await api(`/admin/api/security/approvals/${encodeURIComponent(approvalId)}/deny`, { method: 'POST', body: {} });
    await refresh();
    showToast(t('security.deny.toast'));
  } catch (error) {
    window.alert(t('security.deny.failed', { message: localizeError(error, 'errors.unknown') }));
  }
}

function securityTotpImport() {
  securityModalConfig({
    title: t('security.totp.import.title'),
    body: `<p class="muted">${escapeHtml(t('security.totp.import.body'))}</p>
      <div class="field"><label for="security-totp-secret">${escapeHtml(t('security.totp.import.secretLabel'))}</label>
      <textarea id="security-totp-secret" class="crt-input" rows="3" spellcheck="false" placeholder="${escapeHtml(t('security.totp.import.secretPlaceholder'))}"></textarea></div>
      <div class="field"><label for="security-totp-fingerprint">${escapeHtml(t('security.totp.import.fingerprintLabel'))}</label>
      <input id="security-totp-fingerprint" class="crt-input" type="text" maxlength="16" placeholder="a1b2c3d4" /></div>
      <p class="cfg-help muted">${escapeHtml(t('security.totp.import.help'))}</p>`,
    confirmLabel: t('security.totp.import.confirm'),
    onConfirm: async () => {
      const secret = $('#security-totp-secret')?.value?.trim() ?? '';
      if (!secret) {
        securitySetError(t('security.totp.import.missing'));
        return;
      }
      const expectedFingerprint = $('#security-totp-fingerprint')?.value?.trim() ?? '';
      const result = await api('/admin/api/security/totp/import', {
        method: 'POST',
        body: { secret, ...(expectedFingerprint ? { expectedFingerprint } : {}) },
      });
      await refresh();
      closeSecurityAction();
      showToast(t('security.totp.import.done', { fingerprint: result.fingerprint }));
    },
  });
  setTimeout(() => $('#security-totp-secret')?.focus(), 0);
}

function securitySeedDisplay(seed, { generated = false } = {}) {
  const groupText = Array.isArray(seed.groups)
    ? seed.groups.join(' ')
    : String(seed.groups ?? seed.secret ?? '');
  const qr = typeof seed.qrSvg === 'string' && seed.qrSvg.length > 0
    ? `<div class="readout-block qr-block"><span class="domain-label">${escapeHtml(t('security.totp.qrIntro'))}</span>
       <img class="qr-img" alt="${escapeHtml(t('security.totp.qrAlt'))}" src="data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(seed.qrSvg)))}" /></div>`
    : `<p class="cfg-help muted">${escapeHtml(t('security.totp.qrUnavailable'))}</p>`;
  securityModalConfig({
    title: generated ? t('security.totp.seed.sharedTitle') : t('security.totp.seed.title'),
    hideClose: false,
    body: `<div id="totp-seed-display" class="sec-seed" tabindex="-1">
        <p class="crt-warn">${escapeHtml(localizeReasonText(seed.warning, 'security.totp.seed.warningDefault') || t('security.totp.seed.warningDefault'))}</p>
        ${qr}
        <div class="readout-block"><span class="domain-label">${escapeHtml(t('security.totp.seed.groups'))}</span><code class="sec-seed-groups">${escapeHtml(groupText)}</code></div>
        <div class="readout-block"><span class="domain-label">${escapeHtml(t('security.totp.seed.uri'))}</span><code class="sec-seed-uri">${escapeHtml(seed.otpauth ?? '')}</code></div>
        <p class="muted">${escapeHtml(t('security.totp.seed.fingerprintLabel'))}<code>${escapeHtml(seed.fingerprint ?? '—')}</code>${escapeHtml(t('security.totp.seed.fingerprintNote'))}</p>
        <p class="cfg-help muted">${escapeHtml(t('security.totp.seed.noScreenshot'))}</p>
      </div>`,
  });
  setTimeout(() => { $('#totp-seed-display')?.focus(); }, 0);
}

async function securityTotpShow() {
  securityCodeModal({
    title: t('security.totp.show.title'),
    intro: t('security.totp.show.intro'),
    confirmLabel: t('security.totp.show.confirm'),
    onSubmit: async (code) => {
      const seed = await api('/admin/api/security/totp/show', { method: 'POST', body: { code } });
      securitySeedDisplay(seed);
    },
  });
}

async function securityTotpGenerate() {
  const ok = await confirmModal({
    title: t('security.totp.generate.title'),
    body: t('security.totp.generate.body'),
    confirmLabel: t('security.totp.generate.confirm'),
  });
  if (!ok) return;
  try {
    const seed = await api('/admin/api/security/totp/show', { method: 'POST', body: { generate: true } });
    await refresh();
    securitySeedDisplay(seed, { generated: true });
  } catch (error) {
    window.alert(t('security.totp.generate.failed', { message: localizeError(error, 'errors.unknown') }));
  }
}

function securityShowRecoveryOnce(codeFormatted, { title, intro = '' } = {}) {
  securityModalConfig({
    title,
    hideClose: true,
    blockClose: true,
    body: `<p class="muted">${escapeHtml(intro)}</p>
      <div id="security-recovery-once" class="sec-once-code" data-security-once tabindex="-1" aria-live="polite">${escapeHtml(codeFormatted)}</div>
      <p class="crt-warn">${escapeHtml(t('security.recovery.once.warning'))}</p>
      <p class="muted">${escapeHtml(t('security.recovery.once.after'))}</p>
      <div class="domain-actions"><button class="btn btn-crt" type="button" data-security-ack>${escapeHtml(t('security.recovery.once.ack'))}</button></div>`,
  });
  setTimeout(() => {
    const once = $('#security-recovery-once');
    if (once) once.focus();
  }, 0);
}

async function securityRecoveryRotate() {
  securityModalConfig({
    title: t('security.recovery.rotate.title'),
    body: `<p class="muted">${escapeHtml(t('security.recovery.rotate.body'))}</p>
      <div class="field"><label for="security-recovery-old">${escapeHtml(t('security.recovery.rotate.oldLabel'))}</label>
      <input id="security-recovery-old" class="crt-input" type="text" autocomplete="off" spellcheck="false" placeholder="XXXX XXXX …" /></div>
      <p class="cfg-help muted">${escapeHtml(t('security.recovery.rotate.help'))}</p>`,
    confirmLabel: t('security.recovery.rotate.confirm'),
    onConfirm: async () => {
      const oldCode = $('#security-recovery-old')?.value?.trim() ?? '';
      if (!oldCode) {
        securitySetError(t('security.recovery.rotate.missing'));
        return;
      }
      const result = await api('/admin/api/security/recovery/rotate', { method: 'POST', body: { oldCode } });
      await refresh();
      securityShowRecoveryOnce(result.codeFormatted ?? result.code, {
        title: t('security.recovery.rotate.newTitle'),
        intro: t('security.recovery.rotate.newIntro', { keyId: String(result.oldKeyId ?? '').slice(0, 8) }),
      });
    },
  });
  setTimeout(() => $('#security-recovery-old')?.focus(), 0);
}

async function securityRecoveryGenerate() {
  const ok = await confirmModal({
    title: t('security.recovery.generate.title'),
    body: t('security.recovery.generate.body'),
    confirmLabel: t('security.recovery.generate.confirm'),
  });
  if (!ok) return;
  try {
    const result = await api('/admin/api/security/recovery/generate', { method: 'POST', body: {} });
    await refresh();
    securityShowRecoveryOnce(result.codeFormatted ?? result.code, { title: t('security.recovery.once.offlineTitle') });
  } catch (error) {
    window.alert(t('security.recovery.generate.failed', { message: localizeError(error, 'errors.unknown') }));
  }
}

const SECURITY_RECOVERY_ERROR_KEYS = {
  recovery_mismatch: 'security.recovery.error.mismatch',
  recovery_missing: 'security.recovery.error.missing',
  recovery_invalid: 'security.recovery.error.invalid',
  recovery_not_applicable: 'security.recovery.error.notApplicable',
  recovery_sign_failed: 'security.recovery.error.signFailed',
};

function securityRecoveryErrorText(error) {
  const key = SECURITY_RECOVERY_ERROR_KEYS[error?.payload?.error];
  if (key) return t(key);
  return localizeError(error, 'security.recovery.error.fallback');
}

/** 恢复码输入（高档「另一台设备不在」路径）：只用于本次签名，不回显、不进 localStorage。 */
function securityRecoveryCodeModal({ title, intro, confirmLabel = t('security.recovery.code.confirm'), onSubmit }) {
  securityModalConfig({
    title,
    body: `<p class="muted">${escapeHtml(intro)}</p>
      <div class="field"><label for="security-recovery-code">${escapeHtml(t('security.recovery.code.label'))}</label>
      <input id="security-recovery-code" class="crt-input" type="password" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-…" aria-describedby="security-recovery-help" /></div>
      <p id="security-recovery-help" class="cfg-help muted">${escapeHtml(t('security.recovery.code.help'))}</p>`,
    confirmLabel,
    onConfirm: async () => {
      const input = $('#security-recovery-code');
      const code = input?.value?.trim() ?? '';
      if (!code) {
        securitySetError(t('security.recovery.code.missing'));
        return;
      }
      if (input) input.value = '';
      try {
        await onSubmit(code);
      } catch (error) {
        error.message = securityRecoveryErrorText(error);
        throw error;
      }
    },
  });
  setTimeout(() => $('#security-recovery-code')?.focus(), 0);
}

async function securityRevokeViaRecovery(device) {
  securityRecoveryCodeModal({
    title: t('security.revoke.viaRecovery.title'),
    intro: t('security.revoke.viaRecovery.intro'),
    onSubmit: async (code) => {
      await api(`/admin/api/devices/${encodeURIComponent(device.deviceId)}/revoke`, {
        method: 'POST',
        body: { recoveryCode: code },
      });
      closeSecurityAction();
      await refresh();
      showToast(t('security.revoke.viaRecovery.toast'));
    },
  });
}

async function securityTierViaRecovery(targetLevel) {
  const targetLabel = securityLevelLabel(targetLevel);
  securityRecoveryCodeModal({
    title: t('security.tier.viaRecovery.title', { level: targetLabel }),
    intro: t('security.tier.viaRecovery.intro'),
    onSubmit: async (code) => {
      await api('/admin/api/security/tier', { method: 'POST', body: { level: targetLevel, recoveryCode: code } });
      closeSecurityAction();
      await refresh();
      showToast(t('security.tier.setRecovery', { level: targetLabel }));
    },
  });
}

/** 移出改道（SPEC §5.2）：low 直接确认；medium 要码；high 会签或恢复码。 */
async function securityRevokeFlow(device) {
  const level = state.security?.level ?? 'low';
  const ok = await confirmModal({
    title: t('security.revoke.title'),
    body: `${t('security.revoke.bodyIntro', { device: device.deviceId })}\n\n`
      + (level === 'high'
        ? t('security.revoke.gate.high')
        : level === 'medium'
          ? t('security.revoke.gate.medium')
          : t('security.revoke.gate.low')),
    confirmLabel: t('security.revoke.title'),
  });
  if (!ok) return;
  if (level === 'high') {
    try {
      await securityStartApproval({
        title: t('security.revoke.coSignTitle'),
        op: 'kick',
        target: device.deviceId,
        intro: t('security.revoke.intro', { device: device.deviceId }),
        onApproved: async (approvalId) => {
          await api(`/admin/api/devices/${encodeURIComponent(device.deviceId)}/revoke`, { method: 'POST', body: { approvalId } });
          closeSecurityAction();
          await refresh();
          showToast(t('security.revoke.coSignToast'));
        },
        recovery: () => securityRevokeViaRecovery(device),
      });
    } catch (error) {
      window.alert(t('security.revoke.startFailed', { message: localizeError(error, 'errors.unknown') }));
    }
    return;
  }
  if (level === 'medium') {
    securityCodeModal({
      title: t('security.revoke.codeTitle'),
      intro: t('security.revoke.codeIntro'),
      confirmLabel: t('security.revoke.title'),
      onSubmit: async (code) => {
        await api(`/admin/api/devices/${encodeURIComponent(device.deviceId)}/revoke`, { method: 'POST', body: { code } });
        closeSecurityAction();
        await refresh();
        showToast(t('security.revoke.toast'));
      },
    });
    return;
  }
  await runWrite(`/admin/api/devices/${encodeURIComponent(device.deviceId)}/revoke`, {}, t('security.revoke.toast'));
}

/** 恢复改道：low 直接确认；medium 要码；high 会签或恢复码。 */
async function securityRestoreFlow(device) {
  const level = state.security?.level ?? 'low';
  const ok = await confirmModal({
    title: t('security.restore.title'),
    body: `${t('security.restore.bodyIntro', { device: device.deviceId })}\n\n`
      + (level === 'high'
        ? t('security.restore.gate.high')
        : level === 'medium'
          ? t('security.revoke.gate.medium')
          : t('security.revoke.gate.low')),
    confirmLabel: t('security.restore.title'),
  });
  if (!ok) return;
  if (level === 'high') {
    await securityStartApproval({
      title: t('security.restore.coSignTitle'),
      op: 'restore',
      target: device.deviceId,
      intro: t('security.restore.intro', { device: device.deviceId }),
      onApproved: async (approvalId) => {
        await api(`/admin/api/devices/${encodeURIComponent(device.deviceId)}/restore`, { method: 'POST', body: { approvalId } });
        closeSecurityAction();
        await refresh();
        showToast(t('security.restore.coSignToast'));
      },
      recovery: async () => {
        securityRecoveryCodeModal({
          title: t('security.restore.viaRecovery.title'),
          intro: t('security.restore.viaRecovery.intro'),
          onSubmit: async (code) => {
            await api(`/admin/api/devices/${encodeURIComponent(device.deviceId)}/restore`, {
              method: 'POST',
              body: { recoveryCode: code },
            });
            closeSecurityAction();
            await refresh();
            showToast(t('security.restore.viaRecovery.toast'));
          },
        });
      },
    });
    return;
  }
  if (level === 'medium') {
    securityCodeModal({
      title: t('security.restore.codeTitle'),
      intro: t('security.restore.codeIntro'),
      confirmLabel: t('security.restore.title'),
      onSubmit: async (code) => {
        await api(`/admin/api/devices/${encodeURIComponent(device.deviceId)}/restore`, { method: 'POST', body: { code } });
        closeSecurityAction();
        await refresh();
        showToast(t('security.restore.toast'));
      },
    });
    return;
  }
  await runWrite(`/admin/api/devices/${encodeURIComponent(device.deviceId)}/restore`, {}, t('security.restore.toast'));
}

function diagBlock(id, title, body, { chip = '' } = {}) {
  return `<section class="settings-diag-block" data-info-block="${escapeHtml(id)}">
    <h4>${escapeHtml(title)}${chip}</h4>
    ${body}
  </section>`;
}

function renderDiagnostics() {
  const s = state.settings;
  const configPath = state.rawConfig?.path ?? 'config.json';
  const health = state.healthz ?? null;
  const apply = state.settings?.lastApply;
  const applyBody = (() => {
    if (!apply) return `<p class="muted">${escapeHtml(t('settings.diag.noApply'))}</p>`;
    const statusKey = {
      applied: 'settings.diag.applyStatus.applied',
      'in-progress': 'settings.diag.applyStatus.inProgress',
      mismatch: 'settings.diag.applyStatus.mismatch',
      'rolled-back': 'settings.diag.applyStatus.rolledBack',
      'rollback-failed': 'settings.diag.applyStatus.rollbackFailed',
      failed: 'settings.diag.applyStatus.failed',
    }[apply.status];
    const statusText = statusKey ? t(statusKey) : String(apply.status);
    const verify = Array.isArray(apply.verify) ? apply.verify : [];
    return kvRows([
      kvRow(t('settings.diag.status'), escapeHtml(statusText)),
      kvRow(t('settings.diag.time'), escapeHtml(String(apply.at ?? '—'))),
      kvRow(t('settings.diag.fields'), escapeHtml((apply.fields ?? []).join(', ') || '—')),
      ...(apply.reason ? [kvRow(t('settings.diag.reason'), escapeHtml(localizeReasonText(apply.reason, 'settings.apply.unknownReason')))] : []),
      ...(apply.backup ? [copyRowOf(t('settings.diag.backup'), String(apply.backup))] : []),
      ...(verify.length ? [kvRow(t('settings.diag.verify'), verify.map((row) => `${escapeHtml(row.path)}: ${row.ok === true ? '✓' : row.ok === false ? '✗' : '—'}`).join(' · '))] : []),
    ]);
  })();

  const readonlyChip = `<span class="badge badge-muted">${escapeHtml(t('settings.common.readonly'))}</span>`;
  return `
    ${diagBlock('version', t('settings.diag.block.version'), kvRows([
      kvRow('serve', health ? escapeHtml(`${health.name ?? 'mebular'} @ ${health.version ?? '—'}`) : escapeHtml(t('settings.diag.healthMissing'))),
      kvRow(t('settings.diag.serviceStatus'), health?.status ? escapeHtml(String(health.status)) : '—'),
      kvRow(t('settings.diag.mcpListen'), `${escapeHtml(s.mcp.host)}:${escapeHtml(String(s.mcp.port))} · auth=${escapeHtml(s.mcp.auth)}`),
      kvRow('TLS', s.mcp.tls ? t('settings.diag.tlsOn') : t('settings.diag.tlsOff')),
      kvRow(t('settings.diag.writes'), state.features.writes ? t('settings.diag.writesOn') : t('settings.diag.writesOff')),
      kvRow('P2P', s.network.enabled ? t('settings.common.enabled') : t('settings.common.disabled')),
      kvRow(t('settings.diag.stateHash'), (state.namespaces ?? []).filter((n) => n.stateHash).length
        ? escapeHtml((state.namespaces ?? []).filter((n) => n.stateHash).map((n) => `${n.namespace} ${String(n.stateHash).slice(0, 10)}`).join(' · '))
        : '—'),
    ]), { chip: readonlyChip })}

    ${diagBlock('rawConfig', t('settings.diag.raw.title'), `
      <p class="muted cfg-diag-path">${escapeHtml(configPath)}${state.rawConfig?.parseError ? escapeHtml(t('settings.diag.raw.parseFailed', { error: state.rawConfig.parseError })) : ''}</p>
      <div class="cfg-raw-block"><pre class="snippet">${escapeHtml(JSON.stringify(currentConfigFile(), null, 2))}</pre></div>
      <div class="domain-actions">
        <button id="cfg-copy-all" class="btn btn-small btn-crt" type="button">${escapeHtml(t('settings.diag.raw.copy'))}</button>
        <button id="cfg-download" class="btn btn-small btn-crt" type="button">${escapeHtml(t('settings.diag.raw.download'))}</button>
      </div>`, { chip: readonlyChip })}

    ${diagBlock('lastApply', t('settings.diag.lastApply.title'), applyBody, { chip: readonlyChip })}

    ${diagBlock('connectionRepair', t('settings.diag.connection.title'), `
      <p class="muted">${escapeHtml(t('settings.diag.connection.note'))}</p>
      <div class="domain-actions"><button id="diag-open-wizard" class="btn btn-small btn-crt" type="button" ${state.features.writes && !MOCK ? '' : 'disabled'}>${escapeHtml(t('settings.diag.connection.action'))}</button></div>`)}

    ${diagBlock('recovery', t('settings.diag.recovery.title'), kvRows([
      kvRow(t('settings.diag.recovery.auth'), t('settings.diag.recovery.authBody')),
      kvRow(t('settings.diag.recovery.host'), t('settings.diag.recovery.hostBody')),
      kvRow(t('settings.diag.recovery.cert'), t('settings.diag.recovery.certBody')),
      kvRow(t('settings.diag.recovery.console'), t('settings.diag.recovery.consoleBody')),
    ]), { chip: `<span class="crt-tag">${escapeHtml(t('settings.diag.recovery.chip'))}</span>` })}
  `;
}

let lastAboutSignature = null;

/** 本机设备名编辑（关于本机 → 身份与存储）。 */
function startDeviceRename() {
  state.deviceRename = { name: state.settings?.identity?.name ?? '' };
  state.deviceRenameError = '';
  renderAbout();
  setTimeout(() => {
    const input = document.querySelector('[data-device-rename-input]');
    if (!input) return;
    input.focus?.();
    input.select?.();
  }, 0);
}

async function saveDeviceRename() {
  if (!state.deviceRename) return;
  const name = String(state.deviceRename.name ?? '').trim();
  if (name.length === 0) {
    state.deviceRenameError = t('about.identity.nameEmpty');
    renderAbout();
    return;
  }
  state.deviceRenameError = '';
  renderAbout();
  try {
    await api('/admin/api/devices/self/name', { method: 'POST', body: { name } });
    state.deviceRename = null;
    await refresh();
    renderAbout();
    showToast(t('about.identity.renameSuccess', { name }));
  } catch (error) {
    state.deviceRenameError = localizeError(error, 'errors.unknown');
    renderAbout();
  }
}

/** 关于本机 · 收敛健康（对端各自一句话；空态 = 说明）。 */
function convergenceAboutSection(rows = []) {
  return `${rows.length ? kvRows(rows) : `<p class="about-note">${escapeHtml(t('about.convergence.empty'))}</p>`}
    <p class="about-note">${escapeHtml(t('about.convergence.note'))}</p>`;
}

function renderAbout() {
  const body = $('#about-body');
  if (state.locked) {
    lastAboutSignature = null;
    const status = state.provision ?? {};
    body.innerHTML = `
      <section class="settings-section" data-info-block="locked">
        <h3>${escapeHtml(t('about.locked.title'))} <span class="badge badge-muted">${escapeHtml(t('about.locked.tag'))}</span></h3>
        <p class="muted" style="font-size:12px;line-height:1.7;margin:0 0 8px">${escapeHtml(t('about.locked.desc'))}</p>
        ${kvRows([
          kvRow(t('about.identity.phase'), escapeHtml(String(status.phase ?? 'UNINITIALIZED'))),
          kvRow(t('about.identity.home'), `<code>${escapeHtml(String(status.home ?? '—'))}</code>`),
          kvRow(t('about.identity.defaultDeviceName'), escapeHtml(String(status.defaultDeviceName ?? status.hostname ?? '—'))),
        ])}
      </section>
    `;
    return;
  }
  // 同一类轮询重建保护：内容未变则跳过，避免滚动位置/文本选择被冲掉
  const signature = JSON.stringify([
    getLocale(),
    state.settings ?? null,
    state.rawConfig ?? null,
    state.healthz ?? null,
    state.features?.writes ?? null,
    state.overview?.device?.deviceId ?? null,
    state.overview?.device?.name ?? null,
    state.service?.unitPath ?? null,
    state.overview?.convergence ?? null,
    (state.devices ?? []).map((d) => [d.deviceId, d.name ?? null, d.convergence ?? null]),
    state.deviceRename ? 'editing' : null,
    state.deviceRenameError,
  ]);
  if (signature === lastAboutSignature && body.childElementCount > 0) return;
  lastAboutSignature = signature;
  const s = state.settings;
  if (!s) {
    body.innerHTML = `<p class="muted">${escapeHtml(t('about.loading'))}</p>`;
    return;
  }
  rebuildConfigFields();
  const configPath = state.rawConfig?.path ?? 'config.json';
  const listenAlarm = (s.network.listen ?? []).filter((addr) => {
    const m = addr.match(/\/(ip4|ip6|dns4|dns6|dns)\/([^/]+)/);
    if (!m) return false;
    return !['127.0.0.1', '::1', 'localhost'].includes(m[2]);
  });
  const addrRows = s.identity.multiaddrs.length
    ? s.identity.multiaddrs.map((a) => copyRowOf('multiaddr', a))
    : [emptyRowOf('multiaddr', t('about.identity.noMultiaddrs'))];
  const writes = state.features.writes && !MOCK;
  const renamingDevice = state.deviceRename !== null;
  const deviceName = s.identity.name ?? '';
  const deviceNameRow = renamingDevice
    ? kvRow(t('about.identity.deviceName'), `<span class="device-rename-inline">
        <input class="crt-input device-rename-input" data-device-rename-input type="text" maxlength="24"
          value="${escapeHtml(state.deviceRename?.name ?? deviceName)}" aria-label="${escapeHtml(t('about.identity.deviceNameAria'))}" />
        <button class="btn btn-small btn-crt" data-device-rename-save type="button" ${writes ? '' : 'disabled'}>${escapeHtml(t('common.save'))}</button>
        <button class="btn btn-small" data-device-rename-cancel type="button">${escapeHtml(t('common.cancel'))}</button>
      </span>${state.deviceRenameError ? `<span class="crt-warn device-rename-error" role="alert">${escapeHtml(state.deviceRenameError)}</span>` : ''}`)
    : kvRow(t('about.identity.deviceName'), `<span class="device-name-inline" title="${escapeHtml(t('about.identity.renameNote'))}">${deviceName
      ? `<span class="device-name-value">${escapeHtml(deviceName)}</span>`
      : `<span class="kv-empty">${escapeHtml(t('about.identity.nameUnset'))}</span>`}
      <button class="btn btn-small btn-crt" data-device-rename type="button" ${writes ? '' : 'disabled'}>${escapeHtml(t('about.identity.rename'))}</button></span>`);
  const convSummary = state.overview?.convergence?.summary;
  const convPeers = (state.devices ?? [])
    .filter((d) => d.deviceId !== state.overview?.device?.deviceId && d.convergence)
    .sort((a, b) => (a.deviceId < b.deviceId ? -1 : 1));
  const convRows = convPeers.map((d) => {
    const conv = d.convergence;
    const meta = convergenceStateMeta(conv.state);
    const detail = [
      convergencePrimaryText(conv),
      conv.state === 'ok' && conv.lastConvergedAt ? t('convergence.chipReconciled', { time: fmtClock(conv.lastConvergedAt) }) : '',
    ].filter(Boolean).join(' · ');
    return kvRow(d.deviceId, `<span class="crt-tag ${meta.cls}">${meta.text}</span>${detail ? ` <span class="muted">${escapeHtml(detail)}</span>` : ''}`);
  });
  const convValue = convSummary
    ? t('about.convergence.summary', {
      peers: convSummary.peers,
      ok: convSummary.ok,
      stalled: convSummary.stalled,
      diverged: convSummary.diverged,
      unverifiable: convSummary.unverifiable,
      offline: convSummary.offline,
    })
    : t('about.convergence.tag');
  const syncRows = statusRows()
    .filter((row) => row.path === 'sync.autoSync' || row.path === 'sync.pushOnWrite')
    .map((row) => {
      const main = escapeHtml(formatRuntimeValue(row.actual));
      const detail = `${t('settings.editor.configured')} ${formatRuntimeValue(row.configured)} / ${t('settings.editor.actual')} ${formatRuntimeValue(row.actual)}${row.reason && row.reason !== '已生效' ? ` · ${row.reasonText ?? row.reason}` : ''}`;
      return kvRow(row.label ?? row.path, `<span title="${escapeHtml(detail)}">${main}</span>`);
    });
  const statusOnlyRows = statusRows()
    .filter((row) => row.path !== 'sync.autoSync' && row.path !== 'sync.pushOnWrite')
    .map((row) => kvRow(
      row.label ?? row.path,
      `${escapeHtml(formatRuntimeValue(row.actual))}${row.reason && row.reason !== '已生效' ? `<span class="cfg-reason"><span class="cfg-eff-key">${escapeHtml(t('settings.editor.reasonKey'))}</span> ${escapeHtml(row.reasonText ?? row.reason)}</span>` : ''}`,
    ));
  const runtimeRows = [
    ...(pendingRestartItems().length > 0
      ? [kvRow(t('about.runtime.pendingRestart'), t('about.runtime.pendingRestartBody', { count: pendingRestartItems().length }))]
      : []),
    kvRow('P2P', s.network.enabled ? t('settings.common.enabled') : t('settings.common.disabled')),
    kvRow(t('about.runtime.listen'), escapeHtml(s.network.listen.join(', ') || '—')),
    kvRow(t('about.runtime.mcpListen'), `${escapeHtml(s.mcp.host)}:${escapeHtml(String(s.mcp.port))} · auth=${escapeHtml(s.mcp.auth)}`),
    ...(state.service?.unitPath ? [kvRow(t('about.runtime.serviceUnit'), `<code>${escapeHtml(state.service.unitPath)}</code>`, state.service.unitPath)] : []),
    kvRow('TLS', s.mcp.tls
      ? t('about.runtime.tlsOn', {
        key: s.mcp.tlsKeyConfigured ? t('about.runtime.present') : t('about.runtime.missing'),
        cert: s.mcp.tlsCertConfigured ? t('about.runtime.present') : t('about.runtime.missing'),
      })
      : t('about.runtime.tlsOff')),
    kvRow(t('about.runtime.joinService'), s.join?.enabled
      ? t('about.runtime.joinOn', { bind: escapeHtml(String(s.join.bind)), port: escapeHtml(String(s.join.port)) })
      : t('settings.common.disabled')),
    kvRow(t('about.runtime.semantic'), t('about.runtime.semanticValue', {
      state: s.semantic.enabled ? t('settings.common.enabled') : t('settings.common.disabled'),
      score: s.semantic.minScore,
    })),
    kvRow(t('about.runtime.relay'), s.relay
      ? t('about.runtime.relayValue', {
        state: s.relay.serving ? t('about.runtime.on') : t('about.runtime.off'),
        reason: escapeHtml(localizeReasonText(s.relay.reason, 'settings.schema.reason.dynamicFallback') || '—'),
      })
      : '—'),
    kvRow(t('about.runtime.bridge'), s.relay?.bridge
      ? `<code>${escapeHtml(String(s.relay.bridge.address))}</code> <span class="muted">· ${escapeHtml(String(s.relay.bridge.peer))}</span>`
      : t('about.runtime.bridgeNone')),
    kvRow(t('about.runtime.bridgeAllowed'), s.relay
      ? t('about.runtime.bridgeAllowedValue', { count: s.relay.allowedClients ?? 0 })
      : '—'),
    kvRow(t('about.runtime.broadcast'), s.net
      ? `${s.net.enabled ? t('about.runtime.broadcastMode', { mode: escapeHtml(String(s.net.mode)) }) : t('about.runtime.broadcastOff')}${t('about.runtime.broadcastStats', { published: s.net.published, applied: s.net.applied })}`
      : '—'),
    kvRow(t('about.runtime.nat'), s.nat
      ? `${s.nat.dcutrEnabled ? t('about.runtime.dcutrOn') : t('about.runtime.dcutrOff')} · ${s.nat.autonatEnabled ? t('about.runtime.autonatOn') : t('about.runtime.autonatOff')} · ${t('about.runtime.natUpgrades', { count: s.nat.directUpgrades ?? 0 })}${s.nat.loadError ? ` ⚠ ${escapeHtml(String(s.nat.loadError))}` : ''}`
      : t('about.runtime.natOff')),
    kvRow(t('about.runtime.ignored'), s.net && Object.values(s.net.ignored ?? {}).some((v) => v > 0)
      ? escapeHtml(Object.entries(s.net.ignored).filter(([, v]) => v > 0).map(([k, v]) => `${k} ${v}`).join(' / '))
      : t('common.none')),
  ];
  const peerPaths = s.peers ?? { enabled: false, paths: [] };
  const pathsBlock = !peerPaths.enabled
    ? `<p class="about-note">${escapeHtml(t('about.paths.disabled'))}</p>`
    : peerPaths.paths.length === 0
      ? `<p class="about-note">${escapeHtml(t('about.paths.empty'))}</p>`
      : `<ul class="path-list">${peerPaths.paths.map((p) => `<li class="path-row">
          <span class="path-key"><code>${escapeHtml(p.key)}</code></span>
          <span class="path-value">${p.connected
            ? `<span class="path-kind path-kind-${escapeHtml(String(p.kind ?? 'unknown'))}">${escapeHtml(String(p.kind ?? t('common.unknown')))}</span> <code>${escapeHtml(String(p.address ?? '—'))}</code> <span class="muted">${p.since ? escapeHtml(t('about.paths.switched', { time: formatTime(p.since) })) : ''}</span>`
            : `<span class="muted">${escapeHtml(t('common.notConnected'))}</span>${p.lastError ? ` <span class="crt-warn">⚠ ${escapeHtml(String(p.lastError))}</span>` : ''}`} <span class="muted">· ${escapeHtml(t('about.paths.candidates', { count: p.candidates }))}</span></span>
        </li>`).join('')}</ul>`;
  const fleetBlock = s.fleet?.configured
    ? kvRows([
      kvRow(t('about.fleet.namespace'), s.fleet.namespace ? `<code>${escapeHtml(s.fleet.namespace)}</code>` : t('about.fleet.unset')),
      kvRow(t('about.fleet.peers'), String(s.fleet.peers ?? 0)),
      kvRow(t('about.fleet.agents'), String(s.fleet.agents ?? 0)),
      kvRow(t('about.fleet.config'), escapeHtml(s.fleet.path ?? 'fleet.config.json')),
    ])
    : `<p class="about-note">${escapeHtml(t('about.fleet.empty'))}</p>`;
  const toolsBlock = `<div class="chip-wrap about-tools">${(s.tools ?? []).map((tool) => `<span class="crt-tag">${escapeHtml(tool)}</span>`).join(' ')}</div>`;
  const sub = (label) => `<p class="about-sub">${escapeHtml(label)}</p>`;
  const aboutGroup = (id, title, inner) => `
    <section class="about-group settings-group" data-info-block="${id}">
      <div class="settings-group-head"><h3>${escapeHtml(title)}</h3></div>
      <div class="settings-group-body">${inner}</div>
    </section>`;
  const aboutFold = (id, label, inner) => `
    <details class="settings-fold" id="${id}" data-settings-fold="${id}">
      <summary>${escapeHtml(label)}</summary>
      <div class="settings-fold-body">${inner}</div>
    </details>`;
  body.innerHTML = `
    ${aboutGroup('identity', t('about.identity.title'), `${kvRows([
      copyRowOf(t('about.identity.deviceId'), s.identity.deviceId),
      deviceNameRow,
    ])}${aboutFold('about-identity', t('about.fold.identity'), `${kvRows([
      kvRow(t('about.identity.mode'), s.identity.mode === 'delegated'
        ? t('about.identity.modeDelegated')
        : t('about.identity.modeRoot')),
      ...(s.identity.peerId ? [copyRowOf('peerId', s.identity.peerId)] : []),
      ...addrRows,
      copyRowOf('storagePath', s.storage.path ?? '—'),
      kvRow('storageAdapter', escapeHtml(s.storage.adapter)),
      kvRow(t('about.identity.encryption'), `${escapeHtml(s.encryption.level)}${s.encryption.atRest ? escapeHtml(t('about.identity.atRest')) : ''}`),
    ])}<p class="about-note">${escapeHtml(t('about.identity.renameNote'))}</p>`)}`)}

    ${aboutGroup('runtime', t('about.group.runtime'), `${kvRows([
      kvRow(t('about.convergence.title'), `<span title="${escapeHtml(convValue)}">${escapeHtml(convValue)}</span>`, null, {
        tone: convSummary && convSummary.ok === convSummary.peers ? 'ok' : 'warn',
      }),
      ...syncRows,
    ])}${aboutFold('about-runtime', t('about.fold.runtime'), `
      ${sub(t('about.convergence.title'))}
      ${convergenceAboutSection(convRows)}
      <p class="about-note">${escapeHtml(t('about.syncRate.note'))}</p>
      ${sub(t('about.statusOnly.title'))}
      <p class="about-note">${escapeHtml(t('about.statusOnly.desc'))}</p>
      ${kvRows(statusOnlyRows)}
      ${sub(t('about.runtime.title'))}
      ${kvRows(runtimeRows)}
      ${listenAlarm.length ? `<p class="crt-warn about-note">${escapeHtml(t('about.runtime.listenAlarm', { addresses: listenAlarm.join(', ') }))}</p>` : ''}
    `)}`)}

    ${aboutGroup('diag', t('about.group.diag'), `${kvRows([
      copyRowOf(t('about.identity.configFile'), configPath),
      kvRow(t('about.identity.backup'), `<span title="${escapeHtml(t('about.identity.backupNote'))}"><code>${escapeHtml(configPath)}.bak</code></span>`, `${configPath}.bak`),
    ])}${aboutFold('about-diag', t('about.fold.diag'), `
      ${sub(t('about.paths.title'))}
      ${pathsBlock}
      <p class="about-note">${escapeHtml(t('about.paths.note'))}</p>
      ${sub(t('about.fleet.title'))}
      ${fleetBlock}
      <p class="about-note">${t('about.fleet.note')}${s.fleet?.configured ? '' : t('about.fleet.onboard')}</p>
      ${sub(t('about.tools.title'))}
      ${toolsBlock}
      <p class="about-note">${t('about.tools.note')}</p>
    `)}`)}
  `;
  body.querySelectorAll('[data-copy]').forEach((button) => {
    button.addEventListener('click', () => copyText(button.dataset.copy, button));
  });
}

/** 简化轮 · 即时生效：字段变更即写入（勾选/选择立即、文本/数字失焦）；无草稿态。 */
function bindConfigEditor() {
  for (const editor of document.querySelectorAll('.cfg-editor')) {
    for (const el of editor.querySelectorAll('[data-cfg-path]')) {
      el.addEventListener('change', () => {
        const field = fieldOf(el.dataset.cfgPath);
        const next = fieldToConfig(field, el.type === 'checkbox' ? el.checked : el.value);
        void applyConfigField(field, next);
      });
    }
  }
  for (const btn of document.querySelectorAll('[data-cfg-action="restart"]')) {
    btn.addEventListener('click', (event) => { void restartServeFromUi(event); });
  }
  const copyAll = $('#cfg-copy-all');
  if (copyAll) copyAll.addEventListener('click', () => copyText(JSON.stringify(currentConfigFile(), null, 2), copyAll));
  const download = $('#cfg-download');
  if (download) download.addEventListener('click', downloadConfig);
}

function downloadConfig() {
  const blob = new Blob([JSON.stringify(currentConfigFile(), null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'config.json';
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/** 写配置补丁（共用核心：G4 自锁 409 二次确认 → 写入 → 自动重启/即时生效分支）。 */
async function submitConfigPatch(patch, warning = '') {
  const submit = (confirm) => api('/admin/api/config', { method: 'POST', body: confirm ? { patch, confirm: true } : { patch } });
  try {
    return await submit(false);
  } catch (error) {
    // G4：自锁防护（auth/host/tls）→ 服务端要求二次确认（品牌确认卡，不发系统弹窗）
    if (error?.status === 409 && error?.payload?.needsConfirmation) {
      const lockPaths = Array.isArray(error.payload.paths) ? error.payload.paths : [];
      const riskText = typeof warning === 'string' && warning.trim().length > 0
        ? `\n\n${t('settings.write.riskNote', { warning: warning.trim() })}`
        : '';
      const ok = await confirmModal({
        title: t('settings.write.confirmTitle'),
        body: t('settings.write.confirmBody', {
          message: localizeError(error, 'errors.needs_confirmation'),
          risk: riskText,
          paths: lockPaths.join(', '),
        }),
        confirmLabel: t('settings.write.confirmLabel'),
      });
      if (!ok) {
        const cancel = new Error(t('settings.write.cancelled'));
        cancel.uiHandled = true;
        throw cancel;
      }
      return submit(true);
    }
    throw error;
  }
}

/** 写入成功后的生效分支（自动重启等待 / 即时生效 / 前台手动指引）。 */
async function onConfigSaved(res) {
  state.rawConfig = { path: res.path, exists: true, parseError: null, config: res.config };
  lastSettingsSignature = null;
  if (res.restarting) {
    showToast(t('settings.write.restarting'));
    await refresh().catch(() => undefined);
    renderSettings();
    await waitForServeBack();
    await refresh();
    lastSettingsSignature = null;
    lastAboutSignature = null;
    renderSettings();
    renderAbout();
    const applied = state.settings?.lastApply?.status;
    showToast(applied === 'rolled-back' || applied === 'rollback-failed'
      ? t('settings.write.rolledBack')
      : t('settings.write.applied'));
  } else if (res.effectiveImmediately) {
    showToast(t('settings.write.appliedImmediate'));
    await refresh();
    renderSettings();
    renderAbout();
  } else {
    // 前台模式：手动指引
    const cmd = res.restart?.command ?? restartCommand();
    showToast(res.backup
      ? t('settings.write.manualRestart', { path: res.path, command: cmd })
      : t('settings.write.manualRestartNoBackup', { path: res.path, command: cmd }));
    await refresh();
    renderSettings();
  }
}

/** 单字段即时写入（值与当前不同才写；被自锁确认取消则静默回读）。 */
async function applyConfigField(field, next) {
  const current = normalizedFieldValue(field);
  if (JSON.stringify(next) === JSON.stringify(current)) return;
  if (MOCK) { showToast(t('common.mockReadOnly')); return; }
  const patch = {};
  cfgSet(patch, field.path, next);
  try {
    const res = await submitConfigPatch(patch, field.warn ?? '');
    await onConfigSaved(res);
  } catch (error) {
    if (!error?.uiHandled) showToast(t('settings.write.failed', { message: localizeError(error, 'errors.unknown') }));
  } finally {
    lastSettingsSignature = null;
    renderSettings();
  }
}

/**
 * C：一键重启——让「待重启」的配置立即生效。
 * POST /admin/api/restart（memory.admin + CSRF + 二次确认）；守护先回 202 再重启，
 * 之后轮询 /healthz 等它回来；未以服务方式运行 → 409 + 手动指引。
 */
async function restartServeFromUi(event) {
  if (MOCK) {
    window.alert(t('common.mockReadOnly'));
    return;
  }
  const stateEl = document.querySelector('.cfg-restart-state');
  const btn = event?.currentTarget ?? null;
  const ok = await confirmModal({
    title: t('settings.restart.confirmTitle'),
    body: t('settings.restart.confirmBody'),
    confirmLabel: t('settings.restart.confirmLabel'),
  });
  if (!ok) return;
  if (btn) btn.disabled = true;
  if (stateEl) stateEl.textContent = t('settings.restart.running');
  try {
    const res = await api('/admin/api/restart', { method: 'POST', body: { confirm: true } });
    if (res?.dryRun) {
      if (stateEl) stateEl.textContent = t('settings.restart.dryRun', { command: res.command ?? '' });
      if (btn) btn.disabled = false;
      return;
    }
    if (stateEl) stateEl.textContent = t('settings.restart.triggered');
    showToast(t('settings.restart.triggered'));
    await waitForServeBack();
    lastSettingsSignature = null;
    lastAboutSignature = null;
    await refresh();
    renderSettings();
    if (stateEl) stateEl.textContent = '';
    showToast(t('settings.restart.restored'));
  } catch (error) {
    const manual = localizeReasonText(error?.payload?.manual, 'errors.manual_restart_required');
    if (stateEl) stateEl.textContent = manual ?? t('settings.restart.failed', { message: localizeError(error, 'errors.unknown') });
    if (btn) btn.disabled = false;
    if (manual) window.alert(t('settings.restart.unavailable', { message: manual }));
    else window.alert(t('settings.restart.failed', { message: localizeError(error, 'errors.unknown') }));
  }
}

/** 等待守护回来（最多 90s；每 1.5s 探一次 /healthz）。 */
async function waitForServeBack() {
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      const res = await fetch('/healthz', { headers: { accept: 'application/json' }, credentials: 'same-origin' });
      if (res.ok) return true;
    } catch {
      // 守护重启中：继续等
    }
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

// ---------- G-ML-1：记忆生命周期（动作式：归档/解除归档/删除；默认过滤已删除与已归档） ----------

function memQuery() {
  const f = state.memoryFilters;
  const params = new URLSearchParams();
  if (f.archived) params.set('includeArchived', '1');
  if (f.deleted) params.set('includeDeleted', '1');
  if (f.namespace) params.set('namespace', f.namespace);
  const query = params.toString();
  return query ? `?${query}` : '';
}

function memActionLabel(action) {
  if (action === 'archive') return t('memories.action.archive');
  if (action === 'unarchive') return t('memories.action.unarchive');
  if (action === 'delete') return t('memories.action.delete');
  return action;
}

async function memAction(id, action) {
  if (MOCK) {
    window.alert(t('common.mockReadOnly'));
    return;
  }
  if (action === 'delete') {
    const ok = await confirmModal({
      title: t('memories.delete.title'),
      body: t('memories.delete.body', { id }),
      confirmLabel: t('memories.action.delete'),
    });
    if (!ok) return;
  }
  try {
    await api(`/admin/api/memories/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: {} });
    showToast(action === 'delete'
      ? t('memories.toast.deleted', { id })
      : action === 'archive' ? t('memories.toast.archived', { id }) : t('memories.toast.unarchived', { id }));
    await refresh();
  } catch (error) {
    window.alert(t('common.operationFailed', { message: localizeError(error, 'errors.unknown') }));
  }
}

function populateMemFilters() {
  const select = $('#mem-filter-namespace');
  if (!select) return;
  const current = state.memoryFilters.namespace;
  const names = [...new Set((state.namespaces ?? []).map((n) => n.namespace))].sort();
  select.innerHTML = `<option value="">${escapeHtml(t('memories.filter.allNamespaces'))}</option>`
    + names.map((name) => `<option value="${escapeHtml(name)}"${name === current ? ' selected' : ''}>${escapeHtml(name)}</option>`).join('');
}

function renderMemories() {
  const list = $('#memories-list');
  if (!list) return;
  const archivedBox = $('#mem-filter-archived');
  const deletedBox = $('#mem-filter-deleted');
  if (archivedBox) archivedBox.checked = state.memoryFilters.archived;
  if (deletedBox) deletedBox.checked = state.memoryFilters.deleted;
  populateMemFilters();
  const data = state.memories;
  if (!data) {
    list.innerHTML = `<p class="muted">${escapeHtml(t('memories.loading'))}</p>`;
    return;
  }
  if (data.memories.length === 0) {
    list.innerHTML = `<p class="muted">${escapeHtml(t('memories.empty', { total: data.total }))}</p>`;
    return;
  }
  list.innerHTML = data.memories.map((memory) => {
    const badges = [
      memory.archived ? `<span class="crt-tag crt-tag-warn">${escapeHtml(t('memories.badge.archived'))}</span>` : '',
      memory.deleted ? `<span class="crt-tag crt-tag-error">${escapeHtml(t('memories.badge.deleted'))}</span>` : '',
    ].filter(Boolean).join(' ');
    const canArchive = state.features.writes && !memory.deleted;
    const actions = [
      canArchive
        ? `<button class="btn btn-small btn-crt" type="button" data-mem-action="${memory.archived ? 'unarchive' : 'archive'}" data-mem-id="${escapeHtml(memory.id)}">${escapeHtml(memory.archived ? t('memories.action.unarchive') : t('memories.action.archive'))}</button>`
        : '',
      !memory.deleted && state.features.writes
        ? `<button class="btn btn-small btn-crt" type="button" data-mem-action="delete" data-mem-id="${escapeHtml(memory.id)}">${escapeHtml(t('memories.action.delete'))}</button>`
        : '',
    ].filter(Boolean).join(' ');
    return `<article class="mem-row crt-surface" data-mem-row="${escapeHtml(memory.id)}">
      <div class="mem-main">
        <div class="mem-head">
          <span class="crt-tag">${escapeHtml(String(memory.type))}</span>
          <span class="crt-tag">${escapeHtml(String(memory.namespace))}</span>
          ${badges}
          <code class="mem-id">${escapeHtml(memory.id)}</code>
        </div>
        <p class="mem-preview">${escapeHtml(memory.preview || t('memories.emptyPreview'))}</p>
        <p class="muted mem-meta">${escapeHtml(t('memories.meta.created', { time: formatTime(memory.createdAt) }))}${memory.archivedAt ? escapeHtml(t('memories.meta.archived', { time: formatTime(memory.archivedAt) })) : ''}${memory.deletedAt ? escapeHtml(t('memories.meta.deleted', { time: formatTime(memory.deletedAt) })) : ''}</p>
      </div>
      <div class="mem-actions">${actions}</div>
    </article>`;
  }).join('');
}

// ---------- 0.3 · 记忆运行时：状态 / 治理 / 模型 ----------
// 数据面：GET /admin/api/memory-runtime/status|traces|model-source、/admin/api/memories；
// 写面：POST /admin/api/config（memoryRuntime.enabled）、/admin/api/memory-runtime/feedback|model-source、
// /admin/api/memories/<id>/(archive|unarchive|delete)。
// 浏览器不接触 sidecar host token / endpoint / keyRef；sidecar 不可用时状态/轨迹失败开放为 disabled/未就绪。

const RUNTIME_REFRESH_MS = 8000;

function runtimeIsVisible() {
  return state.view === 'runtime'
    || (!$('#settings')?.hidden && ['runtime', 'advanced'].includes(state.settingsTab));
}

function runtimeSidecarReady(status = state.runtime.status) {
  return status?.enabled === true && ['ready', 'degraded'].includes(status?.state);
}

/** 重置按钮：只在可写、非 mock、sidecar ready/degraded 时可用；禁用时说明原因。 */
function syncRuntimePolicyReset() {
  const button = $('#runtime-policy-reset');
  if (!button) return;
  const ready = state.features.writes === true && !MOCK && runtimeSidecarReady();
  button.disabled = !ready;
  button.title = ready
    ? t('runtime.policy.reset')
    : (state.features.writes !== true || MOCK ? t('settings.runtime.readonly') : t('runtime.policy.resetUnavailable'));
}

/** 模型目录只在设置 advanced/runtime 或运行时视图可见时加载；动作后可直接 reload。 */
function runtimeWantsModelCatalog() {
  if (MOCK) return true;
  if (state.view === 'runtime') return true;
  return !$('#settings')?.hidden && ['runtime', 'advanced'].includes(state.settingsTab ?? '');
}

/** 轮询只在「设置 · 记忆」且正在浏览本地模型、页面可见时进行。 */
function runtimeModelPollingWanted() {
  if (MOCK || document.hidden) return false;
  if ($('#settings')?.hidden) return false;
  if (state.settingsTab !== 'runtime') return false;
  if (memoryRuntimeModeOf(state.runtime.status, currentConfigFile()) !== 'immersive') return false;
  return runtimeModelSourceSelected() === 'local';
}

function stopRuntimeModelPolling() {
  state.runtime.modelPollSeq += 1;
  if (state.runtime.modelPollTimer) {
    clearTimeout(state.runtime.modelPollTimer);
    state.runtime.modelPollTimer = null;
  }
}

function applyRuntimeModelStatus(status) {
  if (!status) return;
  const models = state.runtime.models ?? { packs: [] };
  const byId = new Map((Array.isArray(status.packs) ? status.packs : []).map((pack) => [pack.packId, pack]));
  models.packs = (Array.isArray(models.packs) ? models.packs : []).map((pack) => {
    const next = byId.get(pack.packId);
    if (!next) return pack;
    return {
      ...pack,
      state: next.state ?? pack.state,
      installed: next.installed === true,
      active: next.selected === true || next.active === true,
      installedBytes: next.installedBytes ?? pack.installedBytes ?? 0,
      expectedBytes: next.expectedBytes ?? pack.expectedBytes ?? 0,
    };
  });
  models.install = status.install ?? null;
  models.active = status.active ?? models.active ?? null;
  models.engine = status.engine ?? models.engine ?? null;
  models.installedPackIds = Array.isArray(status.installedPackIds)
    ? status.installedPackIds
    : models.installedPackIds;
  models.recommendation = status.recommendation ?? models.recommendation ?? null;
  state.runtime.models = models;
  state.runtime.modelJob = status.install ?? state.runtime.modelJob ?? null;
}

async function reloadRuntimeModels({ patch = true } = {}) {
  try {
    const models = await api('/admin/api/models');
    state.runtime.models = models;
    state.runtime.modelJob = models?.install ?? null;
    if (state.runtime.errors?.models) {
      const { models: _ignored, ...rest } = state.runtime.errors;
      state.runtime.errors = rest;
    }
    if (runtimeModelJobActive(state.runtime.modelJob)) startRuntimeModelPolling();
    if (patch) patchRuntimeModelList();
    return models;
  } catch (error) {
    state.runtime.errors = {
      ...(state.runtime.errors ?? {}),
      models: localizeError(error, 'settings.runtime.models.loadFailed'),
    };
    if (patch) patchRuntimeModelList();
    return null;
  }
}

async function pollRuntimeModelJob(seq) {
  state.runtime.modelPollTimer = null;
  if (seq !== state.runtime.modelPollSeq || !runtimeModelPollingWanted()) return;
  try {
    const status = await api('/admin/api/models/status');
    if (seq !== state.runtime.modelPollSeq || !runtimeModelPollingWanted()) return;
    applyRuntimeModelStatus(status);
    patchRuntimeModelList();
    const job = status?.install ?? null;
    if (!job) {
      const previous = state.runtime.modelJob;
      await finishRuntimeModelJob(runtimeModelJobActive(previous)
        ? { ...previous, state: 'interrupted' }
        : null);
      return;
    }
    if (!runtimeModelJobActive(job)) {
      await finishRuntimeModelJob(job);
      return;
    }
  } catch (error) {
    if (seq !== state.runtime.modelPollSeq) return;
    state.runtime.errors = {
      ...(state.runtime.errors ?? {}),
      models: localizeError(error, 'settings.runtime.models.loadFailed'),
    };
    patchRuntimeModelList();
  }
  if (seq === state.runtime.modelPollSeq && runtimeModelPollingWanted()) {
    state.runtime.modelPollTimer = setTimeout(() => void pollRuntimeModelJob(seq), RUNTIME_MODEL_POLL_MS);
  }
}

function startRuntimeModelPolling() {
  if (!runtimeModelJobActive(state.runtime.modelJob)) return;
  if (!runtimeModelPollingWanted()) return;
  stopRuntimeModelPolling();
  const seq = state.runtime.modelPollSeq;
  state.runtime.modelPollTimer = setTimeout(() => void pollRuntimeModelJob(seq), RUNTIME_MODEL_POLL_MS);
}

async function finishRuntimeModelJob(job) {
  if (!job) {
    patchRuntimeModelList();
    return;
  }
  state.runtime.modelJob = job;
  const packId = state.runtime.pendingActivatePack ?? job.packId ?? null;
  if (job.state === 'completed') {
    state.runtime.pendingActivatePack = null;
    state.runtime.modelError = null;
    const models = await reloadRuntimeModels({ patch: false });
    if (packId && models) {
      const currentActive = runtimeModelActivePackId();
      if (currentActive !== packId) {
        await activateRuntimeModel(packId, { afterInstall: true });
        return;
      }
    }
    showToast(t('settings.runtime.models.installCompleted', {
      name: runtimeModelName(runtimeModelPacks().find((pack) => pack.packId === job.packId) ?? { packId: job.packId }),
    }));
    patchRuntimeModelList();
    return;
  }
  if (job.state === 'failed') {
    state.runtime.pendingActivatePack = null;
    const message = runtimeModelErrorText(job.error);
    state.runtime.modelError = { pack: job.packId, message };
    showToast(t('settings.runtime.models.installFailed', { message }));
    patchRuntimeModelList();
    return;
  }
  if (job.state === 'cancelled' || job.state === 'interrupted') {
    state.runtime.pendingActivatePack = null;
    const key = job.state === 'cancelled'
      ? 'settings.runtime.models.error.cancelled'
      : 'settings.runtime.models.error.interrupted';
    state.runtime.modelError = { pack: job.packId, message: t(key) };
    await reloadRuntimeModels({ patch: false });
    patchRuntimeModelList();
    return;
  }
  patchRuntimeModelList();
}

async function installRuntimeModel(packId) {
  if (MOCK) { showToast(t('common.mockReadOnly')); return; }
  if (!state.features.writes) { showToast(t('settings.runtime.readonly')); return; }
  if (!packId) return;
  const pack = runtimeModelPacks().find((entry) => entry.packId === packId) ?? { packId };
  state.runtime.modelAction = { pack: packId, action: 'install' };
  state.runtime.pendingActivatePack = packId;
  state.runtime.modelError = null;
  try {
    const res = await api('/admin/api/models/download', { method: 'POST', body: { pack: packId } });
    const job = res?.job ?? res ?? null;
    state.runtime.modelJob = job;
    if (state.runtime.models) state.runtime.models.install = job;
    showToast(t('settings.runtime.models.downloadStarted', { name: runtimeModelName(pack) }));
    patchRuntimeModelList();
    if (runtimeModelJobActive(job)) startRuntimeModelPolling();
    else await finishRuntimeModelJob(job);
  } catch (error) {
    state.runtime.pendingActivatePack = null;
    const message = runtimeModelErrorText(error);
    state.runtime.modelError = { pack: packId, message };
    showToast(t('settings.runtime.models.actionFailed', { message }));
  } finally {
    state.runtime.modelAction = null;
    patchRuntimeModelList();
  }
}

async function activateRuntimeModel(packId, { afterInstall = false } = {}) {
  if (MOCK) { showToast(t('common.mockReadOnly')); return; }
  if (!state.features.writes) { showToast(t('settings.runtime.readonly')); return; }
  if (!packId) return;
  const pack = runtimeModelPacks().find((entry) => entry.packId === packId) ?? { packId };
  state.runtime.modelAction = { pack: packId, action: 'select' };
  state.runtime.modelError = null;
  try {
    const res = await api('/admin/api/models/select', { method: 'POST', body: { pack: packId } });
    if (res?.activated === false) {
      const message = runtimeModelErrorText({ code: res?.reason ?? 'engine_unavailable' });
      state.runtime.modelError = { pack: packId, message };
      showToast(t(afterInstall ? 'settings.runtime.models.autoEnableFailed' : 'settings.runtime.models.actionFailed', { message }));
      return;
    }
    state.runtime.pendingActivatePack = null;
    showToast(t('settings.runtime.models.enabled', { name: runtimeModelName(pack) }));
    await ensureRuntimeData({ force: true });
  } catch (error) {
    const message = runtimeModelErrorText(error);
    state.runtime.modelError = { pack: packId, message };
    showToast(t(afterInstall ? 'settings.runtime.models.autoEnableFailed' : 'settings.runtime.models.actionFailed', { message }));
  } finally {
    state.runtime.modelAction = null;
    patchRuntimeModelList();
  }
}

async function cancelRuntimeModel(packId) {
  if (MOCK) { showToast(t('common.mockReadOnly')); return; }
  if (!state.features.writes) { showToast(t('settings.runtime.readonly')); return; }
  if (!packId) return;
  state.runtime.modelAction = { pack: packId, action: 'cancel' };
  stopRuntimeModelPolling();
  try {
    const res = await api('/admin/api/models/cancel', { method: 'POST', body: { pack: packId } });
    const job = res?.job ?? res ?? null;
    state.runtime.modelJob = job;
    if (job?.state === 'completed') {
      state.runtime.pendingActivatePack = packId;
      await finishRuntimeModelJob(job);
      return;
    }
    state.runtime.pendingActivatePack = null;
    state.runtime.modelError = { pack: packId, message: t('settings.runtime.models.error.cancelled') };
    showToast(t('settings.runtime.models.cancelled', {
      name: runtimeModelName(runtimeModelPacks().find((pack) => pack.packId === packId) ?? { packId }),
    }));
    await reloadRuntimeModels({ patch: false });
  } catch (error) {
    const message = runtimeModelErrorText(error);
    state.runtime.modelError = { pack: packId, message };
    showToast(t('settings.runtime.models.actionFailed', { message }));
    startRuntimeModelPolling();
  } finally {
    state.runtime.modelAction = null;
    patchRuntimeModelList();
  }
}

async function disableRuntimeModel() {
  state.runtime.modelSourceBrowse = null;
  await setRuntimeModelSource('heuristic');
}

async function removeRuntimeModel(packId) {
  if (MOCK) { showToast(t('common.mockReadOnly')); return; }
  if (!state.features.writes) { showToast(t('settings.runtime.readonly')); return; }
  if (!packId) return;
  const pack = runtimeModelPacks().find((entry) => entry.packId === packId) ?? { packId };
  const ok = await confirmModal({
    title: t('settings.runtime.models.removeTitle'),
    body: t('settings.runtime.models.removeBody', { name: runtimeModelName(pack) }),
    confirmLabel: t('settings.runtime.models.removeConfirm'),
  });
  if (!ok) return;
  state.runtime.modelAction = { pack: packId, action: 'remove' };
  state.runtime.modelError = null;
  try {
    await api('/admin/api/models/remove', { method: 'POST', body: { pack: packId } });
    showToast(t('settings.runtime.models.removed', { name: runtimeModelName(pack) }));
    await ensureRuntimeData({ force: true });
  } catch (error) {
    const message = runtimeModelErrorText(error);
    state.runtime.modelError = { pack: packId, message };
    showToast(t('settings.runtime.models.actionFailed', { message }));
  } finally {
    state.runtime.modelAction = null;
    patchRuntimeModelList();
  }
}

/** 来源下拉：local 只展开模型列表；其余来源沿用既有 model-source 写路径。 */
async function changeRuntimeModelSource(value) {
  const source = runtimeModelSourceOf(value);
  if (source !== 'local') {
    state.runtime.modelSourceBrowse = null;
    await setRuntimeModelSource(source);
    return;
  }
  if (runtimeModelSourceActual() === 'local') {
    state.runtime.modelSourceBrowse = null;
    patchRuntimeModelList();
    return;
  }
  state.runtime.modelSourceBrowse = 'local';
  state.runtime.modelError = null;
  lastSettingsSignature = null;
  if (!$('#settings')?.hidden && state.settingsTab === 'runtime') renderSettings('runtime');
  const models = await reloadRuntimeModels({ patch: false });
  if (models) {
    const installed = runtimeModelPacks().filter((pack) => pack.installed === true);
    if (installed.length === 0 && !runtimeModelJobActive(state.runtime.modelJob)) {
      showToast(t('settings.runtime.models.localNoInstalledToast'));
    }
  }
  patchRuntimeModelList();
}

function patchRuntimeModelList() {
  const host = document.querySelector('#settings-panel-runtime [data-rt-model-list]');
  if (host) host.innerHTML = runtimeModelListBodyHtml();
  const note = document.querySelector('#settings-panel-runtime [data-rt-model-source-note]');
  if (note) note.textContent = runtimeModelSourceNote();
}

/** 仅在相关视图/设置页可见时加载；force 用于动作后立即刷新。 */
async function ensureRuntimeData({ force = false } = {}) {
  if (state.locked) return;
  if (MOCK) {
    const mock = mockRuntimeData(Date.now());
    state.runtime.status = mock.status;
    state.runtime.modelSource = mock.modelSource;
    state.runtime.models = mock.models;
    state.runtime.modelJob = mock.models?.install ?? null;
    state.runtime.modelSourceBrowse = null;
    state.runtime.traces = mock.traces;
    state.runtime.traceMeta = { available: true, disabled: false, state: 'ready' };
    state.runtime.errors = {};
    state.runtime.loadedAt = Date.now();
    return;
  }
  if (!runtimeIsVisible() && !force) return;
  if (state.runtime.loading) return;
  if (!force && Date.now() - state.runtime.loadedAt < RUNTIME_REFRESH_MS) return;

  state.runtime.loading = true;
  const wantTraces = state.view === 'runtime';
  const wantModels = runtimeWantsModelCatalog();
  const keys = ['status', 'modelSource', ...(wantModels ? ['models'] : []), ...(wantTraces ? ['traces'] : [])];
  const requests = keys.map((key) => {
    if (key === 'status') return api('/admin/api/memory-runtime/status');
    if (key === 'modelSource') return api('/admin/api/memory-runtime/model-source');
    if (key === 'models') return api('/admin/api/models');
    if (key === 'traces') return api('/admin/api/memory-runtime/traces?limit=20');
    return Promise.reject(new Error(`unknown runtime request: ${key}`));
  });
  const results = await Promise.allSettled(requests);
  const errors = {};
  results.forEach((result, index) => {
    const key = keys[index];
    if (result.status !== 'fulfilled') {
      errors[key] = localizeError(result.reason, 'errors.unknown');
      return;
    }
    if (key === 'status') state.runtime.status = result.value;
    else if (key === 'modelSource') state.runtime.modelSource = result.value;
    else if (key === 'models') {
      state.runtime.models = result.value;
      state.runtime.modelJob = result.value?.install ?? state.runtime.modelJob ?? null;
    } else if (key === 'traces') {
      state.runtime.traces = Array.isArray(result.value?.traces) ? result.value.traces : [];
      state.runtime.traceMeta = {
        available: result.value?.available === true,
        disabled: result.value?.disabled === true,
        state: result.value?.state ?? null,
        reason: result.value?.reason ?? null,
        error: result.value?.error ?? null,
      };
    }
  });
  state.runtime.errors = errors;
  state.runtime.loading = false;
  state.runtime.loadedAt = Date.now();
  if (runtimeModelJobActive(state.runtime.modelJob)) startRuntimeModelPolling();
}

async function saveRuntimePatch(patch, successKey) {
  if (MOCK) {
    showToast(t('common.mockReadOnly'));
    return false;
  }
  if (!state.features.writes) {
    showToast(t('settings.runtime.readonly'));
    return false;
  }
  try {
    const res = await submitConfigPatch(patch);
    if (res?.config) {
      state.rawConfig = { path: res.path, exists: true, parseError: null, config: res.config };
    }
    state.runtime.loadedAt = 0;
    showToast(t(successKey));
    await ensureRuntimeData({ force: true });
    await refresh();
    return true;
  } catch (error) {
    if (!error?.uiHandled) {
      showToast(t('settings.runtime.saveFailed', { message: localizeError(error, 'errors.unknown') }));
    }
    return false;
  } finally {
    lastSettingsSignature = null;
    if (!$('#settings')?.hidden) renderSettings(state.settingsTab ?? 'common');
  }
}

async function setMemoryRuntimeMode(mode) {
  if (MOCK) { showToast(t('common.mockReadOnly')); return; }
  if (!state.features.writes) { showToast(t('settings.runtime.readonly')); return; }
  const enabled = mode === 'immersive';
  const current = memoryRuntimeModeOf(state.runtime.status, currentConfigFile());
  if ((current === 'immersive') === enabled) return;
  const ok = await confirmModal({
    title: t(enabled ? 'runtime.enable.confirmTitle' : 'runtime.disable.confirmTitle'),
    body: t(enabled ? 'runtime.enable.confirmBody' : 'runtime.disable.confirmBody'),
    confirmLabel: t(enabled ? 'runtime.enable.confirm' : 'runtime.disable.confirm'),
  });
  if (!ok) {
    lastSettingsSignature = null;
    if (!$('#settings')?.hidden) renderSettings(state.settingsTab ?? 'common');
    return;
  }
  const saved = await saveRuntimePatch({ memoryRuntime: { enabled } }, enabled ? 'runtime.enable.on' : 'runtime.disable.off');
  if (saved && state.runtime.status) {
    state.runtime.status.enabled = enabled;
    state.runtime.status.mode = enabled ? 'immersive' : 'lightweight';
    if (!enabled) {
      stopRuntimeModelPolling();
      state.runtime.status.state = 'stopped';
      state.runtime.status.available = false;
      state.runtime.status.degraded = false;
      state.runtime.status.model = null;
      state.runtime.modelSource = null;
      state.runtime.modelSourceBrowse = null;
    }
    renderRuntime();
  }
}

/** 记忆 · 模型来源：只写 sidecar config.json 的 model.source；失败只降级，不影响对话。 */
async function setRuntimeModelSource(value) {
  if (MOCK) { showToast(t('common.mockReadOnly')); return; }
  if (!state.features.writes) { showToast(t('settings.runtime.readonly')); return; }
  const source = runtimeModelSourceOf(value);
  if (source !== 'local') stopRuntimeModelPolling();
  if (runtimeModelSourceActual() === source) {
    state.runtime.modelSourceBrowse = null;
    lastSettingsSignature = null;
    if (!$('#settings')?.hidden) renderSettings(state.settingsTab ?? 'common');
    return;
  }
  try {
    const res = await api('/admin/api/memory-runtime/model-source', { method: 'POST', body: { source } });
    state.runtime.modelSource = { ...(state.runtime.modelSource ?? {}), ...res, source: res?.source ?? source };
    state.runtime.modelSourceBrowse = null;
    state.runtime.loadedAt = 0;
    showToast(t(res?.applies === 'hot'
      ? 'settings.runtime.modelSource.hotSaved'
      : 'settings.runtime.modelSource.nextStartSaved', { source: runtimeModelSourceLabel(source) }));
    await ensureRuntimeData({ force: true });
    await refresh();
  } catch (error) {
    state.runtime.modelSourceBrowse = null;
    showToast(t('settings.runtime.modelSource.failed', { message: localizeError(error, 'errors.unknown') }));
  } finally {
    lastSettingsSignature = null;
    if (!$('#settings')?.hidden) renderSettings(state.settingsTab ?? 'common');
  }
}

async function runtimeTraceFeedback(traceId, useful) {
  if (MOCK) { showToast(t('common.mockReadOnly')); return; }
  if (!state.features.writes) { showToast(t('settings.runtime.readonly')); return; }
  if (!runtimeSidecarReady()) { showToast(t('runtime.trace.feedbackMode')); return; }
  try {
    await api('/admin/api/memory-runtime/feedback', {
      method: 'POST',
      body: { traceId, useful },
    });
    const trace = (state.runtime.traces ?? []).find((entry) => entry.id === traceId);
    if (trace) trace.feedback = { useful, at: Date.now() };
    const detail = state.runtime.traceDetails?.[traceId]?.trace;
    if (detail) detail.feedback = { useful, at: Date.now() };
    showToast(t(useful ? 'runtime.trace.feedbackUseful' : 'runtime.trace.feedbackNotUseful'));
    renderRuntime();
  } catch (error) {
    showToast(t('runtime.trace.feedbackFailed', { message: localizeError(error, 'errors.unknown') }));
  }
}

async function resetInterventionPolicy() {
  if (MOCK) { showToast(t('common.mockReadOnly')); return; }
  if (!state.features.writes) { showToast(t('settings.runtime.readonly')); return; }
  if (!runtimeSidecarReady()) { showToast(t('runtime.policy.resetUnavailable')); return; }
  const ok = await confirmModal({
    title: t('runtime.policy.resetConfirmTitle'),
    body: t('runtime.policy.resetConfirmBody'),
    confirmLabel: t('runtime.policy.resetConfirm'),
  });
  if (!ok) return;
  try {
    await api('/admin/api/memory-runtime/policy/reset', { method: 'POST', body: {} });
    showToast(t('runtime.policy.resetDone'));
    state.runtime.loadedAt = 0;
    await ensureRuntimeData({ force: true });
    renderRuntime();
  } catch (error) {
    showToast(t('runtime.policy.resetFailed', { message: localizeError(error, 'errors.unknown') }));
  }
}

async function loadRuntimeTrace(id) {
  if (!id) return;
  if (state.runtime.traceDetails?.[id]?.loading) return;
  state.runtime.traceDetails = state.runtime.traceDetails ?? {};
  state.runtime.traceDetails[id] = { loading: true, trace: null, error: null };
  renderRuntimeTraces();
  if (MOCK) {
    const trace = (state.runtime.traces ?? []).find((entry) => entry.id === id) ?? null;
    state.runtime.traceDetails[id] = { loading: false, trace, error: trace ? null : t('runtime.trace.detailUnavailable') };
    renderRuntimeTraces();
    return;
  }
  try {
    const res = await api(`/admin/api/memory-runtime/traces/${encodeURIComponent(id)}`);
    state.runtime.traceDetails[id] = {
      loading: false,
      trace: res?.trace ?? null,
      error: res?.ok === false ? (res?.error?.message ?? res?.error?.code ?? t('runtime.trace.detailUnavailable')) : null,
    };
  } catch (error) {
    state.runtime.traceDetails[id] = {
      loading: false,
      trace: null,
      error: localizeError(error, 'errors.unknown'),
    };
  }
  renderRuntimeTraces();
}

function renderRuntimeStatus() {
  return runtimeStatusBandHtml(state.runtime.status, state.runtime.errors.status ?? '');
}

function runtimeStateHtml(text, { tone = '', busy = false, attrs = '' } = {}) {
  return `<li class="rt-state${tone ? ` is-${tone}` : ''}"${busy ? ' aria-busy="true"' : ''}${attrs ? ` ${attrs}` : ''}>${escapeHtml(text)}</li>`;
}

function runtimeTraceCitationIds(entry) {
  const list = Array.isArray(entry?.citations) ? entry.citations : [];
  return list
    .map((citation) => (typeof citation === 'string' ? citation : citation?.id))
    .filter((id) => typeof id === 'string' && id.length > 0);
}

function runtimeTraceOwnerText(entry) {
  const owner = entry?.owner;
  if (!owner || typeof owner !== 'object') return '';
  return [
    owner.role ?? owner.ownerType,
    owner.ownerId ?? owner.agentId,
    owner.agentName,
    owner.domain,
  ].filter((part) => typeof part === 'string' && part.length > 0).join(' · ');
}

function runtimeTraceProvenanceText(entry) {
  const source = entry?.provenance;
  if (!source || typeof source !== 'object') return '';
  return [
    source.source,
    source.writerType,
    source.extractor,
    source.model,
    source.hostId,
    source.threadId,
  ].filter((part) => typeof part === 'string' && part.length > 0).join(' · ');
}

function runtimeTraceEnumLabel(group, value) {
  if (typeof value !== 'string' || value.length === 0) return '—';
  const key = `runtime.trace.${group}.${value}`;
  return t.has(key) ? t(key) : value;
}

function runtimeTraceReasonText(reason) {
  if (typeof reason !== 'string' || reason.length === 0) return '—';
  const key = `runtime.trace.reason.${reason.replace(/[^a-z0-9_]/gi, '_')}`;
  return t.has(key) ? t(key) : reason;
}

/**
 * 旧 trace：schema<2，或旧写入方没有 decision/applied。
 * 这类记录没有当前策略信息，不能把缺失字段渲染成“沉默/未执行”。
 */
function runtimeTraceIsLegacy(trace) {
  if (trace?.legacy === true) return true;
  const schema = typeof trace?.schema === 'number' ? trace.schema : null;
  if (schema === null || schema < 2) return true;
  const hasDecision = trace?.decision && typeof trace.decision === 'object';
  const hasApplied = trace?.applied && typeof trace.applied === 'object';
  return !hasDecision && !hasApplied;
}

/** 来源标识：agent/thread 只做截断展示，保持服务端已脱敏字段原样。 */
function runtimeTraceProvenanceLine(trace) {
  const parts = [];
  if (typeof trace?.agentId === 'string' && trace.agentId.length > 0) {
    parts.push(t('runtime.trace.agent', { agent: trace.agentId }));
  }
  if (typeof trace?.threadId === 'string' && trace.threadId.length > 0) {
    parts.push(t('runtime.trace.thread', { thread: trace.threadId }));
  }
  return parts.join(' · ');
}

/**
 * shadow 的可靠信号：applied 上有反事实建议键，或 runtime 显式给了 decision.shadow=true。
 * 不能用 decision.enforced === false（off baseline 同样是 false），
 * 也不能用 applied.suppressed（heuristic silent/defer 也会带，且实际可能是 id 数组）。
 */
function runtimeTraceIsShadow(decision, applied) {
  return (applied && (applied.wouldAction !== undefined
    || applied.wouldDepth !== undefined))
    || decision?.shadow === true;
}

function runtimeTracePolicyHtml(data) {
  const decision = data?.decision && typeof data.decision === 'object' ? data.decision : null;
  const applied = data?.applied && typeof data.applied === 'object' ? data.applied : null;
  const outcome = data?.outcome && typeof data.outcome === 'object' ? data.outcome : null;
  const history = Array.isArray(data?.outcomeHistory)
    ? data.outcomeHistory.filter((entry) => entry && typeof entry === 'object')
    : [];
  if (!decision && !applied && !outcome && history.length === 0) return '';
  const shadow = runtimeTraceIsShadow(decision, applied);
  const kv = (rows) => `<dl class="rt-policy-kv">${rows.map(([label, value]) => (
    `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(String(value ?? '—'))}</dd></div>`
  )).join('')}</dl>`;
  const block = (attr, title, rows, extra = '') => `<div class="rt-policy-block" ${attr}>
    <h4>${escapeHtml(title)}</h4>${kv(rows)}${extra}
  </div>`;
  const blocks = [];
  if (decision) {
    const rows = [
      [t('runtime.trace.decision.action'), runtimeTraceEnumLabel('action', decision.action)],
      [t('runtime.trace.decision.depth'), runtimeTraceEnumLabel('depth', decision.depth)],
    ];
    if (typeof decision.confidence === 'number') {
      rows.push([t('runtime.trace.decision.confidence'), decision.confidence.toFixed(2)]);
    }
    rows.push([t('runtime.trace.decision.reason'), runtimeTraceReasonText(decision.reason)]);
    rows.push([t('runtime.trace.decision.policyVersion'), decision.policyVersion || '—']);
    rows.push([
      t('runtime.trace.decision.enforced'),
      decision.enforced === true
        ? t('runtime.trace.decision.enforcedYes')
        : decision.enforced === false
          ? (shadow ? t('runtime.trace.decision.enforcedNo') : '—')
          : '—',
    ]);
    const offPolicy = decision.enforced === false && !shadow;
    blocks.push(block(
      'data-rt-trace-decision',
      t('runtime.trace.decision'),
      rows,
      offPolicy ? `<p class="crt-warn" data-rt-trace-policy-off>${escapeHtml(t('runtime.trace.decision.enforcedOff'))}</p>` : '',
    ));
  }
  if (applied) {
    const fragments = typeof applied.fragments === 'number'
      ? applied.fragments
      : Array.isArray(applied.fragments) ? applied.fragments.length : null;
    const rows = [
      [t('runtime.trace.applied.action'), runtimeTraceEnumLabel('action', applied.action)],
      [t('runtime.trace.applied.depth'), runtimeTraceEnumLabel('depth', applied.depth)],
      [t('runtime.trace.applied.fragments'), typeof fragments === 'number' ? String(fragments) : '—'],
    ];
    let extra = '';
    if (shadow && (applied.wouldAction !== undefined || applied.wouldDepth !== undefined)) {
      const wouldAction = runtimeTraceEnumLabel('action', applied.wouldAction);
      const wouldDepth = runtimeTraceEnumLabel('depth', applied.wouldDepth);
      extra = `<p class="crt-warn" data-rt-trace-suggestion data-rt-trace-would-action="${escapeHtml(applied.wouldAction ?? '')}" data-rt-trace-would-depth="${escapeHtml(applied.wouldDepth ?? '')}">${escapeHtml(t('runtime.trace.applied.suggestion', { action: wouldAction, depth: wouldDepth }))}</p>`;
    }
    blocks.push(block('data-rt-trace-applied', t('runtime.trace.applied'), rows, extra));
  }
  if (outcome) {
    const rows = [
      [t('runtime.trace.outcome.kind'), runtimeTraceEnumLabel('outcomeKind', outcome.kind)],
      [t('runtime.trace.outcome.source'), outcome.source || '—'],
      [t('runtime.trace.outcome.at'), typeof outcome.at === 'number' ? formatTime(outcome.at) : '—'],
    ];
    if (typeof outcome.confidence === 'number') {
      rows.push([t('runtime.trace.outcome.confidence'), outcome.confidence.toFixed(2)]);
    }
    if (typeof outcome.note === 'string' && outcome.note.length > 0) {
      rows.push([t('runtime.trace.outcome.note'), outcome.note]);
    }
    blocks.push(block('data-rt-trace-outcome', t('runtime.trace.outcome'), rows));
  }
  if (history.length > 0) {
    const items = history.slice(0, 5).map((entry) => {
      const parts = [
        runtimeTraceEnumLabel('outcomeKind', entry.kind),
        entry.source || '—',
        typeof entry.at === 'number' ? formatTime(entry.at) : '—',
        typeof entry.note === 'string' && entry.note.length > 0 ? entry.note : null,
      ].filter(Boolean);
      return `<li>${escapeHtml(parts.join(' · '))}</li>`;
    }).join('');
    blocks.push(`<div class="rt-policy-block" data-rt-trace-outcome-history>
      <h4>${escapeHtml(t('runtime.trace.outcome.history'))}</h4>
      <ul class="rt-policy-history">${items}</ul>
    </div>`);
  }
  return `<div class="rt-policy" data-rt-trace-policy>${blocks.join('')}</div>`;
}

function runtimeTraceDetailHtml(trace, detail) {
  if (!trace) return '';
  const traceId = escapeHtml(trace.id);
  const wrap = (body) => `<div class="rt-detail runtime-trace-detail" id="rt-trace-detail-${traceId}" data-runtime-trace="${traceId}">${body}</div>`;
  if (!detail) return wrap(`<p class="rt-detail-note muted">${escapeHtml(t('runtime.trace.detailLoading'))}</p>`);
  if (detail.loading) return wrap(`<p class="rt-detail-note muted">${escapeHtml(t('runtime.trace.detailLoading'))}</p>`);
  if (detail.error) return wrap(`<p class="rt-detail-note crt-warn" role="alert">${escapeHtml(t('runtime.trace.detailError', { message: detail.error }))}</p>`);
  const data = detail.trace ?? trace;
  if (!data) return wrap(`<p class="rt-detail-note muted">${escapeHtml(t('runtime.trace.detailUnavailable'))}</p>`);
  const legacy = runtimeTraceIsLegacy(data);
  const provenance = runtimeTraceProvenanceLine(data);
  const schemaText = typeof data.schema === 'number' ? `schema ${data.schema}` : 'schema —';
  const hits = Array.isArray(data.hits) ? data.hits : [];
  const candidates = Array.isArray(data.candidates) ? data.candidates : [];
  const injected = Array.isArray(data.injected) ? data.injected : [];
  const cue = data.cue && typeof data.cue === 'object' ? data.cue : {};
  const reasons = [];
  const topics = Array.isArray(cue.topics) ? cue.topics.filter((topic) => typeof topic === 'string') : [];
  if (topics.length > 0) reasons.push(t('runtime.trace.reasonTopics', { topics: topics.join(' · ') }));
  const entities = Array.isArray(cue.entities) ? cue.entities.map((entity) => entity?.name).filter(Boolean) : [];
  if (entities.length > 0) reasons.push(t('runtime.trace.reasonEntities', { entities: entities.join(' · ') }));
  for (const expansion of Array.isArray(data.expansions) ? data.expansions : []) {
    if (typeof expansion?.reason === 'string' && expansion.reason.length > 0) {
      reasons.push(t('runtime.trace.reasonExpansion', { reason: expansion.reason, id: expansion.sourceId ?? '—' }));
    }
  }
  if (!legacy && typeof data.silenceReason === 'string' && data.silenceReason.length > 0) {
    reasons.push(t('runtime.trace.reasonSilence', { reason: data.silenceReason }));
  }
  const citations = new Set([
    ...runtimeTraceCitationIds(data),
    ...injected.flatMap(runtimeTraceCitationIds),
    ...candidates.flatMap(runtimeTraceCitationIds),
  ]);
  const contextRows = [];
  for (const entry of [...injected, ...candidates]) {
    if (!entry || typeof entry !== 'object') continue;
    const score = typeof entry.score === 'number' ? entry.score.toFixed(2) : null;
    const confidence = typeof entry.confidence === 'number' ? entry.confidence.toFixed(2) : score;
    const domain = entry.domain ?? entry.owner?.domain ?? '—';
    const owner = runtimeTraceOwnerText(entry) || '—';
    const provenance = runtimeTraceProvenanceText(entry) || '—';
    const cited = runtimeTraceCitationIds(entry);
    const key = entry.fragmentId ?? entry.sourceId ?? entry.id ?? '—';
    contextRows.push(`<li class="runtime-trace-context" data-rt-trace-context>
      <code>${escapeHtml(String(key))}</code>
      <span>${escapeHtml(t('runtime.trace.confidence', { confidence: confidence ?? '—' }))}</span>
      <span>${escapeHtml(t('runtime.trace.domain', { domain: String(domain) }))}</span>
      <span>${escapeHtml(t('runtime.trace.owner', { owner }))}</span>
      <span>${escapeHtml(t('runtime.trace.provenance', { provenance }))}</span>
      ${cited.length > 0 ? `<span>${escapeHtml(t('runtime.trace.citations', { citations: cited.join(' · ') }))}</span>` : ''}
    </li>`);
  }
  const hitHtml = hits.length > 0
    ? `<ul class="runtime-trace-hits">${hits.map((hit) => {
      const score = typeof hit.score === 'number' ? hit.score.toFixed(2) : '—';
      return `<li>${escapeHtml(t('runtime.trace.hit', { rank: hit.rank ?? '—', type: hit.type ?? '—', score }))} <code>${escapeHtml(hit.id ?? '')}</code></li>`;
    }).join('')}</ul>`
    : `<p class="rt-detail-note muted">${escapeHtml(t('runtime.trace.noHits'))}</p>`;
  const canFeedback = state.features.writes && !MOCK && runtimeSidecarReady();
  return wrap(`
    <p class="rt-detail-id"><span>${escapeHtml(t('runtime.trace.id'))}</span> <code>${traceId}</code></p>
    ${provenance ? `<p class="rt-detail-provenance" data-rt-trace-provenance><span>${escapeHtml(t('runtime.trace.source'))}</span> ${escapeHtml(provenance)}</p>` : ''}
    ${legacy ? `<p class="rt-detail-note" data-rt-trace-legacy-note>${escapeHtml(t('runtime.trace.legacyNote', { schema: schemaText }))}</p>` : ''}
    ${runtimeTracePolicyHtml(data)}
    ${reasons.length > 0 ? `<ul class="runtime-trace-why">${reasons.map((reason) => `<li>${escapeHtml(reason)}</li>`).join('')}</ul>` : ''}
    ${hitHtml}
    ${citations.size > 0 ? `<p class="rt-detail-preview">${escapeHtml(t('runtime.trace.citations', { citations: [...citations].join(' · ') }))}</p>` : ''}
    ${contextRows.length > 0 ? `<ul class="runtime-trace-context-list">${contextRows.join('')}</ul>` : ''}
    <div class="rt-detail-actions" role="group" aria-label="${escapeHtml(t('runtime.trace.feedback'))}">
      <button class="btn btn-small btn-crt" type="button" data-rt-trace-useful="${traceId}" data-useful="true" ${canFeedback ? '' : 'disabled'} title="${escapeHtml(canFeedback ? '' : t('runtime.trace.feedbackMode'))}">${escapeHtml(t('runtime.trace.useful'))}</button>
      <button class="btn btn-small btn-crt" type="button" data-rt-trace-useful="${traceId}" data-useful="false" ${canFeedback ? '' : 'disabled'} title="${escapeHtml(canFeedback ? '' : t('runtime.trace.feedbackMode'))}">${escapeHtml(t('runtime.trace.notUseful'))}</button>
    </div>
  `);
}

function renderRuntimeTraces() {
  const list = $('#runtime-traces');
  if (!list) return;
  const data = state.runtime.traces;
  const error = state.runtime.errors.traces;
  const meta = state.runtime.traceMeta;
  if (meta?.disabled) {
    list.innerHTML = runtimeStateHtml(t('runtime.trace.disabled'), { attrs: 'data-rt-traces-disabled' });
    return;
  }
  if (meta && meta.available === false) {
    list.innerHTML = runtimeStateHtml(t('runtime.trace.unavailable', { state: t(runtimeSidecarStateKey(meta.state)) }), { attrs: 'data-rt-traces-unavailable' });
    return;
  }
  if (!data) {
    list.innerHTML = error
      ? runtimeStateHtml(t('runtime.trace.error', { message: error }), { tone: 'error', attrs: 'role="alert"' })
      : runtimeStateHtml(t('runtime.loading'), { busy: true });
    return;
  }
  if (data.length === 0) {
    list.innerHTML = runtimeStateHtml(t('runtime.trace.empty'));
    return;
  }
  list.innerHTML = data.map((trace) => {
    const open = state.runtime.traceOpen?.[trace.id] === true;
    const detail = state.runtime.traceDetails?.[trace.id];
    const feedback = detail?.trace?.feedback ?? trace.feedback;
    const decision = trace.decision && typeof trace.decision === 'object' ? trace.decision : null;
    const applied = trace.applied && typeof trace.applied === 'object' ? trace.applied : null;
    const outcome = trace.outcome && typeof trace.outcome === 'object' ? trace.outcome : null;
    const counts = trace.counts ?? {};
    const candidateCount = Number.isInteger(counts.candidates) ? counts.candidates : 0;
    const injectedCount = Number.isInteger(counts.injected) ? counts.injected : 0;
    const tookMs = trace.timing?.totalMs ?? trace.tookMs ?? 0;
    const model = trace.model?.query ?? trace.model?.embedding ?? trace.model?.extractor ?? '—';
    const domains = Array.isArray(trace.domains) ? trace.domains : Array.isArray(trace.namespaces) ? trace.namespaces : [];
    const legacy = runtimeTraceIsLegacy(trace);
    const provenance = runtimeTraceProvenanceLine(trace);
    // 旧 trace 没有 applied，不能按“缺失即沉默”渲染成当前策略沉默。
    const silent = !legacy && (applied?.action === 'silent'
      || (!applied && typeof trace.silenceReason === 'string' && trace.silenceReason.length > 0));
    const deferred = !legacy && applied?.action === 'defer';
    const shadow = !legacy && runtimeTraceIsShadow(decision, applied);
    const badges = [
      trace.degraded ? `<span class="crt-tag crt-tag-warn">${escapeHtml(t('runtime.trace.degraded'))}</span>` : '',
      legacy ? `<span class="crt-tag rt-tag-legacy" data-rt-trace-legacy title="${escapeHtml(t('runtime.trace.legacyHint'))}">${escapeHtml(t('runtime.trace.marker.legacy'))}</span>` : '',
      silent ? `<span class="crt-tag rt-tag-silent" data-rt-trace-silent>${escapeHtml(t('runtime.trace.marker.silent'))}</span>` : '',
      deferred ? `<span class="crt-tag rt-tag-defer" data-rt-trace-defer>${escapeHtml(t('runtime.trace.marker.defer'))}</span>` : '',
      outcome?.kind === 'missed' ? `<span class="crt-tag rt-tag-missed" data-rt-trace-missed>${escapeHtml(t('runtime.trace.marker.missed'))}</span>` : '',
      shadow ? `<span class="crt-tag rt-tag-shadow" data-rt-trace-shadow>${escapeHtml(t('runtime.trace.marker.shadow'))}</span>` : '',
      feedback ? `<span class="crt-tag ${feedback.useful ? 'crt-tag-ok' : 'crt-tag-error'}">${escapeHtml(t(feedback.useful ? 'runtime.trace.feedbackUseful' : 'runtime.trace.feedbackNotUseful'))}</span>` : '',
    ].filter(Boolean).join(' ');
    const metaText = `${t('runtime.trace.took', { ms: tookMs })} · ${t('runtime.trace.hits', { count: candidateCount })} · ${t('runtime.trace.injected', { count: injectedCount })} · ${t('runtime.trace.model', { model })}`;
    return `<li class="audit-item rt-trace-row" data-rt-trace-row="${escapeHtml(trace.id)}"${legacy ? ' data-rt-trace-legacy-row' : ''}>
      <span class="audit-time">${escapeHtml(formatTime(trace.at))}</span>
      <span class="crt-tag rt-trace-kind">${escapeHtml(t('runtime.trace.kind'))}</span>
      <div class="rt-trace-main">
        <p class="rt-trace-query">${escapeHtml(trace.queryPreview || t('runtime.trace.noQuery'))}</p>
        ${badges ? `<div class="rt-trace-badges">${badges}</div>` : ''}
        ${provenance ? `<p class="rt-trace-meta rt-trace-provenance" data-rt-trace-provenance><span>${escapeHtml(t('runtime.trace.source'))}</span> ${escapeHtml(provenance)}</p>` : ''}
        <p class="rt-trace-meta">${escapeHtml(metaText)}</p>
        ${domains.length > 0 ? `<p class="rt-trace-meta">${escapeHtml(t('runtime.trace.domains', { domains: domains.join(', ') }))}</p>` : ''}
      </div>
      <div class="rt-trace-action">
        <button class="btn btn-small btn-crt" type="button" data-rt-trace="${escapeHtml(trace.id)}" aria-expanded="${open}" aria-controls="rt-trace-detail-${escapeHtml(trace.id)}">${escapeHtml(open ? t('runtime.trace.collapse') : t('runtime.trace.why'))}</button>
      </div>
      ${open ? runtimeTraceDetailHtml(trace, detail) : ''}
    </li>`;
  }).join('');
}

function renderRuntime() {
  syncRuntimePolicyReset();
  if (state.view !== 'runtime') return;
  const root = $('#runtime-status');
  if (!root) return;
  root.innerHTML = renderRuntimeStatus();
  renderRuntimeTraces();
}

// ---------- H-1/UX-2：设置 · AI 助手专区（单列表）+ 首屏只读叠加层 ----------
// 连接页已收编进「设置 · AI 助手」（?view=connect 为别名重定向）；构建器见 assistants.js。

/** 行内动作后的重绘：设置弹层开着就强刷设置（签名已含 clients/service/消息态），叠加层永远刷新。 */
function rerenderAssistants() {
  if (!$('#settings')?.hidden) { lastSettingsSignature = null; renderSettings(state.settingsTab ?? 'common'); }
  renderOverlays();
}

/** UX-2 首屏叠加层：状态总览条（纯只读）+「需要注意」条件浮卡（无事不出现）；只在星图视图出现，星图本体不改。 */
function renderOverlays() {
  const pill = $('#status-pill');
  const card = $('#attention-card');
  if (!pill || !card) return;
  if (state.locked) {
    // 锁定态没有守护/对端/记忆真值：隐藏总览条与注意卡，避免看起来像有数据。
    pill.hidden = true;
    pill.innerHTML = '';
    card.hidden = true;
    card.innerHTML = '';
    return;
  }
  const onMap = state.view === 'map';
  const selfId = state.overview?.device?.deviceId ?? null;
  pill.hidden = !onMap;
  if (onMap) {
    pill.innerHTML = statusPillHtml({
      service: state.service,
      daemonRunning: state.overview?.status?.running === true,
      devices: state.devices,
      memoryCount: memoryRecordCountOf(state.overview?.status),
      selfId,
    });
  }
  const items = attentionItems({ clients: state.clients, ui: state, devices: state.devices, selfId, security: state.security });
  card.hidden = !onMap || items.length === 0;
  if (onMap && items.length > 0) {
    card.innerHTML = `<h3>${escapeHtml(t('attention.title'))}</h3><ul>${items.map((it) =>
      `<li><button class="attention-item" type="button" data-attention-action="${escapeHtml(it.action)}" data-attention-id="${escapeHtml(it.id)}">${escapeHtml(it.label)} ›</button></li>`).join('')}</ul>`;
  } else {
    // 注意项退场时同步清空隐藏卡：hidden 只负责视觉，残留文案仍会被读屏/验收读到。
    card.innerHTML = '';
  }
}

async function serviceAction(action) {
  const say = (message) => { state.serviceMsg = message; rerenderAssistants(); };
  try {
    if (action === 'recheck') {
      // 显式刷新服务状态，绕过服务端短 TTL 缓存（#417）。
      state.service = await api('/admin/api/service?refresh=1');
      say(t('settings.service.msg.refreshed'));
      return;
    }
    if (action === 'restart') {
      await api('/admin/api/restart', { method: 'POST', body: {} });
      say(t('settings.service.msg.restartRequested'));
      return;
    }
    const res = await api(`/admin/api/service/${action}`, { method: 'POST', body: {}, timeoutMs: 30000 }); // launchd 安装/重启可能较慢
    if (res?.dryRun) {
      const cmds = (res.commands ?? []).map((c) => c.join(' ')).join('；');
      say(t('settings.service.msg.dryRun', { commands: cmds }));
    } else {
      say(action === 'install' ? t('settings.service.msg.installed') : t('settings.service.msg.uninstalled'));
    }
    await refresh();
  } catch (error) {
    say(t('settings.service.msg.failed', { message: localizeError(error, 'errors.unknown') }));
  }
}

/** 失败详情再脱敏一道（服务端已脱敏；这里防未来字段变化把 token/密钥带进 DOM）。 */
function redactRepairText(value) {
  return String(value ?? '')
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 <redacted>')
    .replace(/\b(token|secret|password|passwd|api[-_]?key|authorization)\b\s*[:=]\s*[^\s,;]+/gi, '$1=<redacted>')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-<redacted>');
}

/** 设置 · 常用「自动修复」：只重跑客户端接入（MCP 条目 + Skill force），不重启、不碰记忆面。 */
async function repairClientIntegration() {
  if (state.repair?.busy) return;
  const ok = await confirmModal({
    title: t('settings.repair.confirmTitle'),
    body: t('settings.repair.confirmBody'),
    confirmLabel: t('settings.repair.confirm'),
  });
  if (!ok) return;
  const render = () => renderSettings(state.settingsTab ?? 'common');
  state.repair = { busy: true, message: t('settings.repair.running'), tone: null, details: [] };
  render();
  let res;
  try {
    res = await api('/admin/api/repair', { method: 'POST', body: {}, timeoutMs: 120000 });
  } catch (error) {
    state.repair = {
      busy: false,
      tone: 'error',
      message: t('settings.repair.failed', { message: localizeError(error, 'errors.unknown') }),
      details: [],
    };
    render();
    return;
  }
  const clients = Array.isArray(res?.clients) ? res.clients : [];
  const failed = clients.filter((entry) => (entry.connect?.ok === false && entry.connect?.skipped !== true)
    || entry.skills?.ok === false);
  const repaired = clients.filter((entry) => entry.connect?.ok === true && entry.connect?.skipped !== true);
  if (clients.length === 0 || (failed.length === 0 && repaired.length === 0)) {
    state.repair = { busy: false, message: t('settings.repair.none'), tone: null, details: [] };
  } else if (failed.length > 0) {
    const names = failed.map((entry) => entry.name ?? entry.id).join(t('common.listSeparator'));
    const details = failed.map((entry) => {
      const reasons = [entry.connect?.reason, entry.skills?.reason]
        .filter((reason) => typeof reason === 'string' && reason.trim().length > 0)
        .map(redactRepairText);
      return {
        name: redactRepairText(entry.name ?? entry.id ?? '—'),
        reasons: reasons.length > 0 ? reasons : [t('settings.repair.unknownReason')],
      };
    });
    state.repair = {
      busy: false,
      tone: 'error',
      message: t('settings.repair.partial', { ok: repaired.length, failed: failed.length, names }),
      details,
    };
  } else {
    state.repair = { busy: false, message: t('settings.repair.success', { count: repaired.length }), tone: null, details: [] };
  }
  // 成功摘要已确定；刷新失败只影响列表即时性，不能把成功的修复误报为失败。
  try { await refresh(); } catch { /* 下一轮 3s 轮询会继续刷新 */ }
  render();
}

async function clientAction(id, action) {
  const say = (message) => { state.clientMsg[id] = message; rerenderAssistants(); };
  const showDiff = (message) => { state.clientDiff[id] = message; rerenderAssistants(); };
  const busyActions = ['connect', 'verify', 'verify-confirm', 'recheck', 'rollback', 'skills'];
  if (busyActions.includes(action)) { state.clientBusy[id] = action; rerenderAssistants(); } // 补丁 3：在途禁用 + 「写入中…/验证中…」
  try {
    // UX-2：「详情 ›」= 行内展开/收起（判据/路径/次级动作）
    if (action === 'details') { state.clientOpen[id] = !state.clientOpen[id]; rerenderAssistants(); return; }
    // UX-2 行内 verify（轮 A）：hasVerify → steps[]（回读 → CLI 验证 → 待生效/已接入；失败黄态 + 输出）
    if (action === 'verify' || action === 'verify-confirm') {
      const res = await api(`/admin/api/clients/${id}/verify`, {
        method: 'POST',
        body: action === 'verify-confirm' ? { userConfirmedReload: true } : {},
        timeoutMs: 40000, // 服务端 verify CLI 最长 30s（hermes mcp test）
      });
      state.clientVerify[id] = res;
      if (res?.state === 'connected') { state.clientRestart[id] = false; say(t('assistants.action.verifyOk')); }
      else if (res?.state === 'pending-restart') say(t('assistants.action.verifyReady'));
      else say(t('assistants.action.verifyNotPassed'));
      return;
    }
    if (action === 'recheck') { state.clientRestart[id] = false; state.clientVerify[id] = null; delete state.clientFailed[id]; await refresh(); say(t('assistants.action.rechecked')); return; }
    if (action === 'copy') {
      const client = (state.clients ?? []).find((c) => c.id === id);
      await navigator.clipboard.writeText(client?.snippet ?? '');
      say(t('assistants.action.copied'));
      return;
    }
    if (action === 'preview') {
      const res = await api(`/admin/api/clients/${id}/preview`, { method: 'POST', body: {} });
      showDiff(res.preview || t('assistants.preview.unchanged'));
      say(res.needsManual ? t('assistants.preview.manual', { reason: localizeReasonText(res.reason, 'errors.unknown') }) : '');
      return;
    }
    // R-1 小-11：回滚是不可逆方向的操作 → 应用内二次确认（取消 / Esc / 点空白 = 不执行）
    if (action === 'rollback') {
      const ok = await confirmModal({
        title: t('assistants.rollback.title'),
        body: t('assistants.rollback.body'),
        confirmLabel: t('assistants.rollback.confirm'),
      });
      if (!ok) return;
    }
    const res = await api(`/admin/api/clients/${id}/${action}`, { method: 'POST', body: {}, timeoutMs: 20000 }); // 写入/CLI 动作给足余量
    if (typeof res.preview === 'string' && res.preview.length > 0) showDiff(res.preview);
    if (!res.ok) { say(t('assistants.manualNeeded', { reason: localizeReasonText(res.reason, 'errors.unknown') || t('assistants.preview.chooseSnippet') })); return; }
    delete state.clientFailed[id]; // 成功/重试成功 → 清失败态
    say(action === 'connect'
      ? (res.changed ? t('assistants.done.connectChanged') : t('assistants.done.connectUnchanged'))
      : action === 'rollback' ? t('assistants.done.rolledBack')
        : action === 'skills' && Array.isArray(res.kept) && res.kept.length > 0
          ? t('assistants.done.skillsKept')
          : t('assistants.done.installed'));
    // R-1 中-6 → UX-2 行内闭环：接入成功后挂重载提醒，「我已重载，验证」可消
    if (action === 'connect' && res.changed) { state.clientRestart[id] = true; state.clientVerify[id] = null; }
    await refresh();
  } catch (error) {
    // 补丁 3：接入失败反馈语义——「接入失败」+ 一行原因（人话/脱敏）+ rolledBack 明示还原；绝不落入「待生效」
    if (action === 'connect') {
      const p = error?.payload ?? {};
      state.clientFailed[id] = {
        kind: 'connect',
        at: Date.now(),
        reason: localizeReasonText(p.reason ?? localizeError(error, 'errors.unknown'), 'errors.unknown'),
        rolledBack: p.rolledBack === true,
        backupPath: typeof p.backupPath === 'string' ? p.backupPath : null,
        commands: Array.isArray(p.commands) ? p.commands : null,
      };
      state.clientRestart[id] = false;
      rerenderAssistants();
    } else {
      say(t('assistants.form.failed', { message: localizeError(error, 'errors.unknown') }));
    }
  } finally {
    delete state.clientBusy[id];
    rerenderAssistants();
  }
}

// ---------- UX-2 自定义助手 CRUD（轮 A 注册表端点；选文件=merge-key 自动写 / 粘片段=manual 只给片段） ----------

/** 从 #asst-add-form 读表单并构造 descriptor（服务端 validateAssistant 会再校验一次）。 */
function readAssistantForm() {
  const root = $('#asst-add-form');
  if (!root) return null;
  const mode = root.querySelector('input[name="asst-mode"]:checked')?.value ?? 'file';
  const id = $('#asst-add-id')?.value?.trim() ?? '';
  const name = $('#asst-add-name')?.value?.trim() ?? '';
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) return { error: t('assistants.form.error.id') };
  if (name === '') return { error: t('assistants.form.error.name') };
  if (mode === 'snippet') {
    return {
      editId: root.dataset.editId || null,
      descriptor: {
        id, name,
        landing: { format: 'generic', primaryPath: null },
        probe: { signals: [{ kind: 'always', reason: '手动条目（粘片段接入）' }] },
        writer: { strategy: 'manual' },
        verify: { configReadback: true },
        activation: { kind: 'user-reload' },
      },
    };
  }
  const primaryPath = $('#asst-add-path')?.value?.trim() ?? '';
  if (primaryPath === '') return { error: t('assistants.form.error.path') };
  const format = $('#asst-add-format')?.value ?? 'mcpServers';
  return {
    editId: root.dataset.editId || null,
    descriptor: {
      id, name,
      landing: { format, primaryPath },
      probe: { signals: [{ kind: 'config-path', paths: [primaryPath] }] },
      writer: { strategy: 'merge-key', backup: 'byte-level' },
      verify: { configReadback: true },
      activation: { kind: 'user-reload' },
    },
  };
}

async function assistantSubmitForm() {
  const read = readAssistantForm();
  if (!read) return;
  if (read.error) { state.addForm = { ...(state.addForm ?? {}), error: read.error }; rerenderAssistants(); return; }
  try {
    const res = read.editId
      ? await api(`/admin/api/assistants/${encodeURIComponent(read.editId)}`, { method: 'PUT', body: read.descriptor })
      : await api('/admin/api/assistants', { method: 'POST', body: read.descriptor });
    if (!res?.ok) { state.addForm = { ...(state.addForm ?? {}), error: localizeReasonText(res?.reason, 'errors.unknown') || t('assistants.registerFailed') }; rerenderAssistants(); return; }
    state.addForm = null;
    await refresh();
    // 保存后立即重取一次 clients，避免单飞 refresh 复用到写前响应而短暂丢行。
    refreshSeq += 1;
    try {
      const clientsView = await api('/admin/api/clients');
      if (Array.isArray(clientsView?.clients)) state.clients = clientsView.clients;
    } catch {
      // 即时刷新失败时保留当前列表；后续轮询会收敛。
    }
    if ($('#settings') && !$('#settings').hidden) { lastSettingsSignature = null; renderSettings('assistants'); }
  } catch (error) {
    state.addForm = { ...(state.addForm ?? {}), error: t('assistants.form.failed', { message: localizeError(error, 'errors.unknown') }) };
    rerenderAssistants();
  }
}

function assistantStartEdit(id) {
  const client = (state.clients ?? []).find((c) => c.id === id);
  if (!client) return;
  state.addForm = {
    edit: {
      id: client.id,
      name: client.name,
      landing: { format: client.landing?.format ?? client.format ?? 'mcpServers', primaryPath: client.landing?.primaryPath ?? client.configPath ?? '' },
      writer: { strategy: client.writer?.strategy ?? (client.needsManual ? 'manual' : 'merge-key') },
    },
  };
  rerenderAssistants();
}

async function assistantRemove(id) {
  // 移除自定义条目不可恢复 → 应用内二次确认
  const ok = await confirmModal({
    title: t('assistants.remove.title'),
    body: t('assistants.remove.body', { id }),
    confirmLabel: t('assistants.remove.confirm'),
  });
  if (!ok) return;
  try {
    const res = await api(`/admin/api/assistants/${encodeURIComponent(id)}/remove`, { method: 'POST', body: {} });
    if (!res?.ok) { state.clientMsg[id] = localizeReasonText(res?.reason, 'errors.unknown') || t('assistants.remove.failed'); rerenderAssistants(); return; }
    await refresh();
    if ($('#settings') && !$('#settings').hidden) { lastSettingsSignature = null; renderSettings('assistants'); }
  } catch (error) {
    state.clientMsg[id] = t('assistants.form.failed', { message: localizeError(error, 'errors.unknown') });
    rerenderAssistants();
  }
}

function renderAudit() {
  const actionFilter = $('#audit-filter-action').value;
  const deviceFilter = $('#audit-filter-device').value;
  const nsFilter = $('#audit-filter-namespace').value;
  const timeFilter = Number($('#audit-filter-time')?.value ?? '') || 0;
  const since = timeFilter > 0 ? Date.now() - timeFilter : 0;

  populateAuditFilters();

  const list = $('#audit-list');
  const events = state.policy.filter((event) => {
    if (actionFilter && event.type !== actionFilter) return false;
    if (deviceFilter && event.issuer !== deviceFilter && event.subject !== deviceFilter) return false;
    if (nsFilter && !(event.namespaces ?? []).includes(nsFilter)) return false;
    if (since > 0 && (event.at ?? 0) < since) return false;
    return true;
  });
  if (events.length === 0) {
    list.innerHTML = `<li class="muted">${escapeHtml(t('audit.empty'))}</li>`;
    return;
  }
  list.innerHTML = events.map((event) => auditItemHtml(event)).join('');
}

function auditItemHtml(event) {
  const actionClass = {
    namespace_subscription: 'membership',
    namespace_declare: 'declare',
    device_revoke: 'device',
    device_restore: 'device',
    namespace_handoff: 'handoff',
    security_tier: 'security',
    security_approval: 'security',
    security_recovery: 'recovery',
    security_totp: 'security',
  }[event.type] ?? 'device';
  return `<li class="audit-item${event.valid ? '' : ' invalid'}">
    <span class="audit-time">${escapeHtml(formatTime(event.at))}</span>
    <span class="audit-action ${actionClass}">${escapeHtml(actionLabel(event.type))}</span>
    <span class="audit-detail">${describeEvent(event)}${event.rejectReason ? ` · <span class="crt-warn">${escapeHtml(t('audit.rejected', { reason: securityReasonLabel(event.rejectReason) }))}</span>` : ''}</span>
  </li>`;
}

function populateAuditFilters() {
  const deviceSelect = $('#audit-filter-device');
  const nsSelect = $('#audit-filter-namespace');
  if (deviceSelect.dataset.populated !== '1') {
    const ids = new Set();
    for (const d of state.devices) ids.add(d.deviceId);
    for (const e of state.policy) { ids.add(e.issuer); ids.add(e.subject); }
    for (const id of [...ids].filter(Boolean).sort()) {
      const option = document.createElement('option');
      option.value = id;
      option.textContent = id;
      deviceSelect.append(option);
    }
    deviceSelect.dataset.populated = '1';
  }
  if (nsSelect.dataset.populated !== '1') {
    for (const ns of allNamespaceNames()) {
      const option = document.createElement('option');
      option.value = ns;
      option.textContent = ns;
      nsSelect.append(option);
    }
    nsSelect.dataset.populated = '1';
  }
}

function actionLabel(type) {
  if (type === 'namespace_subscription') return t('audit.type.subscription');
  if (type === 'namespace_declare') return t('audit.type.declare');
  if (type === 'device_revoke') return t('audit.type.deviceRevoke');
  if (type === 'device_restore') return t('audit.type.deviceRestore');
  if (type === 'namespace_handoff') return t('audit.type.handoff');
  if (type === 'security_tier') return t('audit.type.securityTier');
  if (type === 'security_approval') return t('audit.type.securityApproval');
  if (type === 'security_recovery') return t('audit.type.securityRecovery');
  if (type === 'security_totp') return t('audit.type.securityTotp');
  return type;
}

function describeEvent(event) {
  const cosign = event.cosignApprover
    ? t('audit.event.cosign', { approver: `<b>${escapeHtml(event.cosignApprover)}</b>` })
    : '';
  const recoveryCode = event.breakGlassKeyId
    ? t('audit.event.recoveryCode', { keyId: escapeHtml(String(event.breakGlassKeyId).slice(0, 8)) })
    : '';
  const invalid = event.valid ? '' : t('audit.event.invalid');
  if (event.type === 'namespace_subscription') {
    const ns = `<span class="ns-chip" style="background:${namespaceColor(event.namespace ?? 'default')}">${escapeHtml(event.namespace ?? 'default')}</span>`;
    const actor = escapeHtml(event.issuer === event.subject ? t('common.self') : event.subject);
    return t('audit.event.subscription', {
      actor: `<b>${actor}</b>`,
      verb: event.active === false ? t('audit.event.unsubscribe') : t('audit.event.subscribe'),
      namespace: ns,
      extra: `${cosign}${invalid}`,
    });
  }
  if (event.type === 'namespace_declare') {
    const ns = `<span class="ns-chip" style="background:${namespaceColor(event.namespace ?? 'default')}">${escapeHtml(event.namespace ?? 'default')}</span>`;
    return t('audit.event.declare', { issuer: `<b>${escapeHtml(event.issuer)}</b>`, namespace: ns });
  }
  if (event.type === 'device_restore') {
    return t('audit.event.restore', {
      issuer: `<b>${escapeHtml(event.issuer)}</b>`,
      subject: `<b>${escapeHtml(event.subject)}</b>`,
      extra: `${cosign}${recoveryCode}${invalid}`,
    });
  }
  if (event.type === 'device_revoke') {
    return t('audit.event.revoke', {
      issuer: `<b>${escapeHtml(event.issuer)}</b>`,
      subject: `<b>${escapeHtml(event.subject)}</b>`,
      extra: `${cosign}${recoveryCode}${invalid}`,
    });
  }
  if (event.type === 'security_tier') {
    const from = event.fromLevel ? securityLevelLabel(event.fromLevel) : '—';
    const to = securityLevelLabel(event.level);
    return t('audit.event.tier', {
      issuer: `<b>${escapeHtml(event.issuer)}</b>`,
      from: `<b>${escapeHtml(from)} → ${escapeHtml(to)}</b>`,
      extra: `${cosign}${recoveryCode}`,
    });
  }
  if (event.type === 'security_approval') {
    const decision = event.decision === 'approve'
      ? t('audit.event.decision.approve')
      : event.decision === 'deny' ? t('audit.event.decision.deny') : t('audit.event.decision.request');
    const pair = event.pairingCode ? t('audit.event.pairing', { code: escapeHtml(event.pairingCode) }) : '';
    const op = escapeHtml(securityOpText(event));
    if (event.decision === 'deny') {
      return t('audit.event.approvalDeny', { op, pair });
    }
    if (event.decision === 'approve') {
      return t('audit.event.approvalApprove', {
        issuer: `<b>${escapeHtml(event.issuer)}</b>`,
        decision,
        op: `<b>${op}</b>`,
        pair,
      });
    }
    return t('audit.event.approvalRequest', {
      initiator: `<b>${escapeHtml(event.initiator)}</b>`,
      op: `<b>${op}</b>`,
      pair,
      expires: event.expiresAt ? t('audit.event.expires', { time: escapeHtml(formatTime(event.expiresAt)) }) : '',
    });
  }
  if (event.type === 'security_recovery') {
    const extra = `${event.breakGlassKeyId ? t('audit.event.oldCode', { keyId: escapeHtml(String(event.breakGlassKeyId).slice(0, 8)) }) : ''}${cosign ? t('audit.event.cosignPlain', { approver: escapeHtml(event.cosignApprover) }) : ''}`;
    const keyId = escapeHtml(String(event.keyId ?? '').slice(0, 8));
    return event.mode === 'rotate'
      ? t('audit.event.recoveryRotate', { keyId, extra })
      : t('audit.event.recoveryRegister', { keyId, extra });
  }
  if (event.type === 'security_totp') {
    const device = `<b>${escapeHtml(event.device ?? event.issuer)}</b>`;
    const fingerprint = escapeHtml(event.fingerprint ?? '—');
    return /show/i.test(String(event.note ?? ''))
      ? t('audit.event.totpShow', { device, fingerprint })
      : t('audit.event.totpImport', { device, fingerprint });
  }
  if (event.type === 'namespace_handoff') {
    const ns = `<span class="ns-chip" style="background:${namespaceColor(event.namespace ?? 'default')}">${escapeHtml(event.namespace ?? 'default')}</span>`;
    return t('audit.event.handoff', {
      issuer: `<b>${escapeHtml(event.issuer)}</b>`,
      namespace: ns,
      subject: `<b>${escapeHtml(event.subject ?? '—')}</b>`,
      forced: event.forced ? ' · forced' : '',
      count: event.pendingCount ?? 0,
    });
  }
  return '';
}

let lastCardSignature = null;

/** C2：某设备的当前连接路径（只读；来自 settings.peers.paths，按 deviceId / 地址匹配）。 */
function peerPathFor(device) {
  const paths = state.settings?.peers?.paths ?? [];
  if (paths.length === 0) return null;
  const peerId = device.peerId;
  return paths.find((p) => p.key === device.deviceId)
    ?? (peerId ? paths.find((p) => typeof p.address === 'string' && p.address.includes(peerId)) : null)
    ?? (device.addrs ?? [])
      .map((addr) => paths.find((p) => p.address === addr))
      .find(Boolean)
    ?? null;
}

// ---------- P3 · 收敛健康（只读；状态来自 /admin/api/devices.convergence） ----------

const CONVERGENCE_STATE_META = {
  ok: { key: 'convergence.state.ok', text: '已收敛', cls: 'crt-tag-ok' },
  stalled: { key: 'convergence.state.stalled', text: '停滞', cls: 'crt-tag-error' },
  diverged: { key: 'convergence.state.diverged', text: '未收敛', cls: 'crt-tag-error' },
  unverifiable: { key: 'convergence.state.unverifiable', text: '未对账', cls: 'crt-tag-warn' },
  syncing: { key: 'convergence.state.syncing', text: '同步中', cls: 'crt-tag-warn' },
  offline: { key: 'convergence.state.offline', text: '未连接', cls: 'is-off' },
};

function convergenceStateMeta(state) {
  const meta = CONVERGENCE_STATE_META[state];
  if (!meta) return { text: String(state ?? '—'), cls: 'is-off' };
  return { text: t.has(meta.key) ? t(meta.key) : meta.text, cls: meta.cls };
}

function fmtClock(at) {
  const d = new Date(at);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/** P3：收敛原因 → 人话（与 src/sync/convergence.ts 的 reason code 对齐；只读展示） */
function convergenceReasonText(reason) {
  const domains = Array.isArray(reason?.domains) ? reason.domains.join(t('common.listSeparator')) : '';
  switch (reason?.code) {
    case 'fingerprint-mismatch':
      return reason.detail === '策略视图指纹不一致'
        ? t('convergence.reason.fingerprintPolicy')
        : t('convergence.reason.fingerprintDomains', { domains: domains || t('convergence.reason.shared') });
    case 'session-failures': return t('convergence.reason.sessionFailures', { count: reason.count ?? '' });
    case 'no-ack-progress': return t('convergence.reason.noAckProgress');
    case 'backlog-mismatch': return t('convergence.reason.backlogMismatch', { count: reason.count ?? 0 });
    case 'keying-drop': return t('convergence.reason.keyingDrop');
    case 'keying-drops': return t('convergence.reason.keyingDrops', { count: reason.count ?? '' });
    case 'probe-ineffective': return t('convergence.reason.probeIneffective');
    case 'peer-claims-ahead': return t('convergence.reason.peerClaimsAhead');
    case 'peer-state-loss': return t('convergence.reason.peerStateLoss', { count: reason.count ?? '' });
    case 'unknown-event-types': return t('convergence.reason.unknownEventTypes', { count: reason.count ?? '' });
    case 'no-fingerprints': return t('convergence.reason.noFingerprints');
    case 'awaiting-session': return t('convergence.reason.awaitingSession');
    case 'expected-yet-unverifiable': return t('convergence.reason.expectedYetUnverifiable', {
      domains: domains ? t('convergence.reason.domainsQuoted', { domains }) : '',
    });
    default: return String(reason?.code ?? '');
  }
}

function convergencePrimaryText(conv) {
  const reason = (conv?.reasons ?? []).find((r) => r && r.code !== 'awaiting-session');
  return reason ? convergenceReasonText(reason) : '';
}

/** 设备卡（对端）：状态 chip 一行 + 至多两条人话原因（只读；不设第二套开关） */
function convergenceChipRows(conv, shortTimeFn) {
  const meta = convergenceStateMeta(conv?.state);
  const when = conv?.state === 'ok' && conv.lastConvergedAt
    ? `<span class="muted" style="margin-left:6px">${escapeHtml(t('convergence.chipReconciled', { time: shortTimeFn(conv.lastConvergedAt) }))}</span>`
    : '';
  const rows = [`<li><span class="crt-tag ${meta.cls}">${meta.text}</span>${when}</li>`];
  for (const reason of (conv?.reasons ?? []).slice(0, 2)) {
    rows.push(`<li><span class="muted">${escapeHtml(convergenceReasonText(reason))}</span></li>`);
  }
  return rows.join('');
}

function renderDeviceCard() {
  const asideEl = document.querySelector('.aside');
  // 走查修复（用户指认：卡片「分区」区在首次轮询补全文案 → 内容变高 → 贴底抽屉顶边瞬跳）：
  // 内容重渲染前后测高，高度有变化则用 FLIP 平滑掉（reduced-motion 跳过）
  const hBefore = asideEl ? asideEl.getBoundingClientRect().height : 0;
  const cardEl = $('#device-card');
  const empty = $('#device-card-empty');
  const body = $('#device-card-body');
  if (state.locked) {
    // P6A：锁定态整张设备卡退场（不展示占位卡/假设备数据）；星图 ghost 地球仪承担唯一本机表达。
    if (asideEl) {
      asideEl.hidden = true;
      asideEl.classList.remove('is-locked', 'is-open');
    }
    cardEl?.classList.remove('is-disabled');
    cardEl?.removeAttribute('aria-disabled');
    empty.hidden = false;
    empty.textContent = t('deviceCard.emptyLocked');
    body.hidden = true;
    body.innerHTML = '';
    lastCardSignature = null;
    return;
  }
  if (asideEl) asideEl.hidden = false;
  asideEl?.classList.remove('is-locked');
  cardEl?.classList.remove('is-disabled');
  cardEl?.removeAttribute('aria-disabled');
  empty.textContent = t('deviceCard.empty');
  if (asideEl) asideEl.classList.toggle('is-open', Boolean(state.selected) && state.view === 'map');
  if (!state.selected) {
    empty.hidden = false;
    body.hidden = true;
    lastCardSignature = null;
    return;
  }
  empty.hidden = true;
  body.hidden = false;
  const device = state.devices.find((d) => d.deviceId === state.selected.deviceId) ?? state.selected;
  const isSelf = device.deviceId === state.overview?.device?.deviceId;
  const status = isSelf
    ? { text: `${ICONS.online} ${t('deviceCard.status.self')}`, cls: 'is-ok' }
    : device.blocked
      ? { text: `${ICONS.revoked} ${t('deviceCard.status.blocked')}`, cls: 'is-danger' }
      : device.online
        ? { text: `${ICONS.online} ${t('deviceCard.status.online')}`, cls: 'is-ok' }
        : { text: `${ICONS.offline} ${t('deviceCard.status.offline')}`, cls: 'is-off' };
  const shortTime = (at) => {
    const d = new Date(at);
    const p2 = (n) => String(n).padStart(2, '0');
    return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  };
  const metaParts = [];
  if (!isSelf && device.pendingEventCount) metaParts.push(t('deviceCard.meta.pending', { count: device.pendingEventCount }));
  if (!isSelf && device.lastSyncAt) metaParts.push(t('deviceCard.meta.lastSync', { time: shortTime(device.lastSyncAt) }));
  // C2：连接路径（只读；核心地址簿 → settings.peers.paths）
  const pathInfo = isSelf ? null : peerPathFor(device);
  const pathLabel = escapeHtml(t('deviceCard.path.key'));
  const pathRow = isSelf
    ? `<li class="path-row"><span class="path-key">${pathLabel}</span><span class="path-value">${escapeHtml(t('deviceCard.path.self'))}</span></li>`
    : pathInfo
      ? `<li class="path-row"><span class="path-key">${pathLabel}</span><span class="path-value">${pathInfo.connected
          ? `<span class="path-kind path-kind-${escapeHtml(String(pathInfo.kind ?? 'unknown'))}">${escapeHtml(String(pathInfo.kind ?? t('common.unknown')))}</span> <code>${escapeHtml(String(pathInfo.address ?? '—'))}</code> <span class="muted">${pathInfo.since ? escapeHtml(t('deviceCard.path.since', { time: shortTime(pathInfo.since) })) : ''}</span>`
          : `<span class="muted">${escapeHtml(t('common.notConnected'))}</span>${pathInfo.lastError ? ` <span class="crt-warn">⚠ ${escapeHtml(String(pathInfo.lastError))}</span>` : ''}`}</span></li>`
      : `<li class="path-row"><span class="path-key">${pathLabel}</span><span class="path-value muted">${escapeHtml(t('deviceCard.path.unavailable'))}</span></li>`;

  const allNamespaces = allNamespaceNames();
  const writes = state.features.writes && !MOCK;
  const selfRow0 = state.devices.find((d) => d.deviceId === state.overview?.device?.deviceId);
  // 轮询每 3s 触发 render；内容未变时跳过重渲染，避免冲掉「更多操作」展开态与点击
  const cardSignature = JSON.stringify([
    getLocale(),
    device.deviceId, device.name ?? null, device.online, device.blocked, device.pendingEventCount ?? null,
    device.lastSyncAt ?? null, device.subscriptions ?? [], device.sharesWithMe ?? [],
    isSelf, writes,
    state.security?.level ?? 'low',
    state.settings?.sync?.subscriptions ?? [], state.settings?.fleet?.namespace ?? null,
    allNamespaces,
    (selfRow0?.subscriptions ?? []),
    (state.namespaces ?? []).map((n) => [n.namespace, n.subscribed]),
    device.convergence ?? null,
  ]);
  if (cardSignature === lastCardSignature) return;
  lastCardSignature = cardSignature;

  const nsList = state.namespaces ?? [];
  // 订阅声明：优先运行期 settings.sync.subscriptions（空 = 全部）
  const subsDeclared = state.settings?.sync?.subscriptions ?? null;
  const effectiveSubs = subsDeclared ?? (nsList.some((n) => !n.subscribed) ? nsList.filter((n) => n.subscribed).map((n) => n.namespace) : []);
  const subscribedTo = (ns) => effectiveSubs.length === 0 || effectiveSubs.includes(ns);
  const nsRecord = new Map(nsList.map((n) => [n.namespace, n]));
  const iFollow = (ns) => (nsRecord.has(ns) ? nsRecord.get(ns).subscribed : subscribedTo(ns));

  // 本机：我订阅的记忆域（只读；调整订阅的唯一入口在「记忆共享」）
  const followRows = allNamespaces.length === 0
    ? `<li class="muted">${escapeHtml(t('deviceCard.follow.none'))}</li>`
    : allNamespaces.map((ns) => `<li>
        <span><span class="ns-chip" style="background:${namespaceColor(ns)}">${escapeHtml(ns)}</span>
          <span class="muted" style="margin-left:6px">${escapeHtml(iFollow(ns) ? t('domains.subscribed') : t('domains.unsubscribed'))}</span></span>
      </li>`).join('');

  // 对端：它订阅的记忆域（对端自声明，只读）
  const peerFollowRows = (device.subscriptions ?? []).length
    ? device.subscriptions.map((ns) => `<li>
        <span><span class="ns-chip" style="background:${namespaceColor(ns)}">${escapeHtml(ns)}</span>
          <span class="muted" style="margin-left:6px">${escapeHtml(t('domains.subscribed'))}</span></span>
      </li>`).join('')
    : `<li class="muted">${escapeHtml(t('deviceCard.peerFollow.none'))}</li>`;

  // 对端：订阅交集 = 双方都能读写的域
  const peerFollowSet = new Set(device.subscriptions ?? []);
  const domains = [...new Set([...allNamespaces, ...peerFollowSet])].sort();
  const interop = domains.map((ns) => {
    const peerIn = peerFollowSet.has(ns);
    const mineIn = iFollow(ns);
    const noContent = !allNamespaces.includes(ns);
    let fact = '';
    if (peerIn && mineIn) fact = t('deviceCard.interop.both');
    else if (peerIn) fact = t('deviceCard.interop.peerOnly');
    else if (mineIn) fact = t('deviceCard.interop.mineOnly');
    if (fact && noContent) fact += t('deviceCard.interop.noContent');
    return { ns, fact };
  });
  const visibleInterop = interop.filter((row) => row.fact !== '');
  const hiddenCount = interop.length - visibleInterop.length;
  const interopRows = (visibleInterop.length > 0
    ? visibleInterop.map((row) => `<li>
        <span><span class="ns-chip" style="background:${namespaceColor(row.ns)}">${escapeHtml(row.ns)}</span>
          <span class="muted" style="margin-left:6px">${escapeHtml(row.fact)}</span></span>
      </li>`).join('')
    : `<li class="muted">${escapeHtml(t('deviceCard.interop.none'))}</li>`)
    + (hiddenCount > 0 ? `<li class="muted">${escapeHtml(t('deviceCard.interop.hidden', { count: hiddenCount }))}</li>` : '');

  // S3 · 移出分级（SPEC §5.2 v1.1）：low 维持「更多操作」折叠（防误触）；
  // medium/high 提级为一等动作（与同步/断开同排，危险样式），门槛由动态码/会签提供。
  const secLevel = state.security?.level ?? 'low';
  const elevatedKick = secLevel === 'medium' || secLevel === 'high';
  const kickButton = `<button class="btn btn-small btn-crt btn-crt-danger" data-action="revoke-device" ${writes ? '' : 'disabled'}>${escapeHtml(t('deviceCard.action.kick'))}</button>`;
  const restoreButton = `<button class="btn btn-small btn-crt" data-action="restore-device" ${writes ? '' : 'disabled'}>${escapeHtml(t('deviceCard.action.restore'))}</button>`;
  const primaryDanger = device.blocked ? restoreButton : kickButton;
  const actions = isSelf ? '' : `
    <div class="card-actions">
      <button class="btn btn-small btn-crt" data-action="sync" ${writes && device.online ? '' : 'disabled'}>${escapeHtml(t('deviceCard.action.sync'))}</button>
      ${device.online
        ? `<button class="btn btn-small btn-crt" data-action="disconnect" ${writes ? '' : 'disabled'}>${escapeHtml(t('deviceCard.action.disconnect'))}</button>`
        : `<button class="btn btn-small btn-crt" data-action="connect" ${writes ? '' : 'disabled'}>${escapeHtml(t('deviceCard.action.connect'))}</button>`}
      ${device.blocked || elevatedKick ? primaryDanger : ''}
    </div>
    ${device.blocked
      ? `<p class="card-help muted">${escapeHtml(t('deviceCard.help.blocked'))}</p>`
      : elevatedKick
        ? `<p class="card-help muted">${escapeHtml(t('deviceCard.help.elevated', {
          gate: secLevel === 'high' ? t('deviceCard.help.gateHigh') : t('deviceCard.help.gateMedium'),
        }))}</p>`
        : ''}
    <details class="card-advanced">
      <summary>${escapeHtml(t('deviceCard.more'))}</summary>
      <div class="card-actions">
        ${device.online ? '' : `<button class="btn btn-small btn-crt" data-action="manual-connect" ${writes ? '' : 'disabled'}>${escapeHtml(t('deviceCard.action.manualConnect'))}</button>`}
        <button class="btn btn-small btn-crt" data-action="reset-watermarks" ${writes ? '' : 'disabled'}>${escapeHtml(t('deviceCard.action.resetWatermarks'))}</button>
        ${device.blocked || elevatedKick ? '' : primaryDanger}
      </div>
    </details>
    ${writes ? '' : `<p class="muted" style="margin-top:10px">${escapeHtml(t('deviceCard.readOnly'))}</p>`}`;

  const advancedOpen = body.querySelector('.card-advanced')?.open === true;
  const conv = isSelf ? null : device.convergence ?? null;
  body.innerHTML = `
    <div class="card-identity">
      ${device.name ? `<span class="card-name">${escapeHtml(device.name)}</span>` : ''}
      <span class="card-id"><span class="dev-led ${status.cls}" aria-hidden="true"></span>${escapeHtml(device.deviceId)}</span>
      <span class="crt-tag card-status ${status.cls}">${escapeHtml(status.text)}</span>
    </div>
    ${metaParts.length > 0 ? `<p class="card-meta muted">${escapeHtml(metaParts.join(' · '))}</p>` : '<p class="card-meta muted"></p>'}
    <ul class="path-list" aria-label="${escapeHtml(t('deviceCard.path.aria'))}">${pathRow}</ul>
    ${conv ? `
    <h3>${escapeHtml(t('deviceCard.syncHealth.title'))} <span class="h3-note">${escapeHtml(t('deviceCard.syncHealth.note'))}</span></h3>
    <ul class="chip-list">${convergenceChipRows(conv, shortTime)}</ul>
    ` : ''}
    ${isSelf ? `
    <h3>${escapeHtml(t('deviceCard.mine.title'))} <span class="h3-note">${escapeHtml(t('deviceCard.mine.note'))}</span></h3>
    <p class="card-help muted">${escapeHtml(t('deviceCard.mine.help'))}</p>
    <ul class="chip-list">${followRows}</ul>
    <div class="card-actions"><button class="btn btn-small btn-crt" type="button" data-action="goto-domains">${escapeHtml(t('deviceCard.mine.goto'))}</button></div>
    ` : `
    <h3>${escapeHtml(t('deviceCard.peer.title'))} <span class="h3-note">${escapeHtml(t('deviceCard.peer.note'))}</span></h3>
    <ul class="chip-list">${peerFollowRows}</ul>
    <h3>${escapeHtml(t('deviceCard.interop.title'))} <span class="h3-note">${escapeHtml(t('deviceCard.interop.note'))}</span></h3>
    <ul class="chip-list">${interopRows}</ul>
    `}
    ${actions}
  `;

  const advancedEl = body.querySelector('.card-advanced');
  if (advancedEl && advancedOpen) advancedEl.open = true;
  body.querySelectorAll('[data-action]').forEach((button) => {
    button.addEventListener('click', () => handleDeviceAction(button.dataset.action, device));
  });

  // 高度收口：内容/文案变化导致的高度差 → 220ms 平滑过渡（否则贴底抽屉顶边瞬跳）
  if (asideEl && asideEl.classList.contains('is-open') && !window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
    const hAfter = asideEl.getBoundingClientRect().height;
    if (Math.abs(hAfter - hBefore) > 1) {
      asideEl.animate(
        [{ height: `${hBefore}px` }, { height: `${hAfter}px` }],
        { duration: 220, easing: 'cubic-bezier(0.22, 0.8, 0.24, 1)' },
      );
    }
  }
}

// ---------- 交互 ----------

let hoveredRouteId = null;

stage.onHover = (node, x, y) => {
  const tooltip = $('#tooltip');
  if (state.locked) {
    // 锁定态不展示任何设备/记忆悬浮数据（ghost 地球仪只表达「本机未初始化」）。
    hoveredRouteId = null;
    stage.setRoutes([]);
    tooltip.hidden = true;
    return;
  }
  if (!node) {
    hoveredRouteId = null;
    stage.setRoutes([]);
    tooltip.hidden = true;
    return;
  }
  if (hoveredRouteId !== node.id) {
    hoveredRouteId = node.id;
    syncHoverRoutes(node);
  }
  const device = state.devices.find((d) => d.deviceId === node.id);
  const taskNamespace = resolveTaskNamespace(state.settings);
  const taskSummary = summarizeHoverRoutes(stage.routes);
  tooltip.hidden = false;
  tooltip.style.left = `${Math.min(x + 14, stage.width - 290)}px`;
  tooltip.style.top = `${Math.min(y + 14, Math.max(0, stage.height - 150))}px`;
  tooltip.innerHTML = `
    <div class="tt-title">${escapeHtml(node.self ? t('common.self') : node.id)}</div>
    <div class="tt-row">${escapeHtml(node.blocked ? t('tooltip.removed') : node.online ? t('tooltip.connected') : t('common.notConnected'))}</div>
    <div class="tt-row">${escapeHtml(t('tooltip.task.summary', {
      namespace: taskNamespace,
      reachable: taskSummary.reachableTargets,
      blocked: taskSummary.blockedTargets,
    }))}</div>
    ${device && (device.sharesWithMe ?? []).length
      ? `<div class="tt-row">${escapeHtml(t('tooltip.shared', { namespaces: (device.sharesWithMe ?? []).join(', ') || '—' }))}</div>`
      : ''}
  `;
};

stage.onSelect = (node) => {
  // 选中/取消时收起悬浮提示（避免被设备卡擦写边缘切断），移动鼠标后会重新出现
  $('#tooltip').hidden = true;
  if (state.locked) {
    // 锁定态星图仍可交互（探索感），但点星星/空白统一提示先初始化。
    showLockedToast();
    return;
  }
  if (!node) {
    // 点击星图空白 → 取消选中，设备卡（绿色显示框）收起
    if (!state.selected) return;
    state.selected = null;
    const url = new URL(location.href);
    url.searchParams.delete('select');
    history.replaceState(null, '', url);
    renderStageScene();
    renderDeviceCard();
    stage.redraw();
    return;
  }
  const device = state.devices.find((d) => d.deviceId === node.id);
  state.selected = device ?? {
    deviceId: node.id,
    online: node.online,
    blocked: node.blocked,
    subscriptions: [],
    sharesWithMe: [],
    pendingEventCount: null,
  };
  renderStageScene();
  renderDeviceCard();
  stage.redraw();
};

// 选中节点的军事扫描仪准星 + 绿色虚线荧光条（星体 → 设备卡左边框）
const reticleState = { id: null, lockAt: 0 };
stage.onOverlay = (ctx) => {
  if (!state.selected || state.view !== 'map') return;
  const asideEl = document.querySelector('.aside');
  const cardEl = $('#device-card');
  if (!asideEl || !cardEl || !asideEl.classList.contains('is-open')) return;
  const node = stage.screen?.get(state.selected.deviceId);
  if (!node) return;
  const time = performance.now() / 1000;
  if (reticleState.id !== state.selected.deviceId) {
    reticleState.id = state.selected.deviceId;
    reticleState.lockAt = time;
  }
  const elapsed = time - reticleState.lockAt;
  const r = node.r ?? 8;
  // 锁定收缩：准星从远处收拢到星体（0.55s），到位后轻微呼吸
  const lockT = Math.min(1, elapsed / 0.40); // 仪器抽屉 v2：锁定提速（0.55→0.40）
  const ease = 1 - Math.pow(1 - lockT, 3);
  const focus = r * 2.6 * (1 + (1 - ease) * 1.1);
  const alpha = (0.32 + 0.48 * ease) * (0.85 + 0.15 * Math.sin(time * 2.4));

  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  // 中心磷光晕
  const bloom = ctx.createRadialGradient(node.x, node.y, r * 0.4, node.x, node.y, focus * 1.7);
  bloom.addColorStop(0, `rgba(80, 255, 170, ${(0.10 * ease).toFixed(3)})`);
  bloom.addColorStop(1, 'rgba(80, 255, 170, 0)');
  ctx.fillStyle = bloom;
  ctx.beginPath();
  ctx.arc(node.x, node.y, focus * 1.7, 0, Math.PI * 2);
  ctx.fill();

  const rot = time * 0.85;
  const gap = Math.PI / 4.5;
  // 外锁定环（旋转双弧）——发光用「宽淡描边」替代 shadowBlur（Intel 核显上模糊描边是慢路径）
  ctx.lineWidth = 3;
  ctx.strokeStyle = `rgba(120, 255, 185, ${(alpha * 0.22).toFixed(3)})`;
  ctx.beginPath();
  ctx.arc(node.x, node.y, focus, rot, rot + Math.PI - gap);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(node.x, node.y, focus, rot + Math.PI, rot + 2 * Math.PI - gap);
  ctx.stroke();
  ctx.lineWidth = 1;
  ctx.strokeStyle = `rgba(120, 255, 185, ${alpha.toFixed(3)})`;
  ctx.beginPath();
  ctx.arc(node.x, node.y, focus, rot, rot + Math.PI - gap);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(node.x, node.y, focus, rot + Math.PI, rot + 2 * Math.PI - gap);
  ctx.stroke();
  // 内虚环（反向旋转）
  ctx.setLineDash([3, 5]);
  ctx.lineDashOffset = time * 9;
  ctx.globalAlpha = 0.7;
  ctx.beginPath();
  ctx.arc(node.x, node.y, r * 1.45, -time * 1.2, -time * 1.2 + Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
  // 雷达扫线
  const ray = rot + Math.PI * 0.75;
  ctx.globalAlpha = 0.5;
  ctx.beginPath();
  ctx.moveTo(node.x + Math.cos(ray) * focus * 0.35, node.y + Math.sin(ray) * focus * 0.35);
  ctx.lineTo(node.x + Math.cos(ray) * focus, node.y + Math.sin(ray) * focus);
  ctx.stroke();
  ctx.globalAlpha = 1;
  // 四角括线
  const tick = Math.max(5, focus * 0.34);
  ctx.lineWidth = 1.6;
  for (const [sx, sy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
    const cx = node.x + sx * focus;
    const cy = node.y + sy * focus;
    ctx.beginPath();
    ctx.moveTo(cx - sx * tick, cy);
    ctx.lineTo(cx, cy);
    ctx.lineTo(cx, cy - sy * tick);
    ctx.stroke();
  }
  // 锁定脉冲环
  if (elapsed < 0.85) {
    const ping = elapsed / 0.85;
    ctx.globalAlpha = 0.55 * (1 - ping);
    ctx.beginPath();
    ctx.arc(node.x, node.y, r + ping * r * 3.4, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 1;
  }
  ctx.restore();

  // 连线：准星边缘 → 折点 → 面板左上角（渐次绘制；到达后角端闪点）
  const LINK_START = 0.06;
  const LINK_DUR = 0.26;
  const LINK_DONE = LINK_START + LINK_DUR;
  const drawT = Math.min(1, Math.max(0, (elapsed - LINK_START) / LINK_DUR));
  const drawEase = 1 - Math.pow(1 - drawT, 2);
  const canvasRect = stage.canvas.getBoundingClientRect();
  const cardRect = cardEl.getBoundingClientRect();
  const cornerX = cardRect.left - canvasRect.left;
  const cornerY = cardRect.top - canvasRect.top + 1;
  const bendX = cornerX - 56;
  const routed = node.x < bendX - 8;
  const firstX = routed ? bendX : cornerX;
  const dx = firstX - node.x;
  const dy = cornerY - node.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const sx = node.x + ux * (focus + 4);
  const sy = node.y + uy * (focus + 4);
  const pts = routed
    ? [{ x: sx, y: sy }, { x: bendX, y: cornerY }, { x: cornerX, y: cornerY }]
    : [{ x: sx, y: sy }, { x: cornerX, y: cornerY }];
  const segs = [];
  let total = 0;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const segLen = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
    segs.push({ a: pts[i], b: pts[i + 1], len: segLen });
    total += segLen;
  }
  const trace = () => {
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    let remaining = total * drawEase;
    for (const seg of segs) {
      if (remaining <= 0) break;
      const t = Math.min(1, remaining / seg.len);
      ctx.lineTo(seg.a.x + (seg.b.x - seg.a.x) * t, seg.a.y + (seg.b.y - seg.a.y) * t);
      remaining -= seg.len;
    }
    ctx.stroke();
  };

  if (drawT > 0) {
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.setLineDash([4, 4]);
    // 发光 = 三档无模糊描边（shadowBlur 在核显上是慢路径）
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = 'rgba(70, 255, 160, 0.10)';
    trace();
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(110, 255, 175, 0.20)';
    trace();
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(150, 255, 200, 0.85)';
    trace();
    ctx.restore();

    // 折点节点
    if (routed && drawEase * total > Math.hypot(bendX - sx, cornerY - sy)) {
      ctx.save();
      const bendHalo = ctx.createRadialGradient(bendX, cornerY, 0, bendX, cornerY, 7);
      bendHalo.addColorStop(0, 'rgba(80, 255, 170, 0.5)');
      bendHalo.addColorStop(1, 'rgba(80, 255, 170, 0)');
      ctx.fillStyle = bendHalo;
      ctx.beginPath();
      ctx.arc(bendX, cornerY, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = 'rgba(160, 255, 205, 0.95)';
      ctx.beginPath();
      ctx.arc(bendX, cornerY, 1.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
    // 角端接线端子 + 到位闪光
    if (drawT >= 1) {
      const arrive = elapsed - LINK_DONE;
      ctx.save();
      ctx.translate(cornerX, cornerY);
      const termHalo = ctx.createRadialGradient(0, 0, 0, 0, 0, 9);
      termHalo.addColorStop(0, 'rgba(80, 255, 170, 0.55)');
      termHalo.addColorStop(1, 'rgba(80, 255, 170, 0)');
      ctx.fillStyle = termHalo;
      ctx.beginPath();
      ctx.arc(0, 0, 9, 0, Math.PI * 2);
      ctx.fill();
      ctx.rotate(Math.PI / 4);
      ctx.fillStyle = 'rgba(160, 255, 205, 0.95)';
      ctx.fillRect(-2.8, -2.8, 5.6, 5.6);
      ctx.restore();
      if (arrive < 0.34) {
        const k = arrive / 0.34;
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        ctx.strokeStyle = `rgba(170, 255, 215, ${(0.85 * (1 - k)).toFixed(3)})`;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.arc(cornerX, cornerY, 3 + k * 22, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    }
    // 数据脉冲（一次性，仪器抽屉 v2）：光束就位后一枚光点沿路径滑入接口
    const PULSE_START = LINK_DONE + 0.02;
    const PULSE_DUR = 0.28;
    if (elapsed >= PULSE_START && elapsed <= PULSE_START + PULSE_DUR) {
      const ptP = (elapsed - PULSE_START) / PULSE_DUR;
      const pe = 1 - Math.pow(1 - ptP, 2);
      let distLeft = total * pe;
      let px = pts[0].x;
      let py = pts[0].y;
      for (const seg of segs) {
        if (distLeft <= seg.len) {
          const t2 = seg.len === 0 ? 0 : distLeft / seg.len;
          px = seg.a.x + (seg.b.x - seg.a.x) * t2;
          py = seg.a.y + (seg.b.y - seg.a.y) * t2;
          break;
        }
        distLeft -= seg.len;
        px = seg.b.x;
        py = seg.b.y;
      }
      const fade = Math.sin(Math.PI * Math.min(1, Math.max(0, ptP)));
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      const pulseHalo = ctx.createRadialGradient(px, py, 0, px, py, 10);
      pulseHalo.addColorStop(0, `rgba(140, 255, 200, ${(0.5 * fade).toFixed(3)})`);
      pulseHalo.addColorStop(1, 'rgba(140, 255, 200, 0)');
      ctx.fillStyle = pulseHalo;
      ctx.beginPath();
      ctx.arc(px, py, 10, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = `rgba(200, 255, 227, ${(0.9 * fade).toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(px, py, 2.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }
};

$('#view-nav').addEventListener('click', (event) => {
  const button = event.target.closest('.view-btn');
  if (!button) return;
  // P3：锁定态共享/记忆/审计禁用（aria-disabled + toast），星图始终可用。
  if (state.locked && button.dataset.view !== 'map') {
    showLockedToast();
    return;
  }
  setView(button.dataset.view);
});

function setView(view) {
  state.view = view;
  if (view !== 'runtime') stopRuntimeModelPolling();
  document.querySelectorAll('.view-btn').forEach((b) => {
    b.classList.toggle('is-active', b.dataset.view === view);
  });
  // 图例只属于星图视图：域/审计视图隐藏，避免遮挡卡片操作
  document.querySelector('.sidebar')?.classList.toggle('is-map', view === 'map');
  $('#domains-view').hidden = view !== 'domains';
  $('#audit-view').hidden = view !== 'audit';
  $('#memories-view').hidden = view !== 'memories';
  $('#runtime-view').hidden = view !== 'runtime';
  $('#stage').style.visibility = view === 'map' ? 'visible' : 'hidden';
  // 走查修复：顶部「守护」气泡 /「需要注意」卡只属星图——切出视图即时隐藏
  //（此前仅在 3s 轮询里更新，切走后要滞留最多一个轮询周期才消失）
  renderOverlays();
  const asideEl = document.querySelector('.aside');
  if (asideEl) asideEl.classList.toggle('is-open', view === 'map' && Boolean(state.selected));
  // 设备卡空壳处理：面板视图（记忆共享/审计/记忆）整体隐藏右栏，窄屏不再占底部一行
  document.querySelector('.layout')?.classList.toggle('is-panel-view', view !== 'map');
  if (view === 'runtime') {
    void ensureRuntimeData({ force: true }).then(() => renderRuntime());
  }
  syncStageActivity();
}

// F-PERF-1：星图动画只在「星图视图且页面可见」时持有 rAF；其余一律挂起
function syncStageActivity() {
  stage.setPaused(document.hidden === true || state.view !== 'map');
}

document.addEventListener('visibilitychange', () => {
  syncStageActivity();
  if (document.hidden === true) {
    // 隐藏时断开 SSE 并停掉模型安装轮询（任务在服务端继续，回来后再续上）
    stopRuntimeModelPolling();
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    return;
  }
  // 回到前台：重连 SSE 并立即补一次刷新（隐藏期间轮询与 SSE 脉冲均被闸门拦下）
  startEvents();
  scheduleRefresh();
  if (runtimeModelJobActive(state.runtime.modelJob) && runtimeModelPollingWanted()) {
    void ensureRuntimeData({ force: true }).then(() => patchRuntimeModelList());
  }
});

$('#audit-filter-action').addEventListener('change', renderAudit);
$('#audit-filter-device').addEventListener('change', renderAudit);
$('#audit-filter-namespace').addEventListener('change', renderAudit);
$('#audit-filter-time')?.addEventListener('change', renderAudit);
$('#audit-list')?.addEventListener('click', (event) => {
  const button = event.target.closest('[data-copy-id]');
  if (button) void copyText(button.dataset.copyId, button);
});

$('#mem-filter-archived')?.addEventListener('change', (event) => {
  state.memoryFilters.archived = event.target.checked;
  void refresh();
});
$('#mem-filter-deleted')?.addEventListener('change', (event) => {
  state.memoryFilters.deleted = event.target.checked;
  void refresh();
});
$('#mem-filter-namespace')?.addEventListener('change', (event) => {
  state.memoryFilters.namespace = event.target.value;
  void refresh();
});
$('#mem-refresh')?.addEventListener('click', () => { void refresh(); });
$('#memories-list')?.addEventListener('click', (event) => {
  const button = event.target.closest('[data-mem-action]');
  if (!button) return;
  void memAction(button.dataset.memId, button.dataset.memAction);
});

// 0.3 · 记忆运行时视图：启用开关、时间线、轨迹详情、反馈
$('#runtime-refresh')?.addEventListener('click', () => {
  void (async () => {
    state.runtime.loadedAt = 0;
    await ensureRuntimeData({ force: true });
    renderRuntime();
  })();
});
$('#runtime-policy-reset')?.addEventListener('click', () => {
  void resetInterventionPolicy();
});
$('#runtime-view')?.addEventListener('click', (event) => {
  const traceToggle = event.target.closest('[data-rt-trace]');
  if (traceToggle) {
    const id = traceToggle.dataset.rtTrace;
    state.runtime.traceOpen[id] = !state.runtime.traceOpen[id];
    if (state.runtime.traceOpen[id] && !state.runtime.traceDetails?.[id]) void loadRuntimeTrace(id);
    else renderRuntimeTraces();
    return;
  }
  const feedback = event.target.closest('[data-rt-trace-useful]');
  if (feedback) {
    void runtimeTraceFeedback(feedback.dataset.rtTraceUseful, feedback.dataset.useful === 'true');
  }
});

// UX-2「需要注意」浮卡：点击直达处理位（助手 → 设置·AI 助手；对端 → 设备卡）
$('#attention-card')?.addEventListener('click', (event) => {
  const item = event.target.closest('[data-attention-action]');
  if (!item) return;
  if (item.dataset.attentionAction === 'assistants') {
    $('#settings').hidden = false;
    renderSettings('assistants');
  } else if (item.dataset.attentionAction === 'security' || item.dataset.attentionAction === 'security-approvals') {
    $('#settings').hidden = false;
    renderSettings('common');
    setTimeout(() => {
      const slot = $('#settings-security-slot');
      if (!slot) return;
      const target = item.dataset.attentionAction === 'security-approvals'
        ? slot.querySelector('[data-security-pending]')
        : slot;
      (target ?? slot).scrollIntoView({ block: 'start', behavior: 'smooth' });
    }, 0);
  } else if (item.dataset.attentionAction === 'device') {
    const deviceId = item.dataset.attentionId?.replace(/^dev-/, '') ?? '';
    if (deviceId) { state.selected = state.devices.find((d) => d.deviceId === deviceId) ?? null; render(); }
  }
});

$('#audit-export').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(state.policy, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `mebular-policy-${Date.now()}.json`;
  link.click();
  URL.revokeObjectURL(url);
});

// ---------- 写操作（D2；features.writes 打开后可用） ----------

async function handleDeviceAction(action, device) {
  if (action === 'goto-domains') {
    setView('domains');
    return;
  }
  if (action === 'sync') {
    const self = state.overview?.device?.deviceId;
    // 手动同步 = 独立白色信使，不复用任务舰队视觉。
    if (self) stage.launchCourier(self, device.deviceId);
    await runWrite(`/admin/api/devices/${encodeURIComponent(device.deviceId)}/sync`, {}, t('deviceCard.toast.sync'));
  } else if (action === 'connect' || action === 'manual-connect') {
    // E1：网内传输修复（不改变入网信任与订阅）；Electron 无 window.prompt，统一走 App 内向导。
    openWizard({
      deviceId: device.deviceId,
      address: peerPathFor(device)?.address ?? '',
    });
  } else if (action === 'disconnect') {
    await runWrite(`/admin/api/devices/${encodeURIComponent(device.deviceId)}/disconnect`, {}, t('deviceCard.toast.disconnected'));
  } else if (action === 'reset-watermarks') {
    const ok = await confirmModal({
      title: t('deviceCard.reset.title'),
      body: t('deviceCard.reset.body', { device: device.deviceId }),
      confirmLabel: t('deviceCard.reset.confirm'),
    });
    if (ok) await runWrite(`/admin/api/devices/${encodeURIComponent(device.deviceId)}/reset-watermarks`, {}, t('deviceCard.reset.toast'));
  } else if (action === 'revoke-device') {
    await securityRevokeFlow(device);
  } else if (action === 'restore-device') {
    await securityRestoreFlow(device);
  }
}

async function runWrite(path, body, successMessage) {
  if (MOCK) {
    window.alert(t('common.mockReadOnly'));
    return;
  }
  try {
    const result = await api(path, { method: 'POST', body });
    await refresh();
    showToast(successMessage);
  } catch (error) {
    window.alert(t('common.operationFailed', { message: localizeError(error, 'errors.unknown') }));
  }
}

function showToast(message) {
  const banner = $('#banner');
  banner.hidden = false;
  banner.className = 'banner';
  banner.textContent = message;
  setTimeout(renderBanner, 2500);
}

/** P3：锁定态的统一 toast（星图/禁用导航/设备卡）。 */
function showLockedToast() {
  showToast(t('lock.toast'));
}

// ---------- 模态 ----------

let modalResolve = null;
function confirmModal({ title, body, confirmLabel }) {
  $('#modal-title').textContent = title;
  $('#modal-body').textContent = body;
  $('#modal-confirm').textContent = confirmLabel ?? t('common.confirm');
  $('#modal').hidden = false;
  return new Promise((resolve) => {
    modalResolve = resolve;
  });
}

function settleConfirmModal(result) {
  $('#modal').hidden = true;
  if (modalResolve) modalResolve(result);
  modalResolve = null;
}

// ---------- 轮 C：弹层统一关闭规范（点空白 ∧ Esc；所有弹层一处实现） ----------
// 规则（危险语义明确）：
//  - 确认弹层：Esc / 点空白 = 「取消」（resolve false），永不等于确认；
//  - 首次上手 provision：不可关闭（必须先建新或加入）；
//  - 连接向导：连接 / 生成令牌在途时不可关闭，其余可关；
//  - 其余弹层（设置 / 关于 / 邀请 / 交接）：可关；设置即时写盘，无「未保存草稿」。
function visibleModalElements() {
  return [...document.querySelectorAll('.modal')].filter((el) => !el.hidden);
}

function topmostModal() {
  const modals = visibleModalElements();
  return modals.length > 0 ? modals[modals.length - 1] : null;
}

function modalCanDismiss(el) {
  if (!el || el.id === 'provision') return false;
  if (el.dataset.modalStatic === 'true') return false;
  if (el.id === 'wizard' && wizardState.connection === 'connecting') return false;
  // E2-A2：加入忆云提交中不可关闭（避免用户以为取消、实际仍完成切换）
  if (el.id === 'cloud-join' && cloudJoinBusy) return false;
  // P3：首启新建/加入提交中不可关闭（避免同一进程内并发初始化）
  if ((el.id === 'onboard-create' || el.id === 'onboard-join') && onboardBusy) return false;
  // S3：恢复码一次性展示期间不可关闭（必须先回执「我已抄写」）
  if (el.id === 'security-action' && state.securityFlow?.blockClose === true) return false;
  return true;
}

function dismissModal(el) {
  if (!el || !modalCanDismiss(el)) return false;
  if (el.id === 'modal') { settleConfirmModal(false); return true; }
  if (el.id === 'wizard') { closeWizard(); return true; }
  if (el.id === 'security-action') { closeSecurityAction(); return true; }
  if (el.id === 'auth-token') { settleAuthToken(null); return true; }
  if (el.id === 'settings') { stopRuntimeModelPolling(); clearMobilePairing(); }
  el.hidden = true;
  if (el.id === 'handoff') {
    handoffNs = null;
    $('#handoff-result').hidden = true;
    $('#handoff-result').textContent = '';
  }
  if (el.id === 'invite') state.inviteToken = null;
  if (el.id === 'cloud-join') {
    state.cloudJoinInspect = null;
    state.cloudJoinResult = null;
    const input = $('#cloud-join-token');
    if (input) input.value = '';
  }
  return true;
}

// 点空白：按下与抬起都必须落在背板本身（防「弹层内按下、拖到外面松开」误关危险确认）。
let backdropPointerDownTarget = null;
document.addEventListener('pointerdown', (event) => { backdropPointerDownTarget = event.target; });
document.addEventListener('click', (event) => {
  const downTarget = backdropPointerDownTarget;
  backdropPointerDownTarget = null;
  if (downTarget !== event.target) return;
  if (!(event.target instanceof Element) || !event.target.classList.contains('modal')) return;
  if (topmostModal() !== event.target) return;
  dismissModal(event.target);
});

// Esc：只关最上层；in-progress 操作与引导态不响应（见 modalCanDismiss）。
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || event.defaultPrevented) return;
  const modal = topmostModal();
  if (!modal || !modalCanDismiss(modal)) return;
  event.preventDefault();
  dismissModal(modal);
});

// 弹层打开时锁住页面滚动；任何弹层 hidden 变化都重新计算（覆盖所有既有 open/close 路径）。
function syncModalLock() {
  document.body.classList.toggle('modal-open', visibleModalElements().length > 0);
}
new MutationObserver(syncModalLock).observe(document.body, {
  subtree: true,
  attributes: true,
  attributeFilter: ['hidden'],
});
syncModalLock();

$('#modal-cancel').addEventListener('click', () => settleConfirmModal(false));
$('#modal-confirm').addEventListener('click', () => settleConfirmModal(true));
// bearer token：App 内输入（Electron 无 window.prompt）
$('#auth-token-save')?.addEventListener('click', submitAuthToken);
$('#auth-token-cancel')?.addEventListener('click', () => settleAuthToken(null));
$('#auth-token-input')?.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    submitAuthToken();
  }
});
// S3：安全操作弹层（确认 / 关闭 / 一次性恢复码回执）
$('#security-action-confirm')?.addEventListener('click', () => void securityConfirmHandler());
$('#security-action-close')?.addEventListener('click', () => {
  if (state.securityFlow?.blockClose === true) return;
  closeSecurityAction();
});
$('#security-action')?.addEventListener('click', (event) => {
  const recoverySwitch = event.target.closest('[data-security-recovery-switch]');
  if (recoverySwitch) {
    const handler = state.securityFlow?.recovery;
    if (typeof handler === 'function') {
      stopSecurityPoll();
      handler();
    }
    return;
  }
  const ack = event.target.closest('[data-security-ack]');
  if (ack) {
    closeSecurityAction();
    void refresh();
  }
});
$('#security-badge')?.addEventListener('click', () => {
  $('#settings').hidden = false;
  renderSettings('security');
  setTimeout(() => {
    const slot = $('#settings-security-slot');
    if (!slot) return;
    slot.scrollIntoView({ block: 'start', behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ? 'auto' : 'smooth' });
    slot.focus?.();
  }, 0);
});

function openSettingsModal() {
  $('#settings').hidden = false;
  renderSettings(state.settingsTab ?? 'common');
}
$('#open-settings').addEventListener('click', openSettingsModal);
// DSH embed：topbar 隐藏后侧栏设置入口仍可用（非 .view-btn，不进入 setView 委托）。
$('#embed-open-settings')?.addEventListener('click', openSettingsModal);
// E2-A2：顶栏忆云徽章 → 设置 · 常用忆云卡；加入忆云 → 弹层。
// P3：锁定态顶栏改为「新建忆云 + 加入忆云」，分别走首启 create/join；READY 后加入仍用于多忆云。
$('#cloud-badge')?.addEventListener('click', () => openCloudSettings());
$('#join-cloud')?.addEventListener('click', () => {
  if (state.locked) openOnboardJoin();
  else openCloudJoin();
});
$('#create-cloud')?.addEventListener('click', () => {
  if (state.locked) openOnboardCreate();
});
// DSH embed：右上角紧凑操作条复用同一套动作与状态。
for (const [embedId, sourceId] of [
  ['#embed-create-cloud', '#create-cloud'],
  ['#embed-join-cloud', '#join-cloud'],
  ['#embed-invite-device', '#invite-device'],
]) {
  $(embedId)?.addEventListener('click', () => $(sourceId)?.click());
}
// 0.4.0 W1b：coach CTA 的真实点击路径（捕获可见 ack → keepAck 收起 coach）。
// CTA 内 stopPropagation，容器忽略 action buttons，避免冒泡二次 dismiss 清掉刚捕获的 ack。
bindFirstRunCoachActions({
  coach: $('#onboarding-coach'),
  create: $('#coach-create'),
  join: $('#coach-join'),
  dismiss: $('#coach-dismiss'),
  openCreate: openOnboardCreate,
  openJoin: openOnboardJoin,
  onDismiss: () => dismissOnboardingCoach(),
});
$('#onboard-create-close')?.addEventListener('click', () => closeOnboardCreate());
$('#onboard-create-cancel')?.addEventListener('click', () => closeOnboardCreate());
$('#onboard-create-submit')?.addEventListener('click', () => { void submitOnboard('create'); });
$('#onboard-join-close')?.addEventListener('click', () => closeOnboardJoin());
$('#onboard-join-cancel')?.addEventListener('click', () => closeOnboardJoin());
$('#onboard-join-submit')?.addEventListener('click', () => { void submitOnboard('join'); });
$('#cloud-join-close')?.addEventListener('click', () => closeCloudJoin());
$('#cloud-switch-close')?.addEventListener('click', () => { $('#cloud-switch').hidden = true; });
$('#settings-close').addEventListener('click', () => {
  stopRuntimeModelPolling();
  clearMobilePairing();
  $('#settings').hidden = true;
});
// 记忆模式 / 模型来源：change/click 即保存（服务端热生效）；不再有 runtime.* 草稿字段。
$('#settings-body').addEventListener('change', (event) => {
  const source = event.target.closest('[data-rt-model-source]');
  if (!source) return;
  void changeRuntimeModelSource(source.value);
});
// Tab 切换 + AI 助手专区动作（事件委托：renderSettings 会整体替换 body）
$('#settings-body').addEventListener('click', (event) => {
  const modelAction = event.target.closest('[data-rt-model-action]');
  if (modelAction) {
    const pack = modelAction.dataset.rtModelPack;
    if (modelAction.dataset.rtModelAction === 'download') void installRuntimeModel(pack);
    else if (modelAction.dataset.rtModelAction === 'enable') void activateRuntimeModel(pack);
    else if (modelAction.dataset.rtModelAction === 'cancel') void cancelRuntimeModel(pack);
    else if (modelAction.dataset.rtModelAction === 'disable') void disableRuntimeModel();
    else if (modelAction.dataset.rtModelAction === 'remove') void removeRuntimeModel(pack);
    return;
  }
  const tab = event.target.closest('[data-settings-tab]');
  if (tab) {
    const next = tab.dataset.settingsTab;
    if (next !== 'runtime') stopRuntimeModelPolling();
    renderSettings(next);
    if (next === 'runtime' || next === 'advanced') {
      void ensureRuntimeData({ force: true }).then(() => {
        lastSettingsSignature = null;
        if (!$('#settings').hidden && (state.settingsTab ?? 'common') === next) renderSettings(next);
      });
    }
    return;
  }
  if (event.target.closest('[data-mobile-refresh]')) { void loadMobileControllers({ force: true }); return; }
  if (event.target.closest('[data-mobile-pair]')) { void startMobilePairing(); return; }
  if (event.target.closest('[data-mobile-copy-pairing]')) {
    const link = document.querySelector('#mobile-pair-link');
    if (link) void copyText(link.value, event.target.closest('button'));
    return;
  }
  const revoke = event.target.closest('[data-mobile-revoke]');
  if (revoke) {
    void revokeMobileController(
      revoke.dataset.mobileRevoke,
      revoke.dataset.mobileSubject,
      revoke.dataset.mobileName,
    );
    return;
  }
  if (event.target.closest('[data-mobile-join-open]')) {
    if (host.capabilities.mobileJoin) void host.openMobileJoin();
    return;
  }
  if (event.target.closest('[data-mobile-preview-access]')) {
    const box = document.querySelector('[data-mobile-access-preview]');
    if (!box) return;
    box.hidden = false;
    const input = document.querySelector('#mobile-access-link');
    const summary = document.querySelector('[data-mobile-access-summary]');
    const value = String(input?.value ?? '').trim();
    if (!value) {
      if (summary) summary.textContent = t('settings.mobile.join.previewHint');
    } else {
      const info = summarizeAccessUri(value);
      if (summary) {
        summary.textContent = info.ok
          ? t(info.expired ? 'settings.mobile.join.previewExpired' : 'settings.mobile.join.previewOk', {
            name: info.device.name || t('settings.mobile.unknownName'),
            platform: info.device.platform || '—',
            time: info.expiresAt !== null ? formatLocaleDateTime(info.expiresAt) : '—',
          })
          : t('settings.mobile.join.previewBad');
      }
    }
    return;
  }
  const runtimeMode = event.target.closest('[data-rt-mode]');
  if (runtimeMode) { void setMemoryRuntimeMode(runtimeMode.dataset.rtMode); return; }
  // UX-2：附加导航「关于本机」→ 打开既有 about 弹层
  const extra = event.target.closest('[data-settings-extra]');
  if (extra) { $('#about').hidden = false; renderAbout(); return; }
  const svc = event.target.closest('[data-svc-action]');
  if (svc) { void serviceAction(svc.dataset.svcAction); return; }
  if (event.target.closest('#settings-repair')) { void repairClientIntegration(); return; }
  const cli = event.target.closest('[data-cli-action]');
  if (cli) { void clientAction(cli.dataset.cliId, cli.dataset.cliAction); return; }
  if (event.target.closest('#asst-add')) {
    state.addForm = state.addForm ? null : { edit: null };
    rerenderAssistants();
    return;
  }
  if (event.target.closest('#asst-add-submit')) { void assistantSubmitForm(); return; }
  if (event.target.closest('#asst-add-cancel')) { state.addForm = null; rerenderAssistants(); return; }
  const editBtn = event.target.closest('[data-asst-edit]');
  if (editBtn) { assistantStartEdit(editBtn.dataset.asstEdit); return; }
  const removeBtn = event.target.closest('[data-asst-remove]');
  if (removeBtn) { void assistantRemove(removeBtn.dataset.asstRemove); return; }
  // 表单内模式切换：选文件 ⇄ 粘片段（字段显隐，不重建整页）
  const modeRadio = event.target.closest('input[name="asst-mode"]');
  if (modeRadio) {
    const form = $('#asst-add-form');
    const fileMode = modeRadio.value === 'file';
    form?.querySelectorAll('.asst-mode-file').forEach((el) => { el.hidden = !fileMode; });
    form?.querySelectorAll('.asst-mode-snippet').forEach((el) => { el.hidden = fileMode; });
    return;
  }
  if (event.target.closest('#asst-missing-toggle')) {
    const missing = $('#asst-missing');
    if (missing) {
      missing.hidden = !missing.hidden;
      event.target.closest('#asst-missing-toggle').textContent = missing.hidden ? '展开 ›' : '收起 ‹';
    }
    return;
  }
  // E2-A2：忆云卡（切换 / 改名 / 保存 / 取消）
  const cloudSwitch = event.target.closest('[data-cloud-switch]');
  if (cloudSwitch) { void requestCloudSwitch(cloudSwitch.dataset.cloudSwitch); return; }
  const cloudRename = event.target.closest('[data-cloud-rename]');
  if (cloudRename) { startCloudRename(cloudRename.dataset.cloudRename); return; }
  if (event.target.closest('[data-cloud-rename-save]')) { void saveCloudRename(); return; }
  if (event.target.closest('[data-cloud-rename-cancel]')) {
    state.cloudRename = null;
    state.cloudRenameError = '';
    renderSettings(state.settingsTab ?? 'common');
    return;
  }
  // UX-2：重启向导（设置 · 常用；宿主不提供 openWizard 能力时该按钮不渲染）
  if (event.target.closest('#settings-open-wizard')) {
    if (host.capabilities.openWizard) void host.openWizard();
    return;
  }
  // E1：诊断内「手动连接已知设备」（网内传输修复，不改变入网信任）
  if (event.target.closest('#diag-open-wizard')) {
    openWizard();
    return;
  }
});
$('#settings-body').addEventListener('change', (event) => {
  const select = event.target.closest?.('[data-language-select]');
  if (!select) return;
  // 选择即生效：setLocale → onLocaleChange 重渲染当前页/已开设置与关于弹层；不 reload、不跳页。
  setLocale(select.value, { persist: true });
});
$('#settings-body').addEventListener('input', (event) => {
  if (event.target?.matches?.('[data-cloud-rename-input]')) {
    if (state.cloudRename) state.cloudRename.name = event.target.value;
    state.cloudRenameError = '';
  }
});
$('#self-badge').addEventListener('click', () => {
  $('#about').hidden = false;
  renderAbout();
});
$('#about-close').addEventListener('click', () => {
  $('#about').hidden = true;
});
$('#about-body').addEventListener('click', (event) => {
  if (event.target.closest('[data-device-rename]')) { startDeviceRename(); return; }
  if (event.target.closest('[data-device-rename-save]')) { void saveDeviceRename(); return; }
  if (event.target.closest('[data-device-rename-cancel]')) {
    state.deviceRename = null;
    state.deviceRenameError = '';
    renderAbout();
  }
});
$('#about-body').addEventListener('input', (event) => {
  if (event.target?.matches?.('[data-device-rename-input]') && state.deviceRename) {
    state.deviceRename.name = event.target.value;
    state.deviceRenameError = '';
  }
});
$('#about-to-diagnostics').addEventListener('click', () => {
  $('#about').hidden = true;
  $('#settings').hidden = false;
  renderSettings('advanced'); // 简化轮：诊断并入高级
  setTimeout(() => { const fold = $('#diag-fold'); if (fold) fold.open = true; }, 0);
});
$('#handoff-close').addEventListener('click', () => {
  $('#handoff').hidden = true;
  handoffNs = null;
});
$('#handoff-plan').addEventListener('click', runHandoffPlan);
$('#handoff-confirm').addEventListener('click', confirmHandoff);

// ---------- 邀请设备（T2 令牌加入：主密钥不复制） ----------

function clearInviteBusy() {
  const body = $('#invite-body');
  if (!body) return;
  body.classList.remove('is-busy');
  body.removeAttribute('aria-busy');
}

/** 首次打开的稳定骨架：QR 占位 + 多行占位，高度与结果面板近似，避免弹框先小后大。 */
function inviteSkeletonHtml() {
  return `
    <div class="invite-layout is-skeleton" aria-hidden="true">
      <div class="invite-qr"><div class="invite-skeleton-qr"></div></div>
      <div class="invite-main">
        <p class="invite-skeleton-line invite-skeleton-line-lg"></p>
        <div class="invite-token-block">
          <span class="invite-label">${escapeHtml(t('invite.token.label'))}</span>
          <p class="invite-skeleton-line invite-skeleton-code"></p>
          <p class="invite-skeleton-line invite-skeleton-copy"></p>
        </div>
        <div class="invite-controls invite-skeleton-controls">
          <span class="invite-skeleton-line invite-skeleton-ttl"></span>
          <span class="invite-skeleton-line invite-skeleton-expiry"></span>
          <span class="invite-skeleton-line invite-skeleton-regen"></span>
        </div>
      </div>
    </div>
    <div class="invite-foot" aria-hidden="true">
      <p class="invite-skeleton-line invite-skeleton-line-sm"></p>
      <p class="invite-safety">${escapeHtml(t('invite.safety'))}</p>
    </div>
    <p class="invite-loading-note muted" role="status">${escapeHtml(t('invite.loading'))}</p>
  `;
}

async function openInvite(ttlMs = state.inviteTtlMs) {
  const selectedTtl = INVITE_TTL_OPTIONS.some((option) => option.ttlMs === ttlMs)
    ? ttlMs
    : INVITE_TTL_DEFAULT_MS;
  state.inviteTtlMs = selectedTtl;
  const level = state.security?.level ?? 'low';
  if (level === 'medium') {
    securityCodeModal({
      title: '邀请设备 · 动态码',
      intro: '中档在生成一次性令牌前需要输入本机 6 位动态码。',
      confirmLabel: '验证并生成令牌',
      onSubmit: async (code) => {
        const res = await api('/admin/api/invite', { method: 'POST', body: { code, ttlMs: selectedTtl } });
        closeSecurityAction();
        showInviteResult(res);
      },
    });
    return;
  }
  if (level === 'high') {
    try {
      await securityStartApproval({
        title: '邀请设备 · 设备会签',
        op: 'join',
        intro: '高档不是立刻出令牌：先在另一台已准入设备上核对配对号并批准，批准后本机自动出令牌/二维码。',
        onApproved: async (approvalId) => {
          const res = await api('/admin/api/invite', {
            method: 'POST',
            body: { approvalId, namespace: inviteNamespace(), ttlMs: selectedTtl },
          });
          closeSecurityAction();
          showInviteResult(res);
        },
      });
    } catch (error) {
      showToast(t('security.revoke.startFailed', { message: localizeError(error, 'errors.unknown') }));
    }
    return;
  }
  $('#invite').hidden = false;
  await renderInvite(selectedTtl);
}

/**
 * 生成/刷新令牌。
 * - 首次打开（或没有可保留的结果面板）：先渲染稳定骨架；
 * - 重新生成（keepPanel=true）：不替换现有结果 DOM，只标记 is-busy/aria-busy 并禁用按钮；
 *   成功后原地替换结果，失败保留旧面板并给 inline 错误。
 */
async function renderInvite(ttlMs = state.inviteTtlMs, { keepPanel = false } = {}) {
  const body = $('#invite-body');
  const canKeep = keepPanel && Boolean(body?.querySelector('.invite-layout'));
  $('#invite').hidden = false;
  let button = null;
  let ttlSelect = null;
  if (canKeep) {
    body.classList.add('is-busy');
    body.setAttribute('aria-busy', 'true');
    button = body.querySelector('#invite-regenerate');
    if (button) {
      button.disabled = true;
      button.dataset.label = button.textContent;
      button.textContent = t('invite.regenerating');
    }
    ttlSelect = body.querySelector('#invite-ttl');
    if (ttlSelect) {
      ttlSelect.disabled = true;
      enhanceSelect(ttlSelect);
    }
    const regenError = body.querySelector('#invite-regen-error');
    if (regenError) {
      regenError.hidden = true;
      regenError.textContent = '';
    }
  } else {
    clearInviteBusy();
    body.innerHTML = inviteSkeletonHtml();
  }
  try {
    const res = await api('/admin/api/invite', {
      method: 'POST',
      body: { ttlMs },
    });
    showInviteResult(res);
    if (canKeep) showToast(t('invite.regen.success'));
  } catch (error) {
    if (!canKeep) {
      showInviteError(error);
      return;
    }
    clearInviteBusy();
    if (button) {
      button.disabled = false;
      button.textContent = button.dataset.label ?? t('invite.regenerate');
      delete button.dataset.label;
    }
    if (ttlSelect) {
      ttlSelect.disabled = false;
      enhanceSelect(ttlSelect);
    }
    const message = displayErrorDetail(error);
    const regenError = body.querySelector('#invite-regen-error');
    if (regenError) {
      regenError.textContent = t('invite.regen.failed', { message });
      regenError.hidden = false;
    } else {
      showToast(t('invite.regen.failedToast', { message }));
    }
  }
}

/** joinService 未启用：弹层内就地启用（复用设置写路径；写后自动重启，前台则给一键重启/重试）。 */
async function inviteEnableJoinService(button) {
  if (MOCK) { showToast(t('common.mockReadOnly')); return; }
  const body = $('#invite-body');
  clearInviteBusy();
  const field = fieldOf('joinService.enabled');
  if (button) {
    button.disabled = true;
    button.textContent = t('invite.enabling');
  }
  body.innerHTML = `<p class="muted">${escapeHtml(t('invite.enablingNote'))}</p>`;
  await applyConfigField(field, true);
  if (state.settings?.join?.enabled === true) {
    await renderInvite();
    return;
  }
  if (state.rawConfig?.config?.joinService?.enabled === true) {
    showInvitePendingRestart();
    return;
  }
  const writesAllowed = Boolean(state.features?.writes) && !MOCK;
  body.innerHTML = `
    <p class="crt-warn">${escapeHtml(t('invite.enableFailed.title'))}</p>
    <p class="cfg-help muted">${escapeHtml(t(writesAllowed ? 'invite.enableFailed.retryHelp' : 'invite.enableFailed.readonlyHelp'))}</p>
    <div class="domain-actions"><button id="invite-enable-retry" class="btn btn-small btn-crt" type="button" ${writesAllowed ? '' : 'disabled'}>${escapeHtml(t('invite.enableFailed.retry'))}</button></div>
  `;
  body.querySelector('#invite-enable-retry')?.addEventListener('click', (event) => {
    void inviteEnableJoinService(event.currentTarget);
  });
}

/** 配置已写入但当前实例未重启：给出既有「一键重启」与「重试」两条路。 */
function showInvitePendingRestart() {
  const body = $('#invite-body');
  clearInviteBusy();
  const pending = pendingRestartItems().some((item) => item.path === 'joinService.enabled');
  const writes = state.features?.writes && !MOCK;
  const stateText = pending ? t('invite.pending.notRestarted') : t('invite.pending.restarting');
  body.innerHTML = `
    <p class="modal-note muted">${escapeHtml(t('invite.pending.written'))}${escapeHtml(stateText)}。</p>
    <p class="cfg-help muted">${escapeHtml(t('invite.pending.note'))}</p>
    <div class="domain-actions">
      <button class="btn btn-small btn-crt" id="invite-restart-service" type="button" ${writes ? '' : 'disabled'}>${escapeHtml(t('invite.pending.restart'))}</button>
      <button class="btn btn-small btn-crt" id="invite-retry" type="button">${escapeHtml(t('invite.pending.retry'))}</button>
    </div>
  `;
  body.querySelector('#invite-retry')?.addEventListener('click', () => void renderInvite());
  body.querySelector('#invite-restart-service')?.addEventListener('click', async () => {
    await restartServeFromUi();
    if (state.settings?.join?.enabled === true) await renderInvite();
    else showInvitePendingRestart();
  });
}

function showInviteError(error) {
  const body = $('#invite-body');
  state.inviteToken = null;
  clearInviteBusy();
  $('#invite').hidden = false;
  if (error.payload?.error === 'join_disabled' || error.status === 409) {
    const writes = state.features?.writes && !MOCK;
    body.innerHTML = `
      <p class="modal-note muted">${escapeHtml(t('invite.joinDisabled.note'))}</p>
      <div class="domain-actions">
        <button id="invite-enable-service" class="btn btn-small btn-crt" type="button" ${writes ? '' : 'disabled'}>${escapeHtml(t('invite.joinDisabled.enable'))}</button>
      </div>
      <p class="cfg-help muted">${escapeHtml(t('invite.joinDisabled.help'))}</p>
    `;
    body.querySelector('#invite-enable-service')?.addEventListener('click', (event) => {
      void inviteEnableJoinService(event.currentTarget);
    });
  } else {
    const message = displayErrorDetail(error);
    body.innerHTML = `<p class="crt-warn">${escapeHtml(t('invite.error.generate', { message }))}</p>`;
  }
}

/**
 * 令牌短指纹（FNV-1a 32-bit → 8 位十六进制）：只用于人眼核对「是否换了一枚令牌」，
 * 不是安全摘要，也不回显完整令牌。同一令牌稳定、不同令牌几乎必然不同。
 */
function inviteTokenFingerprint(token) {
  let hash = 2166136261;
  const text = String(token ?? '');
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** 邀请有效期文案：当前 TTL = 已出令牌 TTL 时显示现令牌到期；改档后显示预估的「重新生成后至」。 */
function inviteExpiryLabel(ttlMs = state.inviteTtlMs) {
  const current = state.inviteToken;
  if (current && current.expiresAt && Number(current.ttlMs) === Number(ttlMs)) {
    return t('invite.expiry.current', { time: formatExpiry(current.expiresAt) });
  }
  return t('invite.expiry.next', { time: formatExpiry(Date.now() + ttlMs) });
}

/** TTL 档位文案（数据仍来自 INVITE_TTL_OPTIONS；labelKey 优先，中文/英文只换标签）。 */
function inviteTtlLabel(ttlMs) {
  const option = INVITE_TTL_OPTIONS.find((entry) => entry.ttlMs === ttlMs);
  if (option?.labelKey) return t(option.labelKey, option.labelVars);
  const minutes = Math.round(ttlMs / 60_000);
  return minutes < 60
    ? t('invite.ttl.minutes', { n: minutes })
    : t('invite.ttl.hours', { n: minutes / 60 });
}

/** 蓝色代码块文本：长令牌显示「前缀…指纹…后8」，保证重新生成后肉眼可辨。 */
function inviteTokenShortText(token) {
  const text = String(token ?? '');
  if (text.length <= 40) return text;
  return `${text.slice(0, 12)}…#${inviteTokenFingerprint(text)}…${text.slice(-8)}`;
}

/** 令牌结果面板（low 直接出；medium/high 门槛通过后复用同一面板）。 */
function showInviteResult(res) {
  const body = $('#invite-body');
  state.inviteToken = res;
  clearInviteBusy();
  $('#invite').hidden = false;
  // 令牌很长：显示截断；指纹放在蓝色文本中段，避免新旧 nonce 都被截掉。
  const tokenFingerprint = inviteTokenFingerprint(res.token);
  const shortToken = inviteTokenShortText(res.token);
  // C7：二维码（服务端用 qrcode-generator 渲染 SVG → data-uri；编码失败为 null → 只显示文本）
  const qrMarkup = res.qrSvg
    ? `<img class="qr-img" alt="${escapeHtml(t('invite.token.qrAlt'))}" src="data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(res.qrSvg)))}" />`
    : `<p class="cfg-help muted invite-qr-fallback">${escapeHtml(t('invite.qrUnavailable'))}</p>`;
  // E2-A2：邀请方忆云名 + 根指纹取 overview.cloud（加入方核对指纹的唯一可靠来源）。
  const cloud = state.overview?.cloud ?? null;
  const fingerprint = cloud?.masterFingerprint
    ? `<code>${escapeHtml(cloud.masterFingerprint)}</code>`
    : `<span class="kv-empty">${escapeHtml(t('common.unknown'))}</span>`;
  const cloudLine = cloud?.name
    ? `<p class="cfg-help muted invite-cloud-line" id="invite-cloud-identity"><b>${escapeHtml(cloud.name)}</b> · ${escapeHtml(t('invite.cloud.rootFingerprint'))} ${fingerprint}</p>`
    : '';
  const selectedTtl = INVITE_TTL_OPTIONS.some((option) => option.ttlMs === res.ttlMs)
    ? res.ttlMs
    : state.inviteTtlMs;
  state.inviteTtlMs = selectedTtl;
  const ttlOptions = INVITE_TTL_OPTIONS.map((option) => (
    `<option value="${option.ttlMs}"${option.ttlMs === selectedTtl ? ' selected' : ''}>${escapeHtml(inviteTtlLabel(option.ttlMs))}</option>`
  )).join('');
  // endpoint 回环/非法与会签批准都只留一条短警告（长说明归设置页）。
  const warnings = [];
  if (res.warning) {
    if (/回环/.test(res.warning)) warnings.push(t('invite.warning.loopback'));
    else if (/不是有效地址/.test(res.warning)) warnings.push(t('invite.warning.invalid'));
    else warnings.push(t('invite.warning.unreachable'));
  }
  if (res.securityApproval) warnings.push(t('invite.warning.approval'));
  const warningLine = warnings.length > 0
    ? `<p class="crt-warn invite-warning">⚠ ${escapeHtml(warnings.join(' '))}</p>`
    : '';
  // 两栏：左 QR，右引导 + 令牌 + TTL；窄屏自动堆叠（见 console.css）。
  body.innerHTML = `
    <div class="invite-layout">
      <div class="invite-qr">${qrMarkup}</div>
      <div class="invite-main">
        <p class="invite-lead">${escapeHtml(t('invite.lead'))}</p>
        <div class="invite-token-block">
          <div class="invite-token-head">
            <span class="invite-label">${escapeHtml(t('invite.token.label'))}</span>
            <span class="invite-fingerprint" id="invite-token-fingerprint" title="${escapeHtml(t('invite.token.fingerprintTitle'))}">${escapeHtml(t('invite.token.fingerprint', { fingerprint: tokenFingerprint }))}</span>
          </div>
          <code class="invite-token-code">${escapeHtml(shortToken)}</code>
          <button class="btn btn-small btn-primary invite-copy" data-copy="${escapeHtml(res.token)}" title="${escapeHtml(t('invite.token.copyTitle'))}">${escapeHtml(t('invite.token.copy'))}</button>
        </div>
        <div class="invite-controls">
          <label class="invite-ttl" for="invite-ttl"><span class="invite-label">${escapeHtml(t('invite.ttl.label'))}</span>
            <select id="invite-ttl" class="crt-input" aria-label="${escapeHtml(t('invite.ttl.aria'))}" title="${escapeHtml(t('invite.ttl.aria'))}">${ttlOptions}</select>
          </label>
          <span class="invite-expiry" id="invite-expiry">${escapeHtml(inviteExpiryLabel(selectedTtl))}</span>
          <button class="btn btn-small invite-regenerate" id="invite-regenerate" type="button" title="${escapeHtml(t('invite.regenerateTitle'))}">${escapeHtml(t('invite.regenerate'))}</button>
        </div>
        ${warningLine}
        <p class="invite-regen-error crt-warn" id="invite-regen-error" role="alert" hidden></p>
      </div>
    </div>
    <div class="invite-foot">
      ${cloudLine}
      <p class="invite-safety">${escapeHtml(t('invite.safety'))}</p>
    </div>
  `;
  enhanceSelect(body.querySelector('#invite-ttl'));
  body.querySelector('#invite-ttl')?.addEventListener('change', (event) => {
    const value = Number(event.currentTarget.value);
    if (!INVITE_TTL_OPTIONS.some((option) => option.ttlMs === value)) return;
    state.inviteTtlMs = value;
    const expiry = body.querySelector('#invite-expiry');
    if (expiry) expiry.textContent = inviteExpiryLabel(value);
  });
  body.querySelector('#invite-regenerate')?.addEventListener('click', () => {
    // 不再二次确认：点击即生成新令牌；旧令牌由服务端 activateJoinInvite 立即撤销。
    void renderInvite(state.inviteTtlMs, { keepPanel: true });
  });
  body.querySelectorAll('[data-copy]').forEach((button) => {
    button.addEventListener('click', () => copyText(button.dataset.copy, button));
  });
}

$('#invite-device').addEventListener('click', () => {
  state.inviteTtlMs = INVITE_TTL_DEFAULT_MS;
  void openInvite();
});
// 共享页只做域管理：唯一入口 = 新建记忆域；邀请只在顶栏。
$('#namespace-new')?.addEventListener('click', openNamespaceNew);
$('#namespace-new-cancel')?.addEventListener('click', closeNamespaceNew);
$('#namespace-new-create')?.addEventListener('click', submitNamespaceNew);
$('#namespace-new-name')?.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    submitNamespaceNew();
  }
});
$('#namespace-new-modal')?.addEventListener('click', (event) => {
  if (event.target === event.currentTarget) closeNamespaceNew();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && $('#namespace-new-modal')?.hidden === false) {
    event.preventDefault();
    closeNamespaceNew();
  }
});
$('#invite-close').addEventListener('click', () => {
  $('#invite').hidden = true;
  state.inviteToken = null;
});

// ---------- E2-A2 · 忆云（加入 / 切换 / 改名 / 设置卡） ----------
// 只读列表来自 /admin/api/clouds；加入走当前守护的准备端点，切换由桌面 App 的
// cloudSwitch 桥执行（Web-only 显示 `mebular cloud use <id>` 兜底，绝不假装已切换）。

let cloudJoinBusy = false;
let cloudInspectSeq = 0;
let cloudInspectTimer = null;
let cloudRenameBusy = false;

function hasCloudSwitchBridge() {
  return host.capabilities.cloudSwitch;
}

function cloudCurrentName() {
  return state.overview?.cloud?.name
    ?? state.clouds?.profiles?.find((entry) => entry.current)?.name
    ?? t('cloud.currentFallback');
}

function cloudNameOf(id) {
  return state.clouds?.profiles?.find((entry) => entry.id === id)?.name ?? id;
}

/** 新忆云默认名：未占用的最小整数 N >= 1 → 忆云 N（首启默认 忆云 1；多忆云顺延）。 */
function nextCloudName() {
  const names = new Set((state.clouds?.profiles ?? [])
    .map((entry) => String(entry.name ?? '').trim().toLocaleLowerCase()));
  for (let n = 1; n < 1000; n += 1) {
    const candidate = t('cloud.defaultName', { n });
    if (!names.has(candidate.toLocaleLowerCase())) return candidate;
  }
  return t('cloud.defaultName', { n: Date.now() });
}

const CLOUD_ERROR_KEYS = Object.freeze({
  TOKEN_REQUIRED: 'cloud.error.tokenRequired',
  TOKEN_INVALID: 'cloud.error.tokenInvalid',
  TOKEN_EXPIRED: 'cloud.error.tokenExpired',
  TOKEN_REJECTED: 'cloud.error.tokenRejected',
  CONFIRMATION_REQUIRED: 'cloud.error.confirmationRequired',
  INVALID_NAME: 'cloud.error.invalidName',
  NAME_TAKEN: 'cloud.error.nameTaken',
  CLOUD_ARCHIVED: 'cloud.error.cloudArchived',
  CLOUD_BLOCKED: 'cloud.error.cloudBlocked',
  PROFILE_NOT_FOUND: 'cloud.error.profileNotFound',
  PROFILE_JOIN_FAILED: 'cloud.error.profileJoinFailed',
  ENDPOINT_UNREACHABLE: 'cloud.error.endpointUnreachable',
  CLOUD_ALREADY_JOINED: 'cloud.error.cloudAlreadyJoined',
  CLOUD_DISABLED: 'cloud.error.cloudDisabled',
  CLOUD_UNAVAILABLE: 'cloud.error.cloudUnavailable',
  CLOUD_UNSUPPORTED: 'cloud.error.cloudUnsupported',
  CLOUD_LIST_FAILED: 'cloud.error.cloudListFailed',
  CLOUD_REGISTRY_INVALID: 'cloud.error.cloudRegistryInvalid',
  CLOUD_REGISTRY_LOCKED: 'cloud.error.cloudRegistryLocked',
  CLOUD_PROFILE_PATH_INVALID: 'cloud.error.cloudProfilePathInvalid',
});

function cloudErrorCopy(error) {
  const code = typeof error === 'string' ? error : error?.payload?.error;
  const server = typeof error === 'string' ? '' : (error?.payload?.message ?? error?.message ?? '');
  const key = CLOUD_ERROR_KEYS[code];
  const localized = key ? t(key) : null;
  const known = Boolean(localized && localized !== key);
  return {
    title: known ? localized : (getLocale() === 'zh-CN' && server ? server : t('common.actionFailed')),
    detail: known && getLocale() === 'zh-CN' && server ? server : '',
  };
}

function cloudRowHtml(entry) {
  const id = escapeHtml(entry.id);
  const current = entry.current === true;
  const renaming = state.cloudRename?.id === entry.id;
  const duplicate = entry.duplicateName === true;
  const suggested = entry.suggestedRename === true;
  const fingerprint = entry.masterFingerprint
    ? `<code>${escapeHtml(entry.masterFingerprint)}</code>`
    : `<span class="kv-empty">${escapeHtml(t('settings.cloud.row.unknownRepair'))}</span>`;
  const lastUsed = entry.lastUsedAt ? formatShortDate(entry.lastUsedAt) : '—';
  const lastUsedFull = entry.lastUsedAt ? formatTime(entry.lastUsedAt) : '—';
  const fingerprintText = entry.masterFingerprint ?? t('settings.cloud.row.unknownRepair');
  const metaTitle = `${t('settings.cloud.row.rootFingerprint', { fingerprint: fingerprintText })} · ${t('settings.cloud.row.lastUsed', { time: lastUsedFull })}`;
  const conflictBadges = duplicate
    ? `<span class="badge badge-warn cloud-dup-badge">${escapeHtml(t('settings.cloud.row.duplicate'))}</span>${suggested ? `<span class="badge badge-warn cloud-suggest-badge">${escapeHtml(t('settings.cloud.row.suggestRename'))}</span>` : ''}`
    : '';
  const nameTitle = entry.nameUpdatedAt
    ? ` title="${escapeHtml(t('settings.cloud.row.nameUpdated', { time: formatTime(entry.nameUpdatedAt) }))}"`
    : '';
  // 第一版：只有当前忆云能写网络级名字；归档项提示切换后再改。
  const renameUi = current
    ? (renaming
      ? `<input class="crt-input cloud-rename-input" data-cloud-rename-input type="text" maxlength="24"
           value="${escapeHtml(state.cloudRename?.name ?? entry.name)}" aria-label="${escapeHtml(t('settings.cloud.rename.aria'))}" />
         <button class="btn btn-small btn-crt" data-cloud-rename-save type="button" ${cloudRenameBusy ? 'disabled' : ''}>${escapeHtml(t('settings.cloud.rename.save'))}</button>
         <button class="btn btn-small" data-cloud-rename-cancel type="button">${escapeHtml(t('common.cancel'))}</button>`
      : `<button class="btn btn-small btn-crt" data-cloud-rename="${id}" type="button" title="${escapeHtml(t('settings.cloud.row.renameNote'))}">${escapeHtml(t('settings.cloud.rename.action'))}</button>`)
    : `<button class="btn btn-small btn-crt" data-cloud-switch="${id}" type="button" title="${escapeHtml(t('settings.cloud.row.switchHint'))}">${escapeHtml(t('settings.cloud.row.switch'))}</button>
       <span class="sr-only">${escapeHtml(t('settings.cloud.row.switchHint'))}</span>`;
  return `<div class="cloud-row${current ? ' is-current' : ''}${duplicate ? ' is-duplicate' : ''}${renaming ? ' is-renaming' : ''}" data-cloud-row="${id}">
    <div class="cloud-main">
      <div class="cloud-title">
        <span class="cloud-name"${nameTitle}>${escapeHtml(entry.name)}</span>
        <span class="crt-tag ${current ? 'sec-tag-current' : 'sec-tag-archived'}">${escapeHtml(t(current ? 'settings.cloud.row.current' : 'settings.cloud.row.archived'))}</span>
        ${conflictBadges}
      </div>
      <p class="cloud-sub" title="${escapeHtml(metaTitle)}">${t('settings.cloud.row.rootFingerprint', { fingerprint })}<span class="cloud-sep" aria-hidden="true">·</span>${escapeHtml(t('settings.cloud.row.lastUsed', { time: lastUsed }))}</p>
    </div>
    <div class="cloud-actions">${renameUi}</div>
    ${renaming && state.cloudRenameError ? `<p class="crt-warn cloud-rename-error" role="alert">${escapeHtml(state.cloudRenameError)}</p>` : ''}
  </div>`;
}

/** 设置 · 常用：忆云卡（E1 只读状态/动作行之后；不提供删除入口）。 */
function cloudCardHtml() {
  let body;
  if (state.clouds) {
    const rows = (state.clouds.profiles ?? []).map(cloudRowHtml).join('');
    body = `${state.clouds.warning ? `<p class="crt-warn">${escapeHtml(localizeReasonText(state.clouds.warning, 'errors.unknown'))}</p>` : ''}
      <div class="cloud-rows">${rows || `<p class="muted">${escapeHtml(t('settings.cloud.empty'))}</p>`}</div>
      ${state.clouds.nameConflicts?.currentDuplicate
        ? `<p class="crt-warn">${escapeHtml(t('settings.cloud.duplicate'))}</p>`
        : ''}`;
  } else if (state.cloudsError) {
    const { title, detail } = cloudErrorCopy(state.cloudsError);
    body = `<p class="cloud-unavailable">${escapeHtml(title)}</p>${detail ? `<p class="cfg-help muted">${escapeHtml(detail)}</p>` : ''}`;
  } else {
    body = `<p class="muted">${escapeHtml(t('settings.cloud.loading'))}</p>`;
  }
  return `<section id="settings-cloud-card" class="settings-group cloud-card" data-settings-clouds tabindex="-1" title="${escapeHtml(`${t('settings.cloud.intro')} ${t('settings.cloud.note')} ${t('settings.cloud.keepArchived')}。`)}">
    <div class="settings-group-head"><h3>${escapeHtml(t('settings.cloud.title'))}</h3></div>
    <div class="settings-group-body">${body}</div>
  </section>`;
}

function openCloudSettings() {
  $('#settings').hidden = false;
  renderSettings('common');
  setTimeout(() => {
    const card = $('#settings-cloud-card');
    if (!card) return;
    card.scrollIntoView({
      block: 'start',
      behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ? 'auto' : 'smooth',
    });
    card.focus?.({ preventScroll: true });
  }, 0);
}

function startCloudRename(id) {
  const entry = state.clouds?.profiles?.find((item) => item.id === id);
  if (!entry) return;
  if (!entry.current) {
    showToast(t('cloud.error.cloudArchived'));
    return;
  }
  state.cloudRename = { id, name: entry.name };
  state.cloudRenameError = '';
  renderSettings(state.settingsTab ?? 'common');
  setTimeout(() => {
    const input = document.querySelector('[data-cloud-rename-input]');
    if (!input) return;
    input.focus?.();
    input.select?.();
  }, 0);
}

async function saveCloudRename() {
  if (cloudRenameBusy || !state.cloudRename) return;
  const { id } = state.cloudRename;
  const name = String(state.cloudRename.name ?? '').trim();
  if (name.length === 0) {
    state.cloudRenameError = t('settings.cloud.rename.empty');
    renderSettings(state.settingsTab ?? 'common');
    return;
  }
  cloudRenameBusy = true;
  state.cloudRenameError = '';
  renderSettings(state.settingsTab ?? 'common');
  try {
    await api('/admin/api/clouds/rename', { method: 'POST', body: { id, name } });
    state.cloudRename = null;
    state.cloudRenameError = '';
    await refresh();
    showToast(t('settings.cloud.rename.success', { name }));
  } catch (error) {
    const { title, detail } = cloudErrorCopy(error);
    state.cloudRenameError = detail ? `${title}（${detail}）` : title;
  } finally {
    cloudRenameBusy = false;
    renderSettings(state.settingsTab ?? 'common');
  }
}

function cloudSwitchCommand(id) {
  return `mebular cloud use ${id}`;
}

function cloudSwitchFallbackHtml(id, name, reason = '') {
  const current = cloudCurrentName();
  const command = cloudSwitchCommand(id);
  return `${reason ? `<p class="cloud-switch-error" role="alert">${escapeHtml(reason)}</p>` : ''}
    <p class="muted">${t('cloudSwitch.fallbackNote', { current: escapeHtml(current) })}</p>
    <p class="cloud-warning">${t('cloudSwitch.fallbackWarning', { name: escapeHtml(name) })}</p>
    <div class="copyable"><code>${escapeHtml(command)}</code><button class="btn btn-small btn-crt" type="button" data-copy="${escapeHtml(command)}">${escapeHtml(t('common.copy'))}</button></div>`;
}

function bindCloudCopy(root) {
  root?.querySelectorAll('[data-copy]').forEach((button) => {
    button.addEventListener('click', () => copyText(button.dataset.copy, button));
  });
}

function openCloudSwitch(id, name = cloudNameOf(id)) {
  const modal = $('#cloud-switch');
  const body = $('#cloud-switch-body');
  if (!modal || !body) return;
  $('#cloud-switch-title').textContent = t('cloudSwitch.title', { name });
  if (state.clouds?.current === id) {
    body.innerHTML = `<p class="cloud-switch-ok">${t('cloudSwitch.already', { name: escapeHtml(name) })}</p>`;
    modal.hidden = false;
    return;
  }
  if (hasCloudSwitchBridge()) {
    body.innerHTML = `<p class="cloud-switch-progress" aria-live="polite">${t('cloudSwitch.progress')}</p>
      <p class="muted">${t('cloudSwitch.progressNote', { name: escapeHtml(cloudCurrentName()) })}</p>`;
  } else {
    body.innerHTML = cloudSwitchFallbackHtml(id, name);
    bindCloudCopy(body);
  }
  modal.hidden = false;
  if (hasCloudSwitchBridge()) void performCloudSwitch(id, name);
}

async function performCloudSwitch(id, name = cloudNameOf(id)) {
  const body = $('#cloud-switch-body');
  try {
    await host.cloudSwitch(id);
    if (body && $('#cloud-switch')?.hidden === false) {
      body.innerHTML = `<p class="cloud-switch-ok" aria-live="polite">${t('cloudSwitch.submitted', { name: escapeHtml(name) })}</p>
        <p class="muted">${t('cloudSwitch.submittedNote')}</p>`;
    }
    const joinError = $('#cloud-join-switch-error');
    if (joinError) joinError.innerHTML = `<p class="cloud-switch-ok">${t('cloudSwitch.submittedJoin')}</p>`;
    setTimeout(() => { if (!MOCK) void refresh(); }, 1500);
    return true;
  } catch (error) {
    const reason = t('cloudSwitch.switchFailed', { message: displayErrorDetail(error) });
    if (body && $('#cloud-switch')?.hidden === false) {
      body.innerHTML = cloudSwitchFallbackHtml(id, name, reason);
      bindCloudCopy(body);
    }
    const joinError = $('#cloud-join-switch-error');
    if (joinError) {
      const command = cloudSwitchCommand(id);
      joinError.innerHTML = `<p class="cloud-switch-error" role="alert">${escapeHtml(reason)}</p>
        <p class="cfg-help muted">${t('cloudSwitch.manual')}</p>
        <div class="copyable"><code>${escapeHtml(command)}</code><button class="btn btn-small btn-crt" type="button" data-copy="${escapeHtml(command)}">${escapeHtml(t('common.copy'))}</button></div>`;
      bindCloudCopy(joinError);
    }
    return false;
  }
}

async function requestCloudSwitch(id) {
  const entry = state.clouds?.profiles?.find((item) => item.id === id);
  if (!entry) return;
  if (entry.current) { showToast(t('cloudSwitch.alreadyToast')); return; }
  const ok = await confirmModal({
    title: t('cloudSwitch.confirm.title'),
    body: t('cloudSwitch.confirm.body', { name: entry.name, current: cloudCurrentName() }),
    confirmLabel: t('cloudSwitch.confirm.label', { name: entry.name }),
  });
  if (!ok) return;
  openCloudSwitch(entry.id, entry.name);
}

function updateCloudJoinWarning() {
  const el = $('#cloud-join-warning');
  if (!el) return;
  const current = cloudCurrentName();
  el.textContent = hasCloudSwitchBridge()
    ? t('cloudJoin.warning.switch', { name: current })
    : t('cloudJoin.warning.manual', { name: current });
}

/** 首轮数据晚于弹层打开时，补齐当前忆云名与默认名字（用户已编辑则不改名）。 */
function syncCloudJoinMeta() {
  if ($('#cloud-join')?.hidden !== false) return;
  updateCloudJoinWarning();
  if (state.cloudJoinNameAuto) {
    const input = $('#cloud-join-name');
    if (input) input.value = nextCloudName();
  }
  updateCloudJoinSubmitState();
}

function updateCloudJoinSubmitState() {
  const button = $('#cloud-join-submit');
  if (!button) return;
  const cancel = $('#cloud-join-close');
  if (cancel) {
    cancel.hidden = Boolean(state.cloudJoinResult);
    cancel.disabled = cloudJoinBusy;
  }
  const duplicate = state.cloudJoinInspect?.data?.alreadyJoined ?? null;
  if (state.cloudJoinResult) {
    button.disabled = false;
    button.textContent = t('cloudJoin.submit.close');
    return;
  }
  button.disabled = cloudJoinBusy;
  if (cloudJoinBusy) button.textContent = t('cloudJoin.submit.busy');
  else if (duplicate) button.textContent = t('cloudJoin.submit.switch', { name: duplicate.name });
  else button.textContent = hasCloudSwitchBridge() ? t('cloudJoin.submit.archiving') : t('cloudJoin.submit');
}

function resetCloudJoin() {
  cloudInspectSeq += 1;
  if (cloudInspectTimer) clearTimeout(cloudInspectTimer);
  cloudInspectTimer = null;
  state.cloudJoinInspect = null;
  state.cloudJoinResult = null;
  const token = $('#cloud-join-token');
  if (token) token.value = '';
  const inspect = $('#cloud-join-inspect');
  if (inspect) { inspect.innerHTML = ''; inspect.hidden = true; }
  const error = $('#cloud-join-error');
  if (error) { error.hidden = true; error.innerHTML = ''; }
  const steps = $('#cloud-join-steps');
  if (steps) { steps.hidden = true; steps.textContent = ''; }
  const result = $('#cloud-join-result');
  if (result) { result.hidden = true; result.innerHTML = ''; }
  state.cloudJoinNameAuto = true;
  const name = $('#cloud-join-name');
  if (name) name.value = nextCloudName();
  updateCloudJoinWarning();
  updateCloudJoinSubmitState();
}

function openCloudJoin() {
  resetCloudJoin();
  const modal = $('#cloud-join');
  if (modal) modal.hidden = false;
  setTimeout(() => $('#cloud-join-token')?.focus?.(), 0);
}

function closeCloudJoin() {
  if (cloudJoinBusy) return;
  const modal = $('#cloud-join');
  if (modal) modal.hidden = true;
  resetCloudJoin();
}

function cloudJoinStep(text) {
  const el = $('#cloud-join-steps');
  if (!el) return;
  if (!text) { el.hidden = true; el.textContent = ''; return; }
  el.hidden = false;
  el.textContent = text;
}

function showCloudJoinError(error) {
  const el = $('#cloud-join-error');
  const { title, detail } = cloudErrorCopy(error);
  if (!el) return;
  const steps = $('#cloud-join-steps');
  if (steps) { steps.hidden = true; steps.textContent = ''; }
  const result = $('#cloud-join-result');
  if (result) result.hidden = true;
  el.innerHTML = `<strong>${escapeHtml(title)}</strong>${detail ? `<span class="cloud-error-detail">${escapeHtml(detail)}</span>` : ''}`;
  el.hidden = false;
}

function renderCloudJoinInspect() {
  const el = $('#cloud-join-inspect');
  if (!el) return;
  const inspected = state.cloudJoinInspect;
  if (!inspected) {
    el.innerHTML = '';
    el.hidden = true;
    updateCloudJoinSubmitState();
    return;
  }
  if (inspected.error) {
    // 预览只负责成功态（指纹/重复检测）；令牌错误在提交时给一条可读错误，避免同一文案出现两次。
    el.innerHTML = '';
    el.hidden = true;
    updateCloudJoinSubmitState();
    return;
  }
  el.hidden = false;
  const fingerprint = inspected.data.masterFingerprint
    ? `<code>${escapeHtml(inspected.data.masterFingerprint)}</code>`
    : `<span class="kv-empty">${escapeHtml(t('common.unknown'))}</span>`;
  const expires = inspected.data.expiresAt ? formatTime(inspected.data.expiresAt) : '—';
  const duplicate = inspected.data.alreadyJoined;
  el.innerHTML = `<p>${t('cloudJoin.inspect.fingerprint', { fingerprint })}</p>
    <p class="muted">${t('cloudJoin.inspect.meta', {
    deviceId: escapeHtml(inspected.data.inviterDeviceId ?? '—'),
    namespace: escapeHtml(inspected.data.namespace ?? '—'),
    expires: escapeHtml(expires),
  })}</p>
    ${duplicate ? `<p class="cloud-duplicate">${t('cloudJoin.inspect.duplicate', { name: escapeHtml(duplicate.name) })}</p>` : ''}`;
  updateCloudJoinSubmitState();
}

async function inspectCloudToken(token) {
  const seq = ++cloudInspectSeq;
  try {
    const data = await api('/admin/api/clouds/inspect', { method: 'POST', body: { token } });
    if (seq !== cloudInspectSeq) return { stale: true };
    if ($('#cloud-join')?.hidden !== false) return { stale: true };
    state.cloudJoinInspect = { data };
    renderCloudJoinInspect();
    return { ok: true, data };
  } catch (error) {
    if (seq !== cloudInspectSeq) return { stale: true };
    state.cloudJoinInspect = { error };
    renderCloudJoinInspect();
    return { ok: false, error };
  }
}

function scheduleCloudInspect() {
  if (cloudInspectTimer) clearTimeout(cloudInspectTimer);
  const token = String($('#cloud-join-token')?.value ?? '').trim();
  if (token.length === 0) {
    state.cloudJoinInspect = null;
    renderCloudJoinInspect();
    return;
  }
  cloudInspectTimer = setTimeout(() => { void inspectCloudToken(token); }, 600);
}

function renderCloudJoinResult() {
  const result = $('#cloud-join-result');
  const joined = state.cloudJoinResult;
  if (!result || !joined?.profile) return;
  const errorEl = $('#cloud-join-error');
  if (errorEl) { errorEl.hidden = true; errorEl.innerHTML = ''; }
  const stepsEl = $('#cloud-join-steps');
  if (stepsEl) { stepsEl.hidden = true; stepsEl.textContent = ''; }
  const name = joined.profile.name;
  const oldName = state.clouds?.profiles?.find((entry) => entry.id === joined.current)?.name
    ?? state.overview?.cloud?.name
    ?? joined.current
    ?? t('cloud.currentFallback');
  const command = joined.switch?.command ?? cloudSwitchCommand(joined.profile.id);
  if (hasCloudSwitchBridge()) {
    result.innerHTML = `<p class="cloud-result-ok">${t('cloudJoin.result.joined', { name: escapeHtml(name) })}</p>
      <p class="muted">${t('cloudJoin.result.switching')}</p>
      <div id="cloud-join-switch-error"></div>`;
  } else {
    result.innerHTML = `<p class="cloud-result-ok">${t('cloudJoin.result.joined', { name: escapeHtml(name) })}</p>
      <p class="cloud-warning">${t('cloudJoin.result.manual', { oldName: escapeHtml(oldName) })}</p>
      <div class="copyable"><code>${escapeHtml(command)}</code><button class="btn btn-small btn-crt" type="button" data-copy="${escapeHtml(command)}">${escapeHtml(t('common.copy'))}</button></div>
      <div class="domain-actions"><button id="cloud-join-open-settings" class="btn btn-small btn-crt" type="button">${escapeHtml(t('cloudJoin.result.openSettings'))}</button></div>`;
    bindCloudCopy(result);
    result.querySelector('#cloud-join-open-settings')?.addEventListener('click', () => {
      closeCloudJoin();
      openCloudSettings();
    });
  }
  result.hidden = false;
}

async function submitCloudJoin() {
  if (cloudJoinBusy) return;
  if (state.cloudJoinResult) { closeCloudJoin(); return; }
  if (cloudInspectTimer) { clearTimeout(cloudInspectTimer); cloudInspectTimer = null; }
  const errorEl = $('#cloud-join-error');
  if (errorEl) { errorEl.hidden = true; errorEl.innerHTML = ''; }
  const token = String($('#cloud-join-token')?.value ?? '').trim();
  const name = String($('#cloud-join-name')?.value ?? '').trim();
  if (token.length === 0) { showCloudJoinError('TOKEN_REQUIRED'); return; }
  if (state.cloudJoinInspect?.data?.alreadyJoined) {
    const existing = state.cloudJoinInspect.data.alreadyJoined;
    openCloudSwitch(existing.id, existing.name);
    return;
  }
  cloudJoinBusy = true;
  updateCloudJoinSubmitState();
  cloudJoinStep(t('cloudJoin.steps.validating'));
  const inspected = await inspectCloudToken(token);
  if (inspected.stale) { cloudJoinBusy = false; updateCloudJoinSubmitState(); return; }
  if (!inspected.ok) {
    cloudJoinBusy = false;
    cloudJoinStep('');
    updateCloudJoinSubmitState();
    showCloudJoinError(inspected.error);
    return;
  }
  if (inspected.data.alreadyJoined) {
    cloudJoinBusy = false;
    cloudJoinStep('');
    updateCloudJoinSubmitState();
    return;
  }
  cloudJoinStep(t('cloudJoin.steps.creating'));
  try {
    const res = await api('/admin/api/clouds/join', {
      method: 'POST',
      body: { token, name, confirm: true },
    });
    state.cloudJoinResult = res;
    state.cloudJoinInspect = null;
    const input = $('#cloud-join-token');
    if (input) input.value = '';
    renderCloudJoinInspect();
    cloudJoinStep('');
    renderCloudJoinResult();
    cloudJoinBusy = false;
    updateCloudJoinSubmitState();
    if (!hasCloudSwitchBridge()) await refresh();
    if (hasCloudSwitchBridge()) {
      await performCloudSwitch(res.profile.id, res.profile.name);
    }
  } catch (error) {
    cloudJoinBusy = false;
    cloudJoinStep('');
    updateCloudJoinSubmitState();
    showCloudJoinError(error);
    if (error?.payload?.error === 'CLOUD_ALREADY_JOINED') {
      const existing = error.payload?.existing;
      if (existing?.id) {
        state.cloudJoinInspect = { data: { alreadyJoined: existing } };
        renderCloudJoinInspect();
        updateCloudJoinSubmitState();
      }
    }
  }
}

$('#cloud-join-token')?.addEventListener('input', scheduleCloudInspect);
$('#cloud-join-token')?.addEventListener('paste', () => setTimeout(scheduleCloudInspect, 0));
$('#cloud-join-name')?.addEventListener('input', () => { state.cloudJoinNameAuto = false; });
$('#cloud-join-x')?.addEventListener('click', () => closeCloudJoin());
$('#cloud-join-submit')?.addEventListener('click', () => { void submitCloudJoin(); });

// P3：锁定态设备卡整卡禁用——点击给统一 toast（含关闭按钮），不展示/不操作数据。
$('#device-card')?.addEventListener('click', (event) => {
  if (!state.locked) return;
  event.preventDefault();
  showLockedToast();
});

$('#device-card-close').addEventListener('click', () => {
  state.selected = null;
  const url = new URL(location.href);
  url.searchParams.delete('select');
  history.replaceState(null, '', url);
  render();
  stage.redraw();
});

// 图例展开/折叠（用户定稿）：默认收起（首访自动展开在 App 里显得多余）；
// 用户手动展开后尊重其选择（localStorage）
{
  const panel = $('#legend-panel');
  const toggle = $('#legend-toggle');
  const apply = (collapsed) => {
    panel.classList.toggle('is-collapsed', collapsed);
    toggle.setAttribute('aria-expanded', String(!collapsed));
  };
  apply(localStorage.getItem('mebular_legend_collapsed') !== '0'); // 默认收起；仅显式展开过才保持展开
  toggle.addEventListener('click', () => {
    const next = !panel.classList.contains('is-collapsed');
    localStorage.setItem('mebular_legend_collapsed', next ? '1' : '0');
    apply(next);
  });
}
$('#wizard-close').addEventListener('click', closeWizard);
$('#wizard-back').addEventListener('click', () => wizardSet({ type: 'BACK' }));
$('#wizard-next').addEventListener('click', wizardNext);

// ---------- 手动连接已知设备（网内传输修复；不是加入忆云） ----------

const stepLabel = (step) => t(`wizard.step.${step}`);

let wizardState = createWizardState();

function openWizard({ deviceId = '', address = '' } = {}) {
  wizardState = { ...createWizardState(), deviceId, address };
  $('#wizard').hidden = false;
  renderWizard();
}

function closeWizard() {
  $('#wizard').hidden = true;
}

function wizardSet(action) {
  wizardState = wizardReduce(wizardState, action);
  renderWizard();
}

function renderWizard() {
  const order = WIZARD_STEPS;
  const index = order.indexOf(wizardState.step);
  $('#wizard-steps').innerHTML = order
    .map((step, i) => `<span class="${i === index ? 'active' : ''}">${escapeHtml(stepLabel(step))}</span>`)
    .join(' › ');
  const error = $('#wizard-error');
  error.hidden = !wizardState.error;
  error.textContent = wizardState.error ? displayErrorDetail({ message: wizardState.error }) : '';
  const body = $('#wizard-body');
  const next = $('#wizard-next');
  const back = $('#wizard-back');
  const copyLabel = escapeHtml(t('common.copy'));

  if (wizardState.step === 'local') {
    const device = state.overview?.device ?? {};
    const multiaddrs = device.multiaddrs ?? [];
    body.innerHTML = `
      <p class="wizard-note">${escapeHtml(t('wizard.local.note'))}</p>
      <div class="field"><label>${escapeHtml(t('wizard.local.deviceLabel'))}</label><input id="wizard-device" type="text" value="${escapeHtml(wizardState.deviceId)}" placeholder="device-B" /></div>
      <div class="field"><label>${escapeHtml(t('wizard.local.addressLabel'))}</label><textarea id="wizard-address" placeholder="/ip4/…/tcp/…/p2p/…">${escapeHtml(wizardState.address)}</textarea></div>
      <details class="wizard-more">
        <summary>${escapeHtml(t('wizard.local.more'))}</summary>
        <div class="field"><label>${escapeHtml(t('wizard.local.selfDevice'))}</label><div class="copyable"><code>${escapeHtml(device.deviceId ?? '—')}</code><button class="btn btn-small" data-copy="${escapeHtml(device.deviceId ?? '')}">${copyLabel}</button></div></div>
        <div class="field"><label>${escapeHtml(t('wizard.local.selfPeer'))}</label><div class="copyable"><code>${escapeHtml(device.peerId ?? '—')}</code>${device.peerId ? `<button class="btn btn-small" data-copy="${escapeHtml(device.peerId)}">${copyLabel}</button>` : ''}</div></div>
        <div class="field"><label>${escapeHtml(t('wizard.local.selfAddrs'))}</label>${multiaddrs.length
          ? multiaddrs.map((addr) => `<div class="copyable"><code>${escapeHtml(addr)}</code><button class="btn btn-small" data-copy="${escapeHtml(addr)}">${copyLabel}</button></div>`).join('')
          : `<code class="muted">${escapeHtml(t('wizard.local.noAddrs'))}</code>`}</div>
        <div class="field"><label>${escapeHtml(t('wizard.local.relay'))}</label><code>${escapeHtml((device.relays ?? []).join(', ') || '—')}</code></div>
      </details>
    `;
    next.textContent = t('wizard.connect');
    next.disabled = false;
    back.disabled = true;
    bindWizardFields();
  } else if (wizardState.step === 'connect') {
    const status = wizardState.connection === 'connected'
      ? t('wizard.connected')
      : wizardState.connection === 'connecting'
        ? t('wizard.connecting')
        : wizardState.connection === 'failed' ? t('wizard.failed') : t('wizard.pending');
    body.innerHTML = `
      <p class="wizard-note">${t('wizard.target', {
    deviceId: `<code>${escapeHtml(wizardState.deviceId)}</code>`,
    address: `<code>${escapeHtml(wizardState.address)}</code>`,
  })}</p>
      <p><b>${escapeHtml(status)}</b></p>
      ${wizardState.connection === 'connected'
        ? `<p class="wizard-note">${escapeHtml(t('wizard.note.connected'))}</p>`
        : ''}
      ${wizardState.connection === 'failed'
        ? `<p class="wizard-note">${escapeHtml(t('wizard.note.failed'))}</p>`
        : ''}
    `;
    next.textContent = wizardState.connection === 'connected' ? t('wizard.done') : t('common.retry');
    next.disabled = wizardState.connection === 'connecting';
    back.disabled = wizardState.connection === 'connecting';
  }
  body.querySelectorAll('[data-copy]').forEach((button) => {
    button.addEventListener('click', () => copyText(button.dataset.copy, button));
  });
}

function bindWizardFields() {
  const deviceInput = $('#wizard-device');
  const addressInput = $('#wizard-address');
  if (deviceInput) deviceInput.addEventListener('input', () => {
    wizardState = wizardReduce(wizardState, { type: 'PEER_INPUT', deviceId: deviceInput.value });
  });
  if (addressInput) addressInput.addEventListener('input', () => {
    wizardState = wizardReduce(wizardState, { type: 'PEER_INPUT', address: addressInput.value });
  });
}

async function copyText(text, button) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    if (button) {
      const old = button.textContent;
      button.textContent = t('common.copied');
      setTimeout(() => { button.textContent = old; }, 1200);
    }
  } catch {
    // Electron / 非安全上下文：navigator.clipboard 可能不可用；用临时 textarea 兜底（不再用 window.prompt）。
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let copied = false;
    try { copied = document.execCommand('copy'); } catch { copied = false; }
    ta.remove();
    if (button) {
      const old = button.textContent;
      button.textContent = copied ? t('common.copied') : t('common.copyManual');
      setTimeout(() => { button.textContent = old; }, 1600);
    }
  }
}

async function doWizardConnect() {
  if (MOCK) {
    wizardSet({ type: 'CONNECT_FAILURE', message: t('wizard.mock') });
    return;
  }
  try {
    await api(`/admin/api/devices/${encodeURIComponent(wizardState.deviceId)}/connect`, {
      method: 'POST',
      body: { address: wizardState.address },
    });
    wizardSet({ type: 'CONNECT_SUCCESS' });
    await refresh();
  } catch (error) {
    wizardSet({ type: 'CONNECT_FAILURE', message: localizeError(error, 'errors.unknown') });
  }
}

async function wizardNext() {
  if (wizardState.step === 'local') {
    wizardState = wizardReduce(wizardState, { type: 'GO_CONNECT' });
    renderWizard();
    if (wizardState.step !== 'connect') return;
    await doWizardConnect();
  } else if (wizardState.step === 'connect') {
    if (wizardState.connection === 'connected') {
      closeWizard();
      showToast(t('wizard.successToast'));
      return;
    }
    await doWizardConnect();
  }
}

// ---------- 工具 ----------

function formatTime(ts) {
  if (!ts) return '—';
  return formatLocaleDateTime(ts);
}

/** 忆云行内短日期（月/日）；完整时间在 title。 */
function formatShortDate(ts) {
  if (!ts) return '—';
  try {
    return new Intl.DateTimeFormat(getLocale(), { month: '2-digit', day: '2-digit' }).format(new Date(ts));
  } catch {
    return formatLocaleDate(ts);
  }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

// ---------- mock 数据 ----------

// mock 的完整记忆清单（供记忆视图过滤演示；id 用短 ULID 样式）
const MOCK_MEMORIES = [
  { id: '01MOCKMEMORY000000000000001', type: 'fact', namespace: 'notes', preview: '演示记忆：mock 数据已补齐，记忆视图可离线验收', createdAt: 0, archived: false, deleted: false },
  { id: '01MOCKMEMORY000000000000002', type: 'note', namespace: 'work', preview: '第二条演示记忆（已归档示例）', createdAt: 0, archived: true, deleted: false },
  { id: '01MOCKMEMORY000000000000003', type: 'fact', namespace: 'default', preview: '第三条演示记忆', createdAt: 0, archived: false, deleted: false },
];

function mockSecurity(now, low = false) {
  if (low) {
    return {
      ok: true,
      level: 'low',
      changedAt: now - 240_000,
      changedBy: 'device-A',
      admitted: ['device-A', 'device-B'],
      recoveryKeyId: null,
      coreTierAvailable: true,
      totp: { imported: false, fingerprint: null, createdAt: 0, failures: 0, lockedUntil: 0, backoffUntil: 0, lastAcceptedAt: null },
      recovery: { registered: false, keyId: null, mode: null, createdAt: null, lastUsedAt: null, current: false },
      pendingApprovals: [],
      recentApprovals: [],
      rejections: [],
    };
  }
  return {
    ok: true,
    level: 'high',
    changedAt: now - 240_000,
    changedBy: 'device-A',
    admitted: ['device-A', 'device-B'],
    recoveryKeyId: 'a1b2c3d4e5f60718',
    coreTierAvailable: true,
    totp: { imported: true, fingerprint: 'a1b2c3d4', createdAt: now - 3_600_000, failures: 0, lockedUntil: 0, backoffUntil: 0, lastAcceptedAt: now - 60_000 },
    recovery: { registered: true, keyId: 'a1b2c3d4e5f60718', mode: 'set', createdAt: now - 240_000, lastUsedAt: null, current: true },
    pendingApprovals: [{
      approvalId: 'mock-approval-kick',
      op: 'kick',
      decision: 'request',
      initiator: 'device-B',
      target: 'device-D',
      nonce: 'mock-kick',
      digest: 'mock-digest',
      pairingCode: '482-917',
      expiresAt: now + 8 * 60_000,
      issuedAt: now - 30_000,
    }],
    recentApprovals: [],
    rejections: [{ eventId: 'e-sec-reject-1', reason: 'missing-proof' }],
  };
}

function mockRuntimeModels(now) {
  const pack = (packId, modelId, tier, name, size, memory, disk, installed = false) => ({
    packId,
    modelId,
    displayName: name,
    description: '',
    tier,
    quantization: 'Q4_K_M',
    contextLength: 32768,
    estimatedDownloadBytes: size,
    requirements: {
      platforms: ['darwin', 'win32', 'linux'],
      architectures: null,
      minMemoryBytes: memory,
      recommendedMemoryBytes: memory * 1.5,
      minDiskBytes: disk,
      gpu: 'optional',
    },
    state: installed ? 'installed' : 'not_installed',
    installed,
    installedBytes: installed ? size : 0,
    expectedBytes: size,
    verifiedAt: installed ? now : null,
    manifest: { available: true, error: null },
    supported: true,
    active: false,
    install: null,
    warnings: [],
  });
  return {
    hardware: {
      platform: 'darwin', arch: 'arm64', osVersion: null, cpuModel: 'Apple M3', cpuCores: 8,
      totalMemoryBytes: 16 * 1024 ** 3, freeMemoryBytes: 8 * 1024 ** 3,
      diskAvailableBytes: 120 * 1000 ** 3, diskTotalBytes: 500 * 1000 ** 3,
      gpu: { vendor: 'apple', name: 'Apple M3', vramBytes: null, unifiedMemory: true },
      detectedAt: now, warnings: [],
    },
    recommended: { kind: 'local', packId: 'qwen3-8b-instruct-q4_k_m', modelId: 'qwen3-8b-instruct', tier: 'default', reason: 'default', warnings: [], alternatives: [] },
    packs: [
      pack('qwen3-8b-instruct-q4_k_m', 'qwen3-8b-instruct', 'default', 'Qwen3 8B（默认）', 5_027_783_488, 16 * 1024 ** 3, 7 * 1000 ** 3),
      pack('qwen3-4b-instruct-q4_k_m', 'qwen3-4b-instruct', 'light', 'Qwen3 4B（轻量）', 2_497_280_256, 8 * 1024 ** 3, 4 * 1000 ** 3, true),
      pack('qwen3-14b-instruct-q4_k_m', 'qwen3-14b-instruct', 'quality', 'Qwen3 14B（高质量）', 9_001_752_960, 24 * 1024 ** 3, 12 * 1000 ** 3),
      pack('qwen3-30b-a3b-instruct-q4_k_m', 'qwen3-30b-a3b-instruct', 'high', 'Qwen3 30B-A3B（高端 MoE）', 18_556_685_824, 48 * 1024 ** 3, 24 * 1000 ** 3),
    ],
    active: { source: 'heuristic', packId: null, modelId: null, engine: null },
    providers: [],
    install: null,
    engine: null,
    warnings: [],
  };
}

function mockRuntimeData(now) {
  return {
    status: {
      enabled: false,
      mode: 'lightweight',
      state: 'stopped',
      available: false,
      degraded: false,
      managed: false,
      attached: false,
      pid: null,
      url: null,
      runtimeVersion: null,
      apiVersion: null,
      capabilityApiVersion: null,
      commandSource: null,
      installed: false,
      startedAt: null,
      lastOkAt: null,
      restarts: 0,
      reason: 'disabled',
      error: null,
      lock: null,
      model: null,
    },
    modelSource: {
      ok: true,
      source: 'heuristic',
      defaultSource: 'heuristic',
      values: ['heuristic', 'local', 'host', 'api', 'auto'],
      exists: false,
      enabled: false,
      available: false,
      state: 'stopped',
      applies: 'next_start',
      model: null,
    },
    models: mockRuntimeModels(now),
    traces: [{
      id: 'tr_mock000000000000000000001',
      recallId: 'rr_mock000000000000000000001',
      schema: 2,
      at: now - 60_000,
      agentId: 'opencode',
      threadId: 'th_mock',
      queryPreview: '演示召回：主题偏好',
      domains: ['notes'],
      namespaces: ['notes'],
      silenceReason: null,
      counts: { candidates: 2, expansions: 1, injected: 2, tokens: 24 },
      timing: { totalMs: 12 },
      tookMs: 12,
      degraded: false,
      feedback: null,
      hits: [
        { id: '01MOCKMEMORY000000000000001', type: 'fact', score: 0.91, rank: 1 },
        { id: '01MOCKMEMORY000000000000003', type: 'fact', score: 0.74, rank: 2 },
      ],
      cue: { topics: ['主题偏好'], entities: [{ name: 'Mebular', type: 'product' }] },
      candidates: [
        { id: '01MOCKMEMORY000000000000001', type: 'fact', domain: 'user', score: 0.91, confidence: 0.91, rank: 1, owner: { role: 'user', ownerId: 'u_mock', domain: 'user' }, provenance: { source: 'runtime', extractor: 'heuristic', hostId: 'h_mock' }, citations: ['01MOCKMEMORY000000000000001'] },
        { id: '01MOCKMEMORY000000000000003', type: 'fact', domain: 'default', score: 0.74, confidence: 0.74, rank: 2, owner: { role: 'other', ownerId: 'default', domain: 'default' }, provenance: { source: 'runtime', extractor: 'heuristic', hostId: 'h_mock' }, citations: ['01MOCKMEMORY000000000000003'] },
      ],
      expansions: [{ sourceId: '01MOCKMEMORY000000000000001', reason: 'exact_value', status: 'ok' }],
      injected: [
        { fragmentId: 'mf_mock_1', sourceId: '01MOCKMEMORY000000000000001', layer: 'detail', tokens: 12, citations: ['01MOCKMEMORY000000000000001'], confidence: 0.91, owner: { role: 'user', ownerId: 'u_mock', domain: 'user' }, provenance: { source: 'runtime', extractor: 'heuristic', hostId: 'h_mock' } },
        { fragmentId: 'mf_mock_2', sourceId: '01MOCKMEMORY000000000000003', layer: 'fuzzy', tokens: 12, citations: ['01MOCKMEMORY000000000000003'], confidence: 0.74, owner: { role: 'other', ownerId: 'default', domain: 'default' }, provenance: { source: 'runtime', extractor: 'heuristic', hostId: 'h_mock' } },
      ],
      model: { query: 'heuristic' },
    }],
  };
}

async function mockData() {
  const now = Date.now();
  // 记忆视图：按当前过滤器在本地过滤（?mock=1 是契约规定的无网络验收路径）
  const f = state.memoryFilters;
  const memories = MOCK_MEMORIES
    .filter((m) => (f.archived || !m.archived) && (f.deleted || !m.deleted) && (!f.namespace || m.namespace === f.namespace))
    .map((m) => ({ ...m, createdAt: now - 240_000, ...(m.archived ? { archivedAt: now - 120_000 } : {}) }));
  const mockMemoryRecords = MOCK_MEMORIES.filter((m) => !m.archived && !m.deleted).length;
  return {
    overview: {
      device: { deviceId: 'device-A', name: 'device-A', peerId: 'peer-a', multiaddrs: ['/ip4/127.0.0.1/tcp/4001/p2p/peer-a'], relays: [] },
      status: {
        deviceId: 'device-A', peerId: 'peer-a', running: true, listenAddrs: ['/ip4/127.0.0.1/tcp/4001/p2p/peer-a'],
        relays: [], nodeCount: 128, edgeCount: 64, stateHash: 'demo', stateHashByNamespace: { notes: 'h1', work: 'h2', default: 'h3' },
        counts: {
          nodes: 128,
          memoryRecords: mockMemoryRecords,
          compacts: 0,
          checkpoints: 0,
          selfRecords: 0,
          details: 0,
          detailBytes: 0,
        },
        atRest: false, semantic: false, pendingEventCount: 3,
      },
      onlinePeers: [{ peerId: 'peer-b', deviceId: 'device-B', remoteAddress: '/ip4/127.0.0.1/tcp/4011', state: 'connected', authenticated: true }],
      revokedCount: 1,
      features: { writes: false },
      cloud: { id: 'default', name: '忆云 1', masterFingerprint: 'sha256:1a2b3c4d5e6f', current: true },
      // P3：收敛健康汇总（mock 无网络验收：B 停滞 / C 未连接）
      convergence: { at: now, summary: { peers: 2, online: 1, ok: 0, stalled: 1, diverged: 0, unverifiable: 0, syncing: 0, offline: 1 } },
    },
    devices: [
      { deviceId: 'device-A', online: true, subscriptions: ['notes', 'work'], sharesWithMe: ['notes', 'work'], blocked: false, pendingEventCount: 0 },
      { deviceId: 'device-B', online: true, peerId: 'peer-b', addrs: ['/ip4/127.0.0.1/tcp/4011'], lastSyncAt: now - 65_000, subscriptions: ['notes', 'ledger'], sharesWithMe: ['notes'], blocked: false, pendingEventCount: 3,
        convergence: { peerDeviceId: 'device-B', state: 'stalled', reasons: [{ code: 'no-ack-progress', count: 2 }], since: now - 600_000, lastEvaluatedAt: now, lastSessionAt: now - 120_000, lastConvergedAt: now - 1_800_000, pendingEvents: 3, probes: 0, lastProbeAt: null, online: true } },
      { deviceId: 'device-C', online: false, subscriptions: ['work'], sharesWithMe: [], blocked: false, pendingEventCount: 1,
        convergence: { peerDeviceId: 'device-C', state: 'offline', reasons: [], since: now - 3_600_000, lastEvaluatedAt: now, lastSessionAt: now - 3_600_000, lastConvergedAt: now - 3_600_000, pendingEvents: 1, probes: 0, lastProbeAt: null, online: false } },
      { deviceId: 'device-D', online: false, subscriptions: [], sharesWithMe: [], blocked: true },
    ],
    namespaces: [
      {
        namespace: 'notes', count: 42, lastUpdatedAt: now - 120_000, stateHash: 'h1',
        subscriptionDeclared: true, subscribers: ['device-A', 'device-B'], subscribed: true, selfSubscribed: true, rejoinReset: false,
      },
      {
        namespace: 'work', count: 70, lastUpdatedAt: now - 300_000, stateHash: 'h2',
        subscriptionDeclared: true, subscribers: ['device-A', 'device-C'], subscribed: true, selfSubscribed: true, rejoinReset: false,
      },
      {
        namespace: 'default', count: 16, lastUpdatedAt: now - 900_000, stateHash: 'h3',
        subscriptionDeclared: false, subscribers: [], subscribed: true, selfSubscribed: true, rejoinReset: false,
      },
      {
        namespace: 'ledger', count: 0, lastUpdatedAt: null, stateHash: null,
        subscriptionDeclared: true, subscribers: ['device-B'], subscribed: false, selfSubscribed: false, rejoinReset: false,
        declared: true, declaredAt: now - 1_500_000, declaredBy: 'device-B',
      },
    ],
    memories: { total: memories.length, memories, includeArchived: f.archived, includeDeleted: f.deleted },
    clouds: {
      ok: true,
      root: '~/.mebular',
      current: 'default',
      profiles: [
        { id: 'default', name: '忆云 1', home: '.', kind: 'root', createdAt: now - 30 * 86_400_000, lastUsedAt: now - 3_600_000, masterFingerprint: 'sha256:1a2b3c4d5e6f', deviceId: 'device-A', current: true },
        { id: 'p_demo0001', name: '忆云 2', home: 'profiles/p_demo0001', kind: 'delegated', createdAt: now - 5 * 86_400_000, lastUsedAt: now - 2 * 86_400_000, masterFingerprint: 'sha256:9f8e7d6c5b4a', deviceId: 'device-A', current: false },
      ],
    },
    security: mockSecurity(now, params.get('security') === 'low'),
    policy: [
      { eventId: 'e5', type: 'namespace_subscription', issuer: 'device-C', subject: 'device-C', namespace: 'work', namespaces: ['work'], active: true, at: now - 300_000, valid: true },
      { eventId: 'e6', type: 'namespace_subscription', issuer: 'device-B', subject: 'device-B', namespace: 'notes', namespaces: ['notes'], active: true, at: now - 320_000, valid: true },
      { eventId: 'e7', type: 'namespace_declare', issuer: 'device-B', subject: 'device-B', namespace: 'ledger', namespaces: ['ledger'], at: now - 340_000, valid: true },
      { eventId: 'e3', type: 'device_restore', issuer: 'device-A', subject: 'device-D', at: now - 600_000, valid: true },
      { eventId: 'e2', type: 'device_revoke', issuer: 'device-A', subject: 'device-D', at: now - 700_000, valid: true },
      { eventId: 'e0', type: 'namespace_subscription', issuer: 'device-D', subject: 'device-D', namespace: 'work', namespaces: ['work'], active: false, at: now - 800_000, valid: false, rejectReason: 'foreign-subscription' },
      { eventId: 'e1', type: 'namespace_subscription', issuer: 'device-A', subject: 'device-A', namespace: 'notes', namespaces: ['notes'], active: true, at: now - 900_000, valid: true },
      { eventId: 'e-sec-tier-1', type: 'security_tier', issuer: 'device-A', level: 'high', fromLevel: 'low', at: now - 1_000_000, valid: true },
      { eventId: 'e-sec-reject-1', type: 'security_tier', issuer: 'device-B', level: 'medium', fromLevel: 'high', at: now - 1_020_000, valid: false, rejectReason: 'missing-proof', note: '裸降档应被拒绝' },
      { eventId: 'e-sec-approve-1', type: 'security_approval', issuer: 'device-B', subject: 'device-D', approvalId: 'mock-approval-done', op: 'kick', decision: 'approve', initiator: 'device-A', target: 'device-D', pairingCode: '482-917', at: now - 1_040_000, valid: true, cosignApprover: 'device-B' },
      { eventId: 'e-sec-recovery-1', type: 'security_recovery', issuer: 'device-A', subject: 'device-A', keyId: 'a1b2c3d4e5f60718', mode: 'set', at: now - 1_060_000, valid: true },
      { eventId: 'e-sec-totp-1', type: 'security_totp', issuer: 'device-A', subject: 'device-A', device: 'device-A', fingerprint: 'a1b2c3d4', at: now - 1_080_000, valid: true, note: 'console import' },
    ],
    degraded: null,
    degraded: null,
  };
}

// ---------- 启动 ----------

let eventSource = null;
let refreshTimer = null;
function scheduleRefresh() {
  if (refreshTimer) return;
  if (typeof document !== 'undefined' && document.hidden === true) return; // F-PERF-1：隐藏时不取数
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    refresh();
  }, 700);
}

function startEvents() {
  if (state.locked || MOCK || typeof window.EventSource === 'undefined') return;
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  const tokenParam = state.token ? `?token=${encodeURIComponent(state.token)}` : '';
  try {
    eventSource = new EventSource(`/admin/events${tokenParam}`);
  } catch {
    return;
  }
  const onPulse = () => {
    stage.pulse();
    scheduleRefresh();
  };
  // fleet 事件（本机与远端同一契约）：只画 from/to 都在当前场景的真实方向；
  // 不依赖 hover，也不从 sync 事件推断任务舰队。
  const onFleetEvent = (event) => {
    let data = null;
    try {
      data = JSON.parse(event?.data ?? '{}');
    } catch {
      return;
    }
    const selfId = state.overview?.device?.deviceId ?? null;
    const nodeIds = new Set(stage.scene.nodes.map((node) => node.id));
    const fleet = normalizeFleetEvent(data, { nodeIds, selfId });
    if (!fleet) return;
    const kind = fleet.direction === 'out' ? 'mine' : fleet.direction === 'in' ? 'theirs' : 'transit';
    stage.launchFleet(fleet.from, fleet.to, {
      kind,
      event: true,
      namespace: fleet.namespace,
      taskId: fleet.taskId,
      ships: 3,
    });
  };
  eventSource.addEventListener('status', onPulse);
  eventSource.addEventListener('sync', onPulse);
  eventSource.addEventListener('fleet', onFleetEvent);
  eventSource.addEventListener('sync-failed', onPulse);
  eventSource.addEventListener('convergence', onPulse);
  eventSource.onerror = () => {
    // EventSource 会自动重连；网络关闭时保持静默
  };
}


// ---------- P3：锁定主控制台 + 首启入口（新建 / 加入；同页解锁，不 reload） ----------

const ONBOARD_COACH_MS = 6000;
let onboardBusy = false;
let onboardCoachTimer = null;
let onboardCoachHideTimer = null;
// 0.4.0 W1b：首启披露的“当前确实可见”证据（只有可见确认后才非 null）。
// 未确认 / 父层隐藏 / 被关闭时保持 null → 服务端不会启用 immersive（fail closed）。
let firstRunDisclosure = null;
// 用户在披露可见时点击「建新 / 加入」→ 打开弹窗前捕获；关闭弹窗或解锁时清空。
let firstRunDisclosureAck = null;
// 每次渲染/关闭/打开弹窗都递增；在途 confirm 只有 generation 仍相同才允许置位。
let firstRunDisclosureGeneration = 0;

async function fetchProvisionStatus() {
  try {
    const res = await fetch('/app/provision/status', { headers: { accept: 'application/json' }, credentials: 'same-origin' });
    if (!res.ok) return null; // 正常态：接口 404/409
    const data = await res.json().catch(() => null);
    return data && data.provision === true ? data : null;
  } catch {
    return null;
  }
}

function setOnboardError(id, message) {
  const el = $(id);
  if (!el) return;
  el.textContent = message ?? '';
  el.hidden = !message;
}

function positionOnboardingCoach() {
  const el = $('#onboarding-coach');
  const bar = document.querySelector('.topbar');
  if (!el || !bar || el.hidden) return;
  // 顶栏会随窄屏换行；锁定横幅也在星图顶端——引导卡放在两者之下，避免互相遮挡。
  const barBottom = bar.getBoundingClientRect().bottom;
  const banner = $('#banner');
  const bannerBottom = banner && !banner.hidden ? banner.getBoundingClientRect().bottom : barBottom;
  el.style.top = `${Math.round(Math.max(barBottom, bannerBottom) + 10)}px`;
  el.style.right = window.innerWidth <= 760 ? '12px' : '16px';
}

/** 每次 App 打开（锁定态）展示一次；数秒自动淡出，点击/ESC 可提前关闭。 */
function showOnboardingCoach() {
  if (!state.locked) return;
  const el = $('#onboarding-coach');
  if (!el) return;
  el.hidden = false;
  el.classList.remove('is-leaving');
  positionOnboardingCoach();
  requestAnimationFrame(() => el.classList.add('is-visible'));
  // 首启披露必须一直可见到用户点击「建新 / 加入」；不能因为引导卡自动淡出而变成“未披露”。
  if (firstRunDisclosure) {
    if (onboardCoachTimer) { clearTimeout(onboardCoachTimer); onboardCoachTimer = null; }
    return;
  }
  if (onboardCoachTimer) clearTimeout(onboardCoachTimer);
  onboardCoachTimer = setTimeout(() => dismissOnboardingCoach(), ONBOARD_COACH_MS);
}

function dismissOnboardingCoach({ keepAck = false } = {}) {
  // 关闭/隐藏披露：当前可见证据立即失效；在途 confirm 因 generation 变化而作废。
  firstRunDisclosureGeneration += 1;
  firstRunDisclosure = null;
  if (!keepAck) firstRunDisclosureAck = null;
  const el = $('#onboarding-coach');
  if (!el || el.hidden) return;
  if (onboardCoachTimer) { clearTimeout(onboardCoachTimer); onboardCoachTimer = null; }
  el.classList.remove('is-visible');
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
  if (reduced) {
    el.hidden = true;
    el.classList.remove('is-leaving');
    return;
  }
  el.classList.add('is-leaving');
  if (onboardCoachHideTimer) clearTimeout(onboardCoachHideTimer);
  onboardCoachHideTimer = setTimeout(() => {
    el.hidden = true;
    el.classList.remove('is-leaving');
  }, 320);
}

/** 0.4.0 W1b：渲染披露内容；返回 disclosureVersion（是否“实际可见”由 confirm 判定）。 */
function renderFirstRunDisclosure(status) {
  const el = $('#first-run-disclosure');
  const firstRun = status?.firstRun;
  const pending = firstRun?.pending === true;
  const version = firstRun?.disclosureVersion;
  firstRunDisclosureGeneration += 1;
  const generation = firstRunDisclosureGeneration;
  firstRunDisclosure = null;
  firstRunDisclosureAck = null;
  if (!pending || !Number.isInteger(version) || version < 1) {
    if (el) el.hidden = true;
    return null;
  }
  if (!el) return null;
  try {
    el.hidden = false;
    el.dataset.firstRunShown = '1';
    el.dataset.disclosureVersion = String(version);
    return { version, generation };
  } catch {
    el.hidden = true;
    return null;
  }
}

const nextAnimationFrame = () => new Promise((resolve) => {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
  else setTimeout(resolve, 0);
});

/**
 * coach 的 is-visible 在 rAF 中挂上；再等一帧后按真实布局/父层可见性确认。
 * 父层 hidden、CSS 隐藏、脱离布局都返回 null（不 ack）。
 */
async function confirmFirstRunDisclosureShown(version, generation) {
  await nextAnimationFrame();
  await nextAnimationFrame();
  const coach = $('#onboarding-coach');
  const ack = confirmFirstRunDisclosure({
    pending: state.provision?.firstRun?.pending === true,
    disclosureVersion: version,
    generation,
    currentGeneration: firstRunDisclosureGeneration,
    coachLeaving: coach?.classList?.contains('is-leaving') === true,
    element: $('#first-run-disclosure'),
    container: coach,
    view: window,
  });
  // generation 变化（dismiss/open/重新渲染）后，在途 confirm 不得重新置位。
  if (generation !== firstRunDisclosureGeneration) return;
  firstRunDisclosure = ack;
  // 确认可见后取消引导卡的自动淡出，保证披露持续可见到用户点击「建新 / 加入」。
  if (firstRunDisclosure && onboardCoachTimer) {
    clearTimeout(onboardCoachTimer);
    onboardCoachTimer = null;
  }
}

/** 打开 create/join 前捕获 ack：只接受当前 generation 且此刻仍实际可见的证据。 */
function captureFirstRunDisclosureAck() {
  firstRunDisclosureAck = firstRunDisclosureAckFor({
    current: firstRunDisclosure,
    currentGeneration: firstRunDisclosureGeneration,
    element: $('#first-run-disclosure'),
    container: $('#onboarding-coach'),
    view: window,
  });
}

function openOnboardCreate() {
  if (!state.locked) return;
  // 打开弹窗会收起 coach：必须在收起前捕获“此刻披露可见”的 ack，并作废在途 confirm。
  captureFirstRunDisclosureAck();
  firstRunDisclosureGeneration += 1;
  dismissOnboardingCoach({ keepAck: true });
  const modal = $('#onboard-create');
  const cloud = $('#onboard-create-cloud');
  const device = $('#onboard-create-device');
  if (!modal) return;
  const status = state.provision ?? {};
  if (cloud) cloud.value = nextCloudName();
  if (device) device.value = status.defaultDeviceName ?? status.hostname ?? '';
  setOnboardError('#onboard-create-error', '');
  modal.hidden = false;
  setTimeout(() => cloud?.focus(), 0);
}

function closeOnboardCreate() {
  if (onboardBusy) return;
  firstRunDisclosureAck = null;
  const modal = $('#onboard-create');
  if (modal) modal.hidden = true;
  setOnboardError('#onboard-create-error', '');
}

function openOnboardJoin() {
  if (!state.locked) return;
  captureFirstRunDisclosureAck();
  firstRunDisclosureGeneration += 1;
  dismissOnboardingCoach({ keepAck: true });
  const modal = $('#onboard-join');
  const device = $('#onboard-join-device');
  const token = $('#onboard-join-token');
  if (!modal) return;
  const status = state.provision ?? {};
  if (device) device.value = status.defaultDeviceName ?? status.hostname ?? '';
  if (token) token.value = '';
  setOnboardError('#onboard-join-error', '');
  modal.hidden = false;
  setTimeout(() => token?.focus(), 0);
}

function closeOnboardJoin() {
  if (onboardBusy) return;
  firstRunDisclosureAck = null;
  const modal = $('#onboard-join');
  if (modal) modal.hidden = true;
  setOnboardError('#onboard-join-error', '');
}

/**
 * P1/P3：初始化成功后在同一页面解锁主控制台（不 window.location.reload、不重启）。
 * 解锁后进入正常刷新/轮询；enterNormalConsole 自身幂等（重复调用不会叠加定时器/监听）。
 */
async function unlockConsole(kind) {
  onboardBusy = false;
  firstRunDisclosureGeneration += 1;
  firstRunDisclosure = null;
  firstRunDisclosureAck = null;
  const firstRunEl = $('#first-run-disclosure');
  if (firstRunEl) firstRunEl.hidden = true;
  const createModal = $('#onboard-create');
  const joinModal = $('#onboard-join');
  if (createModal) createModal.hidden = true;
  if (joinModal) joinModal.hidden = true;
  dismissOnboardingCoach();
  state.locked = false;
  state.provision = null;
  clearLockedChrome();
  lastSettingsSignature = null;
  lastAboutSignature = null;
  await enterNormalConsole();
  showToast(t(kind === 'create' ? 'onboard.create.success' : 'onboard.join.success'));
}

const ONBOARD_ERROR_KEYS = Object.freeze({
  INVALID_NAME: 'onboard.error.invalidName',
  TOKEN_INVALID: 'onboard.error.tokenInvalid',
  TOKEN_EXPIRED: 'onboard.error.tokenExpired',
  TOKEN_REJECTED: 'onboard.error.tokenRejected',
  ENDPOINT_UNREACHABLE: 'onboard.error.endpointUnreachable',
});

/**
 * 共用首启提交路径（P1 端点）：create { cloudName, deviceName } / join { token, deviceName }。
 * 名称校验交给 P1 API（服务端 normalizeProfileName / normalizeDeviceName），失败内联展示。
 */
async function submitOnboard(kind) {
  if (onboardBusy) return;
  const isCreate = kind === 'create';
  const errorId = isCreate ? '#onboard-create-error' : '#onboard-join-error';
  const submit = $(isCreate ? '#onboard-create-submit' : '#onboard-join-submit');
  const deviceName = String($(isCreate ? '#onboard-create-device' : '#onboard-join-device')?.value ?? '').trim();
  const cloudName = String($('#onboard-create-cloud')?.value ?? '').trim();
  const token = String($('#onboard-join-token')?.value ?? '').trim();
  setOnboardError(errorId, '');
  if (isCreate && cloudName.length === 0) {
    setOnboardError(errorId, t('onboard.create.error.cloudName'));
    return;
  }
  if (!isCreate && token.length === 0) {
    setOnboardError(errorId, t('onboard.join.error.token'));
    return;
  }
  onboardBusy = true;
  if (submit) {
    submit.disabled = true;
    submit.dataset.label = submit.textContent;
    submit.textContent = isCreate ? t('onboard.create.busy') : t('onboard.join.busy');
  }
  try {
    const res = await api(isCreate ? '/app/provision/create' : '/app/provision/join', {
      method: 'POST',
      body: {
        confirm: true,
        // 只有披露在被收起前确认“实际可见”才回传 ack；未展示 / 渲染失败 → 服务端保持 pending。
        ...firstRunDisclosureSubmitPayload(firstRunDisclosureAck),
        ...(deviceName ? { deviceName } : {}),
        ...(isCreate && cloudName ? { cloudName } : {}),
        ...(!isCreate ? { token } : {}),
      },
      timeoutMs: isCreate ? 30000 : 45000,
    });
    if (res?.initialized === true) {
      // 同一进程已完成热初始化；同一页面实例进入正常控制台。
      sessionStorage.setItem('mebular_provision', JSON.stringify({ kind, at: Date.now(), result: res }));
      await unlockConsole(kind);
      return;
    }
    setOnboardError(errorId, t('onboard.error.notInitialized'));
  } catch (error) {
    // 重复提交（本进程已热初始化）→ 不裸报错，直接解锁。
    if (error?.status === 409 && error?.payload?.error === 'already_provisioned' && error?.payload?.initialized === true) {
      await unlockConsole(kind);
      return;
    }
    const mappedKey = ONBOARD_ERROR_KEYS[error?.payload?.error];
    const message = getLocale() !== 'zh-CN' && mappedKey
      ? t(mappedKey)
      : displayErrorDetail(error, 'onboard.error.failedFallback');
    setOnboardError(errorId, t('onboard.error.failed', { message }));
  } finally {
    onboardBusy = false;
    if (submit) {
      submit.disabled = false;
      submit.textContent = submit.dataset.label ?? (isCreate ? t('onboard.create.submit') : t('onboard.join.submit'));
      delete submit.dataset.label;
    }
  }
}

/** 锁定态启动：主控制台可见、星图可动，但不取 admin 数据。 */
async function enterLockedConsole(status) {
  state.locked = true;
  state.provision = status ?? null;
  document.body.classList.add('is-locked');
  const app = $('#app');
  if (app) app.dataset.locked = 'true';
  // 星图保留背景 + 本机 ghost 地球仪（不映射任何设备数据）；不请求 /admin/api/overview 等 409 接口。
  stage.start();
  setView('map');
  render();
  // 0.4.0 W1b：全新空 home 先展示一次性披露（不新增控制项），再显示现有上手引导。
  const disclosure = renderFirstRunDisclosure(status);
  showOnboardingCoach();
  // 不阻塞首屏：可见性确认在 rAF 后异步完成；确认前用户操作则不带 ack（fail closed）。
  if (disclosure) void confirmFirstRunDisclosureShown(disclosure.version, disclosure.generation);
  if (status?.phase === 'INITIALIZING') {
    // 极端并发：初始化进行中，入口禁用并给出提示，等待用户重试。
    setOnboardError('#onboard-create-error', t('lock.settings.initializing'));
  }
  // 托盘在「向导态 → 首次加载控制台」时带来的 ?view= 目标也要生效（锁定壳只开设置/提示，不取数据面）。
  await applyConsoleDeepLink(initialViewFromSearch(location.search), { initial: true });
}

let normalConsolePromise = null;
/**
 * P1：初始化成功后在同一页面进入正常控制台（不依赖 window.location.reload 作为恢复路径）。
 * 幂等：正常启动与首启解锁共用同一个 promise，不会重复 startEvents/定时器。
 */
function enterNormalConsole() {
  normalConsolePromise ??= enterNormalConsoleOnce();
  return normalConsolePromise;
}

/**
 * 统一应用控制台深链：启动 ?query 与桌面壳托盘原地导航共用（不重建页面）。
 * initial=true 时只负责启动落点；后续导航先收起无关弹层，再切视图 / 开目标弹层。
 */
async function applyConsoleDeepLink(deepLink, { initial = false } = {}) {
  if (!deepLink) return;
  if (deepLink.view) setView(deepLink.view);
  if (!initial) {
    if (!deepLink.openSettings) $('#settings').hidden = true;
    if (!deepLink.openInvite) {
      $('#invite').hidden = true;
      state.inviteToken = null;
    }
    for (const id of ['about', 'cloud-switch', 'handoff', 'namespace-new-modal']) {
      const el = document.getElementById(id);
      if (el) el.hidden = true;
    }
  }
  // UX-2：?view=connect 别名重定向 → 设置 · AI 助手
  if (deepLink.openSettings) {
    $('#settings').hidden = false;
    renderSettings(deepLink.openSettings);
    if (deepLink.focusSecurity) {
      setTimeout(() => {
        const slot = $('#settings-security-slot');
        if (slot) {
          slot.scrollIntoView({ block: 'start', behavior: 'auto' });
          slot.focus?.();
        }
      }, 0);
    }
    if (deepLink.focusClouds) {
      setTimeout(() => {
        const card = $('#settings-cloud-card');
        if (card) {
          card.scrollIntoView({ block: 'start', behavior: 'auto' });
          card.focus?.({ preventScroll: true });
        }
      }, 0);
    }
  }
  if (deepLink.openInvite) {
    // 锁定态没有可用的邀请数据面：沿用锁定壳的提示，不直接打 409 接口。
    if (state.locked) showLockedToast();
    // 弹层已开着就只显示，不重复生成令牌（重复点托盘不应让旧令牌失效）。
    else if ($('#invite').hidden) await openInvite();
    else $('#invite').hidden = false;
  }
}

async function enterNormalConsoleOnce() {
  // 兼容旧内部路径（P3 起不再用 #provision 遮罩整个 app）。
  const provisionModal = $('#provision');
  if (provisionModal) provisionModal.hidden = true;
  clearLockedChrome();
  dismissOnboardingCoach();
  const appEl = $('#app');
  if (appEl) appEl.hidden = false;
  // R-1 高-3：?view=<视图> 深链（向导②/托盘「连接 AI 助手」的 ?view=connect 落点）；
  // step=device → 进连接页后自动开「邀请设备」
  const deepLink = initialViewFromSearch(location.search);
  // UX-2 补丁 4：桌面壳 + macOS hiddenInset → 顶栏避让交通灯安全区（body 类驱动 CSS）
  document.body.classList.toggle(
    'shell-desktop-darwin',
    Boolean(deepLink.shellDesktop || host.kind === 'desktop') && host.platform === 'darwin',
  );
  stage.start();
  setView(deepLink.view ?? 'map');
  await refresh();
  await applyConsoleDeepLink(deepLink, { initial: true });
  startEvents();
  setInterval(() => {
    if (document.hidden === true) return; // F-PERF-1：隐藏页不轮询，回前台由 visibilitychange 补刷
    refresh();
  }, POLL_MS);
}

// 引导遮罩：点击说明文字/背景关闭；action buttons 由 bindFirstRunCoachActions 处理，不再二次 dismiss。
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || event.defaultPrevented) return;
  if (visibleModalElements().length > 0) return;
  if (!state.locked || $('#onboarding-coach')?.hidden !== false) return;
  event.preventDefault();
  dismissOnboardingCoach();
});
window.addEventListener('resize', () => {
  if ($('#onboarding-coach')?.hidden === false) positionOnboardingCoach();
});

const provisionStatus = await fetchProvisionStatus();
if (provisionStatus && provisionStatus.phase !== 'READY') {
  await enterLockedConsole(provisionStatus);
} else {
  await enterNormalConsole();
}

// 宿主原地导航（桌面托盘 / DSH 桥）：启动完成后再接；启动期间到达的事件由宿主缓冲一次。
host.onConsoleNavigate((search) => {
  if (typeof search !== 'string' || !search.startsWith('?')) return;
  void applyConsoleDeepLink(initialViewFromSearch(search));
});

// 启动完成标记：locale pack 已加载、静态文案已应用、事件已接线。
// UI 冒烟 / 外部壳只在该标记出现后交互，避免在 top-level await 期间点到尚未接线的按钮。
document.documentElement.dataset.consoleReady = '1';
// i18n 首帧门：与 ready 同处解除。此时静态文案已按 locale 应用，主界面替换占位，
// en-US 用户不会看到 index.html 的中文兜底首帧。
document.documentElement.classList.remove('console-booting');
