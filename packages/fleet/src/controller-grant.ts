// Mobile v1 · ControllerGrant（MOBILE_CONTRACT §6/§7）。
//
// 边界：
// - 只签发/校验移动端控制器授权；不实现 App/MAS，不引入 mobile 包依赖。
// - pairing secret 只存 sha256；grant 私钥只在本机 identity 内使用，绝不落盘/记录。
// - canonical JSON 与移动端 `packages/protocol/src/canonical.ts` 逐字节一致（键排序、安全整数）。
// - 撤销是 `__policy__` 事件：`controller_revoke` / data key `controllerRevoke`；旧对端忽略。

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { verifyCertificateChain, type DeviceCertificate } from '@mebular/core';
import {
  appendSecurityRecord,
  listPolicyEvents,
  readPrivateJson,
  sha256Hex,
  writePrivateFile,
  type PolicyEvent,
  type SecurityApp,
} from './security.js';

export const CONTROLLER_GRANT_EVENT = 'controller_grant';
export const CONTROLLER_REVOKE_EVENT = 'controller_revoke';

export const CONTROLLER_PAIRING_FILE = 'mobile-controller-pairing.json';
export const CONTROLLER_PAIRING_TTL_MS = 10 * 60_000;
export const CONTROLLER_PAIRING_MAX_TTL_MS = CONTROLLER_PAIRING_TTL_MS;
export const CONTROLLER_GRANT_TTL_MS = 30 * 24 * 60 * 60_000;
/** MOBILE_CONTRACT rev2 §7：maximum grant TTL is 90 days (default remains 30 days). */
export const CONTROLLER_GRANT_MAX_TTL_MS = 90 * 24 * 60 * 60_000;
export const CONTROLLER_PAIRING_SECRET_BYTES = 32;

export const CONTROLLER_GRANT_SCOPES = [
  'access.approve',
  'access.invite',
  'task.submit',
  'task.read',
  'controller.self.revoke',
] as const;

export type ControllerScope = (typeof CONTROLLER_GRANT_SCOPES)[number];
export type ControllerPlatform = 'ios' | 'android';
export type ControllerMaxSecurityTier = 'low' | 'medium' | 'high';

export const DEFAULT_CONTROLLER_GRANT_SCOPES: readonly ControllerScope[] = CONTROLLER_GRANT_SCOPES;
export const DEFAULT_CONTROLLER_MAX_SECURITY_TIER: ControllerMaxSecurityTier = 'high';

const TIER_RANK: Record<ControllerMaxSecurityTier, number> = { low: 1, medium: 2, high: 3 };
const MAX_PAIRING_SESSIONS = 128;

// ---------------------------------------------------------------------------
// Wire types（与 MOBILE_CONTRACT §7 对齐）
// ---------------------------------------------------------------------------

export interface ControllerGrantNetwork {
  id: string;
  name: string;
  /** base64url Ed25519（用户主密钥） */
  masterPublicKey: string;
}

export interface ControllerGrantSubject {
  /** hex(sha256(base64urlToBytes(signPublicKey))) */
  id: string;
  /** base64url P-256 */
  signPublicKey: string;
  /** base64url P-256 */
  encPublicKey: string;
  platform: ControllerPlatform;
  name: string;
}

export interface ControllerGrantIssuer {
  deviceId: string;
  /** leaf -> root */
  certificateChain: DeviceCertificate[];
}

export interface ControllerGrant {
  v: 1;
  grantId: string;
  network: ControllerGrantNetwork;
  subject: ControllerGrantSubject;
  issuer: ControllerGrantIssuer;
  scope: ControllerScope[];
  maxSecurityTier: ControllerMaxSecurityTier;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
  sigAlg: 'Ed25519';
  /** base64（不是 base64url），与移动端 grant.ts 一致 */
  signature: string;
}

export interface ControllerRevokeRecord {
  grantId: string;
  subject: string;
  issuedAt: number;
  note?: string;
}

// ---------------------------------------------------------------------------
// Canonical JSON / 编码
// ---------------------------------------------------------------------------

function compareCodePoints(a: string, b: string): number {
  const aa = Array.from(a);
  const bb = Array.from(b);
  const len = Math.min(aa.length, bb.length);
  for (let i = 0; i < len; i += 1) {
    const ac = aa[i]!.codePointAt(0)!;
    const bc = bb[i]!.codePointAt(0)!;
    if (ac !== bc) return ac - bc;
  }
  return aa.length - bb.length;
}

/** 与移动端 canonicalJson 相同的规则：键排序、安全整数、undefined 成员省略。 */
export function canonicalControllerGrantJson(value: unknown): string {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value) || !Number.isSafeInteger(value)) {
      throw new Error('canonicalJson: only safe integers are allowed');
    }
    return String(value);
  }
  if (type === 'string') return JSON.stringify(value);
  if (type === 'undefined') throw new Error('canonicalJson: undefined is not a value');
  if (type === 'bigint' || type === 'symbol' || type === 'function') {
    throw new Error(`canonicalJson: unsupported type ${type}`);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalControllerGrantJson(entry)).join(',')}]`;
  }
  if (type === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined);
    keys.sort(compareCodePoints);
    const parts: string[] = [];
    for (const key of keys) {
      parts.push(`${JSON.stringify(key)}:${canonicalControllerGrantJson(record[key])}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new Error('canonicalJson: unsupported value');
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export function bytesToBase64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64urlToBytes(value: string): Uint8Array {
  if (typeof value !== 'string' || value.length === 0 || !BASE64URL_RE.test(value) || value.length % 4 === 1) {
    throw new Error('base64url 非法');
  }
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  return new Uint8Array(Buffer.from(normalized, 'base64'));
}

/** P-256 公钥：base64url 必须解码为 65 字节未压缩点（首字节 0x04）。 */
export function decodeP256PublicKey(value: string): Uint8Array {
  const bytes = base64urlToBytes(value);
  if (bytes.length !== 65 || bytes[0] !== 0x04) {
    throw new Error('必须是 65 字节未压缩 P-256 公钥（首字节 0x04）');
  }
  return bytes;
}

function sha256BytesHex(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

/** `controllerId` / `subject.id`：hex(sha256(signPublicKey bytes))。 */
export function controllerIdFromSignPublicKey(signPublicKey: string): string {
  return sha256BytesHex(base64urlToBytes(signPublicKey));
}

export function controllerGrantSigningBytes(grant: ControllerGrant): Uint8Array {
  const { signature: _signature, ...unsigned } = grant;
  return new TextEncoder().encode(canonicalControllerGrantJson(unsigned));
}

export function controllerGrantHasScope(grant: ControllerGrant, scope: ControllerScope): boolean {
  return grant.scope.includes(scope);
}

export function controllerTierAtMost(actual: ControllerMaxSecurityTier, max: ControllerMaxSecurityTier): boolean {
  return TIER_RANK[actual] <= TIER_RANK[max];
}

function normalizeName(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`${field} 必须是字符串`);
  const normalized = value.normalize('NFC');
  if (normalized.trim().length === 0) throw new Error(`${field} 不能为空`);
  if (normalized.length > 64) throw new Error(`${field} 过长（最多 64 字符）`);
  return normalized;
}

