<!-- exact:begin (exact new writes this block; bun exact.mjs update rewrites it) -->
# rakazo-exact: an Exact app

Run `bun exact.mjs --help` first to create `.exact/checkout`; set `EXACT=<checkout>` if needed.

`app.contract` is the view, `app.ts` the data module, `app.test.contract` the tests, `app.json`
the manifest: set `app.name` and `app.id` before building. The app uses Exact at
`.exact/checkout` by path (`EXACT` overrides it).

Start from the nearest pattern: `bun exact.mjs
pattern` lists them and `pattern <name>` writes one, tested. .exact/checkout/docs/start-here-site.md (a site) or
.exact/checkout/docs/start-here.md is the only required reading. `bun exact.mjs contract vocab <name>` answers a
name (none: the card); `bun exact.mjs docs <heading words>` a guide's
section. Run `bun exact.mjs verify` when the features work, and `verify ios|android` at the end for a
phone app. When an iPhone app is ready to try, run `bun exact.mjs share` and send its link;
repeat for each change the person should see. `bun exact.mjs help` lists the verbs, including
app.json's `"commands"`.
To look at your changes in the native app, keep `bun exact.mjs dev --ios` (or `--android`, `--mac`)
running: a saved Contract or TypeScript change reloads the running app in place, in seconds, keeping
its state where it can. Its first run takes a few minutes. Rebuild with that platform's `--run` only
when native code changed.
`bun exact.mjs update` refreshes files. Native verbs (`ios`, `mac`, `linux`, `android`, `windows`)
name their platform in app.json on first use and build in a generated workspace;
`update --without <platform>` stops shipping it.
`bun .exact/checkout/scripts/exact.mjs setup --check` names what a native build lacks (`--platform ios --device` for a phone's: `share`, `ios --device`).

Generated, so don't edit: `exact.mjs` and this block.

## Feedback (required)

When a doc was wrong or missing, a workaround was needed, something took several tries or a
command confused you, record it: `bun exact.mjs feedback note "<what happened>"`. It attaches
exact2's commit and the last exit code, never output or code. `bun exact.mjs feedback status` says
whether notes are sent and whether to keep a diary; under `never`, skip all of this.
<!-- exact:end -->

## This app

This is Rakazo Exact, the alpha client built with Exact, for macOS, iOS and web. Keep alpha setup in this folder and use
the shared Rakazo API. Use the Exact revision documented in `README.md` for verification. When
updating that revision, verify the three supported hosts before changing the documented pin.
Only distribute a build or submit feedback to Exact when the user asks.

Read `README.md` for the layout and its rules, and follow them: screens in `src/<feature>/`, their
shapes beside them, their data in `logic/<feature>/`, shared controls in `src/ui/`, and
`app.contract` as the navigation shell. Reuse `@rakazo/contracts` types and the `@rakazo/core`
entries rather than restating server shapes or shared behaviour, and run `bun run shared` after
changing either package. Tests use fixture answers only, so they pass with no server running.

## What building this taught us

Setup:

- Exact runs from a checkout (`EXACT=<path>`), with Bun 1.4.2 and the Apple Silicon Rust toolchain. `EXACT_IDENTITY=-` signs the Mac build ad hoc.
- `bun run shared` first, and again after changing `packages/contracts` or `packages/core`: `shared/` is generated and not committed. `bun run tokens` regenerates `app.forma`.
- `tools/dev-backend.sh [port]` is a throwaway API with scripted bots and a demo account. `.env.local` holds `RAKAZO_API_URL`. The web build is trusted by it only on port 8765 (`bun exact.mjs agent web --port 8765 …`). `tools/dev-backend.sh --connectors [port] [postgres-port] [container]` adds offline app connectors, so Connect apps has a catalog.
- An Exact package (`@exact/in-app-browser`) is not a `package.json` dependency: `exact add` writes a `file:` path into the checkout, which fails every install where no checkout exists. Name it in `tools/link-packages.mjs` instead; `bun run shared` links it into `node_modules`.

The loop:

- `bun exact.mjs contract build app.contract` compiles the screens and type-checks `logic/`. Fix every error it names; it reports many at once.
- `bun exact.mjs test web|macos|ios` runs every `tests/*.test.contract`, one file per feature; name files to run only those (`bun exact.mjs test web tests/chat.test.contract`). Exact stops with ENOBUFS on a file that compiles past 1 MiB (about 130 tests), so add a feature’s tests to a new file rather than one big one. `bun exact.mjs agent <host> --storage <name> "<op>" …` drives the app by hand: `clock data` waits for requests, `clock settle` for transitions, `tree` lists test ids, `logs` shows requests and refusals, `screenshot <png>` captures. On macOS add `--chrome platform` and `screenshot <png> window` for the real window.
- `bun exact.mjs contract vocab <name>` answers a tag, attribute or recipe. `.exact/checkout/docs/` has the guides.
- A simulator keeps the asset catalog it first read for an app id until its `splashboardd` restarts, through uninstalls. So a launch image added to `app.json` launches as a flat colour on a simulator that ran an older build, even though the bundle is right. Before judging the launch screen, run `kill -9 $(pgrep -f usr/libexec/splashboardd)` (it restarts by itself) and reinstall. A snapshot of about 2 KB in the app container's `Library/SplashBoard` is a flat colour.

Contract rules that cost time:

- `routes` and everything that writes `nav` live in the root component of `app.contract`. The navigation root (`main navigationKey=…`) is the view's first element.
- A component may declare `resource`, `mutation` and `task` only where it is used under an `if` arm or as a route, never under a `for` over data.
- Two resources must not read each other: the web build throws at run time. Break the cycle in the data module.
- An action prop is `name: action`. An action cannot share a name with a function (`back`, `open`, `push`).
- A grouped list (`appearance="auto"`) holds `section`s; a custom list is `appearance="none"`. A virtualized list takes no margin.
- Icons come from `iconRoles` in `packages/ui-tokens/src/icons.ts`: a role Exact has a symbol for names it (`symbol:add`), and one it lacks is a component `bun run tokens` writes into `src/ui/icons.contract` from the web's Lucide icon (`PlugIcon`). Add a role there before using a new icon. Forma's `icons` block does not fit Lucide: it tints only filled template SVGs, and Lucide's are strokes.
- Sizes are tokens too: `border-radius="radius.card"`, `min-height="control.xl"`, `min-height="row.default"`, and `radius.full` for a pill or circle. `pnpm checks` fails on a literal radius, control height, colour or symbol a token covers.
- Colours are tokens from `app.forma`, or platform roles. A literal colour is warned.
- A `:hover` or `:active` row takes a literal value, not a computed one.
- Padding on a box that shrinks to its text mis-measures on iOS at non-default text sizes. Put the inset on the text as `margin`.
- A native launch draws each resource's kept answer in its first frame, then asks every source again once the data module loads, so `pending` turns true for a moment. Gate a loading view on the placeholder (`pending(session) and not session.signedIn`), never on `pending` alone, or the saved screen is torn down and rebuilt. Keep the network out of the sources the first screen waits on: `session` answers from the kept token, and `checkSession` asks the server afterwards.
- The window shows only once everything its first tree mounts is built, and `change` tasks whose gate the kept answers open run before it too. So a launch from kept answers starts with a light picture: the window's panes wait for `page.presented`, and so does reopening the last chat.
- A task whose action refreshes what its own gate or key reads is refused (`analyze-change-cycle`). To fetch what a resource lists and then show it, chain resources one way: the list, the fetch that takes the list, and the view that takes the fetch's count.
- A row of a virtualized list must not search another list (`lower-row-lookup`): join in the data module and give the row the field.
- A `table` has no `border-collapse`: use `border-spacing=0` and a border on each cell.

Data module rules:

- `grants` is a literal array joined with `"\n"`. Every kept name needs a `secret.keep` line.
- No `setInterval`, `WebSocket` or `EventSource`. A live stream is `fetch(url, { exactStream })` returned as a resource's answer. An `overlay` may not read the clock.
- A source answers a shape exactly: every field, no extras. The build types each source from its shape (`Sources`, `Result<"name">`) and fails on any difference, so shapes are written by hand and need no generator. Keep that check: never answer through a cast (`as never`) without first typing the value as its `Result`.
- An `image` takes a public address as it is (an app's logo). A picture the server gives only to a signed-in request (a chat's artifact) is shown from a file: write its bytes under `app:/cache` (`fs.write`) and give `image` the path. A picked file is read from `app:/tmp/picked` (`fs.read`). A native request holds 4 MiB.
- Tests answer requests with `answer fetch "<url prefix>" with <status> <json>`. Streams have no fixture, so code must work when a stream fails to open.
- The app holds one `notifications/subscribe` stream (`inboxSignals`). Its answer counts each signal kind a screen reads on (`seq` for the roster, `integrations`); to re-read on another kind, add a count to `Signals` and pass it to the screen as its resource's `with`. Never open a second stream.
- An opened browser is a held ticket under the driver: answer it with `tap "@browser" opened`, then move the clock (`clock +2000`) to fire the task that asks whether the sign-in finished.

Layout:

- A window at least 720 points wide shows panes side by side from one route (`Sidebar`, `ThreadPane`, `RightPanel`), with the chat picked held in state. A phone or a narrow window uses routes (`ChatList`, `ThreadScreen`) under the platform's bars.
- A pane draws under the Mac title bar only inside the root route, which is why the window layout is not the built-in split view.
- `"display_override": ["window-controls-overlay"]` in `app.json` gives the Mac window a tall title row the page draws in: `env(titlebar-area-height, 52px)` is its height, `env(titlebar-area-x, 12px)` clears the window's controls, and a button in it takes its click (without the override the title bar takes it). Empty ground there drags the window.
- Drive the window layout with `--size 1280x800`, not a `resize` op: a launch at the default size shows the phone layout first, and the toolbar its header brings stays over the panes.

Windows:

- A `link` with `aria-keyshortcuts="Meta+,"` is the Mac's Settings menu item, and with `target="settings"` its click opens the Settings window too. That window runs the whole root at `/settings`, with `exactPage().name` of `settings`.
- A named window opens at the app window's size. `setBounds` in an `after(300, …)` task sizes it; run sooner, the host drops it while it places the window. `WindowPlacement` in `src/settings/` centres the Settings window on its display, read with `@exact/window-management`.
- A route with `navigationBar="none"` in a named window gets a bare title bar: no title and no back and forward pair. The Settings window draws its own pane title.
- A Mac sheet (`navigationPresentation="modal"`) is as large as its route's `width` and `height`, and shrinks to its content without them. A narrow Mac window measures only its list column as the viewport (200 points), so size a sheet in points with `sheetSide` (`src/ui/sheet.contract`), never in `vw`.
- An `alertdialog` with no `text` message draws on the Mac as a small untitled menu. Give it a message.
- A prominent `buttonStyle` takes the accent, which is white in dark, under a white label on iOS (`forma-contrast`). Draw the primary action with `SettingsButton` or `PrimaryButton`.
- Windows share kept state, not resources. What one window changes reaches another through the server's signal, or through a `persist` state a resource reads `with`.
- A test opens settings with `type "home" "/settings"`: tapping the link opens a second window on the Mac, which a test cannot follow.
