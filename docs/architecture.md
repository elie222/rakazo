# Architecture overview

A map of how Rakazo fits together, for someone opening the repository for the first time.
It names the moving parts, shows how they connect, and points to the files and guides that
go deeper. Library versions are in each `package.json`.

## The system in one picture

```mermaid
flowchart TB
  subgraph clients["Clients"]
    web["Web app<br/>React single-page app"]
    desktop["Desktop<br/>Electron shell around the web app"]
    mobile["Mobile<br/>Expo / React Native"]
    callers["CLI, bot API and MCP clients"]
    inbound["Chat apps, inbound email, webhooks"]
  end

  subgraph server["Server (one image, several roles)"]
    websrv["Web server<br/>static app, /rpc and /api proxy, screen proxy"]
    api["API<br/>Hono + oRPC, sign-in, routes, runs"]
    worker["Worker<br/>run recovery, scheduled jobs, sweeps"]
    pg[("PostgreSQL<br/>data, jobs, leases, NOTIFY")]
    files[("DATA_DIR or object storage<br/>bot homes, files")]
  end

  subgraph outside["Behind provider interfaces"]
    models["Model providers"]
    computers["Bot computers<br/>local Docker or a remote provider"]
    apps["Apps and tools<br/>MCP, OpenAPI, managed catalogs"]
  end

  web --> websrv
  desktop --> websrv
  websrv -->|"/rpc, /api"| api
  mobile -->|"/rpc, bearer token"| api
  callers -->|"/api/v1, /api/mcp"| api
  inbound -->|"webhook routes"| api
  api --> pg
  worker --> pg
  pg -. "NOTIFY: content-free signals" .-> api
  pg -. "NOTIFY" .-> worker
  api --> files
  worker --> files
  api --> models
  worker --> models
  api --> computers
  worker --> computers
  api --> apps
  worker --> apps
```

PostgreSQL is the only stateful service the server needs, plus a data directory or a bucket.
There is no cache, broker or vector database to run.

## Repository map

| Path                                                          | What it is                                                                                                                   |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `apps/api`                                                    | The HTTP server: sign-in, every client-callable procedure, webhooks, the bot API and MCP server. It also executes chat runs. |
| `apps/worker`                                                 | No HTTP server. Recovers runs, runs scheduled and backup jobs, and hosts the periodic sweeps.                                |
| `apps/web`                                                    | The React web app and the small Node server that serves and proxies it.                                                      |
| `apps/desktop`                                                | Electron shell that loads the web app and can run a whole server on the user's machine.                                      |
| `apps/mobile`                                                 | Expo app for iPhone, iPad and Android.                                                                                       |
| `apps/cli`                                                    | Command-line client for the bot API.                                                                                         |
| `apps/chrome`                                                 | Browser extension that syncs chosen site sign-ins to a Space.                                                                |
| `apps/www`                                                    | Marketing and documentation site. It renders this `docs/` folder.                                                            |
| `packages/contracts`                                          | Zod schemas and the oRPC contract every client and the API share.                                                            |
| `packages/core`                                               | Product logic that runs in both clients and server: catalogs, reducers, formatting, shared primitives.                       |
| `packages/db`                                                 | Prisma schema, migrations, repositories, row-level security, leases.                                                         |
| `packages/auth`                                               | Sign-in and sessions, built on Better Auth.                                                                                  |
| `packages/adapter-kit`                                        | The interfaces providers implement. Types only.                                                                              |
| `packages/adapters`                                           | Every provider implementation, plus the run engine, agent runtime, tools and computers.                                      |
| `packages/memory`                                             | The Markdown memory store.                                                                                                   |
| `packages/chat-ui`, `ui-web`, `ui-tokens`, `page-kit`, `i18n` | Shared interface code: chat rendering and hooks, web components, design tokens, bot-built Pages, translation catalogs.       |
| `packages/logging`, `testkit`                                 | Structured logging; test harnesses, emulators and evals.                                                                     |
| `infra/compose`                                               | Dockerfile, Compose files, installer and operations scripts.                                                                 |
| `infra/sandboxes`                                             | The bot computer image and the supervisor that manages local Docker computers.                                               |
| `scripts/checks`                                              | Mechanical checks for the repository's conventions (`pnpm checks`).                                                          |

