# Private email and calendar suggestions

Open a bot you own and choose **Email and calendar** in its profile. On a phone,
tap the bot name to open the profile. Only you can see these suggestions, even
if the bot has a shared chat. You can use one bot per space. Switching bots
removes your previous sources and their suggestions after you confirm.

## Choose a source

Choose **Add source**, select an eligible connection and review what it can read.
Each source needs separate permission. Checking happens on the server while
your devices are offline.

- **Calendar** looks for new overlaps in the next 48 hours. The first complete
  read is silent. You can add a CalDAV server with your username and app
  password, then choose a calendar. A connected Google calendar must belong to
  your account. Meetings must occupy a time slot you organized or accepted.
  CalDAV appointments without participants count only when the server identifies
  you as the calendar owner. Private, tentative and all-day events are excluded. The bot
  never joins a meeting, changes an invitation or sends calendar data to AI.
- **Email** checks for new requests. A compatible Gmail connection must let
  Rakazo identify the exact account, follow changes and read conversations
  including sent mail. A bot with its own address can also review authenticated
  mail on delivery. Mail that starts the bot or a routine takes precedence.
  The review uses limited plain text from new messages. The confirmation shows
  which model and service will receive excerpts. Up to 12 batches a day per
  person and space can incur charges, including reviews that find nothing.
  At the limit, requests wait for the next daily allowance at midnight UTC.
  If Gmail history expires, the bot checks up to 48 hours of recent inbox mail,
  skipping messages from before you enabled it. Expired or answered requests are skipped.
  Open a suggestion to see the sender and subject, then edit and copy a draft.
  Send it yourself in your email app.

The current managed reader uses Composio. Connect the account in **Integrations**.
An account that cannot prove these read capabilities, including an Outlook
connection or a generic MCP tool alone, stays out of the picker. Email needs a
server-side model that can run without tools. If the account, permissions or
model change, remove the source and authorize it again.

## Choose when to check

Open a source and use **Check every** to choose 5 through 1,440 whole minutes.
The default is 15. A longer interval can miss a short deadline. A provider can
require a longer wait. Mail arriving at a bot address needs no interval.

Open an item to recheck the evidence. Snooze it for an hour or dismiss it on all
your devices. A conflict expires when the overlap begins. Mail expires within
48 hours. **Pause** stops checks and alerts. If a model review has already
started, it can still incur a charge and its result is discarded.
**Remove source and suggestions** forgets the source and its private results.

Where phone push is available, **Private phone alerts** are optional. The
suggested window is 09:00 to 19:00 in your account time zone (UTC if unset).
At most one generic alert per hour goes to the account in a space. Tapping it
rechecks the suggestion before showing its details. If another space is active,
switch back to the original space and open the bot profile.

## Deployment

Saving the managed integration credentials again, even with the same key,
requires users to remove and reauthorize the affected sources.

When moving a space to another installation, inbox messages transfer without
review flags. Members must enable sources again. Private suggestions and daily
usage counters stay on the original installation.

Deploy the additive migration and the API and worker together before enabling
sources. The server uses existing encryption, connection, model and job
settings. There is no new provider subscription, meeting recording service or
Pub/Sub setup. During rollback, pause the sources before stopping the new
workers. Keep the updated API available for removal. Resume only after the
workers support private checks again. Existing routines keep their own schedules.
