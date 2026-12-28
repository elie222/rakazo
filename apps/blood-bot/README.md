# Blood Bot

**Pre-alpha.** [Blood](https://blood-lang.org/) is itself in early pre-alpha. This experiment tests whether we can build a native Rakazo client in Blood. Use a disposable account.

The macOS app uses Blood’s native UI and Metal. It talks to the same Rakazo API as the other clients. You can create bots, chat, connect apps and take control of a bot’s remote computer.

Open a helper in chat to see its task, progress and report. **Stop helper** stops that background task while the chat keeps running.

![A running helper in Blood](../../docs/screenshots/native/blood-helper.png)

Press **⌘K** to search chats, actions, Spaces and settings. The account menu opens Lists, Artifacts and archived chats, plus Dashboard, Mail and Calendar when enabled in Labs. Hover over a chat for its menu. Click a message to reply, copy, pin or react.

![Blood Bot showing account approval settings and a tool rule](../../docs/screenshots/native/blood-approvals.png)

## Point and Ask

In a private bot chat, choose **Select screen region** beside the message field. Drag over one area or press Escape to cancel. Review the preview and choose **Send** to upload it with your question. Removing the preview or switching chats discards the local selection.

![Reviewing a region in Blood](../../docs/screenshots/native/blood-region.png)
![The sent region in a private conversation](../../docs/screenshots/native/blood-region-sent.png)

## Voice and dictation

In a direct bot chat, choose **Start call**. Review any voice sharing requests before allowing microphone access. You can mute, type during the call or end it without changing your chat draft. If realtime voice is unavailable and speech synthesis is configured, choose **Start turn-based call**. Mac dictation may send audio to Apple. Pausing sends your words to the chat. Wait for playback to finish before speaking again. Approval and secret requests return you to chat. Screen sharing is unavailable.

When a bot calls in the current Space, **Answer** opens the call setup. **Decline** dismisses it. Incoming turn-based calls start muted. Choose **Show transcript** on a call in chat to read the conversation.

![Blood Bot live call with scripted audio](../../docs/screenshots/native/blood-call.png)

In **Settings → Voice**, choose **Account** or **This Space** before saving a provider, voice, or model. Use a saved connection or configure protected credentials in the web app. Mac dictation uses system speech recognition independently of that selection.

![Blood voice settings](../../docs/screenshots/native/blood-voice.png)

Click a bot reply and choose **Read aloud**. If the configured provider requires consent, review the sharing request first. **Stop reading**, switching chats and starting dictation all stop playback. With **Read replies aloud** enabled, a focused direct chat reads new replies as they finish.

![Blood playing a scripted reply in the silent verification app](../../docs/screenshots/native/blood-read-aloud.png)

Choose **Dictate** beside the message field. Finish to append the transcript to your draft, or cancel to discard it. Switching chats cancels dictation. Review the text before sending.

Blood builds the same macOS speech helper as Electron. Allow microphone and speech recognition access when prompted. macOS uses on-device recognition where available. Apple may process audio for other languages.

![Blood dictation with simulated speech](../../docs/screenshots/native/blood-dictation.png)

## Mail

Open **Mail** from the account menu. Choose **Compose** or open a thread to reply. Check the sender, recipients and message in **Review email** before sending. **Keep draft** saves an unfinished message in memory for this Space and thread until sign-out or app exit. If a send cannot be confirmed, check Sent before retrying.

![Reviewing a draft in Blood Mail](../../docs/screenshots/native/blood-mail-review.png)

## Lists

Choose **Lists** from the account menu, then **New list** to start with or without a Status field. Open **Fields** to rename a field, change choices or add a field. Existing relationships are preserved.

Open a record to follow **Linked records** and see the ten most recent entries under **Activity**. Use **Back** to retrace links. Choose **Edit** on a list card to change a record.

![Linked records and recent activity](../../docs/screenshots/native/blood-linked-records.png)

![Creating a list in Blood](../../docs/screenshots/native/blood-new-list.png)
![Editing a field in Blood](../../docs/screenshots/native/blood-schema.png)

Choose **Board** on a list with a single-choice field. The board uses the saved grouping field or the first single-choice field. Choose the arrows on a card to move it. Search hides empty columns.

![Packing checklist grouped by status](../../docs/screenshots/native/blood-board.png)

Search within a list or add a record. To undo a deletion, choose **Show deleted**, open the deleted record and choose **Restore record**.

![Searching list records](../../docs/screenshots/native/blood-record-search.png)

Blood supports text, numbers, dates, checkboxes, single and multiple selections, email addresses, phone numbers and URLs. Editing a record preserves relationships and calendar fields.

![Editing a list record in Blood](../../docs/screenshots/native/blood-list-fields.png)

## Calendar

Open **Calendar** from the account menu. Use **New event** or the pencil beside an editable entry. Use the trash button and confirm **Delete event** to remove an entry. Times use the Mac’s local time zone. For all-day events, the last day is included. Navigate in 30-day periods or choose **Today** to return.

![Editing a Calendar event in Blood](../../docs/screenshots/native/blood-calendar-edit.png)

## Routines

Open **Chat details → New routine** to schedule a task. The time uses your account time zone, then the Mac’s time zone if the account has none. Check the zone beside **Time** before saving. If neither is available, the form shows UTC.

Choose **Repeat** for hourly, daily, weekday, Monday, monthly or interval schedules. **Advanced** accepts recurring cron expressions separated by semicolons. Turn off **Active** to start paused, or turn on **Run in chat** for a chat turn.

![Choosing a schedule](../../docs/screenshots/native/blood-routine-options.png)
![Creating a paused routine](../../docs/screenshots/native/blood-routine-paused.png)

To reschedule a paused one-time routine that has never run, open it, enter a future date and time in its original time zone and choose **Schedule run**. For a recurring schedule or watch, edit **Ends on** or choose **Remove end date**, then save. Changing the end date leaves paused routines paused.

![One-time scheduling](../../docs/screenshots/native/blood-routine-rearm.png)
![Recurring end date](../../docs/screenshots/native/blood-routine-end.png)

## Side chats

In a one-on-one chat, choose **Start side chat** in the header to ask a separate question about the latest message, or send `/btw` followed by your question. To ask about an earlier message, click it and choose **Start side chat here**. **Back to main chat** returns to the original conversation. Reopen the side chat under its starting message. If you leave before sending, **Continue side chat draft** brings back your question during the same session.

![Reopening a side conversation from its original message](../../docs/screenshots/native/blood-side-chat.png)

## Meetings

Open **Chat details → Meetings** for a bot with meeting access or saved transcripts. Paste a meeting link to send the bot. **Share transcript with Space** starts off. A saved transcript can be shared or deleted after confirmation.

Connect a calendar in Rakazo on the web, then open **Upcoming meetings** in Blood. Choose one meeting or a recurring series, skip individual dates, or stop joining a series. Calendar joins share transcripts with the Space. Automatic joining and disconnecting the calendar require confirmation.

![Choosing a date or series](../../docs/screenshots/native/blood-meeting-options.png)
![A skipped date](../../docs/screenshots/native/blood-meeting-skipped-dark.png)
![A meeting transcript with speaker times](../../docs/screenshots/native/blood-meeting-transcript.png)

## Account access

Open **Blood Bot.app** or run `pnpm blood-bot:cloud` to choose Rakazo Cloud or enter your own server’s HTTPS origin. For an existing server on this Mac, you can use a loopback address such as `http://127.0.0.1:3100`. Check the displayed address before signing in. Sign out and choose **Change server** to switch.

![Choosing a server in Blood Bot](../../docs/screenshots/native/blood-servers.png)

Blood reads the selected server’s sign-in options. Where available, choose **Create account**, **Send a sign-in code** or **Forgot password?**. To verify your email or reset your password in Blood, copy the original link from your email and paste it into the form for the same server. You can also open the link in your browser. The local demo discards new accounts when it closes.

![Email verification](../../docs/screenshots/native/blood-verify-email.png)
![Password reset](../../docs/screenshots/native/blood-reset-password.png)

![Creating an account on the local server](../../docs/screenshots/native/blood-register.png)

## Pages

Open a page from **Chat details** and choose **Read page**. The Mac reader shows the saved page, including its images. The published version can read linked lists and refresh them when records change. Review each proposed change in the Mac confirmation sheet. Cancelling leaves the list unchanged. Drafts and older versions stay disconnected. Use the browser for other page actions and edits that cannot fit in the confirmation sheet.

![A published page with a live list](../../docs/screenshots/native/blood-page-live.png)

Use **Ask for revision** on a comment to request a draft. The owner can choose **Preview draft** and close the preview to reveal **Publish draft**. Publishing requires confirmation.

![Native draft preview](../../docs/screenshots/native/blood-page-draft.png)
![Confirmation before publishing](../../docs/screenshots/native/blood-page-confirm.png)

## Shared behavior

The [asset generator](../../packages/core/scripts/blood-bot-assets.mts) runs on each build. It reads the shared workspace routes, reaction choices, tool names, permission rules and approval mode transitions alongside the avatars and icons. Templates come from the server so creation uses the version you reviewed.

In **Settings → Computers**, review paired phones or sign one out. **Revoke all** also cancels unused links. **Pair phone** appears when the server allows pairing and uses a non-loopback HTTPS address. Copy the link only to your own phone. It works once, expires in five minutes and requires the phone to reach the server. Blood does not configure network access.

![Managing a paired phone in Blood Bot](../../docs/screenshots/native/blood-phones.png)

Blood still has gaps. Cloud mode opens the web app for other page actions and provider sign-in. The browser uses its own session. The disposable local demo does not send you to a cloud account. Desktop control shortcuts still require Electron.

Run `blood test` from this directory for offline tests, including generated retry histories using Blood’s `verify` package.

## Host on this Mac

On Apple silicon with macOS 26 or later, **Host on this Mac** uses the same managed server directory and saved network settings as Electron. Quit any other app hosting that server first. Confirm **Start server** to download the runtime. **Stop local server…** signs you out after confirmation. Quitting also stops the server.

Build with the matching [release descriptor](../desktop/src/main/this-computer/companion/README.md) and `bash apps/blood-bot/build.sh --with-host`. Without the signed helper and resources the server picker still supports existing servers. To exercise registration and shutdown without starting real services, run `bash apps/blood-bot/build.sh --verify-host` then `pnpm exec tsx packages/testkit/src/blood-bot/verify-host.ts`.

## Run locally

On a Mac, install Xcode Command Line Tools, [Blood 0.0.25](https://github.com/anomalyco/blood), PostgreSQL 18, the signed arm64 Node 24 release and pnpm. Put `initdb` and `pg_ctl` on your PATH. From the repository root, run

```sh
pnpm install
pnpm db:generate
pnpm blood-bot:dev
```

Choose **Sign in with demo account**. The launcher starts a temporary database and a local API with scripted replies. Quitting discards the session.

- `pnpm blood-bot:verify` runs the Blood tests and captures screenshots of the native client. The verification build simulates speech and never opens the microphone.
- `pnpm blood-bot:verify --live-call` exercises consent, captions, mute and text in light and dark modes with simulated audio and call events.
- `pnpm blood-bot:verify --incoming-call` exercises decline, answer, a muted reply and both appearances of the call transcript.
- `pnpm blood-bot:verify --turn-call` checks two consecutive calls, dictated turns, playback and draft recovery with scripted audio.
- `pnpm blood-bot:verify --voice` checks account and Space defaults, silent read-aloud controls and disconnect confirmation against a disposable API.
- `pnpm blood-bot:verify --region` checks preview, cancellation and explicit send with a synthetic image in place of the macOS picker.
- `pnpm blood-bot:verify --routine-edit` checks one-time scheduling and changing or clearing a recurring end date with disposable routines.
- `pnpm blood-bot:verify --side-chat` checks draft recovery and reopens a saved question against a disposable API.
- `bash apps/blood-bot/local.sh --verify --recovery` uses the verification app and an in-memory mailbox to test registration, email verification, password reset and sign-in.
- After building the verification app, `bash apps/blood-bot/local.sh --verify --choose-server` tests server selection against a disposable local API.
- `pnpm blood-bot:showcase --never-ask` runs a scripted demo with simulated Gmail and a test computer.
- `pnpm blood-bot:cloud` connects to a real Rakazo account. Actions can change data and incur charges. It starts signed out and uses macOS curl. HTTP is restricted to loopback.

## Benchmarks

Local measurements on an Apple M4 Pro running macOS 27.2.1. Lower is better.

| Median                       | Blood Bot | Rakazo Electron 0.34.0 | Exact alpha |
| ---------------------------- | --------: | ---------------------: | ----------: |
| App size on disk             |    17 MiB |                635 MiB |     105 MiB |
| Memory while switching chats |   178 MiB |                675 MiB |     249 MiB |
| Idle memory                  |    70 MiB |                306 MiB |     227 MiB |
| CPU time for 100 switches    |    0.82 s |                 6.65 s |     41.93 s |

Three runs per client, alternating between an empty chat and a 100-message chat. Memory is the physical footprint of the client process tree. CPU time includes automation overhead. Exact used a development build with extra view inspection and unsuccessful billing requests. These builds differ in features and drivers.

A separate test after adding conversation caching sampled the visible transcript. Median time to reopen a 100-message chat was **17 ms in Blood and 36 ms in Electron** over 20 reopens each. Sampling intervals were about 20–25 ms, so treat these as rough estimates. Cached messages can appear before the server confirms updates.

### Reproduce the resource benchmark

Install Rakazo in `/Applications`, leave port 5173 free and run `pnpm blood-bot:benchmark`. Results go to `test-report/blood-bot/`. The runner measures resource use and driver readiness. It does not sample the screen.

To include [Exact](../exact/), follow its setup instructions, leave port 3100 free and run

```sh
(cd apps/exact && bun run shared && RAKAZO_API_URL=http://127.0.0.1:3100 EXACT_IDENTITY=- bun exact.mjs mac)
export EXACT_MAC_BIN="$(find "$PWD/apps/exact/target/clients" -path '*/MacOS/Rakazo Exact' -type f -print -quit)"
pnpm blood-bot:benchmark --exact
```

## Protected requests

For a login, code, card or contact request, choose **Provide securely**. Review the destination in the Mac dialog before submitting. For a login, turn off **Save to Vault** to use it once. **Cancel** closes the dialog and leaves the request open. **Dismiss request** declines it. Changing chats closes the dialog.

![Protected chat request](../../docs/screenshots/native/blood-secure-request.png)

## Menu bar chat

On Apple silicon with macOS 26 or later, turn on **Menu bar chat for this Space** in **Settings → General**. Click the menu bar icon to read and reply to a bot. Message previews are optional and start off. Signing out or switching Spaces turns both settings off.

![Menu bar chat with a sample conversation](../../docs/screenshots/native/menu-chat.png)
