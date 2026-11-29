// Local ntfy-compatible relay fixture for transport tests only.
// It implements the small surface the adapter uses: publish, NDJSON subscribe
// and WebSocket subscribe. It is never imported by production code.

import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';

export interface NtfyFixtureMessage {
  id: string;
  topic: string;
  body: string;
  headers: IncomingMessage['headers'];
  publishedAt: number;
}

export interface NtfyTestRelay {
  url: string;
  port: number;
  messages: NtfyFixtureMessage[];
  publishCount: number;
  subscribeCount: number;
  token?: string;
  publishRaw(topic: string, body: string): void;
  dropSubscribers(): void;
  close(): Promise<void>;
}

interface StreamSubscriber {
  res: import('node:http').ServerResponse;
  topic: string;
}

function sendEvent(res: import('node:http').ServerResponse, event: Record<string, unknown>): void {
  res.write(`${JSON.stringify(event)}\n`);
}

export async function startNtfyTestRelay(options: { token?: string; tokensByTopic?: Record<string, string> } = {}): Promise<NtfyTestRelay> {
  const messages: NtfyFixtureMessage[] = [];
  const streams = new Set<StreamSubscriber>();
  const sockets = new Map<string, Set<WebSocket>>();
  let publishCount = 0;
  let subscribeCount = 0;

  const token = options.token;
  const authOk = (req: IncomingMessage, url: URL, topic: string): boolean => {
    const expected = options.tokensByTopic?.[topic] ?? token;
    if (expected === undefined) return true;
    if (req.headers.authorization === `Bearer ${expected}`) return true;
    return url.searchParams.get('token') === expected;
  };

  const wss = new WebSocketServer({ noServer: true });

  const sendBacklog = (topic: string, since: string | null): NtfyFixtureMessage[] => {
    const topicMessages = messages.filter((message) => message.topic === topic);
    if (since === null) return topicMessages;
    const index = topicMessages.findIndex((message) => message.id === since);
    return index < 0 ? topicMessages : topicMessages.slice(index + 1);
  };

  const broadcast = (message: NtfyFixtureMessage): void => {
    for (const subscriber of streams) {
      if (subscriber.topic !== message.topic) continue;
      sendEvent(subscriber.res, {
        id: message.id,
        time: message.publishedAt,
        event: 'message',
        topic: message.topic,
        message: message.body,
      });
    }
    for (const socket of sockets.get(message.topic) ?? []) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      socket.send(JSON.stringify({
        id: message.id,
        time: message.publishedAt,
        event: 'message',
        topic: message.topic,
        message: message.body,
      }));
    }
  };

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const parts = url.pathname.split('/').filter((part) => part.length > 0);
    const topic = decodeURIComponent(parts[0] ?? '');
    const suffix = parts[1] ?? '';

    if (topic.length === 0) {
      res.statusCode = 404;
      res.end('no topic');
      return;
    }

    if (req.method === 'POST' && suffix === '') {
      if (!authOk(req, url, topic)) {
        res.statusCode = 401;
        res.end('unauthorized');
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf-8');
        const message: NtfyFixtureMessage = {
          id: randomUUID(),
          topic,
          body,
          headers: req.headers,
          publishedAt: Date.now(),
        };
        messages.push(message);
        publishCount += 1;
        broadcast(message);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ id: message.id, time: message.publishedAt, event: 'message', topic }));
      });
      return;
    }

    if (req.method === 'GET' && suffix === 'json') {
      if (!authOk(req, url, topic)) {
        res.statusCode = 401;
        res.end('unauthorized');
        return;
      }
      subscribeCount += 1;
      res.statusCode = 200;
      res.setHeader('content-type', 'application/x-ndjson');
      res.setHeader('cache-control', 'no-cache');
      res.flushHeaders();
      sendEvent(res, { id: randomUUID(), event: 'open', topic });
      for (const message of sendBacklog(topic, url.searchParams.get('since'))) {
        sendEvent(res, {
          id: message.id,
          time: message.publishedAt,
          event: 'message',
          topic: message.topic,
          message: message.body,
        });
      }
      const subscriber = { res, topic };
      streams.add(subscriber);
      res.on('close', () => streams.delete(subscriber));
      return;
    }

    res.statusCode = 404;
    res.end('not found');
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const parts = url.pathname.split('/').filter((part) => part.length > 0);
    const topic = decodeURIComponent(parts[0] ?? '');
    const suffix = parts[1] ?? '';
    if (suffix !== 'ws' || topic.length === 0 || !authOk(req, url, topic)) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      subscribeCount += 1;
      const set = sockets.get(topic) ?? new Set<WebSocket>();
      sockets.set(topic, set);
      set.add(ws);
      ws.on('close', () => {
        set.delete(ws);
        if (set.size === 0) sockets.delete(topic);
      });
      ws.send(JSON.stringify({ id: randomUUID(), event: 'open', topic }));
      for (const message of sendBacklog(topic, url.searchParams.get('since'))) {
        ws.send(JSON.stringify({
          id: message.id,
          time: message.publishedAt,
          event: 'message',
          topic: message.topic,
          message: message.body,
        }));
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    messages,
    get publishCount() {
      return publishCount;
    },
    get subscribeCount() {
      return subscribeCount;
    },
    get token() {
      return token;
    },
    publishRaw(topic: string, body: string) {
      const message: NtfyFixtureMessage = {
        id: randomUUID(),
        topic,
        body,
        headers: {},
        publishedAt: Date.now(),
      };
      messages.push(message);
      broadcast(message);
    },
    dropSubscribers() {
      for (const subscriber of streams) {
        try {
          subscriber.res.end();
        } catch {
          // ignore
        }
      }
      streams.clear();
      for (const set of sockets.values()) {
        for (const socket of set) socket.terminate();
        set.clear();
      }
      sockets.clear();
    },
    close: async () => {
      for (const subscriber of streams) {
        try {
          subscriber.res.end();
        } catch {
          // ignore
        }
      }
      streams.clear();
      for (const set of sockets.values()) {
        for (const socket of set) socket.close();
        set.clear();
      }
      sockets.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  } as NtfyTestRelay;
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3_000,
  intervalMs = 10,
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}
