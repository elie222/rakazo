# The bot's computer

Every bot has a real computer with a browser, a terminal, files and a desktop, so it can do work
that needs more than a chat.

## Watch it work

On web and desktop, select the bot's name at the top of its chat and find **Computer** in the bot
panel. The preview shows the running screen beside the chat. Choose **Open** on the preview for a
full-window view, or **Wake** if the computer is asleep. The computer also starts when the bot needs
it and goes to sleep when idle. In the full-window view, choose **Save screenshot** to download a
picture of what the screen shows right now, such as a code or an error you want to keep.
In a direct chat, choose **Show chat** there to keep the chat open beside the screen, and **Hide
chat** to give the screen the whole window again. The chat is hidden while you record a task.

On mobile, tap the bot's name at the top of its chat to open its profile, then tap **Computer**.

## Take control

Choose **Take control** to use the screen yourself, for example to sign in to a site. The header
shows **You have control** until you choose **Release control** (**Release** on mobile). You can
copy and paste text to and from the remote desktop directly in the built-in viewer.

When the bot hits something only you can do, such as a CAPTCHA or a code texted to your phone, it
asks you to take over. The header shows **Needs you**. Do the step, then choose **I’m done**, or
**Skip** to let the bot carry on without it.

> [!TIP]
> Want the bot to sign in by itself next time? Ask it to save the login. See
> [Reusable credentials](./bot-secrets.md).

## Team or Private

In the bot's settings under **Advanced**, **Computer** is **Team** or **Private**.

- **Team** (the default): bots in the [space](./spaces.md) share one Team Computer, with the same
  files and installed tools. Each bot gets its own screen and browser, and sites you sign in to are
  carried over to the other bots.
- **Private**: the bot gets a computer of its own. Use it when files or sign-ins must not be shared
  with other bots.

## Disposable dev sandboxes

A bot can have a working Team Computer even when it cannot create a disposable Linux sandbox.
Boat supports disposable sandboxes. The default self-hosted Docker provider does not.
Ask the bot to look up the exact tool name `sandbox` in your own chat. If the server has no
compatible connection, see [Computer providers](./self-host-sandbox-providers.md).
Pairing your Mac does not enable dev sandboxes.

## Run computers on your own Boat account

If you have a [Boat](https://boat.dev) account, your Team Computers can run there instead of on the
machines Rakazo provides. Boat bills you for the time they run, and that time doesn't count against
your Rakazo computer allowance.

1. Open **Settings → Computers**.
2. Under **Cloud computer → Provider**, choose **Boat**, then **Sign in to Boat** if offered.
3. On Boat, check what Rakazo asks for and choose **Allow**.

Each Team Computer moves to your Boat account the next time it starts, with its files. Private
Computers stay on Rakazo's machines. The computers appear in your Boat account like any other
sandbox. Rakazo can delete only the ones it created.

To stop, choose **Disconnect** under **Cloud computer**. Rakazo signs out of Boat straight away,
and your computers run on Rakazo's machines again the next time they start. If Boat ends the
sign-in, Settings shows **Sign in to Boat again**.

On a self-hosted server, the operator must enable provider settings and configure sign-in first.
If you only see controls for your own device, the server may manage the provider centrally. See
[Computer providers](./self-host-sandbox-providers.md#signing-in-instead-of-pasting-keys).

## Files

Bots save their work on the computer and send you the results as files in the chat. Every file a bot
has sent is also under **Artifacts** in the account menu.

Ask a bot to attach a screenshot of its own graphical computer to a Rakazo chat, or include the
request in a routine. The bot takes a fresh screenshot when it calls `attach_file` with
`screenshot: true`. The image appears as an ordinary attachment on web, desktop, and mobile,
subject to the same access, approvals, and size limits. Anyone who can access the attachment can
see everything visible in the screenshot, including sensitive information on the screen.
If a run starts from an outside request or reads outside content, sharing a screenshot goes
through approval and is blocked in Never ask mode.

To have a bot react to files changing, use a [routine](./routines.md) that watches a folder.

## Fix a computer

On web and desktop, open the bot's computer. If the screen cannot connect, try **Reconnect**. If the computer failed to start, try
**Restart computer**.
If a repair is available, its button appears with the error.

On mobile, open the bot's profile and choose **Edit**, then **Advanced**. A repair action appears
when the computer is in an error state.

**Restore last save** puts the computer back to its last saved workspace, rebuilding its system
where it can. Unsaved work is lost.

**Erase computer**, in the computer's actions menu on web and desktop, permanently deletes everything
on the computer, including website sign-ins, for every bot that uses it, and starts it empty. Chats
stay, and only a space owner can erase a Team Computer.

## Use your own computer

In the [desktop app](./desktop-app.md), bots can also run commands and use apps on the computer the
app is installed on. Turn on **Let bots use this computer** in **Settings → Computers** under
**Your devices**. This works with Rakazo Cloud, an HTTPS server you connect to, and a
loopback server. If you run Rakazo locally, choose **Sandbox** in **Computer Access…** in the
app menu first. Pairing then leaves each bot’s Private or Team computer in place.
Using apps on screen works on Mac and Windows; on a Mac, allow Rakazo under **Accessibility** and
**Screen Recording** in System Settings.
Bots can use the Mac's Calendar without this; see
[Use your Mac's calendar](./integrations.md#use-your-macs-calendar).

In every [approval mode](./approvals.md), a bot asks before it first uses each app in a space, and
on a connected server before its first command there too, unless a Block rule refuses it. **Allow
in this space** covers the rest of that space, in any chat. Bots use your apps only in chats you
start with your own bots, never from routines or other people's messages.

> [!WARNING]
> A bot with access to your computer can read your files and run programs as you. Only turn it on
> for a computer you would let your bots use unattended.
