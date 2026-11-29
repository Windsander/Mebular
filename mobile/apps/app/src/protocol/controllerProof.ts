import { p256 } from '@noble/curves/nist.js';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  canonicalBytes,
  type PairRequest,
} from '@mebular/mobile-protocol';

import { sha256Hex } from '../core/hash';

/**
 * R1 C-01: an explicit proof inside `pair.request` binding the one-time session
 * to the network key, the MAS signing key, and both controller public keys.
 * This is an additive field on the frozen PairRequest payload. The protocol
 * package itself is unchanged; E2 must verify it when this field is present.
 */
export interface ControllerProof {
  v: 1;
  sessionId: string;
  networkId: string;
  masId: string;
  controller: {
    id: string;
    signPublicKey: string;
    encPublicKey: string;
  };
  issuedAt: number;
  sigAlg: 'P256-SHA256';
  signature: string;
}

export type PairRequestWithControllerProof = PairRequest & {
  controllerProof: ControllerProof;
};

export function controllerProofValue(proof: {
  v: 1;
  sessionId: string;
  networkId: string;
  masId: string;
  controller: ControllerProof['controller'];
  issuedAt: number;
}): Record<string, unknown> {
  return {
    v: proof.v,
    sessionId: proof.sessionId,
    networkId: proof.networkId,
    masId: proof.masId,
    controller: proof.controller,
    issuedAt: proof.issuedAt,
  };
}

export async function buildControllerProof(input: {
  sessionId: string;
  networkId: string;
  masId: string;
  controller: ControllerProof['controller'];
  issuedAt: number;
  sign(data: Uint8Array): Promise<Uint8Array>;
}): Promise<ControllerProof> {
  if (input.controller.id !== sha256Hex(base64UrlToBytes(input.controller.signPublicKey))) {
    throw new Error('controller id does not match its signing key');
  }
  const value = {
    v: 1 as const,
    sessionId: input.sessionId,
    networkId: input.networkId,
    masId: input.masId,
    controller: input.controller,
    issuedAt: input.issuedAt,
  };
  const signature = await input.sign(canonicalBytes(controllerProofValue(value)));
  if (signature.length !== 64) throw new Error('controller proof signature must be 64 bytes');
  return { ...value, sigAlg: 'P256-SHA256', signature: bytesToBase64Url(signature) };
}

/** Test/MAS-side helper; returns false for any binding mismatch. */
export function verifyControllerProof(
  proof: ControllerProof,
  expected: { sessionId: string; networkId: string; masId: string; controllerSignPublicKey: string; controllerEncPublicKey: string },
): boolean {
  if (proof.v !== 1 || proof.sigAlg !== 'P256-SHA256') return false;
  if (proof.sessionId !== expected.sessionId) return false;
  if (proof.networkId !== expected.networkId) return false;
  if (proof.masId !== expected.masId) return false;
  if (proof.controller.signPublicKey !== expected.controllerSignPublicKey) return false;
  if (proof.controller.encPublicKey !== expected.controllerEncPublicKey) return false;
  const expectedControllerId = sha256Hex(base64UrlToBytes(proof.controller.signPublicKey));
  if (proof.controller.id !== expectedControllerId) return false;
  try {
    return p256.verify(
      base64UrlToBytes(proof.signature),
      canonicalBytes(controllerProofValue(proof)),
      base64UrlToBytes(proof.controller.signPublicKey),
      { prehash: true, lowS: false },
    );
  } catch {
    return false;
  }
}
