# Import an OpenClaw, Hermes, Grok Bot, ChatGPT or Rakazo agent

Moving from OpenClaw, Hermes Agent, Grok Bot or another assistant such as ChatGPT or Claude? Rakazo
can turn it into a new bot, with its instructions, memory and skills, next to the bots you already
have.

Open **Settings → General** and choose **Import an agent**, then pick where the agent comes from.
Your first bot's opening question also offers **Move from another assistant**, which opens it.
Import is available in the web app, the desktop app, and for Grok Bot `.zip` exports on iOS and Android.

## From OpenClaw or Hermes

Pick **OpenClaw** or **Hermes**, then choose either:

- **Choose folder**: the agent's home folder, such as `~/.openclaw` or `~/.hermes`.
- **Choose backup**: a `.zip` or `.tar.gz` backup of that folder.

The folder or backup is read on your device. Only the files the import uses are sent, and
`.env` and `auth.json` are read only if you tick **Include API keys**.

## From Grok Bot

Grok Bot has no export button, so one Bot writes down every Bot's setup:

1. Pick **Grok Bot**, choose **Copy prompt** and send it to any Bot in Grok Bot. It asks the Bot to
   list your Bots, ask the others for their memory, and write each one's instructions, memory,
   skills, routines and connected apps as a `grok-bot-export` JSON file, all in one `.zip`,
   without changing anything or including passwords or keys.
2. Choose **Choose file** for the `.zip` or the files it made, or paste its whole reply and choose
   **Continue**. A Bot that split its export into several parts: choose or paste all of them
   together.
3. Every Bot in the export is ticked. Untick any you don't want and choose **Import**. Each one
   comes over with what its review would tick by default. Open a Bot with its arrow to review
   and change its choices before it is imported, including opting into any workspace text files
   from the archive (workspace files start unticked, and credentials are never imported as
   workspace files). Explicit groups in the export are listed below the Bots and restored with
   the members you import (a group needs at least 2 imported bots). If some Bots or groups can't
   be imported, the others still are, and the list says why for each one left.

Exports written for Hermes Agent's or OpenMausBot's Grok Bot importers use the same format and
import here too.

Routines come over paused, on the matching trigger:

| Grok Bot trigger                   | Becomes                                                             |
| ---------------------------------- | ------------------------------------------------------------------- |
| Schedule                           | The same schedule                                                   |
| Webhook, Linear, Sentry, PagerDuty | A webhook trigger                                                   |
| GitHub                             | A Git event trigger                                                 |
| Slack                              | A Slack message trigger, when this server has Slack                 |
| Email                              | An email trigger for mail from you, when this server receives email |

Turn each one off in Grok Bot before you turn it on here, so it doesn't run twice. Point a
webhook or Git routine's source at the address its trigger shows here. Give the bot an email
address before an email routine can run, and connect it to Slack before a Slack routine can. An
event routine's prompt starts with its original trigger and details, such as the channel or
repository, so the bot knows what it was for.

Routines whose schedule could not be read, or whose event this server does not receive, are
handed to the new bot: its chat opens with them, with their trigger and full instruction, along
with the apps to connect again. Tell the bot which ones to set up; nothing runs until you do, and
nothing is added to its memory for them. Connected apps with a remote MCP address become MCP
servers you sign in to again. Chats, files on the
Bot's computer and sign-ins stay in Grok Bot.

## From Rakazo

A bot's **Export** saves its setup as a file, for instance to bring it over from another Rakazo
server or account. To save several bots at once, open the space's settings and choose **Export**
next to **Bots**: tick the bots, or a group to tick all of its bots, and you get one `.zip` with
each bot's export file in it. A bot that is too large for Import an agent to take, or that cannot
be exported, is named instead and nothing downloads.

1. Pick **Rakazo** and choose **Choose bot exports** for one or more export files (up to 16 MiB each)
   or `.zip` files of them. Each export in a `.zip` is its own bot. Other files in it are skipped,
   except a file named like an export (`…-export.json`) that is too large or cannot be read, which
   is listed with why. One import takes up to 100 bots and about 4 million characters, so for a
   large `.zip` untick some bots and import the rest after.
2. One export opens its review. Several are listed, all ticked, as for Grok Bot: choose
   **Import**, or open one with its arrow to review it first. A chosen file that holds no export
   is listed with why, and the others still import. The list stays open until every bot in it
   is imported or you choose **Done**.

The new bot is created in the space you have open, with the exported bot's name, description,
instructions, color and avatar style, its memory, and its routines, paused. The files on the
bot's computer and its chat history are read on your device but never sent, and **Not
imported** lists them.

An export holds no skills, model settings, routine end dates or event triggers, so:

- A routine with a schedule arrives paused with that schedule, without any event it also ran on.
- A routine that only runs on an event has no schedule to import, so it goes to the new bot's
  chat, as for Grok Bot.
- A routine that runs once keeps no run time, so it goes to the chat to be set again.
- Give any routine its end date again after the import.

## From another assistant

For ChatGPT, Claude, Gemini or any other assistant:

1. Pick **Another assistant**, choose **Copy prompt** and send the prompt to your old assistant. It asks it to write down its
   name, instructions, what it remembers about you, and the procedures it follows.
2. Paste its reply and choose **Continue**, or choose **Choose file** if it gave you a `.md` file.

## Choose what comes along

Before anything is created, you name the bot and see what the import found, one row per kind of
item. Everything is ticked to start with; open a row to read its items and untick what you do
not want:

| Item                                         | Becomes                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------ |
| Instructions (`SOUL.md`, `AGENTS.md`, …)     | The new bot's instructions                                               |
| Memory (`MEMORY.md`, `USER.md`, daily notes) | The bot's memory, or memory shared by all your bots                      |
| Skills                                       | Skills in the library all your bots share                                |
| Model                                        | The bot's model, when you have that provider connected or import its key |
| MCP servers                                  | MCP servers the bot asks before using                                    |
| Scheduled jobs, Grok Bot and Rakazo routines | Routines, paused until you turn them on                                  |
| Workspace files (Grok Bot)                   | Files in the new bot's own workspace, only when you tick them            |
| API keys                                     | Model connections, only when you tick **Include API keys**               |

Routines arrive paused, and the bot asks before it uses an MCP server. A skill that carries
code or files, untouched defaults the old agent wrote, and text that looks like it contains a key
start unticked. **Not
imported** lists what was left out and why, such as files only the old runtime uses.

## After the import

The new bot opens with a checklist of anything that still needs you, such as a credential an MCP
server needs or a paused routine. Each item links to where you finish it. Your other bots,
including Chief, are not changed.
