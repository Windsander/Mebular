import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  accessRequestHash,
  canonicalBytes,
  canonicalJson,
  pairRequestProofSigningPayload,
  sha256Hex,
  signAccessApproval,
  signEd25519,
  signP256,
  sealEnvelope,
  openEnvelope,
  bytesToBase64Url,
  type AccessApproval,
  type AccessRequestPayload,
  type ControllerGrant,
  type Envelope,
  type EnvelopeKind,
  type PairRequest,
  type PartyRef,
  type SecurityTier,
  type TaskSubmit,
} from '@mebular/mobile-protocol';
import {
  AuditLog,
  DaemonAdminClient,
  DaemonHttpClient,
  HttpPolicyReader,
  LoopbackTransport,
  McpHttpClient,
  MobileAccessService,
  ReplayGuard,
  loadOrCreateMasIdentity,
  type MasConfig,
  type MasIdentity,
  type NetworkIdentity,
} from '../../src/index.js';
import type { MasConfig as ConfigType } from '../../src/config.js';
import { LocalDaemonFixture } from './daemon.js';
import { createController, createDevice, type ControllerIdentity, type DeviceIdentity } from './keys.js';

export interface TestContext {
  fixture: LocalDaemonFixture;
  service: MobileAccessService;
  loopback: LoopbackTransport;
  mas: MasIdentity;
  network: NetworkIdentity;
  controller: ControllerIdentity;
  device: DeviceIdentity & { name: string };
  config: MasConfig;
  stateDir: string;
  policy: HttpPolicyReader;
  daemonHttp: DaemonHttpClient;
  audit: AuditLog;
  grant: (options?: { scope?: Parameters<LocalDaemonFixture['issueGrant']>[1]['scope']; maxSecurityTier?: SecurityTier }) => Promise<ControllerGrant>;
  seal: (input: {
    kind: EnvelopeKind;
    payload: unknown;
    seq: number;
    auth?: { grant: ControllerGrant };
    now?: number;
  }) => Promise<Envelope>;
  send: (input: {
    kind: EnvelopeKind;
    payload: unknown;
    seq: number;
    auth?: { grant: ControllerGrant };
    now?: number;
    route?: { topicId: string; relayUrl?: string };
  }) => Promise<Envelope[]>;
  close: () => Promise<void>;
}

export function masPartyOf(identity: MasIdentity): PartyRef {
  return {
    role: 'mas',
    id: identity.id,
    signPublicKey: identity.signPublicKey,
    encPublicKey: identity.encPublicKey,
  };
}

