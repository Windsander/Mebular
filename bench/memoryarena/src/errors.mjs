// Deterministic adapter errors.
//
// Status codes are part of the adapter contract. Messages are short and never
// include runtime paths, tokens, prompts, or stack traces.

export class AdapterError extends Error {
  constructor(statusCode, code, message, details = undefined) {
    super(message);
    this.name = 'AdapterError';
    this.statusCode = statusCode;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function invalidRequest(message) {
  return new AdapterError(400, 'invalid_request', message);
}

export function unsupportedMemorySystem(name) {
  return new AdapterError(400, 'unsupported_memory_system', `Unsupported memory_system_name: ${name}`);
}

export function userNotInitialized() {
  return new AdapterError(404, 'user_not_initialized', 'User not initialized');
}

export function memorySystemMismatch() {
  return new AdapterError(400, 'memory_system_mismatch', 'Mismatched memory_system for user');
}

export function runtimeUnavailable(message = 'Mebular runtime is not available') {
  return new AdapterError(503, 'runtime_unavailable', message);
}

export function runtimeTimeout(message = 'Mebular runtime request timed out') {
  return new AdapterError(504, 'runtime_timeout', message);
}

export function runtimeBuildMissing(entry) {
  return new AdapterError(
    503,
    'runtime_not_built',
    `Released Mebular runtime entry is missing: ${entry}. Reinstall the exact release target.`,
  );
}

export function runtimeToolError(code, message) {
  const text = String(message ?? 'Mebular runtime rejected the request');
  switch (code) {
    case 'E_INPUT':
      return new AdapterError(400, 'runtime_invalid_input', text);
    case 'E_NOT_FOUND':
      return new AdapterError(404, 'runtime_not_found', text);
    case 'E_CONFLICT':
      return new AdapterError(409, 'runtime_conflict', text);
    default:
      return new AdapterError(500, 'runtime_error', text);
  }
}

export function listenError(message) {
  return new AdapterError(500, 'listen_failed', message);
}
