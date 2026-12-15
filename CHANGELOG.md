# Postiz Optimized changelog

[Compare total memory and CPU savings](README.md#resource-savings) across the measured deployments and workloads.

## Stripped Node, bundled Swagger and 420 MB Lite image

**December 15, 2026.** Stripped unneeded local symbols from `/usr/local/bin/node` (`-17 MB`, keeping `.dynsym` for native addons), bundled `@nestjs/swagger` lazily into `main.js` with full `esbuild` minification (`keepNames: true`, eliminating ~3,700 tiny `node_modules` files), and pruned remaining unused runtime/test artifacts (`caniuse-lite`, `@next/safe-image-optimization*`, `png-js/{test,images}`, browser/ESM `pdfkit` builds, `dompurify` coverage build, `.css.map`, and `.next/{trace,diagnostics,types}`).

- **Image size:** default distroless Lite fell from `970,672,271` to **`905,129,516` bytes (`905 MB`)** (**83.3% smaller** than the initial `5.44 GB` Lite build); `POSTIZ_LITE_NO_AI=1` fell from `496,026,244` to **`420,189,080` bytes (`420 MB`)** (**92.3% smaller** than the initial `5.44 GB` Lite build).
- **Cold wake:** cached standby cold wake measured **`0.82 s`** (API) and **`0.41 s`** (first `/auth`), with `sharp`, `bcrypt`, `pdfkit`+`png-js`, `/api/integrations` and `/api/docs-json` all verified on the stripped Node binary under `user: 100:101` and `cap_drop: [ALL]`.
- **Runtime evaluation (Node 22 vs Bun 1.4.5):** head-to-head testing on the same image showed Bun 1.4.5 has nearly identical binary size (`107.4 MB` vs `108.0 MB` stripped Node) and slightly faster wake (`0.68 s` API / `0.26 s` `/auth`), but used **`350.1 MiB`** awake RAM and `51` PIDs vs stripped Node 22's **`222.6 MiB`** and `13` PIDs (+57% RAM), so Lite stays on stripped Node 22.

## Sub-500 MB distroless Lite and Buffer analytics

**December 15, 2026.** Wired Buffer channel and per-post analytics (`BufferProvider.analytics()` and `postAnalytics()`), switched the Lite frontend build to Next.js `output: 'standalone'` (`__NEXT_PRIVATE_STANDALONE_CONFIG` in `lean/lite.cjs`), closed peer-dependency leaks in `lean/lite-pack.cjs`, bundled lazy `stripe`/`nodemailer` into `main.js`, omitted `@sentry/*` when `POSTIZ_LITE_NO_AI=1`, and refreshed the cgroup-v2 Lite benchmarks.

- **Image size:** default distroless Lite fell from `1,012,983,658` to **`970,672,271` bytes (`971 MB`)** (first time under 1 GB, **82.1% smaller** than the initial `5.44 GB` Lite build); `POSTIZ_LITE_NO_AI=1` fell from `566,485,503` to **`496,026,244` bytes (`496 MB`)** (under 500 MB, **90.9% smaller** than the initial `5.44 GB` Lite build).
- **Refreshed cgroup-v2 benchmarks:** [Lite standby asleep](lean/benchmarks/lite-standby-asleep.csv) whole-stack median dropped to **`33.2 MiB`** (`postiz` **`6.75 MiB`** at **`0.002%` CPU** + `postgres` `26.43 MiB`, **98.6% less idle RAM than upstream**), with cached cold wake at `0.93–1.29 s` (API) and `0.45 s` (first `/auth`). [Always-on distroless Lite idle after `/auth`](lean/benchmarks/distroless-lite-awake.csv) measured `265.4 MiB` (`postiz` `222.55 MiB` at `0.42%` CPU + `postgres` `42.82 MiB`).
- **Buffer analytics:** added `analyticsDays()` (`[7, 30, 90]`), `analyticsPreviousPeriod = true`, `analytics()` via Buffer's `channel` + `aggregatedPostMetrics` GraphQL queries, and `postAnalytics()` via `post.metrics` (mapping `percentage` units to `average: true`). Keys without Buffer's `insights:read` scope return `[]` gracefully without disconnecting the channel; `401`/`UNAUTHENTICATED` still triggers `RefreshToken`.
- **Tests:** all 70 Node tests (including 3 new Buffer analytics tests) and 5 Rust tests passed.

## Bundled distroless Lite and deferred hourly wakes

**December 15, 2026.** Added `esbuild` bundling for the Lite backend (`lean/lite-bundle.cjs`), deeper runtime `node_modules` pruning (`lean/lite-pack.cjs` + `lean/Dockerfile`), and smart standby wake deferral for `missingPostWorkflow` (`libraries/nestjs-libraries/src/lite/store.ts`).

- **Image size:** fell from `1,297,076,815` to **`1,012,983,658` bytes (`1.01 GB`)** by default (**21.9% smaller** than the previous distroless build, **81.4% smaller** than the initial `5.44 GB` Lite build), and from `750,518,669` to **`566,485,503` bytes (`566 MB`)** with `--build-arg POSTIZ_LITE_NO_AI=1` (**24.5% smaller** than the previous build, **89.6% smaller** than the initial `5.44 GB` Lite build).
- **What was cut:** `esbuild` collapses 4,252 backend + pure-JS dependency files into a single `15.3 MB` `main.js` bundle (keeping native, WASM/asset and lazy SDKs external), while `lite-pack.cjs` strips `sass`, duplicate Prisma WASM/edge builds (`~13.6 MB`), `superjson/src`, `.ts`/`.md` files, dev/profiling React builds, `@sentry/node-cpu-profiler`, `@vercel/og`, `swagger-ui-es-bundle`, and (`POSTIZ_LITE_NO_AI=1`) `shiki`/`@shikijs/*`.
- **Deferred hourly wakes:** `LiteStore.idleStatus()` skips waking Node solely for `missingPostWorkflow`'s hourly sleep when no `QUEUE` post is due or overdue in `"Post"`, letting idle stacks sleep up to 24 hours between scheduled posts while still waking immediately for overdue `QUEUE` posts.
- **Verification:** both `POSTIZ_LITE_NO_AI=0` (always-on) and `POSTIZ_LITE_NO_AI=1` (standby) passed end-to-end hardened verification (`user: 100:101`, `cap_drop: [ALL]`, no `/bin/sh`, `sharp`+`bcrypt`, `check.sh`, `lite-http.sh`, restart manifest check, persisted `/config/compile-cache`), plus all 67 Node tests and 5 Rust tests.

## Distroless Lite image and fast timer sleep

**December 15, 2026.** Switched the Lite runtime image to **`gcr.io/distroless/cc-debian12`** (zero shell, direct Rust `postiz-gateway` entrypoint), removed the runtime `prisma` CLI in favor of build-time `/app/schema.sql` + `/app/schema-manifest.json` initialization/validation in `lean/lite.cjs`, persisted `NODE_COMPILE_CACHE` under `/config/compile-cache/<build_id>`, added `POSTIZ_TIMER_IDLE_SECONDS` (default `15 s`) for fast return-to-sleep after scheduled timer-only wakes, lazily loaded `viem/accounts` in `farcaster.provider.ts`, and added an optional `POSTIZ_LITE_NO_AI=1` build argument for deployments without built-in Copilot/MCP/Web3.

- **Image size:** fell from `1,535,850,500` to **`1,297,076,815` bytes (`1.30 GB`)** by default (**15.5% smaller** than the previous Lite build, **76.1% smaller** than the initial `5.44 GB` Lite build), and to **`750,518,669` bytes (`751 MB`)** with `--build-arg POSTIZ_LITE_NO_AI=1` (**51.1% smaller** than the previous Lite build, **86.2% smaller** than the initial `5.44 GB` Lite build).
- **Hardened distroless verification:** both `POSTIZ_LITE_NO_AI=0` (always-on) and `POSTIZ_LITE_NO_AI=1` (standby) images passed end-to-end verification under `user: "100:101"`, `cap_drop: [ALL]`, `no-new-privileges:true`, with `/bin/sh` absent, `sharp` and `bcrypt` verified on `cc-debian12`, fresh-DB init and restart manifest validation passing, and `/config/compile-cache/<build_id>` persisting across container restarts. In local standby verification, `distroless-lean` settled at `896 KiB` (`postiz`, `0.00%` CPU, `2` PIDs) + `23.9 MiB` (`postgres`) while asleep, with cached cold wake at `1.14 s` (API) and `0.49 s` (first `/auth`).
- **Standby `DBOS.recv` deadline fix:** `LiteStore.idleStatus()` and `close()` now read the real wake deadline from `dbos.operation_outputs.output` (when `DBOS.recv` writes `completed_at_epoch_ms == started_at_epoch_ms`, such as `digestEmailWorkflowV2`) and guard against unconsumed `dbos.notifications`, so long-running `DBOS.recv` waiters no longer prevent standby sleep or leak `recovery_attempts`.
- **Tests:** all 67 Node tests and 5 Rust gateway tests passed.

## Lite standby and image shrink

**December 15, 2026.** Added opt-in **Lite standby** (`POSTIZ_IDLE_SECONDS`, default `0` = always-on), lazy-loaded `sharp` (with libvips cache disabled and concurrency capped at `1`), gated Next.js production sourcemaps and `@sentry/nextjs/config` behind `SENTRY_AUTH_TOKEN`, switched Swagger to its lazy document factory, and trimmed non-PostgreSQL/build-only files from the Lite image.

- **Image size:** fell from `2,236,573,331` to `1,535,850,500` bytes (**31.3% smaller** than the previous Lite build, **71.7% smaller** than the initial `5.44 GB` Lite build).
- **Lite standby asleep:** whole-stack local median fell to **`43.7 MiB`** (`postiz` `16.9 MiB` + `postgres` `26.8 MiB`, **98.2% less idle RAM than upstream**), with the `postiz` container at **`0.002%` of one core** ([raw samples](lean/benchmarks/lite-standby-asleep.csv)). Static/public assets (`/logo.svg`) served in `0.86 ms` while asleep without waking Node. Cold wake took `2.28 s` first wake and `1.91 s` with `NODE_COMPILE_CACHE` warm; first `/auth` render fell from `2.18 s` to `1.15 s` (`1.01 s` on cached wake).
- **Scheduled tasks across standby:** `postiz-gateway` reads active-workflow state and the earliest `DELAYED` (`delay_until_epoch_ms`) or parked `DBOS.sleep` (`completed_at_epoch_ms`) deadline over a private `0600` Unix control socket before stopping Node, wakes Node `POSTIZ_WAKE_LEAD_SECONDS` (default `20 s`) early, and undoes the planned shutdown's `recovery_attempts` increment on parked `DBOS.sleep` workflows so long-lived maintenance workflows do not hit DBOS's 100-attempt crash dead-letter limit.

## Lite runtime footprint

**December 13, 2026.** The Lite image fell from 5,436,202,441 to 2,236,483,368 bytes (**58.9% smaller**, Docker image inspect `Size`), not a 58.9% RAM saving. Lite now packages traced runtime dependencies instead of the full production workspace. Google sign-in loads the OAuth module directly. The standard runtime still ships its full dependency tree.

| Whole-stack workload | Lite `032865ab` | Updated Lite | CPU before → after (% of one core) |
| --- | ---: | ---: | ---: |
| Idle after API, logo and favicon only | 235.8 MiB | 194.4 MiB | 0.933 → 0.816 |
| Idle after opening `/auth` | 260.3 MiB | 254.1 MiB | 0.921 → 0.821 |
| Light traffic | 278.0 MiB | 271.8 MiB | 1.310 → 1.056 |
| Authenticated MCP, worker warm | 372.5 MiB | 559.7 MiB | — |
| After MCP inactivity | 366.2 MiB | 256.7 MiB | — |

[Raw samples](lean/benchmarks/lite-v2.csv) are from two disposable devbox Compose projects with PostgreSQL 17, both maintenance workflows and no channels. The first three rows use six ten-second intervals from [measure-cpu.py](lean/measure-cpu.py), summing both containers before taking medians. Memory excludes inactive file pages. We requested registration status, `/logo.svg` and `/favicon.ico`, then opened `/auth` twice before the second phase and used `--traffic` for the third. These short runs include database and host variability; the idle CPU difference was only 0.10 percentage points. Do not compound these figures with earlier benchmarks. The first three phases preceded the final worker pool caps and never activated the worker.

**Static requests.** The gateway serves 65 exact public image paths without initializing Next. The first logo took 439 ms before and 1.3 ms after. The first `/auth` request went the other way (311 → 746 ms) because it now starts Next. Repeat visits took about 20 ms on both. These are single local observations. Pages requiring cookies, redirects or organization checks are not statically exported.

**Optional worker.** The final comparison recreated both application containers, warmed the UI and API, then used a disposable organization key for MCP `initialize`, `tools/list` (24 tools) and a repeat handshake. With `POSTIZ_LITE_WORKER_IDLE_SECONDS=15`, five two-second samples were taken 2–10 seconds after the last response and again at 24–32 seconds. The updated stack started this phase at 252.7 MiB and settled at 256.7 MiB; the previous stack went from 274.9 to 366.2 MiB. The worker costs **187.2 MiB more while warm**. Cold initialization took 2.05 s versus 0.95 s, and the next handshake after inactivity took 2.04 s versus 17 ms. Leave isolation off (the default) for frequent use or limited peak memory. This is not a peak-memory test.

**Scheduler and checks.** With SDK 5.7.0 under virtual time, the notifier ran once instead of 240 times per minute. Dynamic cron discovery ran once instead of 120 times per hour after the first minute. Lite uses SQL messages, not coalesced event streams, and does not use dynamic cron schedules. The one-second delayed-job and deadline sweeps and lock renewal remain. All 40 Node tests and four gateway tests passed. Local checks covered login, media, workspace redirects, MCP restart and Copilot history. A burst of 36 mixed requests retained one scheduler lock and reached 22 observed database connections including the observer. No live provider publishing, external OAuth exchange or AI inference was tested.

## Lite CPU usage

Lite pauses DBOS queue dispatch when the queue is empty. PostgreSQL wakes it when an immediate job arrives or a delayed job becomes ready. Running workflows, the API and deadline checks stay online. A five-second check recovers missed notifications. The stream and event flush interval changed from 10 ms to 250 ms. Lite uses SQL messages for its workflow signals.

| Test | Median CPU before → after | Median reduction | Mean CPU before → after | Median RAM before → after |
| --- | ---: | ---: | ---: | ---: |
| Standard Lite · idle | 2.10% → 0.75% | 64.2% | 2.10% → 0.75% | 263.1 → 237.2 MiB |
| Standard Lite · light traffic | 2.53% → 1.08% | 57.2% | 2.62% → 2.05% | 279.8 → 251.6 MiB |
| SQL statistics enabled · idle | 2.09% → 0.86% | 58.5% | 2.08% → 0.81% | 270.3 → 300.8 MiB |
| SQL statistics enabled · light traffic | 2.19% → 1.16% | 47.2% | 2.23% → 2.08% | 287.1 → 315.5 MiB |

[Raw samples](lean/benchmarks/lite-cpu-samples.csv) cover two pairs of fresh deployments. Each pair compared a44dfa6c (`control`) with the new build (`quiet`) on the same host with cron enabled and no connected channels. Each phase covers six ten-second intervals. CPU includes Postiz and PostgreSQL, with 100% equal to one logical core. We measured CPU time from Linux cgroup counters over each full interval. Earlier tables use Docker snapshots. One traffic interval on the new build reached 6.93% with standard settings and one reached 7.09% with SQL statistics enabled, so the table includes means as well as medians. Memory varied across starts. These runs show no consistent memory saving.

With pg_stat_statements enabled, the application role executed 1,099 SQL statements before and 322 after in about a minute of idle time, down 70.7%. The new build made 12 fallback queue checks. DBOS continued promoting delayed jobs and checking timeouts. Active queues poll every 250 ms, compared with 500 ms previously, so a continuously busy queue may incur more polling overhead.

[HTTP timings](lean/benchmarks/lite-cpu-http.csv) across both runs gave median auth page times of 17.6 ms before and 19.6 ms after. Registration status took 2.1 ms and 2.3 ms respectively. [Dispatch timings](lean/benchmarks/lite-cpu-dispatch.csv) measure time to the first mock post lookup from enqueue or the scheduled deadline. Across six trials per mode, the immediate median moved from 292.5 to 279.5 ms and the scheduled median from 813.5 to 872 ms. No lookup started early. These small samples cannot establish a latency guarantee.

All 32 local tests passed, including wake-up during shutdown of the queue loop, missed notifications and retry after a failed resume. The production image retained both maintenance run IDs across a restart and completed local login, media and authenticated MCP checks. A separate 500-post backlog remained delayed with zero per-workflow status or notification polls in 30 seconds. No live posts were sent.

## 2026-12-12 · Load optional services on demand

Listing integrations now skips the Google API catalog. YouTube and Google Business Profile use the relevant API modules. MCP discovery, preflight and rejected credentials skip Mastra initialization. The first authenticated MCP request initializes the servers, and concurrent requests share that work. The backend loads Sentry when a DSN is configured. Stripe, Neynar and SMTP clients initialize on first use.

| Whole-project median | Lite at 36713973 | On demand | Memory saved | Prior CPU | New CPU |
| --- | ---: | ---: | ---: | ---: | ---: |
| [API before first UI visit](lean/benchmarks/on-demand-api.csv) | 216.4 MiB | 197.5 MiB | 18.9 MiB (8.7%) | 1.67% | 1.76% |
| [Idle after opening the UI](lean/benchmarks/on-demand-idle.csv) | 265.7 MiB | 257.2 MiB | 8.5 MiB (3.2%) | 1.75% | 1.82% |
| [Light traffic](lean/benchmarks/on-demand-active.csv) | 425.5 MiB | 273.8 MiB | 151.7 MiB (35.6%) | 1.89% | 2.14% |
| [Idle after sign-in and MCP initialization](lean/benchmarks/on-demand-loaded.csv) | 488.1 MiB | 406.1 MiB | 82.0 MiB (16.8%) | 1.91% | 1.71% |

Two fresh Lite projects ran side by side with cron enabled and no connected channels. Each phase uses the median of five Docker totals ten seconds apart, including PostgreSQL. CPU uses one logical core as 100%. The light workload requested integrations, unauthenticated MCP and OAuth discovery, then the auth page and registration status every ten seconds. Compare builds within this run because memory varies across starts. [First and repeat page timings](lean/benchmarks/on-demand-latency.csv) are single observations. The last phase followed account creation, signed-in API and UI requests, media checks and three authenticated MCP handshakes. Its idle samples include the loaded tool servers. CPU medians rose slightly in the first three phases. The first auth page took 833 ms compared with 675 ms previously. These runs exclude live publishing, AI inference and build peaks.

**Scheduling.** New future posts in Lite use DBOS delayed enqueue. PostgreSQL holds each job until its publish time. The existing workflow checks the post at dispatch. Older waiting runs keep their existing history. For [500 mock posts due one day later](lean/benchmarks/on-demand-backlog.csv), workflow status and notification polling fell from 3,000 reads in 30 seconds to zero. Retained worker heap grew by 0.6 MiB compared with 9.2 MiB previously. These are isolated JavaScript heap measurements. DBOS still checks the queue and promotes due jobs. Allow for dispatch latency. A local mock publication ran once, 922 ms after its deadline in the full test run.

All 29 local tests passed, including delayed job recovery, replacement, cancellation, stale posts, repeat scheduling, MCP authorization and retry after initialization failure. Both images returned identical bodies for integration listing, the missing-credentials MCP response and dynamic OAuth discovery. The direct, Claude and dynamic MCP endpoints initialized successfully with a local organization key. Live third-party OAuth, provider mutations, payments, telemetry delivery and email delivery remain unverified.

## 2026-12-12 · Postiz Lite

[Postiz Lite](lean/README.md#postiz-lite) runs the application and PostgreSQL in two containers. The API and DBOS worker stay online. An Axum gateway streams HTTP traffic and serves media and static assets. Next.js shares the API process after the first dynamic page request. PostgreSQL handles expiring cache entries, atomic locks, upload lists and workflow recovery. Lite is opt-in for fresh installations. Keep existing Temporal and PostgreSQL scheduler projects separate.

**Measured savings against the prior always-on PostgreSQL build** were 87.3 MiB (25.1%) after loading the UI and 31.6 MiB (6.0%) during light traffic. CPU use increased. The previous build ran the Rust dispatcher and Redis. Both builds had cron enabled and no connected accounts.

| Whole-project median | Prior memory | Lite memory | Prior CPU | Lite CPU |
| --- | ---: | ---: | ---: | ---: |
| API only, before UI initialization | — | [211.8 MiB](lean/benchmarks/lite-api.csv) | — | 1.96% |
| Idle after auth page and API | [348.6 MiB](lean/benchmarks/always-on-postgres.csv) | [261.3 MiB](lean/benchmarks/lite-idle.csv) | 0.13% | 1.48% |
| Light traffic with providers and MCP loaded | [530.6 MiB](lean/benchmarks/always-on-active-postgres.csv) | [498.9 MiB](lean/benchmarks/lite-active.csv) | 0.12% | 1.85% |

The UI-loaded median exceeded the 256 MiB goal by 5.3 MiB. A separate [allocator trial](lean/benchmarks/lite-allocator-trial.csv) used 256.6 MiB at idle with MALLOC_ARENA_MAX=1, MALLOC_TRIM_THRESHOLD_=65536 and NODE_OPTIONS=--max-semi-space-size=2. The small change and untested throughput impact did not justify enabling those settings by default. The [first auth page](lean/benchmarks/lite-latency.csv) took 734 ms and the repeat took 16 ms. The API stayed online throughout.

Each number is the median of five Docker project totals sampled ten seconds apart. CPU percentages use one logical core as 100%. The idle samples followed a minute without traffic. The active run requested integrations, unauthenticated MCP and OAuth discovery, then auth and registration every ten seconds. These are separate runs on the same host. The 498.9 MiB result excludes real provider traffic, AI inference, large uploads, startup and build peaks. It cannot establish a 512 MiB host requirement.

All 21 local tests passed. A worker exited at the mock publish boundary and the recovered workflow marked the post as an error without a second send. Both maintenance workflows resumed with their original run IDs after a container restart. Smoke checks covered local account creation, authenticated API and UI requests, static assets, media ranges and content headers, plus the earlier PostgreSQL and embedded Temporal deployments. No live posts were sent.

## 2026-12-12 · Optional standby for intermittent use

The [standby overlay](lean/README.md#standby-for-intermittent-use) releases idle Node processes. A small Rust supervisor retains the listening sockets. The PostgreSQL configuration can sleep between scheduled jobs. With Temporal, the backend hosts the worker and stays online while the frontend sleeps. Both modes defer loading the HTML sanitizer, server DOM, full Google APIs, R2 client, PDF converter and OpenAI client until needed.

| Median whole-project memory | Temporal | Experimental PostgreSQL |
| --- | ---: | ---: |
| Dependency update, repeat run | [977.9 MiB](lean/benchmarks/repeat-temporal.csv) | [500.4 MiB](lean/benchmarks/repeat-postgres.csv) |
| Current image, standby off | [869.1 MiB](lean/benchmarks/always-on-temporal.csv) | [348.6 MiB](lean/benchmarks/always-on-postgres.csv) |
| Current image, asleep | [519.4 MiB](lean/benchmarks/standby-idle-temporal.csv) | [68.1 MiB](lean/benchmarks/standby-idle-postgres.csv) |
| Current image, awake during requests | [788.5 MiB](lean/benchmarks/standby-awake-temporal.csv) | [527.7 MiB](lean/benchmarks/standby-awake-postgres.csv) |

Even with standby disabled, the new build used 11.1% less memory with Temporal and 30.3% less with PostgreSQL compared with the dependency update repeat run. Standby saved 40.2% with Temporal and 80.5% with PostgreSQL against the same image left running. Relative to the earlier 2,440.3 MiB upstream stack, idle usage was 78.7% and 97.2% lower. Those larger differences include changes to the deployment, scheduler and source revision.

Each figure is a median of five Docker samples ten seconds apart. The idle run followed readiness checks and a minute without traffic. The awake run loaded integrations, unauthenticated MCP and OAuth discovery, then repeated auth and registration requests every ten seconds. These were isolated Compose projects with cron enabled and no connected channels. Account for startup spikes, uploads, AI calls and real publication workloads before choosing a host.

**Wake-up cost.** In [one local request pair](lean/benchmarks/standby-latency.csv), the first auth page took 565 ms with Temporal and 620 ms with PostgreSQL. Repeats took about 23 ms. The PostgreSQL registration API took 1.35 seconds to wake and 4 ms on repeat. The always-running Temporal backend answered in about 3 ms. Check webhook timeouts and keep services running for latency-sensitive traffic.

All 14 local tests passed. A separate timed maintenance workflow woke the sleeping backend without HTTP traffic, ran and persisted its next hourly timer. No live provider posts were sent.

## 2026-12-12 · Dependency refresh

- Checked all 230 direct application and development packages against npm. 228 match the latest tags. TypeScript 6.0.3 supplies the compiler API required by Nest CLI 12. TypeScript 7.0.2 failed the backend build. Prisma CLI 7.10.1 matches the stable client and PostgreSQL adapter. The CLI's latest tag was 8.0.0-rc.43.
- Updated pnpm to 12.29.0, moved overrides and dependency script policy into pnpm-workspace.yaml and refreshed the lockfile. Only exact releases selected on December 12 have an exception to pnpm's 24-hour minimum release age. The Node runtime stays on the project's 22.23.4. The SDK's node-fetch was already current. Removed seven redundant type packages.
- Migrated Prisma to the PostgreSQL driver adapter, Next.js to 16.5.1, React to 19.3.1, Nest to 12, Tailwind to 4, Uppy to 6 and Mantine to 9. Updated Telegram, Stripe, Sentry and MCP integrations. The agent command now expects an organization ID and research topic.
- Updated GitHub Actions and added PostgreSQL, Rust and application regression tests to the build. The optional Chrome publication workflow now requires CHROME_PUBLISHER_ID. Hosted Plausible tracking requires PLAUSIBLE_SCRIPT_URL. Verify Stripe API version 2026-11-18.endive, checkout, Telegram media, the date picker and authenticated AI workflows in staging before rollout.
- Both lockfiles were audited with pnpm 12.29.0 on the same day. Findings fell from 59 to 33. Critical findings fell from one to zero, high from three to two, moderate from 45 to 25 and low from ten to six. The remaining high advisories concern transitive [Zod 3](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) and [decode-uri-component 0.2.2](https://github.com/advisories/GHSA-qr28-fpjm-wq7f). Forcing incompatible major versions throughout the graph could break consumers. pnpm also reports peer range mismatches for 12 package names.

### Measured impact of the dependency update

The production image shrank from 5.55 GB to 5.45 GB locally. **Idle memory increased** in both configurations. The table compares source builds before and after the dependency update using the [same test procedure](lean/README.md#source-build-measurements). Links open the per-service samples.

| Whole project | Before | Updated | Change |
| --- | ---: | ---: | ---: |
| Temporal after readiness | 892.5 MiB | [946.2 MiB](lean/benchmarks/dependencies-temporal.csv) | +6.0% |
| PostgreSQL after readiness | 439.8 MiB | [505.0 MiB](lean/benchmarks/dependencies-postgres.csv) | +14.8% |
| Temporal after first use | 1,032.1 MiB | [1,052.9 MiB](lean/benchmarks/dependencies-warm-temporal.csv) | +2.0% |
| PostgreSQL after first use | 566.5 MiB | [601.7 MiB](lean/benchmarks/dependencies-warm-postgres.csv) | +6.2% |

Relative to the original 2,440.3 MiB upstream measurement, the updated source deployments used about 61% and 79% less memory after readiness. These comparisons span different application revisions and deployment layouts. Each median covers five samples on one shared host with cron enabled, no connected channels and no publishing workload. They are unsuitable for sizing peak usage or estimating throughput.

## 2026-12-12 · Source builds and optional PostgreSQL scheduling

- Merged upstream through [9e77f126](https://github.com/gitroomhq/postiz-app/commit/9e77f126677cbd5cb103d6a006382fcc11a373f2).
- Load provider SDKs, MCP and AI services when requested. Precompile Temporal workflows during the image build. Stream validated remote media to local storage and R2 with bounded multipart concurrency.
- Build a production image in stages and supervise the servers directly. Docker reported 5,549,524,141 bytes locally, down 18.3% from the published image at 6,796,170,405 bytes. These are local image sizes before registry compression.
- Add an experimental three-service configuration. A Rust dispatcher wakes the backend for scheduled work. PostgreSQL stores timers and encrypted activity history. Keep Temporal for existing installations and workloads that need concurrent execution.

| Local test | Temporal | Experimental PostgreSQL |
| --- | ---: | ---: |
| Idle after readiness | 892.5 MiB | 439.8 MiB |
| Idle after provider and MCP requests | 1,032.1 MiB | 566.5 MiB |

Median total memory across five samples per configuration. Switching schedulers saved 50.7% after readiness and 45.1% after first use in this test. No connected accounts, live publishes or load tests. See [measurements and limitations](lean/README.md#source-build-measurements).

## 2026-12-12 · Lean deployment for v2.26.4

- Published a four-service Compose stack with SQL visibility and a separate launcher override for existing installations. With the same official image, median idle memory fell from 2,440.3 MiB across nine containers to 1,421.1 MiB across four, a 41.8% reduction.
