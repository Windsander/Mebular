import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureProtocolBuild } from './fixtures/build.js';

await ensureProtocolBuild();
const protocol = await import('@mebular/mobile-protocol');
const { createContext, makeAccessRequest, makeApproval, masPartyOf, openAsDevice } = await import('./fixtures/context.js');
const { createController, createDevice } = await import('./fixtures/keys.js');

async function openForController<T>(envelope: protocol.Envelope, ctx: Awaited<ReturnType<typeof createContext>>): Promise<T> {
  const opened = await protocol.openEnvelope<T>(envelope, {
    recipientEncPrivateKey: ctx.controller.enc.privateKey,
    recipientParty: ctx.controller.party,
    networkId: ctx.fixture.networkId,
  });
  return opened.payload;
}

function find(responses: protocol.Envelope[], kind: protocol.EnvelopeKind): protocol.Envelope | undefined {
  return responses.find((response) => response.kind === kind);
}

test('low-tier access is processed by the daemon mobile-access endpoint and delivered to the device', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    const request = await makeAccessRequest(ctx.device);
    const approval = await makeApproval({ request, controller: ctx.controller, grant, tier: 'low' });
    const responses = await ctx.send({ kind: 'access.request', payload: { request, approval }, seq: 1, auth: { grant } });
    assert.equal(find(responses, 'error'), undefined);
    const grantedEnvelope = find(responses, 'access.granted');
    const statusEnvelope = find(responses, 'access.status');
    assert.ok(grantedEnvelope);
    assert.ok(statusEnvelope);
    const granted = await openAsDevice<protocol.AccessGranted>(grantedEnvelope!, ctx.device, ctx.fixture.networkId);
    assert.equal(granted.requestId, request.requestId);
    assert.equal(granted.network.id, ctx.fixture.networkId);
    assert.equal(granted.namespace, 'default');
    assert.equal(granted.tier, 'low');
    assert.equal(granted.identity.certificate.deviceId, ctx.device.id);
    assert.equal(granted.identity.certificate.devicePublicKey, ctx.device.sign.publicKey);
    assert.equal(await protocol.verifyDeviceCertificateChain(granted.identity.certificateChain, ctx.fixture.masterPublicKey), true);
    assert.equal(granted.securityApproval, undefined);
    const status = await openForController<protocol.AccessStatus>(statusEnvelope!, ctx);
    assert.equal(status.state, 'issued');
    assert.equal(status.requestId, request.requestId);

    const accessRequest = ctx.fixture.requests.find((entry) => entry.path === '/admin/api/controllers/mobile-access');
    assert.ok(accessRequest);
    const body = accessRequest!.body as Record<string, unknown>;
    assert.equal((body.request as Record<string, unknown>).requestId, request.requestId);
    assert.equal((body.approval as Record<string, unknown>).requestHash, approval.requestHash);
    assert.equal((body.grant as Record<string, unknown>).grantId, grant.grantId);
    assert.equal(ctx.fixture.mobileAccessCount, 1);
    // No full-admin endpoint is touched.
    assert.equal(ctx.fixture.requests.some((entry) => entry.path === '/admin/api/invite'), false);
    assert.equal(ctx.fixture.requests.some((entry) => entry.path === '/admin/api/security/approvals'), false);

    const auditText = JSON.stringify(await ctx.audit.read());
    assert.doesNotMatch(auditText, new RegExp(ctx.device.name));
    assert.doesNotMatch(auditText, new RegExp(ctx.device.id));
    assert.doesNotMatch(auditText, new RegExp(request.signature));
    assert.doesNotMatch(auditText, new RegExp(approval.signature));
  } finally {
    await ctx.close();
  }
});

