# Configuration

Rakazo reads its settings from environment variables, normally kept in the `.env` file next to
the Compose file.

## Where settings live

Each service reads its settings when it starts, so restart the services that read a setting after
changing it. `.env.example` (source checkout) and `.env.images.example` (published images) list the
common ones with short notes.

Do not commit `.env`. Never put `COMPOSIO_API_KEY`, OpenRouter keys, or provider tokens in git, logs, or chat.

## Settings with names you choose

The Compose files pass the API and worker only the settings each one reads, listed by name, rather than the whole `.env`. A setting whose name you choose, such as `TELEGRAM_BOT_TOKEN_<NAME>` or `PHOTON_PROJECT_ID_<NAME>`, therefore needs its own line: add it under `api` and `worker` `environment` in an override file layered after the base file (and in `RAKAZO_COMPOSE_FILE` when the updater is enabled), with no value so Compose fills it from `.env`. `install-images.sh` names any `.env` setting that no container receives.

```yaml
# docker-compose.override.yml
services:
  api:
    environment:
      TELEGRAM_BOT_TOKEN_SUPPORT:
      TELEGRAM_WEBHOOK_SECRET_TOKEN_SUPPORT:
  worker:
    environment:
      TELEGRAM_BOT_TOKEN_SUPPORT:
      TELEGRAM_WEBHOOK_SECRET_TOKEN_SUPPORT:
```

`install-images.sh` layers a `docker-compose.override.yml` next to it automatically. In your own
commands, add `-f docker-compose.override.yml` after the base file.

## Core settings

All of these are optional:

```env
RAKAZO_EXTRA_AUTH_ORIGINS=   # extra origins allowed to sign in and call the API; see below
SIGNUPS_ENABLED=true
SIGNUP_ALLOWLIST=you@example.com,@company.com
AUTH_ENROLLMENT_ORGANIZATION_ID= # optional team for new SSO or SCIM accounts, see self-host-accounts.md
SCIM_BEARER_TOKEN=        # lets your identity provider add and remove accounts; see self-host-accounts.md
SANDBOX_PROVIDER=docker   # none, docker, e2b, novita, daytona, createos, boat, boxd, instabox, digitalocean, wuying, incus, exe, local-vm, kubernetes, railway; desktop runs commands on this host; keep fake only for pnpm test. Each provider's own keys are in .env.example.
AGENT_RUNTIME=pi          # Keep scripted only for pnpm test.
WAKEUP_DRIVER=graphile
SANDBOX_IDLE_MS=600000    # pause or stop after 10 minutes idle; 0 disables idle sleep
# Set 0 when self-hosting with Docker, where an idle computer costs nothing, to keep long-running apps and sessions up.
# E2B, CreateOS and Boat still apply their own timeouts.
COMPUTER_MAX_ACTIVE_MS=7200000 # uptime cap for providers that bill while running; minimum 60000; 0 disables
COMPUTER_MAX_ACTIVE_UNBILLED_MS=0 # uptime cap for providers that do not bill while running (Docker, Kubernetes, Incus); minimum 60000; 0 (default) disables; needs SANDBOX_IDLE_MS on
SANDBOX_COMMAND_TIMEOUT_MS=300000 # stop a shell command after 5 minutes; values above 3600000 (1 hour) use 3600000
MAX_TOOL_CALLS_PER_TURN=  # optional Pi turn tool-call fuse; unset/0 = unlimited; any non-integer fails at startup
RAKAZO_MESSAGE_USER_MAX_CHARS=500 # message_user length cap; narration stays at 500
RAKAZO_BOT_MEMORY_MAX_KB=4 # what a bot may save in its MEMORY.md; each turn carries up to 32 KB of memory, or 4x this when larger
RAKAZO_MAX_PARALLEL_SUBAGENTS=4 # subagents one bot may have working at once, any positive whole number; more can raise model use and cost
E2B_API_KEY=              # when SANDBOX_PROVIDER=e2b
NOVITA_API_KEY=           # when SANDBOX_PROVIDER=novita; build its template first
DAYTONA_API_KEY=          # when SANDBOX_PROVIDER=daytona
CREATEOS_SANDBOX_API_KEY= # when SANDBOX_PROVIDER=createos
BOAT_API_KEY=             # when SANDBOX_PROVIDER=boat
```

