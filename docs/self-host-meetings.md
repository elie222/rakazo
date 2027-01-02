# Meeting bots

A meeting bot can join Zoom, Google Meet, or Microsoft Teams work meetings and bring back a speaker-labeled transcript. Open **Meetings** in the bot chat and enter the attendee link. Use a meeting where you're allowed to capture audio and create a transcript. Admit the bot from the waiting room when prompted and grant the meeting platform's capture permission.

For new joins from updated clients, the speaker-labeled transcript is shared with the Space and appears in **Artifacts** for that bot. Ask the bot about the call in its regular chat. It can see that the meeting ended while the transcript is still processing and can read the transcript once ready. The member who started the meeting can open or delete the original in **Meetings**. Deleting the original also removes its artifact. To add an older transcript, open it and select **Share transcript with Space**. Meetings are available in web, desktop and mobile.

## Configure a deployment

If **Meetings** only shows **Record in-person meeting**, check the meeting provider and Space access below. Local recording uses the microphone. Its captions use [Voice settings](./self-host-models.md#voice). Joining a Google Meet, Zoom or Teams link requires a separate meeting provider. Calendar access is optional.

These steps use Recall.ai. To run the meeting bot on your own hardware, see [Use your own Vexa server](#use-your-own-vexa-server).

1. Create a Recall.ai workspace and find its region and API key. The workspace pays for capture and transcription by the minute.
2. Add a status webhook at `https://api.example.com/api/meetings/events`, replacing the example origin with your [public API origin](./self-host-webhooks.md). Subscribe to bot lifecycle events, `recording.done`, `recording.failed`, `transcript.done` and `transcript.failed`. Copy the signing secret.
3. Set the following variables on both the API and worker. For Compose, edit the deployment’s `.env` file. Keep the key and signing secret out of chat.

| Setting                     | Value                                                                            |
| --------------------------- | -------------------------------------------------------------------------------- |
| `MEETING_PROVIDER`          | `recall` for Recall.ai or `vexa` for Vexa. Leave empty to disable new joins.     |
| `MEETING_API_KEY`           | API credential from the provider workspace.                                      |
| `MEETING_REGION`            | Workspace's region.                                                              |
| `MEETING_WEBHOOK_SECRET`    | Signing secret for the workspace's status webhooks.                              |
| `MEETING_WEBHOOK_SIGNATURE` | `webhook` by default. Set `svix` for older workspaces that use endpoint secrets. |
| `MEETING_SPACE_IDS`         | Use `*` for every Space or list Space IDs. Leave empty for no access.            |

Separate Space IDs with commas. App-wide access includes Spaces created after deployment.

Recreate the API and worker with the updated environment (for Compose, run `docker compose up -d api worker` with your usual Compose file options). Reopen **Meetings** in a bot chat in an allowed Space. **Meeting link** should now appear. If the provider is connected but the Space is disabled, check `MEETING_SPACE_IDS` on both services.

Each Space can use or reserve up to 20 meetings per UTC day. A meeting can record for up to two hours.

The server configures audio-only capture and 24-hour provider retention. Once Rakazo imports the transcript it requests removal of the provider copy of the recording. Rakazo stores the transcript under the Space's content-encryption policy.

## Use your own Vexa server

[Vexa](https://github.com/Vexa-ai/vexa) is an open-source meeting bot you can run yourself. With it, Rakazo joins Google Meet and Microsoft Teams links and imports the transcript after the call. Zoom links, the branded camera, live voice, calendar scheduling and the attendee list are unavailable. Rakazo refuses to start while any camera, live voice or calendar setting below is set. The integration is written against Vexa 1.0.2.

1. Create a Vexa user for Rakazo alone, with its own API key. Vexa allows one bot per room and one webhook per user, and removes bots by room.
2. Point that user's webhook at `/api/meetings/events` on your [public API origin](./self-host-webhooks.md). Vexa refuses to deliver to private addresses. Generate a dedicated signing secret with `openssl rand -hex 32`:

   ```sh
   curl -X PUT https://vexa.example.com/user/webhook \
     -H "X-API-Key: your-vexa-key" -H "Content-Type: application/json" \
     -d '{"webhook_url": "https://api.example.com/api/meetings/events", "webhook_secret": "your-signing-secret", "webhook_events": {"meeting.started": true, "meeting.completed": true, "bot.failed": true, "bot.waiting_for_admission": true}}'
   ```

3. Set these on the API and worker, and recreate both:

| Setting                  | Value                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| `MEETING_PROVIDER`       | `vexa`                                                                                     |
| `MEETING_API_URL`        | Address of the Vexa API gateway, reachable from both. Use HTTPS outside a private network. |
| `MEETING_API_KEY`        | The Vexa user's API key.                                                                   |
| `MEETING_WEBHOOK_SECRET` | The signing secret from step 2.                                                            |
| `MEETING_SPACE_IDS`      | As above.                                                                                  |

The bot posts a capture notice in the meeting chat before it transcribes anything. If it cannot post there, it leaves and the join fails.

Rakazo turns off Vexa's audio recording and deletes the meeting's transcript from Vexa once it is imported. If a webhook never arrives, the transcript is imported when you select **Leave meeting** or when the two-hour limit passes.

## Test without joining an external meeting

Set `MEETING_PROVIDER=emulator` in a development process. The emulator immediately admits the bot and returns a synthetic transcript after you select **Leave meeting**.

Run the web flow through the local emulator with:

```sh
pnpm test:e2e -- --spec=meeting-transcript.spec.ts
```

## Add the branded camera and live voice

Set `MEETING_PUBLIC_ORIGIN` to the public HTTPS origin serving the API on both the API and worker. The meeting bot displays the Rakazo mark and its name on camera. Generate a dedicated `MEETING_SIGNING_KEY` with `openssl rand -hex 32` and set it to the same value on the API and worker. It signs access to the camera page. The meeting provider needs access to `/api/meetings/media` and its assets on that origin.

Enable `MEETING_LIVE_VOICE=true` on the API and worker to let the bot listen and reply when addressed. Voice-enabled bots tell participants in meeting chat that they process speech live and can reply aloud. Configure server-side speech recognition, speech synthesis, and a model for the bot. Live voice uses those connections and their usage limits. The bot receives recent meeting speech as context for replies. The camera page carries that context while it is connected and discards it when it reloads. The post-meeting transcript is imported independently and includes the bot's spoken replies where the meeting provider can attribute them.

## Schedule calendar meetings

First [enable meeting links](#configure-a-deployment) for the Space. Then choose Google Calendar or CalDAV.

On desktop, calendar sign-in opens the system browser and returns to Rakazo. Desktop sign-in requires a public HTTPS web origin.

Set `MEETING_CALENDAR_CLIENT_ID` and `MEETING_CALENDAR_CLIENT_SECRET` on the API and worker to enable calendar scheduling. Both also need the same dedicated `MEETING_SIGNING_KEY` even if the branded camera is disabled. Create a Google OAuth web application for the deployment, enable the Google Calendar API, and register `/api/meetings/calendar/oauth/callback` on the web origin as its redirect URI. Request the read-only calendar-events and email scopes. The meeting provider receives the OAuth refresh token to keep the primary calendar in sync. Rakazo stores the provider's connection ID and your event selections. See the [Google Calendar setup guide](https://docs.recall.ai/docs/calendar-v2-google-calendar).

Send `calendar.update` and `calendar.sync_events` webhooks to `/api/meetings/calendar/webhook` on the public API origin. Use the workspace signing secret. If your workspace uses legacy per-endpoint Svix secrets, set `MEETING_CALENDAR_WEBHOOK_SECRET` to the calendar endpoint's signing secret.

In a bot's **Meetings** view, open **Auto-join calendar meetings**, connect Google Calendar, and choose a single meeting or its recurring series. **Skip this meeting** overrides a series for that occurrence. **Stop joining this series** also clears individually selected occurrences for that bot in the series. The **Scheduled** label confirms the provider has reserved a bot. Guest admission and capture permissions still apply. Rakazo reserves meetings within the next 14 days and extends a recurring series as that window moves. Each Space can use or reserve up to 20 meetings per UTC day. A manual join also counts meetings in the past 24 hours. **Space limit reached** marks a selected event that still needs a reservation. Linked calendars with the same selected bot share one scheduled participant per occurrence. The session owner's selection controls whether the final transcript appears in the Space's Artifacts. If they withdraw before the bot starts joining, Rakazo can pass the reservation to an active member who still has that occurrence booked.

### Use a CalDAV calendar instead

Members whose meetings live in iCloud, Fastmail, Nextcloud, or another CalDAV server can connect that calendar instead of Google Calendar. Set `MEETING_CALENDAR_PROVIDER=caldav` on the API and worker, with `MEETING_PROVIDER=recall` and the same `MEETING_SIGNING_KEY`. The Google OAuth settings and calendar webhook are not used.

In **Auto-join calendar meetings**, each member enters the server's CalDAV address, their username, and an app password created for Rakazo. For iCloud, the address is `https://caldav.icloud.com` and the username is the Apple Account email; create the app password at [account.apple.com](https://account.apple.com) under **Sign-In and Security**. Rakazo checks the account, then stores the address, username, and app password on the calendar connection, sealed with `ENCRYPTION_KEY`. Disconnecting deletes them, and revoking the app password disconnects the calendar at the next check.

Rakazo reads every event calendar in the account. It finds the Zoom, Google Meet, or Microsoft Teams link in an event's URL, location, or notes, and reserves a meeting bot with the provider's scheduled-join API. CalDAV servers send no change notifications, so Rakazo reads each connected calendar every 10 minutes and before each scheduled meeting. Selections, limits, and transcript sharing work as described above. Rakazo skips declined invitations when the invited address matches the login email or an email address the calendar server reports at sign-in.

Give timed events a timezone or set a default timezone on the calendar. Rakazo skips floating times it cannot resolve. If you move a calendar or event to a different server path, review your join and skip selections. They are scoped to the original calendar and event addresses so a copied invitation cannot inherit another calendar’s choices.

Use a public HTTPS address. Rakazo sends credentials only to that origin or, for iCloud, its assigned calendar server. Private network addresses and HTTP redirects are blocked.

Before changing `MEETING_CALENDAR_PROVIDER` or removing calendar credentials, have members disconnect their calendars and wait for cleanup to finish. If you switched too early, restore the previous provider and credentials on the API and worker, finish disconnecting, then switch again. Only the previous provider can cancel its reservations. Account, organization, and Space deletion require confirmed calendar cleanup before cancelling billing or removing content. If billing cancellation fails and you keep the account or organization, reconnect the calendar and select its meetings again.

To exercise connection and scheduling with the local emulator, run:

```sh
pnpm test:e2e -- --spec=meeting-calendar.spec.ts
```
