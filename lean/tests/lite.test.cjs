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
const recovered = [];
before(async () => {
  const { spawnSync } = require('node:child_process');
  const child = spawnSync(
    process.execPath,
    [require.resolve('./lite-crash.cjs'), interrupted],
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
    const post = {
      id: postId,
      organizationId: 'org',
      state: 'QUEUE',
      settings: '{}',
      publishDate: new Date(Date.now() + 3000),
      integration: {
        providerIdentifier: 'test',
        organizationId: 'org',
        id: 'channel',
      },
    };
    let reads = 0;
    tasks.set('getPost', async () => {
      reads++;
      return post;
    });
    const handle = await store.start('postWorkflowV112', options);
    for (let i = 0; i < 100 && !reads; i++) await wait(100);
    assert.equal(reads, 1);
    const list = [];
    for await (const job of store.list({
      query: 'postId="' + postId + '" AND ExecutionStatus="Running"',
    }))
      list.push(job.workflowId);
    assert.deepEqual(list, [options.workflowId]);
    const next = await store.start('postWorkflowV112', {
      ...options,
      workflowIdConflictPolicy: 'TERMINATE_EXISTING',
    });
    assert.notEqual(handle.run, next.run);
    await next.terminate();
    assert.equal((await next.describe()).status.name, 'TERMINATED');
    await wait(3200);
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
    let due;
    const calls = [];
    tasks.set('getPost', async () => {
      due = Date.now() + 1400;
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
    await handle.result();
    assert.ok(calls[0] >= due);
    assert.deepEqual(calls.slice(1), ['update']);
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
