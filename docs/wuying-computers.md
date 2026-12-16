# Wuying cloud computers

[English](./wuying-computers.md) | [简体中文](./wuying-computers.zh-CN.md)

Bots can use an existing [Wuying (无影)](https://www.aliyun.com/product/ecs/gws) Windows or Linux cloud
computer. They run commands, read and write files, see the screen
and use the mouse and keyboard there, and you can watch or take over the screen inside Rakazo.

## How it fits together

| Part                      | What it does                                                                                    |
| ------------------------- | ----------------------------------------------------------------------------------------------- |
| ECD API (AccessKey)       | Reads the desktop's state, starts it, and issues screen logins and gateway tokens               |
| The desktop's MCP gateway | Runs commands, reads and writes files, takes screenshots, sends mouse and keyboard input        |
| Wuying Web SDK            | Draws the live screen in the computer panel, served by Rakazo at `/computer-screen/screen.html` |

Each bot computer's home is a folder on the desktop, `%USERPROFILE%\rakazo\<home>` on Windows
or `$HOME/rakazo/<home>` on Linux. The desktop's
own disk keeps it. Computers share the desktop, so Rakazo powers it off only when the last
computer using it stops, and starts it again when one needs it.
Deleting a computer removes only its home folder, never the desktop.

## Before you start

You need:

1. **A Wuying cloud computer** (Windows or Linux), created and **assigned to an end user**, such as a
   convenience user. Screen logins are issued for that user.
2. **A RAM user's AccessKey** allowed `ecd:DescribeDesktops`, `ecd:StartDesktops`,
   `ecd:StopDesktops` and [`ecd:GetAuthCode`](https://help.aliyun.com/zh/wuying-appstreaming/developer-reference/api-appstream-center-2021-02-18-getauthcode).
   For automatic gateway tokens, also allow `ecd:GetLatestThirdAppAccessToken` and
   `ecd:CreateThirdAppAccessToken`.
3. **MindCenter on the desktop** with the MCP service enabled. Open it once as the assigned user.
   Rakazo can request a service check and restart through Wuying if the service is unavailable.
4. **The Web SDK files**, which are not committed. Fetch the pinned release before you build or
   start the web app; the script checks each file's SHA-256:

   ```bash
   node scripts/wuying-web-sdk.mjs
   ```

## Set it up in Settings

Admins can switch new computers to Wuying without editing the environment.

1. Make yourself an admin: add your account's email to `RAKAZO_ADMIN_EMAILS` in `.env`, set
   `COMPUTER_SETTINGS_ENABLED=true`, and restart the API. The email must be verified.
2. Open **Settings → Computers**.
3. Under **New computers run on**, choose **Wuying**.
4. Fill in the desktop ID, end user ID, region (defaults to `cn-hangzhou`), AccessKey ID and
   secret. For Wuying's gateway, leave **MCP gateway URL** and **MCP token** blank. Choose **Save**.

Rakazo uses `https://mcp.wuying.aliyun.com/mcp` and obtains a token for this desktop and end user.
When it issues a token, it requests two weeks and renews it with one week left.
Saving checks desktop access, a screen login and gateway credentials. If the desktop is running,
Rakazo also checks its home directory through MCP. Saving a stopped desktop does not start it.

**Already using a gateway?** Keep the existing URL and token together to continue using them.
A custom gateway must serve the desktop's `wuying-system-tool` tools directly at a public HTTPS URL.
A fixed token also works with Wuying's gateway URL. Neither option needs automatic token permissions.
The deployment encrypts the connection with `ENCRYPTION_KEY`. Leave saved secrets blank when
editing other fields. Enter credentials again when changing the gateway URL.

Choosing **Default** sends new computers back to `SANDBOX_PROVIDER` and deletes the
saved Wuying connection, so computers still on Wuying start again on the default the next time
they are used.

### Each account's own desktop

Every account can use **Settings → Computers**; admins expand **My computers** below the deployment
form. This sets where that account's own Team Computers run: **Default** keeps them on
the deployment's computers (the admin's choice above, or `SANDBOX_PROVIDER`), and **Wuying** runs
them on a desktop the account brings, with its own AccessKey and MCP gateway. The same checks run
before it is saved.

The connection is saved to the account, not a space, and no one else can read it. A Team Computer
moves the next time it starts; files it kept on the old desktop stay there. Private
Computers always use the deployment's computers. Going back to **Default** deletes the
saved connection. Accounts choose their own desktop only when the deployment has computers and
`SANDBOX_PROVIDER` is not `desktop` or `fake`.

## Or set it up with environment variables

Set `SANDBOX_PROVIDER=wuying` and these, on both the API and the worker:

| Variable                                            | Notes                                       |
| --------------------------------------------------- | ------------------------------------------- |
| `WUYING_ACCESS_KEY_ID` / `WUYING_ACCESS_KEY_SECRET` | The RAM user's AccessKey                    |
| `WUYING_REGION_ID`                                  | Defaults to `cn-hangzhou`                   |
| `WUYING_DESKTOP_ID`                                 | The cloud computer                          |
| `WUYING_END_USER_ID`                                | The end user it is assigned to              |
| `WUYING_MCP_URL` / `WUYING_MCP_TOKEN`               | Optional pair for a fixed gateway and token |

A connection saved in Settings takes precedence over these variables, for existing Wuying
computers too. Settings has no effect when `SANDBOX_PROVIDER` is `desktop` or `fake`.

## Screen isolation

The pinned Web SDK's local mode loads `/computer-screen/sdk/ASP/container.html` inside the screen page.
The screen page is sandboxed without `allow-same-origin`, so its opaque origin cannot match a
runtime `frame-ancestors 'self'` policy. Only that exact runtime path omits ancestor restrictions
and Caddy's X-Frame-Options. Its CSP still denies app-origin connections, forms and objects and
keeps scripts sandboxed. It can be embedded by another site, but receives no credentials from the
server; the authenticated app supplies a short-lived screen login in the screen page's fragment.
Every other `/computer-screen/` path, including `screen.html`, requires same-origin ancestors and keeps
X-Frame-Options. The policy permits the SDK's exact MQTT script and embedded WebAssembly data
fetch. Only the nested runtime permits TLS WebSocket connections to `*.wuying.aliyuncs.com` on
any port, because the desktop ticket can pick a gateway port other than 443. MCP gateway ports
are independent.

### Upgrading existing installations

Screen assets now live under `/computer-screen/`. Run the SDK download command again before
building the web or desktop app; it writes the pinned files to the new directory. The browser
adapter source is bundled from `packages/adapters/src/providers/computer/wuying/wuying-screen/` by the web composition root.
API screen sessions contain fresh `wuying:` tickets, not saved static page paths; the client builds
the current screen page URL when it reads a ticket. No database URL backfill is needed. Reload an
already-open computer panel after upgrading; old static screen page links are not durable logins.

For an existing Caddy installation, replace the old `/wuying/sdk/ASP/container.html` exception with
`/computer-screen/sdk/ASP/container.html` in its active Caddyfile and reload Caddy as part of the
upgrade. Use the supplied configs as the reference, including for a custom Cloudflare config.
The updater recreates API, worker and web by default, so it does not reload Caddy automatically;
include `caddy` in `RAKAZO_UPDATE_SERVICES` or recreate it explicitly with the updated configuration.
An unchanged Caddy matcher would add X-Frame-Options to the new runtime and block its opaque frame.

## Limits

- **Private Computers share the desktop.** Wuying has no per-computer machine, so a Private
  Computer on Wuying runs on the same desktop and OS account as every other computer
  configured with it.
- **One OS account per desktop.** Every account that uses the same desktop, including every
  account left on the deployment default, shares its files, screen, input and command
  environment, including saved command credentials. A screen login opened for watching can also
  control the desktop outside Rakazo. Give each person their own desktop, or share one only
  with people you trust with each other's work.
- **One screen viewer at a time.** Wuying allows one session per end user. Opening the computer
  panel in a second browser, or the Wuying client, signs the other one out. Rakazo reconnects a
  dropped screen at most once every 30 seconds; after that, or in a background tab, it waits for
  **Reconnect**.
- **Gateway call limits.** Each call is capped at one minute, 16 KiB of command output and 1,000
  folder entries. Commands allowed longer than 50 seconds run detached, with output in
  `rakazo/.runs` under the desktop user's home. Polling slows after 30 seconds.
- **File transfers.** The adapter writes up to 128 MiB per file over MCP. It joins large writes
  on the desktop and verifies SHA-256 before replacing the destination. Reads default to 16 MiB.
  Chat attachments and workspace saves have their own limits.
- **Linux.** Install `setsid` for detached commands, `sha256sum` for large writes and `xdotool`
  for key combinations. Simulated typing supports ASCII only.
- **Windows.** Commands use PowerShell. Key combinations use SendKeys and exclude the Windows key.
- **No snapshots** and no horizontal scrolling.

## Troubleshooting

| Symptom                                      | Cause and fix                                                                                                                             |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Computer panel stays blank                   | Run `node scripts/wuying-web-sdk.mjs`; the page needs `WuyingWebSDK.js` and `sdk/ASP/container.html`                                      |
| Screen connects, then drops                  | Another viewer took the session; close the other panel or the Wuying client                                                               |
| `Could not reach the Wuying desktop` on Save | Check the AccessKey's permissions, the region and the desktop ID; a running desktop's gateway must answer                                 |
| Desktop visible but tools fail               | Check MindCenter and MCP access. If a VPN is active, check its route to the gateway separately from the screen connection.                |
| Chinese output is garbled on Windows         | The command did not run through PowerShell; Rakazo switches PowerShell output to UTF-8, other shells keep the system code page            |
| Settings has no Computer provider choice     | Set `COMPUTER_SETTINGS_ENABLED=true` on the API; for the deployment form, also check `RAKAZO_ADMIN_EMAILS` and that the email is verified |
