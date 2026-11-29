import { bytesToHex } from '@mebular/mobile-protocol';

import type { Clock, RandomSource } from './types';

export function randomBytes(random: RandomSource, length: number): Uint8Array {
  if (!Number.isInteger(length) || length <= 0) throw new Error('random length must be positive');
  const bytes = random.bytes(length);
  if (!(bytes instanceof Uint8Array) || bytes.length !== length) {
    throw new Error('random source returned the wrong length');
  }
  return bytes;
}

export function uuidv4(random: RandomSource): string {
  const bytes = randomBytes(random, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return formatUuid(bytes);
}

function formatUuid(bytes: Uint8Array): string {
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function systemClock(): Clock {
  return { now: () => Date.now() };
}

export function fixedClock(value: number): Clock {
  let now = value;
  return {
    now: () => now,
  };
}

export function advanceClock(clock: Clock, deltaMs: number): void {
  if ('set' in clock && typeof (clock as { set?: unknown }).set === 'function') {
    (clock as { set: (value: number) => void }).set(clock.now() + deltaMs);
  }
}

export function makeUuidFactory(random: RandomSource): () => string {
  return () => uuidv4(random);
}

export function shortId(value: string, length = 8): string {
  return value.length <= length ? value : value.slice(0, length);
}
