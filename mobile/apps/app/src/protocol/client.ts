import {
  grantHasScope,
  tierAtMost,
  validateTaskSubmit,
  type AccessListResponse,
  type AccessRequestPayload,
  type AccessStatus,
  type ControllerGrant,
  type ControllerScope,
  type Envelope,
  type EnvelopeKind,
  type PairingMasRef,
  type PairingPayload,
  type PairRequest,
  type PartyRef,
  type SecurityTier,
  type SessionHello,
  type TaskAccepted,
  type TaskListResponse,
  type TaskListItem,
  type TaskResult,
  type TaskSubmit,
  type TaskUpdate,
} from '@mebular/mobile-protocol';

import { buildAccessApproval, verifyAccessRequestSignature } from './access';
import type { AccessAuthorization } from './accessAuthorization';
import { commandKey, commandKind, commandPayload, type Command } from './commands';
import { buildControllerProof } from './controllerProof';
import { openEnvelope, sealEnvelope, validateEnvelopeShape } from './envelope';
import { grantFailureCode, grantFailureMessage, verifyGrant } from './grant';
import {
  parseAccessList,
  parseAccessStatus,
  parseErrorPayload,
  parsePairResponse,
  parseSessionHello,
  parseTaskAccepted,
  parseTaskList,
  parseTaskResult,
  parseTaskUpdate,
} from './schemas';
import { AppError, asAppError, mapWireError } from '../core/errors';
import { initialConnection, reduceConnection } from '../core/connection';
import { networkFingerprint, normalizeFingerprint } from '../core/hash';
import { validatePairingPayloadLocal } from '../core/links';
import { uuidv4 } from '../core/ids';
import type {
  ConnectionSnapshot,
  ControllerCrypto,
  Clock,
  RandomSource,
  Transport,
  TransportNetworkConfig,
} from '../core/types';
import type { PairedNetwork } from '../core/models';
import type { Outbox } from '../core/outbox';
import type { ReplayGuard } from '../core/replay';

export interface SequenceAllocator {
  next(networkId: string): Promise<number>;
}

export interface PairingResult {
  network: PairedNetwork;
  transport: Transport;
}

export type ProtocolEvent =
  | { type: 'task.accepted'; accepted: TaskAccepted }
  | { type: 'task.update'; update: TaskUpdate }
  | { type: 'task.result'; result: TaskResult }
  | { type: 'task.list'; items: TaskListItem[] }
  | { type: 'access.status'; status: AccessStatus }
  | { type: 'access.list'; statuses: AccessStatus[] }
  | { type: 'error'; error: AppError; envelope?: Envelope }
  | { type: 'session'; hello: SessionHello }
  | { type: 'network.announce'; id: string }
  | { type: 'queued'; command: Command }
  | { type: 'sent'; command: Command }
  | { type: 'failed'; command: Command; error: AppError }
  | { type: 'pulled'; count: number };

export interface ProtocolClientDependencies {
  crypto: ControllerCrypto;
  clock: Clock;
  random: RandomSource;
  sequence: SequenceAllocator;
  outbox: Outbox<Command>;
  replay: ReplayGuard;
  appVersion: string;
}

export interface PairOptions {
  controllerName?: string;
  timeoutMs?: number;
}

export interface AccessDecisionResult {
  requestId: string;
  approvalSignature: string;
}

const REQUIRED_SERVER_CAPABILITIES = ['access.request.v1', 'task.submit.v1', 'task.read.v1'];
// Approval.ts is checked within ±60s by the MAS. Do not carry a signed approval
// past that window in the offline queue.
const APPROVAL_QUEUE_TTL_MS = 45_000;

interface ActiveBinding {
  network: PairedNetwork;
  transport: Transport;
  masPool: PairingMasRef[];
  unsubscribes: Array<() => void>;
}

/**
 * App-side protocol client. It owns envelope construction, strict validation,
 * queueing, replay handling, and the connection state machine. Concrete
 * transports implement the shared protocol ClientTransport contract and are
 * injected by E4; no transport detail reaches the UI.
 */
