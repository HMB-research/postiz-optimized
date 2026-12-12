import { OptionalServices } from '@gitroom/backend/optional.services';
import { Global, Module } from '@nestjs/common';
import { DatabaseModule } from '@gitroom/nestjs-libraries/database/prisma/database.module';
import { ApiModule } from '@gitroom/backend/api/api.module';
import { APP_GUARD } from '@nestjs/core';
import { PoliciesGuard } from '@gitroom/backend/services/auth/permissions/permissions.guard';
import { PublicApiModule } from '@gitroom/backend/public-api/public.api.module';
import { ThrottlerBehindProxyGuard } from '@gitroom/nestjs-libraries/throttler/throttler.provider';
import { ThrottlerModule } from '@nestjs/throttler';
import { ThirdPartyModule } from '@gitroom/nestjs-libraries/3rdparties/thirdparty.module';
import { VideoModule } from '@gitroom/nestjs-libraries/videos/video.module';
import { SentryModule } from '@sentry/nestjs/setup';
import { FILTER } from '@gitroom/nestjs-libraries/sentry/sentry.exception';
import { getTemporalModule } from '@gitroom/nestjs-libraries/temporal/temporal.module';
import { TemporalRegisterMissingSearchAttributesModule } from '@gitroom/nestjs-libraries/temporal/temporal.register';
import { InfiniteWorkflowRegisterModule } from '@gitroom/nestjs-libraries/temporal/infinite.workflow.register';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';

// Only source builds have a precompiled Temporal bundle next to the server.
const lite = process.env.POSTIZ_SCHEDULER === 'dbos';
const embedded =
  !lite &&
  process.env.POSTIZ_EMBED_WORKER === 'true' &&
  process.env.POSTIZ_SCHEDULER !== 'postgres';

const controllers: (typeof import('@gitroom/orchestrator/health.controller').HealthController)[] =
  embedded ? [require('../../orchestrator/src/health.controller').HealthController] : [];

const activities: typeof import('@gitroom/orchestrator/activities').activities =
  embedded ? require('../../orchestrator/src/activities').activities : [];

@Global()
@Module({
  imports: [
    SentryModule.forRoot(),
    DatabaseModule,
    ApiModule,
    PublicApiModule,
    ThirdPartyModule,
    VideoModule,
    ...(lite
      ? [
          import('../../../libraries/nestjs-libraries/src/lite/lite.module').then(
            ({ LiteModule }) => ({ module: LiteModule, global: true })
          ),
        ]
      : process.env.POSTIZ_SCHEDULER === 'postgres'
        ? [
            import('../../../libraries/nestjs-libraries/src/queue/queue.module').then(
              ({ QueueModule }) => ({
                module: QueueModule,
                global: true,
              })
            ),
          ]
        : [
            embedded
              ? getTemporalModule(
                  true,
                  process.env.POSTIZ_WORKFLOWS_PATH,
                  activities
                )
              : getTemporalModule(false),
            TemporalRegisterMissingSearchAttributesModule,
          ]),
    InfiniteWorkflowRegisterModule,
    ThrottlerModule.forRoot({
      throttlers: [
        {
          ttl: 3600000,
          limit: process.env.API_LIMIT ? Number(process.env.API_LIMIT) : 90,
        },
      ],
      ...(!lite && { storage: new ThrottlerStorageRedisService(ioRedis) }),
    }),
  ],
  controllers,
  providers: [
    ...activities,
    OptionalServices,
    FILTER,
    {
      provide: APP_GUARD,
      useClass: ThrottlerBehindProxyGuard,
    },
    {
      provide: APP_GUARD,
      useClass: PoliciesGuard,
    },
  ],
  exports: [
    OptionalServices,
    DatabaseModule,
    ApiModule,
    PublicApiModule,
    ThrottlerModule,
  ],
})
export class AppModule {}