function normalizePlatform(value: unknown): ControllerPlatform {
  if (value !== 'ios' && value !== 'android') throw new Error('platform 必须是 ios|android');
  return value;
}

function normalizeScopes(input: readonly ControllerScope[] | undefined): ControllerScope[] {
  if (input === undefined) return [...DEFAULT_CONTROLLER_GRANT_SCOPES];
  if (!Array.isArray(input) || input.length === 0) throw new Error('scope 必须是非空数组');
  const out: ControllerScope[] = [];
  for (const scope of input) {
    if (!CONTROLLER_GRANT_SCOPES.includes(scope as ControllerScope)) {
      throw new Error(`未知 scope：${String(scope)}`);
    }
    if (!out.includes(scope)) out.push(scope);
  }
  return out;
}

function normalizeTier(input: ControllerMaxSecurityTier | undefined): ControllerMaxSecurityTier {
  if (input === undefined) return DEFAULT_CONTROLLER_MAX_SECURITY_TIER;
  if (input !== 'low' && input !== 'medium' && input !== 'high') {
    throw new Error('maxSecurityTier 必须是 low|medium|high');
  }
  return input;
}

// ---------------------------------------------------------------------------
// Pairing session（<home>/mobile-controller-pairing.json，0600，原子写）
// ---------------------------------------------------------------------------

export interface ControllerPairingSessionRecord {
  sessionId: string;
  /** hex(sha256(secret))；secret 本身绝不落盘。 */
  secretSha256: string;
  createdAt: number;
  expiresAt: number;
  consumedAt?: number;
  /** 创建时绑定的 networkId（hex sha256(masterPublicKey)）；缺省 = 创建时未提供。 */
  networkId?: string;
  /** 创建时绑定的 MAS id；缺省 = 创建时未提供。 */
  masId?: string;
}

interface ControllerPairingStore {
  v: 1;
  sessions: ControllerPairingSessionRecord[];
}

export interface CreateControllerPairingSessionInput {
  /** 缺省 = 10 分钟；上限 10 分钟（MOBILE_CONTRACT §6.1）。 */
  ttlMs?: number;
  now?: number;
  sessionId?: string;
  /** 只允许 32 字节 base64url；缺省随机生成。 */
  secret?: string;
  networkId?: string;
  masId?: string;
}

export interface ControllerPairingSession {
  sessionId: string;
  secret: string;
  expiresAt: number;
  networkId?: string;
  masId?: string;
}

export type ControllerPairingFailure = 'PAIRING_EXPIRED' | 'PAIRING_CONSUMED' | 'PAIRING_SECRET_INVALID';

export type ConsumeControllerPairingSessionResult =
  | { ok: true; session: ControllerPairingSessionRecord }
  | { ok: false; reason: ControllerPairingFailure };

export function controllerPairingPath(dir: string): string {
  return join(dir, CONTROLLER_PAIRING_FILE);
}

// 进程内并发锁：同一进程的 create/consume 串行化（跨进程仍以原子 rename 落盘）。
const pairingLocks = new Map<string, Promise<void>>();

async function withPairingLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = pairingLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => gate);
  pairingLocks.set(key, queued);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (pairingLocks.get(key) === queued) pairingLocks.delete(key);
  }
}

async function readPairingStore(path: string): Promise<ControllerPairingStore> {
  const record = await readPrivateJson<ControllerPairingStore>(path);
  if (record === null) return { v: 1, sessions: [] };
  if (record.v !== 1 || !Array.isArray(record.sessions)) {
    throw new Error(`${CONTROLLER_PAIRING_FILE} 形状非法`);
  }
  const sessions = record.sessions.filter((session) => (
    session !== null
    && typeof session === 'object'
    && typeof session.sessionId === 'string'
    && typeof session.secretSha256 === 'string'
    && Number.isSafeInteger(session.createdAt)
    && Number.isSafeInteger(session.expiresAt)
  ));
  return { v: 1, sessions };
}

function prunePairingStore(store: ControllerPairingStore, now: number): void {
  store.sessions = store.sessions.filter((session) => session.expiresAt > now);
  if (store.sessions.length > MAX_PAIRING_SESSIONS) {
    store.sessions = [...store.sessions]
      .sort((a, b) => a.createdAt - b.createdAt || a.sessionId.localeCompare(b.sessionId))
      .slice(store.sessions.length - MAX_PAIRING_SESSIONS);
  }
}

async function writePairingStore(path: string, store: ControllerPairingStore): Promise<void> {
  await writePrivateFile(path, JSON.stringify(store, null, 2));
}

/** 创建一次性 pairing session；返回的 secret 只在此刻出现一次。 */
export async function createControllerPairingSession(
  dir: string,
  input: CreateControllerPairingSessionInput = {},
): Promise<ControllerPairingSession> {
  const now = input.now ?? Date.now();
  const requested = input.ttlMs ?? CONTROLLER_PAIRING_TTL_MS;
  const ttlMs = Math.min(
    CONTROLLER_PAIRING_MAX_TTL_MS,
    Math.max(1, Number.isSafeInteger(requested) && requested > 0 ? requested : CONTROLLER_PAIRING_TTL_MS),
  );
  const sessionId = input.sessionId ?? randomUUID();
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('sessionId 不能为空');
  const secret = input.secret ?? bytesToBase64url(randomBytes(CONTROLLER_PAIRING_SECRET_BYTES));
  if (base64urlToBytes(secret).length !== CONTROLLER_PAIRING_SECRET_BYTES) {
    throw new Error(`pairing secret 必须是 ${CONTROLLER_PAIRING_SECRET_BYTES} 字节 base64url`);
  }
  const networkId = input.networkId?.trim();
  if (networkId !== undefined && !/^[0-9a-f]{64}$/i.test(networkId)) {
    throw new Error('networkId 必须是 64 位 hex');
  }
  const masId = input.masId?.trim();
  if (masId !== undefined && !/^[0-9a-f]{64}$/i.test(masId)) {
    throw new Error('masId 必须是 64 位 hex（sha256(MAS signPublicKey)）');
  }
  const record: ControllerPairingSessionRecord = {
    sessionId,
    secretSha256: sha256Hex(secret),
    createdAt: now,
    expiresAt: now + ttlMs,
    ...(networkId !== undefined ? { networkId: networkId.toLowerCase() } : {}),
    ...(masId !== undefined ? { masId } : {}),
  };
  const path = controllerPairingPath(dir);
  await withPairingLock(path, async () => {
    const store = await readPairingStore(path);
    prunePairingStore(store, now);
    store.sessions.push(record);
    await writePairingStore(path, store);
  });
  return {
    sessionId,
    secret,
    expiresAt: record.expiresAt,
    ...(record.networkId !== undefined ? { networkId: record.networkId } : {}),
    ...(record.masId !== undefined ? { masId: record.masId } : {}),
  };
}