test('retrying the same access request is idempotent', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    const request = await makeAccessRequest(ctx.device);
    const firstApproval = await makeApproval({ request, controller: ctx.controller, grant });
    const first = await ctx.send({ kind: 'access.request', payload: { request, approval: firstApproval }, seq: 1, auth: { grant } });
    assert.ok(find(first, 'access.granted'));
    assert.equal(ctx.fixture.mobileAccessCount, 1);

    const secondApproval = await makeApproval({ request, controller: ctx.controller, grant });
    const second = await ctx.send({ kind: 'access.request', payload: { request, approval: secondApproval }, seq: 2, auth: { grant } });
    const resent = find(second, 'access.granted');
    assert.ok(resent);
    assert.equal(ctx.fixture.mobileAccessCount, 1);
    const body = await openAsDevice<protocol.AccessGranted>(resent!, ctx.device, ctx.fixture.networkId);
    assert.equal(body.requestId, request.requestId);
  } finally {
    await ctx.close();
  }
});

test('deny and expiry paths send access.denied and never call the daemon', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    const deniedRequest = await makeAccessRequest(ctx.device);
    const denial = await makeApproval({ request: deniedRequest, controller: ctx.controller, grant, decision: 'deny' });
    const deniedResponses = await ctx.send({ kind: 'access.request', payload: { request: deniedRequest, approval: denial }, seq: 1, auth: { grant } });
    const deniedEnvelope = find(deniedResponses, 'access.denied');
    assert.ok(deniedEnvelope);
    const denied = await openAsDevice<protocol.AccessDenied>(deniedEnvelope!, ctx.device, ctx.fixture.networkId);
    assert.equal(denied.reason, 'user-denied');
    assert.equal(ctx.fixture.mobileAccessCount, 0);

    const now = Date.now();
    const expiredRequest = await makeAccessRequest(ctx.device, { issuedAt: now - 2_000, expiresAt: now - 1_000 });
    const approval = await makeApproval({ request: expiredRequest, controller: ctx.controller, grant });
    const expiredResponses = await ctx.send({ kind: 'access.request', payload: { request: expiredRequest, approval }, seq: 2, auth: { grant } });
    const expiredEnvelope = find(expiredResponses, 'access.denied');
    assert.ok(expiredEnvelope);
    const expired = await openAsDevice<protocol.AccessDenied>(expiredEnvelope!, ctx.device, ctx.fixture.networkId);
    assert.equal(expired.reason, 'expired');
    assert.equal(ctx.fixture.mobileAccessCount, 0);
  } finally {
    await ctx.close();
  }
});

test('invalid device/approval signatures and network hints fail closed', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    const request = await makeAccessRequest(ctx.device);
    const tamperedRequest = { ...request, device: { ...request.device, name: 'Changed' } };
    const approval = await makeApproval({ request, controller: ctx.controller, grant });
    const badRequestResponses = await ctx.send({
      kind: 'access.request',
      payload: { request: tamperedRequest, approval },
      seq: 1,
      auth: { grant },
    });
    const badRequestError = await openForController<protocol.MobileErrorPayload>(find(badRequestResponses, 'error')!, ctx);
    assert.equal(badRequestError.code, 'AUTH_INVALID');

    const goodApproval = await makeApproval({ request, controller: ctx.controller, grant });
    const tamperedApproval = { ...goodApproval, signature: `${goodApproval.signature.slice(0, -2)}AA` };
    const badApprovalResponses = await ctx.send({
      kind: 'access.request',
      payload: { request, approval: tamperedApproval },
      seq: 2,
      auth: { grant },
    });
    const badApprovalError = await openForController<protocol.MobileErrorPayload>(find(badApprovalResponses, 'error')!, ctx);
    assert.equal(badApprovalError.code, 'AUTH_INVALID');

    const wrongNetworkRequest = await makeAccessRequest(ctx.device, { networkHint: { id: 'f'.repeat(64) } });
    const wrongNetworkApproval = await makeApproval({ request: wrongNetworkRequest, controller: ctx.controller, grant });
    const wrongNetworkResponses = await ctx.send({
      kind: 'access.request',
      payload: { request: wrongNetworkRequest, approval: wrongNetworkApproval },
      seq: 3,
      auth: { grant },
    });
    const denied = await openAsDevice<protocol.AccessDenied>(find(wrongNetworkResponses, 'access.denied')!, ctx.device, ctx.fixture.networkId);
    assert.equal(denied.reason, 'policy');
    assert.equal(ctx.fixture.mobileAccessCount, 0);
  } finally {
    await ctx.close();
  }
});

