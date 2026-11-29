// Loopback HTTP surface for MAS push hints and local token registration.
// Responses never echo tokens or application content.

import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parsePushHint } from './hints.js';
import type { PushService } from './service.js';
import type { PushTokenStore } from './store.js';
import type { PushHttpConfig } from './config.js';
import type { PushLogger, PushPlatform } from './types.js';

export interface PushHttpServerOptions {
  service: PushService;
  store: PushTokenStore;
  http: PushHttpConfig;
  logger?: PushLogger;
  maxBodyBytes?: number;
}

export interface PushHttpServer {
  readonly server: Server;
  readonly port: number;
  close(): Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.setHeader('cache-control', 'no-store');
  res.end(payload);
}

function authorized(req: IncomingMessage, token: string | undefined): boolean {
  if (token === undefined) return true;
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const provided = Buffer.from(header.slice('Bearer '.length), 'utf-8');
  const expected = Buffer.from(token, 'utf-8');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

async function readJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return await new Promise<unknown>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new Error('body too large'));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
      } catch {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

export async function createPushHttpServer(options: PushHttpServerOptions): Promise<PushHttpServer> {
  const maxBodyBytes = options.maxBodyBytes ?? 8 * 1024;
  const token = options.http.token;

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (req.method === 'GET' && url.pathname === '/healthz') {
          sendJson(res, 200, {
            ok: options.service.enabled,
            providers: options.service.providerNames(),
          });
          return;
        }
        if (!authorized(req, token)) {
          sendJson(res, 401, { ok: false, error: 'unauthorized' });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/v1/push/hint') {
          const body = await readJson(req, maxBodyBytes);
          const hint = parsePushHint(body);
          if (hint === null) {
            sendJson(res, 400, { ok: false, error: 'bad-request' });
            return;
          }
          const result = await options.service.handleHint(hint);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/v1/push/tokens') {
          const body = await readJson(req, maxBodyBytes) as Record<string, unknown>;
          const topicId = body.topicId;
          const platform = body.platform;
          const pushToken = body.token;
          if (
            typeof topicId !== 'string' || topicId.length === 0
            || (platform !== 'ios' && platform !== 'android')
            || typeof pushToken !== 'string' || pushToken.length === 0
          ) {
            sendJson(res, 400, { ok: false, error: 'bad-request' });
            return;
          }
          await options.store.add({ topicId, platform: platform as PushPlatform, token: pushToken });
          options.logger?.({ type: 'config' });
          sendJson(res, 200, { ok: true });
          return;
        }
        if (req.method === 'DELETE' && url.pathname === '/v1/push/tokens') {
          const body = await readJson(req, maxBodyBytes) as Record<string, unknown>;
          if (typeof body.topicId !== 'string' || typeof body.token !== 'string') {
            sendJson(res, 400, { ok: false, error: 'bad-request' });
            return;
          }
          const removed = await options.store.remove(body.topicId, body.token);
          sendJson(res, 200, { ok: true, removed });
          return;
        }
        sendJson(res, 404, { ok: false, error: 'not-found' });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'error';
        if (message === 'body too large') {
          sendJson(res, 413, { ok: false, error: 'payload-too-large' });
        } else {
          sendJson(res, 400, { ok: false, error: 'bad-request' });
        }
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.http.port, options.http.host, () => resolve());
  });
  const address = server.address() as AddressInfo;

  return {
    server,
    port: address.port,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
