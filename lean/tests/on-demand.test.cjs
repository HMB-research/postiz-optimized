const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const express = require('express');
const root = '../../apps/backend/dist/libraries/nestjs-libraries/src/';
const loaded = (name) =>
  Object.keys(require.cache).some((path) =>
    path.includes('/node_modules/' + name + '/')
  );

delete process.env.NEXT_PUBLIC_SENTRY_DSN;
delete process.env.REDIS_URL;
delete process.env.HIDDEN_PROVIDERS;
delete process.env.GOOGLE_GMB_CLIENT_ID;
process.env.FRONTEND_URL = 'https://postiz.example';
process.env.NEXT_PUBLIC_BACKEND_URL = 'https://postiz.example/api';
process.env.MCP_SELF_HOSTED_RELAY = 'true';

test('discovery and rejected requests skip Mastra, valid requests share initialization', async (t) => {
  const { startMcp } = require(root + 'chat/start.mcp');
  const { getContext } = require(root + 'chat/async.storage');
  const app = express();
  const services = {
    getPlatforms: () => [{ identifier: 'linkedin', name: 'LinkedIn' }],
    getOrgByApiKey: async (key) => (key === 'key' ? { id: 'local' } : null),
    getOrgByOAuthToken: async (key) =>
      key === 'pos_ok' ? { organization: { id: 'oauth' } } : null,
    getSelfHostedByAccessToken: async (key) =>
      key === 'psh_ok' ? { id: 'remote' } : null,
  };
  let builds = 0;
  const endpoint = (name) => ({
    startHTTP: ({ res }) =>
      res.send(name + '/' + (getContext().auth ?? getContext().relay).id),
  });
  startMcp({ get: () => services }, app, async () => {
    builds++;
    if (builds === 1) throw Error('temporary initialization failure');
    await new Promise((resolve) => setTimeout(resolve, 50));
    return {
      server: endpoint('direct'),
      platformServer: async (platform) => endpoint(platform.identifier),
      oauthServer: endpoint('dynamic'),
      claudeOauthServer: endpoint('claude'),
      selfHostedServer: endpoint('relay'),
      claudeSelfHostedServer: endpoint('claude-relay'),
      createSse: () => ({ startSSE: endpoint('sse').startHTTP }),
    };
  });
  app.use((err, req, res, next) => res.status(503).end());
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const request = (path, token, method = 'GET') =>
    fetch('http://127.0.0.1:' + server.address().port + path, {
      method,
      headers: token ? { authorization: 'Bearer ' + token } : {},
    });
  const issuer = '/.well-known/oauth-authorization-server/mcp-oauth-dynamic';
  const resource = '/.well-known/oauth-protected-resource/mcp-oauth-claude';
  assert.equal(
    (await (await request(issuer)).json()).registration_endpoint,
    'https://postiz.example/api/oauth/register'
  );
  assert.equal(
    (await (await request(resource)).json()).resource,
    'https://postiz.example/mcp-oauth-claude'
  );
  for (const path of [issuer, resource])
    assert.equal((await request(path, null, 'OPTIONS')).status, 204);
  for (const path of ['/mcp', '/mcp/bad', '/sse/bad', '/message/bad']) {
    assert.equal((await request(path, null, 'OPTIONS')).status, 200);
    assert.equal((await request(path)).status, path === '/mcp' ? 401 : 400);
  }
  for (const token of ['bad', 'pos_bad', 'psh_bad']) {
    const rejected = await request('/mcp-oauth', token);
    assert.equal(rejected.status, 401);
    assert.match(rejected.headers.get('www-authenticate'), /invalid_token/);
  }
  assert.equal((await request('/mcp', 'bad')).status, 401);
  assert.equal(builds, 0);
  assert.equal(loaded('@mastra'), false);
  assert.equal((await request('/mcp', 'key')).status, 503);
  await Promise.all(
    [
      ['/mcp', 'key', 'direct/local'],
      ['/mcp-oauth-dynamic-linkedin', 'pos_ok', 'linkedin/oauth'],
      ['/mcp-oauth-claude-linkedin', 'pos_ok', 'linkedin/oauth'],
      ['/mcp/key', null, 'direct/local'],
      ['/mcp-oauth-chatgpt', 'pos_ok', 'dynamic/oauth'],
      ['/mcp-oauth-claude', 'pos_ok', 'claude/oauth'],
      ['/mcp-oauth-dynamic', 'psh_ok', 'relay/remote'],
      ['/mcp-oauth-claude', 'psh_ok', 'claude-relay/remote'],
      ['/sse/key', null, 'sse/local'],
      ['/message/key', null, 'sse/local'],
    ].map(async ([path, token, expected]) => {
      assert.equal(await (await request(path, token)).text(), expected);
    })
  );
  assert.equal(builds, 2);
});

