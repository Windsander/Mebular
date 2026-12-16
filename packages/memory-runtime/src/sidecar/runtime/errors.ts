// Sidecar 启动错误映射（config/lock/token/server -> SidecarStartupError）。
import { SidecarConfigError } from '../config.js';
import { SidecarServerError } from '../server.js';
import { StartLockError } from '../start-lock.js';
import { TokenError } from '../token.js';
import { SidecarStartupError } from './types.js';

export function startupFromConfigError(error: SidecarConfigError): SidecarStartupError {
  switch (error.code) {
    case 'legacy_config_unsupported':
      return new SidecarStartupError('legacy_config_unsupported', 3, error.message);
    case 'bind_not_loopback':
      return new SidecarStartupError('bind_not_loopback', 4, error.message);
    case 'data_dir_forbidden':
      return new SidecarStartupError('data_dir_forbidden', 3, error.message);
    case 'capability_url_invalid':
      return new SidecarStartupError('config_invalid', 3, error.message);
    case 'config_invalid':
    default:
      return new SidecarStartupError('config_invalid', 3, error.message);
  }
}

export function startupFromUnknown(error: unknown): SidecarStartupError {
  if (error instanceof SidecarStartupError) return error;
  if (error instanceof StartLockError) {
    return new SidecarStartupError(error.code, error.exitCode, error.message);
  }
  if (error instanceof SidecarConfigError) return startupFromConfigError(error);
  if (error instanceof TokenError) {
    return error.code === 'token_permissions_insecure'
      ? new SidecarStartupError('token_permissions_insecure', 5, error.message)
      : new SidecarStartupError('capability_token_invalid', 5, error.message);
  }
  if (error instanceof SidecarServerError) {
    return error.code === 'bind_not_loopback'
      ? new SidecarStartupError('bind_not_loopback', 4, error.message)
      : new SidecarStartupError('bind_failed', 4, error.message);
  }
  return new SidecarStartupError('internal', 1, (error as Error)?.message ?? 'sidecar 启动失败');
}
