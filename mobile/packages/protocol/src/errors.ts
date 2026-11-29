import type { ErrorCode, MobileErrorPayload } from './types.js';

export class MobileError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, options: { retryable?: boolean; details?: Record<string, unknown> } = {}) {
    super(message);
    this.name = 'MobileError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.details = options.details;
  }

  toPayload(): MobileErrorPayload {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export function isMobileError(value: unknown): value is MobileError {
  return value instanceof MobileError;
}
