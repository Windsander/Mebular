import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import {
  accessRequestHash,
  bytesToBase64,
  bytesToBase64Url,
  canonicalBytes,
  canonicalDeviceCertificateData,
  generateEd25519KeyPair,
  hexToBytes,
  mobileTaskId,
  sha256Hex,
  signControllerGrant,
  signEd25519,
  verifyAccessApproval,
  verifyAccessRequestSignature,
  verifyControllerGrant,
  verifyPairRequestProof,
  type AccessApproval,
  type AccessRequestPayload,
  type ControllerGrant,
  type ControllerScope,
  type ControllerRevokeRecord,
  type DeviceCertificate,
  type PairRequest,
  type SecurityTier,
} from '@mebular/mobile-protocol';
import type { ControllerIdentity } from './keys.js';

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

export interface FixtureOptions {
  networkName?: string;
  securityLevel?: FixtureSecurityLevel;
  admitted?: string[];
  controllerScopes?: ControllerScope[];
  maxSecurityTier?: SecurityTier;
  targets?: FixtureTarget[];
  cards?: unknown[];
  enableGrantEndpoint?: boolean;
  pairingSessionId?: string;
  pairingSecret?: string;
  accessToken?: string;
  mcpToken?: string;
  requirePhoneApproval?: boolean;
  respectTaskId?: boolean;
  noTargets?: boolean;
  denyMobileAccess?: boolean;
}

export interface FixtureRequestRecord {
  method: string;
  path: string;
  body: unknown;
}

/**
 * Local daemon fixture for the PR1 controller surface: pair grant, mobile-access
 * (daemon-internal approval + invitation + certificate issuance), controller
 * policy, and the existing MCP task tools. Real HTTP server; no production mock
 * of the MAS path.
 */
