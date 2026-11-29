// Push dispatch service. A hint contains only an opaque messageId and a local
// token-routing topic. Every provider receives generic content + messageId.

import { assertUuid } from '@mebular/mobile-protocol';
import {
  EnvelopeDedupe,
  type DedupeOptions,
} from '@mebular/mobile-transport-ntfy';
import {
  describePushConfig,
  loadPushConfig,
  type PushConfig,
} from './config.js';
import { buildPushMessage, } from './payload.js';
import {
  ApnsProvider,
  FcmProvider,
  FakePushProvider,
  loadApnsPrivateKey,
  loadFcmPrivateKey,
} from './providers/index.js';
import { PushTokenStore } from './store.js';
import type {
  PushDispatchResult,
  PushHint,
  PushLogger,
  PushPlatform,
  PushProvider,
  PushSendResult,
  PushTarget,
} from './types.js';

export class PushServiceError extends Error {
  constructor(readonly code: 'BAD_REQUEST' | 'PUSH_DISABLED' | 'PROVIDER_ERROR', message: string) {
    super(message);
    this.name = 'PushServiceError';
  }
}

export interface PushServiceOptions {
  providers: Partial<Record<PushPlatform, PushProvider>>;
  store: PushTokenStore;
  dedupe?: DedupeOptions;
  logger?: PushLogger;
  now?: () => number;
}

function safeCode(value: string | undefined): string {
  return typeof value === 'string' && /^[A-Z0-9_]{1,64}$/.test(value) ? value : 'PROVIDER_ERROR';
}

export class PushService {
  private readonly providers: Partial<Record<PushPlatform, PushProvider>>;
  private readonly store: PushTokenStore;
  private readonly dedupe: EnvelopeDedupe;
  private readonly logger?: PushLogger;

  constructor(options: PushServiceOptions) {
    this.providers = options.providers;
    this.store = options.store;
    this.dedupe = new EnvelopeDedupe(options.dedupe);
    this.logger = options.logger;
  }

  get enabled(): boolean {
    return Object.keys(this.providers).length > 0;
  }

  providerNames(): string[] {
    return Object.values(this.providers)
      .filter((provider): provider is PushProvider => provider !== undefined)
      .map((provider) => provider.name);
  }

  async handleHint(hint: PushHint): Promise<PushDispatchResult> {
    if (hint === null || typeof hint !== 'object') throw new PushServiceError('BAD_REQUEST', 'hint is required');
    if (typeof hint.messageId !== 'string') throw new PushServiceError('BAD_REQUEST', 'messageId is required');
    assertUuid(hint.messageId, 'messageId');
    if (typeof hint.topicId !== 'string' || hint.topicId.length === 0 || hint.topicId.length > 256) {
      throw new PushServiceError('BAD_REQUEST', 'topicId is required');
    }
    if (!this.dedupe.accept(hint.messageId)) {
      this.logger?.({ type: 'hint', messageId: hint.messageId, topicId: hint.topicId, error: 'duplicate' });
      return { messageId: hint.messageId, delivered: 0, failed: 0, skipped: 0, deduped: true };
    }

    const targets = await this.store.list(hint.topicId);
    this.logger?.({ type: 'hint', messageId: hint.messageId, topicId: hint.topicId });
    if (targets.length === 0) {
      return { messageId: hint.messageId, delivered: 0, failed: 0, skipped: 0, deduped: false };
    }
    const message = buildPushMessage(hint.messageId);
    const results: Array<{ target: PushTarget; result: PushSendResult | null }> = [];
    for (const target of targets) {
      const provider = this.providers[target.platform];
      if (provider === undefined) {
        results.push({ target, result: null });
        this.logger?.({ type: 'skipped', messageId: hint.messageId, topicId: hint.topicId, platform: target.platform });
        continue;
      }
      let result: PushSendResult;
      try {
        result = await provider.send(target, message);
      } catch {
        result = {
          ok: false,
          provider: provider.name,
          messageId: hint.messageId,
          error: 'PROVIDER_ERROR',
          retryable: true,
        };
      }
      results.push({ target, result });
      if (result.ok) {
        this.logger?.({
          type: 'sent',
          messageId: hint.messageId,
          topicId: hint.topicId,
          platform: target.platform,
          provider: result.provider,
        });
      } else {
        this.logger?.({
          type: 'failed',
          messageId: hint.messageId,
          topicId: hint.topicId,
          platform: target.platform,
          provider: result.provider,
          error: safeCode(result.error),
        });
      }
    }
    const delivered = results.filter((entry) => entry.result?.ok === true).length;
    const failed = results.filter((entry) => entry.result !== null && entry.result.ok === false).length;
    return {
      messageId: hint.messageId,
      delivered,
      failed,
      skipped: results.length - delivered - failed,
      deduped: false,
    };
  }
}

export interface CreatePushServiceResult {
  enabled: boolean;
  reasons: string[];
  service?: PushService;
  store?: PushTokenStore;
  config: Record<string, unknown>;
}

/**
 * Build real providers from configuration. Missing credentials produce a
 * disabled result, never a fake fallback. The test provider is gated twice:
 * the loader only enables it outside production, and this factory re-checks.
 */
export async function createPushService(
  config: PushConfig,
  options: { logger?: PushLogger; dedupe?: DedupeOptions } = {},
): Promise<CreatePushServiceResult> {
  const reasons = [...config.reasons];
  if (!config.enabled) {
    return { enabled: false, reasons, config: describePushConfig(config) };
  }
  if (config.testProvider && (process.env.NODE_ENV === 'production' || !config.allowTestProvider)) {
    reasons.push('test-provider-forbidden-in-production');
    return { enabled: false, reasons, config: describePushConfig(config) };
  }

  const providers: Partial<Record<PushPlatform, PushProvider>> = {};
  if (config.providers.apns !== undefined) {
    try {
      const privateKey = await loadApnsPrivateKey(config.providers.apns.keyFile);
      providers.ios = new ApnsProvider({
        keyId: config.providers.apns.keyId,
        teamId: config.providers.apns.teamId,
        topic: config.providers.apns.topic,
        environment: config.providers.apns.environment,
        privateKey,
      });
    } catch {
      reasons.push('apns-key-invalid');
    }
  }
  if (config.providers.fcm !== undefined) {
    try {
      const privateKeyPem = config.providers.fcm.privateKeyFile !== undefined
        ? await loadFcmPrivateKey(config.providers.fcm.privateKeyFile)
        : config.providers.fcm.privateKey;
      if (privateKeyPem === undefined) throw new Error('missing FCM key');
      providers.android = new FcmProvider({
        projectId: config.providers.fcm.projectId,
        clientEmail: config.providers.fcm.clientEmail,
        privateKeyPem,
        ...(config.providers.fcm.tokenUri !== undefined ? { tokenUri: config.providers.fcm.tokenUri } : {}),
      });
    } catch {
      reasons.push('fcm-key-invalid');
    }
  }
  if (config.testProvider) {
    providers.ios = new FakePushProvider();
    providers.android = providers.ios;
  }
  if (Object.keys(providers).length === 0) {
    reasons.push('no-usable-push-provider');
    return { enabled: false, reasons, config: describePushConfig(config) };
  }

  const store = new PushTokenStore({ path: config.storePath });
  await store.load();
  const service = new PushService({
    providers,
    store,
    ...(options.dedupe !== undefined ? { dedupe: options.dedupe } : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
  });
  return { enabled: true, reasons, service, store, config: describePushConfig(config) };
}

export { loadPushConfig, describePushConfig };
export type { PushConfig };