/**
 * 消费 pairing session：secret 常量时间比较；成功时先标记 consumedAt 再返回。
 * 失败不消费（错误 secret 仍可重试，除非 session 已过期/已被消费）。
 */
export async function consumeControllerPairingSession(
  dir: string,
  input: { sessionId: string; secret: string; now?: number },
): Promise<ConsumeControllerPairingSessionResult> {
  const now = input.now ?? Date.now();
  const path = controllerPairingPath(dir);
  return withPairingLock(path, async () => {
    const store = await readPairingStore(path);
    prunePairingStore(store, now);
    const session = store.sessions.find((entry) => entry.sessionId === input.sessionId);
    const providedSha256 = sha256Hex(String(input.secret ?? ''));
    if (session === undefined) {
      return { ok: false, reason: 'PAIRING_EXPIRED' };
    }
    if (session.consumedAt !== undefined) {
      return { ok: false, reason: 'PAIRING_CONSUMED' };
    }
    if (session.expiresAt <= now) {
      return { ok: false, reason: 'PAIRING_EXPIRED' };
    }
    const expected = Buffer.from(session.secretSha256, 'hex');
    const provided = Buffer.from(providedSha256, 'hex');
    if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
      return { ok: false, reason: 'PAIRING_SECRET_INVALID' };
    }
    session.consumedAt = now;
    await writePairingStore(path, store);
    return { ok: true, session: { ...session } };
  });
}

/** 只读列出未清理的 pairing session（不含 secret；供诊断/测试）。 */
export async function readControllerPairingSessions(dir: string, now = Date.now()): Promise<ControllerPairingSessionRecord[]> {
  const path = controllerPairingPath(dir);
  return withPairingLock(path, async () => {
    const store = await readPairingStore(path);
    prunePairingStore(store, now);
    return store.sessions.map((session) => ({ ...session }));
  });
}

// ---------------------------------------------------------------------------
// 签发 / 校验
// ---------------------------------------------------------------------------

export interface IssueControllerGrantInput {
  issuer: {
    deviceId: string;
    privateKey: CryptoKey;
    certificateChain: DeviceCertificate[];
  };
  /** base64url Ed25519 主密钥。 */
  masterPublicKey: string;
  networkName: string;
  subject: Omit<ControllerGrantSubject, 'id'>;
  scope?: readonly ControllerScope[];
  maxSecurityTier?: ControllerMaxSecurityTier;
  ttlMs?: number;
  now?: number;
  grantId?: string;
  /** base64url 16 字节；缺省随机。 */
  nonce?: string;
}

/** 预检本机 issuer 证书链（叶→根）是否真的链到给定主密钥；失败返回 false。 */
export async function verifyControllerIssuerChain(
  certificateChain: readonly DeviceCertificate[],
  masterPublicKey: string,
  deviceId?: string,
): Promise<boolean> {
  try {
    if (!Array.isArray(certificateChain) || certificateChain.length === 0) return false;
    if (deviceId !== undefined && certificateChain[0]?.deviceId !== deviceId) return false;
    return await verifyCertificateChain(certificateChain, base64urlToBytes(masterPublicKey));
  } catch {
    return false;
  }
}

export async function issueControllerGrant(input: IssueControllerGrantInput): Promise<ControllerGrant> {
  if (!Array.isArray(input.issuer.certificateChain) || input.issuer.certificateChain.length === 0) {
    throw new Error('issuer.certificateChain 不能为空');
  }
  if (input.issuer.certificateChain[0]?.deviceId !== input.issuer.deviceId) {
    throw new Error('issuer 叶证书与 deviceId 不一致');
  }
  const masterBytes = base64urlToBytes(input.masterPublicKey);
  const subjectSignPublicKey = input.subject.signPublicKey;
  const subjectEncPublicKey = input.subject.encPublicKey;
  decodeP256PublicKey(subjectSignPublicKey);
  decodeP256PublicKey(subjectEncPublicKey);
  const now = input.now ?? Date.now();
  const requestedTtlMs = Number.isSafeInteger(input.ttlMs) && (input.ttlMs ?? 0) > 0
    ? input.ttlMs!
    : CONTROLLER_GRANT_TTL_MS;
  const ttlMs = Math.min(CONTROLLER_GRANT_MAX_TTL_MS, requestedTtlMs);
  const grant: ControllerGrant = {
    v: 1,
    grantId: input.grantId ?? randomUUID(),
    network: {
      id: sha256BytesHex(masterBytes),
      name: normalizeName(input.networkName, 'network.name'),
      masterPublicKey: input.masterPublicKey,
    },
    subject: {
      id: controllerIdFromSignPublicKey(subjectSignPublicKey),
      signPublicKey: subjectSignPublicKey,
      encPublicKey: subjectEncPublicKey,
      platform: normalizePlatform(input.subject.platform),
      name: normalizeName(input.subject.name, 'subject.name'),
    },
    issuer: {
      deviceId: input.issuer.deviceId,
      certificateChain: input.issuer.certificateChain.map((certificate) => ({ ...certificate })),
    },
    scope: normalizeScopes(input.scope),
    maxSecurityTier: normalizeTier(input.maxSecurityTier),
    issuedAt: now,
    expiresAt: now + ttlMs,
    nonce: input.nonce ?? bytesToBase64url(randomBytes(16)),
    sigAlg: 'Ed25519',
    signature: '',
  };
  const signature = await crypto.subtle.sign(
    { name: 'Ed25519' },
    input.issuer.privateKey,
    new Uint8Array(controllerGrantSigningBytes(grant)),
  );
  grant.signature = Buffer.from(new Uint8Array(signature)).toString('base64');
  return grant;
}

export type ControllerGrantFailure =
  | 'version'
  | 'network'
  | 'chain'
  | 'issuer'
  | 'signature'
  | 'subject'
  | 'scope'
  | 'tier'
  | 'expired'
  | 'revoked'
  | 'not-admitted';

export type VerifyControllerGrantResult =
  | { ok: true; grant: ControllerGrant }
  | { ok: false; reason: ControllerGrantFailure };

export interface VerifyControllerGrantOptions {
  /** base64url Ed25519 主密钥。 */
  masterPublicKey: string;
  now?: number;
  requiredScope?: ControllerScope;
  requiredTier?: ControllerMaxSecurityTier;
  revokedGrantIds?: ReadonlySet<string>;
  revokedSubjects?: ReadonlySet<string>;
  /** `device_revoke` issuer device ids; a grant whose leaf is revoked must fail. */
  revokedIssuerDeviceIds?: ReadonlySet<string>;
  /** 由调用方传入当前 policy 的 admitted 判定（缺省不检查）。 */
  isIssuerAdmitted?: (deviceId: string) => boolean | Promise<boolean>;
  /** 请求 envelope 的 from.signPublicKey（可选绑定）。 */
  expectedSubjectSignPublicKey?: string;
}