export class LocalDaemonFixture {
  readonly networkName: string;
  readonly masterPublicKey: string;
  readonly networkId: string;
  readonly issuerDeviceId = 'daemon-device-1';
  readonly issuerPublicKeyHex: string;
  readonly issuerCertificate: DeviceCertificate;
  readonly accessToken: string;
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
  deviceRevokes: Array<Record<string, unknown>> = [];
  readonly requests: FixtureRequestRecord[] = [];
  readonly mcpCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  readonly tasks = new Map<string, FixtureTask>();
  readonly mobileAccessResults = new Map<string, Record<string, unknown>>();
  mobileAccessCount = 0;
  approvalCreateCount = 0;
  approvalApproveCount = 0;
  taskSubmitCount = 0;
  private server: Server | null = null;
  private baseUrl = '';
  private taskCounter = 0;
  private readonly options: FixtureOptions;
  private masterPrivateKey: CryptoKey | null = null;
  private issuerPrivateKey: CryptoKey | null = null;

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
    this.accessToken = options.accessToken ?? 'mobile-access-token';
    this.mcpToken = options.mcpToken ?? 'mcp-token';
    this.pairingSessionId = options.pairingSessionId ?? '11111111-1111-4111-8111-111111111111';
    this.pairingSecret = options.pairingSecret ?? bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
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
    this.masterPrivateKey = master.privateKey;
    this.issuerPrivateKey = issuer.privateKey;
    this.masterPublicKey = bytesToBase64Url(hexToBytes(master.publicKey));
    this.networkId = await sha256Hex(hexToBytes(master.publicKey));
    this.issuerPublicKeyHex = issuer.publicKey;
    const unsigned: DeviceCertificate = {
      deviceId: this.issuerDeviceId,
      devicePublicKey: issuer.publicKey,
      createdAt: 1,
      metadata: { name: 'fixture daemon' },
      signature: '',
    };
    const signature = await signEd25519(master.privateKey, new TextEncoder().encode(canonicalDeviceCertificateData(unsigned)));
    this.issuerCertificate = { ...unsigned, signature: bytesToBase64(signature) };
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
      issuerPrivateKey: this.issuerPrivateKey!,
    });
  }

  advanceTask(taskId: string, status: string, options: { resultRef?: string; reason?: string } = {}): void {
    const task = this.tasks.get(taskId);
    if (task === undefined) throw new Error('fixture task not found');
    task.status = status;
    task.attempts += status === 'running' ? 1 : 0;
    task.lastEventId = `event-${this.taskCounter += 1}`;
    if (options.resultRef !== undefined) task.resultRef = options.resultRef;
    if (options.reason !== undefined) task.reason = options.reason;
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(`${JSON.stringify(body)}\n`);
  }

  private authorized(req: IncomingMessage): boolean {
    return req.headers.authorization === `Bearer ${this.accessToken}`;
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

  private async issueDeviceCertificate(
    deviceId: string,
    devicePublicKey: string,
  ): Promise<{ certificate: DeviceCertificate; chain: DeviceCertificate[] }> {
    const unsigned: DeviceCertificate = {
      deviceId,
      devicePublicKey: devicePublicKey.toLowerCase(),
      createdAt: Date.now(),
      metadata: { name: 'fixture device' },
      issuer: { deviceId: this.issuerDeviceId, publicKey: this.issuerPublicKeyHex },
      signature: '',
    };
    const signature = await signEd25519(
      this.issuerPrivateKey!,
      new TextEncoder().encode(canonicalDeviceCertificateData(unsigned)),
    );
    const certificate: DeviceCertificate = { ...unsigned, signature: bytesToBase64(signature) };
    return { certificate, chain: [certificate, this.issuerCertificate] };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.baseUrl);
    const path = url.pathname;
    const body = await this.readBody(req);
    if (path !== '/healthz' && path !== '/app/embed/info' && path !== '/mcp') {
      this.requests.push({ method: req.method ?? '', path, body });
    }
    if (path === '/healthz') return this.sendJson(res, 200, { status: 'ok', name: 'fixture', version: '0.4.0' });
    if (path === '/app/embed/info') return this.sendJson(res, 200, { ok: true, name: 'mebular', version: '0.4.0', mcpUrl: `${this.baseUrl}/mcp` });
    if (path === '/mcp') return this.handleMcp(req, res, body);
    if (!this.authorized(req)) return this.sendJson(res, 401, { error: 'unauthorized' });

    if (req.method === 'GET' && path === '/admin/api/controllers/policy') {
      return this.sendJson(res, 200, {
        level: this.securityLevel,
        admitted: this.admitted,
        controllerGrants: this.controllerGrants,
        controllerRevokes: this.controllerRevokes,
        deviceRevokes: this.deviceRevokes,
      });
    }
    if (req.method === 'GET' && path === '/admin/api/config') {
      return this.sendJson(res, 200, { config: { encryption: {} } });
    }
    if (req.method === 'GET' && path === '/admin/api/overview') {
      return this.sendJson(res, 200, { cloud: { name: this.networkName } });
    }
    if (req.method === 'POST' && path === '/admin/api/controllers/grant') {
      if (this.options.enableGrantEndpoint === false) return this.sendJson(res, 404, { error: 'not_found' });
      const input = body as Record<string, unknown>;
      if (input.sessionId !== this.pairingSessionId) return this.sendJson(res, 409, { error: 'pairing_expired' });
      if (input.secret !== this.pairingSecret) return this.sendJson(res, 409, { error: 'pairing_secret_invalid' });
      const pairRequest = input as unknown as PairRequest;
      try {
        await verifyPairRequestProof(pairRequest);
      } catch {
        return this.sendJson(res, 401, { error: 'controller_proof_invalid' });
      }
      if (pairRequest.networkId !== this.networkId) return this.sendJson(res, 401, { error: 'network_mismatch' });
      const controller = input.controller as Record<string, unknown>;
      try {
        await verifyControllerGrantPlaceholder(controller);
      } catch {
        return this.sendJson(res, 401, { error: 'controller_invalid' });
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
    if (req.method === 'POST' && path === '/admin/api/controllers/mobile-access') {
      return this.handleMobileAccess(res, body);
    }
    return this.sendJson(res, 404, { error: 'not_found' });
  }

  private async handleMobileAccess(res: ServerResponse, body: unknown): Promise<void> {
    const input = body as Record<string, unknown>;
    const grant = input.grant as ControllerGrant;
    const request = input.request as AccessRequestPayload;
    const approval = input.approval as AccessApproval;
    const namespace = typeof input.namespace === 'string' ? input.namespace : '';
    const tier = input.tier as SecurityTier;
    if (grant === null || typeof grant !== 'object' || request === null || typeof request !== 'object' || approval === null || typeof approval !== 'object') {
      return this.sendJson(res, 400, { error: 'bad_request' });
    }
    const grantCheck = await verifyControllerGrant(grant, {
      masterPublicKey: this.masterPublicKey,
      requiredScope: 'access.approve',
      requiredTier: tier,
      isIssuerAdmitted: () => true,
    });
    if (!grantCheck.ok) return this.sendJson(res, 403, { error: 'grant_invalid' });
    if (!(await verifyAccessRequestSignature(request))) return this.sendJson(res, 403, { error: 'access_denied' });
    if (request.expiresAt <= Date.now()) return this.sendJson(res, 409, { error: 'access_expired' });
    if (this.options.denyMobileAccess === true) return this.sendJson(res, 403, { error: 'access_denied' });

    const accessKey = `${request.requestId}\u0000${request.device.id}`;
    const cached = this.mobileAccessResults.get(accessKey);
    if (cached !== undefined) return this.sendJson(res, 200, cached);
    this.mobileAccessCount += 1;

    const needsApproval = tier === 'high' || this.securityLevel === 'high' || this.options.requirePhoneApproval === true;
    let securityApproval: Record<string, unknown> | undefined;
    if (needsApproval) {
      if (approval.namespace !== namespace) return this.sendJson(res, 403, { error: 'approval_invalid' });
      try {
        await verifyAccessApproval(approval, request, grant, { now: Date.now() });
      } catch {
        return this.sendJson(res, 403, { error: 'approval_invalid' });
      }
      const approvalId = randomUUID();
      this.approvalCreateCount += 1;
      const nonce = randomUUID();
      const issuedAt = Date.now();
      const cosignData = {
        approvalId,
        op: 'join',
        approver: this.issuerDeviceId,
        digest: await accessRequestHash(request),
        pairingCode: 'ABCD-EFGH',
        nonce,
        issuedAt,
        expiresAt: issuedAt + 10 * 60_000,
      };
      const signature = await signEd25519(
        this.issuerPrivateKey!,
        new TextEncoder().encode(JSON.stringify(cosignData)),
      );
      securityApproval = {
        approvalId,
        nonce,
        initiator: request.device.id,
        cosign: {
          v: 1,
          ...cosignData,
          approverCertificateChain: [this.issuerCertificate],
          signature: bytesToBase64(signature),
        },
      };
      this.approvalApproveCount += 1;
    }

    const identity = await this.issueDeviceCertificate(request.device.id, request.device.publicKey);
    const result = {
      ok: true,
      requestId: request.requestId,
      namespace,
      identity: {
        deviceId: request.device.id,
        certificate: identity.certificate,
        certificateChain: identity.chain,
      },
      inviter: {
        deviceId: this.issuerDeviceId,
        multiaddrs: ['/ip4/127.0.0.1/tcp/4001/p2p/12D3KooWFixturePeer'],
      },
      ...(securityApproval !== undefined ? { securityApproval } : {}),
    };
    this.mobileAccessResults.set(accessKey, result);
    return this.sendJson(res, 200, result);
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
        result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '0.4.0' } },
      });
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
    let structured: Record<string, unknown>;
    try {
      structured = await this.callTool(name, args);
    } catch {
      return this.sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32603, message: 'tool failed' } });
    }
    return this.sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(structured) }],
        structuredContent: structured,
      },
    });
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

  ensureMobileTaskId(clientRequestId: string): Promise<string> {
    return mobileTaskId(this.networkId, clientRequestId);
  }
}

async function verifyControllerGrantPlaceholder(controller: Record<string, unknown>): Promise<void> {
  if (typeof controller.id !== 'string' || typeof controller.signPublicKey !== 'string' || typeof controller.encPublicKey !== 'string') {
    throw new Error('controller fields missing');
  }
  const id = await sha256Hex(Buffer.from(String(controller.signPublicKey).replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
  if (id !== controller.id) throw new Error('controller id mismatch');
}

void canonicalBytes;
