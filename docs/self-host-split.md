# Run Rakazo as separate services

Run each part of Rakazo as its own process, with a PostgreSQL server, file storage and secrets that
you provide. Nothing here depends on one machine or one cloud: any platform that runs containers
and can start a one-off job will do.

For one VM, see [production deployment](./self-host-production.md). For one node with everything
inside the cluster, see [Kubernetes / k3s installation](./self-host-kubernetes.md).

<!-- UNVERIFIED: this guide is written from the code and the other layouts. Remove a marker only after its section has run. -->

## What you run

One image, `ghcr.io/elie222/rakazo/app`, holds all the code
([published images and tags](./self-host-upgrading.md#published-images-and-tags)). Each part starts
it with a different command.

```text
Browser → HTTPS edge → web (port 5173)
                         ├─ /api, /rpc, device socket → api (port 3100) → PostgreSQL
                         └─ /novnc/session/*          → bot computer
worker (no port) → PostgreSQL, file storage, computer provider
migrate, bootstrap: one-off jobs
```

| Part      | Folder in the image | Command                                                     | Port | Who reaches it   |
| --------- | ------------------- | ----------------------------------------------------------- | ---- | ---------------- |
| migrate   | `/app/apps/api`     | `node dist/cli/migrate-database.js`                         | none | runs once, first |
| api       | `/app/apps/api`     | `node --enable-source-maps dist/index.js`                   | 3100 | web only         |
| worker    | `/app/apps/worker`  | `node --enable-source-maps dist/index.js`                   | none | nobody           |
| web       | `/app/apps/web`     | `node_modules/.bin/vite preview --host 0.0.0.0 --port 5173` | 5173 | the HTTPS edge   |
| bootstrap | `/app/apps/api`     | `node dist/cli/bootstrap-owner.js`                          | none | runs once, last  |

Web is the only public entry point. Keep API, web and screen paths on one HTTPS origin: set
`BETTER_AUTH_URL`, `WEB_ORIGIN`, `API_URL` and `RAKAZO_HOST` to the name people type, and give web
`API_PROXY_TARGET`, the address of the api. Sign-in is refused with `Invalid origin` from any other
name, and web refuses a host it does not know. To accept more names, list them in
`RAKAZO_ALLOWED_HOSTS` (web) and `RAKAZO_EXTRA_AUTH_ORIGINS` (api), comma-separated. The edge must
pass WebSocket upgrades and the Host header, and must not inject scripts: the content security
policy allows only the page's own origin, so a tag manager or similar injection is blocked and can
stop the page loading. See
[client addresses](./self-host-production.md#client-addresses) for `TRUSTED_PROXIES`.

## What you provide

| You provide   | It must                                                                                                                                    | Read more                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| PostgreSQL    | be version 16 or newer, accept direct connections (no transaction-mode pooler such as PgBouncer) and hold a database of its own for Rakazo | [database](#database), [connections](./self-host-configuration.md#database-connections) |
| File storage  | be an S3-compatible bucket or an Azure Blob container, set from the first start, so `DATA_DIR` is only scratch space                       | [bot homes in object storage](./self-host-storage.md#bot-homes-in-object-storage)       |
| Secrets       | reach each process as environment variables, from whatever store you use                                                                   | [secrets](#secrets)                                                                     |
| Bot computers | come from a provider that needs no Docker socket on your hosts, such as E2B                                                                | [computer providers](./self-host-sandbox-providers.md)                                  |
| A model key   | be set for the api and worker                                                                                                              | [models](./self-host-models.md)                                                         |
| HTTPS edge    | end TLS and forward to web as described above                                                                                              | [production deployment](./self-host-production.md)                                      |

Every process needs to reach PostgreSQL. The api and worker also need the file storage and, for
computers, the provider's address.

## Secrets

Generate every random value yourself and keep a copy of `ENCRYPTION_KEY` outside this deployment:
without it, encrypted content cannot be read.

| Secret                   | Used by                         | Notes                                                    |
| ------------------------ | ------------------------------- | -------------------------------------------------------- |
| `DATABASE_URL`           | api, worker, migrate, bootstrap | the runtime login, with a password                       |
| `DATABASE_MIGRATION_URL` | migrate                         | the owner login; give it to no other part                |
| `ENCRYPTION_KEY`         | api, worker, bootstrap          | 32 random bytes as hex; cannot be recovered              |
| `BETTER_AUTH_SECRET`     | api, bootstrap                  |                                                          |
| `SCREEN_PROXY_SECRET`    | api, web                        | the same value in both, different from the other secrets |
| `OWNER_PASSWORD`         | bootstrap                       |                                                          |
| provider and model keys  | api, worker                     | for example `E2B_API_KEY` and `OPENROUTER_API_KEY`       |

The other settings are not secret. A changed secret does not reach a running process: restart it.
The full list is in [configuration](./self-host-configuration.md). Three are easy to miss when the
parts run in separate containers:

- `API_HOST=0.0.0.0` on the api. It listens on `127.0.0.1` by default, so web and the readiness
  probe cannot reach it from another container.
- `SIGNUPS_ENABLED=false` on the api, from its first start. Unset, anyone who can reach the
  public address can register.
- `DATA_DIR=/data` on the api and worker. The image creates `/data` for the user the processes run
  as; the default folder under `/app` is not writable by it.

## Database

Create a database for Rakazo on your server, owned by a login that can create roles. That login is
the owner: its URL is `DATABASE_MIGRATION_URL` and only the migrate job receives it. As the server
admin:

```sql
CREATE ROLE rakazo_owner LOGIN PASSWORD '<password>' CREATEROLE NOSUPERUSER;
GRANT rakazo_owner TO CURRENT_USER;   -- managed servers: the admin must belong to the owner first
CREATE DATABASE rakazo OWNER rakazo_owner ENCODING 'UTF8' TEMPLATE template0;
```

Run `CREATE DATABASE` on its own, outside a transaction. Then connect to the new database and give
the owner the `public` schema. On managed servers it is not owned by the database owner, and the
migrate job fails with `permission denied for schema public` without this:

```sql
ALTER SCHEMA public OWNER TO rakazo_owner;
```

The runtime login is the one named in `DATABASE_URL`. Pick its name and a hexadecimal password
(they go into a URL and need no escaping). The migrate job creates the group role `rakazo_app`, the
runtime login and its grants, or updates its password. Rakazo needs no extensions. Managed servers
usually require TLS: add `?sslmode=require` to both URLs.

```text
DATABASE_MIGRATION_URL=postgres://<owner>:<password>@<host>:5432/rakazo
DATABASE_URL=postgres://<runtime login>:<password>@<host>:5432/rakazo
```

If the owner cannot create roles, create them first and the job uses them as they are:

```sql
CREATE ROLE rakazo_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE <runtime login> LOGIN PASSWORD '<password>' NOBYPASSRLS;
GRANT rakazo_app TO <runtime login>;
```

A database for Rakazo may share a server with other applications' databases. Two Rakazo databases on
one server need different runtime login names, because the job rewrites the password of the login it
is given. Roles belong to the server, so a runtime login of one installation can reach the other's
database where its policies allow: do not share a server between installations that must stay apart.

## Start in this order

1. Run **migrate** and wait until it has succeeded. It creates the schema, the job queue and the
   runtime login. If it stops with a message that it cannot create the login, use the SQL above.
2. Start **api**, **worker** and **web**.
3. Run **bootstrap** once. It creates the owner account from `OWNER_EMAIL` and `OWNER_PASSWORD` and
   does not change the api's sign-up setting, so `SIGNUPS_ENABLED=false` must already be set on
   the api.

Check that web reaches the api by calling the api's health procedure through the public address:

```bash
curl -fsS -X POST "https://$HOST/rpc/health" \
  -H 'content-type: application/json' -H "origin: https://$HOST" -d '{"json":{}}'
```

It answers with `"ok":true` and a version. The public `/health` path is served by web, not the api.
Then sign in with `OWNER_EMAIL` and `OWNER_PASSWORD`.

## Health checks

<!-- UNVERIFIED -->

| Part   | Check                                             | Meaning                                                                     |
| ------ | ------------------------------------------------- | --------------------------------------------------------------------------- |
| api    | liveness: `GET /health`                           | the process answers; it never touches the database                          |
| api    | startup and readiness: `GET /ready`               | 503 when the database is unreachable for 1.5 seconds or the app is degraded |
| web    | `GET /` on 5173                                   | the server answers                                                          |
| worker | `node dist/health-check.js` in `/app/apps/worker` | exits 0 while the worker's status file is fresh                             |

Use `/ready` for readiness so a new release that cannot reach the database takes no traffic, and
`/health` for liveness so a database outage does not restart the api. A platform that cannot run
a command probe cannot run the worker check: alert on worker restarts and read its logs instead.

## Shutdown and deploys

<!-- UNVERIFIED -->

Platforms stop a process with SIGTERM and then kill it after a grace period. The api hands its runs
back at once. With `RUN_DRAIN_ENABLED=true` (the production default) the worker lets running turns
finish for up to five minutes. A run finishing a workspace backup and its reply can take up to
30 minutes. Running jobs have up to 45 minutes. All three deadlines start at shutdown.
Give the worker the longest grace period the platform accepts. The k3s example uses 3000 seconds. A job that is cut off is retried,
because delivery is at least once (see [run execution](./run-execution.md)).

## Limits

- **Several copies.** The production Compose file can run
  [several api and worker containers](./self-host-configuration.md#more-api-and-worker-containers) on
  one machine; the webhook rule there applies here too. Send api requests that carry the same `callId`
  to the same copy, or a voice call that reconnects can end. Several copies of web, or copies spread
  over several machines, have not been tested.
- **Scratch space.** With object storage, `DATA_DIR` holds only caches and staging. Keep
  `WORKSPACE_SAVE_MAX_GB` below the free scratch space of the process that saves homes.
- **Open tabs.** The VM and k3s layouts keep the files of recent web builds on a volume. Without
  one, a tab left open across a deploy may fail to load a file of the old build until it is reloaded.
- **Direct database connections.** The api (default 8) and worker (default 8, at least 6) each hold
  up to `DB_POOL_MAX` connections, and during a deploy the old and new copies both do. Each also
  holds a two-connection content-key pool, and the api one more for the billing seat listener when
  billing shares `DATABASE_URL`. The migrate and bootstrap jobs need some too. Add them up with
  every other database on the server and size `max_connections` for the total: a small shared server
  (about 50 connections) failed with `TooManyConnections`.

## Updating

<!-- UNVERIFIED -->

A migration must work with the release that is still running, and one that drops a column is held
back one release (`-- deferred`). On a database that has data, tell the migrate job which migrations
the running release has: set `RAKAZO_DEPLOYED_MIGRATIONS` to that release's migration folder names,
joined with commas (about 14,000 characters for 370 migrations, which Azure accepts as an
environment variable). It is empty on the first install.

1. Back up the database and `ENCRYPTION_KEY` ([backups](./self-host-backups.md)).
2. Point the migrate job at the new image and the running release's migration list, run it and wait
   for it to succeed. The running parts keep serving the old release.
3. Update api, web and worker to the new image. A new copy should start before the old one stops.

To roll back, restore the previous image only for a release that works with the migrated schema.
The [Kubernetes guide](./self-host-kubernetes.md#change-configuration-and-recover-deliberately)
explains recovery from a failed migration in detail.
