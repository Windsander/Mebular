// Mobile v1 · controller grant HTTP 夹具：在原生 Node 进程里启动真实 serve handler。
//
// 与 security-gate 夹具同策略：不让 jest 的 ESM/coverage 模块图加载 serve.mjs；
// 但保留真实 admin 鉴权、CSRF、状态码与 fleet 签名/校验链路。

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashToken, startHttpServer } from '../../../packages/mcp/src/serve.mjs';

const fleet = await import('../../../packages/fleet/dist/index.js');

const b64url = (bytes) => Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const hex = (bytes) => Buffer.from(bytes).toString('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function makeFixture(options = {}) {
  const master = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const masterRaw = new Uint8Array(await crypto.subtle.exportKey('raw', master.publicKey));
  const device = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const deviceRaw = new Uint8Array(await crypto.subtle.exportKey('raw', device.publicKey));
  const createdAt = Date.now();
  const certificate = {
    deviceId: 'device-A',
    devicePublicKey: hex(deviceRaw),
    createdAt,
    metadata: {},
    signature: '',
  };
  const data = new TextEncoder().encode(JSON.stringify({
    deviceId: certificate.deviceId,
    devicePublicKey: certificate.devicePublicKey,
    createdAt: certificate.createdAt,
    metadata: certificate.metadata,
  }));
  certificate.signature = Buffer.from(await crypto.subtle.sign({ name: 'Ed25519' }, master.privateKey, data)).toString('base64');

  const controllerSign = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const controllerEnc = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const signPublicKey = b64url(new Uint8Array(await crypto.subtle.exportKey('raw', controllerSign.publicKey)));
  const encPublicKey = b64url(new Uint8Array(await crypto.subtle.exportKey('raw', controllerEnc.publicKey)));

  const events = [];
  const app = {
    deviceId: 'device-A',
    events,
    getSecurityTier: async () => ({ level: 'low', admitted: ['device-A'], rejections: [] }),
    getBlockedDevices: async () => [],
    getCloudName: async () => ({ name: 'Harness Cloud', author: 'device-A', eventId: 'cloud-1', issuedAt: createdAt, at: createdAt }),
    eventLog: {
      append: async (input) => {
        const event = { id: `policy-${events.length + 1}`, timestamp: Date.now(), author: 'device-A', ...input };
        events.push(event);
        return event;
      },
      listEvents: async () => events,
    },
    identity: {
      getDeviceKey: (deviceId) => deviceId === 'device-A'
        ? {
            deviceId,
            name: 'Device A',
            publicKey: deviceRaw,
            privateKey: device.privateKey,
            createdAt,
            certificate,
            certificateChain: [certificate],
          }
        : undefined,
      getUserMasterPublicKey: () => masterRaw,
    },
  };

  const home = await mkdtemp(join(tmpdir(), 'controller-grant-harness-'));
  const masSign = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const masEnc = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const masSignPublicKey = b64url(new Uint8Array(await crypto.subtle.exportKey('raw', masSign.publicKey)));
  const masEncPublicKey = b64url(new Uint8Array(await crypto.subtle.exportKey('raw', masEnc.publicKey)));
  const masId = createHash('sha256')
    .update(Buffer.from(masSignPublicKey.replace(/-/g, '+').replace(/_/g, '/'), 'base64'))
    .digest('hex');
  const fixtureNetworkId = createHash('sha256').update(masterRaw).digest('hex');
  await mkdir(join(home, 'mobile-access'), { recursive: true });
  if (options.context !== false) await writeFile(join(home, 'mobile-access', 'context.json'), JSON.stringify({
    v: 1,
    network: {
      id: fixtureNetworkId,
      name: 'Harness Cloud',
      masterPublicKey: b64url(masterRaw),
      fingerprint: fleet.controllerNetworkFingerprint(fixtureNetworkId),
    },
    mas: {
      id: masId,
      signPublicKey: masSignPublicKey,
      encPublicKey: masEncPublicKey,
      relayUrls: ['https://relay.example'],
      topicId: 'topic_0123456789abcdef',
    },
  }), 'utf-8');
  const mobileToken = 'mobile-access-token';
  const adminToken = 'memory-admin-token';
  const tokensFile = join(home, 'tokens.json');
  await writeFile(tokensFile, JSON.stringify({
    tokens: [
      { id: 'mobile', sha256: hashToken(mobileToken), scope: ['mobile.access'], revoked: false },
      { id: 'admin', sha256: hashToken(adminToken), scope: ['memory.admin'], revoked: false },
    ],
  }), 'utf-8');

  let joinedToken = null;
  const joinServer = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        joinedToken = JSON.parse(Buffer.from(payload.token, 'base64').toString('utf-8'));
        const certificate = {
          deviceId: payload.deviceId,
          devicePublicKey: payload.devicePublicKey,
          createdAt: Date.now(),
          metadata: {},
          signature: 'test',
        };
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          ok: true,
          certificate,
          chain: [certificate],
          namespace: joinedToken.namespace,
          inviterDeviceId: 'device-A',
          inviterMultiaddrs: ['/ip4/127.0.0.1/tcp/1'],
          ...(joinedToken.securityApproval !== undefined ? { securityApproval: joinedToken.securityApproval } : {}),
        }));
      } catch (error) {
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: false, error: String(error) }));
      }
    });
  });
  await new Promise((resolve) => joinServer.listen(0, '127.0.0.1', resolve));
  const joinEndpoint = `http://127.0.0.1:${joinServer.address().port}`;

  const server = await startHttpServer({
    home,
    app,
    service: { status: async () => ({ running: false }) },
    config: {},
    buildServer: () => ({ connect: async () => undefined, close: async () => undefined }),
    host: '127.0.0.1',
    port: 0,
    auth: 'bearer',
    tokensFile,
    joinEndpoint,
    writesEnabled: true,
    namespace: 'tasks',
  });
  const base = `http://127.0.0.1:${server.port}`;
  const post = async (path, body, options = {}) => {
    const token = options.token === undefined ? mobileToken : options.token;
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const get = async (path, options = {}) => {
    const token = options.token === undefined ? mobileToken : options.token;
    const res = await fetch(`${base}${path}`, {
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}) },
    });
    return { status: res.status, body: await res.json() };
  };
  const close = async () => {
    await new Promise((resolve) => joinServer.close(resolve));
    await server.close();
    await rm(home, { recursive: true, force: true });
  };
  return {
    home,
    app,
    base,
    post,
    get,
    close,
    mobileToken,
    adminToken,
    getJoinedToken: () => joinedToken,
    masterRaw,
    devicePublicKeyHex: hex(deviceRaw),
    signPublicKey,
    encPublicKey,
    controllerSignPrivateKey: controllerSign.privateKey,
    masId,
  };
}

