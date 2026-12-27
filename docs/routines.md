# Routines

A routine is a prompt a bot runs on its own: on a schedule, when something changes, or when another
service calls it.

## Ask for one in chat

The quickest way is to ask:

- "Every weekday at 8am, summarize my inbox."
- "Remind me in 20 minutes to call Dana."
- "Every Monday, check our competitors' pricing pages and tell me what changed."
- "Watch my connected build app for failed builds in the web project and tell me what failed."

The bot creates the routine and reports each run back in the same chat.

## Create or edit one yourself

On web or desktop, click the bot's name at the top of its chat to open the bot panel. In
**Routines**, choose **New routine** if the list is empty, or **+** (labeled **Create routine**) if
it already has routines. To edit a routine, select it from the list.

1. **Name** the routine and write the **Instruction**: what it should do each time it runs.
2. Under **When to run**, choose **Add trigger**.
3. Choose **Save**.

Under **Advanced** you can give a routine its own **Model** and **Thinking** level, for example a
cheaper model for a simple daily check, or turn on **Remember reported and skipped items** to track
items over the past 30 days and avoid repeating them.

### Where replies go

Results stay in Rakazo. New routines also send the final reply to your linked messaging app
when a schedule, a change watch or **Run now** starts the run in your bot chat. A silent run
sends nothing. Group conversations and incoming events stay in their original context.

Ask the bot to keep a routine’s replies in Rakazo or to send them to your linked app again.
You can also change **Also send replies to Telegram** in the editor (under **Advanced** on web
and desktop). The label names your linked app. Existing routines start with this off.

## Triggers

### On a schedule

Every hour, every day, weekdays, every week, every month, or a custom interval. **Advanced...**
accepts a cron expression. Times use your timezone, set in **Settings → General**.

### When something changes

The bot checks something at a set interval (**Check every**, from 5 minutes to a day) and runs only
when it changed. **What to watch** can be files or folders on the computer, a command's output, or a
tool from a connected app. A tool's arguments can hold a date that moves with the calendar: ask the
bot to watch, say, what is due before `{{today+2d}}`. Turn on **Post "No changes" in chat** if you want a note every time. A
watch can't be combined with a schedule.

For a connected MCP app that offers events, tell the bot which app and change to watch. The bot can
look up which events and filters the app offers, then create or update the watch in chat. Rakazo
checks for new events at the selected interval.

### Webhook

Gives you a URL and key. Any service that can send a POST request can start the routine.
A service that signs its requests with `webhook-id`, `webhook-timestamp` and `webhook-signature`
headers can use the key as its signing secret, so the key is never sent.

### Git event

Gives you a URL to add as a GitHub webhook, so pushes, issues and pull requests can start the
routine.

### Email

Runs when mail arrives at the bot's own address, such as `scout@bots.example.com`. The first
time, pick the part before the @; it stays the bot's for good. Forward or CC mail to it, by hand
or with a mailbox rule, and the routine runs with that email. A rule has to forward, not redirect:
redirected mail keeps its original sender and recipients, so it never names the bot. Choose who can start it: **Only me**, or **Anyone at** your own
email domain. Mail from anyone else, and mail sent BCC, starts nothing, but the bot keeps every
email in its inbox either way. If mail from your own address can't be verified, the chat says so;
your email provider then needs DKIM signing turned on for your domain. Appears only when your
server [receives email](./self-host-inbound-email.md).

### Slack message

Runs when the bot receives a message in Slack. Needs [Slack connected](./messaging-apps.md).

### Only some events

A webhook, Git event, email or chat message trigger starts the routine on every event it receives.
To start it only on some, fill in **Only when it contains** on that trigger's card with words or
phrases separated by commas, or tell the bot, for example "only when the email mentions an
invoice". Each trigger keeps its own words: a routine that starts on email and on a webhook can
narrow one and not the other. An event that contains none of its trigger's words starts nothing and
uses no model: a webhook or Git delivery is answered as received and ignored, mail is still kept in
the bot's inbox, and a chat message gets the bot's usual reply. Capitals don't matter. Git filters
read the signed payload. Removing a trigger removes its words.

