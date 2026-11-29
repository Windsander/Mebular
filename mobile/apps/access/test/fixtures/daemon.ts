import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import {
  accessRequestHash,
  canonicalDeviceCertificateData,
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  canonicalBytes,
  generateEd25519KeyPair,
  hexToBytes,
  mobileTaskId,
  sha256Hex,
  signControllerGrant,
  signEd25519,
  verifyAccessApprovalSignature,
  verifyAccessRequestSignature,
  verifyP256,
  type AccessApproval,
  type AccessRequestPayload,
  type ControllerGrant,
  type ControllerScope,
  type ControllerRevokeRecord,
  type DeviceCertificate,
  type SecurityTier,
} from '@mebular/mobile-protocol';
import type { ControllerIdentity, DeviceIdentity } from './keys.js';

export type FixtureSecurityLevel = 'low' | 'medium' | 'high';

interface FixtureTarget {
  device: string;
  agent: string;
  kind?: string;
  executable?: boolean;
  capacity?: number;
  concurrency?: number;
  health?: { status?: string };
  reason?: string;
  capabilities?: string[];
  online?: boolean;
}

interface FixtureTask {
  taskId: string;
  intent: string;
  to: { device: string; agent: string };
  status: string;
  resultRef?: string;
  reason?: string;
  lastEventId: string;
  attempts: number;
}

interface FixtureApproval {
  approvalId: string;
  op: 'join';
  decision: 'request' | 'approve' | 'deny';
  initiator: string;
  namespace: string;
  nonce: string;
  digest: string;
  pairingCode: string;
  expiresAt: number;
  issuedAt: number;
  requestHash?: string;
  deviceId?: string;
  devicePublicKey?: string;
  tier?: SecurityTier;
  cosign?: Record<string, unknown>;
}

interface FixtureInvite {
  token: string;
  namespace: string;
  consumed: boolean;
  securityApproval?: { approvalId: string; nonce: string; initiator: string; cosign: Record<string, unknown> };
}

export interface FixtureOptions {
  networkName?: string;
  securityLevel?: FixtureSecurityLevel;
  admitted?: string[];
  controllerScopes?: ControllerScope[];
  maxSecurityTier?: SecurityTier;
  targets?: FixtureTarget[];
  cards?: unknown[];
  enableGrantEndpoint?: boolean;
  grantEndpointStatus?: number;
  pairingSessionId?: string;
  pairingSecret?: string;
  adminToken?: string;
  mcpToken?: string;
  rejectSelfApproval?: boolean;
  ignoreInitiator?: boolean;
  requireApprovalForInvite?: boolean;
  requireControllerProof?: boolean;
  requireApprovalProof?: boolean;
  respectTaskId?: boolean;
  noTargets?: boolean;
}

export interface FixtureRequestRecord {
  method: string;
  path: string;
  body: unknown;
}

/**
 * Local daemon fixture: a real HTTP server implementing the daemon admin, MCP,
 * invite and join endpoints. It is a test fixture, not a production transport
 * and not a production mock of the MAS path.
 */
export class LocalDaemonFixture {
  readonly networkName: string;
  readonly masterPublicKey: string;
  readonly networkId: string;
  readonly issuerDeviceId = 'daemon-device-1';
  readonly issuerPublicKeyHex: string;
  readonly issuerCertificate: DeviceCertificate;
  readonly adminToken: string;
  readonly mcpToken: string;
  readonly pairingSessionId: string;
  readonly pairingSecret: string;
  securityLevel: FixtureSecurityLevel;
  admitted: string[];
  controllerScopes: ControllerScope[];
  maxSecurityTier: SecurityTier;
  targets: FixtureTarget[];
  cards: unknown[];
  controllerRevokes: ControllerRevokeRecord[] = [];
  controllerGrants: string[] = [];
  deviceRevokes: string[] = [];
  readonly requests: FixtureRequestRecord[] = [];
  readonly mcpCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  readonly approvals = new Map<string, FixtureApproval>();
  readonly invites = new Map<string, FixtureInvite>();
  readonly tasks = new Map<string, FixtureTask>();
  approvalCreateCount = 0;
  approvalApproveCount = 0;
  inviteCount = 0;
  joinCount = 0;
  taskSubmitCount = 0;
  private server: Server | null = null;
  private readonly csrfToken = randomUUID().replace(/-/g, '');
  private baseUrl = '';
  private taskCounter = 0;
  private readonly options: FixtureOptions;
  private readonly masterPrivateKey: CryptoKey;
  private readonly issuerPrivateKey: CryptoKey;

