// Mebular 门面类（spec-004 / phase-4-plan 4.0）
//
// 一个入口收拢所有子系统：IdentityManager / JsonFileStorage / EventLog /
// GraphStore / SyncManager / P2PNode。
//
// 生命周期：
//   initialize()  存储打开 → 身份就绪（身份文件优先，缺则需主私钥现场签发）
//                 → 事件日志恢复（重启后时钟连续）→ 图 → 同步 → 网络（可选）
//   shutdown()    逆序收拢：停网络 → 关存储
//
// 身份文件（<storagePath>.identity.json）保存设备私钥（PKCS8 base64）与证书，
// 与 ~/.ssh 同级的本地信任假设；不入事件日志、不参与同步。

import { chmod, mkdir, readFile, rename, rm, writeFile } from 'fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname } from 'path';
import { normalizeNamespace, normalizeNamespaceList } from './core/namespace.js';
import {
  NET_NAMESPACE,
  NET_ENDPOINTS_EVENT,
  buildNetEndpointsPayload,
  acceptNetEndpointsEvent,
  orderedNetEndpointAddresses,
  type NetBroadcastMode,
  type NetEndpointsPayload,
} from './sync/netEndpoints.js';
import type { Event } from './types/event.js';
import { GraphStore } from './core/GraphStore.js';
import { EventLog } from './eventlog/EventLog.js';
import { JsonFileStorage } from './storage/JsonFileStorage.js';
import { SqliteStorage } from './storage/SqliteStorage.js';
import type { StorageAdapter } from './storage/StorageAdapter.js';
import { SyncManager, type SyncResult } from './sync/syncmgr/SyncManager.js';
import { bindDeletionGuard, requireDeletionGuard, type DeletionGuardLike } from './sync/apply.js';
import {
  ConvergenceMonitor,
  hashPolicyState,
  type ConvergenceConfig,
  type ConvergenceStatus,
  type ConvergenceTransition,
  type SyncFingerprintEvent,
} from './sync/convergence.js';
import { computeStateHashByNamespace } from './core/stateHash.js';
import { normalizeDisplayName } from './core/displayName.js';
import type { SyncStateFingerprints } from './sync/protocol.js';
import {
  GraphNamespacePolicy,
  POLICY_NAMESPACE,
  NAMESPACE_SUBSCRIPTION_EVENT,
  NAMESPACE_DECLARE_EVENT,
  DEVICE_REVOKE_EVENT,
  DEVICE_RESTORE_EVENT,
  NAMESPACE_HANDOFF_EVENT,
  CLOUD_NAME_EVENT,
  DEVICE_NAME_EVENT,
  SECURITY_TIER_EVENT,
  type NamespaceSubscriptionRecord,
  type NamespaceDeclareRecord,
  type DeviceRevokeRecord,
  type DeviceRestoreRecord,
  type NamespaceHandoffRecord,
  type CloudNameRecord,
  type DeviceNameRecord,
  type CloudNameState,
  type DeviceNameState,
  type SecurityTierRecord,
  type SecurityLevel,
  type SecurityPolicyState,
  type CosignProof,
  type BreakGlassProof,
} from './sync/grantPolicy.js';
import {
  IdentityManager,
  type DeviceIdentity,
  type UserMasterKeyPair,
} from './crypto/IdentityManager.js';
import { P2PNode } from './p2p/P2PNetwork.js';
import { EndpointBook, type EndpointSource, type EndpointStore, type PathState } from './p2p/connection/EndpointBook.js';
import type { RelayPolicyOptions } from './p2p/connection/RelayPolicy.js';
import { resolveVectorIndex, type EmbeddingModuleImporter } from './memory/transformers.js';
import type { EmbeddingProvider } from './memory/embedding.js';
import type { VectorIndex } from './memory/VectorIndex.js';
import type { BonjourServiceFactory } from './p2p/DeviceDiscovery.js';
import type { ConnectionProvider } from './p2p/transport/InMemoryTransport.js';
import { Libp2pProvider } from './p2p/transport/Libp2pProvider.js';
import {
  bytesToHex,
  hexToBytes,
  base64ToBytes,
  bytesToBase64,
  type DeviceCertificate,
} from './p2p/handshake/AuthenticationHandshake.js';
import { IdentityError, MebularError, StorageError, ErrorCodes } from './errors.js';
import {
  decryptPrivateKeyPkcs8,
  encryptPrivateKeyPkcs8,
  type EncryptedKeyMaterial,
} from './crypto/KeyProtector.js';
import { StorageCipher } from './crypto/StorageCipher.js';
import { runStartupRecovery } from './storage/startupRecovery.js';
import { IdempotencyL2Store, namespaceHashOf } from './storage/IdempotencyL2.js';
import { stat as statFile } from 'node:fs/promises';

/**
 * 口令提供者接缝（操作系统 keychain / 用户交互等）：
 * 门面未直接配置 passphrase 时，经此按需取口令；返回 null 表示无法提供。
 */
export interface KeychainProvider {
  getPassphrase(deviceId: string): Promise<string | null>;
}

export interface MebularConfig {
  /** 存储文件路径（JSONL / SQLite）；身份文件落在同路径加 .identity.json 后缀 */
  storagePath: string;
  /** 本机设备 ID */
  deviceId: string;
  deviceName?: string;
  /** 存储适配器（G4）：'json'（缺省，JSONL）或 'sqlite'（node:sqlite，Node ≥ 22.5） */
  storageAdapter?: 'json' | 'sqlite';
  /** W2：删除守卫句柄（仅构造配置，不进事件/图/sync 消息） */
  deletionGuard?: DeletionGuardLike;
  /** W2：强制要求删除守卫（缺句柄时 sync fail-closed，不回落裸基线） */
  deletionGuardRequired?: boolean;
  encryption?: {
    /**
     * 静态加密作用域（G1）：
     * - `none` / 缺省：明文落盘（向后兼容）；
     * - `user`：以用户主私钥经 HKDF 派生对称密钥，落盘密文（Level 3）。
     * `device` / `fine-grained` 暂未实现，配置即诚实报错。
     */
    level?: 'none' | 'device' | 'user' | 'fine-grained';
    /** 用户主公钥：验证对端证书与设备证书所需 */
    userMasterKey?: Uint8Array;
    /** 用户主私钥：为本机签发设备证书所需（首次初始化；仅主设备持有） */
    userMasterPrivateKey?: CryptoKey;
    /**
     * 显式静态加密密钥（32 字节，keychain / 身份文件分发接缝）。
     * 配置后即启用静态加密，优先于 `level: 'user'` 的派生路径。
     */
    storageKey?: Uint8Array;
    /**
     * 身份文件解锁口令（Phase 5.1）：配置后设备私钥以 PBKDF2+AES-GCM
     * 加密存放；已有的明文身份文件在首次带口令初始化时自动迁移。
     */
    passphrase?: string;
    /** 口令提供者接缝：未直接配置 passphrase 时经此获取（如系统 keychain） */
    keychain?: KeychainProvider;
  };
  network?: {
    enabled: boolean;
    /** 拨号/监听抽象（InMemoryHub 等）；配置 libp2p 时以 libp2p 装配为准 */
    provider?: ConnectionProvider;
    bonjourFactory?: BonjourServiceFactory;
    listenPort?: number;
    /**
     * C1：无显式地址时使用候选地址簿自动拨号（默认 true）。
     * 关闭后 connectToPeer 行为与历史一致（显式地址或发现层地址）。
     */
    autoConnect?: boolean;
    /**
     * C1：配对 hints（键为 deviceId 或 peerId → multiaddr 列表）。
     * 仅作为候选地址写入地址簿；**与授权/成员无关**，不改变任何数据面判定。
     */
    endpoints?: Record<string, string[]>;
    /**
     * C1：端点簿存储接缝。core 不读文件；app 传路径（如 <home>/net/peers.json 的 FileEndpointStore）。
     */
    endpointStore?: EndpointStore;
    /**
     * C3：LAN 自动发现（mDNS）。默认 `{ enabled: true, autoDial: true }`。
     * autoDial 仅对「地址簿已知或 sync.peerWhitelist 放行」的对端生效；
     * 陌生设备即使被发现也绝不自动拨号。network.enabled=false 时整体 no-op。
     */
    lan?: {
      enabled?: boolean;
      autoDial?: boolean;
      /**
       * 是否启用内置默认 mDNS factory（真 bonjour）。
       * 默认 **false**（库形态不产生多播副作用）；常驻入口（MCP/车队）显式置 true。
       */
      defaultFactory?: boolean;
    };
    /**
     * C3：测试/嵌入可注入 bonjour 模块 loader（缺省用内置默认 factory 加载 `bonjour`）。
     */
    loadBonjourModule?: () => unknown;
    /**
     * C6：内建 relay 角色（守护内部；不再有 `mebular relay` 命令）。
     * `auto`（默认）仅在「对外可达监听」或「入站直连证据」成立时对外提供中转；
     * 仅服务地址簿中已配对/已授权对端；默认限额；**不落任何记忆/授权状态**。
     */
    relayService?: 'auto' | 'off' | 'on';
    /**
     * C5：地址自动广播（`net_endpoints` 记录，命名空间 `__net__`）。
     * **opt-in**：仅当显式配置本项，或 `sync.namespaces` 含 `__net__` 时才发布；
     * 默认档 `full`（发布实际存在的 lan/public/relay 并打标）；`relay-only` / `off` 可选隐私档。
     * 记录**只作 hints，永不参与授权**。
     */
    broadcast?: { mode?: NetBroadcastMode; ttlMs?: number };
    /**
     * C4：NAT 穿透（AutoNAT 可达性 + DCUtR 打洞）。默认 auto（可选依赖在场即启用）。
     * 打洞成功 → 直连并**升级路径为 direct**；失败/超时 → 保留 relay（不阻塞，后台重试）。
     */
    nat?: { autonat?: boolean; dcutr?: boolean };
    /**
     * libp2p 真实网络栈（可选依赖；缺包时报 NETWORK_LIBP2P_NOT_AVAILABLE）。
     * `relayServer`/`relayServers` 启用 circuit relay（G3；需额外可选依赖，
     * 缺包抛 NETWORK_RELAY_NOT_AVAILABLE）。
     */
    libp2p?: {
      listen?: string[];
      protocol?: string;
      relayServer?: boolean;
      relayServers?: string[];
      /** circuit relay 资源放开（仅可信自托管时开启；默认限额） */
      relayUnlimited?: boolean;
      /** C2：relay 白名单/预约上限（自托管 relay 时用；见 buildRelayPolicy） */
      relayPolicy?: RelayPolicyOptions;
    };
  };
  sync?: {
    autoSync: boolean;
    peerWhitelist?: string[];
    syncTimeout?: number;
    /** 已确认集合持久化文件路径（6.4）；缺省派生为 <storagePath 去 .json>.sync-state.json */
    syncStatePath?: string;
    /**
     * 初始同步快照阈值（G4）：对端空时钟且本地缺失事件数 ≥ 阈值时，
     * 以物化快照替代全量事件重放。缺省不启用。
     */
    snapshotThreshold?: number;
    /** 本机订阅的 namespace：空/缺省 = 全部（保持现状语义） */
    namespaces?: string[];
    /** 本地写入后向订阅对端即时推送（默认关闭，保持既有行为；常驻入口默认开启） */
    pushOnWrite?: boolean;
    /** push-on-write 节流窗口（ms，默认 50） */
    pushOnWriteThrottleMs?: number;
    /** 周期 anti-entropy（C）：缺省关闭；常驻入口（serve/MCP）默认开启 */
    antiEntropy?: { enabled?: boolean; intervalMs?: number; jitterRatio?: number };
    /**
     * P3 · 收敛健康度：周期性对账「未收敛/停滞」并在控制台/CLI 呈现 + 告警。
     * 缺省关闭（core）；常驻入口（serve/MCP）默认开启（形状照 antiEntropy 先例）。
     * 检测层纯观察：不改同步/授权/水位语义；会话尾状态指纹（`sync-done` 可选字段）
     * 仅在启用时携带。
     */
    convergence?: ConvergenceConfig;
  };
  /** 语义召回（G2，可选依赖；缺包降级关键词并告警） */
  semantic?: {
    enabled: boolean;
    /** embedding 模型 ID（缺省 Xenova/all-MiniLM-L6-v2） */
    model?: string;
    /** 模型缓存目录 */
    cacheDir?: string;
    /** 权重精度/后端（如 'q8'） */
    dtype?: string;
    /** 最低余弦相似度（低相关不返回）；缺省 0.2 */
    minScore?: number;
    /** 注入自定义 EmbeddingProvider（测试/替代实现） */
    provider?: EmbeddingProvider;
    /** 动态导入器（测试用；缺省运行时 import） */
    importer?: EmbeddingModuleImporter;
    /** true：缺包时初始化失败而非降级；缺省 false */
    required?: boolean;
  };
}

