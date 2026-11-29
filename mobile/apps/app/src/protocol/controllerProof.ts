import { p256 } from '@noble/curves/nist.js';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  canonicalBytes,
  pairRequestProofSigningPayload,
  type PairRequest,
} from '@mebular/mobile-protocol';

import { sha256Hex } from '../core/hash';

/**
 * R1 C-01 / contract rev 2: a direct P-256 signature by the controller signing
 * key over {sessionId, networkId, masId, controller}. This binds the pairing
 * transcript to the network key, the selected MAS key, and both controller keys.
 * The protocol package owns the exact signing payload; the app only supplies the
 * hardware signature (raw r||s, base64url).
 */
export async function buildControllerProof(
  request: Pick<PairRequest, 'sessionId' | 'networkId' | 'masId' | 'controller'>,
  sign: (data: Uint8Array) => Promise<Uint8Array>,
): Promise<PairRequest['controllerProof']> {
  const expectedControllerId = sha256Hex(base64UrlToBytes(request.controller.signPublicKey));
  if (request.controller.id !== expectedControllerId) {
    throw new Error('controller id does not match its signing key');
  }
  const signature = await sign(canonicalBytes(pairRequestProofSigningPayload(request)));
  if (signature.length !== 64) throw new Error('controller proof signature must be 64 bytes');
  return { sigAlg: 'P256-SHA256', signature: bytesToBase64Url(signature) };
}

/** Test/MAS-side helper that does not depend on WebCrypto. */
export function verifyControllerProof(request: PairRequest): boolean {
  if (request.controllerProof.sigAlg !== 'P256-SHA256') return false;
  if (sha256Hex(base64UrlToBytes(request.controller.signPublicKey)) !== request.controller.id) return false;
  try {
    return p256.verify(
      base64UrlToBytes(request.controllerProof.signature),
      canonicalBytes(pairRequestProofSigningPayload(request)),
      base64UrlToBytes(request.controller.signPublicKey),
      { prehash: true, lowS: false },
    );
  } catch {
    return false;
  }
}