export class ProtocolClient {
  private readonly listeners = new Set<(event: ProtocolEvent) => void>();
  private readonly connectionListeners = new Set<(snapshot: ConnectionSnapshot) => void>();
  private binding: ActiveBinding | null = null;
  private connection: ConnectionSnapshot = initialConnection();
  private pairingSequence = 0;
  private flushing = false;

  constructor(private readonly deps: ProtocolClientDependencies) {}

  get identity() {
    return this.deps.crypto.identity;
  }

  get network(): PairedNetwork | null {
    return this.binding?.network ?? null;
  }

  get connectionSnapshot(): ConnectionSnapshot {
    return this.connection;
  }

  onEvent(listener: (event: ProtocolEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onConnection(listener: (snapshot: ConnectionSnapshot) => void): () => void {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  }

  private emit(event: ProtocolEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Listener failures never break protocol processing.
      }
    }
  }

  private emitConnection(snapshot: ConnectionSnapshot): void {
    this.connection = snapshot;
    for (const listener of this.connectionListeners) {
      try {
        listener(snapshot);
      } catch {
        // ignore UI listener failures
      }
    }
  }

  private updateConnection(event: Parameters<typeof reduceConnection>[1]): void {
    this.emitConnection(reduceConnection(this.connection, event));
  }

  private masPool(payload: PairingPayload): PairingMasRef[] {
    return [payload.mas, ...(payload.additionalMas ?? [])];
  }

  async pair(
    payload: PairingPayload,
    transport: Transport,
    options: PairOptions = {},
  ): Promise<PairingResult> {
    await validatePairingPayloadLocal(payload, this.deps.clock.now());
    const identity = this.deps.crypto.identity;
    const timeoutMs = options.timeoutMs ?? 30_000;
    const controller = {
      id: identity.controllerId,
      signPublicKey: identity.signPublicKey,
      encPublicKey: identity.encPublicKey,
    };
    const requestBase: Omit<PairRequest, 'controllerProof'> = {
      sessionId: payload.session.id,
      secret: payload.session.secret,
      networkId: payload.network.id,
      masId: payload.mas.id,
      controller: {
        ...controller,
        platform: identity.platform,
        name: (options.controllerName?.trim() || identity.name).slice(0, 64),
        appVersion: this.deps.appVersion,
        protocolVersion: 1,
      },
    };
    const controllerProof = await buildControllerProof(requestBase, (data) =>
      this.deps.crypto.sign(data, 'Pair this network'),
    );
    const request: PairRequest = { ...requestBase, controllerProof };

    let unsubscribe: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let resolveResponse: (value: { envelope: Envelope; payload: unknown }) => void;
    let rejectResponse: (error: unknown) => void;
    const response = new Promise<{ envelope: Envelope; payload: unknown }>((resolve, reject) => {
      resolveResponse = resolve;
      rejectResponse = reject;
    });
    const finish = (error: unknown, value?: { envelope: Envelope; payload: unknown }) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe?.();
      if (error !== null) rejectResponse(error);
      else if (value !== undefined) resolveResponse(value);
      else rejectResponse(new AppError('UNKNOWN', 'Pairing failed'));
    };
    const seen = new Set<string>();

