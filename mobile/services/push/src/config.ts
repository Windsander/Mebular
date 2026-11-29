// Environment configuration for the push sidecar. All credentials are optional:
// without usable APNs/FCM credentials the sidecar reports itself disabled and
// never starts a fake provider in production.

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface ApnsPushConfig {
  keyFile: string;
  keyId: string;
  teamId: string;
  topic: string;
  environment: 'production' | 'sandbox';
}

export interface FcmPushConfig {
  projectId: string;
  clientEmail: string;
  privateKeyFile?: string;
  privateKey?: string;
  tokenUri?: string;
}

export interface NtfyHintConfig {
  url: string;
  topic: string;
  token?: string;
  subscribeMode?: 'websocket' | 'json';
}

export interface PushHttpConfig {
  host: string;
  port: number;
  token?: string;
}

export interface PushConfig {
  enabled: boolean;
  providers: {
    apns?: ApnsPushConfig;
    fcm?: FcmPushConfig;
  };
  /** Only present when explicitly allowed outside production. */
  testProvider: boolean;
  ntfy?: NtfyHintConfig;
  http?: PushHttpConfig;
  storePath: string;
  allowTestProvider: boolean;
  reasons: string[];
}

export interface LoadPushConfigOptions {
  exists?: (path: string) => boolean;
  home?: string;
}

function envString(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function envInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const value = envString(env, key);
  if (value === undefined) return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function enabledFlag(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === '0' || value.toLowerCase() === 'false' || value.toLowerCase() === 'no') return false;
  if (value === '1' || value.toLowerCase() === 'true' || value.toLowerCase() === 'yes') return true;
  return undefined;
}

