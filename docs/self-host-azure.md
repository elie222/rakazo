# Run Rakazo on Azure Container Apps

Run the app on Azure Container Apps with a PostgreSQL server you already have, Blob Storage for
files and E2B for bot computers. There is no server to patch and no Docker socket.

For one VM, see [production deployment](./self-host-production.md). For your own cluster, see
[Kubernetes / k3s installation](./self-host-kubernetes.md). This guide applies
[separate services](./self-host-split.md) to Azure: that page says what each part needs, this one
shows how Azure provides it.

<!-- UNVERIFIED: the steps without a marker were run on Azure; a marker means that step has not been run. -->

## What you get

```text
Browser → HTTPS → web (external ingress, port 5173)
                    ├─ /api, /rpc, device socket → api (internal ingress, port 3100) → PostgreSQL
                    └─ /novnc/session/*          → E2B computer (HTTPS)
worker (no ingress) → PostgreSQL, Blob Storage, E2B
migrate, bootstrap: one-off Container Apps jobs
```

| Part                | Azure service                                                 |
| ------------------- | ------------------------------------------------------------- |
| web, api, worker    | Container Apps (one app each, one replica each)               |
| migrate, bootstrap  | Container Apps jobs, started by hand                          |
| Database            | Your PostgreSQL server, such as Azure Database for PostgreSQL |
| Files and bot homes | Blob Storage, Microsoft Entra auth                            |
| Secrets             | Key Vault, read through a managed identity                    |
| Bot computers       | E2B (`SANDBOX_PROVIDER=e2b`)                                  |
| Logs and alerts     | Log Analytics and Azure Monitor                               |

This layout skips the updater sidecar, the supervisor, Docker computers, the Kubernetes provider
and host hardening: none of them applies here. Web is the only public entry point and sends API
requests to the api app, as in the [Kubernetes example](./examples/kubernetes/).

## Limits of this layout

- **One replica of each app.** Set `minReplicas` and `maxReplicas` to 1. Running several replicas
  has not been designed or tested.