    try {
      unsubscribe = await transport.subscribe(payload.mas.topicId, async (envelope) => {
        if (settled) return;
        if (envelope?.from?.id !== payload.mas.id) return;
        if (envelope.kind !== 'pair.response' && envelope.kind !== 'error') return;
        try {
          const opened = await openEnvelope(envelope, {
            recipientParty: this.controllerParty(),
            networkId: payload.network.id,
            ecdh: { ecdh: (peer) => this.deps.crypto.ecdh(peer, 'Pair this network') },
            clock: this.deps.clock,
            seenNonces: seen,
            verifySender: (candidate) =>
              candidate.from.role === 'mas' &&
              candidate.from.id === payload.mas.id &&
              candidate.from.signPublicKey === payload.mas.signPublicKey,
          });
          if (envelope.kind === 'error') {
            finish(mapWireError(parseErrorPayload(opened.payload)));
            return;
          }
          finish(null, opened);
        } catch (error) {
          const appError = asAppError(error);
          if (appError.code === 'AUTH_INVALID' || appError.code === 'REPLAY' || appError.code === 'CLOCK_SKEW') {
            finish(appError);
          }
        }
      });

      timer = setTimeout(() => {
        finish(new AppError('TIMEOUT', 'Pairing response timed out', { retryable: true }));
      }, timeoutMs);

      this.pairingSequence += 1;
      const envelope = await sealEnvelope({
        kind: 'pair.request',
        from: this.controllerParty(),
        to: this.masParty(payload.mas),
        payload: request,
        networkId: payload.network.id,
        signer: {
          publicKey: identity.signPublicKey,
          sign: (data) => this.deps.crypto.sign(data, 'Pair this network'),
        },
        clock: this.deps.clock,
        random: this.deps.random,
        seq: this.pairingSequence,
      });
      await transport.publish(payload.mas.topicId, envelope);

      const opened = await response;
      const parsed = parsePairResponse(opened.payload);
      if (parsed.sessionId !== payload.session.id) {
        throw new AppError('GRANT_INVALID', 'Pairing response session does not match');
      }
      await this.verifyPairGrant(parsed.grant, payload);
      if (
        normalizeFingerprint(payload.network.fingerprint) !==
        normalizeFingerprint(networkFingerprint(payload.network.id))
      ) {
        throw new AppError('INVALID_LINK', 'Network fingerprint does not match the network id');
      }

      return {
        network: {
          id: payload.network.id,
          name: payload.network.name,
          fingerprint: payload.network.fingerprint,
          masterPublicKey: payload.network.masterPublicKey,
          mas: payload.mas,
          additionalMas: payload.additionalMas ?? [],
          grant: parsed.grant,
          pairedAt: this.deps.clock.now(),
          outboundSeq: Math.max(2, this.pairingSequence + 1),
        },
        transport,
      };
    } catch (error) {
      finish(error);
      throw asAppError(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe?.();
    }
  }

  private async verifyPairGrant(grant: ControllerGrant, payload: PairingPayload): Promise<void> {
    const identity = this.deps.crypto.identity;
    const result = await verifyGrant(grant, {
      masterPublicKey: payload.network.masterPublicKey,
      now: this.deps.clock.now(),
    });
    if (!result.ok) {
      throw new AppError(grantFailureCode(result.reason), grantFailureMessage(result.reason));
    }
    if (grant.network.id !== payload.network.id) {
      throw new AppError('GRANT_INVALID', 'Grant is for a different network');
    }
    if (
      grant.subject.signPublicKey !== identity.signPublicKey ||
      grant.subject.encPublicKey !== identity.encPublicKey
    ) {
      throw new AppError('GRANT_INVALID', 'Grant is bound to a different controller key');
    }
    if (grant.subject.id !== identity.controllerId) {
      throw new AppError('GRANT_INVALID', 'Grant subject does not match this controller');
    }
    if (!Array.isArray(grant.scope) || grant.scope.length === 0) {
      throw new AppError('GRANT_INVALID', 'Grant has no capabilities');
    }
  }

  transportConfig(network: PairedNetwork): TransportNetworkConfig {
    const pool = this.bindingMasPool(network);
    const relayUrls = [...new Set(pool.flatMap((mas) => mas.relayUrls))];
    const topicTokens: Record<string, string> = {};
    for (const mas of pool) {
      if (mas.topicToken !== undefined) topicTokens[mas.topicId] = mas.topicToken;
    }
    return {
      networkId: network.id,
      controllerId: this.identity.controllerId,
      mas: pool,
      relayUrls,
      topicTokens,
    };
  }

  bindingMasPool(network: PairedNetwork): PairingMasRef[] {
    return [network.mas, ...network.additionalMas];
  }

