import {
  MOBILE_REQUIRED_CAPABILITIES,
  MobileError,
  isMobileError,
  type Envelope,
  type PartyRef,
  type SessionHello,
} from '@mebular/mobile-protocol';
import type { MasConfig } from './config.js';
import type { DaemonAdminClient } from './daemon/client.js';
import type { McpHttpClient } from './daemon/mcp.js';
import type { PolicyReader, PolicySnapshot } from './daemon/policy.js';
import { AccessService } from './access.js';
import { ControllerStore } from './controllers.js';
import { EnvelopeCodec } from './envelope.js';
import { asMobileError, safeErrorPayload } from './errors.js';
import { GrantVerifier } from './grants.js';
import { HealthServer, type HealthView } from './health.js';
import type { MasIdentity, NetworkIdentity } from './identity.js';
import type { OutboundMessage } from './outbound.js';
import { PairingService } from './pairing.js';
import type { PushHintSender } from './push.js';
import type { AuditLog, ReplayGuard } from './state.js';
import { TaskService } from './tasks.js';
import type { Transport, TransportHealth, TransportRoute } from './transport/types.js';

export type Logger = (event: string, fields?: Record<string, unknown>) => void;

export interface MobileAccessServiceOptions {
  config: MasConfig;
  network: NetworkIdentity;
  identity: MasIdentity;
  daemon: DaemonAdminClient;
  mcp: McpHttpClient;
  policy: PolicyReader;
  replay: ReplayGuard;
  audit: AuditLog;
  transports?: Transport[];
  push?: PushHintSender;
  now?: () => number;
  logger?: Logger;
}

const COMMANDS = new Set([
  'pair.request',
  'session.hello',
  'access.request',
  'access.list',
  'task.submit',
  'task.list',
  'task.cancel',
  'task.retry',
]);

class BoundedExecutor {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxPending: number,
  ) {}

  get depth(): number {
    return this.waiting.length;
  }

  get activeCount(): number {
    return this.active;
  }

  async run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      if (this.waiting.length >= this.maxPending) {
        throw new MobileError('INTERNAL', 'mobile access service is busy', {
          retryable: true,
          details: { reason: 'queue_full' },
        });
      }
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.active += 1;
    try {
      return await operation();
    } finally {
      this.active -= 1;
      const next = this.waiting.shift();
      if (next !== undefined) next();
    }
  }
}

class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxPerWindow: number,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  check(key: string): void {
    const now = this.now();
    const recent = (this.hits.get(key) ?? []).filter((at) => now - at < this.windowMs);
    if (recent.length >= this.maxPerWindow) {
      this.hits.set(key, recent);
      throw new MobileError('INTERNAL', 'mobile access rate limit exceeded', {
        retryable: true,
        details: { reason: 'rate_limited' },
      });
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 4_096) {
      for (const [entryKey, entry] of this.hits) {
        if (entry.every((at) => now - at >= this.windowMs)) this.hits.delete(entryKey);
      }
    }
  }
}

/**
 * The MAS runtime. It only terminates envelopes and maps them to local daemon
 * calls; it never executes tasks or selects devices for the phone.
 */
export class MobileAccessService {
  private readonly codec: EnvelopeCodec;
  private readonly controllers: ControllerStore;
  private readonly grants: GrantVerifier;
  private readonly pairing: PairingService;
  private readonly access: AccessService;
  private readonly tasks: TaskService;
  private readonly transports: Transport[];
  private readonly push?: PushHintSender;
  private readonly executor: BoundedExecutor;
  private readonly limiter: SlidingWindowLimiter;
  private readonly now: () => number;
  private readonly logger: Logger;
  private readonly healthServer: HealthServer;
  private readonly transportHealth = new Map<string, TransportHealth>();
  private pollTimer: NodeJS.Timeout | null = null;
  private healthTimer: NodeJS.Timeout | null = null;
  private polling = false;
  private started = false;
  private stopping = false;
  private lastSyncAt: number | null = null;
  private lastDaemonOkAt: number | null = null;
  private daemonReachable = false;
  private lastErrorCode: string | null = null;