`STUCK_WORK_NOTIFY_AFTER_MS` (default `14400000`, 4 hours) is how long a queued run may sit before the worker sends a "still waiting" reminder. `STUCK_WORK_EXPIRE_AFTER_MS`
(default `86400000`, 24 hours) is how long before the worker stops it, leaves a status line in the
thread, and frees the bot's computer. Both take milliseconds from `60000` to `2592000000` (30 days);
anything else keeps the default. Setting the expiry below the reminder time skips the reminder. A
takeover request nobody acts on still stops after 30 minutes. `UNATTENDED_APPROVAL_EXPIRE_AFTER_MS`
(default `1800000`, 30 minutes) is how long an approval card an unattended run posts stays open
before the action is dropped; it takes the same `60000`–`2592000000` range, and a card from a chat
someone is in stays open until answered. The activity list keeps marking old
queued runs after 4 hours. A question the bot asks stays open until someone answers it, unless its
run holds a login or code it took only for itself: that run still stops at the expiry.

`MODEL_STREAM_MAX_RETRIES` (0 to 5, default `1`) retries a model stream that fails partway; more
retries let long turns survive brief provider failures.

Model timeouts are configurable in milliseconds. Invalid or out-of-range values retain their
defaults. Longer timeouts can help when several bots share a local inference server that queues
requests. For `RAKAZO_LOCAL_MODELS` servers and compatible model connections added in the app,
these settings are the only limits Rakazo applies, and a stream that is cut off names why in the
run's error details, such as `terminated (other side closed)`. Built-in providers still drop a
response after 5 minutes without data, and a proxy or load balancer in between may cut off a
silent stream sooner.

- `MODEL_STREAM_TIMEOUT_MS` (default `120000`, range `1000`–`2147483647`) is the time budget
  for retrying the same model. It also controls the wait for response headers when using the
  OpenAI Chat Completions, Responses or Codex API, Anthropic Messages, Mistral or Azure OpenAI.
  Other APIs, such as Google, Vertex AI, Bedrock and some routed models, use their own client
  timeouts.
- `MODEL_STREAM_IDLE_TIMEOUT_MS` (default `180000`, range `0`–`2147483647`) bounds how long
  a started response may remain silent. Set it to `0` to disable Rakazo's inactivity watchdog.
  Explicit request cancellation remains available. Disabling this protection can leave stalled
  requests waiting indefinitely if neither the provider nor the caller terminates them.
- `MODEL_CONNECT_TIMEOUT_MS` (default `30000`, range `1000`–`300000`) bounds connecting to an
  OpenAI-compatible model or speech connection added in the app. `RAKAZO_LOCAL_MODELS` servers
  and built-in providers retain Node's own connection timeout.

### Reaching Rakazo from a second address

Sign-in and API calls are accepted only from `WEB_ORIGIN`, `API_URL`, `BETTER_AUTH_URL` and the
mobile app. If you also open the same install from another address, such as a Tailscale name or a
LAN IP, the browser or desktop app gets `403 INVALID_ORIGIN`. List that address in
`RAKAZO_EXTRA_AUTH_ORIGINS`, comma-separated:

```env
RAKAZO_EXTRA_AUTH_ORIGINS=https://rakazo.your-tailnet.ts.net,http://192.168.1.20:5173
```

