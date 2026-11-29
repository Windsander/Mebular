// 信任模型 v2（T2）：B 持**加入令牌**加入（不复制主密钥）。
//
// 流程：生成设备密钥 → 向 inviter 的 join 端点请求**委派证书**（令牌验签/TTL/一次性）→
// 落盘身份文件（含证书链，**无主私钥**）→ 写**主公钥**文件 → onboard（登记 inviter 地址）→ 声明成员。
// 主密钥私钥全程不出现；inviter 可为**任意**在册设备。

import { access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { constants, existsSync } from 'node:fs';
import {
  Mebular,
  IdentityManager,
  bytesToHex,
  hexToBytes,
  verifyCertificateChain,
  EndpointBook,
  FileEndpointStore,
  derivePeerIdHex,
  RELAY_SEEDS_KEY,
  type DeviceCertificate,
} from '@mebular/core';
import {
  assertFreshStoreForIdentity,
  fleetConfigPath,
  fleetMasterKeyPath,
  fleetStoragePath,
  identityDeviceIdForStorage,
  loadFleetConfig,
  masterKeyFingerprint,
  readMasterKeyFile,
  writeMasterKeyFile,
  type FleetAgentConfig,
  type FleetEncryption,
} from './config.js';
import type { ServiceInstaller } from './quickstart.js';
import { offlineMebularOptions, onboardDevice } from './onboard.js';
import { agentMcpConfig, configureDaemonHome } from './quickstart.js';
import { decodeJoinToken, requestJoin } from './jointoken.js';

export interface JoinWithTokenInput {
  dir: string;
  token: string;
  device: string;
  /** 设备展示名（写入身份文件；缺省 = device） */
  deviceName?: string;
  namespace?: string;
  listen?: string;
  agents: FleetAgentConfig[];
  timeoutMs?: number;
  /** W2：同时配置统一守护（delegated 身份 + fleet daemon 客户端 + 令牌） */
  daemon?: boolean;
  daemonPort?: number;
  joinPort?: number;
  installDaemon?: ServiceInstaller;
}

export interface JoinWithTokenResult {
  /** C2：写入地址簿的 hint 条数（0 = 旧令牌无 hints） */
  hinted: number;
  device: string;
  dir: string;
  peer: string;
  namespace: string;
  fingerprint: string;
  alreadyJoined: boolean;
  inviterDeviceId: string;
  next: string[];
  /** W2：统一守护配置结果 */
  daemon?: { endpoint: string; installed: boolean; note?: string };
  /** W2：Agent MCP 配置片段 */
  agentMcp: Record<string, unknown>;
}

/** high 档首次订阅的会签证明（邀请/访问请求流程带入；随订阅记录走）。 */
export interface JoinSecurityApproval {
  approvalId: string;
  nonce: string;
  initiator?: string;
  cosign?: unknown;
}

/**
 * 已签发证书的安装输入（MAS / 手机访问请求流程）。
 *
 * 调用方先通过 join 服务、MAS 或测试预签发**本设备**的委派证书，再交给本 helper 落盘；
 * helper 不再兑换令牌、不再联网，只执行与 `joinWithToken` 相同的安装后半段。
 *
 * **设备私钥**是写入本地身份的必要材料（证书只含公钥）；新装必须提供，已有身份幂等时可省略。
 * 私钥只写入 0600 的身份文件，绝不进入返回值、日志或错误信息。
 */
export interface JoinWithIssuedCertificateInput {
  dir: string;
  device: string;
  /** 设备展示名（写入身份文件；缺省 = device） */
  deviceName?: string;
  namespace: string;
  /** 本设备叶证书（由 master 或 inviter 签发） */
  certificate: DeviceCertificate;
  /** 叶→根证书链；chain[0] 必须等于 certificate */
  certificateChain: DeviceCertificate[];
  /** 用户主公钥（hex）；证书链必须锚定到它 */
  masterPublicKey: string;
  /** 设备私钥（base64 PKCS8）；必须与证书公钥匹配 */
  devicePrivateKeyPkcs8?: string;
  inviterDeviceId: string;
  /** inviter 可达 multiaddr：首个写 peer.addr，全部写地址簿 hints */
  inviterMultiaddrs?: string[];
  /** inviter 建议的 relay seeds（可选） */
  relaySeeds?: string[];
  /** inviter 设备公钥（hex）；缺省从叶证书 issuer 推导 */
  inviterPublicKey?: string;
  agents?: FleetAgentConfig[];
  listen?: string;
  daemon?: boolean;
  daemonPort?: number;
  joinPort?: number;
  installDaemon?: ServiceInstaller;
  /** high 档首次订阅会签（由 MAS 批准流程带入） */
  securityApproval?: JoinSecurityApproval;
}

/** 与令牌加入相同的配置/身份摘要。 */
export type JoinWithIssuedCertificateResult = JoinWithTokenResult;

/** 已签发身份材料（内部搬运；不落日志）。 */
interface IssuedJoinMaterial {
  certificate: DeviceCertificate;
  certificateChain: DeviceCertificate[];
  privateKeyPkcs8?: string;
}

/** 目标目录现状：决定是全新安装、复用身份，还是已加入。 */
interface JoinTargetState {
  alreadyJoined: boolean;
  reuseIdentity: boolean;
  storagePath: string;
  identityFile: string;
}

interface InstallJoinedDeviceInput {
  dir: string;
  device: string;
  deviceName?: string;
  namespace: string;
  listen: string;
  agents: FleetAgentConfig[];
  inviterDeviceId: string;
  masterPublicKey: string;
  material?: IssuedJoinMaterial;
  peerAddr?: string;
  hintEndpoints?: string[];
  relaySeeds?: string[];
  inviterPublicKey?: string;
  securityApproval?: JoinSecurityApproval;
  daemon?: boolean;
  daemonPort?: number;
  joinPort?: number;
  installDaemon?: ServiceInstaller;
}

/**
 * C2：把邀请方 hints 落盘到 `<dir>/net/peers.json`（0600）。
 * 同时写 **deviceId 键**（可读）与 **peerId 键**（由 inviterPublicKey 派生，首次拨号即可命中）。
 * 返回写入条数；无 hints（旧令牌）→ 0。任何失败都不应让 join 失败。
 */
export async function persistInviterHints(dir: string, token: {
  inviterDeviceId: string;
  inviterPublicKey: string;
  endpoints?: string[];
  relaySeeds?: string[];
}): Promise<number> {
  try {
    const hints = Array.isArray(token.endpoints) ? token.endpoints.filter((a) => typeof a === 'string' && a.length > 0) : [];
    const seeds = Array.isArray(token.relaySeeds) ? token.relaySeeds.filter((a) => typeof a === 'string' && a.length > 0) : [];
    if (hints.length === 0 && seeds.length === 0) return 0;
    const book = new EndpointBook({ store: new FileEndpointStore(join(dir, 'net', 'peers.json')) });
    await book.load();
    let count = 0;
    const keys = [token.inviterDeviceId];
    try {
      keys.push(derivePeerIdHex(hexToBytes(token.inviterPublicKey)));
    } catch {
      // 公钥非法：只写 deviceId 键
    }
    for (const key of keys) {
      if (hints.length > 0) count += await book.upsert(key, hints, 'paired');
    }
    // relay seeds 存保留键（不是对端地址；app 启动时并入 libp2p.relayServers）
    if (seeds.length > 0) await book.upsert(RELAY_SEEDS_KEY, seeds, 'config');
    return count;
  } catch {
    return 0;
  }
}

function codedError(message: string, code: string): Error & { code?: string } {
  const error = new Error(message) as Error & { code?: string };
  error.code = code;
  return error;
}

/**
 * 读取目标目录现状（只读）：已有配置 → 已加入；仅有身份文件 → 复用身份补配置。
 * 身份文件是 deviceId 的唯一权威；已有身份绝不被改写。
 */
async function inspectJoinTarget(dir: string, device: string): Promise<JoinTargetState> {
  const alreadyJoined = await exists(fleetConfigPath(dir));
  if (alreadyJoined) {
    const existing = await loadFleetConfig(fleetConfigPath(dir));
    if (existing.device !== device) {
      throw new Error(`目录已被设备 ${existing.device} 占用（--dir ${dir}）；换目录或先停用。`);
    }
  }

  const storagePath = fleetStoragePath(dir);
  const identityFile = `${storagePath}.identity.json`;
  const existingIdentity = identityDeviceIdForStorage(storagePath);
  const reuseIdentity = !alreadyJoined && existsSync(identityFile);
  if (reuseIdentity) {
    if (existingIdentity === null) {
      throw codedError(`身份文件已存在但无效：${identityFile}`, 'IDENTITY_INVALID');
    }
    if (existingIdentity !== device) {
      throw codedError(
        `目录已有设备身份 ${existingIdentity}，与 --device ${device} 不一致；已有身份不能被 join 改写。`,
        'IDENTITY_MISMATCH',
      );
    }
  }
  return { alreadyJoined, reuseIdentity, storagePath, identityFile };
}

/**
 * 写入前校验**已签发**身份：证书主体、叶/链一致、链锚定主公钥、设备私钥匹配证书公钥。
 * 只做本地密码学校验；吊销由同步/策略层负责，不在此处解释。
 */
async function validateIssuedIdentity(
  device: string,
  masterPublicKey: string,
  material: IssuedJoinMaterial,
): Promise<void> {
  const { certificate, certificateChain } = material;
  if (certificate === null || typeof certificate !== 'object' || certificate.deviceId !== device) {
    throw codedError(
      `签发的设备证书主体 ${String(certificate?.deviceId)} 与 --device ${device} 不一致；拒绝写入身份。`,
      'CERTIFICATE_SUBJECT_MISMATCH',
    );
  }
  if (!Array.isArray(certificateChain) || certificateChain.length === 0) {
    throw codedError('签发的证书链为空；拒绝写入身份。', 'CERTIFICATE_CHAIN_INVALID');
  }
  const leaf = certificateChain[0];
  if (
    leaf === undefined
    || leaf.deviceId !== certificate.deviceId
    || leaf.devicePublicKey !== certificate.devicePublicKey
    || leaf.signature !== certificate.signature
  ) {
    throw codedError('证书链叶节点与设备证书不一致；拒绝写入身份。', 'CERTIFICATE_CHAIN_INVALID');
  }

  let master: Uint8Array;
  try {
    master = hexToBytes(masterPublicKey);
  } catch {
    throw codedError('用户主公钥不是合法 hex；拒绝写入身份。', 'CERTIFICATE_CHAIN_INVALID');
  }
  let chainOk = false;
  try {
    chainOk = master.length === 32
      && await verifyCertificateChain(certificateChain, master, { subjectDeviceId: device });
  } catch {
    chainOk = false;
  }
  if (!chainOk) {
    throw codedError('设备证书链无法锚定到用户主公钥；拒绝写入身份。', 'CERTIFICATE_CHAIN_INVALID');
  }

  if (material.privateKeyPkcs8 === undefined || material.privateKeyPkcs8.length === 0) {
    throw codedError(
      '新装需要设备私钥（base64 PKCS8）才能写入可用的本机身份；已有身份幂等重跑时可省略。',
      'IDENTITY_PRIVATE_KEY_REQUIRED',
    );
  }
  let privateKey: CryptoKey;
  try {
    privateKey = await IdentityManager.importPrivateKey(material.privateKeyPkcs8);
  } catch {
    throw codedError('设备私钥无法导入（需要 base64 PKCS8）。', 'IDENTITY_PRIVATE_KEY_INVALID');
  }
  try {
    const probe = new TextEncoder().encode(`mebular-join-identity:${device}`);
    const signature = await globalThis.crypto.subtle.sign({ name: 'Ed25519' }, privateKey, probe);
    const publicKey = await globalThis.crypto.subtle.importKey(
      'raw',
      hexToBytes(certificate.devicePublicKey).buffer as ArrayBuffer,
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    if (!(await globalThis.crypto.subtle.verify({ name: 'Ed25519' }, publicKey, signature, probe))) {
      throw codedError('设备私钥与证书公钥不匹配；拒绝写入身份。', 'IDENTITY_PRIVATE_KEY_MISMATCH');
    }
  } catch (error) {
    if ((error as { code?: string }).code !== undefined) throw error;
    throw codedError('设备私钥与证书公钥校验失败；拒绝写入身份。', 'IDENTITY_PRIVATE_KEY_MISMATCH');
  }
}

/**
 * 安装后半段（令牌加入与已签发证书共用）：
 * 身份/主密钥（仅新装）→ 地址簿 hints → fleet 配置 + 订阅 → 可选守护配置。
 *
 * `target` 可由调用方预先读取，保证「兑换令牌前」就完成目录占用检查；不传则现读。
 * 失败时不删除已写文件（与既有 join 语义一致；调用方负责其目录级回滚）。
 */
async function installJoinedDevice(
  input: InstallJoinedDeviceInput,
  target?: JoinTargetState,
): Promise<JoinWithTokenResult> {
  const state = target ?? await inspectJoinTarget(input.dir, input.device);
  await mkdir(input.dir, { recursive: true });
  const keyPath = fleetMasterKeyPath(input.dir);

  if (!state.alreadyJoined && !state.reuseIdentity) {
    const material = input.material;
    if (material === undefined) {
      throw codedError('缺少已签发的设备证书材料；拒绝写入身份。', 'JOIN_MATERIAL_REQUIRED');
    }
    // 身份缺失且 store 已有数据 = 自动换钥风险：绝不写身份/主密钥/配置。
    assertFreshStoreForIdentity(state.storagePath);
    await validateIssuedIdentity(input.device, input.masterPublicKey, material);

    const deviceName = typeof input.deviceName === 'string' && input.deviceName.trim().length > 0
      ? input.deviceName.trim()
      : input.device;
    const record = {
      deviceId: input.device,
      deviceName,
      publicKeyHex: material.certificate.devicePublicKey,
      certificate: material.certificate,
      certificateChain: material.certificateChain,
      createdAt: Date.now(),
      privateKeyPkcs8: material.privateKeyPkcs8,
    };
    await writeFile(state.identityFile, JSON.stringify(record, null, 2), { mode: 0o600 });
    const publicOnly: FleetEncryption = { userMasterKey: hexToBytes(input.masterPublicKey) };
    await writeMasterKeyFile(keyPath, publicOnly);
  }

  // C2：把邀请方 hints 写入本机地址簿 <dir>/net/peers.json（0600）。
  // 机制在 core（EndpointBook/FileEndpointStore），路径由 app 决定；不改变任何授权。
  const hinted = await persistInviterHints(input.dir, {
    inviterDeviceId: input.inviterDeviceId,
    inviterPublicKey: input.inviterPublicKey ?? materialIssuerKey(input.material) ?? '',
    ...(input.hintEndpoints !== undefined ? { endpoints: input.hintEndpoints } : {}),
    ...(input.relaySeeds !== undefined ? { relaySeeds: input.relaySeeds } : {}),
  });

  const onboard = await onboardDevice({
    dir: input.dir,
    device: input.device,
    namespace: input.namespace,
    listen: input.listen,
    agents: input.agents,
    peerDevice: input.inviterDeviceId,
    ...(input.peerAddr !== undefined ? { peerAddr: input.peerAddr } : {}),
  });
  const config = onboard.config;
  const encryption = await readMasterKeyFile(config.masterKeyFile);
  const securityApproval = input.securityApproval;

  const mebular = new Mebular(offlineMebularOptions(config, encryption) as never);
  await mebular.initialize();
  try {
    await mebular.declareNamespaceSubscription({
      namespace: input.namespace,
      active: true,
      note: 'join-token self',
      ...(securityApproval !== undefined
        ? {
            initiator: securityApproval.initiator,
            nonce: securityApproval.nonce,
            ...(securityApproval.cosign !== undefined ? { cosign: securityApproval.cosign as never } : {}),
          }
        : {}),
    });
  } finally {
    await mebular.shutdown();
  }

  // W2 B2：delegated 守护 home（无主私钥）+ fleet daemon 客户端 + （可选）mebular-serve
  let daemonInfo: { endpoint: string; installed: boolean; note?: string } | null = null;
  if (input.daemon === true) {
    const publicKeyFile = join(input.dir, 'user-master-key.json');
    await writeFile(publicKeyFile, JSON.stringify({ publicKey: Buffer.from(encryption.userMasterKey).toString('base64') }, null, 2), { mode: 0o600 });
    const peer = input.peerAddr ?? config.peers[0]?.addr;
    const peers = peer !== undefined ? [{ device: input.inviterDeviceId, addr: peer }] : [{ device: input.inviterDeviceId }];
    const { endpoint } = await configureDaemonHome(
      input.dir,
      config,
      input.namespace,
      input.joinPort ?? 4002,
      input.daemonPort ?? 7331,
      { userMasterPublicKeyFile: publicKeyFile },
      peers,
    );
    let installed = false;
    let note: string | undefined;
    if (input.installDaemon !== undefined) {
      const outcome = await input.installDaemon(input.dir);
      installed = outcome.installed;
      note = outcome.note;
    }
    daemonInfo = { endpoint, installed, ...(note !== undefined ? { note } : {}) };
  }

  return {
    hinted,
    device: config.device,
    dir: config.dir,
    peer: input.inviterDeviceId,
    namespace: input.namespace,
    fingerprint: masterKeyFingerprint(encryption.userMasterKey),
    alreadyJoined: state.alreadyJoined,
    inviterDeviceId: input.inviterDeviceId,
    next: [
      '本机已声明订阅；对端同步后即可互通（订阅零门槛，无需批准）',
      ...(hinted > 0 ? [`已写入邀请方地址 hints（${hinted} 条）：本机可在无 --addr 时自动选路连通`] : ['令牌未携带地址 hints（旧令牌）：首次连接仍需显式 --addr']),
    ],
    ...(daemonInfo !== null ? { daemon: daemonInfo } : {}),
    agentMcp: agentMcpConfig(),
  };
}

function materialIssuerKey(material: IssuedJoinMaterial | undefined): string | undefined {
  return material?.certificate.issuer?.publicKey;
}

/**
 * MAS / 访问请求流程：用**已签发**的证书安装本机身份，不兑换令牌、不联网。
 * 行为与 `joinWithToken` 的后半段一致：已有身份不覆盖、配置/订阅/守护路径相同。
 */
export async function joinWithIssuedCertificate(
  input: JoinWithIssuedCertificateInput,
): Promise<JoinWithIssuedCertificateResult> {
  if (typeof input.namespace !== 'string' || input.namespace.length === 0) {
    throw new Error('join 需要 namespace');
  }
  const inviterMultiaddrs = input.inviterMultiaddrs;
  return installJoinedDevice({
    dir: input.dir,
    device: input.device,
    ...(input.deviceName !== undefined ? { deviceName: input.deviceName } : {}),
    namespace: input.namespace,
    listen: input.listen ?? '/ip4/0.0.0.0/tcp/4001',
    agents: input.agents ?? [{ name: 'echo', kind: 'echo' }],
    inviterDeviceId: input.inviterDeviceId,
    masterPublicKey: input.masterPublicKey,
    material: {
      certificate: input.certificate,
      certificateChain: input.certificateChain,
      ...(input.devicePrivateKeyPkcs8 !== undefined ? { privateKeyPkcs8: input.devicePrivateKeyPkcs8 } : {}),
    },
    ...(inviterMultiaddrs !== undefined
      ? {
          hintEndpoints: inviterMultiaddrs,
          ...(inviterMultiaddrs[0] !== undefined ? { peerAddr: inviterMultiaddrs[0] } : {}),
        }
      : {}),
    ...(input.relaySeeds !== undefined ? { relaySeeds: input.relaySeeds } : {}),
    ...(input.inviterPublicKey !== undefined ? { inviterPublicKey: input.inviterPublicKey } : {}),
    ...(input.securityApproval !== undefined ? { securityApproval: input.securityApproval } : {}),
    ...(input.daemon !== undefined ? { daemon: input.daemon } : {}),
    ...(input.daemonPort !== undefined ? { daemonPort: input.daemonPort } : {}),
    ...(input.joinPort !== undefined ? { joinPort: input.joinPort } : {}),
    ...(input.installDaemon !== undefined ? { installDaemon: input.installDaemon } : {}),
  });
}

/** B：用令牌加入（**不持有主密钥私钥**）。 */
export async function joinWithToken(input: JoinWithTokenInput): Promise<JoinWithTokenResult> {
  const token = decodeJoinToken(input.token);
  const namespace = input.namespace ?? token.namespace;
  const listen = input.listen ?? '/ip4/0.0.0.0/tcp/4001';
  const target = await inspectJoinTarget(input.dir, input.device);
  // 与既有令牌 join 一致：目录占用检查通过即创建设备目录，后续失败不回滚目录本身。
  await mkdir(input.dir, { recursive: true });

  let peerAddr: string | undefined;
  let securityApproval: JoinSecurityApproval | undefined;
  let material: IssuedJoinMaterial | undefined;

  if (!target.alreadyJoined && !target.reuseIdentity) {
    // 身份缺失且 store 已有数据 = 自动换钥风险：签发**前**拒绝，绝不写身份/主密钥/配置。
    assertFreshStoreForIdentity(target.storagePath);
    const deviceName = typeof input.deviceName === 'string' && input.deviceName.trim().length > 0
      ? input.deviceName.trim()
      : input.device;
    const im = new IdentityManager();
    const deviceKey = await im.generateDeviceKey(input.device, deviceName);
    const issued = await requestJoin({
      endpoint: token.endpoint,
      token: input.token,
      deviceId: input.device,
      devicePublicKeyHex: bytesToHex(deviceKey.publicKey),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    });
    peerAddr = issued.inviterMultiaddrs[0];
    securityApproval = issued.securityApproval;
    material = {
      certificate: issued.certificate,
      certificateChain: issued.chain,
      privateKeyPkcs8: await IdentityManager.exportPrivateKey(deviceKey.privateKey),
    };
  }

  return installJoinedDevice({
    dir: input.dir,
    device: input.device,
    ...(input.deviceName !== undefined ? { deviceName: input.deviceName } : {}),
    namespace,
    listen,
    agents: input.agents,
    inviterDeviceId: token.inviterDeviceId,
    masterPublicKey: token.masterPublicKey,
    ...(material !== undefined ? { material } : {}),
    ...(peerAddr !== undefined ? { peerAddr } : {}),
    ...(token.endpoints !== undefined ? { hintEndpoints: token.endpoints } : {}),
    ...(token.relaySeeds !== undefined ? { relaySeeds: token.relaySeeds } : {}),
    inviterPublicKey: token.inviterPublicKey,
    ...(securityApproval !== undefined ? { securityApproval } : {}),
    ...(input.daemon !== undefined ? { daemon: input.daemon } : {}),
    ...(input.daemonPort !== undefined ? { daemonPort: input.daemonPort } : {}),
    ...(input.joinPort !== undefined ? { joinPort: input.joinPort } : {}),
    ...(input.installDaemon !== undefined ? { installDaemon: input.installDaemon } : {}),
  }, target);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}
