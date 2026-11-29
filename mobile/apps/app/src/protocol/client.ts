import {
  base64UrlToBytes,
  grantHasScope,
  tierAtMost,
  validateTaskSubmit,
  type AccessDenied,
  type AccessGranted,
  type AccessRequestPayload,
  type AccessStatus,
  type ControllerGrant,
  type ControllerScope,
  type Envelope,
  type PairResponse,
  type PartyRef,
  type SecurityTier,
  type SessionHello,
  type TaskAccepted,
  type TaskListItem,
  type TaskResult,
  type TaskSubmit,
  type TaskUpdate,
} from '@mebular/mobile-protocol';

import { buildAccessApproval } from './access';
import { accessRequestId, verifyAccessRequestSignature } from './access';
import { commandKey, commandKind, commandPayload, type Command } from './commands';
import { buildControllerProof, type PairRequestWithControllerProof } from './controllerProof';
import type { AccessAuthorization } from './accessAuthorization';
import { openEnvelope, sealEnvelope } from './envelope';
import { grantFailureCode, grantFailureMessage, verifyGrant } from './grant';
import {
  parseAccessDenied,
  parseAccessStatus,
  parseErrorPayload,
  parseMasAnnounce,
  parsePairResponse,
  parseSessionHello,
  parseTaskAccepted,
  parseTaskList,
  parseTaskResult,
  parseTaskUpdate,
} from './schemas';
import { AppError, asAppError, mapWireError } from '../core/errors';
import { reduceConnection, initialConnection } from '../core/connection';
import { networkFingerprint, normalizeFingerprint, sha256Hex } from '../core/hash';
import type { PairingPayload } from '@mebular/mobile-protocol';
import type {
  ConnectionSnapshot,
  ControllerCrypto,
  Clock,
  RandomSource,
  Transport,
  TransportState,
} from '../core/types';
import type { PairedNetwork } from '../core/models';
import type { Outbox } from '../core/outbox';
import type { ReplayGuard } from '../core/replay';
import { uuidv4 } from '../core/ids';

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
  | { type: 'access.denied'; denied: AccessDenied }
  | { type: 'access.granted'; granted: AccessGranted }
  | { type: 'error'; error: AppError; envelope?: Envelope }
  | { type: 'session'; hello: SessionHello }
  | { type: 'network.announce'; id: string; signPublicKey: string; encPublicKey: string }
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

export interface SubmitTaskResult {
  clientRequestId: string;
}

export interface AccessDecisionResult {
  requestId: string;
  approvalSignature: string;
}

const REQUIRED_SERVER_CAPABILITIES = ['access.request.v1', 'task.submit.v1', 'task.read.v1'];

/**
 * The app-side protocol client. It owns envelopes, queueing, replay handling,
 * and the connection state machine. Concrete transports are injected by E4;
 * no transport detail is ever exposed to the UI.
 */
export class ProtocolClient {
  private readonly listeners = new Set<(event: ProtocolEvent) => void>();
  private readonly connectionListeners = new Set<(snapshot: ConnectionSnapshot) => void>();
  private activeNetwork: PairedNetwork | null = null;
  private transport: Transport | null = null;
  private unsubscribeEnvelope: (() => void) | null = null;
  private unsubscribeState: (() => void) | null = null;
  private connection: ConnectionSnapshot = initialConnection();
  private readonly announcedMas = new Map<
    string,
    { signPublicKey: string; encPublicKey: string }
  >();
  private pairingSequence = 0;
  private flushing = false;

  constructor(private readonly deps: ProtocolClientDependencies) {}

  get identity() {
    return this.deps.crypto.identity;
  }

