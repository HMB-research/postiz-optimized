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
const { BufferDto } = require(
  root + 'nestjs-libraries/src/dtos/posts/providers-settings/buffer.dto',
);
const { allProviders } = require(
  root +
    'nestjs-libraries/src/dtos/posts/providers-settings/all.providers.settings',
);
const { plainToInstance } = require('class-transformer');
const { validate } = require('class-validator');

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

const publishesToX = [
  {
    title: 'Publishes to X',
    description:
      'This Buffer channel publishes to X: comments are published as one thread, characters are counted like X and quote posts are available',
    type: 'checkbox',
    value: true,
  },
];

// the integration row holds additionalSettings as a JSON string
const onX = {
  internalId: 'ch-x',
  additionalSettings: JSON.stringify(publishesToX),
};

const textOnly = (text, assets = []) => ({
  input: {
    text,
    channelId: 'ch-x',
    schedulingType: 'automatic',
    mode: 'shareNow',
    assets,
    needsApproval: false,
  },
});

const thread = [
  {
    id: 'p1',
    message: 'root',
    settings: {},
    media: [{ type: 'image', path: 'https://example.test/a.png' }],
  },
  {
    id: 'c1',
    message: 'first comment',
    settings: {},
    media: [{ type: 'video', path: 'https://example.test/b.mp4' }],
  },
  { id: 'c2', message: 'second comment', settings: {}, media: [] },
];

const threadMetadata = {
  twitter: {
    thread: [
      {
        text: 'root',
        assets: [{ image: { url: 'https://example.test/a.png' } }],
      },
      {
        text: 'first comment',
        assets: [{ video: { url: 'https://example.test/b.mp4' } }],
      },
      { text: 'second comment', assets: [] },
    ],
  },
};

test('Buffer authenticate stores "Publishes to X" only for a channel on X', async (t) => {
  mockBuffer(
    t,
    accountAndChannels([channels[0], { ...channels[1], isLocked: false }]),
  );
  const provider = new BufferProvider();

  const x = await provider.authenticate({
    code: code({ apiKey: 'key-1', channel: 'some_handle' }),
    codeVerifier: '',
  });
  assert.deepEqual(x.additionalSettings, publishesToX);

  const linkedin = await provider.authenticate({
    code: code({ apiKey: 'key-1', channel: 'company' }),
    codeVerifier: '',
  });
  assert.equal(linkedin.id, 'ch-li');
  assert.equal(linkedin.additionalSettings, undefined);
});

test('Buffer counts like X only on a channel that publishes to X', () => {
  const provider = new BufferProvider();
  assert.equal(provider.platformIdentifier(publishesToX), 'x');
  assert.equal(provider.platformIdentifier(JSON.stringify(publishesToX)), 'x');
  for (const settings of [
    [{ ...publishesToX[0], value: false }],
    [{ title: 'Verified', type: 'checkbox', value: true }],
    [],
    '[]',
    '',
    '{not json',
    undefined,
    null,
  ]) {
    assert.equal(provider.platformIdentifier(settings), undefined);
  }
});

test('Buffer takes the comments in the post and never comments by itself', () => {
  const provider = new BufferProvider();
  assert.equal(provider.commentsInPost, true);
  assert.equal('comment' in provider, false);
});

test('Buffer publishes a post with comments as one thread on X', async (t) => {
  const calls = mockBuffer(t, () => sent('post-7'));
  const result = await new BufferProvider().postPending(
    'ch-x',
    'key-1',
    thread,
    onX,
  );

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].variables, {
    input: {
      ...textOnly('root', [{ image: { url: 'https://example.test/a.png' } }])
        .input,
      metadata: threadMetadata,
    },
  });
  // the root's text and media are both on the post and in the thread
  const { input } = calls[0].variables;
  assert.equal(input.metadata.twitter.thread[0].text, input.text);
  assert.deepEqual(input.metadata.twitter.thread[0].assets, input.assets);
  assert.deepEqual(result, [
    {
      id: 'p1',
      postId: 'post-7',
      releaseURL: 'https://twitter.com/some_handle/status/1',
      status: 'completed',
    },
  ]);
});

test('Buffer legacy post sends the thread too', async (t) => {
  const calls = mockBuffer(t, () => sent('post-8'));
  const [result] = await new BufferProvider().post(
    'ch-x',
    'key-1',
    thread,
    onX,
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].variables.input.metadata, threadMetadata);
  assert.equal(result.id, 'p1');
});

