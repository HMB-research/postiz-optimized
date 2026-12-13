const { createServer } = require('node:http');
const assert = require('node:assert/strict');
assert.equal(process.env.RUN_CRON, '');
assert.equal(process.env.POSTIZ_LITE_WORKER_IDLE_SECONDS, '0');
assert.equal(
  new URL(process.env.DATABASE_URL).searchParams.get('connection_limit'),
  '2'
);
createServer(async (req, res) => {
  if (req.url === '/crash') process.exit(1);
  res.setHeader('x-worker', process.pid);
  res.setHeader('x-path', req.url);
  if (req.url === '/stream') {
    res.write('started');
    setTimeout(() => res.end('done'), 700);
  } else {
    req.pipe(res);
  }
}).listen(process.env.POSTIZ_LITE_WORKER_SOCKET, () => process.send('ready'));
