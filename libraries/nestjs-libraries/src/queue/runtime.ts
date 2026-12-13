// Adapter for the operations used by Postiz's current workflow definitions.
// Workflows are replayed from the beginning after a durable timer. Completed
// activities return their recorded result without executing provider code.
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import {
  ActivityFailure,
  ApplicationFailure,
  TimeoutFailure,
  TimeoutType,
} from '@temporalio/common';
import { msToNumber, Duration } from '@temporalio/common/lib/time';
import type { ActivityOptions } from '@temporalio/common';
import { Job, JobStore, Signal } from './store';
export { ActivityFailure, ApplicationFailure };

type Task = (...args: any[]) => Promise<any>;
type Entry = {
  name: string;
  time: number;
  value?: any;
  error?: { message: string; type?: string; timeout?: boolean };
  attempt?: number;
  pending?: 'timer' | 'activity' | 'retry';
  signals?: Signal[];
};
const context = new AsyncLocalStorage<Execution>();
const current = () => context.getStore()!;
const suspend = () => new Promise<never>(() => {});
const copy = (value: any) =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const emailAfter = new Map<string, number>();

// The build injects this clock into workflow code only, never provider code.
export class WorkflowDate extends Date {
  constructor(value?: any) {
    super(value === undefined ? WorkflowDate.now() : value);
  }
  static now() {
    return context.getStore()?.time ?? Date.now();
  }
}

export function proxyActivities(options: ActivityOptions) {
  return new Proxy(
    {},
    {
      get:
        (_, name: string) =>
        (...args: any[]) =>
          current().activity(name, args, options),
    }
  );
}
export const sleep = (duration: Duration) =>
  current().timer(msToNumber(duration));
export const defineSignal = (name: string) => name;
export const setHandler = (name: string, handler: Function) =>
  current().handlers.set(name, handler);
export const condition = (ready: () => boolean) => current().condition(ready);
export const patched = () => true;
export const workflowInfo = () => ({
  historyLength: current().cursor,
  continueAsNewSuggested: current().cursor > 200,
});
export const continueAsNew = (...args: any[]) => current().restart(args);
export const makeContinueAsNewFunc = () => continueAsNew;
export const CancellationScope = { nonCancellable: (fn: Task) => fn() };
export const startChild = (fn: Task, opts: any) =>
  current().spawn(fn.name, opts.args);
export const executeChild = (fn: Task, opts: any) =>
  current().join(fn.name, opts);

export class Execution {
  cursor = 0;
  time: number;
  handlers = new Map<string, Function>();
  private consumed = 0;
  private children: { kind: string; options: any }[] = [];
  private stop: () => void;
  private fail: (err: unknown) => void;

  constructor(
    private store: JobStore,
    private job: Job,
    private tasks: Map<string, Task>
  ) {
    this.time = job.started.getTime();
  }

  run(fn: Task): Promise<void> {
    // A suspended operation never rejects into the workflow's application
    // catch blocks. Its continuation becomes unreachable when this turn ends.
    return new Promise((resolve, reject) => {
      this.stop = resolve;
      this.fail = reject;
      context
        .run(this, async () => {
          try {
            const value = await fn(...copy(this.job.args));
            await this.finish('COMPLETED', value);
          } catch (error) {
            const cause =
              error instanceof ActivityFailure ? error.cause : error;
            await this.finish(
              'FAILED',
              null,
              cause instanceof Error ? cause.message : String(error)
            );
          }
        })
        .catch(reject);
    });
  }

  // Every checkpoint fences cancellation and replacement by matching the run.
  // Never feed a database failure back to a workflow as a provider failure.
  private async update(set: string, params: any[] = []) {
    try {
      const result = await this.store.db.query(
        'UPDATE postiz_queue.jobs SET ' +
          set +
          " WHERE run=$1 AND status='RUNNING'",
        [this.job.run, ...params]
      );
      if (result.rowCount) return;
      this.stop();
    } catch (err) {
      this.fail(err);
    }
    return suspend();
  }

  private async finish(status: string, value: any, error?: string) {
    await this.update(
      `status=$2, result=$3, error=$4, finished=now(), due=NULL,
      args='[]', history='{}', inbox='[]'`,
      [status, JSON.stringify(value ?? null), error]
    );
    this.stop();
  }

  async restart(args: any[]) {
    await this.update(
      `args=$2, started=now(), history='{}', due=now(),
      inbox=(SELECT coalesce(jsonb_agg(value ORDER BY n),'[]') FROM
        jsonb_array_elements(inbox) WITH ORDINALITY AS e(value,n) WHERE n>$3)`,
      [JSON.stringify(args), this.consumed]
    );
    this.stop();
    return suspend();
  }

  private next(name: string): Entry | undefined {
    const index = this.cursor++;
    const data = this.job.history[index];
    if (!data) return;
    const step: Entry = this.store.decode(this.job.run, index, data);
    if (step.name !== name)
      throw new Error('Queue history mismatch at step ' + index);
    this.time = step.time;
    return step;
  }

  private async save(step: Entry, delay?: number) {
    const index = this.cursor - 1;
    this.time = step.time;
    const data = this.store.encode(this.job.run, index, step);
    await this.update(
      'history[$2]=$3' +
        (delay === undefined
          ? ''
          : ", due=now()+$4::double precision * interval '1 millisecond'"),
      delay === undefined ? [index + 1, data] : [index + 1, data, delay]
    );
    if (delay !== undefined) {
      this.stop();
      return suspend();
    }
  }

  private deliver(signals: Signal[]) {
    this.consumed += signals.length;
    for (const signal of signals)
      this.handlers.get(signal.name)?.(...signal.args);
  }

