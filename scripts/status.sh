#!/usr/bin/env bash
# Container status plus a health probe for every service.
source "$(dirname "$0")/lib.sh"
need_docker
dc ps
echo
probe() { printf "%-16s %s  " "$1" "$2"; curl -s -o /dev/null -m 3 -w "%{http_code}\n" "$2" || echo "down"; }
probe mothership http://localhost:3000/api/health
probe llm-proxy  http://localhost:4000/health/liveliness
while read -r name port; do probe "$name" "http://localhost:$port/health"; done < <(tool_ports)
