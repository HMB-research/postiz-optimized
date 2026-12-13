import {
  Injectable,
  Module,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { WorkflowService } from '@gitroom/nestjs-libraries/temporal/bindings';
import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { activities } from '@gitroom/orchestrator/activities';
import { Execution } from './runtime';
import { Job, JobStore } from './store';

@Injectable()
export class Dispatcher implements OnApplicationBootstrap, OnModuleDestroy {
  private child?: ChildProcessWithoutNullStreams;
  private closing = false;
  private active?: Promise<void>;
  private lastActivity = Date.now();

  // Quiesce before Nest starts destroying the activity providers. Any run
  // received after this fence stays due in SQL for the next process.
  beginStandby(idleMs: number) {
    if (this.closing || this.active || Date.now() - this.lastActivity < idleMs)
      return false;
    this.closing = true;
    return true;
  }
  private readonly tasks = new Map<string, (...args: any[]) => Promise<any>>();

  constructor(private store: JobStore, private modules: ModuleRef) {}

  async onApplicationBootstrap() {
    const workflows = require('./workflows');
    for (const type of activities) {
      const instance = this.modules.get<any>(type, { strict: false });
      for (const name of Object.getOwnPropertyNames(type.prototype)) {
        if (name !== 'constructor' && typeof instance[name] === 'function')
          this.tasks.set(name, instance[name].bind(instance));
      }
    }
    const child = (this.child = spawn('postiz-dispatch', [], {
      env: { PATH: process.env.PATH, QUEUE_DATABASE_URL: this.store.url },
    }));
    child.stderr.pipe(process.stderr, { end: false });
    const lines = createInterface({ input: child.stdout });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', () => {
        if (!this.closing) {
          console.error('PostgreSQL dispatcher stopped. Restarting backend.');
          process.exit(1);
        }
      });
      lines.on('line', (run) => {
        if (this.closing) return;
        if (run === 'ready') {
          console.log('PostgreSQL dispatcher ready');
          resolve();
          return;
        }
        this.active = this.dispatch(run, workflows)
          .then(() => {
            this.active = undefined;
            this.lastActivity = Date.now();
            if (!this.closing) child.stdin.write(run + '\n');
          })
          .catch((error) => {
            console.error('PostgreSQL dispatch failed', error.message);
            child.kill();
          });
      });
    });
  }

  private async dispatch(run: string, workflows: Record<string, Function>) {
    const { rows } = await this.store.db.query<Job>(
      "SELECT * FROM postiz_queue.jobs WHERE run=$1 AND status='RUNNING' AND due<=now()",
      [run]
    );
    if (!rows.length) return;
    const job = rows[0];
    const fn = workflows[job.kind];
    if (typeof fn !== 'function')
      throw new Error('Unsupported workflow ' + job.kind);
    await new Execution(this.store, job, this.tasks).run(fn as any);
  }

  async onModuleDestroy() {
    this.closing = true;
    await this.active;
    this.child?.kill();
    await this.store.db.end();
  }
}

@Module({
  providers: [
    ...activities,
    {
      provide: JobStore,
      useFactory: async () => {
        const url = new URL(process.env.DATABASE_URL!);
        url.searchParams.delete('connection_limit');
        const store = new JobStore(url.href, process.env.JWT_SECRET!);
        await store.init();
        return store;
      },
    },
    { provide: WorkflowService, useExisting: JobStore },
    Dispatcher,
  ],
  exports: [WorkflowService],
})
export class QueueModule {}
