#!/bin/sh
# Read-only readiness checks for the four-service stack.
set -eu
cd "$(dirname "$0")"

docker compose exec -T postiz node <<'JS'
const assert = require('node:assert/strict');

async function check(port, path) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(res.status, 200, `${path} returned HTTP ${res.status}`);
  return res;
}

(async () => {
  const frontend = await check(5000, '/auth');
  assert.match(frontend.headers.get('content-type') || '', /text\/html/);
  await frontend.body.cancel();
  const api = await check(5000, '/api/auth/can-register');
  assert.equal(typeof (await api.json()).register, 'boolean');
  const worker = await check(3002, '/health/status');
  assert.equal((await worker.json()).status, 'ok');
  console.log('Frontend, API and orchestrator are ready.');
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
JS

attributes=$(docker compose exec -T temporal temporal operator search-attribute list \
  --namespace default --address temporal:7233)
for field in postId organizationId; do
  if ! printf '%s\n' "$attributes" | grep -Eq "^[[:space:]]*$field[[:space:]]+Text([[:space:]]|$)"; then
    echo "Missing Temporal Text field $field" >&2
    exit 1
  fi
done
echo 'Temporal search attributes are ready.'
