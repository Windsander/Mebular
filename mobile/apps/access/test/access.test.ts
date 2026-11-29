import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureProtocolBuild } from './fixtures/build.js';

await ensureProtocolBuild();
const protocol = await import('@mebular/mobile-protocol');
const app = await import('../src/index.js');
const { createContext, makeAccessRequest, makeApproval, openAsDevice } = await import('./fixtures/context.js');

async function openForController<T>(envelope: protocol.Envelope, ctx: Awaited<ReturnType<typeof createContext>>): Promise<T> {
  const opened = await protocol.openEnvelope<T>(envelope, {
    recipientEncPrivateKey: ctx.controller.enc.privateKey,
    networkId: ctx.fixture.networkId,
    recipientId: ctx.controller.id,
  });
  return opened.payload;
}

function find(responses: protocol.Envelope[], kind: protocol.EnvelopeKind): protocol.Envelope | undefined {
  return responses.find((response) => response.kind === kind);
}

test('low-tier access request generates an invite, joins locally and delivers access.granted', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    const request = await makeAccessRequest(ctx.device);
    const approval = await makeApproval({ request, controller: ctx.controller, grant, tier: 'low' });
    const responses = await ctx.send({ kind: 'access.request', payload: { request, approval }, seq: 1, auth: { grant } });
    assert.equal(find(responses, 'error'), undefined);
    const grantedEnvelope = find(responses, 'access.granted');
    const ackEnvelope = find(responses, 'session.ack');
    assert.ok(grantedEnvelope);
    assert.ok(ackEnvelope);
    const granted = await openAsDevice<protocol.AccessGranted>(grantedEnvelope!, ctx.device, ctx.fixture.networkId);
    assert.equal(granted.requestId, await app.deriveAccessRequestId(request));
    assert.equal(granted.network.id, ctx.fixture.networkId);
    assert.equal(granted.namespace, 'default');
    assert.equal(granted.identity.certificate.deviceId, ctx.device.id);
    assert.equal(granted.identity.certificate.devicePublicKey, ctx.device.sign.publicKey);
    assert.equal(await protocol.verifyDeviceCertificateChain(granted.identity.certificateChain, ctx.fixture.masterPublicKey), true);
    assert.equal(granted.securityApproval, undefined);
    assert.equal(ctx.fixture.inviteCount, 1);
    assert.equal(ctx.fixture.joinCount, 1);
    const inviteBody = ctx.fixture.requests.find((entry) => entry.path === '/admin/api/invite')?.body as Record<string, unknown>;
    assert.equal(inviteBody.namespace, 'default');
    assert.equal(inviteBody.approvalId, undefined);
    const ack = await openForController<protocol.AccessStatus>(ackEnvelope!, ctx);
    assert.equal(ack.state, 'issued');
    assert.equal(ack.requestId, granted.requestId);

    const auditText = JSON.stringify(await ctx.audit.read());
    assert.doesNotMatch(auditText, new RegExp(ctx.device.name));
    assert.doesNotMatch(auditText, new RegExp(ctx.device.id));
    assert.doesNotMatch(auditText, new RegExp(request.signature));
    assert.doesNotMatch(auditText, new RegExp(approval.signature));
  } finally {
    await ctx.close();
  }
});

test('retrying the same access request is idempotent and does not mint a second certificate', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    const request = await makeAccessRequest(ctx.device);
    const firstApproval = await makeApproval({ request, controller: ctx.controller, grant });
    const first = await ctx.send({ kind: 'access.request', payload: { request, approval: firstApproval }, seq: 1, auth: { grant } });
    assert.ok(find(first, 'access.granted'));
    assert.equal(ctx.fixture.inviteCount, 1);
    assert.equal(ctx.fixture.joinCount, 1);

    const secondApproval = await makeApproval({ request, controller: ctx.controller, grant });
    const second = await ctx.send({ kind: 'access.request', payload: { request, approval: secondApproval }, seq: 2, auth: { grant } });
    const resent = find(second, 'access.granted');
    assert.ok(resent);
    assert.equal(ctx.fixture.inviteCount, 1);
    assert.equal(ctx.fixture.joinCount, 1);
    const body = await openAsDevice<protocol.AccessGranted>(resent!, ctx.device, ctx.fixture.networkId);
    assert.equal(body.requestId, await app.deriveAccessRequestId(request));
  } finally {
    await ctx.close();
  }
});

test('deny and expiry paths send access.denied and never create an invite', async () => {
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
    assert.equal(ctx.fixture.inviteCount, 0);

    const now = Date.now();
    const expiredRequest = await makeAccessRequest(ctx.device, { issuedAt: now - 2_000, expiresAt: now - 1_000 });
    const approval = await makeApproval({ request: expiredRequest, controller: ctx.controller, grant });
    const expiredResponses = await ctx.send({ kind: 'access.request', payload: { request: expiredRequest, approval }, seq: 2, auth: { grant } });
    const expiredEnvelope = find(expiredResponses, 'access.denied');
    assert.ok(expiredEnvelope);
    const expired = await openAsDevice<protocol.AccessDenied>(expiredEnvelope!, ctx.device, ctx.fixture.networkId);
    assert.equal(expired.reason, 'expired');
    assert.equal(ctx.fixture.inviteCount, 0);
  } finally {
    await ctx.close();
  }
});

