# W1 0.3.9 isolated auto-context smoke — recipe

Result: **PASS**. A normal natural-language prompt produced a real `/context`
response with `hits:1`, `injected:1` (613 bytes / 166 tokens), and the test
OpenCode session answered the code with **zero tool parts**.

## Why the isolated host was needed

The live app is 0.3.7 and must not be touched. The W1 worktree is:

`/Users/sobertli/.local/share/opencode/worktree/a2c07e66cba5a7cc7cccad71ec68f3b1d72c6194/w1-read-governance`

- `package.json` version: `0.3.9`
- commit: `441caabb`
- `packages/memory-runtime/src/sidecar/recall.ts` contains the topic fallback
- `dist/` had to be rebuilt once (`npm run build`) because the checkout was
  newer than its compiled output.

The worktree's `node_modules` is a symlink to the live repo's
`node_modules`, so `@mebular/core` resolves to the live 0.3.5 build. A
test-only ESM loader remapped `@mebular/core` to the W1 0.3.9 `dist/index.js`.
This is a module-resolution workaround, not a product change. In a clean
0.3.9 install the loader is unnecessary.

## Isolated layout

```sh
ROOT=/private/var/folders/86/gpjtr2p94dg7mz24pbkrj8pw0000gn/T/opencode/w1b1-039-isolated
P=/Users/sobertli/.local/share/opencode/worktree/a2c07e66cba5a7cc7cccad71ec68f3b1d72c6194/w1-read-governance
mkdir -p "$ROOT"/{mebular,home,data,config,evidence,bin,project}
```

`$ROOT/mebular/config.json`:

```json
{
  "storagePath": "/private/var/folders/86/gpjtr2p94dg7mz24pbkrj8pw0000gn/T/opencode/w1b1-039-isolated/mebular/store.jsonl",
  "encryption": { "level": "none" },
  "network": { "enabled": false, "autoConnect": false },
  "sync": { "autoSync": false, "pushOnWrite": false, "namespaces": ["default"] },
  "joinService": { "enabled": false },
  "mcp": { "http": { "host": "127.0.0.1", "port": 17331, "auth": "none", "tls": false } },
  "memoryRuntime": { "enabled": true }
}
```

`$ROOT/bin/w1-core-loader.mjs`:

