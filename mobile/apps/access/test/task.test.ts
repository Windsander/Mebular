import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { ensureProtocolBuild } from './fixtures/build.js';

await ensureProtocolBuild();
const protocol = await import('@mebular/mobile-protocol');
const { createContext, taskPayload } = await import('./fixtures/context.js');

async function openForController<T>(envelope: protocol.Envelope, ctx: Awaited<ReturnType<typeof createContext>>): Promise<T> {
  const opened = await protocol.openEnvelope<T>(envelope, {
    recipientEncPrivateKey: ctx.controller.enc.privateKey,
    networkId: ctx.fixture.networkId,
    recipientParty: ctx.controller.party,
  });
  return opened.payload;
}

function find(responses: protocol.Envelope[], kind: protocol.EnvelopeKind): protocol.Envelope | undefined {
  return responses.find((response) => response.kind === kind);
}

test('task.submit derives mob- taskId, passes it with clientRequestId and returns task.accepted', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    const clientRequestId = randomUUID();
    const payload = taskPayload(clientRequestId);
    const expectedTaskId = await protocol.mobileTaskId(ctx.fixture.networkId, clientRequestId);
    assert.match(expectedTaskId, /^mob-[0-9a-f]{32}$/);
    const responses = await ctx.send({ kind: 'task.submit', payload, seq: 1, auth: { grant } });
    const acceptedEnvelope = find(responses, 'task.accepted');
    assert.ok(acceptedEnvelope);
    const accepted = await openForController<protocol.TaskAccepted>(acceptedEnvelope!, ctx);
    assert.equal(accepted.clientRequestId, clientRequestId);
    assert.equal(accepted.taskId, expectedTaskId);
    assert.equal(ctx.fixture.taskSubmitCount, 1);
    const submitCall = ctx.fixture.mcpCalls.find((call) => call.name === 'task_submit');
    assert.equal(submitCall?.args.taskId, expectedTaskId);
    assert.equal(submitCall?.args.clientRequestId, clientRequestId);
    assert.equal(JSON.stringify(responses).includes('peer-device-1'), false);
  } finally {
    await ctx.close();
  }
});

test('task.submit is idempotent by clientRequestId', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    const clientRequestId = randomUUID();
    const payload = taskPayload(clientRequestId);
    const first = await ctx.send({ kind: 'task.submit', payload, seq: 1, auth: { grant } });
    const second = await ctx.send({ kind: 'task.submit', payload, seq: 2, auth: { grant } });
    const firstAccepted = await openForController<protocol.TaskAccepted>(find(first, 'task.accepted')!, ctx);
    const secondAccepted = await openForController<protocol.TaskAccepted>(find(second, 'task.accepted')!, ctx);
    assert.equal(secondAccepted.taskId, firstAccepted.taskId);
    assert.equal(secondAccepted.deduped, true);
    assert.equal(ctx.fixture.taskSubmitCount, 1);
  } finally {
    await ctx.close();
  }
});

test('task poller emits task.update and a redacted task.result', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    const clientRequestId = randomUUID();
    const acceptedResponse = await ctx.send({ kind: 'task.submit', payload: taskPayload(clientRequestId), seq: 1, auth: { grant } });
    const accepted = await openForController<protocol.TaskAccepted>(find(acceptedResponse, 'task.accepted')!, ctx);
    ctx.fixture.advanceTask(accepted.taskId, 'running');
    await ctx.service.pollNow();
    const updates = ctx.loopback.take();
    const updateEnvelope = updates.find((entry) => entry.envelope.kind === 'task.update');
    assert.ok(updateEnvelope);
    const update = await openForController<protocol.TaskUpdate>(updateEnvelope!.envelope, ctx);
    assert.equal(update.state, 'running');
    assert.equal(JSON.stringify(update).includes('peer-device-1'), false);

    ctx.fixture.advanceTask(accepted.taskId, 'done', {
      resultRef: 'peer-device-1/worker wrote /Users/secret/project via /ip4/127.0.0.1/tcp/4001',
    });
    await ctx.service.pollNow();
    const terminal = ctx.loopback.take();
    const resultEnvelope = terminal.find((entry) => entry.envelope.kind === 'task.result');
    assert.ok(resultEnvelope);
    const result = await openForController<protocol.TaskResult>(resultEnvelope!.envelope, ctx);
    assert.equal(result.state, 'succeeded');
    assert.match(result.result, /\[redacted\]/);
    assert.match(result.result, /\[path\]/);
    assert.match(result.result, /\[topology\]/);
    assert.doesNotMatch(result.result, /peer-device-1|worker|\/Users\/secret/);
  } finally {
    await ctx.close();
  }
});

