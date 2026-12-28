# Rakazo Exact (alpha)

Rakazo Exact is an alpha Rakazo client built with [Exact](https://github.com/expo/exact), Expo's
framework with a Rust engine. The screens are written in its Contract language and the data code in
TypeScript.
One source builds a native iOS app, a native macOS app and a web app. It talks to the same API as
the other clients.

On macOS, **Settings → Computers** lists paired phones and lets you disconnect them.
If the server allows pairing and has an HTTPS address your phone can reach, choose
**Copy pairing link**. Only paste the link on your own phone. It signs you in once and expires
in five minutes. **Disconnect all and cancel links** also invalidates unused links.

<img src="../../docs/screenshots/native/exact-phones.png" alt="Managing paired phones in Exact for Mac" width="360">

On iOS, choose **Pair with computer** on the sign-in screen, paste the pairing link from
the desktop app and check the server before signing in. Use an HTTPS server address.
Exact's network permissions block plain HTTP connections to another device.

<img src="../../docs/screenshots/native/exact-pairing.png" alt="Confirming a pairing server on iPhone" width="240">

In a bot chat, choose **Start side chat** next to the composer or from a message menu.
You can also send `/btw` followed by your question. Use the back arrow to return to the main
chat. A link under the original message reopens the conversation, including an unsent draft.

<img src="../../docs/screenshots/native/exact-side-chat.png" alt="A side conversation in Exact for Mac" width="640">

In **Lists**, choose **New list** to start with a title and notes or include a status field.
Use **Fields** to add a field, rename a choice or require a value. Existing field types stay fixed
so saved records keep their values. Search records by pressing Return or choosing **Search**.
When a list has a single-choice field, choose **Board** to group records by the saved board field
or the first single-choice field. Use a card’s picker to move it, or open the card to edit details.
Choose **Details** in list view to see the ten most recent activities, follow linked records across
lists and return to the original search.

<img src="../../docs/screenshots/native/exact-fields.png" alt="Editing a choice field in Exact for Mac" width="360">

This is a first version. It covers the core: sign in to a server (with email and a password or an emailed code, or a
sign-in provider the server lists, or create an account there, or ask for a password reset email),
a new account's welcome (the signup survey, a first model, then its first bot), opening invite,
invitation and credit code links, sharing an invite-a-friend link, the chats of a Space, a chat's
transcript kept current by the live event stream, sending a message (typing `@` names a bot, and each chat keeps its own unsent draft), stopping a run, creating a
bot (named, or from a template) or a group chat, connecting model providers and choosing the models each purpose runs, switching Space and signing out. Connect apps lists the catalog, what the person
added and the plugins they can install. An app's page renames, removes and adds accounts (for the
person or their organization) and sets Allow, Ask or Block for each of its tools. MCP servers are
added (by URL or a stdio command), edited, tested, signed in to and deleted; OpenAPI, GraphQL and
preset sources are added and removed; plugins are previewed, installed and their parts switched;
and the catalog is searched by domain or in the public MCP directory. Settings
list every Space and make a new private one (also from the add menu); a Space's own settings rename
it, invite people by email or link, add and remove members, leave it, choose which account settings
it customizes, and delete it. The Organization section renames the organization, invites people,
makes them admins or members, removes them, cancels invitations, deletes it, and makes a new one. The chat list shows pinned
chats, sections (which fold, and are made, renamed and deleted there), snoozed and archived chats
as the web's does. A chat's menu pins it, moves it to a section, marks it read or unread, snoozes,
duplicates, clears, archives or deletes it, and an iPhone row swipes to read, archive or pin;
an archived chat is restored or deleted from the list. On a window, Command-K opens the command menu (chats, pages, Spaces,
creating, settings and appearance) and the web app's keyboard shortcuts work, each on the Mac also
an item of its menu bar. A transcript draws what
chats hold besides text: questions and approvals with their choices, requests for a code, a key,
a login, a card or an address typed into the card, a tool's questions, the tools a bot used, a failed
run with its retry, pictures and files (and attaching them from the composer), each bot's name in a
group, Markdown tables, interactive charts and MCP app cards. Settings (account, models, general, approvals, vault, skills, memory, messaging, Spaces, organization, AI data sharing, Labs, server) open in the
Mac's Settings window, a sheet on a phone and a dialog on the web. On servers that offer billing,
Billing shows the organization's plan, balance and allowances and opens its billing portal or hosted
checkout. Account changes the name and
password, renames or deletes the account's passkeys, removes trusted sites and deletes the account.
General sets the appearance, bot style, language, timezone and the account's chat preferences. Skills lists your own and the built-in skills, and creates, edits, shares with
the organization and deletes them. Memory lists the notes the Space's bots share, each edited (a note
changed meanwhile asks whether to save this edit or take the latest) or deleted. Messaging links a bot to each chat app the server offers with a code, sets up workspaces, answers group and bot connection requests, and opens each team-chat room's settings: when its bot replies there, the room's instructions and how each automated sender is handled. Approvals sets how much bots ask
before acting, the rules that allow, ask about or block a tool, and the spending limit. Vault lists the logins, cards, contacts, API keys and variables bots can use, by kind and by search: each opens with its protected values shown after the person confirms it's them, its recent uses, Edit, which bots may use it, and Remove, and a password manager's CSV export is imported. A chat's title opens its bot's
settings: name and email address, model and thinking, its switches (notifications, own computer,
read aloud and its voice, check-ins, other bots), instructions and their history, how other bots
see it, its open work (added, completed, reopened) and its memory notes, export, clear conversation, archive and delete. A group chat's title opens its settings: rename it, change its members, or delete it. A bot's routines are listed beside its chat, where
each pauses, resumes or is deleted, and opens in the same editor as the web's: its name, instruction,
schedules and other triggers, model and thinking, Run now, Make a copy and its run history. A bot's or group's pages are listed in its settings (and beside a bot's chat on a window),
where each opens, is renamed, pinned, shared or deleted; a page card previews it in the chat and opens its latest version. A page
shows in a sandboxed frame that keeps what its reader typed. Its sharing is only you, people added
by email, or anyone with the link; its review takes comments on its sections, which are resolved,
turned into a revision the bot drafts, previewed and published. Account settings list the pages
shared with you. Artifacts, from Account settings or a bot's settings, lists the Space's files,
searched and filtered by bot, by who made them and by date; a file shows as a picture, a video, a
PDF, Markdown, text or HTML in a sandboxed frame, switches between its versions, and is copied,
saved (shared on a phone) or deleted. Activity also opens Lists to create lists, configure fields and manage records. With the corresponding
Labs enabled, its picker opens Dashboard to review pending and resolved requests in their chats,
Mail to search, archive, compose and reply, and Calendar to browse 30-day windows, create or edit events,
change status and confirm deletion. Use the browser for the month grid, source links,
mail labels and opening attachments. Mail drafts last for the current signed-in
window session. Review the sender, recipients and message before sending. A bot’s settings can submit a template for admin review or
stop sharing it. A run's alert shows as the system's notification unless its
chat is open in front, and opens that chat when tapped. The app's icon counts the unread chats of
every Space that are not snoozed. A `rakazo-exact://` link in the web's shape (`/app/<bot>`,
`/app/g/<group>`, `/app?settings=<section>`, each with an optional `space`) opens that chat or
settings pane.