interface IdentityFileRecord {
  deviceId: string;
  deviceName: string;
  publicKeyHex: string;
  /** 明文 PKCS8（旧格式；配置口令后首次初始化自动迁移为加密封套） */
  privateKeyPkcs8?: string;
  /** 加密封套（Phase 5.1 起的目标格式） */
  privateKeyEncrypted?: EncryptedKeyMaterial;
  certificate: DeviceCertificate;
  /** 叶→根证书链（T2；可选，兼容旧身份文件） */
  certificateChain?: DeviceCertificate[];
  createdAt: number;
}

/** 2b：交接前置校验结果（退订方视角）。 */
export interface NamespaceHandoffPlan {
  ok: boolean;
  namespace: string;
  successor: string;
  /** 继任者是否为该分区的 active 订阅者 */
  successorSubscribed: boolean;
  /** 退订方仍持有、继任者尚未 ack 的事件总数（0 = 已全量覆盖） */
  pendingTotal: number;
  /** 未完全覆盖的作者明细（诊断：缺哪些作者/多少条） */
  pendingByAuthor: Array<{ author: string; count: number }>;
}

/** 2b：退订交接结果。 */
/** 2c：重订阅恢复结果。 */
export interface NamespaceRejoinResult {
  ok: boolean;
  action: 'rejoin';
  namespace: string;
  /** 是否已声明“本机该分区已重置/为空”（触发对端向下修正并从 0 重发） */
  reset: boolean;
  subscribed: boolean;
  /** 准入通过（「曾订阅 ∧ 未被移出」）。只决定本机「重置/重拉」，数据流动由供给链独立决定。 */
  eligible: boolean;
  reason?: 'not-subscribed' | 'subscription-not-active';
}

export interface NamespaceHandoffResult {
  ok: boolean;
  action: 'leave';
  namespace: string;
  successor: string;
  forced: boolean;
  aborted?: boolean;
  reason?: 'successor-not-subscribed' | 'successor-incomplete';
  deleted?: { events: number; nodes: number; edges: number };
  handoffEventId?: string;
  resumed?: boolean;
  missing?: Array<{ author: string; count: number }>;
}

/** S1：设置网络级安全等级（写本机签名的 `security_tier` 记录）。 */
export interface SetSecurityTierInput {
  level: SecurityLevel;
  /** 中档本机 TOTP 动态码（S2 校验；S1 core 只透传/忽略，不做本地门槛） */
  code?: string;
  note?: string;
  /**
   * 高 → 中/低 时必须携带的会签/恢复码证明；`nonce` 必须与证明 digest 内
   * 使用的 nonce 一致（缺省生成随机值——有证明时务必显式传入）。
   */
  nonce?: string;
  cosign?: CosignProof;
  breakGlass?: BreakGlassProof;
}

export class Mebular {
  readonly identity: IdentityManager;
  private readonly config: MebularConfig;
  private initialized = false;

  private storageImpl: StorageAdapter | null = null;
  private eventLogImpl: EventLog | null = null;
  private graphImpl: GraphStore | null = null;
  private syncImpl: SyncManager | null = null;
  private graphPolicyImpl: GraphNamespacePolicy | null = null;
  /** P3：收敛健康度监控（仅开关启用时创建；纯观察层，不改变任何同步语义） */
  private convergenceMonitorImpl: ConvergenceMonitor | null = null;
  private readonly convergenceListeners = new Set<(transition: ConvergenceTransition) => void>();
  private nodeImpl: P2PNode | null = null;
  private libp2pProvider: Libp2pProvider | null = null;
  private endpointBookImpl: EndpointBook | null = null;
  private netBroadcastMode: NetBroadcastMode = 'off';
  private netBroadcastTtlMs = 24 * 3600_000;
  private netBroadcastEnabled = false;
  private lastBroadcastKey: string | null = null;
  private netEndpointsStatus = {
    published: 0,
    applied: 0,
    ignored: { shape: 0, subject: 0, expired: 0, empty: 0, revoked: 0 } as Record<string, number>,
    lastPublishedAt: null as number | null,
    lastAcceptedSubjects: [] as string[],
  };
  private semanticVectorIndexImpl: VectorIndex | null = null;

  /**
   * 便捷身份自举（G0）：生成用户主密钥对（同一用户所有设备的信任根），
   * 供首次初始化签发设备证书。
   *
   * 安全默认：本方法只生成并返回密钥对，**不落盘**；主私钥的持久化与
   * 保管由调用方负责（例如导出 PKCS8 存入受保护的位置），随后经
   * `config.encryption.userMasterPrivateKey` 传回。
   */
  static async generateUserMasterKey(name?: string): Promise<UserMasterKeyPair> {
    return new IdentityManager().generateUserMasterKey(name);
  }

  constructor(config: MebularConfig) {
    this.config = config;
    this.identity = new IdentityManager();
    if (config.encryption?.userMasterKey) {
      this.identity.setUserMasterPublicKey(config.encryption.userMasterKey);
    }
    if (config.encryption?.userMasterPrivateKey) {
      this.identity.setUserMasterPrivateKey(config.encryption.userMasterPrivateKey);
    }
  }

  // ---------- 生命周期 ----------

