// Mobile v1 · 桌面主进程的控制器 / 配对 / Join via phone 桥（不 import electron，可单测）
//
// 安全边界：
// - 控制器端点只走本机回环 admin（复用 `/console/` 的 CSRF 双提交）；admin/MCP token 不经
//   渲染器、不写入日志、不放进配对 QR。
// - pairing session 的 secret 只存在于内存与本机 QR 文本中（一次性、≤10 分钟）。
// - 本机 MAS 公共上下文只读取公开字段；带 privateKey 等字段的文件按无效处理。
// - access-client 只用固定 `request --json` 参数启动，不接受渲染器传入命令/路径。

import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { prefetchCsrf } from './wizard.mjs';

export const MOBILE_CONTROLLERS_PATH = '/admin/api/controllers';
export const MOBILE_PAIRING_PATH = '/admin/api/controllers/pairing';
export const MOBILE_REVOKE_PATH = '/admin/api/controllers/revoke';
export const MAS_CONTEXT_FILES = [
  join('mobile-access', 'mas.json'),
  join('mobile-access', 'context.json'),
];
export const ACCESS_CLIENT_COMMAND = 'access-client request --json';

const DEFAULT_TIMEOUT_MS = 12_000;

function loopbackBase(http = { host: '127.0.0.1', port: 7331 }) {
  const host = typeof http.host === 'string' && http.host.length > 0 ? http.host : '127.0.0.1';
  const port = Number.isInteger(http.port) ? http.port : 7331;
  return `http://${host}:${port}`;
}

function csrfHeaders(csrf) {
  return csrf ? { 'x-mebular-csrf': csrf.token, cookie: csrf.cookie } : {};
}

function resultError(status, data, fallbackCode) {
  const payload = data && typeof data === 'object' ? data : {};
  return {
    ok: false,
    status,
    code: typeof payload.error === 'string' ? payload.error : fallbackCode,
    message: typeof payload.message === 'string' ? payload.message : `HTTP ${status}`,
  };
}

async function readJsonResponse(res) {
  try {
    return await res.json();
  } catch {
    return {};
  }
}

/** GET /admin/api/controllers（只读；端点不存在时返回稳定 code，不伪造列表）。 */
export async function listControllersViaApi(fetchImpl, http = { host: '127.0.0.1', port: 7331 }, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const base = loopbackBase(http);
  try {
    const res = await fetchImpl(`${base}${MOBILE_CONTROLLERS_PATH}`, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/json' },
    });
    const data = await readJsonResponse(res);
    if (!res.ok) {
      if (res.status === 404 || res.status === 405) {
        return { ok: false, status: res.status, code: 'controllers_unavailable', message: '此守护版本尚未提供 /admin/api/controllers' };
      }
      return resultError(res.status, data, 'controllers_failed');
    }
    return { ok: true, status: res.status, data };
  } catch (error) {
    return { ok: false, code: 'controllers_unreachable', message: String(error?.message ?? error) };
  }
}

/** POST /admin/api/controllers/pairing（显式本机动作；CSRF + loopback admin）。 */
export async function createPairingViaApi(fetchImpl, http = { host: '127.0.0.1', port: 7331 }, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const base = loopbackBase(http);
  try {
    const csrf = await prefetchCsrf(fetchImpl, base, timeoutMs);
    const res = await fetchImpl(`${base}${MOBILE_PAIRING_PATH}`, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        ...csrfHeaders(csrf),
      },
      body: '{}',
    });
    const data = await readJsonResponse(res);
    if (!res.ok) {
      if (res.status === 404 || res.status === 405) {
        return { ok: false, status: res.status, code: 'controllers_unavailable', message: '此守护版本尚未提供 /admin/api/controllers/pairing' };
      }
      return resultError(res.status, data, 'pairing_failed');
    }
    // 端点若只返回 session（PR1 当前形态），把本机 MAS 公共上下文附上；没有上下文时
    // 控制台会显示 PAIRING_CONTEXT_INCOMPLETE，而不是生成假二维码。
    const context = options.context ?? readMasContext({ home: options.home });
    return {
      ok: true,
      status: res.status,
      data: context && !data.context && !data.payload ? { ...data, context } : data,
    };
  } catch (error) {
    return { ok: false, code: 'pairing_unreachable', message: String(error?.message ?? error) };
  }
}