export async function verifyControllerGrant(
  grant: ControllerGrant,
  options: VerifyControllerGrantOptions,
): Promise<VerifyControllerGrantResult> {
  if (grant === null || typeof grant !== 'object' || grant.v !== 1) return { ok: false, reason: 'version' };
  if (typeof grant.grantId !== 'string' || typeof grant.sigAlg !== 'string' || typeof grant.signature !== 'string') {
    return { ok: false, reason: 'version' };
  }
  let masterBytes: Uint8Array;
  try {
    masterBytes = base64urlToBytes(options.masterPublicKey);
  } catch {
    return { ok: false, reason: 'network' };
  }
  if (grant.network === null || typeof grant.network !== 'object'
    || typeof grant.network.id !== 'string' || typeof grant.network.masterPublicKey !== 'string') {
    return { ok: false, reason: 'network' };
  }
  if (grant.network.masterPublicKey !== options.masterPublicKey) return { ok: false, reason: 'network' };
  if (grant.network.id !== sha256BytesHex(masterBytes)) return { ok: false, reason: 'network' };
  if (grant.issuer === null || typeof grant.issuer !== 'object'
    || typeof grant.issuer.deviceId !== 'string'
    || !Array.isArray(grant.issuer.certificateChain)
    || grant.issuer.certificateChain.length === 0
    || grant.issuer.certificateChain.some((certificate) => certificate === null || typeof certificate !== 'object')) {
    return { ok: false, reason: 'chain' };
  }
  try {
    if (!(await verifyCertificateChain(grant.issuer.certificateChain, masterBytes))) {
      return { ok: false, reason: 'chain' };
    }
  } catch {
    return { ok: false, reason: 'chain' };
  }
  const leaf = grant.issuer.certificateChain[0]!;
  if (leaf.deviceId !== grant.issuer.deviceId) return { ok: false, reason: 'issuer' };
  if (options.isIssuerAdmitted !== undefined && !(await options.isIssuerAdmitted(leaf.deviceId))) {
    return { ok: false, reason: 'not-admitted' };
  }
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      Buffer.from(leaf.devicePublicKey, 'hex'),
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    const signatureOk = await crypto.subtle.verify(
      { name: 'Ed25519' },
      key,
      Buffer.from(grant.signature, 'base64'),
      new Uint8Array(controllerGrantSigningBytes(grant)),
    );
    if (!signatureOk) return { ok: false, reason: 'signature' };
  } catch {
    return { ok: false, reason: 'signature' };
  }
  if (grant.subject === null || typeof grant.subject !== 'object'
    || typeof grant.subject.id !== 'string'
    || typeof grant.subject.signPublicKey !== 'string'
    || typeof grant.subject.encPublicKey !== 'string'
    || (grant.subject.platform !== 'ios' && grant.subject.platform !== 'android')
    || typeof grant.subject.name !== 'string') {
    return { ok: false, reason: 'subject' };
  }
  if (!Array.isArray(grant.scope)) return { ok: false, reason: 'scope' };
  if (grant.maxSecurityTier !== 'low' && grant.maxSecurityTier !== 'medium' && grant.maxSecurityTier !== 'high') {
    return { ok: false, reason: 'tier' };
  }
  let expectedSubjectId: string;
  try {
    expectedSubjectId = controllerIdFromSignPublicKey(grant.subject.signPublicKey);
    decodeP256PublicKey(grant.subject.signPublicKey);
    decodeP256PublicKey(grant.subject.encPublicKey);
  } catch {
    return { ok: false, reason: 'subject' };
  }
  if (grant.subject.id !== expectedSubjectId) return { ok: false, reason: 'subject' };
  if (options.expectedSubjectSignPublicKey !== undefined
    && grant.subject.signPublicKey !== options.expectedSubjectSignPublicKey) {
    return { ok: false, reason: 'subject' };
  }
  if (options.requiredScope !== undefined && !controllerGrantHasScope(grant, options.requiredScope)) {
    return { ok: false, reason: 'scope' };
  }
  if (options.requiredTier !== undefined && !controllerTierAtMost(options.requiredTier, grant.maxSecurityTier)) {
    return { ok: false, reason: 'tier' };
  }
  const now = options.now ?? Date.now();
  if (!Number.isSafeInteger(grant.issuedAt)
    || !Number.isSafeInteger(grant.expiresAt)
    || grant.expiresAt <= grant.issuedAt
    || grant.expiresAt - grant.issuedAt > CONTROLLER_GRANT_MAX_TTL_MS
    || grant.issuedAt > now + 60_000
    || now >= grant.expiresAt) {
    return { ok: false, reason: 'expired' };
  }
  if (options.revokedGrantIds?.has(grant.grantId)
    || options.revokedSubjects?.has(grant.subject.id)
    || options.revokedIssuerDeviceIds?.has(leaf.deviceId)) {
    return { ok: false, reason: 'revoked' };
  }
  return { ok: true, grant };
}

// ---------------------------------------------------------------------------
// PairRequest.controllerProof（手机对 pairing transcript 的 P-256 签名）
// ---------------------------------------------------------------------------

export interface ControllerPairRequestController {
  id: string;
  signPublicKey: string;
  encPublicKey: string;
  platform: ControllerPlatform;
  name: string;
  appVersion: string;
  protocolVersion: 1;
}

export interface ControllerPairRequestProofInput {
  sessionId: string;
  networkId: string;
  masId: string;
  controller: ControllerPairRequestController;
  controllerProof: {
    sigAlg: 'P256-SHA256';
    signature: string;
  };
}

export function controllerPairRequestProofPayload(
  request: Pick<ControllerPairRequestProofInput, 'sessionId' | 'networkId' | 'masId' | 'controller'>,
): Record<string, unknown> {
  return {
    sessionId: request.sessionId,
    networkId: request.networkId,
    masId: request.masId,
    controller: request.controller,
  };
}

export function controllerPairRequestProofSigningBytes(
  request: Pick<ControllerPairRequestProofInput, 'sessionId' | 'networkId' | 'masId' | 'controller'>,
): Uint8Array {
  return new TextEncoder().encode(canonicalControllerGrantJson(controllerPairRequestProofPayload(request)));
}

async function verifyP256Signature(publicKey: string, signature: Uint8Array, data: Uint8Array): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      new Uint8Array(decodeP256PublicKey(publicKey)),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      new Uint8Array(signature),
      new Uint8Array(data),
    );
  } catch {
    return false;
  }
}

export type ControllerPairRequestProofFailure =
  | 'session'
  | 'network'
  | 'mas'
  | 'controller'
  | 'proof';

export type VerifyControllerPairRequestProofResult =
  | { ok: true; controllerId: string }
  | { ok: false; reason: ControllerPairRequestProofFailure };

export interface VerifyControllerPairRequestProofOptions {
  expectedSessionId?: string;
  expectedNetworkId?: string;
  expectedMasId?: string;
}

