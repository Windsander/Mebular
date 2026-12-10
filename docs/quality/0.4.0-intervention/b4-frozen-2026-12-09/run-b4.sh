#!/bin/bash
# W1-B4 exact replay. Internal, non-official MemoryArena 71-task quality run.
# The DeepSeek key is read from the host credential store at run time and is
# never printed or written to evidence. This script does not create tasks.
set -euo pipefail

W1_ROOT="${W1_ROOT:-/Users/sobertli/.local/share/opencode/worktree/a2c07e66cba5a7cc7cccad71ec68f3b1d72c6194/w1-read-governance}"
BENCH_ROOT="${BENCH_ROOT:-/Users/sobertli/.local/share/opencode/worktree/a2c07e66cba5a7cc7cccad71ec68f3b1d72c6194/bench-memoryarena}"
OFFICIAL_REPO="${OFFICIAL_REPO:-/private/var/folders/86/gpjtr2p94dg7mz24pbkrj8pw0000gn/T/opencode/memoryarena-039-run/MemoryArena}"
PYTHON="${MEMORYARENA_PYTHON:-/private/var/folders/86/gpjtr2p94dg7mz24pbkrj8pw0000gn/T/opencode/memoryarena-venv/bin/python}"
EVIDENCE_ROOT="${EVIDENCE_ROOT:-$W1_ROOT/docs/quality/0.4.0-intervention/evidence/w1b4-memoryarena-2026-12-09}"
MODEL="${MODEL:-deepseek-flash}"
BASE_URL="${BASE_URL:-https://api.deepseek.com/v1}"
TRANSPORT_PATCH="$W1_ROOT/docs/quality/0.4.0-intervention/b4-frozen-2026-12-09/b4-attempt2-transport.patch"

if [ ! -x "$PYTHON" ]; then
  echo "B4 python venv missing: $PYTHON" >&2
  exit 2
fi
if [ ! -d "$OFFICIAL_REPO/.git" ]; then
  echo "B4 official MemoryArena repo missing: $OFFICIAL_REPO" >&2
  exit 2
fi
if git -C "$OFFICIAL_REPO" apply --reverse --check "$TRANSPORT_PATCH" >/dev/null 2>&1; then
  echo "[b4] judge transport retry patch already applied"
else
  echo "[b4] applying judge transport retry patch (both arms)"
  git -C "$OFFICIAL_REPO" apply "$TRANSPORT_PATCH"
fi

KEY="$(python3 - <<'PY'
import json, os
p = os.path.expanduser('~/.local/share/opencode/auth.json')
print(json.load(open(p))['deepseek']['key'])
PY
)"
if [ -z "$KEY" ]; then
  echo "B4 DeepSeek key unavailable" >&2
  exit 2
fi

LOCK_HASH="$(shasum -a 256 "$W1_ROOT/package-lock.json" | awk '{print $1}')"
LOADER="$W1_ROOT/docs/quality/0.4.0-intervention/b3-frozen-2026-12-09/harness/w1-core-loader.mjs"
MANIFEST="docs/quality/0.3.9-memoryarena/full-valid-manifest.json"

LOCAL_RELEASE_JSON="$(python3 - "$W1_ROOT" "$LOCK_HASH" <<'PY'
import json, sys
w1, lock = sys.argv[1], sys.argv[2]
print(json.dumps({
  'version': '0.3.9',
  'installDir': w1,
  'runtimeEntry': f'{w1}/packages/mcp/bin/mebular.mjs',
  'sidecarBin': f'{w1}/packages/memory-runtime/bin/mebular-memory-runtime.mjs',
  'packages': {
    '@mebular/core': '0.3.9',
    '@mebular/mcp': '0.3.9',
    '@mebular/memory-runtime': '0.3.9',
    '@mebular/fleet': '0.3.9',
    '@mebular/service': '0.3.9',
  },
  'lockfilePath': f'{w1}/package-lock.json',
  'lockfileHash': lock,
  'cached': False,
}))
PY
)"

GATE_OFF='{"recall":{"candidateQualityGate":{"enabled":false,"minFinal":0.5,"minConfidence":0,"graphOnlyMinFinal":0.55}}}'
GATE_ON='{"recall":{"candidateQualityGate":{"enabled":true,"minFinal":0.5,"minConfidence":0,"graphOnlyMinFinal":0.55}}}'

run_arm() {
  local arm="$1"
  local gate="$2"
  local evidence="$EVIDENCE_ROOT/$arm"
  rm -rf "$evidence"
  echo "[b4] waiting for sidecar port 7342 and env port 8001 to be free before $arm"
  for _ in $(seq 1 60); do
    if ! lsof -nP -iTCP:7342 -sTCP:LISTEN >/dev/null 2>&1 \
      && ! lsof -nP -iTCP:8001 -sTCP:LISTEN >/dev/null 2>&1; then break; fi
    sleep 1
  done
  if lsof -nP -iTCP:7342 -sTCP:LISTEN >/dev/null 2>&1 \
    || lsof -nP -iTCP:8001 -sTCP:LISTEN >/dev/null 2>&1; then
    echo "[b4] port 7342 or 8001 still in use; refusing to start $arm" >&2
    exit 3
  fi
  echo "[b4] starting $arm"
  (
    cd "$BENCH_ROOT"
    UNIGATE_CLIENT_KEY="$KEY" \
    MEMORYARENA_PYTHON="$PYTHON" \
    MEMORYARENA_LOCAL_RELEASE_JSON="$LOCAL_RELEASE_JSON" \
    MEMORYARENA_SIDECAR_CONFIG_JSON="$gate" \
    NODE_OPTIONS="--experimental-loader=$LOADER" \
    node bench/memoryarena/scripts/subset-eval.mjs \
      --repo "$OFFICIAL_REPO" \
      --task-manifest "$MANIFEST" \
      --release-version 0.3.9 \
      --scope internal \
      --arm immersive-runtime \
      --candidate-mode host \
      --base-url "$BASE_URL" --model "$MODEL" \
      --judge-base-url "$BASE_URL" --judge-model "$MODEL" \
      --evidence-dir "$evidence" \
      --paper-timeout 7200 --timeout-ms 21600000 \
      --request-timeout 180 --request-retries 2
  )
  echo "[b4] finished $arm"
  sleep 5
}

mkdir -p "$EVIDENCE_ROOT"
run_arm baseline-auto "$GATE_OFF"
run_arm candidate-auto "$GATE_ON"
echo "[b4] both arms complete"
