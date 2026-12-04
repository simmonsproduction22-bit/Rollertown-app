#!/usr/bin/env bash
# Runs every browser test in tests/e2e against a demo-mode production build.
# Each suite gets a fresh server, so sample data starts clean every time.
# Usage: npm run build && scripts/run-e2e.sh [suite ...]   (default: all suites)
set -uo pipefail
cd "$(dirname "$0")/.."
PORT="${E2E_PORT:-3100}"
export BASE_URL="http://localhost:$PORT" DEMO_MODE=true
suites=("$@")
[ ${#suites[@]} -eq 0 ] && suites=(tests/e2e/*.cjs)
failed=()
if curl -s -o /dev/null "$BASE_URL/login"; then echo "Port $PORT is already in use. Stop that server or set E2E_PORT."; exit 1; fi
for s in "${suites[@]}"; do
  [ -f "$s" ] || s="tests/e2e/$s.cjs"
  node node_modules/next/dist/bin/next start -p "$PORT" > "/tmp/e2e-server-$PORT.log" 2>&1 &
  pid=$!
  for _ in $(seq 1 60); do curl -sf -o /dev/null "$BASE_URL/login" && break; sleep 1; done
  echo "=== $s"
  if node "$s"; then echo "PASS $s"; else echo "FAIL $s"; failed+=("$s"); tail -20 "/tmp/e2e-server-$PORT.log"; fi
  kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
  for _ in $(seq 1 20); do curl -s -o /dev/null "$BASE_URL/login" || break; sleep 0.5; done
done
if [ ${#failed[@]} -gt 0 ]; then echo "Failed: ${failed[*]}"; exit 1; fi
echo "All browser tests passed"
