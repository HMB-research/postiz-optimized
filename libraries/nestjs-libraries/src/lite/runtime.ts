import { DBOS } from '@dbos-inc/dbos-sdk';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import {
  ActivityFailure,
  ApplicationFailure,
  ActivityOptions,
  TimeoutFailure,
  TimeoutType,
} from '@temporalio/common';
import { msToNumber, Duration } from '@temporalio/common/lib/time';
import type { LiteStore } from './store';
export { ActivityFailure, ApplicationFailure };
export type Task = (...args: any[]) => Promise<any>;
type Run = {
  store: LiteStore;
  run: string;
  id: string;
  kind: string;
  args: any[];
  tasks: Map<string, Task>;
};
type State = Run & {
  time: number;
  cursor: number;
  consumed: string;
  handlers: Map<string, Function>;
};
const context = new AsyncLocalStorage<State>();
const current = () => context.getStore()!;
let activeRuns = 0;
export const activeWorkflowCount = () => activeRuns;
export class WorkflowDate extends Date {
  constructor(...args: any[]) {
    super(
      args.length > 1
        ? Reflect.construct(Date, args).getTime()
        : args.length === 0
          ? WorkflowDate.now()
          : args[0]
    );
  }
  static now() {
    return context.getStore()?.time ?? Date.now();
  }
}
export async function execute(run: Run, fn: Task) {
  const state: State = {
    ...run,
    time: await DBOS.now(),
    cursor: 0,
    consumed: '0',
    handlers: new Map(),
  };
  activeRuns++;
  try {
    return await context.run(state, async () => {
      try {
        return await fn(...run.args);
      } catch (e) {
        // Keep provider errors (which may contain secrets) out of DBOS error text.
        if (e instanceof ActivityFailure)
          throw Error('Activity failed: ' + e.activityType);
        throw e;
      }
    });
  } finally {
    activeRuns--;
  }
}

export const defineSignal = (name: string) => name;
export const setHandler = (name: string, handler: Function) =>
  current().handlers.set(name, handler);
export const patched = () => true;
export const workflowInfo = () => ({
  historyLength: current().cursor,
  continueAsNewSuggested: current().cursor > 200,
});
export const CancellationScope = { nonCancellable: (fn: Task) => fn() };

async function receive() {
  const s = current();
  const rows = await DBOS.runStep(
    async () =>
      (
        await s.store.db.query(
          'SELECT seq,data FROM postiz_lite.signals WHERE id=$1 AND seq>$2 ORDER BY seq',
          [s.id, s.consumed]
        )
      ).rows,
    { name: 'signals' }
  );
  for (const { seq, data } of rows) {
    const signal = s.store.cipher.decode(s.id, -3, data);
    s.handlers.get(signal.name)?.(...signal.args);
    s.consumed = seq;
  }
}
export async function condition(ready: () => boolean) {
  while (!ready()) {
    await receive();
    if (!ready()) {
      activeRuns--;
      try {
        await DBOS.recv('wake', 86400);
      } finally {
        activeRuns++;
      }
    }
  }
}
export async function sleep(duration: Duration) {
  const s = current();
  s.cursor++;
  const ms = Math.max(0, msToNumber(duration));
  // DBOS.sleep holds a JS timer to its original deadline even after an
  // edit cancels the job. A durable receive also checks for cancellation.
  activeRuns--;
  try {
    if (
      ms > 1000 &&
      ['postWorkflowV112', 'postWorkflowV113', 'refreshTokenWorkflow'].includes(s.kind)
    ) {
      await DBOS.recv('deadline', {
        timeoutSeconds: ms / 1000,
        pollingIntervalMs: 10000,
      });
    } else await DBOS.sleep(ms);
  } finally {
    activeRuns++;
  }
  s.time = await DBOS.now();
  if (s.handlers.has('email')) await receive();
}

export const makeContinueAsNewFunc =
  (options?: { workflowType?: string }) =>
  async (...args: any[]) => {
    const s = current();
    await DBOS.runStep(
      async () => {
        await s.store.start(
          options?.workflowType ?? s.kind,
          { workflowId: s.id, args },
          { run: s.run, consumed: s.consumed }
        );
        return true;
      },
      { name: 'rollover' }
    );
  };
