const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const express = require('express');
const {
  LiteWorkerProxy,
} = require('../../apps/backend/dist/apps/backend/src/lite-worker');

test(
  'optional requests share one worker, stream, idle out and recover after failure',
  { timeout: 10000 },
  async (t) => {
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL =
      'postgresql://localhost/queue_test?connection_limit=5';
    t.after(() => {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    });
    const proxy = new LiteWorkerProxy(
      200,
      require.resolve('./lite-worker-fixture.cjs')
    );
    const app = express();
    app.use('/parsed', express.json());
    app.use(proxy.forward);
    const server = app.listen(0, '127.0.0.1');
    t.after(() => {
      server.close();
      proxy.close();
    });
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const post = (path) =>
      fetch(origin + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{ "message": "föo" }',
      });
    const [stream, parsed, raw] = await Promise.all([
      fetch(origin + '/stream'),
      post('/parsed?test=1'),
      post('/raw'),
    ]);
    const worker = stream.headers.get('x-worker');
    assert.ok(worker);
    assert.equal(parsed.headers.get('x-worker'), worker);
    assert.equal(raw.headers.get('x-worker'), worker);
    assert.equal(parsed.headers.get('x-path'), '/parsed?test=1');
    assert.deepEqual(await parsed.json(), { message: 'föo' });
    assert.equal(await raw.text(), '{ "message": "föo" }');
    await wait(350);
    assert.equal((await post('/raw')).headers.get('x-worker'), worker);
    assert.equal(await stream.text(), 'starteddone');
    await wait(400);
    assert.notEqual((await post('/raw')).headers.get('x-worker'), worker);
    assert.equal((await post('/crash')).status, 503);
    await wait(100);
    assert.equal((await post('/raw')).status, 200);
  }
);