export async function createContext(options: {
  fixture?: LocalDaemonFixture;
  fixtureOptions?: ConstructorParameters<typeof LocalDaemonFixture>[0];
  controller?: ControllerIdentity;
  device?: DeviceIdentity & { name: string };
  limits?: Partial<MasConfig['limits']>;
  extraTransports?: import('../../src/transport/types.js').Transport[];
  relayUrls?: string[];
  relayToken?: string;
  allowedRelayOrigins?: string[];
  namespace?: string;
} = {}): Promise<TestContext> {
  const stateDir = await mkdtemp(join(tmpdir(), 'mebular-mas-test-'));
  const fixture = options.fixture ?? new LocalDaemonFixture(options.fixtureOptions);
  if (options.fixture === undefined) await fixture.start();
  const controller = options.controller ?? await createController();
  const device = options.device ?? await createDevice();
  const mas = await loadOrCreateMasIdentity(stateDir);
  const network: NetworkIdentity = {
    id: fixture.networkId,
    name: fixture.networkName,
    masterPublicKey: fixture.masterPublicKey,
    fingerprint: fixture.networkId.slice(0, 32).match(/.{4}/g)!.join('-'),
  };
  const config: ConfigType = {
    v: 1,
    stateDir,
    daemon: {
      baseUrl: fixture.url,
      accessToken: fixture.accessToken,
      requestTimeoutMs: 3_000,
    },
    mcp: {
      url: `${fixture.url}/mcp`,
      token: fixture.mcpToken,
      requestTimeoutMs: 3_000,
      protocolVersion: '2024-11-05',
    },
    relay: {
      urls: options.relayUrls ?? ['https://relay.example'],
      ...(options.relayToken !== undefined ? { token: options.relayToken } : {}),
      topicId: 'controller-topic',
    },
    lan: { enabled: false, host: '127.0.0.1', port: 0 },
    network: { id: fixture.networkId, name: fixture.networkName, masterPublicKey: fixture.masterPublicKey },
    mas: { protocolVersion: 1, appVersion: '0.4.0' },
    access: {
      namespace: options.namespace ?? 'default',
      inviteTtlMs: 60_000,
      requestMaxTtlMs: 10 * 60_000,
      clockSkewMs: 5 * 60_000,
      allowedRelayOrigins: options.allowedRelayOrigins ?? [],
    },
    task: { pollIntervalMs: 60 * 60_000, maxPollTasks: 50, maxResultBytes: 64 * 1024, pollMaxAgeMs: 24 * 60 * 60_000 },
    policy: { source: 'http', maxAgeMs: 60_000 },
    limits: { maxConcurrent: 8, maxPending: 100, perControllerPerMinute: 10_000, ...options.limits },
    logLevel: 'error',
  };
  const daemonHttp = new DaemonHttpClient({
    baseUrl: fixture.url,
    accessToken: fixture.accessToken,
    requestTimeoutMs: 3_000,
  });
  const daemon = new DaemonAdminClient(daemonHttp);
  const mcp = new McpHttpClient({
    url: `${fixture.url}/mcp`,
    token: fixture.mcpToken,
    requestTimeoutMs: 3_000,
    protocolVersion: '2024-11-05',
  });
  const policy = new HttpPolicyReader(daemonHttp, 60_000);
  const replay = new ReplayGuard(stateDir, { retentionMs: 10 * 60_000, clockWindowMs: 5 * 60_000 });
  const audit = new AuditLog(stateDir);
  const loopback = new LoopbackTransport();
  const service = new MobileAccessService({
    config,
    network,
    identity: mas,
    daemon,
    mcp,
    policy,
    replay,
    audit,
    transports: [loopback, ...(options.extraTransports ?? [])],
  });
  await service.start();
  const masParty = masPartyOf(mas);

  const grant = async (options: { scope?: Parameters<LocalDaemonFixture['issueGrant']>[1]['scope']; maxSecurityTier?: SecurityTier } = {}) =>
    fixture.issueGrant(controller, {
      ...(options.scope !== undefined ? { scope: options.scope } : {}),
      ...(options.maxSecurityTier !== undefined ? { maxSecurityTier: options.maxSecurityTier } : {}),
    });

  const seal = async (input: {
    kind: EnvelopeKind;
    payload: unknown;
    seq: number;
    auth?: { grant: ControllerGrant };
    now?: number;
  }): Promise<Envelope> => sealEnvelope({
    kind: input.kind,
    from: controller.party,
    to: masParty,
    networkId: fixture.networkId,
    payload: input.payload,
    seq: input.seq,
    signer: {
      alg: 'P256-SHA256',
      publicKey: controller.sign.publicKey,
      sign: async (data) => {
        const { signP256 } = await import('@mebular/mobile-protocol');
        return signP256(controller.sign.privateKey, data);
      },
    },
    ...(input.auth !== undefined ? { auth: input.auth } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
  });

  const send = async (input: {
    kind: EnvelopeKind;
    payload: unknown;
    seq: number;
    auth?: { grant: ControllerGrant };
    now?: number;
    route?: { topicId: string; relayUrl?: string };
  }): Promise<Envelope[]> => {
    const envelope = await seal(input);
    await loopback.inject(envelope, input.route ?? { topicId: 'controller-topic' });
    return loopback.take().map((entry) => entry.envelope);
  };

  return {
    fixture,
    service,
    loopback,
    mas,
    network,
    controller,
    device,
    config,
    stateDir,
    policy,
    daemonHttp,
    audit,
    grant,
    seal,
    send,
    close: async () => {
      await service.stop();
      await fixture.stop();
      await rm(stateDir, { recursive: true, force: true });
    },
  };
}

export async function makePairRequest(ctx: TestContext): Promise<PairRequest> {
  const base = {
    sessionId: ctx.fixture.pairingSessionId,
    secret: ctx.fixture.pairingSecret,
    networkId: ctx.fixture.networkId,
    masId: ctx.mas.id,
    controller: {
      id: ctx.controller.id,
      signPublicKey: ctx.controller.sign.publicKey,
      encPublicKey: ctx.controller.enc.publicKey,
      platform: 'ios' as const,
      name: 'Test Phone',
      appVersion: '0.4.0',
      protocolVersion: 1 as const,
    },
  };
  const signature = await signP256(
    ctx.controller.sign.privateKey,
    canonicalBytes(pairRequestProofSigningPayload(base)),
  );
  return {
    ...base,
    controllerProof: { sigAlg: 'P256-SHA256', signature: bytesToBase64Url(signature) },
  };
}

export async function makeAccessRequest(
  device: DeviceIdentity & { name: string },
  options: {
    requestId?: string;
    nonce?: string;
    issuedAt?: number;
    expiresAt?: number;
    networkHint?: { id?: string; name?: string };
    relayUrl?: string;
    topicId?: string;
    topicToken?: string;
  } = {},
): Promise<AccessRequestPayload> {
  const now = Date.now();
  const unsigned: Omit<AccessRequestPayload, 'signature'> = {
    v: 1,
    type: 'access',
    requestId: options.requestId ?? randomUUID(),
    device: { id: device.id, publicKey: device.sign.publicKey, name: device.name, platform: 'macos' },
    response: {
      publicKey: device.enc.publicKey,
      relayUrl: options.relayUrl ?? 'https://relay.example',
      topicId: options.topicId ?? 'device-response-topic',
      ...(options.topicToken !== undefined ? { topicToken: options.topicToken } : {}),
    },
    ...(options.networkHint !== undefined ? { networkHint: options.networkHint } : {}),
    nonce: options.nonce ?? bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16))),
    issuedAt: options.issuedAt ?? now,
    expiresAt: options.expiresAt ?? now + 10 * 60_000,
    sigAlg: 'Ed25519',
  };
  const signature = await signEd25519(device.sign.privateKey, new TextEncoder().encode(canonicalJson(unsigned)));
  return { ...unsigned, signature: bytesToBase64Url(signature) };
}

