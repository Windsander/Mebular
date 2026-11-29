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
  /** Scoped controller token: mobile.access + task.read/write. No full admin. */
  accessToken?: string;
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

/** Local daemon controller API client. The token is never sent to a phone. */
export class DaemonHttpClient {
  readonly baseUrl: string;
  private readonly accessToken?: string;
  private readonly requestTimeoutMs: number;

  constructor(options: DaemonHttpOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.accessToken = options.accessToken;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      accept: 'application/json',
      ...(this.accessToken !== undefined ? { authorization: `Bearer ${this.accessToken}` } : {}),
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

  private ensureOk(response: JsonResponse): unknown {
    if (response.status >= 200 && response.status < 300) return response.body;
    const body = isRecord(response.body) ? response.body : {};
    const code = typeof body.error === 'string' ? body.error : undefined;
    const message = typeof body.message === 'string' ? body.message : `daemon request failed (${response.status})`;
    throw new DaemonHttpError(response.status, code, message);
  }

  async getJson<T = unknown>(path: string): Promise<T> {
    const response = await this.request('GET', path);
    return this.ensureOk(response) as T;
  }

  async postController<T = unknown>(path: string, body: unknown = {}): Promise<T> {
    try {
      const response = await this.request('POST', path, body);
      return this.ensureOk(response) as T;
    } catch (error) {
      if (error instanceof DaemonHttpError) throw error;
      if (error instanceof MobileError) throw error;
      throw networkUnreachable();
    }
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

  /** PR1 controller policy endpoint (level/admitted/controllerGrants/controllerRevokes). */
  async controllerPolicy(): Promise<Record<string, unknown>> {
    const body = await this.getJson('/admin/api/controllers/policy');
    return isRecord(body) ? body : {};
  }
}
