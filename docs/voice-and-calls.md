# Voice and calls

Talk to your bots instead of typing, have them read replies aloud, or call them.

On mobile, [call a bot](#call-a-bot) with your connected voice or the voice included with
your server, when available. If neither is ready, tap **Open Voice** to set one up.

On Mac and supported browsers, you can start calls using built-in speech without a voice API key.
Allow microphone and speech recognition access when prompted. Your browser or operating
system may process speech online. The bot still receives the transcript.

## Set up a voice provider

Your server may supply a default voice connection. To use your own, open **Settings → Voice**,
pick a **Provider** and add its **API key**:

- **OpenAI**, **Google Gemini**, and **xAI** support live speech-to-speech calls on web and desktop
  as well as TTS and transcription. If you already connected the provider in **Models**, leave the
  **API key** empty to reuse that connection.
- **ElevenLabs** and **Fish Audio** can speak and transcribe.
- **OpenRouter** speaks and transcribes with models from many providers. If OpenRouter is
  connected in **Models**, leave the **API key** empty to use that connection. **Speech model**
  suggests the models OpenRouter lists, and each model has its own voices. A model that returns
  only raw audio is converted to WAV, so it still plays. Speech is billed on your OpenRouter
  account; Rakazo does not track that spend.
- **Cartesia** speaks only.
- **Self-hosted** uses your own OpenAI-compatible speech server, such as Kokoro or Whisper. Enter its
  **Server URL**. If another server transcribes, enter it as **Transcription server URL**, with its own
  **Transcription API key** if it needs one.
- **macOS** uses the voices installed on the Mac running your server, with no key. It appears only
  when the server runs on a Mac.

Then choose a **Voice**, and use **Hear a sample** to check it. **Speech model** and
**Transcription model** let you pick the provider's models.

For **Self-hosted**, Rakazo asks the server for models at `/models` and voices at
`/audio/voices` for the selected speech model. Automatic lists on a private network require
[operator approval for each host](./self-host-models.md#live-voice-chat-and-calls). You can also
enter an ID directly.
Turn on **Stream call audio** before connecting if the server supports
[streaming transcription and PCM speech](./deployment-voice.md#stream-speech-with-the-existing-bot).
Leave it off for servers that only accept recorded clips.

**Disconnect** keeps the self-hosted server, keys and voice choices saved. Choose
**Reconnect** to use them again. To delete them from your account and all Spaces,
disconnect first, then choose **Forget server** and confirm.

With **OpenAI**, **Call model** picks the model that talks during live calls:

- **GPT Realtime** is the default.
- **GPT Live** keeps the conversation going while your bot works. It answers small talk, simple
  facts and today's date itself, and hands everything else to the bot, which uses its own model
  and tools. Your OpenAI account needs access to GPT Live. It has more voices than the other
  OpenAI models; replies read aloud use **Marin** when you pick one that only GPT Live has.
- **GPT Live (ChatGPT)** is GPT Live on your ChatGPT plan instead of your OpenAI key. First choose
  **Sign in with ChatGPT** under **OpenAI Codex** in **Settings → Models**. OpenAI does not
  document this route for apps like Rakazo, so it is unofficial and can stop working at any time.
  It has its own voices. A call never moves to your key: when the sign-in has expired, or your
  plan has no voice time left, the call ends and says why. Dictation, replies read aloud, voice
  samples and phone calls still use the key. Your server must be able to send UDP traffic out.

Voice settings apply to every [space](./spaces.md). A space can customize them in its settings.

## Talk instead of typing

On web and desktop, hold the microphone and speak. Slide up to lock recording hands-free.
Release to send if the message box was empty. If you already typed something, chose a skill,
or attached a file, you can review the dictation before sending.

On mobile, tap the microphone to dictate into the message box. Tap **Stop dictating** to finish,
then review or send the text.

## Hear replies

- To hear one reply, choose **Speak this reply** on the message.
- To hear every reply from a bot, open its settings, expand **Advanced**, and turn on
  **Read replies aloud**. The **Voice** next to it overrides your default voice for that bot.

## Live control in Point and Ask

On Mac and Windows, connect a realtime voice provider and enable
[access to your computer](./computer.md#use-your-own-computer). First ask your own bot to use
the app in a private chat and allow it in that space. Prior use under **Never ask** also counts.
Live control requires a completed chat observation on the same computer since pairing. On Mac,
the bundle identifier must also match. If an older approval lacks these details, ask the bot to read the app again.
Starting live control always requires separate confirmation on the desktop.

Open **Point and Ask**, pick one control, then choose **Live** and **Start live control**.
The voice provider receives your audio, the selection label and readable text from the app’s
front window, including content outside the selection. On macOS 13 or later, providers that
support images can also receive changed images of that window up to once a second for ten
seconds after each request begins. The Mac checks both accessibility text and text recognized
locally in each changed image. Windows uses the accessibility tree only. Spoken and typed
requests stay in the chat. Live control stops when it detects a recognizable credential.
Text recognition can miss secrets. Avoid sensitive windows.

Ask where a control is to hear directions. When a provider streams partial transcripts, Rakazo
can highlight a uniquely named control as you speak. Partial transcripts never trigger clicks.
You can ask it to click, scroll or fill a field. If you say “Click Download” and the model picks
the only button named Download, Rakazo can skip confirmation when the provider ties the final
transcript to the current request. A transcript alone never clicks a button.
For providers without that link, spoken clicks require confirmation. Other clicks and field
edits require **Allow once**. If the view is filtered or incomplete, or a target has no unique name,
Rakazo can guide you but won’t click or edit it. Review the target and any replacement text first. If microphone
access is unavailable, type requests and read replies in the panel. Speak again to interrupt, type a
request and press Enter, or choose **Stop** to end the session. Interrupting cannot undo actions
the app already received. Live control uses accessibility information, so controls drawn only as
pixels may be unavailable.

## Call a bot

In a one-to-one bot chat, choose the waveform next to the microphone in the empty message
box (**Start voice chat** on web and desktop, **Call** on mobile). It changes to **Send**
when you type or attach a file.

On Mac and supported browsers, calls can use speech recognition and an installed voice for
your language. Otherwise, **Start voice chat** opens Voice settings. Windows and Linux
desktop apps need a provider that can transcribe.

In-app calls are enabled by default. On a
[separately managed server](./self-host-models.md#live-voice-chat-and-calls), the waveform stays
hidden only if the operator sets `PHONE_CALLS_ENABLED=false`.

With **OpenAI**, **Google Gemini**, or **xAI** connected, calls stream live speech-to-speech audio
with low-latency barge-in and delegate tool or integration requests to your bot automatically.
With **Stream call audio** on a self-hosted connection, the bot in your chat answers every
turn. Rakazo sends finished sentences to your speech server as the bot writes. Speak again to
interrupt playback. Other providers and phones set to use their own voice use turn-based
speech recognition and synthesis.

Requests the bot takes on appear in the chat with its answer, and the answer is read to you. If
the bot needs your approval, the call says so and you decide in the chat.

With a live voice provider, longer work goes on in the background, up to four tasks at once by default, while
you keep talking or ask for something else. Each result is read to you when it is ready and nobody
is speaking. Say what to change or drop, and the bot stops the right task; what it had already done
stays done, and it tells you. If you hang up first, the results arrive in the chat.

If the connection drops during a live call, the call says **Reconnecting…** and goes on by itself
once you are back online within 30 seconds. What you said meanwhile is still heard, and work under
way carries on. After 30 seconds, or when the server restarts, the call ends and any results arrive
in the chat.

During a call you can
**Mute**, open the **Transcript**, minimize the call and keep using the app, or **Hang up**. The
transcript stays in the chat afterwards.

To switch languages during a call, turn on **Detect call language automatically** in
**Settings → Voice**. On calls with provider transcription, this takes effect on the next turn.
It uses the configured transcription provider instead of the device or browser recognizer
and asks before sharing audio. Supported languages and any charges depend on the provider.

To receive calls from bots, connect a voice provider in **Settings → Voice**. Built-in speech alone
supports calls you start. Once connected, try asking “Call me at 5 to go over the day.” You can
answer or **Decline**. A missed call shows **Call back** in the chat.

A bot's call uses the same voice as the calls you start. With a live voice provider it is a live
call: the bot speaks first, says why it is calling, and you can go on to ask it for other things.

On iPhone, you may need to unlock the phone before a call can connect.

## Have a bot phone a business

When phone calls are enabled on your server, a bot can phone US and Canadian businesses on your
behalf: navigating menus, waiting on hold and speaking through your voice connection. Every call
asks for your approval first and shows a live transcript card in the chat where you can message
the bot while it's on the line. See [Phone calls](./self-host-phone-calls.md) for server setup.

## On mobile

To use the phone’s built-in voice instead, choose **This device** in **Settings → Voice**.
System voice quality varies. Choose **Device voice** in a bot’s settings to change its voice.
Automatic call language still uses the configured provider to transcribe your microphone audio.

During calls, the microphone stays closed while the bot speaks and reopens after a short pause to
avoid picking up the reply from the speaker. When the app is in English, on-device speech
recognition follows the phone's preferred language. To use Portuguese recognition on a phone
set to English, choose **Português (Brasil)** in **Settings → General → Language**.

On Android, a call keeps going with the screen off.

On Apple Watch, you can speak to a bot from any chat, or assign the **Talk to Bot** shortcut to
the Action button on Apple Watch Ultra to open a chosen bot and start listening. With a live voice
provider connected, both start a live call instead, and so does a bot on the watch face. See
[Apple Watch](./mobile-app.md#apple-watch).

## Join a meeting

Open **Meetings** in a bot chat to send the bot to Zoom, Google Meet, or a Microsoft Teams work meeting and get a speaker-labeled transcript. See [Meetings](./meetings.md) to join a call, find the transcript, and ask about it.
