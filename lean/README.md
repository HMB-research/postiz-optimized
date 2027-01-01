# Lower-memory Postiz on a single host

This deployment targets [Postiz v2.26.4](https://github.com/gitroomhq/postiz-app/tree/v2.26.4). The default configuration uses the published image. Source builds are optional. Use Docker Compose 2.24 or newer. Test publishing with your providers and media sizes before switching production traffic.

## Facebook Events

See [Facebook Events setup](facebook-events/README.md) to enable the optional local Playwright worker for in-person Page events.

## Postiz Lite

When upgrading from the previous fork revision, apply the upstream Prisma schema changes before restarting Lite. The new organization data purge requires Temporal to enumerate and stop active workflows. The local schedulers retain account deletion but cannot run that additional purge. An administrator purge request returns HTTP 501 on those schedulers.

[Lite Compose](lite.yaml) runs an always-on API and worker in one application container alongside PostgreSQL 17. It targets a **new, single-host installation** with modest traffic. The DBOS SDK handles durable execution. The adapter for Postiz workflows is new. Use the existing Temporal deployment for a production instance until you have validated your own providers, retries and recovery.

Start from the repository root with a fresh checkout. Use a host with enough memory to build Next.js and Nest, or build on a larger machine and transfer the image. Running memory is much lower than build and database synchronization peaks.

```sh
cd lean
(
  set -euC
  umask 077
  for key in PG_ADMIN_PASSWORD POSTIZ_DB_PASSWORD JWT_SECRET; do
    printf '%s=%s\n' "$key" "$(openssl rand -hex 32)"
  done > .env
)
export COMPOSE_FILE=lite.yaml
docker compose config --quiet
docker compose up -d --build
docker compose logs -f postiz
```

After the backend reports that it has started, leave the log viewer and run `./check.sh`. Open http://localhost:4007. Keep COMPOSE_FILE set in each shell. For public access set POSTIZ_URL in .env to your HTTPS origin and put a TLS reverse proxy in front of the loopback port. Set DISABLE_REGISTRATION=true after creating the first user. Provider secrets go in providers.env. Preserve JWT_SECRET alongside database and upload backups. It protects workflow inputs, step payloads, results and signals. Treat database backups as sensitive, including OAuth cache values.

### How Lite works

- The Rust Axum gateway streams requests and responses, handles byte ranges for uploaded media and serves compiled Next assets with immutable caching. It serves 65 explicitly listed public images on GET and HEAD with revalidation, without initializing Next. Authentication and workspace routes still go through Next. A Rust header probe reads the dimensions of supported local images. Other formats, remote media and transformations keep their existing processing paths.
- The Lite image runs on `gcr.io/distroless/cc-debian12` with a stripped `/usr/local/bin/node` binary (`strip --strip-unneeded`, keeping dynamic symbols for native addons) and `postiz-gateway` as the direct entrypoint (no shell or package manager in the runtime image). `lean/lite-bundle.cjs` bundles the compiled NestJS backend, `@nestjs/swagger` and pure-JS dependencies into a single minified `main.js` file with `esbuild` (`keepNames: true`) while keeping native addons, WASM/asset packages and lazy SDKs external; `lean/lite-pack.cjs` packages only those external dependencies alongside Next.js's traced standalone runtime (`NEXT_OUTPUT_STANDALONE=1`, without build-only packages, test fixtures, source/doc files or duplicate Prisma WASM copies). Database schema DDL (`/app/schema.sql`) and a table/column manifest (`/app/schema-manifest.json`) are generated at image build time; startup applies `/app/schema.sql` to a fresh database or validates an existing database against the manifest. When upgrading across a schema change, apply the Prisma migration before starting the new Lite image. Optional `--build-arg POSTIZ_LITE_NO_AI=1` omits built-in Copilot, Mastra/LangChain AI, MCP, Sentry, Shiki and Farcaster/Web3 packages (`905 MB → 420 MB`); requests to optional AI/MCP endpoints return HTTP 501. When adding a computed import, check whether it needs an explicit entry in `lite-bundle.cjs` / `lite-pack.cjs` and test the packaged image, not just the workspace. The standard runtime keeps its full production install.
- The API, DBOS and dynamic UI share a Node process. The first dynamic page initializes Next.js once. It stays resident. Login, organization selection, translations and access checks still run through Next.js. The application has no idle shutdown. CPU-intensive activities can delay API requests.
- Listing integrations skips the Google API catalog. Google clients, Stripe, Neynar and SMTP load when used. Sentry loads when configured. MCP discovery and rejected requests skip the AI tool server. Expect higher memory use and initial latency when an authenticated request first loads those tools.
- PostgreSQL stores the workflow ID index, expiration times, atomic cache leases and upload lists. User lookups by ID use parameterized SQL. Most application queries still use Prisma. API throttling is local to the single process and resets on restart.
- DBOS runs in the application database, using the dbos and postiz_lite schemas. The service processes one activity at a time per provider queue. For a newly scheduled post, the scheduler reads the saved UTC publish date in the enqueue transaction. DBOS holds the job in PostgreSQL until it is due. Queue polling and provider load can delay publication. Existing waiting workflows, repeat intervals and token refreshes can still retain timers in memory. Large backlogs, media and AI activity need separate load testing. Terminal workflow history becomes eligible for hourly cleanup after seven days.
- After an empty queue check, Lite pauses DBOS queue dispatch. A PostgreSQL trigger on dbos.workflow_status wakes it for new work and delayed posts that become ready. The scheduler listens on its existing lock connection. Running workflows and DBOS deadline checks continue. Lite checks the durable queue every five seconds as a fallback. With work ready, the queue polls every 250 ms and checks whether it can pause every three seconds.
- A claim precedes single-attempt provider calls. If the worker exits between the claim and the recorded response, recovery reports an uncertain outcome. Check the provider before manually retrying. This can leave an unsent post requiring attention. It cannot guarantee exactly-once delivery to an external API.

**Deployment boundaries.** The initialization script creates a Lite schema on an empty volume. Startup checks that marker before Prisma sync. Keep the Lite database, Compose project and connected channels separate from both other schedulers. There is no workflow migration. To stop Lite, run `docker compose -f lite.yaml down` without deleting volumes. Before reverting to another scheduler, reconcile pending, successful and uncertain posts with the provider. Never run two schedulers on the same channels.

### Optional Lite standby

For single-host Lite deployments with long quiet periods, set `POSTIZ_IDLE_SECONDS` (for example `300`) in `lean/.env` and recreate the Lite application container. Set it back to `0` (default) to keep Node always on. Valid values are whole seconds from `0` to `86400`.

In standby mode `postiz-gateway` owns the Node process and holds port `5000`. Static assets (`/_next/static/*`, `/uploads/*`, and the 65 public images) continue serving without waking Node. When no dynamic HTTP request is in flight for `POSTIZ_IDLE_SECONDS`, no workflow is active, and the next DBOS `DELAYED` post or `DBOS.sleep` deadline is further out than `POSTIZ_WAKE_LEAD_SECONDS` (default `20`, range `1` to `300`), the gateway shuts Node down cleanly and wakes it automatically before the next deadline or on the next dynamic request. Hourly `missingPostWorkflow` wakes are deferred while no `QUEUE` post is due or overdue within the recovery window, avoiding unnecessary hourly wakes when nothing is scheduled. Scheduled timer-only wakes that receive no HTTP traffic use a shorter return-to-sleep window (`POSTIZ_TIMER_IDLE_SECONDS`, default `15`, clamped to `POSTIZ_IDLE_SECONDS`). `NODE_COMPILE_CACHE` persists under `/config/compile-cache/<build_id>` when `/config` is writable (pruning stale build directories and falling back to `/tmp/postiz-compile-cache`), speeding up repeated wakes and container restarts. Leave standby off for tight webhook latency budgets.

### Optional AI/MCP worker

For occasional use, set `POSTIZ_LITE_WORKER_IDLE_SECONDS=120` in `lean/.env` and recreate the Lite application with `docker compose -f lite.yaml up -d --no-deps postiz` from `lean/` after building the updated image. Set it back to `0` (default) to keep tools in-process. Valid values are whole seconds from 0 to 86400. Leave isolation off on machines without headroom for a second Node process or when frequent requests would keep it running.

Authenticated MCP and Copilot chat, agent and history requests share one child over a private Unix socket. It repeats authorization and can submit workflows, but it does not own the scheduler, run maintenance jobs or start Next. Open response streams keep it awake. Discovery, rejected credentials and Copilot credit checks do not start it. The timeout starts after the last response; the next request pays for a cold start. Other AI paths are not moved. A failed request is not replayed automatically: check for side effects before retrying.

### Reproduce the Lite measurements

On a disposable project run `./measure-lite.sh` immediately after startup, before opening the UI or running readiness checks. It measures API-only idle, idle after visiting the auth page, and light traffic after listing integrations, requesting MCP without credentials and fetching OAuth discovery metadata. It saves five Docker samples ten seconds apart per phase, plus first and repeat HTTP timings. To exercise static JavaScript, media ranges, image dimensions and download headers, run `./tests/lite-http.sh` against a disposable Lite stack. It creates and removes two local upload fixtures.

To measure future-post overhead separately, run `./measure-backlog.sh postiz-lite:local` from this directory. The script starts a disposable PostgreSQL 17 container with statement statistics and a worker from the specified image. It enqueues 500 synthetic posts one day ahead, waits for them to settle and counts workflow status and notification reads for 30 seconds. The heap figures are for that worker after explicit garbage collection. No real provider is called. Run the same script with the previous image to compare [results](benchmarks/on-demand-backlog.csv).

### Measure Lite CPU

Run the following on the local Linux Docker host with cgroup v2 and Python 3, from the lean directory with the Lite Compose project selected. Use a fresh project for each image. The test visits the auth page and registration API with no connected providers.

```sh
./check.sh
sleep 60
./measure-cpu.py --label lite > cpu-idle.csv
./measure-cpu.py --label lite --traffic > cpu-traffic.csv
```

The script sums CPU time across the application and database over six ten-second intervals. It writes one row per container per interval and prints the median project CPU to stderr. Memory is the cgroup's current usage minus inactive file pages. Traffic mode first requests integrations, unauthenticated MCP and OAuth discovery, waits ten seconds, then requests the auth page and registration status every ten seconds. Compare the [recorded results](../CHANGELOG.md#lite-cpu-usage) within the same measurement method.

**Rolling back the CPU change.** Stop the new application before starting the previous Lite image on the same Lite database. The previous version polls without listening. The extra trigger can remain in place. To remove it after stopping the application, run `DROP TRIGGER IF EXISTS postiz_lite_ready ON dbos.workflow_status` and then `DROP FUNCTION IF EXISTS postiz_lite.wake_dispatch()` as the Lite database owner. The new image recreates both objects at startup.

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

## Build from source

Use a fresh checkout and a new Compose project. Follow the credential generation steps under [New installation](#new-installation-only), stopping before the first Compose command. In the lean directory choose **one** overlay and keep it for all subsequent commands. The first build needs substantially more disk space and memory than running the image.

```sh
# Recommended source configuration
export COMPOSE_FILE=compose.yaml:source.yaml
# For a separate, empty test deployment only, use this instead
# export COMPOSE_FILE=compose.yaml:postgres.yaml

docker compose config --quiet
docker compose up -d --build
./check.sh
```

The image includes a production dependency tree, generated database client, compiled servers, Next.js output, workflow bundles and the Rust dispatcher. Docker init reaps child processes. If a server exits, the launcher stops its siblings and Compose restarts the container. Temporal remains the default. Provider SDKs and AI services initialize on demand, so allow time and memory for first use. Remote imports stream through file type and size checks. Processing an uploaded video can still use substantial memory.

### Experimental PostgreSQL scheduler

The postgres overlay starts three services. The Rust process owns a PostgreSQL advisory lock, listens for job notifications and wakes for the next timer. The backend executes activities one workflow turn at a time. A long activity can delay other posts. The adapter implements the workflows in this build. It has no Temporal history import, worker scaling, per-provider queue exclusion or Temporal UI. Use the private Compose database network. The dispatcher has no TLS support.

Keep JWT_SECRET stable and back it up with the database. Changing it makes existing activity history unreadable. Protect the entire database and backups, including job arguments and signals. Completed rows expire after seven days. If a single-attempt publish is interrupted, check the provider before retrying manually. A provider might have accepted the post before the response was lost.

Do not switch schedulers on a live installation. Test on disconnected accounts and separate volumes. To roll back, stop the test project with its original Compose files, restore the previous image and matching database backup, and verify pending posts before reconnecting channels. Never start both schedulers for the same accounts.

## Source build measurements

The following measurements cover the original source optimization. The [dependency refresh](../CHANGELOG.md#measured-impact-of-the-dependency-update) increased idle memory. Use the updated figures when sizing a new test installation.

Both isolated projects used the same local build, cron enabled, no connected accounts and no media jobs. We restarted the app containers, ran the readiness checks, waited a minute and sampled the running containers every ten seconds. We then requested the integration list, unauthenticated MCP endpoint and dynamic OAuth metadata, waited at least another minute and sampled again. The responses were HTTP 200, 401 and 200 respectively. The second sample set shows the cost of loading optional services. CPU percentages are Docker snapshots where 100% is one logical core. They can fluctuate with background work.

| Configuration | After readiness | After first use | Median CPU before / after |
| --- | ---: | ---: | ---: |
| Source with Temporal | [892.5 MiB](benchmarks/runtime-temporal.csv) | [1,032.1 MiB](benchmarks/runtime-warm-temporal.csv) | 7.40% / 12.61% |
| Experimental PostgreSQL | [439.8 MiB](benchmarks/runtime-postgres.csv) | [566.5 MiB](benchmarks/runtime-warm-postgres.csv) | 0.12% / 0.13% |

The source build with Temporal used 37.2% less idle memory than the earlier four-service measurement using the official image. The image and upstream revision changed between runs. This comparison cannot isolate individual optimizations. No numbers here predict production peak memory, throughput or delivery latency.

Run the following from the lean directory with the selected COMPOSE_FILE and Python 3 installed. The script emits per-service CSV and reports the median of five project totals. Repeat on the same host with the same accounts, workflow state and request sequence after an upgrade.

```sh
./check.sh
sleep 60
./measure.py > idle.csv
for path in integrations mcp .well-known/oauth-authorization-server/mcp-oauth-dynamic; do
  curl -sS -o /dev/null -w '%{http_code}\n' "http://localhost:4007/api/$path"
done
sleep 60
./measure.py > warm.csv
```

### Development checks

Use the Node.js and pnpm versions in the root `package.json`. Run `pnpm install --frozen-lockfile` and `pnpm run prisma-generate` from the repository root.

- `pnpm run lint --quiet` reports Oxlint errors. Omit `--quiet` to see warnings.
- `pnpm run format <paths>` applies Oxfmt. Use `pnpm run format:check <paths>` to check without writing. Pass the edited files to avoid reformatting unrelated code. CI checks changed JavaScript, TypeScript and tooling configuration files on pull requests.
- `pnpm run typecheck` checks the frontend, backend and orchestrator with tsrs without emitting files. On a fresh checkout, run `pnpm --filter ./apps/frontend exec next typegen` first to generate Next.js route types. CI checks after the production build. The `--fast` preset can produce different diagnostics from TypeScript. Nest and Next.js still run their own compiler checks during builds. The server check uses `module: preserve` and bundler resolution with package exports and imports disabled to approximate legacy Node lookup. Nest still emits CommonJS.

### Regression tests

From the repository root, install the locked dependencies and provide a disposable, empty PostgreSQL database named queue_test in POSTIZ_TEST_DATABASE_URL. The dispatcher test truncates the jobs table in this test database. Run these files serially because Lite and the Rust dispatcher use the same exclusive database lock. Use a dedicated test instance.

```sh
pnpm run build:backend && pnpm run build:orchestrator && node lean/bundle.cjs
cargo build --manifest-path lean/dispatcher/Cargo.toml --release --locked
cargo build --manifest-path lean/gateway/Cargo.toml --release --locked
export POSTIZ_DISPATCH_BIN="$PWD/lean/dispatcher/target/release/postiz-dispatch"
export POSTIZ_GATEWAY_BIN="$PWD/lean/gateway/target/release/postiz-gateway"
pnpm test
```

## Standby for intermittent use

The [standby overlay](standby.yaml) suits a small server with long gaps between visits. It is optional. The first request after a quiet period waits for a new process to start. An open dashboard, regular HTTP health probes or frequent webhooks can keep the processes awake. Size the host for the awake workload and its startup peaks.

From the lean directory with credentials set up as above, choose one of the following settings. Keep using the same project and scheduler on subsequent deployments.

```sh
# Temporal keeps processing work while the frontend sleeps
export COMPOSE_FILE=compose.yaml:source.yaml:standby.yaml

# Alternative for an isolated, fresh PostgreSQL scheduler installation
# export COMPOSE_FILE=compose.yaml:postgres.yaml:standby.yaml

docker compose config --quiet
docker compose up -d --build
./check.sh
```

With either scheduler a Rust supervisor retains a loopback TCP listening socket. Incoming connections wait in the kernel while Next.js starts. The server inherits the socket, so the supervisor never buffers uploads or replays requests. Next.js exits after all connections close and the idle interval elapses. POSTIZ_IDLE_SECONDS defaults to 45 and accepts integers from 15 to 86400. The overlay also enables Node's compilation cache, uses V8's size optimization flag and limits glibc memory arenas.

- **Temporal** runs activities and the workflow worker inside the always-on backend. The two share a process and event loop. Resource-intensive activities can slow API responses. The health endpoint uses the backend port. Use the separate orchestrator when isolation matters.
- **Experimental PostgreSQL** also lets the backend exit after it finishes its last activity and all connections close. The supervisor reads the next database deadline and starts the backend ten seconds early. The dispatcher still checks the due time before execution. Startup longer than ten seconds can delay delivery. The sole application instance must be the only queue writer. External inserts during sleep may wait up to a minute for the next database check. In-memory sessions, caches and detached work cannot survive process exit. Do not use standby for tight webhook deadlines or workflows relying on in-memory background work.

To switch standby off, remove only standby.yaml from COMPOSE_FILE and run `docker compose up -d --force-recreate --no-deps postiz`. Preserve the same image, scheduler, volume names and credentials.

Run `./measure-standby.sh` after startup to record two sets of five samples and first-request timings in a new directory. It uses curl, Python 3 and the loopback port of the running project. The awake run loads providers, MCP and OAuth discovery, then requests the auth page and registration endpoint every ten seconds. These read-only requests represent a lightly active instance. Live media processing and publication can use much more memory.
