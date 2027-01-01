import { initializeSentry } from '@gitroom/nestjs-libraries/sentry/initialize.sentry';
initializeSentry('backend', true);
import compression from 'compression';

import { loadSwagger } from '@gitroom/helpers/swagger/load.swagger';
import { json, raw } from 'express';
const lite = process.env.POSTIZ_SCHEDULER === 'dbos';
const workerSocket = lite && process.send && process.env.POSTIZ_LITE_WORKER_SOCKET;
if (!lite && process.env.POSTIZ_SCHEDULER !== 'postgres') {
  require('@temporalio/worker').Runtime.install({ shutdownSignals: [] });
}

process.env.TZ = 'UTC';

import cookieParser from 'cookie-parser';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

import { SubscriptionExceptionFilter } from '@gitroom/backend/services/auth/permissions/subscription.exception';
import { PostValidationExceptionFilter } from '@gitroom/backend/api/routes/posts.validation.exception';
import { HttpExceptionFilter } from '@gitroom/nestjs-libraries/services/exception.filter';
import { ConfigurationChecker } from '@gitroom/helpers/configuration/configuration.checker';
import { OptionalServices } from '@gitroom/backend/optional.services';
import type { Request, Response, NextFunction } from 'express';
import { trustedOrigins } from '@gitroom/backend/services/auth/auth.middleware';
import { hasMoreArrayItemsThan } from '@gitroom/helpers/utils/array.items.limit';

