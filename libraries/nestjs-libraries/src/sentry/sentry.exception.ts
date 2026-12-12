import { APP_FILTER } from '@nestjs/core';
import { Sentry } from './initialize.sentry';

const setup: typeof import('@sentry/nestjs/setup') | undefined = Sentry
  ? require('@sentry/nestjs/setup')
  : undefined;

export const sentryModules = setup ? [setup.SentryModule.forRoot()] : [];
export const sentryFilters = setup
  ? [{ provide: APP_FILTER, useClass: setup.SentryGlobalFilter }]
  : [];
