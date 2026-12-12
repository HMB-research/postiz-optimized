import { Pool } from 'pg';

// The Redis commands used by Postiz. SQL evaluates expiry while holding the
// conflicting row lock, so concurrent NX callers cannot both acquire a lease.
export class LiteCache {
  readonly db: Pool;
  private timer?: NodeJS.Timeout;
  constructor(url: string) {
    this.db = new Pool({ connectionString: url, max: 3 });
    this.db.on('error', (err) => console.error('Lite database', err.message));
  }
  async init() {
    await this.db.query(`
      CREATE SCHEMA IF NOT EXISTS postiz_lite;
      CREATE TABLE IF NOT EXISTS postiz_lite.cache(
        key text PRIMARY KEY, value text[] NOT NULL, expires timestamptz NOT NULL
      );
      CREATE INDEX IF NOT EXISTS expiry ON postiz_lite.cache(expires);
    `);
    this.timer = setInterval(() => {
      this.db
        .query('DELETE FROM postiz_lite.cache WHERE expires <= now()')
        .catch((err) => console.error('Cache cleanup', err.message));
    }, 60000).unref();
  }
  async close() {
    clearInterval(this.timer);
    await this.db.end();
  }
  async set(
    key: string,
    value: unknown,
    mode: string,
    seconds: number,
    nx?: string
  ) {
    if (
      mode !== 'EX' ||
      !Number.isInteger(seconds) ||
      seconds <= 0 ||
      (nx && nx !== 'NX')
    )
      throw Error('Unsupported cache options');
    const result = await this.db.query(
      `INSERT INTO postiz_lite.cache AS c VALUES ($1, ARRAY[$2::text], now()+$3*interval '1 second')
       ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires=excluded.expires
       WHERE NOT $4 OR c.expires <= clock_timestamp()`,
      [key, String(value), seconds, nx === 'NX']
    );
    return result.rowCount ? 'OK' : null;
  }
  async get(key: string) {
    const { rows } = await this.db.query(
      'SELECT value[1] FROM postiz_lite.cache WHERE key=$1 AND expires>now()',
      [key]
    );
    return rows[0]?.value ?? null;
  }
  async del(key: string) {
    return (
      await this.db.query(
        'DELETE FROM postiz_lite.cache WHERE key=$1 AND expires>now()',
        [key]
      )
    ).rowCount;
  }
  async rpush(key: string, value: string) {
    const { rows } = await this.db.query(
      `INSERT INTO postiz_lite.cache AS c VALUES ($1,ARRAY[$2::text],now()+interval '1 hour')
       ON CONFLICT(key) DO UPDATE SET
       value=CASE WHEN c.expires>now() THEN c.value||excluded.value ELSE excluded.value END,
       expires=CASE WHEN c.expires>now() THEN c.expires ELSE excluded.expires END
       RETURNING cardinality(value) AS count`,
      [key, value]
    );
    return rows[0].count;
  }
  async expire(key: string, seconds: number) {
    return (
      await this.db.query(
        "UPDATE postiz_lite.cache SET expires=now()+$2*interval '1 second' WHERE key=$1 AND expires>now()",
        [key, seconds]
      )
    ).rowCount;
  }
  async lrange(key: string, start: number, end: number) {
    const { rows } = await this.db.query(
      'SELECT value FROM postiz_lite.cache WHERE key=$1 AND expires>now()',
      [key]
    );
    return (rows[0]?.value ?? []).slice(
      start,
      end === -1 ? undefined : end + 1
    );
  }
}
