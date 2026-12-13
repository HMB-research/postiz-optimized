#!/bin/bash
# Benchmark one disposable source deployment without sending any posts.
set -euo pipefail
cd "$(dirname "$0")"
out=${1:-standby-$(date -u +%Y%m%d-%H%M%S)}
mkdir "$out"
url=http://$(docker compose port postiz 5000)
./check.sh
idle=$(docker compose exec -T postiz printenv POSTIZ_IDLE_SECONDS)
sleep "$((idle > 45 ? idle + 15 : 60))"
./measure.py >"$out/idle.csv"

echo 'pass,path,status,seconds' >"$out/latency.csv"
for pass in 1 2; do
  for path in /auth /api/auth/can-register; do
    curl -fsS --max-time 30 -o /dev/null -w "$pass,$path,%{http_code},%{time_total}\n" \
      "$url$path" >>"$out/latency.csv"
  done
done
for path in integrations mcp .well-known/oauth-authorization-server/mcp-oauth-dynamic; do
  status=$(curl -sS --max-time 30 -o /dev/null -w '%{http_code}' "$url/api/$path")
  expected=200
  if [[ $path = mcp ]]; then expected=401; fi
  if [[ $status != "$expected" ]]; then
    echo "$path returned $status" >&2
    exit 1
  fi
done

# Keep the processes active across the five Docker samples.
(
  for sample in 1 2 3 4 5; do
    curl -fsS --max-time 10 -o /dev/null "$url/auth"
    curl -fsS --max-time 10 -o /dev/null "$url/api/auth/can-register"
    sleep 10
  done
) &
requests=$!
./measure.py >"$out/awake.csv"
wait "$requests"
echo "Saved measurements in $out"
