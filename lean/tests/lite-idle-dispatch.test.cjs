const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: settle } = require('node:timers/promises');
const { DBOS } = require('@dbos-inc/dbos-sdk');
const { Client } = require('pg');
const {
  SystemDatabase,
} = require('@dbos-inc/dbos-sdk/internal/system_database');
const {
  DynamicSchedulerLoop,
} = require('@dbos-inc/dbos-sdk/internal/scheduler/scheduler');
const {
  backgroundJobsLoop,
} = require('@dbos-inc/dbos-sdk/internal/workflow_management');
const {
  LiteStore,
} = require('../../apps/backend/dist/libraries/nestjs-libraries/src/lite/store');
const {
  LiteDispatch,
} = require('../../apps/backend/dist/libraries/nestjs-libraries/src/lite/dispatch');

async function config(t) {
  let settings;
  t.mock.method(Client.prototype, 'connect', async () => {});
  t.mock.method(Client.prototype, 'end', async () => {});
  t.mock.method(Client.prototype, 'query', async () => ({
    rows: [{ owned: true }],
  }));
  t.mock.method(DBOS, 'setConfig', (value) => {
    settings = value;
  });
  t.mock.method(DBOS, 'launch', async () => {});
  t.mock.method(DBOS, 'registerQueue', async () => {});
  t.mock.method(DBOS, 'shutdown', async () => {});
  t.mock.method(LiteDispatch.prototype, 'start', async () => {});
  t.mock.method(LiteDispatch.prototype, 'close', async () => {});
  const store = new LiteStore(
    { query: async () => ({ rows: [] }) },
    'postgresql://localhost/queue_test',
    'test-only'
  );
  await store.launch(new Map(), {});
  await store.close();
  assert.notEqual(settings.useListenNotify, false);
  return settings;
}

async function system(t, interval) {
  const client = new EventEmitter();
  client.query = async () => ({ rows: [] });
  client.release = () => {};
  let pending = false;
  const pool = {
    options: { max: 5 },
    connect: async () => client,
    query: async (sql) => {
      if (sql.startsWith('NOTIFY')) {
        client.emit('notification', {
          channel: 'dbos_notifications_channel',
          payload: 'dbos_listen_selftest',
        });
      }
      return { rows: pending ? [{ topic: 'wake' }] : [] };
    },
  };
  const db = new SystemDatabase(
    'postgresql://localhost/queue_test',
    { warn: assert.fail },
    {},
    5,
    pool,
    'dbos',
    true,
    undefined,
    interval
  );
  t.mock.method(db, 'verifyMigrations', async () => {});
  const flush = t.mock.method(db, 'flushNotifications');
  await db.init(false);
  t.after(() => db.destroy());
  return {
    db,
    client,
    flush,
    setPending: (value) => {
      pending = value;
    },
  };
}

test('Lite reduces actual SDK notifier wake-ups from 240 to 1 per minute', async (t) => {
  const settings = await config(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const baseline = await system(t, 250);
  const lite = await system(t, settings.notificationCoalesceMs);
  for (let elapsed = 0; elapsed < 60000; elapsed += 250) {
    t.mock.timers.tick(250);
    await settle();
  }
  assert.equal(baseline.flush.mock.callCount(), 240);
  assert.equal(lite.flush.mock.callCount(), 1);
  t.diagnostic('SDK notifier iterations/minute: baseline=240, Lite=1');
});

test('SQL-message recv wakes before the notifier and retains its missed-notification fallback', async (t) => {
  const settings = await config(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const m = await system(t, settings.notificationCoalesceMs);
  t.mock.method(
    m.db,
    'getOperationResultAndThrowIfCancelled',
    async () => null
  );
  const cancellation = t.mock.method(
    m.db,
    'checkIfCanceledLimited',
    async () => {}
  );
  t.mock.method(
    m.db,
    'durableSleepInternal',
    async () => Date.now() + 86400000
  );
  const consume = t.mock.method(m.db, 'recvConsume', async () => true);
  const receive = () => m.db.recv('run', 0, 1, 'wake', 86400);
  const notified = receive();
  await settle();
  m.setPending(true);
  m.client.emit('notification', {
    channel: 'dbos_notifications_channel',
    payload: 'run::wake',
  });
  assert.equal(await notified, true);
  assert.equal(m.flush.mock.callCount(), 0);
  m.setPending(false);
  const missed = receive();
  await settle();
  m.setPending(true);
  t.mock.timers.tick(9999);
  await settle();
  assert.equal(consume.mock.callCount(), 1);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(await missed, true);
  m.setPending(false);
  const cancelled = receive();
  await settle();
  const error = Error('cancelled');
  cancellation.mock.mockImplementation(async () => {
    throw error;
  });
  const rejected = assert.rejects(cancelled, error);
  t.mock.timers.tick(10000);
  await rejected;
  assert.equal(consume.mock.callCount(), 2);
});

test('Lite reduces actual SDK cron discovery after its startup fast-poll window', async (t) => {
  const settings = await config(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const counts = [0, 0];
  const loops = [30000, settings.schedulerPollingIntervalMs].map(
    (interval, index) => {
      const loop = new DynamicSchedulerLoop(
        {
          appName: 'postiz',
          listSchedules: async () => {
            counts[index]++;
            return [];
          },
        },
        {},
        { warn: assert.fail },
        interval,
        () => true
      );
      t.after(() => loop.destroy());
      return loop;
    }
  );
  await Promise.all(loops.map((loop) => loop.initialize()));
  for (let elapsed = 0; elapsed < 60000; elapsed += 1000) {
    t.mock.timers.tick(1000);
    await settle();
  }
  assert.equal(counts[0], counts[1]);
  counts.fill(0);
  for (let elapsed = 0; elapsed < 3600000; elapsed += 30000) {
    t.mock.timers.tick(30000);
    await settle();
  }
  assert.deepEqual(counts, [120, 1]);
  t.diagnostic(
    'SDK schedule discovery reads/hour after warm-up: baseline=120, Lite=1'
  );
});

test('SDK delayed promotion, deadline sweeps and lock renewal still run every second', async (t) => {
  await config(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const counts = { delayed: 0, deadlines: 0, renewals: 0 };
  const controller = new AbortController();
  const loop = backgroundJobsLoop(
    {
      backgroundJobLock: async (_, run) =>
        run(async () => {
          counts.renewals++;
        }),
      transitionDelayedWorkflows: async () => {
        counts.delayed++;
      },
      cancelTimedOutWorkflows: async () => {
        counts.deadlines++;
        return [];
      },
    },
    { warn: assert.fail },
    controller.signal
  );
  t.after(async () => {
    controller.abort();
    await loop;
  });
  await settle();
  for (let elapsed = 0; elapsed < 3000; elapsed += 1000) {
    t.mock.timers.tick(1000);
    await settle();
  }
  assert.deepEqual(counts, { delayed: 4, deadlines: 4, renewals: 3 });
});
