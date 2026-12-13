const { test, after, before } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const {
  LiteStore,
} = require('../../apps/backend/dist/libraries/nestjs-libraries/src/lite/store');
const {
  LiteCache,
} = require('../../apps/backend/dist/libraries/nestjs-libraries/src/lite/cache');
const runtime = require('../../apps/backend/dist/libraries/nestjs-libraries/src/lite/runtime');
const workflows = require('../../apps/backend/dist/libraries/nestjs-libraries/src/lite/workflows');

const url = process.env.POSTIZ_TEST_DATABASE_URL;
if (!url || new URL(url).pathname !== '/queue_test')
  throw Error('Use an isolated queue_test database');
const cache = new LiteCache(url);
const store = new LiteStore(cache.db, url, 'test-only');
const tasks = new Map();
const secret = randomUUID();
const { readSecret } = runtime.proxyActivities({
  startToCloseTimeout: 1000,
  retry: { maximumAttempts: 1 },
});
let entered;
const sleeping = new Promise((resolve) => {
  entered = resolve;
});
async function batch() {
  const values = [];
  runtime.setHandler('email', (value) => values.push(value));
  await runtime.condition(() => values.length > 0);
  entered();
  await runtime.sleep(700);
  return values;
}
async function rollover(stage) {
  if (!stage) return runtime.continueAsNew(1);
  return stage;
}
async function probe() {
  const value = await readSecret();
  await runtime.sleep(50);
  return value;
}
const interrupted = randomUUID();
const delayed = randomUUID();
const recovered = [];

async function schedule(postId, due) {
  await cache.db.query(
    `INSERT INTO "Post" (id, "organizationId", state, "publishDate")
     VALUES ($1,'org','QUEUE',$2)
     ON CONFLICT (id) DO UPDATE SET "publishDate"=excluded."publishDate"`,
    [postId, new Date(due).toISOString()]
  );
}

async function checkWaiting(id, due) {
  const {
    rows: [job],
  } = await cache.db.query(
    `SELECT status, delay_until_epoch_ms,
      (SELECT count(*) FROM dbos.operation_outputs WHERE workflow_uuid=r.run) AS steps
      FROM postiz_lite.runs r JOIN dbos.workflow_status ON workflow_uuid=r.run
      WHERE r.id=$1`,
    [id]
  );
  assert.equal(job.status, 'DELAYED');
  assert.equal(Number(job.delay_until_epoch_ms), due);
  assert.equal(Number(job.steps), 0);
  assert.equal((await store.handle(id).describe()).status.name, 'RUNNING');
}
const afterRestart = Date.now() + 3600000;

before(async () => {
  const { spawnSync } = require('node:child_process');
  await cache.db.query(`CREATE TABLE IF NOT EXISTS "Post" (
    id text PRIMARY KEY, "organizationId" text, state text,
    "publishDate" timestamp(3), "deletedAt" timestamp(3)
  )`);
  await schedule(delayed, afterRestart);
  const child = spawnSync(
    process.execPath,
    [require.resolve('./lite-crash.cjs'), interrupted, delayed],
    { timeout: 20000, encoding: 'utf8' }
  );
  assert.equal(child.status, 75, child.stderr);
  tasks.set('postSocialPending', async () => recovered.push('resent'));
  tasks.set('changeState', async (_, state) => recovered.push(state));
  tasks.set('inAppNotification', async () => {});
  tasks.set('getPostsList', async () => recovered.push('reread-list'));
  tasks.set('getPost', async () => recovered.push('reread'));
  await cache.init();
  await store.launch(tasks, { ...workflows, batch, probe, rollover });
});
after(async () => {
  await store.close();
  await cache.close();
});

test(
  'restart resumes the real post workflow without resending an uncertain publish',
  { timeout: 20000 },
  async () => {
    await store.handle(interrupted).result();
    assert.deepEqual(recovered, ['ERROR']);
  }
);

test('a delayed job survives a worker restart without starting', async () => {
  await checkWaiting(delayed, afterRestart);
  await store.terminateWorkflow(delayed);
});

test(
  'a producer can submit, await and cancel without owning the scheduler',
  { timeout: 20000 },
  async () => {
    const producer = new LiteStore(cache.db, url, 'test-only');
    await producer.connectProducer({ ...workflows, probe });
    try {
      tasks.set('readSecret', async () => secret);
      const handle = await producer.start('probe', {
        workflowId: randomUUID(),
      });
      assert.equal(await handle.result(), secret);
      const postId = randomUUID();
      await schedule(postId, afterRestart);
      const delayed = await producer.start('postWorkflowV112', {
        workflowId: randomUUID(),
        args: [{ postId, organizationId: 'org' }],
      });
      await delayed.terminate();
      assert.equal(
        (await store.handle(delayed.workflowId).describe()).status.name,
        'TERMINATED'
      );
      const { rows } = await cache.db.query(
        'SELECT status FROM dbos.workflow_status WHERE workflow_uuid=$1',
        [delayed.run]
      );
      assert.equal(rows[0].status, 'CANCELLED');
    } finally {
      await producer.close();
    }
  }
);