Each entry must be a bare origin (scheme, host, optional port; no path). `https://` is accepted for
any host. `http://` is accepted only for loopback, `.local`, and private-network IPs (RFC 1918 and
Tailscale's 100.64.0.0/10). Anything else is ignored and logged as a warning. Only origins you list
are trusted; the default is none. `WEB_ORIGIN` stays the address used in links, passkeys and OAuth
callbacks.

## Feature switches

| Variable                       | Default                   | Effect                                                                                                                                                                                                                                                                           |
| ------------------------------ | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TICKET_BOARD_ENABLED`         | `false`                   | Turns Tasks on for every account. Otherwise each person turns it on in **Settings → Labs**. Set it on the API and worker.                                                                                                                                                        |
| `USER_DEVICES_ENABLED`         | on                        | `false` stops signed-in desktop apps from letting bots run commands on the user's own computer. Set it on the API and worker.                                                                                                                                                    |
| `PI_SESSION_RECORDING`         | off                       | `true` records agent sessions as JSONL under `DATA_DIR/pi-sessions`. The files are not encrypted, so do not use it on a shared or multi-tenant install.                                                                                                                          |
| `PRIVACY_POLICY_URL`           | Rakazo's policy           | The privacy policy linked from the AI data-sharing notice. Set it on the API.                                                                                                                                                                                                    |
| `AUTH_RATE_LIMIT_ENABLED`      | on in production          | Rate-limits sign-in and other credential routes. `true` turns it on for an install that runs without `NODE_ENV=production`. Set it on the API.                                                                                                                                   |
| `MAX_API_KEYS_PER_ACCOUNT`     | `50`                      | Maximum number of API keys one account may hold (positive integer). Set it on the API.                                                                                                                                                                                           |
| `API_KEY_REQUESTS_PER_MINUTE`  | `60`                      | Requests each API key or MCP OAuth client may make per minute (positive integer). Reported in `/api/v1/openapi.json` and applied to existing keys on API restart. Set it on the API.                                                                                             |
| `RAKAZO_WORKSPACE_ROOTS`       | empty                     | Comma- or newline-separated local Git repository roots authorized for Hybrid development workspaces. Set on the API and worker.                                                                                                                                                  |
| `RAKAZO_WORKSPACE_STATE_DIR`   | `DATA_DIR/dev-workspaces` | Directory where per-task Git worktrees and recovery receipts are stored. Set on the API and worker.                                                                                                                                                                              |
| `RAKAZO_WORKSPACE_CHECK_IMAGE` | unset (disabled)          | Local Docker image for isolated repository checks (`--pull=never`, `--network=none`, read-only root, no host mounts, non-root). When unset, repository checks stay disabled and the built-in `patch-whitespace` check still runs on the stored patch. Set on the API and worker. |

## Projects for local Git repositories

Projects is an opt-in web and desktop feature. A server operator chooses repositories and enables each trusted Space. Everyone in an enabled Space can open those repositories and send their contents to a connected model. Use a dedicated clone with no private files or credentials in its Git history. Each task has its own thread and detached worktree. Tasks share the project's saved preferences and pinned starting commit.

1. Run `pnpm --filter @rakazo/api db:migrate` during the normal upgrade. Install Git on both the API and worker hosts. Point both services at the same repository and persistent worktree storage, using identical absolute paths. Use a single host unless both paths and Git worktree metadata are shared. For example, set these values and restart both services.

   ```dotenv
   RAKAZO_WORKSPACE_ROOTS=/srv/code/rakazo
   RAKAZO_WORKSPACE_STATE_DIR=/srv/rakazo-data/dev-workspaces
   ```

   A path to a Git repository authorizes that repository. A directory without a Git checkout authorizes **every immediate Git repository inside it**, including future additions. Use explicit repository paths where possible. Git needs write access to its worktree metadata. Keep the state directory outside the repositories.

2. From the repository root, set `space_id` to the intended Space's `id` from the `spaces` table. The admin CLI reads the process environment. If your configuration lives in the root `.env`, pass its absolute path before pnpm changes directories.

   ```sh
   space_id='replace-with-space-id'
   pnpm --filter @rakazo/api exec node --env-file="$PWD/.env" --import tsx src/cli/admin.ts space projects "$space_id" enable
   pnpm --filter @rakazo/api exec node --env-file="$PWD/.env" --import tsx src/cli/admin.ts space projects "$space_id" status
   ```

   Omit `--env-file="$PWD/.env"` if the shell already supplies the environment. On a built API installation with those variables set, use `node dist/cli/admin.js` in place of the command prefix through `src/cli/admin.ts`.

   To block access and revoke outstanding grants, replace `enable` with `disable`. Re-enabling preserves task history. Revise the plan and approve it again before continuing work.

3. In **Settings → Labs**, enable **Projects** and open it from the app rail. Choose **Open project**, select the repository and base, then **New task**. Pick a bot and optionally a model. Ask for a plan that lists the allowed paths and checks. Review the steps and scope before **Approve plan**. **Approve checks** authorizes named checks separately. **Continue implementing** starts the turn. Approval covers multiple in-scope edits on the same plan and workspace generation. A revision or reset requires fresh approval.

4. Review **Changes**, select a line to send feedback, then run the planned checks in **Checks**. The built-in `patch-whitespace` check looks for whitespace and merge markers in the patch. It does not run the project test suite. **Export patch** downloads the selected changes. Apply the patch in a clean checkout of the recorded base with `git apply --check path/to/change.patch` followed by `git apply path/to/change.patch`. Review, test and commit there. The source checkout stays on its current branch.

[Back up the dedicated repositories and task worktrees](./self-host-backups.md#projects-repositories-and-worktrees) alongside Postgres and application data.

### Running repository checks

For Rakazo lint, [build and test the offline check image](../infra/sandboxes/workspace-checks/README.md).

Repository scripts are off until the operator sets `RAKAZO_WORKSPACE_CHECK_IMAGE` on the API and worker. Use a trusted local Linux image with a shell, tar, and the required toolchain and dependencies available offline. The runner never pulls images or installs packages. It streams a snapshot into a disposable container with no network or host mounts. The snapshot excludes Git metadata, symlinks, submodules, ignored files and sensitive paths. The container runs as UID 65534 with a read-only root and temporary writable storage. The Docker client must work for the service account. Access to a host Docker daemon is privileged.

A stock Node image does not include this monorepo's dependencies. For Rakazo, start with the built-in check and run the full suite on the exported patch in a prepared checkout. Checks that require a package install, more than 512 MiB of RAM, or more than 60 seconds need a separate build environment. Keep the state directory when restarting or recovering. A reset starts a new generation and leaves the previous directory on disk.

## Chat history retention

Rakazo keeps chat history until someone clears the chat or deletes the bot. To delete it
automatically, set `CHAT_HISTORY_RETENTION_DAYS` on the API and worker to a whole number of days:

```env
CHAT_HISTORY_RETENTION_DAYS=180
```

About once an hour, one instance deletes the messages and the chat events older than that, oldest
first, so each chat keeps an unbroken recent history. A chat with a bot run in progress, or a
question or takeover waiting for an answer, is left alone until that finishes, and so is a message
still queued behind a run. A saved summary of older messages is dropped with them. Unset or empty keeps
everything. Any other value that is not a whole number from 1 to 36500 (`0` included) stops the worker,
and an API running its own jobs (`WAKEUP_DRIVER=memory`), from starting, so a typo never leaves
history kept unnoticed. Chats already open in an app keep showing deleted messages until they
reload.

Not deleted by this setting: run records (task prompts and errors), files and
screenshots bots stored, memory a bot saved, the quoted excerpt a reply keeps of the message it
answers, messages copied into a connected chat app, and the [audit log](./self-host-audit-log.md#retention),
which has its own retention. Deleted history cannot be restored from the app; [backups](./self-host-backups.md)
keep it for their own retention.

## Database roles

Rakazo uses two Postgres logins:

- The owner (`POSTGRES_USER`, or `DATABASE_MIGRATION_URL` outside Compose) runs migrations and
  owns the tables.
- The app login (`rakazo_app` with `POSTGRES_APP_PASSWORD`, or `DATABASE_URL`) is not a
  superuser, cannot bypass row-level security, cannot create objects, and can only read and write
  the app tables.

`pnpm db:migrate` (in containers, its prebuilt form `pnpm --filter @rakazo/api db:deploy`, which the
one-shot `migrate` container runs before the API starts) applies the migrations and the job queue
schema as the owner. Only that container gets the owner login, so code running in the API or
worker cannot find one that bypasses row-level security. It then creates the app login named in `DATABASE_URL`, or updates its
password, and grants it the `rakazo_app` role. When migrations run as a role without
`CREATEROLE`, as on some managed Postgres, create the login yourself and
`GRANT rakazo_app TO <login>`.

Messages, events, threads, memory, artifacts, secrets, model and voice credentials, skills, bots,
runs, tasks, routines, connections, MCP servers and sign-ins, computers, boards and tickets,
messaging identities and outbox, external conversations, steering messages, usage, scratchpad
items and approval rules have row-level security. Each signed-in request sees only its Space's
rows, plus the user's own account-level credentials. A query that leaves out its Space filter
returns nothing from other Spaces. A background job that acts for one run, routine, computer,
skill, thread or cloud agent runs as that row's Space and user, so agent tools get the same
backstop. Security events are written and read only in system scope. Reconcilers, queue sweeps,
chat delivery and webhooks run in a named system scope (`runAsSystem` in
`packages/db`). That scope also sends a key derived from the app login's password, which
`pnpm db:migrate` registers, so SQL that runs for one Space cannot switch itself into system scope.
An app login without a password in `DATABASE_URL` has no key, and `pnpm db:migrate` warns. The job queue's tables (`graphile_worker`) hold job metadata, not Space content:
graphile-worker turns on row-level security for them, and `pnpm db:migrate` adds a policy that
gives the app login every row.

With only `DATABASE_URL` set, migrations and the app share one login. Everything keeps working,
but `pnpm db:migrate`, the API and the worker warn that row-level security is not enforced. To fix
this, set `DATABASE_MIGRATION_URL` to the owner and `DATABASE_URL` to a new login.

Run `pg_dump` as the owner. The app login would only dump rows it is allowed to see.

## Database connections

The API and worker each keep a pool of 8 Postgres connections by default. `DB_POOL_MAX` sets both
to the same value, so size it for the worker: Graphile Worker needs at least 6, and the worker also
holds three listening connections and a leadership connection.
On migrated databases, billing uses durable seat updates even with in-memory run wakeups.
With billing enabled, each API reserves one additional connection for the seat worker’s
listener. When `REALTIME_DATABASE_URL` differs, only that listener uses the separate address.
Queue operations still use `DATABASE_URL`, so the listener login needs no Graphile queue permissions.

`REALTIME_DATABASE_URL` sends the long-lived `LISTEN` connections that carry live updates to a
different address than `DATABASE_URL`, for example a direct connection when `DATABASE_URL` goes
through a transaction pooler. It defaults to `DATABASE_URL`.

`GRAPHILE_WORKER_CONCURRENCY` (default `4`) caps concurrent deliveries from the older interactive
job queue during rolling upgrades. New agent runs dispatch straight from Postgres and do not take
those slots.

`RUN_DRAIN_ENABLED=true` lets a stopping worker end the turns it is running, for up to five
minutes, before it hands them back; otherwise it hands them back at once and the next worker
repeats the model call that was in flight. `docker-compose.prod.yml` turns it on. Turn it on only
where a stopping worker is left alone for longer than that, as Compose's `stop_grace_period` does:
a worker killed sooner leaves a run mid-turn waiting for its lease to expire.

## API and worker memory

Chat runs execute in the API container that receives the message, and routines and other
background runs execute in the worker, so both hold live agent turns. In the production Compose
file, `RAKAZO_API_MEMORY_LIMIT` and `RAKAZO_WORKER_MEMORY_LIMIT` cap them (Compose sizes such as
`2g` or `3072m`, default `2g` each); `CADDY_MEMORY_LIMIT` caps the Caddy proxy (default `512m`).
The published images Compose file reads `RAKAZO_API_MEMORY_LIMIT` and `RAKAZO_WORKER_MEMORY_LIMIT`
(defaults `1536m` and `2g`). Raise them on a larger host. Deploys briefly run the old and
new container of each side by side, so leave room for both. The production Compose file disables swap for both containers: a process
that outgrows its cap restarts instead of stalling every request, so give it room above its
usual peak.

## More API and worker containers

Each API and worker container runs on about one CPU core. On a host with more cores,
`RAKAZO_API_REPLICAS` and `RAKAZO_WORKER_REPLICAS` (default `1` each) run several; they share work
through Postgres and Caddy spreads requests across the API containers. The deploy script applies a
new count on its next run, starting that many new containers before it stops the old ones, so
leave memory for twice the count during a deploy. With more than one API container, give Telegram
bots and iMessage projects a webhook secret: without one each API polls for the same messages.

A deploy also briefly needs twice the database connections. Each API and worker container holds up
to `DB_POOL_MAX` connections plus a few for live updates, and Postgres allows 100 in all by default;
when twice the containers' total comes near that, run `ALTER SYSTEM SET max_connections = 200;` as
the owner (`POSTGRES_USER`) and restart Postgres. Otherwise a deploy fails some requests with
"too many clients".

## Postgres memory

The production Compose file sizes Postgres for an 8 GB host: `POSTGRES_MEMORY_LIMIT` caps the
container (default `2560m`), `POSTGRES_SHARED_BUFFERS` sets its cache (default `1GB`, which counts
against that cap) and `POSTGRES_EFFECTIVE_CACHE_SIZE` tells the planner how much data stays cached
(default `2GB`). The published images Compose file reads `POSTGRES_MEMORY_LIMIT` too (default
`2g`), but not the other two. On a smaller host, lower them along with the API and worker caps
above. Changing them restarts Postgres. The production Compose file disables swap for Postgres, so leave
room under the cap beyond `shared_buffers` for its connections and some file cache.

## Listening addresses

The API listens on `API_HOST` (default `127.0.0.1`) and `API_PORT` (default `3100`). Keep loopback
unless a container or a trusted reverse proxy must reach it; the Compose files set this for you.
When another API instance or worker reaches the socket-owning API through a separate private
listener, set `USER_DEVICE_FORWARD_ORIGIN` on that API to the listener's HTTP(S) origin.
Set it in that instance's process environment, such as a Compose override for a dedicated API
service. Each configured address must reach exactly one API instance, which holds the WebSocket.
In production Compose, set this shared value only when the API service runs on a single instance.
During a rolling replacement, the private listener must wait until it can reach a single instance.
Forwarding sends a server credential and desktop command data. Use HTTPS across hosts unless the
listener is reached entirely through an authenticated, encrypted tunnel such as Tailscale.

The published-images stack publishes the web app on `127.0.0.1:5173` and the API on
`127.0.0.1:3100`; set `RAKAZO_WEB_PORT` or `RAKAZO_API_PORT` to use other host ports.
For LAN access, set `RAKAZO_WEB_BIND` as described in
[Connecting a phone on the same network](./self-host-clients.md#connecting-a-phone-on-the-same-network).

## Outbound proxy

To send the API and worker's outbound traffic through a corporate proxy, set `HTTP_PROXY`,
`HTTPS_PROXY` and `NO_PROXY` (either case works) in `.env`. List the stack's own service names in
`NO_PROXY` so internal traffic skips the proxy:

```env
HTTPS_PROXY=http://proxy.example.com:3128
NO_PROXY=localhost,127.0.0.1,postgres,supervisor,api,worker,web
```

Guarded fetches tunnel to the address that passed the public-address check, so the proxy never
resolves the name. A proxy that classifies traffic by the CONNECT target drops a bare address. For
the HTTPS hosts it allows by name, set `RAKAZO_PROXY_CONNECT_BY_HOSTNAME_HOSTS` to a
comma-separated list of those hosts. A `*.example.com` entry matches subdomains only. A bare `*`
and a public suffix such as `*.com` are rejected. Listed hosts are still checked against local DNS
and their certificate, and plain HTTP stays pinned to the checked address. Leave it unset to keep
every tunnel on the checked address.

```env
RAKAZO_PROXY_CONNECT_BY_HOSTNAME_HOSTS=api.example.com,*.downloads.example.com
```

Proxies such as mihomo and sing-box can answer DNS with placeholder addresses from
`198.18.0.0/15` (Fake-IP). Rakazo refuses those like any private address, so web fetches and
connectors fail with "resolves to a private address". Make the proxy return real addresses to
Rakazo: in mihomo, set `enhanced-mode: redir-host`.

For mirrors of the installer and images, see [restricted networks](./self-host-restricted-network.md).

## Protected sign-in for shared logins

Organization owners and admins can save and revoke shared login sessions in the
web and desktop organization settings. The sign-in form supports websites with
a username field, a password field, and a submit button on the same page. It
waits for the heading you identify on the signed-in page before saving.

To enable protected sign-in, run the API on a trusted Linux host with access to
its local container engine and a host-visible temporary directory. Build the
image from `infra/sandboxes/protected-browser/Dockerfile`, then set
`PROTECTED_BROWSER_IMAGE` to the local image name and
`PROTECTED_BROWSER_SECCOMP_PROFILE` to the absolute host path of the Chromium
sandbox profile used by the protected browser workflow. The API starts each
sign-in in a fresh container and encrypts the saved session with the deployment
encryption key. Removing a saved session in Rakazo removes its local copy.

Each organization can run one sign-in at a time. The local container engine can
run two protected browsers at once, shared by all API replicas using its socket.
A request that reaches either limit returns immediately and can be retried.
A later sign-in can reclaim a protected browser container that was created
at least two minutes ago and never started, including after a slow container
creation or API interruption. If an older deployment left a container behind,
remove it after confirming its sign-in has ended.