  async condition(ready: () => boolean) {
    const step = this.next('condition');
    const signals = step?.signals ?? this.job.inbox.slice(this.consumed);
    this.deliver(signals);
    if (ready()) {
      if (!step)
        await this.save({ name: 'condition', signals, time: Date.now() });
      return;
    }
    // A signal between the initial SELECT and this write must not be lost.
    // Automation state lives in PostgreSQL. At idle it can discard its journal.
    await this.update(
      `due=CASE WHEN jsonb_array_length(inbox)>$2 THEN now() END,
      history='{}', inbox=(SELECT coalesce(jsonb_agg(value ORDER BY n),'[]') FROM
        jsonb_array_elements(inbox) WITH ORDINALITY AS e(value,n) WHERE n>$2)`,
      [this.consumed]
    );
    this.stop();
    return suspend();
  }

  async timer(ms: number) {
    const step = this.next('sleep');
    if (!step && ms > 0) {
      return this.save(
        { name: 'sleep', pending: 'timer', time: Date.now() },
        ms
      );
    }
    const signals = step?.signals ?? this.job.inbox.slice(this.consumed);
    if (!step || step.pending)
      await this.save({ name: 'sleep', time: Date.now(), signals });
    this.deliver(signals);
  }

  private result(step: Entry) {
    if (!step.error) return copy(step.value);
    const { message, type, timeout } = step.error;
    const cause = timeout
      ? new TimeoutFailure(message, 'entered', TimeoutType.START_TO_CLOSE)
      : ApplicationFailure.create({ message, type });
    throw new ActivityFailure(
      message,
      step.name,
      undefined,
      'NON_RETRYABLE_FAILURE',
      'postgres',
      cause
    );
  }

  async activity(name: string, args: any[], opts: ActivityOptions) {
    const step = this.next(name);
    if (step && !step.pending) return this.result(step);
    const task = this.tasks.get(name);
    if (!task) throw new Error('Unknown activity ' + name);
    const attempt = (step?.attempt || 0) + 1;
    const policy = opts.retry;
    const queue = opts.taskQueue;
    if (queue === 'email' || queue === 'email-bulk') {
      await wait(Math.max(0, (emailAfter.get(queue) || 0) - Date.now()));
      emailAfter.set(queue, Date.now() + (queue === 'email' ? 334 : 500));
    }
    let entry: Entry;
    // A previous process may have died after publishing but before saving
    // the provider response. Treat the outcome as unknown, never re-send.
    if (step?.pending === 'activity' && policy?.maximumAttempts === 1) {
      entry = {
        name,
        time: Date.now(),
        error: { message: 'Activity interrupted', timeout: true },
      };
    } else {
      await this.save({ name, time: Date.now(), pending: 'activity', attempt });
      let timer: NodeJS.Timeout;
      try {
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new TimeoutFailure(
                  'Activity timed out',
                  'entered',
                  TimeoutType.START_TO_CLOSE
                )
              ),
            msToNumber(opts.startToCloseTimeout)
          );
        });
        const value = await Promise.race([task(...args), deadline]);
        entry = { name, time: Date.now(), value };
      } catch (err) {
        const timeout = err instanceof TimeoutFailure;
        if (
          !timeout &&
          !(err instanceof ApplicationFailure && err.nonRetryable) &&
          attempt < (policy?.maximumAttempts ?? 3)
        ) {
          const delay = Math.min(
            msToNumber(policy?.maximumInterval ?? '2 minutes'),
            msToNumber(policy?.initialInterval ?? '1 second') *
              Math.pow(policy?.backoffCoefficient ?? 2, attempt - 1)
          );
          return this.save(
            { name, time: Date.now(), pending: 'retry', attempt },
            delay
          );
        }
        entry = {
          name,
          time: Date.now(),
          error: {
            type: err instanceof ApplicationFailure ? err.type : undefined,
            message: err instanceof Error ? err.message : String(err),
            timeout,
          },
        };
      } finally {
        clearTimeout(timer);
      }
    }
    await this.save(entry);
    // Token refresh has no natural end. Start a fresh history after a
    // successful rotation so the next pass reads the new expiry from SQL.
    if (
      name === 'refreshToken' &&
      this.job.kind === 'refreshTokenWorkflow' &&
      !entry.error &&
      this.cursor >= 100
    ) {
      return this.restart(this.job.args);
    }
    return this.result(entry);
  }

  async spawn(kind: string, args: any[]) {
    if (this.next('spawn')) return;
    const workflowId = 'repeat_' + this.job.run + '_' + this.cursor;
    if (!(await this.store.start(kind, { workflowId, args }, this.job.run))) {
      this.stop();
      return suspend();
    }
    await this.save({ name: 'spawn', time: Date.now() });
  }

  // Clipping uses Promise.all(executeChild(...)). Dispatch the whole batch
  // before releasing this single worker so the children can run independently.
  join(kind: string, options: any) {
    this.children.push({ kind, options });
    return Promise.resolve().then(async () => {
      if (!this.children.length) return;
      const batch = this.children.splice(0);
      if (this.next('children')) return;
      for (const child of batch) {
        if (
          !(await this.store.start(child.kind, child.options, this.job.run))
        ) {
          this.stop();
          return suspend();
        }
      }
      const ids = batch.map((child) => child.options.workflowId);
      const result = await this.store.db.query(
        "SELECT 1 FROM postiz_queue.jobs WHERE id=ANY($1) AND status='RUNNING' LIMIT 1",
        [ids]
      );
      if (result.rowCount) {
        await this.update("due=now()+interval '5 seconds'");
        this.stop();
        return suspend();
      }
      await this.save({ name: 'children', time: Date.now() });
    });
  }
}
