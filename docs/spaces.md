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

To restrict new space access to organization members, turn off **Allow new guests** in
**Settings → Organization → Policies**. This applies to existing invite links too. Guests
keep the spaces they already joined. Owners and admins can find each **Guest** in
**Organization → Members** and remove them from all of the organization's spaces at once.

Sharing is per space, not per bot: you can't share one bot and keep the others private. To give
someone just one bot, create a [new space](#create-a-space), set the bot up there, and invite only
them. The bot can't message your other bots, and they can't message it (with the chat-app exception
described [above](#what-stays-inside-a-space)). **Duplicate** makes its copy in the same space, so
set the new bot up again there.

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

### Private per-member chats

A bot in a shared space can keep a separate private chat for each member instead of one shared
thread. Open the bot's settings and set **Conversations → Private per member**. Each member gets
their own chat, memory and computer with the bot, and can reach it from their own chat apps. When
a bot learns something useful for the whole team in a private chat, it can suggest it as team
know-how, which the bot's creator or a space owner approves before it reaches every member's chat.

### Manage a bot for organization members

An organization owner or admin who owns the space can distribute a bot from its **Share** settings
on web, desktop or mobile. Use a dedicated space if colleagues should only see this bot. Adding a
person gives them access to the space's other shared content too.

1. Set **Conversations** to **Private per member**. The bot's creator and space owner manage its
   settings. Each colleague starts a separate chat with the same bot.
2. Under **Who can use**, keep **Everyone in Space** or choose **Selected people**. To limit access,
   first remove the bot from group chats and give it its own computer.
3. Choose **Organization members → Add to Space** and confirm the person's email and space. The
   picker appears when eligible colleagues are outside the space. For someone already in the space,
   use **Add person** under **Selected people**.

Remove a selected person to revoke their bot access. They remain in the space until removed from
its member list. Switching to shared conversations keeps earlier private chats private. In shared
mode, **Can use** allows chatting and **Can edit** also allows changing settings. Only the bot
creator or space owner can change sharing or conversation mode.

### Share a dedicated space with the organization

Create a separate space for the team. Set each managed bot to **Private per member** and
**Everyone in Space**. In the space’s **Settings → Members**, turn on **Automatically add
organization members** and confirm the space and organization. Only an organization owner or
admin who also owns the space can do this. The default space is excluded.

All active full members join immediately. New members join when they accept an organization
invitation, including guests who become full members. Check existing shared chats, files and
signed-in browser sessions first. Existing roles, guest access, private chats and bot restrictions
stay unchanged. No other space is shared.

A paused space skips new members. Resuming it does not change access. Add anyone who missed
the rollout individually in **Members**. Turning sharing off and back on adds all eligible
members again, including people who left or were removed.

Space owners can stop future additions even after losing their organization admin role.
To revoke access, remove someone from **Members**.
Leaving or removal sticks until someone adds them again, they rejoin the organization, or you
turn the switch off and back on. Removing someone from the organization removes their space access.
If adding everyone would exceed a member’s space limit, the change fails as a whole.

### Leaving

The owner can remove people, and anyone else can **Leave**. What a person who leaves made in the
space, such as bots, chats and routines, passes to the owner, with routines paused. Their runs
there stop, a screen they were controlling is freed, and their own credentials for that space are
deleted. A transferred tool watch stays paused until its new owner chooses a different tool
or replaces the trigger. To use the same tool name, create a new watch with your own account.
Tools they had made available in their other spaces move to one of those spaces.

If the owner deletes their account, spaces in their own organization are deleted with it. A space
in a team organization that carries on passes to its longest-standing full member instead.

## Customize one space

Right-click a space in the sidebar and choose **Settings**, or open **Settings → General** and choose
**Manage** next to the space.

There you can rename the space, or give it its own **Models**, **Voice**, **Approvals** or **Vault**
with **Customize**. **Use defaults** goes back to your account settings.

Space owners can also lock one model for every bot in the space, stop members from creating bots,
and limit which apps, MCP servers and capabilities the space may use. Under **Bots → Export** (web
and desktop), you can export selected bots or whole groups as a `.zip` archive to restore later
through [Import an agent](./import-an-agent.md#from-rakazo).

**Delete space** removes the space and its bots. This can't be undone.
