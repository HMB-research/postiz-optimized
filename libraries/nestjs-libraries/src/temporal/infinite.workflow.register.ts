import { Global, Injectable, Module, OnApplicationBootstrap } from '@nestjs/common';
import { WorkflowService } from '@gitroom/nestjs-libraries/temporal/bindings';

@Injectable()
export class InfiniteWorkflowRegister implements OnApplicationBootstrap {
  constructor(private _temporalService: WorkflowService) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!!process.env.RUN_CRON) {
      try {
        await this._temporalService.client
          ?.getRawClient()
          ?.workflow?.start('missingPostWorkflow', {
            workflowId: 'missing-post-workflow',
            taskQueue: 'main',
          });
      } catch (err) {
        if (process.env.POSTIZ_SCHEDULER === 'dbos') throw err;
      }

      try {
        await this._temporalService.client
          ?.getRawClient()
          ?.workflow?.start('automationCleanupWorkflow', {
            workflowId: 'automation-cleanup-workflow',
            taskQueue: 'main',
          });
      } catch (err) {
        if (process.env.POSTIZ_SCHEDULER === 'dbos') throw err;
      }
    }
  }
}

@Global()
@Module({
  imports: [],
  controllers: [],
  providers: [InfiniteWorkflowRegister],
  get exports() {
    return this.providers;
  },
})
export class InfiniteWorkflowRegisterModule {}