test('atomic cache leases, expiration and ordered upload sessions', async () => {
  const key = randomUUID();
  const winners = await Promise.all(
    Array.from({ length: 12 }, () => cache.set(key, 'yes', 'EX', 60, 'NX'))
  );
  assert.equal(winners.filter(Boolean).length, 1);
  assert.equal(await cache.get(key), 'yes');
  await cache.expire(key, 0);
  assert.equal(await cache.get(key), null);
  assert.equal(await cache.set(key, 'new', 'EX', 10, 'NX'), 'OK');
  assert.equal(await cache.del(key), 1);
  await cache.rpush(key, 'a');
  await cache.rpush(key, 'b');
  assert.deepEqual(await cache.lrange(key, 0, -1), ['a', 'b']);
});

test(
  'DBOS encrypts activity outputs, inputs and results',
  { timeout: 20000 },
  async () => {
    tasks.set('readSecret', async () => secret);
    const handle = await store.start('probe', {
      workflowId: randomUUID(),
      args: [secret],
    });
    assert.equal(await handle.result(), secret);
    assert.equal((await handle.describe()).status.name, 'COMPLETED');
    for (const table of [
      'workflow_input',
      'operation_outputs',
      'workflow_status',
    ]) {
      const { rows } = await cache.db.query(
        'SELECT * FROM dbos.' + table + ' WHERE workflow_uuid=$1',
        [handle.run]
      );
      assert.ok(rows.length);
      assert.ok(!JSON.stringify(rows).includes(secret));
    }
  }
);

test(
  'concurrent signals share a run, including messages during a sleep',
  { timeout: 20000 },
  async () => {
    const id = randomUUID();
    const send = (value) =>
      store.start('batch', {
        workflowId: id,
        signal: 'email',
        signalArgs: [value],
      });
    const [a, b] = await Promise.all([send('a'), send('b')]);
    assert.equal(a.run, b.run);
    await sleeping;
    const c = await send('c');
    assert.equal(a.run, c.run);
    assert.deepEqual((await a.result()).sort(), ['a', 'b', 'c']);
  }
);

test(
  'scheduled post can be listed, replaced and cancelled',
  { timeout: 20000 },
  async () => {
    const postId = randomUUID();
    const options = {
      workflowId: 'post_' + postId,
      args: [{ postId, organizationId: 'org', taskQueue: 'test' }],
    };
    const due = Date.now() + 2400;
    await schedule(postId, due);
    let reads = 0;
    tasks.set('getPost', async () => {
      reads++;
    });
    const handle = await store.start('postWorkflowV112', options);
    await checkWaiting(options.workflowId, due);
    const list = [];
    for await (const job of store.list({
      query: 'postId="' + postId + '" AND ExecutionStatus="Running"',
    }))
      list.push(job.workflowId);
    assert.deepEqual(list, [options.workflowId]);
    await schedule(postId, due + 500);
    const next = await store.start('postWorkflowV112', {
      ...options,
      workflowIdConflictPolicy: 'TERMINATE_EXISTING',
    });
    assert.notEqual(handle.run, next.run);
    await checkWaiting(options.workflowId, due + 500);
    await next.terminate();
    assert.equal((await next.describe()).status.name, 'TERMINATED');
    await wait(4200);
    assert.equal(reads, 0);
    const { rows } = await cache.db.query(
      'SELECT status FROM dbos.workflow_status WHERE workflow_uuid=ANY($1)',
      [[handle.run, next.run]]
    );
    assert.deepEqual(
      rows.map((r) => r.status),
      ['CANCELLED', 'CANCELLED']
    );
  }
);

test(
  'real scheduled workflow waits until due and publishes once',
  { timeout: 20000 },
  async () => {
    const postId = randomUUID();
    const post = {
      id: postId,
      organizationId: 'org',
      state: 'QUEUE',
      settings: '{}',
      integration: {
        id: 'channel',
        providerIdentifier: 'test',
        organizationId: 'org',
      },
    };
    const due = Date.now() + 1800;
    await schedule(postId, due);
    const calls = [];
    tasks.set('getPost', async () => {
      calls.push(Date.now());
      return { ...post, publishDate: new Date(due) };
    });
    tasks.set('getPostsList', async () => [post]);
    tasks.set('postSocialPending', async () => {
      calls.push(Date.now());
      return [{ postId: 'remote-id', status: 'success' }];
    });
    tasks.set('updatePost', async () => calls.push('update'));
    tasks.set('sendWebhooks', async () => {});
    tasks.set('internalPlugs', async () => []);
    tasks.set('globalPlugs', async () => []);
    const handle = await store.start('postWorkflowV112', {
      workflowId: 'post_' + postId,
      args: [{ postId, organizationId: 'org', taskQueue: 'test' }],
    });
    await checkWaiting(handle.workflowId, due);
    await handle.result();
    assert.ok(calls[0] >= due);
    assert.ok(calls[1] >= due);
    console.log('Mock publication lag (ms)', calls[1] - due);
    assert.deepEqual(calls.slice(2), ['update']);
  }
);

