import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { MobileError } from '@mebular/mobile-protocol';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * MAS configuration. Secrets are read from the environment/config file but are
 * never included in health, audit, logs, or error payloads.
 *
 * See README.md for the environment variable list.
 */
export interface MasConfig {
  v: 1;
  stateDir: string;
  daemon: {
    baseUrl: string;
    /** Scoped controller token (`mobile.access`, task.read/write); never full admin. */
    accessToken?: string;
    requestTimeoutMs: number;
    /** Local daemon home is used only to read the public master key. */
    home?: string;
    /** Explicit public-only master key file (`user-master-key.json` shape). */
    masterPublicKeyFile?: string;
  };
  mcp: {
    url: string;
    token?: string;
    requestTimeoutMs: number;
    protocolVersion: string;
  };
  relay: {
    urls: string[];
    token?: string;
    /** Controller topic used when an inbound route is not available. */
    topicId?: string;
  };
  lan: {
    enabled: boolean;
    host: string;
    port: number;
    publicUrl?: string;
  };
  network: {
    id?: string;
    name?: string;
    /** base64url Ed25519 master public key. */
    masterPublicKey?: string;
  };
  mas: {
    name?: string;
    protocolVersion: 1;
    appVersion: string;
  };
  access: {
    namespace: string;
    inviteTtlMs: number;
    requestMaxTtlMs: number;
    clockSkewMs: number;
    /** Optional origin allowlist for access QR response relays. Defaults to relay.urls origins. */
    allowedRelayOrigins: string[];
  };
  task: {
    pollIntervalMs: number;
    maxPollTasks: number;
    maxResultBytes: number;
    pollMaxAgeMs: number;
  };
  push?: {
    hintUrl: string;
    token?: string;
    timeoutMs: number;
  };
  policy: {
    source: 'http' | 'file';
    filePath?: string;
    maxAgeMs: number;
  };
  limits: {
    maxConcurrent: number;
    maxPending: number;
    perControllerPerMinute: number;
  };
  logLevel: LogLevel;
}

type Env = Record<string, string | undefined>;

interface RawConfig {
  stateDir?: unknown;
  daemon?: Record<string, unknown>;
  mcp?: Record<string, unknown>;
  relay?: Record<string, unknown>;
  lan?: Record<string, unknown>;
  network?: Record<string, unknown>;
  mas?: Record<string, unknown>;
  access?: Record<string, unknown>;
  task?: Record<string, unknown>;
  push?: Record<string, unknown>;
  policy?: Record<string, unknown>;
  limits?: Record<string, unknown>;
  logLevel?: unknown;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function asBool(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (value === '1' || value.toLowerCase() === 'true') return true;
    if (value === '0' || value.toLowerCase() === 'false') return false;
  }
  return undefined;
}

function asInt(value: unknown, min: number, max: number): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) return undefined;
  return n;
}

function asStringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).map((entry) => entry.trim());
  if (typeof value === 'string') {
    return value.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  }
  return undefined;
}

function nestedString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  return asString(record?.[key]);
}

function nestedBool(record: Record<string, unknown> | undefined, key: string): boolean | undefined {
  return asBool(record?.[key]);
}

function nestedInt(record: Record<string, unknown> | undefined, key: string, min: number, max: number): number | undefined {
  return asInt(record?.[key], min, max);
}

function baseConfig(env: Env): MasConfig {
  const home = env.HOME && env.HOME.trim() !== '' ? env.HOME : homedir();
  const mebularHome = asString(env.MEBULAR_HOME) ?? join(home, '.mebular');
  const stateDir = asString(env.MEBULAR_MAS_STATE_DIR) ?? join(mebularHome, 'mobile-access');
  const daemonBase = asString(env.MEBULAR_MAS_DAEMON_URL) ?? 'http://127.0.0.1:7331';
  return {
    v: 1,
    stateDir: resolve(stateDir),
    daemon: {
      baseUrl: daemonBase.replace(/\/+$/, ''),
      requestTimeoutMs: 15_000,
    },
    mcp: {
      url: `${daemonBase.replace(/\/+$/, '')}/mcp`,
      requestTimeoutMs: 15_000,
      protocolVersion: '2024-11-05',
    },
    relay: { urls: [] },
    lan: { enabled: true, host: '127.0.0.1', port: 0 },
    network: {},
    mas: { protocolVersion: 1, appVersion: '0.4.0' },
    access: {
      namespace: 'default',
      inviteTtlMs: 2 * 60_000,
      requestMaxTtlMs: 10 * 60_000,
      clockSkewMs: 5 * 60_000,
      allowedRelayOrigins: [],
    },
    task: {
      pollIntervalMs: 1_000,
      maxPollTasks: 50,
      maxResultBytes: 64 * 1024,
      pollMaxAgeMs: 24 * 60 * 60_000,
    },
    policy: { source: 'http', maxAgeMs: 60_000 },
    limits: { maxConcurrent: 8, maxPending: 100, perControllerPerMinute: 60 },
    logLevel: 'info',
  };
}