/** POST /admin/api/controllers/revoke（二次确认在 UI；服务端写 controller_revoke）。 */
export async function revokeControllerViaApi(fetchImpl, http, grantId, subject, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const id = String(grantId ?? '').trim();
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(id)) {
    return { ok: false, code: 'bad_request', message: 'grantId 非法' };
  }
  const body = { grantId: id };
  const subjectId = String(subject ?? '').trim();
  if (subjectId.length > 0) {
    if (!/^[0-9a-f]{64}$/i.test(subjectId)) {
      return { ok: false, code: 'bad_request', message: 'subject 必须是 64 位 hex' };
    }
    body.subject = subjectId;
  }
  const base = loopbackBase(http ?? {});
  try {
    const csrf = await prefetchCsrf(fetchImpl, base, timeoutMs);
    const res = await fetchImpl(`${base}${MOBILE_REVOKE_PATH}`, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        ...csrfHeaders(csrf),
      },
      body: JSON.stringify(body),
    });
    const data = await readJsonResponse(res);
    if (!res.ok) {
      if (res.status === 404 || res.status === 405) {
        return { ok: false, status: res.status, code: 'controllers_unavailable', message: '此守护版本尚未提供 /admin/api/controllers/revoke' };
      }
      return resultError(res.status, data, 'revoke_failed');
    }
    return { ok: true, status: res.status, data };
  } catch (error) {
    return { ok: false, code: 'revoke_unreachable', message: String(error?.message ?? error) };
  }
}

// ---------------------------------------------------------------------------
// 本机 MAS 公共上下文（公开字段；不读私钥、不读 token）
// ---------------------------------------------------------------------------

const FORBIDDEN_CONTEXT_KEYS = /private|secret|token|passphrase|password|seed/i;

function containsForbiddenKey(value) {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((entry) => containsForbiddenKey(entry));
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_CONTEXT_KEYS.test(key)) return true;
    if (containsForbiddenKey(entry)) return true;
  }
  return false;
}

function safeString(value, max = 4096) {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
}

