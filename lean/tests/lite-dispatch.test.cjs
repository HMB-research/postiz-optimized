const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: settle } = require('node:timers/promises');
const { DBOS } = require('@dbos-inc/dbos-sdk');
const {
  LiteDispatch,
} = require('../../apps/backend/dist/libraries/nestjs-libraries/src/lite/dispatch');

async function monitor(t, onPause = async () => {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const owner = new EventEmitter();
  let ready = false;
  owner.query = async () => ({ rowCount: ready ? 1 : 0 });
  const pause = t.mock.method(DBOS, 'deactivateEventReceivers', onPause);
  const resume = t.mock.method(DBOS, 'initEventReceivers', async () => {});
  const dispatch = new LiteDispatch(owner);
  await dispatch.start();
  t.after(() => dispatch.close());
  return {
    owner,
    dispatch,
    pause,
    resume,
    setReady(value) {
      ready = value;
    },
    async advance(ms) {
      t.mock.timers.tick(ms);
      await settle();
    },
  };
}

test('a job arriving during receiver shutdown wakes dispatch exactly once', async (t) => {
  const gate = Promise.withResolvers();
  const m = await monitor(t, () => gate.promise);
  await m.advance(3000);
  assert.equal(m.pause.mock.callCount(), 1);
  m.setReady(true);
  for (let i = 0; i < 20; i++) m.owner.emit('notification');
  assert.equal(m.resume.mock.callCount(), 0);
  gate.resolve();
  await settle();
  assert.equal(m.resume.mock.callCount(), 1);
  await m.advance(3000);
  assert.equal(m.pause.mock.callCount(), 1);
  m.setReady(false);
  await m.advance(3000);
  assert.equal(m.pause.mock.callCount(), 2);
});

test('the idle timer recovers a lost notification and retries failed resume', async (t) => {
  const m = await monitor(t);
  await m.advance(3000);
  m.setReady(true);
  const error = t.mock.method(console, 'error', () => {});
  m.resume.mock.mockImplementationOnce(async () => {
    throw Error('temporary');
  });
  await m.advance(5000);
  assert.equal(error.mock.callCount(), 1);
  await m.advance(5000);
  assert.equal(m.resume.mock.callCount(), 2);
  await m.dispatch.close();
  assert.equal(m.owner.listenerCount('notification'), 0);
  await m.advance(10000);
  assert.equal(m.pause.mock.callCount(), 1);
});