function mergeRaw(base: MasConfig, raw: RawConfig, env: Env): MasConfig {
  const daemonBase = (asString(env.MEBULAR_MAS_DAEMON_URL) ?? nestedString(raw.daemon, 'baseUrl') ?? base.daemon.baseUrl).replace(/\/+$/, '');
  const mcpUrl = asString(env.MEBULAR_MAS_MCP_URL) ?? nestedString(raw.mcp, 'url') ?? `${daemonBase}/mcp`;
  const relayUrls = asStringList(env.MEBULAR_MAS_RELAY_URLS) ?? asStringList(raw.relay?.urls) ?? base.relay.urls;
  const stateDir = asString(env.MEBULAR_MAS_STATE_DIR) ?? asString(raw.stateDir) ?? base.stateDir;
  const policySource = nestedString(raw.policy, 'source');
  const policyFile = asString(env.MEBULAR_MAS_POLICY_FILE) ?? nestedString(raw.policy, 'filePath');
  const pushHintUrl = asString(env.MEBULAR_MAS_PUSH_HINT_URL) ?? nestedString(raw.push, 'hintUrl');
  const pushHintToken = asString(env.MEBULAR_MAS_PUSH_TOKEN) ?? nestedString(raw.push, 'token');
  const config: MasConfig = {
    ...base,
    stateDir: resolve(stateDir),
    daemon: {
      baseUrl: daemonBase,
      requestTimeoutMs: nestedInt(raw.daemon, 'requestTimeoutMs', 100, 120_000) ?? base.daemon.requestTimeoutMs,
      ...(asString(env.MEBULAR_MAS_ACCESS_TOKEN) ?? nestedString(raw.daemon, 'accessToken')
        ? { accessToken: asString(env.MEBULAR_MAS_ACCESS_TOKEN) ?? nestedString(raw.daemon, 'accessToken') }
        : {}),
      ...(asString(env.MEBULAR_MAS_DAEMON_HOME) ?? nestedString(raw.daemon, 'home')
        ? { home: resolve(asString(env.MEBULAR_MAS_DAEMON_HOME) ?? nestedString(raw.daemon, 'home')!) }
        : {}),
      ...(asString(env.MEBULAR_MAS_MASTER_KEY_FILE) ?? nestedString(raw.daemon, 'masterPublicKeyFile')
        ? {
            masterPublicKeyFile: resolve(
              asString(env.MEBULAR_MAS_MASTER_KEY_FILE) ?? nestedString(raw.daemon, 'masterPublicKeyFile')!,
            ),
          }
        : {}),
    },
    mcp: {
      url: mcpUrl,
      requestTimeoutMs: nestedInt(raw.mcp, 'requestTimeoutMs', 100, 120_000) ?? base.mcp.requestTimeoutMs,
      protocolVersion: nestedString(raw.mcp, 'protocolVersion') ?? base.mcp.protocolVersion,
      ...(asString(env.MEBULAR_MAS_MCP_TOKEN) ?? nestedString(raw.mcp, 'token')
        ? { token: asString(env.MEBULAR_MAS_MCP_TOKEN) ?? nestedString(raw.mcp, 'token') }
        : {}),
    },
    relay: {
      urls: relayUrls,
      ...(asString(env.MEBULAR_MAS_RELAY_TOKEN) ?? nestedString(raw.relay, 'token')
        ? { token: asString(env.MEBULAR_MAS_RELAY_TOKEN) ?? nestedString(raw.relay, 'token') }
        : {}),
      ...(asString(env.MEBULAR_MAS_RELAY_TOPIC) ?? nestedString(raw.relay, 'topicId')
        ? { topicId: asString(env.MEBULAR_MAS_RELAY_TOPIC) ?? nestedString(raw.relay, 'topicId') }
        : {}),
    },
    lan: {
      enabled: asBool(env.MEBULAR_MAS_LAN_ENABLED) ?? nestedBool(raw.lan, 'enabled') ?? base.lan.enabled,
      host: asString(env.MEBULAR_MAS_LAN_HOST) ?? nestedString(raw.lan, 'host') ?? base.lan.host,
      port: asInt(env.MEBULAR_MAS_LAN_PORT, 0, 65_535) ?? nestedInt(raw.lan, 'port', 0, 65_535) ?? base.lan.port,
      ...(asString(env.MEBULAR_MAS_LAN_PUBLIC_URL) ?? nestedString(raw.lan, 'publicUrl')
        ? { publicUrl: asString(env.MEBULAR_MAS_LAN_PUBLIC_URL) ?? nestedString(raw.lan, 'publicUrl') }
        : {}),
    },
    network: {
      ...(asString(env.MEBULAR_MAS_NETWORK_ID) ?? nestedString(raw.network, 'id')
        ? { id: asString(env.MEBULAR_MAS_NETWORK_ID) ?? nestedString(raw.network, 'id') }
        : {}),
      ...(asString(env.MEBULAR_MAS_NETWORK_NAME) ?? nestedString(raw.network, 'name')
        ? { name: asString(env.MEBULAR_MAS_NETWORK_NAME) ?? nestedString(raw.network, 'name') }
        : {}),
      ...(asString(env.MEBULAR_MAS_MASTER_PUBLIC_KEY) ?? nestedString(raw.network, 'masterPublicKey')
        ? { masterPublicKey: asString(env.MEBULAR_MAS_MASTER_PUBLIC_KEY) ?? nestedString(raw.network, 'masterPublicKey') }
        : {}),
    },
    mas: {
      protocolVersion: 1,
      appVersion: nestedString(raw.mas, 'appVersion') ?? base.mas.appVersion,
      ...(nestedString(raw.mas, 'name') ? { name: nestedString(raw.mas, 'name') } : {}),
    },
    access: {
      namespace: nestedString(raw.access, 'namespace') ?? base.access.namespace,
      inviteTtlMs: nestedInt(raw.access, 'inviteTtlMs', 10_000, 24 * 60 * 60_000) ?? base.access.inviteTtlMs,
      requestMaxTtlMs: nestedInt(raw.access, 'requestMaxTtlMs', 10_000, 24 * 60 * 60_000) ?? base.access.requestMaxTtlMs,
      clockSkewMs: nestedInt(raw.access, 'clockSkewMs', 1_000, 10 * 60_000) ?? base.access.clockSkewMs,
      allowedRelayOrigins: asStringList(env.MEBULAR_MAS_ALLOWED_RELAY_ORIGINS)
        ?? asStringList(raw.access?.allowedRelayOrigins)
        ?? base.access.allowedRelayOrigins,
    },
    ...(pushHintUrl !== undefined ? {
      push: {
        hintUrl: pushHintUrl,
        ...(pushHintToken !== undefined ? { token: pushHintToken } : {}),
        timeoutMs: nestedInt(raw.push, 'timeoutMs', 100, 60_000) ?? 5_000,
      },
    } : {}),
    task: {
      pollIntervalMs: nestedInt(raw.task, 'pollIntervalMs', 50, 60 * 60_000) ?? base.task.pollIntervalMs,
      maxPollTasks: nestedInt(raw.task, 'maxPollTasks', 1, 1_000) ?? base.task.maxPollTasks,
      maxResultBytes: nestedInt(raw.task, 'maxResultBytes', 256, 4 * 1024 * 1024) ?? base.task.maxResultBytes,
      pollMaxAgeMs: nestedInt(raw.task, 'pollMaxAgeMs', 60_000, 30 * 24 * 60 * 60_000) ?? base.task.pollMaxAgeMs,
    },
    policy: {
      source: policySource === 'file' ? 'file' : policyFile !== undefined && policySource === undefined ? 'file' : base.policy.source,
      maxAgeMs: nestedInt(raw.policy, 'maxAgeMs', 0, 60 * 60_000) ?? base.policy.maxAgeMs,
      ...(policyFile !== undefined ? { filePath: resolve(policyFile) } : {}),
    },
    limits: {
      maxConcurrent: nestedInt(raw.limits, 'maxConcurrent', 1, 1_000) ?? base.limits.maxConcurrent,
      maxPending: nestedInt(raw.limits, 'maxPending', 0, 10_000) ?? base.limits.maxPending,
      perControllerPerMinute:
        nestedInt(raw.limits, 'perControllerPerMinute', 1, 100_000) ?? base.limits.perControllerPerMinute,
    },
    logLevel: (asString(raw.logLevel) as LogLevel | undefined) ?? base.logLevel,
  };
  return config;
}

