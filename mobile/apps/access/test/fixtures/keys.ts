import {
  base64UrlToBytes,
  generateEd25519KeyPair,
  generateP256EcdhKeyPair,
  generateP256SignKeyPair,
  hexToBytes,
  sha256Hex,
  type P256KeyPair,
  type Ed25519KeyPair,
  type PartyRef,
} from '@mebular/mobile-protocol';

export interface ControllerIdentity {
  sign: P256KeyPair;
  enc: P256KeyPair;
  id: string;
  party: PartyRef;
}

export interface DeviceIdentity {
  sign: Ed25519KeyPair;
  enc: P256KeyPair;
  id: string;
  party: PartyRef;
}

export async function createController(name = 'Test Phone'): Promise<ControllerIdentity> {
  const sign = await generateP256SignKeyPair();
  const enc = await generateP256EcdhKeyPair();
  const id = await sha256Hex(base64UrlToBytes(sign.publicKey));
  return {
    sign,
    enc,
    id,
    party: { role: 'controller', id, signPublicKey: sign.publicKey, encPublicKey: enc.publicKey },
  };
}

export async function createDevice(name = 'Studio Mac'): Promise<DeviceIdentity & { name: string }> {
  const sign = await generateEd25519KeyPair();
  const enc = await generateP256EcdhKeyPair();
  const id = await sha256Hex(hexToBytes(sign.publicKey));
  return {
    sign,
    enc,
    id,
    name,
    party: { role: 'device', id, signPublicKey: sign.publicKey, encPublicKey: enc.publicKey },
  };
}