test(
  'continue-as-new creates one successor for a stable logical ID',
  { timeout: 20000 },
  async () => {
    const workflowId = randomUUID();
    const first = await store.start('rollover', { workflowId });
    for (let i = 0; i < 100; i++) {
      const {
        rows: [current],
      } = await cache.db.query('SELECT run FROM postiz_lite.runs WHERE id=$1', [
        workflowId,
      ]);
      if (current.run !== first.run) {
        assert.equal(await store.handle(workflowId).result(), 1);
        return;
      }
      await wait(100);
    }
    assert.fail('No successor');
  }
);

test(
  'repeat posts bypass the original future date',
  { timeout: 20000 },
  async () => {
    const postId = randomUUID();
    await schedule(postId, Date.now() + 3600000);
    let reads = 0;
    tasks.set('getPost', async () => {
      reads++;
      return null;
    });
    const handle = await store.start('postWorkflowV112', {
      workflowId: 'repeat_' + postId,
      args: [
        { postId, organizationId: 'org', taskQueue: 'test', postNow: true },
      ],
    });
    await handle.result();
    assert.equal(reads, 1);
  }
);

test(
  'a removed post is checked again at dispatch and never sent',
  { timeout: 20000 },
  async () => {
    const postId = randomUUID();
    const due = Date.now() + 1500;
    await schedule(postId, due);
    const calls = [];
    tasks.set('getPost', async (org, id) => {
      const { rows } = await cache.db.query(
        'SELECT id FROM "Post" WHERE id=$1 AND "organizationId"=$2 AND "deletedAt" IS NULL',
        [id, org]
      );
      calls.push('lookup');
      return rows[0];
    });
    tasks.set('changeState', async (_, state) => calls.push(state));
    tasks.set('postSocialPending', async () => calls.push('sent'));
    const handle = await store.start('postWorkflowV112', {
      workflowId: 'post_' + postId,
      args: [{ postId, organizationId: 'org', taskQueue: 'test' }],
    });
    await checkWaiting(handle.workflowId, due);
    await cache.db.query('UPDATE "Post" SET "deletedAt"=now() WHERE id=$1', [
      postId,
    ]);
    await handle.result();
    assert.deepEqual(calls, ['lookup', 'ERROR']);
  }
);

test(
  'the workflow still waits for a later date returned by the activity',
  { timeout: 20000 },
  async () => {
    const postId = randomUUID();
    await schedule(postId, Date.now() - 5000);
    let due;
    let checked;
    tasks.set('getPost', async () => {
      due = Date.now() + 1400;
      return { id: postId, state: 'QUEUE', publishDate: new Date(due) };
    });
    tasks.set('getPostsList', async () => {
      checked = Date.now();
      return [];
    });
    tasks.set('changeState', async () => {});
    const handle = await store.start('postWorkflowV112', {
      workflowId: 'post_' + postId,
      args: [{ postId, organizationId: 'org', taskQueue: 'test' }],
    });
    await handle.result();
    assert.ok(checked >= due);
  }
);

test(
  'PostgreSQL wakes the idle dispatcher before its fallback check',
  { timeout: 20000 },
  async (t) => {
    const { DBOS } = require('@dbos-inc/dbos-sdk');
    const deactivate = DBOS.deactivateEventReceivers.bind(DBOS);
    const paused = Promise.withResolvers();
    t.mock.method(DBOS, 'deactivateEventReceivers', async () => {
      await deactivate();
      paused.resolve();
    });
    const enqueue = () => store.start('probe', { workflowId: randomUUID() });
    tasks.set('readSecret', async () => secret);
    await (await enqueue()).result();
    await paused.promise;
    const started = Date.now();
    const notified = new Promise((resolve) =>
      store.owner.once('notification', resolve)
    );
    const handle = await enqueue();
    assert.equal((await notified).channel, 'postiz_lite_ready');
    assert.equal(await handle.result(), secret);
    assert.ok(
      Date.now() - started < 4500,
      'expected a notification wake before the five-second safety check'
    );
  }
);
