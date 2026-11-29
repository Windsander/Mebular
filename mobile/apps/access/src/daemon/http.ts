import { MobileError } from '@mebular/mobile-protocol';
import { internal, networkUnreachable } from '../errors.js';

export class DaemonHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'DaemonHttpError';
  }

  get notFound(): boolean {
    return this.status === 404 || this.status === 405 || this.status === 501;
  }
}

export interface DaemonHttpOptions {
  baseUrl: string;
  adminToken?: string;
  csrfToken?: string;
  csrfCookie?: string;
  requestTimeoutMs?: number;
}

interface JsonResponse {
  status: number;
  body: unknown;
  headers: Headers;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Local daemon admin/read client. Credentials stay in this process. */
export class DaemonHttpClient {
  readonly baseUrl: string;
  private readonly adminToken?: string;
  private csrf: { token: string; cookie: string } | null;
  private readonly requestTimeoutMs: number;

  constructor(options: DaemonHttpOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.adminToken = options.adminToken;
    this.csrf = options.csrfToken !== undefined
      ? { token: options.csrfToken, cookie: options.csrfCookie ?? `mebular_csrf=${options.csrfToken}` }
      : null;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      accept: 'application/json',
      ...(this.adminToken !== undefined ? { authorization: `Bearer ${this.adminToken}` } : {}),
      ...extra,
    };
  }

  private async request(method: string, path: string, body?: unknown): Promise<JsonResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: this.headers(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
        redirect: 'manual',
      });
      const text = await response.text();
      let parsed: unknown = null;
      if (text.trim() !== '') {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      }
      return { status: response.status, body: parsed, headers: response.headers };
    } catch (error) {
      if ((error as Error).name === 'AbortError') throw networkUnreachable('daemon request timed out');
      throw networkUnreachable();
    } finally {
      clearTimeout(timer);
    }
  }

  private ensureOk(response: JsonResponse, path: string): unknown {
    if (response.status >= 200 && response.status < 300) return response.body;
    const body = isRecord(response.body) ? response.body : {};
    const code = typeof body.error === 'string' ? body.error : undefined;
    const message = typeof body.message === 'string' ? body.message : `daemon request failed (${response.status})`;
    throw new DaemonHttpError(response.status, code, message);
  }

  async getJson<T = unknown>(path: string): Promise<T> {
    const response = await this.request('GET', path);
    return this.ensureOk(response, path) as T;
  }

  async health(): Promise<Record<string, unknown> | null> {
    try {
      const response = await this.request('GET', '/healthz');
      if (response.status !== 200 || !isRecord(response.body)) return null;
      return response.body;
    } catch {
      return null;
    }
  }

  async embedInfo(): Promise<Record<string, unknown> | null> {
    try {
      const body = await this.getJson('/app/embed/info');
      return isRecord(body) ? body : null;
    } catch {
      return null;
    }
  }

  async config(): Promise<{ config?: Record<string, unknown> }> {
    const body = await this.getJson('/admin/api/config');
    return isRecord(body) ? (body as { config?: Record<string, unknown> }) : {};
  }

  async overview(): Promise<Record<string, unknown> | null> {
    try {
      const body = await this.getJson('/admin/api/overview');
      return isRecord(body) ? body : null;
    } catch {
      return null;
    }
  }

  async securityState(): Promise<Record<string, unknown>> {
    const body = await this.getJson('/admin/api/security');
    return isRecord(body) ? body : {};
  }

  async policyTimeline(): Promise<unknown> {
    return this.getJson('/admin/api/policy');
  }

  /** Fetch the console page only to obtain the CSRF double-submit pair. */
  private async discoverCsrf(): Promise<{ token: string; cookie: string }> {
    if (this.csrf !== null) return this.csrf;
    const response = await this.request('GET', '/console/');
    if (response.status < 200 || response.status >= 400) {
      throw internal('daemon CSRF token unavailable', {
        details: { httpStatus: response.status, capability: 'console.csrf' },
      });
    }
    const token = response.headers.get('x-mebular-csrf') ?? '';
    const setCookie = response.headers.getSetCookie?.() ?? response.headers.get('set-cookie')?.split(/,(?=\s*[^;,]+=)/) ?? [];
    const csrfCookie = setCookie.find((value) => value.trim().startsWith('mebular_csrf='));
    if (token === '' || csrfCookie === undefined) {
      throw internal('daemon CSRF token unavailable', { details: { capability: 'console.csrf' } });
    }
    const cookie = csrfCookie.split(';')[0]!.trim();
    this.csrf = { token, cookie };
    return this.csrf;
  }

  async postAdmin<T = unknown>(path: string, body: unknown = {}): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const csrf = await this.discoverCsrf();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
      try {
        const response = await fetch(`${this.baseUrl}${path}`, {
          method: 'POST',
          headers: this.headers({
            'content-type': 'application/json',
            'x-mebular-csrf': csrf.token,
            cookie: csrf.cookie,
            origin: this.baseUrl,
          }),
          body: JSON.stringify(body),
          signal: controller.signal,
          redirect: 'manual',
        });
        const text = await response.text();
        let parsed: unknown = null;
        if (text.trim() !== '') {
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = null;
          }
        }
        const result: JsonResponse = { status: response.status, body: parsed, headers: response.headers };
        if (response.status === 403 && attempt === 0) {
          const error = isRecord(parsed) ? parsed.error : undefined;
          if (error === 'forbidden') {
            // CSRF tokens expire after 12h; refresh once.
            this.csrf = null;
            continue;
          }
        }
        return this.ensureOk(result, path) as T;
      } catch (error) {
        if (error instanceof DaemonHttpError) throw error;
        if (error instanceof MobileError) throw error;
        if ((error as Error).name === 'AbortError') throw networkUnreachable('daemon request timed out');
        throw networkUnreachable();
      } finally {
        clearTimeout(timer);
      }
    }
    throw internal('daemon write rejected');
  }
}