test('Buffer sends no thread for a single post or a channel not on X', async (t) => {
  const calls = mockBuffer(t, () => sent('post-9'));
  const provider = new BufferProvider();
  const root = [{ id: 'p1', message: 'root', settings: {}, media: [] }];
  const withComments = [
    ...root,
    { id: 'c1', message: 'dropped', settings: {}, media: [] },
  ];

  await provider.postPending('ch-x', 'key-1', root, onX);
  await provider.postPending('ch-x', 'key-1', withComments, {
    internalId: 'ch-x',
    additionalSettings: '[]',
  });
  await provider.postPending('ch-x', 'key-1', withComments, {
    internalId: 'ch-x',
  });
  await provider.postPending('ch-x', 'key-1', withComments, {
    internalId: 'ch-x',
    additionalSettings: JSON.stringify([{ ...publishesToX[0], value: false }]),
  });

  assert.equal(calls.length, 4);
  for (const call of calls) {
    assert.deepEqual(call.variables, textOnly('root'));
  }
});

test('Buffer publishes a quote post on X', async (t) => {
  const calls = mockBuffer(t, () => sent('post-10'));
  await new BufferProvider().postPending(
    'ch-x',
    'key-1',
    [
      {
        id: 'p1',
        message: 'my take',
        settings: { quote_post_url: 'https://x.com/h/status/123?s=20' },
        media: [],
      },
    ],
    onX,
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].variables, {
    input: {
      ...textOnly('my take').input,
      metadata: { twitter: { retweet: { id: '123', comment: 'my take' } } },
    },
  });
});

test('Buffer refuses a quote post it cannot publish before any request', async (t) => {
  const calls = mockBuffer(t, () => sent('never'));
  const provider = new BufferProvider();
  const quote = (url, extra = {}) => ({
    id: 'p1',
    message: 'my take',
    settings: { quote_post_url: url },
    media: [],
    ...extra,
  });
  const url = 'https://x.com/h/status/123';

  for (const [posts, integration, message] of [
    [
      [quote(url)],
      { internalId: 'ch-x', additionalSettings: '[]' },
      /only available on a Buffer channel that publishes to X/,
    ],
    [
      [quote(url), { id: 'c1', message: 'c', settings: {}, media: [] }],
      onX,
      /remove the comments/,
    ],
    [
      [
        quote(url, {
          media: [{ type: 'image', path: 'https://example.test/a.png' }],
        }),
      ],
      onX,
      /cannot have media/,
    ],
    [[quote('https://x.com/h')], onX, /Invalid quote post URL/],
  ]) {
    await assert.rejects(
      provider.postPending('ch-x', 'key-1', posts, integration),
      (err) => err instanceof BadBody && message.test(err.message),
    );
  }
  assert.equal(calls.length, 0);
});

test('Buffer checkValidity explains what a quote post needs', async () => {
  const provider = new BufferProvider();
  const quote = { quote_post_url: 'https://x.com/h/status/123' };

  assert.match(
    await provider.checkValidity([[]], quote, []),
    /only available on a Buffer channel that publishes to X/,
  );
  assert.match(
    await provider.checkValidity([[], []], quote, publishesToX),
    /remove the comments/,
  );
  assert.match(
    await provider.checkValidity(
      [[{ path: 'https://example.test/a.png' }]],
      quote,
      publishesToX,
    ),
    /cannot have media/,
  );
  assert.equal(await provider.checkValidity([[]], quote, publishesToX), true);
  // comments without a quote are never refused, on any channel
  assert.equal(await provider.checkValidity([[], []], {}, []), true);
  assert.equal(
    await provider.checkValidity([[], []], { quote_post_url: '' }, []),
    true,
  );
});

test('Buffer settings accept only the address of an X post to quote', async () => {
  const errors = async (quote_post_url) =>
    (await validate(plainToInstance(BufferDto, { quote_post_url }))).length;

  for (const ok of [
    undefined,
    '',
    'https://x.com/handle/status/1234567890',
    'https://twitter.com/handle/status/1234567890?s=20',
    'https://www.x.com/handle/status/1',
    'https://mobile.twitter.com/handle/status/1/photo/1',
    'https://x.com/i/web/status/1234567890',
  ]) {
    assert.equal(await errors(ok), 0, ok);
  }
  for (const bad of [
    'https://x.com/h',
    'http://x.com/handle/status/1',
    'https://example.com/handle/status/1',
    'https://x.com.example.com/handle/status/1',
    'https://x.com/handle/status/abc',
  ]) {
    assert.equal(await errors(bad), 1, bad);
  }
});

test('Buffer settings are registered for post validation', () => {
  assert.equal(
    allProviders(class {}).find((p) => p.name === 'buffer').value,
    BufferDto,
  );
});

