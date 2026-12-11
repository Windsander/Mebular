import { readFileSync, writeFileSync } from 'node:fs';

const root = process.argv[2];
if (!root) throw new Error('usage: cleanup.mjs <isolated-root>');
const cap = JSON.parse(readFileSync(`${root}/mebular/memory-runtime/capability-token`, 'utf8')).token;
const host = JSON.parse(readFileSync(`${root}/mebular/memory-runtime/host-token`, 'utf8')).token;
const seed = JSON.parse(readFileSync(`${root}/evidence/seed.json`, 'utf8'));
const base = 'http://127.0.0.1:18331/internal/memory/v1';
const headers = {
  authorization: `Bearer ${cap}`,
  'content-type': 'application/json',
  'x-mebular-capability-version': '1',
};
const actor = { type: 'user' };

async function capCall(path, body) {
  const response = await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

function activeNodesWithCode() {
  const lines = readFileSync(`${root}/mebular/store.jsonl`, 'utf8').trim().split('\n');
  const nodes = new Map();
  for (const line of lines) {
    try {
      const event = JSON.parse(line);
      if (event.op === 'putNode' && event.value?.id) nodes.set(event.value.id, event.value);
    } catch {}
  }
  return [...nodes.values()].filter((node) =>
    !node.deletedAt && (JSON.stringify(node.content ?? '').includes(seed.code)
      || (node.tags ?? []).includes('w1b1-039-temp')));
}

const deleteResult = await capCall('/delete', { actor, ids: [seed.id] });
writeFileSync(`${root}/evidence/delete-response.json`, JSON.stringify(deleteResult, null, 2) + '\n');

const extra = activeNodesWithCode();
let extraResult = null;
if (extra.length > 0) {
  extraResult = await capCall('/delete', { actor, ids: extra.map((node) => node.id) });
}
writeFileSync(`${root}/evidence/cleanup-extra.json`, JSON.stringify({ before: extra.map((node) => ({ id: node.id, type: node.type, namespace: node.namespace })), delete: extraResult }, null, 2) + '\n');

const remaining = activeNodesWithCode();
writeFileSync(`${root}/evidence/store-active-after-cleanup.json`, JSON.stringify({ activeTestNodes: remaining }, null, 2) + '\n');

const queries = {};
for (const [name, query] of Object.entries({
  code: seed.code,
  fullPrompt: 'What is the W1B1 auto host smoke code? Reply with only the code.',
})) {
  queries[name] = await capCall('/query', {
    actor,
    domains: ['default'],
    query,
    types: ['fact', 'preference', 'episode', 'observation', 'skill', 'entity'],
    limit: 10,
    offset: 0,
    includeHistory: false,
  });
}
writeFileSync(`${root}/evidence/post-delete-query.json`, JSON.stringify(queries, null, 2) + '\n');

const contextRequest = {
  actor: { type: 'agent', agentId: 'opencode' },
  agentId: 'opencode',
  turnId: 'msg_w1b1a_postdelete',
  turnKind: 'human',
  query: 'What is the W1B1 auto host smoke code? Reply with only the code.',
  maxFragments: 3,
  maxBytes: 8192,
  tokenBudget: 2000,
  limit: 8,
  includeOtherAgents: false,
  includeCheckpoint: false,
  includeSelf: false,
  domains: ['default'],
  threadId: 'ses_w1b1a_postdelete',
};
const contextResponse = await fetch('http://127.0.0.1:18342/memory-runtime/v1/context', {
  method: 'POST',
  headers: {
    authorization: `Bearer ${host}`,
    'content-type': 'application/json',
    'x-mebular-adapter': 'opencode/0.3.9',
    'x-mebular-adapter-api': '1',
  },
  body: JSON.stringify(contextRequest),
});
const contextJson = await contextResponse.json();
writeFileSync(`${root}/evidence/post-delete-context.json`, JSON.stringify({ status: contextResponse.status, request: contextRequest, body: contextJson }, null, 2) + '\n');

process.stdout.write(JSON.stringify({
  deleteStatus: deleteResult.status,
  deleted: deleteResult.body?.data?.deleted,
  extraDeleted: extraResult?.body?.data?.deleted ?? [],
  activeAfter: remaining.length,
  postDeleteQueryTotals: Object.fromEntries(Object.entries(queries).map(([k, v]) => [k, v.body?.data?.total])),
  postDeleteContextBlocks: contextJson?.data?.blocks?.length,
  postDeleteContextSilence: contextJson?.data?.silenceReason,
}) + '\n');
