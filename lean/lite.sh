#!/bin/bash
set -euo pipefail
cd /app
[[ ${POSTIZ_SCHEDULER:-} == dbos && -z ${POSTIZ_IDLE_SECONDS:-} ]] || exit 1
# Fail before Prisma sync if a standard Postiz database was attached.
node /app/lite.cjs
./node_modules/.bin/prisma db push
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
