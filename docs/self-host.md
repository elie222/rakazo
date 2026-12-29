# Self-hosting Rakazo

Run the API, worker, web app, database and bot computers on a machine you control.
Other self-hosted AI agents are compared on the [self-hosted AI agent](https://rakazo.com/self-hosted-ai-agent/#other-agents) page.

The signed-in product is a long-running API, a Graphile Worker, Postgres, and a computer provider (Docker supervisor, DigitalOcean, E2B, Daytona, CreateOS, Boat, or [another provider](./self-host-sandbox-providers.md)). It is not a static site. The marketing site in `apps/www` can be hosted separately.

English | [简体中文](./zh-CN/self-host.md)

Already running Rakazo? [Find setup instructions for optional features](#configure-and-operate).

## Hosting platforms

The quickest way to run Rakazo is a DigitalOcean Droplet with Rakazo preinstalled. It comes with HTTPS and a private sign-up link for the first account.

[![Deploy to DigitalOcean](https://www.deploytodo.com/do-btn-blue.svg)](https://marketplace.digitalocean.com/apps/rakazo?refcode=de7fd0239eb7&action=deploy)

The button is a referral link. Other one-click options:

- [Deploy on Railway](https://railway.com/new/template/rakazo-template) ([setup guide](../infra/railway/README.md))
- [Deploy on Render](https://render.com/deploy?repo=https://github.com/elie222/rakazo) ([setup guide](../infra/render/README.md))

## What you need

- A server with 2 vCPUs and 4 GB of RAM. Rakazo itself uses about 1 GB; each running bot computer
  can use up to 2 GB (`RAKAZO_COMPUTER_MEMORY`), so add memory for several busy bots or use a
  remote computer provider.
- Docker Engine 26 or newer with the Compose plugin, curl and OpenSSL. On Linux, running the
  installer as root installs Docker for you. Nothing else is needed for the published images.
- A model: an OpenRouter key, a connection added in the app after signup, or a model server you
  run yourself ([models](./self-host-models.md)).
- For a public host, a domain and TLS ([production deployment](./self-host-production.md)).

## Published images (no checkout)

Pull Postgres and `ghcr.io/elie222/rakazo/app` into any empty folder. No clone or image build.
Requires Docker Engine 26+ (API 1.45+ for bot home volume subpaths), the Compose plugin, curl, and OpenSSL.

```bash
mkdir -p rakazo && cd rakazo &&
curl -fsSLO https://raw.githubusercontent.com/elie222/rakazo/main/infra/compose/install-images.sh &&
bash install-images.sh
```

The installer downloads `docker-compose.images.yml` and `.env.images.example`, creates `.env` with
random secrets, then pulls and starts the images. It preserves an existing `.env` when rerun. For
the installer secret list, non-reuse rules, and recovery, see
[Self-host secrets checklist](./self-host-secrets.md). To customize the public URL, image tag, or
optional providers before startup, run `bash install-images.sh --prepare-only`, edit `.env`, then
run `bash install-images.sh`. Flags may be combined in either order: `--prepare-only`, `--local`.
The installer downloads the Compose files from the release the images run: the pinned release
when `RAKAZO_IMAGE_TAG` is one such as `v0.8.0`, the same commit for a `sha-<full-commit>` tag, or
the newest stable release for `latest`. Other tags, such as `edge`, use `main`.

**Use local Docker computers only for personal, single-user installs.** For shared or production
instances, [choose a remote computer provider](./self-host-sandbox-providers.md#quick-pick) before
inviting users. You can still run Rakazo itself with Docker Compose.

`SANDBOX_PROVIDER` defaults to `docker`. The images Compose file runs a sandbox supervisor
(from the app image, on the internal network only) and pulls `ghcr.io/elie222/rakazo/computer`.
Signup and local Docker computers work without an E2B account. Optional remote providers: set
`SANDBOX_PROVIDER` to `e2b`, `novita`, `daytona`, `createos`, `boat`, or `digitalocean` and add the matching API key. The published-images
Compose stack requires `SANDBOX_SUPERVISOR_TOKEN` for every provider; leave it empty and `compose up` fails closed.

Optional: set `OPENROUTER_API_KEY` or connect a model in the UI after signup. Claude Pro or Max
and eligible ChatGPT plans connect with their own sign-in in **Settings → Models**
([model subscriptions](./model-subscriptions.md)). Other providers,
local models and approvals are covered in [models](./self-host-models.md).

The example defaults to `latest`, which follows stable releases only. Every publish is multi-arch
(`amd64` + `arm64`), so arm64 hosts need no special tag. A stable release must exist; setup never
falls back to a main build. Automatic updates are disabled by default; opt in to
[scheduled stable updates](./self-host-upgrading.md#scheduled-stable-updates) if desired.

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). Signup never grants server-administration permissions. Open **Settings → General** for [server admin setup](./self-host-accounts.md#server-admin-setup). Put TLS in front of `:5173` for a public host and set the three public origins to
that HTTPS URL.

Images Compose binds web to loopback (`127.0.0.1:5173`). Terminate TLS on the host and proxy
there. Vite preview same-origin-proxies `/api` and `/rpc`, so do not expose `:3100`. Set
`BETTER_AUTH_URL`, `WEB_ORIGIN`, and `API_URL` to that same HTTPS origin, and set
`RAKAZO_HOST` to its hostname (for example, `app.example.com`). Cookies and CORS follow those
origins.

To also reach the web app by other hostnames (a LAN IP or a tailnet name, for example), list
them comma-separated in `RAKAZO_ALLOWED_HOSTS`. Vite preview rejects any other `Host` header, and
the computer screen then stays blank.

```Caddyfile
app.example.com {
	reverse_proxy 127.0.0.1:5173
}
```

Open **Agent computer** on a bot, or send a message that uses the desktop, to see
the local Docker computer. For in-stack Caddy plus remote E2B computers, use the
[production Compose](./self-host-production.md#public-single-vm-deployment) path and `infra/compose/Caddyfile.prod`
instead of this host proxy.

### From a Docker panel

Server panels that deploy a Compose file from a URL (Hostinger's Docker Manager, Coolify, Dokploy
and similar) need no shell, installer or `.env`. Paste:

```text
https://raw.githubusercontent.com/elie222/rakazo/main/infra/compose/docker-compose.standalone.yml
```

It is the images Compose file with one addition: on first start, a one-shot `secrets` service
generates every secret the installer would ([secrets checklist](./self-host-secrets.md)) into the
`secrets` volume. Later starts reuse them and never replace one. Each service gets a copy of only
the secrets it uses. A value you set as an environment variable in the panel always wins over the
generated one, so set it before the first start or not at all: a changed database password or
`ENCRYPTION_KEY` breaks an existing install.

Set `RAKAZO_PUBLIC_URL` to the address people open, such as `https://app.example.com`, whenever
they reach Rakazo by anything but `127.0.0.1`: it sets `BETTER_AUTH_URL`, `WEB_ORIGIN` and `API_URL`
and allows its host, and without it the app refuses that address. Optional variables:

- `OPENROUTER_API_KEY`, or add a model in the app after signup.
- `RAKAZO_WEB_BIND`: the web port stays on `127.0.0.1:5173`, so nothing is public until you choose.
  When the panel's proxy reaches the `web` service on port 5173 over Docker's network, leave it.
  To open the app directly at the server's address, set `RAKAZO_WEB_BIND=0.0.0.0` and
  `RAKAZO_PUBLIC_URL=http://<server-address>:5173`. That serves sign-in over plain HTTP, so use it
  only to try Rakazo and put TLS in front before real use.

The `secrets` volume holds `ENCRYPTION_KEY`, so back it up with the database: encrypted content
cannot be read without it. Removing the stack's volumes deletes both.

[Admin commands](#admin-commands) run through the same start step, which reads the generated
secrets: `docker compose exec api sh /run/rakazo-secrets/start node dist/cli/admin.js …`.

### Restricted networks / mirror downloads

If the installer, Compose downloads, or image pulls are blocked, use the
[restricted-network guide](./self-host-restricted-network.md) for mirror settings and local files.

## Any VPS: paste user data

Hosts such as DigitalOcean, Vultr, Akamai (Linode), Hetzner and Hostinger take a cloud-init
"user data" script when you create a server. Create an Ubuntu 22.04 or newer server of the
[size above](#what-you-need), paste [`infra/cloud-init/user-data.yaml`](../infra/cloud-init/user-data.yaml)
into that field, and Rakazo installs itself into `/opt/rakazo` on first boot with no SSH.
`/var/log/cloud-init-output.log` shows progress.

Its two settings are optional. `OPENROUTER_API_KEY` gives everyone a model; user data stays readable
from the host's metadata service, so you may prefer to connect a model in the app instead. Without
`RAKAZO_DOMAIN`, Rakazo listens only on the server's loopback: open an SSH tunnel with
`ssh -N -L 5173:127.0.0.1:5173 root@SERVER_IP` and browse to `http://127.0.0.1:5173`.

To serve it publicly, point a domain's DNS at the server and run:

```bash
sudo bash /opt/rakazo/setup-server.sh --domain app.example.com
```

This sets the public origins in `.env`, restarts the stack and starts Caddy, which serves the
domain with an automatic HTTPS certificate. Setting `RAKAZO_DOMAIN` in the user data does the same
on first boot. Signup is open, so once your account exists, close it:

```bash
sudo bash /opt/rakazo/setup-server.sh --close-signup
```

The script is safe to rerun, and the login message repeats the next step.

## Docker Compose (single machine)

1. Copy `.env.example` to `.env` and set `POSTGRES_PASSWORD` and `POSTGRES_APP_PASSWORD` (`openssl rand -hex 16` each), plus `BETTER_AUTH_SECRET`, `ENCRYPTION_KEY`, and `SCREEN_PROXY_SECRET` to independent long random strings (32+ characters; 64 hex for `ENCRYPTION_KEY`). Docker sandboxes also need a dedicated `SANDBOX_SUPERVISOR_TOKEN`. Keep existing `ENCRYPTION_KEY` values so stored credentials stay decryptable.
2. Optional: set `OPENROUTER_API_KEY` for a deployment-wide model connection, or add a model connection in the app after signup. Set `COMPOSIO_API_KEY` only if you want Plugins.
3. Build the computer image: `pnpm sandbox:build` (Compose also builds it via the `computer` service).
4. `docker compose --env-file .env -f infra/compose/docker-compose.yml up --build -d`. The services
   then come back after a crash or reboot; follow them with `logs -f` in place of `up --build -d`.
5. Open the web origin (`http://127.0.0.1:5173` by default). Signup never grants server-administration permissions. Open **Settings → General** for [server admin setup](./self-host-accounts.md#server-admin-setup).

On Windows, if an older clone with `core.autocrlf=true` leaves the computer pane hung on boot (`bash\r` in sandbox logs): from a clean worktree, set `git config core.autocrlf false`, run `git add --renormalize . && git checkout -- .`, then rebuild with `pnpm sandbox:build`.

Compose runs Postgres, the sandbox supervisor (Docker socket), API, worker, and a Vite preview of the web app. Bot computers are sibling containers (`rakazo/computer:local`) on separate per-bot networks; only the supervisor and screen proxy join each one. The API process does not get an unrestricted Docker socket; the supervisor owns the lifecycle.

Postgres stays on the Compose network only (not published on the host), matching the images
compose. Credentials come from `.env` (`POSTGRES_PASSWORD` is required). Prefer a URI-safe value
(`openssl rand -hex 16`); characters such as `@ : / ? # %` break the interpolated `DATABASE_URL`
inside Compose. Official Postgres images set user, password, and database only on first volume
init, so an existing database volume keeps its original identity: keep those values in `.env`, or
change them in place with `ALTER ROLE` / rename. Recreate the volume only after a backup (or when
the data is disposable); `docker compose down -v` deletes all Postgres state. For host-side clients
(`pnpm db:migrate`, GUI tools),
add `infra/compose/docker-compose.postgres-host.yml` so Postgres is published on loopback
`127.0.0.1:5433`, or use
`docker compose --env-file .env -f infra/compose/docker-compose.yml exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'`.
Do not publish Postgres on a public interface.

## Local (source checkout)

Same as the README quick start: `.env` from `.env.example`, `pnpm sandbox:build`, `pnpm dev`, then the URL it prints ([http://127.0.0.1:5173](http://127.0.0.1:5173) by default, or `http://localhost:5173` — both loopback hosts are trusted). Electron: `pnpm --filter @rakazo/desktop dev` while that stack is up, choosing **Existing instance** with that address. The desktop app's **This computer** option manages a separate local stack, using port 45173 by default so it can run alongside `pnpm dev`. If that port is occupied, the app selects and remembers another loopback port. All desktop traffic uses the web origin. That server is only reachable from the same computer, so phones can't connect to it; see [Desktop "This computer" servers](./self-host-clients.md#desktop-this-computer-servers).

On Apple silicon Macs with macOS 26 or later, builds that include a server bundle can run this stack without Docker. Fresh setups use this path, downloading the server and computer runtime as needed. Existing Docker setups are offered a move while Docker is running; **Keep Docker** preserves the Docker path. Moving copies the bots and data and stops the old Docker stack without removing it. The Docker-free server stops when the desktop app quits.

Other builds and platforms use Docker Compose and the published images (see [Published images](#published-images-no-checkout)); their managed API gets a Docker-assigned loopback port. These Docker containers keep running after the app quits. **Quit and Stop Bots** in the application menu stops the managed stack and quits, for either runtime; switching to another server also stops it. Unpackaged development builds normally have no server bundle; use **Existing instance** for the source development stack.

On headless Linux hosts running the API and worker directly, install Fontconfig and a Latin font for PNG chart labels. On Debian and Ubuntu, install `fontconfig` and `fonts-dejavu-core`.

For source development in WSL, keep the checkout and `data` directory in the Linux filesystem (for example, `~/rakazo`), and run `pnpm dev` as your normal user. The host-run supervisor matches bot container UID/GID to that user. If Docker Desktop container IPs are unreachable, set `SANDBOX_CONTROL_VIA_LOOPBACK=true` in `.env`; this publishes the token-protected control service on a random loopback port. Leave this unset for the Compose-hosted supervisor.

Compose bot homes mount only their own subdirectory of the application volume using Docker volume semantics. Docker's internal volume paths are never used as host bind mounts.

## Everything on DigitalOcean

One DigitalOcean API token can run bot computers, app integrations and models, with no other
vendor. A [server admin](./self-host-accounts.md#server-admin-setup) pastes it once in
**Admin → Server defaults → DigitalOcean → Connect**. Rakazo checks the token and saves it as:

- the computer provider: bot computers run as
  [DigitalOcean sandboxes](./self-host-sandbox-providers.md#digitalocean-computers);
- the default model for everyone, on
  [DigitalOcean serverless inference](./self-host-models.md#digitalocean-models) (Kimi K2.6, or
  the DigitalOcean model already chosen);
- the [Action Gateway](./self-host-integrations.md#apps-and-connectors) provider for apps.

If another computer provider or default model was chosen before, Rakazo asks before replacing it.
**Disconnect** puts all three back to the server's own defaults. The row shows when the server
can choose computers in Admin (`COMPUTER_SETTINGS_ENABLED=true`, which the DigitalOcean
Marketplace image sets) and the default model is not set by model credits.

The token needs access to Harness Runtime, Action Gateway and serverless inference. Without the
admin step, the same setup works from `.env`:

```bash
DIGITALOCEAN_TOKEN=dop_v1_...
SANDBOX_PROVIDER=digitalocean
PI_DEFAULT_PROVIDER=digitalocean
```

The token alone turns on Action Gateway and lets people connect DigitalOcean models; computers and
the deployment model switch to DigitalOcean only through the two settings above, so an existing
`SANDBOX_PROVIDER` or `PI_DEFAULT_PROVIDER` is never overridden. Set
`DIGITALOCEAN_ACTION_GATEWAY_TOKEN` only to use a different token for apps.

### What it costs

Rakazo is free; DigitalOcean bills your team. An example for one person running their own server,
at December 2026 prices:

|                                | Light use               | Daily use                 |
| ------------------------------ | ----------------------- | ------------------------- |
| Droplet (Basic, 2 vCPUs, 4 GB) | $24                     | $24                       |
| Bot computer (Medium sandbox)  | 10 hours, under $1.30   | 40 hours, about $5        |
| Model (Kimi K2.6)              | 5 tasks a day, about $8 | 20 tasks a day, about $33 |
| **Total a month**              | **about $33**           | **about $62**             |

A task here is about 50,000 input and 2,000 output tokens. Cached input costs a fifth as much, so
long conversations often cost less. Most tasks never open the computer, and Rakazo pauses it when
idle. Sandboxes bill per second, at most $0.126 an hour; a running computer that is waiting pays
only for memory, about $0.04 an hour, and a paused one only for storage. Action Gateway costs $0.10
per 1,000 app actions. Check [DigitalOcean's pricing](https://www.digitalocean.com/pricing) for
current rates.

## Configure and operate

- [Configuration](./self-host-configuration.md): how settings reach each service, run limits, the
  database and outbound proxies.
- [Secrets](./self-host-secrets.md): the required keys and how to keep them.
- [Sign-in and accounts](./self-host-accounts.md): who can sign up, [setting up a team](./self-host-accounts.md#set-up-a-team),
  email, SSO, passkeys and passwords.
- [Announcements](./announcements.md): notices server admins publish for everyone on the deployment.
- [Models](./self-host-models.md): model providers, local models, approvals, media generation and
  [voice / live calls](./self-host-models.md#voice).
- [Deployment speech](./deployment-voice.md): supply a shared server-wide default voice provider
  (`DEPLOYMENT_VOICE`) for users without their own voice key.
- [Meeting links](./self-host-meetings.md#configure-a-deployment) and [calendar auto-join](./self-host-meetings.md#schedule-calendar-meetings) let bots attend online meetings. [In-person recording](./meetings.md#transcribe-an-in-person-meeting) uses your microphone and a voice provider for captions.
- [Phone calls](./self-host-phone-calls.md): outbound PSTN business phone calls via Twilio
  (`TELEPHONY_*`).
- [Tools and integrations](./self-host-integrations.md): web search, memory, MCP servers,
  messaging apps, cloud coding agents and payments.
- [Bot email addresses](./self-host-inbound-email.md): an address for each bot, so mail you
  forward or CC to it starts its routines.
- [Webhooks on a private network](./self-host-webhooks.md): receive webhooks while the app stays
  on your tailnet, LAN or VPN.
- [Computer providers](./self-host-sandbox-providers.md) and
  [Docker computers](./self-host-docker-computers.md): where bot computers run and how they are
  limited.
- [Kubernetes / k3s installation](./self-host-kubernetes.md): a staged single-node recipe,
  computer isolation and login-gate troubleshooting ([한국어](./ko-KR/self-host-kubernetes.md)).
- [Storage and encryption](./self-host-storage.md): content encryption, object storage and upload
  limits.
- [Production deployment](./self-host-production.md): a public single-VM install with automatic
  HTTPS.
- [Backup and restore](./self-host-backups.md) and [upgrading](./self-host-upgrading.md).
- [Logs and monitoring](./self-host-observability.md): logs, error reports, traces, security events
  and alerts.
- [Audit log](./self-host-audit-log.md): who did what in each organization, retention, export
  and SIEM forwarding.
- [Apps and clients](./self-host-clients.md): mobile and desktop apps, push, client updates and web
  page settings.
- [Billing](./self-host-billing.md): optional Stripe plans and model credits.
- [Restricted networks](./self-host-restricted-network.md): mirrors when downloads are blocked.

## Admin commands

`admin.js` runs operator tasks from the API container. It needs shell access to the server and opens
no port.

```bash
docker compose --env-file .env -f docker-compose.images.yml exec api \
  node dist/cli/admin.js bot webhook-key <bot-id> [--rotate] [--json]
```

`bot webhook-key` gives a bot that has no webhook key a new one and prints its webhook URL
(the [published webhook address](./self-host-webhooks.md) when there is one, else `API_URL`, +
`/api/v1/bots/<bot-id>/webhook`) and the key. When the bot already has one, it
prints only the URL; `--rotate` replaces the key, and the old one stops working. `--json` prints
one line, `{"botId","url","key","created"}`, for piping into another program so the key stays
out of chat and logs. Each new key is recorded as a `credential.changed`
[security event](./self-host-observability.md#security-events) with `by: operator`.

### Pausing a Space

```sh
node dist/cli/admin.js space pause <space-id>
node dist/cli/admin.js space status <space-id>
node dist/cli/admin.js space resume <space-id>
```

`space pause` freezes a Space, for example while its database is copied elsewhere. Its runs in
progress are cancelled. No new run starts from any trigger, its routines and queued jobs wait,
and its members and API keys get a "This space is paused" error. Chat messages and webhooks
sent to it are accepted and dropped, so nothing replays when it resumes. Email to its bots is
refused as a temporary failure instead, so the sender's mail server keeps it and delivers it once
the Space resumes, or reaches its new server after a move. Its computers
are left as they are. `space status` reports whether runs are still active; run `space pause`
again if any are. A stopped run's worker can finish its current step for a few minutes, so when
`status` names a time, wait until then before copying. `space resume` restores it as it was:
waiting jobs run, and routines that came due while it was paused run once. Both are recorded in
the audit log.

### Deleting a computer

```sh
node dist/cli/admin.js computer delete <computer-id> --confirm
```

`computer delete` permanently removes a cloud computer no bot uses: its sandbox at the provider,
its saved files and its row. Its usage history stays. It refuses while a bot is still on the
computer. Omit `--confirm` to preview it.

### Account deletion and billing

Grant complimentary own-key access with `node dist/cli/admin.js access grant <email> <free-months> [standard|pro|max|ultra]`.
For example, `node dist/cli/admin.js access grant person@example.test 6 max` gives Max benefits for
six 30-day months without creating a subscription. Grants of the same named tier extend its expiry.
The highest unexpired named tier applies while the organization uses its own API key and has no
active subscription or subscription awaiting billing recovery. Omitting the tier uses the original
Standard access grant.

Reset an account's password (without needing email delivery) with `node dist/cli/admin.js account password-reset <email|userId> [--stdin | --generate] [--json]`. It prompts privately on a terminal by default, reads a piped password with `--stdin`, or creates and prints a random password with `--generate`. It revokes active sessions, paired devices and page apps, and records an operator `auth.password.changed` event. See [Reset a password without email](./self-host-accounts.md#reset-a-password-without-email).

Run these from the API container. Omit `--confirm` to preview the target and action.

```sh
node dist/cli/admin.js account delete person@example.test --confirm
node dist/cli/admin.js billing cancel person@example.test --confirm
node dist/cli/admin.js billing refund person@example.test EXAMPLE-0001 --confirm
```

- **Account deletion** uses the same cleanup as Settings. It permanently removes the account and
  the Spaces that go with it, cancels their subscriptions, and requires the database job runner.
- **Billing cancellation** immediately ends the selected organization's subscriptions and expires
  its open checkouts. If the account owns several billing organizations, pass the organization ID
  after the email.
- **Billing refunds** return the full amount of a paid invoice with a single, undisputed card
  charge. Review the invoice and credit usage before confirming. Refunds of model-credit
  purchases reconcile through the usual billing sync. Use the separate cancellation command to
  end a recurring plan.

## Reporting a problem

For a slow or failed reply, type `/diagnose` in the chat and select **Diagnose reply**.
To inspect an older message, choose **Reply** on it first. This reads your own run in that
chat without calling a model. Review the report, choose **Copy report**, then paste it into a
[GitHub issue](https://github.com/elie222/rakazo/issues/new) with what you expected to happen.
Nothing is posted automatically.

First response measures when the server produced the first visible output. Total includes
later work and waits for input. Tool calls can overlap, so their durations do not add up to
the total. Custom tool names, arguments, results and raw error text are excluded.

For installation problems or when you cannot open chat, use the server report below.

Attach a diagnostics report to a [self-host issue](https://github.com/elie222/rakazo/issues/new?template=self-host.yml):

```bash
docker compose -f docker-compose.images.yml exec api node dist/cli/diagnostics.js
```

From a checkout, run this from the repository root instead, with
`infra/compose/docker-compose.prod.yml` for a production deployment:

```bash
docker compose --env-file .env -f infra/compose/docker-compose.yml exec api node dist/cli/diagnostics.js
```

The report lists the revision, which features are on, migration status, job queue health, each
bot's MCP servers with their health, failed runs from the last day grouped by kind, and the latest
runs. It prints no secrets, settings values, names, addresses,
paths or message content; servers, bots and runs appear only as short hashes.

When a user asks their bot to report a bug or send feedback, the report is saved on your server
in the `feedback_reports` table, with the chat, bot and run it came from. Nothing is sent to the
Rakazo project.