  constructor(options: FixtureOptions = {}) {
    this.options = options;
    this.networkName = options.networkName ?? 'Test Network';
    this.securityLevel = options.securityLevel ?? 'low';
    this.admitted = options.admitted ?? [this.issuerDeviceId];
    this.controllerScopes = options.controllerScopes ?? ['access.approve', 'access.invite', 'task.submit', 'task.read', 'controller.self.revoke'];
    this.maxSecurityTier = options.maxSecurityTier ?? 'high';
    this.targets = options.targets ?? [
      {
        device: 'peer-device-1',
        agent: 'worker',
        kind: 'command',
        executable: true,
        capacity: 2,
        health: { status: 'ok' },
        capabilities: ['code', 'test'],
        online: true,
      },
    ];
    this.cards = options.cards ?? [];
    this.adminToken = options.adminToken ?? 'admin-token';
    this.mcpToken = options.mcpToken ?? 'mcp-token';
    this.pairingSessionId = options.pairingSessionId ?? 'pairing-session-1';
    this.pairingSecret = options.pairingSecret ?? bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    void generateEd25519KeyPair;
    // Constructor cannot be async; key generation is done in start().
    this.masterPrivateKey = null as unknown as CryptoKey;
    this.issuerPrivateKey = null as unknown as CryptoKey;
    this.masterPublicKey = '';
    this.networkId = '';
    this.issuerPublicKeyHex = '';
    this.issuerCertificate = null as unknown as DeviceCertificate;
  }

  get url(): string {
    return this.baseUrl;
  }

