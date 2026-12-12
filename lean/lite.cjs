const { createServer } = require('node:http');

// Keep one V8 process. API-only users never initialize Next. Personalized
// pages still go through Next's proxy, cookie and organization checks.
async function prepare() {
  const app = require('next')({
    dir: '/app/apps/frontend',
    dev: false,
    hostname: '127.0.0.1',
    port: 4200,
  });
  await app.prepare();
  return app.getRequestHandler();
}

exports.frontend = () => {
  let ready;
  createServer(async (req, res) => {
    try {
      ready ??= prepare().catch((err) => {
        ready = undefined;
        throw err;
      });
      const handle = await ready;
      await handle(req, res);
    } catch (error) {
      console.error('Frontend request failed', error.message);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  }).listen(4200, '127.0.0.1');
};

if (require.main === module) {
  const { Client } = require('pg');
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  (async () => {
    await db.connect();
    const { rows } = await db.query(
      "SELECT to_regnamespace('postiz_lite') IS NOT NULL AND to_regnamespace('postiz_queue') IS NULL AS lite"
    );
    if (!rows[0].lite) throw Error('Use a new Postiz Lite database');
  })()
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    })
    .finally(() => db.end());
}
