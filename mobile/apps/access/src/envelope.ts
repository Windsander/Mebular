import {
  MobileError,
  openEnvelope,
  sealEnvelope,
  type Envelope,
  type EnvelopeKind,
  type PartyRef,
} from '@mebular/mobile-protocol';
import type { MasIdentity, NetworkIdentity } from './identity.js';
import { masParty, masSigner } from './identity.js';
import type { ReplayGuard } from './state.js';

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
 * Envelope ingress/egress for the MAS. Shape, party ids, direction table and
 * signature binding are enforced by the shared protocol `openEnvelope` /
 * `sealEnvelope`; this class only adds MAS replay reservation.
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

  async open<T = unknown>(envelope: Envelope): Promise<OpenResult<T>> {
    let opened: Awaited<ReturnType<typeof openEnvelope<T>>>;
    try {
      opened = await openEnvelope<T>(envelope, {
        recipientEncPrivateKey: this.identity.encryptionKey,
        recipientParty: this.party,
        networkId: this.network.id,
        now: this.now(),
        ...(this.options.maxSkewMs !== undefined ? { maxSkewMs: this.options.maxSkewMs } : {}),
      });
    } catch (error) {
      if (error instanceof MobileError) throw error;
      // Shared shape validators use plain Errors for some party-id violations.
      // Never surface them as INTERNAL; they are authentication failures.
      throw new MobileError('AUTH_INVALID', 'envelope validation failed');
    }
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
