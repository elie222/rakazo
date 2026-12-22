# Connect apps

Connect Gmail, Slack, Notion, GitHub and other apps so bots can read and act in them for you.

## Connect from chat

The easiest way is to ask: "connect my Google Calendar". The bot posts a card in the chat; choose
**Connect** or **Sign in** and finish signing in with the app.

## Connect from Integrations

On web and desktop, choose **Connect apps** at the bottom of the sidebar to open **Integrations**.
Search or browse **Apps** by category. For a catalog app such as Gmail, choose **Add**.

Once an app is connected, every bot in the [space](./spaces.md) can use it. You don't set it up per
bot. Choose **Added** to open the app's details, then **Add another** to connect another account.
To rename an account, edit its label and press Enter. Choose **Remove** next to an account to
disconnect only that account, or **Uninstall** to remove the whole app.

> [!NOTE]
> The app catalog depends on your server. A self-hosted server shows it only when the operator has
> configured an app catalog. See [Self-hosting](./self-host.md). Custom sources, below, work on any
> server.

## Use your phone's calendar and reminders

In the mobile app, open a private text chat with a bot and ask what's on your phone's calendar or
ask to add an event. Keep that chat open and the app in the foreground while the bot works.
Calendar events work on iOS and Android. On iOS, you can also ask the bot to read, add, or complete
reminders. You don't need to connect a calendar account in **Integrations** to use your phone's
calendar.

If your phone asks for Calendar or Reminders access, allow it only if you want to use the feature.
Review any approval request in chat, and check the calendar or reminder list shown on your phone
before confirming the request there.

## Use your Mac's calendar

In the desktop app on a Mac, open a private text chat with a bot and ask what's on your calendar or
ask to add an event. It uses the calendars in the Mac's Calendar app, so you don't need to connect
an account. Keep the chat open while the bot works. The Mac asks before the bot reads a calendar or
adds an event, and shows which calendar it will use.

If you declined Calendar access, allow Rakazo under **Calendars** in System Settings → Privacy &
Security.

Reminders work the same way with the Mac's Reminders app: ask the bot to list, add or complete
reminders. The Mac asks before the bot reads a list, adds a reminder or completes one. If you
declined Reminders access, allow Rakazo under **Reminders** in the same settings.

You can also search and read unlocked notes, add a note, look up contacts, search and read Mail,
or open a draft for review. You send the draft yourself. For nearby places, you can share a
single approximate location. Each request needs your confirmation on the Mac.

## Use your Mac's Messages

