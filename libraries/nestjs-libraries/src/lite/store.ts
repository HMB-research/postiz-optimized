import { DBOS, DBOSClient } from '@dbos-inc/dbos-sdk';
import { Client, Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { HistoryCipher } from '../queue/cipher';
import type { Options } from '../queue/store';
import { LiteDispatch } from './dispatch';
import { activeWorkflowCount, execute, Task } from './runtime';

const active = ['PENDING', 'ENQUEUED', 'DELAYED'];
const queue = 'postiz';
const version = 'lite-v1';

// DBOS owns timers, recovery and step history. Keep a separate index because
// Postiz reuses logical IDs when a post is edited and DBOS run IDs are unique.
export class LiteStore {
  readonly cipher: HistoryCipher;
  private owner: Client;
  private workflows: Record<string, Task>;
  private dispatch: LiteDispatch;
  private cleanup?: NodeJS.Timeout;
  private producer?: DBOSClient;
  private standbySleep = false;
  private closed = false;
  constructor(
    readonly db: Pool,
    private url: string,
    secret: string
  ) {
    this.cipher = new HistoryCipher(secret, 'postiz-lite-v1:');
  }

  async connectProducer(workflows = require('./workflows')) {
    this.workflows = workflows;
    this.producer = await DBOSClient.create({
      systemDatabaseUrl: this.url,
      systemDatabasePoolSize: 2,
    });
  }

  async launch(tasks: Map<string, Task>, workflows = require('./workflows')) {
    this.owner = new Client({ connectionString: this.url });
    await this.owner.connect();
    this.owner.on('error', () => process.exit(1));
    const lock = await this.owner.query(
      'SELECT pg_try_advisory_lock(17310,112) AS owned'
    );
    if (!lock.rows[0].owned) {
      await this.owner.end();
      throw Error('A scheduler already owns this database');
    }
    await this.db.query(`
      CREATE SCHEMA IF NOT EXISTS postiz_lite;
      CREATE TABLE IF NOT EXISTS postiz_lite.runs (
        id text PRIMARY KEY, run text UNIQUE NOT NULL, post_id text, cancelled boolean DEFAULT false
      );
      CREATE INDEX IF NOT EXISTS lite_posts ON postiz_lite.runs(post_id);
      CREATE TABLE IF NOT EXISTS postiz_lite.claims (
        run text, step integer, PRIMARY KEY(run,step)
      );
      CREATE TABLE IF NOT EXISTS postiz_lite.signals (
        id text, seq bigserial PRIMARY KEY, data text NOT NULL
      );
      CREATE INDEX IF NOT EXISTS lite_signals ON postiz_lite.signals(id,seq);
    `);
    this.workflows = workflows;
    DBOS.setConfig({
      name: queue,
      applicationVersion: version,
      systemDatabaseUrl: this.url,
      systemDatabasePoolSize: 5,
      notificationCoalesceMs: 60000,
      schedulerPollingIntervalMs: 3600000,
      enableOTLP: false,
      logLevel: 'warn',
    });
    for (const [kind, fn] of Object.entries(this.workflows)) {
      if (typeof fn !== 'function') continue;
      DBOS.registerWorkflow(
        async (payload: string) => {
          const run = DBOS.workflowID!;
          const { id, args } = this.cipher.decode(run, -1, payload);
          const value = await execute(
            { store: this, run, id, kind, args, tasks },
            fn
          );
          return this.cipher.encode(run, -2, { value });
        },
        { name: kind, serialization: 'portable' }
      );
    }
    await DBOS.launch();
    // A resumed queue waits one interval before its first claim.
    await DBOS.registerQueue(queue, { minPollingIntervalMs: 250 });
    this.dispatch = new LiteDispatch(this.owner);
    await this.dispatch.start();
    this.cleanup = setInterval(
      () =>
        this.prune().catch((err) =>
          console.error('Lite history cleanup', err.message)
        ),
      3600000
    ).unref();
  }

  markStandbySleep() {
    this.standbySleep = true;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.producer) return this.producer.destroy();
    clearInterval(this.cleanup);
    await this.dispatch?.close();
    await DBOS.shutdown({ workflowCompletionTimeoutMS: 1000 });
    if (this.standbySleep) {
      // Planned standby sleep interrupts parked DBOS.sleep / DBOS.recv-timeout
      // workflows; undo one recovery attempt so the next wake does not exhaust
      // DBOS's 100-attempt crash dead-letter limit over days of sleep/wake cycles.
      // DBOS.recv writes its timeout marker as DBOS.sleep with completed_at ==
      // started_at and stores the real wake deadline in output (epoch ms).
      await this.owner.query(
        `UPDATE dbos.workflow_status s
         SET recovery_attempts = GREATEST(0, COALESCE(recovery_attempts, 1) - 1)
         WHERE s.application_name = $1
           AND s.status = 'PENDING'
           AND NOT EXISTS (
             SELECT 1 FROM dbos.notifications n
             WHERE n.destination_uuid = s.workflow_uuid AND n.consumed = false
           )
           AND EXISTS (
             SELECT 1 FROM (
               SELECT
                 function_name,
                 CASE
                   WHEN function_name = 'DBOS.sleep' AND output ~ '^[0-9]+$'
                     THEN GREATEST(COALESCE(completed_at_epoch_ms, 0), output::bigint)
                   ELSE completed_at_epoch_ms
                 END AS wake_at_epoch_ms
               FROM dbos.operation_outputs o
               WHERE o.workflow_uuid = s.workflow_uuid
               ORDER BY o.function_id DESC
               LIMIT 1
             ) last_op
             WHERE last_op.function_name = 'DBOS.sleep'
               AND last_op.wake_at_epoch_ms > $2
           )`,
        [queue, Date.now()]
      );
    }
    await this.owner.end();
  }

  async idleStatus(
    leadMs: number
  ): Promise<{ idle: boolean; nextWakeEpochMs: number | null }> {
    if (activeWorkflowCount() > 0) {
      return { idle: false, nextWakeEpochMs: null };
    }
    const now = Date.now();
    const threshold = now + Math.max(0, leadMs);
    const {
      rows: [row],
    } = await this.db.query(
      `WITH pending AS (
         SELECT
           s.name,
           o.function_name,
           CASE
             WHEN o.function_name = 'DBOS.sleep' AND o.output ~ '^[0-9]+$'
               THEN GREATEST(COALESCE(o.completed_at_epoch_ms, 0), o.output::bigint)
             ELSE o.completed_at_epoch_ms
           END AS wake_at_epoch_ms,
           EXISTS (
             SELECT 1 FROM dbos.notifications n
             WHERE n.destination_uuid = s.workflow_uuid AND n.consumed = false
           ) AS has_unconsumed_msg
         FROM dbos.workflow_status s
         LEFT JOIN LATERAL (
           SELECT function_name, completed_at_epoch_ms, output
           FROM dbos.operation_outputs
           WHERE workflow_uuid = s.workflow_uuid
           ORDER BY function_id DESC
           LIMIT 1
         ) o ON true
         WHERE s.application_name = $1 AND s.status = 'PENDING'
       ),
       delayed AS (
         SELECT MIN(delay_until_epoch_ms) AS next_delayed
         FROM dbos.workflow_status
         WHERE application_name = $1
           AND status = 'DELAYED'
           AND delay_until_epoch_ms IS NOT NULL
       ),
       enqueued AS (
         SELECT EXISTS(
           SELECT 1 FROM dbos.workflow_status
           WHERE application_name = $1 AND status = 'ENQUEUED'
         ) AS has_enqueued
       )
       SELECT
         e.has_enqueued,
         (SELECT COUNT(*)::int FROM pending
          WHERE function_name IS DISTINCT FROM 'DBOS.sleep'
             OR has_unconsumed_msg
             OR wake_at_epoch_ms IS NULL
             OR wake_at_epoch_ms <= $2) AS busy_pending,
         (SELECT MIN(wake_at_epoch_ms) FROM pending p
          WHERE p.function_name = 'DBOS.sleep'
            AND NOT p.has_unconsumed_msg
            AND p.wake_at_epoch_ms IS NOT NULL
            AND (
              p.name <> 'missingPostWorkflow'
              OR EXISTS (
                SELECT 1 FROM "Post" post
                WHERE post.state = 'QUEUE'
                  AND post."deletedAt" IS NULL
                  AND post."parentPostId" IS NULL
                  AND post."publishDate" >= (to_timestamp($3 / 1000.0) AT TIME ZONE 'UTC') - interval '2 days'
                  AND post."publishDate" <= (to_timestamp(p.wake_at_epoch_ms / 1000.0) AT TIME ZONE 'UTC')
              )
            )) AS next_sleep,
         d.next_delayed
       FROM enqueued e, delayed d`,
      [queue, threshold, now]
    );
    const candidates = [row?.next_sleep, row?.next_delayed]
      .filter((v) => v !== null && v !== undefined)
      .map(Number)
      .filter(Number.isFinite);
    const nextWakeEpochMs = candidates.length ? Math.min(...candidates) : null;
    const idle =
      activeWorkflowCount() === 0 &&
      !row?.has_enqueued &&
      Number(row?.busy_pending || 0) === 0 &&
      (nextWakeEpochMs === null || nextWakeEpochMs > threshold);
    return { idle, nextWakeEpochMs };
  }

  private async prune() {
    const { rows } = await this.db.query(
      `SELECT workflow_uuid FROM dbos.workflow_status
      WHERE application_name=$1 AND completed_at < extract(epoch FROM now()-interval '7 days')*1000
      LIMIT 500`,
      [queue]
    );
    if (rows.length)
      await DBOS.deleteWorkflows(rows.map((r) => r.workflow_uuid));
    await this.db.query(`DELETE FROM postiz_lite.claims c WHERE NOT EXISTS
      (SELECT FROM dbos.workflow_status WHERE workflow_uuid=c.run)`);
    await this.db.query(`DELETE FROM postiz_lite.runs r WHERE NOT EXISTS
      (SELECT FROM dbos.workflow_status WHERE workflow_uuid=r.run)`);
  }

  async start(
    kind: string,
    opts: Options,
    source?: { run: string; consumed?: string; child?: string }
  ) {
    if (
      !Object.hasOwn(this.workflows, kind) ||
      typeof this.workflows[kind] !== 'function'
    )
      throw Error('Unknown workflow ' + kind);
    const { workflowId: id, args = [], signal, signalArgs = [] } = opts;
    const client = await this.db.connect();
    let cancel: string | undefined;
    let run: string;
    try {
      await client.query('BEGIN');
      // Serialize even the first concurrent creation for a given logical ID.
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
        [id]
      );
      if (source) {
        const parent = await client.query(
          'SELECT id FROM postiz_lite.runs WHERE run=$1 AND NOT cancelled FOR UPDATE',
          [source.run]
        );
        if (!parent.rowCount) throw Error('Superseded workflow');
      }
      const {
        rows: [old],
      } = await client.query(
        `SELECT r.*,s.status FROM postiz_lite.runs r
        JOIN dbos.workflow_status s ON s.workflow_uuid=r.run WHERE r.id=$1 FOR UPDATE OF r`,
        [id]
      );
      const running = old && !old.cancelled && active.includes(old.status);
      const replace = opts.workflowIdConflictPolicy === 'TERMINATE_EXISTING';
      if (
        (running && !replace && !source?.consumed) ||
        (source?.child && old)
      ) {
        run = old.run;
      } else {
        if (replace && running) cancel = old.run;
        run = source?.child ?? randomUUID();
        await client.query(
          `INSERT INTO postiz_lite.runs(id,run,post_id) VALUES($1,$2,$3)
          ON CONFLICT(id) DO UPDATE SET run=excluded.run,post_id=excluded.post_id,cancelled=false`,
          [id, run, args[0]?.postId ?? null]
        );
        await client.query(
          'DELETE FROM postiz_lite.signals WHERE id=$1 AND ($2::bigint IS NULL OR seq<=$2)',
          [id, source?.consumed ?? null]
        );
        // Keep future posts in PostgreSQL until due. The workflow rechecks
        // the post at dispatch and still handles any remaining wait on replay.
        let delayUntil: string | null = null;
        const post = args[0];
        if (['postWorkflowV112', 'postWorkflowV113'].includes(kind) && !post?.postNow) {
          const { rows } = await client.query(
            `SELECT (extract(epoch FROM "publishDate") * 1000)::bigint AS due
             FROM "Post" WHERE id=$1 AND "organizationId"=$2
             AND state='QUEUE' AND "deletedAt" IS NULL
             AND "publishDate" > (now() AT TIME ZONE 'UTC')`,
            [post.postId, post.organizationId]
          );
          delayUntil = rows[0]?.due ?? null;
        }
        await client.query(
          `SELECT dbos.enqueue_workflow($1,$2,ARRAY[to_json($3::text)],
          workflow_id=>$4,app_version=>$5,application_name=>$2,
          delay_until_epoch_ms=>$6::bigint)`,
          [
            kind,
            queue,
            this.cipher.encode(run, -1, { id, args }),
            run,
            version,
            delayUntil,
          ]
        );
      }
      if (signal && signal !== 'poke') {
        // Keep payloads across a digest rollover. The notification only wakes
        // the receiver. An early wake can never shorten a scheduled sleep.
        await client.query(
          'INSERT INTO postiz_lite.signals(id,data) VALUES($1,$2)',
          [id, this.cipher.encode(id, -3, { name: signal, args: signalArgs })]
        );
        await client.query("SELECT dbos.send_message($1,'true'::json,'wake')", [
          run,
        ]);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    if (cancel) await (this.producer ?? DBOS).cancelWorkflow(cancel);
    return { ...this.handle(id), run };
  }

  async terminateWorkflow(id: string) {
    const { rows } = await this.db.query(
      'UPDATE postiz_lite.runs SET cancelled=true WHERE id=$1 RETURNING run',
      [id]
    );
    if (rows.length) await (this.producer ?? DBOS).cancelWorkflow(rows[0].run);
  }

  private async lookup(id: string) {
    const {
      rows: [row],
    } = await this.db.query(
      `SELECT r.run,r.cancelled,s.status
      FROM postiz_lite.runs r JOIN dbos.workflow_status s ON r.run=s.workflow_uuid WHERE r.id=$1`,
      [id]
    );
    if (!row) throw Error('Workflow not found');
    return row;
  }
  handle(id: string) {
    return {
      workflowId: id,
      describe: async () => {
        const { cancelled, status } = await this.lookup(id);
        const name =
          cancelled || status === 'CANCELLED'
            ? 'TERMINATED'
            : active.includes(status)
              ? 'RUNNING'
              : status === 'SUCCESS'
                ? 'COMPLETED'
                : 'FAILED';
        return { status: { name } };
      },
      result: async () => {
        const { run } = await this.lookup(id);
        const result = this.producer
          ? await this.producer.retrieveWorkflow<string>(run).getResult()
          : await DBOS.getResult<string>(run);
        return this.cipher.decode(run, -2, result).value;
      },
      terminate: () => this.terminateWorkflow(id),
    };
  }
  async *list({ query }: { query: string }) {
    const match = /^postId="([^"]+)" AND ExecutionStatus="Running"$/.exec(
      query
    );
    if (!match) throw Error('Unsupported workflow filter');
    const { rows } = await this.db.query(
      `SELECT id FROM postiz_lite.runs r
      JOIN dbos.workflow_status s ON r.run=s.workflow_uuid
      WHERE post_id=$1 AND NOT cancelled AND s.status=ANY($2)`,
      [match[1], active]
    );
    for (const { id } of rows) yield { workflowId: id };
  }
  readonly client = {
    getWorkflowHandle: async (id: string) => this.handle(id),
    getRawClient: () => ({
      workflow: {
        start: this.start.bind(this),
        signalWithStart: this.start.bind(this),
        list: this.list.bind(this),
      },
    }),
  };
}
