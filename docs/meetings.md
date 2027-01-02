# Meetings

Send a Rakazo bot to Zoom, Google Meet, or a Microsoft Teams work meeting. After the call, you can ask the bot what was discussed and download a speaker-labeled transcript.

## Transcribe an in-person meeting

1. Open a direct chat with the bot. Select **Meetings → Record in-person meeting** on web or desktop, or **… → Record in-person meeting** on mobile.
2. Check who can see the chat and get everyone’s permission. Select **Start recording** and wait for the saved duration to advance. On iOS and Android you can then lock the phone or switch apps. Android shows an ongoing recording notification. On web and desktop, keep the recording screen open. Web recording requires HTTPS or localhost, microphone access, IndexedDB and Web Locks.
3. Watch the saved duration. It advances when audio is written to this device. The first transcription request starts after five seconds of saved audio. Later requests cover ten seconds each. Text appears as your voice provider responds.
4. Select **Stop and send** to finish transcription and send the transcript to the bot for a summary. Keep the recorder open until it finishes. To review first or keep the meeting on this device, choose **Stop and save**. You can choose **Send transcript** later. Both options keep the local audio.

On mobile, the microphone saves audio independently of live captions. Captions can catch up when you return. Keep the recorder open inside Rakazo. Leaving that screen, starting a call, or force-quitting can interrupt recording.

If transcription pauses, recording can continue offline. Choose **Retry transcription** when your connection or provider is back. To recover after an interruption, reopen **Record in-person meeting** for the same bot on the same device and select the date under **Saved on this device**. Retry fills in missing sections. Select **Send transcript** when ready. You can also export a WAV file without transcription.

To export or delete audio after losing access to a chat, open **Meeting recordings** in your account settings (Profile on mobile). This list is for the signed-in account on this device. It cannot send transcripts or request transcription. Close an open recording before managing it elsewhere.

Allow about 173 MB per hour. Only audio already saved can be recovered after a crash. Export important recordings before clearing site data, uninstalling the app, or changing devices. Deleting a local recording removes its local transcript too. Messages already sent remain in the chat.

## Send a bot to a meeting

1. Open a direct chat with the bot. On web or desktop, select **Meetings** in the chat header.
   On mobile, tap the bot's name in the chat header to open its profile, then tap **Meetings**.
2. Get permission to record and share the transcript with the Space. Paste the attendee link into **Meeting link** and select **Join meeting**.
3. Admit the bot from the waiting room and grant capture permission if the meeting platform prompts you.

On Rakazo's hosted service, participants see the Rakazo logo and the bot's name on its camera tile. The bot leaves automatically after everyone else leaves. Select **Leave meeting** in Rakazo to remove it sooner.

## Ask about the call and find the transcript

When the call ends, the bot can acknowledge it in chat while it waits for the transcript. Once the transcript is ready, it is sent to the bot's chat and the bot posts a short recap with the decisions, the next steps and who owns each. Reply to have it act on a step, or ask about the call at any time. For example, ask “What did we decide?” or “Who is following up on the demo?” With **Private per member** conversations, the recap and the answers come only to the person who sent the bot.

Everyone in the Space can open the shared text file in **Artifacts**, filtered by the bot. Routines can also subscribe to the `meeting.transcript.ready` Space event to react when a shared transcript is saved. The person who sent the bot can also open **Meetings** → **View transcript** or delete the original transcript and its file there. To publish an older private transcript, open it and select **Share transcript with Space**.

## Schedule a bot from your calendar

Open **Meetings → Auto-join calendar meetings** if available and connect Google Calendar. Choose a meeting or recurring series, or turn on **Join all eligible meetings** to cover current and future events with supported links. Connecting alone leaves automatic selection off.

Get permission to record and share transcripts with the Space. Cancelled and declined meetings are excluded. You can skip individual meetings, and existing event and series choices take priority. At the daily limit, an explicit selection can replace a future automatic booking on your calendar if nobody else booked that session. Turning the switch off keeps your explicit choices. Losing access to a bot clears its selections on your calendar. Archiving or deleting the bot clears its calendar, series and individual meeting selections for everyone. Restoring it requires a fresh selection before it can record again. Explicit skips stay in place. The meeting host may still need to admit the bot or allow recording.

For your own deployment, see [Meeting bot setup](./self-host-meetings.md).