  async attach(network: PairedNetwork, transport: Transport): Promise<void> {
    this.detach();
    const masPool = this.bindingMasPool(network);
    const binding: ActiveBinding = { network, transport, masPool, unsubscribes: [] };
    this.binding = binding;
    this.updateConnection({ type: 'connect' });

    for (const mas of masPool) {
      try {
        const off = await transport.subscribe(mas.topicId, (envelope) => this.receive(envelope));
        binding.unsubscribes.push(off);
      } catch {
        // Try the next pinned service.
      }
    }
    if (binding.unsubscribes.length === 0) {
      this.updateConnection({ type: 'unreachable', code: 'TRANSPORT_UNAVAILABLE' });
      throw new AppError('TRANSPORT_UNAVAILABLE', 'Could not subscribe to the network');
    }

    try {
      const health = await transport.health();
      if (health === 'healthy') {
        this.updateConnection({ type: 'connected', at: this.deps.clock.now() });
      } else if (health === 'degraded') {
        this.updateConnection({ type: 'degraded' });
      } else {
        this.updateConnection({ type: 'unreachable' });
      }
    } catch {
      this.updateConnection({ type: 'degraded' });
    }

    try {
      await this.sendHello(network);
      this.updateConnection({ type: 'synced', at: this.deps.clock.now() });
    } catch (error) {
      this.updateConnection({ type: 'degraded', code: asAppError(error).code });
    }
    void this.flush().catch(() => undefined);
  }

  detach(): void {
    const binding = this.binding;
    this.binding = null;
    if (binding !== null) {
      for (const unsubscribe of binding.unsubscribes) {
        try {
          unsubscribe();
        } catch {
          // best effort
        }
      }
      void binding.transport.close().catch(() => undefined);
    }
  }

  private controllerParty(): PartyRef {
    const identity = this.deps.crypto.identity;
    return {
      role: 'controller',
      id: identity.controllerId,
      signPublicKey: identity.signPublicKey,
      encPublicKey: identity.encPublicKey,
    };
  }

  private masParty(mas: PairingMasRef): PartyRef {
    return {
      role: 'mas',
      id: mas.id,
      signPublicKey: mas.signPublicKey,
      encPublicKey: mas.encPublicKey,
    };
  }

  private async publishToPool(
    binding: ActiveBinding,
    kind: EnvelopeKind,
    payload: unknown,
    options: { withGrant: boolean },
  ): Promise<Envelope> {
    let lastError: AppError | null = null;
    for (const mas of binding.masPool) {
      let seq: number;
      try {
        seq = await this.deps.sequence.next(binding.network.id);
      } catch (error) {
        throw new AppError('NETWORK_UNREACHABLE', 'Could not allocate an outbound sequence', {
          retryable: true,
          cause: error,
        });
      }
      try {
        const envelope = await sealEnvelope({
          kind,
          from: this.controllerParty(),
          to: this.masParty(mas),
          payload,
          networkId: binding.network.id,
          signer: {
            publicKey: this.identity.signPublicKey,
            sign: (data) => this.deps.crypto.sign(data, 'Authorize a network action'),
          },
          clock: this.deps.clock,
          random: this.deps.random,
          seq,
          ...(options.withGrant ? { auth: { grant: binding.network.grant } } : {}),
        });
        await binding.transport.publish(mas.topicId, envelope);
        this.updateConnection({ type: 'synced', at: this.deps.clock.now() });
        return envelope;
      } catch (error) {
        lastError = asAppError(error);
      }
    }
    this.updateConnection({ type: 'unreachable', code: lastError?.code ?? 'NETWORK_UNREACHABLE' });
    throw lastError ?? new AppError('NETWORK_UNREACHABLE', 'Network unreachable');
  }

  private async sendHello(network: PairedNetwork): Promise<void> {
    const binding = this.requireBinding();
    const payload: SessionHello = {
      protocolVersion: 1,
      appVersion: this.deps.appVersion,
      platform: this.identity.platform,
      capabilities: ['access.request.v1', 'task.submit.v1', 'task.read.v1'],
      networkId: network.id,
      sentAt: this.deps.clock.now(),
    };
    await this.publishToPool(binding, 'session.hello', payload, { withGrant: true });
  }

