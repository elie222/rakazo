# Rakazo on Exact

A Rakazo client written with [Exact](https://github.com/expo/exact): one source that builds a
native iOS app, a native macOS app and a web app. It talks to the same API as the other clients.

This is a first version. It covers the core: sign in to a server, the chats of a Space, a chat's
transcript kept current by the live event stream, sending a message, stopping a run, creating a
bot, connecting and disconnecting apps, switching Space and signing out. A transcript draws what
chats hold besides text: questions and approvals with their choices, the tools a bot used, a failed
run with its retry, pictures and files (and attaching them from the composer), each bot's name in a
group, and Markdown tables. Settings (account, appearance, Space, server) open in the
Mac's Settings window, a sheet on a phone and a dialog on the web, and a chat's title opens its bot's
settings: name, instructions, archive and delete.

## Layout

| Path | What lives there |
| --- | --- |
| `app.contract` | The root: routes, the session, and navigation. Exact requires routes in this file. |
| `src/` | Screens, written in Contract, one folder per feature (`auth`, `inbox`, `thread`, `panel`, `apps`, `settings`, `bots`) plus `ui` for shared parts and `shapes.contract` for the data shapes. |
| `app.ts` | The data module's entry. It only re-exports from `logic/`. |
| `logic/` | The data module, in TypeScript, with the same feature folders as `src/`. `api/` is the transport: RPC calls, auth routes and live streams. |
| `src/ui/` | The component library: `Avatar` (the drawn bot face), `RoundAction`, `PrimaryButton`, `SecondaryButton`, the outlined `TextField` with its `FieldLabel`, and in `settings.contract` the cards settings are built from (`SettingsSection`, `SettingsRow`, `SettingsInput`, `SettingsButton`). Screens compose these with the platform's own bars, sheets, lists and alerts. |
| `app.forma` | The colour tokens, generated from `@rakazo/ui-tokens` by `bun run tokens`. Screens name tokens (`background`, `card`, `muted-foreground`), never values. |
| `app.test.contract` | Tests. They run unchanged on every host against fixture answers, with no network. |
| `tools/` | Scripts for developing the app. Nothing the app reads at run time. |
| `shared/` | Generated, not committed. See below. |

A screen never calls the network. It declares what it reads (`resource`) and what it writes
(`mutation`), and a function of the same name in `logic/` answers.

## Shared code

The app uses the types of `@rakazo/contracts` and the live-thread reducers of `@rakazo/core`
(`@rakazo/core/live-thread`), so it folds thread events exactly as the other clients do, and reads
questions, tool work and failed runs with `@rakazo/core/thread-cards`. Bot
avatars and chat colours come from `@rakazo/core/avatar-art`, the same art the other clients draw.

Exact reads a package's types only from `.d.ts` files, and those packages export source.
`bun run shared` compiles what the app uses into `shared/`. Run it after changing either package.

## Run it

Exact has no packaged release yet. It runs from a checkout of its repository, with Bun 1.4.2 and
Rust. Clone it, run `bun scripts/exact.mjs setup` there once, then point this app at it:

```sh
export EXACT=/path/to/exact
bun run shared
tools/dev-backend.sh            # a throwaway API on port 3140 with scripted bots and a demo account
                                # (--connectors adds offline app connectors for Connect apps)
echo RAKAZO_API_URL=http://127.0.0.1:3140 > .env.local
bun exact.mjs ios --run         # the iOS Simulator
bun exact.mjs mac --run         # macOS. EXACT_IDENTITY=- signs ad hoc
bun exact.mjs web --port 8765   # the web. The dev backend trusts this port
bun exact.mjs test web          # or test macos, test ios
```

## Not here yet

Voice and calls, meetings, pages, push notifications, passkeys and single sign-on, billing,
translations, Android and Windows. In a transcript: cards that take a secret or a login, opening or
saving a file, and the richer cards (charts, apps, helpers) are not drawn. A file to send is at most
2.9 MB, since it travels inside one request and a native request holds 4 MiB.
