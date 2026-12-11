#!/bin/sh
set -eu
ROOT=${1:?usage: launch-mebular.sh <isolated-root> <mcp-port>}
PORT=${2:?usage: launch-mebular.sh <isolated-root> <mcp-port>}
P=${W1_ROOT:-/Users/sobertli/.local/share/opencode/worktree/a2c07e66cba5a7cc7cccad71ec68f3b1d72c6194/w1-read-governance}
exec env -u MEBULAR_RUNTIME_PATH -u MEBULAR_MEMORY_RUNTIME_HOME -u MEBULAR_CAPABILITY_TOKEN \
  MEBULAR_HOME="$ROOT/mebular" \
  W1_ROOT="$P" \
  node --experimental-loader="$ROOT/bin/w1-core-loader.mjs" \
  "$P/packages/mcp/bin/mebular.mjs" serve --port "$PORT"
