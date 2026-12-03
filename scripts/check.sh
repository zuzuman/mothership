#!/usr/bin/env bash
# Build check without Docker: clean install, typecheck, test and build every
# package (mothership + tools). Run before committing or recording.
# Usage: scripts/check.sh [--no-install]
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALL=1; [ "${1:-}" = "--no-install" ] && INSTALL=0
command -v node >/dev/null || { echo "Node.js 20+ is required."; exit 1; }
FAIL=0
for dir in "$ROOT/mothership" "$ROOT/tools"; do
  dir="${dir%/}"; name="${dir#$ROOT/}"
  [ -f "$dir/package.json" ] || continue
  echo "== $name"
  (
    cd "$dir"
    if [ $INSTALL = 1 ]; then npm ci --no-audit --no-fund --loglevel=error; fi
    npm run --silent typecheck
    npm test --silent
    npm run --silent build >/dev/null
  ) && echo "   ok" || { echo "   FAILED"; FAIL=1; }
done
exit $FAIL
