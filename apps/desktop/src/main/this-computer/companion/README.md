# Local Mac host for native clients

The native macOS shell owns a single child for the lifetime of a local server.
Only offer this option on Apple silicon running macOS 26 or later. Keep the
existing remote-server path available. Starting the local server can download
the pinned runtime and images. Ask the user to choose local hosting first.

## Package

1. Use the same trusted release input as Electron. Put the matching Mac arm64
   `server-bundle.json` from the release pipeline in `apps/desktop/build/`.
   It names the HTTPS archive and its size and SHA-256.
2. At repository root run `node apps/desktop/scripts/build-native-host.mjs`.
   Copy the entire resulting `apps/desktop/build/native-host/` directory,
   including `stack/.env.images.example`, to the native app's
   `Contents/Resources/native-host/`.
3. Bundle the signed arm64 Node 24 executable and required runtime libraries.
   Put the executable at `Contents/MacOS/rakazo-node`. Sign the nested binaries
   with the app's hardened runtime settings and seal the resources when signing
   the outer bundle. A release without all these resources must hide hosting.

## Launch

Use Blood's native process API or an Exact **macOS host** bridge. Resolve paths
from the signed app bundle. Launch the executable with exactly one argument,
the absolute path to `Contents/Resources/native-host/host.cjs`. Use a fixed
working directory, private stdin and stdout pipes, discarded stderr and a clean
environment. Allow only the OS temporary directory if needed. Never use a shell,
pass credentials in arguments, or expose the pipe to web content.

Write a single UTF-8 JSON object followed by LF for each request. Keep stdin open
while hosting. Frames are limited to 16 KiB. Use increasing positive integer IDs,
and wait for each answer unless stopping. Invalid input ends the session.

- Send `{"id":1,"command":"start"}`. A successful reply looks like
  `{"id":1,"status":"ready","origin":"http://127.0.0.1:45173","registrationOpen":true}`.
  Use the returned numeric loopback origin for this session only. The port can
  change. Keep the existing sign-in flow and clear any prior server session.
- Only after explicit account creation and when registration is open, serialize
  a `signup` request with `id`, `command`, `name`, `email` and `password`.
  Do not log either stream. Handle `registered` by asking the user to sign in,
  and `verify-email` by waiting for verification. The companion never returns
  a cookie, token or raw service output.
- Send `{"id":3,"command":"stop"}` to interrupt startup or end the session.
  Wait for `stopped` and child exit before relaunching. EOF also stops the
  owned services. Treat a broken pipe as loss of the managed connection.
- `unavailable`, `busy` and `failed` are unsuccessful requests. Offer retry
  or a server switch. Do not assume privilege over a separately running host.

The helper uses Electron's existing managed stack directory and saved network
settings. Docker migration requires Electron. No computer-control bridge is
enabled by the companion.
