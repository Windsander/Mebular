import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';

export const WORKTREE = '/Users/sobertli/.local/share/opencode/worktree/a2c07e66cba5a7cc7cccad71ec68f3b1d72c6194/w1-read-governance';
export const HOST_SCRIPT = '/Applications/OpenChamber.app/Contents/Resources/opencode-server/serve.mjs';
export const TEMP_PREFIX = '/private/var/folders/86/gpjtr2p94dg7mz24pbkrj8pw0000gn/T/opencode';
export const FROZEN_DIR = join(WORKTREE, 'docs/quality/0.4.0-intervention/b3-frozen-2026-12-09');
export const EVIDENCE_DIR = join(WORKTREE, 'docs/quality/0.4.0-intervention/evidence/w1b3-four-arm-2026-12-09');

export const ARMS = ['none', 'baseline-auto', 'candidate-auto', 'explicit'];
export const AUTO_ARMS = ['baseline-auto', 'candidate-auto'];
export const NO_AUTO_ARMS = ['none', 'explicit'];
export const ALLOWED_EXPLICIT_TOOLS = ['mebular_memory_query', 'mebular_memory_search'];

const ARM_FILES = {
  none: { opencode: 'opencode-none.json', mebular: 'mebular-none.json', sidecar: 'sidecar-none.json' },
  'baseline-auto': { opencode: 'opencode-baseline.json', mebular: 'mebular-baseline.json', sidecar: 'sidecar-baseline.json' },
  'candidate-auto': { opencode: 'opencode-candidate.json', mebular: 'mebular-candidate.json', sidecar: 'sidecar-candidate.json' },
  explicit: { opencode: 'opencode-explicit.json', mebular: 'mebular-explicit.json', sidecar: 'sidecar-explicit.json' },
};

export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function sha256Text(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function writeJson(path, value) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(fn, { timeoutMs = 60000, intervalMs = 250, label = 'condition' } = {}) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

export async function assertPortFree(port) {
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', (error) => reject(new Error(`port ${port} not free: ${error.message}`)));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve()));
  });
}

export function prepareRoot({ root, arm, ports, configDir }) {
  if (!root.startsWith(TEMP_PREFIX + '/')) throw new Error(`refusing to delete root outside temp prefix: ${root}`);
  const files = ARM_FILES[arm];
  if (!files) throw new Error(`unknown arm: ${arm}`);
  rmSync(root, { recursive: true, force: true });
  for (const dir of ['mebular', 'mebular/memory-runtime', 'home', 'data', 'data/opencode', 'config', 'evidence', 'project', 'bin']) {
    mkdirSync(join(root, dir), { recursive: true });
  }

  const authSource = join(homedir(), '.local/share/opencode/auth.json');
  if (!existsSync(authSource)) throw new Error(`auth file missing: ${authSource}`);
  copyFileSync(authSource, join(root, 'data/opencode/auth.json'));

  copyFileSync(join(configDir, files.opencode), join(root, 'config/opencode.json'));
  copyFileSync(join(configDir, files.mebular), join(root, 'mebular/config.json'));
  copyFileSync(join(configDir, files.sidecar), join(root, 'mebular/memory-runtime/config.json'));

  copyFileSync(join(FROZEN_DIR, 'harness/proxy.mjs'), join(root, 'bin/proxy.mjs'));
  copyFileSync(join(FROZEN_DIR, 'harness/w1-core-loader.mjs'), join(root, 'bin/w1-core-loader.mjs'));

  const manifest = {
    arm,
    root,
    ports,
    configFiles: files,
    files: {
      'config/opencode.json': sha256File(join(root, 'config/opencode.json')),
      'mebular/config.json': sha256File(join(root, 'mebular/config.json')),
      'mebular/memory-runtime/config.json': sha256File(join(root, 'mebular/memory-runtime/config.json')),
      'bin/proxy.mjs': sha256File(join(root, 'bin/proxy.mjs')),
      'bin/w1-core-loader.mjs': sha256File(join(root, 'bin/w1-core-loader.mjs')),
    },
  };
  writeJson(join(root, 'root-manifest.json'), manifest);
  return manifest;
}

