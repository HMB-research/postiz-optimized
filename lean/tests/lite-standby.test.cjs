const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Pool } = require('pg');

const root = path.resolve(__dirname, '../..');
const backendDist = path.join(root, 'apps/backend/dist');

test('extractManifest parses Prisma DDL tables and columns accurately', () => {
  const { extractManifest } = require(path.join(root, 'lean/lite-schema.cjs'));
  const sample = `
-- CreateTable
CREATE TABLE "Organization" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "shortlink" "ShortLinkPreference" NOT NULL DEFAULT 'ASK',

    CONSTRAINT "Organization_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Post" (
    "id" TEXT NOT NULL,
    "publishDate" TIMESTAMP(3) NOT NULL
);
`;
  assert.deepEqual(extractManifest(sample), {
    Organization: ['id', 'name', 'shortlink'],
    Post: ['id', 'publishDate'],
  });
});

test('getSharp loads sharp lazily and disables libvips cache and thread fan-out', () => {
  const { getSharp } = require(
    path.join(backendDist, 'libraries/helpers/src/utils/sharp')
  );
  const loadedBefore = Object.keys(require.cache).some((p) =>
    p.includes('/node_modules/sharp/')
  );
  assert.equal(loadedBefore, false);
  const sharp = getSharp();
  assert.equal(typeof sharp, 'function');
  assert.equal(sharp.concurrency(), 1);
  assert.equal(sharp.cache().memory.max, 0);
  assert.equal(sharp.cache().files.max, 0);
  assert.equal(sharp.cache().items.max, 0);
});

test('next.config.js skips sourcemaps and Sentry bundler plugins when SENTRY_AUTH_TOKEN is unset', async () => {
  const prev = process.env.SENTRY_AUTH_TOKEN;
  delete process.env.SENTRY_AUTH_TOKEN;
  try {
    const mod = await import(
      path.join(root, 'apps/frontend/next.config.js') + '?t=' + Date.now()
    );
    const cfg = await mod.default();
    assert.equal(cfg.productionBrowserSourceMaps, false);
    assert.equal(cfg.webpack, undefined);
  } finally {
    if (prev !== undefined) process.env.SENTRY_AUTH_TOKEN = prev;
  }
});

test('loadSwagger defers OpenAPI document generation until /docs is requested', () => {
  const { loadSwagger } = require(
    path.join(backendDist, 'libraries/helpers/src/swagger/load.swagger')
  );
  const swagger = require('@nestjs/swagger');
  let createCalls = 0;
  let capturedFactory;
  const origCreate = swagger.SwaggerModule.createDocument;
  const origSetup = swagger.SwaggerModule.setup;
  swagger.SwaggerModule.createDocument = () => {
    createCalls++;
    return { openapi: '3.0.0' };
  };
  swagger.SwaggerModule.setup = (_path, _app, docOrFactory) => {
    capturedFactory = docOrFactory;
  };
  try {
    loadSwagger({});
    assert.equal(createCalls, 0);
    assert.equal(typeof capturedFactory, 'function');
    assert.deepEqual(capturedFactory(), { openapi: '3.0.0' });
    assert.equal(createCalls, 1);
  } finally {
    swagger.SwaggerModule.createDocument = origCreate;
    swagger.SwaggerModule.setup = origSetup;
  }
});

