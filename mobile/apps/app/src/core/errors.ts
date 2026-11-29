import type { ErrorCode, MobileErrorPayload, Envelope } from '@mebular/mobile-protocol';

/** Every failure the UI can show. Wire codes are kept unchanged. */
export type AppErrorCode =
  | ErrorCode
  | 'GRANT_INVALID'
  | 'OFFLINE'
  | 'KEY_UNAVAILABLE'
  | 'BIOMETRIC_UNAVAILABLE'
  | 'BIOMETRIC_FAILED'
  | 'TOTP_REQUIRED'
  | 'TOTP_INVALID'
  | 'TIMEOUT'
  | 'INVALID_LINK'
  | 'NOT_PAIRED'
  | 'TRANSPORT_UNAVAILABLE'
  | 'PUSH_DENIED'
  | 'PENDING_ACCEPTANCE'
  | 'CANCELLED'
  | 'ACCESS_LINK'
  | 'PAIRING_LINK'
  | 'APPROVAL_OFFLINE'
  | 'UNKNOWN';

export interface AppErrorOptions {
  retryable?: boolean;
  details?: Record<string, unknown>;
  cause?: unknown;
}

const RETRYABLE_CODES = new Set<AppErrorCode>([
  'NETWORK_UNREACHABLE',
  'OFFLINE',
  'NO_TARGET',
  'INTERNAL',
  'TIMEOUT',
  'TRANSPORT_UNAVAILABLE',
]);

export class AppError extends Error {
  readonly code: AppErrorCode;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;
  override readonly cause?: unknown;

  constructor(code: AppErrorCode, message: string, options: AppErrorOptions = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.retryable = options.retryable ?? RETRYABLE_CODES.has(code);
    this.details = options.details;
    this.cause = options.cause;
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

export function errorMessageKey(code: AppErrorCode): string {
  return `errors.${code}`;
}

export function asAppError(value: unknown, fallback = 'UNKNOWN'): AppError {
  if (value instanceof AppError) return value;
  if (isMobileErrorPayload(value)) {
    return new AppError(value.code, value.message, { retryable: value.retryable, details: value.details });
  }
  if (value instanceof Error) {
    // Protocol MobileError and native module errors both surface code/retryable.
    const coded = value as Error & { code?: unknown; retryable?: unknown; details?: unknown };
    if (typeof coded.code === 'string') {
      return new AppError(coded.code as AppErrorCode, value.message, {
        retryable: typeof coded.retryable === 'boolean' ? coded.retryable : undefined,
        details:
          typeof coded.details === 'object' && coded.details !== null
            ? (coded.details as Record<string, unknown>)
            : undefined,
        cause: value,
      });
    }
    return new AppError(fallback as AppErrorCode, value.message, { cause: value });
  }
  return new AppError(fallback as AppErrorCode, String(value));
}

function isMobileErrorPayload(value: unknown): value is MobileErrorPayload {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.code === 'string' && typeof record.message === 'string' && typeof record.retryable === 'boolean';
}

export function mapWireError(error: MobileErrorPayload): AppError {
  return new AppError(error.code, error.message, {
    retryable: error.retryable,
    details: error.details,
  });
}

export function isRetryable(error: unknown): boolean {
  return asAppError(error).retryable;
}

export function sanitizeErrorMessage(value: unknown): string {
  if (value instanceof AppError) return value.message;
  if (value instanceof Error) return value.message;
  return 'Unexpected error';
}

export interface TransportError extends Error {
  readonly retryable: boolean;
}

export function transportFailure(message = 'Network unreachable'): AppError {
  return new AppError('NETWORK_UNREACHABLE', message, { retryable: true });
}

export type EnvelopeHandler = (envelope: Envelope) => void | Promise<void>;