  async refresh(): Promise<void> {
    const binding = this.requireBinding();
    const network = binding.network;
    this.ensureGrant(network);
    if (grantHasScope(network.grant, 'task.read')) {
      await this.publishToPool(binding, 'task.list', {}, { withGrant: true });
    }
    if (grantHasScope(network.grant, 'access.approve')) {
      await this.publishToPool(binding, 'access.list', {}, { withGrant: true });
    }
    this.updateConnection({ type: 'synced', at: this.deps.clock.now() });
  }

  async pull(): Promise<number> {
    const binding = this.requireBinding();
    let count = 0;
    for (const mas of binding.masPool) {
      if (binding.transport.pull === undefined) break;
      const envelopes = await binding.transport.pull(mas.topicId);
      for (const envelope of envelopes) {
        await this.receive(envelope);
        count += 1;
      }
    }
    this.emit({ type: 'pulled', count });
    if (count > 0) this.updateConnection({ type: 'synced', at: this.deps.clock.now() });
    return count;
  }

  async enqueueAccessDecision(
    network: PairedNetwork,
    request: AccessRequestPayload,
    decision: 'approve' | 'deny',
    tier: SecurityTier,
    namespace: string,
    authorization: AccessAuthorization,
  ): Promise<AccessDecisionResult> {
    this.ensureGrant(network, 'access.approve', tier);
    if (!verifyAccessRequestSignature(request)) {
      throw new AppError('AUTH_INVALID', 'Requester signature is invalid');
    }
    if (request.expiresAt <= this.deps.clock.now()) {
      throw new AppError('ACCESS_EXPIRED', 'Access request expired');
    }
    const approval = await buildAccessApproval({
      request,
      grantId: network.grant.grantId,
      decision,
      tier,
      namespace,
      now: this.deps.clock.now(),
      authorization,
      sign: (data) =>
        this.deps.crypto.sign(data, decision === 'approve' ? 'Approve access' : 'Deny access'),
    });
    if (request.expiresAt <= this.deps.clock.now()) {
      throw new AppError('ACCESS_EXPIRED', 'Access request expired before approval was signed');
    }
    const command: Command = {
      type: 'access.request',
      request,
      approval,
      requestId: request.requestId,
      expiresAt: request.expiresAt,
    };
    const queuedAt = this.deps.clock.now();
    await this.deps.outbox.add({
      key: commandKey(command),
      networkId: network.id,
      payload: command,
      createdAt: queuedAt,
      expiresAt: Math.min(request.expiresAt, queuedAt + APPROVAL_QUEUE_TTL_MS),
    });
    this.emit({ type: 'queued', command });
    void this.flush().catch(() => undefined);
    return { requestId: request.requestId, approvalSignature: approval.signature };
  }

  async enqueueTask(network: PairedNetwork, submit: TaskSubmit): Promise<{ clientRequestId: string }> {
    validateTaskSubmit(submit);
    this.ensureGrant(network, 'task.submit');
    const command: Command = { type: 'task.submit', submit };
    await this.deps.outbox.add({
      key: commandKey(command),
      networkId: network.id,
      payload: command,
      createdAt: this.deps.clock.now(),
      expiresAt: this.deps.clock.now() + 24 * 60 * 60_000,
    });
    this.emit({ type: 'queued', command });
    void this.flush().catch(() => undefined);
    return { clientRequestId: submit.clientRequestId };
  }

  async enqueueCancel(network: PairedNetwork, taskId: string): Promise<void> {
    this.ensureGrant(network, 'task.submit');
    const command: Command = { type: 'task.cancel', taskId };
    await this.deps.outbox.add({
      key: commandKey(command),
      networkId: network.id,
      payload: command,
      createdAt: this.deps.clock.now(),
      expiresAt: this.deps.clock.now() + 24 * 60 * 60_000,
    });
    this.emit({ type: 'queued', command });
    void this.flush().catch(() => undefined);
  }

