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

## `expo-speech@58.0.4.patch`

Mobile speech: `Speech.speak` started the native call and dropped its promise,
so a voice iOS could not load (or text over the length limit) rejected with
nothing listening. The app saw an unhandled rejection, and read-aloud waiting
for `onDone` or `onError` never finished. The patch passes that rejection to the
utterance's `onError` and clears its callbacks. Drop once expo-speech reports a
rejected `speak` through `onError` itself — check a speak with an unknown voice
identifier calls `onError`.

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

On Android, wide code blocks and tables reserve the first motion events to
distinguish sideways drags from vertical chat scrolling. Their viewports
start at the physical left, and table layout preserves the user's scroll
position where it still fits. Drop when an upstream release handles both
behaviors in a vertical chat list (#6368, #6369).

## `react-native-screens@4.30.1.patch`

Native stack sheets request horizontal bars on iOS 27.1 so UIKit positions
them clear of the camera and status bar on the iPhone Duo outer display.
Drop when the native stack supports setting the sheet's vertical bar behavior.

## `@expo__ui@58.0.29.patch`

SwiftUI bottom sheets request the same horizontal bars on the iPhone Duo
outer display. Drop when Expo UI exposes the vertical bar behavior on the
presented sheet content.

## `@daytona__sdk@0.231.0.patch`

Tar 8 creates archives as Web streams. Convert the stream to a Node readable
for object-storage uploads. Drop when the SDK version supports tar 8.

## `node-gyp@12.4.0.patch`

Tar 8 extracts from an input or a file. Save the downloaded headers to a temporary
file while calculating their checksum, extract the file, and remove it before
installing the headers. Drop when node-gyp supports tar 8.