test('high tier is approved by the daemon only after phone approval and carries nonce/cosign', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    const request = await makeAccessRequest(ctx.device);
    const approval = await makeApproval({ request, controller: ctx.controller, grant, tier: 'high' });
    const responses = await ctx.send({ kind: 'access.request', payload: { request, approval }, seq: 1, auth: { grant } });
    const grantedEnvelope = find(responses, 'access.granted');
    assert.ok(grantedEnvelope);
    const granted = await openAsDevice<protocol.AccessGranted>(grantedEnvelope!, ctx.device, ctx.fixture.networkId);
    assert.equal(granted.tier, 'high');
    assert.ok(granted.securityApproval);
    assert.equal(granted.securityApproval?.initiator, ctx.device.id);
    assert.equal(typeof granted.securityApproval?.approvalId, 'string');
    assert.match(granted.securityApproval!.approvalId, /^[0-9a-f-]{36}$/);
    assert.equal(typeof granted.securityApproval?.nonce, 'string');
    assert.ok(granted.securityApproval!.nonce.length > 0);
    assert.equal(typeof granted.securityApproval?.cosign, 'object');
    assert.ok(Object.keys(granted.securityApproval!.cosign as Record<string, unknown>).length > 0);
    assert.equal(ctx.fixture.mobileAccessCount, 1);
    assert.equal(ctx.fixture.approvalCreateCount, 1);
    assert.equal(ctx.fixture.approvalApproveCount, 1);
    const body = ctx.fixture.requests.find((entry) => entry.path === '/admin/api/controllers/mobile-access')!.body as Record<string, unknown>;
    assert.equal((body.approval as Record<string, unknown>).requestHash, approval.requestHash);
    assert.equal((body.request as Record<string, unknown>).device !== undefined, true);
  } finally {
    await ctx.close();
  }
});

test('high tier daemon endpoint rejects a phone approval it did not verify', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    const request = await makeAccessRequest(ctx.device);
    const approval = await makeApproval({ request, controller: ctx.controller, grant, tier: 'high' });
    const tampered = { ...approval, signature: `${approval.signature.slice(0, -2)}AA` };
    await assert.rejects(
      () => ctx.daemonHttp.postController('/admin/api/controllers/mobile-access', {
        grant,
        request,
        approval: tampered,
        namespace: 'default',
        tier: 'high',
      }),
      (error: unknown) => (error as { status?: number }).status === 403,
    );
  } finally {
    await ctx.close();
  }
});

test('revoked controller grants are rejected before the daemon call', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    ctx.fixture.controllerRevokes = [{ grantId: grant.grantId, subject: ctx.controller.id, issuedAt: Date.now() }];
    const request = await makeAccessRequest(ctx.device);
    const approval = await makeApproval({ request, controller: ctx.controller, grant });
    const responses = await ctx.send({ kind: 'access.request', payload: { request, approval }, seq: 1, auth: { grant } });
    const error = await openForController<protocol.MobileErrorPayload>(find(responses, 'error')!, ctx);
    assert.equal(error.code, 'GRANT_REVOKED');
    assert.equal(ctx.fixture.mobileAccessCount, 0);
  } finally {
    await ctx.close();
  }
});