/** 校验手机 controllerProof：绑定 sessionId / networkId / masId / controller sign+enc 公钥。 */
export async function verifyControllerPairRequestProof(
  request: ControllerPairRequestProofInput,
  options: VerifyControllerPairRequestProofOptions = {},
): Promise<VerifyControllerPairRequestProofResult> {
  if (request === null || typeof request !== 'object') return { ok: false, reason: 'proof' };
  if (options.expectedSessionId !== undefined && request.sessionId !== options.expectedSessionId) {
    return { ok: false, reason: 'session' };
  }
  if (typeof request.sessionId !== 'string' || request.sessionId.length === 0) {
    return { ok: false, reason: 'session' };
  }
  if (options.expectedNetworkId !== undefined && request.networkId !== options.expectedNetworkId) {
    return { ok: false, reason: 'network' };
  }
  if (typeof request.networkId !== 'string' || !/^[0-9a-f]{64}$/i.test(request.networkId)) {
    return { ok: false, reason: 'network' };
  }
  if (options.expectedMasId !== undefined && request.masId !== options.expectedMasId) {
    return { ok: false, reason: 'mas' };
  }
  if (typeof request.masId !== 'string' || !/^[0-9a-f]{64}$/i.test(request.masId)) {
    return { ok: false, reason: 'mas' };
  }
  const controller = request.controller;
  if (controller === null || typeof controller !== 'object'
    || typeof controller.id !== 'string'
    || typeof controller.name !== 'string'
    || controller.name.trim().length === 0
    || typeof controller.appVersion !== 'string'
    || controller.appVersion.trim().length === 0
    || controller.protocolVersion !== 1
    || (controller.platform !== 'ios' && controller.platform !== 'android')) {
    return { ok: false, reason: 'controller' };
  }
  let controllerId: string;
  try {
    controllerId = controllerIdFromSignPublicKey(controller.signPublicKey);
    decodeP256PublicKey(controller.encPublicKey);
  } catch {
    return { ok: false, reason: 'controller' };
  }
  if (controller.id !== controllerId) return { ok: false, reason: 'controller' };
  const proof = request.controllerProof;
  if (proof === null || typeof proof !== 'object' || proof.sigAlg !== 'P256-SHA256') {
    return { ok: false, reason: 'proof' };
  }
  let signature: Uint8Array;
  try {
    signature = base64urlToBytes(proof.signature);
  } catch {
    return { ok: false, reason: 'proof' };
  }
  const ok = await verifyP256Signature(
    controller.signPublicKey,
    signature,
    controllerPairRequestProofSigningBytes(request),
  );
  return ok ? { ok: true, controllerId } : { ok: false, reason: 'proof' };
}

// ---------------------------------------------------------------------------
// AccessApproval（手机批准设备接入；high-tier single-MAS cosign）
// ---------------------------------------------------------------------------

export interface ControllerAccessRequest {
  v: 1;
  type: 'access';
  requestId: string;
  device: {
    id: string;
    publicKey: string;
    name: string;
    platform?: string;
  };
  response: {
    publicKey: string;
    relayUrl: string;
    topicId: string;
    topicToken?: string;
  };
  networkHint?: {
    id?: string;
    name?: string;
  };
  nonce: string;
  issuedAt: number;
  expiresAt: number;
  sigAlg: 'Ed25519';
  signature: string;
}

export interface ControllerAccessApproval {
  grantId: string;
  requestHash: string;
  decision: 'approve' | 'deny';
  tier: ControllerMaxSecurityTier;
  namespace: string;
  nonce: string;
  ts: number;
  sigAlg: 'P256-SHA256';
  signature: string;
}

export type ControllerAccessApprovalFailure =
  | 'request'
  | 'grant'
  | 'request-hash'
  | 'decision'
  | 'scope'
  | 'tier'
  | 'namespace'
  | 'nonce'
  | 'timestamp'
  | 'signature';

export type VerifyControllerAccessApprovalResult =
  | { ok: true; requestHash: string; mobileDigest: string }
  | { ok: false; reason: ControllerAccessApprovalFailure };

export interface VerifyControllerAccessApprovalOptions {
  masterPublicKey: string;
  now?: number;
  expectedNamespace?: string;
  revokedGrantIds?: ReadonlySet<string>;
  revokedSubjects?: ReadonlySet<string>;
  revokedIssuerDeviceIds?: ReadonlySet<string>;
  isIssuerAdmitted?: (deviceId: string) => boolean | Promise<boolean>;
  /** MAS 配置的 relay allowlist；为空时只做格式/loopback 校验（H-05 的最终 allowlist 仍在 MAS）。 */
  relayAllowlist?: readonly string[];
}

function isLoopbackRelayHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

/** 校验 device QR 的 relay/topic：https/wss（loopback 可 http/ws）、无凭据/查询/片段。 */
export function validateAccessResponseTarget(
  response: ControllerAccessRequest['response'],
  options: { relayAllowlist?: readonly string[] } = {},
): { ok: true } | { ok: false; reason: 'relay' | 'topic' | 'key' } {
  if (response === null || typeof response !== 'object') return { ok: false, reason: 'relay' };
  try {
    decodeP256PublicKey(response.publicKey);
  } catch {
    return { ok: false, reason: 'key' };
  }
  if (typeof response.relayUrl !== 'string' || response.relayUrl.length === 0 || response.relayUrl.length > 2048) {
    return { ok: false, reason: 'relay' };
  }
  let relay: URL;
  try {
    relay = new URL(response.relayUrl);
  } catch {
    return { ok: false, reason: 'relay' };
  }
  if (relay.username !== '' || relay.password !== '' || relay.search !== '' || relay.hash !== '') {
    return { ok: false, reason: 'relay' };
  }
  const protocol = relay.protocol.toLowerCase();
  if (protocol !== 'https:' && protocol !== 'wss:') {
    if (!((protocol === 'http:' || protocol === 'ws:') && isLoopbackRelayHost(relay.hostname))) {
      return { ok: false, reason: 'relay' };
    }
  }
  if (options.relayAllowlist !== undefined && options.relayAllowlist.length > 0) {
    const normalized = response.relayUrl.replace(/\/$/, '');
    const allowed = options.relayAllowlist.some((entry) => {
      const base = entry.replace(/\/$/, '');
      return normalized === base || normalized.startsWith(`${base}/`);
    });
    if (!allowed) return { ok: false, reason: 'relay' };
  }
  if (typeof response.topicId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(response.topicId)) {
    return { ok: false, reason: 'topic' };
  }
  return { ok: true };
}

function assertAccessNonce(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    return base64urlToBytes(value).length === 16;
  } catch {
    return false;
  }
}

function accessRequestUnsigned(request: ControllerAccessRequest): Record<string, unknown> {
  const { signature: _signature, ...unsigned } = request;
  return unsigned as Record<string, unknown>;
}

export function controllerAccessRequestHash(request: ControllerAccessRequest): string {
  return sha256BytesHex(new TextEncoder().encode(canonicalControllerGrantJson(accessRequestUnsigned(request))));
}

export function controllerAccessApprovalSigningBytes(
  approval: Pick<ControllerAccessApproval, 'requestHash' | 'grantId' | 'decision' | 'tier' | 'namespace' | 'nonce' | 'ts'>,
): Uint8Array {
  return new TextEncoder().encode(canonicalControllerGrantJson({
    requestHash: approval.requestHash,
    grantId: approval.grantId,
    decision: approval.decision,
    tier: approval.tier,
    namespace: approval.namespace,
    nonce: approval.nonce,
    ts: approval.ts,
  }));
}

