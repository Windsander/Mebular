// Mobile controllers · 纯数据层（无 DOM / 无网络）
//
// 边界（MOBILE_CONTRACT §6/§7 + DESKTOP_INTEGRATION）：
// - 只构造/渲染控制器授权与配对载荷；不签发 grant、不持有控制器私钥。
// - pairing secret 是**一次性公开 QR 内容**，不落 localStorage、不写日志。
// - 端点未提供 MAS 传输公钥 / relay / topic 时明确报 PAIRING_CONTEXT_INCOMPLETE，
//   绝不伪造二维码或 grant。
//
// 该文件同时被控制台 UI 与单测使用；保持零依赖，便于在浏览器与 Node 下运行。

/** PairingPayload 的 wire 版本（MOBILE_CONTRACT §6.1）。 */
export const PAIRING_PAYLOAD_VERSION = 1;
export const PAIRING_URI_PREFIX = 'mebular://pair?d=';
export const ACCESS_URI_PREFIX = 'mebular://access?d=';
export const PAIRING_MAX_TTL_MS = 10 * 60_000;

/** 当前服务端端点（PR1）尚未合并时的稳定错误码。 */
export const MOBILE_UNAVAILABLE = 'controllers_unavailable';
export const PAIRING_CONTEXT_INCOMPLETE = 'PAIRING_CONTEXT_INCOMPLETE';


/** 与 mobile/packages/protocol canonicalJson 相同的排序/安全整数规则。 */
export function canonicalJson(value) {
  return canonicalValue(value);
}

function canonicalValue(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('canonicalJson: only safe integers are allowed');
    return String(value);
  }
  if (type === 'string') return JSON.stringify(value);
  if (type === 'undefined') throw new Error('canonicalJson: undefined is not a value');
  if (type === 'bigint' || type === 'symbol' || type === 'function') {
    throw new Error(`canonicalJson: unsupported type ${type}`);
  }
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalValue(entry)).join(',')}]`;
  if (type === 'object') {
    const record = value;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined);
    keys.sort(compareCodePoints);
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalValue(record[key])}`).join(',')}}`;
  }
  throw new Error('canonicalJson: unsupported value');
}

function compareCodePoints(a, b) {
  const left = Array.from(a);
  const right = Array.from(b);
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const delta = left[index].codePointAt(0) - right[index].codePointAt(0);
    if (delta !== 0) return delta;
  }
  return left.length - right.length;
}

/** UTF-8 JSON → base64url（无 padding）；浏览器/Node 共用。 */
export function base64urlJson(value) {
  const bytes = new TextEncoder().encode(canonicalJson(value));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 解码 `mebular://access?d=` / `mebular://pair?d=` 的 d 参数（只读校验用）。 */
export function decodeMebularUri(uri) {
  const text = String(uri ?? '').trim();
  if (!text.startsWith(PAIRING_URI_PREFIX) && !text.startsWith(ACCESS_URI_PREFIX)) {
    return { ok: false, code: 'BAD_URI' };
  }
  const encoded = text.slice(text.indexOf('d=') + 2);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return { ok: false, code: 'BAD_URI' };
  try {
    const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    return payload && typeof payload === 'object'
      ? { ok: true, payload }
      : { ok: false, code: 'BAD_URI' };
  } catch {
    return { ok: false, code: 'BAD_URI' };
  }
}

/** `/admin/api/controllers` 列表响应归一化；未知形状返回空列表 + malformed 标记。 */
export function normalizeControllersResponse(data) {
  const record = data && typeof data === 'object' ? data : {};
  const raw = Array.isArray(record.controllers)
    ? record.controllers
    : Array.isArray(record.grants) ? record.grants : [];
  const revokes = Array.isArray(record.revoked)
    ? record.revoked
    : Array.isArray(record.revokes)
      ? record.revokes
      : Array.isArray(record.revocations) ? record.revocations : [];
  const entries = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue;
    const grant = item.grant && typeof item.grant === 'object' ? item.grant : item;
    if (typeof grant.grantId !== 'string' || grant.grantId.length === 0) continue;
    entries.push({
      grant,
      lastSeen: Number.isSafeInteger(item.lastSeen) ? item.lastSeen : (Number.isSafeInteger(grant.lastSeen) ? grant.lastSeen : null),
    });
  }
  return {
    malformed: !Array.isArray(record.controllers) && !Array.isArray(record.grants),
    entries,
    revokes: revokes.filter((item) => item && typeof item === 'object' && typeof item.grantId === 'string'),
  };
}

/**
 * 按撤销/过期切分控制器列表。
 * @returns {{ active: Array, revoked: Array, expired: Array, revokeCount: number }}
 */
