import { DBOS } from '@dbos-inc/dbos-sdk';
import type { Client } from 'pg';

// The SDK keeps running workflows, deadline checks and DELAYED promotion
// alive when event receivers stop. Only pause the empty dequeue loop.
export class LiteDispatch {
  private stopped = false;
  private notified = false;
  private wake?: () => void;
  private loop?: Promise<void>;

  constructor(private readonly owner: Client) {}

  async start() {
    // Listen on the existing scheduler lock connection. The trigger fires
    // both for immediate inserts and when DBOS promotes a future post.
    await this.owner.query(`
      CREATE OR REPLACE FUNCTION postiz_lite.wake_dispatch() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_notify('postiz_lite_ready', '');
        RETURN NULL;
      END $$;
      CREATE OR REPLACE TRIGGER postiz_lite_ready
        AFTER INSERT OR UPDATE OF status ON dbos.workflow_status
        FOR EACH ROW WHEN (NEW.status = 'ENQUEUED' AND NEW.queue_name = 'postiz')
        EXECUTE FUNCTION postiz_lite.wake_dispatch();
      LISTEN postiz_lite_ready;
    `);
    this.owner.on('notification', this.notify);
    this.loop = this.monitor();
  }

  private notify = () => {
    this.notified = true;
    this.wake?.();
  };

  private async monitor() {
    let running = true;
    while (!this.stopped) {
      // Check the durable queue periodically even if a notification is lost.
      // While active, batch notifications until the next idle check.
      if (running || !this.notified) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, running ? 3000 : 5000);
          this.wake = () => {
            if (running && !this.stopped) return;
            clearTimeout(timer);
            resolve();
          };
        });
        this.wake = undefined;
      }
      if (this.stopped) break;
      this.notified = false;
      try {
        const ready = await this.owner.query(
          `SELECT 1 FROM dbos.workflow_status
           WHERE queue_name='postiz' AND status='ENQUEUED' LIMIT 1`
        );
        if (ready.rowCount && !running) {
          await DBOS.initEventReceivers();
          running = true;
        } else if (!ready.rowCount && running) {
          await DBOS.deactivateEventReceivers();
          running = false;
        }
        // An enqueue during the query or shutdown sets notified again.
        // Recheck immediately before entering the idle wait.
      } catch (error) {
        console.error(
          'Lite queue monitor',
          error instanceof Error ? error.message : 'unknown error'
        );
      }
    }
  }

  async close() {
    this.stopped = true;
    this.owner.off('notification', this.notify);
    this.wake?.();
    await this.loop;
  }
}
