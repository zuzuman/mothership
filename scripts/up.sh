#!/usr/bin/env bash
# Start the whole platform. Usage: scripts/up.sh [--build]
source "$(dirname "$0")/lib.sh"
need_docker
ARGS=(up -d --wait --remove-orphans)
[[ " $* " == *" --build "* ]] && ARGS+=(--build)
dc "${ARGS[@]}"
echo
echo "Mothership : http://localhost:3000   (admin@company.local / admin123)"
echo "LLM proxy  : http://localhost:4000"
echo "Postgres   : localhost:${POSTGRES_PORT:-5433}"
while read -r name port; do printf "Tool       : %-16s http://localhost:%s/health\n" "$name" "$port"; done < <(tool_ports)
