import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MobileError,
  validateEnvelopePayload,
  type EnvelopeKind,
} from '../src/index.js';
import { NFD_NAME, validPayloads } from './fixtures.js';

const valid = validPayloads();

function without(value: unknown, key: string): Record<string, unknown> {
  const copy = { ...(value as Record<string, unknown>) };
  delete copy[key];
  return copy;
}

const malformed: Array<[EnvelopeKind, unknown]> = [
  ['session.hello', without(valid['session.hello'], 'sentAt')],
  ['session.ack', { ackId: 1, inReplyTo: 'x' }],
  ['pair.request', { ...(valid['pair.request'] as object), controller: { ...((valid['pair.request'] as { controller: object }).controller), name: NFD_NAME } }],
  ['pair.response', without(valid['pair.response'], 'grant')],
  ['access.request', without(valid['access.request'], 'request')],
  ['access.granted', { ...(valid['access.granted'] as object), tier: 'extreme' }],
  ['access.denied', { ...(valid['access.denied'] as object), reason: 'bogus' }],
  ['access.list', { limit: 0 }],
  ['access.list.response', { requests: 'not-an-array' }],
  ['access.status', { ...(valid['access.status'] as object), state: 'bogus' }],
  ['task.submit', { ...(valid['task.submit'] as object), intent: '' }],
  ['task.accepted', without(valid['task.accepted'], 'taskId')],
  ['task.update', { ...(valid['task.update'] as object), state: 'bogus' }],
  ['task.result', { ...(valid['task.result'] as object), artifacts: [{ name: 'x' }] }],
  ['task.list', { limit: 201 }],
  ['task.list.response', { tasks: [{ taskId: 'mob-abc' }] }],
  ['task.cancel', { taskId: 5 }],
  ['task.retry', { taskId: 'mob-abc', clientRequestId: 'not-a-uuid' }],
  ['mas.announce', { ...(valid['mas.announce'] as object), mas: {} }],
  ['error', { code: 'NOT_A_CODE', message: 'x', retryable: false }],
];

test('all envelope kinds accept a contract-shaped payload', () => {
  for (const [kind, payload] of Object.entries(valid) as Array<[EnvelopeKind, unknown]>) {
    assert.doesNotThrow(() => validateEnvelopePayload(kind, payload), kind);
  }
});

test('all envelope kinds reject malformed payloads', () => {
  assert.equal(malformed.length, Object.keys(valid).length);
  for (const [kind, payload] of malformed) {
    assert.throws(
      () => validateEnvelopePayload(kind, payload),
      (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
      kind,
    );
  }
});

test('all envelope kinds reject unknown top-level payload fields', () => {
  for (const [kind, payload] of Object.entries(valid) as Array<[EnvelopeKind, unknown]>) {
    assert.throws(
      () => validateEnvelopePayload(kind, { ...(payload as object), __unknown: true }),
      (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
      kind,
    );
  }
});

test('nested payload objects reject unknown fields', () => {
  const granted = valid['access.granted'] as { identity: object; network: object };
  assert.throws(
    () => validateEnvelopePayload('access.granted', {
      ...(valid['access.granted'] as object),
      identity: { ...granted.identity, __unknown: true },
    }),
    (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
  );
  assert.throws(
    () => validateEnvelopePayload('access.granted', {
      ...(valid['access.granted'] as object),
      network: { ...granted.network, __unknown: true },
    }),
    (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
  );
  const hello = valid['session.hello'] as { capabilities: string[] };
  assert.throws(
    () => validateEnvelopePayload('session.hello', { ...(valid['session.hello'] as object), capabilities: [hello.capabilities[0], 4] }),
    (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
  );
});

test('signed display names reject non-NFC in payloads', () => {
  const request = valid['access.request'] as {
    request: { device: Record<string, unknown> };
    approval: Record<string, unknown>;
  };
  assert.throws(
    () => validateEnvelopePayload('access.request', {
      ...request,
      request: { ...request.request, device: { ...request.request.device, name: NFD_NAME } },
    }),
    (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
  );
  const granted = valid['access.granted'] as { network: Record<string, unknown> };
  assert.throws(
    () => validateEnvelopePayload('access.granted', {
      ...(valid['access.granted'] as object),
      network: { ...granted.network, name: NFD_NAME },
    }),
    (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
  );
});
