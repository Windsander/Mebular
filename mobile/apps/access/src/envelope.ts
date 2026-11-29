import {
  MobileError,
  base64UrlToBytes,
  openEnvelope,
  sealEnvelope,
  sha256Hex,
  type Envelope,
  type EnvelopeKind,
  type PartyRef,
  type PartyRole,
} from '@mebular/mobile-protocol';
import type { MasIdentity, NetworkIdentity } from './identity.js';
import { isP256PublicKey, masParty, masSigner } from './identity.js';
import type { ReplayGuard } from './state.js';

const KNOWN_KINDS: ReadonlySet<string> = new Set([
  'pair.request',
  'pair.response',
  'session.hello',
  'session.ack',
  'access.request',
  'access.granted',
  'access.denied',
  'access.list',
  'task.submit',
  'task.accepted',
  'task.update',
  'task.result',
  'task.list',
  'task.cancel',
  'task.retry',
  'mas.announce',
  'error',
]);

/** Direction table for envelope kinds (from -> to). Unknown pairs are rejected. */
export const ENVELOPE_DIRECTIONS: Readonly<Record<EnvelopeKind, { from: readonly PartyRole[]; to: readonly PartyRole[] }>> = {
  'pair.request': { from: ['controller'], to: ['mas'] },
  'pair.response': { from: ['mas'], to: ['controller'] },
  'session.hello': { from: ['controller', 'mas'], to: ['controller', 'mas'] },
  'session.ack': { from: ['controller', 'mas'], to: ['controller', 'mas'] },
  'access.request': { from: ['controller'], to: ['mas'] },
  'access.granted': { from: ['mas'], to: ['device'] },
  'access.denied': { from: ['mas'], to: ['device'] },
  'access.list': { from: ['controller'], to: ['mas'] },
  'task.submit': { from: ['controller'], to: ['mas'] },
  'task.accepted': { from: ['mas'], to: ['controller'] },
  'task.update': { from: ['mas'], to: ['controller'] },
  'task.result': { from: ['mas'], to: ['controller'] },
  'task.list': { from: ['controller'], to: ['mas'] },
  'task.cancel': { from: ['controller'], to: ['mas'] },
  'task.retry': { from: ['controller'], to: ['mas'] },
  'mas.announce': { from: ['mas'], to: ['controller'] },
  error: { from: ['controller', 'mas', 'device'], to: ['controller', 'mas', 'device'] },
};

export function directionAllowed(kind: EnvelopeKind, from: PartyRole, to: PartyRole): boolean {
  const direction = ENVELOPE_DIRECTIONS[kind];
  return direction.from.includes(from) && direction.to.includes(to);
}

const OPENABLE_KINDS: ReadonlySet<string> = new Set([
  'pair.request',
  'session.hello',
  'session.ack',
  'access.request',
  'access.list',
  'task.submit',
  'task.list',
  'task.cancel',
  'task.retry',
  'mas.announce',
  'error',
]);

export function isKnownEnvelopeKind(kind: string): kind is EnvelopeKind {
  return KNOWN_KINDS.has(kind);
}

export interface SealInput {
  kind: EnvelopeKind;
  to: PartyRef;
  payload: unknown;
  auth?: { grant: import('@mebular/mobile-protocol').ControllerGrant };
}

export interface OpenResult<T = unknown> {
  envelope: Envelope;
  payload: T;
  duplicate: boolean;
}

/**
 * Envelope ingress/egress for the MAS. Replay state is persisted before the
 * command is executed, so a crash cannot make a processed nonce reusable.
 */
export class EnvelopeCodec {
  constructor(
    private readonly network: NetworkIdentity,
    private readonly identity: MasIdentity,
    private readonly replay: ReplayGuard,
    private readonly options: { now?: () => number; maxSkewMs?: number } = {},
  ) {}

  get party(): PartyRef {
    return masParty(this.identity);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  async open<T = unknown>(envelope: Envelope, options: { allowKinds?: ReadonlySet<string> } = {}): Promise<OpenResult<T>> {
    if (envelope === null || typeof envelope !== 'object') throw new MobileError('BAD_REQUEST', 'envelope is not an object');
    if (envelope.v !== 1) throw new MobileError('VERSION_UNSUPPORTED', 'unsupported envelope version');
    if (!isKnownEnvelopeKind(envelope.kind)) throw new MobileError('VERSION_UNSUPPORTED', 'unsupported envelope kind');
    if (!OPENABLE_KINDS.has(envelope.kind)) {
      throw new MobileError('VERSION_UNSUPPORTED', 'envelope kind cannot be received by the MAS');
    }
    if (options.allowKinds !== undefined && !options.allowKinds.has(envelope.kind)) {
      throw new MobileError('VERSION_UNSUPPORTED', 'envelope kind is not accepted here');
    }
    if (!directionAllowed(envelope.kind, envelope.from?.role, envelope.to?.role)) {
      throw new MobileError('BAD_REQUEST', 'envelope direction is not allowed');
    }
    if (envelope.to?.role !== 'mas' || envelope.to.id !== this.identity.id) {
      throw new MobileError('AUTH_INVALID', 'envelope recipient mismatch');
    }
    if (envelope.to.signPublicKey !== this.identity.signPublicKey || envelope.to.encPublicKey !== this.identity.encPublicKey) {
      throw new MobileError('AUTH_INVALID', 'envelope recipient key mismatch');
    }
    if (envelope.from.role === 'controller' || envelope.from.role === 'mas') {
      if (!isP256PublicKey(envelope.from.signPublicKey) || !isP256PublicKey(envelope.from.encPublicKey)) {
        throw new MobileError('AUTH_INVALID', 'envelope sender key is not P-256');
      }
      const expectedId = await sha256Hex(base64UrlToBytes(envelope.from.signPublicKey));
      if (envelope.from.id !== expectedId) {
        throw new MobileError('AUTH_INVALID', 'envelope sender id does not match its signing key');
      }
    }

    const opened = await openEnvelope<T>(envelope, {
      recipientEncPrivateKey: this.identity.encryptionKey,
      networkId: this.network.id,
      recipientId: this.identity.id,
      now: this.now(),
      ...(this.options.maxSkewMs !== undefined ? { maxSkewMs: this.options.maxSkewMs } : {}),
    });
    // Reservation is authenticated and atomic: duplicate ids are dropped, while
    // a reused nonce/seq fails before the command handler runs.
    const recorded = await this.replay.recordEnvelope(envelope.from.id, envelope);
    if (!recorded) return { envelope, payload: opened.payload, duplicate: true };
    return { envelope, payload: opened.payload, duplicate: false };
  }

  async seal(input: SealInput): Promise<Envelope> {
    const seq = await this.replay.nextSeq();
    return sealEnvelope({
      kind: input.kind,
      from: this.party,
      to: input.to,
      payload: input.payload,
      networkId: this.network.id,
      signer: masSigner(this.identity),
      seq,
      now: this.now(),
      ...(input.auth !== undefined ? { auth: input.auth } : {}),
    });
  }
}