test(
  'postiz-gateway standby sleeps when idle, serves static assets while asleep, wakes on HTTP and on DBOS timer',
  {
    skip: !process.env.POSTIZ_GATEWAY_BIN,
    timeout: 30000,
  },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'postiz-gw-standby-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'public'));
    fs.writeFileSync(path.join(dir, 'public/logo.svg'), '<svg>ok</svg>');
    const wakeFile = path.join(dir, 'wake.txt');
    const startsFile = path.join(dir, 'starts.log');
    const apiPort = 34000 + Math.floor(Math.random() * 10000);
    const fePort = apiPort + 1;
    const liteCjs = path.join(root, 'lean/lite.cjs');

    const mockBackend = path.join(dir, 'backend.cjs');
    fs.writeFileSync(
      mockBackend,
      `
      const http = require('node:http');
      const fs = require('node:fs');
      const { control } = require(${JSON.stringify(liteCjs)});
      fs.appendFileSync(${JSON.stringify(startsFile)}, process.pid + '\\n');
      const api = http.createServer((req, res) => {
        if (req.url === '/slow') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.write('start:');
          setTimeout(() => res.end(String(process.pid)), 1800);
          return;
        }
        if (req.url.startsWith('/schedule?ms=')) {
          const ms = Number(req.url.split('=')[1]);
          fs.writeFileSync(${JSON.stringify(wakeFile)}, String(Date.now() + ms));
          res.end('scheduled:' + process.pid);
          return;
        }
        res.end(String(process.pid));
      });
      let ctrl;
      const shutdown = async () => {
        api.closeIdleConnections?.();
        await ctrl?.close();
        await new Promise((r) => api.close(() => r()));
        process.exit(0);
      };
      api.listen(${apiPort}, '127.0.0.1', () => {
        ctrl = control(
          process.env.POSTIZ_LITE_CONTROL_SOCKET,
          async (leadMs) => {
            let nextWakeEpochMs = null;
            if (fs.existsSync(${JSON.stringify(wakeFile)})) {
              const ts = Number(fs.readFileSync(${JSON.stringify(wakeFile)}, 'utf8').trim());
              if (Number.isFinite(ts) && ts > Date.now()) {
                nextWakeEpochMs = ts;
              }
            }
            const idle = nextWakeEpochMs === null || nextWakeEpochMs > Date.now() + leadMs;
            return { idle, nextWakeEpochMs };
          },
          shutdown
        );
      });
      `
    );

    const gw = spawn(process.env.POSTIZ_GATEWAY_BIN, [], {
      env: {
        PATH: process.env.PATH,
        POSTIZ_IDLE_SECONDS: '1',
        POSTIZ_WAKE_LEAD_SECONDS: '1',
        POSTIZ_GATEWAY_LISTEN: '127.0.0.1:0',
        POSTIZ_API_PORT: String(apiPort),
        POSTIZ_FRONTEND_PORT: String(fePort),
        POSTIZ_PUBLIC_DIR: path.join(dir, 'public'),
        POSTIZ_STATIC_DIR: path.join(dir, 'public'),
        POSTIZ_UPLOAD_DIR: path.join(dir, 'public'),
        POSTIZ_BACKEND_BIN: process.execPath,
        POSTIZ_BACKEND_TEST_SCRIPT: mockBackend,
      },
    });
    t.after(() => {
      if (gw.exitCode === null) gw.kill('SIGTERM');
    });

    const lines = createInterface({ input: gw.stdout })[Symbol.asyncIterator]();
    const first = (await lines.next()).value;
    assert.match(first, /^Gateway listening on 127\.0\.0\.1:\d+$/);
    const origin = 'http://' + first.split(' ').pop();

    // 1. Slow streamed response keeps PID 1 alive past POSTIZ_IDLE_SECONDS=1
    const [slow, fast] = await Promise.all([
      fetch(origin + '/api/slow').then((r) => r.text()),
      fetch(origin + '/api/ping').then((r) => r.text()),
    ]);
    assert.equal(slow, 'start:' + fast);
    const pid1 = fast;

    // 2. Wait for standby sleep message
    const asleepLine1 = (await lines.next()).value;
    assert.match(asleepLine1, /^Lite standby asleep/);

    // 3. Static asset works while asleep WITHOUT waking backend
    const logo = await fetch(origin + '/logo.svg');
    assert.equal(logo.status, 200);
    assert.equal(await logo.text(), '<svg>ok</svg>');
    assert.equal(
      fs.readFileSync(startsFile, 'utf8').trim().split('\n').length,
      1
    );

    // 4. Concurrent dynamic requests wake ONE new backend process
    const pids = await Promise.all(
      ['/api/a', '/api/b', '/api/c'].map((p) =>
        fetch(origin + p).then((r) => r.text())
      )
    );
    assert.equal(new Set(pids).size, 1);
    assert.notEqual(pids[0], pid1);

    // 5. Schedule a timer 4.5s out, let backend sleep, and verify timer wakes it without HTTP,
    // then verify timer-only wake sleeps faster (POSTIZ_TIMER_IDLE_SECONDS=1 vs POSTIZ_IDLE_SECONDS=3)!
    const sched = await fetch(origin + '/api/schedule?ms=4500').then((r) =>
      r.text()
    );
    assert.equal(sched, 'scheduled:' + pids[0]);
    const asleepLine2 = (await lines.next()).value;
    assert.match(asleepLine2, /^Lite standby asleep \(next_wake_epoch_ms=Some\(/);

    // Wait up to 6s for automatic timer wake (3rd start line in starts.log)
    const wakeAt = Date.now();
    const deadline = wakeAt + 6000;
    while (Date.now() < deadline) {
      const count = fs
        .readFileSync(startsFile, 'utf8')
        .trim()
        .split('\n').length;
      if (count >= 3) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    const starts = fs.readFileSync(startsFile, 'utf8').trim().split('\n');
    assert.equal(starts.length, 3, 'Expected timer-driven third backend wake');
    assert.notEqual(starts[2], pids[0]);
    // Clear wake timer and verify timer-only wake returns to sleep quickly
    fs.unlinkSync(wakeFile);
    const asleepLine3 = (await lines.next()).value;
    assert.match(asleepLine3, /^Lite standby asleep \(next_wake_epoch_ms=None\)/);
  }
);

test(
  'LiteStore.idleStatus tracks active runs, DBOS.sleep deadlines and DELAYED posts',
  {
    skip: !process.env.POSTIZ_TEST_DATABASE_URL,
    timeout: 30000,
  },
  async (t) => {
    const dbUrl = process.env.POSTIZ_TEST_DATABASE_URL;
    const pool = new Pool({ connectionString: dbUrl });
    t.after(() => pool.end());

    // Reset dbos and postiz_lite schemas on the disposable queue_test database
    await pool.query(
      'DROP SCHEMA IF EXISTS postiz_lite CASCADE; DROP SCHEMA IF EXISTS dbos CASCADE; CREATE SCHEMA postiz_lite;'
    );
    await pool.query(
      `DROP TABLE IF EXISTS "Post";
       CREATE TABLE "Post" (
        id text PRIMARY KEY,
        "organizationId" text NOT NULL,
        "publishDate" timestamp NOT NULL,
        state text NOT NULL,
        "parentPostId" text,
        "deletedAt" timestamp
      )`
    );
    await pool.query('TRUNCATE "Post"');

    const { LiteStore } = require(
      path.join(backendDist, 'libraries/nestjs-libraries/src/lite/store')
    );
    const { sleep, condition } = require(
      path.join(backendDist, 'libraries/nestjs-libraries/src/lite/runtime')
    );
    const store = new LiteStore(pool, dbUrl, 'test-secret-0123456789abcdef');
    let releaseBusy;
    const busyEntered = new Promise((resolve) => {
      store._markBusy = resolve;
    });
    const busyGate = new Promise((resolve) => {
      releaseBusy = resolve;
    });
    const workflows = {
      sleeper: async () => {
        await sleep('4 seconds');
      },
      recvWaiter: async () => {
        // Exercises DBOS.recv(..., timeout) where completed_at == started_at
        // and the real deadline is stored in operation_outputs.output.
        await condition(() => false, '2 hours');
      },
      missingPostWorkflow: async () => {
        await sleep('1 minute');
      },
      busyWork: async () => {
        store._markBusy();
        await busyGate;
      },
      postWorkflowV112: async () => {},
    };
    await store.launch(new Map(), workflows);
    t.after(() => store.close());

    // Initially idle with no wake deadline
    const initial = await store.idleStatus(1000);
    assert.equal(initial.idle, true);
    assert.equal(initial.nextWakeEpochMs, null);

    // Start a delayed future post 10 minutes out -> idle=true with matching wake timestamp
    const dueMs = Date.now() + 600_000;
    await pool.query(
      `INSERT INTO "Post"(id, "organizationId", "publishDate", state)
       VALUES ('p1', 'org1', to_timestamp($1 / 1000.0) AT TIME ZONE 'UTC', 'QUEUE')`,
      [dueMs]
    );
    await store.start('postWorkflowV112', {
      workflowId: 'post_p1',
      args: [{ postId: 'p1', organizationId: 'org1' }],
    });
    const delayed = await store.idleStatus(1000);
    assert.equal(delayed.idle, true);
    assert.ok(
      delayed.nextWakeEpochMs && Math.abs(delayed.nextWakeEpochMs - dueMs) < 2000,
      `expected nextWakeEpochMs near ${dueMs}, got ${delayed.nextWakeEpochMs}`
    );

    // With a lead larger than 10 minutes, idleStatus must report idle=false
    const withinLead = await store.idleStatus(700_000);
    assert.equal(withinLead.idle, false);

    // Start an actively executing workflow -> idle=false until it finishes
    await store.start('busyWork', { workflowId: 'busy_1', args: [] });
    await busyEntered;
    const whileBusy = await store.idleStatus(1000);
    assert.equal(whileBusy.idle, false);
    releaseBusy();
    await store.handle('busy_1').result();

    // Start a DBOS.recv(..., 2h) workflow (like digestEmailWorkflowV2) -> must
    // still report idle=true because its real deadline is in output (2h out),
    // even though completed_at_epoch_ms equals started_at_epoch_ms.
    await store.start('recvWaiter', { workflowId: 'recv_1', args: [] });
    let afterRecv;
    for (let i = 0; i < 30; i++) {
      afterRecv = await store.idleStatus(1000);
      if (afterRecv.idle) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(afterRecv.idle, true);

    // Start missingPostWorkflow (sleeping 1m) while the only QUEUE post is 10m out ->
    // standby must defer unnecessary missingPostWorkflow wakes and keep nextWakeEpochMs at dueMs (~10m).
    await store.start('missingPostWorkflow', {
      workflowId: 'missing_posts',
      args: [],
    });
    let afterMissing;
    for (let i = 0; i < 30; i++) {
      afterMissing = await store.idleStatus(1000);
      if (afterMissing.idle) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(afterMissing.idle, true);
    assert.ok(
      afterMissing.nextWakeEpochMs &&
        Math.abs(afterMissing.nextWakeEpochMs - dueMs) < 2000,
      `expected missingPostWorkflow wake to be deferred to ${dueMs}, got ${afterMissing.nextWakeEpochMs}`
    );

    // Insert an overdue QUEUE post -> missingPostWorkflow wake (~1m out) must now be honored
    await pool.query(
      `INSERT INTO "Post"(id, "organizationId", "publishDate", state)
       VALUES ('p_overdue', 'org1', to_timestamp($1 / 1000.0) AT TIME ZONE 'UTC', 'QUEUE')`,
      [Date.now() - 60_000]
    );
    const withOverdue = await store.idleStatus(1000);
    assert.equal(withOverdue.idle, true);
    assert.ok(
      withOverdue.nextWakeEpochMs &&
        withOverdue.nextWakeEpochMs < dueMs - 300_000,
      `expected overdue post to honor missingPostWorkflow wake (< ${dueMs - 300_000}), got ${withOverdue.nextWakeEpochMs}`
    );
    await pool.query(`DELETE FROM "Post" WHERE id = 'p_overdue'`);

    // Start a 4s sleeping workflow -> once parked in DBOS.sleep, idle=true
    // with nextWakeEpochMs matching the ~4s sleep deadline (earlier than dueMs)
    const sleepStart = Date.now();
    await store.start('sleeper', { workflowId: 'sleep_1', args: [] });
    let afterSleep;
    for (let i = 0; i < 30; i++) {
      afterSleep = await store.idleStatus(1000);
      if (afterSleep.idle) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(afterSleep.idle, true);
    assert.ok(
      afterSleep.nextWakeEpochMs &&
        afterSleep.nextWakeEpochMs >= sleepStart + 2500 &&
        afterSleep.nextWakeEpochMs <= sleepStart + 6000,
      `expected sleep wake near ${sleepStart + 4000}, got ${afterSleep.nextWakeEpochMs}`
    );

    // Planned standby sleep must not increment recovery_attempts on parked sleepers
    // or DBOS.recv-timeout waiters.
    const {
      rows: [beforeStandby],
    } = await pool.query(
      `SELECT recovery_attempts FROM dbos.workflow_status
       WHERE workflow_uuid = (SELECT run FROM postiz_lite.runs WHERE id = 'sleep_1')`
    );
    const {
      rows: [beforeRecv],
    } = await pool.query(
      `SELECT recovery_attempts FROM dbos.workflow_status
       WHERE workflow_uuid = (SELECT run FROM postiz_lite.runs WHERE id = 'recv_1')`
    );
    store.markStandbySleep();
    await store.close();

    // Verify recovery_attempts was decremented for both parked sleeper and recv waiter
    const {
      rows: [whileAsleep],
    } = await pool.query(
      `SELECT recovery_attempts FROM dbos.workflow_status
       WHERE workflow_uuid = (SELECT run FROM postiz_lite.runs WHERE id = 'sleep_1')`
    );
    const {
      rows: [recvAsleep],
    } = await pool.query(
      `SELECT recovery_attempts FROM dbos.workflow_status
       WHERE workflow_uuid = (SELECT run FROM postiz_lite.runs WHERE id = 'recv_1')`
    );
    assert.equal(
      Number(whileAsleep.recovery_attempts),
      Math.max(0, Number(beforeStandby.recovery_attempts) - 1)
    );
    assert.equal(
      Number(recvAsleep.recovery_attempts),
      Math.max(0, Number(beforeRecv.recovery_attempts) - 1)
    );

    const storePath = path.join(
      backendDist,
      'libraries/nestjs-libraries/src/lite/store'
    );
    const runtimePath = path.join(
      backendDist,
      'libraries/nestjs-libraries/src/lite/runtime'
    );
    await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          '-e',
          `
          const { Pool } = require('pg');
          const { LiteStore } = require(${JSON.stringify(storePath)});
          const { sleep, condition } = require(${JSON.stringify(runtimePath)});
          (async () => {
            const pool = new Pool({ connectionString: process.env.DB_URL });
            const s = new LiteStore(pool, process.env.DB_URL, 'test-secret-0123456789abcdef');
            await s.launch(new Map(), {
              sleeper: async () => { await sleep('4 seconds'); },
              recvWaiter: async () => { await condition(() => false, '2 hours'); },
              missingPostWorkflow: async () => { await sleep('1 minute'); },
              busyWork: async () => {},
              postWorkflowV112: async () => {},
            });
            await s.handle('sleep_1').result();
            await s.close();
            await pool.end();
            process.exit(0);
          })().catch((e) => { console.error(e); process.exit(1); });
          `,
        ],
        { env: { ...process.env, DB_URL: dbUrl }, stdio: 'inherit' }
      );
      child.once('exit', (code) =>
        code === 0 ? resolve() : reject(new Error(`child exited ${code}`))
      );
    });

    const {
      rows: [afterStandby],
    } = await pool.query(
      `SELECT recovery_attempts, status FROM dbos.workflow_status
       WHERE workflow_uuid = (SELECT run FROM postiz_lite.runs WHERE id = 'sleep_1')`
    );
    assert.equal(afterStandby.status, 'SUCCESS');
    assert.ok(
      Number(afterStandby.recovery_attempts) <=
        Number(beforeStandby.recovery_attempts),
      `expected recovery_attempts not to grow across planned standby (${beforeStandby.recovery_attempts} -> ${afterStandby.recovery_attempts})`
    );
  }
);
