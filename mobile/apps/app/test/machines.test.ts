import assert from 'node:assert/strict';
import test from 'node:test';
import type { TaskState } from '@mebular/mobile-protocol';

import { initialConnection, reduceConnection } from '../src/core/connection';
import { initialPairingState, reducePairing } from '../src/core/pairingMachine';
import { initialAccessFlow, reduceAccessFlow } from '../src/core/accessMachine';
import { applyTaskResult, applyTaskUpdate, isTerminal, markTaskRejected } from '../src/core/taskState';
import type { TaskRecord } from '../src/core/models';

test('connection machine follows contract states and never skips connecting', () => {
  let state = initialConnection();
  assert.equal(state.state, 'unreachable');
  state = reduceConnection(state, { type: 'connect' });
  assert.equal(state.state, 'connecting');
  state = reduceConnection(state, { type: 'connected', at: 100 });
  assert.equal(state.state, 'healthy');
  state = reduceConnection(state, { type: 'degraded', code: 'NETWORK_UNREACHABLE' });
  assert.equal(state.state, 'degraded');
  state = reduceConnection(state, { type: 'unreachable' });
  assert.equal(state.state, 'unreachable');
  state = reduceConnection(state, { type: 'compatibility', value: 'unsupported' });
  assert.equal(state.compatibility, 'unsupported');
});

test('pairing state machine requires explicit review before requesting', () => {
  let state = initialPairingState;
  assert.equal(reducePairing(state, { type: 'request' }).step, 'idle');
  const payload = { v: 1, type: 'pair' } as never;
  state = reducePairing(state, { type: 'review', payload, uri: 'mebular://pair?d=x' });
  assert.equal(state.step, 'reviewing');
  state = reducePairing(state, { type: 'request' });
  assert.equal(state.step, 'requesting');
  state = reducePairing(state, { type: 'granted', networkId: 'net' });
  assert.equal(state.step, 'granted');
  state = reducePairing(state, { type: 'paired', networkId: 'net' });
  assert.equal(state.step, 'paired');
  assert.equal(reducePairing(state, { type: 'fail', code: 'GRANT_INVALID' }).step, 'failed');
});

test('access state machine rejects approval without authentication', () => {
  let state = initialAccessFlow;
  state = reduceAccessFlow(state, { type: 'review', requestId: 'r', tier: 'medium' });
  state = reduceAccessFlow(state, { type: 'submit' });
  assert.equal(state.step, 'review');
  state = reduceAccessFlow(state, { type: 'authenticate' });
  assert.equal(state.step, 'authenticating');
  state = reduceAccessFlow(state, { type: 'submit' });
  assert.equal(state.step, 'submitted');
  state = reduceAccessFlow(state, { type: 'issued' });
  assert.equal(state.step, 'issued');
  state = reduceAccessFlow(state, { type: 'joined' });
  assert.equal(state.step, 'joined');
});

function task(state: TaskState): TaskRecord {
  return {
    localId: 'local',
    networkId: 'net',
    clientRequestId: '00000000-0000-4000-8000-000000000001',
    taskId: 'mob-abc',
    intent: 'do the thing',
    state,
    createdAt: 1,
    updatedAt: 1,
    pendingSync: false,
  };
}

test('task updates are monotonic and terminal results win', () => {
  let record = task('accepted');
  record = applyTaskUpdate(record, { taskId: 'mob-abc', state: 'running', updatedAt: 2 });
  assert.equal(record.state, 'running');
  const delayed = applyTaskUpdate(record, { taskId: 'mob-abc', state: 'accepted', updatedAt: 1 });
  assert.equal(delayed.state, 'running');
  record = applyTaskResult(record, {
    taskId: 'mob-abc',
    state: 'succeeded',
    result: 'done',
    completedAt: 3,
  });
  assert.equal(record.state, 'succeeded');
  assert.equal(record.result, 'done');
  assert.equal(isTerminal(record.state), true);
  assert.equal(applyTaskUpdate(record, { taskId: 'mob-abc', state: 'running', updatedAt: 4 }).state, 'succeeded');
});

test('a non-retryable queue failure marks the task failed but never succeeded', () => {
  const record = markTaskRejected(task('submitted'), 'BAD_REQUEST', 2);
  assert.equal(record.state, 'failed');
  assert.equal(record.errorCode, 'BAD_REQUEST');
});