- **A deploy can cut a running turn.** The worker drains jobs for up to 45 minutes
  (`JOB_DRAIN_TIMEOUT_MS` is built in and cannot be changed), more than Container Apps allows
  for a stopping replica: the longest `terminationGracePeriodSeconds` is 600. A job that is cut off is retried by Graphile Worker, which delivers at
  least once, so the work is repeated, not lost. If long runs must always finish before a deploy,
  use a VM or Kubernetes instead. See [Drain on deploy](#drain-on-deploy).
- **Open tabs can lose assets after a deploy.** In the other layouts web keeps the files of recent
  builds on a volume. Here it has none, so a tab left open across a deploy may fail to load a file
  of the old build until it is reloaded. Between two releases, 28 of the 68 files of the older web
  build returned 404 from the newer one.
- **PostgreSQL must be reached directly.** Do not put a transaction-mode pooler such as PgBouncer
  between Rakazo and the database. It sets per-connection settings for row-level security, holds
  session advisory locks and listens for notifications.
- **The database needs enough connections.** The api and worker each keep up to `DB_POOL_MAX`
  connections, and during a deploy the old and new revisions both hold them. A burstable
  `Standard_B1ms` server (about 50 connections, shared with other databases) was too small:
  migrate, bootstrap and the apps failed with `TooManyConnections`. Count the connections before you
  choose a size; see [database connections](./self-host-configuration.md#database-connections).
- **No virtual network in this guide.** The environment is created without one, so the database must
  be reachable over its public address with TLS. A private setup (virtual network integration and a
  private DNS zone) has not been tried here.
- **The api, worker and jobs share one identity.** It reads every Key Vault secret and the whole
  storage account, so anything that runs code in one of them can reach all of it. The public web app
  has its own identity, limited to `screen-proxy-secret`. That split was made on a running
  deployment by moving the web app to the new identity; the commands in this guide were not re-run
  from an empty subscription.
- **Scratch space is small.** `DATA_DIR` is the container's temporary disk. Saving a bot home
  streams it through that disk, so keep `WORKSPACE_SAVE_MAX_GB` below the free scratch space.

## Before you start

You need an Azure subscription you can create resources in, a recent Azure CLI with the
`containerapp` commands, `openssl`, Docker (to read the migration list when you upgrade), an
[E2B](https://e2b.dev) API key and a model provider key (see [models](./self-host-models.md)).
Build the E2B computer template once, as described in
[computer providers](./self-host-sandbox-providers.md#e2b-computer-template).

Register the resource providers once per subscription:

```bash
for ns in Microsoft.App Microsoft.OperationalInsights Microsoft.KeyVault Microsoft.Storage \
  Microsoft.ManagedIdentity; do
  az provider register --namespace "$ns"
done
```

Set the names you will reuse. Storage account and Key Vault names must be unique across
Azure, so end them with a short suffix of your own:

```bash
export RG=<resource-group>
export LOCATION=<region>
export SUFFIX=<short-unique-suffix>
export APP_TAG=<image-tag>            # a release tag, or sha-<full-commit>
export OWNER_EMAIL=owner@example.com
export ALERT_EMAIL=ops@example.com

export IMAGE=ghcr.io/elie222/rakazo/app:$APP_TAG
export ENV_NAME=cae-rakazo
export IDENTITY=id-rakazo
export WEB_IDENTITY=id-rakazo-web
export SA=strakazo$SUFFIX             # 3 to 24 lowercase letters and digits
export KV=kv-rakazo-$SUFFIX
export LAW=log-rakazo
```

`IMAGE` is the same image for api, worker, web and both jobs; each one runs a different command.
Published tags are listed under [published images and tags](./self-host-upgrading.md#published-images-and-tags).

Create the secrets as shell variables only. Never paste them into a chat, an issue or a file in a
repository. `ENCRYPTION_KEY` cannot be recovered if you lose it, so copy it somewhere other than
this shell and Azure now:

```bash
export OWNER_DB_PASSWORD="$(openssl rand -hex 24)"
export APP_DB_PASSWORD="$(openssl rand -hex 24)"
export ENCRYPTION_KEY="$(openssl rand -hex 32)"
export BETTER_AUTH_SECRET="$(openssl rand -hex 32)"
export SCREEN_PROXY_SECRET="$(openssl rand -hex 32)"
export OWNER_PASSWORD="$(openssl rand -hex 24)"
read -rsp "E2B API key: " E2B_API_KEY; export E2B_API_KEY; echo
read -rsp "OpenRouter API key: " OPENROUTER_API_KEY; export OPENROUTER_API_KEY; echo
```

The OpenRouter key is optional. It gives every account a deployment-wide model; without it, the owner
connects a model in the app after sign-in. To skip it, leave out this prompt, the `put_secret
openrouter-api-key` line, the `OPENROUTER_API_KEY` environment entry and the `openrouter-api-key` name
in each `kv_secret` list. Leaving it out was not run here.

Use hexadecimal values for database passwords: they go into a URL and need no escaping.

## Database

The database is a server you already run. Azure Database for PostgreSQL flexible server works; any
PostgreSQL 16 or newer that accepts direct TLS connections from the environment does too. Rakazo
needs one database of its own, an owner login for the migrate job and a runtime login for the apps.
The steps, including the extra one that managed servers need (the owner must own the `public`
schema), are under [Database](./self-host-split.md#database) in the separate-services guide. They
end with two URLs:

```bash
export DB_HOST=<server host name>
export DB_NAME=<database name>
export DATABASE_MIGRATION_URL="postgres://rakazo_owner:$OWNER_DB_PASSWORD@$DB_HOST:5432/$DB_NAME?sslmode=require"
export DATABASE_URL="postgres://rakazo_runtime:$APP_DB_PASSWORD@$DB_HOST:5432/$DB_NAME?sslmode=require"
```

Both URLs use port 5432, the server itself. The runtime login has to differ from the one of any
other Rakazo database on the same server. The environment reaches the server over its public
address, so allow Azure services or the environment's outbound address in the server's firewall. The
driver prints a warning about the meaning of `sslmode=require` changing in a future version; the
connection still works.

The server size limits connections: the API and worker each keep a pool of `DB_POOL_MAX`
connections (the guide sets 10; the defaults are 4 and 8), and during a deploy the old and new
revisions both hold one. Add the migrate and bootstrap jobs and any other database on the server,
and check the total against the server's `max_connections`. See
[database connections](./self-host-configuration.md#database-connections).

## Storage and identity

Two user-assigned managed identities keep storage keys out of the deployment. The api, worker and
jobs share one that reads Key Vault secrets and reaches Blob Storage. The public web app gets its
own, which later reads a single secret, so code running in the web container cannot reach the
database credentials or the stored files:

```bash
az identity create -g "$RG" -n "$IDENTITY" -l "$LOCATION"
export IDENTITY_ID="$(az identity show -g "$RG" -n "$IDENTITY" --query id -o tsv)"
export IDENTITY_CLIENT_ID="$(az identity show -g "$RG" -n "$IDENTITY" --query clientId -o tsv)"
export IDENTITY_PRINCIPAL_ID="$(az identity show -g "$RG" -n "$IDENTITY" --query principalId -o tsv)"
az identity create -g "$RG" -n "$WEB_IDENTITY" -l "$LOCATION"
export WEB_IDENTITY_ID="$(az identity show -g "$RG" -n "$WEB_IDENTITY" --query id -o tsv)"
export WEB_IDENTITY_PRINCIPAL_ID="$(az identity show -g "$RG" -n "$WEB_IDENTITY" --query principalId -o tsv)"

az storage account create -g "$RG" -n "$SA" -l "$LOCATION" --sku Standard_LRS --kind StorageV2 \
  --allow-blob-public-access false --allow-shared-key-access false --min-tls-version TLS1_2
az storage account blob-service-properties update -g "$RG" --account-name "$SA" --enable-versioning true
export SA_ID="$(az storage account show -g "$RG" -n "$SA" --query id -o tsv)"
az role assignment create --assignee-object-id "$IDENTITY_PRINCIPAL_ID" \
  --assignee-principal-type ServicePrincipal --role "Storage Blob Data Contributor" --scope "$SA_ID"
az role assignment create --assignee "$(az ad signed-in-user show --query id -o tsv)" \
  --role "Storage Blob Data Contributor" --scope "$SA_ID"
az storage container create --account-name "$SA" -n rakazo-homes --auth-mode login
```

Role assignments can take a few minutes to apply. The apps get these settings (see
[settings](#settings)):

```env
OBJECT_STORAGE_PROTOCOL=azure-blob
OBJECT_STORAGE_BUCKET=rakazo-homes
OBJECT_STORAGE_ACCESS_KEY_ID=<storage account name>
OBJECT_STORAGE_AUTH=managed-identity
OBJECT_STORAGE_CLIENT_ID=<client id of the user-assigned identity>
```

See [Bot homes in object storage](./self-host-storage.md#bot-homes-in-object-storage) for what is
stored and how to expire old versions. Setting object storage from the first start is what lets
`DATA_DIR` be scratch space. Leave `HOME_STORAGE` at its default, `object`: `local` keeps homes
under `DATA_DIR`, which is lost when a replica restarts.

## Key Vault

Container Apps resolves a secret from Key Vault with the managed identity, which needs the
**Key Vault Secrets User** role
([secrets guide](https://learn.microsoft.com/en-us/azure/container-apps/manage-secrets)). It reads
the secrets when it creates an app or job, and refuses to create one if a secret is missing, naming
it. Put all eight secrets in the vault before you continue.

```bash
az keyvault create -g "$RG" -n "$KV" -l "$LOCATION" --enable-rbac-authorization true
export KV_ID="$(az keyvault show -g "$RG" -n "$KV" --query id -o tsv)"
export KV_URI="https://$KV.vault.azure.net"
az role assignment create --assignee "$(az ad signed-in-user show --query id -o tsv)" \
  --role "Key Vault Secrets Officer" --scope "$KV_ID"
az role assignment create --assignee-object-id "$IDENTITY_PRINCIPAL_ID" \
  --assignee-principal-type ServicePrincipal --role "Key Vault Secrets User" --scope "$KV_ID"

# The value goes in on standard input, not in the command line.
put_secret() { printf %s "$2" | az keyvault secret set --vault-name "$KV" --name "$1" \
  --file /dev/stdin --encoding utf-8 --output none; }
put_secret database-url "$DATABASE_URL"
put_secret database-migration-url "$DATABASE_MIGRATION_URL"
put_secret encryption-key "$ENCRYPTION_KEY"
put_secret better-auth-secret "$BETTER_AUTH_SECRET"
put_secret screen-proxy-secret "$SCREEN_PROXY_SECRET"
put_secret owner-password "$OWNER_PASSWORD"
put_secret e2b-api-key "$E2B_API_KEY"
put_secret openrouter-api-key "$OPENROUTER_API_KEY"

# The web app may read this one secret and nothing else in the vault.
az role assignment create --assignee-object-id "$WEB_IDENTITY_PRINCIPAL_ID" \
  --assignee-principal-type ServicePrincipal --role "Key Vault Secrets User" \
  --scope "$KV_ID/secrets/screen-proxy-secret"
```

With role-based access, a service principal that is Owner of the resource group still cannot read
or write secrets: the person or principal that fills the vault needs **Key Vault Secrets Officer**
on the vault.

Check each value before you deploy. A wrong value does not stop an app from starting: it fails
later, when the feature is used. An empty or malformed key shows up in the api log, for example the
sandbox provider refusing a key that lacks its `e2b_` prefix, or a model provider returning an
authentication error. Keys that carry a known prefix (`e2b_`, `sk-or-`) are easy to check by eye.

A changed Key Vault secret does not reach a running revision, and restarting a replica was not enough
to load it. Make a new revision, for example by changing an environment variable, and wait for it to
be healthy:

```bash
az containerapp update -g "$RG" -n ca-api --set-env-vars "SECRETS_REFRESH=$(date +%s)"
```

Do the same for `ca-worker`, which reads the same secrets. `ca-web` also reads
`screen-proxy-secret`, so after rotating that secret refresh `ca-web` too; the api rejects a web app
that still holds the old value, and computer screens stop opening.

## Environment

<!-- UNVERIFIED: the diagnostic setting was created, but logs reaching the workspace were not checked. -->

The environment has no virtual network. Logs go to Log Analytics through Azure Monitor, so no
workspace key is handled:

```bash
az monitor log-analytics workspace create -g "$RG" -n "$LAW" -l "$LOCATION"
export LAW_RID="$(az monitor log-analytics workspace show -g "$RG" -n "$LAW" --query id -o tsv)"

az containerapp env create -g "$RG" -n "$ENV_NAME" -l "$LOCATION" --logs-destination azure-monitor

export ENV_ID="$(az containerapp env show -g "$RG" -n "$ENV_NAME" --query id -o tsv)"
export ENV_DOMAIN="$(az containerapp env show -g "$RG" -n "$ENV_NAME" --query properties.defaultDomain -o tsv)"
export WEB_HOST="ca-web.$ENV_DOMAIN"
az monitor diagnostic-settings create -g "$RG" -n ds-rakazo --resource "$ENV_ID" --workspace "$LAW_RID" \
  --export-to-resource-specific true \
  --logs '[{"category":"ContainerAppConsoleLogs","enabled":true},{"category":"ContainerAppSystemLogs","enabled":true}]'
```

The public address of web is `https://$WEB_HOST`, known before the app exists because it is the
app name plus the environment's domain. Port 80 redirects to HTTPS, and TLS 1.2 or 1.3 ends at the
ingress ([ingress overview](https://learn.microsoft.com/en-us/azure/container-apps/ingress-overview)).
To use your own domain, follow
[custom domains](https://learn.microsoft.com/en-us/azure/container-apps/custom-domains-managed-certificates),
or put your own proxy in front. Then set `WEB_HOST` to the name people type, because every origin
below must be that name: sign-in is refused with `Invalid origin` from any other. To keep the
platform address working too, list it in `RAKAZO_ALLOWED_HOSTS` on web and in
`RAKAZO_EXTRA_AUTH_ORIGINS` on the api (comma-separated). Web refuses a host it does not know with
`Blocked request. This host is not allowed`.

A proxy or CDN that injects scripts, such as Cloudflare Zaraz, conflicts with the strict content
security policy (`connect-src 'self'`): the injected calls are blocked and the page can fail to
load past sign-in. Turn the injection off or exclude this host.

## Settings

The nonsecret settings below are shared by the api and the worker. The three origins are all the
one public address, as in the other layouts. Define two helpers that write them into the app files:

```bash
common_env() { cat <<EOF
          - {name: NODE_ENV, value: production}
          - {name: DATA_DIR, value: /data}
          - {name: CONTENT_ENCRYPTION, value: "on"}
          - {name: SECRET_STORE, value: encrypted}
          - {name: WAKEUP_DRIVER, value: graphile}
          - {name: AGENT_RUNTIME, value: pi}
          - {name: DB_POOL_MAX, value: "10"}
          - {name: BETTER_AUTH_URL, value: "https://$WEB_HOST"}
          - {name: WEB_ORIGIN, value: "https://$WEB_HOST"}
          - {name: API_URL, value: "https://$WEB_HOST"}
          - {name: SANDBOX_PROVIDER, value: e2b}
          - {name: WORKSPACE_SAVE_MAX_GB, value: "5"}
          - {name: OBJECT_STORAGE_PROTOCOL, value: azure-blob}
          - {name: OBJECT_STORAGE_BUCKET, value: rakazo-homes}
          - {name: OBJECT_STORAGE_ACCESS_KEY_ID, value: "$SA"}
          - {name: OBJECT_STORAGE_AUTH, value: managed-identity}
          - {name: OBJECT_STORAGE_CLIENT_ID, value: "$IDENTITY_CLIENT_ID"}
          - {name: DATABASE_URL, secretRef: database-url}
          - {name: ENCRYPTION_KEY, secretRef: encryption-key}
          - {name: E2B_API_KEY, secretRef: e2b-api-key}
          - {name: OPENROUTER_API_KEY, secretRef: openrouter-api-key}
EOF
}
kv_secret() { for n in "$@"; do
  printf '      - name: %s\n        keyVaultUrl: %s/secrets/%s\n        identity: %s\n' "$n" "$KV_URI" "$n" "${SECRET_IDENTITY:-$IDENTITY_ID}"
done; }
```

`WORKSPACE_SAVE_MAX_GB` must stay below the scratch space of the app that saves homes. Two vCPUs
give 8 GiB of temporary storage per replica
([storage](https://learn.microsoft.com/en-us/azure/container-apps/storage-mounts)), so the default
of 5 fits the api and worker sizes used here.

If the E2B computer template has not been built, the api logs
`E2B computer template is not built; using the stock desktop template` and starts computers from
E2B's stock desktop image. Computers work, but with that image, not the one built for Rakazo; build
it once as described in [E2B computer template](./self-host-sandbox-providers.md#e2b-computer-template).

## Prepare the database

Two one-off jobs run the same image. `migrate` creates the schema, the job queue and the runtime
login. `bootstrap` creates the first owner account, so public sign-up can stay closed. Create both
now and start them by hand. Container Apps jobs have no built-in wait, so poll the status.

```bash
cat > migrate.yaml <<EOF
location: $LOCATION
identity:
  type: UserAssigned
  userAssignedIdentities:
    "$IDENTITY_ID": {}
properties:
  environmentId: $ENV_ID
  configuration:
    triggerType: Manual
    replicaTimeout: 1800
    replicaRetryLimit: 0
    manualTriggerConfig: {parallelism: 1, replicaCompletionCount: 1}
    secrets:
$(kv_secret database-url database-migration-url)
  template:
    containers:
      - name: migrate
        image: $IMAGE
        command: ["/bin/sh", "-c"]
        args: ["cd /app/apps/api && exec node dist/cli/migrate-database.js"]
        resources: {cpu: 1.0, memory: 2Gi}
        env:
          - {name: DATABASE_URL, secretRef: database-url}
          - {name: DATABASE_MIGRATION_URL, secretRef: database-migration-url}
          - {name: RAKAZO_DEPLOYED_MIGRATIONS, value: ""}
EOF
az containerapp job create -g "$RG" -n job-migrate --yaml migrate.yaml

cat > bootstrap.yaml <<EOF
location: $LOCATION
identity:
  type: UserAssigned
  userAssignedIdentities:
    "$IDENTITY_ID": {}
properties:
  environmentId: $ENV_ID
  configuration:
    triggerType: Manual
    replicaTimeout: 600
    replicaRetryLimit: 0
    manualTriggerConfig: {parallelism: 1, replicaCompletionCount: 1}
    secrets:
$(kv_secret database-url encryption-key better-auth-secret owner-password)
  template:
    containers:
      - name: bootstrap
        image: $IMAGE
        command: ["/bin/sh", "-c"]
        args: ["cd /app/apps/api && exec node dist/cli/bootstrap-owner.js"]
        resources: {cpu: 1.0, memory: 2Gi}
        env:
          - {name: NODE_ENV, value: production}
          - {name: OWNER_EMAIL, value: "$OWNER_EMAIL"}
          - {name: BETTER_AUTH_URL, value: "https://$WEB_HOST"}
          - {name: DATABASE_URL, secretRef: database-url}
          - {name: ENCRYPTION_KEY, secretRef: encryption-key}
          - {name: BETTER_AUTH_SECRET, secretRef: better-auth-secret}
          - {name: OWNER_PASSWORD, secretRef: owner-password}
EOF
az containerapp job create -g "$RG" -n job-bootstrap --yaml bootstrap.yaml
```

Run the migration and wait for it to succeed before you create any app:

```bash
EXECUTION="$(az containerapp job start -g "$RG" -n job-migrate --query name -o tsv)"
az containerapp job execution show -g "$RG" -n job-migrate --job-execution-name "$EXECUTION" \
  --query properties.status -o tsv        # repeat until it prints Succeeded or Failed
```

If it prints `Failed`, read the logs ([monitoring](#monitoring-and-alerts)) before you retry. An error
`permission denied for schema public` means the owner login does not own that schema yet (see
[database](#database)). A
migration that cannot create the runtime login stops with a message naming it; create that login by
hand as the server admin, grant it `rakazo_app`, and run the job again.

Anyone allowed to start a job can read the secrets it uses, so restrict who can.

## Apps

The commands use YAML files because probes, secrets from Key Vault and the shutdown time cannot be
set with command-line flags. Ingress is turned on in a second command: an `ingress` block in the
file was refused with `JSON value could not be converted to System.Boolean` (Azure CLI 2.91.0,
containerapp extension 1.3.0b6). The image holds all the code; each app starts it in the folder the
other layouts use.

### api

Internal ingress on 3100. `TRUSTED_PROXIES` is covered under [client addresses](#client-addresses).
If you also serve another host name, add `RAKAZO_EXTRA_AUTH_ORIGINS` (see [environment](#environment)).

```bash
cat > api.yaml <<EOF
location: $LOCATION
identity:
  type: UserAssigned
  userAssignedIdentities:
    "$IDENTITY_ID": {}
properties:
  environmentId: $ENV_ID
  configuration:
    activeRevisionsMode: Single
    secrets:
$(kv_secret database-url encryption-key better-auth-secret screen-proxy-secret e2b-api-key openrouter-api-key)
  template:
    terminationGracePeriodSeconds: 60
    containers:
      - name: api
        image: $IMAGE
        command: ["/bin/sh", "-c"]
        args: ["cd /app/apps/api && exec node --enable-source-maps dist/index.js"]
        resources: {cpu: 2.0, memory: 4Gi}
        env:
$(common_env)
          - {name: API_HOST, value: 0.0.0.0}
          - {name: API_PORT, value: "3100"}
          - {name: AUTH_PASSWORD_ENABLED, value: "true"}
          - {name: SIGNUPS_ENABLED, value: "false"}
          - {name: EMAIL_PROVIDER, value: none}
          - {name: BETTER_AUTH_SECRET, secretRef: better-auth-secret}
          - {name: SCREEN_PROXY_SECRET, secretRef: screen-proxy-secret}
        probes:
          - type: Startup
            httpGet: {path: /ready, port: 3100}
            periodSeconds: 10
            failureThreshold: 10
          - type: Readiness
            httpGet: {path: /ready, port: 3100}
            periodSeconds: 10
            failureThreshold: 3
          - type: Liveness
            httpGet: {path: /health, port: 3100}
            periodSeconds: 30
            failureThreshold: 3
    scale: {minReplicas: 1, maxReplicas: 1}
EOF
az containerapp create -g "$RG" -n ca-api --yaml api.yaml
az containerapp ingress enable -g "$RG" -n ca-api --type internal --target-port 3100 --transport auto
```

### web

External ingress on 5173. `API_PROXY_TARGET` is the api's internal address, with the full name over
HTTPS: `https://<app name>.internal.<environment domain>`
([connect apps](https://learn.microsoft.com/en-us/azure/container-apps/connect-apps)). Do not use the
short form `http://<app name>`: with it, any response larger than about 64 KB stopped part way and
hung until the ingress timeout (240 seconds), so a page that loads a large list, such as
**Settings > Models** (about 640 KB), spun forever, while calling the api directly returned the same
response in 0.3 seconds. The cause was not found; the full name fixed it.

```bash
cat > web.yaml <<EOF
location: $LOCATION
identity:
  type: UserAssigned
  userAssignedIdentities:
    "$WEB_IDENTITY_ID": {}
properties:
  environmentId: $ENV_ID
  configuration:
    activeRevisionsMode: Single
    secrets:
$(SECRET_IDENTITY="$WEB_IDENTITY_ID" kv_secret screen-proxy-secret)
  template:
    terminationGracePeriodSeconds: 60
    containers:
      - name: web
        image: $IMAGE
        command: ["/bin/sh", "-c"]
        args: ["cd /app/apps/web && exec node_modules/.bin/vite preview --host 0.0.0.0 --port 5173"]
        resources: {cpu: 0.5, memory: 1Gi}
        env:
          - {name: NODE_ENV, value: production}
          - {name: RAYON_NUM_THREADS, value: "4"}
          - {name: API_PROXY_TARGET, value: "https://ca-api.internal.$ENV_DOMAIN"}
          - {name: RAKAZO_HOST, value: "$WEB_HOST"}
          # add {name: RAKAZO_ALLOWED_HOSTS, value: "<other host names, comma-separated>"} if needed
          - {name: SCREEN_PROXY_SECRET, secretRef: screen-proxy-secret}
        probes:
          - type: Startup
            httpGet: {path: /, port: 5173}
            periodSeconds: 10
            failureThreshold: 10
          - type: Liveness
            httpGet: {path: /, port: 5173}
            periodSeconds: 30
            failureThreshold: 3
    scale: {minReplicas: 1, maxReplicas: 1}
EOF
az containerapp create -g "$RG" -n ca-web --yaml web.yaml
az containerapp ingress enable -g "$RG" -n ca-web --type external --target-port 5173 --transport auto
```

### worker

No ingress and no probe: Container Apps supports only HTTP and TCP probes, and the worker serves
neither. A replica whose process exits is restarted; see [monitoring](#monitoring-and-alerts) for
alerts. `RUN_DRAIN_ENABLED` is the repo's production default. Set `GRACE_SECONDS` to the longest
shutdown time Azure accepts; see [drain on deploy](#drain-on-deploy).

```bash
export GRACE_SECONDS=600
cat > worker.yaml <<EOF
location: $LOCATION
identity:
  type: UserAssigned
  userAssignedIdentities:
    "$IDENTITY_ID": {}
properties:
  environmentId: $ENV_ID
  configuration:
    activeRevisionsMode: Single
    secrets:
$(kv_secret database-url encryption-key e2b-api-key openrouter-api-key)
  template:
    terminationGracePeriodSeconds: $GRACE_SECONDS
    containers:
      - name: worker
        image: $IMAGE
        command: ["/bin/sh", "-c"]
        args: ["cd /app/apps/worker && exec node --enable-source-maps --max-semi-space-size=64 dist/index.js"]
        resources: {cpu: 2.0, memory: 4Gi}
        env:
$(common_env)
          - {name: RUN_DRAIN_ENABLED, value: "true"}
    scale: {minReplicas: 1, maxReplicas: 1}
EOF
az containerapp create -g "$RG" -n ca-worker --yaml worker.yaml
```

### Create the owner account

When the api is ready, run the bootstrap job the same way as the migration. Public sign-up stays
closed because the api has `SIGNUPS_ENABLED=false`; the job does not change that setting.

```bash
EXECUTION="$(az containerapp job start -g "$RG" -n job-bootstrap --query name -o tsv)"
az containerapp job execution show -g "$RG" -n job-bootstrap --job-execution-name "$EXECUTION" \
  --query properties.status -o tsv
```

## Email and invitations

An invitation adds a person to your organization. It does not let them create an account while
sign-up is closed, so set up mail first and then let your team sign up. To send mail, put an SMTP URL
in the vault, add it to the api and the worker, and set the sender
([email settings](./self-host-accounts.md)):

```bash
read -rsp "SMTP URL (smtps://user:password@host:465): " SMTP_URL; echo
put_secret smtp-url "$SMTP_URL"
for app in ca-api ca-worker; do
  az containerapp secret set -g "$RG" -n "$app" \
    --secrets "smtp-url=keyvaultref:$KV_URI/secrets/smtp-url,identityref:$IDENTITY_ID"
  az containerapp update -g "$RG" -n "$app" --set-env-vars \
    "SMTP_URL=secretref:smtp-url" "EMAIL_PROVIDER=smtp" "EMAIL_FROM=Rakazo <no-reply@example.com>"
done
```

`az containerapp update` has no `--secrets` option, so the secret is added with `secret set` first.
Use an address your mail server lets you send from. Mail kinds that need copy files stay off, and the
api logs `email is off: the deployment supplies no copy for it` for each, which is not an error.

Then allow your team's addresses or domain to sign up. Keep the allowlist set: with sign-up on and an
empty list, anyone who reaches the address can create an account.

```bash
az containerapp update -g "$RG" -n ca-api --set-env-vars \
  "SIGNUPS_ENABLED=true" "SIGNUP_ALLOWLIST=@example.com"
```

With an allowlist and SMTP, everyone must verify their email address to sign in, including existing
accounts. Invite people under **Settings → Organization → Members**: each one creates an account with
the invited address, then chooses **Join**. See [set up a team](./self-host-accounts.md#set-up-a-team).

## Check it works

The public `/health` path reaches the web app, not the api, so use the RPC health call, which web
forwards to the api:

```bash
curl -fsS -X POST "https://$WEB_HOST/rpc/health" \
  -H 'content-type: application/json' -H "origin: https://$WEB_HOST" -d '{"json":{}}'
```

It answers with `"ok":true` and a version. Then open `https://$WEB_HOST` and sign in with
`OWNER_EMAIL` and the `OWNER_PASSWORD` you generated.

A short call does not prove that large answers pass. Open **Settings > Models** after you sign in: it
loads a list of about 640 KB, and the page should fill in at once. If it spins, see
[web](#web) on `API_PROXY_TARGET`. Without a model, the first message to a bot fails with a
provider error; connect one first (see [models](./self-host-models.md)).

## Client addresses

<!-- UNVERIFIED: the range to trust was not measured. -->

Sign-in limits and security records use the caller's address. The api believes a forwarded address
only from a peer listed in `TRUSTED_PROXIES`
([client addresses](./self-host-production.md#client-addresses)). Behind Container Apps ingress the
api sees web's replica as its peer, and web sees the ingress, so the range to trust is the one the
environment's replicas use; this guide does not set it yet. A value that is too narrow makes everyone
share one rate limit, and one that is too wide trusts every other app in the environment. After the
first sign-in, check that the address on the session is yours, not an address of the environment.
If a proxy sits in front of the ingress, its address is a further hop.

## Drain on deploy

Container Apps stops a replica with SIGTERM and then SIGKILL after `terminationGracePeriodSeconds`,
30 seconds unless you change it
([lifecycle](https://learn.microsoft.com/en-us/azure/container-apps/application-lifecycle-management),
[template reference](https://learn.microsoft.com/en-us/azure/templates/microsoft.app/containerapps)).
The longest value Azure accepts is **600**: 3000 and 1800 were refused with
`TerminationGracePeriodSeconds must be in the range of [0,600]`. With `RUN_DRAIN_ENABLED=true` the
worker lets running turns finish for up to five minutes before it hands them back, and it lets
running jobs finish for up to 45 minutes, so the worker uses 600.

A deploy over a running turn was tried: new api and worker revisions rolled out while a bot ran a
shell command for eight minutes. The new worker picked up the same run (`run.continue`) within about
ten seconds and it finished. The old worker's drain messages could not be read, because its logs are
gone once its revision is removed; read them while the old revision is still draining if you need them.

The 45 minute job limit is longer than 600 seconds. A replica that is killed before
its jobs end has them retried by Graphile Worker, and a computer save that was cut off is picked up
again by the idle sweep (see [run execution](./run-execution.md)). A turn in progress repeats its
last model call. The api hands its runs back at once on SIGTERM.

## Updating

<!-- UNVERIFIED: rolling back after a migration was not run. The upgrade below was run once, from v0.20.0 to v0.30.0. -->

The steps below moved a deployment ten releases in one go (51 new migrations, two of them held
back). The migrate job took about 70 seconds with a 14,500-character inventory, and each app was
replaced in one to three minutes with no failed revision. Migrations are written to work with
the previous release, so while the apps still run the old image a long jump relies on the new
schema staying compatible with a much older release: take the backup in step 1 first.

Migrations must keep working with the release that is still running while the new one starts, and
a migration that drops a column is held back one release (`-- deferred`). On a database that
already has data, `RAKAZO_DEPLOYED_MIGRATIONS` lists the migrations of the release that is
**fully deployed**. The migrate job applies a held-back migration only when that list already
contains it, so a rollout that failed halfway cannot advance it. It is empty on the first install.

Before each upgrade:

1. Back up the database and `ENCRYPTION_KEY` ([backup and restore](#backup-and-restore)).
2. Point the migrate job at the new image and at the inventory of the running release: its
   migration folder names, joined with commas.

   ```bash
   export OLD_IMAGE=ghcr.io/elie222/rakazo/app:<running-tag>
   export NEW_IMAGE=ghcr.io/elie222/rakazo/app:<new-tag>
   DEPLOYED="$(docker run --rm --entrypoint ls "$OLD_IMAGE" /app/packages/db/prisma/migrations | paste -sd, -)"
   az containerapp job update -g "$RG" -n job-migrate --image "$NEW_IMAGE" \
     --set-env-vars "RAKAZO_DEPLOYED_MIGRATIONS=$DEPLOYED"
   ```

3. Run the job and wait for `Succeeded` (see [prepare the database](#prepare-the-database)). The
   running apps keep serving the old release meanwhile.
4. Update the apps to the new image: api, then web, then worker. A new revision starts before the
   old one stops.

   ```bash
   for app in ca-api ca-web ca-worker; do
     az containerapp update -g "$RG" -n "$app" --image "$NEW_IMAGE"
   done
   ```

5. Once the old revisions are gone and the new release works, keep that release's inventory in the
   migrate job for the next upgrade (step 2 does this each time).

To roll back, update the apps to the previous image. The schema stays as migrated, so roll back only
to a release that still works with it; holding a drop back one release is what keeps one release of
rollback safe.

## Monitoring and alerts

<!-- UNVERIFIED: the alert rules were created and enabled with these commands, but none has fired and the workspace query was not run; the two `logs show` commands were. -->

Console output goes to Log Analytics. The worker has no probe, so alert on restarts, which is how a
crashing worker shows up:

```bash
az monitor action-group create -g "$RG" -n ag-rakazo --short-name rakazo \
  --action email ops "$ALERT_EMAIL"
for app in ca-api ca-web ca-worker; do
  az monitor metrics alert create -g "$RG" -n "$app-restarts" \
    --scopes "$(az containerapp show -g "$RG" -n "$app" --query id -o tsv)" \
    --condition "total RestartCount > 0" --window-size 5m --evaluation-frequency 1m \
    --action "$(az monitor action-group show -g "$RG" -n ag-rakazo --query id -o tsv)"
done
```

Read the console output of an app, or of a job execution, without a workspace query:

```bash
az containerapp logs show -g "$RG" -n ca-worker --type console --tail 100
az containerapp job logs show -g "$RG" -n job-migrate --execution "$EXECUTION" --container migrate --tail 300
```

Worker logs and the drain messages `jobs.draining` and `jobs.drain_timed_out`:

```kusto
ContainerAppConsoleLogs_CL
| where ContainerAppName_s == "ca-worker"
| where Log_s has_any ("jobs.draining", "jobs.drain_timed_out")
| order by TimeGenerated desc
```

## Backup and restore

<!-- UNVERIFIED -->

- **Database:** a flexible server keeps automated backups and supports point-in-time restore for the
  retention you set (7 to 35 days). A restore creates a new server, so point `DATABASE_URL` and
  `DATABASE_MIGRATION_URL` at it and run the migrate job again to recreate the runtime login.
- **Files and homes:** keep Blob versioning on and expire old versions after your backup window.
  [`scripts/backup.sh`](./self-host-backups.md) does not copy the container.
- **`ENCRYPTION_KEY`:** without it a restored database and container cannot be read. Keep a copy
  outside Azure.

## Cleaning up

Everything created here lives in one resource group:

```bash
az group delete -n "$RG" --yes --no-wait
```

Key Vault keeps a deleted vault for a retention period; purge it if you need to reuse the name.
