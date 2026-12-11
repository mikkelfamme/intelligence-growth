#!/usr/bin/env bash
set -euo pipefail
export NEXT_TELEMETRY_DISABLED=1
cd "$(dirname "${BASH_SOURCE[0]}")/.."

doctor() {
  local failure=0 executable
  for executable in node pnpm uv docker openssl; do
    if ! command -v "$executable" >/dev/null; then printf 'Mangler %s\n' "$executable"; failure=1; fi
  done
  if (( failure )); then return 1; fi
  node -v
  pnpm -v
  uv --version
  docker compose version
  docker info --format '{{.ServerVersion}}' >/dev/null
  node -e 'if (Number(process.versions.node.split(".")[0])!==24) process.exit(1)'
}
local_config() {
  umask 077
  mkdir -p work/backups work/artifacts
  if [[ ! -f work/local.env ]]; then
    node --input-type=module -e 'import {randomBytes} from "node:crypto";
      console.log("GROWTH_DB_PASSWORD="+randomBytes(24).toString("hex"));
      for(const key of ["APP_ENCRYPTION_KEY","IDENTITY_HMAC_KEY","BACKUP_ENCRYPTION_KEY"]) console.log(key+"="+randomBytes(32).toString("base64"));
    ' >work/local.env
  fi
  set -a
  source work/local.env
  set +a
  export GROWTH_DB_PORT="${GROWTH_DB_PORT:-55432}"
  export GROWTH_WEB_PORT="${GROWTH_WEB_PORT:-3000}"
  export GROWTH_DB_NAME="${GROWTH_DB_NAME:-intelligence_demo}"
  export APP_MODE=demo
  export APP_BASE_URL="http://127.0.0.1:$GROWTH_WEB_PORT"
  export APP_DEMO_INSTANCE="$(node scripts/demo-release.mjs instance "$PWD" "$GROWTH_DB_NAME" "$GROWTH_DB_PORT")"
  export DATABASE_URL="postgres://growth:$GROWTH_DB_PASSWORD@127.0.0.1:$GROWTH_DB_PORT/$GROWTH_DB_NAME"
  export LIVE_EXTERNAL_ACTIONS=false
  export AI_PROVIDER=none
  export BACKUP_DESTINATION="$PWD/work/backups"
  export ANALYTICS_ARTIFACT_DIR="$PWD/work/artifacts"
  export ANALYTICS_PYTHON="${ANALYTICS_PYTHON:-$PWD/analytics/.venv/bin/python}"
  export APP_CODE_VERSION="${APP_CODE_VERSION:-$(git rev-parse --short HEAD 2>/dev/null || echo 1.0.0)}"
}
local_db() {
  GROWTH_DB_NAME=intelligence_demo docker compose up -d --wait db
  export PGTOOLS_CONTAINER
  PGTOOLS_CONTAINER="$(docker compose ps -q db)"
  ensure_database "$GROWTH_DB_NAME"
}
ensure_database() {
  local database="$1"
  if [[ ! "$database" =~ ^intelligence_[a-z0-9_]+$ ]]; then printf 'Ugyldigt navn på den lokale database.\n' >&2; return 2; fi
  local existing
  existing="$(docker exec "$PGTOOLS_CONTAINER" psql -U growth -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='$database'")"
  if [[ "$existing" != "1" ]]; then docker exec "$PGTOOLS_CONTAINER" createdb -U growth "$database"; fi
}
ephemeral_db() {
  local nonce
  nonce="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(4).toString("hex"))')"
  export GROWTH_DB_NAME="$1_${nonce}"
  docker exec "$PGTOOLS_CONTAINER" createdb -U growth "$GROWTH_DB_NAME"
  trap 'docker exec "$PGTOOLS_CONTAINER" dropdb -U growth --if-exists --force "$GROWTH_DB_NAME" >/dev/null 2>&1 || true' EXIT
  export DATABASE_URL="postgres://growth:$GROWTH_DB_PASSWORD@127.0.0.1:$GROWTH_DB_PORT/$GROWTH_DB_NAME"
}
test_db() {
  local_config
  local_db
  export APP_MODE=test
  ephemeral_db "intelligence_test_${1:-integration}"
  pnpm run db:migrate
}
case "${1:-}" in
 doctor) doctor ;;
 db) local_config; local_db ;;
 dev)
   shift
   # Managed Web Preview passes Vite-style flags to the project's dev script.
   if [[ $# -eq 5 && "$1" == --host && "$2" == 127.0.0.1 &&
     "$3" == --port && "$4" =~ ^[0-9]{1,5}$ && "$5" == --strictPort ]]; then
     export GROWTH_WEB_PORT="$4"
     exec bash scripts/local.sh demo
   fi
   exec next dev --hostname 127.0.0.1 "$@"
   ;;
 setup)
   doctor
   pnpm install --frozen-lockfile
   uv sync --project analytics --locked --python 3.12
   local_config
   local_db
   pnpm run db:migrate
   pnpm run db:seed
   ;;
 demo)
   local_config
   local_db
   pnpm run db:migrate
   pnpm run db:seed
   node --import tsx src/server/worker.ts &
   worker_pid=$!
   trap 'kill "$worker_pid" 2>/dev/null || true; wait "$worker_pid" 2>/dev/null || true' EXIT
   trap 'exit 130' INT TERM
   printf 'Intelligence & Growth · %s\n' "$APP_BASE_URL"
   version="$(node scripts/demo-release.mjs version)"
   if [[ -f .next/BUILD_ID && "$(<.next/BUILD_ID)" == "$version" ]]; then
     pnpm run start --hostname 127.0.0.1 --port "$GROWTH_WEB_PORT"
   else
     pnpm run dev --port "$GROWTH_WEB_PORT"
   fi
   ;;
 integration)
   test_db integration
   pnpm exec vitest run tests/integration --no-file-parallelism --exclude '**/restore.test.ts'
   ;;
 e2e)
   export GROWTH_WEB_PORT="${GROWTH_E2E_PORT:-3031}"
   local_config
   export E2E_BASE_URL="$APP_BASE_URL"
   local_db
   ephemeral_db intelligence_demo_e2e
   pnpm run db:migrate
   pnpm run db:seed
   pnpm exec playwright test "${@:2}"
   ;;
 restore)
   test_db restore
   pnpm exec vitest run tests/integration/restore.test.ts tests/integration/meridian/restore.test.ts
   ;;
 verify)
   for step in doctor lint typecheck test:unit test:integration test:analytics test:models:smoke build test:e2e test:restore; do
     printf '\n%s\n' "$step"
     if [[ "$step" == build ]]; then
       AUTH_CLIENT_SECRET=growth-canary-oidc-server-only KLAVIYO_PRIVATE_API_KEY=growth-canary-klaviyo-server-only \
       OPENAI_API_KEY=growth-canary-ai-server-only DATABASE_URL=postgresql://growth-canary-db-server-only@127.0.0.1/fixture \
         pnpm run build
       node scripts/test-bundle.mjs
     else
       pnpm run "$step"
     fi
   done
   ;;
 *) printf 'Brug doctor, setup, dev, demo, db, integration, e2e, restore eller verify.\n' >&2; exit 2 ;;
esac
