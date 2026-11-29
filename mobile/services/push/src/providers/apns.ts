import { readFile } from 'node:fs/promises';
import type { PushMessage, PushProvider, PushSendResult, PushTarget } from '../types.js';
import { buildApnsPayload } from '../payload.js';

export interface ApnsHttpRequest {
  host: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

export interface ApnsHttpResponse {
  status: number;
  body?: string;
}

export interface ApnsHttpTransport {
  request(request: ApnsHttpRequest): Promise<ApnsHttpResponse>;
}

export interface ApnsProviderOptions {
  keyId: string;
  teamId: string;
  topic: string;
  environment: 'production' | 'sandbox';
  privateKey: CryptoKey;
  http?: ApnsHttpTransport;
  now?: () => number;
  /** APNs JWT refresh window; default 50 minutes. */
  jwtTtlMs?: number;
}

export function ecdsaRawToDer(raw: Uint8Array): Uint8Array {
  if (raw.length !== 64) throw new Error('ES256 signature must be 64 bytes');
  const trim = (value: Uint8Array): Uint8Array => {
    let index = 0;
    while (index < value.length - 1 && value[index] === 0) index += 1;
    let result = value.slice(index);
    if ((result[0]! & 0x80) !== 0) {
      const padded = new Uint8Array(result.length + 1);
      padded.set(result, 1);
      result = padded;
    }
    return result;
  };
  const r = trim(raw.slice(0, 32));
  const s = trim(raw.slice(32));
  const length = 2 + r.length + 2 + s.length;
  if (length > 127) throw new Error('ES256 DER signature too long');
  const der = new Uint8Array(2 + length);
  let offset = 0;
  der[offset++] = 0x30;
  der[offset++] = length;
  der[offset++] = 0x02;
  der[offset++] = r.length;
  der.set(r, offset);
  offset += r.length;
  der[offset++] = 0x02;
  der[offset++] = s.length;
  der.set(s, offset);
  return der;
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf-8').toString('base64url');
}

export async function signApnsJwt(
  privateKey: CryptoKey,
  keyId: string,
  teamId: string,
  now: number,
): Promise<string> {
  const header = base64UrlJson({ alg: 'ES256', kid: keyId });
  const claims = base64UrlJson({ iss: teamId, iat: Math.floor(now / 1000) });
  const signingInput = `${header}.${claims}`;
  const raw = new Uint8Array(await globalThis.crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    new TextEncoder().encode(signingInput),
  ));
  return `${signingInput}.${Buffer.from(ecdsaRawToDer(raw)).toString('base64url')}`;
}

function stableError(status: number): { error: string; retryable: boolean } {
  if (status === 403 || status === 401) return { error: 'AUTH_INVALID', retryable: false };
  if (status === 404 || status === 410) return { error: 'UNREGISTERED', retryable: false };
  if (status === 400) return { error: 'BAD_REQUEST', retryable: false };
  if (status === 429) return { error: 'RATE_LIMITED', retryable: true };
  if (status >= 500) return { error: 'PROVIDER_UNAVAILABLE', retryable: true };
  return { error: `HTTP_${status}`, retryable: false };
}

export class ApnsProvider implements PushProvider {
  readonly name = 'apns';
  private readonly options: ApnsProviderOptions;
  private readonly http: ApnsHttpTransport;
  private readonly now: () => number;
  private jwt: { token: string; expiresAt: number } | null = null;

  constructor(options: ApnsProviderOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.http = options.http ?? defaultApnsHttpTransport();
  }

  async send(target: PushTarget, message: PushMessage): Promise<PushSendResult> {
    if (target.platform !== 'ios') {
      return { ok: false, provider: this.name, messageId: message.messageId, error: 'PLATFORM_MISMATCH' };
    }
    let jwt: string;
    try {
      jwt = await this.authorizationToken();
    } catch {
      return { ok: false, provider: this.name, messageId: message.messageId, error: 'AUTH_INVALID', retryable: false };
    }
    const host = this.options.environment === 'sandbox' ? 'api.sandbox.push.apple.com' : 'api.push.apple.com';
    try {
      const response = await this.http.request({
        host,
        path: `/3/device/${encodeURIComponent(target.token)}`,
        headers: {
          authorization: `bearer ${jwt}`,
          'apns-topic': this.options.topic,
          'apns-push-type': 'alert',
          'apns-priority': '10',
          'apns-id': message.messageId,
          'content-type': 'application/json',
        },
        body: JSON.stringify(buildApnsPayload(message.messageId)),
      });
      if (response.status === 200) {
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
    if (this.jwt !== null && this.jwt.expiresAt > now) return this.jwt.token;
    const token = await signApnsJwt(
      this.options.privateKey,
      this.options.keyId,
      this.options.teamId,
      now,
    );
    this.jwt = { token, expiresAt: now + (this.options.jwtTtlMs ?? 50 * 60_000) };
    return token;
  }
}

/** APNs .p8 (PKCS#8 P-256) loader. Callers keep the CryptoKey in memory only. */
export async function loadApnsPrivateKey(path: string): Promise<CryptoKey> {
  const pem = await readFile(path, 'utf-8');
  const body = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Buffer.from(body, 'base64');
  return globalThis.crypto.subtle.importKey(
    'pkcs8',
    der,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
}

function defaultApnsHttpTransport(): ApnsHttpTransport {
  return {
    request: async (request) => {
      const { connect } = await import('node:http2');
      return await new Promise<ApnsHttpResponse>((resolve, reject) => {
        const client = connect(`https://${request.host}`);
        let settled = false;
        const finish = (value: ApnsHttpResponse): void => {
          if (settled) return;
          settled = true;
          client.close();
          resolve(value);
        };
        const fail = (error: Error): void => {
          if (settled) return;
          settled = true;
          client.close();
          reject(error);
        };
        client.on('error', fail);
        const stream = client.request({
          ':method': 'POST',
          ':path': request.path,
          ':authority': request.host,
          ...request.headers,
        });
        let body = '';
        stream.setEncoding('utf8');
        stream.on('data', (chunk: string) => {
          if (body.length < 16_384) body += chunk;
        });
        stream.on('response', (headers) => {
          const status = Number(headers[':status'] ?? 0);
          stream.on('end', () => finish({ status, body }));
        });
        stream.on('error', fail);
        stream.setTimeout(10_000, () => {
          stream.close();
          fail(new Error('APNs request timed out'));
        });
        stream.end(request.body);
      });
    },
  };
}
