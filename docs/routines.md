# Routines

A routine is a prompt a bot runs on its own: on a schedule, when something changes, or when another
service calls it.

## Ask for one in chat

The quickest way is to ask:

- "Every weekday at 8am, summarize my inbox."
- "Remind me in 20 minutes to call Dana."
- "Every Monday, check our competitors' pricing pages and tell me what changed."

The bot creates the routine and reports each run back in the same chat.

To start an existing routine on an event instead of its schedule, ask for that ("run the deploy
summary when its webhook fires, not every morning"). The bot keeps the routine's instruction, model
and settings and removes the schedule in the same change, so it never runs both ways.

## Create or edit one yourself

On web or desktop, click the bot's name at the top of its chat to open the bot panel. In
**Routines**, choose **New routine** if the list is empty, or **+** (labeled **Create routine**) if
it already has routines. To edit a routine, select it from the list.

1. **Name** the routine and write the **Instruction**: what it should do each time it runs.
2. Under **When to run**, choose **Add trigger**.
3. Choose **Save**.

Under **Advanced** you can give a routine its own **Model** and **Thinking** level, for example a
cheaper model for a simple daily check.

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
the bot's inbox, and a chat message gets the bot's usual reply. Capitals don't matter. A Git event
is matched on its name, such as `pull_request`, and on its payload. Removing a trigger removes its
words.

A trigger can also ask for fields: tell the bot, for example "only Git events for pull request 7
whose CI failed" or "only webhooks whose `data.object.status` is `past_due`". Every field named
must match one of its values, whatever its capitals. A field that says who or where (a sender, a
channel, a repository, a branch, a Git event, action or result) must be the whole value, so `bob`
never matches `bobby`; an email sender is a whole address or a whole domain. Other text matches
when it contains a value, and a number or yes/no when it equals one. The card lists these
conditions, and each can be removed there.

| Trigger                | Fields                                                                                                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Email                  | `from` (address or domain), `subject`, `reply`, `authenticated`, `attachments` (yes or no)                                                       |
| Chat message           | `from` (sender ID), `channel`                                                                                                                    |
| Git event              | `event`, `action`, `repository` (`owner/name`), `pull_request` (number), `from` (login), `branch`, `result` (CI conclusion, or a status's state) |
| Webhook                | Any body key by dotted path, such as `data.object.status` or `labels.0.name`; a form's keys; `headers.<name>` for a request header               |
| When something changes | Any field of a changed item or connected-app event by dotted path                                                                                |

A change trigger can be narrowed when it compares items one by one (a tool or command with
tracked fields) or when it waits for a connected-app event. It then runs only when a new or updated
item, or a new event, matches; a removed item never does. When nothing matches, no model is used:
the check is recorded with what it saw and moves past that change, so it is not judged again. The
first check only records what is there. A connected-app event's own arguments, offered when the
app declares them, still narrow what the app sends; words and fields narrow what arrives. With more
items than a watch keeps track of, any change runs the routine.

### Which apps start a routine

| App                              | How it starts a routine                                   | Fields to narrow it by                                                                                            |
| -------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| GitHub                           | Git event trigger                                         | See Git event above                                                                                               |
| Slack, Teams and other chat apps | Chat message trigger                                      | `from`, `channel`, words                                                                                          |
| Email to the bot                 | Email trigger                                             | See Email above                                                                                                   |
| Gmail and other connected apps   | A change trigger on a connected app's tool, or its events | The item's or event's fields, such as `from` or `subject`; the account is the connected one                       |
| Linear                           | Webhook (issue events)                                    | `data.team.name`, `data.project.name`, `data.title`, `data.state.name`, `data.cycle.number`, `data.assignee.name` |
| Sentry                           | Webhook (issue events)                                    | `data.issue.project.slug`, `data.issue.title`, `data.issue.status`                                                |
| PagerDuty                        | Webhook (V3 subscription)                                 | `event.data.service.summary`, `event.data.title`, `event.data.status`                                             |

Linear, Sentry and PagerDuty have no app of their own here: point their webhook at the routine's
webhook URL. A Teams message narrowed by team, a Slack emoji reaction, and an instant Gmail
notification are not triggers here.

## Test, pause and review

- **Test run** runs a saved routine now.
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
