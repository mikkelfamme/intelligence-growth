#!/usr/bin/env bash
set -euo pipefail
worker_pid=''
server_pid=''
cleanup() {
  if [[ -n "$server_pid" ]]; then kill "$server_pid" 2>/dev/null || true; fi
  if [[ -n "$worker_pid" ]]; then kill "$worker_pid" 2>/dev/null || true; fi
  wait || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM
node --import tsx src/server/worker.ts &
worker_pid=$!
port="${E2E_BASE_URL##*:}"
version="$(node scripts/demo-release.mjs version)"
if [[ -f .next/BUILD_ID && "$(<.next/BUILD_ID)" == "$version" ]]; then
  node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port "$port" &
else
  APP_DEV_DIST_DIR=.next-e2e node node_modules/next/dist/bin/next dev --hostname 127.0.0.1 --port "$port" &
fi
server_pid=$!
wait "$server_pid"
