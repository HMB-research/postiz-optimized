# Postiz Optimized

This community fork packages [Postiz v2.26.4](https://github.com/gitroomhq/postiz-app/releases/tag/v2.26.4) for small self-hosted installations. Choose the official image or build the optimized application from source. See [memory by iteration](#memory-by-iteration) and the [changelog](CHANGELOG.md) for measurements and rollout limits.

- **Always-on Lite** — [Run the two-container stack](lean/README.md#postiz-lite) on a fresh database. Postiz and PostgreSQL used 197.5 MiB before the first UI visit, 257.2 MiB at idle afterward and 273.8 MiB under light traffic in a local test. The DBOS workflow adapter needs provider validation.
- **Intermittent use** — [Enable standby](lean/README.md#standby-for-intermittent-use) to release idle processes. The test stacks used 519 MiB with Temporal or 68 MiB with the experimental PostgreSQL scheduler while asleep. [Compare awake memory and wake-up latency](CHANGELOG.md#2026-12-12--optional-standby-for-intermittent-use).
- **Source build** — [Build the optimized image](lean/README.md#build-from-source) with Temporal or try the experimental PostgreSQL scheduler on a fresh instance.
- **New installation** — [Run the four-service stack](lean/README.md#new-installation-only) with Postiz, Redis, Temporal and one PostgreSQL server. Temporal uses PostgreSQL for workflow search.
- **Existing deployment** — [Try the launcher override](lean/README.md#existing-installation) to remove idle processes while keeping your current databases and search index.

The root Compose files remain upstream defaults. Switching an existing installation to the fresh-install stack requires a data migration.

## Memory by iteration

**Always-on memory fell from 2,440.3 to 257.2 MiB (89.5%)** across the full stack after opening the UI. Each row uses the baseline recorded for that change. A minus sign means less memory. The dependency update increased memory in both configurations.

| Always-on deployment | Before (MiB) | After (MiB) | Change (MiB) | Below upstream |
| --- | ---: | ---: | ---: | ---: |
| [Lean Compose, 9 → 4 services](https://github.com/HMB-research/postiz-optimized/commit/66dde14cc581c41448c62eed9cfaa29262a144b8) | [2,440.3](lean/README.md#idle-memory-benchmark) | [1,421.1](lean/README.md#idle-memory-benchmark) | -1,019.2 (-41.8%) | 41.8% |
| [#29](https://github.com/HMB-research/postiz-optimized/pull/29) Source build with Temporal | [1,421.1](lean/README.md#idle-memory-benchmark) | [892.5](lean/benchmarks/runtime-temporal.csv) | -528.6 (-37.2%) | 63.4% |
| [#29](https://github.com/HMB-research/postiz-optimized/pull/29) Switch from Temporal to PostgreSQL | [892.5](lean/benchmarks/runtime-temporal.csv) | [439.8](lean/benchmarks/runtime-postgres.csv) | -452.7 (-50.7%) | 82.0% |
| [#30](https://github.com/HMB-research/postiz-optimized/pull/30) Dependencies · Temporal | [892.5](lean/benchmarks/runtime-temporal.csv) | [946.2](lean/benchmarks/dependencies-temporal.csv) | +53.7 (+6.0%) | 61.2% |
| [#30](https://github.com/HMB-research/postiz-optimized/pull/30) Dependencies · PostgreSQL | [439.8](lean/benchmarks/runtime-postgres.csv) | [505.0](lean/benchmarks/dependencies-postgres.csv) | +65.2 (+14.8%) | 79.3% |
| [#31](https://github.com/HMB-research/postiz-optimized/pull/31) Deferred loading · Temporal | [977.9](lean/benchmarks/repeat-temporal.csv) | [869.1](lean/benchmarks/always-on-temporal.csv) | -108.8 (-11.1%) | 64.4% |
| [#31](https://github.com/HMB-research/postiz-optimized/pull/31) Deferred loading · PostgreSQL | [500.4](lean/benchmarks/repeat-postgres.csv) | [348.6](lean/benchmarks/always-on-postgres.csv) | -151.8 (-30.3%) | 85.7% |
| [#32](https://github.com/HMB-research/postiz-optimized/pull/32) Lite with DBOS, 3 → 2 services | [348.6](lean/benchmarks/always-on-postgres.csv) | [261.3](lean/benchmarks/lite-idle.csv) | -87.3 (-25.1%) | 89.3% |
| [#33](https://github.com/HMB-research/postiz-optimized/pull/33) Lite with on-demand services | [265.7](lean/benchmarks/on-demand-idle.csv) | [257.2](lean/benchmarks/on-demand-idle.csv) | -8.5 (-3.2%) | 89.5% |

Temporal and the experimental PostgreSQL scheduler are separate options. The tests for #31 and #33 reran the previous builds, so their starting values differ from earlier results. The last column compares each result directly with the original nine-service deployment. It includes changes in application revision and architecture.

### Other workloads

| Workload | Before (MiB) | After (MiB) | Change (MiB) | CPU before → after |
| --- | ---: | ---: | ---: | ---: |
| [#31](https://github.com/HMB-research/postiz-optimized/pull/31) Temporal entering standby | [869.1](lean/benchmarks/always-on-temporal.csv) | [519.4](lean/benchmarks/standby-idle-temporal.csv) | -349.7 (-40.2%) | 2.37% → 1.56% |
| [#31](https://github.com/HMB-research/postiz-optimized/pull/31) PostgreSQL entering standby | [348.6](lean/benchmarks/always-on-postgres.csv) | [68.1](lean/benchmarks/standby-idle-postgres.csv) | -280.5 (-80.5%) | 0.13% → 0.12% |
| [#32](https://github.com/HMB-research/postiz-optimized/pull/32) Lite under light traffic | [530.6](lean/benchmarks/always-on-active-postgres.csv) | [498.9](lean/benchmarks/lite-active.csv) | -31.6 (-6.0%) | 0.12% → 1.85% |
| [#33](https://github.com/HMB-research/postiz-optimized/pull/33) Lite before first UI visit | [216.4](lean/benchmarks/on-demand-api.csv) | [197.5](lean/benchmarks/on-demand-api.csv) | -18.9 (-8.7%) | 1.67% → 1.76% |
| [#33](https://github.com/HMB-research/postiz-optimized/pull/33) Lite under light traffic | [425.5](lean/benchmarks/on-demand-active.csv) | [273.8](lean/benchmarks/on-demand-active.csv) | -151.7 (-35.6%) | 1.89% → 2.14% |
| [#33](https://github.com/HMB-research/postiz-optimized/pull/33) Lite after sign-in and MCP initialization | [488.1](lean/benchmarks/on-demand-loaded.csv) | [406.1](lean/benchmarks/on-demand-loaded.csv) | -82.0 (-16.8%) | 1.91% → 1.71% |

Standby releases idle processes and adds [wake-up latency](lean/benchmarks/standby-latency.csv). Lite stays online. Light traffic includes integration listing, unauthenticated MCP, OAuth discovery and repeated login page and registration checks. The final row measures idle memory after authenticated MCP requests. With [500 future posts](lean/benchmarks/on-demand-backlog.csv), #33 also cut per-workflow status and notification reads from 3,000 to zero in 30 seconds. DBOS still checks the queue.

Each value is the median of five whole-project Docker samples taken about ten seconds apart. Changes use unrounded medians. CPU uses one logical core as 100%. The tests had no connected channels and exclude build peaks, media processing and live publishing. See the [changelog](CHANGELOG.md) for individual runs and trade-offs.

## Lite CPU by workload

The [queue update](CHANGELOG.md#lite-cpu-usage) keeps the API online and pauses empty queue checks between jobs. These are median CPU totals for both containers on the standard Lite stack, with 100% equal to one core.

| Workload | Previous Lite | With queue notifications | Reduction |
| --- | ---: | ---: | ---: |
| Idle after opening the UI | 2.10% | 0.75% | 64.2% |
| Light traffic | 2.53% | 1.08% | 57.2% |

Each [sample](lean/benchmarks/lite-cpu-samples.csv) covers ten seconds of CPU time. The earlier memory tables use point-in-time CPU readings. A missed notification can add up to five seconds before the next queue check.

## Upstream project

<p align="center">
  <a href="https://postiz.com/" target="_blank">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://github.com/user-attachments/assets/765e9d72-3ee7-4a56-9d59-a2c9befe2311">
    <img alt="Postiz Logo" src="https://github.com/user-attachments/assets/f0d30d70-dddb-4142-8876-e9aa6ed1cb99" width="280"/>
  </picture>
  </a>
</p>

<p align="center">
<a href="https://opensource.org/license/agpl-v3">
  <img src="https://img.shields.io/badge/License-AGPL%203.0-blue.svg" alt="License">
</a>
</p>

<div align="center">
  <strong>
    <a href="https://postiz.com">Postiz</a> is a social media management platform for scheduling, automating, and analyzing your content.
    
  Use Postiz Cloud for a fully managed experience, or deploy the open-source edition on your own infrastructure.
  </strong>
</div>

<p align="center">
  <br />
  <a href="https://docs.postiz.com" rel="dofollow"><strong>Explore the docs »</strong></a>
  <br />

  <br />
  <a href="https://youtube.com/@postizofficial" rel="dofollow"><strong>Watch the YouTube Tutorials»</strong></a>
  <br />
</p>

<p align="center">
  <a href="https://platform.postiz.com">Register</a>
  ·
  <a href="https://discord.postiz.com">Join Our Discord (devs only)</a>
  ·
  <a href="https://docs.postiz.com/public-api">Public API</a><br />
</p>
<p align="center">
  <a href="https://www.npmjs.com/package/@postiz/node">NodeJS SDK</a>
  ·
  <a href="https://www.npmjs.com/package/n8n-nodes-postiz">N8N custom node</a>
  ·
  <a href="https://apps.make.com/postiz">Make.com integration</a>
</p>

<br />

<p align="center"><strong>Schedule posts to:</strong></p>
<div class="flex" align="center">
  <img alt="Instagram" src="https://postiz.com/svgs/socials/Instagram.svg" width="32">
  <img alt="Youtube" src="https://postiz.com/svgs/socials/Youtube.svg" width="32">
  <img alt="Dribbble" src="https://postiz.com/svgs/socials/Dribbble.svg" width="32">
  <img alt="Linkedin" src="https://postiz.com/svgs/socials/Linkedin.svg" width="32">
  <img alt="Reddit" src="https://postiz.com/svgs/socials/Reddit.svg" width="32">
  <img alt="TikTok" src="https://postiz.com/svgs/socials/TikTok.svg" width="32">
  <img alt="Facebook" src="https://postiz.com/svgs/socials/Facebook.svg" width="32">
  <img alt="Pinterest" src="https://postiz.com/svgs/socials/Pinterest.svg" width="32">
  <img alt="Threads" src="https://postiz.com/svgs/socials/Threads.svg" width="32">
  <img alt="X" src="https://postiz.com/svgs/socials/X.svg" width="32">
  <img alt="Slack" src="https://postiz.com/svgs/socials/Slack.svg" width="32">
  <img alt="Discord" src="https://postiz.com/svgs/socials/Discord.svg" width="32">
  <img alt="Mastodon" src="https://postiz.com/svgs/socials/Mastodon.svg" width="32">
  <img alt="Bluesky" src="https://postiz.com/svgs/socials/Bluesky.svg" width="32">
</div>

<p align="center"><strong>With your favorite AI agent:</strong></p>
<div class="flex" align="center">
  <a href="https://postiz.com/chatgpt" title="ChatGPT"><img alt="ChatGPT" src=".github/agents/chatgpt.svg" width="32"></a>
  <a href="https://postiz.com/claude" title="Claude"><img alt="Claude" src=".github/agents/claude.svg" width="32"></a>
  <a href="https://postiz.com/claude-code" title="Claude Code"><img alt="Claude Code" src=".github/agents/claude-code.svg" width="32"></a>
  <a href="https://postiz.com/codex" title="Codex"><img alt="Codex" src=".github/agents/codex.svg" width="32"></a>
  <a href="https://postiz.com/cursor" title="Cursor"><img alt="Cursor" src=".github/agents/cursor.svg" width="32"></a>
  <a href="https://postiz.com/openclaw" title="OpenClaw"><img alt="OpenClaw" src=".github/agents/openclaw.svg" width="32"></a>
  <a href="https://postiz.com/hermes" title="Hermes Agent"><img alt="Hermes Agent" src=".github/agents/hermes-agent.svg" width="32"></a>
  <a href="https://postiz.com/grok-bot" title="Grok Bot"><img alt="Grok Bot" src=".github/agents/grok-bot.svg" width="32"></a>
  <a href="https://postiz.com/grok-build" title="Grok Build"><img alt="Grok Build" src=".github/agents/grok-build.svg" width="32"></a>
  <a href="https://postiz.com/muse" title="Muse"><img alt="Muse" src=".github/agents/muse.svg" width="32"></a>
  <a href="https://postiz.com/perplexity-computer" title="Perplexity Computer"><img alt="Perplexity Computer" src=".github/agents/perplexity-computer.svg" width="32"></a>
  <a href="https://postiz.com/nanoclaw" title="nanoclaw"><img alt="nanoclaw" src=".github/agents/nanoclaw.svg" width="32"></a>
  <a href="https://postiz.com/paperclip" title="Paperclip"><img alt="Paperclip" src=".github/agents/paperclip.svg" width="32"></a>
  <a href="https://postiz.com/mcp" title="MCP Server"><img alt="MCP Server" src=".github/agents/mcp-server.svg" width="32"></a>
  <a href="https://postiz.com/agent" title="AI Agents CLI"><img alt="AI Agents CLI" src=".github/agents/ai-agents-cli.svg" width="32"></a>
</div>

<br />

## 🔌 See the leading Postiz features

<p align="center">
  <a href="https://www.youtube.com/watch?v=BdsCVvEYgHU" target="_blank">
    <img alt="Postiz" src="https://github.com/user-attachments/assets/8b9b7939-da1a-4be5-95be-42c6fce772de" />
  </a>
</p>

## ✨ Features

| ![Image 1](https://github.com/user-attachments/assets/a27ee220-beb7-4c7e-8c1b-2c44301f82ef) | ![Image 2](https://github.com/user-attachments/assets/eb5f5f15-ed90-47fc-811c-03ccba6fa8a2) |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| ![Image 3](https://github.com/user-attachments/assets/d51786ee-ddd8-4ef8-8138-5192e9cfe7c3) | ![Image 4](https://github.com/user-attachments/assets/91f83c89-22f6-43d6-b7aa-d2d3378289fb) |

### Our Sponsors

| Sponsor |                                  Logo                                   | Description     |
|---------|:-----------------------------------------------------------------------:|-----------------|
| [Hostinger](https://www.hostinger.com/vps/docker/postiz?ref=postiz) | <img src=".github/sponsors/hostinger.png" alt="Hostinger" width="500"/> | Hostinger is on a mission to make online success possible for anyone – from developers to aspiring bloggers and business owners |
| [Virlo](https://dev.virlo.ai/?ref=postiz) | <img src="https://github.com/user-attachments/assets/25182598-5344-45fc-b9cd-e4cfa16aabfd" alt="Virlo" width="500"/> | Virlo is the #1 social media trend spotting and all-in-one GTM tool for teams leveraging short-form video |
| [ChatbotX](https://chatbotx.io/?ref=postiz) | <img src="https://github.com/user-attachments/assets/0aa6b058-9a64-46d3-bc26-337abc51737d" alt="ChatbotX" width="500"/> | The ManyChat alternative that you can self-host, white-label, and resell to your clients. Bring your own OpenClaw, Hermes, or Claude agents! |
| [RapidProxy](https://www.rapidproxy.io/?ref=postiz) | <img width="700" height="412" alt="WP-PROXY-THUMBNAIL-41" src="https://github.com/user-attachments/assets/6cf5b2c9-2687-4181-8964-2e7b90eace4f" /> | RapidProxy provides 90M+ residential IPs for social media, browser automation, and AI workflows, with smart rotation and stable sessions. From $0.55/GB; use RAPID10 for 10% off.


# Intro

- Schedule all your social media posts (many AI features)
- Measure your work with analytics.
- Collaborate with other team members to exchange or buy posts.
- Invite your team members to collaborate, comment, and schedule posts.
- Perfect for automation (API) with platforms like N8N, Make.com, Zapier, etc.

## Tech Stack

- Pnpm workspaces (Monorepo)
- NextJS (React)
- NestJS
- Prisma (Default to PostgreSQL)
- Temporal
- Resend (email notifications)

## Quick Start

To have the project up and running, please follow the [Quick Start Guide](https://docs.postiz.com/quickstart)

## Sponsor Postiz

We now offer a few options to sponsor Postiz:
- Just a donation: You like what we are building, and want to buy us some coffee so we can build faster.
- Main repository: Get your logo with a backlink from the main Postiz repository. Postiz has over 7M downloads and 20k views per month.

Link: https://opencollective.com/postiz

 <br />
  <br />

## Postiz Cloud vs. Open-source

Choose [Postiz Cloud](https://postiz.com/) for a fully managed experience, or deploy Postiz Open-source on your own infrastructure. Both provide the same core Postiz product and features.

We do not "gate" features or limit the license.

The main difference is the infrastructure you need to own, approval from social media providers, and deployment that might be hard at times (let your LLM deploy it)

| Area | Postiz Cloud | Postiz Open-source (self-hosted) |
|---|---|---|
| **Cost** | Subscription per plan, 7-day free trial | Free forever (AGPL-3.0); you pay only for your own infra |
| **Setup time** | Sign up and connect channels in minutes | Deploy with Docker / Coolify / Railway / any VPS; you configure Postgres, Redis, storage and env vars |
| **Hosting & data** | Hosted by Postiz; data stored in our infrastructure | Runs on your own server; data never leaves your environment |
| **Social platform apps** | Pre-approved apps for every channel, ready to use | You create your own developer apps on each platform and go through their approval (Meta, YouTube, TikTok can take weeks) |
| **Channels** | Limited by plan tier | Unlimited, every supported provider |
| **Posts per month** | Limited by plan tier | Unlimited |
| **Team members** | Limited by plan tier | Unlimited |
| **Scheduling, calendar views, cross-posting, repeated posts, post comments & delays, sets, signatures** | Included | Included |
| **Internal & Global Plugs, RSS auto-post, customer groups** | Included per plan | Included |
| **Analytics** | Included per plan | Included (requires your own app credentials with analytics scopes) |
| **AI Copilot, AI images, AI videos** | Included with monthly quotas per plan; keys managed by Postiz | Available if you bring your own OpenAI (and other provider) API keys; no quota, you pay the provider |
| **AI video clipping** | Included with monthly clipping minutes per plan | Requires your own provider keys and extra configuration |
| **Smart Agent** | Included per plan | Available with your own LLM key |
| **Public API & webhooks** | Included per plan | Included |
| **Agentic surfaces (MCP, CLI, Claude / ChatGPT / Codex / OpenClaw / Cursor connectors)** | Included, hosted MCP endpoint | Included, you point the MCP / CLI at your own instance |
| **Custom integrations** | Included per plan | Included; you can also modify the code and add providers |
| **Updates & maintenance** | Automatic, zero downtime for you | You pull new images and run migrations yourself |
| **Uptime, backups, security patches** | Managed by Postiz | Your responsibility |
| **Support** | Priority support via Discord / email per plan | Community support on Discord and GitHub |
| **Source access & customization** | No (SaaS) | Full source code, fork and modify freely under AGPL |
| **Compliance / data residency** | Postiz-controlled regions | Any region or air-gapped environment you choose |

<br />
<br />
  
## Postiz Compliance

- This GitHub repository contains the open-source, self-hosted edition of Postiz. Postiz is also available as Postiz Cloud, a fully managed service at postiz.com.
- Postiz hosted service uses official, platform-approved OAuth flows.
- Postiz does not automate or scrape content from social media platforms.
- Postiz does not collect, store, or proxy API keys or access tokens from users.
- Postiz never asks users to paste API keys into our hosted product.
- Postiz users always authenticate directly with the social platform (e.g., X, Discord, etc.), ensuring platform compliance and data privacy.

## License

This repository's source code is available under the [AGPL-3.0 license](LICENSE).

<br /><br />

<p align="center">
  <img src="https://github.com/snyk-labs/secure-developer-sample-repo/raw/main/badge_full.svg" alt="Secure Developer Badge Full" width="150">
</p>
