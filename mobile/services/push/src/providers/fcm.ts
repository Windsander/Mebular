import { createPrivateKey, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { PushMessage, PushProvider, PushSendResult, PushTarget } from '../types.js';
import { buildFcmMessage } from '../payload.js';

const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

export interface FcmProviderOptions {
  projectId: string;
  clientEmail: string;
  privateKeyPem: string;
  tokenUri?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface FcmServiceAccountJwtInput {
  clientEmail: string;
  privateKey: KeyObject;
  tokenUri: string;
  now: number;
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf-8').toString('base64url');
}

export function signFcmServiceAccountJwt(input: FcmServiceAccountJwtInput): string {
  const issuedAt = Math.floor(input.now / 1000);
  const header = base64UrlJson({ alg: 'RS256', typ: 'JWT' });
  const claims = base64UrlJson({
    iss: input.clientEmail,
    scope: FCM_SCOPE,
    aud: input.tokenUri,
    iat: issuedAt,
    exp: issuedAt + 3600,
  });
  const signingInput = `${header}.${claims}`;
  const signature = cryptoSign('RSA-SHA256', Buffer.from(signingInput, 'utf-8'), input.privateKey)
    .toString('base64url');
  return `${signingInput}.${signature}`;
}

function stableError(status: number): { error: string; retryable: boolean } {
  if (status === 401 || status === 403) return { error: 'AUTH_INVALID', retryable: false };
  if (status === 404) return { error: 'UNREGISTERED', retryable: false };
  if (status === 400) return { error: 'BAD_REQUEST', retryable: false };
  if (status === 429) return { error: 'RATE_LIMITED', retryable: true };
  if (status >= 500) return { error: 'PROVIDER_UNAVAILABLE', retryable: true };
  return { error: `HTTP_${status}`, retryable: false };
}

export class FcmProvider implements PushProvider {
  readonly name = 'fcm';
  private readonly options: FcmProviderOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly key: KeyObject;
  private accessToken: { token: string; expiresAt: number } | null = null;

  constructor(options: FcmProviderOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.key = createPrivateKey({ key: options.privateKeyPem, format: 'pem' });
  }

  async send(target: PushTarget, message: PushMessage): Promise<PushSendResult> {
    if (target.platform !== 'android') {
      return { ok: false, provider: this.name, messageId: message.messageId, error: 'PLATFORM_MISMATCH' };
    }
    let accessToken: string;
    try {
      accessToken = await this.authorizationToken();
    } catch {
      return { ok: false, provider: this.name, messageId: message.messageId, error: 'AUTH_INVALID', retryable: false };
    }
    const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.options.projectId)}/messages:send`;
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(buildFcmMessage(target.token, message.messageId)),
      });
      if (response.ok) {
        return { ok: true, provider: this.name, messageId: message.messageId };
      }
      return {
        ok: false,
        provider: this.name,
        messageId: message.messageId,
        ...stableError(response.status),
      };
    } catch {
      return {
        ok: false,
        provider: this.name,
        messageId: message.messageId,
        error: 'TRANSPORT_ERROR',
        retryable: true,
      };
    }
  }

  private async authorizationToken(): Promise<string> {
    const now = this.now();
    if (this.accessToken !== null && this.accessToken.expiresAt > now) return this.accessToken.token;
    const tokenUri = this.options.tokenUri ?? DEFAULT_TOKEN_URI;
    const assertion = signFcmServiceAccountJwt({
      clientEmail: this.options.clientEmail,
      privateKey: this.key,
      tokenUri,
      now,
    });
    const response = await this.fetchImpl(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
    });
    if (!response.ok) throw new Error(`FCM OAuth HTTP ${response.status}`);
    const parsed = await response.json() as { access_token?: unknown; expires_in?: unknown };
    if (typeof parsed.access_token !== 'string' || parsed.access_token.length === 0) {
      throw new Error('FCM OAuth response missing access_token');
    }
    const expiresIn = typeof parsed.expires_in === 'number' ? parsed.expires_in : 3600;
    this.accessToken = {
      token: parsed.access_token,
      expiresAt: now + Math.max(60, expiresIn - 60) * 1000,
    };
    return parsed.access_token;
  }
}

export async function loadFcmPrivateKey(path: string): Promise<string> {
  return readFile(path, 'utf-8');
}