export async function makeApproval(input: {
  request: AccessRequestPayload;
  controller: ControllerIdentity;
  grant: ControllerGrant;
  decision?: 'approve' | 'deny';
  tier?: SecurityTier;
  namespace?: string;
  nonce?: string;
  ts?: number;
  requestHash?: string;
}): Promise<AccessApproval> {
  const requestHash = input.requestHash ?? await accessRequestHash(input.request);
  return signAccessApproval({
    grantId: input.grant.grantId,
    requestHash,
    decision: input.decision ?? 'approve',
    tier: input.tier ?? 'low',
    namespace: input.namespace ?? 'default',
    nonce: input.nonce ?? bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16))),
    ts: input.ts ?? Date.now(),
  }, input.controller.sign.privateKey);
}

export async function openAsDevice<T>(envelope: Envelope, device: DeviceIdentity, networkId: string): Promise<T> {
  const opened = await openEnvelope<T>(envelope, {
    recipientEncPrivateKey: device.enc.privateKey,
    recipientParty: device.party,
    networkId,
  });
  return opened.payload;
}

export function taskPayload(clientRequestId: string, intent = 'run the test suite'): TaskSubmit {
  return { clientRequestId, intent, capability: 'test', priority: 'normal' };
}

export async function controllerIdFor(signPublicKey: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(signPublicKey));
}