  constructor(private readonly options: MobileAccessServiceOptions) {
    this.now = options.now ?? Date.now;
    this.logger = options.logger ?? (() => undefined);
    this.transports = options.transports ?? [];
    this.push = options.push;
    this.codec = new EnvelopeCodec(options.network, options.identity, options.replay, { now: this.now });
    this.controllers = new ControllerStore(options.config.stateDir);
    this.grants = new GrantVerifier(options.network);
    this.pairing = new PairingService(options.daemon, this.grants, this.controllers, options.network, options.identity);
    this.access = new AccessService({
      config: options.config,
      network: options.network,
      identity: options.identity,
      daemon: options.daemon,
      grants: this.grants,
      replay: options.replay,
      audit: options.audit,
      now: this.now,
    });
    this.tasks = new TaskService({
      config: options.config,
      network: options.network,
      mcp: options.mcp,
      grants: this.grants,
      audit: options.audit,
      now: this.now,
    });
    this.executor = new BoundedExecutor(options.config.limits.maxConcurrent, options.config.limits.maxPending);
    this.limiter = new SlidingWindowLimiter(options.config.limits.perControllerPerMinute, 60_000, this.now);
    this.healthServer = new HealthServer(options.config.lan.host, options.config.lan.port, () => this.health());
  }

  get lanPort(): number {
    return this.healthServer.boundPort;
  }

  async start(): Promise<void> {
    if (this.started) return;
    await this.options.replay.load();
    await this.options.audit.init();
    await this.controllers.load();
    await this.access.load();
    await this.tasks.load();

    for (const transport of this.transports) {
      await transport.start((envelope, context) => this.handleInbound(envelope, context.route));
    }
    if (this.options.config.lan.enabled) await this.healthServer.start();
    this.pollTimer = setInterval(() => {
      void this.pollOnce();
    }, this.options.config.task.pollIntervalMs);
    this.pollTimer.unref?.();
    this.healthTimer = setInterval(() => {
      void this.probe();
    }, 15_000);
    this.healthTimer.unref?.();
    this.started = true;
    this.lastSyncAt = this.now();
    void this.probe();
    this.logger('mas.started', {
      masId: this.options.identity.id,
      networkId: this.options.network.id,
      transports: this.transports.map((transport) => transport.name),
      lanPort: this.lanPort,
    });
  }

