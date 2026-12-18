# Bots and chats

Each bot is a teammate with one continuous chat, its own instructions and memory, and a computer to
work on.

## Create a bot

Your first bot is created for you when you sign up. To add another, choose **Create** (the **+** at
the top of the sidebar), then **New bot**. Give it a name and choose **Create**.

Then tell it its job in the chat, in plain words. It asks for anything else it needs, such as a
sign-in or an app to connect.

> [!TIP]
> One bot per job works best: an inbox bot, a research bot, a bot for one client. Each keeps its own
> history and memory, so it gets better at that job over time.

### Start from a template

**Bot templates** are ready-made bots for common jobs: a morning briefing, inbox triage, pull
request reviews, and a weekly digest of topics you follow. Open **Bot templates** from the account
menu or **Skills**. Each template shows an example of what the bot sends and everything it adds before you
choose **Create bot**.

A template adds the bot's instructions, a skill to your library, and a routine that stays paused
until you turn it on. Nothing is connected for you: the new chat asks for the apps the bot works
with, and it still works without them where it can. Creating the same template again opens the bot
you already made.

### Share a bot as a template

On a server with admins, the person who made a bot can choose **Share as template** in the bot's
menu. Add a one-line summary, then **Send for review**. Sharing includes the bot's name,
description and instructions, its scheduled routines and the skills they mention. It never includes chats, memory, files, connections, keys or
approvals. A bot whose text holds keys, secrets, email addresses or home folder paths cannot be
sent; an admin still reads everything else before approving, so leave other private details out.

Once an admin approves it under **Admin** > **Shared bots**, it shows for everyone on the server in
**Bot templates** under **Shared on this server**. Send it again after a change and
the listed version stays until the new one is approved. **Stop sharing** takes it down, and archiving
the bot hides it until you restore the bot; bots people already made from it stay.

## Talk to it

Type in the composer and press Enter. You can keep chatting while a bot works, and **Stop** ends
the current run.

- **Attach file** adds files and images. If the bot's model can't read images, you can still
  send the picture as a file for the bot to work with.
- Type **@** to mention another bot, a group, a routine or a connected app.
- Type **/** at the start of a message to use a [skill](./skills.md).
- Hover a message to **React**, **Reply**, **Copy**, or **Pin** (up to 20 pinned messages per chat,
  accessible from the chat header). Select text in a reply to quote just that part; you can quote
  several passages in one reply. On an image message, you can skip the image in future model turns
  while keeping it visible in chat.
- Hold the microphone to talk instead of typing. See [Voice and calls](./voice-and-calls.md).

Bots reply with formatted text, tables, charts, files and [pages](./pages.md). Files they send open
in a preview and can be downloaded. Every file a bot has sent is also listed under **Artifacts** in
the account menu. Bots can find files you sent them long ago, so "the lease I sent you" works
without sending it again.

For shopping questions, bots can show up to ten products in the chat, each with at least one photo
and with prices, ratings, stores and links when available. Products appear as cards that scroll
sideways, and if a product's photos fail to load, its card shows the store's letter instead. On the
web, you can flip through up to five photos on each card. The mobile app shows the first photo that
loads. Photos follow **Load web images automatically**: while it is off, cards show the store's
letter and a **Show photos** button loads the photos that are waiting.

### Share a file

Open a file under **Artifacts**, choose **Share**, set it to **Anyone with the link** and
**Copy link**. Anyone with the link can download the newest version of the file without signing in;
it always downloads, and never opens in the app. Set it back to **Only this space** to turn the
link off. On mobile, use the link button on the file.

A bot can make the same link for a file in the space, and turn it off again, so it can post the
link in chat or a linked chat app. In **Ask** mode it asks first, like any action that sends
something out (see [Approvals](./approvals.md)). Deleting a file, or its space or account, ends its link.

Bots can also open files that other bots or people put in the space: they list them and copy one to
their own computer, which is how bots pass files to each other. They see the same files the
**Artifacts** list shows, and never in a chat app conversation with someone outside the space.

When something is left open until a known time ("I'll send the contract on Friday"), the bot may
set itself a follow-up for then. It stays quiet if the item is already done.

When a bot needs something from you, it posts a card in the chat: a question, an
[approval](./approvals.md), or a request to take over its screen. Cards never block the chat; you
can answer later.

## Bot settings

On web and desktop, click the bot's name at the top of the chat to open its settings. On mobile,
tap the bot's name to open its profile, then tap **Edit** to open **Chat settings**.

- **Name** and avatar: pick a shape and color, or upload an image.
- **Notifications**: **When it finishes or needs input**.
- **Open work**: the to-do list the bot keeps for itself. You can add, complete or remove items.
- **Memory**: what the bot has written down. See [Memory](./memory.md).

Under **Advanced**:

- **Model** and **Thinking**: override the [model](./models.md) for this bot.
- **Computer**: **Team** or **Private**. See [The bot's computer](./computer.md).
- **Voice**: **Read replies aloud** and the bot's voice.
- **Permissions**: **Allow cross-space bot communication** (for bots linked to chat apps only) and
  [**Manage other bots**](./fleet-management.md).
- **Instructions**: the bot's standing instructions. You can also ask the bot in chat to change
  them, or its name, model, thinking, voice and read-aloud; instruction and setting changes
  show **Undo** in the chat. Memory scope stays in Settings, since shared memory changes what the bot can read.
  **Instruction history** lets you restore an earlier version.
- **How other bots see it**: a short description other bots read when deciding whom to ask.
- **Tools**: **Disable a tool** the bot should never use.
- **Reply in short texts** (with the **Short texts** lab enabled): the bot replies in brief
  text-message bubbles and places long deliverables on a saved page with a short summary in chat.
- **Export** downloads the bot's setup as a file, which [Import an agent](./import-an-agent.md#from-rakazo)
  can read; a space's settings export several bots as one `.zip`. **Clear conversation** empties
  the chat.

## Organize the sidebar

Right-click a bot in the sidebar to **Pin** it, **Move to** a section, **Mark as Unread**,
**Duplicate**, **Archive** or **Delete** it. Archived bots can be restored later. **Export chat**
downloads a bot or group conversation as a Markdown file (from the sidebar menu on web and desktop,
or from the bot profile and group settings on mobile).

## Find things

- **Search** in the sidebar searches bots and conversations. Press Cmd+K (Ctrl+K on Windows and
  Linux) to jump to any bot.
- **Activity** in the sidebar lists every run, with search by bot name and filters for status
  and date. Use it to find a run that failed or is waiting on you.
- **Artifacts** in the account menu lists every file bots have made, with search and a date filter.
