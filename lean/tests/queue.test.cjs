const { test, after, before } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const {
  JobStore,
} = require('../../apps/backend/dist/libraries/nestjs-libraries/src/queue/store');
const {
  Execution,
} = require('../../apps/backend/dist/libraries/nestjs-libraries/src/queue/runtime');
const workflows = require('../../apps/backend/dist/libraries/nestjs-libraries/src/queue/workflows');

const url = process.env.POSTIZ_TEST_DATABASE_URL;
if (!url || new URL(url).pathname !== '/queue_test')
  throw Error('Use an isolated queue_test database');
const store = new JobStore(url, 'test-only');
before(() => store.init());
after(() => store.db.end());

async function turn(id, tasks) {
  const job = await store.lookup(id);
  if (job.status === 'RUNNING') {
    await new Execution(store, job, new Map(Object.entries(tasks))).run(
      workflows[job.kind]
    );
  }
  return store.lookup(id);
}

function fixture() {
  const id = randomUUID();
  const post = {
    id,
    organizationId: 'org',
    state: 'QUEUE',
    publishDate: new Date(Date.now() + 3600000),
    settings: '{}',
    integration: {
      providerIdentifier: 'test',
      organizationId: 'org',
      id: 'channel',
    },
  };
  const opts = {
    workflowId: 'post_' + id,
    args: [{ postId: id, organizationId: 'org', taskQueue: 'test' }],
  };
  const calls = [];
  const tasks = {
    getPost: async () => {
      calls.push('get');
      return post;
    },
    getPostsList: async () => [post],
    postSocialPending: async () => {
      calls.push('send');
      return [{ postId: 'remote-id', status: 'success' }];
    },
    updatePost: async () => calls.push('update'),
    inAppNotification: async () => {},
    changeState: async (_, state) => calls.push(state),
    sendWebhooks: async () => {},
    internalPlugs: async () => [],
    globalPlugs: async () => [],
  };
  return { id, post, opts, calls, tasks };
}

test('replay after a durable timer publishes once and can be found by postId', async () => {
  const { opts, id, tasks, calls } = fixture();
  await store.start('postWorkflowV112', opts);
  const sleeping = await turn(opts.workflowId, tasks);
  assert.equal(sleeping.history.length, 2);
  assert.ok(sleeping.due > new Date());
  assert.deepEqual(calls, ['get']);
  const matches = [];
  for await (const job of store.list({
    query: 'postId="' + id + '" AND ExecutionStatus="Running"',
  }))
    matches.push(job.workflowId);
  assert.deepEqual(matches, [opts.workflowId]);
  const done = await turn(opts.workflowId, tasks);
  assert.equal(done.status, 'COMPLETED', done.error);
  assert.deepEqual(calls, ['get', 'send', 'update']);
  assert.deepEqual(done.history, []);
});

test('replacing or cancelling a job fences stale turns', async () => {
  const { opts, tasks, calls } = fixture();
  await store.start('postWorkflowV112', opts);
  const old = await turn(opts.workflowId, tasks);
  const handle = await store.start('postWorkflowV112', {
    ...opts,
    workflowIdConflictPolicy: 'TERMINATE_EXISTING',
  });
  const replacement = await store.lookup(opts.workflowId);
  assert.notEqual(old.run, replacement.run);
  await new Execution(store, old, new Map(Object.entries(tasks))).run(
    workflows.postWorkflowV112
  );
  await handle.terminate();
  assert.equal((await handle.describe()).status.name, 'TERMINATED');
  assert.deepEqual(calls, ['get']);
});

test('a crash after starting a publish is reported as uncertain without retrying', async () => {
  const { opts, tasks, calls } = fixture();
  await store.start('postWorkflowV112', opts);
  const job = await turn(opts.workflowId, tasks);
  // Simulate process loss after getPostsList and before a provider response.
  const history = job.history.slice(0, 1);
  for (const entry of [
    { name: 'sleep', signals: [] },
    { name: 'getPostsList', value: await tasks.getPostsList() },
    { name: 'postSocialPending', pending: 'activity', attempt: 1 },
  ]) {
    history.push(
      store.encode(job.run, history.length, { ...entry, time: Date.now() })
    );
  }
  await store.db.query('UPDATE postiz_queue.jobs SET history=$2 WHERE run=$1', [
    job.run,
    history,
  ]);
  const done = await turn(opts.workflowId, tasks);
  assert.equal(done.status, 'COMPLETED', done.error);
  assert.deepEqual(calls, ['get', 'ERROR']);
});

test('digest signals arriving during sleep are batched once and do not wake early', async () => {
  const workflowId = randomUUID();
  const messages = [];
  const add = (message) =>
    store.start('digestEmailWorkflowV2', {
      workflowId,
      args: [{ organizationId: 'org' }],
      signal: 'email',
      signalArgs: [[{ type: 'info', message }]],
    });
  const tasks = {
    getUserOrgs: async () => ({
      users: [{ user: { id: 'u', email: 'u@example.com' } }],
    }),
    claimReviewAskEmail: async () => '',
    sendEmailAsync: async (_, __, html) => messages.push(html),
  };
  await add('first');
  const job = await turn(workflowId, tasks);
  await add('second');
  assert.deepEqual((await store.lookup(workflowId)).due, job.due);
  await turn(workflowId, tasks);
  const waiting = await turn(workflowId, tasks);
  assert.equal(waiting.due, null);
  assert.deepEqual(messages, ['first<br/>second']);
  await add('third');
  assert.ok((await store.lookup(workflowId)).due);
});