export function controllerMobileApprovalDigest(input: {
  grantId: string;
  requestHash: string;
  devicePublicKey: string;
  tier: ControllerMaxSecurityTier;
  namespace: string;
  approvalNonce: string;
}): string {
  return sha256BytesHex(new TextEncoder().encode(canonicalControllerGrantJson({
    v: 1,
    kind: 'mebular-mobile-access-approval',
    grantId: input.grantId,
    requestHash: input.requestHash,
    devicePublicKey: input.devicePublicKey.toLowerCase(),
    tier: input.tier,
    namespace: input.namespace,
    approvalNonce: input.approvalNonce,
  })));
}

/** 由手机批准内容派生 security_approval 的 nonce；让 core join digest 间接绑定 requestHash/deviceKey/tier/namespace。 */
export function controllerMobileApprovalNonce(digest: string): string {
  return digest.slice(0, 32);
}

async function verifyEd25519Signature(publicKeyHex: string, signature: Uint8Array, data: Uint8Array): Promise<boolean> {
  try {
    if (!/^[0-9a-f]{64}$/i.test(publicKeyHex)) return false;
    const key = await crypto.subtle.importKey(
      'raw',
      Buffer.from(publicKeyHex, 'hex'),
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, new Uint8Array(signature), new Uint8Array(data));
  } catch {
    return false;
  }
}

/**
 * 校验手机 AccessApproval + ControllerGrant 的完整链路。
 * 成功后返回 requestHash 与 mobileDigest；后者绑定 requestHash / device public key / tier / namespace。
 */
export async function verifyControllerAccessApproval(
  grant: ControllerGrant,
  request: ControllerAccessRequest,
  approval: ControllerAccessApproval,
  options: VerifyControllerAccessApprovalOptions,
): Promise<VerifyControllerAccessApprovalResult> {
  const now = options.now ?? Date.now();
  if (request === null || typeof request !== 'object'
    || request.v !== 1 || request.type !== 'access'
    || typeof request.requestId !== 'string'
    || request.device === null || typeof request.device !== 'object'
    || typeof request.device.id !== 'string'
    || typeof request.device.publicKey !== 'string'
    || !/^[0-9a-f]{64}$/i.test(request.device.publicKey)
    || typeof request.device.name !== 'string'
    || request.response === null || typeof request.response !== 'object'
    || typeof request.response.publicKey !== 'string'
    || typeof request.response.relayUrl !== 'string'
    || typeof request.response.topicId !== 'string'
    || !Number.isSafeInteger(request.issuedAt)
    || !Number.isSafeInteger(request.expiresAt)
    || request.issuedAt > now + 60_000
    || request.expiresAt <= now
    || !assertAccessNonce(request.nonce)
    || request.sigAlg !== 'Ed25519') {
    return { ok: false, reason: 'request' };
  }
  const target = validateAccessResponseTarget(request.response, {
    ...(options.relayAllowlist !== undefined ? { relayAllowlist: options.relayAllowlist } : {}),
  });
  if (!target.ok) return { ok: false, reason: 'request' };
  const deviceId = sha256BytesHex(Buffer.from(request.device.publicKey, 'hex'));
  if (request.device.id !== deviceId) return { ok: false, reason: 'request' };
  if (request.networkHint?.id !== undefined && request.networkHint.id !== grant.network.id) {
    return { ok: false, reason: 'request' };
  }
  let requestSignature: Uint8Array;
  try {
    requestSignature = base64urlToBytes(request.signature);
  } catch {
    return { ok: false, reason: 'request' };
  }
  if (!(await verifyEd25519Signature(
    request.device.publicKey,
    requestSignature,
    new TextEncoder().encode(canonicalControllerGrantJson(accessRequestUnsigned(request))),
  ))) {
    return { ok: false, reason: 'request' };
  }

  const requestHash = controllerAccessRequestHash(request);
  if (approval === null || typeof approval !== 'object'
    || approval.grantId !== grant.grantId
    || approval.requestHash !== requestHash) {
    return { ok: false, reason: 'request-hash' };
  }
  if (approval.decision !== 'approve') return { ok: false, reason: 'decision' };
  if (approval.tier !== 'low' && approval.tier !== 'medium' && approval.tier !== 'high') {
    return { ok: false, reason: 'tier' };
  }
  if (typeof approval.namespace !== 'string' || approval.namespace.length === 0
    || (options.expectedNamespace !== undefined && approval.namespace !== options.expectedNamespace)) {
    return { ok: false, reason: 'namespace' };
  }
  if (!assertAccessNonce(approval.nonce)) return { ok: false, reason: 'nonce' };
  if (!Number.isSafeInteger(approval.ts) || Math.abs(now - approval.ts) > 60_000) {
    return { ok: false, reason: 'timestamp' };
  }

  const grantCheck = await verifyControllerGrant(grant, {
    masterPublicKey: options.masterPublicKey,
    now,
    requiredScope: 'access.approve',
    requiredTier: approval.tier,
    ...(options.revokedGrantIds !== undefined ? { revokedGrantIds: options.revokedGrantIds } : {}),
    ...(options.revokedSubjects !== undefined ? { revokedSubjects: options.revokedSubjects } : {}),
    ...(options.revokedIssuerDeviceIds !== undefined ? { revokedIssuerDeviceIds: options.revokedIssuerDeviceIds } : {}),
    ...(options.isIssuerAdmitted !== undefined ? { isIssuerAdmitted: options.isIssuerAdmitted } : {}),
  });
  if (!grantCheck.ok) return { ok: false, reason: 'grant' };

  let approvalSignature: Uint8Array;
  try {
    approvalSignature = base64urlToBytes(approval.signature);
  } catch {
    return { ok: false, reason: 'signature' };
  }
  if (!(await verifyP256Signature(
    grant.subject.signPublicKey,
    approvalSignature,
    controllerAccessApprovalSigningBytes(approval),
  ))) {
    return { ok: false, reason: 'signature' };
  }
  const mobileDigest = controllerMobileApprovalDigest({
    grantId: grant.grantId,
    requestHash,
    devicePublicKey: request.device.publicKey,
    tier: approval.tier,
    namespace: approval.namespace,
    approvalNonce: approval.nonce,
  });
  return { ok: true, requestHash, mobileDigest };
}

// ---------------------------------------------------------------------------
// PairingPayload（QR）签名
//
// 手机只信任网络指纹还不够：攻击者可以保留真实 network fingerprint，替换
// `mas` / relay / topic，把手机引到自己的接入点。配对载荷由签发设备用
// Ed25519 私钥签名，手机先验设备证书链到 network master，再验签名。
// ---------------------------------------------------------------------------

export interface ControllerPairingMasRef {
  id: string;
  signPublicKey: string;
  encPublicKey: string;
  relayUrls: string[];
  topicId: string;
  topicToken?: string;
}

