#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
umask 077

node_version=24.22.3
pnpm_version=11.25.0
uv_version=0.13.9
tools_dir="$PWD/work/demo-tools"

problem() { printf '%s\n' "$*" >&2; exit 1; }

case "$(uname -s):$(uname -m)" in
  Linux:x86_64)
    node_platform=linux-x64
    node_sha=061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2
    uv_platform=x86_64-unknown-linux-gnu
    uv_sha=a7fbaff2b9a271d85c1bdb540941090fd1ce011797b4abeb48e4dcd39c2471d5
    ;;
  Linux:aarch64|Linux:arm64)
    node_platform=linux-arm64
    node_sha=261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8
    uv_platform=aarch64-unknown-linux-gnu
    uv_sha=0797542018e541a9288855df555c8077eed06f7a47d206362030480e8ecc9f3d
    ;;
  Darwin:arm64)
    node_platform=darwin-arm64
    node_sha=ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd
    uv_platform=aarch64-apple-darwin
    uv_sha=5aeca67f2283f75235de40d0bd9c0a5bbc5fce23b6d48b3bf9fa1b2db08382ca
    ;;
  *) problem 'Brug Start-Demo.cmd på Windows. Denne startfil understøtter Linux og Mac med Apple Silicon.' ;;
esac

for program in docker curl openssl tar; do
  command -v "$program" >/dev/null || problem "Mangler $program. Docker Desktop skal være installeret for at starte demoen."
done
docker compose version >/dev/null 2>&1 || problem 'Docker Compose v2 er nødvendig. Opdatér Docker Desktop og prøv igen.'
docker info >/dev/null 2>&1 || problem 'Start Docker Desktop, og åbn derefter startfilen igen.'

mkdir -p "$tools_dir"

install_archive() (
  local url="$1" sha="$2" folder="$3" executable="$4" stage actual
  if [[ -x "$tools_dir/$folder/$executable" ]]; then return; fi
  stage=$(mktemp -d "$tools_dir/.download-XXXXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  printf 'Henter %s …\n' "$folder"
  curl --proto '=https' --tlsv1.2 --fail --location --retry 2 --output "$stage/package.tar.gz" "$url"
  actual=$(openssl dgst -sha256 "$stage/package.tar.gz" | awk '{print $NF}')
  [[ "$actual" == "$sha" ]] || problem "Checksum for $folder stemmer ikke. Installationen er standset."
  mkdir "$stage/$folder"
  tar -xzf "$stage/package.tar.gz" -C "$stage/$folder" --strip-components=1
  [[ -x "$stage/$folder/$executable" ]] || problem "$folder mangler det forventede program."
  mv -n -- "$stage/$folder" "$tools_dir/"
  [[ -x "$tools_dir/$folder/$executable" ]] || problem "$folder kunne ikke installeres."
)

if ! command -v node >/dev/null || [[ "$(node --version)" != "v$node_version" ]]; then
  node_folder="node-v$node_version-$node_platform"
  install_archive "https://nodejs.org/dist/v$node_version/$node_folder.tar.gz" "$node_sha" "$node_folder" bin/node
  export PATH="$tools_dir/$node_folder/bin:$PATH"
fi
if ! command -v uv >/dev/null || [[ "$(uv --version)" != "uv $uv_version"* ]]; then
  uv_folder="uv-$uv_version-$uv_platform"
  install_archive "https://github.com/astral-sh/uv/releases/download/$uv_version/uv-$uv_platform.tar.gz" "$uv_sha" "$uv_folder" uv
  export PATH="$tools_dir/$uv_folder:$PATH"
fi
if ! command -v pnpm >/dev/null || [[ "$(pnpm --version)" != "$pnpm_version" ]]; then
  pnpm_dir="$tools_dir/pnpm-$pnpm_version"
  if [[ ! -x "$pnpm_dir/node_modules/.bin/pnpm" ]]; then
    mkdir -p "$pnpm_dir"
    npm install --prefix "$pnpm_dir" --no-save --no-package-lock --ignore-scripts --no-audit --no-fund "pnpm@$pnpm_version"
  fi
  export PATH="$pnpm_dir/node_modules/.bin:$PATH"
fi

requested_port="${GROWTH_WEB_PORT:-}"
if [[ -n "$requested_port" ]]; then
  [[ "$requested_port" =~ ^[0-9]{1,5}$ ]] && (( 10#$requested_port > 0 && 10#$requested_port <= 65535 )) || problem 'GROWTH_WEB_PORT skal være mellem 1 og 65535.'
  requested_port=$((10#$requested_port))
fi
demo_version=$(node scripts/demo-release.mjs version)
demo_instance=$(node scripts/demo-release.mjs instance "$PWD" "${GROWTH_DB_NAME:-intelligence_demo}" "${GROWTH_DB_PORT:-55432}")

demo_ready() {
  node scripts/demo-release.mjs ready "$1" "$demo_instance"
}

show_demo() {
  local url="http://127.0.0.1:$1/overview?version=$demo_version"
  printf '\nDemo version %s er klar. Åbn %s\n' "$demo_version" "$url"
  if [[ "${GROWTH_OPEN_BROWSER:-true}" == false ]]; then return; fi
  if [[ "$(uname -s)" == Darwin ]]; then
    open "$url" || true
  elif command -v explorer.exe >/dev/null; then
    explorer.exe "$url" >/dev/null 2>&1 || true
  elif command -v xdg-open >/dev/null; then
    xdg-open "$url" >/dev/null 2>&1 || true
  fi
}

if demo_ready "${requested_port:-3000}"; then
  show_demo "${requested_port:-3000}"
  exit 0
fi

GROWTH_WEB_PORT=$(node --input-type=module -e '
  import { createServer } from "node:net";
  const preferred = Number(process.argv[1]) || 3000;
  const server = createServer();
  server.on("error", (error) => {
    if (!process.argv[1] && error.code === "EADDRINUSE") server.listen(0, "127.0.0.1");
    else { process.stderr.write(`Den valgte port ${preferred} er utilgængelig.\n`); process.exit(1); }
  });
  server.once("listening", () => {
    process.stdout.write(String(server.address().port));
    server.close();
  });
  server.listen(preferred, "127.0.0.1");
' "$requested_port")
export GROWTH_WEB_PORT
export APP_CODE_VERSION="${APP_CODE_VERSION:-$demo_version}"

printf 'Klargør demoen med syntetiske data. Første start kan tage nogle minutter.\n'
pnpm run setup

(
  for attempt in $(seq 1 90); do
    if demo_ready "$GROWTH_WEB_PORT"; then show_demo "$GROWTH_WEB_PORT"; exit 0; fi
    sleep 1
  done
  printf 'Browseren blev ikke åbnet automatisk. Kontrollér opstarten i denne terminal.\n' >&2
) &
opener_pid=$!
trap 'kill "$opener_pid" 2>/dev/null || true; wait "$opener_pid" 2>/dev/null || true' EXIT
pnpm run demo:up