test('daemon policy denial is delivered to the device as access.denied', async () => {
  const ctx = await createContext({ fixtureOptions: { denyMobileAccess: true } });
  try {
    const grant = await ctx.grant();
    const request = await makeAccessRequest(ctx.device);
    const approval = await makeApproval({ request, controller: ctx.controller, grant });
    const responses = await ctx.send({ kind: 'access.request', payload: { request, approval }, seq: 1, auth: { grant } });
    const deniedEnvelope = find(responses, 'access.denied');
    const statusEnvelope = find(responses, 'access.status');
    assert.ok(deniedEnvelope);
    assert.ok(statusEnvelope);
    const denied = await openAsDevice<protocol.AccessDenied>(deniedEnvelope!, ctx.device, ctx.fixture.networkId);
    assert.equal(denied.reason, 'policy');
    const status = await openForController<protocol.AccessStatus>(statusEnvelope!, ctx);
    assert.equal(status.state, 'denied');
  } finally {
    await ctx.close();
  }
});

test('medium tier uses the phone approval without a daemon security approval when the daemon is low', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    const request = await makeAccessRequest(ctx.device);
    const approval = await makeApproval({ request, controller: ctx.controller, grant, tier: 'medium' });
    const responses = await ctx.send({ kind: 'access.request', payload: { request, approval }, seq: 1, auth: { grant } });
    const grantedEnvelope = find(responses, 'access.granted');
    assert.ok(grantedEnvelope);
    const granted = await openAsDevice<protocol.AccessGranted>(grantedEnvelope!, ctx.device, ctx.fixture.networkId);
    assert.equal(granted.tier, 'medium');
    assert.equal(granted.securityApproval, undefined);
    assert.equal(ctx.fixture.approvalCreateCount, 0);
    assert.equal(ctx.fixture.mobileAccessCount, 1);
  } finally {
    await ctx.close();
  }
});

test('access.list returns only controller-visible request statuses', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    const request = await makeAccessRequest(ctx.device);
    const approval = await makeApproval({ request, controller: ctx.controller, grant });
    await ctx.send({ kind: 'access.request', payload: { request, approval }, seq: 1, auth: { grant } });
    const responses = await ctx.send({ kind: 'access.list', payload: {}, seq: 2, auth: { grant } });
    const ack = await openForController<protocol.AccessListResponse>(find(responses, 'access.list.response')!, ctx);
    assert.equal(ack.requests.length, 1);
    assert.equal(ack.requests[0]!.state, 'issued');
    assert.equal(JSON.stringify(ack).includes(ctx.device.id), false);
    const auditText = JSON.stringify(await ctx.audit.read());
    assert.doesNotMatch(auditText, new RegExp(ctx.device.name));
  } finally {
    await ctx.close();
  }
});

test('access request device id, relay allowlist, relay scheme, topic, nonce and TTL are validated', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    let seq = 0;
    const expectError = async (request: protocol.AccessRequestPayload, code: string) => {
      seq += 1;
      const approval = await makeApproval({ request, controller: ctx.controller, grant });
      const responses = await ctx.send({ kind: 'access.request', payload: { request, approval }, seq, auth: { grant } });
      const error = await openForController<protocol.MobileErrorPayload>(find(responses, 'error')!, ctx);
      assert.equal(error.code, code);
      return error;
    };

    const good = await makeAccessRequest(ctx.device);
    const badDeviceId = { ...good, device: { ...good.device, id: 'f'.repeat(64) } };
    const unsignedBad = { ...badDeviceId } as Partial<protocol.AccessRequestPayload>;
    delete unsignedBad.signature;
    const badSignature = await protocol.signEd25519(
      ctx.device.sign.privateKey,
      new TextEncoder().encode(protocol.canonicalJson(unsignedBad)),
    );
    const badDeviceRequest: protocol.AccessRequestPayload = {
      ...(unsignedBad as Omit<protocol.AccessRequestPayload, 'signature'>),
      signature: protocol.bytesToBase64Url(badSignature),
    };
    const deviceError = await expectError(badDeviceRequest, 'BAD_REQUEST');
    assert.match(deviceError.message, /device\.id/i);

    const unlistedRelay = await makeAccessRequest(ctx.device, { relayUrl: 'https://evil.example' });
    const relayError = await expectError(unlistedRelay, 'ACCESS_DENIED');
    assert.match(relayError.message, /allowlist/i);

    const insecureRelay = await makeAccessRequest(ctx.device, { relayUrl: 'http://relay.example' });
    await expectError(insecureRelay, 'BAD_REQUEST');

    const badTopic = await makeAccessRequest(ctx.device, { topicId: 'short' });
    await expectError(badTopic, 'BAD_REQUEST');

    const badNonce = await makeAccessRequest(ctx.device, { nonce: 'not-16-bytes' });
    await expectError(badNonce, 'BAD_REQUEST');

    const now = Date.now();
    const longTtl = await makeAccessRequest(ctx.device, { issuedAt: now, expiresAt: now + 11 * 60_000 });
    const ttlError = await expectError(longTtl, 'BAD_REQUEST');
    assert.match(ttlError.message, /TTL/i);
    assert.equal(ctx.fixture.mobileAccessCount, 0);
  } finally {
    await ctx.close();
  }
});

