import type { ControllerGrant, EnvelopeKind, PartyRef } from '@mebular/mobile-protocol';
import type { TransportRoute } from './transport/types.js';

export interface OutboundMessage {
  kind: EnvelopeKind;
  to: PartyRef;
  payload: unknown;
  route: TransportRoute;
  auth?: { grant: ControllerGrant };
}
