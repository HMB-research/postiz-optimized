#!/bin/bash
set -euo pipefail
cd /app
[[ ${POSTIZ_SCHEDULER:-} == dbos ]] || exit 1
idle=${POSTIZ_IDLE_SECONDS:-0}
if [[ ! $idle =~ ^[0-9]+$ ]] || (( idle > 86400 )); then
  echo "POSTIZ_IDLE_SECONDS must be an integer from 0 to 86400" >&2
  exit 1
fi
# Fail before Prisma sync if a standard Postiz database was attached.
node /app/lite.cjs
./node_modules/.bin/prisma db push
if (( idle > 0 )); then
  export NODE_COMPILE_CACHE="${NODE_COMPILE_CACHE:-/tmp/postiz-compile-cache}"
  exec postiz-gateway
fi
postiz-gateway &
gateway=$!
cd /app/apps/backend
node --optimize-for-size dist/apps/backend/src/main.js &
backend=$!
shutdown() {
  trap - EXIT INT TERM
  kill -TERM "$gateway" "$backend" 2>/dev/null || true
  wait || true
}
trap shutdown EXIT
trap 'exit 0' TERM INT
wait -n
exit 1
