const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const {
  FacebookProvider,
} = require('../../apps/backend/dist/libraries/nestjs-libraries/src/integrations/social/facebook.provider');

const channel = {
  organizationId: 'org',
  id: 'channel',
  internalId: '456',
  name: 'Page',
  token: 'private-page-token',
};
const event = {
  id: 'post',
  message: 'Meet our team',
  settings: {
    post_type: 'event',
    event_name: 'Open day',
    event_location: 'Town Hall',
    event_timezone: 'Europe/Tallinn',
    event_start: '2030-10-10T10:00',
    event_end: '2030-10-10T11:00',
  },
};
const url = 'https://www.facebook.com/events/12345/';

async function fixture(t, publish, pageId = '456') {
  const { workerServer, makePublisher } =
    await import('../facebook-events/worker.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'postiz-'));
  const config = {
    state: dir,
    organizationId: 'org',
    integrationId: 'channel',
    pageId: '456',
    pageName: 'Page',
  };
  const launch = async (_, timezone, headless) => {
    assert.equal(timezone, 'Europe/Tallinn');
    assert.equal(headless, true);
    return {
      pages: () => [{}],
      close: async () => {},
      cookies: async () => [{ name: 'i_user', value: pageId }],
    };
  };
  const publisher = makePublisher(config, launch, publish);
  const server = workerServer(publisher);
  server.listen(join(dir, 'channel.sock'));
  await once(server, 'listening');
  process.env.FACEBOOK_EVENTS_SOCKET_DIR = dir;
  t.after(async () => {
    delete process.env.FACEBOOK_EVENTS_SOCKET_DIR;
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  return { publisher, config, launch };
}

test('Events fail closed when disabled and reject comments, multiple covers and video', async () => {
  const provider = new FacebookProvider();
  delete process.env.FACEBOOK_EVENTS_SOCKET_DIR;
  await assert.rejects(
    provider.postPending('456', '', [event], channel),
    /disabled/,
  );
  assert.equal(await provider.checkValidity([[]], { post_type: 'post' }), true);
  assert.match(
    await provider.checkValidity([[]], { post_type: 'story' }),
    /media/,
  );
  process.env.FACEBOOK_EVENTS_SOCKET_DIR = '/unused';
  for (const media of [
    [[], []],
    [[{ path: 'movie.mp4' }]],
    [[{ path: 'a.jpg' }, { path: 'b.png' }]],
  ]) {
    assert.notEqual(await provider.checkValidity(media, event.settings), true);
  }
  delete process.env.FACEBOOK_EVENTS_SOCKET_DIR;
});

test('both workflow versions share the same durable event result and pass no tokens', async (t) => {
  let calls = 0;
  await fixture(t, async (_, input, claim) => {
    calls++;
    assert.equal(input.name, 'Open day');
    assert.equal(input.description, event.message);
    assert.equal(input.pageName, 'Page');
    assert.equal(JSON.stringify(input).includes(channel.token), false);
    await claim();
    return url;
  });
  const provider = new FacebookProvider();
  for (const send of ['postPending', 'post']) {
    assert.deepEqual(
      await provider[send]('456', channel.token, [event], channel),
      [{ id: event.id, postId: '12345', releaseURL: url, status: 'success' }],
    );
  }
  assert.equal(calls, 1);
});

test('a different organization, Page or expired Page session cannot create an event', async (t) => {
  let called = false;
  await fixture(
    t,
    async () => {
      called = true;
    },
    '111',
  );
  const provider = new FacebookProvider();
  for (const [changes, error] of [
    [{ organizationId: 'other' }, /another channel/],
    [{ internalId: '777' }, /another channel/],
    [{}, /login/],
  ]) {
    await assert.rejects(
      provider.postPending('456', '', [event], { ...channel, ...changes }),
      error,
    );
  }
  assert.equal(called, false);
});

test('a lost confirmation remains blocked after worker restart', async (t) => {
  const { makePublisher } = await import('../facebook-events/worker.mjs');
  let clicks = 0;
  const { config, launch } = await fixture(t, async (_, input, claim) => {
    await claim();
    clicks++;
    throw Error('private form data');
  });
  const provider = new FacebookProvider();
  await assert.rejects(
    provider.postPending('456', '', [event], channel),
    /may already exist/,
  );
  const restarted = makePublisher(config, launch, async () => {
    clicks++;
  });
  await assert.rejects(
    restarted({ ...config, postId: event.id, timezone: 'Europe/Tallinn' }),
    /uncertain/,
  );
  assert.equal(clicks, 1);
});

test('draft scheduling validates the entire event before changing state', async (t) => {
  const { PostsService } = require('../../apps/backend/dist/libraries/nestjs-libraries/src/database/prisma/posts/posts.service');
  const service = Object.create(PostsService.prototype);
  const post = { integrationId: channel.id, integration: channel, settings: JSON.stringify(event.settings) };
  service._postRepository = { getPostById: async () => post, changeState: assert.fail };
  service._integrationManager = { getSocialIntegration: () => new FacebookProvider() };
  service._integrationService = { getIntegrationById: async () => ({ ...channel, providerIdentifier: 'facebook' }) };
  process.env.FACEBOOK_EVENTS_SOCKET_DIR = '/unused';
  t.after(() => delete process.env.FACEBOOK_EVENTS_SOCKET_DIR);
  service.getPostsRecursively = async () => [{ content: '', image: '[{"path":"cover.jpg"}]' }];
  await assert.rejects(service.changePostStatus('org', 'post', 'schedule'), /description/);
  service.getPostsRecursively = async () => [{ content: 'Meet us' }, { content: 'Reply' }];
  await assert.rejects(service.changePostStatus('org', 'post', 'schedule'), /comments/);
});

test('worker restart reclaims only an abandoned private socket', async t => {
  const { listen, workerServer } = await import('../facebook-events/worker.mjs');
  const { spawn } = require('node:child_process');
  const dir = await mkdtemp(join(tmpdir(), 'postiz-'));
  const socket = join(dir, 'crashed.sock');
  const previous = spawn(process.execPath, ['-e',
    "require('node:net').createServer().listen(process.argv[1], () => process.exit(0))", socket]);
  const [code] = await once(previous, 'exit');
  assert.equal(code, 0);
  const server = workerServer(assert.fail);
  t.after(async () => {
    server.close();
    await rm(dir, {recursive: true, force: true});
  });
  await listen(server, socket);
  await assert.rejects(listen(workerServer(assert.fail), socket), /already serving/);
});
