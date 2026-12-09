# W1 0.3.9 isolated auto-context smoke — corrected recipe

Result: **PASS** for **isolated automatic lexical recall/injection** only.
This recipe makes no attribution claim beyond that isolated result and no
W1-specific improvement claim over 0.3.9. The live 0.3.7 host was not touched.

## 0. Worktree / version

```sh
P=/Users/sobertli/.local/share/opencode/worktree/a2c07e66cba5a7cc7cccad71ec68f3b1d72c6194/w1-read-governance
cd "$P"
git status --short          # clean
node -p "require('./package.json').version"   # 0.3.9
npm run build               # dist was older than source
```

The worktree's `node_modules` is a symlink to the live repo's
`node_modules`, so `@mebular/core` would resolve to the live 0.3.5 build.
`w1-core-loader.mjs` remaps it to the W1 0.3.9 `dist/index.js`. This is a
test-only module-resolution workaround; a clean 0.3.9 install does not need it.

## 1. Isolated root

```sh
ROOT=/private/var/folders/86/gpjtr2p94dg7mz24pbkrj8pw0000gn/T/opencode/w1b1a-correction-run
mkdir -p "$ROOT"/{mebular,home,data,config,evidence,bin,project}
```

Copy the scripts and configs from this evidence directory into the isolated
root (the replay script expects them under `$ROOT/bin` and `$ROOT/config`):

```sh
PKG="$P/docs/quality/0.4.0-intervention/evidence/w1b1a-auto-host-2026-12-09"
cp "$PKG"/{proxy.mjs,w1-core-loader.mjs,launch-mebular.sh,launch-opencode.sh,seed.mjs,run-session.mjs,cleanup.mjs,replay.sh} "$ROOT/bin/"
cp "$PKG/opencode.json" "$ROOT/config/opencode.json"
cp "$PKG/mebular-config.json" "$ROOT/mebular/config.json"
cp ~/.local/share/opencode/auth.json "$ROOT/data/opencode/auth.json"
```

`$ROOT/mebular/config.json` (also in `mebular-config.json`):

```json
{
  "storagePath": "/private/var/folders/86/gpjtr2p94dg7mz24pbkrj8pw0000gn/T/opencode/w1b1a-correction-run/mebular/store.jsonl",
  "encryption": { "level": "none" },
  "network": { "enabled": false, "autoConnect": false },
  "sync": { "autoSync": false, "pushOnWrite": false, "namespaces": ["default"] },
  "joinService": { "enabled": false },
  "mcp": { "http": { "host": "127.0.0.1", "port": 18331, "auth": "none", "tls": false } },
  "memoryRuntime": { "enabled": true }
}
```

## 2. Start isolated Mebular daemon/runtime

`launch-mebular.sh`:

```sh
#!/bin/sh
set -eu
ROOT=${1:?usage: launch-mebular.sh <isolated-root>}
P=/Users/sobertli/.local/share/opencode/worktree/a2c07e66cba5a7cc7cccad71ec68f3b1d72c6194/w1-read-governance
exec env -u MEBULAR_RUNTIME_PATH -u MEBULAR_MEMORY_RUNTIME_HOME -u MEBULAR_CAPABILITY_TOKEN \
  MEBULAR_HOME="$ROOT/mebular" \
  node --experimental-loader="$ROOT/bin/w1-core-loader.mjs" \
  "$P/packages/mcp/bin/mebular.mjs" serve --port 18331
```

Literal launch:

```sh
"$ROOT/bin/launch-mebular.sh" "$ROOT" >"$ROOT/evidence/mcp.log" 2>&1 &
```

Wait for `$ROOT/mebular/memory-runtime.json`. This run observed:

```json
{
  "runtimeVersion": "0.3.9",
  "port": 7342,
  "state": "ready",
  "mode": "immersive",
  "degraded": false
}
```

The sidecar port was 7342 in this run; live sidecar is 7341. Use the actual
`port` from `memory-runtime.json` for the proxy.

## 3. Logging proxy (exact implementation)

`proxy.mjs` is the actual implementation used. It records the full JSON
request/response before forwarding to the sidecar:

```js
// Test-only reverse proxy for the isolated W1 0.3.9 runtime.
import http from 'node:http';
import { appendFileSync } from 'node:fs';

const TARGET_HOST = process.env.TARGET_HOST || '127.0.0.1';
const TARGET_PORT = Number(process.env.TARGET_PORT || 7342);
const LISTEN_PORT = Number(process.env.LISTEN_PORT || 18342);
const LOG = process.env.LOG_PATH || '/tmp/context-proxy.jsonl';

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function asJson(buffer) {
  const text = buffer.toString('utf8');
  try { return JSON.parse(text); } catch { return text.slice(0, 20000); }
}
const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const body = await readBody(req);
  const headers = { ...req.headers };
  delete headers.host;
  const upstream = http.request({
    host: TARGET_HOST, port: TARGET_PORT, method: req.method, path: req.url,
    headers, timeout: 15000,
  }, (up) => {
    const chunks = [];
    up.on('data', (c) => chunks.push(c));
    up.on('end', () => {
      const responseBody = Buffer.concat(chunks);
      const entry = {
        at: Date.now(), method: req.method, url: req.url,
        request: asJson(body), status: up.statusCode,
        response: asJson(responseBody), tookMs: Date.now() - started,
      };
      try { appendFileSync(LOG, JSON.stringify(entry) + '\n'); } catch {}
      res.writeHead(up.statusCode ?? 502, up.headers);
      res.end(responseBody);
    });
  });
  upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
  upstream.on('error', (error) => {
    try { appendFileSync(LOG, JSON.stringify({ at: Date.now(), method: req.method, url: req.url, error: String(error) }) + '\n'); } catch {}
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: { code: 'proxy_error', message: String(error) } }));
  });
  if (body.length > 0) upstream.write(body);
  upstream.end();
});
server.listen(LISTEN_PORT, '127.0.0.1', () => {
  process.stdout.write(`context-proxy listening 127.0.0.1:${LISTEN_PORT} -> 127.0.0.1:${TARGET_PORT}\n`);
});
```