  async stop(): Promise<void> {
    if (!this.started || this.stopping) return;
    this.stopping = true;
    if (this.pollTimer !== null) clearInterval(this.pollTimer);
    if (this.healthTimer !== null) clearInterval(this.healthTimer);
    this.pollTimer = null;
    this.healthTimer = null;
    await this.healthServer.stop().catch(() => undefined);
    for (const transport of this.transports) await transport.stop().catch(() => undefined);
    await this.options.mcp.close().catch(() => undefined);
    // Allow in-flight commands to finish (bounded).
    const deadline = this.now() + 5_000;
    while ((this.executor.depth > 0 || this.executor.activeCount > 0) && this.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    this.started = false;
    this.logger('mas.stopped', { masId: this.options.identity.id });
  }

  async handleInbound(envelope: Envelope, route: TransportRoute): Promise<void> {
    if (this.stopping) return;
    let opened: Awaited<ReturnType<EnvelopeCodec['open']>>;
    try {
      opened = await this.codec.open(envelope);
    } catch (error) {
      const mobileError = asMobileError(error);
      this.lastErrorCode = mobileError.code;
      await this.options.audit.append({
        kind: typeof envelope?.kind === 'string' ? envelope.kind : 'unknown',
        result: 'error',
        code: mobileError.code,
      }).catch(() => undefined);
      // Never answer an unauthenticated/open-failed envelope (avoids an oracle).
      return;
    }
    if (opened.duplicate) {
      await this.options.audit.append({ kind: envelope.kind, result: 'duplicate' }).catch(() => undefined);
      return;
    }
    this.lastSyncAt = this.now();
    const effectiveRoute = this.resolveRoute(route);
    const policyRequired = envelope.kind !== 'session.hello' && envelope.kind !== 'session.ack' && envelope.kind !== 'error';
    let policy: PolicySnapshot | null = null;
    try {
      this.limiter.check(envelope.from.id);
      if (policyRequired) policy = await this.options.policy.read();
      const messages = await this.executor.run(() => this.dispatch(envelope, opened.payload, policy, effectiveRoute));
      await this.publish(messages);
      if (!COMMANDS.has(envelope.kind)) {
        await this.options.audit.append({ kind: envelope.kind, result: 'ok' }).catch(() => undefined);
      }
    } catch (error) {
      const mobileError = asMobileError(error);
      this.lastErrorCode = mobileError.code;
      await this.options.audit.append({
        kind: envelope.kind,
        result: mobileError.code === 'INTERNAL' && mobileError.message.includes('rate limit') ? 'rate_limited' : 'error',
        code: mobileError.code,
        ...(isMobileError(error) && error.details?.requestId !== undefined && typeof error.details.requestId === 'string'
          ? { requestId: error.details.requestId }
          : {}),
        ...(isMobileError(error) && error.details?.taskId !== undefined && typeof error.details.taskId === 'string'
          ? { taskId: error.details.taskId }
          : {}),
      }).catch(() => undefined);
      await this.sendError(envelope, effectiveRoute, mobileError).catch((sendError) => {
        this.lastErrorCode = asMobileError(sendError).code;
      });
    }
  }

  private async dispatch(
    envelope: Envelope,
    payload: unknown,
    policy: PolicySnapshot | null,
    route: TransportRoute,
  ): Promise<OutboundMessage[]> {
    switch (envelope.kind) {
      case 'session.hello': {
        const hello = payload as SessionHello;
        if (hello === null || typeof hello !== 'object' || hello.protocolVersion !== 1) {
          throw new MobileError('VERSION_UNSUPPORTED', 'unsupported session protocol version');
        }
        if (hello.networkId !== this.options.network.id) {
          throw new MobileError('BAD_REQUEST', 'session hello network does not match this MAS');
        }
        const capabilities = Array.isArray(hello.capabilities) ? hello.capabilities : [];
        const missing = MOBILE_REQUIRED_CAPABILITIES.filter((capability) => !capabilities.includes(capability));
        if (missing.length > 0) {
          throw new MobileError('CAPABILITY_MISSING', 'controller session hello is missing required capabilities', {
            details: { missing },
          });
        }
        const response: SessionHello = {
          protocolVersion: 1,
          appVersion: this.options.config.mas.appVersion,
          platform: 'mas',
          capabilities: [...MOBILE_REQUIRED_CAPABILITIES],
          networkId: this.options.network.id,
          sentAt: this.now(),
        };
        return [{ kind: 'session.hello', to: envelope.from, payload: response, route }];
      }
      case 'session.ack':
      case 'error':
        return [];
      case 'pair.request': {
        if (policy === null) throw new MobileError('NETWORK_UNREACHABLE', 'daemon security policy is unavailable', { retryable: true });
        const result = await this.pairing.handle({
          envelope,
          payload: payload as import('@mebular/mobile-protocol').PairRequest,
          policy,
        });
        await this.options.audit.append({
          kind: 'pair.request',
          result: 'ok',
          grantId: result.grant.grantId,
          controllerId: result.controllerId,
        });
        return [{ kind: 'pair.response', to: envelope.from, payload: { grant: result.grant, sessionId: result.sessionId }, route }];
      }
      case 'access.request':
        if (policy === null) throw new MobileError('NETWORK_UNREACHABLE', 'daemon security policy is unavailable', { retryable: true });
        return this.access.handle({
          envelope,
          payload: payload as import('@mebular/mobile-protocol').AccessRequestMessage,
          policy,
          route,
        });
      case 'access.list':
        if (policy === null) throw new MobileError('NETWORK_UNREACHABLE', 'daemon security policy is unavailable', { retryable: true });
        return this.access.list({ envelope, payload: payload as Record<string, unknown>, policy, route });
      case 'task.submit':
        if (policy === null) throw new MobileError('NETWORK_UNREACHABLE', 'daemon security policy is unavailable', { retryable: true });
        return this.tasks.submit({
          envelope,
          payload: payload as import('@mebular/mobile-protocol').TaskSubmit,
          policy,
          route,
        });
      case 'task.list':
        if (policy === null) throw new MobileError('NETWORK_UNREACHABLE', 'daemon security policy is unavailable', { retryable: true });
        return this.tasks.list({ envelope, payload: payload as Record<string, unknown>, policy, route });
      case 'task.cancel':
        if (policy === null) throw new MobileError('NETWORK_UNREACHABLE', 'daemon security policy is unavailable', { retryable: true });
        return this.tasks.cancel({ envelope, payload: payload as Record<string, unknown>, policy, route });
      case 'task.retry':
        if (policy === null) throw new MobileError('NETWORK_UNREACHABLE', 'daemon security policy is unavailable', { retryable: true });
        return this.tasks.retry({ envelope, payload: payload as Record<string, unknown>, policy, route });
      default:
        throw new MobileError('VERSION_UNSUPPORTED', 'envelope kind cannot be received by the MAS');
    }
  }

  private resolveRoute(route: TransportRoute): TransportRoute {
    if (route.topicId.trim() !== '') return route;
    const fallback = this.options.config.relay.topicId;
    if (fallback === undefined) return route;
    return { topicId: fallback, ...(this.options.config.relay.urls[0] !== undefined ? { relayUrl: this.options.config.relay.urls[0] } : {}) };
  }

  private async publish(messages: OutboundMessage[]): Promise<void> {
    if (messages.length === 0) return;
    if (this.transports.length === 0) {
      throw new MobileError('NETWORK_UNREACHABLE', 'no mobile transport is configured', { retryable: true });
    }
    for (const message of messages) {
      const route = this.resolveRoute(message.route);
      if (route.topicId.trim() === '') {
        throw new MobileError('NETWORK_UNREACHABLE', 'no route for mobile response', { retryable: true });
      }
      const envelope = await this.codec.seal({
        kind: message.kind,
        to: message.to,
        payload: message.payload,
        ...(message.auth !== undefined ? { auth: message.auth } : {}),
      });
      let delivered = false;
      let lastError: unknown = null;
      for (const transport of this.transports) {
        try {
          await transport.publish(envelope, route);
          delivered = true;
        } catch (error) {
          lastError = error;
        }
      }
      if (!delivered) {
        this.lastErrorCode = 'NETWORK_UNREACHABLE';
        throw asMobileError(lastError ?? new MobileError('NETWORK_UNREACHABLE', 'no transport accepted the response'));
      }
      if (this.push !== undefined) {
        void this.push.send(envelope.id, route.topicId).catch((error: unknown) => {
          this.logger('mas.push_hint_failed', { code: asMobileError(error).code });
        });
      }
    }
    this.lastSyncAt = this.now();
  }

  private async sendError(envelope: Envelope, route: TransportRoute, error: MobileError): Promise<void> {
    if (this.transports.length === 0) return;
    const target = this.resolveRoute(route);
    if (target.topicId.trim() === '') return;
    const response = await this.codec.seal({
      kind: 'error',
      to: envelope.from,
      payload: safeErrorPayload(error),
    });
    let delivered = false;
    for (const transport of this.transports) {
      try {
        await transport.publish(response, target);
        delivered = true;
      } catch {
        // try the next transport
      }
    }
    if (!delivered) throw new MobileError('NETWORK_UNREACHABLE', 'no transport accepted the error response');
  }

  private async pollOnce(): Promise<void> {
    if (this.polling || this.stopping) return;
    this.polling = true;
    try {
      const messages = await this.tasks.pollDue();
      await this.publish(messages);
    } catch (error) {
      this.lastErrorCode = asMobileError(error).code;
    } finally {
      this.polling = false;
    }
  }

  private async probe(): Promise<void> {
    let daemonOk = false;
    try {
      const health = await this.options.daemon.http.health();
      daemonOk = health !== null;
    } catch {
      daemonOk = false;
    }
    this.daemonReachable = daemonOk;
    if (daemonOk) this.lastDaemonOkAt = this.now();
    for (const transport of this.transports) {
      const health = await transport.health().catch(() => ({ name: transport.name, status: 'unreachable' as const }));
      this.transportHealth.set(transport.name, health);
    }
  }

  health(): HealthView {
    const transports = this.transports.map((transport) => {
      const health = this.transportHealth.get(transport.name);
      return { name: transport.name, status: health?.status ?? 'unreachable' };
    });
    const healthyTransports = transports.filter((entry) => entry.status === 'healthy').length;
    let status: HealthView['status'];
    if (!this.daemonReachable && this.lastDaemonOkAt === null) status = 'unreachable';
    else if (!this.daemonReachable || healthyTransports === 0 || transports.some((entry) => entry.status === 'unreachable')) status = 'degraded';
    else status = 'healthy';
    return {
      status,
      version: this.options.config.mas.appVersion,
      protocolVersion: this.options.config.mas.protocolVersion,
      lastSyncAt: this.lastSyncAt,
      controllers: this.controllers.count(),
      queueDepth: this.executor.depth,
      transports,
      daemon: { reachable: this.daemonReachable, lastOkAt: this.lastDaemonOkAt },
      checks: this.now(),
    };
  }

  /** Test/integration hook: wake the task poller immediately. */
  async pollNow(): Promise<void> {
    await this.pollOnce();
  }

  get lastError(): string | null {
    return this.lastErrorCode;
  }

  get masParty(): PartyRef {
    return this.codec.party;
  }
}
