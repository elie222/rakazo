# Mobile builds and store releases

Rakazo's public repository does not contain production App Store Connect,
Google Play, Apple team, or private EAS submission identifiers. Those values
belong in the release operator's private configuration.

Self-hosters normally do not need to publish their own mobile app: the Rakazo
client can select a compatible server from the sign-in screen. If you distribute
your own branded build, use your own Expo and store accounts.

## Configure a build

1. Link `apps/mobile` to an Expo project owned by your account.
2. Choose unique iOS and Android application identifiers.
3. Configure `EXPO_PUBLIC_API_URL` in each EAS build environment you use
   (`production` and `preview`), and keep it set for both `expo prebuild` and
   local Xcode iOS device Release builds. Physical-device builds require an
   explicit non-loopback `https://` URL.
4. Keep store application IDs, team IDs, signing credentials, API keys, and
   review-account credentials out of Git. To override upstream's iOS and Expo
   identifiers at build time without editing `apps/mobile/app.json`, set:
   - `RAKAZO_IOS_BUNDLE_ID`: your iOS bundle identifier. App extensions and the
     share extension's App Group (`group.<bundle identifier>`) follow it. When
     this differs from `app.json`'s bundle identifier and
     `RAKAZO_EXPO_PROJECT_ID` is unset, upstream's Expo project ID, owner, and
     OTA updates are detached so the build cannot pull upstream bundles.
   - `RAKAZO_APPLE_TEAM_ID`: your 10-character Apple Developer Team ID
     (`ios.appleTeamId`).
   - `RAKAZO_EXPO_PROJECT_ID`: your Expo project ID for push tokens and OTA
     updates (`extra.eas.projectId` and `updates.url`).
   - `RAKAZO_EXPO_OWNER`: optional Expo account or organization slug (`owner`).
     When omitted alongside `RAKAZO_EXPO_PROJECT_ID`, upstream's `owner` is
     removed so EAS resolves ownership from the project ID.

   Keep these variables set for both `expo prebuild` and the native Xcode/EAS
   build (or in a local untracked `.env`), because `expo-constants` evaluates
   `app.config.ts` again during the native build phase.
5. Before a native iOS or Android build, run
   `pnpm --filter @rakazo/mobile exec expo install --check`. Attachment pickers
   and other Expo native modules must match the SDK. Use
   `pnpm exec expo install --fix` from `apps/mobile` if that check fails.

From `apps/mobile`:

```sh
eas project:init
eas env:create --environment production --name EXPO_PUBLIC_API_URL --value https://app.example.com --visibility plaintext
eas env:create --environment preview --name EXPO_PUBLIC_API_URL --value https://app.example.com --visibility plaintext
eas build --platform ios --profile production
eas submit --platform ios --profile production --latest
```

EAS can prompt for store identity interactively. For automated submission, add
the required identifiers through a private CI configuration or a short-lived
local change that is never committed.

Before submission, verify the production API, account deletion, sign-in,
notifications, store privacy answers, age rating, screenshots, support page,
and review account on a physical device.

## Release

Bump `expo.version` in `apps/mobile/app.json` when native code changes (see
Over-the-air updates below), then run the `release-mobile` workflow from `main`
with the App Store "What's New" text. It builds iOS on EAS, uploads it to App
Store Connect, puts the build on that App Store version with the notes, and
submits it for review; Apple releases it once approved. The same run submits a
production Android App Bundle to Google Play for review and publishes the
Android APK below. The stores review independently, so publication times differ.

It needs these repository secrets:

- `EXPO_TOKEN`: an Expo access token for the project.
- `ASC_APP_ID`: the app's Apple ID, shown under App Information in App Store
  Connect.
- `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_PRIVATE_KEY`: an App Store Connect API
  key with the App Manager role, from Users and Access > Integrations. The
  private key is the contents of the downloaded `.p8` file.

Re-running it for a version that is already in review leaves that submission
alone.

If the iOS upload succeeded but App Review submission failed, run `release-mobile`
with `ios_build_id` set to that finished EAS build's ID and the release notes.
This retries only App Review: it skips both Android jobs, the iOS build, and the
upload. The workflow verifies that the reused build belongs to this app and was
built with the production iOS profile. Review failures include Apple's associated
validation errors so missing metadata can be corrected before retrying.

## Google Play

