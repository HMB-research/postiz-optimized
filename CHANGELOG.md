# Postiz Optimized changelog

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