Choose **App event** to use a connected account or **Space event** to subscribe to a topic. The editor preserves saved conditions and nested settings when you change other triggers.

![App and Space event triggers](../../docs/screenshots/native/exact-events-light.png)

![Exact showing the product availability trigger in a routine](../../docs/screenshots/native/exact-routine.png)

## Layout

| Path               | What lives there                                                                                                                                                                                                                                                                                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app.contract`     | The navigation shell: the routes, who is signed in, the chat list's data and the chat a window shows. Exact requires the routes, and everything that navigates, in this file.                                                                                                                                                                                    |
| `src/<feature>/`   | Screens, written in Contract, one folder per feature: `auth`, `inbox`, `commands`, `thread`, `panel`, `routines`, `apps`, `bots`, `groups`, `spaces`, `organizations`, `knowledge` (skills, memory, open work), `pages`, `files` (artifacts), `templates`, `models`, `settings`.                                                                                 |
| `src/ui/`          | The component library, one component per job: `avatar` (the drawn bot face), `buttons`, `fields`, `settings` (the cards settings are built from), `sheet` (a sheet's size), `table` (a Markdown table) and `icons` (generated: the icons Exact's symbols lack, drawn from Lucide). Screens compose these with the platform's own bars, sheets, lists and alerts. |
| `app.ts`           | The data module's entry. It only re-exports from `logic/`.                                                                                                                                                                                                                                                                                                       |
| `logic/<feature>/` | The data module, in TypeScript, with the same feature folders as `src/`. `api/` is the transport (RPC calls, auth routes, live streams) and `common/` holds what more than one feature uses.                                                                                                                                                                     |
| `app.forma`        | The colour, corner radius, control height and row height tokens, generated from `@rakazo/ui-tokens` by `bun run tokens`. Screens name tokens (`background`, `radius.card`, `control.sm`), never values.                                                                                                                                                          |
| `tests/`           | Tests, one `*.test.contract` file per feature. They run unchanged on every host against fixture answers, with no network.                                                                                                                                                                                                                                        |
| `tools/`           | Scripts for developing the app: `dev-backend.sh`, `sync-shared.mjs` and `link-packages.mjs` (`bun run shared`), `sync-tokens.mjs` (`bun run tokens`). Nothing the app reads at run time.                                                                                                                                                                         |
| `shared/`          | Generated, not committed. See below.                                                                                                                                                                                                                                                                                                                             |

## Rules

- A screen never calls the network. It declares what it reads (`resource`) and what it writes
  (`mutation`), and a source of the same name in `logic/<feature>/` answers.
- A shape one feature reads is in `src/<feature>/shapes.contract`. A shape more than one feature
  reads is in `src/shapes.contract`. A shape holds only fields a screen reads.
- `app.contract` keeps what outlives a screen: the session and the sign-in form, the chat list and
  its signal stream, the chat picked, the search both layouts share, and the writes that navigate
  when they finish. Everything else is state of the feature component that shows it.
- A control drawn in more than one feature is a component in `src/ui/`. Check there before drawing
  a button or a field inline.
- A source that reads is named for what it answers (`inbox`, `thread`, `keptPictures`); one that
  writes is a verb (`sendMessage`, `renameSpace`) and answers through `reply()`, so a refusal
  reaches the screen as `error` text. Every request goes through `rpc()`, `auth()` or
  `rpcStream()` in `logic/api/client.ts`.
- Server types come from `@rakazo/contracts` with `import type`, and a source's own answer from
  `Result<"name">`. Behaviour the other clients share comes from `@rakazo/core`, never a copy.

## Shared code

The app shares server address validation, a bot's email address names, which memory notes are empty or deletable, a group's member limits and default name, the Labs features, and types from `@rakazo/contracts` and the entries of
`@rakazo/core`, so it behaves as the other clients do: `live-thread` folds thread events, `thread-cards` reads questions (and what answers them), drafts,
helpers, app connections, bot-to-bot exchanges, tool work, files and how each is labelled and previewed, failed runs, what a message offers (copy, reply, reactions), who a reply names, a chat's preview line and the bots a message names, `avatar-art` draws bot avatars, group avatars and chat colours,
`app-catalog` orders the app catalog, tells what is connected and holds the server, plugin and source rules Connect apps shares, `routine-presets` holds the
routine schedule presets, drafts, copies and run history the web's editor uses, `search` keys, dedupes and previews the Space search's results, `bot-sections` groups the chat list into pinned
chats and sections, `chat-snooze` says when a snoozed chat wakes and offers the snooze presets,
`signup-policy` tells a sign-up that waits for its email to be confirmed, `ui-locale` names the app languages, `device-timezone` compares timezones, `password-policy` holds the password length limits, and `bot-model` with
`model-providers` tells what models a bot can switch to and how a picker groups them, `action-approval`
names approval rules and what each can switch to, `spending` reads and shows a spending limit, `room-settings` reads and changes a team-chat room's listening and automated senders, and
`organizations` says who may manage, delete or share with an organization and who an address typed into a
Space's invite belongs to, `bot-templates` names the apps a template works with, and
`open-work-list` says which of a bot's open work its settings show, and `page-viewer`,
`page-review` and `page-links` build a page's sandboxed document, read what it posts, say what
each review comment allows and which page card is a page's newest. The `model-*` entries of both
packages build the Models settings: connection forms, model settings, role lists, compatible-server
discovery, subscription sign-in and how connections are named. `vault` with the contracts'
`vault-items`, `vault-import` and `bot-secrets` tells which bots may use a vault item, what a save
sends and what an import adds. `agent-import-reader` reads an assistant's backup or export on this
device, `agent-import-selection` says what an import's review starts with, and `import-setup` what an
imported bot's checklist has done.

Exact reads a package's types only from `.d.ts` files, and those packages export source.
`bun run shared` compiles what the app uses into `shared/`. Run it after changing either package.
To share more of core, export it from one of those entries, or add an entry to
`tools/sync-shared.mjs`, `tools/shared.tsconfig.json` and `tsconfig.json`.

## Where Exact stands

`scripts/feature-map/feature-map.mjs` lists what a person can do in Rakazo, where web, mobile and Exact each have
it, and Exact's status. To print Exact's gaps, missing first, from the repository root:

```sh
pnpm --filter @rakazo/exact parity
```

The same command lists any web route, settings section or right panel, Expo route, or Exact route
or settings pane the map does not name yet, and any it names that is gone. It is a report: nothing
fails on it. Mark a feature `done` or `partial` only after reading the Exact screen that has it.

## Build a macOS alpha download

The `release-exact` workflow on `main` takes a version such as `0.1.0-alpha.1`. It builds
`Rakazo Exact.app` for Apple silicon, signs it with Developer ID, notarizes the app and disk
image, and drafts a separate GitHub prerelease. Publish the draft after testing the disk image
on a Mac. The installer keeps Rakazo Exact beside the standard Rakazo app and defaults to
Rakazo Cloud. The sign-in screen can also use a self-hosted Rakazo server.

The workflow uses the desktop release environment's Developer ID certificate and Apple
notarization credentials. The iOS and web alpha still use their own build and distribution paths.

## Run the macOS alpha

Use an Apple silicon Mac with Xcode, Rust and Bun 1.4.2. See the
[Exact prerequisites](https://github.com/expo/exact/blob/3e58ff7b77ab9af9619ffc8e4177615fccd1adbb/README.md#quick-start)
for the SDKs and toolchain. The local demo API also needs Docker and Rakazo's Node and pnpm
toolchain.

Set up Exact once. Use the tested revision below, since Exact is still changing quickly.

```sh
git clone --branch exact2-release https://github.com/expo/exact.git
cd exact
git checkout 3e58ff7b77ab9af9619ffc8e4177615fccd1adbb
bun scripts/exact.mjs setup
```

From the Rakazo repository root, start the demo API and leave it running:

```sh
pnpm install
pnpm db:generate
apps/exact/tools/dev-backend.sh --connectors
```

In a second terminal, from the Rakazo repository root:

```sh
cd apps/exact
export EXACT=/absolute/path/to/exact
bun run shared
printf '%s\n' 'RAKAZO_API_URL=http://127.0.0.1:3140' > .env.local
EXACT_IDENTITY=- bun exact.mjs mac --run
```

In the app, choose **Sign in with demo account**. The demo uses scripted bot replies and offline app
connectors, so you can try chat and Connect apps without a model key or third-party account.

## Run the other hosts

From `apps/exact`, with the same Exact checkout and demo API:

```sh
bun exact.mjs ios --run         # the iOS Simulator
bun exact.mjs web --port 8765   # the web. The dev backend trusts this port
bun exact.mjs test web          # or test macos, test ios
bun run build:web && bun run start  # build locally, then serve the static output
```

The Exact alpha builds with its own toolchain and is outside Rakazo's production build.

## Platform limits

- Exact builds for iOS, macOS and the web. Its interface is currently in English.
- Mac and iPhone can use the sign-in providers the server offers. The Exact browser build uses
  email sign-in. Native passkey sign-in and enrollment need an association between the app and
  the server’s domain.
- Foreground calls can ring while the relevant Space is open. This alpha has no credentials for
  delivery when the app is closed, so it cannot receive push notifications or ring in the background.
- Long page previews scroll in the chat on a desktop. On a touch screen, tap the preview to open it.
- Attachment selection follows the server’s size limit up to just under 12 MiB, the Exact file
  reader’s limit.

The feature map above tracks the remaining gaps by workflow.

### Optional local server on Mac

On Apple silicon with macOS 26 or later, a Mac build can include the same local
server as the desktop app. Build Exact first, then package a new copy using the
same signing identity. This requires the matching desktop release descriptor
in `apps/desktop/build/server-bundle.json` and the signed arm64 Node 24 release.

```sh
EXACT_IDENTITY=- bash tools/bundle-local-host.sh "/absolute/path/Rakazo Exact.app" "/absolute/output/Rakazo Exact.app"
```

Choose **Host on this Mac** on the sign-in screen and confirm **Start server**.
Sign out and choose **Stop server**, or quit Exact. An ordinary build without the companion
still connects to existing servers. For a fixture-only check, run
`bash tools/test-local-host.sh` and `bun exact.mjs test macos tests/local-host.test.contract`.

The same bundle includes desktop menu bar chat for the active Space. In **Settings
→ General → Menu bar chat**, hide the button or enable message previews. Previews
start off. Switching accounts or Spaces closes the previous panel and its connection.

### Point and Ask on Mac

In a private bot chat, select **Point and Ask** beside the composer and drag
over a region. Click the preview to review the selection, remove it, or send
it with your question. No image is uploaded until you send. Under **Settings
→ Point and Ask**, choose a keyboard shortcut, add a menu bar button, or turn
on local dictation when available. Both shortcuts use the open private chat.

This version shares one selected region per message. It does not stream the
screen or grant a bot access to click or type on this Mac.

![Review a screen region before sending](../../docs/screenshots/native/exact-region.png)
![Point and Ask on Mac](../../docs/screenshots/native/exact-region-settings.png)
