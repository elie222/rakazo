# Spaces

A space is a separate workspace with its own bots, chats, memory and computer, such as one for work
and one for home.

## Create a space

On web and desktop, choose **Create** (the **+** at the top of the sidebar), then
**New private space**. You switch to it from the sidebar.

On iOS and Android, tap **Create** (the **+** at the top of the chat list), then
**New private space**. Enter a name and tap **Create space**.

Each space has its own bots, groups and sections. Most people only need one. Add a space when
work must stay apart: a client, a side project, or personal life.

## What stays inside a space

Nothing crosses between spaces unless you allow it:

- Chats, files and [memory](./memory.md).
- The Team Computer and every bot's [computer](./computer.md).
- [App connections](./integrations.md).
- [Saved credentials](./bot-secrets.md), when the space keeps its own.
- Skills a bot saves.

A bot messages your other bots only inside its own space. **Allow cross-space bot communication**
in a bot's settings only affects bots linked to [chat apps](./messaging-apps.md); see
[Bots asking other bots](./groups.md#bots-asking-other-bots).

## What follows you everywhere

Your account settings apply in every space: [models](./models.md), [voice](./voice-and-calls.md),
[approvals](./approvals.md) and your credentials vault. Skills, MCP servers and plugins you add are
available in all your spaces too, unless you narrow them with **Available in**.

## Share a space

Open the space's **Settings** and choose **Invite** next to **Members**. People in your
[organization](./account.md#organizations) are listed there to add at once. For anyone else,
choose **Invite by email** or **Copy invite link**. A link works once and expires after 7 days. To
stop links you sent but nobody has used, choose **⋯** next to **Invite**, then
**Cancel open invites** (on iOS and Android it is a row under the members list).

Someone outside your organization sees what sharing means and chooses **Join**. They join that
space only: it shows up in their space list next to their own spaces, and your other spaces stay
private. They don't join your organization or take a seat. Its [audit log](./self-host-audit-log.md) records what
they do in the space, but never names their own vault items.

By default, everyone in a space sees every bot in it. To limit one bot to only chosen people, open
its panel, expand **Settings**, and choose **Change** under **Sharing**.

- Only the bot's creator and the space's owners can change who it is shared with, and they always
  keep access to it.
- A bot shared with chosen people uses its own computer rather than the shared Team Computer, so
  its files stay separate. Saving moves it to its own computer automatically if needed.
- People who are not chosen do not see the bot, its files, its routines, its tickets, or groups
  that include it, and any routines or active runs they had on it stop when access is removed.
- **Duplicate** and bots spawned by a restricted bot inherit its sharing list. Bots can work
  together in groups or message each other only when they share the same audience.

### What everyone shares

- **Bots, chats, memory and routines.** Everyone sees and can change them, including chats that come
  in through a chat app a member linked.
- **The computer and its browser.** A shared space has one Team Computer. A site someone signs in to
  there stays signed in for everyone, and the computer says so while you control it and on login
  requests. One person drives the screen at a time; everyone else watches until they're done.
- **Taught skills.** Everyone can use a skill someone taught, but only the person who taught it sees
  the recording of what they typed.

### What stays each person's own

Each person keeps their own models, connected accounts, MCP servers, skills, vault and approval
rules, and pays for their own runs. A bot uses the accounts of whoever messaged it, and only that
person answers the questions it asks them. A routine runs with its owner's accounts; editing
someone's routine makes it yours. A bot only offers to call the person who made it.

### Leaving

The owner can remove people, and anyone else can **Leave**. What a person who leaves made in the
space, such as bots, chats and routines, passes to the owner, with routines paused. Their runs
there stop, a screen they were controlling is freed, and their own credentials for that space are
deleted. Tools they had made available in their other spaces move to one of those spaces.

If the owner deletes their account, spaces in their own organization are deleted with it. A space
in a team organization that carries on passes to its longest-standing full member instead.

## Customize one space

Right-click a space in the sidebar and choose **Settings**, or open **Settings → General** and choose
**Manage** next to the space.

There you can rename the space, or give it its own **Models**, **Voice**, **Approvals** or **Vault**
with **Customize**. **Use defaults** goes back to your account settings.

**Delete space** removes the space and its bots. This can't be undone.
