# Mobile app

Chat with your bots, answer their questions, watch their computers and take calls from your phone.

## Install

- iPhone, iPhone Duo and iPad: [App Store](https://apps.apple.com/app/rakazo/id6801531099).
- Android: [Google Play](https://play.google.com/store/apps/details?id=com.rakazo.app).

You can also choose **Get the mobile app** from the account menu in a mobile browser or the
installed desktop app. Desktop browsers offer **Get the desktop app** instead.

## Sign in

Sign in with your rakazo.com account. To use your own server instead, tap **Use a custom server** on
the sign-in screen and enter its address. For a server on your local network, follow
[Connecting a phone on the same network](./self-host-clients.md#connecting-a-phone-on-the-same-network);
over Tailscale, follow [Connecting a phone over Tailscale](./self-host-clients.md#connecting-a-phone-over-tailscale).
To connect to the desktop app's **This computer** server, turn on **Phone access** in desktop
**Settings → Computers & phones** and scan the QR code or paste the pairing link under
**Pair with computer** on the sign-in screen. If a custom server is already selected, tap its
address on sign-in and choose **Pair with computer** on the **Server** screen. See
[Desktop "This computer" servers](./self-host-clients.md#desktop-this-computer-servers).

Custom servers you switch to or away from are listed on that screen (the five most recent are kept,
counting the one in use; press and hold one to remove it). Mobile keeps each server's sign-in on
the device, and you can stay signed in to multiple accounts and switch between accounts and saved
servers from the inbox title menu or Settings. See
[Apps and clients](./self-host-clients.md#connect-mobile-clients).

## What you can do

- Chat with bots and groups, attach photos, files or camera shots, and talk instead of typing.
- Answer questions and [approvals](./approvals.md), and save credentials a bot asks for.
- Open a bot's profile to see its **Computer** and settings, or go to **Routines** to
  [create or edit a routine](./routines.md#on-mobile).
- Take control of a bot's computer, with an on-screen keyboard.
- Call a bot, or answer when a bot calls you. See [Voice and calls](./voice-and-calls.md).
- Connect apps, manage skills, models, voice, approvals, chat apps and your vault from Settings.
- Export a bot or group chat as a Markdown file from the bot's profile or group settings.
- On Android, turn on **Let bots read app usage** under **This phone** in Settings to ask a bot how
  much time you spent in an app today.

The first time you send something, the app asks permission to share it with the AI services your
server uses. Review or withdraw it later in **AI data sharing** in Settings.

On an iPad, an unfolded iPhone Duo or an Android tablet, the chat list stays beside the open chat.

Turn off **Haptics** in Settings if you don't want touch feedback.

## What stays on web and desktop

- [Teach a task](./skills.md#teach-a-task-by-showing-it).
- [Using your own computer](./desktop-app.md) with bots.

## Notifications

Bots notify you when they finish or need input, controlled per bot with
**When it finishes or needs input** in its settings.

On iOS, Live Activities show bots at work on the Lock Screen and in the Dynamic Island.
They are unavailable with the App Store build connected to a self-hosted server; see
[the APNs requirements](./self-host-clients.md#mobile-incoming-calls).

On Android, **Notifications** in Settings also lets you choose which kinds you get, including a live
working status while a bot runs.

## Shortcuts and Siri

On iPhone, Rakazo adds actions to Shortcuts, Siri and the Action button:

- **Message Bot** and **Ask Bot**: send a message. Ask Bot also returns the reply.
- **Record Message**: talk, then pause or press again to send it to the bot whose chat you opened last.
  Progress shows in the Dynamic Island and on the Lock Screen.
- **Open Bot**, **Start Voice Chat** and **Run Routine**.

On Apple Watch, you can speak to a bot from any chat, and the **Talk to Bot** shortcut can be
assigned to the Action button on Apple Watch Ultra.

## Apple Watch

With a [live voice provider](./voice-and-calls.md#set-up-a-voice-provider) connected, the waveform in
a bot's chat starts a live call from the watch. So do **Talk to Bot** and a bot on the watch face.
Without one, and for bots outside the Space the iPhone has open, they record a message. **Open App**
on the watch face shows your chats.

You can speak as soon as the watch says **Listening**, even while the call still connects. The watch
keeps up to 30 seconds of what you say in memory, sends it once your server accepts the call, and
drops it if you hang up or the call does not start.

The call goes straight from the watch to your server, so it also works without the iPhone nearby,
and goes on with your wrist down. Interrupt the bot by speaking, or tap the screen while it talks.

If the bot needs your approval, the call says so. The request also appears on the watch while the
iPhone is in reach.

### What the watch keeps

Your sign-in stays on the iPhone. For calls without it, the watch keeps in its own Keychain:

- a key that only opens live calls, in the Space the iPhone has open. It lasts up to 30 days and no
  longer than the iPhone's sign-in, and the iPhone renews it.
- the [custom headers](./self-host-clients.md#connect-mobile-clients) you set for your server, if
  any, since an access proxy would turn the watch away without them. They are sent to that server
  only.

The server refuses the key as soon as the iPhone's sign-in ends or you lose access to the Space. If
you only switch to another Space or server on the iPhone, the watch can still call bots in the
previous one until it next hears from the iPhone, which removes the key and the headers.

## Share to a bot

On iOS, open another app's share sheet and choose **Rakazo** to share text, a link, images or files.
Pick a bot to open the chat with the shared content in the draft, then review it before sending.

On Android, share text, images, audio, video, PDFs or files from another app to Rakazo.
Pick a bot to open the chat with the shared content in the draft, then review it before sending.
