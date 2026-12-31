# Tools and integrations

Configure the services bots reach beyond the model: web search, memory, MCP servers, apps,
messaging, cloud coding agents and payments.

## Web search and page reading

Builtin `web_search` and `web_fetch` use DuckDuckGo HTML search and local Readability
extraction when `WEB_PROVIDER` is unset. New `.env` templates (`.env.example` and
`.env.images.example`) set `WEB_PROVIDER=parallel,keyless-http` so new self-hosted
installs try Parallel MCP first and fall back to DuckDuckGo HTML and local Readability;
existing `.env` files are unchanged. To change providers, set `WEB_PROVIDER` on the API
and worker and restart both.

| `WEB_PROVIDER` | Search configuration                                                                                                                                                                 | Page reading      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------- |
| `keyless-http` | Default. No key required.                                                                                                                                                            | Local Readability |
| `parallel`     | [Parallel MCP](https://docs.parallel.ai/integrations/mcp/quickstart) in Fast mode. Set `PARALLEL_API_KEY` for account rate limits and billing. Anonymous requests have lower limits. | Parallel          |
| `keenable`     | [Keenable MCP](https://docs.keenable.ai). Set `KEENABLE_API_KEY` for higher limits.                                                                                                  | Keenable          |
| `brave`        | [Brave LLM Context](https://api-dashboard.search.brave.com/documentation/services/llm-context). Set `WEB_SEARCH_API_KEY` to a Brave key.                                             | Local Readability |
| `exa`          | [Exa Search](https://exa.ai/docs/reference/search). Set `WEB_SEARCH_API_KEY` to an Exa key.                                                                                          | Local Readability |
| `octen`        | [Octen Search](https://docs.octen.ai/introduction/getting-started/quickstart). Set `WEB_SEARCH_API_KEY` to an Octen key.                                                             | Local Readability |
| `json`         | Set `WEB_SEARCH_URL` to the exact public HTTPS endpoint, `WEB_SEARCH_API_KEY` to a dedicated search key and `WEB_SEARCH_COST_USD` to the fixed cost per successful search.           | Local Readability |
| `searxng`      | [SearXNG](https://docs.searxng.org/dev/search_api.html). Set `WEB_SEARCH_URL` to the instance's exact `/search` URL and enable the JSON response format in SearXNG.                  | Local Readability |
| `serpapi`      | [SerpApi](https://serpapi.com/search-api). Set `SERPAPI_API_KEY`. `SERPAPI_ENGINE` defaults to `google`. Others include `search_index`, `google_news` and `google_scholar`.          | Local Readability |

Choose `json` only for an endpoint that accepts a Bearer-authenticated POST with
`{"query":"example"}` and returns `{"results":[{"url":"https://example.com/"}]}` or
`{"results":[]}`. Rakazo sends only the query, applies the result limit locally and refuses
redirects. Leave credentials, query parameters and fragments out of the URL. Enter the cost
in US dollars with up to six decimal places, including `0` for free searches. A valid empty
answer counts as a successful search. Model connections never supply the key or endpoint.

Use a comma-separated list to try backups in order. For example, set
`WEB_PROVIDER=parallel,brave,keyless-http` and configure a Brave key in `WEB_SEARCH_API_KEY`.
Search moves to the next provider after rate limits, temporary HTTP errors, or provider timeouts.
It also moves on when SearXNG finds nothing and reports that some of its engines failed.
If the account cannot fund a paid search, only free providers in your list can receive the query.
With no free provider configured, the search returns the billing error.
Page reading follows the configured readers in the same order, with local Readability available
as a final fallback. Brave uses local Readability for page reading. Each list can include only
one of Brave, Exa, Octen or JSON because those providers use the same key setting.
JSON and SearXNG also share one URL setting, so choose only one of them.

Each attempted search service receives the query. Each attempted remote page reader receives
the URL. A successful empty result ends the search, as do cancellation and permanent errors.
Bots keep their disabled-tool settings. Remove `WEB_PROVIDER` to restore the default.

To try cited research and other tools exposed by [Parallel MCP](https://docs.parallel.ai/integrations/mcp/quickstart),
add it in [Integrations](./integrations.md#add-your-own-tools) and choose which bots can
use it. Parallel offers separate authenticated [Shopping](https://docs.parallel.ai/shopping-search/shopping-search-quickstart)
and [Flights](https://docs.parallel.ai/flight-search/flight-search-quickstart) APIs.

## Self-hosted memory

Supermemory, Honcho and Hindsight can run on your own network. In **Settings → Memory**, open **Advanced**, choose **Self-hosted**
and enter the instance's base URL. The operator must set `MCP_ALLOW_PRIVATE_ENDPOINT=true`; workspace owners can then save a local endpoint. It must
be loopback or resolve to private addresses (a Compose service name, an RFC1918 or unique-local
address, or a `.internal` name such as Railway's private network); Rakazo pins the resolved
address for every request. Space members use the saved connection without seeing its key.

A self-hosted Supermemory server must be v0.0.9 or later; run `supermemory-server upgrade` on
older servers.

For [Honcho](https://github.com/plastic-labs/honcho), enable `AUTH_USE_AUTH` on the Honcho
server and use an admin JWT from its `scripts/generate_jwt.py --admin` as the key, so each Space
gets its own workspace. A workspace-scoped JWT works when you enter that workspace. Honcho needs
its own PostgreSQL with pgvector, an LLM provider, and an embedding provider; set
`EMBEDDING_VECTOR_DIMENSIONS` before its first start. Rakazo stores only explicitly saved facts
in Honcho; conversation summaries stay in Rakazo. Bots can forget a saved fact on Honcho v3.2 or
later.

For [Hindsight](https://github.com/vectorize-io/hindsight) 1.0 or later, the key is optional when
the server has no authentication. Hindsight needs its own LLM provider to extract facts. Rakazo
creates a bank per bot and, for the Shared scope, one per Space. Bank names use the reserved
`rakazo-` prefix and fixed-length hashes of the identifiers so legacy identifiers cannot collide.
Set extraction missions in Hindsight if you want them. To use **Sessions**, enable document text
storage on Hindsight 1.4 or newer. Leave **Use Sessions** off for banks that only store facts.
On a server with [Session thoughts](https://hindsight.ai/oss/developer/sessions), enabling
**Use Sessions** also enables **Live thoughts** by default. You can turn suggestions off separately.
[Review what the session stores](./memory.md) before enabling tool excerpts.
Bots can still save individual facts when **Learn from conversations** is off.
Banks under **Recall from banks** are only read. A bank under **Recall from banks**
must be on the same Hindsight server or Cloud account; an app that runs Hindsight embedded on its
own machine keeps its banks there. All names starting with `rakazo-` are reserved and cannot be
listed there, including banks created by another app using that prefix.

## MCP servers

Remote MCP servers and installed API / GraphQL connectors default to public HTTPS. The deployment
owner can attach one on localhost, the same LAN, or a Docker network. Set
`MCP_ALLOW_PRIVATE_ENDPOINT=true` on the API and worker to allow these for every user. It also
lets bots send [saved credentials](./bot-secrets.md) to HTTPS origins on private addresses. Cloud
metadata addresses stay blocked. Leave the flag unset on public installs.

Remote MCP servers that use OAuth normally register Rakazo with their provider on the first
**Connect OAuth**. Some providers only accept a client you create in their console. When no
deployment default client covers the server, plugin and MCP server setup surfaces prompt for the
client ID (and secret, for a confidential client), show the **Redirect URI**
(`<your web origin>/mcp/oauth/callback`) to add to the client's allowed redirect URIs, and apply
required authorization parameters for known issuers. You can also enter or update the client under
**Advanced** when adding or editing the server. The client is stored encrypted with the server's
other credentials and survives **Disconnect**; switching to a different client drops the current
grant. On first use the client is bound to the authorization server the MCP server pointed to, and
Rakazo refuses to send it anywhere else afterwards. Replacing the client clears the binding.

To avoid entering the same client for every user, an admin adds it once under **Admin → Server
defaults → MCP OAuth clients**: the authorization server's HTTPS issuer URL, the MCP servers that
may use the client, its client ID and, optionally, its secret, scopes and extra authorization
parameters. The secret is stored encrypted like the other deployment credentials and is never
shown again. Register `<your web origin>/mcp/oauth/callback` as a redirect URI on the client.

Only the listed MCP servers (matched by origin, with no wildcards) use the client, and only when
the authorization server they point to is exactly the one it is saved for. Anyone can add an MCP
server, so without this list a server that points at the same authorization server could sign in
with the operator's client. A client entered on the server wins, and so does a client the
authorization server already registered. Everyone on the deployment can sign in through it, so
create it with only the access you accept for all of them. The client is read on every sign-in and
refresh, so a change applies to everyone without a restart. Stdio servers still need their own
client.

Before an admin saves one, the API and worker can read the same clients from
`MCP_OAUTH_DEFAULT_CLIENTS`, a JSON object keyed by the issuer URL. Once any client is saved in
Settings, the environment's clients no longer apply; removing the last one goes back to them. A
malformed value stops the API and worker from starting.

```bash
MCP_OAUTH_DEFAULT_CLIENTS='{"https://issuer.example.com":{"client_id":"your-client-id","client_secret":"your-client-secret","servers":["https://mcp.example.com"],"scope":"read write","authorization_params":"access_type=offline"}}'
```

A server that may use a default client discovers its authorization server directly: Rakazo does
not fall back to metadata served by the MCP server itself, so the issuer's metadata must be
reachable from the API and worker. That is what keeps the client secret at the issuer the entry is
keyed by.

### Servers that need your own OAuth client

Many servers offered under **Browse MCP servers** register automatically. These need an OAuth
client you create in the provider's console first. In each, register
`<your web origin>/mcp/oauth/callback` as the redirect URL, then paste the client ID and, if required, the secret
when Rakazo asks, or add them once for everyone under **Admin → Server defaults → MCP OAuth
clients** with the issuer and servers below.

| Server                                                      | Issuer                        | Servers to list                                                                                   | Create the client                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Google Workspace, Search Console, Analytics, BigQuery, Maps | `https://accounts.google.com` | `https://gmailmcp.googleapis.com`, `https://searchconsole.googleapis.com`, and the others you use | Single account: [Quick setup for personal use](https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true). Multi-account or shared deployment: [Google Cloud console](https://console.cloud.google.com/auth/clients/create) **Web application** client (enable both the service API and its MCP API, add test users while in Testing mode, and set **Authorization parameters** to `access_type=offline&prompt=consent`) |
| Slack                                                       | `https://mcp.slack.com`       | `https://mcp.slack.com`                                                                           | [Slack apps](https://api.slack.com/apps): an app internal to your workspace, with the redirect URL under **OAuth & Permissions** and the user scopes for the tools you want ([guide](https://docs.slack.dev/ai/slack-mcp-server))                                                                                                                                                                                                                                         |
| HubSpot                                                     | `https://mcp.hubspot.com`     | `https://mcp.hubspot.com`                                                                         | [MCP connectors](https://app.hubspot.com/l/mcp-auth-apps/): **Create MCP connector** ([guide](https://developers.hubspot.com/docs/apps/developer-platform/build-apps/create-a-custom-mcp-connector))                                                                                                                                                                                                                                                                      |
| Asana                                                       | `https://app.asana.com`       | `https://mcp.asana.com`                                                                           | [My apps](https://app.asana.com/0/my-apps): **Create new app**, type **MCP app**, and under **Manage distribution** allow your workspace ([guide](https://developers.asana.com/docs/integrating-with-asanas-mcp-server))                                                                                                                                                                                                                                                  |
| X                                                           | `https://api.x.com`           | `https://api.x.com`                                                                               | [X Developer Console](https://developer.x.com): create a **Native App** (public PKCE client; leave the secret blank) enrolled in **Pay-per-use** + **Production**, and register the redirect URL ([guide](https://docs.x.com/tools/mcp))                                                                                                                                                                                                                                  |

#### Use one Google client for several services

Connect one Google service first. When you connect another built-in Google service, Rakazo
can reuse the client ID and secret from your enabled personal connections in that Space.
If several client IDs are available, enter the one you want. A client configured on the
destination or by an admin takes precedence.

Enable each service's API in the same Google Cloud project. Choose services as you need them
in Rakazo. Google asks for permissions for each service separately. If you grant only some
permissions, operations that need the others can fail. Sign in again to grant more access.

Each connection saves its own copy of the client and its own tokens. If you rotate the secret,
update each copy or use an admin default for centrally managed credentials.

#### Connect multiple Gmail inboxes

Google's **Quick setup for personal use** limits the client to the Google Account that created
it, even if both inboxes belong to you. For two or more inboxes, follow the
[Gmail MCP multi-user or custom setup](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server#enable-apis)
once, starting at **Enable the APIs**.

1. Enable the **Gmail API** and **Gmail MCP API**. Configure the consent screen and Gmail scopes
   in **Data Access**. For accounts in different Workspace organizations, choose **External**
   under **Audience**. While testing, add each address under **Test users**. Each organization's
   administrator must allow the app and the requested access.
2. Create a **Web application** OAuth client. Select **Use this client for an AI-powered agent**
   and register the exact redirect URI shown by Rakazo.
3. Enter the client ID and secret once on the original Gmail server in Rakazo. Sign in and
   grant access to the first inbox.
4. In **Manage MCP servers**, open that server's menu and choose **Add account**. Name the
   inbox, leave **Advanced** unchanged, then choose the other Google Account and grant access.
   Repeat this step for each additional inbox. Rakazo reuses the client registration and stores
   separate access and refresh tokens for each inbox.

**Already using Personal mode?** Google may show `403 client_user_mismatch` on its own page
without returning to Rakazo. Close that page. Retrying with the same Personal client or adding
test users to it won't unlock another account.

Prepare the new client first. Keep the original server and its assignments. When you're ready
to sign in again, choose **Edit** on the original Gmail server and replace its client using
step 3. Saving a different client clears that inbox's old grant. Authorize the original inbox
again and verify it works before adding the next one. Other saved accounts keep their own
credentials. If an unfinished account already copied the Personal client, delete only that
unused entry and repeat step 4. Leave working accounts in place.

#### Other MCP servers

**Meta Ads** advertises automatic registration but can reject a new client before login.
In a [Meta developer app](https://developers.facebook.com/documentation/ads-commerce/ads-ai-connectors/ads-mcp-server/ads-mcp-server-get-started),
add **Create & manage ads with ads MCP server**. In **Facebook Login for Business**, register the
exact redirect URI shown in Rakazo, including the scheme and port. Even on mobile, use the web
callback above. Enter the **App ID** as the client ID and leave the secret blank. For a server
default, use issuer `https://www.facebook.com/ads` and server `https://mcp.facebook.com`.
The issuer path matters because other Meta tools use different issuers.

Rakazo names the MCP server in each sign-in request (the OAuth `resource` parameter), as the MCP
specification requires. Some authorization servers take the target from the scopes and refuse a
`resource` that differs from it, usually with `invalid_target`; Microsoft Entra ID shows
`AADSTS9010010`. If the MCP server's operator cannot correct the address it advertises, add
`resource=` with nothing after it to **Authorization parameters** to leave the parameter out.
The scopes then decide which service the token is for, so check they belong to that MCP server.

Some providers restrict access to approved clients. Check the provider's eligibility rules
before creating an app. A registration endpoint alone does not guarantee that a provider
accepts your callback or issues client IDs to new apps.

Composio's own MCP server is offered only while Composio is not set up as this server's
integration provider, and an offered server is hidden when the connected-app catalog already has
the same app.

Other providers register clients themselves but only for redirect addresses they know, plus the
loopback addresses desktop apps use, and refuse `<your web origin>/mcp/oauth/callback` with
`invalid_redirect_uri`. Connect those from the desktop app: it signs in on a loopback address
instead and reads the result from its own sign-in window. A browser and the mobile app cannot,
and show the provider's refusal.

For **Postiz**, hosted Rakazo connects through Postiz's OAuth MCP server, while self-hosted
deployments on their own domain offer Postiz's Public API with an API key instead and suppress
default Postiz MCP catalog entries. You can still add a custom Postiz MCP server manually.

Stdio MCP servers can use OAuth too. They do not authorize themselves (the MCP spec has them
read credentials from the environment), so Rakazo runs the flow for them. They are off unless
the API and worker have `MCP_STDIO_ENABLED=true` and the command is listed in
`MCP_STDIO_ALLOWED_COMMANDS`. A stdio server runs inside the API and worker with their access,
so only [server admins](./self-host-accounts.md#server-admin-setup) can add or edit one, in
**Settings** or through an agent import; with no admins listed, nobody can. Bots never add stdio servers. Everyone can still add remote servers, and a
stdio server an admin added keeps working for everyone it is available to. When adding the
server, enter the OAuth client, its
**Authorization server** (the issuer, for example `https://accounts.google.com`) and the
**Scopes**, then click **Connect OAuth** as for a remote server. Some providers issue a refresh
token only when asked through extra parameters: for Google, set **Authorization parameters** to
`access_type=offline&prompt=consent`. Pass the grant to the process
through its environment variables:

- A value can reference `{{oauth.access_token}}`, `{{oauth.refresh_token}}`,
  `{{oauth.client_id}}`, `{{oauth.client_secret}}`, `{{oauth.expires_at}}` (epoch milliseconds),
  `{{oauth.scope}}` or `{{oauth.token_type}}`, alone or inside other text.
- A variable can be a **File** instead: its template (often JSON, with the same references) is
  written to a private temporary directory when the process starts, and the variable receives
  the file's path. Use this for packages that read a credentials or token file path.

Rakazo refreshes the grant and restarts the process shortly before an access token it passed
expires, so a long-running process never keeps a dead token. A process that only receives the
refresh token refreshes on its own. Temporary files are removed when the process stops.

A server launched as `npx [-y] <package>[@version]` (or `npx -p <package> <bin>`) is not
downloaded on every start. Rakazo installs the package once, without running its install
scripts, with `npm install` into
`MCP_PACKAGES_DIR` (default `DATA_DIR/mcp-packages`, shared by the API and worker), then runs
its bin directly; `npx` must still be in `MCP_STDIO_ALLOWED_COMMANDS`. The install has its own
timeout, `MCP_STDIO_INSTALL_TIMEOUT_MS` (default 180000), separate from the handshake timeout
`MCP_STDIO_STARTUP_TIMEOUT_MS` (default 30000). Pin a version so every start runs the same
code; npm settings such as `NPM_CONFIG_REGISTRY` can be set in the server's environment
variables. Any other `npx` form (local paths, git and tarball URLs, unknown `npx` flags) is
refused. `npx` is the only supported package launcher: other package managers and runners
(`npm`, `pnpm`, `yarn`, `bun`, `bunx`, `deno`, `uv`, `uvx`, `pipx` and the like) are refused
even when allowlisted. To run a server from another ecosystem, install it on the host and
allowlist its binary. To run a server that lives on another machine, allowlist `ssh`, which the
app image includes, and launch the server through it. An allowlisted interpreter or shell
(`node`, `python`, `sh`) runs any code passed in its arguments, and `ssh` runs local commands
through options such as `ProxyCommand`, so allowlist these only where that is acceptable. Each server runs as one process per user in each of the API and worker,
shared by that user's bots, and stops after `MCP_STDIO_IDLE_MS` (default 900000, 15 minutes)
without use. When a server fails to start, the reason (including the end of its stderr, with
credentials redacted) appears on the server in **Settings**, and its bots are told it is
unavailable instead of silently losing its tools.

Tool discovery keeps at most `MCP_MAX_TOOLS` tools (default 250) and reads at most
`MCP_MAX_PAGES` pages (default 20) per server, for both remote and stdio MCP servers.
Set positive safe integers in `.env`, for example `MCP_MAX_TOOLS=1000` and
`MCP_MAX_PAGES=100`, to change them. Unset, blank or invalid values fall back to the
respective default. Discovery stops when either bound is reached or the server has no
next page, and remains subject to the existing response-size and timeout limits.
Docker deployments need both settings on the API and worker; recreate those containers
after changing them.

A run never waits long on one server. It gives each server `MCP_DISCOVERY_TIMEOUT_MS` (default
20000) to list its tools, then goes on without it; a package still installing finishes in the
background and its tools appear on a later turn. After a failure, runs skip that server for 30
seconds, doubling up to 5 minutes while it keeps failing. A successful **Test connection** or
discovery, or a change to the server's settings, ends the wait at once.

If a server shows its tools in **Settings** but a bot never uses them, run the
[diagnostics report](./self-host.md#reporting-a-problem). Its **Assignment** column names any
space or owner mismatch that keeps the server's tools from that bot.

## Apps and connectors

To offer a larger managed app catalog in Integrations, set a [Composio](https://composio.dev)
Platform project key as `COMPOSIO_API_KEY` on the API and worker. Pipedream is another managed
connector provider. Set `PIPEDREAM_CLIENT_ID`, `PIPEDREAM_CLIENT_SECRET`, `PIPEDREAM_PROJECT_ID`
and `PIPEDREAM_ENVIRONMENT` (`development` or `production`) on both services. DigitalOcean Action
Gateway is a third: it uses `DIGITALOCEAN_TOKEN`, the token
[DigitalOcean computers](./self-host-sandbox-providers.md#digitalocean-computers) and models also use,
or `DIGITALOCEAN_ACTION_GATEWAY_TOKEN` when set. Give the token the Action Gateway scopes, and set it
on both services. Apps that need your own OAuth app appear once you register
one for them in Action Gateway. Recreate the services with the updated environment. People authorize their individual apps from Integrations.

People can also bring a personal tool gateway as an MCP connection. The built-in **Executor**
option uses browser sign-in and exposes the apps the person has configured in their Executor
organization. [Composio Connect](https://docs.composio.dev/docs/composio-connect) offers a separate
personal MCP connection at `https://connect.composio.dev/mcp`. It supports browser sign-in for
compatible MCP clients and a consumer key for header-based clients.

Browsing and importing plugins reads public repositories through the GitHub API, which gives
anonymous callers a small hourly quota per address. If plugin previews start to fail, set
`PLUGIN_GITHUB_TOKEN` on the API. The token is sent only to `api.github.com`.
Anyone who can browse or import plugins triggers requests using this token, so use only
a classic token with no scopes to avoid granting private repo or other access.

The API reads the Cursor and xAI plugin registries from GitHub when it starts, and again when
someone browses plugins. Set `PLUGIN_REGISTRIES_ENABLED=false` on the API to stop both. Their
plugins leave the list; built-in skill packs and approved submissions stay. Previewing or
importing a plugin hosted on GitHub still contacts GitHub.

A call on a shared mailbox is refused when the Outlook sign-in does not request the matching
`.Shared` permission, and a connection made through Composio's default Outlook setup has been seen
to lack it. To let a bot read or send from one, create an Outlook auth config in the Composio
dashboard that lists the defaults plus the `.Shared` variants you need (`Mail.Read.Shared`,
`Mail.ReadWrite.Shared`, `Mail.Send.Shared`), and make it the config new Outlook connections use. The
person's account also needs Full Access to the mailbox in Exchange, and a tenant admin may need to
consent to the `.Shared` permissions. A new config affects new connections only, so people connected
before the change must disconnect and reconnect Outlook.

`INTEGRATIONS_CATALOG_URL` points API connector search at an
[integrations.sh](https://integrations.sh/)-compatible catalog, such as a mirror you host. Give the
base URL. Rakazo appends `api/search`. With the setting unset, **Search public MCP directory** can still
search the public directory on demand. Each service handles its own authorization.

## Messaging apps

Messaging adapters are optional. Configure credentials for the platforms you need; users link
their own bots from **Settings → Messaging**. See [Chat apps](./messaging-apps.md) for the supported
direct-message and group flows. Teams, WhatsApp, Feishu/Lark, and Photon are direct-message only.
Slack channels use workspace installations; Telegram and iMessage through Sendblue use personal
group linking.

To set up Slack, Microsoft Teams, Telegram and other server chat apps without editing
`.env`, open **Settings → Messaging → Server chat apps** on web or desktop. Verified
[server admins](./self-host-accounts.md#server-admin-setup) already have access. If you see **Self-hosted setup**,
the operator can grant a verified account access to manage all server chat apps without
granting other admin permissions. Run this once inside the API container:

```sh
node dist/cli/admin.js messaging access grant you@example.com
```

Reload Settings, choose **Set up**, copy the webhook URL to the chat app and save its credentials.
They're encrypted in the database and take effect without a restart. To remove the grant,
run `node dist/cli/admin.js messaging access revoke you@example.com`. This leaves configured
apps and server admin access intact. Workspace-based Slack installations keep their own setup.

Alternatively, each platform turns on when its full set of credentials is present on the API and worker.
Webhooks arrive at `/api/v1/messaging/webhook/<provider>`.

| Platform                    | Settings                                                                                                                                                                                           |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| iMessage and SMS (Sendblue) | `SENDBLUE_API_KEY_ID`, `SENDBLUE_API_SECRET`, `SENDBLUE_SIGNING_SECRET`, `SENDBLUE_PHONE_NUMBER`                                                                                                   |
| WhatsApp Business Cloud     | `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`; optional `WHATSAPP_API_URL`, `WHATSAPP_BOT_USERNAME`                                          |
| Telegram                    | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET_TOKEN`; `TELEGRAM_GROUPS=off` for direct chats only; `TELEGRAM_BUSINESS_MODE=on` for Telegram Business chats                                        |
| iMessage (Photon)           | `PHOTON_PROJECT_ID`, `PHOTON_PROJECT_SECRET`; `PHOTON_WEBHOOK_SECRET` to receive by webhook instead of the stream; more projects as `PHOTON_PROJECT_ID_<NAME>` plus `PHOTON_PROJECT_SECRET_<NAME>` |
| Feishu/Lark                 | `LARK_APP_ID`, `LARK_APP_SECRET`, `LARK_VERIFICATION_TOKEN`; `LARK_ENCRYPT_KEY` when event encryption is on; `LARK_DOMAIN` (`feishu`, the default, or `lark`)                                      |
| Microsoft Teams             | `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD`, `TEAMS_APP_TENANT_ID` (single-tenant, direct messages only)                                                                                                  |
| Slack                       | See below                                                                                                                                                                                          |

### WhatsApp Business Cloud

Use an operator-owned business number and the direct adapter. See the
[WhatsApp launch runbook](./hosted-whatsapp-launch.md) for registration, token permissions,
webhook setup, current regional AI restrictions and service-window limits. Credentials alone do
not establish eligibility. Proactive template reminders are not implemented.

### Telegram

Telegram sends its webhook secret in `X-Telegram-Bot-Api-Secret-Token`. The receiving API
uses automatic transport selection and can poll when no webhook is registered; workers never
poll. Register the hosted webhook before starting multiple API instances. Linking destinations
come from the authenticated bot identity, never a configured username.
See the [hosted Telegram runbook](./hosted-telegram.md) for operator registration and acceptance.
An extra bot named `<NAME>` (letters and digits) uses the provider
`telegram-<name>` and the webhook `/api/v1/messaging/webhook/telegram-<name>`; see
[settings with names you choose](./self-host-configuration.md#settings-with-names-you-choose).
Telegram groups use personal group linking, like iMessage: each linked member approves their own
bot, and the per-room listening settings belong to Slack team conversations only. In BotFather
run `/setprivacy` on the bot and choose **Disable** (or make it a group admin), or the bot only
receives group messages that mention it. Broadcast channel posts never start runs. Multiple bots
can run side by side, allowing one person to link a different Rakazo bot through each.

### iMessage through Photon

This connection uses the Stable Spectrum API, not Photon 2.0 Beta credentials. See the
[hosted iMessage/SMS runbook](./hosted-imessage-sms.md) for adapter limits and operator checks.

Photon receives messages over an outbound stream from the API, so it works without a public URL.
To use webhooks instead, set `PHOTON_WEBHOOK_SECRET`. Each additional project uses
`PHOTON_PROJECT_ID_<NAME>` and `PHOTON_PROJECT_SECRET_<NAME>` (plus
`PHOTON_WEBHOOK_SECRET_<NAME>` for webhooks), and appears as `photon-<name>`. On shared lines,
the person must text first. Group chats are not supported.

### Feishu/Lark

Create a custom app with the Bot capability and subscribe to `im.message.receive_v1`. Point the
event subscription at `/api/v1/messaging/webhook/lark`. Use webhook/HTTP delivery, not long
connection. Set `LARK_DOMAIN=lark` for Lark or leave the default `feishu` for Feishu. Set
`LARK_ENCRYPT_KEY` when event encryption is enabled. The adapter and SDK load only when configured.

### Linking and signup

People link a chat app to their account from **Messaging** settings. `MESSAGING_OPEN_SIGNUP=true`
instead gives unknown senders their own chat-only accounts, whose runs use the deployment model.

In rooms, a bot decides whether to answer ambient messages with its own model. To use a separate
model for that decision, set both `TEAM_CHAT_JUDGE_PROVIDER` and `TEAM_CHAT_JUDGE_MODEL`.

### Microsoft Teams

This guide covers installation in the Microsoft tenant that owns the bot registration.
Cross-company distribution has not been verified for this configuration.

1. Register an app in Microsoft Entra ID and create a client secret. Create an Azure Bot using
   that app's **Single Tenant** identity, then enable its Microsoft Teams channel.
2. Set `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD` (the client secret **value**), and `TEAMS_APP_TENANT_ID`
   on the API and worker. The tenant ID is the tenant that owns the bot registration.
3. Set the bot's messaging endpoint to
   `https://your-domain.example/api/v1/messaging/webhook/teams`. It must be publicly reachable over
   HTTPS. Microsoft JWT verification remains enabled.
4. In Developer Portal for Teams, create a Teams app with the existing bot's app ID and the
   `personal` scope. Include the app's icons, website, privacy policy, and terms, then validate
   and download the app package.
5. Have a Microsoft 365 administrator upload the package to the organization's Teams app catalog
   and allow the app for its intended users. Install that catalog app in Teams and open its
   personal chat.
6. In Rakazo, pick a bot under **Settings → Messaging**, choose `teams`, and send the code in a
   direct message to the Teams app within 10 minutes.

One server registration serves individually linked users; it does not bind the deployment to one
Rakazo account, space, or bot. Replies use each user's linked conversation, including after a
server restart. Teams channels, group chats, and starting a new DM by user address are not
supported. No Microsoft Graph history permissions are needed.

For **Permissions needed** during installation, check the app's availability for the affected
user in Teams admin center. For a Developer Portal preview or personal package upload, also check
**Teams apps → Setup policies → Upload custom apps** in the policy actually assigned to that user.
A separate test-user policy can enable previews without changing the organization-wide default.
Changes can take a few hours. Install the organization catalog version when the administrator has
already published it there; a Developer Portal preview is a separate upload path.

See Microsoft's [custom app installation guide](https://learn.microsoft.com/en-us/microsoftteams/platform/concepts/deploy-and-publish/apps-upload)
and [app setup policies](https://learn.microsoft.com/en-us/microsoftteams/teams-app-setup-policies).
Before considering setup complete, link a user in the registration's tenant and verify a
message/reply roundtrip. Repeat with a second user linked to a different Rakazo bot to check
individual routing. A validated package or successful installation alone does not verify message
delivery.

### Slack

For Slack workspace installations, set `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, and
`SLACK_SIGNING_SECRET` on the API and worker. Register the OAuth redirect URL
`https://app.example.com/api/v1/messaging/install/slack/callback` using your public
API origin (`API_URL`). Enable distribution in the Slack app's Manage Distribution
settings so other workspaces can install it. Enable Slack Events API delivery to
`https://app.example.com/api/v1/messaging/webhook/slack`, with `app_mention`,
`message.im`, `message.channels`, `message.groups`, `message.mpim`, and
`app_uninstalled`. Enable the app's Messages tab. The install flow requests the
message/history, channel/user lookup, file read and write, and reaction-write scopes it uses;
reinstall the Slack app after changing scopes. Socket Mode is not used.

Each Rakazo bot's replies show that bot's name, which needs the `chat:write.customize` scope. A
workspace connected before Rakazo asked for it shows the Slack app's name until you add the scope
to the app and connect the workspace again. The icon, files and Rakazo's own notices always show
as the Slack app. Change the app's name in the app manifest
(`features.bot_user.display_name`); editing it under App Home does not change what Slack shows.
The bot's @handle is set when the app is first installed in a workspace and does not follow
later name changes.

In Messaging settings, select **Connect** on the Slack row and pick the bot that answers
in the workspace, from any of your spaces; the workspace belongs to that bot's space.
**Change bot** in the workspace's menu moves it, channels and their settings included, to
another of your bots in that space. A channel's own
**Bot** setting gives that channel a different bot; **Change bot** moves only the channels
answering as the workspace's current bot. Each Slack workspace
belongs to one Rakazo space and one installation owner; installing it from another
space is rejected. To DM that bot, use **Link DMs** and send the code in a DM to the
Slack app. Teammates in the same space can link their own bots the same way.
Invite the Slack app to channels and mention it to receive replies there. The
bot's external conversations offer **Mentions only**, **Listen**, and room guidance.
Workspace setup and personal linking are available on web, desktop and mobile.
Mobile opens Slack authorization in the system browser; return to the app when it
finishes. Channel listening settings currently live in the web/desktop interface.

Tokens are encrypted with the configured secret store. Workers resolve the
installation for every outbound operation, including queued replies; disconnecting
an installation stops further delivery and unlinks its personal DMs. Slack's signed
`app_uninstalled` event also removes the installation. Disconnect removes Rakazo's
local credentials; remove the app in Slack to revoke Slack's installation itself.
The installation owner must retain space membership and an active bot. Workspace
installations require a workspace-level bot token without Slack token rotation;
Enterprise Grid org-wide installs and rotating tokens are rejected explicitly.

The older `SLACK_BOT_TOKEN` plus `SLACK_SIGNING_SECRET` configuration still supports
a single workspace. Its bot token needs the `files:write` scope to post files bots attach
to their replies; without it, the reply's text still posts and the thread says the file
could not be sent. OAuth mode takes precedence when configured; existing static
Slack identities/conversations must be relinked before using workspace installs.
Add `chat:write.customize` too for replies to show each bot's name.
`TEAM_CHAT_BOT_ID` only selects a channel bot for the static configuration. It does
not override workspace installations or personal DMs. Slack tools authorized from
the Integrations screen are a separate connection from this messaging surface.

## Cloud coding agents

Cloud agents delegate a repository task to a hosted coding agent and track its result in the bot's chat. They are separate from the bot computer and its in-turn subagents. Web, Electron, and mobile show the same status and pull-request link.

The default is `CLOUD_AGENT_PROVIDER=none`. Core workflows do not require Cursor or any other hosted coding provider.

### Enable Cursor

Configure the API and worker with the same values:

```dotenv
CLOUD_AGENT_PROVIDER=cursor
CLOUD_AGENT_SPACE_ID=example-space-id
CURSOR_API_KEY=replace-with-your-key
```

The key and explicit Space ID are both required. Use a credential whose connected repositories may be accessed by members of that Space. Each created agent is additionally bound to its initiating user; another user cannot inspect, reply to, or cancel it by supplying an agent ID. The deployment key is never a model tool argument.

### Connect T3 Code

T3 Code runs agents on a machine you control. Each user connects their own T3 Code environment; it needs no deployment setting, whatever `CLOUD_AGENT_PROVIDER` says, and follows the MCP server's usual access: the Rakazo agents it is assigned to, in the Spaces where it is available. Cloud agents those Rakazo agents launch then run on T3 Code instead of the deployment's provider; ones already running on the deployment's provider stay reachable.

1. In T3 Code, copy the address from **Use T3 Code in another app (MCP)**. It ends in `/mcp`.
2. In Rakazo, add it under **MCP servers** as a remote server and click **Connect OAuth**.
3. On the T3 Code page that opens, set the access level to **Auto** (without a sign-in code it starts at **Read only**) and approve.

Rakazo identifies a compatible connection by its orchestrator tools and input schemas, an explicit operate grant, and matching OAuth resource and authorization origins, rather than a display name.

With **Read only**, the server is not used for new agents. With **Supervised**, every run that edits files waits for approval in T3 Code, and its card shows it running until then. To change the level, disconnect the server and connect it again; disconnecting ends its running agents as expired. T3 Code also refuses follow-ups and cancellation on threads running above the chosen level, such as full-access threads started in its own UI.

T3 Code's approval lasts 30 days and cannot be renewed. Once it lapses or is revoked, new agents stop using the server, the cards of its running agents end as expired, and the server shows **Reconnect OAuth**. Removing, disabling or disconnecting the server, or making it unavailable in the Space, ends its agents the same way. Meanwhile new cloud agents run on the deployment's provider, if there is one.

The address from step 1 goes through T3 Connect and is public HTTPS. A direct private address, such as a Tailscale one, needs `MCP_ALLOW_PRIVATE_ENDPOINT=true` on the API and worker. That setting is deployment-wide: it lets every user's MCP servers reach private addresses.

A launch with a repository runs in a new worktree of the unarchived T3 Code project whose Git remote matches it, branched from that project's current checkout; a repository with no matching project is rejected. A launch without one uses a scratch folder. Agents use T3 Code's default model or, with none set, the first model of a provider that can run. Images are not supported. Rakazo sends a follow-up only after the agent's run ends; it waits behind a turn started in T3 Code itself. Cancel stops only the agent's current run, or removes a follow-up that has not started. When another run starts on the thread right after the agent's run finishes, as when T3 Code continues on its own, the card follows that run. A follow-up T3 Code holds instead of starting, as after a stopped or failed worktree setup, a provider failure or **Stop** in T3 Code, ends the card as failed after about a minute and is removed from T3 Code's queue where the connection's access allows it. A T3 Code version without the tools Rakazo uses fails the card.

The tools are `cloud_agent_launch`, `cloud_agent_status`, `cloud_agent_reply`, and `cloud_agent_cancel`. All three mutations participate in the existing action-approval rules and auto-review policy. As with other consequential tools, an empty rule set and disabled auto-review permit execution by default.

Launch accepts a prompt, optional repository, images, and `openPr`. Raw environment variables are intentionally unsupported: passing secrets through model-generated tool arguments would persist them in ordinary history. Configure remote environment secrets directly with the provider.

### Recovery

The database stores ownership and pending operations independently of chat cards. The worker and reconciler recover queue failures and interrupted launches. Cursor creates use a stable client agent ID, so retrying an accepted create does not create another remote agent. T3 Code launches use a stable request key the same way, unless the server is reconnected while one is in flight.

Each follow-up tracks its own remote run. When a follow-up response is lost, the worker observes the latest run instead of resending the prompt. Until it can distinguish the new run, status remains pending; it does not claim the older run completed the follow-up. Cancellation likewise remains pending until the remote state confirms it. If a request's outcome remains unknown indefinitely, inspect the agent on the provider's site.

Clearing a chat, deleting or archiving its bot, or removing the owner's Space membership causes pending remote work to be cancelled on the next reconciliation. Clearing a chat does not erase ownership or recreate the removed card. Terminal notifications are deduplicated in the durable record.

The stored credential binding fails closed if the key or provider changes. Cancel or finish active agents before rotating credentials, changing the authorized Space, or disabling the provider. If changed prematurely, restore the previous configuration to reconcile those agents, or stop them directly with the provider. No existing agent is silently routed through a replacement credential.

### Offline verification

`CLOUD_AGENT_PROVIDER=emulator` runs the real Cursor adapter against an in-process Cursor HTTP emulator for development and web E2E. It is not durable across separate processes.

The emulator models run creation, unknown run statuses, archived or expired agents, removed agents and runs, rejected keys, and rate limits without network calls. The conformance suite runs against it, and `pnpm test:integration` exercises the database lifecycle against the Cursor emulator: lost responses, stale run metadata, queue outages, ownership boundaries, cleared chats, worker restart, overlapping polls, and cancellation races.

## Payments

Bots can buy things with their user's wallet. Each user connects their own wallet, and every purchase asks them to approve it in the wallet provider's app or page before any card or token exists. Card numbers, security codes and payment tokens go straight to the merchant; they never reach the model, chat history, tool results, or logs.

The default is `PAYMENT_WALLET_PROVIDER=none`. Core workflows do not require a wallet, and with none configured users see nothing related to payments.

### Enable Link

Configure the API and worker with the same values:

```dotenv
PAYMENT_WALLET_PROVIDER=link
# Optional. Defaults to Link's public sign-in client.
PAYMENT_WALLET_CLIENT_ID=
```

Users then see a Link connect button in Settings. Connecting opens Link's sign-in page with a code to confirm. Once connected, bots get `request_purchase`, `purchase_status` and `paid_request`. Each request names the amount and reason; the user approves or denies it in Link. A purchase also counts against the user's [spending limit](./approvals.md#spending-limit), if they set one, before Link is asked.

Link is available to users in the US and Canada only.

Unknown or blank values fall back to `none` instead of failing at boot.

### How a purchase is paid

- **Card.** Approval issues a single-use card. The bot types it into the checkout on the purchase's own HTTPS origin, in the page or in a known payment provider's frame on it.
- **Pay token.** A Stripe checkout that accepts Link pay tokens says so in the page snapshot, with its merchant account. The bot requests the purchase for that account, and after approval hands the token to the checkout, which then shows the user's saved Link card. Tokens expire 30 minutes after approval.
- **Paid HTTP requests.** `paid_request` sends an HTTPS request. If the server answers `402 Payment Required` with a Machine Payments Protocol challenge for Stripe, the amount comes from the challenge and the user approves it; the bot then sends the request again and it carries the payment. Other payment methods are never paid. The request is stored encrypted until it is sent, it may not carry credentials or cookies, and redirects are reported instead of followed. A payment token is used once; a refused paid request needs a new approval.

### Disconnecting

Disconnecting in Settings revokes the connection with the provider. If the provider revokes it first (for example, the user signs out of the connection in Link), purchase tools stop working until the user connects again.

### Offline wallet verification

`PAYMENT_WALLET_PROVIDER=emulator` runs an in-process wallet for development and tests. Sign-in completes immediately; purchases are approved on the next status check, and amounts above 1,000.00 are denied. It fills the test card `4242 4242 4242 4242`, issues fake pay tokens, and pays Stripe challenges in 402 responses with a fake token. A shared conformance suite runs against the emulator and against the Link adapter backed by a fake Link API and a fake paid API, without network calls.
