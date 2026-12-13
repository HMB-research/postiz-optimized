#!/bin/bash
# Docker init reaps grandchildren. Restart the container if any server exits.
set -euo pipefail
cd /app
if [[ -n ${POSTIZ_IDLE_SECONDS:-} ]] && {
    ! [[ $POSTIZ_IDLE_SECONDS =~ ^[1-9][0-9]{0,4}$ ]] ||
    (( POSTIZ_IDLE_SECONDS < 15 || POSTIZ_IDLE_SECONDS > 86400 ))
}; then
  echo 'POSTIZ_IDLE_SECONDS must be an integer from 15 to 86400' >&2
  exit 1
fi
./node_modules/.bin/prisma db push
sed -e 's/^worker_processes[[:space:]]*auto;/worker_processes 1;/' \
    -e 's|http://localhost:|http://127.0.0.1:|g' /etc/nginx/nginx.conf >/run/postiz-nginx.conf

children=()
groups=()
shutdown() {
  trap - EXIT INT TERM
  if (("${#children[@]}")); then
    kill -TERM "${children[@]}" 2>/dev/null || true
  fi
  for group in "${groups[@]}"; do
    kill -TERM -- "-$group" 2>/dev/null || true
  done
  wait || true
}
trap shutdown EXIT
trap 'exit 0' TERM INT
nginx -c /run/postiz-nginx.conf -g 'daemon off;' &
children+=("$!")

backend=(node --experimental-require-module dist/apps/backend/src/main.js)
if [[ -n ${POSTIZ_IDLE_SECONDS:-} ]]; then
  (cd apps/frontend && exec setsid postiz-dispatch standby 4200 node --optimize-for-size /app/standby.cjs) &
  groups+=("$!")
  backend=(node --optimize-for-size --experimental-require-module dist/apps/backend/src/main.js)
else
  (cd apps/frontend && exec node ../../node_modules/next/dist/bin/next start -p 4200) &
  children+=("$!")
fi
if [[ -n ${POSTIZ_IDLE_SECONDS:-} && ${POSTIZ_SCHEDULER:-temporal} == postgres ]]; then
  (cd apps/backend && export QUEUE_DATABASE_URL="${DATABASE_URL%\?connection_limit=*}" &&
    exec setsid postiz-dispatch standby 3000 "${backend[@]}") &
  groups+=("$!")
else
  (cd apps/backend && exec "${backend[@]}") &
  children+=("$!")
fi
if [[ ${POSTIZ_SCHEDULER:-temporal} == temporal && ${POSTIZ_EMBED_WORKER:-false} != true ]]; then
  (cd apps/orchestrator && exec node --experimental-require-module dist/apps/orchestrator/src/main.js) &
  children+=("$!")
fi
wait -n
exit 1
