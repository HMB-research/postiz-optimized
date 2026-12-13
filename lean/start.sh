#!/bin/bash
# Docker init reaps grandchildren. Restart the container if any server exits.
set -euo pipefail
cd /app
./node_modules/.bin/prisma db push --skip-generate --schema libraries/nestjs-libraries/src/database/prisma/schema.prisma
sed 's/^worker_processes[[:space:]]*auto;/worker_processes 1;/' /etc/nginx/nginx.conf >/run/postiz-nginx.conf

children=()
shutdown() {
  trap - EXIT INT TERM
  if (("${#children[@]}")); then
    kill -TERM "${children[@]}" 2>/dev/null || true
    wait || true
  fi
}
trap shutdown EXIT
trap 'exit 0' TERM INT
nginx -c /run/postiz-nginx.conf -g 'daemon off;' &
children+=("$!")
(cd apps/frontend && exec node ../../node_modules/next/dist/bin/next start -p 4200) &
children+=("$!")
(cd apps/backend && exec node --experimental-require-module dist/apps/backend/src/main.js) &
children+=("$!")
if [[ ${POSTIZ_SCHEDULER:-temporal} == temporal ]]; then
  (cd apps/orchestrator && exec node --experimental-require-module dist/apps/orchestrator/src/main.js) &
  children+=("$!")
fi
wait -n
exit 1