Literal launch:

```sh
TARGET_PORT=$(node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));console.log(d.port)' "$ROOT/mebular/memory-runtime.json")
TARGET_PORT="$TARGET_PORT" LISTEN_PORT=18342 LOG_PATH="$ROOT/evidence/context-proxy.jsonl" \
  node "$ROOT/bin/proxy.mjs" >"$ROOT/evidence/proxy.log" 2>&1 &
```

## 4. Isolated OpenCode 2.4.6 host

`opencode.json` uses the W1 plugin, points it at the proxy, and disables all
tools for the `build` agent so a tool cannot be mistaken for auto-context:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "server": { "hostname": "127.0.0.1", "port": 58321 },
  "model": "deepseek/deepseek-flash",
  "plugins": [{
    "package": "/Users/sobertli/.local/share/opencode/worktree/a2c07e66cba5a7cc7cccad71ec68f3b1d72c6194/w1-read-governance/packages/opencode-plugin",
    "options": {
      "agentId": "opencode",
      "recall": true,
      "ingest": true,
      "runtimeUrl": "http://127.0.0.1:18342"
    }
  }],
  "agent": {
    "build": {
      "tools": {
        "bash": false, "edit": false, "write": false, "read": false,
        "grep": false, "glob": false, "list": false, "webfetch": false,
        "task": false, "todowrite": false, "todoread": false,
        "mebular_status": false
      },
      "permission": { "bash": "deny", "edit": "deny", "webfetch": "deny" }
    }
  }
}
```

Literal launch:

```sh
"$ROOT/bin/launch-opencode.sh" "$ROOT" >"$ROOT/evidence/opencode.log" 2>&1 &
```

The server prints `server listening on http://127.0.0.1:58321` and a generated
Basic-auth password. The API is under `/api`.

## 5. Seed one fact (raw write response preserved)

```sh
node "$ROOT/bin/seed.mjs" "$ROOT"
```

This writes `seed-request.json`, `seed-write.json`, and `seed.json`. This run:

```json
{
  "status": 200,
  "data": {
    "created": 1,
    "results": [{ "status": "created", "id": "01M9D2T3TE9V7V6RWAC0S407CC" }]
  }
}
```

## 6. Run the normal natural-language session

```sh
node "$ROOT/bin/run-session.mjs" "$ROOT"
```

It calls:

```text
POST /api/session
POST /api/session/<id>/prompt   {"text":"What is the W1B1 auto host smoke code? Reply with only the code."}
POST /api/experimental/session/<id>/wait
GET  /api/session/<id>/message
```

This run: session `ses_da5d2e85affeG7ac4qDXfwhBU8`, parts
`reasoning=1, text=1, tool=0`, answer `W1-039-MXFXTOO3`.

The real `/context` request is in `context-real.json`. It has **no `domains`
field**; the plugin's runtime default domains are used. The real response has
`blocks:1`, `fragments:1`, `injected:613 bytes / 166 tokens`, `silenceReason:null`.

## 7. Delete and prove empty

```sh
node "$ROOT/bin/cleanup.mjs" "$ROOT"
```

It deletes the fact as capability actor `user`, captures the raw response,
deletes any remaining active node containing the test code/tag, then queries
`/query` and `/context` again. This run:

```text
delete:              200, deleted ["01M9D2T3TE9V7V6RWAC0S407CC"]
post-delete query:   code total 0; full-prompt total 0
post-delete context: blocks 0, silenceReason no_hits
active test nodes:   0
```

`post-delete-context.json` deliberately sets `domains:["default"]` only to
isolate the cleanup check. It is not the real OpenCode request.

## 8. Stop and hash

```sh
kill -TERM "$OPENCODE_PID" "$PROXY_PID" "$MCP_PID" 2>/dev/null || true
cd "$PKG"
shasum -a 256 * > SHA256SUMS    # SHA256SUMS itself is excluded/regenerated
```

## Boundary

The trace warnings `detail_unavailable` / `detail_deleted` mean the injection is
**gist/summary recall**, not verbatim detail recovery. B1a proves only isolated
automatic lexical recall/injection; it does not prove detail retrieval,
temporal validity, conflict handling, or multi-fact recall.