  private async appendLocalEvent(
    event: Parameters<EventLog['append']>[0],
  ): Promise<Event> {
    const coordinator = this.storageImpl?.getCoordinator();
    if (!coordinator) throw new MebularError('Mebular 尚未初始化', ErrorCodes.MEBULAR_NOT_INITIALIZED);
    return coordinator.withWriteLock(async (session) => {
      const log = this.assertReady(this.eventLogImpl, 'eventLog');
      return log.append(event, session.permit);
    });
  }

  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    try {
      // 1. 存储（先解析静态加密密钥：缺失/错误在此如实报错，不包装成 INIT_FAILED）
      const storageCipher = await this.createStorageCipher();
      const storageAdapter = this.config.storageAdapter ?? 'json';
      try {
        this.storageImpl =
          storageAdapter === 'sqlite'
            ? await SqliteStorage.open(this.config.storagePath, { cipher: storageCipher })
            : await JsonFileStorage.open(this.config.storagePath, { cipher: storageCipher });
      } catch (error) {
        // 适配器自身抛出的结构化错误（如 SQLite 不可用）原样上抛，不糊成 INIT_FAILED
        if (error instanceof MebularError) throw error;
        throw new StorageError(
          `存储打开失败：${this.config.storagePath}`,
          ErrorCodes.STORAGE_INIT_FAILED,
          error as Error,
        );
      }

      // 1.5 AB boot：取得 LCK-4 boot 锁执行 schema bootstrap/recovery（空/缺 schema DB 不能走 ensureFreshView）
      {
        const bootCoordinator = this.storageImpl.getCoordinator();
        await bootCoordinator.withBootWriteLock(async (session) => {
          await this.storageImpl!.migrateSchema(session.permit);
        }, { mode: 'progress' });
      }

      // 2. 身份
      const deviceIdentity = await this.loadOrCreateIdentity();

      // 3. 事件日志（从存储恢复时钟，重启后计数器不回退；签名者携带证书链字段）
      this.eventLogImpl = await EventLog.restore(this.storageImpl, this.config.deviceId, {
        signer: {
          deviceId: this.config.deviceId,
          privateKey: deviceIdentity.privateKey,
          certificate: deviceIdentity.certificate,
          ...(deviceIdentity.certificateChain !== undefined ? { certificateChain: deviceIdentity.certificateChain } : {}),
        },
      });

      // 3.5 注入事件 materializer（签名/内容寻址）与本地 author 到存储适配器
      {
        const configurable = this.storageImpl as unknown as { configure?: (options: { author?: string; materializer?: unknown }) => void };
        configurable.configure?.({
          author: this.config.deviceId,
          materializer: this.eventLogImpl.getMaterializer(),
        });
      }

      // 3.6 AB startup recovery：阶段1只读严格 scan/validate → 阶段2幂等 apply（持 LCK-4 progressWatchdog）
      {
        await runStartupRecovery(this.storageImpl, this.storageImpl.getCoordinator());
      }

      // 4. 图存储（事件化接线；实体时钟由事件时钟驱动）
      this.graphImpl = new GraphStore({
        storage: this.storageImpl,
        author: this.config.deviceId,
        eventLog: this.eventLogImpl,
      });

      // 5. 订阅策略：图上 `namespace_subscription`（只采纳作者自声明）+ 移出/恢复。
      //    GraphNamespacePolicy 只采纳「链到用户主密钥」的作者记录；设备被移出时
      //    其记录不采纳，且读侧不供给。
      this.graphPolicyImpl = new GraphNamespacePolicy({
        eventLog: this.eventLogImpl,
        userMasterPublicKey: this.identity.getUserMasterPublicKey(),
      });

      // 5.5 同步管理器（携带用户主公钥：信任链验签，收口 D9；
      //    已确认集合持久化到存储旁路文件，重启后首帧不再冗余，6.4）
      if (this.config.deletionGuard && typeof this.config.deletionGuard.attachIdentity === 'function') {
        this.config.deletionGuard.attachIdentity({
          deviceId: this.config.deviceId,
          devicePublicKey: deviceIdentity.publicKey,
          devicePublicKeys: this.identity.getAllDeviceKeys().map((entry) => ({
            deviceId: entry.deviceId,
            publicKey: entry.publicKey,
          })),
          userMasterPublicKey: this.identity.getUserMasterPublicKey() ?? undefined,
        });
      }
      if (this.config.deletionGuard) bindDeletionGuard(this.storageImpl!, this.config.deletionGuard);
      if (this.config.deletionGuardRequired || this.config.deletionGuard) requireDeletionGuard(this.storageImpl!);
      if (this.config.deletionGuard && typeof this.config.deletionGuard.prepare === 'function') {
        await this.config.deletionGuard.prepare();
      }
      this.syncImpl = new SyncManager({
        eventLog: this.eventLogImpl,
        storage: this.storageImpl,
        deviceId: this.config.deviceId,
        autoSync: this.config.sync?.autoSync ?? true,
        peerWhitelist: this.config.sync?.peerWhitelist,
        syncTimeout: this.config.sync?.syncTimeout,
        snapshotThreshold: this.config.sync?.snapshotThreshold,
        subscriptionNamespaces: this.config.sync?.namespaces,
        // 订阅即读：图上订阅记录 + hello 回退；没有对端授权白名单
        subscriptionPolicy: this.graphPolicyImpl,
        pushOnWrite: this.config.sync?.pushOnWrite,
        pushOnWriteThrottleMs: this.config.sync?.pushOnWriteThrottleMs,
        antiEntropy: this.config.sync?.antiEntropy,
        userMasterPublicKey: this.identity.getUserMasterPublicKey() ?? undefined,
        syncStatePath:
          this.config.sync?.syncStatePath ??
          `${this.config.storagePath.replace(/\.json$/i, '')}.sync-state.json`,
        // P3：会话尾状态指纹（C3 A 类可选字段）——仅收敛健康度启用时注入；
        // 未注入 = 与今日线协议行为逐字节一致。
        ...(this.config.sync?.convergence?.enabled
          ? { fingerprints: { report: () => this.buildStateFingerprints() } }
          : {}),
      });

      // 5.6 2c：依据图外「已重置」标记恢复 reset 声明（重入方 hello 以空时钟上报，
      //     触发对端向下修正并从 0 重发）。标记不同步、不入图。
      for (const ns of this.config.sync?.namespaces ?? []) {
        if (await this.hasRejoinReset(ns)) this.syncImpl.noteLocalReset(ns);
      }

      // 5.65 P3 · 收敛健康度（纯观察层）：订阅会话/指纹/写入事件；周期性评估
      //      「未收敛/停滞」并对外呈现（控制台/CLI）+ 翻转告警。缺省关闭（core）；
      //      常驻入口由 config.mjs 默认开启（形状照 antiEntropy 先例）。
      if (this.config.sync?.convergence?.enabled) {
        const monitor = new ConvergenceMonitor({
          config: this.config.sync.convergence,
          getOnlinePeers: () => this.syncImpl?.getOnlinePeers() ?? [],
          getBacklog: (peer: string) =>
            this.syncImpl?.getBacklogDiagnostics(peer) ?? Promise.resolve({ pendingById: 0, missingByWatermark: 0 }),
          getDropCounters: () =>
            this.syncImpl?.getDropCounters() ?? { nudgeDroppedStaleEntry: 0, staleEntrySignals: 0, identityFailures: 0 },
          // A1（批准项）：限频探测——复用既有触发路径，最多多起一轮会话；
          // 对端 hello 自报会触发既有 R2 向下修正（方向安全）。
          requestSession: (peer: string) => this.syncImpl?.requestSession(peer) ?? false,
          getExpectedIncomingDomains: () => this.expectedIncomingDomains(),
        });
        monitor.on('transition', (transition: ConvergenceTransition) => {
          for (const listener of this.convergenceListeners) listener(transition);
        });
        this.syncImpl.on('sync-started', (payload: { peerDeviceId?: string }) => {
          if (payload?.peerDeviceId) monitor.noteSessionStarted(payload.peerDeviceId);
        });
        this.syncImpl.on('sync-completed', (result: SyncResult) => monitor.noteSessionCompleted(result));
        this.syncImpl.on('sync-failed', (payload: { peerDeviceId?: string }) => {
          if (payload?.peerDeviceId) monitor.noteSessionFailed({ peerDeviceId: payload.peerDeviceId });
        });
        this.syncImpl.on('sync-fingerprint', (payload: SyncFingerprintEvent) => {
          monitor.noteFingerprintComparison(payload);
        });
        // 本地写入（event-appended 仅本地触发）→ 静止窗口判定
        this.eventLogImpl.on('event-appended', () => monitor.noteLocalAppend());
        monitor.start();
        this.convergenceMonitorImpl = monitor;
      }

      // 5.5 语义向量索引（可选依赖；缺包降级关键词并告警）
      if (this.config.semantic?.enabled) {
        this.semanticVectorIndexImpl = await resolveVectorIndex({
          model: this.config.semantic.model,
          cacheDir: this.config.semantic.cacheDir,
          dtype: this.config.semantic.dtype,
          minScore: this.config.semantic.minScore,
          provider: this.config.semantic.provider,
          importer: this.config.semantic.importer,
          required: this.config.semantic.required,
        });
      }

      // 6. 网络（可选）
      if (this.config.network?.enabled) {
        // C6：relay 角色（守护内部）：off 不装配 circuitRelayServer；auto/on 装配并由 gater
        // 动态决定是否放行预约（不可达时不提供），只放行地址簿 paired/config 的对端。
        const relayMode: 'auto' | 'off' | 'on' = this.config.network.relayService
          ?? (this.config.network.libp2p?.relayServer === true ? 'on' : 'auto');
        const relayWanted = relayMode !== 'off';
        // C1：候选地址簿（离线安全：network 关闭时完全不加载/不落盘）
        if (this.config.network.autoConnect !== false || this.config.network.endpoints) {
          const book = new EndpointBook({
            ...(this.config.network.endpointStore !== undefined ? { store: this.config.network.endpointStore } : {}),
          });
          await book.load();
          for (const [key, addresses] of Object.entries(this.config.network.endpoints ?? {})) {
            await book.upsert(key, addresses, 'paired');
          }
          this.endpointBookImpl = book;
        }
        // libp2p 配置优先：真实网络栈装配（可选依赖，缺包时诚实报错）
        let provider = this.config.network.provider;
        if (this.config.network.libp2p) {
          this.libp2pProvider = await Libp2pProvider.create({
            deviceKey: {
              publicKey: deviceIdentity.publicKey,
              privateKey: deviceIdentity.privateKey,
            },
            listen: this.config.network.libp2p.listen,
            protocol: this.config.network.libp2p.protocol,
            relayServer: relayWanted,
            ...(this.config.network.nat !== undefined ? { nat: this.config.network.nat } : {}),
            ...(relayWanted
              ? {
                  relayPolicy: {
                    ...(this.config.network.libp2p?.relayPolicy ?? {}),
                    // 动态：读节点当前 relay 角色 + 地址簿白名单（节点在 provider 之后创建，惰性读取）
                    shouldServe: () => this.nodeImpl?.relayGaterPredicates().serve === true,
                    isPeerAllowed: (peerId: string) => this.nodeImpl?.relayGaterPredicates().isAllowed(peerId) === true,
                  },
                }
              : {}),
            relayServers: this.config.network.libp2p.relayServers,
            relayUnlimited: this.config.network.libp2p.relayUnlimited,

          });
          await this.libp2pProvider.start();
          provider = this.libp2pProvider;
        }
        const masterPublicKey = this.identity.getUserMasterPublicKey();
        const node = new P2PNode({
          identity: {
            deviceId: deviceIdentity.deviceId,
            devicePublicKey: deviceIdentity.publicKey,
            devicePrivateKey: deviceIdentity.privateKey,
            certificate: deviceIdentity.certificate!,
            ...(deviceIdentity.certificateChain !== undefined ? { certificateChain: deviceIdentity.certificateChain } : {}),
          },
          userMasterPublicKey: masterPublicKey ?? undefined,
          provider,
          bonjourFactory: this.config.network.bonjourFactory,
          config: { listenPort: this.config.network.listenPort },
          ...(this.endpointBookImpl !== null ? { endpointBook: this.endpointBookImpl } : {}),
          autoConnect: this.config.network.autoConnect !== false,
          lan: {
            enabled: this.config.network.lan?.enabled !== false,
            autoDial: this.config.network.lan?.autoDial !== false,
          },
          useDefaultBonjourFactory: this.config.network.lan?.defaultFactory === true,
          relayService: relayMode,
          // C3：白名单（sync.peerWhitelist）是发现事件「可自动拨号」的另一条允许路径
          peerAllowlist: this.config.sync?.peerWhitelist ?? [],
          ...(this.config.network.loadBonjourModule !== undefined
            ? { loadBonjourModule: this.config.network.loadBonjourModule }
            : {}),
        });
        this.syncImpl.attachToNode(node);
        await node.start();
        this.nodeImpl = node;
        // C4：打洞/直连成功 → 路径升级 direct（地址簿 + path 状态）
        this.libp2pProvider?.onDirectUpgrade?.((peerIdHex, address) => {
          this.nodeImpl?.noteDirectConnection(peerIdHex, address);
        });

        // C5：地址自动广播（opt-in；只作 hints）。读取侧接入远端事件（不改任何授权判定）。
        this.netBroadcastMode = this.config.network?.broadcast?.mode ?? 'full';
        this.netBroadcastTtlMs = this.config.network?.broadcast?.ttlMs ?? 24 * 3600_000;
        const optedIn = this.config.network?.broadcast !== undefined
          || (this.config.sync?.namespaces ?? []).map((ns) => normalizeNamespace(ns)).includes(NET_NAMESPACE);
        this.netBroadcastEnabled = optedIn && this.netBroadcastMode !== 'off';
        this.syncImpl.on('events-applied', (payload: { eventIds?: string[]; namespaces?: string[] }) => {
          void this.ingestNetEndpointsFromSync(payload);
        });
        this.nodeImpl.onRelayRoleChanged(() => { void this.publishNetEndpoints('relay-role-changed').catch(() => undefined); });
        if (this.netBroadcastEnabled) {
          await this.publishNetEndpoints('startup').catch(() => undefined);
        }
      }

      this.initialized = true;
    } catch (error) {
      // 部分初始化回滚：已打开的资源全部收拢，允许修正配置后重试
      await this.rollbackPartialInit();
      throw error;
    }
  }

  /** 初始化失败的清理：与 shutdown 同等收拢，但吞掉清理错误以保留原始错误 */
  private async rollbackPartialInit(): Promise<void> {
    this.convergenceMonitorImpl?.stop();
    this.convergenceMonitorImpl = null;
    if (this.nodeImpl?.isRunning()) {
      await this.nodeImpl.stop().catch(() => undefined);
    }
    this.nodeImpl = null;
    if (this.libp2pProvider) {
      await this.libp2pProvider.stop().catch(() => undefined);
      this.libp2pProvider = null;
    }
    this.syncImpl = null;
    this.graphPolicyImpl = null;
    this.graphImpl = null;
    this.eventLogImpl = null;
    this.semanticVectorIndexImpl = null;
    if (this.storageImpl) {
      await this.storageImpl.close().catch(() => undefined);
      this.storageImpl = null;
    }
  }

  async shutdown(): Promise<void> {
    if (!this.initialized) {
      return;
    }
    this.convergenceMonitorImpl?.stop();
    this.convergenceMonitorImpl = null;
    const syncShutdown = this.syncImpl;
    syncShutdown?.beginShutdown();
    if (this.nodeImpl?.isRunning()) {
      await this.nodeImpl.stop();
    }
    this.nodeImpl = null;
    if (syncShutdown) {
      await syncShutdown.drainShutdown();
    }
    if (this.libp2pProvider) {
      await this.libp2pProvider.stop();
      this.libp2pProvider = null;
    }
    this.syncImpl = null;
    this.graphPolicyImpl = null;
    this.graphImpl = null;
    this.eventLogImpl = null;
    this.semanticVectorIndexImpl = null;
    if (this.storageImpl) {
      await this.storageImpl.close();
      this.storageImpl = null;
    }
    this.initialized = false;
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  // ---------- 子系统访问 ----------

  get storage(): StorageAdapter {
    return this.assertReady(this.storageImpl, 'storage');
  }

  get eventLog(): EventLog {
    return this.assertReady(this.eventLogImpl, 'eventLog');
  }

  get graph(): GraphStore {
    return this.assertReady(this.graphImpl, 'graph');
  }

  get sync(): SyncManager {
    return this.assertReady(this.syncImpl, 'sync');
  }

  /**
   * 清空 per-(对端, 分区) 同步水位（省略对端 = 全部）——对端水位被污染时的
   * **被认可修复路径**：只清水位、不动 per-event ack 集合，方向安全（最多让
   * 已确认事件冗余重发一次，不会漏发）。
   */
  async resetPeerWatermarks(peerDeviceId?: string): Promise<void> {
    await this.sync.resetPeerWatermarks(peerDeviceId);
  }

  // ---------- 订阅（阅读权 + 维持义务） ----------

  /** 本机当前生效的订阅集（空 = 参与全部时返回本地已知域）。 */
  private async effectiveSubscriptions(): Promise<string[]> {
    if ((this.config.sync?.namespaces ?? []).length > 0) {
      return normalizeNamespaceList(this.config.sync?.namespaces);
    }
    return (await this.getNamespaceDirectory()).filter((ns) => ns !== POLICY_NAMESPACE);
  }

  /**
   * 本机声明/撤回某记忆域的订阅（**只能声明自己**；写 `namespace_subscription` 到 `__policy__`）。
   * `active=false` 即退订（不清数据、不产生 tombstone）。
   */
  async declareNamespaceSubscription(input: {
    namespace: string;
    active?: boolean;
    note?: string;
    initiator?: string;
    nonce?: string;
    cosign?: CosignProof;
    breakGlass?: BreakGlassProof;
  }): Promise<Event> {
    const subscription: NamespaceSubscriptionRecord = {
      member: this.config.deviceId,
      namespace: normalizeNamespace(input.namespace),
      active: input.active ?? true,
      issuedAt: Date.now(),
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(input.initiator !== undefined ? { initiator: input.initiator } : {}),
      ...(input.nonce !== undefined ? { nonce: input.nonce } : {}),
      ...(input.cosign !== undefined ? { cosign: input.cosign } : {}),
      ...(input.breakGlass !== undefined ? { breakGlass: input.breakGlass } : {}),
    };
    return this.appendLocalEvent({
      type: NAMESPACE_SUBSCRIPTION_EVENT,
      data: { subscription },
      namespace: POLICY_NAMESPACE,
    });
  }

  /**
   * 热生效设置本机订阅集（空 = 参与全部）。
   *
   * 写订阅记录 → 更新运行期订阅集 → 唤醒在线对端。持久化 `sync.namespaces`
   * 由守护/控制台端点负责（core 不写配置文件）。
   */
  async setSubscriptions(namespaces: readonly string[]): Promise<void> {
    const desired = normalizeNamespaceList(namespaces);
    const desiredSet = new Set(desired);
    const desiredAll = desired.length === 0;
    const known = await this.getNamespaceDirectory();
    const current = await this.effectiveSubscriptions();
    const universe = new Set<string>([...current, ...known, ...desired]);
    universe.delete(POLICY_NAMESPACE);
    for (const ns of universe) {
      const want = desiredAll ? true : desiredSet.has(ns);
      const had = current.includes(ns);
      if (want === had) continue;
      await this.declareNamespaceSubscription({ namespace: ns, active: want, note: 'subscription update' });
    }
    this.sync.setSubscriptionNamespaces(desired);
    this.sync.requestSubscriptionSync();
  }

  async subscribeNamespace(namespace: string): Promise<Event> {
    const ns = normalizeNamespace(namespace);
    const event = await this.declareNamespaceSubscription({ namespace: ns, active: true });
    const current = this.sync.getSubscriptionNamespaces();
    // 空 = 订阅全部：保持「全部」语义，不因为订阅一个域而收窄其余域。
    if (current.length > 0) {
      const next = new Set(current);
      next.add(ns);
      this.sync.setSubscriptionNamespaces([...next]);
    }
    this.sync.requestSubscriptionSync();
    return event;
  }

  async unsubscribeNamespace(namespace: string): Promise<Event> {
    const ns = normalizeNamespace(namespace);
    const event = await this.declareNamespaceSubscription({ namespace: ns, active: false });
    const desiredAll = this.sync.getSubscriptionNamespaces().length === 0;
    const next = desiredAll
      ? new Set((await this.getNamespaceDirectory()).filter((entry) => entry !== ns && entry !== POLICY_NAMESPACE))
      : new Set(this.sync.getSubscriptionNamespaces().filter((entry) => entry !== ns));
    this.sync.setSubscriptionNamespaces([...next]);
    this.sync.requestSubscriptionSync();
    return event;
  }

  /** 建域（零门槛）：写自签名 `namespace_declare`；不自动订阅（可见 ≠ 可读）。 */
  async declareNamespace(input: { namespace: string; note?: string }): Promise<Event> {
    const declaration: NamespaceDeclareRecord = {
      namespace: normalizeNamespace(input.namespace),
      issuedAt: Date.now(),
      ...(input.note !== undefined ? { note: input.note } : {}),
    };
    return this.appendLocalEvent({
      type: NAMESPACE_DECLARE_EVENT,
      data: { declaration },
      namespace: POLICY_NAMESPACE,
    });
  }

  /** 某分区的订阅视图（`active=false` = 尚无订阅记录，调用方回退 hello）。 */
  async getNamespaceSubscriptions(namespace: string): Promise<{ active: boolean; subscribers: string[] }> {
    return this.assertReady(this.graphPolicyImpl, 'namespacePolicy').getNamespaceSubscriptions(
      normalizeNamespace(namespace),
    );
  }

  /** 某设备作为 member 的 active 订阅域。 */
  async getSubscriptions(deviceId: string): Promise<string[]> {
    return this.assertReady(this.graphPolicyImpl, 'namespacePolicy').getSubscriptions(deviceId);
  }

  /** 某分区的 active 订阅者。 */
  async getNamespaceSubscribers(namespace: string): Promise<string[]> {
    return (await this.getNamespaceSubscriptions(namespace)).subscribers;
  }

  /** 域公告 ∪ 本地节点（未订阅也可见）。 */
  async getNamespaceDirectory(): Promise<string[]> {
    const names = new Set<string>();
    const declared = await this.assertReady(this.graphPolicyImpl, 'namespacePolicy').getDeclaredNamespaces();
    for (const ns of declared) names.add(normalizeNamespace(ns));
    for (const node of await this.storage.listNodes()) names.add(normalizeNamespace(node.namespace));
    names.delete(POLICY_NAMESPACE);
    return [...names].sort();
  }

  /** 域公告集合（不含本地节点）。 */
  async getNamespaceDeclarations(): Promise<string[]> {
    return this.assertReady(this.graphPolicyImpl, 'namespacePolicy').getDeclaredNamespaces();
  }

  // ---------- 展示名（忆云名 / 设备名） ----------

  /**
   * 设置**网络级**忆云名：写本机签名 `cloud_name` 到 `__policy__`。
   * 任意已准入设备可改；latest-writer-wins（按事件定序，不按 issuedAt 墙钟）。
   * 不改根指纹/信任/身份。调用方负责本机注册表缓存与“仅当前 Cloud”约束。
   */
  async setCloudName(input: { name: string }): Promise<Event> {
    const name = normalizeDisplayName(input.name);
    if (name === null) {
      throw new MebularError(
        '忆云名字需为 1–24 个字符，且不能包含 /、\\ 或 ..',
        ErrorCodes.VALIDATION_INVALID_ARGUMENT,
      );
    }
    const blocked = await this.getBlockedDevices();
    if (blocked.includes(this.config.deviceId)) {
      throw new MebularError(
        '本机已被移出当前忆云，不能改名',
        ErrorCodes.VALIDATION_INVALID_ARGUMENT,
      );
    }
    const cloudName: CloudNameRecord = { v: 1, name, issuedAt: Date.now() };
    return this.appendLocalEvent({
      type: CLOUD_NAME_EVENT,
      data: { cloudName },
      namespace: POLICY_NAMESPACE,
    });
  }

  /** 网络级忆云名（无共享事件 → null；调用方回退本机注册表）。 */
  async getCloudName(): Promise<CloudNameState | null> {
    return this.assertReady(this.graphPolicyImpl, 'namespacePolicy').getCloudName();
  }

  /**
   * 设置**本机设备名**：写自签名 `device_name`（`subject === author`）。
   * 只改展示名，不重签证书；被移出的设备不能改名。
   */
  async setDeviceName(input: { name: string }): Promise<Event> {
    const name = normalizeDisplayName(input.name);
    if (name === null) {
      throw new MebularError(
        '设备名需为 1–24 个字符，且不能包含 /、\\ 或 ..',
        ErrorCodes.VALIDATION_INVALID_ARGUMENT,
      );
    }
    const blocked = await this.getBlockedDevices();
    if (blocked.includes(this.config.deviceId)) {
      throw new MebularError(
        '本机已被移出当前网络，不能改名',
        ErrorCodes.VALIDATION_INVALID_ARGUMENT,
      );
    }
    const deviceName: DeviceNameRecord = {
      v: 1,
      subject: this.config.deviceId,
      name,
      issuedAt: Date.now(),
    };
    return this.appendLocalEvent({
      type: DEVICE_NAME_EVENT,
      data: { deviceName },
      namespace: POLICY_NAMESPACE,
    });
  }

  /** 某设备的最新展示名（无事件 → null；UI 以 deviceId 为唯一标识）。 */
  async getDeviceName(deviceId: string): Promise<DeviceNameState | null> {
    return this.assertReady(this.graphPolicyImpl, 'namespacePolicy').getDeviceName(deviceId);
  }

  /** 全部设备展示名（deviceId → 最新记录）。 */
  async getDeviceNames(): Promise<Record<string, DeviceNameState>> {
    const map = await this.assertReady(this.graphPolicyImpl, 'namespacePolicy').getDeviceNames();
    return Object.fromEntries(map.entries());
  }

  // ---------- 移出 / 恢复 ----------

  /**
   * 移出某设备：读侧立即不供给，其署名事件在入站写入处被隔离。
   * 作者级否定，不沿证书链传播；后代/新成员不受影响。
   */
  async revokeDevice(input: {
    subject: string;
    note?: string;
    nonce?: string;
    cosign?: CosignProof;
    breakGlass?: BreakGlassProof;
  }): Promise<Event> {
    const deviceRevoke: DeviceRevokeRecord = {
      subject: input.subject,
      issuedAt: Date.now(),
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(input.nonce !== undefined ? { nonce: input.nonce } : {}),
      ...(input.cosign !== undefined ? { cosign: input.cosign } : {}),
      ...(input.breakGlass !== undefined ? { breakGlass: input.breakGlass } : {}),
    };
    return this.appendLocalEvent({
      type: DEVICE_REVOKE_EVENT,
      data: { deviceRevoke },
      namespace: POLICY_NAMESPACE,
    });
  }

  /**
   * 恢复被移出的设备（同身份）：写 `device_restore`。恢复建立 E-1 纪元——
   * 该设备在恢复位次之前的策略记录不再采纳，重启后需重新声明订阅。
   * high 档必须携 `cosign(op:'restore')` 或恢复码。
   */
  async restoreDevice(input: {
    subject: string;
    note?: string;
    nonce?: string;
    cosign?: CosignProof;
    breakGlass?: BreakGlassProof;
  }): Promise<Event> {
    const deviceRestore: DeviceRestoreRecord = {
      subject: input.subject,
      issuedAt: Date.now(),
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(input.nonce !== undefined ? { nonce: input.nonce } : {}),
      ...(input.cosign !== undefined ? { cosign: input.cosign } : {}),
      ...(input.breakGlass !== undefined ? { breakGlass: input.breakGlass } : {}),
    };
    return this.appendLocalEvent({
      type: DEVICE_RESTORE_EVENT,
      data: { deviceRestore },
      namespace: POLICY_NAMESPACE,
    });
  }

  /** 当前处于移出状态的设备集合。 */
  async getBlockedDevices(): Promise<string[]> {
    return [
      ...(await this.assertReady(this.graphPolicyImpl, 'namespacePolicy').getBlockedDevices()),
    ];
  }

  /**
   * S1：设置网络级安全等级（写本机签名 `security_tier` 记录到 `__policy__`）。
   *
   * 网络验收规则（`derivePolicyState`）：缺省 low；low/medium → 任意档无证明要求；
   * **high → 非 high** 必须携有效 `cosign`/`breakGlass`（防降级逃逸）。本方法只负责
   * 写记录，不在本地重复网络验收；中档 TOTP 本机门槛由 S2 在调用方/写端点接线。
   */
  async setSecurityTier(input: SetSecurityTierInput): Promise<Event> {
    if (input.level !== 'low' && input.level !== 'medium' && input.level !== 'high') {
      throw new MebularError(`未知安全等级：${String(input.level)}`, ErrorCodes.VALIDATION_INVALID_ARGUMENT);
    }
    const securityTier: SecurityTierRecord = {
      level: input.level,
      nonce: input.nonce ?? randomUUID(),
      issuedAt: Date.now(),
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(input.cosign !== undefined ? { cosign: input.cosign } : {}),
      ...(input.breakGlass !== undefined ? { breakGlass: input.breakGlass } : {}),
    };
    return this.appendLocalEvent({
      type: SECURITY_TIER_EVENT,
      data: { securityTier },
      namespace: POLICY_NAMESPACE,
    });
  }

  /**
   * S1：只读安全等级出口（缺省 low）。**必含 `admitted`**：批准失败时用户
   * 必须能看到「谁有资格批准、缺了谁」（SPEC §3.5）。`rejections` 对齐
   * P2「拒绝不静默」。
   */
  async getSecurityTier(): Promise<SecurityPolicyState> {
    const policy = this.assertReady(this.graphPolicyImpl, 'namespacePolicy');
    return policy.getSecurityTier();
  }

  // ---------- 2b：退出并交接（继任者全量 ack 门禁 + 本地彻底清理） ----------

  private handoffIntentPath(): string {
    return `${this.config.storagePath}.handoff.json`;
  }

  /** 2c：本地「已清理/待重入」标记路径（图外、**不同步**、无 tombstone）。 */
  private rejoinMarkerPath(namespace?: string): string {
    return namespace === undefined
      ? `${this.config.storagePath}.rejoin.json`
      : `${this.config.storagePath}.rejoin.${namespace}.json`;
  }

  /** 2c：本机对某分区是否已声明重置（读图外标记，仅供本机诊断/决策）。 */
  async hasRejoinReset(namespace: string): Promise<boolean> {
    try {
      const parsed = JSON.parse(await readFile(this.rejoinMarkerPath(normalizeNamespace(namespace)), 'utf-8')) as {
        reset?: boolean;
      };
      return parsed.reset === true;
    } catch {
      return false;
    }
  }

  /**
   * 2c：重订阅恢复——退订清理后**重新加入**该分区。
   *
   * 准入：①图上本机对该分区**曾声明 active=true 订阅**；②本机**未被移出**。
   * 任一不满足 → **显式失败**（`not-subscribed`，不写标记、不静默）。随后本机重新声明订阅；
   * 未被采纳 → `subscription-not-active`。本准入只决定本机「重置/重拉」；数据是否流动由
   * 供给链独立决定。
   *
   * 重置（R2）：写**图外**「已清理」标记（R3，不同步），清空本机该分区本地水位；本机之后的
   * hello 会以**空时钟**上报该（显式订阅的）分区 → 对端按「自报水位只允许向下修正」**从 0 重发**
   * （或按既有“空水位”门禁发初始快照，**门禁不放宽**）。**不产生 tombstone、不改 `__policy__`。**
   */
  async rejoinNamespace(input: { namespace: string }): Promise<NamespaceRejoinResult> {
    const ns = normalizeNamespace(input.namespace);
    if (ns === POLICY_NAMESPACE) throw new MebularError('不允许对保留策略分区 __policy__ 执行重入', ErrorCodes.VALIDATION_INVALID_ARGUMENT);
    // 准入 = 曾订阅 ∧ 未被移出
    const declared = await this.assertReady(this.graphPolicyImpl, 'namespacePolicy').wasNamespaceSubscriber(
      ns,
      this.config.deviceId,
    );
    const blocked = (await this.getBlockedDevices()).includes(this.config.deviceId);
    const eligible = declared && !blocked;
    if (!eligible) {
      return { ok: false, action: 'rejoin', namespace: ns, reset: false, subscribed: false, eligible: false, reason: 'not-subscribed' };
    }
    await this.declareNamespaceSubscription({ namespace: ns, active: true });
    const subscribed = (await this.getNamespaceSubscriptions(ns)).subscribers.includes(this.config.deviceId);
    if (!subscribed) {
      return { ok: false, action: 'rejoin', namespace: ns, reset: false, subscribed: false, eligible: true, reason: 'subscription-not-active' };
    }
    // R3：图外重置标记（不同步）
    const path = this.rejoinMarkerPath(ns);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ namespace: ns, reset: true, at: Date.now() }), { mode: 0o600 });
    // R2：清本机该分区本地水位（含快照水位）→ 登记 reset，使 hello 上报空时钟
    await this.sync.forgetNamespace(ns, []);
    this.sync.noteLocalReset(ns);
    return { ok: true, action: 'rejoin', namespace: ns, reset: true, subscribed: true, eligible: true };
  }

  private async readHandoffIntent(): Promise<{
    namespace: string;
    successor: string;
    forced: boolean;
    handoffEventId: string;
    startedAt: number;
  } | null> {
    try {
      const parsed = JSON.parse(await readFile(this.handoffIntentPath(), 'utf-8')) as Record<string, unknown>;
      if (typeof parsed.namespace === 'string' && typeof parsed.handoffEventId === 'string') {
        return {
          namespace: parsed.namespace,
          successor: String(parsed.successor ?? ''),
          forced: parsed.forced === true,
          handoffEventId: parsed.handoffEventId,
          startedAt: Number(parsed.startedAt ?? 0),
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  private async writeHandoffIntent(intent: {
    namespace: string;
    successor: string;
    forced: boolean;
    handoffEventId: string;
    startedAt: number;
  }): Promise<void> {
    const path = this.handoffIntentPath();
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    await writeFile(tmp, JSON.stringify(intent), { mode: 0o600 });
    try {
      await chmod(tmp, 0o600);
    } catch {
      // Windows 无 POSIX mode
    }
    await rename(tmp, path);
  }

  private async clearHandoffIntent(): Promise<void> {
    await rm(this.handoffIntentPath(), { force: true });
  }

  /** 2b：物理删除某分区的全部事件/节点/边（**绝不触碰 `__policy__`**）；幂等可续跑。 */
  private readonly namespacePurgeListeners = new Set<(namespace: string) => void | Promise<void>>();

  /** 注册 namespace purge 监听（供 capability 清 L1/索引/通知；返回 unsubscribe）。 */
  onNamespacePurged(listener: (namespace: string) => void | Promise<void>): () => void {
    this.namespacePurgeListeners.add(listener);
    return () => { this.namespacePurgeListeners.delete(listener); };
  }

  private async purgeNamespace(ns: string): Promise<{ events: number; nodes: number; edges: number; eventIds: string[]; warning?: string }> {
    if (ns === POLICY_NAMESPACE) throw new MebularError('拒绝清理保留策略分区 __policy__', ErrorCodes.VALIDATION_INVALID_ARGUMENT);
    const storage = this.assertReady(this.storageImpl, 'storage');
    const coordinator = storage.getCoordinator();
    const purged = await coordinator.withWriteLock(async (session) => {
      const result = await storage.purgeNamespace(ns, session.permit);
      return {
        events: result.eventsDeleted,
        nodes: result.nodesDeleted,
        edges: result.edgesDeleted,
        eventIds: result.eventIds ?? [],
      };
    }, { mode: 'progress' });
    for (const listener of this.namespacePurgeListeners) {
      try { await listener(ns); } catch { /* listener failure must not resurrect purged data */ }
    }
    let warning: string | undefined;
    // L2 本机幂等缓存：best-effort 清理该 namespace_hash（不存在则不创建/不触碰）
    try {
      const homeDir = dirname(this.config.storagePath);
      const l2File = `${homeDir}/memory-runtime/capability-idempotency.sqlite`;
      const l2Stat = await statFile(l2File).catch(() => null);
      if (l2Stat && l2Stat.size > 0) {
        const store = await IdempotencyL2Store.open({ home: homeDir, filePath: l2File });
        try {
          const cleared = await store.deleteByNamespaceHash(namespaceHashOf(ns));
          if (cleared.warning) warning = cleared.warning;
        } finally {
          await store.close();
        }
      }
    } catch {
      warning = 'namespace_purge_idempotency_lost';
    }
    return warning ? { ...purged, warning } : purged;
  }

  /**
   * 2b：交接**前置校验**（只读）——继任者是否为该分区生效成员，且是否已 ack 退订方在该分区的
   * 全部事件（含退订方自己作为作者的事件）。复用既有 per-event ack（`getPendingEvents`），
   * **不新增同步协议**、**不放宽快照门禁**。
   */
  async planNamespaceHandoff(input: { namespace: string; successor: string }): Promise<NamespaceHandoffPlan> {
    const ns = normalizeNamespace(input.namespace);
    if (ns === POLICY_NAMESPACE) throw new MebularError('不允许对保留策略分区 __policy__ 执行交接', ErrorCodes.VALIDATION_INVALID_ARGUMENT);
    if (typeof input.successor !== 'string' || input.successor.length === 0) {
      throw new MebularError('交接需要显式继任者（--successor <deviceId>）', ErrorCodes.VALIDATION_INVALID_ARGUMENT);
    }
    const subscribers = await this.getNamespaceSubscribers(ns);
    const successorSubscribed = subscribers.includes(input.successor);
    // 覆盖要求：继任者已 ack 退订方在该分区持有的、**由他人署名**的事件。
    // 继任者**自己署名**的事件它本就拥有（无需 ack），排除以免误判“未覆盖”。
    const pending = (await this.sync.getPendingEvents(input.successor)).filter(
      (event) => normalizeNamespace(event.namespace) === ns && event.author !== input.successor,
    );
    const counts = new Map<string, number>();
    for (const event of pending) counts.set(event.author, (counts.get(event.author) ?? 0) + 1);
    const pendingByAuthor = [...counts.entries()]
      .map(([author, count]) => ({ author, count }))
      .sort((a, b) => (a.author < b.author ? -1 : a.author > b.author ? 1 : 0));
    return { ok: successorSubscribed && pending.length === 0, namespace: ns, successor: input.successor, successorSubscribed, pendingTotal: pending.length, pendingByAuthor };
  }

  /**
   * 2b：退订交接——**验前不删**：先校验继任者全量 ack（`force` 跳过门禁但**如实记录**），
   * 再写交接记录（`__policy__`，含 `forced` 与缺失明细），再**物理清理**本分区数据与本地水位。
   *
   * **绝不产生 tombstone**（无删除事件）；**保留 `__policy__`**；崩溃中途可重跑续完。
   * 重入/重订阅恢复**未支持**（属 2c）。
   */
  async leaveNamespace(input: {
    namespace: string;
    successor: string;
    force?: boolean;
    note?: string;
  }): Promise<NamespaceHandoffResult> {
    const ns = normalizeNamespace(input.namespace);
    if (ns === POLICY_NAMESPACE) throw new MebularError('不允许对保留策略分区 __policy__ 执行交接', ErrorCodes.VALIDATION_INVALID_ARGUMENT);
    if (typeof input.successor !== 'string' || input.successor.length === 0) {
      throw new MebularError('交接需要显式继任者（--successor <deviceId>）', ErrorCodes.VALIDATION_INVALID_ARGUMENT);
    }

    // 续跑：存在同一分区的未完成意图 → 直接继续删除（幂等）
    const intent = await this.readHandoffIntent();
    if (intent && intent.namespace === ns) {
      const purged = await this.purgeNamespace(ns);
      await this.sync.forgetNamespace(ns, purged.eventIds);
      await this.clearHandoffIntent();
      return {
        ok: true,
        action: 'leave',
        namespace: ns,
        successor: intent.successor,
        forced: intent.forced,
        deleted: { events: purged.events, nodes: purged.nodes, edges: purged.edges },
        handoffEventId: intent.handoffEventId,
        resumed: true,
      };
    }

    const force = input.force === true;
    // 始终如实计算覆盖明细（force 也记录真相）
    const plan = await this.planNamespaceHandoff({ namespace: ns, successor: input.successor });
    if (!force) {
      if (!plan.successorSubscribed) {
        return { ok: false, action: 'leave', namespace: ns, successor: input.successor, forced: false, aborted: true, reason: 'successor-not-subscribed', missing: plan.pendingByAuthor };
      }
      if (plan.pendingTotal > 0) {
        return { ok: false, action: 'leave', namespace: ns, successor: input.successor, forced: false, aborted: true, reason: 'successor-incomplete', missing: plan.pendingByAuthor };
      }
    }

    // 退订 = 本机在该分区声明 active=false（不清历史、不产生 tombstone）
    await this.declareNamespaceSubscription({ namespace: ns, active: false });
    const remaining = (await this.getNamespaceDirectory()).filter((entry) => entry !== ns);
    this.sync.setSubscriptionNamespaces(remaining);
    // 交接记录（审计；不参与策略推导）
    const handoff: NamespaceHandoffRecord = {
      handoffId: randomUUID(),
      namespace: ns,
      successor: input.successor,
      forced: force,
      pendingCount: plan.pendingTotal,
      ...(plan.pendingByAuthor.length > 0 ? { missingAuthors: plan.pendingByAuthor.map((m) => m.author) } : {}),
      issuedAt: Date.now(),
      ...(input.note !== undefined ? { note: input.note } : {}),
    };
    const event = await this.appendLocalEvent({
      type: NAMESPACE_HANDOFF_EVENT,
      data: { handoff },
      namespace: POLICY_NAMESPACE,
    });
    // 意图记录（图外，崩溃安全）：写下后才开始删除；重跑据此续完
    await this.writeHandoffIntent({ namespace: ns, successor: input.successor, forced: force, handoffEventId: event.id, startedAt: Date.now() });
    const purged = await this.purgeNamespace(ns);
    await this.sync.forgetNamespace(ns, purged.eventIds);
    await this.clearHandoffIntent();
    return {
      ok: true,
      action: 'leave',
      namespace: ns,
      successor: input.successor,
      forced: force,
      deleted: { events: purged.events, nodes: purged.nodes, edges: purged.edges },
      handoffEventId: event.id,
    };
  }

  // ---------- P3 · 收敛健康度（只读） ----------

  /**
   * 收敛健康度快照（未启用 = null）。只读；控制台 / CLI / 管家共用。
   * 检测层不改变任何同步语义；指纹差异的默认动作是**告警**，绝不放宽授权/水位。
   */
  getConvergenceStatus(): ConvergenceStatus | null {
    return this.convergenceMonitorImpl?.getStatus() ?? null;
  }

  /**
   * 订阅「每对端收敛状态翻转」事件（返回退订函数）。未启用 = 订阅无效果
   * （监听器保留，若该实例之后启用不会发生——开关在 initialize 期决定）。
   */
  onConvergence(listener: (transition: ConvergenceTransition) => void): () => void {
    this.convergenceListeners.add(listener);
    return () => {
      this.convergenceListeners.delete(listener);
    };
  }

  /**
   * P3：会话尾状态指纹报告 = 图分区块哈希（`computeStateHashByNamespace`）+
   * 策略视图哈希（`derivePolicyState` 确定性序列化）。诊断载荷；策略指纹失败
   * 只丢策略一格，图谱指纹照常比较。
   */
  private async buildStateFingerprints(): Promise<SyncStateFingerprints> {
    const [nodes, edges] = await Promise.all([this.storage.listNodes(), this.storage.listEdges()]);
    const graphs = computeStateHashByNamespace(nodes, edges);
    let policy: string | undefined;
    try {
      if (this.graphPolicyImpl) policy = hashPolicyState(await this.graphPolicyImpl.snapshot());
    } catch {
      // 策略指纹失败不致命（图谱指纹仍可比较）
    }
    return { graphs, ...(policy !== undefined ? { policy } : {}) };
  }

  /**
   * P3（S6/S7）：本机「期望收到」的分区 = 本机订阅集；订阅为空（参与全部）
   * 时取本地已知域。仅用于指纹比较的「对端多出」判据。
   */
  private async expectedIncomingDomains(): Promise<string[]> {
    try {
      const declared = this.config.sync?.namespaces;
      if (declared && declared.length > 0) return [...new Set(declared.map((ns) => normalizeNamespace(ns)))];
      return await this.getNamespaceDirectory();
    } catch {
      return [];
    }
  }

  /** 网络未启用时为 null */
  /** C1：候选端点簿（network 关闭或未启用时 null） */
  get endpointBook(): EndpointBook | null {
    return this.endpointBookImpl;
  }

  // ---------- C5：地址自动广播（hints only；不参与授权） ----------

  /**
   * 发布本机 `net_endpoints` 记录（命名空间 `__net__`）。
   * 地址集合未变则不重复发布（去抖）；`off` 档或未 opt-in 时 no-op。
   */
  async publishNetEndpoints(reason = 'manual'): Promise<NetEndpointsPayload | null> {
    if (!this.netBroadcastEnabled || this.netBroadcastMode === 'off') return null;
    const node = this.assertReady(this.nodeImpl, 'network');
    const addresses = node.getLocalMultiaddrs();
    const relayCapable = node.getRelayStatus().serving === true;
    const payload = buildNetEndpointsPayload({
      subject: this.config.deviceId,
      addresses,
      relayCapable,
      mode: this.netBroadcastMode,
      ttlMs: this.netBroadcastTtlMs,
    });
    const key = JSON.stringify({ e: payload.endpoints, r: payload.relayCapable });
    if (key === this.lastBroadcastKey) return null; // 无变化不重复广播
    await this.appendLocalEvent({
      type: NET_ENDPOINTS_EVENT,
      data: payload as unknown as Record<string, unknown>,
      namespace: NET_NAMESPACE,
    });
    this.lastBroadcastKey = key;
    this.netEndpointsStatus.published += 1;
    this.netEndpointsStatus.lastPublishedAt = Date.now();
    void reason;
    return payload;
  }

  /** 读取侧：同步应用了远端事件后，抓取 `__net__` 记录入候选池（hints only） */
  private async ingestNetEndpointsFromSync(payload: { eventIds?: string[]; namespaces?: string[] }): Promise<void> {
    const namespaces = (payload.namespaces ?? []).map((ns) => normalizeNamespace(ns));
    if (!namespaces.includes(NET_NAMESPACE)) return;
    const storage = this.storageImpl;
    if (!storage) return;
    for (const id of payload.eventIds ?? []) {
      try {
        const event = await storage.getEvent(id);
        if (event) await this.ingestNetEndpointsEvent(event);
      } catch {
        // 读取失败不影响同步（hints 是尽力而为）
      }
    }
  }

  /**
   * 单条 `net_endpoints` 记录的读取侧过滤与采用（hints only）：
   * subject 绑定 / 命名空间 / 过期（本地墙钟）/ 吊销过滤（subject 级）→ 通过则写入候选地址簿（source=learned）。
   * **绝不**触碰授权判定或策略状态。
   */
  async ingestNetEndpointsEvent(event: { author?: string; namespace?: string; data?: unknown }): Promise<boolean> {
    let revoked: string[] = [];
    try {
      revoked = this.graphPolicyImpl ? [...(await this.graphPolicyImpl.getBlockedDevices())] : [];
    } catch {
      revoked = [];
    }
    const result = acceptNetEndpointsEvent(
      { author: String(event.author ?? ''), namespace: event.namespace, data: event.data },
      { isRevoked: (subject) => revoked.includes(subject) },
    );
    if (!result.ok) {
      this.netEndpointsStatus.ignored[result.reason] = (this.netEndpointsStatus.ignored[result.reason] ?? 0) + 1;
      return false;
    }
    const book = this.endpointBookImpl;
    if (!book) return false;
    const addresses = orderedNetEndpointAddresses(result.payload);
    await book.upsert(result.payload.subject, addresses, 'learned');
    this.netEndpointsStatus.applied += 1;
    if (!this.netEndpointsStatus.lastAcceptedSubjects.includes(result.payload.subject)) {
      this.netEndpointsStatus.lastAcceptedSubjects = [
        ...this.netEndpointsStatus.lastAcceptedSubjects.slice(-4),
        result.payload.subject,
      ];
    }
    return true;
  }

  /** C4：NAT 穿透状态（只读；诊断与控制台展示） */
  getNatStatus(): {
    enabled: boolean;
    autonatEnabled: boolean;
    dcutrEnabled: boolean;
    loadError: string | null;
    directUpgrades: number;
    relayConnections: number;
    lastUpgradeAt: number | null;
    lastError: string | null;
  } | null {
    const status = this.libp2pProvider?.getNatStatus?.();
    if (!status) return null;
    return {
      enabled: this.config.network?.nat !== undefined || status.autonatEnabled || status.dcutrEnabled,
      ...status,
    };
  }

  /** C5：广播/采用状态（只读；诊断与控制台展示） */
  getNetEndpointsStatus(): {
    enabled: boolean;
    mode: NetBroadcastMode;
    ttlMs: number;
    published: number;
    applied: number;
    ignored: Record<string, number>;
    lastPublishedAt: number | null;
    lastAcceptedSubjects: string[];
  } {
    return {
      enabled: this.netBroadcastEnabled,
      mode: this.netBroadcastMode,
      ttlMs: this.netBroadcastTtlMs,
      published: this.netEndpointsStatus.published,
      applied: this.netEndpointsStatus.applied,
      ignored: { ...this.netEndpointsStatus.ignored },
      lastPublishedAt: this.netEndpointsStatus.lastPublishedAt,
      lastAcceptedSubjects: [...this.netEndpointsStatus.lastAcceptedSubjects],
    };
  }

  /** C1：某对端当前生效路径（deviceId/peerId 键都可用；未连返回 null） */
  getPeerPath(peerKey: string): PathState | null {
    return this.endpointBookImpl?.getPath(peerKey) ?? null;
  }

  /** C1：手动写入候选端点（app 侧配对/配置用；不改变授权） */
  async addPeerEndpoints(key: string, addresses: string[], source: EndpointSource = 'config'): Promise<number> {
    if (!this.endpointBookImpl) return 0;
    return this.endpointBookImpl.upsert(key, addresses, source);
  }

  /** C1：peerId（hex）→ 当前路径（便捷封装） */
  getPathForPeerId(peerId: string): PathState | null {
    return this.endpointBookImpl?.getPath(peerId) ?? null;
  }

  get node(): P2PNode | null {
    return this.nodeImpl;
  }

  /** 语义向量索引（G2）；未启用或缺 embedding 包降级时为 null */
  get semanticVectorIndex(): VectorIndex | null {
    return this.semanticVectorIndexImpl;
  }

  /** 本机设备 ID（G6.1 MemoryService.status 用） */
  get deviceId(): string {
    return this.config.deviceId;
  }

  /** 是否启用静态加密（G6.1） */
  get atRestEncryption(): boolean {
    return Boolean(this.config.encryption?.storageKey) || this.config.encryption?.level === 'user';
  }

  /** 配置的 relay 地址列表（G6.1） */
  get relayServers(): string[] {
    return this.config.network?.libp2p?.relayServers ?? [];
  }

  // ---------- 静态加密（G1） ----------

  /**
   * 解析静态加密器：
   * - 显式 `storageKey` 优先（keychain / 身份文件分发接缝）；
   * - `level: 'user'` 由用户主私钥经 HKDF 派生；
   * - `none` / 缺省为明文（向后兼容）；
   * - `device` / `fine-grained` 暂未实现，诚实报错。
   */
  private async createStorageCipher(): Promise<StorageCipher | null> {
    const encryption = this.config.encryption;
    if (encryption?.storageKey) {
      return StorageCipher.fromRawKey(encryption.storageKey);
    }
    const level = encryption?.level ?? 'none';
    if (level === 'none') {
      return null;
    }
    if (level !== 'user') {
      throw new StorageError(
        `暂不支持的静态加密作用域：${level}（当前支持 none / user）`,
        ErrorCodes.STORAGE_INIT_FAILED,
      );
    }
    if (!encryption?.userMasterPrivateKey) {
      throw new StorageError(
        '已启用 user 作用域静态加密，但缺少派生密钥的用户主私钥（config.encryption.userMasterPrivateKey 或 storageKey）',
        ErrorCodes.STORAGE_KEY_MISSING,
      );
    }
    return StorageCipher.fromUserMasterPrivateKey(encryption.userMasterPrivateKey);
  }

  // ---------- 身份文件 ----------

  private identityFilePath(): string {
    return `${this.config.storagePath}.identity.json`;
  }

  private async loadOrCreateIdentity(): Promise<DeviceIdentity> {
    const path = this.identityFilePath();

    let raw: string | null = null;
    try {
      raw = await readFile(path, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new IdentityError(`身份文件读取失败：${path}`, ErrorCodes.IDENTITY_NOT_INITIALIZED, error as Error);
      }
    }

    if (raw !== null) {
      let record: IdentityFileRecord;
      try {
        record = JSON.parse(raw) as IdentityFileRecord;
      } catch (error) {
        throw new IdentityError(`身份文件损坏：${path}`, ErrorCodes.IDENTITY_NOT_INITIALIZED, error as Error);
      }
      if (record.deviceId !== this.config.deviceId) {
        throw new IdentityError(
          `身份文件与 deviceId 不匹配：${record.deviceId} != ${this.config.deviceId}`,
          ErrorCodes.IDENTITY_MISMATCH,
        );
      }

      // 私钥材料：加密封套优先；明文 + 已配置口令时自动迁移为加密存放
      let privateKeyPkcs8: string;
      if (record.privateKeyEncrypted) {
        const passphrase = await this.resolvePassphrase();
        if (!passphrase) {
          throw new IdentityError(
            '身份文件已加密，但未提供解锁口令（config.encryption.passphrase 或 keychain）',
            ErrorCodes.IDENTITY_LOCKED,
          );
        }
        try {
          const pkcs8 = await decryptPrivateKeyPkcs8(record.privateKeyEncrypted, passphrase);
          privateKeyPkcs8 = bytesToBase64(pkcs8);
        } catch (error) {
          throw new IdentityError(
            '身份文件解锁失败：口令错误或文件已损坏',
            ErrorCodes.IDENTITY_UNLOCK_FAILED,
            error as Error,
          );
        }
      } else if (record.privateKeyPkcs8) {
        privateKeyPkcs8 = record.privateKeyPkcs8;
      } else {
        throw new IdentityError(`身份文件缺少私钥材料：${path}`);
      }

      const identity: DeviceIdentity = {
        deviceId: record.deviceId,
        name: record.deviceName,
        publicKey: hexToBytes(record.publicKeyHex),
        privateKey: await IdentityManager.importPrivateKey(privateKeyPkcs8),
        createdAt: record.createdAt,
        certificate: record.certificate,
        ...(record.certificateChain !== undefined ? { certificateChain: record.certificateChain } : {}),
      };
      this.identity.registerDeviceKey(identity);

      // 明文→加密迁移：配置口令后重写身份文件，去掉明文字段
      if (!record.privateKeyEncrypted && record.privateKeyPkcs8) {
        const passphrase = await this.resolvePassphrase();
        if (passphrase) {
          await this.persistIdentity(identity, passphrase);
        }
      }
      return identity;
    }

    // 安全护栏：store 已有事件而身份文件缺失 = 自动换钥风险。绝不静默生成新身份。
    const existingEvents = await this.storageImpl!.listEvents({ limit: 1 });
    if (existingEvents.length > 0) {
      throw new IdentityError(
        `存储已有事件，但身份文件缺失：拒绝自动生成新身份（避免自动换钥）。`
          + `请恢复 ${path} 或从备份恢复。`,
        ErrorCodes.IDENTITY_STORE_OCCUPIED,
      );
    }
    // 首次初始化：需要用户主私钥现场签发设备证书
    if (!this.identity.hasMasterPrivateKey()) {
      throw new IdentityError(
        '首次初始化需要用户主私钥为本机设备签发证书（config.encryption.userMasterPrivateKey）',
        ErrorCodes.IDENTITY_TRUST_ROOT_MISSING,
      );
    }
    const identity = await this.identity.generateDeviceKey(
      this.config.deviceId,
      this.config.deviceName ?? this.config.deviceId,
    );
    identity.certificate = await this.identity.issueDeviceCertificate(this.config.deviceId);
    await this.persistIdentity(identity, await this.resolvePassphrase());
    return identity;
  }

  /** 口令解析：直接配置优先，其次 keychain 接缝 */
  private async resolvePassphrase(): Promise<string | null> {
    if (this.config.encryption?.passphrase) {
      return this.config.encryption.passphrase;
    }
    return this.config.encryption?.keychain?.getPassphrase(this.config.deviceId) ?? null;
  }

  /** 身份文件落盘：有口令存加密封套，无口令存明文 PKCS8（本地信任假设不变） */
  private async persistIdentity(identity: DeviceIdentity, passphrase: string | null): Promise<void> {
    const path = this.identityFilePath();
    const record: IdentityFileRecord = {
      deviceId: identity.deviceId,
      deviceName: identity.name,
      publicKeyHex: bytesToHex(identity.publicKey),
      certificate: identity.certificate!,
      ...(identity.certificateChain !== undefined ? { certificateChain: identity.certificateChain } : {}),
      createdAt: identity.createdAt,
    };
    const pkcs8 = base64ToBytes(await IdentityManager.exportPrivateKey(identity.privateKey));
    if (passphrase) {
      record.privateKeyEncrypted = await encryptPrivateKeyPkcs8(pkcs8, passphrase);
    } else {
      record.privateKeyPkcs8 = await IdentityManager.exportPrivateKey(identity.privateKey);
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(record, null, 2), 'utf-8');
    // 私钥材料入文件：权限收紧到仅属主可读写（对齐 ~/.ssh 信任假设）
    await chmod(path, 0o600);
  }

  private assertReady<T>(value: T | null, name: string): T {
    if (!this.initialized || value === null) {
      throw new MebularError(`Mebular 尚未初始化（访问 ${name}）`, ErrorCodes.MEBULAR_NOT_INITIALIZED);
    }
    return value;
  }
}
