const { createServer } = require('node:http');
const fs = require('node:fs');

// Keep one V8 process. API-only users never initialize Next. Personalized
// pages still go through Next's proxy, cookie and organization checks.
async function prepare() {
  let conf;
  const reqFiles = '/app/apps/frontend/.next/required-server-files.json';
  if (fs.existsSync(reqFiles)) {
    const parsed = JSON.parse(fs.readFileSync(reqFiles, 'utf8'));
    if (parsed?.config?.output === 'standalone') {
      conf = parsed.config;
      process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(conf);
    }
  }
  const app = require('next')({
    dir: '/app/apps/frontend',
    dev: false,
    hostname: '127.0.0.1',
    port: 4200,
    ...(conf ? { conf } : {}),
  });
  await app.prepare();
  return app;
}

exports.frontend = () => {
  let ready;
  const server = createServer(async (req, res) => {
    try {
      ready ??= prepare().catch((err) => {
        ready = undefined;
        throw err;
      });
      const app = await ready;
      await app.getRequestHandler()(req, res);
    } catch (error) {
      console.error('Frontend request failed', error.message);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  }).listen(4200, '127.0.0.1');
  return {
    async close() {
      server.closeIdleConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
      if (ready) {
        try {
          const app = await ready;
          await app.close?.();
        } catch {}
      }
    },
  };
};

// Private Unix socket for postiz-gateway standby supervision: reports DBOS
// idle status + earliest wake deadline and accepts clean shutdown requests.
exports.control = (socketPath, checkIdle, onShutdown) => {
  try {
    fs.unlinkSync(socketPath);
  } catch {}
  let shuttingDown = false;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/idle') {
        const leadMs = Math.max(0, Number(url.searchParams.get('lead') || 0));
        const status = shuttingDown
          ? { idle: false, nextWakeEpochMs: null }
          : await checkIdle(leadMs);
        const body = JSON.stringify(status);
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          connection: 'close',
        });
        res.end(body);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/shutdown') {
        res.writeHead(200, { 'content-length': 0, connection: 'close' });
        res.end();
        if (!shuttingDown) {
          shuttingDown = true;
          setImmediate(() => onShutdown());
        }
        return;
      }
      res.writeHead(404, { 'content-length': 0, connection: 'close' });
      res.end();
    } catch (error) {
      console.error('Lite control failed', error.message);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-length': 0, connection: 'close' });
      }
      res.end();
    }
  });
  server.listen(socketPath, () => {
    try {
      fs.chmodSync(socketPath, 0o600);
    } catch {}
  });
  return {
    async close() {
      server.closeIdleConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
      try {
        fs.unlinkSync(socketPath);
      } catch {}
    },
  };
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

    const schemaSqlPath = '/app/schema.sql';
    const manifestPath = '/app/schema-manifest.json';
    if (!fs.existsSync(schemaSqlPath) || !fs.existsSync(manifestPath)) {
      return;
    }
    const {
      rows: [orgTable],
    } = await db.query(`SELECT to_regclass('public."Organization"') AS name`);
    if (!orgTable.name) {
      const sql = fs.readFileSync(schemaSqlPath, 'utf8');
      await db.query('BEGIN');
      try {
        await db.query(sql);
        await db.query('COMMIT');
      } catch (err) {
        await db.query('ROLLBACK').catch(() => {});
        throw err;
      }
      console.log('Initialized Postiz Lite schema');
      return;
    }

    const expected = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const { rows: colRows } = await db.query(
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'`
    );
    const actual = new Map();
    for (const { table_name, column_name } of colRows) {
      let set = actual.get(table_name);
      if (!set) {
        set = new Set();
        actual.set(table_name, set);
      }
      set.add(column_name);
    }
    const missing = [];
    for (const [table, cols] of Object.entries(expected)) {
      const present = actual.get(table);
      if (!present) {
        missing.push(`table ${table}`);
        continue;
      }
      for (const col of cols) {
        if (!present.has(col)) missing.push(`${table}.${col}`);
      }
    }
    if (missing.length) {
      throw Error(
        `Database schema is behind this image (missing ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ` and ${missing.length - 8} more` : ''}). Run prisma db push with the migrate/runtime target before starting Lite.`
      );
    }
  })()
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    })
    .finally(() => db.end());
}
