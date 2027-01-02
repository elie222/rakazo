# Desktop app

The desktop app for Mac, Windows and Linux runs the same Rakazo as the web, and can also run
everything on your own computer.

## Install

Download it from [rakazo.com](https://rakazo.com). On Windows you can also install with
`winget install Rakazo.Rakazo`, and on Linux from the Snap Store (the Linux AppImage needs FUSE 2).

## Choose a server

The first time it opens, the app asks which server to use:

- **Rakazo Cloud**: sign in to your rakazo.com account.
- **This computer**: run your own Rakazo locally in Docker. If Docker isn't installed, the app offers
  the Docker Desktop download (Docker Engine on Linux) and carries on by itself once Docker is
  installed and open; if Docker is installed but stopped, the app opens it. Everything, including
  your bots' computers, then runs on your machine. It is yours alone: once you create your account,
  only this desktop app can create accounts on it, and only this computer can reach it by default.
  To connect a phone on an always-on host, turn on **Phone access** in **Settings → Computers & phones**
  and scan the pairing QR code from the mobile app
  ([details](./self-host-clients.md#desktop-this-computer-servers)).
- **Existing instance**: connect to a Rakazo server you or your team already run. Enter its
  **Server address** and choose **Check connection**.

To switch later, pick a previously used server in the app menu or use **Change Rakazo Server…**
(Cmd+Shift+K, or Ctrl+Shift+K on Windows and Linux). Each server keeps its own sign-in.
To keep the current server open, choose **Open Server in New Window** and pick another saved
server. Choosing a server that already has a window brings it to the front.

> [!NOTE]
> A local server keeps running after you quit the app, so routines still run. Choose
> **Quit and Stop Bots** in the app menu to shut it down.

## Keep it running on Windows

On Windows, **Settings → General** has three switches, all off at first:

- **Start with Windows**: Rakazo opens in the tray when you sign in. A window still opens if setup is
  unfinished or, with **This computer**, while your local server is starting.
- **Minimize to tray**: minimizing hides the window and its taskbar button.
- **Close to tray**: closing the window keeps Rakazo running. With several server windows open, closing
  one closes only that one.

In the tray, Rakazo stays connected: notifications arrive and bots can keep using this computer. An
unsent voice recording is dropped; a call continues. Click the tray icon to bring Rakazo back, or
right-click it and choose **Quit Rakazo** to quit.

## Let bots use this computer

The desktop app can give bots access to the computer it runs on, to run commands and work with your
files.

- With **This computer**, the app asks **Where should bots run?** Choose **Sandbox** to keep bots in
  their own isolated computers, or **Use this Mac** (**Use this computer** on Windows and Linux) to
  let them work directly on yours. **Computer Access…** in the app menu changes this later, and
  **Revoke Local Computer Access** turns it off.
- With **Sandbox**, Rakazo Cloud, or another HTTPS or loopback server, turn on **Let bots use this computer**
  in **Settings → Computers** under **Your devices**. Bots keep their own computers and can also use
  yours. Your computer then shows as **Connected** or
  **Offline** there. Access belongs to the account that turned it on and ends when that account
  signs out, resets its password or signs out everywhere. Signing back in to the same account
  restores it without asking again.

Either way, the app asks **Allow bots to use this computer?** before access is granted. See
[The bot's computer](./computer.md#use-your-own-computer).

> [!WARNING]
> With **Use this Mac**, bots can run commands without asking. Don't choose it for a server other
> people use.

### Recover files from an older desktop workspace

Remote servers now keep separate bot folders. Older folders identify only the bot, and servers
restored from the same backup can have identical bot IDs. Rakazo leaves those folders in place.

If a remote bot starts with an empty workspace after upgrading, open the Rakazo application data
folder and look under `computers/desktop-computers`. Check the contents to identify the files
you need. In the intended server window, ask the bot to create a uniquely named empty file in its workspace.
Find that file under `computers/servers` and copy only the files you recognize into the same
folder. Keep the originals until you verify the copies.

## Route a bot’s browser through this computer

In the desktop app, open the bot’s **Settings** and choose **Browser routing**. This option is
available for a bot with **Own computer** in a private Space on an HTTPS server with paired
devices. Confirm in the native prompt to route all public HTTPS sites through this computer, or
optionally list specific website hostnames to limit routing.

The bot and its browser still run on the bot’s computer. Public HTTPS sites on port 443 (or only
the listed sites, if set) use the paired computer’s network connection when the computer is online
at the start of a run and the browser image supports routing. Private and local network addresses
are never routed through the paired computer. If the paired computer is unavailable at startup, the
browser uses its usual cloud connection. On a self-hosted bot computer with an operator-configured
browser proxy, the browser keeps using that proxy. Other traffic, including plain HTTP and WebRTC,
can still use the bot computer’s network. Activity shows the selected browser route. If the
connection drops mid-request, that request fails without being replayed through the cloud.

**Use cloud only** in the bot’s browser routing settings turns it off, including from the web app.
Changing the routing settings interrupts paired browsing for runs already in progress. Paired sites
can also fail to load during manual takeover, while the run is paused.
A paused run uses cloud routing when it resumes after you turn off desktop routing or replace the
selected pairing.

## Updates

The app checks for updates and downloads them in the background. When one is ready, an
**Install update** button appears at the bottom of the sidebar, or choose **Restart** when asked.
**Check for Updates…** in the app menu checks now.

## Calls and dictation

**This computer** enables in-app calls with bots. Choose **Start voice chat** in a bot chat.
To receive calls from bots, connect a voice provider in **Settings → Voice**.
On Mac, [calls you start](./voice-and-calls.md#call-a-bot) can use the Mac’s speech recognition
and installed voices without a voice API key, even when the server runs in Docker. To disable calls, set
`PHONE_CALLS_ENABLED=false` in the desktop stack’s `.env` and restart the server. The desktop app accepts
settings files up to 4 MiB. It leaves larger files untouched and stops setup.

On a Mac, dictation uses the Mac's own speech recognition, so it works without a
[voice provider](./voice-and-calls.md). If you declined the permission prompt, allow Rakazo under
**Speech Recognition** and **Microphone** in System Settings.

## Your Mac's calendar

On a Mac, bots in a private chat can read and add events in the Mac's Calendar app, and read, add
and complete reminders in its Reminders app. See
[Use your Mac's calendar](./integrations.md#use-your-macs-calendar). They can also read your texts
and send one as you; see [Use your Mac's Messages](./integrations.md#use-your-macs-messages).

## Shortcuts

Windows and Linux use Ctrl where macOS uses Cmd. Press Cmd+/ to see every shortcut that works where
you are.

- Cmd+N: create a bot, group or space.
- Cmd+Shift+N (desktop app): start a group chat.
- Cmd+K: open the command menu to jump to a bot, page or setting, or run an action.
- Cmd+Shift+A (desktop app): connect apps.
- Cmd+Shift+M: choose the chat's model, when the model shows beside Send.
- Cmd+Shift+E: switch to the model's next thinking level.
- Cmd+Shift+, : open the chat's details.
- Cmd+I: jump to the message box.
- Cmd+D in an empty message box: dictate. Press it again to send.
- Cmd+1 to Cmd+9 (desktop app): open one of the first nine bots in the sidebar.
- Ctrl+Tab / Ctrl+Shift+Tab (desktop app): switch to the next or previous bot.
- Cmd/Ctrl+Shift+Down / Cmd/Ctrl+Shift+Up (browser): switch to the next or previous bot.
- Cmd+[ / Cmd+] (Alt+Left / Alt+Right on Windows and Linux, desktop app): go back or forward.
- Cmd+F (desktop app): find text in the open chat.
- Cmd+Shift+F (desktop app): search for bots in the sidebar.
- Cmd+B: show or hide the sidebar.
- Cmd+, (desktop app): open Settings.
- Esc in the message box: stop the bot's reply.
- Typing anywhere outside a text field starts a message.

The dock icon shows a badge count of unread chats. The tray icon also shows unread chats and
includes **Quick Ask** to bring Rakazo forward and focus the composer. On macOS, the menu bar lists
up to five recently active bots and a **Settings…** (`⌘,`) item.
