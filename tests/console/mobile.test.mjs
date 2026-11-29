// Mobile v1 · console pure helpers: PairingPayload/URI, grant partition, revoke body,
// access-link validation. No DOM / no network — the HTTP fixture lives in tests/desktop/mobile.test.mjs.

import { describe, it, expect } from '@jest/globals';
import {
  PAIRING_CONTEXT_INCOMPLETE,
  PAIRING_URI_PREFIX,
  ACCESS_URI_PREFIX,
  base64urlJson,
  buildPairingPayload,
  canonicalJson,
  controllerLists,
  decodeMebularUri,
  pairingCountdown,
  revokeRequestBody,
  summarizeAccessUri,
} from '../../packages/console/mobile.js';

const b64url = (value) => Buffer.from(String(value), 'utf-8').toString('base64')
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const context = {
  network: {
    id: 'a'.repeat(64),
    name: 'Home',
    masterPublicKey: 'master-key',
    fingerprint: 'aaaa-bbbb-cccc-dddd-eeee-ffff-0000-1111',
  },
  mas: {
    id: 'b'.repeat(64),
    signPublicKey: 'mas-sign',
    encPublicKey: 'mas-enc',
    relayUrls: ['https://relay.example'],
    topicId: 'topic-1',
  },
};

const pairingResponse = {
  ok: true,
  sessionId: 'session-1',
  secret: 'one-time-secret',
  expiresAt: 1_000_000,
  ...context,
};

describe('canonical JSON / base64url', () => {
  it('sorts keys, rejects floats, omits undefined, matches UTF-8 base64url', () => {
    expect(canonicalJson({ b: 2, a: 'x', c: [true, null], d: undefined }))
      .toBe('{"a":"x","b":2,"c":[true,null]}');
    expect(() => canonicalJson({ n: 1.5 })).toThrow(/safe integers/);
    expect(base64urlJson({ z: 1, a: '中' })).toBe(b64url('{"a":"中","z":1}'));
  });
});

describe('PairingPayload (MOBILE_CONTRACT §6.1)', () => {
  it('builds mebular://pair from session + network + MAS context', () => {
    const built = buildPairingPayload(pairingResponse, { now: 500 });
    expect(built.ok).toBe(true);
    expect(built.uri.startsWith(PAIRING_URI_PREFIX)).toBe(true);
    expect(built.payload).toMatchObject({
      v: 1,
      type: 'pair',
      network: context.network,
      mas: context.mas,
      session: { id: 'session-1', secret: 'one-time-secret', expiresAt: 1_000_000 },
      issuedAt: 500,
    });
    const decoded = decodeMebularUri(built.uri);
    expect(decoded.ok).toBe(true);
    expect(decoded.payload).toEqual(built.payload);
  });

  it('accepts a nested context envelope (IPC bridge) and a complete payload', () => {
    const nested = buildPairingPayload({
      sessionId: 's2', secret: 'k2', expiresAt: 2_000_000, context,
    }, { now: 1 });
    expect(nested.ok).toBe(true);
    expect(buildPairingPayload({ payload: nested.payload }, { now: 1 }).ok).toBe(true);
  });

  it('fails closed with missing fields instead of producing a fake QR', () => {
    const missing = buildPairingPayload({ sessionId: 's', secret: 'k', expiresAt: 1_000 }, { now: 1 });
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe(PAIRING_CONTEXT_INCOMPLETE);
    expect(missing.missing).toEqual(expect.arrayContaining([
      'network.id', 'mas.signPublicKey', 'relayUrls', 'topicId',
    ]));
    expect(missing.uri).toBeUndefined();
  });

  it('rejects an already expired complete payload', () => {
    const built = buildPairingPayload(pairingResponse, { now: 1_000_001 });
    expect(built).toMatchObject({ ok: false, code: 'PAIRING_EXPIRED' });
  });
});

describe('controller list / revoke', () => {
  const grant = (id, extra = {}) => ({
    v: 1,
    grantId: id,
    subject: { id: 'c'.repeat(64), name: 'Pixel', platform: 'android' },
    scope: ['access.approve', 'task.read'],
    maxSecurityTier: 'medium',
    issuedAt: 100,
    expiresAt: 10_000,
    ...extra,
  });

  it('partitions active / revoked / expired and keeps lastSeen', () => {
    const lists = controllerLists({
      controllers: [
        { grant: grant('g1'), lastSeen: 500 },
        { grant: grant('g2') },
        { grant: grant('g3', { expiresAt: 50 }) },
      ],
      revoked: [{ grantId: 'g2' }],
    }, 1000);
    expect(lists.active.map((row) => row.grantId)).toEqual(['g1']);
    expect(lists.revoked.map((row) => row.grantId)).toEqual(['g2']);
    expect(lists.expired.map((row) => row.grantId)).toEqual(['g3']);
    expect(lists.active[0].lastSeen).toBe(500);
    expect(lists.active[0]).toMatchObject({ name: 'Pixel', platform: 'android', maxSecurityTier: 'medium' });
  });

  it('supports grants/revokes aliases; malformed response is empty, not invented', () => {
    const aliased = controllerLists({ grants: [grant('g1')], revokes: [] }, 1000);
    expect(aliased.active).toHaveLength(1);
    expect(controllerLists({ unexpected: true }, 1000)).toMatchObject({ active: [], revoked: [], expired: [] });
  });

  it('revoke body only includes a valid subject hex', () => {
    expect(revokeRequestBody({ grantId: 'g1', subject: 'd'.repeat(64) }))
      .toEqual({ grantId: 'g1', subject: 'd'.repeat(64) });
    expect(revokeRequestBody({ grantId: 'g1', subject: 'not-a-key' })).toEqual({ grantId: 'g1' });
    expect(revokeRequestBody({})).toBeNull();
  });
});

describe('countdown / access link preview', () => {
  it('formats countdown and marks expiry', () => {
    expect(pairingCountdown(65_000, 5_000)).toMatchObject({ expired: false, text: '01:00' });
    expect(pairingCountdown(1_000, 1_000).expired).toBe(true);
  });

  it('validates mebular://access and reports device/expiry only', () => {
    const payload = {
      v: 1,
      type: 'access',
      device: { id: 'dev', publicKey: 'pub', name: 'Laptop', platform: 'macos' },
      response: { publicKey: 'enc', relayUrl: 'https://relay', topicId: 't' },
      nonce: 'n',
      issuedAt: 1,
      expiresAt: 10_000,
      sigAlg: 'Ed25519',
      signature: 'sig',
    };
    const uri = `${ACCESS_URI_PREFIX}${base64urlJson(payload)}`;
    const info = summarizeAccessUri(uri, 5_000);
    expect(info).toMatchObject({ ok: true, expired: false, device: { name: 'Laptop', platform: 'macos' } });
    expect(summarizeAccessUri('https://evil.example', 1)).toMatchObject({ ok: false, code: 'BAD_URI' });
  });
});