export interface ControllerPairingPayload {
  v: 1;
  type: 'pair';
  network: {
    id: string;
    name: string;
    masterPublicKey: string;
    fingerprint: string;
  };
  mas: ControllerPairingMasRef;
  additionalMas?: ControllerPairingMasRef[];
  session: {
    id: string;
    secret: string;
    expiresAt: number;
  };
  issuedAt: number;
  issuer: {
    deviceId: string;
    certificateChain: DeviceCertificate[];
  };
  /** standard base64 Ed25519 over canonical unsigned payload */
  signature: string;
}

export type ControllerPairingPayloadFailure =
  | 'shape' | 'version' | 'network' | 'name' | 'mas' | 'session' | 'expired' | 'issuer' | 'signature';

export type VerifyControllerPairingPayloadResult =
  | { ok: true; payload: ControllerPairingPayload }
  | { ok: false; reason: ControllerPairingPayloadFailure };

export function controllerNetworkFingerprint(networkId: string): string {
  if (!/^[0-9a-f]{64}$/i.test(networkId)) throw new Error('networkId must be 64 hex chars');
  const short = networkId.toLowerCase().slice(0, 32);
  return short.match(/.{4}/g)!.join('-');
}

function normalizePairingRelayUrls(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) {
    throw new Error('mas.relayUrls must be 1-8 URLs');
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > 2048) {
      throw new Error('mas.relayUrls must contain URL strings');
    }
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new Error('mas.relayUrls contains an invalid URL');
    }
    if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
      throw new Error('mas.relayUrls must not carry credentials/query/fragment');
    }
    const protocol = url.protocol.toLowerCase();
    const loopback = isLoopbackRelayHost(url.hostname);
    if (protocol !== 'https:' && protocol !== 'wss:' && !((protocol === 'http:' || protocol === 'ws:') && loopback)) {
      throw new Error('mas.relayUrls must use https/wss (http/ws only on loopback)');
    }
    const normalized = entry.replace(/\/$/, '');
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

function normalizePairingMasRef(value: unknown): ControllerPairingMasRef {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('mas must be an object');
  }
  const mas = value as Record<string, unknown>;
  if (typeof mas.id !== 'string' || typeof mas.signPublicKey !== 'string' || typeof mas.encPublicKey !== 'string') {
    throw new Error('mas.id/signPublicKey/encPublicKey are required');
  }
  decodeP256PublicKey(mas.signPublicKey);
  decodeP256PublicKey(mas.encPublicKey);
  if (controllerIdFromSignPublicKey(mas.signPublicKey) !== mas.id.toLowerCase()) {
    throw new Error('mas.id must be sha256(mas.signPublicKey)');
  }
  if (typeof mas.topicId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(mas.topicId)) {
    throw new Error('mas.topicId is invalid');
  }
  if (mas.topicToken !== undefined) {
    if (typeof mas.topicToken !== 'string' || !/^[A-Za-z0-9._~-]{8,512}$/.test(mas.topicToken)) {
      throw new Error('mas.topicToken is invalid');
    }
  }
  return {
    id: mas.id.toLowerCase(),
    signPublicKey: mas.signPublicKey,
    encPublicKey: mas.encPublicKey,
    relayUrls: normalizePairingRelayUrls(mas.relayUrls),
    topicId: mas.topicId,
    ...(mas.topicToken !== undefined ? { topicToken: mas.topicToken } : {}),
  };
}

export function controllerPairingPayloadSigningBytes(
  payload: Omit<ControllerPairingPayload, 'signature'>,
): Uint8Array {
  return new TextEncoder().encode(canonicalControllerGrantJson(payload));
}

export interface SignControllerPairingPayloadInput {
  network: { id: string; name: string; masterPublicKey: string; fingerprint?: string };
  mas: ControllerPairingMasRef;
  additionalMas?: ControllerPairingMasRef[];
  session: { id: string; secret: string; expiresAt: number };
  issuedAt: number;
  issuer: { deviceId: string; privateKey: CryptoKey; certificateChain: DeviceCertificate[] };
}

/** Sign the complete one-time pairing payload with the local device key. */
export async function signControllerPairingPayload(input: SignControllerPairingPayloadInput): Promise<ControllerPairingPayload> {
  if (!Array.isArray(input.issuer.certificateChain) || input.issuer.certificateChain.length === 0) {
    throw new Error('issuer.certificateChain is required');
  }
  if (input.issuer.certificateChain[0]?.deviceId !== input.issuer.deviceId) {
    throw new Error('issuer leaf certificate does not match deviceId');
  }
  const masterBytes = base64urlToBytes(input.network.masterPublicKey);
  const networkId = sha256BytesHex(masterBytes);
  if (input.network.id !== networkId) throw new Error('network.id must be sha256(masterPublicKey)');
  const fingerprint = input.network.fingerprint ?? controllerNetworkFingerprint(networkId);
  if (fingerprint !== controllerNetworkFingerprint(networkId)) {
    throw new Error('network.fingerprint does not match network.id');
  }
  if (typeof input.session.id !== 'string' || input.session.id.length === 0) throw new Error('session.id is required');
  if (base64urlToBytes(input.session.secret).length !== CONTROLLER_PAIRING_SECRET_BYTES) {
    throw new Error('session.secret must be 32 bytes base64url');
  }
  if (!Number.isSafeInteger(input.issuedAt) || input.issuedAt <= 0) throw new Error('issuedAt is invalid');
  if (!Number.isSafeInteger(input.session.expiresAt)
    || input.session.expiresAt <= input.issuedAt
    || input.session.expiresAt - input.issuedAt > CONTROLLER_PAIRING_MAX_TTL_MS) {
    throw new Error('session.expiresAt is outside the pairing window');
  }
  const payload: Omit<ControllerPairingPayload, 'signature'> = {
    v: 1,
    type: 'pair',
    network: {
      id: networkId,
      name: normalizeName(input.network.name, 'network.name'),
      masterPublicKey: input.network.masterPublicKey,
      fingerprint,
    },
    mas: normalizePairingMasRef(input.mas),
    ...(input.additionalMas !== undefined
      ? { additionalMas: input.additionalMas.map((entry) => normalizePairingMasRef(entry)) }
      : {}),
    session: {
      id: input.session.id,
      secret: input.session.secret,
      expiresAt: input.session.expiresAt,
    },
    issuedAt: input.issuedAt,
    issuer: {
      deviceId: input.issuer.deviceId,
      certificateChain: input.issuer.certificateChain.map((certificate) => ({ ...certificate })),
    },
  };
  const signature = await crypto.subtle.sign(
    { name: 'Ed25519' },
    input.issuer.privateKey,
    new Uint8Array(controllerPairingPayloadSigningBytes(payload)),
  );
  return { ...payload, signature: Buffer.from(new Uint8Array(signature)).toString('base64') };
}