export function controllerLists(data, now = Date.now()) {
  const normalized = normalizeControllersResponse(data);
  const revokedIds = new Set(normalized.revokes.map((item) => item.grantId));
  const active = [];
  const revoked = [];
  const expired = [];
  for (const entry of normalized.entries) {
    const grant = entry.grant;
    const row = {
      grantId: grant.grantId,
      name: typeof grant.subject?.name === 'string' ? grant.subject.name : '',
      platform: grant.subject?.platform === 'android' ? 'android' : 'ios',
      subject: typeof grant.subject?.id === 'string' ? grant.subject.id : '',
      scope: Array.isArray(grant.scope) ? grant.scope.filter((item) => typeof item === 'string') : [],
      maxSecurityTier: ['low', 'medium', 'high'].includes(grant.maxSecurityTier) ? grant.maxSecurityTier : 'low',
      issuedAt: Number.isSafeInteger(grant.issuedAt) ? grant.issuedAt : null,
      expiresAt: Number.isSafeInteger(grant.expiresAt) ? grant.expiresAt : null,
      lastSeen: entry.lastSeen,
      status: 'active',
    };
    if (revokedIds.has(row.grantId)) {
      row.status = 'revoked';
      revoked.push(row);
    } else if (row.expiresAt !== null && row.expiresAt <= now) {
      row.status = 'expired';
      expired.push(row);
    } else {
      active.push(row);
    }
  }
  const byIssued = (a, b) => (b.issuedAt ?? 0) - (a.issuedAt ?? 0);
  return {
    active: active.sort(byIssued),
    revoked: revoked.sort(byIssued),
    expired: expired.sort(byIssued),
    revokeCount: normalized.revokes.length,
  };
}

/** `POST /admin/api/controllers/revoke` 的 body（PR1 要求 grantId；subject 缺失时由服务端查）。 */
export function revokeRequestBody(row) {
  if (!row || typeof row.grantId !== 'string' || row.grantId.length === 0) return null;
  const body = { grantId: row.grantId };
  if (typeof row.subject === 'string' && /^[0-9a-f]{64}$/i.test(row.subject)) body.subject = row.subject;
  return body;
}

function normalizedSession(data) {
  const record = data && typeof data === 'object' ? data : {};
  const candidate = record.pairing ?? record.session
    ?? (typeof record.sessionId === 'string' ? record : null);
  if (!candidate || typeof candidate !== 'object') return null;
  const sessionId = typeof candidate.sessionId === 'string'
    ? candidate.sessionId
    : typeof candidate.id === 'string' ? candidate.id : '';
  const secret = typeof candidate.secret === 'string' ? candidate.secret : '';
  const expiresAt = Number.isSafeInteger(candidate.expiresAt) ? candidate.expiresAt : null;
  if (!sessionId || !secret || expiresAt === null) return null;
  return { id: sessionId, secret, expiresAt };
}

function normalizedContext(data) {
  const record = data && typeof data === 'object' ? data : {};
  const context = record.context && typeof record.context === 'object'
    ? record.context
    : record.pairingContext && typeof record.pairingContext === 'object'
      ? record.pairingContext
      : record;
  const network = record.network && typeof record.network === 'object'
    ? record.network
    : context.network && typeof context.network === 'object' ? context.network : null;
  const mas = record.mas && typeof record.mas === 'object'
    ? record.mas
    : context.mas && typeof context.mas === 'object' ? context.mas : null;
  const relayUrls = Array.isArray(record.relayUrls)
    ? record.relayUrls
    : Array.isArray(mas?.relayUrls)
      ? mas.relayUrls
      : Array.isArray(context.relayUrls) ? context.relayUrls : null;
  const topicId = typeof record.topicId === 'string'
    ? record.topicId
    : typeof mas?.topicId === 'string'
      ? mas.topicId
      : typeof context.topicId === 'string' ? context.topicId : null;
  return { network, mas, relayUrls, topicId };
}

/**
 * 从端点响应（以及本机 MAS 公共上下文）构造 PairingPayload。
 * 只要缺一个字段就返回缺项列表；调用方必须显示不可用/待集成，不能生成假 QR。
 */