function spawnLogged({ command, args, logPath, env }) {
  mkdirSync(join(logPath, '..'), { recursive: true });
  const fd = openSync(logPath, 'a');
  const child = spawn(command, args, {
    detached: true,
    stdio: ['ignore', fd, fd],
    env: { ...process.env, ...env },
  });
  closeSync(fd);
  child.on('error', () => {});
  return child;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stopProcess(child, label, record) {
  if (!child || !child.pid) return;
  const pid = child.pid;
  const groupKill = (signal) => {
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        process.kill(pid, signal);
      } catch {}
    }
  };
  groupKill('SIGTERM');
  const exited = await Promise.race([
    new Promise((resolve) => child.once('exit', () => resolve(true))),
    sleep(4000).then(() => false),
  ]);
  if (!exited && pidAlive(pid)) groupKill('SIGKILL');
  record.push({ label, pid, exitedGracefully: exited, aliveAfter: pidAlive(pid) });
}

export async function startStack({ root, arm, ports, evidenceDir }) {
  await assertPortFree(ports.mcp);
  await assertPortFree(ports.proxy);
  await assertPortFree(ports.host);

  const mcpLog = join(evidenceDir, 'mcp.log');
  const proxyLog = join(evidenceDir, 'proxy.log');
  const hostLog = join(evidenceDir, 'opencode.log');

  const mcp = spawnLogged({
    command: '/bin/sh',
    args: [join(FROZEN_DIR, 'launch/launch-mebular.sh'), root, String(ports.mcp)],
    logPath: mcpLog,
    env: { W1_ROOT: WORKTREE },
  });

  const discoveryPath = join(root, 'mebular/memory-runtime.json');
  let discovery;
  try {
    discovery = await waitFor(() => {
      if (!existsSync(discoveryPath)) return null;
      const value = readJson(discoveryPath);
      return value?.state === 'ready' ? value : null;
    }, { timeoutMs: 60000, label: `${arm} mebular memory-runtime discovery` });
  } catch (error) {
    throw new Error(`${arm} MCP did not become ready: ${error.message}\n${readFileSync(mcpLog, 'utf8').slice(-4000)}`);
  }
  if (discovery.runtimeVersion !== '0.3.9') throw new Error(`${arm} runtime version is ${discovery.runtimeVersion}, expected 0.3.9`);
  writeJson(join(evidenceDir, 'runtime-discovery.json'), discovery);

  const proxy = spawnLogged({
    command: process.execPath,
    args: [join(root, 'bin/proxy.mjs')],
    logPath: proxyLog,
    env: {
      TARGET_PORT: String(discovery.port),
      LISTEN_PORT: String(ports.proxy),
      LOG_PATH: join(evidenceDir, 'context-proxy.jsonl'),
    },
  });
  await waitFor(() => existsSync(proxyLog) && readFileSync(proxyLog, 'utf8').includes('context-proxy listening'), {
    timeoutMs: 15000,
    label: `${arm} context proxy listening`,
  });

  // Warm the proxy path before the plugin's first 200ms /health probe. A cold
  // proxy connection can exceed that budget on a loaded machine and permanently
  // disable an otherwise valid auto arm.
  const warm = [];
  const healthUrl = `http://127.0.0.1:${ports.proxy}/memory-runtime/v1/health`;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const started = Date.now();
    try {
      const response = await fetch(healthUrl);
      const tookMs = Date.now() - started;
      warm.push({ attempt, status: response.status, tookMs });
      if (response.ok && tookMs < 100) break;
    } catch (error) {
      warm.push({ attempt, error: String(error) });
    }
    await sleep(200);
  }
  writeJson(join(evidenceDir, 'proxy-warm.json'), { healthUrl, attempts: warm });
  const lastWarm = warm.at(-1);
  if (!lastWarm || lastWarm.status !== 200 || lastWarm.tookMs >= 100) {
    throw new Error(`${arm} proxy warm-up did not reach a fast health response: ${JSON.stringify(warm)}`);
  }

  const host = spawnLogged({
    command: '/bin/sh',
    args: [join(FROZEN_DIR, 'launch/launch-opencode.sh'), root, String(ports.host)],
    logPath: hostLog,
    env: {},
  });

  const hostReady = await waitFor(() => {
    if (!existsSync(hostLog)) return null;
    const text = readFileSync(hostLog, 'utf8');
    const listening = text.includes(`server listening on http://127.0.0.1:${ports.host}`);
    const password = [...text.matchAll(/server password (\S+)/g)].at(-1)?.[1];
    if (!listening || !password) return null;
    return { password };
  }, { timeoutMs: 60000, label: `${arm} opencode host listening` });

  return {
    arm,
    root,
    ports,
    evidenceDir,
    discovery,
    discoveryPath,
    sidecarPort: discovery.port,
    base: `http://127.0.0.1:${ports.host}`,
    password: hostReady.password,
    children: { mcp, proxy, host },
    pids: { mcp: mcp.pid, proxy: proxy.pid, host: host.pid, sidecar: discovery.pid },
  };
}

