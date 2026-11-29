import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { MobileError, uuidv4 } from '@mebular/mobile-protocol';
import { PushHintSender } from '../src/push.js';

async function startHintServer(status = 200): Promise<{ url: string; close(): Promise<void>; bodies: string[]; auth: Array<string | undefined> }> {
  const bodies: string[] = [];
  const auth: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk.toString(); });
    req.on('end', () => {
      bodies.push(body);
      auth.push(typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined);
      res.statusCode = status;
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    bodies,
    auth,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('push hint sends only messageId and topicId with a bearer token', async (t) => {
  const server = await startHintServer();
  t.after(async () => server.close());
  const sender = new PushHintSender({ hintUrl: server.url, token: 'hint-secret' });
  const messageId = uuidv4();
  await sender.send(messageId, 'mebular-topic-0123456789');
  assert.equal(server.bodies.length, 1);
  const body = JSON.parse(server.bodies[0]!) as Record<string, unknown>;
  assert.deepEqual(body, { v: 1, messageId, topicId: 'mebular-topic-0123456789' });
  assert.equal(server.auth[0], 'Bearer hint-secret');
  assert.equal(server.bodies[0]!.includes('intent'), false);
  assert.equal(server.bodies[0]!.includes('device'), false);
});

test('push hint rejects invalid ids and provider errors', async (t) => {
  const sender = new PushHintSender({ hintUrl: 'http://127.0.0.1:1' });
  await assert.rejects(
    () => sender.send('not-a-uuid', 'mebular-topic-0123456789'),
    (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
  );
  const failing = await startHintServer(500);
  t.after(async () => failing.close());
  const bad = new PushHintSender({ hintUrl: failing.url });
  await assert.rejects(
    () => bad.send(uuidv4(), 'mebular-topic-0123456789'),
    (error: unknown) => error instanceof MobileError && error.code === 'NETWORK_UNREACHABLE',
  );
});
