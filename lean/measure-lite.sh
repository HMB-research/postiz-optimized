#!/bin/bash
# Run immediately after a fresh Lite start, before any UI requests.
set -euo pipefail
cd "$(dirname "$0")"
out=${1:-lite-$(date -u +%Y%m%d-%H%M%S)}
mkdir "$out"
url=http://$(docker compose port postiz 5000)
curl -fsS --retry 20 --retry-delay 2 --retry-all-errors --max-time 10 -o /dev/null "$url/api/auth/can-register"
sleep 60
./measure.py >"$out/api.csv"
echo 'pass,path,status,seconds' >"$out/latency.csv"
for pass in 1 2; do
  for path in /auth /api/auth/can-register; do
    curl -fsS --max-time 30 -o /dev/null -w "$pass,$path,%{http_code},%{time_total}\n" \
      "$url$path" >>"$out/latency.csv"
  done
done
./check.sh
sleep 60
./measure.py >"$out/idle.csv"
for path in integrations mcp .well-known/oauth-authorization-server/mcp-oauth-dynamic; do
  status=$(curl -sS --max-time 30 -o /dev/null -w '%{http_code}' "$url/api/$path")
  expected=200
  if [[ $path = mcp ]]; then expected=401; fi
  if [[ $status != "$expected" ]]; then
    echo "$path returned $status" >&2
    exit 1
  fi
done
(
  for sample in 1 2 3 4 5; do
    curl -fsS --max-time 10 -o /dev/null "$url/auth"
    curl -fsS --max-time 10 -o /dev/null "$url/api/auth/can-register"
    sleep 10
  done
) &
requests=$!
./measure.py >"$out/active.csv"
wait "$requests"
echo "Saved measurements in $out"
