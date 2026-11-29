// Push sidecar wiring: providers + local token map + optional ntfy hint
// subscription + loopback HTTP API. Without credentials it reports disabled and
// starts nothing; there is no simulated production path.

import { createPushHttpServer, type PushHttpServer } from './http.js';
import { NtfyPushHintSource } from './hints.js';
import { createPushService, type PushService } from './service.js';
import type { PushConfig } from './config.js';
import type { PushLogger } from './types.js';

export interface PushSidecarStatus {
  enabled: boolean;
  reasons: string[];
  providers: string[];
  storePath: string;
  http?: { host: string; port: number };
  ntfy?: { url: string; topic: string; state: string };
  config: Record<string, unknown>;
}

export interface StartPushSidecarOptions {
  logger?: PushLogger;
}

export interface PushSidecarRuntime {
  readonly enabled: boolean;
  readonly service: PushService | null;
  status(): PushSidecarStatus;
  stop(): Promise<void>;
}

class DisabledPushSidecar implements PushSidecarRuntime {
  readonly enabled = false;
  readonly service = null;
  constructor(private readonly details: PushSidecarStatus) {}

  status(): PushSidecarStatus {
    return { ...this.details };
  }

  async stop(): Promise<void> {
    return;
  }
}

class EnabledPushSidecar implements PushSidecarRuntime {
  readonly enabled = true;
  constructor(
    readonly service: PushService,
    private readonly config: PushConfig,
    private readonly statusDetails: PushSidecarStatus,
    private readonly http: PushHttpServer | undefined,
    private readonly hints: NtfyPushHintSource | undefined,
  ) {}

  status(): PushSidecarStatus {
    return {
      ...this.statusDetails,
      ...(this.hints !== undefined
        ? {
          ntfy: {
            ...this.statusDetails.ntfy!,
            state: this.hints.health().state,
          },
        }
        : {}),
    };
  }

  async stop(): Promise<void> {
    if (this.hints !== undefined) await this.hints.stop();
    if (this.http !== undefined) await this.http.close();
  }
}

export async function startPushSidecar(
  config: PushConfig,
  options: StartPushSidecarOptions = {},
): Promise<PushSidecarRuntime> {
  const created = await createPushService(config, {
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
  });
  if (!created.enabled || created.service === undefined || created.store === undefined) {
    return new DisabledPushSidecar({
      enabled: false,
      reasons: created.reasons,
      providers: [],
      storePath: config.storePath,
      config: created.config,
      ...(config.ntfy !== undefined
        ? { ntfy: { url: config.ntfy.url, topic: config.ntfy.topic, state: 'stopped' } }
        : {}),
    });
  }

  let http: PushHttpServer | undefined;
  if (config.http !== undefined) {
    http = await createPushHttpServer({
      service: created.service,
      store: created.store,
      http: config.http,
      ...(options.logger !== undefined ? { logger: options.logger } : {}),
    });
  }

  let hints: NtfyPushHintSource | undefined;
  if (config.ntfy !== undefined) {
    hints = new NtfyPushHintSource({
      relay: config.ntfy,
      fallbackTopicId: config.ntfy.topic,
      ...(options.logger !== undefined ? { pushLogger: options.logger } : {}),
      onHint: async (hint) => {
        try {
          await created.service!.handleHint(hint);
        } catch (error) {
          options.logger?.({
            type: 'error',
            messageId: hint.messageId,
            topicId: hint.topicId,
            error: error instanceof Error ? error.message.slice(0, 200) : 'hint failed',
          });
        }
      },
    });
    hints.start();
  }

  const status: PushSidecarStatus = {
    enabled: true,
    reasons: created.reasons,
    providers: created.service.providerNames(),
    storePath: config.storePath,
    ...(config.http !== undefined
      ? { http: { host: config.http.host, port: http?.port ?? config.http.port } }
      : {}),
    ...(config.ntfy !== undefined
      ? { ntfy: { url: config.ntfy.url, topic: config.ntfy.topic, state: 'connecting' } }
      : {}),
    config: created.config,
  };
  return new EnabledPushSidecar(created.service, config, status, http, hints);
}