test('Buffer analytics reads aggregated channel metrics and honors offset for previous period', async (t) => {
  const calls = mockBuffer(t, (body) => {
    if (body.query.includes('channel(')) {
      return json({
        data: { channel: { id: 'ch-x', organizationId: 'org-1' } },
      });
    }
    if (body.query.includes('aggregatedPostMetrics')) {
      return json({
        data: {
          aggregatedPostMetrics: {
            metricsUpdatedAt: '2026-12-15T10:00:00.000Z',
            metrics: [
              { type: 'impressions', name: 'Impressions', value: 1240, unit: 'count' },
              { type: 'likes', name: 'Likes', value: 42, unit: 'count' },
              { type: 'engagementRate', name: 'Engagement Rate', value: 3.5, unit: 'percentage' },
            ],
          },
        },
      });
    }
    throw new Error('unexpected query ' + body.query);
  });

  const provider = new BufferProvider();
  assert.deepEqual(provider.analyticsDays(), [7, 30, 90]);
  assert.equal(provider.analyticsPreviousPeriod, true);

  const current = await provider.analytics('ch-x', 'key-1', 7, 0);
  assert.equal(current.length, 3);
  assert.equal(current[0].label, 'Impressions');
  assert.equal(current[0].notDaily, true);
  assert.equal(current[0].average, undefined);
  assert.equal(current[0].data[0].total, '1240');

  assert.equal(current[2].label, 'Engagement Rate');
  assert.equal(current[2].notDaily, true);
  assert.equal(current[2].average, true);
  assert.equal(current[2].data[0].total, '3.5');

  await provider.analytics('ch-x', 'key-1', 7, 7);
  const currentInput = calls[1].variables.input;
  const previousInput = calls[3].variables.input;
  assert.equal(currentInput.organizationId, 'org-1');
  assert.deepEqual(currentInput.channelIds, ['ch-x']);
  assert.ok(
    new Date(previousInput.endDateTime).getTime() <
      new Date(currentInput.endDateTime).getTime(),
  );
});

test('Buffer postAnalytics reads per-post metrics by Buffer post ID', async (t) => {
  const calls = mockBuffer(t, (body) => {
    if (body.query.includes('post(')) {
      return json({
        data: {
          post: {
            id: 'buf-post-1',
            metricsUpdatedAt: '2026-12-15T09:00:00.000Z',
            metrics: [
              { type: 'impressions', name: 'Impressions', value: 510, unit: 'count' },
              { type: 'engagementRate', name: 'Engagement Rate', value: 4.2, unit: 'percentage' },
            ],
          },
        },
      });
    }
    throw new Error('unexpected query ' + body.query);
  });

  const provider = new BufferProvider();
  const metrics = await provider.postAnalytics('ch-x', 'key-1', 'buf-post-1', 7);
  assert.equal(calls[0].variables.id, 'buf-post-1');
  assert.equal(metrics.length, 2);
  assert.deepEqual(metrics[0], {
    label: 'Impressions',
    percentageChange: 0,
    data: [{ total: '510', date: '2026-12-15' }],
  });
  assert.deepEqual(metrics[1], {
    label: 'Engagement Rate',
    percentageChange: 0,
    average: true,
    data: [{ total: '4.2', date: '2026-12-15' }],
  });
});

test('Buffer analytics returns empty array on INSUFFICIENT_SCOPE and rethrows RefreshToken on 401', async (t) => {
  mockBuffer(t, (body) => {
    if (body.query.includes('channel(')) {
      return json({
        data: { channel: { id: 'ch-x', organizationId: 'org-1' } },
      });
    }
    return json({
      errors: [
        {
          message: 'Insufficient scope. Required: insights:read.',
          extensions: { code: 'INSUFFICIENT_SCOPE' },
        },
      ],
      data: null,
    });
  });

  const provider = new BufferProvider();
  assert.deepEqual(await provider.analytics('ch-x', 'key-1', 7), []);
  assert.deepEqual(await provider.postAnalytics('ch-x', 'key-1', 'buf-1', 7), []);

  mockBuffer(t, () =>
    json({ errors: [{ message: 'Unauthorized', extensions: { code: 'UNAUTHENTICATED' } }] }, 401),
  );
  await assert.rejects(
    () => provider.analytics('ch-x', 'key-1', 7),
    RefreshToken,
  );
  await assert.rejects(
    () => provider.postAnalytics('ch-x', 'key-1', 'buf-1', 7),
    RefreshToken,
  );
});
