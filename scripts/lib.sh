#!/usr/bin/env bash
# Shared by the other scripts: the compose command = core file + every
# tools/docker-compose.*.yml, run from the platform root.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

need_docker() {
  command -v docker >/dev/null 2>&1 || { echo "Docker is not installed."; exit 1; }
  docker compose version >/dev/null 2>&1 || { echo "Docker Compose v2 is required (docker compose ...)."; exit 1; }
  docker info >/dev/null 2>&1 || { echo "Docker is not running."; exit 1; }
}

[ -f .env ] || { cp .env.example .env; echo "Created .env from .env.example (add provider keys to use real models)."; }

FILES=(-f docker-compose.yml)
for f in tools/docker-compose.*.yml; do [ -e "$f" ] && FILES+=(-f "$f"); done
dc() { docker compose "${FILES[@]}" "$@"; }

# "name port" for every tool service, read from its compose file.
tool_ports() {
  for f in tools/docker-compose.*.yml; do
    [ -e "$f" ] || continue
    awk '/^  [a-z0-9-]+:$/ {svc=$1; sub(":","",svc)} /ports:/ && svc!="mothership" {match($0,/"[0-9]+:/); if (RSTART) print svc, substr($0,RSTART+1,RLENGTH-2)}' "$f"
  done
}
