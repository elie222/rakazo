# Chat apps

Message your bots from Microsoft Teams, Slack, Telegram, WhatsApp, iMessage, SMS, or Feishu/Lark.
Replies return to the same chat app.

**Settings → Messaging** shows the chat apps configured on your server. Self-hosted operators
set them up using the [messaging setup guide](./self-host-integrations.md#messaging-apps).

| Chat app         | Direct messages        | Groups and channels                             |
| ---------------- | ---------------------- | ----------------------------------------------- |
| Microsoft Teams  | Yes                    | Channels and group chats                        |
| Slack            | Yes, after linking DMs | Workspace channels                              |
| Telegram         | Yes                    | Personal group linking; not broadcast channels  |
| iMessage and SMS | Yes                    | iMessage only, when supported by the connection |
| WhatsApp         | Yes                    | Not supported                                   |
| Feishu/Lark      | Yes                    | Not supported                                   |

## Link a bot to a chat app

1. Open **Settings → Messaging**.
2. Choose **Connect** next to the app. With more than one bot, pick the bot it should talk to.
3. Send the code shown from that app within 10 minutes.

From then on, messages you send there go to that bot's chat, and its replies come back to you there.
The conversation is the same one you see in the Rakazo app.

In direct messages, a voice note the chat app delivers as an audio file (Telegram, for example)
is transcribed when a voice provider that supports transcription is connected in **Voice**
settings; without one, the bot receives the audio file.

Large files may take a moment to reach the bot.

To move the app to another bot, choose **Change bot** and send the new code from the same
account; its group chats keep working. A bot answers one chat app at a time. To stop, choose
**Unlink**.

## Microsoft Teams

Install the custom Rakazo Teams app supplied by your server operator in the Microsoft tenant
that owns the bot registration, then open its personal chat. Your Microsoft 365 administrator
may need to upload and allow the app in that tenant's app catalog. A public Teams Store listing
is not required for this installation. Cross-company distribution is not yet verified.

In **Settings → Messaging**, choose **Connect** next to Microsoft Teams and pick your bot. Send
the code to the Rakazo app in a Teams direct message within 10 minutes. Until you link it, an
unlinked personal chat does not answer ordinary messages by default.

Each person links their own Rakazo account and bot for direct messages.

In a channel or group chat, mention the Rakazo app and the answer comes back in the same thread or
chat. One bot, chosen by your server operator, answers in all of them; without one, the app stays
silent there. Mention it again to follow up. Teams only sends other messages when a team or chat
owner has allowed the app to read them, so **Every message** has no effect until then.

The bot uses its memory and notes only when its owner writes from their linked Teams account, and
everyone in the room sees that answer. When it needs its owner's approval, the room is only told
that it is waiting. The owner answers under **Settings → Messaging**: on web or desktop choose
**Requests** next to the room; on a phone open the room and tap **Requests**, which opens the web app.

If installation says **Permissions needed**, ask your administrator to check that the app is
allowed for your account. Developer Portal previews also need **Upload custom apps** enabled in
your effective Teams app setup policy. Policy changes can take a few hours; see the
[Teams setup guide](./self-host-integrations.md#microsoft-teams).

## Slack

Choose **Connect** next to Slack and pick the bot that answers in your Slack workspace (bots from
every space you belong to are listed with their space), then
**Link DMs** so direct messages reach your bot. **Change bot** in the workspace's menu moves it to
another bot. To have one channel answered by a different bot, open that channel's **Settings** and
pick its **Bot**. **Change bot** moves only the channels answering as the workspace's current bot.

The bot uses its memory and notes only for your own messages: the Slack account that connected the
workspace or linked its DMs. It answers anyone else in the workspace, including guests and other
apps, the way it answers a group chat. When a bot answering in a Slack channel needs approval, it
posts a link in the thread where its owner can approve or decline.

A [routine](./routines.md) can also start from a **Slack message**.

## Telegram

Choose **Open Telegram** in **Settings → Messaging** to open the bot directly in one tap, or open
the Telegram bot supplied by your server operator and send the link code.
If your server offers several Telegram bots, each can link to a different Rakazo bot.
For groups, follow the privacy-mode instructions below.

## iMessage, RCS, SMS and WhatsApp

Send the link code to the number supplied by your server operator. When a server configures
[Linq messaging](./linq-messaging.md), Messaging settings offers one-tap links on phones and a QR
code on web and desktop to link iMessage, RCS, SMS or WhatsApp. SMS and WhatsApp are direct-message
only. For iMessage, ask your operator whether the configured connection supports personal group
linking. Some shared numbers require you to message first before the bot can reply.

## Feishu/Lark

Open a direct chat with the Feishu or Lark app supplied by your server operator, then send the
link code. Group chats are not supported.

## Group chats

Personal group linking is available on Telegram and supported iMessage connections. Add the Telegram
bot or iMessage number to a group. The invite appears under **Requests** in
**Settings → Messaging**; choose **Approve** or **Decline**. Approved groups are listed under
**Conversations**, where you can **Leave** one at any time.

You can also answer an invite or a connection request by replying YES or NO to its message, within a
day and before anything else arrives from the line.

On Telegram and supported iMessage groups, linking is personal: each linked member gets
their own invite under **Requests**, and messages from approved linked members reach each approved
member's own bot. On Telegram, members who have not linked only trigger a one-time intro note in
the group. Turn privacy mode off so the bot hears the whole group: in BotFather run `/setprivacy` and
choose **Disable**, or make the bot a group admin. With privacy mode on it only sees messages that
mention it. Telegram broadcast channels are not group chats; posts there never reach your bot.

Slack rooms added through a workspace and Teams rooms are team conversations, the only ones with
per-room settings. Open a conversation's **Settings** to decide how the bot behaves there:

- **Listening**: **Listen** to everything, or **Mentions only**. Either way, the bot answers when
  mentioned directly.
- **Room guidance**: plain-language rules for the room, such as "Engage when someone asks about
  invoices. Ignore small talk."
- **Automated senders**: for each bot or integration that posts in the room, choose **Ignore**,
  **Group updates** into a periodic digest, **Always act**, or **Treat like a person**.
