#!/usr/bin/env bash
# The scheduled plug pull: after DELAY seconds, kill the running night. The service manager restarts it.
set -euo pipefail

DELAY="${DELAY:-10800}"
mkdir -p runs

sleep "${DELAY}"
pkill -KILL -f "src/cli.ts night" || true
printf '%s plug pulled after %ss\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${DELAY}" >> runs/plug.log
