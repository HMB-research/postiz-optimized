const assert = require('node:assert/strict');
const { test } = require('node:test');
const root = '../../apps/backend/dist/libraries/';

const { BufferProvider } = require(
  root + 'nestjs-libraries/src/integrations/social/buffer.provider',
);
const { BadBody, RefreshToken } = require(
  root + 'nestjs-libraries/src/integrations/social.abstract',
);
const timer = require(root + 'helpers/src/utils/timer');

const channels = [
  {
    id: 'ch-x',
    name: 'some_handle',
    displayName: 'Some Handle',
    service: 'twitter',
    avatar: 'https://example.test/x.jpg',
    isDisconnected: false,
    isLocked: false,
  },
  {
    id: 'ch-li',
    name: 'company',
    displayName: 'Company',
    service: 'linkedin',
    avatar: '',
    isDisconnected: false,
    isLocked: true,
  },
];

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

// Answers every GraphQL call from `answer(body)` and records the requests.
const mockBuffer = (t, answer) => {
  const calls = [];
  t.mock.method(global, 'fetch', async (url, init) => {
    assert.equal(url, 'https://api.buffer.com');
    assert.equal(init.headers.Authorization, 'Bearer key-1');
    const body = JSON.parse(init.body);
    calls.push(body);
    return answer(body);
  });
  return calls;
};

const accountAndChannels = (list) => (body) => {
  if (body.query.includes('account')) {
    return json({
      data: { account: { id: 'a', organizations: [{ id: 'org-1' }] } },
    });
  }
  if (body.query.includes('channels')) {
    assert.deepEqual(body.variables, { org: 'org-1' });
    return json({ data: { channels: list } });
  }
  throw new Error('unexpected query ' + body.query);
};

const code = (body) => Buffer.from(JSON.stringify(body)).toString('base64');

const integration = { internalId: 'ch-x' };

const sent = (id, extra = {}) =>
  json({
    data: {
      createPost: {
        __typename: 'PostActionSuccess',
        post: {
          id,
          status: 'sent',
          externalLink: 'https://twitter.com/some_handle/status/1',
          error: null,
          ...extra,
        },
      },
    },
  });

test('Buffer authenticate picks the typed channel and keeps the key server-side', async (t) => {
  mockBuffer(t, accountAndChannels(channels));
  const provider = new BufferProvider();

  const auth = await provider.authenticate({
    code: code({ apiKey: 'key-1', channel: '@SOME_handle' }),
    codeVerifier: '',
  });
  assert.equal(auth.id, 'ch-x');
  assert.equal(auth.name, 'Some Handle');
  assert.equal(auth.username, 'some_handle');
  assert.equal(auth.picture, 'https://example.test/x.jpg');
  assert.equal(auth.accessToken, 'key-1');

  // matches the display name and the id too
  assert.equal(
    (
      await provider.authenticate({
        code: code({ apiKey: 'key-1', channel: ' some handle ' }),
        codeVerifier: '',
      })
    ).id,
    'ch-x',
  );
  assert.equal(
    (
      await provider.authenticate({
        code: code({ apiKey: 'key-1', channel: 'CH-X' }),
        codeVerifier: '',
      })
    ).id,
    'ch-x',
  );

  // several channels need a name, unknown names and locked channels are refused
  assert.match(
    await provider.authenticate({
      code: code({ apiKey: 'key-1', channel: '' }),
      codeVerifier: '',
    }),
    /more than one channel/,
  );
  assert.match(
    await provider.authenticate({
      code: code({ apiKey: 'key-1', channel: 'nobody' }),
      codeVerifier: '',
    }),
    /No Buffer channel matches/,
  );
  assert.match(
    await provider.authenticate({
      code: code({ apiKey: 'key-1', channel: 'company' }),
      codeVerifier: '',
    }),
    /disconnected or locked/,
  );
});

test('Buffer authenticate takes the only channel when none is typed', async (t) => {
  mockBuffer(t, accountAndChannels([channels[0]]));
  const auth = await new BufferProvider().authenticate({
    code: code({ apiKey: 'key-1' }),
    codeVerifier: '',
  });
  assert.equal(auth.id, 'ch-x');
});

test('Buffer authenticate answers a bad key without echoing it', async (t) => {
  mockBuffer(t, () =>
    json(
      { errors: [{ message: 'bad', extensions: { code: 'UNAUTHENTICATED' } }] },
      401,
    ),
  );
  const result = await new BufferProvider().authenticate({
    code: code({ apiKey: 'key-1', channel: 'x' }),
    codeVerifier: '',
  });
  assert.equal(result, 'Invalid credentials');
});