test('invalid device signature, approval signature and network hint fail closed', async () => {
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
    assert.equal(ctx.fixture.inviteCount, 0);
  } finally {
    await ctx.close();
  }
});

test('high tier creates a join approval with the new device initiator, approves locally and carries nonce/cosign', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    const request = await makeAccessRequest(ctx.device);
    const approval = await makeApproval({ request, controller: ctx.controller, grant, tier: 'high' });
    const responses = await ctx.send({ kind: 'access.request', payload: { request, approval }, seq: 1, auth: { grant } });
    const grantedEnvelope = find(responses, 'access.granted');
    assert.ok(grantedEnvelope);
    const granted = await openAsDevice<protocol.AccessGranted>(grantedEnvelope!, ctx.device, ctx.fixture.networkId);
    assert.ok(granted.securityApproval);
    assert.equal(granted.securityApproval?.initiator, ctx.device.id);
    assert.equal(typeof granted.securityApproval?.nonce, 'string');
    assert.equal(granted.securityApproval?.approvalId, [...ctx.fixture.approvals.keys()][0]);
    assert.equal(typeof granted.securityApproval?.cosign, 'object');
    assert.equal(ctx.fixture.approvalCreateCount, 1);
    assert.equal(ctx.fixture.approvalApproveCount, 1);
    const createBody = ctx.fixture.requests.find((entry) =>
      entry.path === '/admin/api/security/approvals' && entry.method === 'POST')?.body as Record<string, unknown>;
    assert.equal(createBody.initiator, ctx.device.id);
    assert.equal(createBody.namespace, 'default');
    assert.equal((createBody.device as Record<string, unknown>).id, ctx.device.id);
    assert.equal((createBody.device as Record<string, unknown>).publicKey, ctx.device.sign.publicKey);
    const approvalBody = createBody.accessApproval as Record<string, unknown>;
    assert.equal(approvalBody.requestHash, approval.requestHash);
    assert.equal(approvalBody.tier, 'high');
    assert.equal(approvalBody.namespace, 'default');
    assert.equal(approvalBody.grantId, grant.grantId);
    assert.equal(createBody.requestHash, approval.requestHash);
    assert.equal((createBody.controllerGrant as Record<string, unknown>).grantId, grant.grantId);
    assert.equal((createBody.deviceRequest as Record<string, unknown>).device !== undefined, true);
    const inviteBody = ctx.fixture.requests.find((entry) => entry.path === '/admin/api/invite')?.body as Record<string, unknown>;
    assert.equal(inviteBody.approvalId, granted.securityApproval?.approvalId);
  } finally {
    await ctx.close();
  }
});

test('high tier fails closed when the daemon does not support the join initiator', async () => {
  const ctx = await createContext({ fixtureOptions: { ignoreInitiator: true, rejectSelfApproval: true, requireApprovalProof: false } });
  try {
    const grant = await ctx.grant();
    const request = await makeAccessRequest(ctx.device);
    const approval = await makeApproval({ request, controller: ctx.controller, grant, tier: 'high' });
    const responses = await ctx.send({ kind: 'access.request', payload: { request, approval }, seq: 1, auth: { grant } });
    const errorEnvelope = find(responses, 'error');
    assert.ok(errorEnvelope);
    const error = await openForController<protocol.MobileErrorPayload>(errorEnvelope!, ctx);
    assert.equal(error.code, 'ACCESS_DENIED');
    assert.match(error.message, /self-approval|second approver/i);
    assert.equal(ctx.fixture.approvalCreateCount, 1);
    assert.equal(ctx.fixture.approvalApproveCount, 0);
    assert.equal(ctx.fixture.inviteCount, 0);
    assert.equal(find(responses, 'access.granted'), undefined);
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
    assert.ok(find(responses, 'access.granted'));
    assert.equal(ctx.fixture.approvalCreateCount, 0);
    assert.equal(ctx.fixture.inviteCount, 1);
  } finally {
    await ctx.close();
  }
});

test('access.list returns only controller-visible requests without target/device ids in audit', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    const request = await makeAccessRequest(ctx.device);
    const approval = await makeApproval({ request, controller: ctx.controller, grant });
    await ctx.send({ kind: 'access.request', payload: { request, approval }, seq: 1, auth: { grant } });
    const responses = await ctx.send({ kind: 'access.list', payload: {}, seq: 2, auth: { grant } });
    const ack = await openForController<{ requests: Array<Record<string, unknown>> }>(find(responses, 'session.ack')!, ctx);
    assert.equal(ack.requests.length, 1);
    assert.equal(ack.requests[0]!.state, 'issued');
    assert.equal(ack.requests[0]!.deviceName, ctx.device.name);
    assert.equal(JSON.stringify(ack.requests).includes(ctx.device.id), false);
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
    assert.match(deviceError.message, /device id/i);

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
    assert.equal(ctx.fixture.inviteCount, 0);
  } finally {
    await ctx.close();
  }
});
