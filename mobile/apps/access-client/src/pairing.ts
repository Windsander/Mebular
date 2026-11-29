// Pairing QR context used by the access client when a network/pairing URI is
// supplied as a hint. Strict decoding (network id, relay URLs, topics, tokens)
// is delegated to the protocol package; this module only extracts non-secret
// routing hints and validates additional MAS entries.

import {
  decodePairingPayload,
  type PairingMasRef,
  type PairingPayload,
} from '@mebular/mobile-protocol';

export interface PairingAccessContext {
  payload: PairingPayload;
  networkHint: { id: string; name: string };
  relayUrls: string[];
  /** Topic-scoped tokens from the pairing QR (main + additional MAS). */
  topicTokens: Array<{ masId: string; topicId: string; token: string }>;
}

export async function readPairingContext(uri: string, now = Date.now()): Promise<PairingAccessContext> {
  const payload = await decodePairingPayload(uri, now);
  const masEntries: PairingMasRef[] = [payload.mas, ...(payload.additionalMas ?? [])];
  const relayUrls = [...new Set(masEntries.flatMap((entry) => entry.relayUrls))];
  const topicTokens = masEntries
    .filter((entry): entry is PairingMasRef & { topicToken: string } => typeof entry.topicToken === 'string')
    .map((entry) => ({ masId: entry.id, topicId: entry.topicId, token: entry.topicToken }));
  return {
    payload,
    networkHint: { id: payload.network.id, name: payload.network.name },
    relayUrls,
    topicTokens,
  };
}
