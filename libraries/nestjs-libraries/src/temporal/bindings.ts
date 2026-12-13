import type { TemporalService } from 'nestjs-temporal-core';

// A lightweight Nest injection token. Only a Temporal deployment needs to
// initialize the worker SDK or attach its discovery metadata to activities.
export abstract class WorkflowService {
  abstract readonly client: TemporalService['client'];
  abstract readonly terminateWorkflow: TemporalService['terminateWorkflow'];
}

const decorators: Pick<
  typeof import('nestjs-temporal-core'),
  'Activity' | 'ActivityMethod'
> =
  process.env.POSTIZ_SCHEDULER === 'dbos'
    ? { Activity: () => () => {}, ActivityMethod: () => () => {} }
    : require('nestjs-temporal-core');
export const { Activity, ActivityMethod } = decorators;
