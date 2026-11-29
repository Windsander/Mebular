import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureProtocolBuild } from './fixtures/build.js';

await ensureProtocolBuild();
const protocol = await import('@mebular/mobile-protocol');
const { createContext } = await import('./fixtures/context.js');

async function openForController<T>(envelope: protocol.Envelope, controller: Awaited<ReturnType<typeof import('./fixtures/keys.js').createController>>, networkId: string): Promise<T> {
  const opened = await protocol.openEnvelope<T>(envelope, {
    recipientEncPrivateKey: controller.enc.privateKey,
    networkId,
    recipientId: controller.id,
  });
  return opened.payload;
}

test('pair.request calls daemon grant endpoint and returns pair.response', async () => {
  const ctx = await createContext();
  try {
    const payload: protocol.PairRequest = {
      sessionId: ctx.fixture.pairingSessionId,
      secret: ctx.fixture.pairingSecret,
      controller: {
        id: ctx.controller.id,
        signPublicKey: ctx.controller.sign.publicKey,
        encPublicKey: ctx.controller.enc.publicKey,
        platform: 'ios',
        name: 'Test Phone',
        appVersion: '0.4.0',
        protocolVersion: 1,
      },
    };
    const responses = await ctx.send({ kind: 'pair.request', payload, seq: 1 });
    assert.equal(responses.length, 1);
    assert.equal(responses[0]!.kind, 'pair.response');
    const body = await openForController<protocol.PairResponse & { sessionId?: string }>(responses[0]!, ctx.controller, ctx.fixture.networkId);
    assert.equal(body.grant.subject.id, ctx.controller.id);
    assert.equal(body.grant.network.id, ctx.fixture.networkId);
    assert.equal(body.sessionId, ctx.fixture.pairingSessionId);
    const verified = await protocol.verifyControllerGrant(body.grant, {
      masterPublicKey: ctx.fixture.masterPublicKey,
      isIssuerAdmitted: () => true,
    });
    assert.equal(verified.ok, true);
    const grantRequest = ctx.fixture.requests.find((request) => request.path === '/admin/api/controllers/grant');
    assert.ok(grantRequest);
    const proof = (grantRequest!.body as Record<string, unknown>).controllerProof as Record<string, unknown>;
    assert.equal(proof.v, 1);
    assert.equal(proof.sessionId, ctx.fixture.pairingSessionId);
    assert.equal(proof.controllerId, ctx.controller.id);
    assert.equal(typeof (proof.envelope as Record<string, unknown>).sig, 'string');
  } finally {
    await ctx.close();
  }
});

test('pairing failure codes are mapped and no grant is fabricated', async () => {
  const ctx = await createContext();
  try {
    const payload: protocol.PairRequest = {
      sessionId: ctx.fixture.pairingSessionId,
      secret: protocol.bytesToBase64Url(new Uint8Array(32).fill(7)),
      controller: {
        id: ctx.controller.id,
        signPublicKey: ctx.controller.sign.publicKey,
        encPublicKey: ctx.controller.enc.publicKey,
        platform: 'ios',
        name: 'Test Phone',
        appVersion: '0.4.0',
        protocolVersion: 1,
      },
    };
    const responses = await ctx.send({ kind: 'pair.request', payload, seq: 1 });
    assert.equal(responses[0]!.kind, 'error');
    const error = await openForController<protocol.MobileErrorPayload>(responses[0]!, ctx.controller, ctx.fixture.networkId);
    assert.equal(error.code, 'PAIRING_SECRET_INVALID');
  } finally {
    await ctx.close();
  }
});

test('missing PR1 grant endpoint is a clear capability error', async () => {
  const ctx = await createContext({ fixtureOptions: { enableGrantEndpoint: false } });
  try {
    const payload: protocol.PairRequest = {
      sessionId: ctx.fixture.pairingSessionId,
      secret: ctx.fixture.pairingSecret,
      controller: {
        id: ctx.controller.id,
        signPublicKey: ctx.controller.sign.publicKey,
        encPublicKey: ctx.controller.enc.publicKey,
        platform: 'ios',
        name: 'Test Phone',
        appVersion: '0.4.0',
        protocolVersion: 1,
      },
    };
    const responses = await ctx.send({ kind: 'pair.request', payload, seq: 1 });
    const error = await openForController<protocol.MobileErrorPayload>(responses[0]!, ctx.controller, ctx.fixture.networkId);
    assert.equal(error.code, 'INTERNAL');
    assert.match(error.message, /controller grant endpoint/i);
    assert.equal(error.details?.capability, 'controller.grant');
    assert.equal(error.details?.httpStatus, 404);
  } finally {
    await ctx.close();
  }
});