  async start(): Promise<void> {
    const master = await generateEd25519KeyPair();
    const issuer = await generateEd25519KeyPair();
    (this as { masterPrivateKey: CryptoKey }).masterPrivateKey = master.privateKey;
    (this as { issuerPrivateKey: CryptoKey }).issuerPrivateKey = issuer.privateKey;
    (this as { masterPublicKey: string }).masterPublicKey = bytesToBase64Url(hexToBytes(master.publicKey));
    (this as { networkId: string }).networkId = await sha256Hex(hexToBytes(master.publicKey));
    (this as { issuerPublicKeyHex: string }).issuerPublicKeyHex = issuer.publicKey;
    const unsigned: DeviceCertificate = {
      deviceId: this.issuerDeviceId,
      devicePublicKey: issuer.publicKey,
      createdAt: 1,
      metadata: { name: 'fixture daemon' },
      signature: '',
    };
    const signature = await signEd25519(master.privateKey, new TextEncoder().encode(canonicalDeviceCertificateData(unsigned)));
    (this as { issuerCertificate: DeviceCertificate }).issuerCertificate = {
      ...unsigned,
      signature: bytesToBase64(signature),
    };
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch((error) => {
        this.sendJson(res, 500, { ok: false, error: String((error as Error).message ?? 'fixture error') });
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen({ host: '127.0.0.1', port: 0 }, () => resolve());
    });
    const address = this.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    this.baseUrl = `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server !== null) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async issueGrant(
    controller: ControllerIdentity,
    options: {
      scope?: ControllerScope[];
      maxSecurityTier?: SecurityTier;
      expiresAt?: number;
      issuedAt?: number;
      grantId?: string;
    } = {},
  ): Promise<ControllerGrant> {
    const now = Date.now();
    return signControllerGrant({
      grant: {
        v: 1,
        grantId: options.grantId ?? randomUUID(),
        network: { id: this.networkId, name: this.networkName, masterPublicKey: this.masterPublicKey },
        subject: {
          id: controller.id,
          signPublicKey: controller.sign.publicKey,
          encPublicKey: controller.enc.publicKey,
          platform: 'ios',
          name: 'Test Phone',
        },
        issuer: { deviceId: this.issuerDeviceId, certificateChain: [this.issuerCertificate] },
        scope: options.scope ?? this.controllerScopes,
        maxSecurityTier: options.maxSecurityTier ?? this.maxSecurityTier,
        issuedAt: options.issuedAt ?? now - 1_000,
        expiresAt: options.expiresAt ?? now + 60 * 60_000,
        nonce: randomUUID(),
      },
      issuerPrivateKey: this.issuerPrivateKey,
    });
  }

  advanceTask(
    taskId: string,
    status: string,
    options: { resultRef?: string; reason?: string } = {},
  ): void {
    const task = this.tasks.get(taskId);
    if (task === undefined) throw new Error('fixture task not found');
    task.status = status;
    task.attempts += status === 'running' ? 1 : 0;
    task.lastEventId = `event-${this.taskCounter += 1}`;
    if (options.resultRef !== undefined) task.resultRef = options.resultRef;
    if (options.reason !== undefined) task.reason = options.reason;
  }

  private sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    for (const [key, value] of Object.entries(extraHeaders)) res.setHeader(key, value);
    res.end(`${JSON.stringify(body)}\n`);
  }

  private async verifyControllerProof(
    proof: unknown,
    controller: Record<string, unknown>,
    sessionId: string,
  ): Promise<boolean> {
    if (proof === null || typeof proof !== 'object' || Array.isArray(proof)) return false;
    const record = proof as Record<string, unknown>;
    if (record.v !== 1 || record.sessionId !== sessionId || record.controllerId !== controller.id) return false;
    if (record.envelope === null || typeof record.envelope !== 'object' || Array.isArray(record.envelope)) return false;
    const envelope = record.envelope as Record<string, unknown>;
    if (envelope.kind !== 'pair.request' || envelope.sigAlg !== 'P256-SHA256' || typeof envelope.sig !== 'string') return false;
    const from = envelope.from as Record<string, unknown> | undefined;
    if (from === undefined || from.id !== controller.id || from.signPublicKey !== controller.signPublicKey || from.encPublicKey !== controller.encPublicKey) {
      return false;
    }
    const signed = {
      v: envelope.v,
      id: envelope.id,
      kind: envelope.kind,
      from: envelope.from,
      to: envelope.to,
      seq: envelope.seq,
      ts: envelope.ts,
      nonce: envelope.nonce,
      enc: envelope.enc,
      ciphertext: envelope.ciphertext,
      ...(envelope.auth !== undefined ? { auth: envelope.auth } : {}),
      sigAlg: envelope.sigAlg,
    };
    try {
      return await verifyP256(
        String(controller.signPublicKey),
        base64UrlToBytes(envelope.sig),
        canonicalBytes(signed),
      );
    } catch {
      return false;
    }
  }

  private async verifyAccessApprovalProof(input: Record<string, unknown>): Promise<{
    deviceId: string;
    devicePublicKey: string;
    tier: SecurityTier;
    requestHash: string;
  } | null> {
    const device = input.device;
    const request = input.deviceRequest;
    const approval = input.accessApproval;
    const grant = input.controllerGrant;
    if (device === null || typeof device !== 'object' || Array.isArray(device)) return null;
    if (request === null || typeof request !== 'object' || Array.isArray(request)) return null;
    if (approval === null || typeof approval !== 'object' || Array.isArray(approval)) return null;
    if (grant === null || typeof grant !== 'object' || Array.isArray(grant)) return null;
    const deviceRecord = device as Record<string, unknown>;
    const requestRecord = request as unknown as AccessRequestPayload;
    const approvalRecord = approval as unknown as AccessApproval;
    const grantRecord = grant as unknown as ControllerGrant;
    if (typeof deviceRecord.id !== 'string' || typeof deviceRecord.publicKey !== 'string') return null;
    if (deviceRecord.id !== await sha256Hex(hexToBytes(deviceRecord.publicKey))) return null;
    if (requestRecord.device?.id !== deviceRecord.id || requestRecord.device?.publicKey !== deviceRecord.publicKey) return null;
    if (approvalRecord.namespace !== input.namespace) return null;
    if (approvalRecord.grantId !== grantRecord.grantId) return null;
    if (approvalRecord.requestHash !== await accessRequestHash(requestRecord)) return null;
    if (!(await verifyAccessRequestSignature(requestRecord))) return null;
    if (!(await verifyAccessApprovalSignature(approvalRecord, grantRecord))) return null;
    return {
      deviceId: deviceRecord.id,
      devicePublicKey: deviceRecord.publicKey,
      tier: approvalRecord.tier,
      requestHash: approvalRecord.requestHash,
    };
  }

  private authorized(req: IncomingMessage): boolean {
    return req.headers.authorization === `Bearer ${this.adminToken}`;
  }

  private csrfValid(req: IncomingMessage): boolean {
    return req.headers['x-mebular-csrf'] === this.csrfToken
      && typeof req.headers.cookie === 'string'
      && req.headers.cookie.includes(`mebular_csrf=${this.csrfToken}`);
  }

  private async readBody(req: IncomingMessage): Promise<unknown> {
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    if (raw.trim() === '') return {};
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.baseUrl);
    const path = url.pathname;
    const body = await this.readBody(req);
    if (path !== '/healthz' && path !== '/console/' && path !== '/app/embed/info' && path !== '/mcp' && path !== '/mebular/join') {
      this.requests.push({ method: req.method ?? '', path, body });
    }
    if (path === '/healthz') {
      return this.sendJson(res, 200, { status: 'ok', name: 'fixture', version: '0.4.0' });
    }
    if (path === '/app/embed/info') {
      return this.sendJson(res, 200, { ok: true, name: 'mebular', version: '0.4.0', mcpUrl: `${this.baseUrl}/mcp` });
    }
    if (path === '/console/') {
      res.statusCode = 200;
      res.setHeader('content-type', 'text/html');
      res.setHeader('x-mebular-csrf', this.csrfToken);
      res.setHeader('set-cookie', `mebular_csrf=${this.csrfToken}; Path=/; SameSite=Strict`);
      res.end('<!doctype html><title>fixture</title>');
      return;
    }
    if (path === '/mcp') {
      return this.handleMcp(req, res, body);
    }
    if (path === '/mebular/join') {
      return this.handleJoin(req, res, body);
    }

    if (!this.authorized(req)) return this.sendJson(res, 401, { error: 'unauthorized' });

    if (req.method === 'GET' && path === '/admin/api/security') {
      return this.sendJson(res, 200, {
        ok: true,
        level: this.securityLevel,
        admitted: this.admitted,
        coreTierAvailable: true,
        pendingApprovals: [...this.approvals.values()].filter((approval) => approval.decision === 'request'),
        recentApprovals: [...this.approvals.values()],
        controllerGrants: this.controllerGrants,
        controllerRevokes: this.controllerRevokes,
        deviceRevokes: this.deviceRevokes.map((subject) => ({ subject })),
      });
    }
    if (req.method === 'GET' && path === '/admin/api/policy') {
      return this.sendJson(res, 200, [
        ...this.controllerRevokes.map((record) => ({ type: 'controller_revoke', controllerRevoke: record })),
        ...this.deviceRevokes.map((subject) => ({ type: 'device_revoke', subject })),
      ]);
    }
    if (req.method === 'GET' && path === '/admin/api/config') {
      return this.sendJson(res, 200, { config: { encryption: {} } });
    }
    if (req.method === 'GET' && path === '/admin/api/overview') {
      return this.sendJson(res, 200, { cloud: { name: this.networkName } });
    }
    if (path === '/admin/api/controllers/grant') {
      if (this.options.enableGrantEndpoint === false) return this.sendJson(res, 404, { error: 'not_found' });
      if (this.options.grantEndpointStatus !== undefined) {
        return this.sendJson(res, this.options.grantEndpointStatus, { error: 'not_available' });
      }
      const input = body as Record<string, unknown>;
      if (input.sessionId !== this.pairingSessionId) {
        return this.sendJson(res, 409, { error: 'pairing_expired' });
      }
      if (input.secret !== this.pairingSecret) {
        return this.sendJson(res, 409, { error: 'pairing_secret_invalid' });
      }
      const controller = input.controller as Record<string, unknown>;
      if (this.options.requireControllerProof !== false) {
        const proofValid = await this.verifyControllerProof(input.controllerProof, controller, String(input.sessionId));
        if (!proofValid) return this.sendJson(res, 401, { error: 'controller_proof_invalid' });
      }
      const grant = await this.issueGrant({
        sign: { privateKey: null as unknown as CryptoKey, publicKey: String(controller.signPublicKey) },
        enc: { privateKey: null as unknown as CryptoKey, publicKey: String(controller.encPublicKey) },
        id: String(controller.id),
        party: {
          role: 'controller',
          id: String(controller.id),
          signPublicKey: String(controller.signPublicKey),
          encPublicKey: String(controller.encPublicKey),
        },
      });
      return this.sendJson(res, 200, { ok: true, grant });
    }
    if (path === '/admin/api/security/approvals' && req.method === 'POST') {
      if (!this.csrfValid(req)) return this.sendJson(res, 403, { error: 'forbidden' });
      const input = body as Record<string, unknown>;
      if (input.op !== 'join' || typeof input.namespace !== 'string') {
        return this.sendJson(res, 400, { error: 'bad_request' });
      }
      const proof = this.options.requireApprovalProof === false ? null : await this.verifyAccessApprovalProof(input);
      if (this.options.requireApprovalProof !== false && proof === null) {
        return this.sendJson(res, 403, { error: 'approval_invalid' });
      }
      const initiator = this.options.ignoreInitiator === true
        ? this.issuerDeviceId
        : typeof input.initiator === 'string' && input.initiator.length > 0
          ? input.initiator
          : this.issuerDeviceId;
      if (proof !== null && proof.deviceId !== initiator) {
        return this.sendJson(res, 403, { error: 'approval_invalid' });
      }
      const approvalId = randomUUID();
      const nonce = randomUUID();
      const approval: FixtureApproval = {
        approvalId,
        op: 'join',
        decision: 'request',
        initiator,
        namespace: input.namespace,
        nonce,
        digest: randomUUID().replace(/-/g, ''),
        pairingCode: 'ABCD-EFGH',
        expiresAt: Date.now() + 10 * 60_000,
        issuedAt: Date.now(),
        ...(proof !== null
          ? {
              requestHash: proof.requestHash,
              deviceId: proof.deviceId,
              devicePublicKey: proof.devicePublicKey,
              tier: proof.tier,
            }
          : {}),
      };
      this.approvals.set(approvalId, approval);
      this.approvalCreateCount += 1;
      return this.sendJson(res, 201, { ok: true, ...approval });
    }
    const approvalAction = path.match(/^\/admin\/api\/security\/approvals\/([^/]+)\/(approve|deny)$/);
    if (approvalAction !== null && req.method === 'POST') {
      if (!this.csrfValid(req)) return this.sendJson(res, 403, { error: 'forbidden' });
      const approval = this.approvals.get(decodeURIComponent(approvalAction[1]!));
      if (approval === undefined || approval.decision !== 'request') return this.sendJson(res, 404, { error: 'approval_not_found' });
      if (approvalAction[2] === 'deny') {
        approval.decision = 'deny';
        return this.sendJson(res, 200, { ok: true, approvalId: approval.approvalId, decision: 'deny' });
      }
      if (this.options.rejectSelfApproval === true && approval.initiator === this.issuerDeviceId) {
        return this.sendJson(res, 403, { error: 'self_approval' });
      }
      const issuedAt = Date.now();
      const cosignData = {
        approvalId: approval.approvalId,
        op: approval.op,
        approver: this.issuerDeviceId,
        digest: approval.digest,
        pairingCode: approval.pairingCode,
        nonce: approval.nonce,
        issuedAt,
        expiresAt: approval.expiresAt,
      };
      const signature = await signEd25519(
        this.issuerPrivateKey,
        new TextEncoder().encode(JSON.stringify(cosignData)),
      );
      const cosign = {
        v: 1,
        ...cosignData,
        approverCertificateChain: [this.issuerCertificate],
        signature: bytesToBase64(signature),
      };
      approval.decision = 'approve';
      approval.cosign = cosign;
      this.approvalApproveCount += 1;
      return this.sendJson(res, 200, { ok: true, approvalId: approval.approvalId, decision: 'approve', cosign });
    }
    if (path === '/admin/api/invite' && req.method === 'POST') {
      if (!this.csrfValid(req)) return this.sendJson(res, 403, { error: 'forbidden' });
      const input = body as Record<string, unknown>;
      const approvalId = typeof input.approvalId === 'string' ? input.approvalId : undefined;
      const requiresApproval = this.securityLevel === 'high'
        || this.options.requireApprovalForInvite === true
        || approvalId !== undefined;
      let securityApproval: FixtureInvite['securityApproval'];
      if (requiresApproval) {
        const approval = approvalId !== undefined ? this.approvals.get(approvalId) : undefined;
        if (approval === undefined || approval.decision !== 'approve') {
          return this.sendJson(res, 403, { error: 'approval_required' });
        }
        securityApproval = {
          approvalId: approval.approvalId,
          nonce: approval.nonce,
          initiator: approval.initiator,
          cosign: approval.cosign ?? {},
        };
      }
      const namespace = typeof input.namespace === 'string' ? input.namespace : 'default';
      const token = randomUUID().replace(/-/g, '');
      this.invites.set(token, { token, namespace, consumed: false, ...(securityApproval !== undefined ? { securityApproval } : {}) });
      this.inviteCount += 1;
      return this.sendJson(res, 201, {
        ok: true,
        token,
        endpoint: this.baseUrl,
        namespace,
        expiresAt: Date.now() + 2 * 60_000,
        ...(securityApproval !== undefined ? { securityApproval } : {}),
      });
    }
    return this.sendJson(res, 404, { error: 'not_found' });
  }

  private async handleJoin(_req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
    const input = body as Record<string, unknown>;
    const token = typeof input.token === 'string' ? input.token : '';
    const deviceId = typeof input.deviceId === 'string' ? input.deviceId : '';
    const devicePublicKey = typeof input.devicePublicKey === 'string' ? input.devicePublicKey : '';
    const invite = this.invites.get(token);
    if (invite === undefined || invite.consumed) {
      return this.sendJson(res, 403, { ok: false, error: 'token invalid or consumed' });
    }
    if (!/^[0-9a-f]{64}$/i.test(devicePublicKey)) return this.sendJson(res, 400, { ok: false, error: 'invalid device key' });
    invite.consumed = true;
    const unsigned: DeviceCertificate = {
      deviceId,
      devicePublicKey: devicePublicKey.toLowerCase(),
      createdAt: Date.now(),
      metadata: { name: 'fixture device' },
      issuer: { deviceId: this.issuerDeviceId, publicKey: this.issuerPublicKeyHex },
      signature: '',
    };
    const signature = await signEd25519(this.issuerPrivateKey, new TextEncoder().encode(canonicalDeviceCertificateData(unsigned)));
    const certificate: DeviceCertificate = {
      ...unsigned,
      signature: bytesToBase64(signature),
    };
    this.joinCount += 1;
    return this.sendJson(res, 200, {
      ok: true,
      certificate,
      chain: [certificate, this.issuerCertificate],
      namespace: invite.namespace,
      inviterDeviceId: this.issuerDeviceId,
      inviterMultiaddrs: ['/ip4/127.0.0.1/tcp/4001/p2p/12D3KooWFixturePeer'],
      ...(invite.securityApproval !== undefined ? { securityApproval: invite.securityApproval } : {}),
    });
  }

  private async handleMcp(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
    if (req.method === 'DELETE') {
      res.statusCode = 202;
      res.end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${this.mcpToken}`) {
      return this.sendJson(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } });
    }
    const message = body as Record<string, unknown>;
    const id = message.id;
    if (message.method === 'initialize') {
      return this.sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'fixture', version: '0.4.0' },
        },
      }, { 'mcp-session-id': 'fixture-session' });
    }
    if (message.method === 'notifications/initialized') {
      res.statusCode = 202;
      res.end();
      return;
    }
    if (message.method !== 'tools/call') {
      return this.sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } });
    }
    const params = (message.params ?? {}) as Record<string, unknown>;
    const name = typeof params.name === 'string' ? params.name : '';
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const structured = await this.callTool(name, args);
    return this.sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(structured) }],
        structuredContent: structured,
      },
    }, { 'mcp-session-id': 'fixture-session' });
  }

  private async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.mcpCalls.push({ name, args });
    if (name === 'task_targets') {
      return { ok: true, namespace: 'default', subscribed: ['peer-device-1'], targets: this.options.noTargets === true ? [] : this.targets, cards: this.cards };
    }
    if (name === 'task_submit') {
      if (this.options.noTargets === true) return { ok: false, error: 'NO_TARGET' };
      const clientRequestId = typeof args.clientRequestId === 'string' ? args.clientRequestId : '';
      const requestedTaskId = typeof args.taskId === 'string' ? args.taskId : '';
      const taskId = this.options.respectTaskId === false || requestedTaskId === ''
        ? `fixture-task-${this.taskCounter += 1}`
        : requestedTaskId;
      const existing = this.tasks.get(taskId);
      if (existing !== undefined) return { ok: true, taskId, decision: 'deduped', deduped: true };
      if (clientRequestId === '') return { ok: false, error: 'clientRequestId required' };
      const to = (args.to ?? {}) as Record<string, unknown>;
      if (typeof to.device !== 'string' || typeof to.agent !== 'string') return { ok: false, error: 'target required' };
      this.tasks.set(taskId, {
        taskId,
        intent: typeof args.intent === 'string' ? args.intent : '',
        to: { device: to.device, agent: to.agent },
        status: 'queued',
        lastEventId: `event-${this.taskCounter += 1}`,
        attempts: 0,
      });
      this.taskSubmitCount += 1;
      return { ok: true, taskId, decision: 'dispatched', deduped: false };
    }
    if (name === 'task_status') {
      const taskId = typeof args.taskId === 'string' ? args.taskId : '';
      const task = this.tasks.get(taskId);
      if (task === undefined) return { ok: false, taskId, state: null };
      return {
        ok: true,
        taskId,
        state: {
          taskId,
          status: task.status,
          from: { device: this.issuerDeviceId, agent: 'board' },
          to: task.to,
          intent: task.intent,
          attempts: task.attempts,
          trace: { chain: [] },
          lastEventId: task.lastEventId,
          ...(task.resultRef !== undefined ? { resultRef: task.resultRef } : {}),
          ...(task.reason !== undefined ? { reason: task.reason } : {}),
        },
      };
    }
    if (name === 'task_list') {
      return {
        ok: true,
        count: this.tasks.size,
        tasks: [...this.tasks.values()].map((task) => ({
          taskId: task.taskId,
          status: task.status,
          intent: task.intent,
          from: { device: this.issuerDeviceId, agent: 'board' },
          to: task.to,
          attempts: task.attempts,
          lastEventId: task.lastEventId,
          ...(task.resultRef !== undefined ? { resultRef: task.resultRef } : {}),
          ...(task.reason !== undefined ? { reason: task.reason } : {}),
        })),
      };
    }
    if (name === 'task_cancel') {
      const taskId = typeof args.taskId === 'string' ? args.taskId : '';
      const task = this.tasks.get(taskId);
      if (task === undefined) return { ok: false, taskId, error: 'not_found' };
      if (['done', 'failed'].includes(task.status)) return { ok: false, taskId, reason: 'already-terminal', status: task.status };
      this.advanceTask(taskId, 'failed', { reason: typeof args.reason === 'string' ? args.reason : 'CANCELLED' });
      return { ok: true, taskId, status: 'failed', reason: 'CANCELLED' };
    }
    if (name === 'task_retry') {
      const oldId = typeof args.taskId === 'string' ? args.taskId : '';
      const old = this.tasks.get(oldId);
      if (old === undefined) return { ok: false, taskId: oldId, error: 'not_found' };
      const newId = `fixture-task-${this.taskCounter += 1}`;
      this.tasks.set(newId, {
        taskId: newId,
        intent: old.intent,
        to: { ...old.to },
        status: 'queued',
        lastEventId: `event-${this.taskCounter += 1}`,
        attempts: 0,
      });
      return { ok: true, taskId: newId, retryOf: oldId };
    }
    return { ok: false, error: 'unknown_tool' };
  }

  controllerGrantFor(controller: ControllerIdentity): Promise<ControllerGrant> {
    return this.issueGrant(controller);
  }

  ensureMobileTaskId(clientRequestId: string): Promise<string> {
    return mobileTaskId(this.networkId, clientRequestId);
  }

  deviceIdentityFor(device: DeviceIdentity): DeviceIdentity {
    return device;
  }
}