async function start() {
  const app = await NestFactory.create(AppModule, {
    logger: workerSocket ? ['error', 'warn'] : undefined,
    rawBody: true,
    // by request: the origins that may call depend on the path
    cors: (req: Request, callback) =>
      callback(null, {
        ...(!process.env.NOT_SECURED ? { credentials: true } : {}),
        allowedHeaders: [
          'Content-Type',
          'Authorization',
          'auth',
          'showorg',
          'impersonate',
          'x-postiz-org',
          'x-postiz-include-deleted',
          'x-copilotkit-runtime-client-gql-version',
        ],
        exposedHeaders: [
          'reload',
          'onboarding',
          'activate',
          'x-copilotkit-runtime-client-gql-version',
          ...(process.env.NOT_SECURED ? ['auth', 'showorg', 'impersonate'] : []),
        ],
        origin: trustedOrigins(req.url.split('?')[0]),
      }),
  });

  if (
    (lite && !process.env.POSTIZ_LITE_CONTROL_SOCKET) ||
    process.env.POSTIZ_SCHEDULER === 'postgres' ||
    process.env.POSTIZ_EMBED_WORKER === 'true'
  ) {
    app.enableShutdownHooks();
  }
  const optional = app.get(OptionalServices);
  app.use(async (req: Request, res: Response, next: NextFunction) => {
    if (
      !/^\/(?:mcp(?:-oauth(?:-chatgpt|-(?:claude|dynamic)(?:-[a-z0-9_-]+)?)?)?|sse|message|\.well-known)(?:\/|$)/i.test(
        req.path
      )
    ) {
      return next();
    }
    try {
      const router = await optional.mcp();
      router(req, res, next);
    } catch (error) {
      next(error);
    }
  });

  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
    })
  );

  // CopilotKit only looks for "application/json" anywhere in the content
  // type, so text/plain;application/json would reach the agent from any site
  // as a simple request: the visitor's cookie, no CORS preflight. A real JSON
  // content type makes the browser ask CORS first
  app.use('/copilot/{*splat}', (req: any, res: any, next: any) => {
    if (req.method === 'POST' && !req.is('application/json')) {
      return res.status(415).json({ message: 'Expected application/json' });
    }
    next();
  });

  app.use(['/copilot/{*splat}', '/posts'], (req: any, res: any, next: any) => {
    json({ limit: '50mb' })(req, res, next);
  });

  // Refused before CopilotKit validates it, see MAX_REQUEST_ARRAY_ITEMS.
  // Attachments are strings and don't count.
  app.use('/copilot/{*splat}', (req: any, res: any, next: any) => {
    if (hasMoreArrayItemsThan(req.body)) {
      return res.status(413).json({ message: 'Too many items in the request' });
    }
    next();
  });

  // Meta delivers many comments in one automation webhook: the bytes are
  // kept as they came, the signature is checked over them and only then they
  // are parsed. Keep parsers wrapped like the one above: a json or urlencoded
  // parser registered directly makes Nest skip its global one.
  app.use('/public/automations', (req: any, res: any, next: any) => {
    raw({ type: '*/*', limit: '5mb' })(req, res, (err?: any) => {
      if (!err && Buffer.isBuffer(req.body)) {
        req.rawBody = req.body;
      }
      next(err);
    });
  });

  app.use(cookieParser());
  app.use(compression());
  app.useGlobalFilters(new SubscriptionExceptionFilter());
  app.useGlobalFilters(new PostValidationExceptionFilter());
  app.useGlobalFilters(new HttpExceptionFilter());

  loadSwagger(app);

  const port = process.env.PORT || 3000;

  try {
    if (workerSocket && process.send) {
      process.once('disconnect', () => process.exit(0));
      await app.listen(workerSocket);
      process.send('ready');
      return;
    } else if (process.env.POSTIZ_LISTEN_FD) {
      if (process.env.POSTIZ_SCHEDULER !== 'postgres')
        throw new Error('Only the PostgreSQL backend can enter standby');
      const { Dispatcher } =
        await import('../../../libraries/nestjs-libraries/src/queue/queue.module');
      await app.init();
      const worker = app.get(Dispatcher);
      const server = app.getHttpServer();
      const { listen } = require('/app/standby.cjs');
      await listen(
        server,
        (idleMs: number) => worker.beginStandby(idleMs),
        () => app.close()
      );
    } else {
      if (lite) {
        await app.listen(port, '127.0.0.1');
        const liteHelper = require('/app/lite.cjs');
        const frontend = liteHelper.frontend();
        let control: { close: () => Promise<void> } | undefined;
        let closing: Promise<void> | undefined;
        const shutdown = () => {
          closing ??= (async () => {
            try {
              app.getHttpServer().closeIdleConnections?.();
              await control?.close();
              await frontend.close();
              await app.close();
              process.exit(0);
            } catch (err) {
              Logger.error('Lite shutdown failed', err);
              process.exit(1);
            }
          })();
          return closing;
        };
        if (process.env.POSTIZ_LITE_CONTROL_SOCKET) {
          const { WorkflowService } =
            await import('@gitroom/nestjs-libraries/temporal/bindings');
          const store: any = app.get(WorkflowService);
          control = liteHelper.control(
            process.env.POSTIZ_LITE_CONTROL_SOCKET,
            async (leadMs: number) => {
              if (optional.worker?.isBusy()) {
                return { idle: false, nextWakeEpochMs: null };
              }
              return store.idleStatus(leadMs);
            },
            () => {
              store.markStandbySleep?.();
              shutdown();
            }
          );
          process.once('SIGTERM', shutdown);
          process.once('SIGINT', shutdown);
        } else {
          app.getHttpServer().once('close', () => {
            frontend.close().catch(() => {});
          });
        }
      } else await app.listen(port);
    }

    // Keep idle connections open longer than the load balancer does (AWS ALB
    // idle timeout is 900s). Node's default of 5s lets the backend close a
    // connection the ALB is about to reuse, which the ALB returns as a 502.
    const server = app.getHttpServer();
    server.keepAliveTimeout = 905_000;
    server.headersTimeout = 906_000;

    console.log('Backend started successfully on port ' + port);

    checkConfiguration(); // Do this last, so that users will see obvious issues at the end of the startup log without having to scroll up.

    Logger.log(`🚀 Backend is running on: http://localhost:${port}`);
  } catch (e) {
    Logger.error(`Backend failed to start on port ${port}`, e);
    if (lite || process.env.POSTIZ_LISTEN_FD) process.exit(1);
  }
}

function checkConfiguration() {
  const checker = new ConfigurationChecker();
  checker.readEnvFromProcess();
  checker.check();

  if (checker.hasIssues()) {
    for (const issue of checker.getIssues()) {
      Logger.warn(issue, 'Configuration issue');
    }

    Logger.warn('Configuration issues found: ' + checker.getIssuesCount());
  } else {
    Logger.log('Configuration check completed without any issues');
  }
}

start();