test('Buffer publishes a text post now with the expected variables', async (t) => {
  const calls = mockBuffer(t, () => sent('post-1'));
  const [result] = await new BufferProvider().post(
    'ch-x',
    'key-1',
    [{ id: 'p1', message: 'hello world', settings: {}, media: [] }],
    integration,
  );

  assert.equal(calls.length, 1);
  assert.match(calls[0].query, /createPost/);
  assert.deepEqual(calls[0].variables, {
    input: {
      text: 'hello world',
      channelId: 'ch-x',
      schedulingType: 'automatic',
      mode: 'shareNow',
      assets: [],
      needsApproval: false,
    },
  });
  assert.deepEqual(result, {
    id: 'p1',
    postId: 'post-1',
    releaseURL: 'https://twitter.com/some_handle/status/1',
    status: 'completed',
  });
});

test('Buffer sends pictures and videos as assets', async (t) => {
  const calls = mockBuffer(t, () => sent('post-2'));
  await new BufferProvider().post(
    'ch-x',
    'key-1',
    [
      {
        id: 'p1',
        message: 'look',
        settings: {},
        media: [
          { type: 'image', path: 'https://example.test/a.png', alt: 'a cat' },
          { type: 'image', path: 'https://example.test/b.jpg' },
          { type: 'video', path: 'https://example.test/c.mp4' },
        ],
      },
    ],
    integration,
  );

  assert.deepEqual(calls[0].variables.input.assets, [
    {
      image: {
        url: 'https://example.test/a.png',
        metadata: { altText: 'a cat' },
      },
    },
    { image: { url: 'https://example.test/b.jpg' } },
    { video: { url: 'https://example.test/c.mp4' } },
  ]);
});

test('Buffer authenticate lists the channels of every organization', async (t) => {
  const calls = mockBuffer(t, (body) => {
    if (body.query.includes('account')) {
      return json({
        data: {
          account: {
            id: 'a',
            organizations: [{ id: 'org-1' }, { id: 'org-2' }],
          },
        },
      });
    }
    return json({
      data: {
        channels: body.variables.org === 'org-2' ? [channels[0]] : [],
      },
    });
  });
  const auth = await new BufferProvider().authenticate({
    code: code({ apiKey: 'key-1', channel: 'some_handle' }),
    codeVerifier: '',
  });
  assert.equal(auth.id, 'ch-x');
  assert.deepEqual(
    calls.filter((c) => c.query.includes('channels')).map((c) => c.variables),
    [{ org: 'org-1' }, { org: 'org-2' }],
  );
});

test('Buffer returns pending for a post still sending and resolves it', async (t) => {
  t.mock.method(timer, 'timer', async () => {});
  let reads = 0;
  mockBuffer(t, (body) => {
    if (body.query.includes('createPost')) {
      return json({
        data: {
          createPost: {
            __typename: 'PostActionSuccess',
            post: { id: 'post-4', status: 'sending', error: null },
          },
        },
      });
    }
    assert.deepEqual(body.variables, { id: 'post-4' });
    reads++;
    return json({
      data: {
        post:
          reads < 2
            ? { id: 'post-4', status: 'sending' }
            : {
                id: 'post-4',
                status: 'sent',
                externalLink: 'https://twitter.com/some_handle/status/4',
              },
      },
    });
  });
  const provider = new BufferProvider();
  const post = [{ id: 'p1', message: 'video', settings: {}, media: [] }];

  // the workflow path: pending, then checkPostStatus
  const [pending] = await provider.postPending(
    'ch-x',
    'key-1',
    post,
    integration,
  );
  assert.equal(pending.status, 'pending');
  assert.deepEqual(pending.pendingData, { postId: 'post-4' });
  assert.deepEqual(
    await provider.checkPostStatus('key-1', pending.pendingData, integration),
    { status: 'pending', pendingData: { postId: 'post-4' } },
  );
  assert.deepEqual(
    await provider.checkPostStatus('key-1', pending.pendingData, integration),
    {
      status: 'completed',
      postId: 'post-4',
      releaseURL: 'https://twitter.com/some_handle/status/4',
    },
  );

  // the legacy blocking path polls by itself
  reads = 0;
  const [result] = await provider.post('ch-x', 'key-1', post, integration);
  assert.equal(result.postId, 'post-4');
  assert.equal(reads, 2);
});