When words can't express the choice, fill in **Only when it fits this description**, such as "a
customer complaint", or tell the bot. It works on webhooks, email, chat messages, Space events,
connected-app events and change triggers that can be narrowed (below). Schedules, Git events and
GitHub as a connected app take no description. Each event that passes the trigger's words and fields
is then checked against the description with one small model call before anything starts. An event
that does not fit starts nothing: a chat message gets the bot's usual reply, and a change is recorded
as checked. An email is judged by its sender, recipients, date, subject, text and the name, type and
size of its attachments. All routines of an event start together, so when one of them has a
description, the others wait for its check too. One turned off while its event is being checked does
not start, and one whose description is edited meanwhile goes by the new description.

The check uses the bot's model, or the one set with `TEAM_CHAT_JUDGE_PROVIDER` and
`TEAM_CHAT_JUDGE_MODEL`. Each event costs one small model call per described routine. The check has 20
seconds, but only 4 for a webhook, whose sender is waiting and may otherwise give up and send it
again. Nobody waits for the check of a Space event, such as a saved record, or of a connected-app
event. If Rakazo stops during a check, the event is checked again afterwards. Only an event that
clearly does not fit is turned down: if the check fails, runs out of time or cannot tell, the
routine runs. After a check with no answer, the run is asked to judge the event itself and to tell
you that the check failed. If that happens often, set a faster model for the check.

A trigger can also ask for fields: tell the bot, for example "only Git events for pull request 7
whose CI failed" or "only webhooks whose `data.object.status` is `past_due`". Every field named
must match one of its values, whatever its capitals. A field that says who or where (a sender, a
channel, a repository, a branch, a Git action or result) must be the whole value, so `bob`
never matches `bobby`; an email sender is a whole address or a whole domain. Other text matches
when it contains a value, and a number or yes/no when it equals one. The card lists these
conditions, and each can be removed there.

| Trigger                | Fields                                                                                                                                                                                                                                                                           |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Email                  | `from` (address or domain), `subject`, `reply`, `authenticated`, `attachments` (yes or no)                                                                                                                                                                                       |
| Chat message           | `from` (sender ID), `channel`                                                                                                                                                                                                                                                    |
| Git event              | `event` (payload kind such as `workflow_run` or `pull_request`), `action`, `repository` (`owner/name`), `pull_request` (number), `from` (login), `branch`, `workflow` (name or path), `trigger` (workflow trigger such as `push`), `result` (CI conclusion, or a status's state) |
| Webhook                | Any body key by dotted path, such as `data.object.status` or `labels.0.name`; a form's keys                                                                                                                                                                                      |
| When something changes | Any field of a changed item or connected-app event by dotted path                                                                                                                                                                                                                |

A change trigger can be narrowed when it compares items one by one (a tool or command with
tracked fields) or when it waits for a connected-app event. It then runs only when a new or updated
item, or a new event, matches; a removed item never does. When no word or field matches, no model is used:
the check is recorded with what it saw and moves past that change, so it is not judged again. The
first check only records what is there. A connected-app event's own arguments, offered when the
app declares them, still narrow what the app sends; words and fields narrow what arrives. If there are too many items to compare or an app reports missed events, a filtered watch
runs only on items or events it can confirm match.

> [!NOTE]
> A routine run started by a webhook, an email or a Slack message follows your
> [approval](./approvals.md) mode and Always allow list. Since outside text could steer it, tools
> that change something are checked even if they never ask in your own chats. Nobody may be
> watching, so an approval card it posts expires after 30 minutes by default and the action isn't done.
> `UNATTENDED_APPROVAL_EXPIRE_AFTER_MS` changes that window. Always allow on a
> tool such as shell or the browser lets outside text use it freely.

## Test, pause and review

- **Run now** runs a saved routine now. Pressing it again while that run is working returns to the
  same run, unless you changed the routine's instructions or its own model.
- Turn off **Active** to pause a routine without deleting it.
- **Run history** shows each past run and its result.
- A running routine shows **Running** in the list, with **Stop**.

A recurring timer skips new runs while an earlier run from that timer is still active. If it is
waiting for your input, answer in the chat where the question appeared to continue that run.

## On mobile

The mobile app lists a bot's routines from its profile. Tap **+** to create one. Tapping a routine
shows its instruction, schedule, next run and run history, with a switch to pause it and a button to
test it; **Edit routine** changes its name, instruction and schedules, or deletes it. Webhook, Git event, Slack
message and change triggers, and a routine's own model, are set up in chat or the web or desktop
app; mobile shows them and keeps them as they are.
