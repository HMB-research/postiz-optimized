import {
  Injectable,
  Module,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { WorkflowService } from '@gitroom/nestjs-libraries/temporal/bindings';
import { activities } from '@gitroom/orchestrator/activities';
import { liteCache } from '../redis/redis.service';
import { LiteStore } from './store';

@Injectable()
class LiteWorker implements OnModuleInit, OnModuleDestroy {
  constructor(
    private store: LiteStore,
    private modules: ModuleRef
  ) {}
  async onModuleInit() {
    if (process.send && process.env.POSTIZ_LITE_WORKER_SOCKET) {
      return this.store.connectProducer();
    }
    await liteCache.init();
    const tasks = new Map();
    for (const type of activities) {
      const instance = this.modules.get<any>(type, { strict: false });
      for (const name of Object.getOwnPropertyNames(type.prototype)) {
        if (name !== 'constructor' && typeof instance[name] === 'function')
          tasks.set(name, instance[name].bind(instance));
      }
    }
    await this.store.launch(tasks);
  }
  async onModuleDestroy() {
    await this.store.close();
    await liteCache.close();
  }
}

@Module({
  providers: [
    ...activities,
    LiteWorker,
    {
      provide: LiteStore,
      useFactory: () =>
        new LiteStore(
          liteCache.db,
          process.env.DATABASE_URL!,
          process.env.JWT_SECRET!
        ),
    },
    { provide: WorkflowService, useExisting: LiteStore },
  ],
  exports: [WorkflowService],
})
export class LiteModule {}