export async function verifyControllerPairingPayload(
  payload: ControllerPairingPayload,
  masterPublicKey: string,
  now = Date.now(),
): Promise<VerifyControllerPairingPayloadResult> {
  try {
    if (payload === null || typeof payload !== 'object' || payload.v !== 1 || payload.type !== 'pair') {
      return { ok: false, reason: 'version' };
    }
    if (payload.network === null || typeof payload.network !== 'object'
      || typeof payload.network.id !== 'string'
      || typeof payload.network.name !== 'string'
      || typeof payload.network.masterPublicKey !== 'string'
      || typeof payload.network.fingerprint !== 'string') {
      return { ok: false, reason: 'network' };
    }
    if (payload.network.masterPublicKey !== masterPublicKey) return { ok: false, reason: 'network' };
    const masterBytes = base64urlToBytes(masterPublicKey);
    const networkId = sha256BytesHex(masterBytes);
    if (payload.network.id !== networkId) return { ok: false, reason: 'network' };
    if (payload.network.fingerprint !== controllerNetworkFingerprint(networkId)) {
      return { ok: false, reason: 'network' };
    }
    if (payload.network.name !== payload.network.name.normalize('NFC')) return { ok: false, reason: 'name' };
    normalizePairingMasRef(payload.mas);
    if (payload.additionalMas !== undefined) {
      if (!Array.isArray(payload.additionalMas)) return { ok: false, reason: 'mas' };
      const seen = new Set<string>([payload.mas.id.toLowerCase()]);
      for (const entry of payload.additionalMas) {
        const normalized = normalizePairingMasRef(entry);
        if (seen.has(normalized.id)) return { ok: false, reason: 'mas' };
        seen.add(normalized.id);
      }
    }
    if (payload.session === null || typeof payload.session !== 'object'
      || typeof payload.session.id !== 'string'
      || typeof payload.session.secret !== 'string'
      || !Number.isSafeInteger(payload.session.expiresAt)) {
      return { ok: false, reason: 'session' };
    }
    if (base64urlToBytes(payload.session.secret).length !== CONTROLLER_PAIRING_SECRET_BYTES) {
      return { ok: false, reason: 'session' };
    }
    if (!Number.isSafeInteger(payload.issuedAt)
      || payload.session.expiresAt <= payload.issuedAt
      || payload.session.expiresAt - payload.issuedAt > CONTROLLER_PAIRING_MAX_TTL_MS
      || payload.issuedAt > now + 60_000
      || payload.session.expiresAt <= now) {
      return { ok: false, reason: 'expired' };
    }
    const issuer = payload.issuer;
    if (issuer === null || typeof issuer !== 'object'
      || typeof issuer.deviceId !== 'string'
      || !Array.isArray(issuer.certificateChain)
      || issuer.certificateChain.length === 0) {
      return { ok: false, reason: 'issuer' };
    }
    if (!(await verifyControllerIssuerChain(issuer.certificateChain, masterPublicKey, issuer.deviceId))) {
      return { ok: false, reason: 'issuer' };
    }
    if (typeof payload.signature !== 'string' || payload.signature.length === 0) {
      return { ok: false, reason: 'signature' };
    }
    const leaf = issuer.certificateChain[0]!;
    const key = await crypto.subtle.importKey(
      'raw',
      Buffer.from(leaf.devicePublicKey, 'hex'),
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    const { signature: _signature, ...unsigned } = payload;
    const ok = await crypto.subtle.verify(
      { name: 'Ed25519' },
      key,
      Buffer.from(payload.signature, 'base64'),
      new Uint8Array(controllerPairingPayloadSigningBytes(unsigned)),
    );
    return ok ? { ok: true, payload } : { ok: false, reason: 'signature' };
  } catch {
    return { ok: false, reason: 'shape' };
  }
}

// ---------------------------------------------------------------------------
// `__policy__` 审计事件
// ---------------------------------------------------------------------------

export async function appendControllerGrantRecord(app: SecurityApp, grant: ControllerGrant): Promise<{ id: string }> {
  return appendSecurityRecord(app, CONTROLLER_GRANT_EVENT, 'controllerGrant', grant);
}

export type ControllerRevokeInput = Omit<ControllerRevokeRecord, 'issuedAt'> & { issuedAt?: number };

export async function appendControllerRevoke(
  app: SecurityApp,
  record: ControllerRevokeRecord | ControllerRevokeInput,
): Promise<{ id: string }> {
  const full: ControllerRevokeRecord = {
    grantId: record.grantId,
    subject: record.subject,
    issuedAt: record.issuedAt ?? Date.now(),
    ...(record.note !== undefined ? { note: record.note } : {}),
  };
  return appendSecurityRecord(app, CONTROLLER_REVOKE_EVENT, 'controllerRevoke', full);
}

export function controllerGrantsFromEvents(events: readonly PolicyEvent[]): ControllerGrant[] {
  return events
    .filter((event) => event.type === CONTROLLER_GRANT_EVENT)
    .map((event) => event.data?.controllerGrant as ControllerGrant | undefined)
    .filter((grant): grant is ControllerGrant => (
      grant !== undefined
      && typeof grant === 'object'
      && grant.v === 1
      && typeof grant.grantId === 'string'
      && typeof grant.subject?.id === 'string'
    ));
}

export function controllerRevokesFromEvents(events: readonly PolicyEvent[]): ControllerRevokeRecord[] {
  return events
    .filter((event) => event.type === CONTROLLER_REVOKE_EVENT)
    .map((event) => event.data?.controllerRevoke as ControllerRevokeRecord | undefined)
    .filter((record): record is ControllerRevokeRecord => (
      record !== undefined
      && typeof record === 'object'
      && typeof record.grantId === 'string'
      && typeof record.subject === 'string'
    ));
}

export async function listControllerGrants(app: SecurityApp): Promise<ControllerGrant[]> {
  return controllerGrantsFromEvents(await listPolicyEvents(app));
}

export async function listControllerRevokes(app: SecurityApp): Promise<ControllerRevokeRecord[]> {
  return controllerRevokesFromEvents(await listPolicyEvents(app));
}

export function findControllerGrant(events: readonly PolicyEvent[], grantId: string): ControllerGrant | null {
  const grants = controllerGrantsFromEvents(events).filter((grant) => grant.grantId === grantId);
  return grants.length > 0 ? grants[grants.length - 1]! : null;
}

export function controllerRevocationSets(records: readonly ControllerRevokeRecord[]): {
  grantIds: Set<string>;
  subjects: Set<string>;
} {
  return {
    grantIds: new Set(records.map((record) => record.grantId)),
    subjects: new Set(records.map((record) => record.subject)),
  };
}

/** `device_revoke` records whose subject is an issuer device id (not a controller subject). */
export function controllerRevokedIssuerDeviceIds(events: readonly PolicyEvent[]): Set<string> {
  const out = new Set<string>();
  for (const event of events) {
    if (event.type !== 'device_revoke') continue;
    const record = event.data?.deviceRevoke as Record<string, unknown> | undefined;
    if (record !== undefined && record !== null && typeof record === 'object'
      && typeof record.subject === 'string' && record.subject.length > 0) {
      out.add(record.subject);
    }
  }
  return out;
}
