import assert from 'node:assert/strict';
import test from 'node:test';
import { uuidv4 } from '@mebular/mobile-protocol';
import {
  assertNoSensitivePushFields,
  buildApnsPayload,
  buildFcmMessage,
  buildPushMessage,
  parsePushHint,
} from '../src/index.js';

test('generic push message only contains fixed copy and an opaque message id', () => {
  const messageId = uuidv4();
  const message = buildPushMessage(messageId);
  assert.deepEqual(message, {
    title: 'Mebular',
    body: 'You have a new secure message.',
    messageId,
  });
  assert.throws(() => buildPushMessage('not-a-uuid'));
});

test('APNs and FCM payloads contain no intent/result/name/device/network/topic fields', () => {
  const messageId = uuidv4();
  const apns = buildApnsPayload(messageId);
  assertNoSensitivePushFields(apns);
  const apnsJson = JSON.stringify(apns);
  for (const forbidden of ['intent', 'result', 'deviceName', 'networkName', 'topicId', 'requestId', 'access.granted']) {
    assert.equal(apnsJson.includes(forbidden), false, `APNs payload leaked ${forbidden}`);
  }

  const fcm = buildFcmMessage('push-token-value', messageId);
  assertNoSensitivePushFields(fcm);
  const fcmJson = JSON.stringify(fcm);
  for (const forbidden of ['intent', 'result', 'deviceName', 'networkName', 'topicId', 'requestId']) {
    assert.equal(fcmJson.includes(forbidden), false, `FCM payload leaked ${forbidden}`);
  }
  assert.equal((fcm as any).message.data.messageId, messageId);
});

test('assertNoSensitivePushFields rejects accidental content fields', () => {
  assert.throws(() => assertNoSensitivePushFields({ aps: { alert: { title: 'x' } }, intent: 'deploy' }), /forbidden/);
  assert.throws(() => assertNoSensitivePushFields({ message: { data: { deviceName: 'Mac' } } }), /forbidden/);
});

test('parsePushHint drops unknown fields and requires a UUID message id', () => {
  const messageId = uuidv4();
  const hint = parsePushHint({
    v: 1,
    type: 'push.hint',
    messageId,
    topicId: 'topic-1',
    intent: 'delete production',
    deviceName: 'secret-mac',
    networkName: 'secret-network',
  });
  assert.deepEqual(hint, { messageId, topicId: 'topic-1' });
  assert.equal(JSON.stringify(hint).includes('secret'), false);
  assert.equal(parsePushHint({ v: 1, messageId: 'nope', topicId: 'topic' }), null);
  assert.equal(parsePushHint({ v: 2, messageId, topicId: 'topic' }), null);
  assert.deepEqual(parsePushHint({ v: 1, messageId }, 'fallback'), { messageId, topicId: 'fallback' });
  assert.equal(parsePushHint('{broken'), null);
});
