# Troubleshooting

When an error offers **Troubleshoot**, follow that link for the cause and recovery steps.
If you do not run the server, share the guide with your server administrator.

## Get help from an AI assistant

You can give this page, the error code, and the app version to an AI assistant for help
applying the instructions to your setup. Copy this prompt and fill in the placeholders:

```text
Help me troubleshoot Rakazo using this guide:
https://rakazo.com/docs/troubleshooting/

Error code: <code from the relevant section below>
App version: <version>
Installation method: <published Docker images, source, or other>
What I was doing: <action that failed>

Read the relevant section before recommending changes. Ask for any missing details.
Explain what each change does and how to verify it. Do not request passwords, API keys,
access tokens, cookies, or an entire .env file. Ask only for the specific non-secret
settings needed. Do not disable authentication or URL validation to bypass the error.
```

Review proposed commands before running them. If the guide does not resolve the error,
[report a bug](https://github.com/elie222/rakazo/issues) with the error code, version,
installation method, and steps to reproduce. Remove secrets and personal information first.

## MCP OAuth redirect mismatch

**Code:** `MCP_OAUTH_REDIRECT_MISMATCH`

**Message:** “The sign-in address does not match this server's configuration.” Older
versions show “MCP OAuth redirect URI is not allowed”.

The app uses the address in your browser to build its sign-in callback. The API only
allows the callback configured through `WEB_ORIGIN`. This error means those URLs differ;
it happens before the external service's sign-in flow starts.

1. Copy the origin from the browser address: scheme, hostname, and port, without a path.
   For example, `https://app.example.com` or `http://127.0.0.1:5173`.
2. Check the API's effective `WEB_ORIGIN`. If it is the intended public address, open Rakazo
   at that address instead. `localhost` and `127.0.0.1` differ for this check, as do
   HTTP and HTTPS or different ports.
3. If the configuration is wrong, set `WEB_ORIGIN` to the address people actually use.
   For a public deployment, use its HTTPS origin and align `BETTER_AUTH_URL` and `API_URL`
   as described in the [self-hosting guide](./self-host.md). For local source development,
   `API_URL` can still name the separate API listener.
4. Restart the API with the updated environment. With Docker Compose, recreate the API
   service using the same Compose files and environment file as your installation;
   restarting an existing container alone does not update its environment.
5. Open the chosen address and reconnect the integration. Sign-in should now proceed
   past this error.

If you registered an OAuth client yourself, its allowed redirect URI must also match
`<WEB_ORIGIN>/mcp/oauth/callback`. That is a separate check by the external service;
see [MCP servers](./self-host-integrations.md#mcp-servers).

## Bots stopped running or scheduled routines do not start

**What you see:** bots stop answering or never start a run, scheduled routines miss their times,
and Docker still reports every container as healthy.

The worker runs scheduled routines and the backup jobs that recover interrupted runs. Older versions
could stop the job runner after a database connection timeout while the worker process stayed up.
From the deployment directory of a published-image install, check the worker's log:

```bash
docker compose --env-file .env -f docker-compose.images.yml logs --since 24h worker | grep -i "runner stopping"
```

A line such as `Runner stopping (reason: worker pool exited with error ...)` means the worker no
longer takes jobs. In newer versions, the [diagnostics report](./self-host.md#reporting-a-problem)
also shows jobs that are due but not picked up.

1. Restart the worker to resume jobs now:
   `docker compose --env-file .env -f docker-compose.images.yml restart worker`.
2. [Upgrade](./self-host-upgrading.md#upgrade) to the latest release, where this is fixed.
3. Turn on [scheduled stable updates](./self-host-upgrading.md#scheduled-stable-updates) so fixes
   like this one reach your server without a manual upgrade.

## Browser sessions keep getting cut off

**What you see:** a bot's browser closes or resets in the middle of a task, often on hosts running
several bots at once.

Each Docker computer has a memory ceiling, and Chromium is usually the largest process inside it.
When a computer reaches the ceiling, the kernel kills Chromium. Check the host's kernel log:

```bash
sudo dmesg -T | grep -i "out of memory"
sudo journalctl -k --since "-24h" | grep -i "out of memory"
```

Lines like `Memory cgroup out of memory: Killed process ... (chromium)` confirm it. The supervisor
also logs `computer.memory_near_limit` when a command fails close to the ceiling:

```bash
docker compose --env-file .env -f docker-compose.images.yml logs --since 24h supervisor | grep memory_near_limit
```

Raise `RAKAZO_COMPUTER_MEMORY` in `.env` (see [resource ceilings](./self-host-docker-computers.md#resource-ceilings)),
then recreate the supervisor with `up -d supervisor`. New computers get the new ceiling. The host
needs enough memory for every computer running at once plus the API, worker and database, so on a
small host run fewer bots at the same time or move to a larger one.

## Runs fail with rate limit errors

**What you see:** many runs fail at once, and the run error or the worker log shows a `429` or
`rate_limit_error` from the model provider.

The provider is refusing requests because the key has reached its request or token limit. Count
how often it happened recently:

```bash
docker compose --env-file .env -f docker-compose.images.yml logs --since 24h worker | grep -ci "rate_limit"
```

- Raise the key's limit with the provider, or connect a key on a higher tier.
- Spread scheduled routines over different times so they do not all start together.
- For a local or OpenAI-compatible server with a fixed token quota, set
  `RAKAZO_LOCAL_TOKENS_PER_MINUTE` so Rakazo paces calls under it. See [models](./self-host-models.md).

## Computers fail to start: no address space for a network

**What you see:** a bot's computer does not start, with “Docker has no address space left for
another computer network”. Older versions show “all predefined address pools have been fully
subnetted”.

Each bot's computer gets its own Docker network so computers cannot reach each other, and a stopped
computer gives its network back. Docker's default address pools hold about 31 networks for the
whole host, so a host already running other Compose projects can run out. Count them with
`docker network ls -q | wc -l`.

1. Remove networks nothing uses: `docker network prune`. This removes every unused network on the
   host, not only Rakazo's.
2. To make room for more, give Docker smaller subnets in `/etc/docker/daemon.json`, then restart
   Docker:

   ```json
   {
     "default-address-pools": [{ "base": "10.200.0.0/16", "size": 24 }]
   }
   ```

   This allows 256 networks. Pick a range your LAN and VPN do not use. Existing networks keep their
   subnets; new ones use the pool.

## What to send when asking for help

Include:

- The [diagnostics report](./self-host.md#reporting-a-problem). It contains no secrets or message content.
- The app version: `RAKAZO_IMAGE_TAG` from `.env`, or the revision in the diagnostics report.
- Recent API and worker logs covering the problem, for example
  `docker compose --env-file .env -f docker-compose.images.yml logs --since 2h api worker > rakazo-logs.txt`.
- For cut-off browser sessions, the `out of memory` lines from `dmesg` or the kernel journal.

Do not send your `.env` file or full log dumps. Trim logs to the time of the problem and remove
emails, hostnames and other personal information.
