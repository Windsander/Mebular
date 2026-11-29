import type { Envelope } from '@mebular/mobile-protocol';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Parse an envelope frame from a relay. This is a shape check only: signatures,
 * ciphertext and replay protection remain the protocol layer's responsibility.
 */
export function parseEnvelopeFrame(value: unknown): Envelope | null {
  let record: unknown = value;
  if (typeof value === 'string') {
    try {
      record = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return null;
  const envelope = record as Partial<Envelope>;
  if (envelope.v !== 1) return null;
  if (typeof envelope.id !== 'string' || !UUID_V4.test(envelope.id)) return null;
  if (typeof envelope.kind !== 'string' || envelope.kind.length === 0) return null;
  if (typeof envelope.ciphertext !== 'string' || envelope.ciphertext.length === 0) return null;
  if (envelope.from === undefined || envelope.to === undefined) return null;
  if (typeof envelope.from.id !== 'string' || typeof envelope.to.id !== 'string') return null;
  if (envelope.enc === undefined || typeof envelope.enc !== 'object') return null;
  return envelope as Envelope;
}

export function isUuidV4(value: string): boolean {
  return UUID_V4.test(value);
}
