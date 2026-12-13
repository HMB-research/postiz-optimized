const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

test(
  'concurrent requests wake one process, slow responses keep it awake, and the next request restarts it',
  {
    skip: !process.env.POSTIZ_DISPATCH_BIN,
    timeout: 15000,
  },
  async (t) => {
    const script = `
    const {listen} = require('./lean/standby.cjs');
    const server = require('node:http').createServer((req, res) => {
      setTimeout(() => res.end(String(process.pid)), req.url === '/slow' ? 2300 : 0);
    });
    listen(server, () => true, () => {});
  `;
    const parent = spawn(
      process.env.POSTIZ_DISPATCH_BIN,
      ['standby', '0', process.execPath, '-e', script],
      {
        detached: true,
        env: { PATH: process.env.PATH, POSTIZ_IDLE_SECONDS: '1' },
      }
    );
    t.after(() => {
      if (parent.exitCode === null) process.kill(-parent.pid, 'SIGTERM');
    });
    const lines = createInterface({ input: parent.stdout })[
      Symbol.asyncIterator
    ]();
    const first = (await lines.next()).value;
    assert.match(first, /^Standby on port \d+$/);
    const url = 'http://127.0.0.1:' + first.split(' ').pop();
    async function get(path) {
      const res = await fetch(url + path, {
        headers: { connection: 'close' },
        signal: AbortSignal.timeout(6000),
      });
      assert.equal(res.status, 200);
      return res.text();
    }
    const pids = await Promise.all(['/slow', '/1', '/2', '/3'].map(get));
    assert.equal(new Set(pids).size, 1);
    assert.equal((await lines.next()).value, first);
    assert.notEqual(await get('/4'), pids[0]);
  }
);

test('server HTML sanitizer initializes on first use and retains its image policy', () => {
  const {
    sanitizePostContent,
  } = require('../../apps/backend/dist/libraries/helpers/src/utils/sanitize.post.content');
  const jsdomLoaded = () =>
    Object.keys(require.cache).some((path) => path.includes('/jsdom/lib/'));
  assert.equal(jsdomLoaded(), false);
  assert.equal(sanitizePostContent(''), '');
  assert.equal(jsdomLoaded(), false);
  for (let i = 0; i < 2; i++) {
    assert.equal(
      sanitizePostContent(
        '<p>text<img src="data:image/png;base64,AA=="><img src="https://example.test/ok.png"></p>'
      ),
      '<p>text<img src="https://example.test/ok.png"></p>'
    );
  }
  assert.equal(jsdomLoaded(), true);
});
