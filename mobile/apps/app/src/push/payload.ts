/**
 * Push payloads are generic. The only accepted field is an opaque message id;
 * anything else is ignored. This function is intentionally pure so it can be
 * unit tested without native notification modules.
 */
export function extractMessageId(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) return null;
  const value = (data as Record<string, unknown>).messageId;
  if (typeof value !== 'string') return null;
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(value)) return null;
  return value;
}
