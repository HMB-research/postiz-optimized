import { Pool } from 'pg';
import { HistoryCipher } from './cipher';

export interface Job {
  id: string;
  run: string;
  kind: string;
  args: any[];
  history: string[];
  inbox: Signal[];
  status: string;
  result: any;
  error: string;
  started: Date;
}
export interface Signal {
  name: string;
  args: any[];
}
export interface Options {
  workflowId: string;
  args?: any[];
  workflowIdConflictPolicy?: string;
  signal?: string;
  signalArgs?: any[];
}

// Keep queue state outside Prisma's managed public schema.
export class JobStore extends HistoryCipher {
  readonly db: Pool;
  constructor(readonly url: string, secret: string) {
    super(secret);
    this.db = new Pool({ connectionString: url, max: 3 });
    this.db.on('error', (error) =>
      console.error('Queue connection lost', error.message)
    );
  }

  async init() {
    await this.db.query(`
      CREATE SCHEMA IF NOT EXISTS postiz_queue;
      CREATE TABLE IF NOT EXISTS postiz_queue.jobs (
        id text PRIMARY KEY, run uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
        kind text NOT NULL, args jsonb NOT NULL, post_id text,
        status text NOT NULL DEFAULT 'RUNNING',
        started timestamptz NOT NULL DEFAULT now(), due timestamptz DEFAULT now(),
        history text[] NOT NULL DEFAULT '{}', inbox jsonb NOT NULL DEFAULT '[]',
        finished timestamptz, result jsonb, error text
      );
      CREATE INDEX IF NOT EXISTS queue_due ON postiz_queue.jobs(due,run) WHERE status='RUNNING';
      CREATE INDEX IF NOT EXISTS queue_posts ON postiz_queue.jobs(post_id) WHERE status='RUNNING';
      CREATE OR REPLACE FUNCTION postiz_queue.wake() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_notify('postiz_due', ''); RETURN NULL; END $$;
      CREATE OR REPLACE TRIGGER wake AFTER INSERT OR UPDATE OF due ON postiz_queue.jobs
        FOR EACH STATEMENT EXECUTE FUNCTION postiz_queue.wake();
    `);
  }

  async start(kind: string, options: Options, parentRun?: string) {
    const { workflowId, args = [], signal, signalArgs = [] } = options;
    const inbox =
      signal && signal !== 'poke' ? [{ name: signal, args: signalArgs }] : [];
    const replace = options.workflowIdConflictPolicy === 'TERMINATE_EXISTING';
    // Signal delivery and creation share one atomic upsert. A signal may wake
    // a condition (due is null), but must never shorten a scheduled delay.
    const action = `DO UPDATE SET
      run=excluded.run, kind=excluded.kind, args=excluded.args, post_id=excluded.post_id,
      started=now(), due=now(), history='{}', inbox=excluded.inbox,
      status='RUNNING', finished=NULL, result=NULL, error=NULL
      WHERE jobs.status <> 'RUNNING' OR $6`;
    const params = [
      workflowId,
      kind,
      JSON.stringify(args),
      args[0]?.postId || null,
      JSON.stringify(inbox),
    ];
    const sql = `INSERT INTO postiz_queue.jobs AS jobs (id,kind,args,post_id,inbox)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT(id) `;
    if (parentRun) {
      // Lock the active parent until insertion to serialize with cancellation.
      const result = await this.db.query(
        `WITH parent AS (
          SELECT run FROM postiz_queue.jobs WHERE run=$6 AND status='RUNNING' FOR UPDATE
        ), child AS (
          INSERT INTO postiz_queue.jobs (id,kind,args,post_id,inbox)
          SELECT $1,$2,$3,$4,$5 FROM parent ON CONFLICT(id) DO NOTHING
        ) SELECT run FROM parent`,
        [...params, parentRun]
      );
      if (!result.rowCount) return;
    } else if (inbox.length) {
      // Reset a completed run or append to the current run while holding its row lock.
      await this.db.query(
        sql +
          `DO UPDATE SET
        inbox=CASE WHEN jobs.status='RUNNING' THEN jobs.inbox || excluded.inbox ELSE excluded.inbox END,
        due=CASE WHEN jobs.status='RUNNING' THEN coalesce(jobs.due,now()) ELSE now() END,
        run=CASE WHEN jobs.status='RUNNING' THEN jobs.run ELSE excluded.run END,
        history=CASE WHEN jobs.status='RUNNING' THEN jobs.history ELSE '{}' END,
        args=excluded.args, status='RUNNING', finished=NULL, result=NULL, error=NULL`,
        params
      );
    } else {
      await this.db.query(sql + action, [...params, replace]);
    }
    return this.handle(workflowId);
  }

  async lookup(id: string): Promise<Job> {
    const { rows } = await this.db.query(
      'SELECT * FROM postiz_queue.jobs WHERE id=$1',
      [id]
    );
    if (!rows.length) throw new Error('Workflow not found');
    return rows[0];
  }
  handle(id: string) {
    return {
      workflowId: id,
      describe: async () => ({
        status: { name: (await this.lookup(id)).status },
      }),
      result: async () => {
        const job = await this.lookup(id);
        if (job.status !== 'COMPLETED')
          throw new Error(job.error || job.status);
        return job.result;
      },
      terminate: () => this.terminateWorkflow(id),
    };
  }
  async terminateWorkflow(id: string) {
    await this.db.query(
      `UPDATE postiz_queue.jobs SET status='TERMINATED', finished=now(),
      due=NULL, history='{}', args='[]', inbox='[]' WHERE id=$1 AND status='RUNNING'`,
      [id]
    );
  }
  async *list({ query }: { query: string }) {
    const match = /^postId="([^"]+)" AND ExecutionStatus="Running"$/.exec(
      query
    );
    if (!match) throw new Error('Unsupported PostgreSQL workflow filter');
    const { rows } = await this.db.query(
      `SELECT id FROM postiz_queue.jobs
      WHERE post_id=$1 AND status='RUNNING'`,
      [match[1]]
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
