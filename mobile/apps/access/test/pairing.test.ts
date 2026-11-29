import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureProtocolBuild } from './fixtures/build.js';

await ensureProtocolBuild();
const protocol = await import('@mebular/mobile-protocol');
const { createContext, makePairRequest } = await import('./fixtures/context.js');

async function openForController<T>(envelope: protocol.Envelope, ctx: Awaited<ReturnType<typeof createContext>>): Promise<T> {
  const opened = await protocol.openEnvelope<T>(envelope, {
    recipientEncPrivateKey: ctx.controller.enc.privateKey,
    recipientParty: ctx.controller.party,
    networkId: ctx.fixture.networkId,
  });
  return opened.payload;
}

test('pair.request proves the controller, forwards the proof and returns pair.response', async () => {
  const ctx = await createContext();
  try {
    const payload = await makePairRequest(ctx);
    const responses = await ctx.send({ kind: 'pair.request', payload, seq: 1 });
    assert.equal(responses.length, 1);
    assert.equal(responses[0]!.kind, 'pair.response');
    const body = await openForController<protocol.PairResponse>(responses[0]!, ctx);
    assert.equal(body.sessionId, ctx.fixture.pairingSessionId);
    assert.equal(body.grant.subject.id, ctx.controller.id);
    assert.equal(body.grant.network.id, ctx.fixture.networkId);
    const verified = await protocol.verifyControllerGrant(body.grant, {
      masterPublicKey: ctx.fixture.masterPublicKey,
      isIssuerAdmitted: () => true,
    });
    assert.equal(verified.ok, true);
    const grantRequest = ctx.fixture.requests.find((request) => request.path === '/admin/api/controllers/grant');
    assert.ok(grantRequest);
    const requestBody = grantRequest!.body as Record<string, unknown>;
    assert.equal(requestBody.networkId, ctx.fixture.networkId);
    assert.equal(requestBody.masId, ctx.mas.id);
    const proof = requestBody.controllerProof as Record<string, unknown>;
    assert.equal(proof.sigAlg, 'P256-SHA256');
    assert.equal(typeof proof.signature, 'string');
    // No full-admin credential is configured or sent.
    assert.equal('adminToken' in ctx.config.daemon, false);
  } finally {
    await ctx.close();
  }
});

test('pairing failure codes are mapped and no grant is fabricated', async () => {
  const ctx = await createContext();
  try {
    const payload = await makePairRequest(ctx);
    payload.secret = protocol.bytesToBase64Url(new Uint8Array(32).fill(7));
    const responses = await ctx.send({ kind: 'pair.request', payload, seq: 1 });
    assert.equal(responses[0]!.kind, 'error');
    const error = await openForController<protocol.MobileErrorPayload>(responses[0]!, ctx);
    assert.equal(error.code, 'PAIRING_SECRET_INVALID');
  } finally {
    await ctx.close();
  }
});

test('pair request proof is bound to session, network, MAS and controller', async () => {
  const ctx = await createContext();
  try {
    const wrongSession = await makePairRequest(ctx);
    wrongSession.sessionId = '22222222-2222-4222-8222-222222222222';
    const wrongSessionResponse = await ctx.send({ kind: 'pair.request', payload: wrongSession, seq: 1 });
    const sessionError = await openForController<protocol.MobileErrorPayload>(wrongSessionResponse[0]!, ctx);
    assert.equal(sessionError.code, 'AUTH_INVALID');

    const wrongMas = await makePairRequest(ctx);
    wrongMas.masId = 'f'.repeat(64);
    const wrongMasResponse = await ctx.send({ kind: 'pair.request', payload: wrongMas, seq: 2 });
    const masError = await openForController<protocol.MobileErrorPayload>(wrongMasResponse[0]!, ctx);
    assert.equal(masError.code, 'AUTH_INVALID');

    const tampered = await makePairRequest(ctx);
    tampered.controllerProof.signature = `${tampered.controllerProof.signature.slice(0, -2)}AA`;
    const tamperedResponse = await ctx.send({ kind: 'pair.request', payload: tampered, seq: 3 });
    const proofError = await openForController<protocol.MobileErrorPayload>(tamperedResponse[0]!, ctx);
    assert.equal(proofError.code, 'AUTH_INVALID');
  } finally {
    await ctx.close();
  }
});

test('short pairing secret is rejected before any daemon call', async () => {
  const ctx = await createContext();
  try {
    const payload = await makePairRequest(ctx);
    payload.secret = protocol.bytesToBase64Url(new Uint8Array(16).fill(7));
    const responses = await ctx.send({ kind: 'pair.request', payload, seq: 1 });
    const error = await openForController<protocol.MobileErrorPayload>(responses[0]!, ctx);
    assert.equal(error.code, 'BAD_REQUEST');
    assert.equal(ctx.fixture.requests.some((request) => request.path === '/admin/api/controllers/grant'), false);
  } finally {
    await ctx.close();
  }
});

test('missing PR1 grant endpoint is a clear capability error', async () => {
  const ctx = await createContext({ fixtureOptions: { enableGrantEndpoint: false } });
  try {
    const payload = await makePairRequest(ctx);
    const responses = await ctx.send({ kind: 'pair.request', payload, seq: 1 });
    const error = await openForController<protocol.MobileErrorPayload>(responses[0]!, ctx);
    assert.equal(error.code, 'CAPABILITY_MISSING');
    assert.match(error.message, /controller grant endpoint/i);
    assert.equal(error.details?.capability, 'controller.grant');
    assert.equal(error.details?.httpStatus, 404);
  } finally {
    await ctx.close();
  }
});
