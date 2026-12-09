#!/bin/sh
set -eu
ROOT=${1:?usage: launch-opencode.sh <isolated-root> <host-port>}
PORT=${2:?usage: launch-opencode.sh <isolated-root> <host-port>}
exec env -u OPENCODE_CONFIG_CONTENT -u OPENCODE_PASSWORD -u OPENCODE_SERVER_PASSWORD \
  -u OPENCODE_SESSION_ID -u OPENCODE_CLIENT -u OPENCODE_CONFIG \
  HOME="$ROOT/home" \
  XDG_DATA_HOME="$ROOT/data" \
  XDG_CONFIG_HOME="$ROOT/config" \
  OPENCODE_CONFIG="$ROOT/config/opencode.json" \
  MEBULAR_HOME="$ROOT/mebular" \
  node /Applications/OpenChamber.app/Contents/Resources/opencode-server/serve.mjs \
  serve --hostname=127.0.0.1 --port="$PORT"
