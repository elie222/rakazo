# Bitwarden and Vaultwarden credential provider

A self-hosted [external credential provider](../../docs/external-credentials.md) gateway for
**Vaultwarden** and **Bitwarden** speaking Rakazo's `ecp1` protocol. It runs next to your
Vaultwarden CLI sessions, keeps vault decryption keys and session tokens out of Rakazo, and
enforces per-bot **read-only (`ro`)** or **read-write (`rw`)** access across multiple
Vaultwarden accounts and Organization Collections.

It needs **Node 24** and the official **Bitwarden CLI (`bw`)** on `PATH`, with no extra npm
packages.

## Share one collection from Settings

Use a dedicated Password Manager account that can read **only the collections you would share**.
The paired Rakazo user can see their names and choose any one of them. The CLI may return
passwords even when the Bitwarden app hides them. It does not consistently report that
restriction. Give the dedicated account access only to logins whose passwords may be shared.
Use a private host account and a separate CLI profile for each gateway. Keep its files, CLI profile and terminal away from bot computers.

1. Allow this gateway for the intended user on the [API and worker](../../docs/external-credentials.md).
   For processes on the same host, use `http://127.0.0.1:8787@user-id-1` with the actual user ID.
2. On that host, unlock the [Bitwarden CLI](https://bitwarden.com/help/cli/) locally.
   No `config.json` is needed.

   ```sh
   cd examples/vaultwarden-credential-provider
   export BITWARDENCLI_APPDATA_DIR="$PWD/.bw-data/shared"
   # For Vaultwarden or a regional server, set the address here before signing in.
   # bw config server https://vault.example.test
   bw login --apikey
   export BW_SESSION="$(bw unlock --raw)"
   node gateway.ts share --replay ./replay.json
   ```

3. Open **Settings → Vault → Credential providers → Connect** in the account vault. Name the
   connection, select the gateway address and choose **Pair**. Paste the one-time pairing string
   into the waiting terminal. Choose **Done** and **Refresh items**.
4. Choose a collection and the bots allowed to use its logins, then **Share logins**.
   **All bots** includes future bots in Spaces using the account vault. Sharing is read-only. The gateway checks this grant
   independently of any narrower access settings on individual vault items.

The gateway pins the CLI server and user, collection and bot choice in the private pairing file.
Use HTTPS sites with default, domain or host matching. The gateway skips exact, prefix,
regular expression and never-match rules because it receives only the site's origin. Bots can fill username, password and
authenticator code at a listed origin. Custom fields are excluded. The gateway forces a full sync before
each catalog, fill and code request. Closed or locked sessions stop fills. Refresh the catalog
after a change or let Rakazo refresh it on the next stale vault read. If the full catalog
exceeds 500 items or the encrypted response exceeds 64 KB, use a smaller collection.

To restart, unlock the same profile and run the same `share` command. To change the grant,
disconnect in Settings, stop the gateway, run `node gateway.ts unpair` and pair again.
To stop entirely, also run `bw lock` and `unset BW_SESSION`. Use the separate `serve` setup
below for multiple accounts, custom fields, site restrictions or writes.

## Security model

- **No Vaultwarden credentials in Rakazo:** Rakazo only holds an `ecp1` pairing key and opaque
  item references (`<accountId>__<itemUuid>`). Passwords and TOTP keys never enter Rakazo's
  database or the model context.
- **No secrets in `config.json` or `argv`:** `config.json` only names the environment variable
  holding each account's `BW_SESSION`. Each `bw` invocation receives only its own account's
  `BW_SESSION`, `BITWARDENCLI_APPDATA_DIR`, and optional `NODE_EXTRA_CA_CERTS`; new logins on
  `POST /v1/save` are piped over `stdin`, never passed on the command line.
- **Per-bot RBAC (`ro` / `rw`):** Rules bind Rakazo bot IDs to specific Vaultwarden accounts,
  Collections, and optional HTTPS site allowlists. A `ro` bot can fill logins and TOTP codes but
  is refused (`403`) on `POST /v1/save`.
- **Run under its own OS user:** Run this gateway as a dedicated system user so bot computers and
  other local programs cannot read `pairing.json`, `replay.json`, or `BW_SESSION`.

## 1. Prepare accounts for advanced rules

The same HTTPS matching rules apply to `serve`. When upgrading, check any logins with only exact,
prefix, regular expression or never-match URLs. They will disappear from the automatic list.

Use one dedicated Vaultwarden account per blast-radius boundary (for example, `vw-infra` scoped
to an `Infra` collection and `vw-shop` scoped to a `Marketplaces` collection), each with its own
`BITWARDENCLI_APPDATA_DIR`:

```sh
cd examples/vaultwarden-credential-provider

# Account 1: Infra
export BITWARDENCLI_APPDATA_DIR="$PWD/.bw-data/infra"
bw config server https://vault.example.internal
bw login --apikey  # prompts for the account's client id and secret
export VW_SESSION_INFRA="$(bw unlock --raw)"

# Account 2: Marketplaces
export BITWARDENCLI_APPDATA_DIR="$PWD/.bw-data/shop"
bw config server https://vault.example.internal
bw login --apikey
export VW_SESSION_SHOP="$(bw unlock --raw)"
```

For a self-hosted Vaultwarden instance with a private or self-signed CA certificate, set
`NODE_EXTRA_CA_CERTS=/path/to/internal-ca.pem` during `bw login` and set `"caCertFile"` on that
account in `config.json`. Local HTTP instances (`http://...`) are also accepted for `server`.

## 2. Configure accounts and per-bot rules

```sh
cp config.example.json config.json
```

Edit `config.json`:

- `accounts`: each entry has a unique `id` (`[A-Za-z0-9-]{1,32}`), `server`, `sessionEnv`, and
  optional `dataDir` and `caCertFile`.
- `rules`: each entry binds an `account` and `bots` (`"any"` or a list of Rakazo bot IDs) with:
  - `mode`: `"ro"` (fill logins and TOTP codes only) or `"rw"` (also allows `generate_secret` to
    save new logins via `POST /v1/save`). Once any rule is `rw`, Rakazo sends every bot's new
    logins to this gateway, so a bot without a matching `rw` rule cannot create logins at all.
  - `collections` (optional): restrict access to specific Vaultwarden Organization Collection IDs.
    **Omitting it allows every collection the account can see**, so set it on any account that
    reaches more than one.
  - `sites` (optional): restrict fills and saves to specific `https://` origins. Omitting it
    allows every site an item names.
  - `saveOrganizationId` and `saveCollectionId` (optional, for `rw` rules): place new bot-created
    logins directly into that Organization and Collection. `saveCollectionId` must be one of the
    rule's own `collections`, so a bot can always fill what it saves.

Both files are read strictly: an unknown key fails the whole request rather than being ignored, so
a misspelt `collections` stops the gateway instead of quietly removing the restriction.

Verify every configured account is unlocked and points at the server named in `config.json`:

```sh
node gateway.ts check
```

`serve` runs the same check before it listens, so a CLI profile still signed in to another server
stops the gateway instead of quietly serving that vault. Rule changes apply to the next request;
account changes are refused until you restart the gateway, so it can check them again.

## 3. Pair and connect Rakazo

1. Set `RAKAZO_CREDENTIAL_PROVIDER_ORIGINS` on the Rakazo API and worker and restart them (for
   example `http://127.0.0.1:8787`, or `http://host.docker.internal:8787` from Docker).
2. In Rakazo, open **Settings → Vault → Credential providers**, connect that origin, and choose
   **Pair**.
3. Run `node gateway.ts pair` and paste the `ecp1....` pairing string.
4. Start the gateway (pass `--replay ./replay.json` to persist replay protection across restarts):

```sh
node gateway.ts serve --replay ./replay.json
```

5. In Rakazo, choose **Refresh items**. Mirrored logins appear in your Vault without storing any
   passwords, and you can additionally limit individual items to specific bots in Vault settings.

## Options

| Flag                    | Default          | Purpose                                                                      |
| ----------------------- | ---------------- | ---------------------------------------------------------------------------- |
| `--config <path>`       | `./config.json`  | Account and per-bot policy file (rules re-read per request)                  |
| `--pairing <path>`      | `./pairing.json` | Paired `ecp1` key file (`0600`)                                              |
| `--replay <path>`       | _(in-memory)_    | Persists the highest accepted timestamp across restarts                      |
| `--host <addr>`         | `127.0.0.1`      | Listen address (use Docker bridge IP if Rakazo runs in Docker on Linux)      |
| `--port <num>`          | `8787`           | Listen port                                                                  |
| `--bw <path>`           | `bw`             | Path to the Bitwarden CLI binary                                             |
| `--sync-interval <sec>` | `300`            | Minimum seconds between `bw sync` calls per account (`0` disables auto-sync) |