const out = {};
const f = await makeFixture();
const networkId = createHash('sha256').update(f.masterRaw).digest('hex');
const MAS_ID = f.masId;
const OTHER_MAS_ID = 'e'.repeat(64);
const controllerIdFor = (signPublicKey) => createHash('sha256')
  .update(Buffer.from(signPublicKey.replace(/-/g, '+').replace(/_/g, '/'), 'base64'))
  .digest('hex');

async function makeGrantBody(pairing, options = {}) {
  const signPublicKey = options.signPublicKey ?? f.signPublicKey;
  const controller = {
    id: controllerIdFor(signPublicKey),
    signPublicKey,
    encPublicKey: options.encPublicKey ?? f.encPublicKey,
    platform: options.platform ?? 'ios',
    name: options.name ?? 'Harness Phone',
    appVersion: '1.0.0',
    protocolVersion: 1,
  };
  const masId = options.masId ?? MAS_ID;
  const payload = { sessionId: pairing.sessionId, networkId, masId, controller };
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    f.controllerSignPrivateKey,
    new TextEncoder().encode(fleet.canonicalControllerGrantJson(payload)),
  );
  return {
    sessionId: pairing.sessionId,
    secret: pairing.secret,
    networkId,
    masId,
    controller,
    controllerProof: { sigAlg: 'P256-SHA256', signature: b64url(new Uint8Array(signature)) },
  };
}

