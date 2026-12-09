import { readFileSync, writeFileSync } from 'node:fs';

const root = process.argv[2];
if (!root) throw new Error('usage: seed.mjs <isolated-root>');
const cap = JSON.parse(readFileSync(`${root}/mebular/memory-runtime/capability-token`, 'utf8')).token;
const code = process.env.SMOKE_CODE || `W1-039-${Date.now().toString(36).toUpperCase()}`;
const actor = { type: 'user' };
const base = 'http://127.0.0.1:18331/internal/memory/v1';
const headers = {
  authorization: `Bearer ${cap}`,
  'content-type': 'application/json',
  'x-mebular-capability-version': '1',
};
const request = {
  actor,
  items: [{
    domain: 'default',
    kind: 'fact',
    content: {
      subject: 'user',
      predicate: 'note',
      object: `The W1B1 auto host smoke code is ${code}. Temporary isolated W1 0.3.9 test fact; delete after smoke.`,
      confidence: 0.99,
    },
    tags: ['w1b1-039-temp'],
  }],
};
const response = await fetch(`${base}/write`, {
  method: 'POST',
  headers,
  body: JSON.stringify(request),
});
const json = await response.json();
writeFileSync(`${root}/evidence/seed-request.json`, JSON.stringify(request, null, 2) + '\n');
writeFileSync(`${root}/evidence/seed-write.json`, JSON.stringify({ status: response.status, body: json }, null, 2) + '\n');
const id = json?.data?.results?.[0]?.id;
if (!id) throw new Error(`seed write failed: ${JSON.stringify(json)}`);
writeFileSync(`${root}/evidence/seed.json`, JSON.stringify({ id, code, at: Date.now() }, null, 2) + '\n');
process.stdout.write(JSON.stringify({ id, code, status: response.status }) + '\n');
