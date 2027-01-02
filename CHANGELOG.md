# Changelog

Notable product changes in Rakazo. See GitHub Releases for tagged builds.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.52.0] - 2027-01-02

### Added

- Skills and bot instructions keep a full edit history. A **Changes** screen shows what changed and lets you **Roll back** or **Redo**, and saving a skill that has a newer version warns you first.
- After an online meeting with a shared transcript, the bot posts a short recap in its chat with the transcript attached. Routines can also start when a shared transcript is ready, with the `meeting.transcript.ready` Space event.
- Pages can show live data from their owner's custom MCP server or custom API without a connected app.
- Owners can retire a bot's built-in email address without deleting the bot, using **Unlink email address**. The address stops receiving mail and can't be claimed again, and saved mail stays readable.
- **Connect your apps** is a new optional onboarding step right after model setup, and your first bot suggests tasks based on what you connected. The Getting Started checklist has a **Get desktop app** or **Get mobile app** step that earns bonus credits once you sign in on that app.
- **Mobile:** Search can be filtered by **All**, **Messages**, **Bots**, **Group Chats**, **Files** or **Routines**, and **Find in chat** steps through matches in one conversation.
- **Mobile:** Charts that bots draw show inline in chats instead of a file name. Tap a bar, line or dot to see its values.

### Security

- Logs redact private keys, passphrases and more provider token formats.
- Error messages from the CreateOS computer provider no longer include API keys, credentials or the control plane URL.

### Changed

- The model picker groups model routers such as OpenRouter behind their own rows, so their models no longer crowd out your other providers. **Mobile:** The picker opens at the top of the list, and the picker in bot settings has an **Add provider** action.
- **Mobile:** The app starts faster, scrolling long chats is smoother, and opening chats in other Spaces or on another saved server is quicker.
- **Desktop:** The app starts faster and shows its window once the first screen is ready, and switching servers is faster. **macOS:** Scrolling bounces natively, the pointer stays visible while you type, and the window buttons stay centered when you zoom or leave full screen.
- **Web:** Long chats stay responsive, switching chats makes fewer repeat requests, and messages with several attachments send faster.
- Illustrated avatar sets animate while a bot is working.
- **Web:** Avatar Studio keeps your changes only when you click **Save**, and closing it discards them. **Reset** is now **Use default**.
- Bot settings hide **Conversations** and **Share** when no one else is in the Space. In a solo personal Space, bots can be set as **Primary bot** and use **Proactive suggestions**.
- Pop-up notices have a close button, and the **Prompt cache reset** notice no longer appears early in a chat.
- Long chats and resumed runs reuse the prompt cache more often.
- A payment card that already started a free trial can't start another on a different account. You can go straight to paid checkout instead.
- The Daytona computer provider runs on Daytona's newer platform. Existing Daytona computers are replaced with new ones restored from their saved workspace.

### Fixed

- Recovering from a model sign-in error is easier: the chat error opens the failing connection with **Sign in again** or **Replace key**, and switching models clears the old error. Subscription sign-ins refresh and retry when the provider rejects them early.
- Paused routines turn back on when credits arrive from a redeemed code, grant, referral reward, monthly allowance or trial credit, not only from a purchase. When a routine pauses because model credits ran out, the bot says so and explains how to restart it.
- Runs no longer loop on the same tool call when a model sends blank text between calls.
- A bot limited to certain skills can finish and use a skill it creates, as long as the person it works for can change the bot's settings.
- Routines and live pages can use either of two connected accounts of the same app, and routine triggers and live pages work with custom APIs that have more than 20 actions. One refused app event no longer stops your other app-triggered routines from being set up.
- A frozen MCP server no longer holds up live page data from other servers.
- Signing in to an MCP server sends its configured headers with token requests to that server.
- Saving new memories no longer fails when several are saved at the same moment.
- Message search matches only words you can see.
- Meetings: **Recent meetings** are dated by when they took place, skipped, removed or moved meetings no longer stay on the Calendar as Done, a failed meeting no longer returns as planned, and meetings are named after their platform instead of an internal ID.
- Archived mail marked unread shows as unread.
- In Telegram, WhatsApp and Slack 1:1 chats, you're told when a bot is waiting for you to review a connection request in the app.
- Bots read animated and video Telegram stickers as their emoji, and see images sent inline in Teams direct messages.
- A live call that falls back to turn-by-turn no longer counts down the live session's time limit.
- Bots on Boat computers recover when a connection to the computer times out, and scripts on Daytona computers stay executable after files are restored. Bot computers no longer block ordinary commands because quoted text mentions a guarded command.
- **Desktop:** **Browser routing** works on Boat computers instead of browsing from the cloud.
- **Web:** Reloading or opening a link to an older message shows that message instead of the newest ones.
- **Web:** Editing a calendar entry saves only what you changed, so it no longer undoes updates made by a bot or another device.
- **Web:** Text typed in Mail while a reply is sending is kept, and pressing `e` while a conversation is loading or failed to load no longer archives a different one.
- **Web:** Pressing Enter on **Add provider** or Back in a model picker no longer switches your model, and switching a chat's model right after a reply shows the **Prompt cache reset** notice.
- **Web:** A long composer placeholder expands the composer instead of being cut off.
- **Web** and **Desktop:** A deleted bot no longer briefly reappears when you switch Spaces.
- **Mobile:** A mail reply goes to the person you started it for, even if new mail arrives while you type.
- **Mobile:** Opening a chat in another Space of the same organization no longer reloads the chat or downloads your other chats again.
- **Self-host:** Starting the API no longer floods your DNS server with repeated lookups while the plugin catalog loads.

### Self-host upgrade notes

- If you use Daytona, each existing computer is replaced with a new one the next time it reconnects, with its files restored from the saved workspace.
- If billing with free trials is enabled, run `node dist/cli/admin.js billing backfill-trial-cards` after the migration to preview past trial cards, then again with `--confirm` to record them.

## [0.51.0] - 2027-01-01

### Added

- Themes: choose from six built-in presets (**Default**, **Paper**, **Nord**, **Forest**, **Dusk**, **Sharp**) in Settings, or make your own by picking `Background`, `Surface` and `Accent` colors for light and dark mode and watching the app update as you go. Works on web, desktop and mobile. `RAKAZO_THEME` still sets the instance default.
- The model picker in the composer has an **Add provider** action. Switching models in a chat with a warm prompt cache shows a **Prompt cache reset** notice with **Undo**.
- **Desktop:** Right-clicking a misspelled word lists spelling corrections at the top of the menu.
- **iOS:** Calls on iPhone and iPad warn before credits run out. The call bar counts down the last minute, and the transcript shows how much time is left.
- The Approval model row in **Settings → Models** has a thinking level picker.
- Gemini models that offer **Extra high** thinking show it in the picker instead of stopping at High.
- **Settings → Memory** warns when a connected memory provider rejects your credentials or quota.

### Security

- Bots limited to some skills can no longer read skills outside that list through a routine, or change or delete them with the skill editing tools.
- Tool calls are read out of model text only for DeepSeek models and custom or local OpenAI-compatible endpoints. Before, tool-call-like text quoted by another model could be run as a tool call.
- Downloads of on-device speech models are pinned to fixed versions, checked against a SHA-256 hash and limited in size when unpacked.
- `ws` and `js-yaml` are updated to versions that fix high-severity advisories, and moderate and low advisories in indirect dependencies are patched.

### Changed

- The model picker in chat is on by default. Turn it off with **Model picker in chat** in Settings.
- **Add provider** in Models settings lists providers in sign-up order with icons. Anthropic is split into **Claude subscription** and **Anthropic API**, and less common providers sit behind **More providers**. **OpenAI-compatible** appears again as its own option.
- Model pickers no longer show a dated snapshot next to the same model's undated alias.
- A routine pauses the first time it runs out of model credits and starts again when credits are topped up. A routine also pauses and explains why in its chat when your own computer provider account refuses to start a computer.
- When a reply can't run because credits ran out, the message names the credits that ran out. "About N minutes available" shows only when there is enough credit to start.
- **Mobile:** The paywall shows the single Standard plan, the same as web. The paywall also explains when a free trial was cancelled because the card can't be used for a trial.
- **Android:** If a Google Play payment fails and Play enters its grace period, the subscription is cancelled.
- Bot computers use less memory. A browser tab keeps only one earlier page ready for Back, so going back two pages reloads the page.
- Empty Mail, Lists, Calendar and Dashboard screens show an illustration of what goes there, and an empty Dashboard shows one empty state instead of two.
- Mail and Collections search keeps the current results on screen until the new ones arrive.
- Search results and file cards show a short file type and size, such as "XLSX" and "47.1 KB".
- In memory lists, a long folder path is shortened before the note's name.
- A bot no longer sees teammates it cannot message.
- **Mobile:** Deleting a calendar entry asks "Delete calendar entry?" first, and entries marked done are struck through and say "Done".
- When editing an MCP server, a header that already has a saved value shows `Stored encrypted` as its placeholder.
- **Self-host:** The API, worker and Docker supervisor use less memory at startup, and the email renderer loads only when the first email is sent. An idle install uses less CPU because Docker checks service health once a minute after startup.

### Removed

- **Self-host:** `DAYTONA_API_URL` is no longer supported. The Daytona computer provider connects to Daytona Cloud only.

### Fixed

- After the API crashes, running chats resume within seconds of the restart instead of staying stuck for about five minutes.
- A tool's question appears on an open Dashboard right away, dismissing it clears Stop in the open chat, and another member's connection cards no longer show on your Dashboard. Answering an onboarding choice removes it from every open Dashboard.
- App connect and tool server approval cards work in side chats.
- **Mobile:** Files over 10 MB can be sent again, up to the server's limit.
- **Windows:** Point and Ask and Live control work on high-DPI displays. **Desktop:** Live control no longer closes without an error before the consent box appears.
- MCP tools whose input schema uses `if`/`then`/`else`, dependent keywords, or "one of several keys" in an object parameter can be called again. MCP tool calls that return an error are recorded as failures in the audit log.
- A bot no longer starts its reply with the internal message it sent to another bot.
- Bots in a group attach files when they hand work to another member, instead of pasting a folder path.
- An attachment too large for the computer is skipped instead of making every computer tool call in the reply fail.
- Silent routines no longer leave empty chat bubbles when the model replies with only invisible characters.
- A computer whose file mount disconnected recovers by itself, and a computer no longer gets stuck booting when someone takes or releases screen control while it starts. When two runs ask for a bot's free computer screen at once, one of them gets it.
- With Stream replies on, the answer streams in a reply's thread view too.
- The page a Telegram Business notice links to shows the drafted reply, so you can read, edit, send or discard it.
- Choosing a browser sign-in subscription during onboarding no longer starts sign-in on its own, and after you submit a pasted sign-in code the screen shows a connecting state.
- **iOS:** Dictation with Apple's on-device speech or the offline model no longer repeats earlier sentences and keeps listening after 15 seconds of quiet. Letting go of the mic before the offline speech model is ready ends dictation. **Android:** A crash when a speech model was unloaded while recording was stopping is fixed.
- **Mobile:** The Archived count stays current, a new side chat's link shows when you go back to the message, pictures opened from a side chat no longer offer Mark up, and inbox rows fit the screen after folding a foldable iPhone.
- **iPad:** With a hardware keyboard, the composer's glass background covers its buttons again.
- **Desktop:** Message actions sit beside the last line of a long message.
- **macOS:** The menu bar chat shows system notices, so its unread dot clears.
- **Web:** Sidebar chat actions that fail say why, saving a paused one-time routine keeps it paused, links in plain-text emails open the right address, and the browser shortcuts list no longer offers "New".
- The Paper, Nord, Forest, Dusk and Sharp themes no longer turn selected rows and secondary buttons muddy gray.
- Mixed right-to-left and left-to-right text no longer puts names on the wrong side of messages or pictures, reorders search results, or moves call transcript lines to the other speaker.
- Bots reading YAML, CSV, script or XML files from the web get them as written.
- All-day events in Lists show their days and "All day" instead of a midnight time.
- Deleting a newly created API key also removes its one-time secret.
- Model calls and web searches no longer fail when several runs in the same organization use credits at the same moment.
- Muse Image 2 is no longer blocked by a too-high cost estimate.
- A bare `www.` link ends at Chinese or Japanese punctuation.
- Long plugin action descriptions are shortened at a word boundary.
- The first favicon lookup after the API starts no longer freezes the server briefly.
- **Self-host:** Browser routing works with the Docker computer provider (`SANDBOX_PROVIDER=docker`) instead of falling back to cloud routing. Parts of unfinished resumable uploads are cleaned up from disk or object storage. The email copy check script runs with plain `node` again.

### Self-host upgrade notes

- Remove `DAYTONA_API_URL`. Custom Daytona endpoints no longer work.
- Each server's `dist` is now a folder of many files instead of a single `dist/index.js`. Custom setups that copy only `dist/index.js` must copy the whole folder. Running the supervisor from a source checkout now needs `pnpm build` before `pnpm start`.
- The new health check timing needs Docker 25 or later.
- The production Compose file raises the Postgres container's `pids_limit` to 1024. Use the updated `infra/compose/docker-compose.prod.yml`.

## [0.50.0] - 2026-12-31

### Added

- Offline speech transcription that runs on your device works on web, desktop and mobile, so you can dictate and transcribe calls without a cloud transcription service. Turn on **Offline speech model** in Voice settings. The first time you tap the mic with no cloud transcriber set up, Rakazo offers **Offline dictation**. See [voice and calls](docs/voice-and-calls.md).
- **macOS/iOS:** On macOS 26 and iOS 26 or later, system dictation uses Apple's newer speech engine, which is more accurate in the languages it supports.
- Bots can be limited to some of a Space's skills. In bot settings, **Skills** offers **All skills** (the default) or **Chosen skills**.
- Attachments can be up to 250 MiB by default and upload in resumable chunks, so large files get past reverse proxy request limits. Common code and config files such as `.py`, `.ts`, `.sh`, `.sql`, `.yaml`, `.toml`, `.go` and `.rs` can be attached too.
- Routines paused because computer hours or model credits ran out start again on their own when you buy credits, receive a credit grant or your monthly allowance renews.
- When a paid account runs out of computer hours, the **Computers** card in Settings → Billing and the `No computer hours left.` banner in chat offer **Add extra credits**.
- X is in the MCP server catalog, so bots can search posts, users, bookmarks, trends and Articles with your own X OAuth Client ID.
- **Self-host:** Account email can sign in to SMTP servers that require OAuth 2.0. Add `oauthTokenUrl`, `oauthClientId` and optionally `oauthScope` to `SMTP_URL`, with the client secret as the password. `BOT_EMAIL_SMTP_URL` accepts the same parameters.
- **Self-host:** The admin CLI has a `credits grant <email> <dollars>` command that adds credits to a user's organization right away.

### Security

- Files sent to a bot in a Slack or Teams direct message no longer put the file's private address in the message text. For Teams, that address could include a temporary download credential.
- New E2B computers no longer accept public traffic to their ports, and port URLs need the computer's access token. Existing computers keep their setting until they are replaced.
- Testing a model connection is limited to 20 attempts per 10 minutes per user across all API servers.
- `node-forge` and `tar` are updated to versions that fix high-severity advisories.
- The local tool inventory server compares its access token in constant time, and stored Space keys reject short or malformed ciphertexts.

### Changed

- Deleting your account is simpler. If you signed in within the last five minutes, you can confirm right away. Otherwise confirm with a six-digit email code, or with **Continue with Google** if your account uses Google and has no password.
- **Web/Desktop:** A new version no longer reloads a window you are using. It loads once the window is hidden or out of focus.
- **Web/Desktop:** New hosted users see three short, skippable screens about Rakazo before choosing a plan.
- A scheduled routine pauses on the first `No computer hours left.` failure instead of retrying five times, and the pause message says where to add hours or pick a smaller computer.
- Bots can change `watch.track` on an existing web or tool watch without recreating the routine.
- Bots no longer search chat history for what the conversation already shows, re-list bots or schedules to confirm a change that succeeded, or save one preference in both memory and instructions.
- Tasks started through the API with a `callback_url` send the `needs_input` callback as soon as the bot asks a question or needs a browser takeover.
- During onboarding, sign-in steps and errors appear right under the account choices.
- **Self-host:** The first account's password needs at least 12 characters instead of 16, and the setup form says so.
- **CLI:** When `rakazo chat` ends before the bot is done, it prints the `rakazo task wait` command that gets the rest of the reply.

### Fixed

- **Web:** The app no longer opens to a blank screen on older Chromium-based browsers, and no longer errors on older Safari and iOS web views.
- **Mobile:** Builds older than 1.0.35 can sign in with Google, Apple and OIDC again.
- **Mobile:** Dictation keeps the screen awake while listening, and keeps what you said if the phone locks or the app goes to the background.
- **iOS:** Opening a sign-in browser session no longer crashes the app.
- **macOS:** Menu commands such as **New…**, **Settings…** and **Keyboard Shortcuts** work after the window was closed. The window comes back and the command runs.
- **Windows:** The desktop app no longer crashes when a window closes during a theme change.
- **Web/Desktop:** Ctrl+K and other letter shortcuts work with non-Latin keyboard layouts such as Russian, Greek, Arabic and Hebrew.
- Tool calls such as `shell` and `web_fetch` no longer sometimes fail with a database deadlock, and one failed approval card no longer makes later approvals in the same run fail.
- Legacy own-key plans and free own-key periods get their monthly computer hours again.
- Web search falls back to your configured free providers when a paid search can't be funded.
- The built-in DuckDuckGo web search no longer gives bots DuckDuckGo's ads as if they were results.
- Telegram messages that start with a slash, such as `/help`, reach the bot, and Telegram round video messages are accepted.
- Decimals such as 1.05 are kept as typed in list number fields and a routine's app event settings.
- A bot mentioned by a non-English name in an outside group chat, such as "@Zoë", wakes up.
- Commands a bot runs on a Windows computer no longer garble non-English file names and text.
- A computer's original disk is protected when some workspace files can't be backed up, and a computer lost while a save was refused no longer has its only current disk marked as gone.
- A computer whose host is briefly unreachable is treated as a temporary outage instead of using up a run's setup attempts.
- Computer mode accepts vision models the catalog marks as able to see images, and the main chat respects an OpenAI-compatible connection's own image setting.
- Bots outside computer mode are told to enter it to use screen tools instead of assuming the paired computer is broken.
- Some DeepSeek models no longer write raw tool-call markup into the chat. The bot runs the intended action.
- **Desktop:** Paired desktop connections survive brief network stalls, and requests in flight during a server update finish first.
- **Mobile:** Drafts and tool questions in a side chat can be answered from the phone.
- **Mobile:** Files shared from the phone keep their own extension, and the phone's usage totals count every Space.
- **Mobile:** Double tapping a bot reply likes it even when the bot used tools, and signing out or deleting your account during a call hangs up first.
- **Web:** A skill picked with "/" stays in the message box when you switch chats and come back.
- When a task asks a question through the API, CLI or MCP server, `question` includes the choices, and browser takeovers explain what is needed.
- Bots reading RSS or Atom feeds get each entry's title and summary, and list search finds records by the choice label they show.
- Bots can continue paged results from services whose page markers are named `next_token`, `NextContinuationToken` or `pagination_token`.
- A routine uses a skill even when a colon or similar sign follows its name.
- When a bot saves several list records and one is refused, it knows which were saved and doesn't create them twice.
- On the **Members** page, one mistyped address no longer blocks a batch of invitations.
- A bot limited to some skills keeps that limit through account export and import, and a skills choice that fails to save goes back to the saved one.
- Renaming an organization on one device is no longer undone by clicking in and out of the name field on another, and the Linq number dialog keeps what you typed while settings refresh.
- The browser extension keeps showing why a site failed to sync.
- The collapsed line for one bot talking to another shows the bot's current name.
- E2B computers sleep about a minute after a routine wakes them instead of staying awake for the full idle time.
- Voice replies from newer Gemini speech models no longer end with a burst of static.
- **Self-host:** The welcome email works again on deployments still using the earlier complete email template.

### Self-host upgrade notes

- With `MAX_UPLOAD_SIZE_MB` unset, the attachment limit is now 250 MiB (it was 10 MiB). `.env.example` still sets `MAX_UPLOAD_SIZE_MB=10`, so a copied value keeps the old limit until you raise or remove it. See [storage](docs/self-host-storage.md).
- Offline speech models download from `huggingface.co` and `*.hf.co`, and the web Content Security Policy now allows them along with `'wasm-unsafe-eval'`. If you filter outbound traffic, allow those hosts.
- Exchange Online starts turning off password sign-in for SMTP from late January 2027. If you send account email through it, move `SMTP_URL` to the OAuth parameters above.
- The worker now parses shared settings the same way the API does. A malformed `INBOUND_EMAIL_DOMAIN` stops it from starting, and values of only spaces count as unset.
- `OWNER_PASSWORD` and the setup scripts need at least 12 characters.

## [0.49.0] - 2026-12-30

### Security

- Shell commands that contain no plain command, such as a lone redirection, `[[ … ]]`, `(( … ))`, a here-string or a `case` expression, now ask for approval instead of being treated as safe, along with any commands nested inside them.
- Approval cards that can't show a whole tool call now say how much is left out and offer only **Allow once** and **Deny**.
- Signing out of all other sessions, changing your password with other sessions signed out, resetting your password, and an admin turning off your account or resetting its password now also cut off apps signed in to Rakazo through MCP sign-in.
- When you add an API from the address of its OpenAPI document, your API key is no longer sent to the site hosting the document unless that site asks for it.
- **Web/Desktop:** An unsent message left behind when your session ended is now shown only to you, not to the next account that signs in on that browser.
- The saved copy of a chat on your device is now removed when the chat is cleared or its bot or group is deleted, including when that happened on another device while this one was offline.
- Bot web requests now block one more way of writing a private network address in IPv6.
- **Self-host:** On Kubernetes, setting `KUBERNETES_SANDBOX_NETWORK_CHECK` (`host:allowed port:blocked port`) makes a new computer wait until its network policies take effect, so it can't briefly reach blocked addresses such as the cloud metadata address. See [sandbox providers](docs/self-host-sandbox-providers.md).

### Added

- Clear pending cards from the Dashboard with **Dismiss** on web and mobile. Cards that belong to another member no longer appear in your Pending list.
- When a computer's workspace backup is skipped, the notice shows how much space is used out of the limit and offers **Ask bot to clean up**.
- Claude Opus 5.6, Claude Sonnet 5.6 and GPT-6.3 Astra can be picked through OpenRouter, and the two Claude models through Vercel AI Gateway.
- **Mobile:** Videos in chat have a fullscreen button. Web and mobile show a "Generating video…" placeholder while a video is being made.
- **Mobile:** When the app can't reach a custom server at startup, the error screen offers **Change server** next to **Try again**.

### Changed

- Model pickers are shorter. Older versions and specialist variants sit behind **Show more**, smaller model makers behind **More providers**, and search still finds every model. Batch, voice, image-generation and safety-check models are no longer offered for chat.
- Messages that bots send each other no longer appear as ordinary messages in the owner's chat or mark a chat you've read as unread.
- Telegram Business replies to outside contacts now go through the same editable draft and approval flow as other outgoing messages instead of being sent automatically.
- Specific model provider errors, such as an expired sign-in or a missing model, now show directly as the error message. **Details** appears only when there is more to see.
- In GPT Live calls, the voice no longer repeats an answer when the bot's result arrives. It adds only what is new.
- When a bot's memory notes are too long to load in full, relevant notes it left out are brought in during the run once a tool shows which topic is involved.
- Your own OpenRouter connection now makes videos with Muse Video 2 by default unless you picked a video model.
- On Linux bot computers, a background command is stopped once its folder is deleted or it has run for 24 hours. Archiving or removing a bot stops its leftover background jobs on Team Computers.
- When a bot only reads your preferences or bot settings, the live activity says "Checking preferences" or "Checking bot settings".
- When a bot asks to use one of your paired computers, the approval card shows the computer's name.
- When you comment under quoted text in a reply, the approval reviewer counts those comments as part of your request.
- Dictation lets the voice provider detect your language instead of assuming English.
- Adding a plugin or MCP server whose sign-in Rakazo can't perform now says so instead of asking for an OAuth Client ID.
- MCP servers that build interactive cards show their cards with data again.
- The web, desktop and mobile apps start faster, and typing, streaming replies and scrolling are smoother.

### Fixed

- Read aloud keeps working after you change voice provider. Disconnecting your default voice provider makes another connected one the default.
- You can interrupt the bot on calls that use a ChatGPT sign-in. Coughing and then muting no longer makes the bot go silent.
- GPT Live calls no longer go silent mid-word when speech arrives slower than it plays.
- MCP clients that ask for offline access stay connected after the browser session that approved them ends.
- MCP tools whose input schema uses `not` can now be called, and connector tool calls no longer send default values for options the bot left out.
- When an MCP server stops working, a bot that calls one of its tools is told the real reason.
- Takeover, approval and choice cards now show in chats where a bot is replying to another bot's message.
- Meeting transcripts no longer show the bot's instruction note in the chat, alerts, the chat list, Activity or search.
- An open bot panel shows changes made in another window, and saving one setting no longer resets the others.
- Choosing "Delete memories too" when deleting a bot now also deletes the facts it saved in Supermemory and Mnemoverse.
- Exporting and importing a bot keeps each routine's end date.
- Sending a quoted part of a chat with no message typed no longer tells the bot to "See attached files."
- Plain links that a page writes itself now open when clicked or tapped.
- A replaced computer keeps site sign-ins stored in the browser's IndexedDB, local storage or service workers.
- When a bot changes the account time zone, your other open tabs and devices update right away.
- Calendar entries that span several days show their real last day.
- **Settings → Computers** checks the list again when you come back to the window, and a paired computer is no longer disconnected when one heartbeat reply arrives late.
- Changes to very large saved secrets now reach every server process.
- Antigravity no longer stops your whole turn when it tries its built-in task tool.
- A bot computer whose system libraries become unreadable now recovers by itself instead of failing every command.
- Thai and Vietnamese accounts get their account emails in their own language.
- On Alibaba Cloud Agent Sandbox computers, the live screen opens instead of downloading, and opening a page no longer breaks the bot's browser.
- **macOS:** The menu bar chat opens at the latest message and keeps your place when loading more.
- **macOS:** Bots can control large browser windows and windows in full-screen Spaces, and the **Allow** prompt shows over full-screen Spaces.
- **Desktop:** Single sign-on works with servers behind an access proxy that needs custom request headers.
- **Web/Desktop:** When a bot is waiting for a code during a voice call, the call says "Hang up, then enter the code on screen."
- **Web/Desktop:** Dialogs taller than the window scroll inside it, an on switch keeps its knob inside in Arabic and Hebrew, compact sidebar rows keep their height, and **Lists** is back in the account menu at phone width.
- **Mobile:** An expired session asks you to sign in again instead of showing **Try again** over and over.
- **Mobile:** A skill drafted on web or desktop shows in the chat, and new routines start in your account time zone.
- **Mobile:** The server address check says when a proxy can't reach your computer, and stacked form fields no longer touch.
- **iOS:** Long-pressing a pinned bot opens that tile's own menu, expanded helper cards no longer overlap the message below, and background noise no longer cuts syllables from the bot's voice in live calls.
- **Self-host:** A worker or API told to stop during start-up exits at once, and a stopping process no longer hangs when the database has disappeared.
- **Self-host:** With `MCP_ALLOW_PRIVATE_ENDPOINT=true`, a connector refusal says when a proxy's Fake-IP DNS is the likely cause.

### Self-host upgrade notes

- The default workspace backup limit is now 20 GiB, up from 5 GiB. Set `WORKSPACE_SAVE_MAX_GB` to keep a smaller limit.
- If you supply your own lifecycle email copy, the copy check now reports `th` and `vi` as missing until you add them. Until then those emails use the English text.
- Background commands that run longer than 24 hours on Linux computers are now stopped, except on computers with `SANDBOX_IDLE_MS=0`.
- **Kubernetes:** The service named in `KUBERNETES_SANDBOX_NETWORK_CHECK` must have no network policy of its own. While it is down, computers don't start.
- Importing an API from a private OpenAPI document host now needs that host to answer 401 or 403 to a request without the key.

## [0.48.0] - 2026-12-29

### Security

- Shell commands a bot asks to run are now checked with a full shell parser. Commands hidden inside nested substitutions, heredocs, redirections or compound statements now ask for approval, and dangerous commands nested inside them are still blocked.
- Bots can no longer run a built-in tool the current run was not offered, even if the model asks for it by name. A local tool call with arguments of the wrong type is refused before the approval check.
- File writes now go through the approval check however the file path is passed. Group chats run by someone other than the owner can no longer use the bot-to-bot connection tools.
- Bots can no longer be created by an SMS or RCS text without your approval. Creating a bot from a text now follows your approval mode.
- Browser sync now refuses accounts that have been turned off, the way API keys already do.
- Run attempt records, which can include why a run's setup failed, are now kept separate per Space in the database.

### Added

- **macOS:** On macOS 26 and later, click the Rakazo menu bar icon to read and reply to bot messages without leaving the app you're in. Right-click still opens the usual menu. **Menu bar chat** is on by default unless you turned it off before; **Show message previews in menu bar** starts off.
- Live calls, phone calls, meeting bots and computers show "About N minutes available" before they start, and a short countdown just before your credits run out. Billing shows a notice for each kind of usage whose included amount is used up, with the date it resets.
- Hindsight "Use Sessions" connections can now give the bot memory suggestions while it works in the owner's direct chat. **Live thoughts** is on by default; **Include tool excerpts** starts off.
- Personal local installs can connect the Claude Code, OpenCode, Kimi Code and Mistral Vibe command-line tools from **Settings → Models → Add provider**.
- When you ask a bot to look at one of your pages, it can now read the review comments still open on it.
- For MCP servers that use your own sign-in client, entering `resource=` under **Authorization parameters** leaves out the resource value, so servers whose sign-in service rejects it, such as Microsoft Entra ID, can connect.
- **Self-host:** `PUSH_PREVIEWS_ENABLED=false` makes phone alerts and alerts for a closed Mac app say only "New message", with no message text or bot names.
- **Self-host:** Deployments that run on Claude Code now offer every Claude model in the model pickers, not just one. Mistral Vibe can also be the deployment's model.
- **Self-host:** Web search can use your own HTTPS search endpoint that takes and returns JSON, set with `WEB_PROVIDER=json` and a cost per search.

### Changed

- Computer time, meeting bots, phone calls and hosted web search now spend the same credit balance as chat. A meeting bot or call that can no longer be paid for ends cleanly, and new ones are refused with a message pointing to Billing. Computers on your own connection or machine, and free search providers, are never charged. See [unified billing](docs/unified-billing.md).
- Billing shows plans side by side whenever more than one plan is offered.
- Connection cards in chat let you choose any of your connected accounts. **Add another account** and **Advanced** hold the extra options. **Mobile:** Input fields are easier to see, OAuth setup links sit in one menu, and the account name field is now **Nickname**.
- The "Connect a model" step in onboarding puts Sign in with ChatGPT and Sign in with Claude first. Picking an API provider starts from a searchable list with a "Recommended" group.
- The "How did you hear about us?" question at signup is now a set of choices with an **Other** option.
- **macOS:** A bot's computer no longer starts if the computers running together would need all of the Mac's memory. Scheduled runs try again later.
- When a call transcript, paid service answer, list, notes or page is too long for one result, bots can now read all of it in parts.
- Talking over a bot in a GPT Live voice call stops its audio right away.
- Bot browsing waits longer on slow web apps before timing out, gets recovery hints after a timeout, and gives up on browser tasks less often.
- Scheduled routines now save their first script for reuse on their own.
- When a file is too large to attach, the bot is told the size limit so it can make a small enough copy on the first try.
- The bot's camera tile in video meetings has a new design.
- **Self-host:** When `RAKAZO_REPLAYED_TOOL_TEXT_BUDGET_BYTES` is set, the limit now also shortens older tool steps in long chats.

### Removed

- **Self-host:** The admin command for granting extra computer time is gone. Grant ordinary credits instead.
- **Self-host:** `TICKET_BOARD_ENABLED` did nothing and has been removed from `.env.example` and the Compose files.

### Fixed

- Approval and question cards no longer show as pending after their run was cancelled, ended or timed out, including in the Dashboard, computer takeover cards and voice call transcripts.
- When a bot continues after an approval is answered or expires, it goes back to the request it paused on instead of a different message.
- You can stop a background helper from the group or side chat that started it.
- Asking a bot to "remind me" now has the bot schedule the reminder itself instead of trying the device Reminders app.
- Search finds accented words however the accent is stored, for example `ödev` finds `Ödev`.
- When you send two messages with the same text and the first one's delivery confirmation is lost, the second one no longer disappears.
- Web addresses inside Chinese, Japanese or Korean text now link correctly in chat.
- Proactive suggestions no longer fail to start when a bot's saved memory is large.
- Choosing "Delete memories too" when deleting a bot also deletes the facts it saved in Hindsight.
- When a bot creates a GitHub issue, its card shows the finished issue instead of the form again.
- MCP sign-in asks for the **Scopes** you entered, sends a server address Microsoft Entra ID accepts, and no longer stores an empty header when a credential field is left blank.
- Signing in with a ChatGPT account that has no Codex access is refused with a clear message instead of saving a connection that fails.
- A bot that keeps getting the same long answer is now stopped, as it already was for short ones.
- Reconnecting T3 Code no longer starts a second copy of a cloud agent whose first reply was lost.
- A saved schedule whose repeat interval is longer than the picker offers opens in Advanced mode, unchanged.
- Trials on starter credits say "Using Rakazo credits", answering the first question card completes "Write a message" on the getting-started checklist, and a bot's first message no longer shows two "Something else" choices.
- **iOS:** In light mode the status bar is visible again, Settings opens as a full sheet, and Integrations no longer overlaps while it loads. **Mobile:** Your balance shows in credits.
- **Web:** Screen readers announce the pop-up message area in your app language.
- **Self-host:** Live voice calls start again when the voice price per second is set to zero.
- **Self-host:** With `CHAT_HISTORY_RETENTION_DAYS` set, a recent side chat is no longer deleted along with the old message it started from.

### Self-host upgrade notes

- If billing is on, add hourly computer prices under `kinds.computer.unitPricesUsd` (`standard-hour`, `large-hour`, `xlarge-hour`) in `BILLING_CONFIGURATION` before upgrading. Without them the API won't start.
- `allowances.*` and `plans.*.computerAllowanceCents` are deprecated and ignored; use `limits` instead. Monthly credit plans no longer set aside a separate computer share.
- If your deployment supplies its own `welcome` email copy, add the keys `services`, `servicesLink` and `bookingLink`.

## [0.47.0] - 2026-12-28

### Security

- Withdrawing an AI sharing decision now cancels its pending approvals, including prompts open on other devices. Each member, Space and recipient keeps a single decision.
- **Self-host:** The pinned Caddy image moves to 2.11.9 and PostgreSQL 18 to 18.7. Both fix published vulnerabilities, and 18.7 also fixes two bugs that can corrupt the GIN indexes message search uses.
- **Self-host:** The API now filters web error reports itself before forwarding them to your collector, as it already does for desktop and mobile reports.

### Added

- **Primary bot:** New accounts start with one private Rakazo chat. In Permissions you can choose a private bot as your primary bot and turn on **Proactive suggestions**, which allow up to four background checks a day for things worth interrupting you about. Suggestions stay off until you turn them on.
- Team-chat rooms have an **Others can use** setting: **This room only** (the default), **Bot knowledge**, or **Knowledge & apps**. It lets a dedicated channel use the bot's knowledge or connected apps without reaching its computer, profile or vault.
- **Dashboard** in Labs collects pending approval, choice, connection and question cards from every bot in the Space, each shown with the messages that led up to it.
- **Exact and Blood Bot (experimental Mac clients):** Both can now connect to a server you already run, manage lists, calendar events and mail, open private side chats, and manage paired phones. Blood Bot also adds dictation, read-aloud, realtime calls, account registration and password recovery, and can start the local server on a Mac. See [self-hosted clients](docs/self-host-clients.md).

### Changed

- Hosted image and video generation and hosted speech now spend the plan's included credits and then bought credits, instead of using their own separate allowances. Each charge is held before the provider runs and settled at the real cost. See [unified billing](docs/unified-billing.md).
- **Web and Desktop:** Launching the app, switching chats and clearing unread chats are faster, especially on slow connections. Unread chats in other Spaces load in the background.
- HTTP, restock and MCP routine watches slow their retries during long outages and go back to their normal schedule after a successful check.
- Google MCP sign-in can be cancelled and retried from the setup form. The setup links now include Google's one-step personal setup. When Google returns a 403, you get links to the Google Cloud APIs to turn on instead of raw output.
- When a fallback model also fails after the main model kept returning empty replies, the error now shows both failures.

### Fixed

- **Windows:** The desktop app no longer closes right away when you reopen it after quitting, while an update installs in the background, or after repeated GPU crashes.
- **macOS:** The desktop app no longer crashes after **Check connection** on a server behind an access proxy.
- With ChatGPT as the voice provider, **Read aloud** and Live control in Point and Ask are hidden, since ChatGPT can do neither. Voice settings list all of ChatGPT's call voices. **Mobile:** You can answer a bot's call in automatic language mode.
- Bots no longer echo internal page IDs and versions above their replies after editing a page.
- Images can be sent directly to an approved hosted model whose connection supports image input.
- Bots can save pages with data sources even when one of the run's protected values matches text in Rakazo's page viewer.
- A bot that repeats the same focus action on an unchanged screen is now stopped like other repeated screen actions.
- When a reply names several new bots, a bot whose name is part of a longer name (such as "Planner" and "Planner Lead") now links correctly.
- Two concurrent page or list pins can no longer take the same position or go over the pin limit.
- A Boat computer whose create reply was lost is recovered instead of a second machine being allocated.
- After a live voice or phone call, the bot's follow-up run starts right away instead of waiting for the backup retry.
- **Self-host:** Scheduled and manual `main` image builds no longer move the `latest` tag. Only stable releases do.
- **Self-host:** The web server retries a refused API connection up to three times before returning 502, which reduces failures while API processes restart.
- **Self-host:** On Kubernetes, a bot computer on a node that disappears now starts on another node with its last saved files. See [Kubernetes](docs/self-host-kubernetes.md).

### Self-host upgrade notes

- A deployment with billing configured (Stripe, an app store or the billing emulator) must set `BILLING_CONFIGURATION` on the API and workers, or the API refuses to start. Separate media and speech allowances in the configuration are ignored. See [self-host billing](docs/self-host-billing.md).

## [0.46.0] - 2026-12-27

### Security

- Shell, `browser_run` and `write_file` approvals now check exactly what runs. Hidden second commands, unlisted script attributes, flags that start programs or print secrets, and shell startup files no longer skip approval. An **Always allow** rule saved for the bot's own computer no longer applies to the owner's computer. See [approvals](docs/approvals.md).
- Writes to git's config or hooks now go through approvals, and read-only shell commands run with git's file-system monitor turned off.
- SMS, RCS and unknown carrier transports no longer prove who sent a message. Texts from the owner's linked number over these transports run under the **When you're away** approval mode, don't count as the owner's permission for Auto Review, and can't answer invites, redeem link codes or remove a bot with LEAVE. iMessage is unchanged, and STOP still works everywhere.
- A link code sent from a chat that isn't linked yet now links only after the person there replies YES, so a shared link can't take over someone else's chat address.
- On a Team Computer, only a Space owner can take control of the screen, open its terminal, reset it, or restore an earlier version. Plain members can still watch it and recover a broken computer.
- Only a group's creator or a Space owner can delete a group or clear its history, and restoring an archived group no longer brings back bots the caller couldn't restore themselves.
- A page shared by someone who left the Space or was deactivated stops opening for everyone else, and a reviewer's revision can no longer add abilities or live data sources to a page.
- GitHub `check_suite` and `check_run` routines no longer wake on fork pull requests from a branch with a watched name.
- Twelve more Space-owned tables are protected by Postgres row-level security.
- **Desktop:** The app ignores debugger flags, checks its app archive against the signed hash, and can no longer be started as a Node interpreter.
- **macOS:** The desktop app asks before a server's bots use Mail, Notes, Messages, Contacts, Calendar, Reminders or location, and confirms every text before it is sent. Access can be taken back.
- **Mobile:** Single sign-on returns a one-time code instead of the session, so another app can't capture the sign-in.

### Added

- **When you're away** approval mode: choose a separate, equal or stricter approval level for routines, webhooks, bot messages and messages from other people. See [approvals](docs/approvals.md).
- Organization admins can add custom HTTP headers to OpenAI-compatible model connections.
- **Test model** checks whether a saved model on an OpenAI-compatible connection supports tools.
- Settings → Voice → Self-hosted can use a saved OpenAI-compatible connection for speech.
- ChatGPT Live can be connected in Voice settings without an OpenAI API key, GPT Live on ChatGPT sign-ins defaults to GPT Live 1.2, and realtime voice providers accept any call model ID.
- ChatGPT connections support Daybreak, with a **Daybreak** toggle for accounts that have it.
- Open a reply preview to read its conversation as a thread and keep chatting there.
- Email approval cards are editable for every email, including connected Gmail, Outlook and other email apps, with **Cc**, **Bcc** and several **To** recipients.
- Trial users who hit the media generation limit get a **Start plan now** card in chat.
- **Android:** Google Play trial subscribers can tap **Start plan now** in Billing to start their paid plan right away.

### Fixed

- `browser_run` scripts now run in the tab the bot sees.
- Computers whose filesystem turns read-only during setup are now treated as damaged and recover automatically.
- **macOS:** Updates delete old bot computer images and download only the Apple silicon image, which frees many gigabytes on Macs without Docker.

### Self-host upgrade notes

- The source-checkout Compose stack (`infra/compose/docker-compose.yml`) now always runs with `NODE_ENV=production`. Placeholder secrets from `.env.example` cause a startup error, so set real secrets first.
- The server refuses to start outside development when `BETTER_AUTH_SECRET` is still the example value from `.env.example`.

## [0.45.0] - 2026-12-27

### Security

- `shell` and `browser_run` commands now follow approvals per command. Read-only inspection commands and DOM scripts run without asking, catastrophic commands are always blocked, and anything else follows **Ask** and **Auto**. Approval cards and rules on web, mobile and in chat can **Always allow**, **Always ask** or **Block** a specific command. See [approvals](docs/approvals.md).
- GitHub webhook routines and the GitHub App trigger no longer wake on fork pull requests whose branch shares a watched name, no longer trust the unsigned event header, and match fields exactly. CI routines also get structured `workflow` and `trigger` fields, and redelivered events collapse into one run.

### Added

- **Web:** The composer shows an out-of-credits banner and a one-click switch to a backup model. When the composer model picker is on, 1:1 chats no longer fall back to another model silently.
- **Web:** Settings → Usage shows whether each call was billed to a **Subscription**, **Credits** or an **API key**.
- Gemini 4 Live and Gemini 3.8 Live are available as Google call models.

### Changed

- **Mobile:** Archive, mark read or unread, pin, snooze, silence, sections and delete now work in every account's section of the unified inbox without switching accounts first.
- **Mobile:** Sign-in for connected apps and meeting calendars opens in your default browser, so it can use the accounts you are already signed in to there.

### Fixed

- **Mobile:** Live voice calls now send a server's saved custom headers, so they work behind proxies that require them.
- Signing in to MCP servers that allow anonymous setup but require sign-in for streaming no longer fails with `invalid_grant`.
- Routine `command` and `files` watches keep the computer awake until they finish, instead of failing when it went idle mid-watch.
- Bots no longer copy a sent image's filename into later replies.
- Organizations on plans with included AI credits no longer get the reminder to connect their own model key.

## [0.44.1] - 2026-12-26

### Security

- Auto Review now requires owner-authored words on all non-owner runs (including shared-channel messages from other people, tickets and bot-to-bot messages) and asks a person when none exist, rather than treating third-party prompt text as the owner's request.
- Disabling `shell` for a bot now also disables `browser_run`, and `page.goto` inside `browser_run` stays on the current site so opening a new site still goes through `browser_navigate`.
- Pipedream app trigger subscriptions keep the server-selected connected account authoritative over trigger config, and non-owner shared-channel `run_subagent` calls can no longer override `thinking_level`.

### Added

- **Mobile:** Pin and unpin chats across every signed-in server directly from the unified inbox, with each server's pinned chats shown as avatar tiles at the top of its section.

### Changed

- **Mobile:** The in-person meeting screen is now a Voice Memos-style recorder with a live microphone waveform, elapsed timer and in-place record/stop button.
- **Mobile:** The unified multi-account inbox renders cached chats immediately on launch and when navigating back from a chat, refreshing in the background.
- **Web:** Routine app triggers now use a single **App** picker with icons and human-readable labels for both connected accounts and connectable apps.
- Bot-to-bot runs keep a consistent tool surface across peer intents for better prompt-cache reuse.

### Fixed

- Interrupted turns resume at the interrupted model request with completed tool results instead of replaying completed tool calls.
- Computers whose sandbox filesystem remounts read-only are now treated as damaged and stopped cleanly when screen control ends, so they can recover on the next start.
- **Mobile:** Legacy $15/$144 App Store and Google Play subscriptions stay separated from the $20/$192 unified Standard plan with monthly AI credits.
- **Mobile:** Empty-state and retry actions stay centered and scale cleanly at large Dynamic Type sizes on iOS.

## [0.44.0] - 2026-12-26

### Security

- In shared Slack and messaging channels, people other than the bot's owner can now use only a fixed set of safe built-in tools. They can no longer reach the owner's connected apps, computer, private pages or bot profile.
- Telegram Business chats are now visible only to the person whose Business account they came through, and they no longer run on a bot's computer when other Space members can reach that bot or computer.
- Sign-in, sign-up, password reset and emailed-code requests are now rate limited per email address as well as per IP address.
- Live voice screen control now respects a bot's disabled **Use my computer** setting, and a one-off **Allow once** screen approval in chat no longer turns into a standing live-control grant.

### Added

- Routines can trigger on push events from any connected app that supports them, with trigger discovery and per-trigger settings (such as a repository or channel) in the Routine Editor and in chat. See [routines](docs/routines.md).
- **Self-host:** Optional native GitHub App trigger for routines, with one webhook endpoint for all installed repositories. It stays off until `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` and `GITHUB_APP_WEBHOOK_SECRET` are set.
- **Web:** **Erase computer** in a computer's actions menu permanently deletes everything on it and starts it empty, keeping the bot and its chats.
- **Web:** **Show chat** in a bot's fullscreen computer view puts the chat beside the live screen.
- Bots can run scripted browser automation against their logged-in browser with `browser_run`, and `browser_act` can now scroll, press keys, wait and type without a target.
- **Mobile:** CSV and TSV files open as a scrollable table with pinned headers, and TSV files can be attached on every app.
- Each bot's Slack replies now show that bot's own name instead of the Slack app's name.
- **Self-host:** Postiz is offered through Postiz's Public API with an API key on self-hosted domains, where Postiz's MCP sign-in does not work. See [integrations](docs/self-host-integrations.md).

### Changed

- Collections are out of Labs for everyone. Existing Kanban boards, tickets and comments move into Collections automatically, and collection record changes now emit Space events that routines can react to.
- Approvals now follow one model: **Ask**, **Auto** or **Never ask**, plus **Block**, **Ask** and **Always allow** rules. Bespoke per-tool overrides are gone, **Never ask** is respected, and direct URL visits, connector reads with arguments, paid requests to a URL and routine instruction changes follow the same modes. See [approvals](docs/approvals.md).
- Routine runs can update and reschedule their own routine and offer follow-ups.
- Live voice screen control with a bot works in **Ask** and **Auto** mode by approving each action as it happens on the desktop.
- Routine Git webhook URLs and keys can be copied directly from the routine row in chat.
- Live activity shows plain-language labels such as "Generating video" for every built-in tool.
- Bots with custom photo avatars get a stable color for their chat bubbles instead of gray.
- **Web:** Video attachment buttons appear on hover, and videos can open in fullscreen before playing.
- **Web:** MCP connect cards show **Not now** and **Connect** side by side, with **Connect** on the right.
- Faster chat responses and better prompt-cache reuse, including deferred connector discovery for routine, webhook and bot-to-bot runs and fewer database round-trips per model call.
- **Self-host:** Docker computer file operations now have output and time limits so large or stalled transfers fail cleanly. See [Docker computers](docs/self-host-docker-computers.md).
- **Self-host:** The bundled Caddy config keeps each Space's API requests on the same replica.
- **Self-host:** Security fixes are provided for the latest stable release.

### Removed

- The legacy Kanban board and its bot tools; `/app/board` now opens Collections.
- The per-run checklist tool and per-routine item tracking. Bots use scratchpads and workspace files instead.

### Fixed

- A Telegram Business message that Telegram resends after the owner links another bot is answered only once.
- Bots keep the redacted results of `secret_request` calls in later turns instead of seeing only "Succeeded.".
- Computers left starting after a server restart now show an error so they can be started again, and slow providers no longer cause a second start to take over a computer that is still being created.
- An oversized backup refusal is kept when the computer is used during the save, so a later start asks for recovery instead of restoring an older backup.
- Large workspace restores on Boat computers finish faster and no longer time out or restart from zero during deploys.
- **Mobile:** Single line breaks in bot replies are kept, and a table that directly follows a line of text renders as a table.
- **iOS:** The chat header, cards and media line up with the chat column on displays with a side navigation rail, and the share button is centered.
- **Linux:** The desktop app uses the native window frame.

### Self-host upgrade notes

- Existing Kanban boards migrate into Collections automatically when the worker starts after upgrading.
- Runs that relied on removed approval overrides may now ask for approval for URL visits, connector reads with arguments and routine instruction changes. Add **Always allow** rules or use **Auto** mode with an approval reviewer for unattended routines.

## [0.43.0] - 2026-12-25

### Security

- Telegram Business mode now answers private chats only when the connected business account owner also owns the linked bot; otherwise messages are ignored.
- Google and Apple sign-in no longer join the first account created from the setup link while its email address is unconfirmed, even after its server-admin grant is revoked.
- When an organization disables **Allow permanent approvals**, bots ask before every command or screen action on a member's own computer instead of reusing earlier **Allow in this space** approvals.
- Unattended routines now ask for approval before acting on your computer in **Ask** mode or in **Auto** mode without a configured approval reviewer, instead of reusing an earlier interactive-chat approval.
- Updated `parse5`, `domutils`, and `es-toolkit` to address high-severity security advisories.

### Added

- [Routines](docs/routines.md) can subscribe to push events from connected apps—including direct Gmail notifications and Composio apps—through the Routine Editor or `schedule_create`, instead of polling on a timer.
- Connect a read-only 1Password vault in Settings → Vault so bots can fill website logins and authenticator codes. See [external credentials](docs/external-credentials.md).
- Choose a read-only Bitwarden or Vaultwarden collection and which bots can use it directly in Settings → Vault instead of editing JSON. See [external credentials](docs/external-credentials.md).
- Choose **Chat Completions**, **Responses**, or **Anthropic Messages** per model on a personal OpenAI-compatible connection and when adding shared organization models. See [models](docs/models.md).
- Choose an image model on an existing personal OpenAI-compatible connection to generate and edit images.
- Opt in on OpenAI-compatible model connections to send a stable session ID per chat for gateways that route sessions upstream.
- Turn off audio transcription on personal self-hosted voice connections while keeping read-aloud enabled. See [voice and calls](docs/voice-and-calls.md).
- Bots using Hindsight [memory](docs/memory.md) can opt into Hindsight 1.4 Sessions for batched memory extraction, and finished turns are now sent to memory providers immediately after a reply commits.
- Bots and routines can refresh the records and figures on a [page](docs/pages.md) without editing or resending its layout.
- Bots can choose a `thinking_level` per subagent in `run_subagent` without changing their own model or thinking level.
- [Routines](docs/routines.md) triggered by Space events or webhooks can emit further Space events (`emit_event`) in multi-stage chains up to the shared hop cap.
- Opened HTML artifacts can call `window.print()` to print or save as PDF from the sandboxed viewer.
- **Mobile:** Reorder accounts and collapse individual accounts in the multi-account inbox.
- **Self-host:** S3 file storage can authenticate with an AWS IAM role (`OBJECT_STORAGE_AUTH=federated-identity`) using a mounted identity token instead of a stored access key. See [storage](docs/self-host-storage.md).

### Changed

- Hosted plans now combine built-in AI usage with unlimited connected own keys or subscriptions in a single tier ladder (Standard, Pro, Max, Ultra), showing usage as credits and percentage meters.
- First-time model setup now uses the quick provider-shortcuts picker everywhere on web and mobile.
- **Web:** The sidebar keeps showing the latest message preview while a bot is working instead of replacing it with "Working…", and the Snoozed and Archived shelves scroll with the chat list instead of staying pinned at the bottom.
- **Android:** Model provider sign-in now opens in a full-screen browser tab instead of a half-height sheet so keyboards and app switching don't interrupt sign-in.
- Bots search app catalog descriptions in `find_tool` and check for connectable apps or MCP servers before falling back to the browser or external APIs.
- Improved prompt-cache reuse and reduced token overhead across turns by keeping shared instructions and built-in tools ahead of per-bot sections, deferring rarely used built-in tools to `find_tool`, using 1-hour Anthropic cache retention for 6–55 minute routines, placing cache breakpoints across consecutive user turns and anchor boundaries, and trimming older tool-result retention.
- Reduced chat response startup latency by skipping already-compacted history rows, overlapping history, image, and model startup reads, keeping deferred connector discovery across resumed checkpoints, and deduplicating per-turn database queries.
- **Self-host:** Automatic server updates now require 8 GiB of free Docker disk space before downloading images (down from 10 GiB), while keeping the 3 GiB reserve before replacing services.
- **Self-host:** When an API or worker host disappears unexpectedly, PostgreSQL now drops its database locks within about a minute and surviving workers reclaim its queued jobs and named queues within minutes instead of waiting four hours.
- **Self-host:** Background model sign-in expiry checks skip inactive accounts with no active routines or recent runs and label their credential reads distinctly in audit logs.

### Fixed

- Bots using Keenable as their web provider can fetch web pages again after Keenable switched `fetch_page_content` from `url` to `urls`.
- Web search now falls back to the next configured provider when SearXNG's engines are blocked or time out instead of treating the empty result as nothing found.
- Pasting a full `/v1/messages` URL when connecting a compatible model server now extracts the base URL instead of failing with 404 errors.
- Compatible model connections now respect server cooldowns and try backup models, retry once with a supported reasoning level when a requested level is rejected, and shorten history to retry once when a server reports a smaller context limit on an oversized prompt.
- Malformed non-JSON or incomplete 2xx responses from remote MCP OAuth servers are now reported as upstream refusals instead of internal server errors.
- Bots asked to run commands on your computer now discover `user_computer_shell` and `user_computer_list` through `find_tool` and preserve final output from running commands.
- Importing a Hermes agent now rewrites `[SILENT]` to `NO_RESPONSE` in imported instructions and routine prompts so silent routines stay quiet instead of posting `[SILENT]` in chat.
- Editing a saved WhatsApp (Linq) connection in Settings → Messaging now keeps its configured markets instead of resetting to the default list.
- Stale "sandbox gone" or "sandbox paused" screen errors no longer cancel an in-flight computer start or mark a replacement computer as stopped.
- Steering replies sent while you are taking over a bot's screen now stay held for takeover across worker interruptions and wake reliably once the computer is released.
- Reconnecting clients now replay missed notification checkpoints instead of falling back to a full refresh, and realtime listener disconnects are properly tracked.
- **Mobile:** Fixed a false "Unsent messages" prompt when switching accounts or servers in the multi-account inbox when no unsent messages are waiting.
- **Windows:** `pnpm dev` now starts when pnpm is installed by Corepack as `pnpm-native.exe`.

### Self-host upgrade notes

- Telegram Business accounts linked to another member's private bot stop receiving replies until linked to a bot owned by the account owner.

## [0.42.0] - 2026-12-24

### Security

- Passkeys now require a fingerprint, face or PIN check on the device or security key when registering and signing in.
- Server admins must sign in first and link a sign-in provider in Account settings instead of having a matching email address link one automatically.
- Password reset links and emailed sign-in codes are withheld from the first server-admin account created by the setup link until its owner confirms the address while signed in.
- **Self-host:** Directory provisioning (SCIM) requests no longer clear rate-limit counters for sign-in, emailed codes and password resets.
- **Self-host:** Security and activity logs now tell Google, Apple and SSO sign-ins apart, record who started a server update, record server messaging, shared MCP server and MCP client changes, and show both the member and old-to-new role on organization role changes.
- Unusable bot and GitHub webhook credentials are rejected before reading the request body or loading a bot.

### Added

- Bots can publish Space events (`emit_event`) and routines can subscribe to event topics with optional filters, so one event can trigger any listening routines in the same Space.
- Bot Settings now has a **Permissions** section with a per-bot **Use my computer** switch, and bots can run scheduled computer routines alongside webhook and event routines with full access to chat history, memory, skills and connectors.
- Bots can ask multiple-choice questions where you select several options, add a custom answer, or both.
- Mute a bot per member in shared Spaces, so silencing a bot no longer mutes it for teammates.
- Bots can use Gemini Helium (`gemini-helium`) with Google and compatible providers.
- Choose GPT Live 1.1 or 1.2 for live voice calls with an OpenAI key, including on mobile, with each model showing only its own voices.
- Spaces can connect Caura as an optional memory provider, and optionally index new Rakazo notes in Caura or Honcho.
- Connect a Telegram Business account with opt-in Telegram Business mode so a linked bot can answer private chats on it.
- Bots on E2B computers can use the page tools (`browser_navigate`, `browser_snapshot`, `browser_act`) on the live browser.
- Bots can patch existing skills and create, edit or remove supporting files inside a skill.
- **Apple Watch:** Start speaking while a live call connects so your opening words reach the bot once ready, and turn the Digital Crown during a call to adjust volume.

### Changed

- Notification sounds are enabled by default for all message notifications, while keeping per-bot mute and OS or in-app settings to silence them.
- Bot email recipient approvals are enabled by default for bot mailboxes so verified owners can approve new recipients from chat or bot settings.
- Native Mac and mobile device app tools (Messages, Mail, Calendar, Reminders, Notes, Contacts, Location) now use the standard approval modes and per-tool rules in Settings → Approvals instead of per-action OS dialogs.
- iMessage providers (Sendblue, Linq and Photon) now share consistent group chat, typing receipt and attachment support.
- Hanging up a voice call ends it without starting another bot turn.
- Chat turns start faster by deferring MCP and Composio account discovery until needed, reusing tool definitions and reducing database round trips before the first model request.
- Bots keep a checklist on long tasks to continue unfinished work within the same run, and can decide when a delegated bot reports directly to you without repeating the answer.
- OpenAI-compatible connections read each model's reported limits, image support and reasoning levels when saved.
- With incremental backups on, Boat computers skip unchanged small files and stay on `/tmp` until free disk space drops below 16 MiB, falling back to shared memory without `/tmp` writes when full.
- Verified prompt prefixes stay available for longer after idle gaps on providers that report cache reuse.
- **Mobile:** Standard subscriptions prefer App Store and Google Play billing when available, while monthly AI credit plans use Stripe and show the monthly credit amount on the paywall.
- **Self-host:** Self-hosted updates check Docker disk space before downloading images, verify installed Node native addons before rollout without restarting healthy services on failure, and keep automatic rollback active for two minutes if replacement containers restart.
- **Self-host:** Source checkout backups include remote computer homes, retained versions, artifacts and page images when object storage is configured, and restore without overwriting existing objects.

### Fixed

- A bot computer keeps its unsaved files when its previous start was killed, and on a Mac without Docker, keeps its unsaved files after a restart, saves and stops running computers when the desktop app quits, and reports when a VM could not be removed.
- Pressing **Run now** while a routine is already working returns to that run instead of starting a duplicate.
- Scheduled runs stopped by the loop guard are marked as failed instead of complete, and bots continue independent work after a read error.
- History compaction retries instead of overwriting the summary when the model replies with an implausibly short answer.
- Bots can keep using a saved website login in later turns of a chat instead of failing with "Login is unavailable".
- A bot's live screen no longer gets stuck on "Connecting to the screen" on computers where the D-Bus session bus held the screen lock.
- Bots in a group chat can hand off the next stage after an untagged message, and you now get a notification when a teammate's update leads a bot to message you.
- In shared Spaces, each turn sent to a memory provider keeps the speaker's name even when only one person spoke in that turn.
- Recurring CalDAV meetings match moved or cancelled occurrences saved in another time zone, find occurrences shifted beyond the normal scan window, and keep durations accurate across daylight-saving changes.
- Meeting links copied from the Zoom web client (`/wc/<id>/join` and `/start`) are accepted.
- Very large web pages decode HTML entities instead of showing raw codes such as `&amp;` and `&#39;`, and right-to-left or split shekel checkout totals are read on longer pages.
- Spoken replies say both numbers around a slash (such as `4.5/5.0` or `3.11/3.12`) and keep speaking text and punctuation that follow a bare link.
- Chat tables sort amounts in `¥`, `₹`, `₩` and other currencies by value, and sortable page tables sort dot-grouped whole numbers (such as `1.234.567`) correctly.
- Brief reconnects resume Space and organization notifications without a full reload, and wait 45 seconds before showing the connection warning during session retries.
- An interrupted phone app usage query stays bound to the original phone instead of re-resolving to another phone with the same name.
- ACP turns return unknown-tool guidance instead of stopping when a CLI calls a deferred Rakazo tool directly.
- Kubernetes computers wait out temporary API outages during an exec instead of failing the computer.
- **macOS:** Observing a Mac app captures a browser's main window instead of a toolbar strip or address-bar popup.
- **iOS:** Pauses between sentences in live voice replies on iPhone and Apple Watch match the speaker's natural pause length instead of adding network-jitter delay.

### Self-host upgrade notes

- Passkeys now require user verification (fingerprint, face or PIN). Security keys without a PIN or password managers that do not verify the user will be rejected; affected users can set a PIN on their key or sign in with another method.
- Server admins must sign in and link Google, Apple or SSO in Account settings before disabling password sign-in, as matching email addresses no longer auto-link providers for admin accounts.
- Organization role-change audit log exports now store the member's email in `targetLabel` and the new role in `metadata.newRole`.

## [0.41.0] - 2026-12-23

### Security

- Approval cards mark hidden and text-direction characters, and show a typed `\u{…}` escape differently from a real one, so a command or address can't look different from what will actually run.
- A bot reactivating an idle computer counts toward the computer limit, so two bots can no longer bring two computers into use under a limit of one.
- A call that needs live audio ends when the browser can't open a live connection, instead of falling back to ordinary speech playback billed to another account's credit.

### Added

- Ask a bot for an expense tracker, a CRM or a trip planner and it builds a page you can work in. People and bots share its records. Pages start private and can be shared with named people or the whole Space, to view or to edit.
- Type `/diagnose` to see why a reply was slow or failed: how long it waited to start and which tool calls were slow. Reply to an older message first to check that turn instead.
- You're warned a few days before a model subscription sign-in expires, in chat, in Settings → Models and with a one-time notification. When a reply fails because the sign-in expired, the chat offers **Sign in again**, then **Try again**.
- Owners can approve a new email recipient for a single send or save it for one bot, after seeing the subject and message.
- Messages from people and attachment captions show common Markdown formatting. You can switch any message back to its original text.
- Quitting and reopening Rakazo returns you to the bot or group chat you had open.
- Typing `@` in a single-bot chat shared with the whole Space suggests teammates. A message addressed to a teammate doesn't make the bot reply.
- Bot mentions in sent messages show the bot's avatar and name. Select one to open that bot's chat.
- OpenCode Go and OpenCode Zen connections can use Jev 1.16 and Gemini Decision 2 as decision models for approvals.
- The Vault imports RoboForm and Blur CSV exports.
- Optional Chrome browser session sync keeps the signed-in websites you choose available on your Rakazo computers, even while your laptop is asleep. It stays off unless the server sets `BROWSER_SYNC_ENABLED=true`.
- **macOS:** Bots can press supported controls in a background window while you work in another one. Actions that bring a window to the front ask for approval once, and if you start using the bot's window, the bot looks at it again before acting.
- **iOS:** Subscribe to the Standard own-key plan, monthly or yearly, with an Apple in-app purchase.
- **Mobile:** Turn on "Show all accounts in inbox" in Account settings to see chats from every signed-in account in one inbox. Tap a chat from another account to switch to it.
- **Mobile:** A bot can speak with any voice installed on the phone, including voices in other languages.
- **Self-host:** Set `PLUGIN_REGISTRIES_ENABLED=false` to stop the server reading the public plugin registries from GitHub, and `RELEASE_CHECK_ENABLED=false` to stop the admin page checking GitHub for a newer release.
- **Self-host:** If you build and sign your own Android app, set `PASSKEY_ANDROID_PACKAGE` to its package so passkeys work in it.

### Changed

- When bots message each other, the web chat shows one collapsed line per teammate, such as "8 messages with Researcher". Find in chat still matches text inside it. When one bot hands work to another, you hear the result only from the bot that asked.
- In shared chats, only your own messages sit on the right. Each teammate gets their own tinted bubble and avatar, and bots keep plain bubbles with their colored name.
- New bots give short replies by default, and the setting moved from Labs to Settings. In short reply mode, bots send a short update before starting longer lookups.
- With incremental backups on, an interrupted backup picks up where it stopped, Boat computers send only the files and parts of files the backup doesn't already hold, and later backups the same day finish sooner.
- A routine pauses after its first failure when its model subscription sign-in has expired, instead of failing five times first.
- When the model provider blocks a request, the failed run says so and what to do next. When your own computer provider account stops a computer from starting, the message says so instead of asking you to try again later.
- Voice calls say aloud when a request fails and then go back to listening.
- Calendar times, day headings and range titles follow the app language instead of the browser or device language.
- React, Reply and More sit right beside approval, question and connection cards.
- Opening a chat in another Space shows it as soon as it loads, without freezing the old screen.
- A working bot's animated avatar uses about half the CPU and GPU it did before.
- After an update, idle tabs reload at different moments over ten minutes instead of all at once.

### Fixed

- A lost computer whose newest files were never backed up asks for recovery on its next start, instead of quietly starting from an older backup or a blank disk.
- A bot that needs its computer during a long backup gets it, instead of failing with "Computer is busy". An interrupted Boat backup no longer leaves large temporary files that fill the disk.
- Runs retry or switch to the backup model when a model gateway reports that the provider behind it failed.
- Auto Review and channel conversations use the API protocol set on an OpenAI-compatible connection, so a connection that only serves Responses or Anthropic Messages works again.
- MCP tools whose inputs use Unicode patterns or accept any JSON value no longer refuse valid calls.
- Follow-up turns reuse earlier conversation after a turn where the bot found a new tool.
- A tool that returns a long list gives the bot a shorter list that still reads correctly. Whole items are left out of the middle, the bot is told how many, and the cursor for the next page is kept.
- Resuming a routine right after pausing it no longer loses its next scheduled run. Scheduled jobs imported from Hermes keep the time zone Hermes ran them in.
- CalDAV meetings that give their length as a duration end at the right time, so bots join them again.
- Sendblue sends wait as long as Sendblue asks after a rate limit. Sendblue and Telegram sends refused for good are no longer retried.
- If the server crashed right after a teaching session started, the bot's chat could stay blocked for everyone. Reloading the page while teaching keeps the recording state.
- Generated videos up to 50 MiB reach the chat, and longer replies read aloud with a Gemini voice play.
- Replies from bots set to short texts stream again when "Stream replies" is on. A new live voice call no longer starts by answering something from an earlier conversation. Interrupted replies no longer repeat part of a sentence when they resume.
- Runs no longer fail when recording model usage has to wait for other calls in the same organization.
- With content encryption on, server memory no longer grows with every saved message. The server no longer keeps each paused run's saved turn in memory or recounts the same conversation's tokens before every model call.
- Saving a field after switching records no longer writes unsaved values from the previous record. Board drags, group totals, undo, select option titles and dates in time zones that skipped a day behave correctly in collections.
- Editors for calendar events, groups and review reasons stay open while saving, so a failed save can be retried and later edits aren't lost.
- A skill update that fails partway restores the skill's earlier files. Deleting a memory document no longer removes a newer version you haven't seen. Removing one draft attachment no longer deletes a file another attachment still uses.
- In a checklist with repeated labels, checking one item no longer checks another.
- Clicking a footnote in a bot reply moves to the note instead of opening a new tab. Mail stays on the open conversation when a refresh reorders the list. Mail form fields have screen reader labels.
- **Desktop:** If checkout doesn't open in the browser, you can reopen or copy the link and come back afterwards. The first window fits small screens.
- **Mobile:** Signing in no longer loops between the sign-in screen and the inbox, and a dropped connection during startup is retried instead of showing a billing error.
- **Mobile:** In Mail, Back and swipe close the open conversation instead of leaving Mail and losing your reply.
- **Mobile:** Queued messages and cleared drafts survive interrupted saves correctly, and a second finger can't send or discard a hold-to-talk recording.
- **iOS:** The app no longer freezes for a few seconds while syncing with the watch, and live voice replies break up less.
- **Android:** Calendar entry alerts with three actions can be closed, and phone calendar tools list calendars that have no name.
- **Self-host:** When Docker Compose replaces an API replica, its live connections close gradually instead of all reconnecting at once.

## [0.40.0] - 2026-12-22

### Security

- **Desktop:** The point overlay no longer exposes Electron's IPC channel to the page it draws on.
- Hosted accounts need an active subscription or trial to create an API key. Starting checkout alone no longer allows it.

### Added

- Type `@` in a group chat to tag people, bots or both. Everyone can still read the message, but only tagged people get alerts and only tagged bots reply.
- Bots can use Claude Opus 5.6 and Claude Sonnet 5.6 with an Anthropic connection, and the Claude defaults now point at them.
- Files a bot attaches to its answer are sent into the Slack thread or DM the request came from.
- **Self-host:** After connecting Gmail with your own Google OAuth client, Calendar and the other built-in Google services connect through Google sign-in without entering the client ID and secret again.
- The computer panel shows how much to move out of a workspace when its backup is over a limit.

### Changed

- Finished answers are delivered as soon as the run ends instead of waiting for the workspace backup. Short replies arrive whole instead of streaming in.
- Bots stop retrying lookups that hit a rate limit and answer with what they already have.
- On a Team Computer, file tools accept paths such as `../../shared/notes.md`, resolved from the bot's home like its shell. Paths outside the Team root are still refused.
- The shell safeguard on shared Team Computers allows commands that run on another machine over `ssh`.
- Bots check their open tasks, routines and skills directly instead of looking up the task tool first.
- When you say you're about to paste a draft and then ask for something else, the bot does the new request.
- First credit purchases for hosted organizations are capped at $100. Organizations that have paid before can still buy $200.
- The quote editor opens with an empty comment field and no placeholder.
- **Mobile:** Sent messages show right away at full opacity, without a "Sending…" caption.

### Fixed

- Large workspaces back up and restore without needing a full temporary copy on the server, stream files too big for the computer's spare disk, and get enough time to finish every archive part. Backups on a nearly full disk no longer fail.
- A computer update or rollback no longer replaces the original disk, or switches to an earlier backup, when that would hide newer unsaved work or select a backup with missing or truncated parts.
- Deleting or archiving a bot no longer wakes its sleeping computer.
- Cancelling a run stops it waiting for its computer to start.
- Many bots starting at once no longer fail to create their computer's network.
- Follow-up turns keep reusing earlier conversation after messages with images.
- Editing a provider login no longer overwrites a newer name or note.
- The routine editor's model picker shows the models and credentials of the routine's own Space.
- **Mobile:** Collection records format titles and values the same as on web.
- **Mobile:** Leaving the plugin screen stops a pending app connection instead of showing "Connection pending" later.
- **Self-host:** An upgrade stops and names the index when a retried migration would skip an interrupted concurrent index build.
- **Self-host:** A migration with a comment mentioning `commit` or `concurrently` can retry a lock timeout instead of failing the upgrade.

### Self-host upgrade notes

- Upgrading from a release before 0.39.0: update every messaging worker before sending Slack attachments, so older workers don't read an attachment as an empty message.

## [0.39.0] - 2026-12-21

### Security

- Run secrets are removed from prompts, responses, tool arguments and tool results before content tracing sends them to a tracing collector.
- Voice provider key checks stop if the provider redirects the request, so the API key is not sent to another host.
- **Self-host:** Servers set to SSO only (`AUTH_PASSWORD_ENABLED=false`) with OIDC configured now turn off Google and Apple sign-in, even when their credentials are set. Before, people could still sign in without the identity provider.
- **Self-host:** OIDC discovery no longer follows redirects to a different origin. A separate HTTPS discovery host can still be configured explicitly.
- **Self-host:** A custom `WHATSAPP_API_URL` must use HTTPS. Leaving it blank still uses the default endpoint.
- **Self-host:** The app image no longer includes an unused native TypeScript compiler that carried an outdated Go standard library flagged by vulnerability scanners.
- Listing development sandboxes no longer shows template names and descriptions from other connections in the Space when no provider connection resolves.
- **Mobile:** The inbox and chats stay locked until the billing check for the current session and Space passes. A failed check shows "Could not load billing" with "Try again".

### Added

- Pin an open Page to the chat, the sidebar, or both.
- **Web/Desktop:** Click a helper's compact row in chat to open its assignment and response in a read-only side panel.
- Send `/compact` on its own to compact the chat in place when the agent CLI in use supports it.
- Saved routines can finish quietly, with no message, when every check passes and there is nothing to report. Later chat history shows a short marker for a saved script's run instead of its full code.
- Set up an MCP server's OAuth client directly from the chat card. **Your apps** shows which MCP account needs OAuth setup, sign-in or attention.
- Custom model servers show readable model names in connection settings, role selectors, chat and Usage, with search by name or ID.
- Server admins can set an OpenAI-compatible server as the default model with **Server URL** and **Model ID**.
- The computer panel shows when a workspace backup was skipped and which limit blocked it.
- `GET /api/v1/models` returns an `avatar` path for each bot, which can be fetched with the same API key.
- **Self-host:** Google or Apple sign-in can be offered with passwords disabled and no OIDC provider. Set `AUTH_SOCIAL_ENABLED=true` to offer them alongside OIDC.
- **Self-host:** New `DB_POOL_IDLE_MS` closes idle Postgres connections in the API and worker. Leaving it unset keeps the current behavior.
- **Self-host:** Incremental workspace backups, off by default. A small edit re-uploads only the changed parts instead of the whole backup.

### Changed

- Open work shows only task titles. Expand a title to read its notes. When you check off a task, the bot is told on your next message.
- Calendar, reminder and routine results show local times with the UTC offset.
- **Desktop:** On a local desktop server, **Let bots use this computer** pairs the computer while bots stay in their Private or Team sandboxes. Direct execution moves to **Where should bots run?**.
- Scheduled file and command watches that find no change let the computer sleep soon after the check ends, and slow watch commands are no longer cut off by the sleep timer.
- After a second failed workspace restore, the computer stops starting automatically and keeps the saved workspace until you choose **Recover**.
- Voice chat checks your access before answering questions about what it can do, and says when a delegated request fails because of model billing.
- New NVIDIA selections recommend Nemotron Lightning, and speech and safety models no longer appear in chat model discovery.
- Workspace backups move less data and upload in parallel, and split into smaller archives when the computer is short on temporary space.
- Follow-up turns reuse more of the earlier conversation, so continuing a chat is faster and cheaper.
- **iOS:** Visual polish across Settings, Models, Billing, Activity and New routine, and the bot-to-bot conversation header uses native glass on iOS 26 and later.

### Fixed

- Files a bot wrote before a model error, or while the server was shutting down, are saved in the computer's workspace backup. An interrupted save is handed to the next worker instead of being lost.
- A failed backup archive with no error details no longer replaces the last good backup.
- A computer that lost its provider reference no longer wakes to a blank desktop. It shows the recovery error and keeps the original disk.
- A computer whose last backup was skipped, or whose recovery timed out, keeps its current disk instead of falling back to an older backup.
- When the Code Mode runtime or its files are missing, bots use direct tools instead of choosing a script that cannot run.
- Restoring a workspace works on filesystems without atomic directory exchange even when the destination already has files.
- When two people wake the same team computer at once, the second request waits for it instead of reporting a busy computer.
- A computer no longer shows as running, or as running with unsaved changes, after another worker has taken it over.
- A watched path that no longer fits the bot's workspace pauses the watch before it starts a computer, and a watch edited while the computer starts no longer runs its old check. Incomplete command output no longer reports a false change.
- Follow-up messages keep the earlier tool exchange after approvals, card answers, progress updates, MCP connection cards and messages sent to other bots.
- Chats with hidden work steps after the last visible reply no longer keep coming back to Unread.
- MCP tools whose results use the JSON spelling of their declared enum values no longer fail output-schema validation.
- Remote MCP servers that use carriage-return-only event streams or mixed-case stream types now connect.
- First requests to some new models no longer fail on the reasoning field or on provider input limits.
- `MODEL_STREAM_TIMEOUT_MS` also limits the wait for response headers on Gemini and Vertex AI.
- Gemini Live no longer speaks before the caller does.
- Work waits for the database to recover instead of failing when a connection-limit error arrives grouped with other errors.
- A Boat computer is no longer created twice when its create response comes back incomplete.
- A long command in a development sandbox no longer loses its machine at the idle deadline, and saving a template no longer races cleanup.
- Text cut to a length limit no longer ends in half a character.
- A slow save no longer overwrites newer input in connected account renames, the chat app editor, changelog dismissals, and on mobile the Space overrides and voice choice.
- A chart is no longer replaced by another chart of the same data when a column name contains a separator.
- Composio account tools keep working if the app directory goes offline during a run.
- If the chat model picker fails to load, the draft stays usable.
- Idle Linux bot computers can sleep after a clipboard copy.
- Page print links with a trailing slash or different capitalization open the print view.
- **Web:** Scripts recover after the server briefly returns the app page instead of the script file.
- **Desktop:** On Linux, phone access prefers a wired Ethernet address over a USB one.
- **Mobile:** Mostly-Arabic replies that start with an English word read right to left, chat tables leave more room for text and prices, and dark-mode checkboxes, thread cards, Vault tabs and delete buttons display correctly.
- **iOS:** Audio returns to the default mode when moving from voice chat to mixed playback.
- **Self-host:** After a failed delivery, audit forwarding waits the full retry delay before trying again.

### Self-host upgrade notes

- If `AUTH_PASSWORD_ENABLED=false` and OIDC is configured, Google and Apple sign-in now turn off at startup. Set `AUTH_SOCIAL_ENABLED=true` to keep them.
- A `WHATSAPP_API_URL` that uses `http://` is now rejected.
- Leave `HOME_STORAGE_INCREMENTAL` unset until every server has upgraded. Turning it off later keeps existing backups readable.
- A deploy may wait up to 30 minutes for a draining worker to finish a large final workspace save.

## [0.38.0] - 2026-12-20

### Added

- Ask a side question with `/btw` in a bot chat without changing the main conversation. A "Side chat" link under the original message reopens it, in the side panel on web and desktop or in the chat screen on mobile.
- Reply to a running background helper with the Reply action on its message. Your instruction goes to that helper only and stays visible in the conversation.
- Attach an audio or video clip to a private chat message and ask about what you hear or see. Supported models get the original media, not a transcript.
- Select text on a Page and choose **Cite** to quote it, with an optional note. Collect several passages and send them with one instruction.
- Video requests can ask for a length in whole seconds. Without one, clips default to four seconds, and Rakazo checks that the selected model supports the length.
- Owners and admins can limit an organization's shared MCP server to the Spaces they choose. Existing servers stay available in every Space until an admin changes this.
- Bots can find and run skills that come with scripts, such as last30days. The first time a bot uses one on a computer, Rakazo copies its files into `./.skills/<name>/` there.
- **Desktop:** The update circle in the sidebar footer shows download and restart progress, and the update notice and Settings show when the app is restarting to install.

### Changed

- Chat links open without asking by default. To get the confirmation back, turn off **Open links without asking** in Settings → General.
- Product photos and Markdown images in chat load automatically unless you already turned them off. Turn off **Load web images automatically** in Settings to stop them.
- Chat tables are plain and roomy: text wraps, every row shows, and row numbers, paging and the toolbar are gone. Copy and expand appear on hover, and Download CSV is in the expanded view. **Mobile:** this needs the new app build.
- Plain-text diagrams in chat keep their alignment and no longer wrap on narrow screens.
- Pages scroll behind the floating title and buttons with the same soft fade as chat, and product cards on Pages adjust to narrow windows.
- Bot computers have Python 3.13 and `uv`: the desktop computer image moves from 3.11, E2B computers get it from the new template, and other remote computers without Python 3.12 or newer install it during setup.
- New installs of the last30days skill get v5.1.0. Earlier installs stay on their version until reinstalled. After five runs over at least two days, v5.1.0 asks once whether to star its GitHub repository; set `LAST30DAYS_NO_STAR_PROMPT=1` to turn that off.
- When a tool returns an error without crashing, the bot sees a failed call, so it no longer reports unfinished work as done.
- Computer backups skip the upload when the workspace matches a backup already saved that day, and restores check free disk space while they unpack.
- Restoring a saved workspace to a Boat computer is faster and works on filesystems that cannot swap folders in one step, as long as the destination is empty.
- When an MCP server rejects tool discovery or a connection test, the error shows the HTTP status.

### Fixed

- Signing in to an MCP server with OAuth works again after switching between desktop and web, or between desktop callback ports. An abandoned or failed sign-in no longer touches working credentials.
- Connecting an MCP server saves it to the Space where you started, even if you switch Spaces during sign-in.
- Gemini Live uses recent chat history when you continue a chat or resume a call.
- A queued voice reply plays as soon as the caller stops speaking.
- Approval prompts for connected app actions no longer show an account hash in the action name.
- After reviewing one bot from a multi-bot import, you go back to the picker to handle the rest.
- A bot you just left no longer posts a setup card after you move to a group.
- A late-finishing avatar upload no longer replaces a newer pick or closes the picker.
- The restore confirmation dialog is disabled if the computer becomes busy while it is open.
- Edits to one page are no longer lost if you switch to another page and edit it while the first is saving, and a slow background read no longer replaces a live page's newer data.
- Pages keep literal double asterisks inside words, and switch back to dark colors after printing.
- Calendar event and collection forms lock while saving, so edits typed after you submit are no longer lost.
- Recurring CalDAV meetings stay in their own time zone.
- A tool result no longer goes missing when an earlier malformed tool call used the same ID, and parallel tool replies stay within their size limit.
- An upload's file is kept when the connection drops just after it saves.
- If two Spaces add the same skill at the same moment, it stays in both.
- An older billing sync can no longer apply an outdated dispute and remove valid credits, and partner sales recorded during a refund are withdrawn correctly.
- Media jobs that finish while the balance is being read are counted once.
- Billing shows "<0.1" computer hours when less than six minutes remain, instead of zero.
- Model prices listed as blank or impossibly large are left out, so a paid model no longer looks free.
- A new referral code is no longer erased when an earlier billing request finishes after it.
- Pasted recipients whose display names contain escaped quotes and a comma no longer split into an extra recipient.
- Incoming mail stays in the conversation addressed to it, even when many replies in a CC'd thread match first.
- Marking a message unread updates Activity right away.
- Memory search handles rare Han characters, and emoji no longer break at resumed quotes or transcript page splits.
- Audit log exports stop at local midnight on days when a clock change skips midnight.
- When the app catalog cannot load, app search says its results are incomplete instead of reporting no matches.
- Matching routine runs are merged even when they span several pages of the queue.
- Saving a credential or refreshing a sign-in no longer briefly holds up other requests on the server.
- **Web:** Themes and assets still load when the browser's cache storage fails.
- **Desktop:** Quitting while the app is already shutting down no longer leaves the local database running.
- **Desktop:** When two windows change the app icon at the same time, the newer choice stays.
- **Windows:** Shortcuts for pages whose titles start with a reserved device name, such as `CON`, get a usable file name.
- **Mobile:** A late-finishing send no longer erases a newer draft in the mail reply field.
- **Mobile:** A document exactly at the upload limit is no longer rejected when the phone does not report its size.
- **Mobile:** Settings changed while the app is starting are no longer undone when saved settings load.
- **Mobile:** Switching accounts or servers while notifications are being set up no longer registers push to the wrong session.
- **Self-host:** Routines scheduled more than about 24 days ahead no longer run almost immediately with the in-memory job queue.
- **Self-host:** The Space transfer command refuses a bundle with anything after its end record, and refuses preview flags on the command that deletes the source Space.

### Self-host upgrade notes

- If you run bot computers on E2B, rebuild the computer template to get Python 3.13 and `uv`: `E2B_API_KEY=<your key> pnpm sandbox:e2b-template`. Existing computers keep the old template until they are replaced.

## [0.37.0] - 2026-12-19

### Added

- **Self-host:** Connect DigitalOcean once from **Admin → Server defaults** with one token. Rakazo uses it for bot computers, the default model for everyone (Kimi K2.6) and the Action Gateway for apps. **Disconnect** puts all three back to the server's defaults. See [models](docs/self-host-models.md).
- When a model hits a usage limit during a direct chat, pick another model to continue the same reply or wait for the reported reset, without starting over.
- **Desktop:** Opt into hands-free Live to compare named tabs or rows, switch to a named app and fill an empty field in one spoken request. A batch that presses a button still asks for approval.
- **Android:** The ChatGPT sign-in page opens as a sheet, so the Rakazo sign-in code stays visible above it.
- Mistral 5 Nano and Mistral 5 Flash are available in model pickers.
- **Self-host:** Try Code Mode with selected bots by setting `CODE_MODE_BOT_IDS`. The Compose and Railway app images now include Deno at `/usr/local/bin/deno` for `CODE_MODE_DENO`. See [Code Mode](docs/code-mode.md).
- **Self-host:** Optional compressed computer backups with `HOME_STORAGE_COMPRESSION=zstd`. See [storage](docs/self-host-storage.md).
- **Self-host:** Optional byte budget for tool text replayed from earlier turns, `RAKAZO_REPLAYED_TOOL_TEXT_BUDGET_BYTES`, for gateways that limit request size.

### Changed

- **Self-host:** The account created through the first-account setup link is a server admin, so it can open Admin right away.
- Bots are offered page browser tools only when their own computer can run them.
- Large Boat computers restore from verified compressed parts, and repeated restore failures pause new starts.
- Chat activity shows the bot and its current step without a ticking timer.
- Pinned chats in the web and desktop sidebar are centered and fill the sidebar width.
- **Mobile:** Sign-in buttons share one style across Google, Apple, email and passkey.
- **Mobile:** Markdown tables fill the message width and wrap long cells before scrolling sideways.

### Fixed

- Bots running on an agent CLI no longer reply to a mid-run message again and again.
- **Web:** Voice calls stay in the Space where they started when another tab switches Spaces.
- Stopping a bot can no longer be overtaken by an earlier message when a server's clock lags behind the database.
- Memory edits no longer delete a neighboring fact when a quote wraps across lines, and saving the same multiline fact on a later day no longer adds a duplicate.
- Pending sends stay visible until their chat catches up, and a late receipt no longer shows a waiting run twice.
- Deleting a chat removes its saved drafts.
- Realtime updates keep flowing when one listener fails, and reconnects respect the server's requested delay.
- Routine schedules with extra cron fields keep them when opened.
- Git diff previews keep full file names for mode changes, renames and copies.
- The weekly files filter no longer includes files from later weeks.
- Teaching recordings keep characters such as 𠮷 as typed text.
- Live speech keeps punctuation when the recognizer repeats a word.
- Page links after a code block resolve again when text uses carriage returns.
- Search results no longer show empty links such as `https://`.
- Prompt cache hints survive tool replay, so follow-up turns rebuild less history.
- Context limits written with separators, such as 8,192, are no longer misread in model errors.
- Computers stop retrying background saves of an oversized workspace for 30 minutes, and Boat computers no longer wait twice on the same snapshot.
- Readiness probes report a store outage that begins during the check.
- Calendar dates in years before 100 keep their year.
- A failed dispatch no longer lets a third handler start the same run.

## [0.36.0] - 2026-12-19

### Security

- Local artifact reads, writes and removals check the space and file ID before touching disk.

### Added

- **Desktop:** Start Live from a desktop shortcut without opening a bot chat, speak or type across apps and answer actions by voice. Live can compare several named items, switch apps more than once in a request and, on Mac, type a dictated value into a named empty field.
- Share a bot reply as a private [Page](docs/pages.md) from its More menu (long press on mobile), then use the existing Page sharing controls.
- Hotel and shopping recommendations appear as cards. Tap one to open the listing or continue a hotel booking in chat.
- Keep a cloud computer awake for 1, 4, 8 or 24 hours from bot settings, past the provider's auto-stop deadline.
- Force restart a frozen bot computer, or restore its last save, from the **Computer actions** menu beside its screen.
- New [routines](docs/routines.md) also send their final reply to the owner's linked messaging app. Existing routines keep their behavior until the owner turns delivery on.
- Run a saved routine from the play button on its list row.
- Choose separately whether a bot may speak in internal and external [meetings](docs/meetings.md). Both start off, including for existing bots. Recording and transcription continue either way.
- Callers can answer approval requests inside the web and desktop call window.
- Adding the bot's mention to an existing Slack message asks it to answer in that thread.
- Bots can send email with formatted tables, lists and links. Plain text readers still get the original text.
- When the browser reaches a new site, the bot sees the names of saved logins it may use there.
- Question cards can show formatted details such as bold labels and bullet lists.
- **Web and desktop:** Select several artifacts and delete them with one confirmation.
- **Self-host:** One `DIGITALOCEAN_TOKEN` can power bot computers, app integrations and models. See [DigitalOcean computers](docs/self-host-sandbox-providers.md#digitalocean-computers).

### Changed

- Connect Apps offers one way to add an MCP server and lets you choose which spaces and bots can use it. The chat card shows the server name and address with **Connect** and **Not now**.
- Chats show elapsed time and the last step while a reply is pending.
- Pages render charts with the same renderer as chat.
- Turning local computer access off and back on keeps the apps and commands already approved in that space.
- In team chats such as Slack, each request is answered from the conversation as it stood when the request arrived, so later messages are left to their own runs.
- Reading a bot reply on another device skips the phone alert for that reply.
- Research source preferences are saved to the bot's instructions instead of proposing website blocks.
- A live call uses recent messages in the current chat to understand follow-up questions.
- Answered question cards stay readable instead of fading.
- The **Manage other bots** switch is shown whether it is on or off.
- **Mobile:** The chat list shows "Yesterday" and the year on older dates, and unread chats in Activity show a bold name and blue dot.
- **Android:** Subscriptions are offered through Google Play regardless of install source.

### Fixed

- After a failed first model connection, the failure reason is kept and people with starter credits can keep chatting.
- A spoken answer to a bot's question is passed on in full.
- Scheduled routines can explain a missing connection in a regular reply.
- A routine's custom time of day appears in order in the time picker.
- **Windows:** Point and Ask picks and highlights correctly in browsers, Electron and WebView2 apps and over click-through overlays.
- **Mobile:** Messages waiting for a connection show as saved instead of failed, and large text files preview without loading the whole file.
- **Mobile:** Each paragraph of a mixed-direction message aligns by its own first letter.
- **Self-host:** DigitalOcean computers start, show their screen, pause and resume on new accounts. Accounts that cannot get a standard size fall back to 2 vCPU / 4 GB.
- **Self-host:** The worker heartbeat uses the system temporary directory.

### Self-host upgrade notes

- Installs that set `DIGITALOCEAN_TOKEN` for computers now also use it for app integrations. If the token lacks Action Gateway scopes, add them or its apps will not list.

## [0.35.0] - 2026-12-18

### Added

- Product cards offer **Buy** for available items with a store link, which fills an editable draft. Ordered items can show **View order**. Sending and payment approval stay separate steps.
- Collect products from several stores in a shared cart for the chat. Checkout puts the items into an editable draft and does not place an order or charge anyone.
- **iOS:** Add a Bots widget to the Lock Screen and tap it to open that bot's chat.

### Fixed

- Bots can keep reading long `secret_request` responses and other tool-specific results when they run tools found through tool search.
- A chat offers the sign-in card for an assigned MCP server even when the expired sign-in was detected earlier outside that chat.
- **Mobile:** Choosing **Reply** on a message focuses the composer.

## [0.34.0] - 2026-12-18

### Security

- Source installs and the CLI require Node.js 26.15.1 or later on the 26.x line to address a memory safety issue when parsing JSON. Official Docker images use Node.js 24.
- Markdown links that browsers resolve to another site now receive external link checks even when they look like relative paths.
- **Web and desktop:** Computer screens reject malformed addresses and loopback URLs on a different port, including implicit default ports.
- Screen proxy headers, background job logs and email template lookups ignore reserved or inherited object properties.
- Slack installation webhooks reject malformed signatures without interrupting verification.
- Updated Hono to 4.13.27 for routing and request validation fixes.

### Added

- **Web and mobile:** See [live captions](docs/voice-and-calls.md) as people speak during a call.
- Organization admins can [invite up to 50 people at once](docs/self-host-accounts.md), search members and invitations, filter activity and export matching events as JSON Lines.
- Organization owners and admins can [review monthly usage and set recurring credit budgets](docs/self-host-billing.md#member-usage-and-budgets) for each member using a shared wallet.
- **Web and desktop:** Download images from the chat preview and collapse a whole Space in the sidebar.
- **Android:** Google Play builds can offer monthly and yearly Standard subscriptions for people using their own model keys.
- **Exact on iPhone:** Answer or decline calls from the system call screen while the app is in the background.
- **Self-host:** [Kubernetes computers](docs/self-host-sandbox-providers.md) warn before reaching the configured `KUBERNETES_SANDBOX_EPHEMERAL_STORAGE_LIMIT`.

### Changed

- Tools that a trusted provider marks as read-only can run without an approval prompt. Write approvals and protections after reading external content still apply.
- Opening a request in **Needs attention** takes you to its message. Reading it clears the reminder without answering or dismissing the request.
- Shorter bot instructions use fewer input tokens on each model call.
- **Mobile:** Find **Invite a friend** at the top of the one-to-one chat menu.
- **iOS:** Page actions now use the system navigation bar.
- **Self-host:** The `:edge` image updates every two hours when main changes and advances on newer stable releases.

### Removed

- Bots can no longer publish or subscribe to bot events. [Routines](docs/routines.md) triggered only by bot events are paused. Add another trigger before reactivating them. Other triggers, direct messages and handoffs keep working.

### Fixed

- Bots can continue reading long `secret_request` responses without skipping text when conversation space runs low.
- Starting a new model sign-in cancels the previous attempt so it cannot overwrite the new login.
- Imported agent instructions keep headings inside fenced code examples out of memory.
- Failed snooze changes no longer block later changes to the same chat.
- Activity previews and mobile notifications show messages from other bots without Markdown formatting marks.
- Changing a connection no longer lets an earlier refresh restore stale voice or Composio tool lists.
- Dictation releases the microphone handlers after an error. Interrupted voice consent requests now report cancellation correctly.
- **Web:** Reloading offline after an update can use the previous cached app.
- **Desktop:** Returning from checkout refreshes your subscription even when the browser is signed out.
- **Mobile:** Login requests refresh after conflicting submissions.
- **iOS:** Tap or pull the handle below the chat title to open the call transcript.
- **Self-host:** The updater keeps deferred database changes on hold while an older API or worker still needs the original schema, including during retries.
- **Self-host:** Kubernetes computers tolerate brief API outages, explain startup timeouts and wait for the previous computer to finish saving before reusing its mounted home.
- **Self-host:** Novita and Instabox retry failed initialization. Canceling one DigitalOcean lookup no longer interrupts other requests. Failed exe.dev proxy authorization no longer leaves a screen or terminal session open.
- **Self-host:** Stripe billing accepts spaces in signature headers and respects retry dates. Task streams return HTTP 429 when the connection limit is reached.

### Self-host upgrade notes

- If running Node.js 26 from source, upgrade to 26.15.1 or later before installing. Upgrade all servers before relying on member budgets.
- The bot event migration preserves saved subscriptions and pauses event-only routines. Downgrading does not automatically resume them.
- Custom Kubernetes computer images need a numeric, non-root user under the restricted Pod Security standard. The published image already uses UID 1000.
- The [Kubernetes example](docs/self-host-kubernetes.md) now groups manifests by phase. Keep your existing PostgreSQL image digest or follow the guide to reindex and refresh the collation version when switching images.
- For [Exact iPhone calls](docs/self-host-clients.md), check that the APNs key covers each app. `APNS_VOIP_ADDITIONAL_BUNDLE_IDS` defaults to `com.rakazo.exact`. Set it to an empty value to disable additional bundles.

## [0.33.0] - 2026-12-17

### Security

- Integration page claims check the email domain and website together so unrelated tenants on a shared hosting service cannot claim each other’s pages.
- Concurrent API key requests can no longer exceed the account limit.
- Updated the MySQL driver, Microsoft Teams SDK and cookie parser to fix SQL injection, signature verification and cookie handling vulnerabilities.

### Added

- One bot can report an event that starts [routines](docs/routines.md) on several bots in the same Space.
- Select **Cite** to quote several passages in a chat, add an answer to each and send them together.
- Type `/` again to attach several skills to one message. Remove each skill individually before sending.
- Bots can read long responses from `secret_request` in parts or save the full redacted response to a file on their computer.
- **Self-host:** Docker computers include `ping` and `ip` for network diagnostics.
- Keep talking while your bot works on several tasks during a [live call](docs/voice-and-calls.md). Hear results between turns, stop individual tasks and reconnect within 30 seconds if the network drops.
- Answer a live call to hear why your bot called.
- Choose **GPT Live** under **Call model** or keep the default **GPT Realtime**. **GPT Live (ChatGPT)** uses your ChatGPT plan through an unofficial connection that requires outbound UDP.
- Choose Gemini Live 1 or Gemini Live Duplex 1 for Google voice calls. Duplex can listen while speaking.
- **Apple Watch:** Start or resume a bot call from your watch or watch face.
- **iOS:** Show metrics or lists from a private Page in a [Home Screen widget](docs/mobile-app.md). Tap the widget to open the Page.
- Choose a marketplace category when submitting a plugin.
- **Self-host:** Enable calls on [compatible Realtime WebSocket servers](docs/deployment-voice.md) with `connection.realtimeModel`.
- **Self-host:** Find instructions for granting and revoking [server admin access](docs/self-host-accounts.md) in **Settings → General**.
- **Self-host:** Set `BLOCK_DISPOSABLE_EMAILS=true` and restart the API to [block new signups from known disposable email domains](docs/self-host-accounts.md). Existing accounts keep access.
- **Self-host:** [Rehearse a Space transfer](docs/self-host-space-transfer.md) with local artifacts, Page images and bot homes before setting up object storage.

### Changed

- **iOS:** Pull down the floating call bar or tap the avatar to read the transcript. Collapse it to keep typing. Replies get quieter when you speak over them.
- **Mobile:** Retrying an unsent message shows progress and lets you know if the retry fails.
- Eligible trials using your own API key receive starter credits during setup. The Standard plan now includes 150 hours on a standard computer each month.
- Computers woken for background work go back to sleep after one idle minute.
- **Desktop:** The Point and Ask promotion is hidden from the sidebar. Existing shortcuts still work.
- Live calls start faster, use the last two chat messages for context and ask for clarification when speech is unclear.
- Bots can remember recurring requirements from individual tasks and search more saved notes. [Optional embeddings](docs/self-host-models.md#optional-memory-embeddings) support searches across languages and send readable notes, including private member notes, to the configured service.
- Services you connect yourself no longer ask separately for data sharing permission. Disconnect a service to stop sharing. Organization, hosted and Space memory services still ask.
- Approval cards identify the service requesting permission and show cleaner email previews.
- **Mobile:** Switch between signed-in accounts with one tap on the Account screen.
- **Android:** The Google Play build shows your plan and usage without offering purchases. Sideloaded APKs retain checkout.

### Fixed

- Bots can read long routine instructions in full, including text previously cut from the middle.
- **Web and desktop:** Scroll forward to newer messages after opening a search result, pin or quoted reply.
- **Desktop:** Clicking the sign-in provider again keeps the current browser sign-in open.
- **Safari and iOS browsers:** Typing in the composer stays responsive in chats with many mentions.
- Live call timers advance between messages, and mobile records the full duration at hang-up.
- Code Mode stops before a script can act on incomplete tool results and reports saved scripts that throw an error as failed.
- Cancelling one MCP connection request leaves other bots connecting to the same server undisturbed.
- A late startup response can no longer shut down a computer that has already recovered. The numeric keypad types digits when you control its screen.
- Paused routines show the latest failed test after an edit.
- **Self-host:** The disposable email filter accepts major email providers and private forwarding services.
- Meta Ads asks for an App ID before sign-in when needed. MCP sign-in respects services that do not support token refresh.
- Code Mode resumes approved actions without repeating earlier writes. Clearing a chat retires its saved routine, and queued timers run once after approval.
- Choosing monthly AI credits during onboarding opens checkout directly. People with usable credits can continue without buying more.
- Gemini and Vertex usage reports distinguish zero cache reads from missing data.
- **Web and desktop:** Send or stop messages in other chats during an upload. Stalled uploads time out.
- **Web and desktop:** Dragging a bot to the edge of the sidebar scrolls to off-screen sections.
- **Mobile:** Live calls recover more reliably after microphone stalls, audio device changes and interruptions.
- **Mobile:** Unread indicators clear as soon as the latest messages appear, even if you immediately return to the inbox.
- **Android:** Scrolling a wide table sideways no longer triggers swipe to reply.
- **iOS:** Inbox rows and approval cards use the available width, pinned chats follow dark mode and dictation retries language detection after a temporary failure.
- **Self-host:** Idle API streams use less memory over long connections.

### Self-host upgrade notes

- Save container logs you need before the next `docker compose up`. It recreates affected containers, including Postgres, and discards their old logs. Data volumes are preserved. Compose now uses Docker’s `local` driver with three 10 MB files per container. Override `logging` if you collect JSON logs directly or need another driver.
- Apply database migrations before starting the new API. The standard Compose upgrade handles this automatically.
- Included live calls now use their own rate. For custom realtime servers, add a matching [`pricing.live`](docs/deployment-voice.md#live-pricing) entry in `DEPLOYMENT_VOICE` to keep calls available. Recorded speech still works with transcription pricing alone.
- If you run multiple API replicas, route reconnects by `callId` to the same process. The bundled Caddy configuration does this automatically.

## [0.32.0] - 2026-12-17

### Security

- Rakazo redacts secrets split across tool calls in live progress, saved replies and speech.

### Added

- **macOS:** In private chats, review individual requests to use Calendar, Reminders, Notes, Messages, Contacts or Mail, or share your location once. Bots can search and read Mail and create drafts. Sending from Mail stays in your hands.
- **macOS:** Choose **Try it** in the sidebar to set up Point and Ask. Preview how to select something in another app, choose a shortcut and get help granting Accessibility access. Screen Recording is optional for text selections.
- Review and edit outgoing messages before sending with supported MCP email and chat tools and the built-in email tool.
- Choose a Gemini or ElevenLabs speech model in Voice settings, see which model the default uses and look up a Fish Audio voice by ID.
- **Web and desktop:** Reorder bots by dragging or using the keyboard and open right-click menus across Spaces, including in the collapsed sidebar.
- **Self-host:** Settings → Messaging shows which chat apps still need server setup. Operators can [grant a verified account permission to configure them](docs/self-host-integrations.md#messaging-apps) without granting full server administration.
- **Self-host:** Set [`RAKAZO_MAX_PARALLEL_SUBAGENTS`](docs/self-host-configuration.md) to change how many subagents each bot can run at once. The default remains four.
- Meetings show setup guidance, start captions sooner and let you choose **Stop and send** to ask a bot for a transcript summary.
- Scheduled routines can ask questions from MCP tools. Questions from subagents appear in the parent chat.
- **Web and desktop:** Preview custom avatar styles and right-click a bot avatar to download it.
- **Mobile:** Authorize MCP connections from chat and swipe through images in full screen.
- **Self-host:** Optional [code mode](docs/code-mode.md) lets bots combine tool calls in sandboxed JavaScript and reuse scripts in routines. To enable it, install Deno 2 on each run server, set `CODE_MODE_DENO` to its absolute path and restart those processes. Stock images omit Deno.
- **Self-host:** **Server update** in the admin panel explains failures in manual and scheduled updates.

### Changed

- Subagents waiting for answers no longer prevent a bot from starting other work.
- Bots see publication dates when available in web search results. The page reader preserves paragraph breaks, table rows and link destinations.
- Bots and subagents look for repository instructions and relevant local skills before working on code.
- Imported bots use configured connectors for recognized MCP services. Approval cards show service logos.
- **iOS:** The Bots widget shows photo and illustrated avatars, shorter statuses and a reply badge when a bot needs an answer.
- When an included live voice call cannot connect, you can choose whether to share audio with an approved backup provider.
- **Settings → Usage** marks incomplete totals with a plus sign when only some calls report a figure.
- The mention picker shows bots first, followed by connected apps with their logos.
- Gmail approval cards show permission choices directly.
- Delegated work returns its result without an extra completion message.
- **Mobile:** The inbox no longer shows What’s new cards.

### Fixed

- **Web and desktop:** The confirmation dialog stays open while an MCP server is being removed so you can retry if removal fails.
- **Mobile:** If a live call starts without sending microphone audio, it switches to regular voice chat in the same call and asks you to repeat what you said.
- Approval requests and questions stay visible even when a voice call transcript is collapsed.
- Gemini transcription charges reflect reported audio use when available, releasing unused reservations.
- **Mobile:** When a chat fails to refresh, you can see the error and retry while reading cached messages.
- **iOS:** Opening the keyboard in a long chat requires less layout work.
- **Self-host:** [OneCLI connections](docs/self-host-credential-proxy.md) work again through agent sessions. Choose the vault, services and expiration when connecting. Reconnecting preserves restrictions on which bots can use the credential.
- **Self-host:** New installs wait for PostgreSQL to accept connections before running migrations. Docker Compose allows the API up to 30 seconds to finish requests during shutdown.
- **Self-host:** Rerunning the [image installer](docs/self-host-upgrading.md) uses the Compose file matching the build pinned by the server updater.
- Bots ask for each approval when a step contains several actions. They better distinguish draft instructions and questions about reminders from requests to act.
- Retrying bot creation within a run no longer creates duplicate bots.
- Model requests recover from dropped connections and respect rate limit resets. Speech playback stops requesting clips when rate limited.
- Calendar and collections stay open when the chat sidebar finishes loading.
- Closing a page cancels pending questions while keeping shared approvals available to other pages.
- **macOS:** Switching apps clears stale Point and Ask highlights.
- **Mobile:** Chats refresh when switching conversations, read receipts persist and Vault search stays visible while filtering.
- **Self-host:** Live voice can hear meeting audio when using Recall.

### Self-host upgrade notes

- The [`edge` image tag](docs/self-host-upgrading.md) now follows nightly and manual builds. Ordinary pushes to the main branch no longer update it. Upgrade the updater sidecar to follow snapshots.

## [0.31.0] - 2026-12-16

### Security

- Team chat messages, saved ambient prompts, engagement reasons and outbound messaging bodies are encrypted at rest; see [docs/content-encryption.md](docs/content-encryption.md#rollout).
- MCP OAuth grants are bound to Rakazo's MCP endpoint when a client omits the `resource` indicator.
- Error reports redact secret-named keys inside error metadata, and bearer-token checks refuse missing or non-Bearer credentials.
- Dependencies flagged by security scanning, including transitive packages covered by open advisories, are updated.

### Added

- Organization controls for owners and admins on web, desktop and mobile: restrict new guests and remove existing ones, turn off Never ask and permanent approvals, require managed model connections in organization spaces, limit personal MCP servers, plugins and custom APIs, limit organization MCP servers to selected tools, view a read-only integration inventory, share private bots with colleagues, and automatically share a dedicated Space with current and future members.
- People in several organizations see chats from all of them in one inbox by default, with a filter or the option to switch back to separate inboxes.
- Meeting bots can automatically join every eligible meeting on a connected calendar, and auto-join works with CalDAV calendars such as iCloud, Fastmail and Nextcloud; see [docs/self-host-meetings.md](docs/self-host-meetings.md).
- **Mobile:** Record an in-person meeting from a bot chat, watch captions arrive and send the transcript back to the chat.
- **Mobile:** Live speech-to-speech voice chat with Gemini Live, OpenAI Realtime and xAI Realtime. Older app builds fall back to turn-based voice.
- **Desktop:** Point and Ask: pick something on screen from the tray or a global shortcut and ask a private bot about it in a floating chat, including by live voice with guidance on the selected app's controls.
- **macOS:** Desktop builds with push enabled show replies, questions and failures after the app is quit, and clicking one opens the chat.
- **iOS:** Home Screen widgets with one, three or six bots.
- **Apple Watch:** The watch app works with every Space, and complications can hold a bot from any Space with a sharper picture.
- **Mobile:** A Reorder mode in the inbox for pinned and unpinned bots.
- Bring your own free Linq account to connect WhatsApp or iMessage/SMS to your bots; see [docs/linq-messaging.md](docs/linq-messaging.md).
- Bots can generate and edit images with a connected ChatGPT subscription, and a dedicated Image or Video model can be removed in Models settings.
- Chat can show a fresh connection card to reconnect a saved app, set up an OAuth client or add another Gmail inbox.
- Choose reasoning effort for models connected through an Agent Client Protocol (ACP) CLI that exposes it.
- Space owners can try an experimental browser on managed Linux computers.
- A What's new card in the sidebar on web and desktop and at the top of the mobile inbox.
- Voice settings gain "Cloud default" to return to the included voice without deleting personal connections.
- Admins can reject a plugin submission without emailing the submitter.
- 23 official remote MCP presets, including Meta, Google APIs, Figma, Vercel, GitLab and Dropbox.

### Changed

- Models settings fold Computer-use, Image and Video overrides under **More models** and rename Configured models to **Bot models**.
- Chat shows when the model request is being retried, and offers a model change after a provider is overloaded or the model is excluded from the plan.
- New illustrated bot avatars start without headwear or held items, with accessory pickers collapsed on creation.
- **Desktop:** The app stays in its window and reconnects when the server cannot be reached at launch, instead of returning to the setup screen.
- **Desktop:** Electron is updated to 45.7.0.
- **Mobile:** Settings follow the web order, and the split-view sidebar animates open and closed.
- **iOS:** A phone keeps at most one Live Activity card for bot work.
- Mixed Arabic and English messages are laid out right to left when most letters are Arabic.
- **Web:** The persistent Free plan ends banner is removed from the sidebar.
- Stopping a run cancels the Composio call in progress.
- Phone call transcripts show "Used the keypad" instead of the digits pressed.

### Fixed

- A recurring routine's next occurrence ends a run still waiting on an unanswered question instead of being skipped.
- Routines pause after repeated setup failures from an oversized disk or a damaged computer.
- A one-time routine's run time is read in the routine's timezone on web and desktop.
- Google Gemini Live voice calls connect, and live voice bot tool handoffs no longer stall.
- Phone call state, chat cards and transcripts stay consistent through handover.
- Calendar and CRM calendar views show weekdays, All day and statuses in the app's language, and CRM date-times show the viewer's day.
- Markdown tables size columns for wide CJK characters.
- MCP tools that return a list as their structured result work, and long-lived sessions pick up changed output schemas.
- `find_tool` keeps matched deferred built-in tools in its results.
- Mail sent as a bot from the Mail screen goes through the bot email provider.
- Group runs show a consistent status across live updates and refreshes, and completed group imports are kept when a later batch fails.
- Settings errors clear when a model connection form closes or a new key is typed, onboarding offers Try again when the model list fails to load, and the redeem email code step opens without an error.
- **Mobile:** Tool question cards lay out correctly, and in-flight dictation finishes instead of being cancelled on send.
- **macOS:** Tall dialogs stay below the window controls.
- **Desktop:** Local sign-up on packaged desktop builds keeps its cookie, and the install-as-app dialog no longer shows the last failure.
- The Minimal avatar pack shows its name instead of a translation key, and a skill pack without a description shows its count once.
- Activity date filter chips show formatted dates.
- A Space's allowed-tool list keeps one entry per tool.
- Refused private addresses caused by a proxy's Fake-IP DNS say why.
- Interrupted computer suspensions recover, and stalled Boat sandboxes are force-stopped when discarding unsaved state.
- Optional SDKs and clients that fail to load retry on later calls instead of staying broken.
- Many cleanup fixes for abort listeners, timers and stream readers across web, desktop, mobile and the server.

### Self-host upgrade notes

- **Encryption rollout:** Team chat and outbound message encryption activates on the first full content migration. Drain all old API and worker processes before running it, then check status and rerun `migrate --dry-run`. To roll back, run `decrypt` before starting old processes; see [docs/content-encryption.md](docs/content-encryption.md#rollout).
- `AUTH_ENROLLMENT_ORGANIZATION_ID` enrolls new verified OIDC and SCIM accounts as members of one existing organization. It is off by default; see [docs/self-host-accounts.md](docs/self-host-accounts.md).
- `OIDC_DISCOVERY_URL` optionally sets which OpenID Connect discovery document to load; see [docs/self-host-configuration.md](docs/self-host-configuration.md).
- `MEETING_CALENDAR_PROVIDER=caldav` on the API and worker selects CalDAV calendars for meeting bots. Have members disconnect calendars before switching providers; see [docs/self-host-meetings.md](docs/self-host-meetings.md).
- `RAKAZO_LOCAL_MODELS` accepts a JSON array with readable names. Restore the comma-separated format before downgrading; see [docs/self-host-models.md](docs/self-host-models.md).
- Admins can configure Slack, Microsoft Teams, Telegram, WhatsApp, Feishu/Lark and Linq in **Settings → Messaging** without editing `.env` or restarting.
- API hosts clean idle cached computer homes at startup and every ten minutes.
- `install-images.sh` downloads Compose files from the newest stable release when the image tag is `latest`.
- The source-build Compose stack restarts its services after a crash or reboot, the supervisor and updater run on SELinux hosts, and the Postgres container `pids_limit` rises to 512.
- With `SANDBOX_COMPUTER_EGRESS=auto`, the Docker supervisor rechecks missing host firewall rules instead of keeping open egress until restart.
- Workers export Pi traces when only `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is set.
- The backup guide restores snapshots into a fresh database and says where to keep `ENCRYPTION_KEY`.
- The Kubernetes example pins the v0.30.0 images.

## [0.30.0] - 2026-12-14

### Added

- **Web and desktop:** Live speech-to-speech voice chat with OpenAI Realtime, Google Gemini Live, and xAI Realtime, with instant barge-in and automatic fallback to turn-based voice. Voice settings also add Google Gemini (live, text-to-speech, and speech-to-text) and reuse connected OpenAI and Google model keys.
- Bots using a supported computer provider can spin up disposable Linux dev sandboxes and save configured environments as reusable Space templates.
- Choose a bot style visually from Original, Graphic, Matte, Birds, and Minimal in General settings and Avatar Studio, customize mascot headwear and accessories or Birds outfits with a live preview, and start a Custom style generation request.

### Changed

- **Mobile:** Inbox header and footer glass controls float transparently over the scrolling chat list in split view.

### Fixed

- **iOS:** Audio attachments in chats play when Silent mode is on.
- Large file and workspace archive downloads from Boat sandboxes retry transient network and server errors.

### Self-host upgrade notes

- `PHONE_CALLS_ENABLED` now defaults to `true`, turning in-app voice calls on when a voice provider is configured. Set `PHONE_CALLS_ENABLED=false` on both the API and worker to keep them off; see [docs/self-host-models.md](docs/self-host-models.md#live-voice-chat-and-calls).

## [0.29.0] - 2026-12-14

### Security

- Bot API responses are no longer stored by browsers or proxies.
- Request body readers reject malformed `Content-Length` headers.

### Added

- In a shared Space, a bot's owner or the Space owner can open a bot to everyone or only selected people, and let members edit it or only use it. People who can only use a bot cannot change its picture, description or tools, and cross-chat history search skips bots they cannot open.
- **Web and desktop:** Settings → Models → **Configured models** lists your bots and routines by Space, so you can change their models in one place.
- **Desktop:** Open a saved server in its own window from the account switcher or the **Switch Server** menu.
- Bots can choose which pictures `generate_image` edits, including images on their computer. Images a bot generates are also saved to its computer.
- Inline connect cards in chat let you enter an OAuth client ID and secret for providers that need one, such as Google Workspace.
- **Self-host:** Local CLI providers you have not connected yet appear in the chat and bot model pickers and open their setup when chosen.

### Changed

- In a group, bots see `handoff_to_bot` directly, and what a bot writes before a handoff is posted before the next member starts. Handoffs no longer show raw ids in history.
- When a search of the current chat's history finds nothing, bots are offered the same search across your other chats.
- Conversation memory keeps the messages a bot sends to other bots.
- Rakazo no longer advertises MCP Apps support to MCP servers, so write tools such as creating a pull request run directly instead of waiting on a form that could not submit.
- **Self-host:** **Update server** explains when the images for the latest commit are not available yet.

### Fixed

- **Windows:** MCP sign-ins finish when Windows adds a trailing slash to the return link.
- **Desktop:** MCP sign-in on This computer no longer fails because the local server's port is in use.
- **Desktop:** Chat videos can go full screen.
- **Desktop:** Clicking a page app notification restores its minimized window.
- **Desktop:** Update download progress no longer stays on a window that is no longer the app window.
- **Mobile:** Voice calls in landscape split view no longer show a black band or a second player bar.
- **Mobile:** The skipped-file notice clears when you switch chats.
- **Mobile:** CRM list rows show option labels and readable dates.
- A computer paused by its provider resumes instead of staying stuck as running.
- Slack replies go in the thread of the message that asked, even when someone posts in the channel first.
- A typed answer to a delegated question resumes the original task instead of starting new work.
- Group introductions give the right next step when chat signup is closed.
- Runs retry at a lower accepted reasoning effort after hitting the output limit.
- Optional tool parameters stay optional on OpenAI-compatible Responses connections, so bots can attach a file by path.
- Screen actions with invalid arguments are rejected before asking for approval.
- Mistral usage shows a cost when no prompt cache is used. Models found through a live connection no longer borrow another model's price.
- Remote MCP servers that send priming events, notifications or multiline data before their response connect correctly. Embedded MCP apps keep their settings during startup.
- Personal skill, plugin and media model changes refresh in your other open tabs and devices.
- Long names with acronyms or numbers, such as "SalesEMEA2026Pipeline", are no longer blanked or refused.
- A tab left open across a deployment reloads instead of showing an error, and automatic updates are no longer blocked while a checkbox or menu has focus.
- **Web and desktop:** Mail sends to the address in a pasted `Name <address>` recipient, marks each opened email read, and no longer drops quick archive or read clicks in the list.
- **Web and desktop:** New calendar entries start at the current time with no end, and new CRM records start empty. CRM list fields accept commas and spaces.
- **Web and desktop:** A task's dialog stays open when its status moves it out of Open tasks.
- **Web and desktop:** Search results show plain text, sidebar chats show the year when last active in an earlier year, and Calendar shows routines at their real time on clock-change days.
- **Web and desktop:** Collections show Yes, No and Untitled in your language, and the bot owner label in Settings → Messaging is translated.
- Onboarding connects a model once when Continue is clicked twice.
- Long chat names export to clean file names.
- Shared chat computer requests show Skip and I'm done only to the member asked.
- Corrupt ZIP uploads in agent import show an unreadable-archive error.
- Linked images no longer leak Markdown into chat previews and notifications.
- **Self-host:** Incus 7.7 commands finish instead of hanging.
- **Self-host:** Cancelled Daytona computer setups delete the sandbox they created.
- **Self-host:** Secret store, web search and Archil disk setup retry after a temporary failure instead of failing until restart.

## [0.28.1] - 2026-12-13

### Security

- Listing provider logins no longer decrypts unrelated contacts and cards in the vault.

### Changed

- **Send feedback** is now available from the account menu on web and desktop and from Settings on mobile. Self-hosted users can report issues through GitHub or email.

### Fixed

- **Windows:** The desktop app now finishes browser sign-in when Windows adds a trailing slash to the return link.
- The Pages list shows your pinned pages first, in the same order as your sidebar.
- Editing a memory during export no longer causes a revision conflict when you edit the imported copy.

## [0.28.0] - 2026-12-13

### Security

- Structured logs redact secrets in nested error names.
- Model pickers decrypt saved API keys less often. Operators can [monitor credential reads](docs/self-host-observability.md#model-credential-reads) by purpose and outcome.

### Added

- **Web and desktop:** Start or rejoin a voice chat from the empty message composer. Dictate into a draft without sending it.
- Bots can transcribe team chat voice notes for replies and message routines using the owner’s voice provider.
- Private bot Pages can run an existing routine after you confirm its name.
- **Web and desktop:** Pin a Page to the sidebar and read comments without leaving the viewer.
- Swipe right on a message to reply on touchscreens. Pull back to cancel.
- Install **Find Skills** and **Find a Domain** from Skills → Browse. Search checks skills.sh as you type.
- When local results are empty, Integrations searches integrations.sh automatically. Bots can suggest official MCP servers and ask before connecting.

### Changed

- **Desktop and mobile:** Start phone pairing from Settings → Computers & phones or the command palette. Choose **Pair with computer** on mobile. Phone access stays off by default.
- **Desktop:** MCP, app and plugin sign-ins open in your regular browser so you can use saved sessions and passwords.
- Connect cards and MCP listings show site icons.
- Manage connected accounts from Integrations and remove personal connections directly from **Your apps**.
- Answered approvals collapse to one line. Expand them to review the details.
- **macOS:** A narrower app rail leaves more room for your work.

### Fixed

- **Desktop:** Existing cookies no longer block sign-in when you return from your browser. An incomplete return now shows an error.
- **Desktop:** Title bars follow each server’s light or dark appearance.
- **Web and desktop:** A temporary translation download failure no longer resets the saved language to English.
- **Web and desktop:** All-day calendar entries include the last day you select. Edit the end date to correct earlier entries saved one day short.
- Calendar shows routines that repeat every few days on the correct dates across month boundaries.
- Live calls speak the part of a reply written before a bot uses a tool.
- Runs retry at a supported reasoning level when an OpenAI-compatible server lists its accepted levels.
- Remote MCP connections follow safe same-site redirects, including trailing slashes and HTTPS redirects between a domain and its www address.
- An invalid output schema on one MCP tool no longer hides the server’s entire tool list.
- Account and Space deletion checks computer connections first and keeps the information needed to retry if removal fails.
- Rejected saved-home deletion warnings retry daily. The full warning period begins after successful delivery.
- **Self-host:** Reduced API memory growth during long-running subscriptions and repeated MCP calls.

### Self-host upgrade notes

- **Desktop:** Desktop-managed local servers enable voice calls by default on restart. An explicit `PHONE_CALLS_ENABLED=false` remains in effect. See [desktop setup](docs/desktop-app.md).

## [0.27.0] - 2026-12-12

### Security

- **Self-host:** Node.js is updated to 24.24.0 for the December 2026 security release, and the supported minimum is raised to the patched 24.x and 26.x lines.
- **Self-host:** `CREDENTIAL_PROXY_BASE_URL` must be HTTPS or a loopback address (this machine) unless `CREDENTIAL_PROXY_ALLOW_INSECURE_HTTP=true` is set. See [credential proxy](docs/self-host-credential-proxy.md).
- Links drawn inside charts and product cards pass the same web address check as ordinary Markdown links.
- Plugin submissions refuse MCP server URLs that carry credentials in the query string.
- `RAKAZO_NAV_LINKS` paths refuse percent-encoded double slashes and backslashes.
- The worker replaces its heartbeat file instead of writing through whatever sits at that path.
- Human-readable CLI output strips terminal control sequences.
- Tool refusal sentences and secret tool errors stay out of tool completion logs.

### Added

- Connect GitHub from an inline connect card with a device code, no personal access token needed. The built-in GitHub preset now uses the read/write endpoint.
- New remote MCP presets: DataForSEO and T3 Code. Self-hosted deployments also get Treg. Bots can post connect cards for presets whose URL you fill in, such as T3 Code.
- GPT-6.3 Astra can be selected on OpenAI API key and ChatGPT sign-in connections when the account offers it.
- With **Show tool activity and thinking** on, live runs show each reasoning step as a collapsed **Thinking…** row you can expand. See [tool activity](docs/tool-activity.md).
- Remote MCP servers that support MCP `2026-07-28` can ask their approval questions in chat.
- CRM opens straight into a collection with a switcher in the header, lists and records can be deleted, and board cards can be dragged between columns.
- Empty Mail, Tasks, CRM and Calendar screens offer a create action and **Ask a bot**.
- Diff and patch attachments show as per-file diff blocks.
- In Settings → Models, each model row shows its thinking level as a badge you can click to change it.
- Reply notifications open at the message you tapped.
- **Desktop:** Single sign-on finishes in your browser when the identity provider needs a passkey.
- **Mobile:** A **Get started** checklist on the Inbox for new accounts.
- **Mobile:** Space headings in the bot list fold like on web.
- **Self-host:** New `.env` templates use Parallel for web search, falling back to keyless search on rate limits or errors. See [configuration](docs/self-host-configuration.md).

### Changed

- **Board** is now called **Tasks**, and tickets are called tasks.
- **Bot templates** moved from Integrations to the account menu, and the Integrations **+** menu no longer repeats the featured apps.
- Switching between chats is faster.
- The Models settings screen and chat model picker are less cluttered, and the picker no longer cuts off the thinking level.
- Subagent rows are a quieter activity row without the pulsing **Running** badge.
- Right-to-left Markdown tables run right to left, and on mobile a right-to-left paragraph that opens with inline code reads right to left.
- New bots default to one of the least-used colors in the Space.
- Bots get an error when they ask you to confirm a draft without showing it.
- When registration is closed, first-time visitors go straight to sign-in.
- A messages-mode bot can end an update that answers its own request silently with an exact `NO_RESPONSE`.
- Results a bot hands off from a team chat thread come back once, in that thread, instead of also as a direct message to the owner.
- On amd64, Docker computers install Google Chrome, and Google sign-in in the computer's browser survives sleep and wake. WebGL renders on Mesa, and the browser no longer starts in test mode.

### Removed

- Credit checkout no longer accepts the retired $30 amount. Older app versions that still offer it need an update.

### Fixed

- A bot can use an installed connector tool that shares a built-in tool's name.
- Apps with more than one connected Composio account stay out of the shared session, so calls reach the right account.
- History compaction no longer gets stuck on a single oversized message.
- A continued agent CLI session no longer shows the model older chat messages as new.
- When the API stops suddenly, the web app reconnects and catches up by itself.
- Hidden browser tabs no longer read aloud replies to turns started on other devices.
- The computer screen's hand-back buttons send exactly one answer.
- Ten state and concurrency bugs across payments, task callbacks, group handoffs, runs, calls and screen reconnects are fixed.
- Live page sources, thread history merging and paired desktop connections no longer race.
- Memory changes show up in other open windows.
- The composer no longer flips between one and two lines with a long model label on a narrow screen.
- **Self-host:** The published web port stays up when a computer network is removed, and the supervisor finds its container when `HOSTNAME` is stale.
- **Self-host:** AWS KMS gets 8 seconds to connect instead of 3.
- **Self-host:** Recall meeting transcripts with an unknown host load.
- **Mobile:** Files of about 12 MiB and larger download and open, and only complete downloads are kept.
- **Mobile:** Opening a cached chat no longer marks unseen messages as read.
- **Mobile:** Pages load through custom server headers.
- **Mobile:** Chat settings no longer show "Could not reach the server" for background reads while offline.
- **iOS:** Long Markdown replies keep their last line, the pinned chat tile's long-press menu is back, and the empty Inbox's **New bot** button is sized correctly.
- **Web:** Photo previews no longer show filenames, and sidebar tooltips appear sooner.

## [0.26.0] - 2026-12-11

### Added

- Bot owners can share a bot as a template with a one-line summary. Once a server admin approves it, everyone on that server sees it in **Bot templates** under "Shared on this server". The owner can stop sharing at any time.
- The `+` create menu and web command palette have a **New section** action for grouping chats in the sidebar, on web, desktop, and mobile.
- Bots can say who attended a meeting using the people the meeting provider saw in the call, including guests who never spoke and late joiners.
- Bots can show inline connect cards for built-in apps such as GitHub, Linear, Notion, and Slack, and ask for a token before treating a token-based app as connected. The GitHub token link pre-fills the read-only permissions it needs.
- **Self-host:** An **Update server** button on `/admin` pulls the newest official build for Compose installs running the `updater` sidecar. See [Upgrading](docs/self-host-upgrading.md).
- **Self-host:** `/admin/access` lists configured credit code redeem links with their credit amount, claim count, and a copy button, and `/admin/plugins` tabs show status counts.

### Changed

- First-time model setup shows the most popular providers with their icons, with the rest under **More providers**. The AI data-sharing notice calls OpenAI-compatible servers "Custom AI server".
- Plan reset countdowns use a single unit (such as "Resets in 6 days"), and **Mobile:** token counts on the Account screen are shown compactly (such as `2.3M`).
- Newly created bots ask what to tackle first instead of announcing work before you reply.
- **Mobile:** Faster cold launch and smoother streaming.

### Fixed

- **Web:** While a reply streams, only the message being written redraws, restoring streaming speed in long chats.
- **Web:** Archiving a thread right after opening an unread one is no longer dropped, and `e` no longer closes the thread while an archive is saving.
- **Desktop:** Upgrading no longer signs you out of a server whose session lives in an isolated partition.
- **Mobile:** Reopening a chat whose refresh fails no longer replays its whole event history and scrolls repeatedly.
- Passkey prompts no longer appear on top of the paywall, and accounts using their own model keys are not asked to consent to the default AI provider.
- Live page sources keep working when a panel or tab is closed and reopened while a read is in flight.
- With content encryption on, background helpers started from a message with a file or picture no longer fail to start.
- Computer workspace checkpoints no longer fail when a file name collides with a directory path.
- Meeting bots in already-ended or failed calls no longer retry leaving the call repeatedly.

### Self-host upgrade notes

- New Linux `install-images.sh` installs start the `updater` sidecar by default, which mounts the Docker socket, and on the published-images stack the API connects to it without setting `RAKAZO_UPDATER_URL`. To turn it off, remove `COMPOSE_PROFILES=updater` from `.env` and run `docker compose --env-file .env -f docker-compose.images.yml rm -sf updater`. On `docker-compose.prod.yml` the updater stays opt-in.

## [0.25.0] - 2026-12-10

### Added

- In the picture lightbox on web and mobile, you can draw lines, boxes, and pins on a chat picture, attach a short note to each mark, and send it so the bot edits just those places.
- Routines can watch a public HTTPS product page (and an optional variant) for restocks, alerting only when stock moves from unavailable to available. Sold-out product cards offer a **Notify me** button that drafts the watch in the composer.
- Bots can suggest approval rule changes (allow, ask first, block, or remove) on an interactive card in chat; nothing changes until you tap **Apply now**.
- Bots in Slack team chats can broadcast a thread reply to the parent channel, look up a direct link to a message in the current conversation, and delete their own messages when asked by the bot's owner or the person the post answered.
- Live page sources can read from personal apps connected through Composio using read-only app actions.
- When a bot reply in a 1:1 chat app (such as Slack, Telegram, or WhatsApp) includes a connected app's card, the chat app includes a link to open the card in the web app.
- **Self-host:** Operators can approve or reject plugin submissions from the admin CLI with `node dist/cli/admin.js plugin review <submissionId> approve` and `reject <reason...>`.

### Changed

- The monthly plan is now **AI included** ($20, $50, $100, and $200 tiers) with a usage meter showing the percentage of monthly usage used, reset date, and extra usage on web and mobile; included models appear under **Included** in the model picker.
- Skills are unified across web and mobile: installed skill packs appear under **Your skills**, creation and import actions live under **+ Add**, the built-in `Interrogate` skill is replaced by **Grill Me**, built-in skills can be removed, and skill pack previews load without downloading companion scripts.
- **Mobile:** Removed the top-of-inbox switcher menu and moved server switching into **Account** settings alongside account and organization switching.
- **Desktop:** Faster cold launch and asset loading: skips repeated legacy-session probes and mount-polling on normal launches, lazy-loads `koffi`, caches immutable bundled web assets in memory, caches tray Quick Ask bot avatars, and avoids redundant container CLI probes.
- Faster streaming, navigation, and server responses across web, mobile, and API: batched streaming progress frames, trimmed redundant catalog/roster refetches, code-split rarely used web drawers and dialogs, added strong ETags (`304 Not Modified`) for artifact downloads, parallelized bootstrap and run-assembly queries, cached voice provider catalogs, widened SSE reconnect spread, and raised the default API Postgres pool from 4 to 8 connections.
- Repeated status updates between two bots stay saved in their chats without triggering new runs for every reply.
- Outgoing draft cards share the cleaner borderless chat card layout on web and mobile.

### Fixed

- Answering a question or takeover that a model wrapped in `use_tool` now resumes once instead of repeating the card in a loop.
- Deleting an account now also deletes the member's private CRM collections and taught skills in shared Spaces that remain.
- **Web:** Toggling multiple mail labels in a row preserves earlier labels and disables the checkboxes while saving.
- **Web:** Plugin overlays, app-connect cards, and taught-skill cards stay bound to the Space they opened in even when another browser tab switches Spaces.
- **macOS:** Aligned the collapsed sidebar's **Show bots** toggle below the window controls when the app rail is on.
- **Mobile:** Opening a chat with haptics enabled no longer pauses outgoing messages when the initial feedback request is slow.
- **Android:** The copy button on fenced code blocks now copies the code reliably.
- **Self-host:** `content-encryption migrate` skips `null` columns in already-sealed rows instead of locking and rewriting them on every rerun.

### Self-host upgrade notes

- The default API Postgres connection pool (`DB_POOL_MAX` unset) increased from 4 to 8 connections to match the worker pool. See [database connections](docs/self-host-configuration.md#database-connections) if you run near Postgres's `max_connections` limit during rolling deploys.

## [0.24.0] - 2026-12-10

### Security

- Restoring an archived ticket assigned to a bot wakes that bot only when the person restoring it owns the bot, so a Space member can no longer start a run as a teammate's bot.
- A signed Lark webhook delivery is refused when its timestamp is more than five minutes from the server clock, so a captured delivery cannot be replayed later.
- **Self-host:** The HTTP framework (Hono) and authentication library (Better Auth) are updated to patched releases with upstream fixes for request handling, sensitive data in authentication logs, and OAuth token refresh.

### Added

- **Self-host:** About 60 popular remote MCP servers, including Google Workspace, Slack, Atlassian, Stripe, Sentry, Supabase, PostHog and Zapier, can be connected in one step without Composio or another integration provider. See [integrations](docs/self-host-integrations.md).
- Pages built by a bot can show live data from the viewer's own connected apps, such as their mail or calendar, refreshing on their own. See [pages](docs/pages.md).
- A bot can route its public web browsing through a paired desktop's internet connection, optionally only for chosen sites. The browser and its sign-ins stay on the bot's computer, and a run falls back to cloud routing when the desktop is unavailable. See [desktop app](docs/desktop-app.md).
- Routines can start from messages in any connected chat app, including Microsoft Teams, not just Slack, on web and mobile.
- Organization owners and admins can limit invites and Space joins to allowed email domains. Existing members are kept.
- When a bot wants to post or reply on X, you review and edit the text on a draft card before it is posted.
- Email draft cards have a quieter layout and a **Copy** button.
- Playback speed (1×, 1.25×, 1.5×, 2×) can be changed right inside calls, voice notes and mobile read-aloud.
- A bot can read the account's model usage and routine runs to explain where spend goes and which routines fail or run slowly. It cannot change anything.
- Skills can be created by chatting with the bot, the Skills dialog can search the skills.sh directory, and skills that ship helper scripts (such as last30days) now install.
- New accounts get a **Get started** checklist in the sidebar, and question cards accept a typed **Something else** answer.
- Vaultwarden or Bitwarden can be connected as a bot's credential provider through an example gateway, with per-bot rules for accounts, collections, sites and read or write access. See [external credentials](docs/external-credentials.md).
- A saved card past its expiry date shows "Expired" in the Vault, and the bot sees it as expired.
- **Mobile:** A one-to-one chat has a **…** menu in its header with the bot's profile, pinned messages and actions, and mobile menus show icons.
- **Desktop:** On Windows and Linux, the account menu ends with **Quit and stop bots**.
- **Self-host:** Operators can reset a user's password with `node dist/cli/admin.js account password-reset <email|userId>`, for servers without outgoing email. See [accounts](docs/self-host-accounts.md).
- **Self-host:** `MODEL_CREDIT_OFFERINGS` can route through an OpenAI-compatible connection and uses the provider's regular pricing when `price` is left out. See [model credit offerings](docs/deployment/model-credit-offerings.md).

### Changed

- When a selected model cannot fit the request, the chat compacts older history and then tries a configured backup model before stopping with a clear next step.
- When a turn reaches its tool-call limit, the model writes an answer from what it found instead of the turn being cut off.
- New model connections preselect a current model on every provider. ChatGPT sign-ins default to GPT-6.2 Sol and server Anthropic keys to Claude Sonnet 5.5.
- OpenAI-compatible connections no longer pick the server's first listed model as the default. Choose one before saving.
- In Auto mode, web fetches are reviewed instead of asking about every new site, and the approval card can allow fetching from every site in one tap.
- On agent CLI models, a routine that runs beside the chat gets its own CLI session instead of reusing the chat's.
- Memory recall for webhook and teammate wakes searches with the event itself, so it finds memories about the actual sender or topic.
- "Collections" is now called **CRM**. On mobile, the Board, CRM and Calendar tabs can create items from their empty states.
- Settings → Memory puts shared memory first with readable titles, and the memory editor has a clearer field.
- Settings forms put destructive actions on the left and the main action on the right.
- **Mobile:** Calls need a connected voice provider. On-device speech is an opt-in choice in Voice settings.
- **Mobile:** Save sits in the header of long settings forms.
- The **Forgot password?** link always shows, and the reset screen explains when the server cannot send email.

### Fixed

- Instructions that contain a short command variable value, such as `dev` or `1`, are no longer refused as containing credentials.
- Requesting a takeover keeps the computer running and its browsers open, so **Take control** works.
- Approvals to use this computer are kept across API restarts and unrelated settings changes. Turning computer access off and on still asks again.
- Blocked keyless web searches fail over to the next configured search provider.
- Bots on local-vm computers can use the page browser tools and fill saved website logins.
- A Slack workspace can no longer be connected to a bot in a paused or deleting Space.
- A declined card during an own-key plan change shows a payment error instead of a server error.
- Accounts with many skills or connectors no longer time out when adding a bot to a Space.
- **Self-host:** `/ready` no longer marks a healthy replica down during a brief database pool spike.
- **Mobile:** The chat no longer gets stuck at half height after the keyboard closes or a call ends, and the composer shrinks back after sending.
- **Mobile:** The "Could not load" screen applies an available update, and **Try again** reloads the app.
- **Mobile:** Passkey sign-in works on custom servers, and the password reveal button is centered on iOS.
- **Mobile:** Screens and sheets stay clear of the iPhone Duo status bar, and the inbox header no longer shows just because several accounts are signed in.
- **Web:** The app rail lines up with the sidebar, and pages no longer fail to load in browsers without service worker registration.

## [0.23.0] - 2026-12-09

### Security

- Memory tools hide protected values, such as passwords and tokens the run knows, in the stored memory text they return: in `remember` errors and `recall_memory` and `reflect_memory` results. Memory text is hidden in full before it is cut to length, so a cut can no longer leave part of a secret visible.

### Added

- **Desktop:** Phones can pair with a desktop app's **This computer** server on an always-on host. Turn on **Phone access** in **Settings → Computers** and scan the pairing QR code from the mobile app. It stays off by default, and turning it off removes paired phones. See [desktop app](docs/desktop-app.md).
- **Desktop:** Eligible personal Gemini plans can run bots through Google's official Antigravity CLI from **Settings → Models → Add provider → Gemini (Antigravity CLI)**. See [model subscriptions](docs/model-subscriptions.md).
- Three new Labs features in Settings → Labs: **Collections** keeps trackers, contacts and other records that you and your bots fill in. **Calendar** shows dated records, routines and meetings in one view. **Mail** is an inbox for your bots' email, where you read, reply, label, archive and approve their conversations.
- A **Changelog** link opens the release notes: in the account menu on web and desktop, in desktop update settings, and in mobile Settings.
- Grok Bot import restores group chats and their members, and can bring along workspace text files you pick. On iOS and Android you can import a Grok Bot `.zip` export from your phone. See [import an agent](docs/import-an-agent.md).

### Changed

- **Self-host:** The Caddy container's default memory limit is now 512 MB, and `CADDY_MEMORY_LIMIT` sets it.

### Fixed

- **Mobile:** The app opens again instead of showing only "Could not load" at launch.

## [0.22.0] - 2026-12-08

### Security

- Signing out of the mobile or desktop app no longer signs a different account out of the same browser.
- MCP tool results are limited to the standard MCP result fields, so a remote MCP server can no longer pass off its output as one of Rakazo's own trusted tool results.
- Helper scripts that Rakazo runs inside Linux computers start Python in isolated mode (`-I`), so files placed in the computer's workspace cannot take them over. Existing Docker computers get this for the helpers bundled in the computer image once that image is updated.
- Approval cards for site-sending calls (`paid_request`) show the request headers too, and batch arguments that cannot be parsed are shown as written, with secrets redacted.
- Text sanitization keeps removing direction-changing characters from name and title fields when another key in the same object needs repair.
- Bots can no longer edit the memory archive through `remember`.

### Added

- A bot in a shared Space can keep a private chat for each member (**Conversations → Private per member**). Each member gets their own chat, memory and computer with the bot, and can reach it from their own chat apps. An account export includes the member's private chats and memory, and importing it restores them for bots the member created. The bot can suggest team know-how from a private chat, which the bot's creator or a Space owner approves before it reaches every member's chat.
- Space owners can lock one model for every bot, stop members from creating bots, and limit which apps, MCP servers and capabilities the Space may use.
- Bots can look up ended memory entries in the memory archive (`read_memory_archive`) when you ask about past arrangements. The archive stays out of the bot's everyday memory.
- A personal remote MCP server can have several accounts (such as Personal and Work) from its menu (**Add account**).
- Settings → Usage on web and desktop, and Account on mobile, show the remaining allowance and reset times of connected ChatGPT and Claude subscriptions, with a refresh button per connection.
- Text a bot over iMessage, RCS, SMS or WhatsApp through Linq, with one-tap links on phones and a QR code on web and desktop for linking. Off until a deployment configures it. See [Linq messaging](docs/linq-messaging.md).
- Bots' shell commands can go through a credential proxy that adds API keys to HTTPS calls, so keys stay outside Rakazo. OneCLI is the first provider, off unless `CREDENTIAL_PROXY_PROVIDER=onecli` is set. See [credential proxy](docs/self-host-credential-proxy.md).
- Bot computers can keep their home folder on a remote disk shared across sandbox providers, with Archil as the first provider (`REMOTE_DISK_PROVIDER=archil`). See [storage](docs/self-host-storage.md).

### Changed

- Long runs and helper runs keep only the newest tool results whole and shorten older ones, and a helper works within a fixed context size and number of tool calls, returning what it has found when it runs out. This keeps long runs from re-sending ever-growing context to the model.
- The next turn after a long tool run keeps the newest tool results instead of the oldest, and tells the model when an earlier result was left out.
- When a bot attaches a text file, it sees the file's text (up to the first 1,000 characters, with secrets redacted). Attaching any file now counts as reading outside content, so a later action in the same run may ask for approval.
- Clearer errors when a bot runs a shell command in a folder that does not exist, or attaches a file outside its home.
- Cloud computers stop sooner after routine runs, background commands and paused Spaces, and stopped computers are no longer woken just to list their folders.
- Tool-discovery calls, such as searching for available tools, no longer ask for approval.
- Asking a bot to create several bots at once creates all of them.
- **Connect** next to Slack in Messaging settings lists your bots from every Space you belong to, each labeled with its Space.
- Slack channels in Messaging settings show their channel name (such as `#general`) instead of "External conversation".

### Fixed

- Antigravity bots can use Rakazo's tools again with the current Antigravity CLI.
- Gmail tools act on the right mailbox when two Gmail accounts are connected.
- On Android, ChatGPT and Claude subscription sign-in opens in a browser tab inside Rakazo, so the ChatGPT app no longer takes over the page.
- Connecting a Gemini key that Google cannot authenticate explains how to get the full key from Google AI Studio.
- MCP servers on `http://` loopback addresses receive their OAuth credentials when `MCP_ALLOW_PRIVATE_ENDPOINT=true`.
- MCP connections no longer drop themselves while refreshing their own OAuth token.
- A run paused on an approval, secret or question card no longer posts a duplicate card.
- After you answer a choice card, the bot acts on your choice instead of an older message in the chat.
- Bots no longer post a literal `NO_RESPONSE` message in chat.
- Reselecting a bot's current model keeps its chosen connection and thinking level.
- Bots find editors in long conversations on Windows even when the window search times out.
- Commands sent while a Boat computer is still starting or restoring wait and retry instead of failing.
- Desktop setup on a computer that stopped mid-install finishes the interrupted package setup first.
- Turning a Labs feature on or off no longer resets Labs settings saved from another device, such as an older mobile build.

### Self-host upgrade notes

- The images Compose file (`infra/compose/docker-compose.images.yml`) now reads `RAKAZO_API_MEMORY_LIMIT`, `RAKAZO_WORKER_MEMORY_LIMIT` and `POSTGRES_MEMORY_LIMIT` from `.env`, so an override file is no longer needed to raise them. Application updates don't replace Compose files, so download the new file to use these settings. See [upgrading](docs/self-host-upgrading.md).
- Private per-member chats rely on database row-level security. If the API and worker connect as the database owner or as a role that bypasses row-level security, they rely on the application's checks alone, and `pnpm db:migrate`, the API and the worker warn about it. To enforce it, set `DATABASE_MIGRATION_URL` to the owner and `DATABASE_URL` to a separate app login. See [database roles](docs/self-host-configuration.md#database-roles).

## [0.21.0] - 2026-12-08

### Security

- Updated `DOMPurify` (3.5.0) and `Engine.IO` (6.6.13) to patched releases (`GHSA-hrxw-jjj6-2g2j`, `GHSA-c8pq-854x-25q2`).
- Cross-site cookie-authenticated browser requests to `GET /api/audit-events/export` are refused with HTTP 403, and cookie-authenticated requests must include the `x-rakazo-space-id` header. See [audit log](docs/self-host-audit-log.md).
- Direct MCP calls through Executor save and check approval rules per individual action instead of sharing one rule across all actions, and editing an organization connection invalidates saved allows for the old configuration.
- Personal voice connections check AI data-sharing consent on the server before synthesizing speech or transcribing audio (including in meetings), and paused computer runs recheck model data-sharing declines before resuming.
- A bot using a named personal model connection stops and asks you to reconnect if that key is removed, instead of falling back to a deployment or backup key.
- Installing a page app or updating its approvals saves only the abilities declared by the page's current version.
- The mobile app opens only `http` and `https` links from chat messages, pages, integrations and settings, blocking `javascript:`, `file:`, `intent:` and custom app schemes.
- Restoring a bot home archive on Windows rejects unsafe path segments such as `.. `, including when separated by backslashes.
- Account ZIP64 import rejects offsets and sizes beyond JavaScript's safe integer range as unreadable exports.
- Agent import flags setup notes and instructions that contain pasted API-key headers so they start unchecked in import review.
- The systemd backup unit (`infra/systemd/rakazo-backup.service`) enables `NoNewPrivileges`, `PrivateDevices`, `ProtectKernelTunables`, `ProtectKernelModules`, `ProtectControlGroups`, `ProtectHome=read-only` and `RestrictAddressFamilies`, matching sibling units.

### Added

- Bots can phone US and Canadian businesses on your behalf, navigating menus, waiting on hold and speaking through your voice connection, with per-call approval, a live transcript card where you can message the caller, and configurable limits (`TELEPHONY_PROVIDER`, `TELEPHONY_MAX_NUMBERS`, `TELEPHONY_DAILY_CALLS`, `TELEPHONY_MAX_CALL_MINUTES`). See [phone calls](docs/self-host-phone-calls.md).
- Stay signed in to multiple accounts at once (up to 10 on web and desktop) and switch between accounts and saved servers from the account menu on web and desktop or the inbox title menu and Settings on mobile.
- Arabic (`ar`), Indonesian (`id`), Italian (`it`) and Ukrainian (`uk`) interface languages across web, desktop, mobile, Pages and account emails.
- Pin up to 20 messages per chat from the message menu and jump back to them from the chat header on web, desktop and mobile.
- Export bot and group chats as Markdown files (including questions, cards, products, pages, charts, routine changes and calls) from the sidebar context menu on web and desktop or the bot profile and group settings on mobile.
- Export selected bots or whole groups from Space settings (**Bots → Export** on web and desktop) as a `.zip` archive, and restore them through **Import an agent → Rakazo**.
- Pick which bot answers in a Slack workspace when connecting or in workspace settings (**Change bot**), and assign a different bot per channel across web, desktop and mobile.
- Archive and restore tickets (both people and bots), and filter the board by **All on board**, **Open tickets** or **Archived** across web, desktop and mobile.
- Routine triggers can filter email, webhook, Git, chat and watched MCP deliveries by keywords or field conditions, and routines have a **Remember reported and skipped items** setting to track items over the past 30 days.
- Ask a bot in chat to discover connected app events and create or edit MCP event watches directly.
- Custom MCP server managers can set each tool to **Default**, **Allow**, **Ask** or **Block** under **Tool permissions**.
- When connecting an MCP server or plugin whose authorization server does not support dynamic client registration, Rakazo prompts inline for a pre-registered OAuth client with the copyable Redirect URI upfront across web, desktop and mobile; admins can set shared defaults under **Admin → Server defaults → MCP OAuth clients** (or `MCP_OAUTH_DEFAULT_CLIENTS`). See [integrations](docs/self-host-integrations.md).
- Install plugins that ship `.claude-plugin/plugin.json` or `.codex-plugin/plugin.json` manifests, and submit a hosted MCP server's `https://` URL directly in the plugin submission form. See [build a plugin](docs/build-a-plugin.md).
- Bots generating a login password with `generate_secret` can save it directly into a paired self-hosted password manager when the provider advertises `"saves": true`, without storing a copy in Rakazo's vault. See [external credentials](docs/external-credentials.md).
- Bots can attach a fresh screenshot of their computer's display to a chat (including during routines), and bots on Incus computers can use the page browser tools (`browser_navigate`, `browser_snapshot`, `browser_act`).
- Skip an image in future model turns from message actions while keeping it visible in chat, copy a message's ID from its menu, and use **Try again** when a model returns an empty or malformed reply before starting work, across web, desktop and mobile.
- Choose which Space to create a bot in from the **New bot** form when you belong to more than one Space, across web, desktop and mobile.
- Messaging settings includes an **Open Telegram** deep-link button so linking Telegram takes one tap instead of copying a code.
- On macOS, the desktop menu bar lists up to five recently active bots (with avatars and unread dots) and a **Settings…** (`⌘,`) item.
- On web and desktop, click an attached image thumbnail in the composer to preview it full size, fold the **Open work** section on a bot's page, and press `Escape` to close artifact previews and read-only bot side panels.
- Single-user self-hosters running from a source checkout can run bots through Moonshot AI's Kimi Code CLI (`PI_DEFAULT_PROVIDER=kimi-code-cli`, `PI_DEFAULT_CREDENTIALS=host`). See [Kimi Code CLI](docs/self-host-models.md#kimi-code-cli).
- Self-hosters using object storage can set `HOME_STORAGE=local` to keep bot homes on local disk (`DATA_DIR/homes`), with `home-storage localize` and `home-storage migrate` to switch modes. See [keeping homes on local disk](docs/self-host-storage.md#keeping-homes-on-local-disk).
- Self-hosters can configure `MAX_API_KEYS_PER_ACCOUNT` (default `50`) and `API_KEY_REQUESTS_PER_MINUTE` (default `60`), and queue missed day-one model credits with `admin.js billing model-credit-requeue <started-after> [--dry-run]`. See [configuration](docs/self-host-configuration.md#feature-switches) and [Bot API](docs/bot-api.md).
- Page `ColumnSeries` charts accept `comparison?: boolean` to draw comparison series in quiet grey with a dashed legend key.

### Changed

- Added the **Short texts** lab (**Reply in short texts** in bot settings) so bots reply in brief text-message bubbles, send a quick note before slow answers, and place long deliverables on a saved page with a short summary in chat.
- Any bot can fill logins from a paired self-hosted password manager under the same approval rules as vault logins, instead of requiring a dedicated login bot. See [external credentials](docs/external-credentials.md).
- When you message a bot while it is handling another bot's message, your message runs next instead of waiting behind newer bot-to-bot messages and routines; finished delegated work returns its answer to the requesting bot without cluttering the recipient's chat.
- Bots check a connected app's website in their browser when its tools come back without what you asked, read omitted parts of shortened connector results in pages during the same attempt, search conversation history when saved memory notes conflict, provide a draft with placeholders when asked to write something personal without background details, create dedicated bots per area when setting up a team, and read `rakazo.com/changelog.md` when asked what changed in Rakazo.
- Google and Microsoft calendar errors (and connected tool errors such as Gmail) report the underlying cause and matching recovery step instead of a generic denial.
- Changing **Detect call language automatically** (or a bot's voice on mobile) during an active call takes effect on the next turn without hanging up.
- On Android, required app updates try an over-the-air update first, then direct Google Play installs to Google Play and sideloads to the GitHub APK.
- Answered question cards keep only the chosen option filled in, and closed or expired cards dim their options and announce their state to screen readers.
- Reordered Settings pages on web and mobile; linked chat accounts in Messaging settings show display names instead of raw IDs and note which app already holds a bot; computer repair buttons are renamed to **Restart computer**, **Reconnect** and **Restore last save**; **Your apps** shows bundled Google Workspace icons.
- Plugin approval accepts plugins that also include editor-only folders (`rules/`, `hooks/`, `automations/`) or loosely shaped MCP configs, installing supported skills and hosted MCP servers.
- Web and desktop attachments stream raw bytes over HTTP instead of base64-encoded JSON, sidebar refreshes load bot photos from cacheable URLs, and web and mobile reload capability lists only when capabilities or the organization change.
- Shared Team computers with a mounted home skip checkpointing if saved within the last 30 minutes or while another run is saving, and protected browser provisioning uses a bundled `seccomp_profile.json` instead of downloading it at setup time.
- Polished chat and workspace UI: resting web/desktop bot avatars turn toward the pointer, the mobile chat header avatar animates while working, reaction chips and multiline composer growth animate smoothly, the ticket dialog is wider on desktop, long tables in bot pages scroll with the page on touch screens, Avatar Studio shows a bot's own shape in its 3×3 grid, and Android's Space section `⋯` opens a menu before **Delete section**.
- Updated UI translations across 16 non-English languages.

### Removed

- Removed the **Login bot** toggle from bot settings on web and mobile, since any bot can now fill logins from a paired password manager.

### Fixed

- When no computer provider is configured (`SANDBOX_PROVIDER=none` or missing credentials), bots no longer see computer tools or fail runs trying to start a computer. See [sandbox providers](docs/self-host-sandbox-providers.md).
- Production Compose disables swap on the `postgres`, `api` and `worker` containers so memory pressure no longer causes multi-minute request stalls and database pool timeouts. See [API and worker memory](docs/self-host-configuration.md#api-and-worker-memory) and [Postgres memory](docs/self-host-configuration.md#postgres-memory).
- Self-hosted deployments with `SANDBOX_COMPUTER_EGRESS=restricted` keep the web UI reachable from LAN clients while a bot's computer screen is open, and the Docker server image includes `ca-certificates` for host agent CLIs.
- Long threads no longer fail on every reply with "The model hit its output limit before writing a response" after a large stored turn, and retrying a model request clears partial usage from failed attempts and records final SSE usage frames without a trailing blank line.
- Background helpers that open an MCP App widget or create product cards, charts or pages now display them in the parent chat and load them in group chats, and redrawing a chart in a reply updates the existing chart card in place.
- Computer recovery and reliability: shared Team computers recover if a worker died while booting or suspending; mid-turn computer boot failures retry from the step that needed the computer; temporary Docker supervisor outages wait on the retry schedule; streaming commands cap retained stdout/stderr at 1 MiB with backpressure; Kubernetes workspace imports apply backpressure and report early WebSocket disconnects; cancelling one run no longer aborts concurrent Boxd, Wuying or Honcho setup calls; and bots on graphical Team computers can restart services on remote hosts over `ssh`.
- Model and MCP settings: OpenRouter `@preset/*` and custom `PI_DEFAULT_MODEL` models get the standard 262,144-token context window and survive catalog refreshes; fallback models show their own **Thinking** menu; thinking changes validate against the chosen connection; saving a model API key refreshes open pickers across sessions; cancelling a code-based model sign-in finishes cleanly; MCP server lists handle legacy `streamable-http`/`http` transport spellings; and editing an MCP server preserves or clears its stored OAuth client ID.
- Connector tool calls coerce unambiguous scalar arguments to the declared schema type; photos, files and voice memos over Photon iMessage streams download and reach the bot; bots can reply to Lark DMs with a `thread_id` and retry after a failed Lark adapter load; ordinary words containing `sk-` (such as `ask-first`) are no longer redacted as API keys; and bots can read and delete skills across Unicode normalization forms.
- Routines and run state: scheduled routines cap replayed history after the compaction cursor and stay quiet when a conditional reporting instruction is not met; bots remember pictures they inspected late in a tool-heavy reply; and deleting a bot or superseding a message no longer overwrites runs already completed or claimed.
- Web and desktop UI: plain `<a href>` links in bot pages open through the external link prompt or scroll to `#section` anchors; bot pages using `usePageState` overwrite unreadable legacy state; chart series 4 and 5 use distinct colors and donut center labels stay inside the ring; an open computer preview switches from "Asleep" to live when a run starts it; RTL/LTR direction is detected per Markdown block; table sorting and Page review dates use the active app locale; IME Enter confirmation no longer triggers the find bar or blurs voice inputs; narrow chat panes wrap composer controls onto two rows; empty MCP app cards fold away; the desktop auto-updater resets if quitting for an install is cancelled; and `rakazo` CLI handles SSE streams without a trailing blank line.
- Mobile fixes: fixed an Android crash on inline MCP app cards, Android keyboard gap after ending a call, Android phantom pre-restart app usage counts, picking a model in bot settings, Labs opening when a server adds unrecognized flags, CRLF SSE live updates, `{placeholder}` interpolation in English fallbacks, legacy `in`/`in-ID` Indonesian locale mapping, read-aloud continuing across screen locks, dictation across recognizer restarts and unspaced scripts, bot deletion progress and timeout, answered question card widths on iOS, unfolded iOS inbox rotation layout, and retry buttons on failed artifact loads.
- Account, billing and exports: open tabs refresh live after preference, Space override and page pin changes; owners with a canceled, past-due or incomplete Stripe subscription see **Manage billing** on the paywall; account data export tokens stay valid until the archive succeeds; chat exports over 16 MiB show a clear size error; and cancelling member removal clears any prior error.

### Self-host upgrade notes

- In `infra/compose/docker-compose.prod.yml`, `postgres`, `api` and `worker` no longer use swap (`memswap_limit` matches `mem_limit`) and recreate on deploy. Verify `RAKAZO_API_MEMORY_LIMIT`, `RAKAZO_WORKER_MEMORY_LIMIT` (`2g` default) and `POSTGRES_MEMORY_LIMIT` (`2560m` default) leave room above peak usage. See [API and worker memory](docs/self-host-configuration.md#api-and-worker-memory) and [Postgres memory](docs/self-host-configuration.md#postgres-memory).
- Cookie-authenticated scripts calling `GET /api/audit-events/export` must send the `x-rakazo-space-id` header (or use a bearer token). See [audit log](docs/self-host-audit-log.md).
- If you installed restricted computer egress on the Docker host, re-run `sudo bash infra/compose/restrict-computer-egress.sh` from the updated release to apply the LAN fix and refresh the installed systemd script.
- If you installed `infra/systemd/rakazo-backup.service` to `/etc/systemd/system/`, update the unit file and run `sudo systemctl daemon-reload` for the new hardening directives.
- `infra/compose/backup-prod.sh` now decodes escaped characters in double-quoted `.env` values and strips inline `#` comments before trimming whitespace.
- Before switching bot homes between object storage and local disk (`HOME_STORAGE=local`), stop the bot computers and wait for their final saves. Then stop the API and worker replicas before running `home-storage localize` or `home-storage migrate`. See [keeping homes on local disk](docs/self-host-storage.md#keeping-homes-on-local-disk).

## [0.20.0] - 2026-12-03

### Security

- Calls to the API URL a person saves for their own computer provider connection now check the address of every connection and refuse redirects, so a saved URL can no longer be pointed at a private address after it passed the check.

### Added

- Quote several passages in one reply. Pick "Quote" on more than one message and each quote stacks above the message field with its own short comment.
- Self-hosters can create the first account in a browser from a short-lived link printed on their server, with public registration closed. Set `RAKAZO_FIRST_ACCOUNT_SETUP=true`. See [first-account setup link](docs/self-host-accounts.md#first-account-setup-link).
- Bots can show products as cards in the chat, with photo, rating, price and store. Chat apps get the same products as plain text.
- When you connect the same provider more than once, the bot model picker lists each connection's models separately, and the bot runs on the connection you picked.
- A bot answering in a Slack channel posts approval requests in the thread with a link where its owner approves or declines.
- Copy and paste text to and from a remote desktop in the built-in viewer.
- `WEB_PROVIDER` accepts a comma-separated list, and bots' web search and page reads move to the next provider when one fails. See [integrations](docs/self-host-integrations.md).
- Bots can change part of a routine's instructions without resending the whole prompt.
- Docker bot computers can use swap on top of their memory limit with `RAKAZO_COMPUTER_SWAP` (`0`, no swap, when unset). See [Docker computers](docs/self-host-docker-computers.md).

### Changed

- The Custom bot style and the avatar studio's Generate button put their request in the composer for you to edit and send, instead of sending it.
- Scheduled routines keep earlier owner decisions in view, and a handoff that needs one more decision shows the finished part alongside the question.
- Bots save a lasting rule you give them ("from now on", "always") to their instructions instead of their memory.
- Bots save lasting facts you mention in passing, are told when a fact is already in memory, and condense a whole dated history when memory is nearly full.
- Simplified and Traditional Chinese translations are more consistent and natural.
- A bot that asks a teammate for help gets the result once, in the teammate's reply, and puts recurring work in a teammate's area on that teammate.
- The desktop app uses less memory: it loads error reporting only when there is an error to send.
- Settings screens share one set of headings, lists and switches, and a failed save shows a toast.

### Fixed

- Picking "Rakazo credits" during onboarding with no credits on the account opens the plan choice instead of reloading the same step.
- A bot can start background helpers after you answer its greeting card.
- A local-vm computer starts when its home directory is mode 0700.
- A run whose originating conversation no longer authorizes the task says so instead of showing a generic error.

## [0.19.0] - 2026-12-03

### Security

- Postgres prefers the hybrid post-quantum key exchange (X25519MLKEM768) for every client that supports it, and classical clients still connect. Hosts set up with `harden-host.sh` get age 1.3.2, which can encrypt backups to post-quantum keys. See [backups](docs/self-host-backups.md).
- Updated `ws`, `minimatch` and `tar` to releases that fix their published advisories.

### Added

- Keep a bot's website logins in your own password manager instead of the Vault. Pair a small gateway running next to it, and a login bot fills those logins on the right site without the password reaching the model. Off unless the operator sets `RAKAZO_CREDENTIAL_PROVIDER_ORIGINS`. See [external credentials](docs/external-credentials.md).
- Ask a bot how much time you spent in an app today on a paired Android phone. Turn on "Let bots read app usage" under "This phone" in the Android app's settings.
- Bots can make their own profile pictures. The "Custom" bot style opens an Avatar designer bot that makes a matching set for all your bots, and "Generate" in a bot's avatar studio offers four options of itself.
- Self-hosted servers can use Brave, Exa, Octen or their own SearXNG instance for bots' web search by setting `WEB_PROVIDER`. DuckDuckGo stays the default. See [integrations](docs/self-host-integrations.md).
- Operators can delete a cloud computer no bot uses with `admin.js computer delete <computer-id> --confirm`. Without `--confirm` it shows what it would delete.
- Self-hosted servers can raise how much a bot keeps in its memory with `RAKAZO_BOT_MEMORY_MAX_KB` (4 KB when unset).
- A day after someone starts an own-key plan without connecting a model, they get a one-time model credit so they can try their bots first.
- The admin page warns when the server is two weeks or more behind the newest release, with a link to the upgrade guide.
- The self-host diagnostics report shows job queue health and the last day's failed runs by kind of failure.
- Chat accepts `.log` files as attachments.

### Changed

- Bots open the files they send or make before saying a task is done, and say plainly when one is missing or holds the wrong thing.
- Bots try the work before asking questions, and no longer pause a chat on a choice card just to offer more help.
- When an account has no time zone saved, bots schedule clock-time reminders in UTC and say so, instead of asking first.
- A bot asked to check a site at `localhost` opens it on its own computer.
- `read_file` returns a long text file in parts instead of refusing it, and history search returns more matches per page.
- A bot loading a connected tool from its catalog sees the tool's full description, so calls that depend on instructions late in the description no longer fail.
- Remote MCP tools can return several images to the model even when together they pass the 1 MB result limit.
- `python` works on every bot computer, not only `python3`.
- A device-code sign-in to a model subscription keeps waiting after you leave the screen, so approving on another device still connects it.
- A computer can be updated or recovered while its bot only waits for an answer to a question.
- The built-in Parallel search and page reader use Parallel's current MCP server. The setting is unchanged.

### Fixed

- A cloud computer that stopped answering, or a Boat computer with a file its backup could not read, no longer stays running and counting hours after it goes idle.
- A computer whose run was cancelled while it was being set up is stopped instead of being left running.
- Self-hosted Docker servers keep starting bot computers after Docker's network address pools run out.
- Bots no longer report "Your computer is not connected" on Compose installs where the API sits on several networks.
- The worker reports unhealthy and restarts when its job runner stays down, instead of looking healthy with no jobs running.
- Model requests and outside connections give each server address two seconds to answer, which fixes "Connect Timeout Error" and missing tool sources on links that are slow to wake, such as Wi-Fi.
- A routine's `message_user` update appears in the chat instead of vanishing when the run finishes.
- Auto Review counts what the owner types into a bot's question card as their request.
- Bots woken by webhooks, emails or app events no longer claim work is done without doing it after many deliveries in a row.
- A routine turned back on after failures no longer reports the old failure if it is later turned off by hand.
- Long replies in team chats and from delegated bots are split to fit each messaging app's limit.
- Renaming, reconfiguring or disconnecting a model updates other open apps right away.
- Imported bots that use an MCP server shared across Spaces no longer report missing credentials.
- Accounts with an unverified email can verify it from the credit redeem page and collect the credits there.
- Tapping a notification for the chat already open on mobile refreshes it.
- `rakazo task --wait` reconnects through brief server errors instead of exiting.
- A bot reading a page falls back to a direct fetch when the web provider is rate limited or briefly down.
- Email to bots in a paused Space is deferred so the sender retries it, instead of being dropped.
- `space-transfer` no longer runs out of memory reading a bundle quickly, and a rehearsal skips a stored file deleted during the export.

### Self-host upgrade notes

- Postgres restarts once on the first deploy because its TLS settings changed.
- To encrypt backups to post-quantum keys, generate a new key with `age-keygen -pq` and keep the old identity until its snapshots expire. Age refuses to mix post-quantum and classic recipients.

## [0.18.0] - 2026-12-02

### Security

- Only organization owners and admins can run a connection check on the organization's MCP servers. Members can still check their own servers.
- Updated Vite to 8.3.7, which fixes remote code execution when the development server is exposed to the network (CVE-2026-140097). Production builds were not affected.

### Added

- Switch organizations from the left rail on web and desktop, with a dot on any other organization that has an unread chat. On mobile, the organization menu and the inbox title show the same marks.
- The desktop app lists the servers you used before in the app menu, so you can switch between them in one click. Each server keeps its own sign-in.
- The desktop app has a tray icon that shows unread chats. Its Quick Ask item brings Rakazo forward and focuses the composer.
- Rakazo for Windows can be installed with `winget install Rakazo.Rakazo`, and Rakazo for Linux is on the Snap Store.
- On Apple Watch you can speak to a bot from any chat. A "Talk to Bot" shortcut opens a chosen bot and starts listening, and it can be assigned to the Action button on Apple Watch Ultra.
- A bot can upload a file from its own computer to a connected app's file input, for example a report into a Drive folder.
- Unread pinned chats on mobile show the same dot as inbox rows.
- Self-hosted Rakazo can run bot computers on exe.dev VMs.
- Newer models such as GLM-5.4 appear in the picker for Z.AI and Zhipu connections.
- Operators can pause a Space with `admin.js space pause <space-id>`, check it with `space status`, and resume it with `space resume`. Members of a paused Space see "This space is paused".
- A `space-transfer` operator CLI moves Spaces and their members between installs with their history, bots, routines, connections and computers. `--rehearsal` practices a transfer on real data without pausing the source.
- The API describes itself at `/api/v1/openapi.json`.

### Changed

- Mobile keeps each server's sign-in on the device, so switching servers and back no longer signs you out.
- When a website needs a sign-in, the bot opens the site's sign-in form and hands you the screen straight away.
- Someone who signs up from a company invite no longer sees an empty personal organization next to it.
- Pages that list skills, connections, Spaces and organizations load faster, as do run setup and starting a bot's computer.

### Fixed

- The Windows desktop app builds again. The v0.17.0 Windows build stopped because a dependency started package launchers from the wrong folder, so v0.17.0 never reached desktop users.
- Reading a long email through a connector no longer cuts the body to a few characters.
- Pressing Take control or Start on a computer another bot is using names that bot instead of saying the computer failed to start. When the computer fell asleep while waiting for you, Take control wakes it and hands you control.
- A bot that needs a shared team computer while a teammate's end-of-turn save is running waits for the save instead of failing with "Computer is busy".
- A review link you can't open says why it may be unavailable, instead of "Resource not found".
- The Go module cache no longer fills a computer's saved home, which stops oversized workspace exports and worker out-of-memory crashes.
- On Mac, full screen keeps working after Rakazo reopens a window, and Back, Forward and Settings shortcuts work on the Board and other pages outside the chat.
- Vault and Artifacts search match accented names however the accents are encoded.
- A sidebar chat from the same weekday last week shows its date instead of the weekday.
- When a model server refuses the reasoning effort and lists accepted values, Rakazo retries with an accepted one.
- The Antigravity CLI runs with its own profile again, so the operator's everyday settings are not loaded into a bot turn.
- The production deploy script ignores one-off `docker compose run` containers, so it no longer stops an operator's long-running CLI command.

### Self-host upgrade notes

- Antigravity CLI users: sign in to the new profile once with `agy acp --gemini-dir "$HOME/.rakazo-antigravity" --login`, as the user that runs the Rakazo worker. The CLI must support `--gemini-dir` and `--process-per-session`.
- `infra/compose/upgrade-postgres.sh` reads `POSTGRES_APP_PASSWORD` from `.env` with the same quoting and comment rules as Compose.

## [0.17.0] - 2026-12-01

### Security

- Saving a webhook, GitHub or email trigger on a routine is refused unless you created the bot. Before, any Space member could save one on someone else's bot.
- Only the member whose run posted an organization MCP server's sign-in card can answer it. Each member can still connect the same server to the same bot for their own runs.
- A stateful MCP `resume` tool needs a person to approve each call in Ask and Auto modes, and scheduled change checks can't call these tools.
- In group chats, a plain message no longer goes to a bot that is waiting on an approval, secret or login card. It goes only to a run waiting on typed text from the sender.
- Skill reference files can only be read if they are actually stored with the skill.
- Voice speak and transcribe requests that carry a session cookie from an origin the deployment does not trust are refused, as the main API already does.
- Very long, repetitive secrets no longer make the secret scanner stall on large inputs.
- Deleting an account from the admin CLI queues a retry for any remote secret that failed to delete, so a short secret-store outage no longer leaves entries behind.
- Updated `cross-spawn` and `engine.io` to patched versions (GHSA-ghv9-86vm-4v8m, GHSA-v775-f652-7rv6).

### Added

- Organizations can share capabilities with the whole team. Owners and admins can add an MCP server once for every member's bots, connect managed apps (including several accounts for the same app), create shared skills, install shared plugins and save a shared website login. Admins add shared model keys on a Models page in Settings > Organization, and members pick them in the model picker under "Organization".
- API keys in Settings let scripts and other agents hand work to a bot. A key works with OpenAI-compatible SDKs (pick a bot as the model) and with a task API for long jobs. An MCP server and the `rakazo` CLI, now on npm as `@rakazo/cli`, are also available. MCP clients can also sign in in a browser instead of using a key, and you can disconnect them from account settings.
- A page a bot built can be installed as its own app: in Applications with its own Dock icon on Mac, with a Start Menu or launcher entry on Windows and Linux, and through Install app or Add to Home Screen in browsers.
- Pages can ask their bot a question with `askBot("...")`, show notifications with `notify(title, body?)` once installed, and remember what each signed-in reader does on them (checklist ticks, notes, choices) with `usePageState(key, initial)`.
- Bots can put pictures and small outline icons on the pages they build, photo galleries open full screen, and a bot can list the pages it can reach with `save_page` and `{"list": true}`.
- Repeating routines and watches can have an end date. The last run is told it is the last, then the routine deletes itself and leaves an "ended" row in its chat.
- Routines on web and desktop can watch a connected MCP server and start a run when matching events arrive.
- A bot's webhook URL also accepts deliveries signed with the bot's webhook key (Standard Webhooks `webhook-*` or `svix-*` headers), for services that offer only a URL and a secret. On mobile, a routine can be started by a webhook too.
- A routine started by a webhook can stay silent when its prompt says to report only when there is something to report.
- Import one or more bots from Rakazo's own export files, and import every Grok bot from one export.
- Vietnamese is a UI language on web, desktop and mobile.
- Settings has an **App icon** choice with ten Rakazo character variants. The pick applies on desktop and iPhone.
- Attach EPUB books to a chat, and MP4 attachments play in the conversation on web, desktop and mobile.
- LaTeX typesets in bot replies on web and desktop.
- Eligible failed replies show **Try again** above the composer, so the bot answers the original message without resending it.
- Voice calls can detect the spoken language automatically (**Detect call language automatically** in Voice settings, off by default), and Voice settings let you pick which model connection provides voice.
- Open a connected app in Integrations to set a permission for each of its tools.
- Settings > Usage shows runs, tokens and cost by routine.
- **Sound for alerts that need attention** (off by default) plays a sound in the desktop app and in background mobile pushes for help requests, takeover requests and failed runs.
- An account can connect its own sandbox provider by signing in instead of pasting an API key. Boat is the first provider to offer this.
- Kubernetes computers get the page tools (`browser_navigate`, `browser_snapshot`, `browser_act`), so a login saved with `request_secret` fills with `browser_act fill_secret` there as it does on Docker, Boat and Daytona computers.
- DigitalOcean can run bot computers (`SANDBOX_PROVIDER=digitalocean` and `DIGITALOCEAN_TOKEN`) and can be the app catalog behind Integrations (`DIGITALOCEAN_ACTION_GATEWAY_TOKEN`).
- Self-hosters running Rakazo on their own computer can run bots through the OpenCode CLI or the Antigravity CLI (`agy`).
- Postiz can be connected by signing in.
- Operators can set `CREDIT_CODES` (`CODE:dollars` or `CODE:dollars:max-accounts`) so organization owners redeem free model credits at `/redeem/CODE`, and the operator CLI can grant any own-key plan tier for a fixed number of free months.
- Owners with a cancelled trial can keep it and choose a plan from Billing, and new users can pick a Standard, Pro, Max or Ultra own-key plan at sign-up.
- When a bot submits a bug report or feedback, the chat shows a receipt with the saved text.
- Apple Watch: put a bot on the watch face. Tapping it opens that bot's chat and starts listening.
- Mobile: Duplicate in a bot profile's menu. iPad: Return sends from a hardware keyboard and Shift+Return inserts a newline.
- Desktop: `rakazo://app/<botId>` opens that bot's chat, the window reopens at its last size and position, and trackpad swipes and mouse back and forward buttons navigate.
- Desktop on Apple silicon Macs without Docker downloads the next version's server in the background once an update is ready, so This computer starts in seconds after restarting.
- Self-hosters using Docker Compose can reach Rakazo privately over Tailscale with HTTPS through the `tailscale` Compose profile.
- A Deploy to Render button starts a web service with a persistent disk and a private Postgres database.
- `PLUGIN_GITHUB_TOKEN` (optional) is used when browsing and importing plugins, and `PARALLEL_API_KEY` (optional) is sent when `WEB_PROVIDER=parallel` ([models](docs/self-host-models.md)).
- `USER_DEVICE_FORWARD_ORIGIN` lets an API instance advertise a private address for paired desktop calls.
- The worker can send traces as protobuf with `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`.

### Changed

- Settings act on your account, not on whichever Space is open. Memory provider and cloud computer size are set once in Settings, and a Space's own settings page can override them. Usage adds up all your Spaces, with a Space filter. Billing, Organization and a Space's own page still follow the open Space.
- Server admins' default model and computer provider moved to **Admin > Server defaults**.
- Settings > Computers has two groups: **Cloud computer** (provider and size) and **Your devices** (paired computers).
- Settings pages share one layout and set of controls, and saving shows a "Saved" toast.
- The model picker lists only the newest version of each model, with "Show more" for older versions.
- Models on an OpenAI-compatible connection read images, think and use their real context and output limits by default, taken from the server's model list when it states them. Before, they ran text-only with a 4,096-token output limit.
- Bots find paid services through `find_tool` and run them through `service_call`. `find_tool` also finds apps you could connect and tools on connected servers, and explains why a built-in tool is unavailable.
- Bots show tappable option cards when they need a pick between a few choices.
- Bots keep better memory: decisions are saved as they now stand, and a nearly full memory is cleared by dropping or merging entries. Bots save Space-wide rules with `remember` (`shared: true`), and `save_shared_memory` is removed.
- A person's message to a busy bot gets the bot's computer before queued routines and bot-to-bot tasks.
- Shell commands on graphical Team Computers are refused only when they would damage what other bots share. Loops, `$(...)`, scripts and heredocs now run.
- On a Docker Team Computer, a bot's desktop closes after 30 idle minutes and restarts from the saved browser profile on the next screen request.
- Later turns of a chat replay what the model actually saw, and the tool list no longer changes when a paired computer connects, so provider prompt caches hit more and input costs less.
- Google or Apple sign-in lands in your existing account when it was made with a Gmail address (Google) or an iCloud or Apple relay address (Apple) and both emails are verified.
- When the only way to sign in is one provider, the sign-in and sign-up pages go straight to it.
- Bots can read up to 200,000 characters of incoming mail that starts them or is addressed to them.
- Web and desktop chats show single newlines in bot replies as line breaks.
- Read aloud moved into the message's More menu.
- Consecutive pictures in a chat appear together, and a message can carry ten attachments by default.
- Typing `@` in a group chat lists the group's bots right after `@everyone`.
- Errors are clearer when a model sign-in expired, a model server can't be reached, a content filter blocks a reply, or a provider refuses a model.
- Vault credential requests to HTTPS services on private addresses are sent when `MCP_ALLOW_PRIVATE_ENDPOINT=true`.
- The computer image moves from Debian 12 to Debian 13.
- Mobile: connected apps sit at the top of Integrations, dates and times follow the phone's region and clock, and the inbox has larger pinned avatars.
- Desktop opens its window in the color the page will paint and starts faster.

### Removed

- `save_shared_memory`. Bots use `remember` with `shared: true`.

### Fixed

- A routine whose change trigger checks an integration tool no longer pauses on the first failed check.
- A computer no longer stays "suspending" for up to an hour after idle sleep gives up, so routines stop failing with "computer not ready".
- A malformed tool call rejected by a model provider is regenerated once instead of failing the run.
- In a group chat, a member's reply to a waiting question resumes the run when another member was asked a newer question. Before, it cancelled the run.
- Connecting an app from a bot's card lets the chat carry on. In a group, one sign-in lets every bot that asked continue.
- Large image attachments are scaled down before being sent to the model, so they no longer fail.
- Large MCP tool results with `structuredContent` no longer shrink to a tiny budget.
- The Usage breakdown loads for large accounts and for legacy time zone names such as Europe/Kiev.
- Saving the workspace of an E2B, Novita or instabox computer, or one with thousands of cache directories, is much faster.
- Account exports stop when artifact storage is unavailable, respect file size limits, and restore at high file counts.
- Bot computers start on Podman's Docker-compatible API, and their screens are found there.
- Files written to a full path inside a bot's workspace go to that place instead of a nested copy.
- `render_plot` PNGs have readable text: the Linux server images now ship fonts.
- Fetching a PDF with `web_fetch` returns a short error instead of its bytes, and pages that declare their charset only in a `meta` tag are read correctly.
- Long Lark and Feishu replies are split into several messages instead of failing.
- A remote MCP server with a saved bearer token that passes its test shows as connected.
- A text NUL byte in an ID, search query or filter no longer causes a server error.
- The web app backs off when the API is unreachable instead of retrying every second from every tab.
- Mobile: messages resume sending after a rate limit passes, the Android keyboard no longer covers the composer, pages scroll with iOS momentum, and live updates reconnect after the session or Space changes.
- Desktop: no longer hangs on startup when the legacy session check stalls, an older downloaded update can no longer install over a newer app on Mac, Windows with the native frame has no empty gap at the top left, and a computer can pair through a proxy that requires authentication.
- Self-hosted servers forget a device push token Apple rejects as bad.
- Server images build and publish from forks whose owner name has capital letters.

### Self-host upgrade notes

- Memory provider and cloud computer size now live on the account, with per-Space overrides. Nothing is migrated: existing per-Space memory connections and per-computer sizes keep applying until changed.
- Admin default model and computer provider are now under **Admin > Server defaults**.
- `USER_DEVICE_FORWARD_ORIGIN` should point directly and privately at the API instance that holds the desktop socket, not a shared load balancer.
- `infra/compose/pitr.sh` and the production deploy script read `.env` values the way Docker Compose does (quotes, inline comments, `export` prefixes, Windows line endings).
- `INBOUND_EMAIL_DOMAIN` accepts internationalized domains in their `xn--` form.

## [0.16.0] - 2026-11-24

### Security

- Signed-in API requests sent by a browser from a page the deployment does not trust are now refused. Before, a page on a sibling subdomain could make a signed-in user's browser call the API. The web, desktop and mobile apps are unaffected.
- Production servers no longer trust the local Expo dev-server addresses as browser origins.
- `AUTH_RATE_LIMIT_ENABLED` turns the rate limit on sign-in, sign-up, password reset, email codes and passkeys on or off explicitly. Before, the limit ran only when `NODE_ENV=production`, so a server started without that variable had none ([configuration](docs/self-host-configuration.md)).
- Servers that run Claude Code with its setup token no longer tell the model the operator's account email, so a bot can't repeat it to people it talks to ([models](docs/self-host-models.md)).
- Bots running on their own (routines, webhooks, messages from other bots, a new bot's first task, tickets) can now use bot management tools. Reading the bot list just works, and every change waits on a fresh owner approval card that **Always allow** does not skip.
- Saving an MCP server and the bots that can use it is now all or nothing, so a failed save no longer leaves the server open to every bot. A bot archived while the list was open no longer gets hidden access.

### Added

- Bots make images and videos with the member's own model connection when that provider can generate media, and fall back to the deployment's media provider otherwise. Members who connect such a key get an **Image model** and a **Video model** picker in Model settings, and what that media costs shows in Settings > Usage.
- `MEDIA_GENERATION_PROVIDER=openrouter` sends bot image and video generation through OpenRouter ([models](docs/self-host-models.md)).
- DeepInfra is available as a hosted model connection: paste an API key and pick from its chat models.
- Model settings has a **Thinking** dropdown (Off, Minimal, Low, Medium, High, Extra high, Max) in place of the "Supports thinking" checkbox. It sets the level a model uses when a chat, bot or role picks none.
- Bots can save a rule that only holds for a while, such as a pause until someone is back. Once it ends, the rule moves to an archive you can still read on the memory screen. New memory entries also record the day they were saved.
- Bots can correct facts in any of their private memory documents, such as an imported `USER.md`, and bots using Supermemory can forget a single wrong or outdated memory.
- When a site emails a sign-in code to the bot's own inbox or to the user's connected email, the bot reads it and types it in. It asks for the code only when it went somewhere the bot can't read.
- A bot can archive itself after the owner approves. Its routines and computer stop, and the owner can restore it like any archived bot.
- Approving a routine edit shows the routine's name and each change next to its previous value, with schedules as everyday times.
- Edit a saved MCP server on mobile: test it, change its name, URL and bearer token, pick which bots can use it, or delete it.
- A frozen browser on a computer restarts by itself, keeping the bot's sign-ins and leaving other bots on the computer alone.
- `SANDBOX_COMPUTER_GPU` gives Docker computers' browsers one host GPU render node, such as `/dev/dri/renderD128`, for hardware WebGL. It is off by default; enable it only with a GPU dedicated to bot computers ([Docker computers](docs/self-host-docker-computers.md)).
- Files dropped anywhere on an open chat attach to the message box, not only when dropped on the box itself.
- A Settings gear sits at the bottom of the mobile chat sidebar, and the Apple Watch chat shows a typing bubble while a bot works.
- Links to the web app show a preview card when pasted into social and chat apps.
- Single sign-on: `OIDC_AUTHORIZATION_PARAMS` adds parameters to the sign-in request, such as `domain_hint=example.com`, and `OIDC_EMAIL_VERIFIED_CLAIM` names the claim that proves the email for providers that leave `email_verified` out ([accounts](docs/self-host-accounts.md)).
- Install on any VPS with no SSH by pasting the cloud-init user data file into the host's create-server form, and `infra/compose/docker-compose.standalone.yml` starts Rakazo from a Compose URL with no shell, installer or `.env` ([self-hosting](docs/self-host.md)).
- The one-line installer installs Docker when it is missing on a fresh Linux server run as root. The docs now give the minimum server size: 2 vCPUs and 4 GB of RAM.
- Self-hosters can build and sign their own iOS app with `RAKAZO_IOS_BUNDLE_ID`, `RAKAZO_APPLE_TEAM_ID`, `RAKAZO_EXPO_PROJECT_ID` and `RAKAZO_EXPO_OWNER`, with no edits to the app's config files.
- Operator commands: `admin.js access grant <email> <free-months>` gives an account free months of the own-key plan, and `billing refund <email>` with no invoice previews the newest paid invoice ([self-hosting](docs/self-host.md)).

### Changed

- Paid plans get a separate monthly $1.00 balance for image and video generation on the hosted media provider, shown in Settings > Usage. Hosted media is refused for trials and once the balance runs out.
- The admin refund command now refunds only a credit purchase's unused credits by default. `--full` still refunds the whole charge.
- A recurring routine no longer starts a new run while its previous run is still active. If that run is waiting for an answer, answering it continues the run.
- Bots save lasting facts you mention while asking for something else, and fill a saved website login instead of asking for command passwords.
- A bot notifying a group it belongs to from outside that group posts there itself instead of relaying through another bot and posting twice.
- Public MCP directory results appear under their own heading below your catalog, with each server's address and icon. Adding one warns that nobody has reviewed it.
- When a memory provider recalls notes on every run, those notes go after the chat history, so the prompt cache is reused and replies start sooner. The sidebar also downloads much less data when it refreshes.
- On iPhone, the chat composer matches the system's message fields, sheets share one top bar with close on the left and the action on the right, and pinned chats show as a grid of large avatars like desktop and Android.
- The round buttons in the web and desktop top bar, sidebar and side panel share one glass style, and copies of the same bot's moving avatar move in step.

### Fixed

- On Android, the chat's message box no longer stays hidden under the keyboard.
- The Android app no longer closes on a chat with a Mermaid diagram, and the diagram shows at full height.
- Bot replies show on the Apple Watch while the iPhone is asleep.
- The mobile share picker no longer stops responding after a failed navigation, and on iOS shared images and files are kept until the chosen chat adds them.
- When a mobile voice call can't start, the app says why instead of opening Voice settings.
- Chats on slow connections finish loading and go live instead of retrying every 2 seconds forever.
- Bots with full memory make room and save the new fact in one edit instead of looping on errors.
- A computer still restoring its disk after a restart no longer fails its first command, and a run that arrives while a computer is going to sleep wakes it straight back up.
- On a shared computer, a bot's shell and terminal drive that bot's own Chrome instead of the first screen's.
- A computer's saved home is no longer deleted early as unused when its organization paid for a plan that has since lapsed.
- Copying a routine keeps the original routine's time zone.
- Gemini 4 Neon and Gemini 4 Hydrogen no longer fail every message at the **Extra high** thinking level. A saved Extra high now runs at High.
- Adding an MCP server that accepts only pre-registered apps asks for an OAuth client ID instead of failing.
- Single sign-on accepts `email_verified` sent as the text `"true"`.
- Browser dictation in a language the browser can't recognize switches to the connected transcription provider.
- Credential requests wrap on mobile instead of being cut off.
- Pi tools whose nested inputs accept any JSON value take object arguments again.
- Desktop: **Let bots use this computer** works on Linux desktops Chromium does not recognize, such as Hyprland, Sway and i3, when a system keyring runs; **This computer** setup no longer stops when Rakazo's data folder is reached through a symlink; and the macOS server finds command-line tools installed for the current user.

### Self-host upgrade notes

- Signed-in API requests from origins outside the deployment's trusted web origins are now refused. A server whose sign-in already works is unaffected.
- A server started without `NODE_ENV=production` has no sign-in rate limit unless you set `AUTH_RATE_LIMIT_ENABLED=true`.
- If you run Claude Code signed in with `claude auth login`, switch to the setup token (`RAKAZO_CLAUDE_CODE_SETUP_TOKEN=1`) to keep your account email away from the model.
- When a bot, role or chat leaves the thinking level unset, a model now runs at its connection's saved level instead of medium.
- If you install with the standalone Compose file, back up its `secrets` volume with the database, because it holds the generated `ENCRYPTION_KEY`.

## [0.15.0] - 2026-11-23

### Security

- Changing an MCP server's URL no longer carries its stored bearer token, header values or an OAuth client that never signed in to the new address. Before, the connection check after saving sent the old token to the new URL.
- `RAKAZO_NAV_LINKS` also rejects links to the app's own routes written in other letter cases or percent-encoded, such as `/API/me`, matching how the bundled proxy routes them.
- Password managers no longer fill or save in the vault's login fields.
- The web server refuses to start when its build id is not a plain timestamp, so a malformed id cannot touch files outside the asset archive.

### Added

- Attach Word (.docx) and PowerPoint (.pptx) files to a chat, and bots can hand them back. Macro-enabled and legacy Office formats are still refused.
- A routine's owner can switch on **Use my computer** so scheduled runs, Run now and @mentions use the computer paired in the desktop app, with the same approvals as in chat. Changing the routine's prompt, owner or bot, or the paired computers, turns it off.
- Webhooks on private installs: set `INGRESS_PROVIDER` (`manual` with `INGRESS_PUBLIC_URL`, or `tailscale`) to publish only the inbound webhook routes at a separate public address while sign-in, the app and the API stay private ([webhooks](docs/self-host-webhooks.md)).
- Operator admin commands inside the API container: `admin.js bot webhook-key <bot-id>` issues a bot's webhook key, and preview-first commands delete accounts, cancel subscriptions and refund invoices once given `--confirm` ([self-hosting](docs/self-host.md)).
- A scheduled routine whose runs fail five times in a row for a reason the user must fix, such as their own model connection or quota, pauses itself and the bot says why in the routine's chat.
- Bots can see images they fetch or read, save lasting facts you mention in passing without being asked, see and pick models from custom connections, and change more chat preferences on request, such as the composer's model picker and reply streaming.
- When a bot asks a question, approval or secret in a chat app such as Telegram or Slack, the message links to that bot's chat in the app, and signing in from the link returns you there.
- Click any image in a chat to browse all of that chat's images in a lightbox with arrow keys and thumbnails.
- A webhook routine created from chat has a key button on its chat row, on web and mobile, showing its URL and key after the creator confirms their identity.
- Settings has a Spaces tab that lists your Spaces and opens each one's page, on web and mobile.
- GitHub, Linear and Notion can be connected directly from Integrations on self-hosted servers, and the public MCP directory can be searched from the same list.
- Azure Blob storage can authenticate with Entra ID through `OBJECT_STORAGE_AUTH` (service principal with secret or certificate, workload identity, or managed identity) ([storage](docs/self-host-storage.md)).
- Self-hosted speech connections can save a transcription vocabulary of names and terms.
- On mobile, swipe between images and videos in Artifacts and download them to the photo library.

### Changed

- Signing in with a Claude or ChatGPT subscription now starts on a stronger model. API keys keep the lighter defaults, and models you picked are kept.
- Bots can hand work back and forth for up to 100 messages in a chain, up from 6.
- Pinned chats show as a grid of large avatars in the web and desktop sidebar. Collapsed sidebar sections show chat counts, and the Space gear opens its settings directly.
- A sent text message appears in the web chat at once, and the chat's status line says Thinking between steps.
- The chat header fades messages softly as they scroll under it.
- Hosted speech from any voice provider priced per character counts against the plan's speech allowance.
- Computers boot faster, and bots skip cross-chat history search in runs that cannot use it.
- With one Space, Settings lists it by name like several Spaces. Chat Find says "No matches" instead of 0/0. A read-aloud failure with no voice set up offers **Open Voice settings**.
- Mobile Integrations paints its last answer instantly after a cold launch, and a removed bot template says so instead of showing an error.

### Fixed

- Changing which bots can use an MCP server no longer removes it from archived bots, so a restored bot gets its servers back. You can also choose a teammate's bot in the same Space, and it uses the server only in runs the server's owner starts.
- The mobile app no longer restarts in a loop on phones set to Arabic, Persian or Urdu, and iOS permission prompts appear in every language the app ships.
- Android dictation no longer cancels itself once a transcribing voice provider is connected, and wide code blocks and tables in Android chats scroll sideways.
- Computers no longer leak a session D-Bus daemon per command, which could hit the process limit on long-running computers. Desktop setup restores the missing screen-sharing tool, so a bot's Linux computer starts again.
- A busy thread that delegates work no longer keeps reconnecting and delivering messages late.
- Replies from local model servers that cache the prompt are no longer slowed down while a computer's disk is nearly full.
- Replying to a bot's welcome question or daily check-in counts as your turn, so the bot can search your other chats from that reply.
- Typing on a computer from the phone browser no longer erases text after the Space-bar gesture moves the caret.
- Teaching by demonstration keeps its last inputs and never moves them into the next recording.
- Usage loads for accounts on the old `Asia/Rangoon` timezone name, and meeting transcript times past an hour read as H:MM:SS.
- Outbound requests to a single address follow Node's `--dns-result-order`, so hosts with no IPv6 route can avoid failures.
- Fixed smaller issues in Pages (charts, pictures, Select, search, right-to-left contents), the browser on computers, emoji kept whole in names and menus, accent-insensitive mobile search, screen-reader labels, right-to-left shortcut help, desktop setup sizes and runtime checks, group members, Boards, Skills retry, integration logos and the model catalog.

### Self-host upgrade notes

- `BOT_MESSAGE_MAX_HOPS` is removed. The bot-to-bot limit is now a fixed 100.
- Webhook ingress is off unless `INGRESS_PROVIDER` is set. When set, the API opens a second port, 3101, and Compose gains an opt-in `tailscale-ingress` profile.
- A routine that already meets the five-failure rule pauses on its next failure after upgrading.
- New opt-in `RAKAZO_CLAUDE_CODE_SETUP_TOKEN=1` passes `CLAUDE_CODE_OAUTH_TOKEN` to the Claude Code CLI provider so a headless server can run model turns ([models](docs/self-host-models.md)).
- If you use `RAKAZO_NAV_LINKS`, a link reaching an app route through different casing or percent-encoding is now rejected.

## [0.14.0] - 2026-11-22

### Security

- Auto Review knows when a recipient, site, payee or bank account appeared only in content the bot read, and asks before sending private data, granting access or paying that party. After a run reads outside content, it also checks shell commands, typing into pages, desktop input and opening new sites. Saving memory or skills, changing routines and rewriting instructions after outside content are checked against what the owner actually asked for ([approvals](docs/approvals.md)).
- Only the person who made a routine can edit it, so an edit no longer makes the routine run with the editor's accounts. Restoring an archived bot or group turns back on only the restorer's own routines.
- Bot run prompts are encrypted at rest with the Space's keys, like chat messages. Memory text is escaped before it reaches the prompt, so a saved memory cannot read as instructions ([content encryption](docs/content-encryption.md)).
- Names and labels lose invisible text-direction characters, so a chat member cannot disguise their name as someone else's.
- Voice no longer uses a model connection set to zero data retention, and switching a call to **This device** voice keeps later replies off the hosted voice provider.
- When desktop runs its local server without Docker, its computer bridge listens only on this machine. Its protection guard refuses `killall5`, and switching servers removes the cookie that lets its window create local accounts.
- Every embedded computer screen runs in a sandboxed frame. `/internal/health` returns deployment details only inside the deployment's network.
- Deleting a Space always disconnects its meeting bots and calendars and removes stored secrets. Handled webhook, Git and email deliveries cannot be replayed after chat history retention deletes their messages.
- `SIGNUPS_ENABLED=FALSE` now closes signups, and unreadable values for security settings stop startup instead of falling back to a looser default.
- Purchase approval matches clicks correctly in a zoomed browser, recognizes login, cancel and card fields in more languages, and skips the action on a page that cannot be read instead of asking to approve a payment.
- Fixed smaller issues in image handling from tool servers, credit restoration after disputes, push delivery during upgrades, the meeting allowance, Git webhook signatures, plugin review emails and a regular-expression dependency.

### Added

- Share a Page privately with specific accounts. Reviewers can comment by section and ask the bot for a revision the owner can preview and publish ([Pages](docs/pages.md)).
- Bots can do more of what their owner can from chat: manage routines and watch intervals, edit or delete skills and shared memory documents, remove remote MCP servers, and change their own and managed bots' settings. Changes to other bots follow the owner's approval mode.
- Bots can list upcoming events and add events to a chosen calendar. In a private mobile chat, a bot can use the phone's calendar, and on iOS create and complete reminders.
- Meeting bots can join Microsoft Teams meetings from a pasted link or a connected Google Calendar ([meetings](docs/meetings.md)).
- **Settings → Computers** sets the size of each cloud computer and lists paired computers. Restore earlier versions of a computer's saved files from the bot's settings. With several paired computers, bots stay on the first one and switch only while it is offline.
- The ticket Board has drag-and-drop status, a table view, and, with the Board lab on, a rail to switch between **Chats** and **Board** ([Board](docs/board.md)).
- Organizations have an **Activity log** with export. Owners and admins see every event, other members their own.
- Model setup follows the same steps on every platform, and keys without credits are refused when connecting. New choices include GPT-6.2 Sol and Astra for ChatGPT account connections, OpenRouter for voice, Mnemoverse for memory, Microsoft Decision 1.1 for Auto Review, and Concentrate AI as a hosted preset. Connections that support it have a **Zero data retention** switch.
- Admins can set the shared model and key for everyone in **Settings → Models → Default for everyone** on web and desktop.
- Billing offers an **Ultra** plan for customers who bring their own model, and paid plans get an included speech allowance when hosted speech is configured. Mobile users on a self-hosted server can choose an optional **Support Rakazo** subscription.
- Thai is available as a UI language. Encrypted chat search finds Chinese and Japanese terms in the middle of a sentence.
- Cmd+Shift+M opens the composer's model list and Cmd+Shift+E cycles thinking levels. Desktop's Connect apps moves to Cmd+Shift+A, and right-click offers **Copy Link Address**.
- **Import an agent** sits next to **New bot**, and a new account's first bot offers to move from another assistant.
- On mobile, select several messages to copy, switch back to servers you used before, and rate the app from Settings. Wide screens can hide the chat list.
- The full-window computer view can save a screenshot. Desktop's local server can create more than one account from the app window.
- Self-hosters can generate images through any OpenAI Images API server with `MEDIA_GENERATION_PROVIDER=openai` and `MEDIA_GENERATION_BASE_URL`, limit connectable model providers with `RAKAZO_MODEL_PROVIDER_ALLOWLIST`, set unattended approval expiry with `UNATTENDED_APPROVAL_EXPIRE_AFTER_MS`, and limit Telegram bots to direct chats with `TELEGRAM_GROUPS=off`. The supervisor `egress` command reports whether new computers get restricted network access ([Docker computers](docs/self-host-docker-computers.md)).

### Changed

- The Apple Watch app looks like Messages, renders Markdown, and works while the iPhone is locked.
- On calls the bot speaks each sentence as soon as it is written, and people speaking Chinese, Japanese or Thai can interrupt it.
- Approval cards ask a plain question and show only changed lines for instruction edits. Auto mode no longer asks before plain reads, public pages or searches.
- Chat shows a sender's name once above consecutive messages, and a long streaming reply stops scrolling once its first line reaches the top.
- **Settings → Messaging** lists every chat app as its own row. Slack replies keep their formatting and split long messages. Files sent to bots in chat app direct messages arrive reliably and in order.
- Subscription sign-in shows numbered steps, copies the device code before opening the provider, and survives brief provider errors. The web model picker lists newest models first and opens on the model in use.
- A Vault holds up to 1,000 items. One-time reminder routines delete themselves after running, and open work untouched for 14 days is parked.
- Every new account gets the starter Chief bot, including mobile signups.
- Reading files from a stopped computer is faster and waits for the saved copy before waking it. Team computer saves give up quickly when over the size limit. Stopped computers wake at the chosen size.
- Bots see images returned by MCP tools, and MCP tools with nested parameters show their real fields. Installing an API from an OpenAPI document handles relative server URLs, and GraphQL returns partial data with field errors.
- Settings → Usage shows cached input tokens and counts local-model calls as free. Dates use the app language and show the year for earlier years. Prices and sizes on mobile use the language's number format.
- Screen readers announce new replies, failures, search progress and saves across web and mobile, and repeated buttons name what they act on.

### Fixed

- Computers that are damaged, rate limited, at their provider's cap or slow to start report a clear status or ask to **Recover** instead of failing runs with a server error. Setup reinstalls missing screen tools and waits for the package manager, and saves survive files deleted mid-save.
- A provider error partway through a reply, or a request that hits its deadline, can retry or move to a backup model. Saving an existing model connection no longer makes it the main model.
- A typed answer after a paused run resumes reaches the bot once. A message from another bot waits for the chat's current run instead of being handled twice.
- Restoring an archived bot turns its routines back on, and routines held after a model sign-in failure resume when the model reconnects.
- Messages over 100,000 characters keep your draft with a clear error. Text shortened for previews and summaries no longer cuts emoji in half.
- Phone keyboards on computer screens handle Korean, Japanese and Chinese input, emoji and Ctrl. Take control no longer types doubled keys, and a bot's panel no longer shows another bot's screen.
- MCP servers saved as SSE connect after moving to Streamable HTTP, and connected apps deleted at the provider are marked for reconnect.
- Desktop fixes Find, window sizing, the update check, offline update servers, full disks on Spanish-language Macs, and copying Space invite links. Computer Access on a Mac without Docker offers **Use this Mac**.
- Mobile fixes crashes from the chat header invite button and some catalog icons on Android, keyboard and landscape layout, dark mode tables, double-tap Delete account, and shared photos without a file type.
- Right-to-left layouts, charts and tables on Pages, login field labels in more languages, link detection near CJK punctuation, and skill imports with duplicate names or extra whitespace now behave correctly.
- Tapping a mobile notification opens its chat with the chat list underneath, so Back returns to the list. Mobile Meetings, Pages and artifacts recover from a failed load, and restoring archived chats shows distinct errors.
- `install-images.sh` deletes replaced images on Docker's containerd image store, and `content-encryption status` finishes on large tables.

### Self-host upgrade notes

- After deploying and once the previous release has stopped, run `content-encryption migrate` to encrypt existing run prompts. Before rolling back, set `CONTENT_ENCRYPTION=off` on the API and workers, then run `content-encryption decrypt` ([content encryption](docs/content-encryption.md)).
- Welcome, referral, model connection reminder and agent import emails are sent only when `EMAIL_COPY_DIR` holds their copy. `WELCOME_EMAIL_ENABLED` is removed.
- These settings now stop startup when their value cannot be read: `SIGNUPS_ENABLED`, `TELEGRAM_GROUPS`, `LARK_DOMAIN`, `RAKAZO_AUTO_REVIEW_MIN_CONFIDENCE` (0 to 1), `AUDIT_EVENT_RETENTION_DAYS`, `USER_DEVICES_ENABLED`, `RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC`, `RAKAZO_LIVE_MODEL_CATALOG` and `MAX_TOOL_CALLS_PER_TURN`. `RAKAZO_LOCAL_MODELS_URL` refuses embedded credentials; use `RAKAZO_LOCAL_MODELS_API_KEY`.
- `SANDBOX_TEAM_SCREEN_LIMIT` and `SANDBOX_MAX_COMPUTERS_PER_SPACE` now reach the supervisor on Compose installs. On the native desktop stack, ` #` in `.env` starts a comment; quote values that contain it.
- Monitoring outside the deployment's network should use `/health` instead of `/internal/health`. Log tooling matching `Completed task` or `Failed task` should match `job_queue.log` events instead.
- Members whose voice used a zero data retention connection need a separate voice key. Phone calendars and reminders need the new mobile app build.

## [0.13.0] - 2026-11-19

### Security

- Approval settings now apply across routines, connected chat apps, and work influenced by outside content. Auto Review considers recent instructions from the owner, asks about new sites when a URL could disclose private information, and can use the deployment's included reviewer when the selected one is unavailable. Unattended approvals expire after 30 minutes. Explicit blocks and spending limits still apply ([approvals](docs/approvals.md)).
- Creating event triggers or saving skills can require approval when outside content may have influenced the request.
- Remote secret stores clean up unused credentials after interrupted writes, replaced sign-ins, and deletion of accounts or workspaces with connected services.
- Locked down which credentials screenshot jobs receive, removed messaging addresses from invalid-address errors, and updated the inbound email authentication dependency.
- Billing expires checkout sessions created during organization deletion.

### Added

- Meeting bots can join supported calls and return speaker-labeled transcripts to Rakazo. Schedule attendance from Google Calendar for one-off and recurring events. Configured bots can also speak live or show a branded camera ([meeting setup](docs/self-host-meetings.md)).
- Edit plain-text Gmail and Slack drafts in the approval card before sending. Connected MCP servers can also ask a question or request confirmation in chat.
- Run routines from webhooks, Git events, connected chat messages, and email. Choose whether a routine runs alongside a chat or as a turn within it. Bots can post to groups they belong to from another chat or routine and hand work back to a coordinator when a step is done.
- Invite outside guests to a specific Space by email. Members can see which Spaces include guests ([Spaces](docs/spaces.md)).
- Add an optional model picker to the composer on web, desktop, and mobile. Web and desktop also show thinking controls alongside the models.
- Sign in to catalog MCP servers from web and mobile. MCP calls can wait up to six minutes, and reuse the session's tool list.
- Attach QuickTime, 3GP, HEIC and HEIF files, plus RAR and 7z archives. WhatsApp replies support files and images. Text and Markdown previews can be copied directly.
- Apple Watch users can read recent chats, reply, and respond to eligible requests. Mobile message notifications reach every signed-in device.
- Billing shows computer hours by computer and lets users choose Rakazo credits or their own model connection where both are available.
- Saved logins can select an option in a native dropdown without exposing the saved value to the bot.
- Self-hosters can opt into scheduled stable Compose updates and set chat history retention with `CHAT_HISTORY_RETENTION_DAYS` ([upgrading](docs/self-host-upgrading.md#scheduled-stable-updates), [configuration](docs/self-host-configuration.md)).
- Docker computers can route selected sites through a browser proxy script with `SANDBOX_COMPUTER_BROWSER_PROXY_PAC_URL`. Operators can set the saved-workspace limit with `WORKSPACE_SAVE_MAX_GB` ([Docker computers](docs/self-host-docker-computers.md#browser-proxy), [storage](docs/self-host-storage.md)).
- Self-hosted public memory servers can connect without enabling private-network access. Discovered `.local` model and voice servers can accept API keys over HTTP on the local network.

### Changed

- Chats open and jump to messages faster. Mobile preloads recent chats across Spaces, renders replies with native Markdown, and displays bot-question choices as rows. Desktop can preview the last message from the collapsed sidebar.
- Read files from saved, stopped computers without waking them. Idle computers can sleep during runs that do not use them. The bot panel shows the live screen and connection progress.
- Desktop's **Quit and Stop Bots** action stops its local server. Switching away from **This computer** also stops that server.
- Agent import guides users through setup, supports more imported routines and memories, and lists anything the new bot still needs help setting up in its chat.
- Model setup takes fewer steps, and eligible owners get a reminder in their language when they have yet to connect a model. Bots can save standing requests to their instructions alongside other settings changes.
- Inbound email leaves quoted and repetitive text out of the bot's context and opens attachments on demand.
- Hosted trials include more computer time. Past-due subscriptions lose paid access after a failed payment and regain it when payment clears.

### Fixed

- On Mac, recover a closed renderer, wait for the local database to accept connections before migrating, restore access to the account menu under the window drag area, and guide users through local Mac control permissions.
- App sign-in keeps watching slow attempts, connects the attempt that completes, and handles duplicate desktop callbacks once. MCP refreshes preserve newer credentials.
- Model failover handles a credit limit reported during streaming. Claude Code bots recover from requesting an unavailable tool. Image attachments use their actual format in model requests.
- Keep replies written before approval or another pause, clear a read chat's notification dot while a bot waits for an answer, and keep completed helper cards readable when a task contains long unbroken text.
- Mobile computer screens accept typing in more cases and keep the trackpad active until a real mouse move. Calls omit tool status labels, and stale responses leave the current work card in place.
- Preserve the previous successful source backup when a replacement fails, stop waiting when Postgres cannot start during a restore, and keep volumes when stopping a source Compose stack.

### Self-host upgrade notes

- New published-image Compose installs default to stable images. Existing installs can opt into scheduled stable updates ([upgrading](docs/self-host-upgrading.md#scheduled-stable-updates)).
- Review bots set to **Never ask** if you previously relied on implicit blocks. To enable meetings for every Space on a configured deployment, set `MEETING_SPACE_IDS=*` ([approvals](docs/approvals.md), [meeting setup](docs/self-host-meetings.md)).
- Upgrade self-hosted Supermemory to v0.0.9 or later before using the new namespace API. Existing public memory connections classified as private can be saved again to update that classification ([integrations](docs/self-host-integrations.md#self-hosted-memory)).
- Reconnect Executor using the new sign-in flow. If you use Outlook shared mailbox tools, reconnect the account to grant the expanded permissions.
- Wait for the previous API and workers to drain before enabling `MODEL_CREDIT_OFFERINGS` ([model credit offerings](docs/deployment/model-credit-offerings.md)).

## [0.12.0] - 2026-11-16

### Security

- Cloud-agent tools enforce the bot's current integration assignments and allowed tools before using a connected account.
- Inbound email needs signed recipients before it can be treated as the owner's instructions; an SPF pass reported by a relay is no longer enough. Email routines can still accept signed mail as outside data ([inbound email](docs/self-host-inbound-email.md#who-can-start-work)).
- Saving memory after reading outside content follows the run's approval mode and **Always allow** list, including after a run resumes ([approvals](docs/approvals.md)).
- Spoken answers containing both yes and no cannot approve an action. A texted YES or NO applies only to a group invite or agent connection request delivered before the reply.
- Ambiguous checkout totals require manual payment, including when an approved action is checked again. Amounts such as `$.99` are read as cents, and payment-method controls are excluded from purchase approval.
- Model connection errors and logs hide more credential formats, including quoted and encoded values, custom headers, URL passwords, cookies and nested JSON. Card redaction also covers grouped American Express and Diners Club numbers.
- Team-chat sender and channel names cannot escape their prompt labels. Malformed stored approval, plugin and billing configuration is rejected, and unexpected internal errors are no longer shown as client error details.
- Removing connections and replaced secrets retries external cleanup after temporary failures. Desktop tool servers keep sign-in cookies separate from each other and the app, and disconnecting clears that server's browser.
- Native clipboard writes require HTTPS or a loopback origin. App sign-in links reject malformed addresses and non-web schemes before reaching native handlers.
- Private memory endpoints, including loopback addresses, require operator consent at the adapter boundary as well as the API.
- Billing database triggers resist temporary-object shadowing, and organization deletion keeps Spaces inaccessible when a replacement deletion attempt fails.
- Sign-up domain restrictions reject malformed addresses containing more than one `@`. The computer supervisor requires authentication on unknown routes as well as registered ones.
- Crafted text no longer causes excessive parsing work in chat Markdown, voice reading, page validation, imported agent settings, provider errors and model replies. Cloud-agent schemas and expanded OpenAPI server addresses also have bounded processing.
- Error reporting refuses plaintext HTTP collectors instead of sending diagnostic context without encryption.
- Updated vulnerable build and release dependencies and container tooling. Some container advisories still lack upstream fixes; these updates do not resolve every reported vulnerability.
- Source-checkout integration and browser tests always use the local encrypted secret store, preventing test credentials from being written to a configured external store.

### Added

- Organization owners and admins can invite people, change member roles and remove members from Settings > Organization > Members. Each new member gets a private Space; joining does not reveal anyone else's Spaces. Paid organization seats follow membership, and removing a member keeps their work in the organization.
- Optional conversation memory can learn from direct and group chats, recall facts and answer questions from a bot's own memory. Memory is isolated by default; choosing **Shared** pools learned conversations, including direct chats, within the Space. Connected memory providers can be edited without disconnecting ([memory](docs/memory.md)).
- Vault items can limit which bots use them, ask before each use, hold additional login sites and authenticator keys, and show usage history. Import saved logins from CSV ([reusable credentials](docs/bot-secrets.md)).
- Each connected model has its own context and output limits, image support and thinking settings, with a searchable model list and individual settings pages. Connections can also supply project and region routing where required ([models](docs/models.md)).
- Connect your own T3 Code environment and hand it coding work through the cloud-agent card, including follow-ups and cancellation ([integrations](docs/self-host-integrations.md)).
- Import Agent Skills catalogs or individual skill folders from GitHub, including supported referenced text resources; imported scripts are not executed ([skills](docs/skills.md)). Agent imports also accept a Grok Bot's self-export ([import an agent](docs/import-an-agent.md)).
- Custom MCP servers offer browser OAuth sign-in when being added, and each server gets its own sign-in browser session.
- Optional Google and Apple account sign-in, with passkeys available alongside the other methods and the last-used method marked ([account sign-in](docs/self-host-accounts.md)).
- Large composer pastes can be attached as a file or kept inline. Cmd/Ctrl+L on desktop, or Cmd/Ctrl+Shift+L in a browser, quotes selected transcript text. Slash commands work anywhere in a message with Enter choosing the highlighted command.
- Settings > Labs enables the ticket board and its bot tools for an account.
- Usage can be broken down by bot and model over a local-calendar date range.
- Self-hosted speech and transcription can use separate servers and keys ([voice and calls](docs/voice-and-calls.md)).
- Object storage supports Azure Blob Storage through the existing storage connection settings ([storage](docs/self-host-storage.md)).
- Docker computers can optionally expose host GPUs to bot programs. Railway computer browsers can optionally use an upstream proxy; shell programs still connect directly ([Docker computers](docs/self-host-docker-computers.md#gpus-for-programs), [computer providers](docs/self-host-sandbox-providers.md)).
- Mobile has a Computers settings screen for paired computers and revocation, a full-screen computer trackpad with zoom and scroll controls, and section renaming by long-pressing a heading.
- Forks can publish signed macOS-only desktop releases with updates from their own repository ([fork distribution](docs/fork-desktop-distribution.md)).

### Changed

- Bot settings share one panel with advanced controls folded away. Computer maintenance lives in bot settings, and the computer screen uses one control model for viewing, taking control and returning control.
- Switch and create organizations from one menu. Integration pages list the app's own actions, and account Vault settings point to the Space's vault when it keeps separate items.
- One-to-one messaging apps show a bot's pending question or computer takeover request as text, with a link back to the app. Group conversations keep these requests private.
- Unanswered bot questions stay open until someone answers, except when the run holds a single-use login or code that must expire.
- Bot email sending uses a separate SMTP connection and a per-account recipient allowance; by default bots can send only to their verified owner. Mailbox-rule forwards and signed Microsoft 365 mail can start email routines as outside data ([bot email](docs/self-host-inbound-email.md)).
- Activity, routines, chat rosters and computer updates refresh through live change signals instead of polling.
- Runs recover from brief database outages, and deploys let in-flight turns finish or hand work back between steps instead of cutting them off.
- Bots retain earlier tool calls, results and the latest kept screenshot for later turns, and stop unproductive loops when one tool keeps returning the same result.
- Delegated bots keep their own instructions and capabilities and run independently while the parent remains available, returning results and attachments to the originating chat.
- Connector audit entries identify the linked account used for an action ([audit log](docs/self-host-audit-log.md)).
- Mobile bot deletion warns about groups that will also be removed. Android voice calls finish recognizing speech sooner and avoid transcribing the bot's playback; speaking over a reply no longer interrupts it.

### Fixed

- Desktop Copy buttons work reliably and text fields have a native right-click menu. Chat search reveals matches inside horizontally scrolling code.
- Desktop cancellation avoids putting a stopped local stack to sleep, local stack stop remains available after server switches, and offline update checks report cached results accurately.
- Renewed sessions send the refreshed cookie, keeping people signed in. Email sign-in works with browser Back, and model subscription sign-in works across multiple API instances.
- Model calls retry empty, thinking-only, interrupted and unfinished replies, including failures during tool calls. Tool results retain unique call identities, and incompatible encrypted reasoning can be retried without it.
- Tool-server connections recover when credentials rotate, keep refreshed sign-ins after an uncertain save, allow longer tool calls and retain healthy sessions after tool errors.
- Tool-server connections also retry when credentials are replaced before connecting; editing a server mid-run makes it unavailable for that turn instead of failing the run with an internal error. Servers needing sign-in report **Reconnect** even when their suggested sign-in address is unusable; settings still validates the address before opening it.
- Speech playback retries with a supported voice when a server rejects the chosen one. Delayed chat-app connection codes cannot link the wrong bot after switching bots.
- OpenAPI tools preserve integer types, numeric bounds, minimum string lengths, nested parameter definitions, server-variable defaults and form query encoding. GraphQL headers are merged without case-related duplicates.
- Long messaging-app replies preserve formatting and link destinations when split. Group mentions accept `@all` and `@所有人`, rich-text mentions retain names, and inserted bot mentions preserve code source.
- Linked chats open in the correct Space and organization without an older read cancelling navigation. Repeated live events cannot make a finished chat appear active again, and Open work drafts survive the last saved item being removed.
- Old uploads stop being listed and copied to the computer after several text-only turns; files from older history remain available on demand.
- Failed computer starts clean up machines they leave behind, retry failed deletion and preserve recovery instructions. Remote computer deletion cleans saved bot files, and taking or releasing control avoids a duplicate screen read.
- Runs waiting for their bot's computer start when it becomes free, and finished runs stop leaving computers shown as busy. Backup jobs run at the intended instant regardless of the database timezone, and setup failures retry promptly.
- Routine next-run times stay correct across daylight-saving changes. Archived bots keep finished runs, and duplicate exact bot names are rejected.
- Pages handle nested table text, numeric sorting, date-only calendar values, wide Japanese and Chinese diagram labels, right-to-left galleries and table hints, and links with paired punctuation. Animated PNG attachments retain animation, fetched text honors its charset, and failed audio previews can be retried.
- Mobile keeps successful settings saves when the following refresh fails, asks before deleting unsent messages after sign-out, and keeps live notifications on the selected Space. Android chat scrolling retains the keyboard, landscape keyboards no longer cover the computer screen, and call audio resources are released.
- Payment history uses the currency's decimal precision, and declined credit upgrades make clear that the card was not charged.
- Credits from a disputed purchase are withheld during the dispute, removed if it is lost and restored if it is won.
- Backups work with multiple API containers, use the container's database settings and fail when the data directory is missing.
- Computers explain when an update cannot save oversized files and keep running. Interrupted workspace downloads use the normal provider-recovery path instead of failing as unexpected server errors.
- Database sessions use UTC, fixing incorrect session expiry, stale-work detection and chat counts on servers whose default timezone differs.

### Self-host upgrade notes

- Finish upgrading API and worker processes before relying on per-model settings; an older process refreshing a connection can discard them. Update the server before this desktop client when using single-use computer-screen sign-in links.
- Set `BOT_EMAIL_SMTP_URL` on API and worker to keep bot sending enabled; it no longer falls back to account email settings. Drain previous-release workers before enabling sending under the new recipient policy. Check DKIM signing if owner email stops starting chats ([sending](docs/self-host-inbound-email.md#sending), [inbound verification](docs/self-host-inbound-email.md#who-can-start-work)).
- Vault items can move under rotatable content-encryption keys. Stop previous-release API and workers before running `content-encryption migrate`; earlier releases cannot read migrated vault items. Follow the documented decrypt procedure before rolling back. Vault access restrictions require the restricted runtime database role ([content encryption](docs/content-encryption.md), [database roles](docs/self-host-configuration.md#database-roles)).
- Reimport existing OpenAPI connectors to pick up corrected server-variable defaults and query encoding. Update computer images for corrected browser-side checkout amount parsing.
- Plain HTTP `SENTRY_DSN` collectors are disabled; use trusted HTTPS to keep error reporting enabled.
- The migration sets the database's default timezone to UTC. Reconnect existing sessions; if the migration login cannot change that setting, follow its warning and run the command as the database owner. Remove conflicting runtime-role timezone settings.
- Optional `RUN_DRAIN_ENABLED=true` lets stopping workers finish turns before handing work over. Custom deploys should start replacements before stopping old workers ([run execution](docs/run-execution.md)).
- Optional `RAKAZO_API_REPLICAS` and `RAKAZO_WORKER_REPLICAS` scale the production Compose stack. Multiple API replicas require webhook delivery for Telegram and iMessage and sufficient database connections during deploy overlap ([configuration](docs/self-host-configuration.md#more-api-and-worker-containers)).
- Optional `RAKAZO_LOCAL_TOKENS_PER_MINUTE` paces local model calls, `RAKAZO_LOCAL_PROMPT_CACHE=off` tunes context trimming for servers without prompt caching, and `STUCK_WORK_NOTIFY_AFTER_MS` / `STUCK_WORK_EXPIRE_AFTER_MS` control stalled-run reminders and expiry ([local models](docs/self-host-models.md), [configuration](docs/self-host-configuration.md)).
- `COMPUTER_DEFAULT_MODE=dedicated` gives new bots a Private computer. GPU access through `SANDBOX_COMPUTER_COMPUTE_GPUS` and browser proxying through `RAKAZO_COMPUTER_PROXY` are opt-in: GPUs expose the host driver to bots, and proxy credentials are readable inside the computer. Enable them only for trusted users ([computer providers](docs/self-host-sandbox-providers.md)).

## [0.11.0] - 2026-11-12

### Security

- Updated third-party dependencies with known vulnerabilities, including the HTTP client used by model, mail and scraping connections, the mail sender, and XML and Markdown parsers.
- The development launcher's database cleanup accepts only database names it generated and quotes them, so forged database metadata can no longer inject SQL or point the cleanup at another folder. This affects source checkouts only.

### Added

- On Apple silicon Macs running macOS 26 or newer, the desktop app's **This computer** runs without Docker. The app downloads what it needs the first time you pick it, and each bot's computer runs as its own small VM with a firewall that lets it reach the internet but not your Mac or local network. If you already run This computer on Docker, the app asks once whether to move your bots and data; Docker is stopped, not removed. Intel Macs, older macOS, Linux and Windows keep using Docker ([This computer on a Mac without Docker](docs/desktop-mac-without-docker.md)).
- Message your bots from Microsoft Teams direct messages after linking your Teams account ([messaging apps](docs/messaging-apps.md)).
- Routines can watch a public HTTPS address and run only when its response changes, without starting a computer ([routines](docs/routines.md#when-something-changes)).
- When This computer needs Docker and it is missing, the desktop app offers one button to download the right Docker Desktop installer, opens Docker if it is stopped, and continues setup on its own once Docker is running.

### Changed

- Webhook and email routine runs now follow the owner's approval mode and **Always allow** list instead of asking on every step. Text in a webhook or email can try to steer the bot, so a tool on your **Always allow** list will run on it without a person looking ([approvals](docs/approvals.md)).
- When a bot needs you to use its computer, its card shows a still of the screen with **Skip**, **I'm done** and **Take control**, and folds into one line once settled.
- A bot's chat no longer shows the prompt that started a webhook, email or chat-message routine; it shows only what the bot does.
- Your chat bubbles stay close to the bot's avatar color, and the first bot created at sign-up starts orange.
- Answered questions stay in the chat as dimmed cards, with your reply shown once in its own message, and the iOS inbox controls sit closer to the sidebar toggle.
- Mobile settings are a short hub, with display and device preferences on a new **General** page and sign-in and security on an **Account** page opened by tapping your name.
- Usage shows when monthly computer hours next reset separately from the plan's renewal date, including on annual plans.
- InstaBox computers start at their plan's computer size. A stopped computer moves to its plan's size when it next starts, which discards its paused memory but keeps its files.
- Bots see every open scratchpad item at the start of a run, and know the scratchpad's title and notes size limits before writing.
- The sidebar updates when something changes instead of polling, and computer update progress is checked quickly only while an update is running.
- Deploys are smoother: the old API finishes in-flight requests before exiting, and apps spread out their reconnects and retries afterwards.
- Updating a self-hosted server downloads only the app's own files when its dependencies haven't changed, instead of the whole image.
- The worker spends less CPU on memory cleanup under load.
- Self-host monitoring raises the CPU overload alert when work actually waits for a processor rather than on a high load average, and says which measure tripped it.

### Fixed

- A Docker computer that comes up unable to write its home folder, such as after Docker or the host restarts, is restarted automatically instead of failing every run.
- Docker computers start on Windows hosts instead of failing a home folder permission check.
- Android message notifications no longer arrive blank while the app is in the background.
- Compatible model connections whose label already starts with the service name no longer repeat it.
- Chat tables sort decimals written without a leading zero, such as `.5`, in numeric order.

### Self-host upgrade notes

- Servers on Apple silicon Macs with macOS 26 or newer can run computers as VMs instead of Docker containers with `SANDBOX_PROVIDER=local-vm`, tuned by `LOCAL_VM_CLI`, `LOCAL_VM_COMPUTER_IMAGE`, `LOCAL_VM_CPUS` and `LOCAL_VM_MEMORY` ([computer providers](docs/self-host-sandbox-providers.md#local-vm)).
- The computer image now includes nftables, which `local-vm` requires; no action is needed.
- To enable Microsoft Teams, set `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD` and `TEAMS_APP_TENANT_ID` ([integrations](docs/self-host-integrations.md#microsoft-teams)).
- The bundled Compose files start the worker with `--max-semi-space-size=64`. If you maintain your own Compose file, add it to the worker's start command for the same CPU saving.

## [0.10.0] - 2026-11-11

### Security

- Updated the IP-address parser to fix a regular-expression denial of service affecting address parsing in rate limiting and proxy connections.
- Failed MCP responses now have a total size limit even when they use an event stream, preventing oversized error responses from being buffered without a bound.

### Added

- In the desktop app's **This computer** mode, bots can see and use Mac and Windows apps when **Let bots use this computer** is enabled. Screen access is limited to owner-started chats and asks for approval on the first use of each app in a Space ([computer](docs/computer.md)).
- See subscription allowances, reset times and remaining credits in the account menu and Settings > Usage, with the same breakdown on the mobile account screen.
- Voice connections can reuse a supported model sign-in for speech and transcription instead of requiring another key ([voice and calls](docs/voice-and-calls.md)).
- Added another optional remote computer adapter with suspend and resume support ([computer providers](docs/self-host-sandbox-providers.md#instabox-computers)).
- Mobile now offers French, Hebrew, Hindi, Korean, Brazilian Portuguese and Turkish; Hebrew uses a right-to-left layout.
- Owners can delete an unpaid organization from the plan choice, with the existing type-the-name confirmation.
- Operators can cap an account's total hosted model-credit usage without deactivating it ([billing](docs/self-host-billing.md)).

### Changed

- Deleting a bot on web or desktop names the group chats that will also be deleted, including their messages, files and pages.
- Bots retain earlier conversation by token budget rather than stopping at eight exchanges, helping them follow decisions made earlier in a chat. Longer retained history can use more input tokens.
- Bots receive a description of their Docker computer's tools and limits before starting work, and can offer the computer card when you need to see or scan its screen.
- Admin-granted credit now includes computer hours for organizations without a monthly plan; purchased top-ups remain unchanged.
- Mobile Activity replaces the regular chat list while the bell is on. Chat messages fade under the header and composer, page cards fill the message column, and Android answer options align to the left.
- Self-host monitoring now alerts on sustained CPU overload and low available memory.

### Fixed

- Local and compatible model streams honor the configured timeouts without a hidden five-minute limit. Leading inline thought blocks are treated as reasoning instead of appearing in replies, and rejected thinking levels recover from more endpoint error formats.
- Unresponsive Docker computers recover instead of leaving commands hanging or blaming the model connection. Quiet long-running commands keep their connection alive; recovery retains home files but ends running programs.
- Team computer file choosers open on the screen that requested them, screen startup waits for a chooser still launching, and stale process records no longer interfere with other screens after a restart.
- Computer workspace saves avoid repeated large-buffer copies, and mounted-home checkpoints keep screens available. Kubernetes computers whose pods disappear are recognized as gone and replaced automatically.
- Concurrent page-browser calls no longer read partially written settings. Group computer screens refresh when control changes in another tab, and typed input appears sooner during takeover.
- Voice calls keep a steady audio session so replies play and the microphone keeps working. Web and desktop no longer transcribe the bot's own spoken reply, and failed playback reports an error.
- Switching bots returns the transcript to the latest messages reliably. Snoozed open chats suppress ordinary browser notifications, and computer takeover requests produce one notification.
- The Mac computer-view header clears the window buttons, page views show one scrollbar, and dated bot-to-bot messages are easier to scan.
- The bot style setting stays available when no preference has been saved, so either style can be chosen.
- Incoming voice notes and other supported attachments are accepted when their reported media type includes parameters.
- Group messages, handoffs and membership changes no longer deadlock against a finishing bot turn.
- Group messages keep author labels after a bot leaves or is deleted. Android incoming-call labels use the selected app language; Android 12 and later still use the phone language for system-provided Answer and Decline buttons.
- Mobile dictation keeps a pending transcription across backgrounding or screen blur, and Send stays disabled until recording and transcription finish.
- Android custom server settings show Save, sheets fit tablets and foldables, composer controls align with the text, and voice calls show a hang-up icon.

### Self-host upgrade notes

- If you use hosted model-credit caps, finish updating both API and worker processes before relying on enforcement. Existing admitted calls can finish, and costs above their reservation can exceed a cap; personal model connections remain available ([billing](docs/self-host-billing.md)).
- Local and compatible model streams now fully respect `MODEL_STREAM_TIMEOUT_MS` and `MODEL_STREAM_IDLE_TIMEOUT_MS`. Setting the idle timeout to `0` allows a stalled stream to wait until cancellation ([model connections](docs/self-host-models.md)).
- Mobile language resources require the new native mobile build; the desktop release does not distribute that build.

## [0.9.0] - 2026-11-10

### Security

- Mobile discards sign-ins that finish after a server change, preventing the previous server's session credentials from reaching the new server. Offline sign-out now retries session revocation when connectivity returns; Android also suppresses bot notifications while signed out. On iOS, old notification previews can still appear until revocation reaches the server.
- Credentials passed in local MCP server launch arguments are hidden from tool output, errors and run history, including authorization flags, numeric secret values and passwords in URLs.
- Incus computers explicitly start as an unprivileged user, including custom images without a declared user. Remote command working directories stay within the bot workspace, and team-chat attachment names are sanitized before entering bot context.
- Computer helpers no longer load Python code from the bot-writable home directory or inherit the control token when starting commands, protecting saved logins and payment details.
- The desktop computer viewer can no longer read the host clipboard. Copying from the bot's computer to the host clipboard is disabled; pasting into it remains available.
- Calls ask for voice consent before recording audio for hosted transcription, including calls without a greeting.
- Bot edits to pages shared by link now follow approval rules and show the proposed changes before publishing them. **Never ask** still saves without a prompt.
- Hardened bot email authentication and send limits, encrypted existing inbox content when content encryption is enabled, and prevented untrusted attachments from replacing existing files. Deactivated owners no longer receive bot email.
- Purchase approval recognizes payment-card forms that also request a security code or expiry. Account imports refuse temporary-file symlinks, and background helpers cannot bypass their read-only tools through connector name collisions.
- Auto Review only accepts a single complete, valid verdict; malformed or ambiguous replies ask the owner instead of allowing the action. Oversized chat messages are refused, and future-dated group roster updates cannot prevent later membership removals.
- Bounded third-party response reads to prevent unbounded memory use, and updated image and JavaScript dependencies for security fixes, including apt CVE-2026-109518.

### Added

- Invite people into a Space to share bots, chats, memory, routines and its computer. Each member has their own unread state, notifications, connected accounts and billing. Browser logins on the shared computer are visible to everyone in the Space ([Spaces](docs/spaces.md)).
- Bots can hand read-only research to background helpers and keep chatting while it runs. Results return to the chat, and each helper's card has its own **Stop** control ([bots and chats](docs/bots-and-chats.md)).
- Snooze a chat until later, then bring it back to the inbox.
- On iOS, a Live Activity shows working bots and those waiting for an answer on the Lock Screen and Dynamic Island. This needs the new app build.
- Dictate into the mobile message box, review the text, and send it ([voice and calls](docs/voice-and-calls.md)).
- Create and edit routines, including email triggers, and edit or delete bot memory and shared notes on iOS and Android ([routines](docs/routines.md)).
- Give bots their own email addresses, receive and search their inboxes, send email from chat, and start routines from incoming mail ([bot email](docs/self-host-inbound-email.md)).
- Set a spending limit for purchases bots make, review recent payments, and see order items on purchase approval cards ([computer](docs/computer.md)).
- Speech connections can select a speech model, saved logins show their site icons, and open-egress Docker computers can reach IPv6-only sites with IPv4 fallback ([voice](docs/voice-and-calls.md), [computer](docs/computer.md)).
- Connected MCP servers can show interactive apps in chat. Bots can also use optional deployment-funded paid data services for read-only lookups, with approval and credit accounting ([integrations](docs/self-host-integrations.md)).
- Create bots from ready-made templates, and choose **Messages** under **Replies** to keep working notes with tool steps while showing deliberate messages and the final answer in chat ([bots and chats](docs/bots-and-chats.md)).
- Bots can find files shared earlier in chat, send files to each other by path, read large files in line ranges, and look up the tool work behind earlier replies. Finished generated videos arrive automatically.
- Self-hosters can provision and deactivate accounts through SCIM, and theme web and desktop colors, fonts and corners with `RAKAZO_THEME` ([accounts](docs/self-host-accounts.md), [themes](docs/self-host-clients.md)).
- Mobile gains optional haptic feedback and an App Store update link in Settings. Haptics need the new app build.

### Changed

- Desktop opens Cloud sign-in on first launch. **Change server** on sign-in and the app menu still open server setup.
- The iOS inbox uses a native list with swipe and long-press actions. Mobile bot creation asks for a name and appearance, and inbox rows identify bots waiting for you.
- Artifacts focuses on files bots made; settings, routines and connection states are simpler to scan. Web translations now cover previously untranslated strings.
- New credit purchases and monthly plans top out at $200, while existing larger plans retain their credits and renewals. Credit checkout requests bank authentication. The Max own-key plan is now $99 monthly or $79 per month billed yearly; existing subscriptions retain their price.
- Bot-to-bot turns no longer each trigger a notification. Running routines show their name, and stopping one leaves a note the bot can read.
- Desktop-managed local stacks allow private model and connector endpoints. Docker deployments can reach host-local model and speech servers through loopback addresses when private endpoints are enabled ([local models](docs/self-host-models.md)).

### Fixed

- Reading web pages with very large numbers of HTML elements no longer freezes unrelated sign-ins, page loads and chat runs. Oversized pages use simpler text extraction, which may include navigation.
- Rejected personal access tokens open model connection recovery, and unavailable hosted models offer another model instead of showing a generic server error.
- Mobile drafts and unsent attachments survive chat changes, rejected sessions and cache cleanup. Failed dictated sends retain their words without duplication, and near-silent recordings are discarded before transcription.
- Sending, stopping, streaming and answering cards are more reliable while other chat operations are running. Background command output reaches the next model request, and loop detection stops equivalent repeated tool calls.
- Android avoids a native memory-sampling launch crash, and long mobile messages and streamed replies cause fewer layout stalls.
- Calls can be answered while bot lists load, stay with their original Space, stop on sign-out, and no longer compete with chat read-aloud. Android long-press menus and notification content work reliably.
- Computer screens reconnect through restarts, large workspaces finish saving, and oversized backups no longer prevent sleep. Unresponsive computer, storage and encryption services no longer leave requests hanging indefinitely.
- Interrupted model streams retry, backup models use their own thinking settings, and compatible model and MCP connections honor configured proxies. Settings retain edits across saves and reconnects.
- Connecting an MCP server whose OAuth requests many permissions no longer fails with "MCP URL exceeds 2048 characters". Native OIDC sign-in accepts authorization URLs that previously failed validation.
- Billing actions stay with the Space shown in the window; paid own-key plans receive their computer hours regardless of model funding, and interrupted credit holds settle automatically.
- Account exports containing nested ZIP files or files beginning with zero bytes import correctly. Account and Space deletion recover from interruptions without accepting new work during deletion.
- Pinned installs download their Compose files from the chosen release. Updates remove replaced unused images, migrations run before deployment, and volume startup avoids needlessly changing ownership of every file.
- OpenAPI tools retain parameter descriptions, GraphQL tools preserve explicit null inputs, and paused routines ignore webhook deliveries.

### Self-host upgrade notes

- Source installs now require Node.js 24.15 or newer on the 24.x line, or Node.js 26+, and pnpm 12.18. Published images include compatible runtimes. Run migrations before restarting the API and worker ([upgrading](docs/self-host-upgrading.md)).
- Update computer images to receive helper isolation, purchase safeguards and image security fixes. Mobile native changes, including the SDK upgrade and Live Activities, require new store builds; an over-the-air update cannot deliver them.
- Incus-backed computers require Incus 6.11 or newer. Docker computers adopt their owner's time zone and language; existing computers are replaced on their next start, preserving home files and browser profiles but closing running apps.
- Production Compose database memory defaults target an 8 GB host. Smaller hosts should set `POSTGRES_MEMORY_LIMIT`, `POSTGRES_SHARED_BUFFERS` and `POSTGRES_EFFECTIVE_CACHE_SIZE` for their capacity; the published-images Compose setup is unchanged.
- Computer provider settings are hidden by default. Set `COMPUTER_SETTINGS_ENABLED=true` to edit them; saved connections continue working ([computer providers](docs/self-host-sandbox-providers.md)).
- Docker loopback model and speech URLs now refer to the Docker host. Private endpoints still require `MCP_ALLOW_PRIVATE_ENDPOINT`; on Linux, the service must listen on an address reachable from the Docker bridge ([models](docs/self-host-models.md)).
- Bot outbound mail needs the sending-domain DNS configuration and `EMAIL_*` settings on the worker as well as the API. `INBOUND_EMAIL_RELAY_ARC_DOMAIN` optionally trusts a configured relay's sealed authentication results ([bot email](docs/self-host-inbound-email.md)).
- Deactivating an account removes its memberships in other people's Spaces, transfers its work to the Space owner and pauses its routines. Reactivating the account does not restore those memberships ([accounts](docs/self-host-accounts.md)).
- Reimport existing GraphQL sources to regenerate schemas with nullable inputs. Optional paid services use `PAID_SERVICES_PROVIDER`, `PAID_SERVICES_API_KEY` and `PAID_SERVICES_BASE_URL`; without managed credits, usage charges the operator's service account ([integrations](docs/self-host-integrations.md)).

## [0.8.0] - 2026-11-04

### Added

- On iPhone and iPad, an image pasted into a chat's message field is added as an attachment, as on web. Text copied with it still goes into the field. This needs the new app build.
- On iPhone and iPad, Rakazo appears in the share sheet. Share a link, text, photos or files from any app, pick a bot, and it lands in that bot's message field as a draft. This needs the new app build.
- More keyboard shortcuts on web and desktop: start a group chat, connect apps, open the chat's details panel, jump to the message box and dictate. Cmd/Ctrl+/ lists every shortcut, as do **Keyboard shortcuts** in the command menu and **Help** in the desktop app.
- Cmd/Ctrl+F in the desktop app finds text in the open chat, highlighting every match and stepping through them. Searching bots moves to Cmd/Ctrl+Shift+F.
- The web app is fully translated into Turkish. Before, large parts of it fell back to English.
- When the desktop app runs its own local server, **Settings** now shows the **Let bots use this computer** switch, as it does when connected to another server.
- Self-hosters can make DeepSeek the deployment's default model with `PI_DEFAULT_PROVIDER=deepseek` and `DEEPSEEK_API_KEY` ([self-hosted models](docs/self-host-models.md)).
- The long-wait "still needs an answer" reminder, and the notice that a waiting chat was stopped, now show as browser and desktop alerts, not only on phones.

### Changed

- A group message that names no bot now reaches every bot in the group, instead of only the first ([groups](docs/groups.md)). Each bot decides whether the message is for it, and a bot with nothing to add stays quiet. Replying to a bot's message or tagging a bot still sends to that bot alone. An untagged message can now start a run for each bot in the group, up to ten.

### Fixed

- Pressing Stop ends a quiet model call or a long-running tool within about a second. Before, it could keep running, and billing, for up to a minute.
- Connector and category approval rules now apply to tools named with a hyphen, like `<app>-<action>`, and loading a connected app's tool description no longer asks for approval.
- Switching to another chat on web no longer deletes attachments you picked but hadn't sent, and archiving a chat keeps them for when it's restored.
- Renaming a model connection no longer resets unsaved edits in the same form.
- Voice calls that use provider transcription now send a server's configured extra headers, so servers behind a gateway that needs them can transcribe calls.
- On Linux, a brief network drop while checking a downloaded desktop update no longer shows an update error. The update is kept and verified on the next check.
- On self-hosted Docker setups, a computer still running an older image no longer asks for payment approval on every browser click.

## [0.7.0] - 2026-11-04

### Security

- Updated Better Auth to 1.7.16 for its November security fixes. The most serious one was in mobile sign-in, where the authorization proxy could sign values it did not issue. The others fix OAuth sign-in treating an unverified provider email as verified, email codes whose attempt limit could be raced, email-change links that stayed valid after the address changed hands, and passkey checks that skipped origin and user verification.
- Signing out, signing in to another account, or switching server on mobile now stops read-aloud and clears the replies still waiting to be read. Before, the phone kept reading the previous account's bot replies over the sign-in screen.
- Disconnecting an MCP server's OAuth stays in effect even when a sign-in was still finishing, including the first sign-in to a server. A late token no longer marks the server as connected again, and a sign-in the disconnect ended can't be completed.
- A connected tool named `delete_bot` now runs on its own service. Before, it was sent to Rakazo's built-in bot archiving instead.
- After signing in as another account on mobile, the call card no longer shows the previous account's initial.
- The Android app limits how much a notification check can download in the background, so a faulty server or proxy can't make it use unbounded memory.
- When a computer's saved files are deleted after the retention period, a copy cached on a computer host is deleted too.
- Two computer pairings that arrive at the same moment can no longer both get past the limit of ten computers per account.
- On Incus, stopping or deleting a computer checks that the instance belongs to it, so a wrong stored reference can't tear down another bot's computer.

### Added

- One login can own several organizations, such as "Personal" and "Work", each with its own billing. Create one in **Settings → Organization** and switch between them from the account menu.
- Rakazo is available in Polish on web, desktop and mobile, including account emails.
- The own-model plan comes in three tiers. Standard is the existing plan. **Pro** and **Max** give bigger cloud computers and more computer hours each month. Choose a tier when you subscribe, and move between tiers from **Billing** on web and mobile.
- Bots can hand screen and browser work to a second model. Set a **Computer-use model** in **Settings → Models** and a bot on a text-only or self-hosted model passes visual tasks to it in the middle of a reply, then answers you. When it's left empty, nothing changes.
- The web and desktop app notifies you when an agent in another chat finishes a reply, asks you something, asks you to take over its screen, or fails. Clicking the notification opens that chat, and muted chats stay quiet. Web and desktop notifications now show the agent's avatar.
- Self-hosters can run bot computers as Incus application containers with `SANDBOX_PROVIDER=incus`, without Docker or Kubernetes on the host ([computer providers](docs/self-host-sandbox-providers.md)).

### Changed

- Changing your account timezone now moves your routines with it, so a Monday 09:00 routine still runs at 09:00 local time. Routines pinned to a specific timezone stay where they are.
- A bot's notification picture on the phone now matches its avatar in the app.
- Long bot instructions no longer stretch the settings panel. The box grows up to a set height, then scrolls.
- Android release builds are smaller and faster, because unused code is now removed when the app is built.

### Fixed

- A computer still running an older image no longer asks "Complete a payment on this page?" on every click after a server upgrade.
- During a voice call, a silent turn no longer leaves the microphone off for the rest of the call.
- On a self-hosted server opened over plain HTTP on a local network, importing an agent, the disk **Clean up** button and desktop single sign-on work again.
- Tapping **Add custom** on Integrations does something again on Android.
- Wide tables and code blocks in chat scroll sideways on Android.
- When many new visitors arrive at once, readers opening a shared page are no longer rate limited from their first request.
- A bot reading its own settings gets them in one piece whenever they fit, even with long instructions.
- iOS builds that self-hosters make with `expo prebuild` open in Xcode and install on a phone again.
- Removing one of two attached files that share a name, size and date no longer removes both.
- Signing in with a model subscription now notices when the sign-in tab opened, instead of always showing the steps for a blocked popup.

## [0.6.0] - 2026-11-04

### Security

- Every desktop update now has to be signed. Windows releases can no longer be built unsigned. Linux AppImage updates now come with a signature, and the app refuses to install an update whose signature is missing or does not match. Linux installs from before this release can't check signatures yet, so they accept this update the same way as before. Every update after it is checked.

### Added

- The vault holds payment cards and contacts (addresses, phones and emails) next to logins, API keys and variables. Each item has a title you choose, such as "Home" or "Work card", and an optional note on when the bot should use it. **Settings → Vault** is one list that opens each item in place, and a chat request is a short row with an **Add** button.
- In **Approvals** settings you can add a rule for a tool by name before the bot ever asks about it, and switch any saved tool, connector or site rule between **Allow**, **Ask** and **Block**.
- Phone notifications show which agent sent them, with its name and picture. On iOS a push from an agent appears like a message from a contact, and on Android as a conversation message.
- Activity groups chats into **Needs attention**, **Working**, **Unread** and **Recent**. Each section folds, and empty ones are hidden.
- A routine run can create new schedules for follow-up work. It still can't change existing ones.
- A bot is told when its computer's disk is 85% full. From 90% you see a warning on that computer, with a button that asks the bot to clean up.

### Changed

- Dark mode has clearer contrast, chat text is a little larger, and each bot has one bright color shared by its avatar, name and your message bubbles.
- How your bots look is now one account setting, **Bot style** in Settings (Original or Rakazo), instead of a choice on every new bot. Changing it restyles all your bots, except one you gave its own style in its avatar editor.
- Text fields no longer have a grey fill that made them look disabled.
- A bot rewriting its own instructions no longer posts an "Instructions updated" card in the chat.
- A failed daily check-in no longer notifies the bot's owner, and the bot isn't tried again for a week.
- Usage moved out of the account menu; it is still in Settings.
- Computer saves skip folders that build tools mark as rebuildable caches, so build output no longer pushes a home past the save limit.
- On deployments with hosted billing, the saved copy of a computer's files is deleted 30 days after a paid plan ends, or after 90 days without use on accounts that never paid. The organization's owner gets a warning email about a week before, and choosing a plan, buying credits or using the computer cancels it. Self-hosted deployments without billing are not affected.

### Fixed

- Opening a chat with a busy bot no longer makes the conversation jump when the row saying what the bot is doing appears.
- Deleting a group always removes its stored files and its page links, even when stopping its cancelled runs fails.
- A bot with long instructions can edit them again. It now reads them in full before rewriting, instead of getting a shortened copy and refusing to make the edit.
- The Android app builds from source again.

## [0.5.0] - 2026-11-03

### Security

- When you turn on **Let bots use this computer** in the desktop app, the computer stays connected only as long as the sign-in that connected it. Signing out, resetting your password or signing out everywhere disconnects it. Signing back in as the same person reconnects it without asking, and anyone else who signs in on that app starts with access off. A computer paired before this update is tied to the desktop's sign-in the next time the updated app opens, and until then it disconnects only once you have no sign-in left. The **This computer** server that the desktop app runs locally now accepts only its first account. Before, another user on the same machine could sign up and have their bots run as the owner.
- The desktop app's native speech recognition and Local Computer Access now need an HTTPS server, unless the server runs on the same machine. Before, someone who could tamper with traffic on the local network could use consent you had already given to start recognition or send commands to your computer.
- Turning off computer access in the desktop app now stays off even when the app can't save the choice to disk. This covers both remote computer access and the local computer. Before, requests already running kept going, and access came back after switching servers or restarting.
- An account whose email address is not verified can no longer link SSO. Before, someone who signed up with another person's address could keep getting into that account through SSO. A password reset on an unverified account now also removes the SSO links, passkeys and paired devices added before the reset. An SSO sign-in with an unverified email claim no longer moves an existing account onto a new address.
- Approval cards now show every argument the bot wants to send. Recipients, attendees, channels and repositories appear at the top, so you can see where an action is going. Replying YES or NO in a chat app answers a group invite or agent connection request only when that request is the latest message the line sent you, and only within a day. Older requests are answered in **Requests** in Settings.
- Before a bot clicks a button that pays on a website, such as Pay, Buy now, Place order or the submit button of a form with card fields, it shows an approval card and acts only after **Allow once**. This happens in every approval mode, Never ask included, and the card has no Always allow. It needs the updated computer image and supervisor.
- A bot connected to Slack uses the owner's memory and notes, and its memory and note tools, only when the owner writes to it. Coworkers, guests in shared channels and other apps get group-chat treatment: no owner memory, no notes, and nothing that writes to them. Owners of workspaces connected before this update who never used **Link DMs** get these restricted replies until they link DMs or reconnect the workspace.
- When a run has read outside content, such as a channel message, a webhook or another bot's reply, the bot still can't change your model, thinking level, voice, read-aloud or account settings. If it keeps trying, it now stops and tells you to make the change in Settings or ask again in a fresh chat, instead of repeating the same error.
- Previews of files on a stopped computer now check that the file actually opened is inside the computer's home folder. A guest could swap a folder for a link while the computer was stopping and make the API read an unrelated file on the server.
- Computer screen pages stay sandboxed when Rakazo runs behind another reverse proxy. A computer can no longer get a downstream proxy to strip the sandbox policy and run its content as the app.
- The computer screen proxy now forwards only the request headers noVNC needs, so headers meant for an access proxy, such as a service token's client ID and secret, no longer reach the bot's computer. Its credential check no longer reveals the length of its secret through response timing.
- One unusual input can no longer keep a shared server process busy for minutes or crash it. This covers very long Slack messages, web pages with unclosed tags, chart specs with very fine intervals, and large request bodies from signed-out callers. Slack messages over 8,000 characters reach the bot as raw Slack markup. Chart specs beyond the new limits fail with an error, and specs that set `aspectRatio` are asked to use `height` instead.
- A remote MCP server can send back at most 16 MB per response, so one broken or hostile server can no longer use up the memory of the API or worker it talks to.
- A GitHub event sent again with a different delivery ID no longer runs a routine twice. Repeats are now spotted by the event's signed contents.
- Shortcuts and Siri actions on iPhone no longer follow redirects, so your sign-in can't be passed on to another site.
- Web search, link icons, the plugin marketplace and plugin installs now go through the proxy set in `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`, while the private-network guard still applies. Before, they always connected directly, so behind a corporate proxy the marketplace showed "Some plugins could not be loaded" and installs failed ([configuration](docs/self-host-configuration.md)).
- undici, the HTTP library that several dependencies pull in, is updated past a batch of new advisories, two of them critical.
- Log and error-report redaction no longer stalls on long text full of malformed sign-in tokens. Before, one unauthenticated monitoring report could block the API process.
- A message in a shared channel can no longer use or change the bot owner's private routines and saved skills, or pull a private skill's contents into the reply.

### Added

- Bots can build pages, like dashboards, from a fixed set of components. A page appears as a card in the chat and opens full screen with the chat docked below. The Library lists pages to rename, pin, delete or share by link, on web and mobile.
- When a conversation leaves something open until a known time, such as "I'll send you the lease on Friday at 5", the bot can set itself one follow-up for then without being asked. It stays silent if the item is already done, and the daily check-in skips a bot that already has a follow-up pending.
- When a bot calls you, the iOS and Android apps now ring. While the app is open you get a full-screen call with Answer and Decline. When the app is in the background or the phone is locked, iOS rings through the system call screen and Android shows a lock-screen call notification. Self-hosters can set `APNS_VOIP_*` so iPhones ring while locked ([mobile incoming calls](docs/self-host-clients.md#mobile-incoming-calls)).
- When a site texts or emails a sign-in code, the bot asks for it with a "Code for" card in the chat and fills it into the page without seeing it. You no longer have to take over the screen for each code. Boxes with one input per digit and fields inside another site's frame still need a takeover.
- Telegram bots can take part in group chats. A group shows up under **Requests**, and each member approves it from their own **Messaging** settings. A message in the group then goes to every approved member's bot, and each forum topic is its own conversation ([chat apps](docs/messaging-apps.md#group-chats)).
- Voice notes sent to a bot in a direct message over a chat app such as Telegram now arrive with a transcript beside the audio file. This uses the voice provider you already set up for dictation.
- Bots check in once a day on unfinished work. If a bot has open scratchpad items nobody has touched for 12 hours, it either asks you one question, posts one short update with a next step, or stays silent. Each bot can turn this off with "Daily check-ins on unfinished work" on web and mobile.
- Bots can edit or delete a note in their own memory instead of only adding new ones. A bot's own memory is capped at 4 KB; when it is full, the bot has to merge or remove notes before it can save another. When a bot's memory is larger than the 32 KiB it can read, the memory view says roughly how much of the oldest part it doesn't see ([memory](docs/memory.md)).
- Bots can use each connected account of the same app, choosing the account through its tools. Approvals for these tools may need to be given again.
- Pages in the bot's browser can open new tabs and pop-ups, for example a report that opens in a new window. The bot is told when a tab opens, and a PDF shown in a tab is saved to its Downloads folder. More than three new tabs at once are closed, and at most eight stay open.
- When a click or `browser_navigate` downloads a file, the file is saved in the bot's Downloads folder, and the result gives its name, path, size and type.
- Bots on Boat computers get the page tools (`browser_navigate`, `browser_snapshot`, `browser_act`), which Docker computers already had.
- In **Settings → Computer**, admins can choose where new computers run without editing environment variables. Any account can also send its own Team Computers to a Wuying cloud desktop it brings ([Wuying cloud computers](docs/wuying-computers.md)).
- `COMPUTER_MAX_ACTIVE_UNBILLED_MS` limits how long a Docker or Kubernetes computer stays up in one stretch, even if background work or an open screen is keeping it awake. The computer resumes the next time it is used. It is off by default ([sandbox providers](docs/self-host-sandbox-providers.md)).
- Self-hosters can use a local model listed in `RAKAZO_LOCAL_MODELS` as the deployment default with no API key. Set `PI_DEFAULT_PROVIDER=local`, `PI_DEFAULT_MODEL` and `PI_DEFAULT_CREDENTIALS=host` ([models](docs/self-host-models.md)).
- On iPhone, a Record Message action for Shortcuts and the Action button. You talk, and the words go to the bot you talked to last, with a Live Activity in the Dynamic Island and on the Lock Screen showing its progress.
- The mobile app opens text files, PDFs and videos inside the app on iOS and Android instead of a download or share screen, including attachments you tap in a chat. Android PDFs can be zoomed.
- The own-key plan ("Your subscription or API key") can be paid yearly. A Monthly / Yearly switch on the paywall shows how much yearly saves, and monthly subscribers can switch from Billing on web and mobile with "Switch to yearly −20%".
- The plan-choice screen and onboarding have an account menu with **Log out** and **Delete account**, so you can delete an account without starting a trial. Mobile has the same choices on the paywall.
- The desktop app's menus, dialogs, connection window and update messages, and account emails such as sign-in codes, verification and password reset, now come in every app language. Hebrew reads right to left in the connection window and in emails. On Apple devices set to Spanish, the system permission prompts are in Spanish.
- When you sign up with an email domain that looks mistyped, like `name@gmial.com`, the form offers the likely address.
- Long model and provider lists can be searched on web and mobile.
- The mobile Models screen lists bots that use their own model, with "Use space default" to move them onto the main model, as web already does.
- A routine shows "Schedule delayed" when its next scheduled run is more than five minutes overdue, and its run history marks scheduled runs that started late, for example "Started 2h late", on web and mobile.
- Messaging your bot just "stop" or "stop now" while it works stops it, as if you had pressed Stop. This works in the app chat and in your private chat with the bot on a chat app, where it replies "Nothing is running." when the bot is idle.
- Self-hosters can set `MODEL_STREAM_TIMEOUT_MS`, `MODEL_STREAM_IDLE_TIMEOUT_MS` and `MODEL_CONNECT_TIMEOUT_MS` (defaults 120 s, 180 s and 30 s), for example when bots share one local model server and queue for minutes.
- Invited friends get two weeks free. A gift button in the chat header opens a short invite sheet on web and mobile, and tapping the bot's name opens a simpler bot profile that holds the actions the old menu had.
- Self-hosters can list local models that support thinking in `RAKAZO_LOCAL_REASONING_MODELS`. Those models get thinking levels, and the chosen level is sent to the local server ([models](docs/self-host-models.md)).

### Changed

- When a bot needs your computer and it isn't connected, the bot tells you to open the desktop app and turn on **Let bots use this computer**, instead of guessing why it can't reach it.
- When several messages are waiting for a busy bot, messages from the app and the owner's direct line are answered before webhook deliveries and group texts. A bot can also answer each mid-task message as it picks it up. The once-a-minute and three-per-run limits now apply only to updates nobody asked for.
- When bots message each other or work in a group, a bot now weighs what another bot says instead of agreeing by default. It checks the premise, disagrees plainly with evidence, says how sure it is, and may decline a peer's request it thinks is wrong.
- When a bot asks for a website login under a new name and you have exactly one login saved for that site, the bot gets the saved one instead of showing the sign-in card again.
- A bot starting a browser or desktop task that will take a few minutes can tell you right away that it will take a while.
- The bot management switch, the `list_fleet` tool and the docs now say that a managing bot can change every bot of yours in the space, not only the bots it created ([fleet management](docs/fleet-management.md)).
- On long pages, the bot's page browser can look for controls by a few words ("newsletter", "postal code") and find them anywhere on the page. On a scrolled page, the list of controls starts at what's on screen.
- Computer hours now reset when the team's billing period renews instead of on the 1st of the month. A free trial includes some computer time. Cancelling a trial stops computer time right away, but the rest of the trial keeps working. Owners on a trial can press "Start plan now" to start paying and get the full allowance.
- The app now shows the price you actually pay for the own-key plan. Web billing settings show your plan with its price and renewal date, and the mobile plan picker marks the plan you're on.
- When a Space has used up this month's computer allowance, routines that need the computer wait longer between attempts, up to a day, and stop sending a failure notice every few minutes.
- Opening Rakazo while signed out goes straight to sign up, or to sign in if you have used the app on that browser or desktop before. The welcome screen is gone.
- When the server refuses an old web app version, the page no longer reloads at once if that would lose work: during a call, while a send is waiting, while you type, or while a dialog is open. A small notice offers to reload now.
- When you pick a model provider, the popular ones still come first, and the rest are now in alphabetical order on web, onboarding and mobile.
- Fenced blocks marked `text`, `txt` or `plaintext` in chat now wrap and use the message font, so drafts such as emails read without scrolling sideways.
- Streaming replies with many tables and code blocks redraw only the part that is still growing, so long replies stay smooth on slower machines.
- On mobile, `@` mentions read as part of the sentence, sent messages show the bot's avatar before its name, and tapping a mention opens that bot's chat. Messages scroll under the floating message box, buttons in chat cards look the same everywhere, a bot's per-room settings in a team chat are simpler, and each saved credential in Settings → Vault shows that it has a menu.
- Mobile error reports now include a short trail of what happened just before the error: which screen was open, app backgrounding, memory warnings, and API calls with their status codes. Nothing you wrote or saw is included.
- When a deploy or self-hosted update replaces the worker, the old worker finishes its running jobs, for up to 45 minutes, before it stops, while the new worker takes new jobs ([upgrading](docs/self-host-upgrading.md)).
- A deploy's database migration gives up on a lock after five seconds and tries again later instead of holding up live requests. When a migration collides with live traffic (a deadlock or lock timeout), the upgrade marks that attempt rolled back and tries up to two more times instead of blocking every later upgrade.
- The API and worker load optional vendor SDKs only when they are configured, not on every boot.
- Android download links on the website, in the app and in the welcome email now go to Google Play instead of an APK.
- Long screen tasks carry at most nine screenshots per model call instead of seventeen, so each step is faster. A screenshot removed this way keeps its text result.

### Removed

- The routine trigger menu no longer lists the disabled "coming soon" entries: "Teams message", "Linear issue", "Sentry alert" and "PagerDuty incident".

### Fixed

- A desktop app whose computer pairing was ended by a sign-out somewhere else now asks once, with the usual prompt, the next time a bot needs the computer, instead of staying off until you found the setting.
- Text a bot writes just before asking you a question is no longer lost. It now appears above the question card.
- In group chats, bots no longer mistake another bot's earlier messages for their own, and can tell who said what.
- A text you send your bot from Telegram, SMS, iMessage or a group while it is busy with something you started in the app is now answered in that chat, not inside the app.
- When Rakazo fails to handle a Telegram message, Telegram's retry is now processed instead of being dropped.
- Choosing "Always allow" for a site on a paid request card now saves that site, so later runs stop asking.
- Pipedream read-only tools with hyphenated names, like `gmail-find-email`, no longer ask for approval in Ask mode. Pipedream apps connected before account pinning get their tools back when the person has exactly one account for that app.
- Tools from connected servers whose input schema points to another part of itself can be called again instead of failing with "Reference not found". A stale or failed MCP session no longer blocks tool listing or a run until discovery times out.
- Deleting a group now stops its runs and frees their computers. Before, a bot could be stuck with every message queued for up to a day.
- Two edits to the same routine at once no longer silently overwrite each other. The second edit gets a conflict and can be retried.
- A webhook signing secret now appears only in the routine editor of the bot it was created for.
- Starting a computer no longer fails on every boot when a leftover container still holds its name. A bot whose computer start failed partway, with a git repository cloned in its home, can run again.
- Opening a bot's computer screen starts the browser again if it closes while the screen is coming up, instead of failing with "computer browser CDP not ready".
- Bot commands that pass environment variables work again on Boat computers.
- Page browser: steps are about half a second faster. It reads pages that had already loaded, waits for a site's sign-in check, reads the tab that is on screen, and points the bot to `fill_card` for card fields inside a payment frame. Disabled controls get a plain answer instead of a screenshot fallback or a cleared field, a whole SMS code is typed into split boxes in one step, alert and confirm boxes are reported, and a page that navigates away stops the bot's typing.
- Answering a card no longer fails now and then with a database error when the Space's content keys are wrapped by a key manager.
- Requests still running when the API shuts down during a deploy now finish instead of failing. A query or usage save that hits a database deadlock is retried instead of failing.
- A `-- deferred` migration now stays held back after a failed migration run or a failed rollout, until the release that stopped reading it has deployed.
- A provider timing out while downloading a linked file is now retried. A model that isn't a chat model, or that needs a region the workspace hasn't enabled, now tells you to pick another model. A reply with a broken header is reported as an unusable model response instead of a server fault.
- A web voice call answers the turn you just spoke instead of going quiet or reading an older message again. During a voice call, the call card and incoming call prompts show on every signed-in page.
- Ask Bot in Shortcuts waits for the bot's reply reliably, and a voice call started from a shortcut opens with a fresh greeting.
- Connecting a model provider with an API key from the iOS or Android app no longer fails with "Could not reach the server" when the provider is slow to answer.
- Changing your password on mobile no longer deletes unsent messages. On Android, a reply notification is no longer lost when the app restarts its checks, and muting a bot from any screen also drops its pending replies.
- When a Space search fails, web, desktop and mobile show the error with "Try again" instead of "No results".
- Triple-clicking a paragraph in a chat shows the Reply button, including on the last paragraph of a message.
- On desktop, secret requests and MCP server approvals no longer make the chat scroll sideways.
- Keyboard shortcuts no longer throw an error when autofill or a password manager sends a key press with no key.
- On Windows, the desktop app tells a failed Docker Compose check apart from a missing Compose plugin.
- Tables in mobile messages keep one height while you scroll them sideways, and on iOS the chat scroll indicator sits on the screen edge.
- When the mobile app can't reach a bot computer's screen, the Computer page keeps showing the error and its Retry button instead of flashing back to a blank card every few seconds.
- A saved login kept for the wrong site, such as `www.` instead of the `login.` host the form is on, can be moved to the right site from one login card instead of saving a second copy. A fill refused on another site now names both sites.

### Self-host upgrade notes

- The **This computer** server that the desktop app runs locally now refuses a second account. To have several people on one server, run a regular self-hosted server.
- Desktop apps older than this release turn computer access off when a sign-out ends their pairing. Update the desktop app; it asks again the next time a bot needs the computer.
- If you reach your server over plain HTTP on a local network, add HTTPS to keep native speech recognition and Local Computer Access working in the desktop app.
- If you route outbound traffic through `HTTP_PROXY` or `HTTPS_PROXY`, the proxy must allow CONNECT to the hosts web search, link icons and plugins use, including port 80 for plain-HTTP sites. SOCKS proxy URLs are refused for these requests.
- The Compose worker now has `stop_grace_period: 50m`, so updates can wait up to about 45 minutes for the old worker's running jobs. The first deploy after upgrading replaces a worker started without it, so that one gets only about a minute ([upgrading](docs/self-host-upgrading.md)).
- A migration on a table that stays busy past the retries now fails the deploy instead of stalling traffic. Rerun the deploy at a quieter time.
- Daily check-ins start on for every bot, so bots with stale open scratchpad items start one model run a day.
- The pay-click approval and the in-chat sign-in code card need the updated computer image, supervisor and API deployed together. Until then, pay clicks are not checked and code fills fail safely.
- On Wuying, the RAM user now also needs `ecd:StopDesktops`.
- Incoming calls on iOS and in-app video playback need a new native app build; an over-the-air update cannot add them.

## [0.4.0] - 2026-11-01

### Security

- Row-level security's system bypass now needs a key that only the app holds, so SQL running for one Space can no longer give itself access to every Space. `db:migrate` sets it up on upgrade with no new configuration. Installs whose runtime database login has no password keep the old behavior, and `db:migrate` warns about it.
- Hosts hardened with `harden-host.sh` now drop inbound IPv4 TCP packets that carry IP options and turn off multipath TCP, and production Caddy no longer listens with multipath TCP. This blocks the known path to CVE-2026-98432, a remote Linux kernel bug, until a fixed kernel is running. Rerun `harden-host.sh` and recreate Caddy now, then install the fixed kernel and reboot as soon as your distribution ships it. The host check now reports updates waiting for a reboot ([production](docs/self-host-production.md)).
- Dropping a connection partway through a WebSocket upgrade no longer crashes the server. Before, this took down the API (through the Local Computer Access device socket) or the web server that Compose runs (through the screen proxy) for every user, and it worked even without screen access.
- Logs redact more sensitive data. Header values echoed in error messages, stacks and reasons are replaced with fixed text, the host audit shipper redacts sensitive free text before it truncates it, and caller IP and user agent are kept only on security events.
- While someone is teaching a bot on its computer, `open_path` and `launch_app` are refused like the other screen tools. A routine, webhook or channel run can no longer open windows on the screen being recorded.
- Log redaction now hides the credential after any HTTP auth scheme (`Basic`, `Digest`, `token`, not only `Bearer`), API keys in headers like `x-api-key`, and quoted JSON fields such as `access_token`, `refresh_token` and `client_secret`. A very long log message can no longer stall the server while it is being redacted.
- The MCP SDK is upgraded to 1.32.2, which fixes two client-side advisories about OAuth credentials and cross-origin redirects. Rakazo already blocked both paths, so this is a second layer of protection.
- When a batch of Composio actions includes a split-out Dropbox folder listing, that listing must now use an account the workspace connected. A call naming any other account is refused before anything in the batch runs.
- Composio and Pipedream connections now record the exact external account you approved and use only that account, so people with several accounts on one app no longer get tools acting as whichever account the provider picks. Older Pipedream connections that never stored an account stop offering tools until they are reconnected.
- A bot's memory tools remove the Serenity access token from errors and results before the model sees them, in case the server or a proxy repeats it.
- Values you set for an MCP server's environment variables and headers are hidden from tool results and errors, whatever their names. Short values, numbers and common config words stay visible.
- When stdio MCP servers are allowed through `npx`, Rakazo starts only a plain npm registry package (`npx <pkg>`, optionally with `-y`, or `npx -p <pkg> <bin>`) and installs it without running install scripts. Any other `npx` form is refused with "This npx command isn't supported here" ([integrations](docs/self-host-integrations.md#mcp-servers)).
- Saving a remote MCP server whose URL holds a credential in its query string (`?api_key=`, `?token=` and similar) is refused, with a message asking for it in a header, where it is stored encrypted. Servers already saved keep working.
- In a shared Space, only the person who made a routine can delete it, the same rule as editing it.
- The packaged desktop app labels a request to its local stack as coming from the app only when it really does. Sign-in popups and the sandboxed preview of bot-made HTML can no longer pass the API's origin checks as the app.
- The mobile SSO sign-in proxy only redirects to the configured SSO provider's sign-in page and is closed when SSO isn't set up. Before, a link on the API's domain could send people to another site or sign them in to someone else's account.
- Signing in with an emailed code to an account whose address was never verified now also removes its passkeys, linked chat addresses, pending chat link codes and paired computers. Someone who made the account first can no longer keep access after the real owner takes it back.
- Link icons are fetched only from a link's main domain, even for oddly formed hostnames, and hosts with no main domain get no icon. Domains with non-Latin letters in your messages (like `münchen.de`) are read whole, so a run no longer trusts the wrong site.
- A change trigger that calls a connected app's tool on a timer gets the same Auto Review check as calling that tool right away. A read chosen after outside content entered the chat can no longer be saved as a repeating watch without review.
- Auto Review shows its checker an action's full arguments, up to 8,000 characters, instead of only the first 1,200. Longer actions always ask the owner, with the reason "Too long to review.", so a batch can't get approved with its later steps unread.
- Charts and diagrams a bot draws stay inside their own frame. They can no longer restyle or cover the app, load remote images, or open links without the "Open external link?" prompt, and Mermaid diagrams can't inject their own CSS or fonts.
- Deploys set the runtime database login with a password hash instead of the plain password, so the password can't end up in database logs. The limits on plugin submissions and CSP reports group IPv6 callers by /64 network, and a flood of new callers no longer resets everyone's limit.
- Connecting a Slack workspace now finishes on a signed-in Rakazo page, and only the person who started the connection can finish it. Before, anyone who opened your approval link could connect their workspace to your bot. The redirect URL registered in Slack does not change.
- A web voice call ends when you sign out, another tab signs out, or another account signs in, and the page then reloads. A late hang-up or answer can no longer go out with the next user's session. Signing out now always goes to the sign-in page.
- Stdio MCP servers can no longer be launched through package managers or runners other than `npx`: `npm`, `pnpm`, `yarn`, `bun`, `bunx`, `deno`, `uv`, `uvx`, `pipx` and `corepack` are refused even if the command allowlist includes them, because they can download and run any code. Install servers from other ecosystems on the host and allowlist their binary instead.
- A mobile voice call now ends when you sign out, sign in to another account or switch server. Before, the call's later requests could go out under the new session.
- When another worker takes over a bot's run, the worker it was taken from can no longer run tools that reach outside Rakazo, message other bots, request calls, launch cloud agents or change the takeover card. A stalled worker that woke up late could repeat an action the user only asked for once.
- The desktop app window now stays on its connected server when that server redirects to another site. The other site opens in the system browser instead of loading inside the app window, and the desktop sign-in and update actions only answer the server's own page.
- A routine that watches a command's output now hides saved-login hidden fields and recent card numbers and payment tokens in its change note and pause message, the same way runs already do. A watch whose output contained one of these values fires once more after upgrading.
- Computers that run as Kubernetes pods get the same container restrictions as Docker computers: every Linux capability dropped, privilege escalation off, and the runtime's default seccomp profile. This applies to newly started pods.
- Signing out of the web or desktop app, or deleting the account, now removes unsent composer drafts saved in the browser. The next person to sign in on that browser no longer sees the previous person's half-written messages.
- Signing out of the iPhone or iPad app, or switching servers, now clears the previous account's notifications from Notification Center, as Android already did.

### Added

- Self-hosted deployments can run several Photon projects, each giving a person its own iMessage number, so different bots are reachable over iMessage, using `PHOTON_PROJECT_ID_<NAME>` and `PHOTON_PROJECT_SECRET_<NAME>` pairs ([integrations](docs/self-host-integrations.md)).
- iMessage through [Photon](https://photon.codes): set `PHOTON_PROJECT_ID` and `PHOTON_PROJECT_SECRET` to link a bot to an iMessage number, with no public URL needed ([integrations](docs/self-host-integrations.md)).
- A server running on macOS offers a keyless **macOS** voice provider that reads replies with the voices installed on that Mac. Speech is rendered into a clip, so it plays and stops on the listener's device like any other voice ([macOS voices](docs/self-host-models.md#macos-voices)).
- With a key manager configured, secrets in `.env` such as `ENCRYPTION_KEY` and `BETTER_AUTH_SECRET` can be stored wrapped by it, so a copy of `.env` no longer holds usable secrets. The API, worker and server CLIs unwrap them at startup, and `AWS_KMS_PROFILE` lets those CLIs use short-lived AWS credentials from a laptop ([wrapped settings](docs/content-encryption.md#wrapped-settings)).
- Bots can search all of your own chats in the current space, not just the chat you are in, and open the messages they find. They can also try several keyword variants in one search. This only works in runs you start directly, never in channel, webhook, routine or bot-to-bot runs, and never reaches another member's chats.
- Login cards have a "Save to Vault" switch, on by default. Turn it off and the bot can sign in for this run only: the login is kept encrypted for that run and that site, and deleted when the run ends.
- When you add a custom MCP server, OpenAPI or GraphQL source on mobile, you can choose how it signs in: bearer token, an API key in a header you name, or OAuth in your browser for MCP servers.
- `SANDBOX_COMPUTER_MOUNTS` (Docker computers only) mounts host folders into every bot computer as `source:target[:rw][:rslave]` entries. Mounts are read-only unless an entry adds `rw`, and every bot in every Space sees them. Risky source paths are refused at startup ([shared host folders](docs/self-host-docker-computers.md#shared-host-folders)).
- `MAX_ATTACHMENTS_PER_MESSAGE` (1 to 100, default 4) sets how many files fit in one message. Web, desktop and mobile use the server's limit.
- Plugin authors can submit a public GitHub repository to the Rakazo marketplace from the website or the API. Admins approve or reject submissions on `/admin/plugins`, and approved plugins are listed under "Rakazo" in the in-app marketplace. Admins are the verified accounts listed in the optional `RAKAZO_ADMIN_EMAILS`.
- boxd as a remote computer provider: set `SANDBOX_PROVIDER=boxd` and `BOXD_API_KEY` (and optionally `BOXD_ORG`). Each computer runs in its own microVM, and stopping one suspends it with its memory, so open programs and pages are still there when it resumes.
- Wuying as a computer provider (`SANDBOX_PROVIDER=wuying`): Team and Private Computers can run on an existing Alibaba Cloud Wuying Windows cloud computer, and people can watch or take over its screen in Rakazo. Set it up with the `WUYING_*` settings. Everything on it shares one Windows desktop and account, so it is only for trusted deployments.
- The mobile and desktop apps can use a self-hosted server behind an access proxy such as Cloudflare Access. When choosing an existing server, add request headers (for example a service token). The apps send them only to that server, and the computer screen keeps working through the proxy.
- On the macOS desktop app, dictation and the listening side of voice calls use the Mac's built-in speech recognition, so they work without a voice provider. When the language has a local model, recognition stays on the Mac.
- Excel spreadsheets (XLS and XLSX) can be attached to chat messages on web and mobile.
- Dictation and calls listen for the speaker's own regional variant of Spanish and other languages (for example `es-CL` or `es-MX` instead of always `es-ES`). Calls understand Spanish goodbyes and yes/no answers, voice errors are translated, and routine times use the language's clock (21:00 instead of 9:00 PM).
- The Simplified Chinese and Spanish web apps are fully translated. Search result kinds, computer card states and credit prices also follow the active language and locale.
- The mobile composer keeps a separate draft for each conversation, so text you typed survives switching chats or closing the app, as on web.
- On mobile, swipe an unzoomed image down to close the image viewer.
- A production API now logs a warning at startup when `ENCRYPTION_KEY` is shorter than 32 characters or still the example value from `.env.example`. The key is still accepted.
- Bots can change their own instructions, model, thinking level, read-aloud and voice when you ask in a chat you started. Changes to model, thinking, read-aloud or voice post a "Settings updated" card with Undo. Bots can also read or change your timezone and marketing-email setting from chat. Instruction changes go through the usual approval, which Auto Review can grant, and are kept in instruction history. Runs someone else started cannot change instructions.
- Bots answer questions about how Rakazo works, such as connecting Slack, credits, computers or self-hosting, by reading the matching published docs page instead of guessing.
- On a Mac running the desktop app, bots can see and use one app at a time in the background without moving your pointer or changing focus. You allow it once per space, covering every bot and chat of yours there. The first time a bot uses an app, the desktop app downloads a pinned, checksum-verified driver and asks macOS for Accessibility and Screen Recording permission.
- Each organization has a permanent audit log of consequential bot actions, who approved or denied them, auto-review decisions, and changes to approval rules, credentials, secrets, spaces and sign-ins. Owners and admins can export it as JSON Lines. Self-hosters can set retention with `AUDIT_EVENT_RETENTION_DAYS` (default 365) and forward events with `AUDIT_LOG_WEBHOOK_URL` and `AUDIT_LOG_WEBHOOK_AUTHORIZATION`.
- Self-hosters can run `docker compose -f docker-compose.images.yml exec api node dist/cli/diagnostics.js` to print a redacted report to paste into a GitHub issue. It covers the revision, enabled features, migration status, MCP server health and recent runs, and leaves out names, secrets and content ([reporting a problem](docs/self-host.md#reporting-a-problem)).
- `RAKAZO_WEB_BIND` lets the self-hosted Compose stacks publish the web port on the local network, so a phone on the same Wi-Fi can connect. It defaults to `127.0.0.1`, and the API and all other ports stay on loopback.
- On deployments that sell model credits, admins can give free model credits or free own-key months to any email from `/admin/access`. The person receives the grant once their email is verified, whether they signed up before or after it was made.
- On paid hosted billing, each organization gets a monthly allowance for cloud computers: $5 (25 hours) on own-key plans, and 20% of the monthly amount on credit plans. Billing shows "Computer hours left". Once the allowance is used up, computers don't start until next month, and a running computer is saved and stopped. Self-hosted installs without credit billing have no limit. Computer time for a computer the provider lost now ends when it was last seen running.
- Custom endpoint model connections have a Protocol setting on web and mobile: Chat Completions, Responses or Anthropic Messages. This lets you use servers and gateways that don't serve Chat Completions. Existing connections keep Chat Completions.
- Cmd/Ctrl-K can now start a new bot, group chat or private space, open Connect apps, Skills or any settings page, and switch between System, Light and Dark themes. Bots stay at the top of the list.
- Keyboard shortcuts switch to the next or previous bot: Ctrl+Tab and Ctrl+Shift+Tab in the desktop app, and Cmd/Ctrl+Shift+Down and Up in the browser ([shortcuts](docs/desktop-app.md#shortcuts)).
- Custom endpoint model settings have a search box once the discovered model list gets long, and say when the search hides models you already selected.
- The iOS app runs as a native iPad app, with the chat list beside the open chat in portrait and landscape.
- When the ticket board is enabled, the mobile app has a Board in Settings where you can view tickets by column, move them between statuses and pull to refresh.
- The mobile app is available in Spanish.
- Unknown web addresses show a "Page not found" page with a button back home instead of a blank screen.
- Bots can now use apps on the owner's Windows PC through the desktop app, as they already could on a Mac. The first time a bot needs an app, the desktop downloads a small, checksum-verified screen driver. Windows security settings such as Smart App Control can stop that driver from starting.
- New desktop keyboard shortcuts: Cmd/Ctrl+, opens Settings, Cmd+1–9 jumps to a bot, Esc in the message box stops the reply, Cmd+F searches, Cmd+B toggles the sidebar, and Cmd+[ / Cmd+] go back and forward. Typing anywhere moves focus to the message box, and the app menus now list these shortcuts, including a new Go menu.
- iOS Shortcuts and Siri actions: Message Bot, Ask Bot (returns the reply), Run Routine, Open Bot and Start Voice Chat. They also work from the Action button.
- Self-hosters who sign their own apps can set `RAKAZO_PASSKEY_RP_ID` at build time so the macOS app's passkeys work on their own domain. `RAKAZO_PASSKEY_DEVELOPER_MODE=1` lets iOS and macOS development builds use passkeys on a server that is only reachable on a private network.
- Each MCP server has a **Keep tool results whole** option under Advanced, so long results such as email bodies are no longer cut in the middle. If a whole result cannot fit the model, the turn fails with a message naming the setting.
- The bot's page tools can now read and act inside embedded frames, including filling saved logins in sign-in forms framed from the login's own site. `browser_navigate` returns the page, so no extra snapshot is needed. On Docker computers the page browser now runs on agent-browser. The computer image and API should be updated together.
- Bots have a `feedback` tool for bug reports and suggestions. It follows the normal approval modes, is offered only in chats the user started, and saves reports on the server with the chat and run they came from. On a self-hosted server the reports stay with the operator.
- After a few messages, web and desktop show a one-time prompt offering a link to star the project on GitHub. Dismissing it hides it for good.

### Changed

- Only admins listed in `RAKAZO_ADMIN_EMAILS` can add or edit stdio MCP servers, and bots can add remote servers only. Deployments that use stdio servers should set `RAKAZO_ADMIN_EMAILS` before upgrading; existing stdio servers keep running ([integrations](docs/self-host-integrations.md)).
- Messages between bots show up in a bot's chat as one centered line, such as "Messaged X", "Message from X" or "N messages with X". Tapping it opens the bot-to-bot conversation read-only. Replies meant for you stay in your chat.
- A bot you tag in the message box appears as a card where you typed it, with its avatar and color, instead of as a separate pill. Backspace removes the whole mention. On mobile the mention is tinted in place.
- Importing an agent from OpenClaw, Hermes or another assistant starts only from "Import an agent" in Settings → General, and always creates a new bot. Import no longer appears in onboarding, the New bot dialog or chat drag-and-drop, and it can no longer replace Chief, merge into an existing bot or be undone.
- When a bot asks you to take over its computer, it now answers your other messages and other bots while it waits. A takeover request that nobody acts on ends after 30 minutes instead of a day.
- Bots switch to the Space's backup model when the provider rejects the main model's key or sign-in, or that connection is gone, instead of failing. A main model with thinking turned on can now fall back to a backup that can't think, which runs with thinking off. Runs pinned to one model still fail as before.
- When a provider rejects a subscription sign-in for good, Rakazo keeps the model connection and every Space's model choices, and marks the connection "Sign in again". Signing in again renews the same connection, so you don't have to set up each Space again.
- An MCP server that only connects with a registered OAuth client now shows "Needs an OAuth client ID" instead of a raw error. Connect opens its Advanced settings with the client ID field focused. After you add a remote server, its first check result shows in place.
- The desktop app on Windows uses the standard Windows title bar and window buttons instead of macOS-style colored buttons.
- On Android, the inbox **+** opens a native dropdown with icons (New bot, New group chat, New private space) instead of an alert dialog.
- New bots with the Rakazo avatar style get a color from the avatar color picker. Existing bots keep their saved color.
- Mobile voice prepares the next sentence's audio while the current one plays, so multi-sentence replies have no extra pause between sentences.
- A computer can go to sleep while its run waits on an unanswered question or approval. Answering the card starts the computer again.
- With object storage turned on, only Docker computers download their saved home before starting. Remote computers resume their own disk without waiting on that download and without failing when the stored copy can't be reached.
- Account, product and marketplace emails share one branded layout. When welcome emails, a mail provider and referrals are all enabled, account owners get one email about Invite friends about a day after signing up.
- Runs that need a computer keep retrying for about a quarter of an hour during a computer provider outage, instead of failing after about a minute and a half. More Boat failures count as provider outages, such as an account out of paid time and failed file transfers, so computers answer "unavailable, try again" instead of a server error.
- Computer home saves leave out caches, dependencies, build output, logs and core dumps, and new saves are limited to 5 GiB and one million files. When a computer can't be saved, its chat gets a note saying so, and the computer keeps running unsaved.
- A plugin with a skill that has the same name as a built-in skill can now be installed. Rakazo leaves out just that skill, and the plugin preview lists it under "Not added" with the reason, instead of refusing the whole plugin.
- The bot list loads faster for bots with long run histories, such as bots with frequent routines. The new index is built without blocking writes, but it can take a while to build during the deploy on a large database.
- Opening a monthly checkout no longer holds a database connection while waiting on the payment provider, so slow checkouts can't stall other requests on the same server.
- The read-only peer chat closes with an X in the header instead of a text button, and its title stays centered.
- The mobile image viewer no longer shows the filename, and chat image thumbnails on mobile no longer have a padded frame around them.
- On iOS, organizing a chat into sections opens a native form sheet that you can swipe to dismiss.
- **Never ask** now lets bots do what they're asked, including scheduling routines for other bots, editing groups, changing instructions or models, creating spaces and writing in webhook-started runs. It still refuses to accept another owner's bot connection when the run could have been steered. In Ask and Auto, scheduling another bot and creating or editing a group are now ordinary approvals that offer "Always allow this tool".
- Clicking a bot's name in the chat header opens one sidebar with Computer, Routines and Advanced tabs. It replaces the separate computer button and the settings toggle.
- A bot's profile on mobile has an Edit button under its name in place of the "Chat settings" row. Its Routines, Artifacts and Computer rows now have icons, and the Computer row shows Running or Asleep.
- Mobile voice settings start on the phone's own voice unless a hosted voice is already set up. The picker no longer shows subtitles, and the server's Mac voice is labeled "Server (Mac)".
- A cloud computer stays awake while a coding agent such as Codex, Claude Code or OpenCode is working on it, even past the usual uptime cap. It goes to sleep soon after the agent finishes or sits idle at its prompt.
- When a provider's quota won't reset for more than an hour, such as a free model's daily limit, the run switches to a backup model right away. The error shows when the limit resets, and a routine on your own connection waits until then instead of failing on every run.
- Bots get a small core set of built-in tools and look up the others when they need them. This makes each model call smaller, and the activity line reads "Finding a tool" during a lookup.
- Replies to chat apps such as Telegram, Slack, WhatsApp and iMessage now send separately for each conversation. A slow or stuck send only delays later replies in that same conversation.
- A newly connected MCP server is now available to all your bots, including ones you create later, and a bots dropdown limits it to the bots you pick. The MCP servers panel is a plain list with an "Add server" button, and each server's actions are in a menu. Servers that bots propose and plugin installs still reach only their assigned bots.
- New bots start with cross-space communication turned on. Existing bots keep their current setting.
- A bot's side panel now opens on Routines, then remembers the tab you used last. A stopped or sleeping computer shows the bot asleep with a Wake button instead of a black preview.
- In a routine's run history, a run that posted nothing says "No reply". Runs that did reply open at their first message.
- General and Approvals settings use consistent titled groups. "Advanced" is now an always-open "Chat" group, export, import and delete account sit in a "Data" group, and "Link SSO" moves into Security.
- A custom OpenAI-compatible connection can set a maximum output token limit above 131,072, up to the context window ceiling.
- The monthly Rakazo credits picker adds a $30 option, which is now the default for new subscriptions. Existing subscribers keep their amount.
- Bot avatars now hold still while their bot is idle and stop animating offscreen or when the page is hidden. The app also skips redrawing when the sidebar's background check finds nothing new. An idle desktop window uses far less CPU and GPU.

### Removed

- The approval rule "Preview" tester is gone from web, mobile and the API.

### Fixed

- `RAKAZO_LOCAL_MAX_TOKENS` is now the output limit a local model is asked for. It was only a ceiling, so
  every request still asked for 4096 tokens and a longer reply was cut off and retried. The limit stays
  within a quarter of `RAKAZO_LOCAL_CONTEXT_WINDOW`, and a max-tokens value set on the connection
  overrides it.
- A bot with more than twenty MCP tools reaches them through the lazy tool catalog, and every call through it arrived with empty arguments, so a search or scrape failed with "expected string, received undefined". A free-form object parameter no longer carries an empty `properties` map, which grammar-constrained providers read as "no keys allowed", so the arguments the model builds arrive intact.
- Arguments of a stdio MCP server, which can carry tokens, are stored encrypted with its other credentials and are no longer returned to clients; leaving them blank when editing keeps them. Arguments saved earlier move into encrypted storage automatically when the API starts.
- `MAX_UPLOAD_SIZE_MB` now applies to every API route. Before, uploads above 10 MiB were still rejected and clients were still told the limit was 10 MiB.
- "Use my computer" now connects on deployments where the web server fronts the API, such as the Railway template. Before, pairing worked but the computer stayed Offline.
- When the computer image is missing on the Docker host, the supervisor now pulls it or builds the stock `rakazo/computer` image, instead of failing every start until a restart. This covers a fresh host or one cleaned with `docker system prune -a`.
- Boat, E2B, Novita, Daytona and CreateOS computers that are already running are reused by each run instead of reconnected. Open screens and takeovers no longer disconnect when a bot run starts.
- When Boat's per-IP rate limit refuses a request, Rakazo waits the time Boat gives and sends it once more, instead of failing the run or marking the computer broken.
- A computer Update that fails while saving leaves the computer running instead of marking it broken. Before, the Recover that followed rebuilt it from the last save and lost newer work.
- A lost database reply while saving a computer's home no longer lets a later start or Files read replace recent work with an older snapshot.
- Deleting or replacing a Docker computer now reports an error when Docker fails to remove the container, and keeps the computer so it can be tried again. Before, the container could keep running with nothing tracking it.
- Stopping a computer while it is starting is refused with "Computer is busy" instead of leaving the computer running behind a stopped status.
- A bot can continue after a worker crashed while preparing a takeover, instead of finding its Team Computer busy for 24 hours. Giving a Team Computer's screen to another bot now settles the previous bot's takeover card instead of leaving that bot waiting forever.
- A failed computer sleep check is logged instead of crashing the API or worker. A failed update plan no longer crashes the self-host updater.
- A bot's command on a Docker computer now ends at its deadline when the output stream stalls, instead of hanging until the run is cancelled.
- Desktop commands killed by a signal are reported as failures instead of successes.
- When a background shell command finishes after the bot's turn, the bot now sees the end of long output as well as the start, so it can see why a build or install failed.
- Bot keyboard input on computers types shifted characters such as `?`, `A` or `@` correctly. Screen capture and input reconnect after the display restarts instead of crashing the computer's control service.
- Typing accented letters, symbols and CJK text in the browser now sends keyboard events, and filling rich-text editors uses native text insertion, so editors and validating fields see the change. Browser snapshots now name controls that are labeled through `aria-labelledby`.
- `web_fetch` keeps plain-text responses exactly as the server sent them instead of stripping angle-bracketed text and changing whitespace.
- Previewing a file on a running computer that is too large or not text returns a clear error instead of "Internal server error". Size limits on E2B and Novita computers now also apply to the bytes actually read.
- An OAuth MCP server stays connected when its token refreshes just as its session expires, instead of going unavailable for up to an hour.
- Model discovery handles a server that returns an empty (`null`) model list: it shows the usual message and lets you enter a model ID.
- Schedule times with an hour-only UTC offset, like `2030-03-01T00:30+05`, are accepted.
- Search result excerpts no longer cut an emoji in half.
- After you deny an action, the bot can't ask for the same action again in that run with different arguments. Before, each retry raised another card and push notification.
- The Windows desktop app starts its local stack when Docker Compose wasn't detected or a saved port has been reserved.
- The mobile app opens computer screens on self-hosted HTTPS servers whose screen links point at an address the phone can't reach. Otherwise it shows the existing "cannot reach the screen URL" error with Retry instead of a preview that never loads.
- The Android chat composer stays above the keyboard after navigation-bar, resize or split-screen changes.
- Opening a file from mobile Files no longer fails after eight seconds on a slow connection.
- The mobile inbox shows a "Needs attention" jump only when a visible chat is actually waiting.
- Back is disabled while a bot is being created from an imported agent. Before, a second import could be started before the first one finished.
- Webhook and supervisor requests are accepted when the word "Bearer" in their authorization header uses different capitalization.
- Computers whose home holds Go's read-only module cache can start again after an update, Update or Recover, and can be deleted or have their home replaced. A Team bot's folder is also removed properly. When a home can't be used, the error now leads with the command that fixes it.
- A computer no longer starts on an empty or partly restored home and then saves it over your last good save. When the local cache is missing or a restore didn't finish, the saved home is downloaded again before the computer starts.
- A cloud computer whose server-side copy fell behind its own save no longer fails with "Agent home was saved elsewhere at the same time". It downloads the newer save instead, so the computer can boot, and settings changes and bot deletion work again.
- On Docker Desktop for Windows and Mac, computers with `SANDBOX_COMPUTER_MOUNTS` are no longer rebuilt on every run, which used to close open apps and browser sessions. Each existing computer is replaced once more after upgrading, and its home is kept.
- A running desktop computer is reused when a run starts instead of being reconnected, so its open screens are no longer cut off at the start of every run.
- On Team Computers hosted on a cloud VM, a bot's shell commands use that bot's own screen, so screenshots and recordings from the shell capture the right desktop instead of a blank one.
- Listing a folder on a computer running on your own machine skips links that are broken or point outside the workspace, instead of failing. Folders like a Python virtualenv's `bin` now open.
- When a bot that handed work to another bot is archived or deleted before the work finishes, the result is no longer retried forever.
- Runs waiting for another run of the same bot to release its computer are no longer woken over and over, which hid stuck-work reminders.
- When another worker takes over a bot's run, the worker it was taken from can no longer post messages to the chat, so a chat no longer gets two answers mixed together or the same answer twice.
- Editing a routine while it fires no longer puts its schedule back to a time that already ran, which could stop a scheduled routine for good. If the edit and the run collide, the edit asks you to retry.
- The background worker no longer shuts down, cutting off every run in flight, when its database pool is too busy for a moment.
- With several hostnames in `TRUSTED_PROXIES`, one that stops resolving no longer stops the others from refreshing. Before, a recreated proxy could stop being trusted, and every client then appeared to come from the proxy.
- Only one chat app link code works at a time, even when two codes are requested at the same moment.
- When a model can't use tools, or a ChatGPT sign-in token has expired, the run now shows the clear message offering another model or pointing to your connection settings, instead of a generic provider error.
- The desktop app no longer closes its window and shows a setup error when a server takes more than 20 seconds to load at launch. Updates that fail because the app runs from its disk image or the disk is full now say "Move Rakazo to Applications to install updates." or "Free up disk space to install updates.", and a failed bot export shows an error.
- Changing monthly credits after the monthly plan has ended now refreshes the billing screen so it offers Subscribe again, instead of failing with a server error.
- MCP sign-in no longer gets cancelled while you are still signing in with providers whose login pages cut the popup's link to the app. Closing the popup still cancels right away.
- The Android app no longer replaces a working computer screen with "Retry screen" after fifteen seconds.
- The desktop setup window locks the server address and headers while it saves them, so edits are no longer silently lost. After a failed save, focus returns to the address field.
- Answering a web call and then leaving the page before the call connects now hangs up the call instead of starting it with nobody there.
- On narrow screens, the full-screen call views take keyboard focus and keep it, hide the app behind them from screen readers, and return focus when they close. Typing no longer goes into the hidden message box, and Escape hangs up an active call.
- On mobile, a call hung up while it was still starting no longer records afterward or stops the next call from hearing you.
- Files picked while a message is still sending stay in the composer for the next message instead of disappearing.
- Edits made to a routine while a save is in progress are no longer thrown away when the save finishes.
- An open routine run history shows a finished run's outcome right away instead of still saying it is running.
- Messages waiting to send on mobile are no longer lost after a crash, a full disk or low storage. If saving one fails, the composer keeps your text, and the waiting messages move out of the system cache, which the phone can clear.
- In mobile group chats, each member bot's working or idle status updates as its runs start and end, matching web.
- The muted badge on older mobile bot avatars follows the light and dark themes.
- Pressing Escape to cancel IME input no longer clears the sidebar search.
- Icons in the `@` mention and `/` skill pickers are centered on their two-line labels.
- A bot that was in the middle of replying during a deploy or restart no longer blocks the next message for up to five minutes. The API and worker now finish shutting down and hand back their runs before they exit.
- A bot's assigned MCP servers no longer silently drop out of a run when cleaning up a broken server fails. A failure to look up MCP servers now shows in the thread.
- A saved backup connection is now used when a provider reports exhausted credits inside a wrapped API error. Expired or revoked credentials are no longer mistaken for a temporary outage.
- Composio batch actions, such as Google Calendar listings and Notion queries, no longer sometimes run with empty arguments on some OpenRouter providers.
- A model that runs out of output tokens partway through a tool call now gets an output-limit error instead of "The model provider returned an error."
- A bot's inbound webhook no longer ignores later events that reuse an earlier payload's `id`, such as "paid" and then "shipped" for the same order. Retries are still collapsed by delivery headers, including `webhook-id` and `svix-id`, or when the exact same body is sent again.
- Git event routines now get the repository, pull request and commit details when GitHub sends the webhook as form data, not only as JSON.
- A message that mentions routines is now sent together with those routines' runs, all at once or not at all, so a failed send no longer leaves part of it sent.
- Runs no longer fail with "Internal server error" when the database connection pool is briefly full while the bot checks for new messages.
- A slow integration or payment provider during one user's connection flow no longer gives unrelated users a busy error.
- When Stop can't save a computer or the provider puts off the stop, the computer returns to its previous state instead of showing "Computer failed to boot" while it keeps running unmetered.
- Removing a bot from a group while it is working now frees its computer straight away, instead of leaving it "busy" elsewhere for up to 24 hours.
- A run that finishes while you edit, archive or dissolve its group keeps its real result instead of being marked cancelled.
- With `SANDBOX_PROVIDER=none`, chats no longer stay blank because the computer status fails to load.
- The computer screen now connects when Rakazo sits behind an identity-aware reverse proxy such as Cloudflare Access.
- Wuying computer screens fetch a new one-time login code each time they open or reconnect, instead of staying black after a reopen or bot switch.
- Boat sandboxes that are slow to archive now put off going to sleep and try again later instead of failing. Boat errors behind Cloudflare (520–526, 530) are treated as a Boat outage and retried.
- Remote MCP servers, GraphQL connectors and self-hosted memory services that answer with a redirect are now refused straight away instead of hanging until a timeout.
- Changing a stdio MCP server's command without entering a new credential now clears the stored credential, instead of still showing an empty one as saved.
- The desktop app now recognizes a server's onboarding page in any language. Before, switching to a server in a language other than English failed with "The server page did not become ready."
- A long web chat no longer slows down by redrawing every earlier message while a bot is still writing its reply.
- Pressing Enter or Escape to confirm or cancel an input-method candidate (Chinese, Japanese, Korean) no longer saves, creates or cancels bot, space, account and passkey names early.
- Chats between bots are no wider than a regular chat on wide windows.
- On mobile, the MCP server approval card no longer squeezes its text into a narrow column.
- Simplified Chinese on mobile no longer falls back to English for some newer labels.
- The stuck-loop guard now actually stops a run that keeps making the same call: after 6 identical failures, or 25 unchanged answers or calls that differ only by numbers. A run that keeps sending over-limit `computer_act` or `browser_act` batches stops after four. Before, these loops ran until the run timed out.
- Answering a bot's screen takeover request in a group chat now hands the screen back to that bot, as it already did in direct chats.
- A bot rewriting its own instructions no longer silently overwrites changes the owner made after the run started, such as an import or an edit in Settings.
- Tool calls to an MCP server added under Integrations now share one session for the whole bot run. Servers that pause a step for confirmation, such as Executor, can now resume it instead of answering "Paused execution is unknown".
- When an MCP server sends a result as both structured data and a duplicate JSON text block, the bot receives it once. Large results no longer lose half their room to the copy.
- An MCP server that rejects its OAuth token before it expires now gets a refreshed token, or shows as needing a reconnect, instead of failing every run.
- Very large connector tool results no longer freeze the worker for tens of seconds, which used to make unrelated scheduled runs fail with database errors. Email code sign-in for unverified accounts works again.
- An organization that switches Billing to its own key before connecting one keeps running on its remaining Rakazo credits instead of failing every run.
- A bot with its own model on one of your connections can now run even when no main model is set.
- Long chats no longer pay for a new summary on every turn after a summary comes back over its size limit. Compaction retries after 50 more messages.
- Windows desktop installs can download updates again, because the update feed now names the uploaded installer correctly. The Linux app no longer crash-loops when started by a launcher that closed its output.
- With custom request headers configured (for example behind Cloudflare Access), turning on Live working status on Android no longer crash-loops the app.
- A `WEB_ORIGIN` or `BETTER_AUTH_URL` with a trailing slash no longer breaks connector sign-in with a redirect URI mismatch. A value that is not an absolute URL is rejected at startup.
- Sending a message on web or desktop jumps to the end and follows the reply, and clicking or selecting text at the bottom no longer stops following.
- The chat no longer shows a sideways scrollbar behind the message box when hovering full-width cards.
- Pressing Escape to cancel an input method candidate no longer clears the reply target, closes the computer view while typing a task goal, or closes group settings in Safari.
- A `.csv` attachment that Windows labels as an Excel file now reaches the bot as CSV.
- Updating a bot's computer no longer fails with "Computer is busy" when a message arrives while the update waits.
- Starting a computer after a space has used its monthly allowance now shows the allowance message instead of "Internal server error".
- More provider-side failures, such as a key not scoped to a workspace, too many images, or invalid model output, now end the run with a clear message pointing to the fix instead of a generic server error.
- A bot whose progress update was refused because the turn had just started is now told it can post one later, instead of being told to stop sending updates for the rest of the run.
- Saving a routine edit no longer undoes an enable or disable made elsewhere while the editor was open, or re-enables a one-shot routine that finished in the meantime. A real conflict now shows an error.
- Clearing a conversation no longer fails when it cancels a run started by an older release, and that run's leftover binding no longer keeps the computer from sleeping.
- On mobile, changing a custom model server's URL now clears the selected model, so the new server is not saved with a model it may not serve.
- A newly connected ChatGPT account defaults to a model the account actually offers.

### Self-host upgrade notes

- Production Compose hosts: rerun `harden-host.sh` and recreate Caddy now to block the remote path to CVE-2026-98432, then install the fixed kernel and reboot as soon as your distribution ships it.
- If you run stdio MCP servers, list at least one admin in `RAKAZO_ADMIN_EMAILS` before upgrading. Without one nobody can add or edit them, though existing servers keep running.
- If `SANDBOX_COMPUTER_DNS` is set, computers with restricted or `auto` egress now start only after one of those servers answers from a computer network. A private resolver that restricted egress blocks used to make every lookup time out without warning. Now the start fails with an error that names the setting, so point it at servers reachable from there, such as public resolvers ([self-hosting](docs/self-host.md)).
- If you allow stdio MCP servers through `npx`, a server set up with any `npx` form other than `npx <pkg>` (optionally with `-y`) or `npx -p <pkg> <bin>` stops connecting until it is edited. A package that only works after its own install script runs also stops working ([integrations](docs/self-host-integrations.md#mcp-servers)).
- If your stdio command allowlist includes a runner other than `npx` (for example `uvx`, `pnpm` or `bunx`), servers launched through it stop starting. Switch them to `npx` or to a binary installed on the host.
- Pipedream connections made before account ids were stored stop offering tools. Reconnect those apps.
- Update the computer image together with the API: the page browser on Docker computers now runs on agent-browser.

## [0.3.6] - 2026-10-28

### Added

- `MASTER_KEY_PROVIDER=aws-kms` wraps content keys with an AWS KMS key, so the master key no longer sits on the server. `content-encryption rotate` moves existing keys over ([content encryption](docs/content-encryption.md#external-key-management)).
- Optional point-in-time recovery for the production Compose database: an opt-in sidecar streams encrypted WAL and daily base backups to any S3-compatible bucket, so a lost server costs about a minute of writes instead of up to a day, and `pitr.sh restore` recovers to any moment in the retention window. Off unless enabled; enabling reloads Postgres without restarting it ([point-in-time recovery](docs/self-host-backups.md#point-in-time-recovery)).
- Self-hosted servers can have long replies read aloud as a short summary written by the bot's own model. Off unless `VOICE_SUMMARY_MIN_CHARS` is set; the chat keeps the full reply.

### Changed

- Compose runs database migrations in a one-shot `migrate` container, the only one given the database owner login. Code running in the API or worker can no longer read that login from the container and bypass row-level security. Railway restarts its start script without the login after migrating.

### Fixed

- Approval rules judge each action in a Composio batch even when Composio is connected as an MCP server, so "Always allow" on one action no longer allows every other action through that server.
- Hovering a message no longer places its entire row above the floating chat header and other higher-priority controls.
- "Messaged" and "Message from" markers in a bot's chat are centered like the time separators on web and mobile, so a message from another bot no longer sits on the right with your own messages.
- The chat name and header buttons stay above messages while scrolling, including a message's actions while its menu is open.

## [0.3.4] - 2026-10-25

### Added

- Ollama Cloud preset in Models settings on web and mobile, using an OpenAI-compatible connection with model discovery and no deployment configuration.
- Bot computer homes can live in any S3-compatible bucket instead of only on the server's disk: set `OBJECT_STORAGE_BUCKET` and its connection settings on the API and worker. Homes are encrypted on the server before upload with a per-home key, each saved revision is a single object, and deleting a bot or space makes its stored home unreadable at once. `home-storage migrate` uploads existing homes and verifies each one. Without the setting, homes stay under `DATA_DIR` as before ([self-hosting](docs/self-host-storage.md#bot-homes-in-object-storage)).
- The web app installs as a PWA on phones: Android Chrome offers a real install prompt, the app shell and its assets are cached so an installed app opens offline (showing its reconnecting state), and a new deploy takes over on the next launch or reload. On iOS the installed app runs full screen and keeps content clear of the notch and home indicator, and the installed app no longer zooms on pinch, double tap or input focus (browser tabs still zoom). Electron and dev builds never register the service worker, and API, RPC and screen traffic always go to the server.

### Changed

- Mobile routine and connector mention suggestions load only when requested, with bounded routine-request concurrency.
- MCP result truncation no longer allocates an encoded copy of the full oversized result.
- Sitemap filtering reads blog category counts only for category URLs, without caching content across builds.
- Linux idle probes inspect background-work descriptors in one process. Browser shutdown polls the selected browser and checks for a replacement before clearing lock files.
- Browser unit tests use jsdom's isolated local storage on Node 26 instead of inheriting the host storage global.
- The production and source-checkout Compose stacks run Postgres 18 instead of 16. An existing install runs `infra/compose/upgrade-postgres.sh` once ([upgrading to Postgres 18](docs/self-host-upgrading.md#upgrading-to-postgres-18)): it copies roles, passwords and databases to a new volume, checks grants, row-level security and row counts, and leaves the Postgres 16 volume as it was for rollback. Until then the new database container refuses to start on the old volume instead of starting empty, and production deploys stop before replacing anything. The published-images stack and the desktop app stay on Postgres 16.
- A bot's Model field on the web and in the mobile app, and the mobile model settings, now mark models that cannot read images, as web Settings already did. Moving a bot to a text-only model is no longer a silent loss of image reading.

### Fixed

- Mobile threads now show work started by another client as soon as the run starts, without hiding waiting runs or another group member's error.
- Mobile chat and call subscriptions reject oversized event frames and release their readers after cancellation or connection failure.
- Thread snapshot recovery replays durable events instead of retaining their payloads in memory, without repeating notifications already delivered. Late voice-call snapshots no longer replace newer work or a replacement call.
- The offline installer now rejects missing local inputs without downloading files or starting services.
- Development backups use private permissions. Restore validates files before importing SQL, replaces the saved data tree instead of merging it, and preserves the previous tree for recovery.
- Gemini runs could fail with "Function call is missing a thought_signature" after earlier tool calls in the same turn lost their signature on the way back to Google. Every Gemini request now carries the original signature when one is usable and Google's documented placeholder otherwise.

## [0.3.3] - 2026-10-22

### Fixed

- Images and files a bot attached to its reply in a Telegram chat were dropped, so only the text arrived. They now follow the text as their own messages: PNG, JPEG, GIF and WebP images under 10 MB as photos, anything else up to 50 MB as a document. A file that still cannot be sent after its retries is replaced by a short note naming it, and the text is never sent twice. Other chat apps still receive the text only.

## [0.3.2] - 2026-10-22

### Added

- Stdio MCP servers can connect with OAuth from the MCP servers settings. Rakazo runs the authorization against the provider you name (for example Google), stores the grant encrypted, refreshes it, and passes it to the process through environment variables (`{{oauth.access_token}}` and similar references) or through credential files written to a private temporary directory, so packages that expect a browser login or a token file run unattended. Any client can also limit the scopes it requests.
- Stdio MCP servers can be given environment variables when added in **MCP servers**, under **Advanced**. Values are stored encrypted, like the other server credentials, so API keys a local server reads from its environment no longer have to be pasted into a chat. The form's secret fields no longer invite the browser to fill in a saved password.
- Honcho memory can read an existing Honcho user peer. After entering the workspace another Honcho app already uses, a Space can name that app's user peer under User peer, and recall then includes what Honcho already knows about the user. Rakazo only reads that peer through Honcho's chat; it never creates it or writes conclusions to it.
- Remote MCP servers whose OAuth provider does not offer dynamic client registration can now be connected: enter a client you created in the provider's console under **Advanced** when adding the server, and allow the **Redirect URI** shown there. The client is stored encrypted, its secret is never returned, and it survives **Disconnect**; switching to a different client drops the current grant.

### Fixed

- Self-hosted stacks behind a reverse proxy on the host gave every user one shared sign-in rate limit, so ten failed sign-ins anywhere locked everyone out for 15 minutes. If `TRUSTED_PROXIES` is unset, the API in a container now trusts loopback and the stack's own networks. Outside a container it trusts loopback only. Each client gets its own limit again, and bot computers still cannot choose their address.
- Upgrading a stack installed before restricted computer egress existed stopped its Docker computers from starting until the host firewall rules were installed. The updater now also adds a missing `POSTGRES_APP_PASSWORD` before it recreates services, so the newer Compose files start.
- A message sent to a bot while it was working on another bot's request joined that request. The bot's answer went back to the other bot and was folded under its "Message from" line, so the person who asked saw no reply. The message now waits until that request finishes or stops for input, and is answered in its own turn in the chat.

### Self-host upgrade notes

- Back up Postgres and `DATA_DIR` before upgrading, and store `ENCRYPTION_KEY` (and `ENCRYPTION_MASTER_KEYS`, if set) apart from them. New messages, events, memory and files are encrypted at rest with keys derived from them, and that content cannot be read without them. To roll back to an earlier release, first run `content-encryption decrypt` ([content encryption](docs/content-encryption.md#rollout)).
- Content written before this release stays in plaintext until you run `content-encryption migrate` ([content encryption](docs/self-host-storage.md#content-encryption)); new content is encrypted from the first start. Set the new `CONTENT_ENCRYPTION=off` to store content readable instead: existing ciphertext still reads, and `content-encryption decrypt` converts it. Compose, published images and Railway default to `on`; the desktop app's **This computer** stack and local development default to `off`.
- The API and worker connect as a separate database login, `rakazo_app`, whose password is `POSTGRES_APP_PASSWORD` in `.env`. `install-images.sh`, the updater, the desktop app and `deploy-main.sh` add it when it is missing. If you upgrade a source checkout (`docker-compose.yml`) or run the production Compose commands by hand, first run `echo "POSTGRES_APP_PASSWORD=$(openssl rand -hex 16)" >> .env`. Otherwise Compose stops with `Set POSTGRES_APP_PASSWORD in .env`.
- The API and worker containers receive only the settings they read, not the whole `.env`. A setting whose name you choose, such as `TELEGRAM_BOT_TOKEN_<NAME>`, needs an [override file](docs/self-host-configuration.md#settings-with-names-you-choose). `install-images.sh` names every `.env` setting that no container receives, and layers `docker-compose.override.yml` when it is present.
- Unless `SANDBOX_COMPUTER_EGRESS` is set, Docker computers use restricted egress when the host firewall rules are installed, and open egress as before when they are not ([restricted computer egress](docs/self-host-docker-computers.md#restricted-computer-egress)).
- Only the deployment owner can use an OpenAI-compatible model or voice server on a private address, such as a LAN Ollama, `host.docker.internal` or a host listed in `RAKAZO_OPENAI_COMPAT_PRIVATE_HOSTS`. Other users' runs on such a connection fail with "Private model endpoints are limited to the deployment owner." Set `MCP_ALLOW_PRIVATE_ENDPOINT=true` to allow them for every user, or serve the models to everyone with `RAKAZO_LOCAL_MODELS`.
- A bot asks before fetching a site that it was not given in the run. This includes routines. Choose **Always allow** on the approval card or turn on Auto Review. Webhook runs refuse such sites.
- The web app sends a strict Content-Security-Policy, which blocks scripts that a CDN or proxy injects. Search the API logs for `csp.violation` and add the origins with `RAKAZO_CSP_SCRIPT_SRC` and `RAKAZO_CSP_CONNECT_SRC`.
- Mobile app users need to sign in again once.

## [0.3.0] - 2026-10-20

### Added

- Self-hosted deployments can run multiple Telegram bots, for example one per space, using `TELEGRAM_BOT_TOKEN_<NAME>` and `TELEGRAM_WEBHOOK_SECRET_TOKEN_<NAME>` pairs.
- Railway computers can start in a chosen region. Set `RAILWAY_SANDBOX_REGION` to keep them near the API instead of Railway's default region, so each command, click, and screenshot avoids a cross-region round trip. Unset, nothing changes.
- A ```mermaid block in a bot's message is drawn as a diagram, on the web, in the desktop app and on mobile, in the app's light or dark palette. Source Mermaid cannot draw stays a code block, and a block the bot is still writing reads as code until it is complete. On the web, Mermaid loads only when a message contains a diagram, and a diagram's source can be copied. The mobile app draws diagrams with Mermaid served by your own server (`/api/v1/assets/mermaid.js`), so an older server keeps showing code blocks.

### Fixed

- A Railway computer whose sandbox had been destroyed could not start again: it failed with "Railway live screen requires PRIVATE networking" instead of creating a new sandbox, because Railway no longer reports networking for a destroyed sandbox. It now starts a new sandbox and restores the portable home.
- The Amazon Bedrock model picker was missing newer models available on Bedrock: Claude Sonnet 5.5, GPT-6 Luna, GPT-6 Sol and GPT-6.1 Sol, Grok 4.7, Kimi K3, GLM-5.3, and the India (`in.`) Claude inference profiles. They are now listed with their regional and global inference profiles until the bundled provider library ships them.

## [0.2.0] - 2026-10-11

### Added

- A routine can run on its own model and thinking level, picked in the routine editor. Left on the bot's model, nothing changes. A run keeps the model chosen when it was created, so editing the routine afterwards cannot move a waiting run, and a later resume does not treat the model an attempt recorded as that choice. Webhook, GitHub, and message deliveries use a routine model when every routine in that delivery chose the same one, including when the delivery has to wait for the bot to finish.
- The deployment-wide default model can run on Amazon Bedrock without a key. With `PI_DEFAULT_CREDENTIALS=host`, `PI_DEFAULT_PROVIDER=amazon-bedrock` and `PI_DEFAULT_MODEL` set, a deployment whose host has an AWS role (an ECS task, IRSA or EC2 instance role) counts as having a default model, and runs use those credentials instead of a stored Bedrock API key.

### Changed

- Message bubbles in the web/PWA transcript use more of a wide window's width (70%/74% caps raised to 84%/88%, still leaving room for the hover-actions gutter), instead of leaving a quarter to a third of a long message's row empty.
- Every run's system instructions now state the current date and time (UTC), so bots judge deadlines, recency and scheduling from the real present instead of guessing it from training data or quoted timestamps.

### Fixed

- Fish Audio speech can use a model other than s2.1-pro. Each Fish connection can set Speech model in Voice settings; `FISH_TTS_MODEL` is the default only when that field is empty (unset still uses s2.1-pro). A failed speak, transcribe, or voice-list request logs the upstream Fish status and message, including when the error body cannot be read, and the message returned to the client does not include the API key.
- A picture attached to an earlier message is now visible to the bot when a later turn asks about it, for a model that can see images. Only the current turn carried its images; older turns arrived as a text marker, so the bot asked for the picture again. The most recent user turns now keep their images, within a fixed turn, byte, and per-model image budget. A turn whose pictures exceed the byte budget keeps the newest ones that fit. If an earlier picture cannot be read, its history marker says it is unavailable.
- A bot on a reasoning model could answer with "No response. Try again." on a harder question: thinking is billed against the same output ceiling as the reply, and the 4k default left nothing for the reply itself. Reasoning models now get a 32k output ceiling instead, still bounded by whatever the model itself allows.
- A newly created bot's thread opened empty and stayed silent until given real work, so a misread `title`/`description`/`instructions` went unnoticed until it cost a run. Creating a bot now queues one turn where it states how it understood its role and asks for anything it needs.
- A message sent while that introduction was still running was answered by the intro, which cannot use tools. The message now waits until the introduction finishes and is answered in the following turn, and the introduction does not send a finish notification. A reply to a message from a linked chat app still goes back to that app. Messages held from different chats, such as a group channel and a direct chat, are answered in separate turns.
- A message sent while one of the bot's routines (or an inbound webhook) was running in the same thread was folded into that turn as steering, so the bot answered without the conversation ("I have no earlier context"). The message now waits until that turn finishes and is answered in its own turn with the full thread. A composer reply while that run is already waiting for input still answers the ask, unless a live conversational run is active to take the message.
- Every turn failed on Claude models through Amazon Bedrock with "input_schema does not support oneOf, allOf, or anyOf at the top level": `request_secret` declares its two destinations as a root `oneOf`, and Anthropic rejects the whole request for it. Root unions in tool schemas, including ones from MCP servers, are now merged into a single object schema before they reach a provider; the executor still enforces credential or `connectionId`, not both.
- Pipedream exposed every tool of every connected app at once, so a handful of apps could fill a run's tool list. Above 20 tools the connector now offers the same lazy catalog the MCP connector uses (`pipedream_search_tools`, `pipedream_load_tool`, and `pipedream_execute_tool`), with names grouped by app.
- The Needs you computer card in a thread now includes Open, which opens that bot's computer the same way the computer panel does, including from a group member bot.
- Bots with more than 20 MCP tools failed on every Claude model behind a Claude Pro/Max/Team sign-in with "You're out of extra usage": Anthropic rejects Claude Code OAuth requests that carry a tool named `mcp_*`. The lazy catalog wrappers are now `connectors_search_tools`, `connectors_load_tool` and `connectors_execute_tool`.
- Changing a bot's model, thinking level or voice failed with a validation error once its instructions outgrew the description limit, and saving any other setting overwrote those instructions with the shorter description text. Bot settings now put the description and instructions on the wire only when that field was edited, clamped to each field's own limit.

## [0.1.2] - 2026-09-06

### Added

- Desktop owners using Docker can opt into running bot shell commands directly on their computer. This grants access under the owner's OS account; see [computer providers](docs/self-host-sandbox-providers.md#choosing-a-provider).

### Changed

- Connect Slack, WhatsApp Business Cloud, or Telegram DMs to a bot from Messaging settings, alongside iMessage/SMS. Each app can use a different bot. Group conversations remain iMessage-only.

### Messaging upgrade notes

- Webhooks use `/api/v1/messaging/webhook/<provider>`; the previous Sendblue path remains supported.
- Configure credentials for each messaging provider in `.env`; see [.env.example](.env.example).
- Unknown senders are ignored by default. `MESSAGING_OPEN_SIGNUP=true` restores automatic account
  creation from incoming messages and requires a deployment model key.

## [0.1.0] - 2026-09-03

### Added

- Voice mode: spoken replies, hold-to-talk dictation, and half-duplex calls with ElevenLabs, OpenAI, Cartesia, or Fish Audio.
- GitHub Copilot and SuperGrok / X Premium sign-in for model access.
- Spawn peer bots (each with its own thread and computer) and short-lived in-thread subagents.
- ChatGPT Plus or Pro sign-in for model access.
- Mobile: point the app at a self-hosted API origin, a native iOS inbox, and take control of the live desktop.
- Provider-neutral integrations: managed apps through Composio or Pipedream Connect, plus encrypted user-installed Treg, HTTPS MCP, and OpenAPI tool sources on web and mobile.
- Disconnect connected Composio plugins.
- Routines in plain language instead of raw cron.

### Changed

- Model picker includes Grok 4.6 (xAI) and Ox Alpha Free / GLM-5.3 (OpenCode Go).

### Removed

- Nonfunctional Grant folder picker in the desktop app.

## [0.1.0-beta] - 2026-08-13

Initial public beta: web, Electron, and Expo clients; Pi runtime; Docker and E2B computers; plugins; one thread, computer, memory, routines, and history per bot.
