#!/usr/bin/env bash
# Stop everything. Usage: scripts/down.sh [--purge]   (--purge also deletes the database volume)
source "$(dirname "$0")/lib.sh"
need_docker
if [ "${1:-}" = "--purge" ]; then dc down -v --remove-orphans; else dc down --remove-orphans; fi
