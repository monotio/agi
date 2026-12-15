#!/usr/bin/env bash
# Runs the Linux WebKit Playwright suite locally in the pinned CI Playwright Noble container.
# Keeps Linux node_modules in a named Docker volume so host (e.g. macOS) native modules stay intact.
set -euo pipefail

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  cat <<'EOF'
Usage: npm run e2e:webkit:linux -- [playwright args...]
Examples:
  npm run e2e:webkit:linux
  npm run e2e:webkit:linux -- e2e/playbar-status.spec.ts
EOF
  exit 0
fi

repo_root=$(cd "$(dirname "$0")/.." && pwd -P)
image_file="$repo_root/scripts/ci/playwright-image.txt"

if [ ! -f "$image_file" ]; then
  echo "Error: Playwright image pin not found at $image_file" >&2
  exit 1
fi

image=$(tr -d '[:space:]' < "$image_file")
if [ -z "$image" ]; then
  echo "Error: $image_file is empty" >&2
  exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "Error: docker is not installed or not on PATH. Install Docker to run Linux WebKit locally." >&2
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "Error: Docker daemon is not running. Start Docker and retry." >&2
  exit 1
fi

volume="${AGI_WEBKIT_LINUX_VOLUME:-agi-webkit-linux-node-modules}"
docker_args=(
  run --rm --init --ipc=host
  -v "$repo_root:/work"
  -v "$volume:/work/node_modules"
  # npm ci also clears the app workspace, including host Vite caches for other ports.
  -v "/work/app/node_modules"
  -w /work
  -e CI=1
)

if [ -n "${AGI_E2E_PORT:-}" ]; then
  docker_args+=(-e "AGI_E2E_PORT=$AGI_E2E_PORT")
fi

exec docker "${docker_args[@]}" "$image" bash -lc '
  set -euo pipefail
  lock_stamp=/work/node_modules/.agi-lock.sha256
  lock_hash=$(sha256sum /work/package-lock.json | awk "{print \$1}")
  if [ ! -f "$lock_stamp" ] || [ "$(cat "$lock_stamp" 2>/dev/null || true)" != "$lock_hash" ]; then
    find /work/node_modules -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
    npm ci
    printf "%s\n" "$lock_hash" > "$lock_stamp"
  fi
  exec xvfb-run -a npm --prefix app run e2e:webkit -- "$@"
' -- "$@"