test('only authenticated MCP requests reach the optional worker', async (t) => {
  const { startMcp } = require(root + 'chat/start.mcp');
  const app = express();
  const forwarded = [];
  const services = {
    getPlatforms: () => [{ identifier: 'linkedin', name: 'LinkedIn' }],
    getOrgByApiKey: async (key) => (key === 'key' ? { id: 'local' } : null),
    getOrgByOAuthToken: async () => null,
  };
  startMcp(
    { get: () => services },
    app,
    assert.fail,
    async (req, res) => {
      forwarded.push(req.originalUrl);
      res.sendStatus(204);
    }
  );
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  for (const path of ['/mcp', '/mcp/bad', '/sse/bad', '/message/bad', '/mcp-oauth']) {
    const result = await fetch(origin + path);
    assert.ok([400, 401].includes(result.status));
  }
  assert.equal((await fetch(origin + '/mcp', { method: 'OPTIONS' })).status, 200);
  assert.deepEqual(forwarded, []);
  const paths = ['/mcp', '/mcp/key', '/sse/key', '/message/key'];
  for (const path of paths) {
    const result = await fetch(origin + path, { headers: { authorization: 'Bearer key' } });
    assert.equal(result.status, 204);
  }
  assert.deepEqual(forwarded, paths);
});

test('listing providers skips optional clients and Google loads only selected APIs', async () => {
  const { socialIntegrationList, IntegrationManager } = require(
    root + 'integrations/integration.manager'
  );
  const { social } = await new IntegrationManager().getAllIntegrations();
  assert.ok(social.some((p) => p.identifier === 'youtube'));
  assert.ok(social.some((p) => p.identifier === 'gmb'));
  require(root + 'services/stripe.service');
  require(root + 'emails/node.mailer.provider');
  require('../../apps/backend/dist/apps/backend/src/services/auth/providers/farcaster.provider');
  const { sentryFilters, sentryModules } = require(
    root + 'sentry/sentry.exception'
  );
  assert.deepEqual([sentryFilters, sentryModules], [[], []]);
  for (const name of [
    'googleapis',
    'stripe',
    '@neynar/nodejs-sdk',
    'nodemailer',
    '@sentry/nestjs',
    '@sentry/profiling-node',
  ]) {
    assert.equal(loaded(name), false, name);
  }
  process.env.YOUTUBE_CLIENT_ID = 'offline-client';
  for (const id of ['gmb', 'youtube']) {
    const provider = socialIntegrationList.find((p) => p.identifier === id);
    const { url, state } = await provider.generateAuthUrl();
    const params = new URL(url).searchParams;
    assert.equal(params.get('client_id'), 'offline-client');
    assert.equal(params.get('state'), state);
    assert.equal(
      params.get('redirect_uri'),
      process.env.FRONTEND_URL + '/integrations/social/' + id
    );
  }
  assert.ok(loaded('googleapis/build/src/apis/youtube'));
  assert.ok(loaded('googleapis/build/src/apis/youtubeAnalytics'));
  assert.equal(loaded('googleapis/build/src/apis/drive'), false);
});

test('Google login loads only the OAuth client for user info', async (t) => {
  const {
    GoogleProvider,
  } = require('../../apps/backend/dist/apps/backend/src/services/auth/providers/google.provider');
  const profile = { id: 'local-user', email: 'user@example.invalid' };
  const { OAuth2Client } = require('google-auth-library');
  const request = t.mock.method(
    OAuth2Client.prototype,
    'request',
    (options) => {
      assert.match(String(options.url), /\/oauth2\/v2\/userinfo/);
      return Promise.resolve({ data: profile });
    }
  );
  assert.deepEqual(await new GoogleProvider().getUser('offline'), profile);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(loaded('googleapis/build/src/apis/drive'), false);
});

test('optional clients still initialize on use', async (t) => {
  const { getNeynarClient } = require(
    root + 'integrations/social/neynar.client'
  );
  assert.equal(getNeynarClient(), getNeynarClient());
  const { StripeService } = require(root + 'services/stripe.service');
  const payload = JSON.stringify({ id: 'evt_test' });
  const secret = 'local-webhook';
  const signature = new (require('stripe'))(
    'sk_nothing'
  ).webhooks.generateTestHeaderString({ payload, secret });
  assert.equal(
    new StripeService().validateRequest(Buffer.from(payload), signature, secret)
      .id,
    'evt_test'
  );
  const { NodeMailerProvider } = require(root + 'emails/node.mailer.provider');
  const transport = t.mock.method(
    require('nodemailer'),
    'createTransport',
    () => ({ sendMail: async (msg) => msg.to })
  );
  const mailer = new NodeMailerProvider();
  for (let i = 0; i < 2; i++)
    assert.equal(
      await mailer.sendEmail('to@example.invalid'),
      'to@example.invalid'
    );
  assert.equal(transport.mock.callCount(), 1);
});

test('configured Sentry keeps Nest module and exception filter', () => {
  const setup = require.resolve(root + 'sentry/sentry.exception');
  execFileSync(
    process.execPath,
    [
      '-e',
      `
    const { sentryModules, sentryFilters } = require(process.argv[1]);
    require('node:assert/strict').deepEqual([sentryModules.length, sentryFilters.length], [1,1]);
  `,
      setup,
    ],
    {
      env: {
        ...process.env,
        NEXT_PUBLIC_SENTRY_DSN: 'https://test@localhost/1',
      },
    }
  );
});
