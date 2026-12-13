#!/bin/bash
# Run once per Lite image. Each run uses a private, disposable PostgreSQL instance.
set -euo pipefail
image=${1:?Pass a locally built Lite image}
export POSTGRES_PASSWORD=$(openssl rand -hex 32)
db=$(docker run --rm -d -e POSTGRES_PASSWORD -e POSTGRES_DB=backlog \
  postgres:17-alpine -c shared_preload_libraries=pg_stat_statements)
trap 'docker stop "$db" >/dev/null' EXIT
for attempt in {1..30}; do
  if docker exec "$db" pg_isready -q -h 127.0.0.1 -U postgres; then break; fi
  sleep 1
done
docker run --rm -i --network "container:$db" -e POSTGRES_PASSWORD \
  "$image" node --optimize-for-size --expose-gc - <<'JS'
const { LiteStore } = require('./apps/backend/dist/libraries/nestjs-libraries/src/lite/store');
const { Pool } = require('pg');
const { setTimeout: wait } = require('node:timers/promises');
const { randomUUID } = require('node:crypto');
const url = 'postgresql://postgres:' + process.env.POSTGRES_PASSWORD + '@127.0.0.1/backlog';
const db = new Pool({ connectionString: url, max: 4 });
const store = new LiteStore(db, url, 'isolated-fixture');
const due = new Date(Date.now() + 86400000);
const count = 500;

async function heap() {
  global.gc();
  await wait(100);
  global.gc();
  return Math.round(process.memoryUsage().heapUsed / 104857.6) / 10;
}
async function reads() {
  const { rows } = await db.query(`SELECT coalesce(sum(calls),0) AS n
    FROM pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname='backlog')
    AND (query LIKE 'SELECT status FROM %workflow_status%'
      OR query LIKE 'SELECT topic FROM %notifications%')`);
  return Number(rows[0].n);
}
async function run() {
  await db.query(`CREATE EXTENSION pg_stat_statements;
    CREATE TABLE "Post" (id text PRIMARY KEY, "organizationId" text,
      "publishDate" timestamp(3), state text, "deletedAt" timestamp(3))`);
  const getPost = async (organizationId, id) => ({
    id, organizationId, state: 'QUEUE', settings: '{}', publishDate: due,
    integration: { providerIdentifier: 'test', id: 'local', organizationId },
  });
  await store.launch(new Map([['getPost', getPost]]));
  const before = await heap();
  for (let n = 0; n < count; n += 8) {
    await Promise.all(Array.from({ length: Math.min(count - n, 8) }, async () => {
      const postId = randomUUID();
      await db.query(`INSERT INTO "Post" VALUES ($1,'org',$2,'QUEUE',NULL)`, [postId, due.toISOString()]);
      await store.start('postWorkflowV112', {
        workflowId: postId, args: [{ postId, organizationId: 'org', taskQueue: 'test' }],
      });
    }));
  }
  for (let i = 0; i < 90; i++) {
    const { rows: [jobs] } = await db.query(`SELECT
      (SELECT count(*) FROM dbos.workflow_status WHERE status='DELAYED') AS delayed,
      (SELECT count(*) FROM dbos.operation_outputs WHERE function_name='DBOS.sleep') AS sleeping`);
    if (+jobs.delayed === count || +jobs.sleeping === count) {
      await wait(1500);
      const after = await heap();
      const start = await reads();
      await wait(30000);
      console.log('delayed,sleeping,heap_before_mib,heap_after_mib,poll_reads_30s');
      console.log([jobs.delayed, jobs.sleeping, before, after, await reads() - start].join(','));
      return;
    }
    await wait(500);
  }
  throw Error('Backlog failed to settle');
}
run().then(() => process.exit(0)).catch(err => {
  console.error(err.message);
  process.exit(1);
});
JS