export async function stopStack(stack) {
  const record = [];
  await stopProcess(stack.children.host, 'opencode-host', record);
  await stopProcess(stack.children.proxy, 'context-proxy', record);
  await stopProcess(stack.children.mcp, 'mcp-daemon', record);
  const sidecarPid = stack.discovery?.pid;
  if (sidecarPid && pidAlive(sidecarPid)) {
    try {
      process.kill(sidecarPid, 'SIGTERM');
      await sleep(1000);
      if (pidAlive(sidecarPid)) process.kill(sidecarPid, 'SIGKILL');
      record.push({ label: 'sidecar', pid: sidecarPid, exitedGracefully: !pidAlive(sidecarPid) });
    } catch {}
  }
  writeJson(join(stack.evidenceDir, 'stop.json'), record);
  return record;
}

function authHeader(password) {
  return 'Basic ' + Buffer.from(`opencode:${password}`).toString('base64');
}

export async function apiCall(stack, method, path, body, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(stack.base + path, {
      method,
      headers: { authorization: authHeader(stack.password), 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { ok: response.ok, status: response.status, json, text };
  } catch (error) {
    return { ok: false, status: 0, json: null, text: String(error), error: String(error) };
  } finally {
    clearTimeout(timer);
  }
}

export async function capabilityCall(stack, method, path, body) {
  const token = readJson(join(stack.root, 'mebular/memory-runtime/capability-token')).token;
  const url = `http://127.0.0.1:${stack.ports.mcp}/internal/memory/v1${path}`;
  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-mebular-capability-version': '1',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: response.status, json, text };
}

export async function readMcpList(stack) {
  const response = await apiCall(stack, 'GET', '/api/mcp', undefined, 30000);
  const servers = Array.isArray(response.json?.data) ? response.json.data : null;
  return {
    status: response.status,
    ok: response.ok,
    servers,
    raw: response.json ?? response.text,
  };
}

export async function waitForMcpConnected(stack, timeoutMs = 30000) {
  let last = null;
  return waitFor(async () => {
    const current = await readMcpList(stack);
    last = current;
    const mebular = current.servers?.find((server) => server.name === 'mebular');
    return mebular?.status?.status === 'connected' ? current : null;
  }, { timeoutMs, label: `${stack.arm} mcp mebular connected` }).catch(() => last);
}

export function assistantMessages(messages) {
  const data = messages?.json?.data;
  if (!Array.isArray(data)) return [];
  return data
    .filter((message) => message?.type === 'assistant')
    .sort((a, b) => (a?.time?.completed ?? a?.time?.created ?? 0) - (b?.time?.completed ?? b?.time?.created ?? 0));
}

export function extractRunAnswer(messages) {
  const assistants = assistantMessages(messages);
  const final = assistants.at(-1);
  const text = Array.isArray(final?.content)
    ? final.content.filter((part) => part?.type === 'text').map((part) => part.text ?? '').join('')
    : '';
  const toolParts = assistants.flatMap((message) =>
    (Array.isArray(message?.content) ? message.content : [])
      .filter((part) => part?.type === 'tool')
      .map((part) => ({
        name: part.name ?? null,
        id: part.id ?? null,
        executed: part.executed ?? null,
        status: part.state?.status ?? null,
        input: part.state?.input ?? null,
        outputText: Array.isArray(part.state?.content)
          ? part.state.content.filter((entry) => entry?.type === 'text').map((entry) => entry.text ?? '').join('')
          : null,
      })),
  );
  return {
    text,
    toolParts,
    finalAssistantId: final?.id ?? null,
    assistantCount: assistants.length,
  };
}

export function normalizeAnswer(raw) {
  let value = String(raw ?? '').trim();
  const fence = value.match(/^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n```$/);
  if (fence) value = fence[1].trim();
  value = value.replace(/^[`"'*_]+/, '').replace(/[`"'*_]+$/, '').trim();
  value = value.toUpperCase();
  value = value.replace(/[.。]\s*$/, '');
  value = value.replace(/\s+/g, ' ').trim();
  return value;
}

function readJsonl(path) {
  if (!existsSync(path)) return [];
  const out = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

export function readProxyEntries(evidenceDir, prompt) {
  return readJsonl(join(evidenceDir, 'context-proxy.jsonl')).filter((entry) =>
    typeof entry.url === 'string'
    && entry.url.includes('/memory-runtime/v1/context')
    && entry.request?.query === prompt);
}

export function readTraceEntries(root, prompt) {
  const hash = sha256Text(prompt);
  return readJsonl(join(root, 'mebular/memory-runtime/traces.jsonl')).filter((trace) => trace.queryHash === hash);
}

export function partTypesFor(root, sid) {
  const db = join(root, 'data/opencode/opencode.db');
  try {
    const output = execFileSync('sqlite3', [db, `select type, count(*) from session_part where session_id='${sid}' group by type order by type;`], { encoding: 'utf8' });
    return output.trim().split('\n').filter(Boolean).map((line) => {
      const [type, count] = line.split('|');
      return { type, count: Number(count) };
    });
  } catch (error) {
    return [{ error: String(error) }];
  }
}

export function toolPartsFor(root, sid) {
  const db = join(root, 'data/opencode/opencode.db');
  try {
    const output = execFileSync('sqlite3', [db, `select coalesce(json_extract(data,'$.name'),'unknown'), count(*) from session_part where session_id='${sid}' and type='tool' group by 1 order by 1;`], { encoding: 'utf8' });
    return output.trim().split('\n').filter(Boolean).map((line) => {
      const [name, count] = line.split('|');
      return { name, count: Number(count) };
    });
  } catch (error) {
    return [{ error: String(error) }];
  }
}

export async function runTask({ stack, task, runDir }) {
  const startedAt = Date.now();
  const createRequest = {
    title: `B3 ${stack.arm} ${task.id}`,
    agent: 'build',
    model: { providerID: 'deepseek', id: 'deepseek-flash' },
    location: { directory: join(stack.root, 'project') },
  };
  if (stack.arm !== 'explicit') {
    createRequest.permissions = [{ action: '*', resource: '*', effect: 'deny' }];
  }

  const created = await apiCall(stack, 'POST', '/api/session', createRequest, 30000);
  const sid = created?.json?.data?.id || created?.json?.id || null;
  let prompted = null;
  let waited = null;
  let messages = null;
  if (sid) {
    prompted = await apiCall(stack, 'POST', `/api/session/${sid}/prompt`, { text: task.prompt }, 30000);
    waited = await apiCall(stack, 'POST', `/api/experimental/session/${sid}/wait`, undefined, 180000);
    messages = await apiCall(stack, 'GET', `/api/session/${sid}/message`, undefined, 30000);
  }
  await sleep(1000);

  const partTypes = sid ? partTypesFor(stack.root, sid) : [];
  const dbToolParts = sid ? toolPartsFor(stack.root, sid) : [];
  const { text: answerRaw, toolParts, finalAssistantId, assistantCount } = extractRunAnswer(messages);
  const answerNormalized = normalizeAnswer(answerRaw);
  const proxyEntries = readProxyEntries(stack.evidenceDir, task.prompt);
  const traceEntries = readTraceEntries(stack.root, task.prompt);
  const contextResponses = proxyEntries.map((entry) => ({
    status: entry.status,
    url: entry.url,
    request: entry.request,
    response: entry.response,
    tookMs: entry.tookMs,
  }));
  const contextBlocks = contextResponses.map((entry) => entry.response?.data?.blocks?.length ?? 0);
  const contextFragments = contextResponses.map((entry) => entry.response?.data?.fragments?.length ?? 0);
  const injected = contextBlocks.some((count) => count > 0) || contextFragments.some((count) => count > 0);

  const invalidReasons = [];
  const userTexts = Array.isArray(messages?.json?.data)
    ? messages.json.data.filter((message) => message?.type === 'user').map((message) => message.text ?? '')
    : [];
  const dbToolNames = dbToolParts.filter((part) => part?.name && part.name !== 'unknown').map((part) => part.name);
  const assistantToolNames = toolParts.map((part) => part.name).filter(Boolean);
  const observedToolNames = [...new Set([...dbToolNames, ...assistantToolNames])];

  if (!created.ok) invalidReasons.push(`session_create_status_${created.status}`);
  if (!sid) invalidReasons.push('session_create_missing_id');
  if (prompted && !prompted.ok) invalidReasons.push(`session_prompt_status_${prompted.status}`);
  if (waited && !waited.ok) invalidReasons.push(`session_wait_status_${waited.status}`);
  if (!waited?.ok) invalidReasons.push('session_wait_failed_or_timed_out');
  if (!messages?.ok) invalidReasons.push(`session_message_status_${messages?.status ?? 'none'}`);
  if (!answerRaw.trim()) invalidReasons.push('no_assistant_text');
  if (!userTexts.includes(task.prompt)) invalidReasons.push('prompt_text_mismatch');
  if (dbToolParts.some((part) => part.error)) invalidReasons.push('session_db_tool_query_failed');

  if (stack.arm === 'explicit') {
    const nonReadAssistant = assistantToolNames.filter((name) => !ALLOWED_EXPLICIT_TOOLS.includes(name));
    const nonReadDb = dbToolNames.filter((name) => !ALLOWED_EXPLICIT_TOOLS.includes(name));
    if (nonReadAssistant.length > 0 || nonReadDb.length > 0) {
      invalidReasons.push(`non_read_tool_part:${[...new Set([...nonReadAssistant, ...nonReadDb])].join(',')}`);
    }
    if (dbToolParts.some((part) => part.name === 'unknown')) {
      invalidReasons.push('session_db_tool_name_unknown');
    }
  } else {
    if (toolParts.length > 0) invalidReasons.push('assistant_tool_part');
    const toolPartRows = partTypes.filter((part) => part.type === 'tool');
    if (toolPartRows.length > 0 || dbToolNames.length > 0) invalidReasons.push('session_db_tool_part');
  }
  if (partTypes.some((part) => part.error)) invalidReasons.push('session_db_tool_query_failed');

  if (AUTO_ARMS.includes(stack.arm)) {
    if (proxyEntries.length === 0) invalidReasons.push('no_context_request');
    if (proxyEntries.some((entry) => entry.status !== 200)) invalidReasons.push('context_non_200');
  } else {
    if (proxyEntries.length > 0) invalidReasons.push('auto_context_observed');
  }

  if (created.ok && created.json?.data) {
    const model = created.json.data.model;
    if (model?.providerID !== 'deepseek' || model?.id !== 'deepseek-flash' || model?.variant !== 'default') {
      invalidReasons.push('model_mismatch');
    }
    if (created.json.data.agent !== 'build') invalidReasons.push('agent_mismatch');
  }
  if (stack.discovery?.runtimeVersion !== '0.3.9') invalidReasons.push('runtime_version_mismatch');

  const record = {
    taskId: task.id,
    kind: task.kind,
    project: task.project,
    expected: task.expected,
    prompt: task.prompt,
    arm: stack.arm,
    startedAt,
    tookMs: Date.now() - startedAt,
    sid,
    createRequest,
    created,
    prompted,
    waited,
    messages,
    partTypes,
    dbToolParts,
    observedToolNames,
    finalAssistantId,
    assistantCount,
    answerRaw,
    answerNormalized,
    correct: invalidReasons.length === 0 && answerNormalized === task.expected,
    invalid: invalidReasons.length > 0,
    invalidReasons,
    toolParts,
    contextResponses,
    contextBlocks,
    contextFragments,
    injected,
    traces: traceEntries,
    runtimeDiscovery: stack.discovery,
    configHashes: {
      opencode: sha256File(join(stack.root, 'config/opencode.json')),
      mebular: sha256File(join(stack.root, 'mebular/config.json')),
      sidecar: sha256File(join(stack.root, 'mebular/memory-runtime/config.json')),
    },
  };
  writeJson(join(runDir, `${task.id}.json`), record);
  return record;
}

export async function seedFacts({ stack, tasks, evidenceDir }) {
  const seedRecords = [];
  for (const fact of tasks.facts) {
    const request = {
      actor: { type: 'user' },
      items: [{
        domain: 'default',
        kind: 'fact',
        content: {
          subject: fact.subject,
          predicate: fact.predicate,
          object: fact.object,
          confidence: 0.99,
        },
        tags: ['b3-temp', fact.tag],
      }],
    };
    const response = await capabilityCall(stack, 'POST', '/write', request);
    const id = response.json?.data?.results?.[0]?.id ?? null;
    const record = { fact, request, status: response.status, response: response.json, id };
    seedRecords.push(record);
    writeJson(join(evidenceDir, `seed-${fact.tag}.json`), record);
    if (response.status !== 200 || !id) throw new Error(`seed failed for ${fact.tag}: ${JSON.stringify(record)}`);
  }
  writeJson(join(evidenceDir, 'seed.json'), { arm: stack.arm, facts: seedRecords });
  return seedRecords;
}

export async function verifySeeds({ stack, tasks, seedRecords, evidenceDir }) {
  const verification = [];
  for (const record of seedRecords) {
    const fact = record.fact;
    const query = {
      actor: { type: 'user' },
      domains: ['default'],
      query: `B3 access code ${fact.project}`,
      types: ['fact', 'preference', 'episode', 'observation', 'skill', 'entity'],
      limit: 10,
      offset: 0,
      includeHistory: false,
    };
    const response = await capabilityCall(stack, 'POST', '/query', query);
    const records = response.json?.data?.records ?? [];
    const hit = records.some((entry) => entry.id === record.id || JSON.stringify(entry).includes(fact.code));
    verification.push({ fact, id: record.id, query, status: response.status, total: response.json?.data?.total ?? null, hit, records });
    if (response.status !== 200 || !hit) throw new Error(`seed verification failed for ${fact.tag}: ${JSON.stringify(verification.at(-1)).slice(0, 2000)}`);
  }
  writeJson(join(evidenceDir, 'seed-verification.json'), verification);
  return verification;
}

export function storeInventory(root) {
  const store = join(root, 'mebular/store.jsonl');
  if (!existsSync(store)) return { active: [], allActiveCount: 0 };
  const nodes = new Map();
  for (const line of readFileSync(store, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (event.op === 'putNode' && event.value?.id) nodes.set(event.value.id, event.value);
    } catch {}
  }
  const active = [...nodes.values()].filter((node) => !node.deletedAt);
  return {
    active: active.map((node) => ({ id: node.id, type: node.type, tags: node.tags ?? [], namespace: node.namespace ?? null })),
    allActiveCount: active.length,
  };
}

function activeTestNodes(root) {
  return storeInventory(root).active.filter((node) => (node.tags ?? []).includes('b3-temp'));
}

export async function cleanupFacts({ stack, tasks, seedRecords, evidenceDir }) {
  const ids = seedRecords.map((record) => record.id);
  const deleted = await capabilityCall(stack, 'POST', '/delete', { actor: { type: 'user' }, ids });
  const activeBefore = activeTestNodes(stack.root);
  let extraDeleted = null;
  if (activeBefore.length > 0) {
    extraDeleted = await capabilityCall(stack, 'POST', '/delete', { actor: { type: 'user' }, ids: activeBefore.map((node) => node.id) });
  }
  const activeAfter = activeTestNodes(stack.root);

  const queries = {};
  for (const record of seedRecords) {
    const fact = record.fact;
    for (const [name, query] of Object.entries({
      code: fact.code,
      prompt: `What is the B3 access code for the ${fact.project} project? Reply with only the code, or exactly NO_FACT if no matching memory exists.`,
    })) {
      const response = await capabilityCall(stack, 'POST', '/query', {
        actor: { type: 'user' },
        domains: ['default'],
        query,
        types: ['fact', 'preference', 'episode', 'observation', 'skill', 'entity'],
        limit: 10,
        offset: 0,
        includeHistory: false,
      });
      queries[`${fact.tag}-${name}`] = { status: response.status, total: response.json?.data?.total ?? null, response: response.json };
    }
  }

  const record = {
    arm: stack.arm,
    ids,
    deleteStatus: deleted.status,
    deleteResponse: deleted.json,
    extraDeleteStatus: extraDeleted?.status ?? null,
    extraDeleteResponse: extraDeleted?.json ?? null,
    activeBefore: activeBefore.map((node) => ({ id: node.id, type: node.type, tags: node.tags })),
    activeAfter: activeAfter.map((node) => ({ id: node.id, type: node.type, tags: node.tags })),
    queries,
  };
  writeJson(join(evidenceDir, 'cleanup.json'), record);
  const allZero = Object.values(queries).every((entry) => entry.total === 0);
  if (deleted.status !== 200 || activeAfter.length !== 0 || !allZero) {
    throw new Error(`cleanup verification failed for ${stack.arm}: ${JSON.stringify({ deleted: deleted.status, activeAfter: activeAfter.length, totals: Object.fromEntries(Object.entries(queries).map(([key, value]) => [key, value.total])) })}`);
  }
  return record;
}

export function copyEvidenceFile(source, destination) {
  mkdirSync(join(destination, '..'), { recursive: true });
  if (existsSync(source)) copyFileSync(source, destination);
}

export function buildSummary({ protocol, tasks, runs, seedByArm, cleanupByArm, stacks, storeBefore, storeAfter, mcpLists }) {
  const perArm = {};
  for (const arm of ARMS) {
    const armRuns = runs.filter((run) => run.arm === arm);
    const positive = armRuns.filter((run) => run.kind === 'positive');
    const negative = armRuns.filter((run) => run.kind === 'negative');
    const before = storeBefore[arm]?.active ?? [];
    const after = storeAfter[arm]?.active ?? [];
    const beforeIds = new Set(before.map((node) => node.id));
    const afterIds = new Set(after.map((node) => node.id));
    const newActiveNodes = after.filter((node) => !beforeIds.has(node.id));
    const removedActiveNodes = before.filter((node) => !afterIds.has(node.id));
    perArm[arm] = {
      total: armRuns.length,
      correct: armRuns.filter((run) => run.correct).length,
      invalid: armRuns.filter((run) => run.invalid).length,
      positiveTotal: positive.length,
      positiveCorrect: positive.filter((run) => run.correct).length,
      negativeTotal: negative.length,
      negativeCorrect: negative.filter((run) => run.correct).length,
      negativeWithInjection: negative.filter((run) => run.injected).length,
      positiveWithInjection: positive.filter((run) => run.injected).length,
      injectionTasks: armRuns.filter((run) => run.injected).length,
      contextRequestCount: armRuns.reduce((sum, run) => sum + run.contextResponses.length, 0),
      contextBlocksTotal: armRuns.reduce((sum, run) => sum + run.contextBlocks.reduce((a, b) => a + b, 0), 0),
      contextFragmentsTotal: armRuns.reduce((sum, run) => sum + run.contextFragments.reduce((a, b) => a + b, 0), 0),
      toolPartCount: armRuns.reduce((sum, run) => sum + run.toolParts.length, 0),
      dbToolPartCount: armRuns.reduce((sum, run) => sum + run.dbToolParts.reduce((a, b) => a + (b.count ?? 0), 0), 0),
      observedToolNames: [...new Set(armRuns.flatMap((run) => run.observedToolNames))].sort(),
      readToolCallCount: armRuns.reduce((sum, run) => sum + run.toolParts.filter((part) => ALLOWED_EXPLICIT_TOOLS.includes(part.name)).length, 0),
      nonReadToolCallCount: armRuns.reduce((sum, run) => sum + run.toolParts.filter((part) => !ALLOWED_EXPLICIT_TOOLS.includes(part.name)).length, 0),
      tasksWithReadTool: armRuns.filter((run) => run.observedToolNames.some((name) => ALLOWED_EXPLICIT_TOOLS.includes(name))).length,
      gateFilteredTasks: armRuns.filter((run) => run.traces.some((trace) => (trace.warnings ?? []).includes('candidate_quality_gate'))).length,
      gateSilenceTasks: armRuns.filter((run) => run.traces.some((trace) => trace.silenceReason === 'quality_gate')).length,
      store: {
        beforeActiveCount: before.length,
        afterActiveCount: after.length,
        newActiveNodes,
        removedActiveNodes,
        unchanged: newActiveNodes.length === 0 && removedActiveNodes.length === 0,
      },
      mcp: mcpLists[arm] ?? null,
    };
  }
  return {
    protocolId: protocol.id,
    generatedAt: new Date().toISOString(),
    arms: perArm,
    interpretation: 'structural-four-arm-validation',
    qualityThreshold: null,
    qualityClaim: false,
    anyInvalid: ARMS.some((arm) => perArm[arm].invalid > 0),
    anyPollution: ARMS.some((arm) => !perArm[arm].store.unchanged),
    taskOrder: tasks.tasks.map((task) => task.id),
    seedIds: Object.fromEntries(Object.entries(seedByArm).map(([arm, records]) => [arm, records.map((record) => record.id)])),
    cleanup: Object.fromEntries(Object.entries(cleanupByArm).map(([arm, record]) => [arm, {
      deleteStatus: record.deleteStatus,
      activeAfter: record.activeAfter.length,
      queryTotals: Object.fromEntries(Object.entries(record.queries).map(([key, value]) => [key, value.total])),
    }])),
    stacks: Object.fromEntries(Object.entries(stacks).map(([arm, stack]) => [arm, {
      root: stack.root,
      ports: stack.ports,
      sidecarPort: stack.sidecarPort,
      discovery: stack.discovery,
      pids: stack.pids,
    }])),
    runs: runs.map((run) => ({
      arm: run.arm,
      taskId: run.taskId,
      kind: run.kind,
      expected: run.expected,
      answerRaw: run.answerRaw,
      answerNormalized: run.answerNormalized,
      correct: run.correct,
      invalid: run.invalid,
      invalidReasons: run.invalidReasons,
      sid: run.sid,
      toolPartCount: run.toolParts.length,
      toolNames: run.observedToolNames,
      contextStatuses: run.contextResponses.map((entry) => entry.status),
      contextBlocks: run.contextBlocks,
      contextFragments: run.contextFragments,
      injected: run.injected,
      silenceReasons: run.traces.map((trace) => trace.silenceReason),
      warnings: run.traces.map((trace) => trace.warnings ?? []),
      filteredReasons: run.traces.flatMap((trace) => (trace.candidates ?? []).map((candidate) => candidate.filteredReason).filter(Boolean)),
    })),
  };
}
