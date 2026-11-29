import Constants from 'expo-constants';
import { base64UrlToBytes, bytesToBase64Url, validateTaskSubmit, type AccessRequestPayload, type SecurityTier, type TaskSubmit } from '@mebular/mobile-protocol';

import { verifyAccessRequestSignature } from '../protocol/access';
import {
  createAccessAuthorization,
  type AccessAuthorization,
} from '../protocol/accessAuthorization';
import { ProtocolClient, type ProtocolEvent } from '../protocol/client';
import type { Command } from '../protocol/commands';
import {
  parseMebularLink,
  validateAccessUri,
  validatePairingPayloadLocal,
  validatePairingUri,
} from '../core/links';
import {
  accessRequestView,
  type AccessRequestView,
} from '../core/links';
import { AppError, asAppError } from '../core/errors';
import { initialConnection, reduceConnection } from '../core/connection';
import type { ConnectionSnapshot } from '../core/types';
import type {
  AccessRecord,
  AppSettings,
  DiagnosticSummary,
  NetworkView,
  PairedNetwork,
  PushStatus,
  TaskRecord,
} from '../core/models';
import { uuidv4 } from '../core/ids';
import { EncryptedCache } from '../core/encryptedCache';
import { Outbox } from '../core/outbox';
import { ReplayGuard } from '../core/replay';
import {
  generateTotpSecret,
  totpEnrollment,
  verifyTotp,
  type TotpEnrollment,
} from '../core/totp';
import {
  applyTaskUpdate,
  isTerminal,
  markTaskCancelledLocally,
  markTaskRejected,
  markTaskSent,
} from '../core/taskState';
import { probeControllerHardware, HardwareControllerCrypto, expoRandomSource, type HardwareAvailability } from './hardware';
import { createTransport } from './transport';
import { AsyncKeyValueStore, JsonKeyValueStore, SecureKeyValueStore } from './storage';
import {
  AccessRepository,
  NetworkRepository,
  SettingsRepository,
  TaskRepository,
} from './repositories';
import { registerPushAsync, setPushWakeHandler } from '../push/notifications';
import type { PushToken } from '../core/types';

export interface RuntimeSnapshot {
  settings: AppSettings;
  networks: NetworkView[];
  activeNetworkId?: string;
  activeNetwork?: NetworkView;
  tasks: TaskRecord[];
  access: AccessRecord[];
  connection: ConnectionSnapshot;
  connections: Record<string, ConnectionSnapshot>;
  hardware: HardwareAvailability;
  hardwareError?: string;
  push: PushStatus;
  totpConfigured: boolean;
  /** True when the stored key still asks for biometrics on every signature. */
  biometricKeyProtected: boolean;
  lastError?: AppError;
  ready: boolean;
}

export interface TaskDraft {
  intent: string;
  capability?: string;
  priority?: 'low' | 'normal' | 'high';
  deadline?: number;
}

/**
 * App runtime: owns encrypted storage, the controller identity, protocol client,
 * and the small amount of UI-facing orchestration. No screen touches keys or
 * transports directly.
 */
export class MobileRuntime {
  private readonly clock = { now: () => Date.now() };
  private readonly random = expoRandomSource;
  private readonly listeners = new Set<() => void>();
  private readonly connections: Record<string, ConnectionSnapshot> = {};
  private networkList: PairedNetwork[] = [];
  private taskList: TaskRecord[] = [];
  private accessList: AccessRecord[] = [];
  private settings: AppSettings;
  private pushStatus: PushStatus = { state: 'idle' };
  private lastError: AppError | undefined;
  private pendingTotpSecret: string | undefined;
  private readonly lastSyncWrites: Record<string, number> = {};
  private eventChain: Promise<void> = Promise.resolve();

  private constructor(
    settings: AppSettings,
    private readonly settingsRef: { current: AppSettings },
    private readonly settingsRepo: SettingsRepository,
    private readonly networksRepo: NetworkRepository,
    private readonly taskRepo: TaskRepository,
    private readonly accessRepo: AccessRepository,
    private readonly secrets: SecureKeyValueStore,
    private readonly cache: EncryptedCache,
    private readonly crypto: HardwareControllerCrypto | null,
    private client: ProtocolClient | null,
    private readonly outbox: Outbox<Command>,
    private readonly hardware: HardwareAvailability,
    private readonly hardwareError: string | undefined,
  ) {
    this.settings = settings;
  }