export const continueAsNew = makeContinueAsNewFunc();

export async function startChild(fn: Task, opts: any) {
  const s = current();
  const child = s.run + '-child-' + ++s.cursor;
  const workflowId = opts.args[0]?.postId ? 'repeat_' + child : opts.workflowId;
  return DBOS.runStep(
    async () =>
      (
        await s.store.start(
          fn.name,
          { workflowId, args: opts.args },
          { run: s.run, child }
        )
      ).run,
    { name: 'startChild' }
  );
}
export async function executeChild(fn: Task, opts: any) {
  const run = await startChild(fn, opts);
  return DBOS.getResult(run);
}

// One in-flight provider call per queue on small installations. Waiting timers
// do not hold the slot. Postiz also has two separately paced email queues.
const slots = new Map<string, Promise<void>>();
async function limited<T>(queue: string, fn: () => Promise<T>) {
  const prior = slots.get(queue);
  let release: () => void;
  const slot = new Promise<void>((resolve) => {
    release = resolve;
  });
  slots.set(queue, slot);
  await prior;
  try {
    return await fn();
  } finally {
    if (queue === 'email' || queue === 'email-bulk')
      await wait(queue === 'email' ? 334 : 500);
    release();
    if (slots.get(queue) === slot) slots.delete(queue);
  }
}

export function proxyActivities(opts: ActivityOptions) {
  return new Proxy(
    {},
    {
      get:
        (_, name: string) =>
        (...args: any[]) =>
          activity(name, args, opts),
    }
  );
}
async function activity(name: string, args: any[], opts: ActivityOptions) {
  const s = current();
  const task = s.tasks.get(name);
  if (!task) throw Error('Unknown activity ' + name);
  const index = ++s.cursor;
  const policy = opts.retry;
  const max = policy?.maximumAttempts ?? 3;
  for (let attempt = 1; ; attempt++) {
    const payload = await DBOS.runStep(
      () =>
        limited(opts.taskQueue || 'main', async () => {
          const save = (entry: unknown) =>
            s.store.cipher.encode(s.run, index, entry);
          const active = await s.store.db.query(
            'SELECT 1 FROM postiz_lite.runs WHERE run=$1 AND NOT cancelled',
            [s.run]
          );
          if (!active.rowCount) throw Error('Superseded workflow');
          if (max === 1) {
            // A DBOS step can be replayed after a crash between a provider POST
            // and its checkpoint. Claim first and report an ambiguous timeout.
            const claim = await s.store.db.query(
              'INSERT INTO postiz_lite.claims VALUES ($1,$2) ON CONFLICT DO NOTHING',
              [s.run, index]
            );
            if (!claim.rowCount)
              return save({ error: 'Activity interrupted', timeout: true });
          }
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
            return save({
              value: await Promise.race([task(...args), deadline]),
            });
          } catch (err) {
            return save({
              error: err instanceof Error ? err.message : String(err),
              type: err instanceof ApplicationFailure ? err.type : undefined,
              fatal: err instanceof ApplicationFailure && err.nonRetryable,
              timeout: err instanceof TimeoutFailure,
            });
          } finally {
            clearTimeout(timer);
          }
        }),
      { name }
    );
    const result = s.store.cipher.decode(s.run, index, payload);
    s.time = await DBOS.now();
    if (!('error' in result)) return result.value;
    if (attempt >= max || result.timeout || result.fatal) {
      const cause = result.timeout
        ? new TimeoutFailure(
            result.error,
            'entered',
            TimeoutType.START_TO_CLOSE
          )
        : ApplicationFailure.create({
            message: result.error,
            type: result.type,
          });
      throw new ActivityFailure(
        result.error,
        name,
        undefined,
        'NON_RETRYABLE_FAILURE',
        'dbos',
        cause
      );
    }
    await sleep(
      Math.min(
        msToNumber(policy?.maximumInterval ?? '2 minutes'),
        msToNumber(policy?.initialInterval ?? '1 second') *
          Math.pow(policy?.backoffCoefficient ?? 2, attempt - 1)
      )
    );
  }
}