function validateConfig(config: MasConfig): void {
  const fail = (message: string): never => {
    throw new MobileError('BAD_REQUEST', `MAS configuration invalid: ${message}`);
  };
  if (!isAbsolute(config.stateDir)) fail('stateDir must be absolute');
  if (!/^https?:\/\//i.test(config.daemon.baseUrl)) fail('daemon.baseUrl must be http(s)');
  if (!/^https?:\/\//i.test(config.mcp.url)) fail('mcp.url must be http(s)');
  if (!/^[a-z][a-z0-9._-]{0,127}$/i.test(config.access.namespace)) fail('access.namespace is invalid');
  if (config.policy.source === 'file' && config.policy.filePath === undefined) fail('policy.filePath is required for file policy');
  if (!['debug', 'info', 'warn', 'error'].includes(config.logLevel)) fail('logLevel is invalid');
  if (config.network.id !== undefined && !/^[0-9a-f]{64}$/i.test(config.network.id)) fail('network.id must be 64 hex chars');
  for (const origin of config.access.allowedRelayOrigins) {
    try {
      const url = new URL(origin);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') fail('allowedRelayOrigins must be http(s) origins');
      if (url.origin !== origin.replace(/\/+$/, '')) fail('allowedRelayOrigins must contain origins only');
    } catch {
      fail('allowedRelayOrigins contains an invalid URL');
    }
  }
}

export interface LoadConfigOptions {
  env?: Env;
  configFile?: string;
}

/**
 * Load configuration from `MEBULAR_MAS_CONFIG` (or `<stateDir>/config.json`) and
 * environment overrides. Environment wins over the file.
 */
export async function loadMasConfig(options: LoadConfigOptions = {}): Promise<MasConfig> {
  const env = options.env ?? process.env;
  const home = env.HOME && env.HOME.trim() !== '' ? env.HOME : homedir();
  const mebularHome = asString(env.MEBULAR_HOME) ?? join(home, '.mebular');
  const explicitState = asString(env.MEBULAR_MAS_STATE_DIR);
  const configFile = options.configFile ?? asString(env.MEBULAR_MAS_CONFIG) ?? join(explicitState ?? join(mebularHome, 'mobile-access'), 'config.json');
  let raw: RawConfig = {};
  try {
    const text = await (await import('node:fs/promises')).readFile(configFile, 'utf-8');
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new MobileError('BAD_REQUEST', 'MAS configuration file must contain a JSON object');
    }
    raw = parsed as RawConfig;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const config = mergeRaw(baseConfig(env), raw, env);
  validateConfig(config);
  return config;
}

/** Safe summary for logs/health (never includes tokens or key material). */
export function describeConfig(config: MasConfig): Record<string, unknown> {
  return {
    stateDir: config.stateDir,
    daemon: { baseUrl: config.daemon.baseUrl },
    mcp: { url: config.mcp.url },
    relay: { urls: config.relay.urls, hasToken: config.relay.token !== undefined, topicConfigured: config.relay.topicId !== undefined },
    lan: { enabled: config.lan.enabled, host: config.lan.host, port: config.lan.port },
    network: { id: config.network.id ?? null, name: config.network.name ?? null },
    access: { namespace: config.access.namespace },
    policy: { source: config.policy.source },
    logLevel: config.logLevel,
  };
}

// Kept local to avoid exporting a broad utility surface.