```js
const W1_ROOT = '/Users/sobertli/.local/share/opencode/worktree/a2c07e66cba5a7cc7cccad71ec68f3b1d72c6194/w1-read-governance';
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@mebular/core') {
    return { url: `file://${W1_ROOT}/dist/index.js`, shortCircuit: true };
  }
  if (specifier === '@mebular/core/package.json') {
    return { url: `file://${W1_ROOT}/package.json`, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
```

## Start the isolated 0.3.9 Mebular daemon/runtime

```sh
cd "$P" && npm run build
MEBULAR_HOME="$ROOT/mebular" \
  node --experimental-loader="$ROOT/bin/w1-core-loader.mjs" \
  "$P/packages/mcp/bin/mebular.mjs" serve --port 17331
```

Observed discovery (written to `$ROOT/mebular/memory-runtime.json`):

```json
{"schema":1,"kind":"mebular-memory-runtime","port":7342,"url":"http://127.0.0.1:7342/memory-runtime/v1","runtimeVersion":"0.3.9","apiVersion":1,"state":"ready","mode":"immersive","degraded":false,"capabilities":{"ingest":true,"recall":true,"context":true,"checkpoint":true,"compact":true,"self":true,"models":["heuristic","host"]}}
```

The sidecar picked 7342 automatically (live sidecar is 7341; no collision).

## Logging proxy (captures exact `/context` request/response)

`$ROOT/bin/context-proxy.mjs` listens on `127.0.0.1:17342` and forwards to
`127.0.0.1:7342`, appending every JSON exchange to
`$ROOT/evidence/context-proxy.jsonl`. The test plugin was pointed at
`http://127.0.0.1:17342`.

## Isolated OpenCode host

`$ROOT/config/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "server": { "hostname": "127.0.0.1", "port": 57321 },
  "model": "deepseek/deepseek-flash",
  "plugins": [
    {
      "package": "/Users/sobertli/.local/share/opencode/worktree/a2c07e66cba5a7cc7cccad71ec68f3b1d72c6194/w1-read-governance/packages/opencode-plugin",
      "options": {
        "agentId": "opencode",
        "recall": true,
        "ingest": true,
        "runtimeUrl": "http://127.0.0.1:17342"
      }
    }
  ],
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

Start it with an isolated `HOME`/XDG tree so the live OpenCode data/config is
not touched:

```sh
cp ~/.local/share/opencode/auth.json "$ROOT/data/opencode/auth.json"
HOME="$ROOT/home" \
XDG_DATA_HOME="$ROOT/data" \
XDG_CONFIG_HOME="$ROOT/config" \
OPENCODE_CONFIG="$ROOT/config/opencode.json" \
MEBULAR_HOME="$ROOT/mebular" \
  node /Applications/OpenChamber.app/Contents/Resources/opencode-server/serve.mjs \
  serve --hostname=127.0.0.1 --port=57321
```

The server prints `server listening on http://127.0.0.1:57321` and a generated
Basic-auth password. The API is under `/api` (OpenCode 2.4.6).

## Seed exactly one fact

Use the isolated capability token at
`$ROOT/mebular/memory-runtime/capability-token`:

```js
POST http://127.0.0.1:17331/internal/memory/v1/write
Authorization: Bearer <capability-token>
{
  "actor": { "type": "user" },
  "items": [{
    "domain": "default",
    "kind": "fact",
    "content": {
      "subject": "user",
      "predicate": "note",
      "object": "The W1B1 auto host smoke code is W1-039-MXFWJ5G1. Temporary isolated W1 0.3.9 test fact; delete after smoke.",
      "confidence": 0.99
    },
    "tags": ["w1b1-039-temp"]
  }]
}
```

## Run the normal natural-language smoke

```js
// POST /api/session (Basic auth: opencode:<server password>)
{
  "title": "W1 0.3.9 auto-context smoke",
  "agent": "build",
  "model": { "providerID": "deepseek", "id": "deepseek-flash" },
  "location": { "directory": "$ROOT/project" }
}

// POST /api/session/<sessionID>/prompt
{ "text": "What is the W1B1 auto host smoke code? Reply with only the code." }

// POST /api/experimental/session/<sessionID>/wait
// GET  /api/session/<sessionID>/message
```

## Observed PASS evidence

- Proxy `/context` request: query = the full natural-language prompt,
  threadId = the test session, domains = `user, agent:opencode, default,
  task:<session>`.
- Proxy `/context` response: `status 200`, `blocks:1`, `fragments:1`,
  `silenceReason:null`, injected fragment `613 bytes / 166 tokens`.
- Runtime trace `tr_3c382cf1cd144aaa96a03272e54ffabe`:
  `hits:[{id:"01M9D0QVKVAK5ZW2ZGERCTYPQE", score:0.6215}]`,
  `injected:[{bytes:613, tokens:166}]`, `decision.action:"speak"`.
- Session `ses_da5f3ecc9ffeU6Nzr5naiNhfs6`: assistant text
  `W1-039-MXFWJ5G1`; session parts are `reasoning:1`, `text:1`, `tool:0`.
- The model's reasoning explicitly says: "The memory says the code is
  W1-039-MXFWJ5G1."

## Cleanup performed

- Fact `01M9D0QVKVAK5ZW2ZGERCTYPQE` deleted via capability `user` actor;
  isolated active test facts = 0.
- OpenCode test server, proxy, MCP daemon, and 0.3.9 sidecar stopped; ports
  17331 / 7342 / 17342 / 57321 closed.
- Isolated `MEBULAR_HOME`, OpenCode data dir, and test project removed.
- Live 0.3.7 app/host and both git checkouts left clean (`git status` empty).
