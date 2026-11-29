// Deterministic JSON used for every signature. See docs/MOBILE_CONTRACT.md §4.

function compareCodePoints(a: string, b: string): number {
  const aa = Array.from(a);
  const bb = Array.from(b);
  const len = Math.min(aa.length, bb.length);
  for (let i = 0; i < len; i += 1) {
    const ac = aa[i]!.codePointAt(0)!;
    const bc = bb[i]!.codePointAt(0)!;
    if (ac !== bc) return ac - bc;
  }
  return aa.length - bb.length;
}

export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value) || !Number.isSafeInteger(value)) {
      throw new Error('canonicalJson: only safe integers are allowed');
    }
    return String(value);
  }
  if (type === 'string') return JSON.stringify(value);
  if (type === 'undefined') throw new Error('canonicalJson: undefined is not a value');
  if (type === 'bigint' || type === 'symbol' || type === 'function') {
    throw new Error(`canonicalJson: unsupported type ${type}`);
  }
  if (Array.isArray(value)) {
    if (value.length !== Object.keys(value).length) throw new Error('canonicalJson: sparse arrays are not allowed');
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  }
  if (type === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error('canonicalJson: only plain objects are allowed');
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined);
    keys.sort(compareCodePoints);
    const parts: string[] = [];
    for (const key of keys) {
      parts.push(`${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new Error('canonicalJson: unsupported value');
}

export function canonicalBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalJson(value));
}

export function withoutSignature<T extends { signature?: string }>(value: T): Omit<T, 'signature'> {
  const { signature: _signature, ...rest } = value;
  return rest;
}