test('an accepted pending post resumes polling without resending the post', async () => {
  const { opts, tasks, calls } = fixture();
  tasks.postSocialPending = async () => {
    calls.push('send');
    return [{ status: 'pending', pendingData: {} }];
  };
  let polls = 0;
  tasks.checkPostStatus = async () =>
    ++polls === 1
      ? { status: 'pending', pendingData: {} }
      : { status: 'completed', postId: 'remote' };
  await store.start('postWorkflowV112', opts);
  await turn(opts.workflowId, tasks);
  await turn(opts.workflowId, tasks);
  const done = await turn(opts.workflowId, tasks);
  assert.equal(done.status, 'COMPLETED', done.error);
  assert.equal(polls, 2);
  assert.deepEqual(calls, ['get', 'send', 'update']);
});

test(
  'Rust worker wakes on enqueue and a future timer, and only one dispatcher can claim',
  { skip: !process.env.POSTIZ_DISPATCH_BIN, timeout: 15000 },
  async (t) => {
    const { spawn } = require('node:child_process');
    const { once } = require('node:events');
    const { createInterface } = require('node:readline');
    const run = () =>
      spawn(process.env.POSTIZ_DISPATCH_BIN, [], {
        env: { QUEUE_DATABASE_URL: url },
      });
    // Only test against a private, disposable database (guarded at the top).
    await store.db.query('TRUNCATE postiz_queue.jobs');
    const worker = run();
    t.after(() => worker.kill());
    const lines = createInterface({ input: worker.stdout })[
      Symbol.asyncIterator
    ]();
    assert.equal((await lines.next()).value, 'ready');
    const other = run();
    t.after(() => other.kill());
    assert.equal((await once(other, 'exit'))[0], 1);
    const id = randomUUID();
    await store.start('processMediaWorkflow', {
      workflowId: id,
      args: [{ mediaId: 'mock' }],
    });
    const runId = (await lines.next()).value;
    assert.equal(runId, (await store.lookup(id)).run);
    const tasks = {
      submitMediaProcessing: async () => 'job',
      checkMediaProcessing: async () => true,
    };
    const timer = await turn(id, tasks);
    assert.ok(timer.due > new Date());
    worker.stdin.write(runId + '\n');
    assert.equal((await lines.next()).value, runId);
    assert.ok(Date.now() >= timer.due.getTime() - 10);
    assert.equal((await turn(id, tasks)).status, 'COMPLETED');
    worker.stdin.write(runId + '\n');
  }
);

test('cancelled parents cannot enqueue children and replay does not replace them', async () => {
  const { opts } = fixture();
  const child = { workflowId: randomUUID() };
  const handle = await store.start('postWorkflowV112', opts);
  const { run } = await store.lookup(opts.workflowId);
  await store.start('child', child, run);
  const original = await store.lookup(child.workflowId);
  await store.start('child', child, run);
  assert.equal((await store.lookup(child.workflowId)).run, original.run);
  await handle.terminate();
  const late = { workflowId: randomUUID() };
  assert.equal(await store.start('child', late, run), undefined);
  await assert.rejects(store.lookup(late.workflowId), /not found/);
});

test(
  'standby supervisor restarts the backend before a database deadline without HTTP traffic',
  {
    skip: !process.env.POSTIZ_DISPATCH_BIN,
    timeout: 15000,
  },
  async (t) => {
    const { spawn } = require('node:child_process');
    const { createInterface } = require('node:readline');
    await store.db.query('TRUNCATE postiz_queue.jobs');
    const job = randomUUID();
    await store.start('processMediaWorkflow', { workflowId: job });
    const scheduled = await store.db.query(
      "UPDATE postiz_queue.jobs SET due=now()+interval '13 seconds' WHERE id=$1 RETURNING due",
      [job]
    );
    const script =
      "console.log('started'); setTimeout(() => process.exit(75), 100)";
    const parent = spawn(
      process.env.POSTIZ_DISPATCH_BIN,
      ['standby', '0', process.execPath, '-e', script],
      {
        detached: true,
        env: { PATH: process.env.PATH, QUEUE_DATABASE_URL: url },
      }
    );
    t.after(() => {
      if (parent.exitCode === null) process.kill(-parent.pid, 'SIGTERM');
    });
    const lines = createInterface({ input: parent.stdout })[
      Symbol.asyncIterator
    ]();
    assert.equal((await lines.next()).value, 'started');
    assert.match((await lines.next()).value, /^Standby on port /);
    assert.equal((await lines.next()).value, 'started');
    const remaining = scheduled.rows[0].due.getTime() - Date.now();
    assert.ok(
      remaining > 0 && remaining <= 10100,
      'incorrect pre-wake interval'
    );
    await store.terminateWorkflow(job);
  }
);