function safeRelayUrls(value) {
  if (!Array.isArray(value)) return null;
  const urls = value
    .filter((item) => typeof item === 'string' && /^(https?|wss?):\/\//i.test(item) && item.length <= 2048)
    .slice(0, 16);
  return urls.length > 0 ? urls : null;
}

/**
 * 归一化本机 MAS 公共上下文。只保留 PairingPayload 需要的公开字段；
 * 发现私钥/secret/token 字段直接拒绝整份上下文（fail closed）。
 */
export function normalizeMasContext(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (containsForbiddenKey(raw)) return null;
  const record = raw.context && typeof raw.context === 'object' ? raw.context : raw;
  const network = record.network && typeof record.network === 'object' ? record.network : null;
  const mas = record.mas && typeof record.mas === 'object' ? record.mas : null;
  if (!network || !mas) return null;
  const networkId = safeString(network.id, 128);
  const networkName = safeString(network.name, 128);
  const masterPublicKey = safeString(network.masterPublicKey, 256);
  const fingerprint = safeString(network.fingerprint ?? record.networkFingerprint, 128);
  const masId = safeString(mas.id, 128);
  const signPublicKey = safeString(mas.signPublicKey, 256);
  const encPublicKey = safeString(mas.encPublicKey, 256);
  const relayUrls = safeRelayUrls(mas.relayUrls ?? record.relayUrls);
  const topicId = safeString(mas.topicId ?? record.topicId, 256);
  if (!networkId || !networkName || !masterPublicKey || !fingerprint
    || !masId || !signPublicKey || !encPublicKey || !relayUrls || !topicId) {
    return null;
  }
  return {
    v: 1,
    network: { id: networkId, name: networkName, masterPublicKey, fingerprint },
    mas: { id: masId, signPublicKey, encPublicKey, relayUrls, topicId },
  };
}

/** 读取 `<home>/mobile-access/{mas,context}.json`；不存在/非法一律 null（不猜测）。 */
export function readMasContext({ home, readFileImpl = readFileSync, existsImpl = existsSync } = {}) {
  if (typeof home !== 'string' || home.length === 0) return null;
  for (const relative of MAS_CONTEXT_FILES) {
    const file = join(home, relative);
    try {
      if (!existsImpl(file)) continue;
      const parsed = JSON.parse(readFileImpl(file, 'utf-8'));
      const normalized = normalizeMasContext(parsed);
      if (normalized) return normalized;
    } catch {
      // 继续尝试下一个候选；损坏文件不会变成假上下文。
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// access-client（Join via phone）
// ---------------------------------------------------------------------------

export const ACCESS_CLIENT_CANDIDATES = Object.freeze([
  join('mobile', 'access-client', 'dist', 'access-client.mjs'),
  join('mobile', 'access-client', 'dist', 'cli.mjs'),
  join('mobile', 'access-client', 'dist', 'index.mjs'),
  join('mobile', 'access-client', 'bin', 'access-client.mjs'),
  join('mobile', 'access-client', 'access-client'),
  join('mobile', 'access-client', 'access-client.exe'),
]);

export const ACCESS_CLIENT_REPO_CANDIDATES = Object.freeze([
  join('mobile', 'apps', 'access-client', 'dist', 'access-client.mjs'),
  join('mobile', 'apps', 'access-client', 'dist', 'cli.mjs'),
  join('mobile', 'apps', 'access-client', 'dist', 'index.mjs'),
  join('mobile', 'apps', 'access-client', 'bin', 'access-client.mjs'),
]);

function candidateKind(path) {
  return /\.(?:mjs|cjs|js)$/i.test(path) ? 'node' : 'binary';
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * 解析随包/开发态的 access-client。渲染器不能指定路径；只接受固定候选与
 * `MEBULAR_ACCESS_CLIENT`（部署方可配置的绝对路径）。
 */
export function resolveAccessClient({
  env = process.env,
  resourcesPath = process.resourcesPath,
  repoRoot = join(import.meta.dirname, '..', '..', '..', '..'),
} = {}) {
  const checked = [];
  const configured = typeof env?.MEBULAR_ACCESS_CLIENT === 'string' ? env.MEBULAR_ACCESS_CLIENT.trim() : '';
  if (configured) {
    const absolute = isAbsolute(configured) ? configured : resolve(configured);
    checked.push(absolute);
    if (isFile(absolute)) {
      return { available: true, path: absolute, kind: candidateKind(absolute), source: 'env', checked };
    }
  }
  if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
    for (const relative of ACCESS_CLIENT_CANDIDATES) {
      const path = join(resourcesPath, relative);
      checked.push(path);
      if (isFile(path)) return { available: true, path, kind: candidateKind(path), source: 'bundled', checked };
    }
  }
  if (typeof repoRoot === 'string' && repoRoot.length > 0) {
    for (const relative of ACCESS_CLIENT_REPO_CANDIDATES) {
      const path = join(repoRoot, relative);
      checked.push(path);
      if (isFile(path)) return { available: true, path, kind: candidateKind(path), source: 'development', checked };
    }
  }
  return { available: false, checked };
}

/** 固定参数；home 只作为参数值，不拼接 shell。 */
export function accessClientArgs({ client, home }) {
  const kind = client?.kind === 'binary' ? 'binary' : 'node';
  const args = ['request', '--json'];
  if (typeof home === 'string' && home.length > 0) args.push('--home', home);
  return kind === 'node' ? [client.path, ...args] : args;
}

export function accessClientCommand({ home } = {}) {
  return typeof home === 'string' && home.length > 0
    ? `${ACCESS_CLIENT_COMMAND} --home ${home}`
    : ACCESS_CLIENT_COMMAND;
}

const ALLOWED_JOIN_STATES = new Set([
  'starting', 'waiting', 'approved', 'installed', 'restart-required', 'restarting',
  'denied', 'expired', 'failed', 'cancelled', 'exited',
]);

/**
 * 解析 access-client 的一行 JSON 事件。
 * 约定（Desktop adapter v1）：
 *   {"type":"qr","uri":"mebular://access?d=..."}
 *   {"type":"state","state":"waiting|approved|installed|restart-required|denied|expired"}
 *   {"type":"error","code":"...","message":"..."}
 * 也接受裸 `mebular://access` 行与 event/status 别名；其它非 JSON 日志忽略。
 */
export function parseAccessClientEvent(line) {
  const text = String(line ?? '').trim();
  if (!text) return null;
  if (text.startsWith('mebular://access?d=')) return { type: 'qr', uri: text };
  if (!text.startsWith('{')) return null;
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (data === null || typeof data !== 'object') return null;
  const type = String(data.type ?? data.event ?? '').toLowerCase();
  if (type === 'qr' || type === 'access-qr' || type === 'access_qr') {
    const uri = typeof data.uri === 'string' ? data.uri : typeof data.url === 'string' ? data.url : '';
    if (!uri.startsWith('mebular://access?d=')) return null;
    return {
      type: 'qr',
      uri,
      ...(typeof data.qrSvg === 'string' && data.qrSvg.startsWith('<svg') ? { qrSvg: data.qrSvg } : {}),
    };
  }
  if (type === 'state' || type === 'status') {
    const state = String(data.state ?? data.status ?? '').toLowerCase();
    if (!ALLOWED_JOIN_STATES.has(state)) return null;
    return { type: 'state', state };
  }
  if (type === 'error') {
    return {
      type: 'error',
      code: typeof data.code === 'string' ? data.code : 'ACCESS_CLIENT_ERROR',
      message: typeof data.message === 'string' ? data.message : '',
    };
  }
  return null;
}

/** 日志脱敏（access-client 的 stderr 可能带路径/令牌；只保留首行摘要）。 */
export function redactAccessClientText(text, max = 240) {
  return String(text ?? '')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=#-]{8,}/gi, '$1[redacted]')
    .replace(/\b(meb_[A-Za-z0-9_-]{6,})\b/g, 'meb_[redacted]')
    .replace(/((?:token|secret|password|privateKey)\s*[=:]\s*)[^\s"']+/gi, '$1[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * 启动一次 access request 会话（真实子进程）。返回快照读取器/取消器；
 * 不把 stderr 全量、admin/MCP token 或私钥暴露给渲染器。
 */
export function createJoinSession({
  client,
  home,
  spawnFn,
  env = process.env,
  now = () => Date.now(),
} = {}) {
  if (!client || client.available !== true || typeof client.path !== 'string') {
    throw new Error('access-client 不可用');
  }
  if (typeof spawnFn !== 'function') throw new Error('缺少 spawnFn');
  const args = accessClientArgs({ client, home });
  const state = {
    ok: true,
    status: 'starting',
    uri: null,
    qrDataUrl: null,
    error: null,
    startedAt: now(),
    updatedAt: now(),
    exitCode: null,
    source: client.source ?? 'bundled',
  };
  let stopped = false;
  let stderrTail = '';
  const child = spawnFn(client.kind === 'node' ? process.execPath : client.path, args, {
    env: { ...env, MEBULAR_ACCESS_REQUEST: 'desktop' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  state.pid = Number.isInteger(child?.pid) ? child.pid : null;

  const update = (patch) => {
    Object.assign(state, patch, { updatedAt: now() });
  };

  const onLine = (line) => {
    const event = parseAccessClientEvent(line);
    if (!event) return;
    if (event.type === 'qr') {
      state.uri = event.uri;
      if (event.qrSvg) state.qrSvg = event.qrSvg;
      // access-client 已给出请求二维码 = 正在等待手机批准；不跳过 approved/installed。
      if (state.status === 'starting') update({ status: 'waiting' });
      return;
    }
    if (event.type === 'state') {
      update({ status: event.state, ...(event.state === 'failed' ? { error: state.error ?? { code: 'ACCESS_CLIENT_FAILED', message: '' } } : {}) });
      return;
    }
    if (event.type === 'error') {
      update({ status: 'failed', error: { code: event.code, message: redactAccessClientText(event.message) } });
    }
  };

  let buffer = '';
  child?.stdout?.setEncoding?.('utf8');
  child?.stdout?.on?.('data', (chunk) => {
    buffer += String(chunk);
    for (;;) {
      const index = buffer.indexOf('\n');
      if (index === -1) break;
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      onLine(line);
    }
    if (buffer.length > 64 * 1024) buffer = buffer.slice(-4096);
  });
  child?.stderr?.setEncoding?.('utf8');
  child?.stderr?.on?.('data', (chunk) => {
    stderrTail = redactAccessClientText(`${stderrTail} ${String(chunk)}`, 600);
  });
  const finish = (code, signal) => {
    state.exitCode = Number.isInteger(code) ? code : null;
    if (buffer.trim()) onLine(buffer);
    buffer = '';
    if (stopped) return;
    const terminal = ['approved', 'installed', 'restart-required', 'denied', 'expired', 'failed', 'cancelled'].includes(state.status);
    if (!terminal) {
      update(code === 0
        ? { status: 'exited' }
        : { status: 'failed', error: { code: 'ACCESS_CLIENT_FAILED', message: stderrTail || `access-client 退出（${code ?? signal ?? 'unknown'}）` } });
    }
  };
  child?.on?.('error', (error) => {
    update({ status: 'failed', error: { code: 'ACCESS_CLIENT_SPAWN_FAILED', message: redactAccessClientText(error?.message ?? error) } });
  });
  child?.on?.('exit', (code, signal) => finish(code, signal));

  return {
    child,
    snapshot() {
      const { qrSvg: _qrSvg, ...rest } = state;
      return { ...rest };
    },
    setQrDataUrl(dataUrl) {
      if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/svg+xml;base64,')) {
        state.qrDataUrl = dataUrl;
      }
    },
    cancel() {
      if (stopped) return;
      stopped = true;
      if (state.status !== 'installed' && state.status !== 'restart-required') {
        update({ status: 'cancelled' });
      }
      try { child?.kill?.('SIGTERM'); } catch { /* 已退出 */ }
    },
  };
}

/** 只允许桌面预览合法的 access URI；不安装证书。 */
export function validateAccessUri(uri) {
  const text = String(uri ?? '').trim();
  if (text.length === 0 || text.length > 8192) return { ok: false, code: 'BAD_URI', message: '链接为空或过长' };
  if (!text.startsWith('mebular://access?d=')) return { ok: false, code: 'BAD_URI', message: '不是 mebular://access 链接' };
  const encoded = text.slice('mebular://access?d='.length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return { ok: false, code: 'BAD_URI', message: '链接编码非法' };
  try {
    const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(Buffer.from(normalized, 'base64').toString('utf-8'));
    if (payload?.v !== 1 || payload?.type !== 'access') return { ok: false, code: 'BAD_URI', message: '不是 access 请求载荷' };
  } catch {
    return { ok: false, code: 'BAD_URI', message: '链接载荷无法解析' };
  }
  return { ok: true, uri: text };
}
