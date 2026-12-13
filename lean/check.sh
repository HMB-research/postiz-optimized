#!/bin/sh
# Read-only readiness checks for the active Compose project.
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
  if (['postgres', 'dbos'].includes(process.env.POSTIZ_SCHEDULER)) {
    const { Client } = require('pg');
    const db = new Client({connectionString: process.env.DATABASE_URL});
    await db.connect();
    try {
      const result = await db.query(
        "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=17310 AND objid=112 AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())"
      );
      assert.ok(result.rowCount, 'Dispatcher lock missing');
      if (process.env.POSTIZ_SCHEDULER === 'dbos') {
        if (process.env.RUN_CRON) {
          const jobs = await db.query(
            "SELECT id FROM postiz_lite.runs JOIN dbos.workflow_status ON run=workflow_uuid WHERE id=ANY($1) AND NOT cancelled AND status IN ('PENDING','ENQUEUED')",
            [['missing-post-workflow','automation-cleanup-workflow']]
          );
          assert.equal(jobs.rowCount, 2, 'DBOS maintenance jobs missing');
        }
        console.log('Frontend, API and DBOS are ready.');
      } else console.log('Frontend, API and PostgreSQL dispatcher are ready.');
    } finally {
      await db.end();
    }
    return;
  }
  const worker = await check(process.env.POSTIZ_EMBED_WORKER === 'true' ? 3000 : 3002, '/health/status');
  assert.equal((await worker.json()).status, 'ok');
  console.log('Frontend, API and orchestrator are ready.');
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
JS

if ! docker compose config --services | grep -qx temporal; then
  exit 0
fi
attributes=$(docker compose exec -T temporal temporal operator search-attribute list \
  --namespace default --address temporal:7233)
for field in postId organizationId; do
  if ! printf '%s\n' "$attributes" | grep -Eq "^[[:space:]]*$field[[:space:]]+Text([[:space:]]|$)"; then
    echo "Missing Temporal Text field $field" >&2
    exit 1
  fi
done
echo 'Temporal search attributes are ready.'
