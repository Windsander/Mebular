import assert from 'node:assert/strict';
import test from 'node:test';

import { extractMessageId } from '../src/push/payload';

test('push payload accepts only an opaque message id and ignores all content', () => {
  assert.equal(extractMessageId({ messageId: 'opaque_12345678' }), 'opaque_12345678');
  assert.equal(extractMessageId({ messageId: 'opaque_12345678', title: 'secret', body: 'task text' }), 'opaque_12345678');
  assert.equal(extractMessageId({ title: 'secret', body: 'task text' }), null);
  assert.equal(extractMessageId({ messageId: 'short' }), null);
  assert.equal(extractMessageId({ messageId: 'bad id with spaces' }), null);
  assert.equal(extractMessageId(null), null);
  assert.equal(extractMessageId('plain text'), null);
});
