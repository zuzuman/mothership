#!/usr/bin/env bash
# Follow logs. Usage: scripts/logs.sh [service ...]
source "$(dirname "$0")/lib.sh"
need_docker
dc logs -f --tail=100 "$@"