async function makeMobileAccessProof(grant, options = {}) {
  const device = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const devicePublicKey = hex(new Uint8Array(await crypto.subtle.exportKey('raw', device.publicKey)));
  const now = Date.now();
  const request = {
    v: 1,
    type: 'access',
    requestId: `request-${Math.random().toString(16).slice(2)}`,
    device: {
      id: createHash('sha256').update(Buffer.from(devicePublicKey, 'hex')).digest('hex'),
      publicKey: devicePublicKey,
      name: 'Harness Device',
    },
    response: {
      publicKey: f.encPublicKey,
      relayUrl: 'https://relay.example',
      topicId: 'topic_0123456789abcdef',
    },
    nonce: b64url(new Uint8Array(16).fill(5)),
    issuedAt: now,
    expiresAt: now + 10 * 60_000,
    sigAlg: 'Ed25519',
    signature: '',
  };
  const { signature: _requestSignature, ...unsignedRequest } = request;
  request.signature = b64url(new Uint8Array(await crypto.subtle.sign(
    { name: 'Ed25519' },
    device.privateKey,
    new TextEncoder().encode(fleet.canonicalControllerGrantJson(unsignedRequest)),
  )));
  const approval = {
    grantId: grant.grantId,
    requestHash: fleet.controllerAccessRequestHash(request),
    decision: 'approve',
    tier: options.tier ?? 'high',
    namespace: options.namespace ?? 'tasks',
    nonce: b64url(new Uint8Array(16).fill(6)),
    ts: now,
    sigAlg: 'P256-SHA256',
    signature: '',
  };
  approval.signature = b64url(new Uint8Array(await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    f.controllerSignPrivateKey,
    new Uint8Array(fleet.controllerAccessApprovalSigningBytes(approval)),
  )));
  return {
    grant,
    request,
    approval,
    namespace: approval.namespace,
    tier: approval.tier,
  };
}