test('Buffer legacy post stops on a failing read without publishing again', async (t) => {
  t.mock.method(timer, 'timer', async () => {});
  let creates = 0;
  mockBuffer(t, (body) => {
    if (body.query.includes('createPost')) {
      creates++;
      return json({
        data: {
          createPost: {
            __typename: 'PostActionSuccess',
            post: { id: 'post-6', status: 'sending', error: null },
          },
        },
      });
    }
    return json({ data: { post: null } });
  });
  await assert.rejects(
    new BufferProvider().post(
      'ch-x',
      'key-1',
      [{ id: 'p1', message: 'x', settings: {}, media: [] }],
      integration,
    ),
    (err) => err instanceof BadBody && /avoid duplicates/.test(err.message),
  );
  assert.equal(creates, 1);
});

test('Buffer maps errors to the provider error mechanism', async (t) => {
  let answer;
  mockBuffer(t, () => answer());
  const provider = new BufferProvider();
  const post = [{ id: 'p1', message: 'x', settings: {}, media: [] }];
  const publish = () =>
    provider.postPending('ch-x', 'key-1', post, integration);

  answer = () =>
    json({
      data: {
        createPost: {
          __typename: 'LimitReachedError',
          message: 'You reached the limit',
        },
      },
    });
  await assert.rejects(publish(), (err) => {
    assert.ok(err instanceof BadBody);
    assert.equal(
      err.message,
      'Buffer rejected the post: You reached the limit',
    );
    return true;
  });

  answer = () =>
    json({
      data: {
        createPost: { __typename: 'UnauthorizedError', message: 'no' },
      },
    });
  await assert.rejects(publish(), (err) => err instanceof RefreshToken);

  answer = () =>
    json(
      { errors: [{ message: 'bad', extensions: { code: 'UNAUTHENTICATED' } }] },
      401,
    );
  await assert.rejects(publish(), (err) => err instanceof RefreshToken);

  answer = () =>
    json({
      data: {
        createPost: {
          __typename: 'PostActionSuccess',
          post: {
            id: 'post-5',
            status: 'error',
            error: { message: 'Duplicate content' },
          },
        },
      },
    });
  await assert.rejects(publish(), (err) => {
    assert.ok(err instanceof BadBody);
    assert.equal(
      err.message,
      'Buffer could not publish the post: Duplicate content',
    );
    return true;
  });

  // a rate limit on the create is never retried
  let creates = 0;
  answer = () => {
    creates++;
    return json({ errors: [{ message: 'slow down' }] }, 429, {
      'retry-after': '60',
    });
  };
  await assert.rejects(publish(), (err) => err instanceof BadBody);
  assert.equal(creates, 1);

  // a 2xx without data leaves the create's outcome unknown
  answer = () => new Response('<html>ok</html>', { status: 200 });
  await assert.rejects(publish(), (err) => {
    assert.ok(err instanceof BadBody);
    assert.match(err.message, /avoid duplicates/);
    return true;
  });

  // a read hit by an outage or a rate limit keeps polling
  const check = () =>
    provider.checkPostStatus('key-1', { postId: 'post-5' }, integration);
  for (const failure of [
    () => json({}, 503),
    () => json({ errors: [{ message: 'slow down' }] }, 429),
    () => new Response('', { status: 200 }),
  ]) {
    answer = failure;
    assert.equal((await check()).status, 'pending');
  }

  // any other read error is a plain error for the workflow's error budget,
  // never a verdict on the post
  for (const failure of [
    () => json({ errors: [{ message: 'Not allowed' }] }),
    () => json({ data: { post: null } }),
  ]) {
    answer = failure;
    await assert.rejects(
      check(),
      (err) => !(err instanceof BadBody) && !(err instanceof RefreshToken),
    );
  }

  // a failed post stops polling
  answer = () =>
    json({
      data: {
        post: { id: 'post-5', status: 'error', error: { message: 'Gone' } },
      },
    });
  await assert.rejects(
    provider.checkPostStatus('key-1', { postId: 'post-5' }, integration),
    (err) => err instanceof BadBody && /Gone/.test(err.message),
  );

  // no error carries the API key
  answer = () => json({ errors: [{ message: 'Invalid input' }] });
  await assert.rejects(publish(), (err) => {
    assert.ok(!JSON.stringify(err.details || []).includes('key-1'));
    assert.ok(!err.message.includes('key-1'));
    return true;
  });
});
