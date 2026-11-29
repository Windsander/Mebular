import { MobileError, type ErrorCode } from '@mebular/mobile-protocol';

const ERROR_CODES: ReadonlySet<string> = new Set<ErrorCode>([
  'BAD_REQUEST',
  'VERSION_UNSUPPORTED',
  'CAPABILITY_MISSING',
  'AUTH_INVALID',
  'GRANT_INVALID',
  'GRANT_EXPIRED',
  'GRANT_REVOKED',
  'SCOPE_DENIED',
  'TIER_DENIED',
  'REPLAY',
  'CLOCK_SKEW',
  'PAIRING_EXPIRED',
  'PAIRING_CONSUMED',
  'PAIRING_SECRET_INVALID',
  'ACCESS_EXPIRED',
  'ACCESS_DENIED',
  'NO_TARGET',
  'NETWORK_UNREACHABLE',
  'NOT_FOUND',
  'INTERNAL',
]);

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && ERROR_CODES.has(value);
}

/** Cross-package-safe conversion (tests may construct protocol errors from source). */
export function asMobileError(error: unknown): MobileError {
  if (error instanceof MobileError) return error;
  if (error !== null && typeof error === 'object') {
    const record = error as { code?: unknown; message?: unknown; retryable?: unknown; details?: unknown };
    if (isErrorCode(record.code)) {
      return new MobileError(record.code, typeof record.message === 'string' ? record.message : record.code, {
        retryable: record.retryable === true,
        ...(record.details !== null && typeof record.details === 'object'
          ? { details: record.details as Record<string, unknown> }
          : {}),
      });
    }
  }
  return new MobileError('INTERNAL', 'internal error');
}

export function internal(message: string, options: { retryable?: boolean; details?: Record<string, unknown> } = {}): MobileError {
  return new MobileError('INTERNAL', message, options);
}

export function networkUnreachable(message = 'network service unreachable'): MobileError {
  return new MobileError('NETWORK_UNREACHABLE', message, { retryable: true });
}

/** Strip anything that could carry content, topology, credentials or stack traces. */
export function safeErrorPayload(error: unknown): { code: ErrorCode; message: string; retryable: boolean; details?: Record<string, unknown> } {
  const mobileError = asMobileError(error);
  const details: Record<string, unknown> = {};
  if (mobileError.details !== undefined) {
    for (const [key, value] of Object.entries(mobileError.details)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) {
        // Details are allow-listed by callers; never forward free-form daemon messages.
        if (/^(capability|httpStatus|tool|reason)$/.test(key)) details[key] = value;
      }
    }
  }
  return {
    code: mobileError.code,
    message: mobileError.message,
    retryable: mobileError.retryable,
    ...(Object.keys(details).length > 0 ? { details } : {}),
  };
}