test('task.list only returns the controller tasks and strips target ids', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    const clientRequestId = randomUUID();
    await ctx.send({ kind: 'task.submit', payload: taskPayload(clientRequestId, 'inspect the release'), seq: 1, auth: { grant } });
    const responses = await ctx.send({ kind: 'task.list', payload: {}, seq: 2, auth: { grant } });
    const ack = await openForController<protocol.TaskListResponse>(find(responses, 'task.list.response')!, ctx);
    assert.equal(ack.tasks.length, 1);
    assert.equal(ack.tasks[0]!.clientRequestId, clientRequestId);
    assert.equal(ack.tasks[0]!.intent, 'inspect the release');
    assert.equal(JSON.stringify(ack).includes('peer-device-1'), false);
    assert.equal(JSON.stringify(ack).includes('"worker"'), false);
  } finally {
    await ctx.close();
  }
});

test('NO_TARGET is returned when the network has no target', async () => {
  const ctx = await createContext({ fixtureOptions: { noTargets: true } });
  try {
    const grant = await ctx.grant();
    const responses = await ctx.send({ kind: 'task.submit', payload: taskPayload(randomUUID()), seq: 1, auth: { grant } });
    const error = await openForController<protocol.MobileErrorPayload>(find(responses, 'error')!, ctx);
    assert.equal(error.code, 'NO_TARGET');
    assert.equal(error.retryable, true);
    assert.equal(JSON.stringify(error).includes('peer-device'), false);
  } finally {
    await ctx.close();
  }
});

test('task.cancel maps to the existing cancel tool and updates the controller', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    const acceptedResponse = await ctx.send({ kind: 'task.submit', payload: taskPayload(randomUUID()), seq: 1, auth: { grant } });
    const accepted = await openForController<protocol.TaskAccepted>(find(acceptedResponse, 'task.accepted')!, ctx);
    const responses = await ctx.send({ kind: 'task.cancel', payload: { taskId: accepted.taskId }, seq: 2, auth: { grant } });
    const update = await openForController<protocol.TaskUpdate>(find(responses, 'task.update')!, ctx);
    assert.equal(update.taskId, accepted.taskId);
    assert.equal(update.state, 'cancelled');
    assert.equal(ctx.fixture.mcpCalls.some((call) => call.name === 'task_cancel'), true);
    assert.equal(ctx.fixture.tasks.get(accepted.taskId)?.status, 'failed');
  } finally {
    await ctx.close();
  }
});

test('task.retry creates a new task id derived from the new clientRequestId', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant();
    const firstClientRequestId = randomUUID();
    const first = await ctx.send({ kind: 'task.submit', payload: taskPayload(firstClientRequestId), seq: 1, auth: { grant } });
    const firstAccepted = await openForController<protocol.TaskAccepted>(find(first, 'task.accepted')!, ctx);
    ctx.fixture.advanceTask(firstAccepted.taskId, 'failed', { reason: 'worker crashed' });
    const retryClientRequestId = randomUUID();
    const retry = await ctx.send({
      kind: 'task.retry',
      payload: { taskId: firstAccepted.taskId, clientRequestId: retryClientRequestId },
      seq: 2,
      auth: { grant },
    });
    const retryAccepted = await openForController<protocol.TaskAccepted>(find(retry, 'task.accepted')!, ctx);
    assert.equal(retryAccepted.taskId, await protocol.mobileTaskId(ctx.fixture.networkId, retryClientRequestId));
    assert.notEqual(retryAccepted.taskId, firstAccepted.taskId);
    const retryCall = ctx.fixture.mcpCalls.filter((call) => call.name === 'task_submit').at(-1);
    assert.equal(retryCall?.args.causedBy, firstAccepted.taskId);
  } finally {
    await ctx.close();
  }
});

test('task.submit requires the task.submit grant scope', async () => {
  const ctx = await createContext();
  try {
    const grant = await ctx.grant({ scope: ['task.read'] });
    const responses = await ctx.send({ kind: 'task.submit', payload: taskPayload(randomUUID()), seq: 1, auth: { grant } });
    const error = await openForController<protocol.MobileErrorPayload>(find(responses, 'error')!, ctx);
    assert.equal(error.code, 'SCOPE_DENIED');
    assert.equal(ctx.fixture.taskSubmitCount, 0);
  } finally {
    await ctx.close();
  }
});
