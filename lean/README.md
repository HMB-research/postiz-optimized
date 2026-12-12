# Lower-memory Postiz on a single host

This deployment targets [Postiz v2.26.4](https://github.com/gitroomhq/postiz-app/tree/v2.26.4). It uses the published image. No source build is needed. Use Docker Compose 2.24 or newer. Test publishing with your providers and media sizes before switching production traffic.

## Existing installation

Try the startup change in staging first. It keeps the existing Postiz image, storage, databases, Redis and Temporal configuration. It starts a single nginx worker, synchronizes the database with the bundled Prisma CLI and reuses the generated client. It launches the three Node entry points directly with pm2-runtime. This removes five pnpm wrappers, three dotenv wrappers and a log follower. A single nginx worker suits light traffic. Revisit this setting for many simultaneous uploads.

Use the stock v2.26.4 image layout. Check the entry points against the release you run before upgrading. Inject environment variables through Compose because this skips the dotenv CLI that reads /app/.env.

1. Back up the databases and uploads. Record idle and busy memory with `docker stats --no-stream`. Pin the currently running image version so a restart cannot silently upgrade Postiz.
2. Copy [direct.yaml](direct.yaml) and [ecosystem.config.js](ecosystem.config.js) beside the existing docker-compose.yaml. Keep your existing project name and any other overrides. For a standard installation, run the following from that directory during a quiet period. The last command restarts the application.

   ```sh
   docker compose -f docker-compose.yaml -f direct.yaml config --quiet
   docker compose -f docker-compose.yaml -f direct.yaml up -d --no-deps --pull never postiz
   ```

3. Run the checks below. Keep using both files for subsequent deployments. To revert the launcher on a standard installation, run `docker compose -f docker-compose.yaml up -d --no-deps --pull never --force-recreate postiz`.

The Temporal UI, admin tools and Spotlight can be stopped when unused. Keep the Temporal server and its current storage running. Postiz uses workflow search when cancelling and rescheduling posts. Switching off Elasticsearch on an existing stack does not migrate that search index. A migration must preserve workflow history and backfill visibility or drain outstanding workflows with a tested cutover and rollback plan. Never run two schedulers against the same connected accounts during a migration.

## New installation only

[compose.yaml](compose.yaml) starts Postiz, Redis, Temporal and one PostgreSQL server. [init.sql](init.sql) creates separate databases and roles on a fresh PostgreSQL volume. Temporal stores workflow history in `temporal` and search data in `temporal_visibility`. Skipping Temporal's demonstration search attributes leaves enough Text fields for Postiz to register `organizationId` and `postId`. The two services share a database server's resources and failure domain.

From a clean checkout, enter the lean directory. The commands generate local credentials and refuse to overwrite an existing .env file.

```sh
cd lean
(
  set -euC
  umask 077
  for key in PG_ADMIN_PASSWORD POSTIZ_DB_PASSWORD TEMPORAL_DB_PASSWORD JWT_SECRET; do
    value=$(openssl rand -hex 32)
    printf '%s=%s\n' "$key" "$value"
  done > .env
  docker compose config --quiet
  docker compose up -d
)
```

Keep .env private and backed up. Changing passwords in that file alone will not update existing database roles. Open http://localhost:4007 and create the first account. Before exposing the site, add `DISABLE_REGISTRATION=true` and `POSTIZ_URL=https://your-domain.example` without a trailing slash to .env, configure an HTTPS reverse proxy to 127.0.0.1:4007, and put provider settings in providers.env. Reapply with `docker compose up -d`. Only the loopback web port is published. The four containers use Docker’s rotating local log driver. Back up the entire PostgreSQL cluster including roles, the upload volume and your configuration together.

## Verify the change

- After startup, run [`./check.sh`](check.sh) from the lean directory on the four-service stack. It checks the frontend, API, worker health and both Temporal search attributes. Inspect `docker compose logs --tail 100 postiz temporal` if it fails.
- On either deployment, check login and the calendar.
- Use a test channel to schedule, reschedule and cancel a post. Verify the cancelled post never appears and a second scheduled post publishes exactly once. Repeat with representative media.
- Compare `docker stats` after the same idle interval and during the same posting workload. Check post delays, retries and database pool timeouts before tightening limits. The sample starts with five connections per Prisma client and smaller Temporal pools for light use.
- Optional for unused channels only, set both `EXCLUDE_QUEUE=reddit,twitch` and `HIDDEN_PROVIDERS=reddit,twitch` in .env to skip those workers and hide the choices. Check existing connections and pending jobs first. Keep main, email, email-bulk and every active provider queue. Variants share queues, for example linkedin-page uses linkedin.

## Idle memory benchmark

On one Linux x86-64 Docker host, median idle memory fell from **2,440 MiB to 1,421 MiB** across the stack, a **42% reduction**. Elasticsearch alone accounted for about 723 MiB of the original stack. The Postiz container used about 1,336 MiB with upstream startup and 1,192 MiB with the lean stack. The isolated launcher change alone will deliver a smaller saving than the full switch.

| Deployment | Running services | Median idle memory |
| --- | ---: | ---: |
| [Upstream app Compose](https://github.com/gitroomhq/postiz-app/blob/v2.26.4/docker-compose.yaml) | 9 | 2,440 MiB |
| [Lean Compose](compose.yaml) | 4 | 1,421 MiB |

Both deployments ran the same published v2.26.4 application image with fresh data, all provider queues enabled and RUN_CRON=true. We isolated names, volumes and ports, waited for Temporal readiness and requested the auth page, registration API and orchestrator health endpoint on each. After at least a minute of startup time, we summed the memory reported by Docker for all containers in each project at five points about ten seconds apart and took the median of those totals.

To repeat on your host, run the following in each Compose directory after warm-up.

```sh
for sample in 1 2 3 4 5; do
  docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' $(docker compose ps -q)
  sleep 8
done
```

This short test had no connected accounts or media jobs. It measures idle memory only. Allow extra memory for startup, file processing and concurrent posts. Keep the upstream stack if you need separate database capacity or Elasticsearch-backed visibility.