  get network(): PairedNetwork | null {
    return this.activeNetwork;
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

  async pair(
    payload: PairingPayload,
    transport: Transport,
    options: PairOptions = {},
  ): Promise<PairingResult> {
    const identity = this.deps.crypto.identity;
    const timeoutMs = options.timeoutMs ?? 30_000;
    const now = this.deps.clock.now();
    if (payload.session.expiresAt <= now) {
      throw new AppError('PAIRING_EXPIRED', 'Pairing session expired');
    }
    const derivedNetworkId = sha256Hex(base64UrlToBytes(payload.network.masterPublicKey));
    if (derivedNetworkId !== payload.network.id.toLowerCase()) {
      throw new AppError('INVALID_LINK', 'Network id does not match its master key');
    }
    if (normalizeFingerprint(payload.network.fingerprint) !== normalizeFingerprint(networkFingerprint(derivedNetworkId))) {
      throw new AppError('INVALID_LINK', 'Network fingerprint does not match its master key');
    }
    if (sha256Hex(base64UrlToBytes(payload.mas.signPublicKey)) !== payload.mas.id.toLowerCase()) {
      throw new AppError('INVALID_LINK', 'Network service id does not match its signing key');
    }

    const config = {
      networkId: payload.network.id,
      controllerId: identity.controllerId,
      mas: {
        id: payload.mas.id,
        signPublicKey: payload.mas.signPublicKey,
        encPublicKey: payload.mas.encPublicKey,
      },
      relayUrls: payload.mas.relayUrls,
      topicId: payload.mas.topicId,
    };

    let connectionError: AppError | null = null;
    const offState = transport.onState((state) => {
      if (state === 'unreachable') {
        connectionError = new AppError('NETWORK_UNREACHABLE', 'Network unreachable');
      }
    });

    try {
      await transport.connect(config);
      this.pairingSequence += 1;
      const controller = {
        id: identity.controllerId,
        signPublicKey: identity.signPublicKey,
        encPublicKey: identity.encPublicKey,
      };
      const controllerProof = await buildControllerProof({
        sessionId: payload.session.id,
        networkId: payload.network.id,
        masId: payload.mas.id,
        controller,
        issuedAt: this.deps.clock.now(),
        sign: (data) => this.deps.crypto.sign(data, 'Pair this network'),
      });
      const request = await sealEnvelope({
        kind: 'pair.request',
        from: this.controllerParty(),
        to: this.masParty(payload),
        payload: {
          sessionId: payload.session.id,
          secret: payload.session.secret,
          controller: {
            ...controller,
            platform: identity.platform,
            name: options.controllerName?.trim() || identity.name,
            appVersion: this.deps.appVersion,
            protocolVersion: 1 as const,
          },
          controllerProof,
        } satisfies PairRequestWithControllerProof,
        networkId: payload.network.id,
        signer: { publicKey: identity.signPublicKey, sign: (data) => this.deps.crypto.sign(data, 'Pair this network') },
        clock: this.deps.clock,
        random: this.deps.random,
        seq: this.pairingSequence,
      });
      await transport.publish(request);

      const response = await this.waitForPairResponse(
        transport,
        payload,
        () => connectionError,
        timeoutMs,
      );
      const parsed = parsePairResponse(response.payload);
      await this.verifyPairGrant(parsed.grant, payload);

      const network: PairedNetwork = {
        id: payload.network.id,
        name: payload.network.name,
        fingerprint: payload.network.fingerprint,
        masterPublicKey: payload.network.masterPublicKey,
        mas: config.mas,
        relayUrls: payload.mas.relayUrls,
        topicId: payload.mas.topicId,
        grant: parsed.grant,
        pairedAt: this.deps.clock.now(),
        outboundSeq: Math.max(2, this.pairingSequence + 1),
      };
      return { network, transport };
    } catch (error) {
      try {
        await transport.disconnect();
      } catch {
        // best effort
      }
      throw asAppError(error);
    } finally {
      offState();
    }
  }

  private async waitForPairResponse(
    transport: Transport,
    payload: PairingPayload,
    connectionError: () => AppError | null,
    timeoutMs: number,
  ): Promise<{ envelope: Envelope; payload: unknown }> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let unsubscribe: () => void = () => {};
      let timer: ReturnType<typeof setTimeout> | undefined;
      let poll: ReturnType<typeof setInterval> | undefined;
      const seen = new Set<string>();

      const finish = (
        error: AppError | null,
        value?: { envelope: Envelope; payload: unknown },
      ) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        if (poll !== undefined) clearInterval(poll);
        unsubscribe();
        if (error !== null) reject(error);
        else if (value !== undefined) resolve(value);
        else reject(new AppError('UNKNOWN', 'Pairing failed'));
      };

