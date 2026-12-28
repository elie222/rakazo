# Dependency patches

`pnpm patch` overrides wired through `patches:` in `pnpm-workspace.yaml`. Each
one exists because the locked release ships a bug this repository hits; each
entry says when the patch can go. The updater and sandbox-supervisor Dockerfiles
copy this folder next to the lockfile, so a patch applies in production images
too — removing one means editing `pnpm-workspace.yaml` and the lockfile
(`pnpm patch-remove <pkg>`).

## `dockerode@5.0.1.patch`

Docker builds: a BuildKit session was closed only when a build ended cleanly, so
every rejected or aborted build leaked a socket connection, and the session
request ignored the caller's abort signal, so an unanswered session held the
build forever. The patch closes the session when the build stream closes or the
build fails immediately, and passes the abort signal through. Drop once an
upgrade fixes the same leak upstream — check a failing build actually releases
its connection.

Introduced in #2703.

## `expo-audio@58.0.12.patch`

On iOS, switching to playback with mixing enabled preserves the previous
call’s voice chat mode. Reset that mode when entering playback and keep the
requested options. Drop once expo-audio restores default mode itself. Verify
by switching from voice chat to mixed playback and checking the session mode.

## `expo-speech@58.0.4.patch`

Mobile speech: `Speech.speak` started the native call and dropped its promise,
so a voice iOS could not load (or text over the length limit) rejected with
nothing listening. The app saw an unhandled rejection, and read-aloud waiting
for `onDone` or `onError` never finished. The patch passes that rejection to the
utterance's `onError` and clears its callbacks. Drop once expo-speech reports a
rejected `speak` through `onError` itself — check a speak with an unknown voice
identifier calls `onError`.

On Android, the voice list includes voices whose data was never downloaded and
does not say which. The patch adds `installed` to each voice. It changes Kotlin,
so `apps/mobile/package.json` builds expo-speech from source instead of using
its prebuilt AAR. Drop both once expo-speech reports whether a voice is installed.

## `expo-sharing@58.0.23.patch`

Mobile share picker: dismissing the sheet cleared every staged file in the app
group, including ones Rakazo had already imported or was still reading. The app
releases each staged file itself once it has imported or discarded it, so the
blanket `removeAll()` deleted files another share still needed — the next share
opened empty or with a half-spent payload. The patch leaves the individual
cleanup in place and stops the module from clearing the whole payload on
dismiss. Drop when expo-sharing offers the per-file cleanup the app already does,
or stops clearing the app group when its sheet closes — re-verify by sharing a
file, dismissing the sheet, then sharing a second file.

Introduced in #6635.

## `fflate@0.8.3.patch`

Streaming `Deflate` (which `ZipDeflate` uses for account exports): on the first
push the match finder could reach into the empty, zero-filled part of its
window and emit distances pointing before the start of the data, producing
archives that unzip as "invalid distance". Applies upstream 101arrowz/fflate#261
(issues #260/#282), unreleased at 0.8.3; only the compressor's state changes,
decompression is untouched. Drop once fflate ships the fix — re-verify an
export containing a file that starts with zero bytes.

Introduced in #3694, which also carries the regression test.

## `react-native-enriched-markdown@1.2.0.patch`

On iOS and Android, tables size each column independently, so even two
columns can overflow a message. Spread spare width across compact tables.
For wider tables, keep narrow columns at their content width
and split the remaining space between wider ones, allowing scrolling
when wrapping would leave less than 76 points per wide column. Drop when both
native measurement and drawing fit columns to the available width upstream.

On Android, wide code blocks and tables reserve the first motion events to
distinguish sideways drags from vertical chat scrolling. Once a block takes
a horizontal drag, it cancels the chat’s swipe-to-reply gesture. The viewports
start at the physical left, and table layout preserves the user's scroll
position where it still fits. A code block's header buttons (copy, wrap) claim
their touch as checkboxes do, so the chat message's Pressable can't cancel the
tap. Drop when an upstream release handles these behaviors in a vertical chat
list inside a Pressable (#6368, #6369, #8404, #9167).

On iOS, text is measured at the unrounded width Yoga offers, but the frame it
lands in is rounded to whole pixels and can be a pixel narrower. A line that
only just fit then wraps once more, and the reply loses its last line (#7319).
The patch wraps measured text at the width rounded down to the pixel grid.
Drop on an upgrade whose shadow node takes the size the view laid out (1.3.0
does): check a long mixed CJK reply at several text sizes keeps its last line.

On iOS, `linkContextMenuItems` opens a link's menu only on a long press, only in
selectable text, and titles it with the link's words. Chat text is not selectable,
and a phone number's menu must show the number itself. The patch presents the menu
in text that is not selectable, opens it on a tap too (iOS 17.4 and later), and lets
an entry carry its own title. Drop when an upstream release does all three.

## `@expo__ui@58.1.1.patch`

SwiftUI bottom sheets request horizontal bars on the iPhone Duo outer display.
Drop when Expo UI exposes the vertical bar behavior on the presented sheet
content.

## `@daytona__sdk@0.231.0.patch`

Tar 8 creates archives as Web streams. Convert the stream to a Node readable
for object-storage uploads. Drop when the SDK version supports tar 8.

## `node-gyp@12.4.0.patch`

Tar 8 extracts from an input or a file. Save the downloaded headers to a temporary
file while calculating their checksum, extract the file, and remove it before
installing the headers. Drop when node-gyp supports tar 8.

## `zod@4.6.7.patch`

MCP tool arguments: `z.fromJSONSchema` compiled `pattern` and `patternProperties`
without the `u` flag, so `\p{L}` or an emoji class meant literal characters and
valid arguments for a Zod-based server's tool were refused. The patch compiles
each pattern with `u`, as JSON Schema specifies, and falls back to no flags for
sources only valid without it (`[\w-.]`). Upstream colinhacks/zod#6751. Drop once
Zod compiles Unicode patterns itself — check that a `^\p{L}+$` pattern accepts
`José`.

## `domutils@4.1.2.patch`

`domutils` 4 dropped the `domhandler` node-type guard re-exports (`isTag`,
`isText`, `isComment`, `isCDATA`, `isDirective`, `isDocument`, `hasChildren`).
Transitive consumers still on `css-select` 5 / `cheerio-select` 2 pass the
`domutils` namespace as a `css-select` adapter and call `adapter.isTag`. The
patch restores those re-exports from `domhandler`. Drop once all consumers
upgrade to `css-select` 6+ / `domutils` 4.