try {
  const pairing = await f.post('/admin/api/controllers/pairing', { masId: MAS_ID });
  const pairingPayload = pairing.body.payload;
  const pairingVerified = pairingPayload === undefined
    ? { ok: false, reason: 'missing' }
    : await fleet.verifyControllerPairingPayload(pairingPayload, b64url(f.masterRaw));
  const tamperedPayload = pairingPayload === undefined ? null : structuredClone(pairingPayload);
  if (tamperedPayload !== null) tamperedPayload.mas.relayUrls = ['https://attacker.example'];
  const tamperedVerified = tamperedPayload === null
    ? { ok: false, reason: 'missing' }
    : await fleet.verifyControllerPairingPayload(tamperedPayload, b64url(f.masterRaw));
  out.pairing = {
    status: pairing.status,
    ok: pairing.body.ok,
    sessionIdLength: typeof pairing.body.sessionId === 'string' ? pairing.body.sessionId.length : 0,
    secretLength: typeof pairing.body.secret === 'string' ? pairing.body.secret.length : 0,
    expiresInMs: pairing.body.expiresAt - Date.now(),
    payloadPresent: pairingPayload !== undefined,
    payloadSessionMatches: pairingPayload?.session?.id === pairing.body.sessionId
      && pairingPayload?.session?.secret === pairing.body.secret,
    payloadMasMatches: pairingPayload?.mas?.id === MAS_ID,
    payloadNetworkMatches: pairingPayload?.network?.id === networkId
      && pairingPayload?.network?.masterPublicKey === b64url(f.masterRaw),
    payloadVerified: pairingVerified.ok === true,
    payloadReason: pairingVerified.ok === true ? null : pairingVerified.reason,
    tamperedVerified: tamperedVerified.ok === true,
    tamperedReason: tamperedVerified.ok === true ? null : tamperedVerified.reason,
    issuerMatches: pairingPayload?.issuer?.deviceId === 'device-A',
  };

  const pairingFile = await readFile(join(f.home, 'mobile-controller-pairing.json'), 'utf-8');
  out.pairingFile = {
    mode: process.platform === 'win32' ? 0o600 : (await stat(join(f.home, 'mobile-controller-pairing.json'))).mode & 0o777,
    includesSecret: pairingFile.includes(pairing.body.secret),
    storedSha256: JSON.parse(pairingFile).sessions[0]?.secretSha256,
    expectedSha256: createHash('sha256').update(pairing.body.secret).digest('hex'),
  };

  const grant = await f.post('/admin/api/controllers/grant', await makeGrantBody(pairing.body));
  const grantBody = grant.body.grant;
  const verified = grantBody
    ? await fleet.verifyControllerGrant(grantBody, {
      masterPublicKey: b64url(f.masterRaw),
      now: Date.now(),
      requiredScope: 'task.submit',
      requiredTier: 'high',
      expectedSubjectSignPublicKey: f.signPublicKey,
      isIssuerAdmitted: (deviceId) => deviceId === 'device-A',
    })
    : { ok: false };
  out.grant = {
    status: grant.status,
    ok: grant.body.ok,
    error: grant.body.error,
    message: grant.body.message,
    eventId: grant.body.eventId,
    grantId: grantBody?.grantId,
    networkId: grantBody?.network?.id,
    networkName: grantBody?.network?.name,
    scope: grantBody?.scope,
    maxSecurityTier: grantBody?.maxSecurityTier,
    subjectIdMatches: grantBody?.subject?.id === createHash('sha256').update(Buffer.from(f.signPublicKey.replace(/-/g, '+').replace(/_/g, '/'), 'base64')).digest('hex'),
    verifyOk: verified.ok,
    verifyReason: verified.ok ? null : verified.reason,
    eventType: f.app.events.find((event) => event.type === 'controller_grant')?.type,
    eventGrantId: f.app.events.find((event) => event.type === 'controller_grant')?.data?.controllerGrant?.grantId,
    responseIncludesSecret: JSON.stringify(grant.body).includes(pairing.body.secret),
  };

  const replay = await f.post('/admin/api/controllers/grant', await makeGrantBody(pairing.body));
  out.replay = { status: replay.status, error: replay.body.error };

  const unknown = await f.post('/admin/api/controllers/grant', {
    ...(await makeGrantBody(pairing.body)),
    sessionId: 'missing-session',
  });
  out.unknown = { status: unknown.status, error: unknown.body.error };

  const pairing2 = await f.post('/admin/api/controllers/pairing', {});
  const wrongSecret = `${pairing2.body.secret}x`;
  const wrongBody = await makeGrantBody(pairing2.body, { platform: 'android', name: 'Harness Phone 2' });
  const wrong = await f.post('/admin/api/controllers/grant', { ...wrongBody, secret: wrongSecret });
  const retry = await f.post('/admin/api/controllers/grant', await makeGrantBody(pairing2.body, {
    platform: 'android',
    name: 'Harness Phone 2',
  }));
  out.wrongSecret = {
    status: wrong.status,
    error: wrong.body.error,
    leaksSecret: JSON.stringify(wrong.body).includes(wrongSecret),
    retryStatus: retry.status,
    retryOk: retry.body.ok,
    retryError: retry.body.error,
    retryMessage: retry.body.message,
    retryGrantId: retry.body.grant?.grantId,
  };

  // 可预检的本机身份失败不能消费一次性 session：恢复身份后同一 session 仍可签发。
  const pairingIdentity = await f.post('/admin/api/controllers/pairing', {});
  const controllerBody = await makeGrantBody(pairingIdentity.body, { name: 'Harness Phone Identity' });
  const originalGetDeviceKey = f.app.identity.getDeviceKey;
  f.app.identity.getDeviceKey = () => undefined;
  const identityUnavailable = await f.post('/admin/api/controllers/grant', controllerBody);
  const identity = originalGetDeviceKey('device-A');
  f.app.identity.getDeviceKey = () => ({
    ...identity,
    certificateChain: [{ ...identity.certificate, signature: 'AAAA' }],
  });
  const chainInvalid = await f.post('/admin/api/controllers/grant', controllerBody);
  f.app.identity.getDeviceKey = originalGetDeviceKey;
  const identityRetry = await f.post('/admin/api/controllers/grant', controllerBody);
  out.identityPrecheck = {
    unavailableStatus: identityUnavailable.status,
    unavailableError: identityUnavailable.body.error,
    chainInvalidStatus: chainInvalid.status,
    chainInvalidError: chainInvalid.body.error,
    retryStatus: identityRetry.status,
    retryOk: identityRetry.body.ok,
    retryGrantId: identityRetry.body.grant?.grantId,
  };

  const pairingCloud = await f.post('/admin/api/controllers/pairing', {});
  const cloudBody = await makeGrantBody(pairingCloud.body, { name: 'Harness Phone Cloud' });
  const originalGetCloudName = f.app.getCloudName;
  f.app.getCloudName = async () => {
    throw new Error('cloud name unavailable');
  };
  const cloudUnavailable = await f.post('/admin/api/controllers/grant', cloudBody);
  f.app.getCloudName = originalGetCloudName;
  const cloudRetry = await f.post('/admin/api/controllers/grant', cloudBody);
  out.cloudPrecheck = {
    unavailableStatus: cloudUnavailable.status,
    unavailableError: cloudUnavailable.body.error,
    retryStatus: cloudRetry.status,
    retryOk: cloudRetry.body.ok,
  };

  // 公钥必须是 65 字节未压缩 P-256（0x04）；不合法请求不消费 session。
  const pairingBadKey = await f.post('/admin/api/controllers/pairing', {});
  const badPublicKey = b64url(new Uint8Array(32).fill(7));
  const badKey = await f.post('/admin/api/controllers/grant', await makeGrantBody(pairingBadKey.body, {
    signPublicKey: badPublicKey,
  }));
  const badPrefixKey = await f.post('/admin/api/controllers/grant', await makeGrantBody(pairingBadKey.body, {
    encPublicKey: b64url(new Uint8Array(65)),
  }));
  const badKeyRetry = await f.post('/admin/api/controllers/grant', await makeGrantBody(pairingBadKey.body));
  out.keyValidation = {
    shortStatus: badKey.status,
    shortError: badKey.body.error,
    badPrefixStatus: badPrefixKey.status,
    badPrefixError: badPrefixKey.body.error,
    retryStatus: badKeyRetry.status,
    retryOk: badKeyRetry.body.ok,
  };

  // C-02：controllerProof 绑定 session/network/MAS + controller 公钥；失败不消费 session。
  const pairingProof = await f.post('/admin/api/controllers/pairing', { masId: MAS_ID });
  const proofBody = await makeGrantBody(pairingProof.body, { masId: MAS_ID });
  const missingProof = await f.post('/admin/api/controllers/grant', {
    sessionId: proofBody.sessionId,
    secret: proofBody.secret,
    networkId: proofBody.networkId,
    masId: proofBody.masId,
    controller: proofBody.controller,
  });
  const wrongMas = await f.post('/admin/api/controllers/grant', {
    ...proofBody,
    masId: OTHER_MAS_ID,
  });
  const wrongProof = await f.post('/admin/api/controllers/grant', {
    ...proofBody,
    controllerProof: { sigAlg: 'P256-SHA256', signature: b64url(new Uint8Array(64).fill(1)) },
  });
  const proofRetry = await f.post('/admin/api/controllers/grant', proofBody);
  out.controllerProof = {
    missingStatus: missingProof.status,
    missingError: missingProof.body.error,
    wrongMasStatus: wrongMas.status,
    wrongMasError: wrongMas.body.error,
    wrongProofStatus: wrongProof.status,
    wrongProofError: wrongProof.body.error,
    retryStatus: proofRetry.status,
    retryOk: proofRetry.body.ok,
    responseSessionId: proofRetry.body.sessionId,
    responseMasId: proofRetry.body.masId,
    responseNetworkId: proofRetry.body.networkId,
  };

  // H-01：mobile-access 端点用手机 approval 完成 high-tier 审批 + invite + 本地兑换；
  // 只持有 mobile.access token（没有 memory.admin）也能工作。
  const mobileProof = await makeMobileAccessProof(proofRetry.body.grant);
  const tamperedApproval = {
    ...mobileProof,
    approval: { ...mobileProof.approval, signature: b64url(new Uint8Array(64).fill(2)) },
  };
  const tamperedAccess = await f.post('/admin/api/controllers/mobile-access', tamperedApproval);
  const mobileAccess = await f.post('/admin/api/controllers/mobile-access', mobileProof);
  const joined = f.getJoinedToken();
  const approvalEvents = f.app.events
    .filter((event) => event.type === 'security_approval')
    .map((event) => event.data?.securityApproval);
  const approvedRecord = approvalEvents.find((record) => record?.decision === 'approve');
  const expectedDigest = approvedRecord
    ? fleet.securityActionDigest({
      op: 'join',
      initiator: mobileProof.request.device.id,
      namespace: mobileProof.namespace,
      nonce: approvedRecord.nonce,
    })
    : '';
  const cosignOk = approvedRecord?.cosign
    ? await fleet.verifyCosignProofSignature(approvedRecord.cosign, f.devicePublicKeyHex)
    : false;
  out.mobileAccess = {
    tamperedStatus: tamperedAccess.status,
    tamperedError: tamperedAccess.body.error,
    status: mobileAccess.status,
    ok: mobileAccess.body.ok,
    approvalId: mobileAccess.body.approvalId,
    identityDeviceId: mobileAccess.body.identity?.deviceId,
    identityChainLength: mobileAccess.body.identity?.certificateChain?.length ?? 0,
    inviterDeviceId: mobileAccess.body.inviter?.deviceId,
    namespace: mobileAccess.body.namespace,
    securityApprovalInToken: joined?.securityApproval?.approvalId === mobileAccess.body.approvalId,
    tokenNamespace: joined?.namespace,
    tokenDigestMatches: approvedRecord?.digest === expectedDigest,
    cosignDigestMatches: approvedRecord?.cosign?.digest === expectedDigest,
    cosignApprover: approvedRecord?.cosign?.approver,
    cosignSignatureOk: cosignOk,
    mobileProofPresent: approvedRecord?.mobile?.digest === fleet.controllerMobileApprovalDigest({
      grantId: mobileProof.grant.grantId,
      requestHash: mobileProof.approval.requestHash,
      devicePublicKey: mobileProof.request.device.publicKey,
      tier: mobileProof.approval.tier,
      namespace: mobileProof.approval.namespace,
      approvalNonce: mobileProof.approval.nonce,
    }),
    approvalEventCount: approvalEvents.filter((record) => record?.approvalId === mobileAccess.body.approvalId).length,
  };

  const expiring = await f.post('/admin/api/controllers/pairing', { ttlMs: 1 });
  const expiringBody = await makeGrantBody(expiring.body, { name: 'Harness Phone 3' });
  await sleep(10);
  const expired = await f.post('/admin/api/controllers/grant', expiringBody);
  out.expired = { status: expired.status, error: expired.body.error };

  const revoke = await f.post('/admin/api/controllers/revoke', { grantId: retry.body.grant.grantId });
  const revokes = f.app.events.filter((event) => event.type === 'controller_revoke').map((event) => event.data?.controllerRevoke);
  const revokedVerify = await fleet.verifyControllerGrant(retry.body.grant, {
    masterPublicKey: b64url(f.masterRaw),
    now: Date.now(),
    revokedGrantIds: new Set(revokes.map((record) => record.grantId)),
    revokedSubjects: new Set(revokes.map((record) => record.subject)),
  });
  out.revoke = {
    status: revoke.status,
    ok: revoke.body.ok,
    eventId: revoke.body.eventId,
    subjectResolved: revoke.body.record?.subject === retry.body.grant.subject.id,
    eventType: revokes.length > 0 ? 'controller_revoke' : null,
    revokedReason: revokedVerify.ok ? null : revokedVerify.reason,
  };

  const revokedProof = await makeMobileAccessProof(retry.body.grant);
  const revokedAccess = await f.post('/admin/api/controllers/mobile-access', revokedProof);
  out.revokedAccess = { status: revokedAccess.status, error: revokedAccess.body.error };

  // MAS 读路径：GET /admin/api/controllers/policy（mobile.access）回 controllerGrants / controllerRevokes。
  const securityRead = await f.get('/admin/api/controllers/policy');
  const readGrants = Array.isArray(securityRead.body.controllerGrants) ? securityRead.body.controllerGrants : null;
  const readRevokes = Array.isArray(securityRead.body.controllerRevokes) ? securityRead.body.controllerRevokes : null;
  const readVerify = await fleet.verifyControllerGrant(retry.body.grant, {
    masterPublicKey: b64url(f.masterRaw),
    now: Date.now(),
    revokedGrantIds: new Set((readRevokes ?? []).map((record) => record.grantId)),
    revokedSubjects: new Set((readRevokes ?? []).map((record) => record.subject)),
  });
  out.securityRead = {
    status: securityRead.status,
    grantsIsArray: readGrants !== null,
    grantsCount: readGrants?.length ?? 0,
    grantPresent: (readGrants ?? []).some((grant) => grant.grantId === retry.body.grant.grantId),
    revokesIsArray: readRevokes !== null,
    revokesCount: readRevokes?.length ?? 0,
    revokedGrantRecordId: readRevokes?.[0]?.grantId,
    revokeSubject: readRevokes?.[0]?.subject,
    revokedReason: readVerify.ok ? null : readVerify.reason,
    includesSecret: JSON.stringify(securityRead.body).includes(pairing.body.secret),
  };

  const controllersRead = await f.get('/admin/api/controllers', { token: f.adminToken });
  out.controllersRead = {
    status: controllersRead.status,
    ok: controllersRead.body.ok,
    isArray: Array.isArray(controllersRead.body.controllers),
    count: controllersRead.body.controllers?.length ?? 0,
    firstGrantId: controllersRead.body.controllers?.[0]?.grant?.grantId ?? null,
    revokedIsArray: Array.isArray(controllersRead.body.revoked),
    includesSecret: JSON.stringify(controllersRead.body).includes(pairing.body.secret),
  };

  await f.app.eventLog.append({
    type: 'device_revoke',
    data: { deviceRevoke: { subject: 'device-B', issuedAt: Date.now(), note: 'harness' } },
  });
  const policyWithDeviceRevoke = await f.get('/admin/api/controllers/policy');
  out.deviceRevokePolicy = {
    status: policyWithDeviceRevoke.status,
    isArray: Array.isArray(policyWithDeviceRevoke.body.deviceRevokes),
    count: policyWithDeviceRevoke.body.deviceRevokes?.length ?? 0,
    subject: policyWithDeviceRevoke.body.deviceRevokes?.[0]?.subject ?? null,
  };
  const issuerRevoked = await fleet.verifyControllerGrant(retry.body.grant, {
    masterPublicKey: b64url(f.masterRaw),
    now: Date.now(),
    revokedIssuerDeviceIds: new Set(['device-A']),
  });
  out.issuerRevoke = { ok: issuerRevoked.ok, reason: issuerRevoked.ok ? null : issuerRevoked.reason };

  const adminPolicy = await f.get('/admin/api/controllers/policy', { token: f.adminToken });
  const noToken = await f.post('/admin/api/controllers/pairing', {}, { token: null });
  out.auth = {
    adminPolicyStatus: adminPolicy.status,
    adminPolicyError: adminPolicy.body.error,
    noTokenStatus: noToken.status,
    noTokenError: noToken.body.error,
  };

  const noContextFixture = await makeFixture({ context: false });
  try {
    const noContextPairing = await noContextFixture.post('/admin/api/controllers/pairing', {});
    out.missingContext = { status: noContextPairing.status, error: noContextPairing.body.error };
  } finally {
    await noContextFixture.close();
  }

  out.leaks = {
    secretInEvents: JSON.stringify(f.app.events).includes(pairing.body.secret)
      || JSON.stringify(f.app.events).includes(pairing2.body.secret)
      || JSON.stringify(f.app.events).includes(expiring.body.secret),
    fileHasWrongSecret: (await readFile(join(f.home, 'mobile-controller-pairing.json'), 'utf-8')).includes(wrongSecret),
  };
} finally {
  await f.close();
}

console.log(`CONTROLLER_GRANT_RESULT ${JSON.stringify(out)}`);