      timer = setTimeout(() => {
        finish(new AppError('TIMEOUT', 'Pairing response timed out', { retryable: true }));
      }, timeoutMs);

      unsubscribe = transport.onEnvelope(async (envelope) => {
        if (settled) return;
        if (envelope.from.id !== payload.mas.id) return;
        if (envelope.kind !== 'pair.response' && envelope.kind !== 'error') return;
        try {
          const opened = await openEnvelope(envelope, {
            recipient: this.controllerParty(),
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
          if (appError.code === 'AUTH_INVALID' || appError.code === 'REPLAY') {
            finish(appError);
          }
        }
      });

      poll = setInterval(() => {
        const error = connectionError();
        if (error !== null) finish(error);
      }, 500);
    });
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
    if (!Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= this.deps.clock.now()) {
      throw new AppError('GRANT_EXPIRED', 'Controller grant already expired');
    }
  }

  async attach(network: PairedNetwork, transport: Transport): Promise<void> {
    this.detach();
    this.activeNetwork = network;
    this.transport = transport;
    this.announcedMas.clear();
    this.updateConnection({ type: 'connect' });

    this.unsubscribeEnvelope = transport.onEnvelope((envelope) => this.receive(envelope));
    this.unsubscribeState = transport.onState((state) => this.onTransportState(state));

    try {
      await transport.connect({
        networkId: network.id,
        controllerId: this.identity.controllerId,
        mas: network.mas,
        relayUrls: network.relayUrls,
        topicId: network.topicId,
      });
    } catch (error) {
      this.updateConnection({ type: 'unreachable', code: asAppError(error).code });
      throw asAppError(error);
    }

    try {
      await this.sendHello(network);
      this.updateConnection({ type: 'connected', at: this.deps.clock.now() });
    } catch (error) {
      this.updateConnection({ type: 'degraded', code: asAppError(error).code });
    }

    void this.flush().catch(() => undefined);
  }

  detach(): void {
    this.unsubscribeEnvelope?.();
    this.unsubscribeState?.();
    this.unsubscribeEnvelope = null;
    this.unsubscribeState = null;
    const transport = this.transport;
    this.transport = null;
    this.activeNetwork = null;
    if (transport !== null) {
      void transport.disconnect().catch(() => undefined);
    }
  }

  private onTransportState(state: TransportState): void {
    if (state === 'healthy') {
      this.updateConnection({ type: 'synced', at: this.deps.clock.now() });
      void this.flush().catch(() => undefined);
    } else if (state === 'degraded') {
      this.updateConnection({ type: 'degraded' });
    } else {
      this.updateConnection({ type: 'unreachable' });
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

  private masParty(payload: PairingPayload): PartyRef {
    return {
      role: 'mas',
      id: payload.mas.id,
      signPublicKey: payload.mas.signPublicKey,
      encPublicKey: payload.mas.encPublicKey,
    };
  }

  private activeMasParty(network: PairedNetwork): PartyRef {
    return {
      role: 'mas',
      id: network.mas.id,
      signPublicKey: network.mas.signPublicKey,
      encPublicKey: network.mas.encPublicKey,
    };
  }

  private async publish(
    network: PairedNetwork,
    transport: Transport,
    kind: Parameters<typeof sealEnvelope>[0]['kind'],
    payload: unknown,
    options: { withGrant: boolean; seq: number },
  ): Promise<Envelope> {
    const envelope = await sealEnvelope({
      kind,
      from: this.controllerParty(),
      to: this.activeMasParty(network),
      payload,
      networkId: network.id,
      signer: {
        publicKey: this.identity.signPublicKey,
        sign: (data) => this.deps.crypto.sign(data, 'Authorize a network action'),
      },
      clock: this.deps.clock,
      random: this.deps.random,
      seq: options.seq,
      ...(options.withGrant ? { auth: { grant: network.grant } } : {}),
    });
    await transport.publish(envelope);
    return envelope;
  }

  private async sendHello(network: PairedNetwork): Promise<void> {
    const transport = this.requireTransport();
    const seq = await this.deps.sequence.next(network.id);
    const payload: SessionHello = {
      protocolVersion: 1,
      appVersion: this.deps.appVersion,
      platform: this.identity.platform,
      capabilities: ['access.request.v1', 'task.submit.v1', 'task.read.v1'],
      networkId: network.id,
      sentAt: this.deps.clock.now(),
    };
    await this.publish(network, transport, 'session.hello', payload, { withGrant: true, seq });
  }

  async refresh(): Promise<void> {
    const network = this.requireNetwork();
    const transport = this.requireTransport();
    this.ensureGrant(network);
    if (grantHasScope(network.grant, 'task.read')) {
      const seq = await this.deps.sequence.next(network.id);
      await this.publish(network, transport, 'task.list', {}, { withGrant: true, seq });
    }
    if (grantHasScope(network.grant, 'access.approve')) {
      const seq = await this.deps.sequence.next(network.id);
      await this.publish(network, transport, 'access.list', {}, { withGrant: true, seq });
    }
    this.updateConnection({ type: 'synced', at: this.deps.clock.now() });
  }

  async pull(): Promise<number> {
    const transport = this.requireTransport();
    const envelopes = await transport.pull();
    for (const envelope of envelopes) {
      await this.receive(envelope);
    }
    this.emit({ type: 'pulled', count: envelopes.length });
    if (envelopes.length > 0) {
      this.updateConnection({ type: 'synced', at: this.deps.clock.now() });
    }
    return envelopes.length;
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
      sign: (data) => this.deps.crypto.sign(data, decision === 'approve' ? 'Approve access' : 'Deny access'),
    });
    const requestId = accessRequestId(request);
    const command: Command = {
      type: 'access.request',
      request,
      approval,
      requestId,
      expiresAt: request.expiresAt,
    };
    await this.deps.outbox.add({
      key: commandKey(command),
      networkId: network.id,
      payload: command,
      createdAt: this.deps.clock.now(),
      expiresAt: request.expiresAt,
    });
    this.emit({ type: 'queued', command });
    void this.flush().catch(() => undefined);
    return { requestId, approvalSignature: approval.signature };
  }

  async enqueueTask(network: PairedNetwork, submit: TaskSubmit): Promise<SubmitTaskResult> {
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
    const network = this.activeNetwork;
    const transport = this.transport;
    if (network === null || transport === null) return;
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

      const due = await this.deps.outbox.due(network.id);
      for (const entry of due) {
        const command = entry.payload;
        try {
          this.ensureCommandAllowed(network, command);
          const seq = await this.deps.sequence.next(network.id);
          await this.publish(network, transport, commandKind(command), commandPayload(command), {
            withGrant: true,
            seq,
          });
          await this.deps.outbox.remove(entry.key);
          this.updateConnection({ type: 'synced', at: this.deps.clock.now() });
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
    const transport = this.transport;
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
    const network = this.activeNetwork;
    if (network === null) return;
    const now = this.deps.clock.now();
    if (envelope.to.id !== this.identity.controllerId) return;
    if (envelope.from.role !== 'mas') return;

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
        recipient: this.controllerParty(),
        networkId: network.id,
        ecdh: { ecdh: (peer) => this.deps.crypto.ecdh(peer, 'Read network response') },
        clock: this.deps.clock,
        verifySender: (candidate) => this.isKnownSender(network, candidate),
      });
      await this.deps.replay.complete(envelope);
    } catch (error) {
      const appError = asAppError(error);
      this.emit({ type: 'error', error: appError, envelope });
      if (appError.code === 'AUTH_INVALID' || appError.code === 'REPLAY') {
        this.updateConnection({ type: 'degraded', code: appError.code });
      }
      return;
    }

    this.updateConnection({ type: 'synced', at: now });
    try {
      await this.dispatch(opened.envelope, opened.payload);
    } catch (error) {
      this.emit({ type: 'error', error: asAppError(error), envelope });
    }
  }

  private isKnownSender(network: PairedNetwork, envelope: Envelope): boolean {
    if (envelope.from.role !== 'mas') return false;
    if (envelope.from.id === network.mas.id) {
      return (
        envelope.from.signPublicKey === network.mas.signPublicKey &&
        envelope.from.encPublicKey === network.mas.encPublicKey
      );
    }
    const announced = this.announcedMas.get(envelope.from.id);
    return (
      announced !== undefined &&
      announced.signPublicKey === envelope.from.signPublicKey &&
      announced.encPublicKey === envelope.from.encPublicKey
    );
  }

  private async dispatch(envelope: Envelope, payload: unknown): Promise<void> {
    // §8.3 names `access.status` but the frozen EnvelopeKind union omits it.
    // Accept it when a MAS sends it; no UI or authority depends on the hint.
    if ((envelope.kind as string) === 'access.status') {
      this.emit({ type: 'access.status', status: parseAccessStatus(payload) });
      return;
    }
    switch (envelope.kind) {
      case 'error': {
        const wire = parseErrorPayload(payload);
        const error = mapWireError(wire);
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
      case 'task.list':
        this.emit({ type: 'task.list', items: parseTaskList(payload) });
        return;
      case 'access.denied':
        this.emit({ type: 'access.denied', denied: parseAccessDenied(payload) });
        return;
      case 'access.granted':
        this.emit({ type: 'access.granted', granted: payload as AccessGranted });
        return;
      case 'session.hello': {
        const hello = parseSessionHello(payload);
        if (hello.networkId !== this.activeNetwork?.id) {
          throw new AppError('AUTH_INVALID', 'Session hello is for a different network');
        }
        const missing = REQUIRED_SERVER_CAPABILITIES.filter(
          (capability) => !hello.capabilities.includes(capability),
        );
        if (missing.length > 0) {
          this.updateConnection({ type: 'compatibility', value: 'unsupported' });
        } else {
          this.updateConnection({ type: 'compatibility', value: 'ok' });
        }
        this.emit({ type: 'session', hello });
        return;
      }
      case 'mas.announce': {
        const announced = parseMasAnnounce(payload);
        this.announcedMas.set(announced.id, {
          signPublicKey: announced.signPublicKey,
          encPublicKey: announced.encPublicKey,
        });
        this.emit({
          type: 'network.announce',
          id: announced.id,
          signPublicKey: announced.signPublicKey,
          encPublicKey: announced.encPublicKey,
        });
        return;
      }
      case 'session.ack':
      case 'pair.response':
      case 'pair.request':
        return;
      default: {
        // Future additive kind: ignore after successful authentication.
        return;
      }
    }
  }

  private requireNetwork(): PairedNetwork {
    if (this.activeNetwork === null) throw new AppError('NOT_PAIRED', 'No active network');
    return this.activeNetwork;
  }

  private requireTransport(): Transport {
    if (this.transport === null) {
      throw new AppError('TRANSPORT_UNAVAILABLE', 'No transport is available');
    }
    return this.transport;
  }
}

export function newClientRequestId(random: RandomSource): string {
  return uuidv4(random);
}
