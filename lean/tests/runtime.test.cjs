const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const root = '../../apps/backend/dist/libraries/nestjs-libraries/src/';

test('registration reads all queue limits without loading social SDKs', () => {
  const { socialIntegrationList } = require(root +
    'integrations/integration.manager');
  const ids = socialIntegrationList.map((p) => [
    p.identifier,
    p.maxConcurrentJob,
  ]);
  assert.ok(ids.length > 30);
  assert.equal(new Set(ids.map(([id]) => id)).size, ids.length);
  assert.equal(
    Object.keys(require.cache).filter((p) =>
      /integrations\/social\/.*\.provider.js$/.test(p)
    ).length,
    0
  );
  for (const [i, provider] of socialIntegrationList.entries()) {
    const real = new provider.constructor();
    assert.deepEqual(ids[i], [real.identifier, real.maxConcurrentJob]);
    assert.equal(provider.name, real.name);
    assert.equal(provider.dto, real.dto, provider.identifier);
  }
});

test('remote imports stream, validate real bytes and remove partial files', async (t) => {
  const { LocalStorage } = require(root + 'upload/local.storage');
  const validator = require(root + 'dtos/webhooks/webhook.url.validator');
  const dir = await fs.mkdtemp(join(tmpdir(), 'postiz-media-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  t.mock.method(validator, 'isSafePublicHttpsUrl', async () => true);
  const local = new LocalStorage(dir);
  const chunk = Buffer.alloc(64 * 1024);
  Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010806000000',
    'hex'
  ).copy(chunk);
  let count = 3;
  const source = t.mock.method(global, 'fetch', async () => {
    let remaining = count;
    const resp = new Response(
      new ReadableStream({
        pull(controller) {
          if (remaining-- > 0) controller.enqueue(new Uint8Array(chunk));
          else controller.close();
        },
      })
    );
    resp.arrayBuffer = () => {
      throw Error('must not buffer full response');
    };
    return resp;
  });
  const result = await local.uploadSimple('https://example.test/test');
  assert.match(result, /\.png$/);
  const files = async () =>
    (await fs.readdir(dir, { recursive: true })).filter((f) =>
      f.endsWith('.png')
    );
  const [file] = await files();
  assert.equal((await fs.stat(join(dir, file))).size, 3 * chunk.length);
  count = 170;
  await assert.rejects(
    local.uploadSimple('https://example.test/large'),
    /too large/
  );
  assert.deepEqual(await files(), [file]);
  source.mock.mockImplementation(async () => new Response('<html>bad</html>'));
  await assert.rejects(
    local.uploadSimple('https://example.test/fake.png'),
    /Unsupported file type/
  );
});
