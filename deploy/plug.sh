#!/usr/bin/env bash
# The scheduled plug pull: kill the running night, and the service manager restarts it.
#   DELAY=10800      pull after that many seconds (default)
#   WAIT_FOR="text"  instead, follow the newest runs/*/night-*.log until a line contains "text",
#   AFTER=15         then wait that many seconds before pulling
set -euo pipefail

DELAY="${DELAY:-10800}"
AFTER="${AFTER:-15}"
WAIT_FOR="${WAIT_FOR:-}"
mkdir -p runs

# Build the pattern from pieces so this script's own argv never contains it: pkill -f would match the script.
target_pattern="src/cli.ts nigh[t]"

newest_log() {
  ls -t runs/*/night-*.log 2>/dev/null | head -n 1 || true
}

wait_for_line() {
  until grep -qF -- "${WAIT_FOR}" "$(newest_log)" 2>/dev/null; do
    sleep 2
  done
}

if [ -n "${WAIT_FOR}" ]; then
  wait_for_line
  sleep "${AFTER}"
  note="plug pulled after \"${WAIT_FOR}\""
else
  sleep "${DELAY}"
  note="plug pulled after ${DELAY}s"
fi

pkill -KILL -f "${target_pattern}" || true
printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${note}" >> runs/plug.log