Run `release-google-play` from `main` for an Android-only store release, or
`release-mobile` for both stores. The production EAS profile increments the
Android version code automatically and retains the production update channel
and managed upload key. The workflow checks native dependency compatibility,
builds an AAB, and requires its R8 report to show at least 25% optimization,
obfuscation, and shrinking, with a crash deobfuscation mapping included.

Configure a Google service account with access to publish this app in Play
Console, then assign its key under Android submissions in `eas credentials`.
EAS stores the key; do not commit it or add it to `eas.json`. The workflow uses
the existing `EXPO_TOKEN` secret to build and submit non-interactively. The
`GOOGLE_SERVICES_JSON` production file variable is also required for push.

The submit profile targets production with a completed rollout and sends the
changes for review. Submission success means Google accepted the upload, not
that it approved or published the app. Check Publishing overview and Production
in Play Console after submission, and inspect the new bundle's optimization
scores once processed. Managed publishing can delay release after approval.

## Android APK

Android users should install [Rakazo from Google Play](https://play.google.com/store/apps/details?id=com.rakazo.app).
For manual installation, an APK remains available.
`release-mobile` publishes it, or run the `release-android-apk` workflow from
`main` on its own. It builds the `android-apk` EAS profile, signed with the
project's managed keystore, and replaces the rolling `android` GitHub release,
so the download link stays the same:

```text
https://github.com/elie222/rakazo/releases/download/android/rakazo.apk
```

The APK uses the production update channel, so JavaScript changes reach it
through the over-the-air updates below without a new APK. A Google Play install
is signed with Play's key, so switching from the APK to Play means uninstalling
the APK first.

## Android push

For Android push notifications, create a Firebase project and register the app's
Android package. Download `google-services.json` and, from `apps/mobile`, store
it as an EAS file environment variable:

```sh
eas env:set production --name GOOGLE_SERVICES_JSON --type file --value ./google-services.json --visibility secret
```

Keep the file and credentials out of Git. Upload an FCM V1 service account key
with `eas credentials` under Android > Google Service Account > FCM V1. Then
rebuild the APK: Firebase configuration is native, so an OTA update cannot add
it to an existing binary. Builds without the variable remain supported.

## Over-the-air updates

Production and preview builds include `expo-updates` and use the corresponding
EAS Update channel. The runtime version follows the public app version, so bump
`expo.version` whenever native code, config plugins, permissions, or native
dependencies change, then create and submit new store builds.

After the full GitHub Actions test suite passes on `main`, CI publishes a
production OTA update when the revision only changes the mobile JavaScript,
TypeScript, or bundled CSS. CI deliberately skips OTA publishing when native
configuration, modules, dependencies, assets, or the update workflow changed.
The repository needs an `EXPO_TOKEN` Actions secret with access to the linked
Expo project.

To publish a compatible update manually from `apps/mobile`:

```sh
eas update --platform all --channel production --environment production --message "Short description"
```

### Update signing

Builds verify update signatures once `apps/mobile/certs/certificate.pem` is
committed; without it, updates stay unsigned. EAS Update code signing requires
an Expo Production or Enterprise plan (or a self-hosted `expo-updates` server)
— committing the certificate on a lower EAS plan will break OTA publishing
because builds carrying the certificate reject unsigned updates. To turn signing
on, from `apps/mobile`:

1. Run `npx expo-updates codesigning:generate --key-output-directory ~/rakazo-update-keys --certificate-output-directory certs --certificate-validity-duration-years 10 --certificate-common-name "Rakazo updates"`.
   Keep the key directory outside the repository.
2. Store `private-key.pem` as the `EXPO_UPDATES_SIGNING_KEY` Actions secret and
   in a password manager or other safe offline place. Losing it means shipping
   new store builds with a new certificate.
3. Commit only `certs/certificate.pem`, then bump `expo.version` and ship new
   store builds. CI refuses to publish updates while the certificate is
   committed and the secret is missing.

Only builds made after the certificate is committed check signatures. Older
installs keep accepting unsigned updates until they update from the store. To
publish signed updates by hand, add `--private-key-path <path to private-key.pem>`
to `eas update`.

Installed release builds download a compatible update in the background on
launch and apply it after the next restart. Builds created before
`expo-updates` was configured cannot receive OTA updates and must be replaced
with a new iOS and Android build once.
