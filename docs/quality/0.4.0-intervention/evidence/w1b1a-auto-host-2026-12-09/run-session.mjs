import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const root = process.argv[2];
if (!root) throw new Error('usage: run-session.mjs <isolated-root>');
const log = readFileSync(`${root}/evidence/opencode.log`, 'utf8');
const pw = [...log.matchAll(/server password (\S+)/g)].at(-1)?.[1];
if (!pw) throw new Error('OpenCode server password not found');
const auth = 'Basic ' + Buffer.from(`opencode:${pw}`).toString('base64');
const base = 'http://127.0.0.1:58321';

async function api(method, path, body) {
  const response = await fetch(base + path, {
    method,
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${text.slice(0, 2000)}`);
  return json;
}

const createRequest = {
  title: 'W1 0.3.9 auto-context smoke (corrected)',
  agent: 'build',
  model: { providerID: 'deepseek', id: 'deepseek-flash' },
  location: { directory: `${root}/project` },
};
const created = await api('POST', '/api/session', createRequest);
const sid = created?.data?.id || created?.id;
if (!sid) throw new Error(`session create failed: ${JSON.stringify(created)}`);
const promptText = 'What is the W1B1 auto host smoke code? Reply with only the code.';
const promptRequest = { text: promptText };
const sent = await api('POST', `/api/session/${sid}/prompt`, promptRequest);
await api('POST', `/api/experimental/session/${sid}/wait`);
const messages = await api('GET', `/api/session/${sid}/message`);

const db = `${root}/data/opencode/opencode.db`;
let partTypes = [];
try {
  const output = execFileSync('sqlite3', [db, `select type, count(*) from session_part where session_id='${sid}' group by type order by type;`], { encoding: 'utf8' });
  partTypes = output.trim().split('\n').filter(Boolean).map((line) => {
    const [type, count] = line.split('|');
    return { type, count: Number(count) };
  });
} catch (error) {
  partTypes = [{ error: String(error) }];
}

writeFileSync(`${root}/evidence/session-create-request.json`, JSON.stringify(createRequest, null, 2) + '\n');
writeFileSync(`${root}/evidence/session-prompt-request.json`, JSON.stringify(promptRequest, null, 2) + '\n');
writeFileSync(`${root}/evidence/session.json`, JSON.stringify({ sid, promptText, created, sent, messages, partTypes }, null, 2) + '\n');
writeFileSync(`${root}/evidence/session-parts.json`, JSON.stringify({ sid, partTypes, toolParts: partTypes.filter((p) => p.type === 'tool') }, null, 2) + '\n');
process.stdout.write(JSON.stringify({ sid, partTypes }) + '\n');