test('relay selection fails closed without an allowlist and only permits loopback by default', async () => {
  const ctx = await createContext({ relayUrls: [], allowedRelayOrigins: [] });
  try {
    const grant = await ctx.grant();
    const sendRequest = async (request: protocol.AccessRequestPayload, seq: number) => {
      const approval = await makeApproval({ request, controller: ctx.controller, grant });
      return ctx.send({ kind: 'access.request', payload: { request, approval }, seq, auth: { grant } });
    };

    const external = await makeAccessRequest(ctx.device, { relayUrl: 'https://relay.example' });
    const externalResponses = await sendRequest(external, 1);
    const externalError = await openForController<protocol.MobileErrorPayload>(find(externalResponses, 'error')!, ctx);
    assert.equal(externalError.code, 'ACCESS_DENIED');
    assert.match(externalError.message, /loopback|allowlist/i);

    let seq = 2;
    for (const relayUrl of ['http://localhost:8080', 'http://127.0.0.1:8080', 'http://[::1]:8080']) {
      const request = await makeAccessRequest(ctx.device, { relayUrl });
      const responses = await sendRequest(request, seq);
      seq += 1;
      assert.ok(find(responses, 'access.granted'), `loopback relay ${relayUrl} should be accepted`);
    }
    assert.equal(ctx.fixture.mobileAccessCount, 3);
  } finally {
    await ctx.close();
  }

  const allowlisted = await createContext({ relayUrls: [], allowedRelayOrigins: ['https://relay.example'] });
  try {
    const grant = await allowlisted.grant();
    const permitted = await makeAccessRequest(allowlisted.device, { relayUrl: 'https://relay.example' });
    const permittedApproval = await makeApproval({ request: permitted, controller: allowlisted.controller, grant });
    const permittedResponses = await allowlisted.send({
      kind: 'access.request',
      payload: { request: permitted, approval: permittedApproval },
      seq: 1,
      auth: { grant },
    });
    assert.ok(find(permittedResponses, 'access.granted'));

    const rejected = await makeAccessRequest(allowlisted.device, { relayUrl: 'https://other.example' });
    const rejectedApproval = await makeApproval({ request: rejected, controller: allowlisted.controller, grant });
    const rejectedResponses = await allowlisted.send({
      kind: 'access.request',
      payload: { request: rejected, approval: rejectedApproval },
      seq: 2,
      auth: { grant },
    });
    const rejectedError = await openForController<protocol.MobileErrorPayload>(find(rejectedResponses, 'error')!, allowlisted);
    assert.equal(rejectedError.code, 'ACCESS_DENIED');
  } finally {
    await allowlisted.close();
  }
});