In the desktop app on a Mac, a bot in a private text chat can read your recent iMessage and SMS
texts and send a text as you from the Mac's Messages app. This is your own Messages, not a
[bot's own number](./hosted-imessage-sms.md). It isn't available on iPhone, which doesn't let apps
read or send texts. Keep the chat open while the bot works.

The Mac asks before each read. Every send shows an approval card in chat, even in **Never ask**,
and then the Mac shows the exact text and who gets it before sending.

Turn on Rakazo under **Full Disk Access** in System Settings → Privacy & Security. Reading needs it,
and so does sending, since the Mac looks up who's in the chat before it asks you. The first send
also asks to let Rakazo control Messages; if you declined, allow it under **Automation**.

## Add your own tools

GitHub, Linear and Notion can connect directly from Integrations without a managed app catalog.
GitHub uses a personal access token and starts with read-only tools. Linear and Notion use browser
sign-in. To look beyond the built-in entries, search for an app and choose **Search public MCP directory**
to see public directory results alongside the other matches.

The **+** in **Integrations** adds tools that aren't in the catalog:

- **MCP server**: any remote MCP server at an HTTPS address. **Browse MCP servers** searches a public
  directory of them. A self-hosted server can also run local (stdio) MCP servers, which an admin
  adds; see [Tools and integrations](./self-host-integrations.md).
  To use one already set up on your own computer, see
  [MCP servers on your computer](#mcp-servers-on-your-computer).
- **OpenAPI** and **GraphQL**: point at an API's description and the bot can call it.
- **Executor**: a tool gateway you sign in to with your Executor account. For a self-hosted
  Executor, change the URL to its own `/mcp` address.
- **T3 Code**: connect your own T3 Code environment so bots can hand off coding tasks on your
  machine. Copy the `/mcp` address from **Use T3 Code in another app (MCP)** in T3 Code, paste it
  when connecting (from chat or the **+** menu), and set the access level to **Auto** on T3 Code's
  approval page (it defaults to **Read only**, which does not allow bots to start coding tasks).
  T3 Code approvals last 30 days and need **Reconnect OAuth** once expired. See
  [Tools and integrations](./self-host-integrations.md#connect-t3-code) for details and private
  network setup.
- **From GitHub**: install a plugin from its repository. See [Build a plugin](./build-a-plugin.md).

### MCP servers on your computer

In the [desktop app](./desktop-app.md), ask a bot in your own chat to connect an MCP server from your
computer. The app opens a prompt where you choose the config, such as a workspace's `.mcp.json`, or on a
Mac the folder it is in. It then shows each server's exact command, and nothing runs until you choose
**Allow**. This doesn't need **Let bots use this computer**, and the server you connect to can never
choose a command, file or variable.

- The config and its secrets stay on your computer. Rakazo's server sees the server's name, its tools,
  and what your bots send and receive when they use one. The prompt shows the variables set in
  the config's `env`, hiding ones named like a key, token or password and addresses that contain a
  password. Those hidden values, if six or more characters, are also removed from the tool list and
  answers.
- An approval covers your bots in that space. If the config or the command it finds changes, the
  server stops working until you approve it again. Changes inside the program itself are not checked.
- Tools use the same search, approval cards and Allow and Block rules as other MCP tools. A tool that
  doesn't declare itself read-only always counts as a change.
- They work only in your own chat with your own bots, while the desktop app is open and connected,
  never in groups or from routines, helpers or other people's messages.
- Each chat gets its own running server, so ids it hands out keep working between messages. It stops
  after 30 minutes without use, when the app disconnects, or when you remove it. The next call then
  tells the bot to look things up again instead of reusing an old id.
- Configs that use `${VARIABLES}` aren't supported; write the values in the config.

To remove one, open **Settings → Computers** in the desktop app and find it under **Your devices**.
Turning off **Allow personal MCP servers** for an organization, or limiting a space's tools, turns
these off too.

### Manage custom MCP servers

For a custom MCP server, choose how to authenticate and which spaces and bots can use it.
The current space is included when you add the server. Choose **Add server**, or **Save and sign in**
for OAuth. Credentials are encrypted and never sent to the model.

Open **Your apps** to change access. Choose **Manage MCP servers** there to test connections,
sign in again, or change server settings.

- **Multiple accounts**: open a personal remote MCP server's menu and choose **Add account** to
  connect more than one account (such as Personal and Work).
- **Per-tool permissions**: open a custom MCP server's **Tool permissions** to set each tool to
  **Default**, **Allow**, **Ask**, or **Block**.
- **Organization access** — On a server your organization owns, owners and admins can open
  **Tool permissions** and choose **Edit organization access**. Turn off **Allow all current and
  future tools**, select the tools members can use, and save. Selecting none blocks every tool.
  You can block all tools even when the server is offline or has no tools yet. Saved selections
  stay visible if the server returns only part of its list. New tools stay blocked until selected.
  This limit applies to the server’s named tools, including
  batch tools as a whole. Bot access and personal approval rules still apply.
- **Pre-registered OAuth**: if an MCP server or plugin doesn't support dynamic client registration,
  Rakazo prompts inline for your client credentials and shows the copyable Redirect URI upfront.

A tool call can take a few minutes; it stops after six minutes with no answer or progress
from the server.

A server you sign in to (OAuth, including Executor) keeps one session for you, which your runs
share. During one bot run, every call to a server added with a token or no authentication reuses
one session, so servers that keep state in the session (a paused step you confirm mid-run, for
example) see the same session until the run ends. Two runs never share such a session, and each
closes when its run ends or after about ten minutes without a call. A paused step can be resumed
only while the run continues in the same Rakazo instance, within that window and the server's own.
After ten idle minutes, or when the run continues on another instance, the next call opens a fresh
session.

Executor asks the bot to resume a step that needs approval; a pause is lost if Executor restarts.
To connect with an Executor access token instead of signing in, add it as an **MCP server** with a
bearer token, using a token for one organization.

## Apps in chat

Some MCP servers come with an app: a small interactive view of a tool's result, such as a chart,
map or board. When a bot uses one of those tools, the app shows in the chat above the bot's reply,
in the web, desktop and mobile apps.

Apps run sandboxed. An app sees only that tool call and its result, reaches only the sites its
server declares, and can't call tools or see your account. A link in an app asks before it opens,
and a message an app suggests goes into the message box for you to send.

## Choose which bots use what

Ask your bot to connect an app by name or give it a remote MCP server URL. The bot shows a
connection card in chat. Review the server address before granting access.

Choose **Connect** to give that bot access in the current space. Sign in if prompted. To share
the server with other bots or spaces later, open **Your apps**.

## Available in

If you have more than one [space](./spaces.md), each skill, MCP server and plugin you add has an
**Available in** choice: **All spaces**, including spaces you create later, or only the spaces you
pick. App connections stay in the space you connected them in.

## APIs without an integration

For a service with only an API key or a website login, ask the bot to save it. See
[Reusable credentials](./bot-secrets.md).

## Organization policies

Owners and admins can restrict connections in **Settings → Organization → Policies**.
The restrictions apply to all of the organization's spaces, including private ones.
Space owners can further limit available tools but cannot override the organization.

- Turn off **Allow personal MCP servers** to use only servers shared by the organization.
  This also blocks personal MCP presets and connectors bundled with personal plugins.
- Turn off **Allow personal plugins** to block personal plugin skills and connectors.
- Turn off **Allow custom API connections** to block custom OpenAPI and GraphQL tools.

Previously connected tools remain saved for other organizations. These controls apply to
Rakazo integrations. Use separate network controls for web access and commands on computers.

## Organization inventory

Owners and admins can open **Settings → Organization → Integrations** to see how many
members have saved connections and how many connections the organization shares.
The inventory uses the last saved status without contacting providers. A provider-side
revocation appears when the saved connection is updated. Pausing a Space keeps its saved
connections in the inventory.

Each person counts once per row. **Other apps** groups unrecognized providers without
showing private names. **MCP servers** includes enabled personal servers and installed MCP
sources only when their current Space belongs to the organization where they were created.
Plugin connectors count for the organization where a current member enabled them, even if
the account-wide plugin lives in another organization. Older servers and sources with no recorded
origin are omitted. Moving a server to another organization does not expose it there. Shared
servers are counted separately.
