import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MobileError,
  isMobileTaskId,
  mobileTaskId,
  validateTaskSubmit,
} from '../src/index.js';

test('mobile task id is deterministic and reserved', async () => {
  const id = await mobileTaskId('net-1', '00000000-0000-4000-8000-000000000001');
  assert.match(id, /^mob-[0-9a-f]{32}$/);
  assert.equal(id, await mobileTaskId('net-1', '00000000-0000-4000-8000-000000000001'));
  assert.notEqual(id, await mobileTaskId('net-2', '00000000-0000-4000-8000-000000000001'));
  assert.equal(isMobileTaskId(id), true);
});

test('mobile task id is case-insensitive for UUID clientRequestIds', async () => {
  const lower = 'abcdef00-0000-4000-8000-000000000001';
  const upper = lower.toUpperCase();
  assert.equal(await mobileTaskId('net-1', lower), await mobileTaskId('net-1', upper));
});

test('task submit validation', () => {
  assert.doesNotThrow(() =>
    validateTaskSubmit({
      clientRequestId: '00000000-0000-4000-8000-000000000001',
      intent: 'run the test suite',
      capability: 'test',
      priority: 'normal',
    }),
  );
  assert.throws(
    () => validateTaskSubmit({ clientRequestId: 'bad', intent: 'x' }),
    (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
  );
  assert.throws(
    () => validateTaskSubmit({ clientRequestId: '00000000-0000-4000-8000-000000000001', intent: '   ' }),
    (error: unknown) => error instanceof MobileError && error.code === 'BAD_REQUEST',
  );
});