export function buildPairingPayload(data, { now = Date.now() } = {}) {
  const record = data && typeof data === 'object' ? data : {};
  if (record.payload && typeof record.payload === 'object' && record.payload.type === 'pair') {
    return validatePairingPayload(record.payload, now);
  }
  const session = normalizedSession(record);
  const { network, mas, relayUrls, topicId } = normalizedContext(record);
  const missing = [];
  if (!session) missing.push('session');
  if (!network || typeof network.id !== 'string' || !network.id) missing.push('network.id');
  if (!network || typeof network.name !== 'string' || !network.name) missing.push('network.name');
  if (!network || typeof network.masterPublicKey !== 'string' || !network.masterPublicKey) missing.push('network.masterPublicKey');
  if (!network || typeof network.fingerprint !== 'string' || !network.fingerprint) missing.push('network.fingerprint');
  if (!mas || typeof mas.id !== 'string' || !mas.id) missing.push('mas.id');
  if (!mas || typeof mas.signPublicKey !== 'string' || !mas.signPublicKey) missing.push('mas.signPublicKey');
  if (!mas || typeof mas.encPublicKey !== 'string' || !mas.encPublicKey) missing.push('mas.encPublicKey');
  if (!Array.isArray(relayUrls) || relayUrls.length === 0 || relayUrls.some((url) => typeof url !== 'string' || url.length === 0)) {
    missing.push('relayUrls');
  }
  if (typeof topicId !== 'string' || topicId.length === 0) missing.push('topicId');
  if (missing.length > 0) return { ok: false, code: PAIRING_CONTEXT_INCOMPLETE, missing };
  if (session.expiresAt <= now) return { ok: false, code: 'PAIRING_EXPIRED', missing: [] };
  const payload = {
    v: PAIRING_PAYLOAD_VERSION,
    type: 'pair',
    network: {
      id: network.id,
      name: network.name,
      masterPublicKey: network.masterPublicKey,
      fingerprint: network.fingerprint,
    },
    mas: {
      id: mas.id,
      signPublicKey: mas.signPublicKey,
      encPublicKey: mas.encPublicKey,
      relayUrls: [...relayUrls],
      topicId,
    },
    session: {
      id: session.id,
      secret: session.secret,
      expiresAt: session.expiresAt,
    },
    issuedAt: Number.isSafeInteger(record.issuedAt) ? record.issuedAt : now,
  };
  return { ok: true, payload, uri: `${PAIRING_URI_PREFIX}${base64urlJson(payload)}` };
}

function validatePairingPayload(payload, now) {
  const missing = [];
  if (payload.v !== PAIRING_PAYLOAD_VERSION) missing.push('v');
  if (payload.type !== 'pair') missing.push('type');
  for (const key of ['id', 'name', 'masterPublicKey', 'fingerprint']) {
    if (typeof payload.network?.[key] !== 'string' || payload.network[key].length === 0) missing.push(`network.${key}`);
  }
  for (const key of ['id', 'signPublicKey', 'encPublicKey', 'topicId']) {
    if (typeof payload.mas?.[key] !== 'string' || payload.mas[key].length === 0) missing.push(`mas.${key}`);
  }
  if (!Array.isArray(payload.mas?.relayUrls) || payload.mas.relayUrls.length === 0) missing.push('mas.relayUrls');
  if (typeof payload.session?.id !== 'string' || !payload.session.id) missing.push('session.id');
  if (typeof payload.session?.secret !== 'string' || !payload.session.secret) missing.push('session.secret');
  if (!Number.isSafeInteger(payload.session?.expiresAt)) missing.push('session.expiresAt');
  if (!Number.isSafeInteger(payload.issuedAt)) missing.push('issuedAt');
  if (missing.length > 0) return { ok: false, code: PAIRING_CONTEXT_INCOMPLETE, missing };
  if (payload.session.expiresAt <= now) return { ok: false, code: 'PAIRING_EXPIRED', missing: [] };
  return { ok: true, payload, uri: `${PAIRING_URI_PREFIX}${base64urlJson(payload)}` };
}

/** 倒计时（仅 UI 展示；不延长端点 TTL）。 */
export function pairingCountdown(expiresAt, now = Date.now()) {
  if (!Number.isSafeInteger(expiresAt)) return { expired: true, remainingMs: 0, text: '00:00' };
  const remainingMs = Math.max(0, expiresAt - now);
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return {
    expired: remainingMs <= 0,
    remainingMs,
    text: `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`,
  };
}

/** 稳定错误码 → UI key（console.js 只负责翻译）。 */
export function controllerErrorKey(error) {
  const code = String(error?.payload?.error ?? error?.payload?.code ?? error?.code ?? '').trim();
  if (code === MOBILE_UNAVAILABLE || error?.status === 404 || error?.status === 405) return 'settings.mobile.unavailable.body';
  if (code === 'forbidden' || error?.status === 403) return 'settings.mobile.error.forbidden';
  if (code === PAIRING_CONTEXT_INCOMPLETE) return 'settings.mobile.pair.incomplete';
  return 'settings.mobile.error.generic';
}

/** 校验控制台粘贴的 `mebular://access` 链接（不安装证书）。 */
export function summarizeAccessUri(uri, now = Date.now()) {
  const decoded = decodeMebularUri(uri);
  if (!decoded.ok) return decoded;
  const payload = decoded.payload;
  if (payload.type !== 'access' || payload.v !== 1) return { ok: false, code: 'BAD_ACCESS_PAYLOAD' };
  const expiresAt = Number.isSafeInteger(payload.expiresAt) ? payload.expiresAt : null;
  return {
    ok: true,
    uri: String(uri).trim(),
    device: {
      name: typeof payload.device?.name === 'string' ? payload.device.name : '',
      platform: typeof payload.device?.platform === 'string' ? payload.device.platform : '',
    },
    networkHint: payload.networkHint && typeof payload.networkHint === 'object' ? payload.networkHint : null,
    expiresAt,
    expired: expiresAt !== null && expiresAt <= now,
  };
}