  async enqueueRetry(network: PairedNetwork, taskId: string, clientRequestId: string): Promise<void> {
    if (!/^[0-9a-f-]{36}$/i.test(clientRequestId)) {
      throw new AppError('BAD_REQUEST', 'Invalid retry id');
    }
    this.ensureGrant(network, 'task.submit');
    const command: Command = { type: 'task.retry', taskId, clientRequestId };
    await this.deps.outbox.add({
      key: commandKey(command),
      networkId: network.id,
      payload: command,
      createdAt: this.deps.clock.now(),
      expiresAt: this.deps.clock.now() + 24 * 60 * 60_000,
    });
    this.emit({ type: 'queued', command });
    void this.flush().catch(() => undefined);
  }

  async flush(): Promise<void> {
    if (this.flushing) return;
    const binding = this.binding;
    if (binding === null) return;
    this.flushing = true;
    try {
      const expired = await this.deps.outbox.pruneExpired();
      for (const entry of expired) {
        this.emit({
          type: 'failed',
          command: entry.payload,
          error: new AppError('TIMEOUT', 'Queued command expired before delivery', { retryable: false }),
        });
      }

      const due = await this.deps.outbox.due(binding.network.id);
      for (const entry of due) {
        const command = entry.payload;
        try {
          this.ensureCommandAllowed(binding.network, command);
          await this.publishToPool(binding, commandKind(command), commandPayload(command), {
            withGrant: true,
          });
          await this.deps.outbox.remove(entry.key);
          this.emit({ type: 'sent', command });
        } catch (error) {
          const appError = asAppError(error);
          if (appError.retryable) {
            await this.deps.outbox.markAttempt(entry.key, true);
            this.updateConnection({ type: 'degraded', code: appError.code });
            if (appError.code === 'NETWORK_UNREACHABLE' || appError.code === 'OFFLINE') break;
          } else {
            await this.deps.outbox.remove(entry.key);
            this.emit({ type: 'failed', command, error: appError });
          }
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  async retryQueued(key: string): Promise<void> {
    await this.deps.outbox.makeDue(key);
    await this.flush();
  }

  async removeQueued(key: string): Promise<boolean> {
    return (await this.deps.outbox.remove(key)) !== null;
  }

  async removeNetworkQueue(networkId: string): Promise<void> {
    await this.deps.outbox.removeForNetwork(networkId);
  }

  async registerPushToken(token: Parameters<NonNullable<Transport['registerPushToken']>>[0]): Promise<void> {
    const transport = this.binding?.transport;
    if (transport?.registerPushToken === undefined) {
      throw new AppError('TRANSPORT_UNAVAILABLE', 'Push registration is not available');
    }
    await transport.registerPushToken(token);
  }

  private ensureCommandAllowed(network: PairedNetwork, command: Command): void {
    switch (command.type) {
      case 'access.request':
        this.ensureGrant(network, 'access.approve', command.approval.tier);
        return;
      case 'task.submit':
        this.ensureGrant(network, 'task.submit');
        validateTaskSubmit(command.submit);
        return;
      case 'task.cancel':
      case 'task.retry':
        this.ensureGrant(network, 'task.submit');
        return;
      default:
        this.ensureGrant(network);
    }
  }

  private ensureGrant(network: PairedNetwork, scope?: ControllerScope, tier?: SecurityTier): void {
    if (network.revokedAt !== undefined) {
      throw new AppError('GRANT_REVOKED', 'Controller access was revoked');
    }
    const now = this.deps.clock.now();
    if (now >= network.grant.expiresAt) {
      throw new AppError('GRANT_EXPIRED', 'Controller grant expired');
    }
    if (scope !== undefined && !grantHasScope(network.grant, scope)) {
      throw new AppError('SCOPE_DENIED', 'Controller grant does not allow this action');
    }
    if (tier !== undefined && !tierAtMost(tier, network.grant.maxSecurityTier)) {
      throw new AppError('TIER_DENIED', 'Requested security level exceeds the grant');
    }
  }

  private async receive(envelope: Envelope): Promise<void> {
    const binding = this.binding;
    if (binding === null) return;
    try {
      validateEnvelopeShape(envelope);
    } catch (error) {
      this.emit({ type: 'error', error: asAppError(error), envelope });
      return;
    }
    if (envelope.to.id !== this.identity.controllerId) return;

    let fresh = false;
    try {
      fresh = await this.deps.replay.begin(envelope);
    } catch (error) {
      this.emit({ type: 'error', error: asAppError(error), envelope });
      return;
    }
    if (!fresh) return;

    let opened: { envelope: Envelope; payload: unknown };
    try {
      opened = await openEnvelope(envelope, {
        recipientParty: this.controllerParty(),
        networkId: binding.network.id,
        ecdh: { ecdh: (peer) => this.deps.crypto.ecdh(peer, 'Read network response') },
        clock: this.deps.clock,
        verifySender: (candidate) => this.isKnownSender(binding, candidate),
      });
      await this.deps.replay.complete(envelope);
    } catch (error) {
      this.deps.replay.release(envelope.id);
      const appError = asAppError(error);
      this.emit({ type: 'error', error: appError, envelope });
      if (appError.code === 'AUTH_INVALID' || appError.code === 'REPLAY') {
        this.updateConnection({ type: 'degraded', code: appError.code });
      }
      return;
    }

    this.updateConnection({ type: 'synced', at: this.deps.clock.now() });
    try {
      await this.dispatch(opened.envelope, opened.payload);
    } catch (error) {
      this.emit({ type: 'error', error: asAppError(error), envelope });
    }
  }

  private isKnownSender(binding: ActiveBinding, envelope: Envelope): boolean {
    if (envelope.from.role !== 'mas') return false;
    return binding.masPool.some(
      (mas) =>
        mas.id === envelope.from.id &&
        mas.signPublicKey === envelope.from.signPublicKey &&
        mas.encPublicKey === envelope.from.encPublicKey,
    );
  }

  private async dispatch(envelope: Envelope, payload: unknown): Promise<void> {
    switch (envelope.kind) {
      case 'error': {
        const error = mapWireError(parseErrorPayload(payload));
        this.emit({ type: 'error', error, envelope });
        if (error.retryable) this.updateConnection({ type: 'degraded', code: error.code });
        return;
      }
      case 'task.accepted':
        this.emit({ type: 'task.accepted', accepted: parseTaskAccepted(payload) });
        return;
      case 'task.update':
        this.emit({ type: 'task.update', update: parseTaskUpdate(payload) });
        return;
      case 'task.result':
        this.emit({ type: 'task.result', result: parseTaskResult(payload) });
        return;
      case 'task.list.response': {
        const response = payload as TaskListResponse;
        this.emit({ type: 'task.list', items: parseTaskList(response) });
        return;
      }
      case 'access.status':
        this.emit({ type: 'access.status', status: parseAccessStatus(payload) });
        return;
      case 'access.list.response': {
        const response = payload as AccessListResponse;
        this.emit({ type: 'access.list', statuses: parseAccessList(response) });
        return;
      }
      case 'session.hello': {
        const hello = parseSessionHello(payload);
        if (hello.networkId !== this.binding?.network.id) {
          throw new AppError('AUTH_INVALID', 'Session hello is for a different network');
        }
        const missing = REQUIRED_SERVER_CAPABILITIES.filter(
          (capability) => !hello.capabilities.includes(capability),
        );
        this.updateConnection({ type: 'compatibility', value: missing.length === 0 ? 'ok' : 'unsupported' });
        this.emit({ type: 'session', hello });
        return;
      }
      case 'mas.announce': {
        // v1 does not use announcements for trust; pinned additionalMas only.
        const announced = payload as { mas?: { id?: unknown } };
        if (typeof announced.mas?.id === 'string') {
          this.emit({ type: 'network.announce', id: announced.mas.id });
        }
        return;
      }
      case 'session.ack':
      case 'pair.response':
        return;
      default:
        throw new AppError('VERSION_UNSUPPORTED', 'Unknown envelope kind');
    }
  }

  private requireBinding(): ActiveBinding {
    if (this.binding === null) throw new AppError('NOT_PAIRED', 'No active network');
    return this.binding;
  }
}

export function newClientRequestId(random: RandomSource): string {
  return uuidv4(random);
}