  static async create(): Promise<MobileRuntime> {
    const asyncStore = new AsyncKeyValueStore();
    const secureStore = new SecureKeyValueStore();
    const plainJson = new JsonKeyValueStore(asyncStore);
    const settingsRepo = new SettingsRepository(plainJson);
    const settings = await settingsRepo.load();
    const settingsRef = { current: settings };
    const cacheKey = await loadOrCreateCacheKey(secureStore);
    const cache = new EncryptedCache(secureStore, cacheKey, expoRandomSource, { now: () => Date.now() });
    const networksRepo = new NetworkRepository(cache.asJsonStore());
    const taskRepo = new TaskRepository(cache, () => settingsRef.current.cacheTtlHours);
    const accessRepo = new AccessRepository(cache);
    const hardware = await probeControllerHardware();

    let crypto: HardwareControllerCrypto | null = null;
    let hardwareError: string | undefined;
    try {
      crypto = await HardwareControllerCrypto.create(settings, secureStore);
    } catch (error) {
      hardwareError = asAppError(error).message;
      // The raw native reason stays in logs; screens show localized copy.
      console.warn('[mebular] controller key unavailable:', hardwareError);
    }

    const outbox = new Outbox<Command>(cache.asJsonStore(), 'outbox.commands', { now: () => Date.now() });
    let client: ProtocolClient | null = null;
    if (crypto !== null) {
      client = new ProtocolClient({
        crypto,
        clock: { now: () => Date.now() },
        random: expoRandomSource,
        sequence: { next: (networkId) => networksRepo.nextSequence(networkId) },
        outbox,
        replay: new ReplayGuard(plainJson, 'replay', { now: () => Date.now() }),
        appVersion: appVersion(),
      });
    }

    const runtime = new MobileRuntime(
      settings,
      settingsRef,
      settingsRepo,
      networksRepo,
      taskRepo,
      accessRepo,
      secureStore,
      cache,
      crypto,
      client,
      outbox,
      hardware,
      hardwareError,
    );

    if (client !== null) {
      client.onEvent((event) => runtime.queueProtocolEvent(event));
      client.onConnection((snapshot) => runtime.onConnection(snapshot));
    }

    await runtime.reload();
    setPushWakeHandler((messageId) => runtime.handlePushWake(messageId));

    const active = runtime.activeNetwork();
    if (active !== undefined && client !== null) {
      await runtime.attach(active).catch(() => undefined);
    }
    if (settings.notificationsEnabled) {
      void runtime.ensurePushRegistration().catch(() => undefined);
    }
    await runtime.syncTotpFlag();
    return runtime;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  snapshot(): RuntimeSnapshot {
    const activeId = this.settings.activeNetworkId;
    const active = this.activeNetwork();
    return {
      settings: { ...this.settings },
      networks: this.networkList.map(withNetworkView),
      activeNetworkId: activeId,
      activeNetwork: active === undefined ? undefined : withNetworkView(active),
      tasks: [...this.taskList],
      access: [...this.accessList],
      connection: activeId === undefined ? initialConnection() : this.connections[activeId] ?? initialConnection(),
      connections: { ...this.connections },
      hardware: this.hardware,
      hardwareError: this.hardwareError,
      push: { ...this.pushStatus },
      totpConfigured: this.settings.totpConfigured,
      biometricKeyProtected: this.crypto?.identity.biometricProtected === true,
      lastError: this.lastError,
      ready: true,
    };
  }

  activeNetwork(): PairedNetwork | undefined {
    const activeId = this.settings.activeNetworkId;
    return activeId === undefined
      ? undefined
      : this.networkList.find((network) => network.id === activeId);
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // UI listener failures must not break runtime state.
      }
    }
  }

  private queueProtocolEvent(event: ProtocolEvent): void {
    this.eventChain = this.eventChain
      .then(() => this.applyProtocolEvent(event))
      .catch(() => undefined)
      .then(() => this.emit());
  }

  private onConnection(snapshot: ConnectionSnapshot): void {
    const network = this.client?.network;
    if (network === null || network === undefined) return;
    this.connections[network.id] = snapshot;
    if (snapshot.lastSyncAt !== undefined && snapshot.lastSyncAt > (this.lastSyncWrites[network.id] ?? 0)) {
      this.lastSyncWrites[network.id] = snapshot.lastSyncAt;
      const current = this.networkList.find((item) => item.id === network.id);
      if (current !== undefined) {
        current.lastSyncAt = snapshot.lastSyncAt;
        void this.networksRepo.update(network.id, { lastSyncAt: snapshot.lastSyncAt }).catch(() => undefined);
      }
    }
    this.emit();
  }

  private async reload(): Promise<void> {
    this.networkList = (await this.networksRepo.list()).filter(
      (network) => network.revokedAt === undefined,
    );
    if (
      this.settings.activeNetworkId !== undefined &&
      !this.networkList.some((network) => network.id === this.settings.activeNetworkId)
    ) {
      this.settings = { ...this.settings, activeNetworkId: this.networkList[0]?.id };
      await this.settingsRepo.save(this.settings);
    }
    if (this.settings.activeNetworkId === undefined && this.networkList.length > 0) {
      this.settings = { ...this.settings, activeNetworkId: this.networkList[0]!.id };
      await this.settingsRepo.save(this.settings);
    }
    const activeId = this.settings.activeNetworkId;
    if (activeId !== undefined) {
      this.taskList = await this.taskRepo.list(activeId);
      this.accessList = await this.accessRepo.list(activeId);
      this.connections[activeId] ??= initialConnection();
    } else {
      this.taskList = [];
      this.accessList = [];
    }
    for (const network of this.networkList) {
      this.connections[network.id] ??= initialConnection();
    }
  }

  async setSettings(patch: Partial<AppSettings>): Promise<void> {
    this.settings = {
      ...this.settings,
      ...patch,
      activeNetworkId: patch.activeNetworkId ?? this.settings.activeNetworkId,
    };
    if (this.settings.controllerName.length > 64) {
      this.settings = { ...this.settings, controllerName: this.settings.controllerName.slice(0, 64) };
    }
    this.settingsRef.current = this.settings;
    await this.settingsRepo.save(this.settings);
    await this.reload();
    this.emit();
  }

  async selectNetwork(networkId: string): Promise<void> {
    const network = this.networkList.find((candidate) => candidate.id === networkId);
    if (network === undefined) throw new AppError('NOT_PAIRED', 'Network is not paired');
    if (this.settings.activeNetworkId === networkId) {
      await this.reconnect();
      return;
    }
    this.settings = { ...this.settings, activeNetworkId: networkId };
    this.settingsRef.current = this.settings;
    await this.settingsRepo.save(this.settings);
    await this.reload();
    this.emit();
    if (this.client !== null) {
      this.client.detach();
      await this.attach(network).catch((error) => {
        this.connections[networkId] = reduceConnection(
          this.connections[networkId] ?? initialConnection(),
          { type: 'unreachable', code: asAppError(error).code },
        );
      });
    }
  }

  async reconnect(): Promise<void> {
    const network = this.activeNetwork();
    if (network === undefined) throw new AppError('NOT_PAIRED', 'Pair a network first');
    await this.attach(network);
    await this.reload();
    this.emit();
  }

  async pairWithLink(uri: string): Promise<PairedNetwork> {
    const payload = await validatePairingUri(uri);
    return this.pairWithPayload(payload);
  }

  async pairWithPayload(payload: import('@mebular/mobile-protocol').PairingPayload): Promise<PairedNetwork> {
    if (this.client === null) {
      throw new AppError('KEY_UNAVAILABLE', this.hardwareError ?? 'Hardware-backed keys are unavailable');
    }
    await validatePairingPayloadLocal(payload, Date.now());
    const transport = createTransport(this.transportConfigForPairing(payload));
    let result: Awaited<ReturnType<ProtocolClient['pair']>>;
    try {
      result = await this.client.pair(payload, transport, {
        controllerName: this.settings.controllerName,
      });
    } catch (error) {
      await transport.close().catch(() => undefined);
      throw error;
    }
    await this.networksRepo.upsert(result.network);
    this.settings = { ...this.settings, activeNetworkId: result.network.id };
    this.settingsRef.current = this.settings;
    await this.settingsRepo.save(this.settings);
    await this.reload();
    this.connections[result.network.id] = initialConnection();
    this.emit();
    await this.attach(result.network, result.transport).catch((error) => {
      this.connections[result.network.id] = reduceConnection(
        this.connections[result.network.id] ?? initialConnection(),
        { type: 'unreachable', code: asAppError(error).code },
      );
      this.emit();
    });
    void this.client.refresh().catch(() => undefined);
    return result.network;
  }

  private transportConfigForPairing(
    payload: import('@mebular/mobile-protocol').PairingPayload,
  ): import('../core/types').TransportNetworkConfig {
    const pool = [payload.mas, ...(payload.additionalMas ?? [])];
    const topicTokens: Record<string, string> = {};
    for (const mas of pool) {
      if (mas.topicToken !== undefined) topicTokens[mas.topicId] = mas.topicToken;
    }
    return {
      networkId: payload.network.id,
      controllerId: this.requireClient().identity.controllerId,
      mas: pool,
      relayUrls: [...new Set(pool.flatMap((mas) => mas.relayUrls))],
      topicTokens,
    };
  }

  private async attach(network: PairedNetwork, existingTransport?: import('../core/types').Transport): Promise<void> {
    if (this.client === null) return;
    const transport = existingTransport ?? createTransport(this.client.transportConfig(network));
    try {
      await this.client.attach(network, transport);
      this.connections[network.id] = this.client.connectionSnapshot;
      await this.registerPushWithNetwork().catch(() => undefined);
      this.emit();
    } catch (error) {
      this.connections[network.id] = reduceConnection(
        this.connections[network.id] ?? initialConnection(),
        { type: 'unreachable', code: asAppError(error).code },
      );
      this.emit();
      throw error;
    }
  }

  async refresh(): Promise<void> {
    if (this.client === null) throw new AppError('KEY_UNAVAILABLE', 'Controller keys are unavailable');
    await this.client.refresh();
    await this.client.flush();
    await this.client.pull().catch(() => 0);
    await this.reload();
    this.emit();
  }

  async submitTask(draft: TaskDraft): Promise<TaskRecord> {
    const network = this.requireActiveNetwork();
    const client = this.requireClient();
    const clientRequestId = uuidv4(this.random);
    const submit: TaskSubmit = {
      clientRequestId,
      intent: draft.intent.trim(),
      ...(draft.capability?.trim() ? { capability: draft.capability.trim() } : {}),
      ...(draft.priority !== undefined ? { priority: draft.priority } : {}),
      ...(draft.deadline !== undefined ? { deadline: draft.deadline } : {}),
    };
    validateTaskSubmit(submit);
    const now = Date.now();
    const record: TaskRecord = {
      localId: clientRequestId,
      networkId: network.id,
      clientRequestId,
      intent: submit.intent,
      capability: submit.capability,
      priority: submit.priority,
      deadline: submit.deadline,
      state: 'submitted',
      createdAt: now,
      updatedAt: now,
      pendingSync: true,
    };
    await this.taskRepo.upsert(network.id, record);
    this.taskList = await this.taskRepo.list(network.id);
    this.emit();
    try {
      await client.enqueueTask(network, submit);
    } catch (error) {
      const failed = markTaskRejected(record, asAppError(error).code, Date.now());
      await this.taskRepo.upsert(network.id, failed);
      await this.reload();
      this.emit();
      throw error;
    }
    return record;
  }

  async cancelTask(localId: string): Promise<void> {
    const network = this.requireActiveNetwork();
    const client = this.requireClient();
    const record = this.taskList.find((task) => task.localId === localId);
    if (record === undefined) throw new AppError('NOT_FOUND', 'Task not found');
    if (isTerminal(record.state)) return;
    if (record.taskId === undefined) {
      // A command that has not left the encrypted outbox can be withdrawn
      // locally. Once sent, only the MAS has the authoritative task id; never
      // display a local "cancelled" for a task the network may have accepted.
      const removed = await client.removeQueued(`task:${record.clientRequestId}`).catch(() => false);
      if (!removed) {
        throw new AppError(
          'PENDING_ACCEPTANCE',
          'The task is waiting for network acceptance; cancel once it is accepted',
        );
      }
      await this.taskRepo.upsert(network.id, markTaskCancelledLocally(record, Date.now()));
    } else {
      await client.enqueueCancel(network, record.taskId);
      await this.taskRepo.upsert(network.id, { ...record, pendingSync: true, updatedAt: Date.now() });
    }
    await this.reload();
    this.emit();
  }

  async retryTask(localId: string): Promise<TaskRecord> {
    const network = this.requireActiveNetwork();
    const client = this.requireClient();
    const old = this.taskList.find((task) => task.localId === localId);
    if (old === undefined) throw new AppError('NOT_FOUND', 'Task not found');
    if (old.state !== 'failed' && old.state !== 'cancelled') {
      throw new AppError('BAD_REQUEST', 'Only failed or cancelled tasks can be retried');
    }
    const clientRequestId = uuidv4(this.random);
    const now = Date.now();
    // A retry is a new task. Never carry an expired deadline into it.
    const retryDeadline =
      old.deadline !== undefined && old.deadline > now ? old.deadline : undefined;
    const record: TaskRecord = {
      ...old,
      localId: clientRequestId,
      taskId: undefined,
      clientRequestId,
      state: 'submitted',
      summary: undefined,
      result: undefined,
      artifacts: undefined,
      completedAt: undefined,
      deadline: retryDeadline,
      createdAt: now,
      updatedAt: now,
      pendingSync: true,
      causedBy: old.taskId ?? old.localId,
      errorCode: undefined,
    };
    await this.taskRepo.upsert(network.id, record);
    this.taskList = await this.taskRepo.list(network.id);
    this.emit();
    try {
      if (old.taskId !== undefined && old.deadline === retryDeadline) {
        await client.enqueueRetry(network, old.taskId, clientRequestId);
      } else {
        await client.enqueueTask(network, {
          clientRequestId,
          intent: old.intent,
          ...(old.capability !== undefined ? { capability: old.capability } : {}),
          ...(old.priority !== undefined ? { priority: old.priority } : {}),
          ...(retryDeadline !== undefined ? { deadline: retryDeadline } : {}),
        });
      }
    } catch (error) {
      await this.taskRepo.upsert(
        network.id,
        markTaskRejected(record, asAppError(error).code, Date.now()),
      );
      await this.reload();
      this.emit();
      throw error;
    }
    return record;
  }

  async approveAccess(
    review: AccessRequestView,
    tier: SecurityTier,
    namespace: string,
    totpCode: string | undefined,
    authReason: string,
  ): Promise<AccessRecord> {
    const network = await this.resolveNetwork(review.payload);
    const client = this.requireClient();
    if (review.expiresAt <= Date.now()) throw new AppError('ACCESS_EXPIRED', 'Access request expired');
    if (!verifyAccessRequestSignature(review.payload)) {
      throw new AppError('AUTH_INVALID', 'Requester signature is invalid');
    }
    const authorization = await this.authorize(
      review.payload,
      tier,
      namespace,
      totpCode,
      authReason,
    );
    return this.enqueueAccess(network, review.payload, 'approve', tier, namespace, authorization);
  }

  async denyAccess(review: AccessRequestView, namespace: string): Promise<AccessRecord> {
    const network = await this.resolveNetwork(review.payload);
    const requestId = review.payload.requestId;
    const now = Date.now();
    const record: AccessRecord = {
      requestId,
      networkId: network.id,
      requesterName: review.requesterName,
      fingerprint: review.fingerprint,
      devicePublicKey: review.payload.device.publicKey,
      nonce: review.payload.nonce,
      tier: 'low',
      namespace,
      decision: 'deny',
      state: 'denied',
      createdAt: now,
      updatedAt: now,
      expiresAt: review.expiresAt,
      pendingSync: true,
      request: review.payload,
    };
    await this.accessRepo.upsert(network.id, record);
    this.accessList = await this.accessRepo.list(network.id);
    this.emit();
    const authorization = createAccessAuthorization({
      request: review.payload,
      tier: 'low',
      namespace,
      nonce: bytesToBase64Url(this.random.bytes(16)),
      now: Date.now(),
      methods: { biometric: false, totp: false },
    });
    try {
      await this.requireClient().enqueueAccessDecision(
        network,
        review.payload,
        'deny',
        'low',
        namespace,
        authorization,
      );
    } catch (error) {
      await this.accessRepo.patch(network.id, requestId, {
        state: 'failed',
        pendingSync: false,
        errorCode: asAppError(error).code,
        updatedAt: Date.now(),
      });
      await this.reload();
      this.emit();
      throw error;
    }
    return record;
  }

  private async enqueueAccess(
    network: PairedNetwork,
    request: AccessRequestPayload,
    decision: 'approve' | 'deny',
    tier: SecurityTier,
    namespace: string,
    authorization: AccessAuthorization,
  ): Promise<AccessRecord> {
    const requestId = request.requestId;
    const review = accessRequestView(request);
    const now = Date.now();
    const record: AccessRecord = {
      requestId,
      networkId: network.id,
      requesterName: review.requesterName,
      fingerprint: review.fingerprint,
      devicePublicKey: request.device.publicKey,
      nonce: request.nonce,
      tier,
      namespace,
      decision,
      state: decision === 'approve' ? 'submitted' : 'denied',
      createdAt: now,
      updatedAt: now,
      expiresAt: request.expiresAt,
      pendingSync: true,
      request,
    };
    await this.accessRepo.upsert(network.id, record);
    this.accessList = await this.accessRepo.list(network.id);
    this.emit();
    try {
      await this.requireClient().enqueueAccessDecision(
        network,
        request,
        decision,
        tier,
        namespace,
        authorization,
      );
    } catch (error) {
      await this.accessRepo.patch(network.id, requestId, {
        state: 'failed',
        pendingSync: false,
        errorCode: asAppError(error).code,
        updatedAt: Date.now(),
      });
      await this.reload();
      this.emit();
      throw error;
    }
    return record;
  }

  private async authorize(
    request: AccessRequestPayload,
    tier: SecurityTier,
    namespace: string,
    totpCode: string | undefined,
    reason: string,
  ): Promise<AccessAuthorization> {
    const crypto = this.requireCrypto();
    let totpVerified = false;
    if (tier === 'high') {
      const secret = await this.secrets.get('mebular.totp.secret');
      if (secret === null) throw new AppError('TOTP_REQUIRED', 'TOTP is not configured');
      if (totpCode === undefined || totpCode.trim().length === 0) {
        throw new AppError('TOTP_REQUIRED', 'A TOTP code is required');
      }
      if (!verifyTotp(secret, totpCode, Date.now())) {
        throw new AppError('TOTP_INVALID', 'The TOTP code is invalid');
      }
      totpVerified = true;
    }
    const needsBiometric = tier !== 'low' || this.settings.biometricApprovals;
    let biometricVerified = false;
    if (needsBiometric) {
      if (crypto.identity.biometricProtected) {
        // The hardware key itself is biometric-gated; the subsequent ECDSA
        // signature cannot exist without the platform check succeeding.
        biometricVerified = true;
      } else {
        if (!this.hardware.biometricAvailable) {
          throw new AppError('BIOMETRIC_UNAVAILABLE', 'Biometric authentication is not available');
        }
        const ok = await crypto.authenticate(reason);
        if (!ok) throw new AppError('BIOMETRIC_FAILED', 'Biometric authentication failed');
        biometricVerified = true;
      }
    }
    return createAccessAuthorization({
      request,
      tier,
      namespace,
      nonce: bytesToBase64Url(this.random.bytes(16)),
      now: Date.now(),
      methods: { biometric: biometricVerified, totp: totpVerified },
    });
  }

  private async resolveNetwork(request: AccessRequestPayload): Promise<PairedNetwork> {
    const hint = request.networkHint?.id;
    if (hint !== undefined && hint !== '') {
      const target = this.networkList.find((network) => network.id === hint);
      if (target === undefined) {
        throw new AppError('NOT_PAIRED', 'This access request is for an unpaired network');
      }
      if (this.settings.activeNetworkId !== target.id) {
        await this.selectNetwork(target.id);
      }
      return target;
    }
    return this.requireActiveNetwork();
  }

  async reviewAccessLink(uri: string): Promise<AccessRequestView> {
    const payload = await validateAccessUri(uri);
    return accessRequestView(payload);
  }

  async reviewPairingLink(uri: string): Promise<import('@mebular/mobile-protocol').PairingPayload> {
    return validatePairingUri(uri);
  }

  async reviewAnyLink(uri: string) {
    return parseMebularLink(uri);
  }

  async beginTotpEnrollment(): Promise<TotpEnrollment> {
    const bytes = this.random.bytes(20);
    const secret = generateTotpSecret(bytes);
    this.pendingTotpSecret = secret;
    return totpEnrollment(secret, this.settings.controllerName || 'This phone');
  }

  async confirmTotpEnrollment(code: string): Promise<void> {
    if (this.pendingTotpSecret === undefined) {
      throw new AppError('TOTP_REQUIRED', 'No TOTP enrollment is in progress');
    }
    if (!verifyTotp(this.pendingTotpSecret, code, Date.now())) {
      throw new AppError('TOTP_INVALID', 'The TOTP code is invalid');
    }
    await this.secrets.set('mebular.totp.secret', this.pendingTotpSecret);
    this.pendingTotpSecret = undefined;
    this.settings = { ...this.settings, totpConfigured: true };
    this.settingsRef.current = this.settings;
    await this.settingsRepo.save(this.settings);
    this.emit();
  }

  cancelTotpEnrollment(): void {
    this.pendingTotpSecret = undefined;
  }

  async disableTotp(): Promise<void> {
    await this.secrets.remove('mebular.totp.secret');
    this.settings = { ...this.settings, totpConfigured: false };
    this.settingsRef.current = this.settings;
    await this.settingsRepo.save(this.settings);
    this.emit();
  }

  private async syncTotpFlag(): Promise<void> {
    const secret = await this.secrets.get('mebular.totp.secret');
    const configured = secret !== null;
    if (this.settings.totpConfigured !== configured) {
      this.settings = { ...this.settings, totpConfigured: configured };
      this.settingsRef.current = this.settings;
      await this.settingsRepo.save(this.settings);
    }
  }

  async setNotificationsEnabled(enabled: boolean): Promise<void> {
    this.settings = { ...this.settings, notificationsEnabled: enabled };
    this.settingsRef.current = this.settings;
    await this.settingsRepo.save(this.settings);
    if (enabled) {
      try {
        await this.ensurePushRegistration();
      } catch (error) {
        this.settings = { ...this.settings, notificationsEnabled: false };
        this.settingsRef.current = this.settings;
        await this.settingsRepo.save(this.settings);
        await this.secrets.remove('mebular.push.token');
        this.emit();
        throw error;
      }
    } else {
      this.pushStatus = { state: 'idle' };
      await this.secrets.remove('mebular.push.token');
      this.emit();
    }
  }

  async ensurePushRegistration(): Promise<void> {
    if (!this.settings.notificationsEnabled) return;
    this.pushStatus = { state: 'requesting' };
    this.emit();
    try {
      const token = await registerPushAsync();
      await this.secrets.set('mebular.push.token', JSON.stringify(token));
      this.pushStatus = {
        state: 'registered',
        platform: token.platform,
        tokenKind: token.kind,
      };
      await this.registerPushWithNetwork().catch(() => {
        this.pushStatus = {
          state: 'pending-network',
          platform: token.platform,
          tokenKind: token.kind,
          message: 'Registered with the OS; network registration is pending',
        };
      });
      this.emit();
    } catch (error) {
      const appError = asAppError(error);
      this.pushStatus = {
        state: appError.code === 'PUSH_DENIED' ? 'denied' : 'error',
        message: appError.message,
      };
      this.emit();
      throw error;
    }
  }

  private async registerPushWithNetwork(): Promise<void> {
    if (this.client === null) throw new AppError('KEY_UNAVAILABLE', 'Controller is not available');
    const raw = await this.secrets.get('mebular.push.token');
    if (raw === null) return;
    let token: PushToken;
    try {
      token = JSON.parse(raw) as PushToken;
    } catch {
      return;
    }
    await this.client.registerPushToken(token);
    this.pushStatus = {
      state: 'registered',
      platform: token.platform,
      tokenKind: token.kind,
    };
    this.emit();
  }

  async handlePushWake(_messageId: string): Promise<void> {
    if (this.client === null) return;
    try {
      await this.client.pull();
      await this.client.refresh();
      await this.reload();
      this.emit();
    } catch {
      // Generic pushes are best-effort; the next foreground refresh retries.
    }
  }

  async revokeActiveController(): Promise<void> {
    const network = this.requireActiveNetwork();
    this.client?.detach();
    await this.client?.removeNetworkQueue(network.id).catch(() => undefined);
    await this.networksRepo.remove(network.id);
    await this.taskRepo.clear(network.id);
    await this.accessRepo.clear(network.id);
    const remaining = this.networkList.filter((candidate) => candidate.id !== network.id);
    this.settings = {
      ...this.settings,
      activeNetworkId: remaining[0]?.id,
      ...(remaining.length === 0
        ? { notificationsEnabled: false }
        : {}),
    };
    this.settingsRef.current = this.settings;
    await this.settingsRepo.save(this.settings);
    if (remaining.length === 0) {
      await this.secrets.remove('mebular.push.token');
      this.pushStatus = { state: 'idle' };
    }
    await this.reload();
    this.emit();
    if (remaining.length > 0) {
      await this.attach(remaining[0]!).catch(() => undefined);
    }
  }

  async clearCachedContent(): Promise<void> {
    const active = this.activeNetwork();
    if (active !== undefined) {
      await this.taskRepo.clearResults(active.id);
      await this.accessRepo.clear(active.id);
    }
    await this.reload();
    this.emit();
  }

  diagnostics(): DiagnosticSummary {
    const config = Constants.expoConfig;
    return {
      appVersion: config?.version ?? '0.4.0',
      buildNumber:
        config?.ios?.buildNumber ??
        (config?.android?.versionCode !== undefined ? String(config.android.versionCode) : '1'),
      protocolVersion: 1,
      coreCompatibility: String(config?.extra?.coreCompatibility ?? '>=0.4.0 <0.5.0'),
      hardwareKeyAvailable: this.crypto !== null,
      hardwareKeyMessage: this.hardwareError,
      biometricAvailable: this.hardware.biometricAvailable,
      totpConfigured: this.settings.totpConfigured,
      push: { ...this.pushStatus },
    };
  }

  dismissError(): void {
    this.lastError = undefined;
    this.emit();
  }

  private async applyProtocolEvent(event: ProtocolEvent): Promise<void> {
    const network = this.client?.network;
    if (network === null || network === undefined) return;
    switch (event.type) {
      case 'task.accepted':
        await this.taskRepo.applyAccepted(network.id, event.accepted);
        break;
      case 'task.update':
        await this.taskRepo.applyUpdate(network.id, event.update);
        break;
      case 'task.result':
        await this.taskRepo.applyResult(network.id, event.result);
        break;
      case 'task.list':
        await this.mergeTaskList(network.id, event.items);
        break;
      case 'access.status':
        await this.accessRepo.applyStatus(network.id, event.status);
        break;
      case 'access.list':
        for (const status of event.statuses) {
          await this.accessRepo.applyStatus(network.id, status);
        }
        break;
      case 'error':
        this.lastError = event.error;
        await this.applyErrorDetails(network.id, event.error);
        break;
      case 'queued':
        await this.applyQueued(network.id, event.command);
        break;
      case 'sent':
        await this.applySent(network.id, event.command);
        break;
      case 'failed':
        this.lastError = event.error;
        await this.applyFailed(network.id, event.command, event.error);
        break;
      case 'session':
      case 'network.announce':
      case 'pulled':
        break;
      default:
        break;
    }
    this.taskList = await this.taskRepo.list(network.id);
    this.accessList = await this.accessRepo.list(network.id);
  }

  private async applyErrorDetails(networkId: string, error: AppError): Promise<void> {
    const details = error.details;
    if (details === undefined) return;
    const clientRequestId = details.clientRequestId;
    if (typeof clientRequestId === 'string') {
      const tasks = await this.taskRepo.list(networkId);
      const task = tasks.find((item) => item.clientRequestId === clientRequestId);
      if (task !== undefined) {
        await this.taskRepo.upsert(networkId, markTaskRejected(task, error.code, Date.now()));
        return;
      }
    }
    const requestId = details.requestId;
    if (typeof requestId === 'string') {
      await this.accessRepo.patch(networkId, requestId, {
        state: 'failed',
        pendingSync: false,
        errorCode: error.code,
        updatedAt: Date.now(),
      });
    }
  }

  private async mergeTaskList(networkId: string, items: import('@mebular/mobile-protocol').TaskListItem[]): Promise<void> {
    let tasks = await this.taskRepo.list(networkId);
    for (const item of items) {
      const index = tasks.findIndex(
        (task) => task.taskId === item.taskId || task.clientRequestId === item.clientRequestId,
      );
      if (index < 0) {
        tasks.push({
          localId: item.taskId,
          networkId,
          clientRequestId: item.clientRequestId,
          taskId: item.taskId,
          intent: item.intent,
          state: item.state,
          createdAt: item.updatedAt,
          updatedAt: item.updatedAt,
          pendingSync: false,
        });
      } else {
        tasks[index] = applyTaskUpdate(tasks[index]!, {
          taskId: item.taskId,
          state: item.state,
          summary: tasks[index]!.summary,
          updatedAt: item.updatedAt,
        });
      }
    }
    await this.taskRepo.save(networkId, tasks);
  }

  private async applyQueued(networkId: string, command: import('../protocol/commands').Command): Promise<void> {
    if (command.type === 'task.submit') {
      const task = this.taskList.find((item) => item.clientRequestId === command.submit.clientRequestId);
      if (task !== undefined) {
        await this.taskRepo.upsert(networkId, { ...task, pendingSync: true });
      }
    } else if (command.type === 'task.cancel') {
      // The task list is refreshed after the switch.
    } else if (command.type === 'task.retry') {
      const task = this.taskList.find((item) => item.clientRequestId === command.clientRequestId);
      if (task !== undefined) await this.taskRepo.upsert(networkId, { ...task, pendingSync: true });
    } else if (command.type === 'access.request') {
      await this.accessRepo.patch(networkId, command.requestId, {
        state: command.approval.decision === 'deny' ? 'denied' : 'submitted',
        pendingSync: true,
        approval: command.approval,
        updatedAt: Date.now(),
      });
    }
  }

  private async applySent(networkId: string, command: import('../protocol/commands').Command): Promise<void> {
    if (command.type === 'task.submit') {
      const task = this.taskList.find((item) => item.clientRequestId === command.submit.clientRequestId);
      if (task !== undefined) await this.taskRepo.upsert(networkId, markTaskSent(task, Date.now()));
    } else if (command.type === 'task.cancel' || command.type === 'task.retry') {
      const task =
        command.type === 'task.retry'
          ? this.taskList.find((item) => item.clientRequestId === command.clientRequestId)
          : undefined;
      if (task !== undefined) {
        await this.taskRepo.upsert(networkId, markTaskSent(task, Date.now()));
      } else {
        const current = await this.taskRepo.list(networkId);
        const changed = current.map((item) =>
          command.type === 'task.cancel' && item.taskId === command.taskId
            ? { ...item, pendingSync: false, updatedAt: Date.now() }
            : item,
        );
        await this.taskRepo.save(networkId, changed);
      }
    } else if (command.type === 'access.request') {
      await this.accessRepo.patch(networkId, command.requestId, {
        state: command.approval.decision === 'deny' ? 'denied' : 'submitted',
        pendingSync: false,
        approval: command.approval,
        updatedAt: Date.now(),
      });
    }
  }

  private async applyFailed(
    networkId: string,
    command: import('../protocol/commands').Command,
    error: AppError,
  ): Promise<void> {
    if (command.type === 'task.submit') {
      const task = this.taskList.find((item) => item.clientRequestId === command.submit.clientRequestId);
      if (task !== undefined) {
        await this.taskRepo.upsert(networkId, markTaskRejected(task, error.code, Date.now()));
      }
    } else if (command.type === 'task.retry') {
      const task = this.taskList.find((item) => item.clientRequestId === command.clientRequestId);
      if (task !== undefined) {
        await this.taskRepo.upsert(networkId, markTaskRejected(task, error.code, Date.now()));
      }
    } else if (command.type === 'task.cancel') {
      const tasks = await this.taskRepo.list(networkId);
      await this.taskRepo.save(
        networkId,
        tasks.map((task) =>
          task.taskId === command.taskId
            ? { ...task, pendingSync: false, errorCode: error.code, updatedAt: Date.now() }
            : task,
        ),
      );
    } else if (command.type === 'access.request') {
      await this.accessRepo.patch(networkId, command.requestId, {
        state: 'failed',
        pendingSync: false,
        errorCode: error.code,
        updatedAt: Date.now(),
      });
    }
  }

  private requireActiveNetwork(): PairedNetwork {
    const network = this.activeNetwork();
    if (network === undefined) throw new AppError('NOT_PAIRED', 'Pair a network first');
    return network;
  }

  private requireClient(): ProtocolClient {
    if (this.client === null) {
      throw new AppError('KEY_UNAVAILABLE', this.hardwareError ?? 'Controller keys are unavailable');
    }
    return this.client;
  }

  private requireCrypto(): HardwareControllerCrypto {
    if (this.crypto === null) {
      throw new AppError('KEY_UNAVAILABLE', this.hardwareError ?? 'Controller keys are unavailable');
    }
    return this.crypto;
  }
}

function withNetworkView(network: PairedNetwork): NetworkView {
  return {
    id: network.id,
    name: network.name,
    fingerprint: network.fingerprint,
    masterPublicKey: network.masterPublicKey,
    grant: network.grant,
    pairedAt: network.pairedAt,
    ...(network.lastSyncAt !== undefined ? { lastSyncAt: network.lastSyncAt } : {}),
  };
}

async function loadOrCreateCacheKey(secrets: SecureKeyValueStore): Promise<Uint8Array> {
  const existing = await secrets.get('mebular.cache.key');
  if (existing !== null) {
    try {
      const bytes = base64UrlToBytes(existing);
      if (bytes.length === 32) return bytes;
    } catch {
      // Regenerate below; the old cache is unreadable.
    }
  }
  const key = expoRandomSource.bytes(32);
  await secrets.set('mebular.cache.key', bytesToBase64Url(key));
  return key;
}

function appVersion(): string {
  return Constants.expoConfig?.version ?? '0.4.0';
}