test('MAS policy minimum tier and namespace are enforced on approvals', async () => {
  const highPolicy = await createContext({ fixtureOptions: { securityLevel: 'high' } });
  try {
    const grant = await highPolicy.grant();
    const request = await makeAccessRequest(highPolicy.device);
    const approval = await makeApproval({ request, controller: highPolicy.controller, grant, tier: 'medium' });
    const responses = await highPolicy.send({ kind: 'access.request', payload: { request, approval }, seq: 1, auth: { grant } });
    const error = await openForController<protocol.MobileErrorPayload>(find(responses, 'error')!, highPolicy);
    assert.equal(error.code, 'TIER_DENIED');
    assert.equal(highPolicy.fixture.mobileAccessCount, 0);
  } finally {
    await highPolicy.close();
  }

  const namespacePolicy = await createContext({ namespace: 'default' });
  try {
    const grant = await namespacePolicy.grant();
    const request = await makeAccessRequest(namespacePolicy.device);
    const approval = await makeApproval({
      request,
      controller: namespacePolicy.controller,
      grant,
      namespace: 'other',
    });
    const responses = await namespacePolicy.send({ kind: 'access.request', payload: { request, approval }, seq: 1, auth: { grant } });
    const error = await openForController<protocol.MobileErrorPayload>(find(responses, 'error')!, namespacePolicy);
    assert.equal(error.code, 'SCOPE_DENIED');
    assert.equal(namespacePolicy.fixture.mobileAccessCount, 0);
  } finally {
    await namespacePolicy.close();
  }
});

test('access request ids are scoped per controller and cannot collide across controllers', async () => {
  const ctx = await createContext();
  try {
    const secondController = await createController('Second Phone');
    const secondDevice = await createDevice('Second Mac');
    const requestId = crypto.randomUUID();

    const firstGrant = await ctx.grant();
    const firstRequest = await makeAccessRequest(ctx.device, { requestId });
    const firstApproval = await makeApproval({ request: firstRequest, controller: ctx.controller, grant: firstGrant });
    const firstResponses = await ctx.send({
      kind: 'access.request',
      payload: { request: firstRequest, approval: firstApproval },
      seq: 1,
      auth: { grant: firstGrant },
    });
    const firstGrantedEnvelope = find(firstResponses, 'access.granted');
    assert.ok(firstGrantedEnvelope);
    const firstGranted = await openAsDevice<protocol.AccessGranted>(firstGrantedEnvelope!, ctx.device, ctx.fixture.networkId);
    assert.equal(firstGranted.identity.deviceId, ctx.device.id);

    const secondGrant = await ctx.fixture.issueGrant(secondController);
    const secondRequest = await makeAccessRequest(secondDevice, { requestId });
    const secondApproval = await makeApproval({ request: secondRequest, controller: secondController, grant: secondGrant });
    const secondEnvelope = await protocol.sealEnvelope({
      kind: 'access.request',
      from: secondController.party,
      to: masPartyOf(ctx.mas),
      payload: { request: secondRequest, approval: secondApproval },
      networkId: ctx.fixture.networkId,
      signer: {
        alg: 'P256-SHA256',
        publicKey: secondController.sign.publicKey,
        sign: (data) => protocol.signP256(secondController.sign.privateKey, data),
      },
      now: Date.now(),
      seq: 1,
      auth: { grant: secondGrant },
    });
    await ctx.loopback.inject(secondEnvelope, { topicId: 'controller-topic' });
    const secondResponses = ctx.loopback.take().map((entry) => entry.envelope);
    const secondGrantedEnvelope = find(secondResponses, 'access.granted');
    assert.ok(secondGrantedEnvelope);
    assert.equal(find(secondResponses, 'error'), undefined);
    const secondGranted = await openAsDevice<protocol.AccessGranted>(
      secondGrantedEnvelope!,
      secondDevice,
      ctx.fixture.networkId,
    );
    assert.equal(secondGranted.identity.deviceId, secondDevice.id);
    assert.equal(firstGranted.requestId, secondGranted.requestId);
    assert.notEqual(firstGranted.identity.deviceId, secondGranted.identity.deviceId);
    assert.equal(ctx.fixture.mobileAccessCount, 2);
  } finally {
    await ctx.close();
  }
});
