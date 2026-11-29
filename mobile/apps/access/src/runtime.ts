import { MobileError } from '@mebular/mobile-protocol';
import { loadMasConfig, type MasConfig } from './config.js';
import { DaemonAdminClient } from './daemon/client.js';
import { DaemonHttpClient } from './daemon/http.js';
import { McpHttpClient } from './daemon/mcp.js';
import { FilePolicyReader, HttpPolicyReader, type PolicyReader } from './daemon/policy.js';
import { loadOrCreateMasIdentity, resolveNetworkIdentity, type MasIdentity, type NetworkIdentity } from './identity.js';
import { MobileAccessService, type Logger } from './service.js';
import { PushHintSender } from './push.js';
import { AuditLog, ReplayGuard } from './state.js';
import type { Transport } from './transport/types.js';

export interface AccessRuntimeOptions {
  transports?: Transport[];
  now?: () => number;
  logger?: Logger;
  daemon?: DaemonAdminClient;
  mcp?: McpHttpClient;
  policy?: PolicyReader;
  push?: PushHintSender;
}

export interface AccessRuntime {
  config: MasConfig;
  network: NetworkIdentity;
  identity: MasIdentity;
  daemon: DaemonAdminClient;
  mcp: McpHttpClient;
  policy: PolicyReader;
  replay: ReplayGuard;
  audit: AuditLog;
  service: MobileAccessService;
}

/**
 * Build the MAS runtime from configuration. Production transports are injected
 * by E4; without one the service starts health-only and reports `degraded` rather
 * than pretending to be reachable.
 */
export async function createAccessRuntime(
  config: MasConfig,
  options: AccessRuntimeOptions = {},
): Promise<AccessRuntime> {
  const daemonHttp = options.daemon?.http ?? new DaemonHttpClient({
    baseUrl: config.daemon.baseUrl,
    ...(config.daemon.accessToken !== undefined ? { accessToken: config.daemon.accessToken } : {}),
    requestTimeoutMs: config.daemon.requestTimeoutMs,
  });
  const daemon = options.daemon ?? new DaemonAdminClient(daemonHttp);
  const network = await resolveNetworkIdentity(config);
  const identity = await loadOrCreateMasIdentity(config.stateDir);
  const mcp = options.mcp ?? new McpHttpClient({
    url: config.mcp.url,
    ...(config.mcp.token !== undefined ? { token: config.mcp.token } : {}),
    requestTimeoutMs: config.mcp.requestTimeoutMs,
    protocolVersion: config.mcp.protocolVersion,
    clientVersion: config.mas.appVersion,
  });
  const policy = options.policy ?? (
    config.policy.source === 'file'
      ? new FilePolicyReader(config.policy.filePath!, config.policy.maxAgeMs, options.now ?? Date.now)
      : new HttpPolicyReader(daemonHttp, config.policy.maxAgeMs, options.now ?? Date.now)
  );
  const replay = new ReplayGuard(config.stateDir, {
    retentionMs: Math.max(10 * 60_000, config.access.clockSkewMs * 2),
    clockWindowMs: config.access.clockSkewMs,
  });
  const audit = new AuditLog(config.stateDir);
  const push = options.push ?? (config.push !== undefined
    ? new PushHintSender(config.push)
    : undefined);
  const service = new MobileAccessService({
    config,
    network,
    identity,
    daemon,
    mcp,
    policy,
    replay,
    audit,
    ...(options.transports !== undefined ? { transports: options.transports } : {}),
    ...(push !== undefined ? { push } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
  });
  return { config, network, identity, daemon, mcp, policy, replay, audit, service };
}

export interface StartMasOptions extends AccessRuntimeOptions {
  configFile?: string;
  env?: Record<string, string | undefined>;
}

export async function startMas(options: StartMasOptions = {}): Promise<AccessRuntime> {
  const config = await loadMasConfig({ ...(options.configFile !== undefined ? { configFile: options.configFile } : {}), ...(options.env !== undefined ? { env: options.env } : {}) });
  const runtime = await createAccessRuntime(config, options);
  await runtime.service.start();
  return runtime;
}