export function loadPushConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: LoadPushConfigOptions = {},
): PushConfig {
  const exists = options.exists ?? existsSync;
  const home = options.home ?? envString(env, 'MEBULAR_HOME') ?? homedir();
  const reasons: string[] = [];

  const requested = envString(env, 'MEBULAR_PUSH_ENABLED');
  const explicitlyEnabled = enabledFlag(requested);
  if (requested !== undefined && explicitlyEnabled === undefined) {
    reasons.push('invalid-enabled-flag');
  }
  if (explicitlyEnabled === false) reasons.push('disabled-by-env');

  const providerList = (envString(env, 'MEBULAR_PUSH_PROVIDERS') ?? 'apns,fcm')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0);
  const providers: PushConfig['providers'] = {};

  if (providerList.includes('apns')) {
    const keyFile = envString(env, 'MEBULAR_PUSH_APNS_KEY_FILE');
    const keyId = envString(env, 'MEBULAR_PUSH_APNS_KEY_ID');
    const teamId = envString(env, 'MEBULAR_PUSH_APNS_TEAM_ID');
    const topic = envString(env, 'MEBULAR_PUSH_APNS_TOPIC');
    const environment = envString(env, 'MEBULAR_PUSH_APNS_ENV') ?? 'production';
    if (keyFile === undefined || keyId === undefined || teamId === undefined || topic === undefined) {
      reasons.push('apns-credentials-missing');
    } else if (!exists(keyFile)) {
      reasons.push('apns-key-file-missing');
    } else if (environment !== 'production' && environment !== 'sandbox') {
      reasons.push('apns-invalid-environment');
    } else {
      providers.apns = { keyFile, keyId, teamId, topic, environment };
    }
  } else if (providerList.length > 0) {
    reasons.push('apns-not-requested');
  }

  if (providerList.includes('fcm')) {
    const projectId = envString(env, 'MEBULAR_PUSH_FCM_PROJECT_ID');
    const clientEmail = envString(env, 'MEBULAR_PUSH_FCM_CLIENT_EMAIL');
    const privateKeyFile = envString(env, 'MEBULAR_PUSH_FCM_PRIVATE_KEY_FILE');
    const inlineKey = envString(env, 'MEBULAR_PUSH_FCM_PRIVATE_KEY')?.replace(/\\n/g, '\n');
    if (projectId === undefined || clientEmail === undefined || (privateKeyFile === undefined && inlineKey === undefined)) {
      reasons.push('fcm-credentials-missing');
    } else if (privateKeyFile !== undefined && !exists(privateKeyFile)) {
      reasons.push('fcm-key-file-missing');
    } else {
      providers.fcm = {
        projectId,
        clientEmail,
        ...(privateKeyFile !== undefined ? { privateKeyFile } : {}),
        ...(inlineKey !== undefined ? { privateKey: inlineKey } : {}),
        ...(envString(env, 'MEBULAR_PUSH_FCM_TOKEN_URI') !== undefined
          ? { tokenUri: envString(env, 'MEBULAR_PUSH_FCM_TOKEN_URI')! }
          : {}),
      };
    }
  } else if (providerList.length > 0) {
    reasons.push('fcm-not-requested');
  }

  const allowTestProvider = envString(env, 'MEBULAR_PUSH_ALLOW_TEST_PROVIDER') === '1'
    && env.NODE_ENV !== 'production';
  if (envString(env, 'MEBULAR_PUSH_ALLOW_TEST_PROVIDER') === '1' && env.NODE_ENV === 'production') {
    reasons.push('test-provider-forbidden-in-production');
  }
  const testProvider = allowTestProvider && providerList.includes('fake');
  if (providerList.includes('fake') && !testProvider) {
    reasons.push('test-provider-not-allowed');
  }

  const unknown = providerList.filter((value) => !['apns', 'fcm', 'fake'].includes(value));
  if (unknown.length > 0) reasons.push(`unknown-provider:${unknown.join(',')}`);

  const ntfyUrl = envString(env, 'MEBULAR_PUSH_NTFY_URL');
  const ntfyTopic = envString(env, 'MEBULAR_PUSH_NTFY_TOPIC');
  let ntfy: NtfyHintConfig | undefined;
  if (ntfyUrl !== undefined || ntfyTopic !== undefined) {
    if (ntfyUrl === undefined || ntfyTopic === undefined) {
      reasons.push('ntfy-config-incomplete');
    } else {
      const mode = envString(env, 'MEBULAR_PUSH_NTFY_MODE');
      ntfy = {
        url: ntfyUrl,
        topic: ntfyTopic,
        ...(envString(env, 'MEBULAR_PUSH_NTFY_TOKEN') !== undefined
          ? { token: envString(env, 'MEBULAR_PUSH_NTFY_TOKEN')! }
          : {}),
        ...(mode === 'json' || mode === 'websocket' ? { subscribeMode: mode } : {}),
      };
    }
  }

  const httpEnabled = enabledFlag(envString(env, 'MEBULAR_PUSH_HTTP')) !== false;
  const http: PushHttpConfig | undefined = httpEnabled
    ? {
      host: envString(env, 'MEBULAR_PUSH_HTTP_HOST') ?? '127.0.0.1',
      port: envInt(env, 'MEBULAR_PUSH_HTTP_PORT', 8787),
      ...(envString(env, 'MEBULAR_PUSH_HTTP_TOKEN') !== undefined
        ? { token: envString(env, 'MEBULAR_PUSH_HTTP_TOKEN')! }
        : {}),
    }
    : undefined;

  const configured = providers.apns !== undefined || providers.fcm !== undefined || testProvider;
  const enabled = explicitlyEnabled === false ? false : configured;
  if (!configured) reasons.push('no-push-credentials');

  return {
    enabled,
    providers,
    testProvider,
    ...(ntfy !== undefined ? { ntfy } : {}),
    ...(http !== undefined ? { http } : {}),
    storePath: envString(env, 'MEBULAR_PUSH_STORE') ?? join(home, 'push', 'tokens.json'),
    allowTestProvider,
    reasons,
  };
}

/** Redacted status for logs/CLI: never includes keys, tokens or client email. */
export function describePushConfig(config: PushConfig): Record<string, unknown> {
  return {
    enabled: config.enabled,
    providers: {
      apns: config.providers.apns !== undefined
        ? {
          keyId: config.providers.apns.keyId,
          teamId: config.providers.apns.teamId,
          topic: config.providers.apns.topic,
          environment: config.providers.apns.environment,
        }
        : null,
      fcm: config.providers.fcm !== undefined
        ? { projectId: config.providers.fcm.projectId }
        : null,
      test: config.testProvider,
    },
    ntfy: config.ntfy !== undefined
      ? { url: config.ntfy.url, topic: config.ntfy.topic, mode: config.ntfy.subscribeMode ?? 'websocket' }
      : null,
    http: config.http !== undefined ? { host: config.http.host, port: config.http.port } : null,
    storePath: config.storePath,
    reasons: [...config.reasons],
  };
}