## Technology

| Layer                | Choice                                                                                              |
| -------------------- | --------------------------------------------------------------------------------------------------- |
| Language and tooling | TypeScript, Node, pnpm workspaces, Turborepo, Biome, Vitest, Playwright                             |
| HTTP and RPC         | Hono, oRPC with Zod schemas                                                                         |
| Sign-in              | Better Auth (password, email code, social, passkeys, OIDC, SCIM)                                    |
| Database             | PostgreSQL through Prisma, with raw SQL where needed; row-level security                            |
| Background work      | Graphile Worker, in the same database                                                               |
| Agent loop           | Pi (`pi-agent-core`, `pi-ai`), run inside the API and worker processes                              |
| Web                  | React, React Router, Vite, Tailwind, TanStack Query, Base UI components, Lingui                     |
| Desktop              | Electron                                                                                            |
| Mobile               | Expo, React Native, expo-router                                                                     |
| Bot computers        | A Debian container image with a browser and a virtual display; Docker locally, or a remote provider |

## Five ideas that explain most of the code

1. **Contract first.** A procedure is declared once in `packages/contracts/src/<domain>/*-rpc.ts`,
   implemented in `apps/api/src/routes/`, and called from clients through a client whose
   types are inferred from the same contract. Nothing is generated.
2. **The Space is the boundary.** Every signed-in call runs as an actor of one user in one
   Space, and PostgreSQL row-level security filters rows to that Space. See
   [spaces](./spaces.md).
3. **Work starts at once; the database row is the durable record.** The process that makes
   work due starts it immediately. A row or a keyed backup job lets another process finish
   it if the first one dies. See [run dispatch](./run-execution.md).
4. **Signals carry no content.** After a write commits, the server publishes a small signal.
   Clients re-read through the normal procedures. Nothing polls.
5. **Providers sit behind interfaces and stay off until configured.** Models, computers,
   search, storage, email and the rest each have a provider-neutral interface in
   `packages/adapter-kit`. See [computer runtime](./computer-runtime.md).

## One call, end to end

Listing bots on the web app:

1. `apps/web/src/pages/space/Board.tsx` calls `useQuery(queries.bots.list.queryOptions())`.
2. `apps/web/src/lib/query/rpc.ts` posts to `/rpc` with the session cookie and the current
   Space in a header.
3. The web server (`apps/web/server/api-proxy.ts`) or the reverse proxy forwards `/rpc` to the API.
4. `apps/api/src/http/rpc-route.ts` reads the session and builds the actor.
5. The contract entry is `list` in `packages/contracts/src/bots/bots-rpc.ts`.
6. The handler is `authed.bots.list` in `apps/api/src/routes/bots.ts`. The `authed`
   middleware in `apps/api/src/routes/context.ts` checks sign-in, enters the tenant
   context, and publishes change signals after the handler returns.
7. `packages/db/src/bots/bot-repository.ts` reads through Prisma under row-level security.
8. oRPC validates the output against the contract and returns it.

To follow any other procedure, search for its name in `packages/contracts/src`, then for
`authed.<domain>.<name>` in `apps/api/src/routes`.

## Read next

- [Run dispatch and response timing](./run-execution.md)
- [Computer runtime and isolation](./computer-runtime.md)
- [Prompts](./prompts.md)
- [Content encryption](./content-encryption.md)
- [Self-hosting](./self-host.md)

## Experimental clients

[BloodBot](https://github.com/rakazobot/bloodbot) and [ExactBot](https://github.com/rakazobot/exactbot) maintain their own builds, tests and benchmarks. Each pins a Rakazo commit and regenerates shared inputs in a disposable checkout. Run `pnpm run setup` in the client repository. Use `RAKAZO_SOURCE` to fetch from a local Rakazo clone.
