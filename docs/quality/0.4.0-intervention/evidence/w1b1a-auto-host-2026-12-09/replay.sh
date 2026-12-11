#!/bin/sh
# Literal replay outline for the isolated W1 0.3.9 B1a smoke.
# Run from a shell; each long-running process normally goes to its own terminal.
set -eu
ROOT=${1:?usage: replay.sh <isolated-root>}
P=/Users/sobertli/.local/share/opencode/worktree/a2c07e66cba5a7cc7cccad71ec68f3b1d72c6194/w1-read-governance

# 0) Build the W1 checkout once so dist matches source.
(cd "$P" && npm run build)

# 1) Start the isolated Mebular daemon/runtime.
"$ROOT/bin/launch-mebular.sh" "$ROOT" >"$ROOT/evidence/mcp.log" 2>&1 &
MCP_PID=$!
# Wait for $ROOT/mebular/memory-runtime.json, read its port (this run used 7342).
RUNTIME_PORT=$(node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));console.log(d.port)' "$ROOT/mebular/memory-runtime.json")

# 2) Start the logging proxy in front of the sidecar.
TARGET_PORT="$RUNTIME_PORT" LISTEN_PORT=18342 LOG_PATH="$ROOT/evidence/context-proxy.jsonl" \
  node "$ROOT/bin/proxy.mjs" >"$ROOT/evidence/proxy.log" 2>&1 &
PROXY_PID=$!

# 3) Start the isolated OpenCode 2.4.6 host.
"$ROOT/bin/launch-opencode.sh" "$ROOT" >"$ROOT/evidence/opencode.log" 2>&1 &
OPENCODE_PID=$!
# Wait for "server listening on http://127.0.0.1:58321".

# 4) Seed exactly one fact and capture the raw write response.
node "$ROOT/bin/seed.mjs" "$ROOT"

# 5) Run the normal natural-language session with all tools disabled.
node "$ROOT/bin/run-session.mjs" "$ROOT"

# 6) Delete the fact, prove the post-delete search is empty, and capture raw responses.
node "$ROOT/bin/cleanup.mjs" "$ROOT"

# 7) Stop everything.
kill -TERM "$OPENCODE_PID" "$PROXY_PID" "$MCP_PID" 2>/dev/null || true
