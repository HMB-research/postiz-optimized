const assert = require('node:assert/strict');
const { test } = require('node:test');
const root = '../../apps/backend/dist/libraries/nestjs-libraries/src/';

test('Prisma 7 queries a custom schema through the PostgreSQL adapter', async (t) => {
  const url = new URL(process.env.POSTIZ_TEST_DATABASE_URL);
  assert.equal(url.pathname, '/queue_test');
  url.searchParams.set('connection_limit', '2');
  url.searchParams.set('schema', 'adapter_test');
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url.href;
  t.after(() => {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  });
  const { PrismaService } = require(root + 'database/prisma/prisma.service');
  const prisma = new PrismaService();
  t.after(() => prisma.onModuleDestroy());
  await prisma.onModuleInit();
  // Roll back the isolated fixture even if a query fails.
  const rollback = new Error('test complete');
  await assert.rejects(
    prisma.$transaction(async (db) => {
      await db.$executeRaw`CREATE SCHEMA adapter_test`;
      await db.$executeRaw`CREATE TABLE adapter_test."Organization" (id text PRIMARY KEY)`;
      await db.$executeRaw`INSERT INTO adapter_test."Organization" (id) VALUES ('test')`;
      assert.deepEqual(
        await db.organization.findMany({ select: { id: true } }),
        [{ id: 'test' }]
      );
      throw rollback;
    }),
    (error) => error === rollback
  );
});

test('Telegram v2 sends replies and remote albums with the new API shape', async (t) => {
  const { Api } = require('node-telegram-bot-api/node');
  const { TelegramProvider } = require(
    root + 'integrations/social/telegram.provider'
  );
  const previous = process.env.TELEGRAM_TOKEN;
  process.env.TELEGRAM_TOKEN = '123456:example-test-token';
  t.after(() => {
    if (previous === undefined) delete process.env.TELEGRAM_TOKEN;
    else process.env.TELEGRAM_TOKEN = previous;
  });
  const reply = t.mock.method(Api.prototype, 'sendMessage', async () => ({
    message_id: 42,
  }));
  const album = t.mock.method(Api.prototype, 'sendMediaGroup', async () => [
    { message_id: 43 },
  ]);
  const provider = new TelegramProvider();
  const post = { id: 'p', message: '<strong>hello</strong>' };
  await provider.comment('example', '40', '41', '-1001', [post], {});
  assert.deepEqual(reply.mock.calls[0].arguments[0], {
    chat_id: '-1001',
    text: '<b>hello</b>',
    parse_mode: 'HTML',
    reply_parameters: { message_id: 41 },
  });
  const media = ['one.jpg', 'two.mp4'].map((name) => ({
    path: 'https://example.test/' + name,
  }));
  const [result] = await provider.post('example', '-1001', [
    { ...post, media },
  ]);
  assert.equal(result.postId, '43');
  const [args] = album.mock.calls[0].arguments;
  assert.equal(args.chat_id, '-1001');
  assert.deepEqual(
    args.media.map((file) => file.type),
    ['photo', 'video']
  );
  assert.equal(args.media[0].caption, '<b>hello</b>');
  assert.equal(args.media[1].caption, undefined);
});
